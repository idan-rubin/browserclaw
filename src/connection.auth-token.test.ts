import { afterEach, describe, expect, it, vi } from 'vitest';

import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import {
  acquireBrowserConnectionLease,
  closePlaywrightBrowserConnection,
  connectBrowser,
  disconnectBrowser,
  hasCachedPlaywrightBrowserConnection,
  tryTerminateExecutionViaCdp,
} from './connection.js';
import * as security from './security.js';

const BEARER = 'Bearer tok3n';

describe('CDP bearer token after the first connect', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await disconnectBrowser();
  });

  const asNewClient = (cdpUrl: string, authToken?: string) =>
    connectBrowser(cdpUrl, authToken, undefined, undefined, undefined, 'own');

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

      expect((await connectBrowser(cdp.httpUrl)).browser.isConnected()).toBe(true);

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

  it('does not send the token to a socket the endpoint advertises on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer({ listSocketPort: Number(new URL(elsewhere.httpUrl).port) });
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER]);
      expect(elsewhere.authSeen).toEqual(['']);
    } finally {
      await cdp.close();
      await elsewhere.close();
    }
  });

  it('does not re-send the saved token to a browser socket the endpoint later advertises on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      cdp.advertiseBrowserSocketOn(Number(new URL(elsewhere.httpUrl).port));
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });

      await connectBrowser(cdp.httpUrl);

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

  it('does not lend the saved token to a new client that brings none', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });
      const seen = cdp.authSeen.length;

      await connectBrowser(cdp.httpUrl, undefined, undefined, undefined, undefined, 'own');

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('connects with a replaced token while a re-dial with the old one is still failing', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });
      cdp.requireSocketAuthorization('Bearer n3w');
      const handshakes = cdp.handshakes;
      const stale = connectBrowser(cdp.httpUrl).then(
        () => 'connected',
        () => 'failed',
      );
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      const connected = await connectBrowser(cdp.httpUrl, 'n3w');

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
      expect((await connectBrowser(cdp.httpUrl)).browser.isConnected()).toBe(true);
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
      const redial = connectBrowser(cdp.httpUrl);
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      await expect(asNewClient(cdp.httpUrl)).rejects.toThrow();

      expect((await redial).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('keeps the working token when a new client brings one the endpoint refuses', async () => {
    const cdp = await startConnectionCdpServer();
    cdp.requireSocketAuthorization(BEARER);
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);

      await expect(asNewClient(cdp.httpUrl, 'wr0ng')).rejects.toThrow();

      expect((await connectBrowser(cdp.httpUrl)).browser.isConnected()).toBe(true);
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
      const redial = connectBrowser(cdp.httpUrl);
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      await expect(asNewClient(cdp.httpUrl, 'wr0ng')).rejects.toThrow();

      const reconnected = await redial;
      expect(reconnected.browser.isConnected()).toBe(true);
      await dropConnection(cdp.httpUrl, reconnected.browser);
      expect((await connectBrowser(cdp.httpUrl)).browser.isConnected()).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('lets a late re-dial wait for a newer token instead of cancelling it', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
      cdp.requireSocketAuthorization('Bearer n3w');
      const resolution = holdNextEndpointResolution();
      const handshakes = cdp.handshakes;
      const late = connectBrowser(cdp.httpUrl).then(
        (connected) => connected.browser,
        () => undefined,
      );
      const rotated = connectBrowser(cdp.httpUrl, 'n3w').then(
        (connected) => connected.browser,
        () => undefined,
      );
      await vi.waitFor(() => {
        expect(cdp.handshakes).toBe(handshakes + 1);
      });

      resolution.release();

      const browser = await rotated;
      expect(browser?.isConnected()).toBe(true);
      expect(await late).toBe(browser);
    } finally {
      await cdp.close();
    }
  });

  it('stops a re-dial that is still in flight when the last handle is released', async () => {
    const cdp = await startConnectionCdpServer({ handshakeDelayMs: 150 });
    try {
      const lease = acquireBrowserConnectionLease(cdp.httpUrl);
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      lease.bind(browser);
      await dropConnection(cdp.httpUrl, browser);
      const handshakes = cdp.handshakes;
      const redial = connectBrowser(cdp.httpUrl).then(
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
      const redial = connectBrowser(cdp.httpUrl).then(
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

  it('refuses the old token once a replaced one has connected', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await dropConnection(cdp.httpUrl, (await connectBrowser(cdp.httpUrl, 'tok3n')).browser);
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

      await connectBrowser(cdp.httpUrl);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });
});
