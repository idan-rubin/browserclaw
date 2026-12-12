import { describe, it, expect, afterEach } from 'vitest';

import { listPagesViaPlaywright } from './actions/navigation.js';
import {
  acquireBrowserConnectionLease,
  connectBrowser,
  disconnectBrowser,
  hasCachedPlaywrightBrowserConnection,
  tryTerminateExecutionViaCdp,
} from './connection.js';
import { startFakeCdpServer, startTcpSink } from './fake-cdp.test-support.js';
import { BrowserCdpEndpointBlockedError } from './security.js';

const STRICT_POLICY = { dangerouslyAllowPrivateNetwork: false };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('connectBrowser discovery under a strict policy', () => {
  afterEach(async () => {
    await disconnectBrowser();
  });

  it.each([undefined, STRICT_POLICY])('rejects changed discovery authority with policy %j', async (policy) => {
    const forbidden = await startTcpSink();
    forbidden.release();
    const cdp = await startFakeCdpServer({
      versionWsUrl: () => `ws://127.0.0.1:${String(forbidden.port)}/devtools/browser/x`,
    });
    try {
      await expect(connectBrowser(cdp.httpUrl, undefined, policy)).rejects.toThrow(BrowserCdpEndpointBlockedError);
      await sleep(50);
      expect(forbidden.connections).toBe(0);
    } finally {
      await cdp.close();
      await forbidden.close();
    }
  });

  it('control: a broad private-network opt-in dials the advertised endpoint', async () => {
    const advertised = await startTcpSink();
    advertised.release();
    const cdp = await startFakeCdpServer({
      versionWsUrl: () => `ws://127.0.0.1:${String(advertised.port)}/devtools/browser/x`,
    });
    try {
      await expect(connectBrowser(cdp.httpUrl, undefined, { dangerouslyAllowPrivateNetwork: true })).rejects.toThrow();
      expect(advertised.connections).toBeGreaterThan(0);
    } finally {
      await cdp.close();
      await advertised.close();
    }
  }, 20_000);
});

describe('acquireBrowserConnectionLease release', () => {
  it.each([
    {
      reason: 'The browser this handle launched has exited.',
      expected: 'The browser this handle launched has exited.',
    },
    {
      reason: undefined,
      expected: 'The browser handle this operation belongs to was stopped before it could reconnect.',
    },
  ])('ends the lease with the reason its holder gave ($reason)', async ({ reason, expected }) => {
    const lease = acquireBrowserConnectionLease('http://127.0.0.1:1');
    expect(await lease.release(reason)).toBe(true);
    expect(() => {
      lease.signal.throwIfAborted();
    }).toThrow(expected);
    expect(await lease.release()).toBe(false);
  });
});

describe('connectBrowser cancellation of a queued attempt', () => {
  afterEach(async () => {
    await disconnectBrowser();
  });

  it("connects a second URL while the first URL's dial is still pending", async () => {
    const a = await startTcpSink();
    const b = await startTcpSink();
    const aUrl = `ws://127.0.0.1:${String(a.port)}/devtools/browser/a`;
    const bUrl = `ws://127.0.0.1:${String(b.port)}/devtools/browser/b`;
    try {
      const aConnect = connectBrowser(aUrl);
      aConnect.catch(() => undefined);
      await sleep(150);
      expect(a.connections).toBe(1);

      await expect(listPagesViaPlaywright({ cdpUrl: bUrl, timeoutMs: 30 })).rejects.toThrow('timed out');
      expect(b.connections).toBe(1);

      a.release();
      await expect(aConnect).rejects.toThrow();
      await sleep(100);
      expect(hasCachedPlaywrightBrowserConnection(bUrl)).toBe(false);
    } finally {
      await a.close();
      await b.close();
    }
  }, 20_000);
});

describe('tryTerminateExecutionViaCdp against an endpoint that requires Basic auth', () => {
  const auth = `Basic ${Buffer.from('user:pass').toString('base64')}`;
  const targets = (port: number) => [
    { id: 'T1', webSocketDebuggerUrl: `ws://127.0.0.1:${String(port)}/devtools/page/T1` },
  ];

  it('authenticates both /json/list and the socket, then sends Runtime.terminateExecution', async () => {
    const cdp = await startFakeCdpServer({ requireAuthorization: auth, listTargets: targets });
    try {
      await tryTerminateExecutionViaCdp(`http://user:pass@127.0.0.1:${String(cdp.port)}`, 'T1');
      expect(cdp.authSeen).toEqual([auth, auth]);
      expect(cdp.frames.map((f) => f.method)).toContain('Runtime.terminateExecution');
    } finally {
      await cdp.close();
    }
  });

  it('control: without credentials the endpoint rejects the listing and nothing is sent', async () => {
    const cdp = await startFakeCdpServer({ requireAuthorization: auth, listTargets: targets });
    try {
      await tryTerminateExecutionViaCdp(`http://127.0.0.1:${String(cdp.port)}`, 'T1');
      expect(cdp.upgrades).toBe(0);
      expect(cdp.frames).toEqual([]);
    } finally {
      await cdp.close();
    }
  });
});
