import type * as DnsPromises from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { BrowserClaw } from './browser.js';
import { cdpNetworkLogs, streamResponseBodyForState } from './cdp-network-log.js';
import { closeCdpSocket, fetchCdpJson, openPinnedCdpSocket } from './cdp-network.js';
import { connectOverPinnedCdp } from './cdp-transport.js';
import { getChromeWebSocketEndpoint, getChromeWebSocketUrl, isChromeReachable } from './chrome-launcher.js';
import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import { connectBrowser, disconnectBrowser } from './connection.js';
import { UnresponsiveCdpTargetError } from './errors.js';
import { ensurePageState } from './page-utils.js';
import { RESPONSE_BODY_MAX_BYTES } from './response-body.js';
import { BrowserCdpEndpointBlockedError, createPinnedLookup } from './security.js';

const { dnsMock } = vi.hoisted(() => ({ dnsMock: vi.fn() }));
vi.mock('node:dns/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof DnsPromises>()),
  lookup: dnsMock,
}));

async function httpFixture(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${String(port)}`,
    port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe('pinned CDP network', () => {
  beforeEach(async () => {
    const dns = await vi.importActual<typeof DnsPromises>('node:dns/promises');
    dnsMock.mockImplementation(dns.lookup);
  });

  afterEach(async () => {
    await disconnectBrowser();
    vi.restoreAllMocks();
    dnsMock.mockReset();
  });

  it('bounds the initial DNS lookup for both reachability and connect', async () => {
    vi.useFakeTimers();
    dnsMock.mockReturnValue(Promise.race([]));
    const url = 'https://unresolved-cdp.example.test';
    try {
      const probe = expect(isChromeReachable(url, 100)).resolves.toBe(false);
      const connect = expect(BrowserClaw.connect(url)).rejects.toThrow('Cannot connect to Chrome');
      await vi.advanceTimersByTimeAsync(100);
      await probe;
      await vi.advanceTimersByTimeAsync(2900);
      await connect;
      expect(dnsMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the configured WebSocket when only HTTP discovery is rate limited', async () => {
    const http = await httpFixture((_req, res) => {
      res.writeHead(429, { 'Retry-After': '17' }).end();
    });
    const sockets = new WebSocketServer({ server: http.server });
    try {
      const url = http.url.replace('http:', 'ws:');
      await expect(isChromeReachable(url)).resolves.toBe(true);
      await expect(getChromeWebSocketUrl(url)).resolves.toBe(url);
    } finally {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await http.close();
    }
  });

  it('returns Retry-After without redialing when discovery is rate limited after the initial probe', async () => {
    let requests = 0;
    const http = await httpFixture((_req, res) => {
      if (++requests === 1) res.end('{}');
      else res.writeHead(429, { 'Retry-After': '37' }).end();
    });
    try {
      await expect(BrowserClaw.connect(http.url)).rejects.toThrow('Wait at least 37 seconds');
      expect(requests).toBe(2);
      await expect(getChromeWebSocketUrl(http.url)).resolves.toBeNull();
    } finally {
      await http.close();
    }
  });

  it.each([
    ['17', 'Wait at least 17 seconds'],
    ['Sun, 06 Nov 1994 08:49:37 GMT', 'Wait at least 0 seconds'],
    ['Sunday, 06-Nov-94 08:49:37 GMT', 'Wait at least 0 seconds'],
    ['Sun Nov  6 08:49:37 1994', 'Wait at least 0 seconds'],
    ['Thu, 06 Nov 1994 08:49:37 GMT', 'Wait for capacity'],
    ['-1', 'Wait for capacity'],
    ['1e3', 'Wait for capacity'],
  ])('reports Retry-After %s when connecting to a rate-limited browser', async (header, advice) => {
    const http = await httpFixture((_req, res) => {
      res.writeHead(429, { 'Retry-After': header }).end();
    });
    try {
      await expect(BrowserClaw.connect(http.url)).rejects.toThrow(`Browser service rate limit reached. ${advice}`);
      await expect(isChromeReachable(http.url)).resolves.toBe(false);
    } finally {
      await http.close();
    }
  });

  it('rejects malformed UTF-8 JSON instead of replacing invalid bytes', async () => {
    const malformed = Buffer.concat([Buffer.from('{"title":"'), Buffer.from([0x80]), Buffer.from('"}')]);
    const http = await httpFixture((_req, res) => {
      res.end(malformed);
    });
    try {
      // Control: lossy decoding produces otherwise valid JSON.
      expect(JSON.parse(malformed.toString('utf8'))).toEqual({ title: '\uFFFD' });
      await expect(fetchCdpJson(http.url, { timeoutMs: 500 })).rejects.toThrow('CDP malformed JSON response');
    } finally {
      await http.close();
    }
  });

  it('drops the private base and location from malformed redirect errors', async () => {
    const http = await httpFixture((_req, res) => {
      res.writeHead(302, { Location: 'http://[fixture-query' });
      res.end();
    });
    try {
      const failure = await fetchCdpJson(`${http.url}/fixture-path?key=fixture`, { timeoutMs: 500 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toHaveProperty('message', 'Invalid CDP endpoint URL');
      expect(failure).not.toHaveProperty('input');
      expect(failure).not.toHaveProperty('base');
    } finally {
      await http.close();
    }
  });

  it('control: accepts multibyte UTF-8 split across response chunks', async () => {
    const bytes = Buffer.from('{"title":"頁面🙂"}');
    const http = await httpFixture((_req, res) => {
      for (const byte of bytes) res.write(Buffer.from([byte]));
      res.end();
    });
    try {
      await expect(fetchCdpJson(http.url, { timeoutMs: 500 })).resolves.toEqual({ title: '頁面🙂' });
    } finally {
      await http.close();
    }
  });

  it('uses the supplied validated lookup for HTTP and keeps credentials out of the request target', async () => {
    const seen: { auth?: string; host?: string; url?: string }[] = [];
    const http = await httpFixture((req, res) => {
      seen.push({ auth: req.headers.authorization, host: req.headers.host, url: req.url });
      res.end('{"ok":true}');
    });
    const lookup = createPinnedLookup({ hostname: 'pin-http.invalid', addresses: ['127.0.0.1'] });
    try {
      await expect(
        fetchCdpJson(`http://user:p%40ss@pin-http.invalid:${String(http.port)}/json/version`, {
          timeoutMs: 500,
          lookup,
        }),
      ).resolves.toEqual({ ok: true });
      expect(seen).toEqual([
        {
          auth: `Basic ${Buffer.from('user:p@ss').toString('base64')}`,
          host: `pin-http.invalid:${String(http.port)}`,
          url: '/json/version',
        },
      ]);
    } finally {
      await http.close();
    }
  });

  it('pins actual Playwright WebSocket dialing and preserves Basic authentication', async () => {
    const cdp = await startConnectionCdpServer();
    const port = new URL(cdp.httpUrl).port;
    const lookup = createPinnedLookup({ hostname: 'pin-ws.invalid', addresses: ['127.0.0.1'] });
    try {
      const browser = await connectOverPinnedCdp(
        { url: `ws://user:pass@pin-ws.invalid:${port}/devtools/browser/x`, lookup },
        { timeoutMs: 1000 },
      );
      expect(browser.isConnected()).toBe(true);
      expect(cdp.authSeen).toContain(`Basic ${Buffer.from('user:pass').toString('base64')}`);
      await browser.close();
    } finally {
      await cdp.close();
    }
  });

  it('accepts a large internal response body over a direct WebSocket', async () => {
    const cdp = await startConnectionCdpServer({ bufferedData: Buffer.alloc(7 * 1024 * 1024, 97).toString('base64') });
    try {
      const browser = await connectOverPinnedCdp(
        { url: cdp.httpUrl.replace('http:', 'ws:') + '/devtools/browser/x' },
        { timeoutMs: 3000 },
      );
      const log = cdpNetworkLogs.get(browser);
      if (!log) throw new Error('Expected a network log');
      const state = ensurePageState(new EventEmitter() as unknown as Page);
      const sessionId = 'main';
      log.receive({
        method: 'Target.attachedToTarget',
        params: { sessionId, targetInfo: { type: 'page', targetId: 'tab' } },
      });
      log.bind('tab', state);
      const capture = streamResponseBodyForState(state, { maxChars: 16, matches: () => true });
      if (!capture) throw new Error('Expected body capture');
      const requestId = 'body';
      log.receive({
        method: 'Network.requestWillBeSent',
        sessionId,
        params: { requestId, request: { method: 'GET', url: 'https://example.test/body' }, type: 'XHR' },
      });
      log.receive({ method: 'Network.responseReceived', sessionId, params: { requestId, response: { status: 200 } } });
      log.receive({ method: 'Network.loadingFinished', sessionId, params: { requestId } });
      await expect(capture.result).resolves.toEqual({ body: 'a'.repeat(16), truncated: true });
      expect(browser.isConnected()).toBe(true);
      await browser.close();
    } finally {
      await cdp.close();
    }
  });

  it('clamps Playwright response buffering before Chromium can return a bulk body', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const browser = await connectOverPinnedCdp(
        { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 1000 },
      );
      const session = await browser.newBrowserCDPSession();
      await session.send('Network.enable', {
        maxResourceBufferSize: RESPONSE_BODY_MAX_BYTES * 2,
        maxPostDataSize: 123,
      });
      const command = cdp.frames
        .slice()
        .reverse()
        .find((frame) => frame.method === 'Network.enable');
      expect(command?.params).toEqual({
        maxResourceBufferSize: RESPONSE_BODY_MAX_BYTES,
        maxPostDataSize: 123,
      });
      await session.detach();
      await browser.close();
    } finally {
      await cdp.close();
    }
  });

  it('gives explicit mixed-case authorization priority over URL credentials on HTTP and WebSocket', async () => {
    const cdp = await startConnectionCdpServer();
    const url = cdp.httpUrl.replace('http://', 'http://user:pass@');
    try {
      await fetchCdpJson(`${url}/json/version`, { timeoutMs: 500, headers: { authorization: 'Bearer explicit-http' } });
      const socket = await openPinnedCdpSocket(
        { url: `${url.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 500, headers: { aUtHoRiZaTiOn: 'Bearer explicit-ws' } },
      );
      closeCdpSocket(socket);
      expect(cdp.authSeen).toEqual(['Bearer explicit-http', 'Bearer explicit-ws']);
    } finally {
      await cdp.close();
    }
  });

  it('resumes and detaches contextless auto-attached targets without exposing them to Playwright', async () => {
    const cdp = await startConnectionCdpServer({ contextlessTarget: true });
    try {
      const browser = await connectOverPinnedCdp(
        { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 1000 },
      );
      await vi.waitFor(() => {
        expect(cdp.frames.some((frame) => frame.method === 'Target.detachFromTarget')).toBe(true);
      });
      expect(cdp.frames.find((frame) => frame.method === 'Runtime.runIfWaitingForDebugger')?.sessionId).toBe(
        'contextless',
      );
      expect(browser.isConnected()).toBe(true);
      await browser.close();
    } finally {
      await cdp.close();
    }
  });

  it('names the page target that never answered initialization instead of a bare timeout', async () => {
    const cdp = await startConnectionCdpServer({ unresponsive: 'page-target' });
    try {
      const connecting = connectOverPinnedCdp(
        { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 700 },
      );
      await expect(connecting).rejects.toBeInstanceOf(UnresponsiveCdpTargetError);
      await expect(connecting).rejects.toMatchObject({ targetIds: ['HUNG-TARGET'] });
      expect(cdp.frames.some((frame) => frame.sessionId === 'hung-session')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('keeps a plain, retryable timeout when a slow handshake left the page target little of the attempt', async () => {
    const cdp = await startConnectionCdpServer({ unresponsive: 'page-target', handshakeDelayMs: 500 });
    try {
      const failure = await connectOverPinnedCdp(
        { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 700 },
      ).catch((error: unknown) => error);
      expect(cdp.frames.some((frame) => frame.sessionId === 'hung-session')).toBe(true);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(UnresponsiveCdpTargetError);
      expect((failure as Error).message).toMatch(/timeout/i);
    } finally {
      await cdp.close();
    }
  });

  it('control: a timeout with no pending page target stays a plain timeout', async () => {
    const cdp = await startConnectionCdpServer({ unresponsive: 'browser' });
    try {
      const failure = await connectOverPinnedCdp(
        { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
        { timeoutMs: 700 },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(UnresponsiveCdpTargetError);
      expect((failure as Error).message).toMatch(/timeout/i);
    } finally {
      await cdp.close();
    }
  });

  it.each([{}, { sessionId: '' }])(
    'discards contextless targets with unusable session IDs: %j',
    async (contextlessTarget) => {
      const cdp = await startConnectionCdpServer({ contextlessTarget });
      try {
        const browser = await connectOverPinnedCdp(
          { url: `${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/x` },
          { timeoutMs: 1000 },
        );
        // A subsequent round trip proves malformed events did not reach Playwright
        // and abort the connection; valid responses still pass through the filter.
        const session = await browser.newBrowserCDPSession();
        await expect(session.send('Browser.getVersion')).resolves.toMatchObject({ product: 'Chrome/150.0.0.0' });
        expect(browser.isConnected()).toBe(true);
        expect(cdp.frames.some((frame) => frame.method === 'Runtime.runIfWaitingForDebugger')).toBe(false);
        expect(cdp.frames.some((frame) => frame.method === 'Target.detachFromTarget')).toBe(false);
        await browser.close();
      } finally {
        await cdp.close();
      }
    },
  );

  it('does not double the deadline for credentialed discovery fallback', async () => {
    let requests = 0;
    const source = await httpFixture((_req, res) => {
      requests += 1;
      res.writeHead(200);
      res.write('{');
    });
    try {
      const started = Date.now();
      await expect(getChromeWebSocketUrl(source.url, 50, 'token')).resolves.toBeNull();
      expect(requests).toBe(1);
      expect(Date.now() - started).toBeLessThan(300);
    } finally {
      await source.close();
    }
  });

  it('bounds policy DNS resolution inside endpoint discovery', async () => {
    dnsMock.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    await expect(getChromeWebSocketUrl('http://dns-hangs.invalid:9222', 30, undefined, {})).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(300);
  });

  it('enforces the default CDP policy before probing a configured private address', async () => {
    await expect(BrowserClaw.connect('http://192.168.1.100:9222')).rejects.toBeInstanceOf(
      BrowserCdpEndpointBlockedError,
    );
  });

  it('carries the policy-validated DNS answer through discovery and Playwright without a dial-time lookup', async () => {
    const cdp = await startConnectionCdpServer();
    // A permissive private endpoint policy is intentional for this local fixture.
    // Every validation lookup succeeds; an unpinned native dial cannot resolve this host.
    dnsMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    try {
      const url = cdp.httpUrl.replace('127.0.0.1', 'pin-end-to-end.invalid');
      const connected = await connectBrowser(url, 'wire-token', { dangerouslyAllowPrivateNetwork: true });
      expect(connected.browser.isConnected()).toBe(true);
      expect(dnsMock).toHaveBeenCalled();
      expect(cdp.authSeen.every((auth) => auth === 'Bearer wire-token')).toBe(true);
      expect(cdp.connections).toBe(1);
    } finally {
      await disconnectBrowser();
      await cdp.close();
    }
  });

  it('blocks a rebinding answer during a later policy check before any private endpoint dial', async () => {
    const cdp = await startConnectionCdpServer();
    dnsMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    try {
      await expect(
        connectBrowser(cdp.httpUrl.replace('127.0.0.1', 'rebind-check.invalid'), undefined, {}),
      ).rejects.toThrow();
      expect(cdp.connections).toBe(0);
      expect(cdp.authSeen).toHaveLength(0);
    } finally {
      await cdp.close();
    }
  });

  it('rejects cross-authority HTTP redirects before connecting to the destination', async () => {
    let forbiddenRequests = 0;
    const forbidden = await httpFixture((_req, res) => {
      forbiddenRequests += 1;
      res.end('{}');
    });
    const source = await httpFixture((_req, res) => {
      res.writeHead(302, { location: forbidden.url });
      res.end();
    });
    try {
      await expect(fetchCdpJson(source.url, { timeoutMs: 500 })).rejects.toThrow('redirect changed authority');
      expect(forbiddenRequests).toBe(0);
    } finally {
      await source.close();
      await forbidden.close();
    }
  });

  it('control: follows same-authority HTTP redirects with authentication intact', async () => {
    const auth: string[] = [];
    const source = await httpFixture((req, res) => {
      auth.push(req.headers.authorization ?? '');
      if (req.url === '/start') {
        res.writeHead(302, { location: '/json/version' });
        res.end();
      } else res.end('{"ok":true}');
    });
    try {
      await expect(
        fetchCdpJson(`${source.url}/start`, { timeoutMs: 500, headers: { Authorization: 'Bearer test' } }),
      ).resolves.toEqual({ ok: true });
      expect(auth).toEqual(['Bearer test', 'Bearer test']);
    } finally {
      await source.close();
    }
  });

  it.each(['/json/version', '/json/version/'])(
    'remembers a redirect at %s when authenticated discovery needs the trailing slash',
    async (redirectFrom) => {
      const source = await httpFixture((req, res) => {
        if (req.url === redirectFrom) {
          res.writeHead(302, { location: `/gateway${redirectFrom}` });
        } else if (req.url?.endsWith('/version/') === true && req.headers.authorization === 'Bearer test') {
          res.end(
            JSON.stringify({
              webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/test',
              'File-Path-Style': 'windows',
            }),
          );
          return;
        } else {
          res.writeHead(404);
        }
        res.end();
      });
      try {
        await expect(getChromeWebSocketEndpoint(source.url, 500, 'test')).resolves.toMatchObject({
          url: `${source.url.replace('http:', 'ws:')}/devtools/browser/test`,
          discoveryRedirected: true,
          filePathStyle: 'windows',
        });
      } finally {
        await source.close();
      }
    },
  );

  it('bounds full response consumption even after successful headers', async () => {
    const source = await httpFixture((_req, res) => {
      res.writeHead(200);
      res.write('{');
    });
    try {
      const started = Date.now();
      await expect(fetchCdpJson(source.url, { timeoutMs: 40 })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      await source.close();
    }
  });

  it('rejects oversized response bodies', async () => {
    const source = await httpFixture((_req, res) => {
      res.end(`"${'x'.repeat(16 * 1024 * 1024)}"`);
    });
    try {
      await expect(fetchCdpJson(source.url, { timeoutMs: 1000 })).rejects.toThrow(/exceeds|aborted/);
    } finally {
      await source.close();
    }
  });

  it('rejects cross-port WebSocket redirects before any destination connection', async () => {
    let forbiddenRequests = 0;
    const forbidden = await httpFixture((_req, res) => {
      forbiddenRequests += 1;
      res.end();
    });
    const source = await httpFixture((_req, res) => {
      res.writeHead(302, { location: forbidden.url.replace('http:', 'ws:') });
      res.end();
    });
    try {
      await expect(
        openPinnedCdpSocket({ url: source.url.replace('http:', 'ws:') }, { timeoutMs: 500 }),
      ).rejects.toThrow('redirect changed authority');
      expect(forbiddenRequests).toBe(0);
    } finally {
      await source.close();
      await forbidden.close();
    }
  });

  it('control: follows a same-authority WebSocket redirect with credentials', async () => {
    const auth: string[] = [];
    const onRedirect = vi.fn();
    const source = await httpFixture((req, res) => {
      auth.push(req.headers.authorization ?? '');
      res.writeHead(302, { location: '/socket' });
      res.end();
    });
    const sockets = new WebSocketServer({ noServer: true });
    source.server.on('upgrade', (req, socket, head) => {
      if (req.url === '/socket') {
        auth.push(req.headers.authorization ?? '');
        sockets.handleUpgrade(req, socket, head, (ws) => {
          sockets.emit('connection', ws, req);
        });
      } else {
        auth.push(req.headers.authorization ?? '');
        socket.end('HTTP/1.1 302 Found\r\nLocation: /socket\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      }
    });
    try {
      const socket = await openPinnedCdpSocket(
        { url: `${source.url.replace('http:', 'ws:')}/start` },
        { timeoutMs: 500, headers: { Authorization: 'Bearer socket' }, onRedirect },
      );
      expect(auth).toEqual(['Bearer socket', 'Bearer socket']);
      expect(onRedirect).toHaveBeenCalledOnce();
      closeCdpSocket(socket);
    } finally {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await source.close();
    }
  });

  it('bounds the whole WebSocket handshake when the endpoint drips header bytes under the idle timeout', async () => {
    const source = await httpFixture((_req, res) => {
      res.end();
    });
    const dripping = new Set<Duplex>();
    source.server.on('upgrade', (_req, socket) => {
      dripping.add(socket);
      socket.on('error', () => undefined);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nX-Drip: ');
      const drip = setInterval(() => {
        socket.write('a');
      }, 20);
      socket.once('close', () => {
        clearInterval(drip);
      });
    });
    try {
      const started = Date.now();
      await expect(
        openPinnedCdpSocket({ url: source.url.replace('http:', 'ws:') }, { timeoutMs: 200 }),
      ).rejects.toThrow('CDP WebSocket handshake timed out');
      expect(Date.now() - started).toBeLessThan(1000);
      expect(dripping.size).toBe(1);
    } finally {
      for (const socket of dripping) socket.destroy();
      await source.close();
    }
  });
});
