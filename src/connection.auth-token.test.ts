import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserClaw } from './browser.js';
import * as cdpNetwork from './cdp-network.js';
import * as chromeLauncher from './chrome-launcher.js';
import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import { bindConnectionOwner, scopeConnectionOperations } from './connection-operation.js';
import {
  acquireBrowserConnectionLease,
  closePlaywrightBrowserConnection,
  connectBrowser,
  disconnectBrowser,
  getRestoredPageForTarget,
  resolveActiveTargetId,
  hasCachedPlaywrightBrowserConnection,
  tryTerminateExecutionViaCdp,
} from './connection.js';
import { normalizeCdpUrl } from './ref-resolver.js';
import * as security from './security.js';

const BEARER = 'Bearer tok3n';

describe('CDP bearer token after the first connect', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await disconnectBrowser();
  });

  it.each([undefined, '', '  '])('requires an explicit endpoint before using authToken with %j', async (url) => {
    const discover = vi.spyOn(chromeLauncher, 'discoverChromeCdpUrl').mockResolvedValue(null);
    await expect(BrowserClaw.connect(url, { authToken: 'test-token' })).rejects.toThrow('explicit CDP URL');
    expect(discover).not.toHaveBeenCalled();
  });

  it('keeps discovery available without credentials', async () => {
    const discover = vi.spyOn(chromeLauncher, 'discoverChromeCdpUrl').mockResolvedValue(null);
    await expect(BrowserClaw.connect()).rejects.toThrow('No Chrome instance');
    expect(discover).toHaveBeenCalledOnce();
  });

  const asNewClient = (cdpUrl: string, authToken?: string) =>
    connectBrowser(cdpUrl, authToken, undefined, undefined, undefined, 'own');

  function redialAsOwner(cdpUrl: string) {
    const handle = {
      async redial() {
        return connectBrowser(cdpUrl);
      },
    };
    bindConnectionOwner(handle, {
      endpoint: normalizeCdpUrl(cdpUrl),
      cdpPolicy: { dangerouslyAllowPrivateNetwork: true },
      signal: new AbortController().signal,
    });
    scopeConnectionOperations(handle);
    return handle.redial();
  }

  it('refuses URL-only helpers on authenticated connections, including after a drop', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      const check = async () => {
        const before = cdp.authSeen.length;
        await expect(getRestoredPageForTarget({ cdpUrl: cdp.httpUrl })).rejects.toThrow(/different credentials/);
        await expect(resolveActiveTargetId(cdp.httpUrl)).rejects.toThrow(/different credentials/);
        expect(cdp.authSeen).toHaveLength(before);
      };
      await check();
      await dropConnection(cdp.httpUrl, browser);
      await check();
      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  // Holds the next endpoint resolution, which a re-dial awaits before it registers itself.
  function holdNextEndpointResolution(): { release: () => void; isHeld: () => boolean } {
    const resolvePin = security.resolveCdpEndpointPin;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    vi.spyOn(security, 'resolveCdpEndpointPin').mockImplementation(async (...args) => {
      if (!held) {
        held = true;
        await gate;
      }
      return await resolvePin(...args);
    });
    return { release, isHeld: () => held };
  }

  async function dropConnection(cdpUrl: string, browser: { close: () => Promise<void> }): Promise<void> {
    await browser.close();
    await vi.waitFor(() => {
      expect(hasCachedPlaywrightBrowserConnection(cdpUrl)).toBe(false);
    });
  }

  it('re-dials with the token the connection was given', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });

      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);

      expect(cdp.connections).toBe(2);
      expect(cdp.authSeen.every((auth) => auth === BEARER)).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('authenticates the tab listing and the raw socket used to stop a stuck script', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER, BEARER]);
    } finally {
      await cdp.close();
    }
  });

  it('lists targets under the configured HTTP base when its path ends in /cdp', async () => {
    const cdp = await startConnectionCdpServer({ httpBasePath: '/team/cdp' });
    try {
      const endpoint = `${cdp.httpUrl}/team/cdp`;
      await connectBrowser(endpoint, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(endpoint, 'T1');

      expect(cdp.httpPaths).toContain('/team/cdp/json/version');
      expect(cdp.httpPaths.at(-1)).toBe('/team/cdp/json/list');
      expect(cdp.authSeen.slice(seen)).toEqual([BEARER, BEARER]);
    } finally {
      await cdp.close();
    }
  });

  it('does not send the token to a socket the endpoint advertises on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer({ listSocketPort: Number(new URL(elsewhere.httpUrl).port) });
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n', { dangerouslyAllowPrivateNetwork: true });
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER]);
      expect(elsewhere.authSeen).toEqual(['']);
    } finally {
      await cdp.close();
      await elsewhere.close();
    }
  });

  it('sends the initial bearer to discovery only when the advertised browser socket is on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer();
    try {
      cdp.advertiseBrowserSocketOn(Number(new URL(elsewhere.httpUrl).port));
      const { browser } = await connectBrowser(
        cdp.httpUrl,
        'tok3n',
        { dangerouslyAllowPrivateNetwork: true },
        undefined,
        undefined,
        'own',
      );
      expect(browser.isConnected()).toBe(true);
      expect(cdp.authSeen).toContain(BEARER);
      expect(elsewhere.authSeen).toEqual(['']);
    } finally {
      await cdp.close();
      await elsewhere.close();
    }
  });

  it('limits failed discovery diagnostics to the configured origin', async () => {
    vi.stubEnv('DEBUG', '1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(cdpNetwork, 'fetchCdpJson').mockRejectedValue(new Error('private upstream diagnostic'));
    try {
      await tryTerminateExecutionViaCdp('https://test:fixture@127.0.0.1/fixture-path?q=fixture', 'T1');
      expect(warn.mock.calls).toEqual([['[browserclaw] CDP discovery request to https://127.0.0.1 failed']]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not re-send the saved token to a browser socket the endpoint later advertises on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n', { dangerouslyAllowPrivateNetwork: true });
      cdp.advertiseBrowserSocketOn(Number(new URL(elsewhere.httpUrl).port));
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });

      await redialAsOwner(cdp.httpUrl);

      expect(elsewhere.authSeen).toEqual(['']);
    } finally {
      await cdp.close();
      await elsewhere.close();
    }
  });

  it('keeps the credentials a listed socket carries in its own address', async () => {
    const cdp = await startConnectionCdpServer({ listSocketUserinfo: 'user:pass' });
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER, `Basic ${Buffer.from('user:pass').toString('base64')}`]);
    } finally {
      await cdp.close();
    }
  });

  it("does not lend a stopped handle's token to a new client that brings none", async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      lease.bind((await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      await lease.release();
      const seen = cdp.authSeen.length;

      await asNewClient(cdp.httpUrl);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('connects with a replaced token once the handle that held the old one has stopped', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      lease.bind(browser);
      await dropConnection(cdp.httpUrl, browser);
      cdp.requireSocketAuthorization('Bearer n3w');
      const handshakes = cdp.handshakes;
      const stale = redialAsOwner(cdp.httpUrl).then(
        () => 'connected',
        () => 'failed',
      );
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });
      await expect(asNewClient(cdp.httpUrl, 'n3w')).rejects.toThrow('different credentials');

      await lease.release();
      const connected = await asNewClient(cdp.httpUrl, 'n3w');

      expect(connected.browser.isConnected()).toBe(true);
      expect(await stale).toBe('failed');
    } finally {
      await cdp.close();
    }
  });

  it('refuses a new client with other credentials while an authenticated connection is open', async () => {
    const cdp = await startConnectionCdpServer();
    cdp.requireSocketAuthorization(BEARER);
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      const handshakes = cdp.handshakes;

      await expect(asNewClient(cdp.httpUrl)).rejects.toThrow('different credentials');
      await expect(asNewClient(cdp.httpUrl, 'wr0ng')).rejects.toThrow('different credentials');

      expect(cdp.handshakes).toBe(handshakes);
      await dropConnection(cdp.httpUrl, browser);
      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('refuses a new client without a token that arrives during an authenticated re-dial', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    cdp.requireSocketAuthorization(BEARER);
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      const handshakes = cdp.handshakes;
      const redial = redialAsOwner(cdp.httpUrl);
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      await expect(asNewClient(cdp.httpUrl)).rejects.toThrow();

      expect((await redial).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('refuses other credentials after a drop while the first handle is still open', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      const handshakes = cdp.handshakes;

      await expect(asNewClient(cdp.httpUrl, '0ther')).rejects.toThrow('different credentials');
      await expect(asNewClient(cdp.httpUrl)).rejects.toThrow('different credentials');

      expect(cdp.handshakes).toBe(handshakes);
      const seen = cdp.authSeen.length;
      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);
      expect(cdp.authSeen.slice(seen).every((auth) => auth === BEARER)).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('refuses a token after a drop while a handle that connected without one is still open', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await dropConnection(cdp.httpUrl, (await asNewClient(cdp.httpUrl)).browser);
      const handshakes = cdp.handshakes;

      await expect(asNewClient(cdp.httpUrl, 'tok3n')).rejects.toThrow('different credentials');

      expect(cdp.handshakes).toBe(handshakes);
      const seen = cdp.authSeen.length;
      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);
      expect(cdp.authSeen.slice(seen).every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('does not let a refused token interrupt a re-dial or the ones after it', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    cdp.requireSocketAuthorization(BEARER);
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      const handshakes = cdp.handshakes;
      const redial = redialAsOwner(cdp.httpUrl);
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      await expect(asNewClient(cdp.httpUrl, 'wr0ng')).rejects.toThrow();

      const reconnected = await redial;
      expect(reconnected.browser.isConnected()).toBe(true);
      await dropConnection(cdp.httpUrl, reconnected.browser);
      expect((await redialAsOwner(cdp.httpUrl)).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it.each<[string, string | undefined, string | undefined]>([
    ['with tokens', 'tok3n', 'n3w'],
    ['without tokens', undefined, undefined],
  ])(
    "does not resume a stopped handle's re-dial on a connection opened for a new handle (%s)",
    async (_, old, next) => {
      const cdp = await startConnectionCdpServer();
      try {
        const stopped = acquireBrowserConnectionLease(cdp.httpUrl);
        const { browser } = await connectBrowser(cdp.httpUrl, old);
        stopped.bind(browser);
        await dropConnection(cdp.httpUrl, browser);
        const resolution = holdNextEndpointResolution();
        const stale = redialAsOwner(cdp.httpUrl).then(
          () => 'connected',
          () => 'failed',
        );
        await vi.waitFor(() => {
          expect(resolution.isHeld()).toBe(true);
        });
        await stopped.release();
        const opened = acquireBrowserConnectionLease(cdp.httpUrl);
        const fresh = await asNewClient(cdp.httpUrl, next);
        opened.bind(fresh.browser);

        resolution.release();

        expect(await stale).toBe('failed');
        expect(fresh.browser.isConnected()).toBe(true);
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(true);
      } finally {
        await cdp.close();
      }
    },
  );

  it('stops a re-dial that is still in flight when the last handle is released', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      lease.bind(browser);
      await dropConnection(cdp.httpUrl, browser);
      const handshakes = cdp.handshakes;
      const redial = redialAsOwner(cdp.httpUrl).then(
        () => 'connected',
        () => 'failed',
      );
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      await lease.release();

      expect(await redial).toBe('failed');
      expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
    } finally {
      await cdp.close();
    }
  });

  it('drops a re-dial that was still resolving the endpoint when the last handle was released', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      lease.bind(browser);
      await dropConnection(cdp.httpUrl, browser);
      const resolution = holdNextEndpointResolution();
      const redial = redialAsOwner(cdp.httpUrl).then(
        () => 'connected',
        () => 'failed',
      );
      await vi.waitFor(() => {
        expect(resolution.isHeld()).toBe(true);
      });

      await lease.release();
      resolution.release();

      expect(await redial).toBe('failed');
      expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
    } finally {
      await cdp.close();
    }
  });

  it('refuses the old token once a new handle has connected with a replaced one', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      lease.bind((await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      await lease.release();
      await asNewClient(cdp.httpUrl, 'n3w');
      const handshakes = cdp.handshakes;

      await expect(asNewClient(cdp.httpUrl, 'tok3n')).rejects.toThrow('different credentials');

      expect(cdp.handshakes).toBe(handshakes);
    } finally {
      await cdp.close();
    }
  });

  it('does not send the token to another endpoint on the same host and port', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await connectBrowser(`${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/other`);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('forgets the token when the connection is closed', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      await closePlaywrightBrowserConnection({ cdpUrl: cdp.httpUrl });
      const seen = cdp.authSeen.length;

      await redialAsOwner(cdp.httpUrl);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });
});
