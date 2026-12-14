import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { BrowserClaw } from './browser.js';
import { cdpMessageText } from './cdp-network.js';
import { newPageCdpSession } from './cdp-session.js';
import { connectBrowser, hasCachedPlaywrightBrowserConnection } from './connection.js';
import * as pageTarget from './page-target.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);

const TOKEN = 'test-token';
const NEXT_TOKEN = 'next-token';
const SECOND_PATH = '/second';
const SECOND_TOKEN = 'second-token';
const HTTP_PATHS = new Map([
  ['/json/version', '/json/version'],
  ['/json/version/', '/json/version'],
  ['/json/list', '/json/list'],
]);
const SOCKET_PATH = /^\/devtools\/(?:browser|page)\/[\w-]+$/;

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

interface AuthProxy {
  url: string;
  refused: string[];
  dials: () => number;
  requests: () => number;
  setToken: (token: string) => void;
  dropConnections: () => void;
  /** Withhold the next client command with this method and drop every connection instead. */
  dropOnceClientSends: (method: string) => void;
  close: () => Promise<void>;
}

// Stands in for a browser endpoint that requires a bearer token on every request, with a second endpoint under a path.
// `openDiscovery` leaves the HTTP endpoints public and checks the token on socket upgrades only.
async function startAuthProxy(chromeCdpUrl: string, opts: { openDiscovery?: boolean } = {}): Promise<AuthProxy> {
  const chromeHttpBase = chromeCdpUrl.replace(/\/$/, '');
  const chromeSocketBase = chromeHttpBase.replace(/^http/, 'ws');
  const refused: string[] = [];
  const closers = new Set<() => void>();
  let dials = 0;
  let requests = 0;
  let port = 0;
  let token = TOKEN;
  let dropOn: string | undefined;
  const dropConnections = (): void => {
    for (const close of [...closers]) close();
  };
  const route = (req: IncomingMessage): { path: string; prefix: string; expected: string } => {
    const url = req.url ?? '';
    return url.startsWith(`${SECOND_PATH}/`)
      ? { path: url.slice(SECOND_PATH.length), prefix: SECOND_PATH, expected: SECOND_TOKEN }
      : { path: url, prefix: '', expected: token };
  };
  const allowed = (req: IncomingMessage, kind: string): boolean => {
    const ok = req.headers.authorization === `Bearer ${route(req).expected}`;
    if (!ok) refused.push(kind);
    return ok;
  };
  const server = createServer((req, res) => {
    requests++;
    const { path: requestPath, prefix } = route(req);
    const upstreamPath = HTTP_PATHS.get(requestPath);
    if ((opts.openDiscovery !== true && !allowed(req, 'http')) || upstreamPath === undefined) {
      res.writeHead(upstreamPath === undefined ? 404 : 401).end();
      return;
    }
    fetch(`${chromeHttpBase}${upstreamPath}`)
      .then(async (upstream) => {
        const body = (await upstream.text()).replaceAll(chromeSocketBase, `ws://127.0.0.1:${String(port)}${prefix}`);
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(body);
      })
      .catch((err: unknown) => {
        console.warn(`[browserclaw] auth proxy upstream failed: ${err instanceof Error ? err.message : String(err)}`);
        res.writeHead(502).end();
      });
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    requests++;
    const socketPath = SOCKET_PATH.exec(route(req).path)?.[0];
    if (!allowed(req, 'socket') || socketPath === undefined) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    dials += 1;
    sockets.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WebSocket(`${chromeSocketBase}${socketPath}`);
      const queued: string[] = [];
      const close = (): void => {
        closers.delete(close);
        client.terminate();
        upstream.terminate();
      };
      closers.add(close);
      client.on('message', (data) => {
        const text = cdpMessageText(data);
        if (dropOn !== undefined && (JSON.parse(text) as { method?: string }).method === dropOn) {
          dropOn = undefined;
          dropConnections();
          return;
        }
        if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
        else queued.push(text);
      });
      upstream.on('open', () => {
        for (const text of queued.splice(0)) upstream.send(text);
      });
      upstream.on('message', (data) => {
        client.send(cdpMessageText(data));
      });
      for (const end of [client, upstream]) end.on('close', close).on('error', close);
    });
  });
  port = await listen(server);
  return {
    url: `http://127.0.0.1:${String(port)}`,
    refused,
    dials: () => dials,
    requests: () => requests,
    setToken: (next) => {
      token = next;
    },
    dropConnections,
    dropOnceClientSends: (method) => {
      dropOn = method;
    },
    close: async () => {
      dropConnections();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe.skipIf(executablePath === undefined)('a dropped connection (real Chromium)', () => {
  let chrome: BrowserClaw;
  let chromePort: number;
  let userDataDir: string;
  const connected: BrowserClaw[] = [];
  const proxies: AuthProxy[] = [];

  beforeAll(async () => {
    userDataDir = mkdtempSync(path.join(tmpdir(), 'browserclaw-reconnect-'));
    const probe = createServer();
    chromePort = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    chrome = await BrowserClaw.launch({
      headless: true,
      userDataDir,
      cdpPort: chromePort,
      ssrfPolicy: { hostnameAllowlist: ['example.com'] },
      noSandbox: process.platform === 'linux',
      executablePath,
    });
  });

  afterEach(async () => {
    for (const browser of connected.splice(0))
      await browser.stop().catch((err: unknown) => {
        console.warn(`[browserclaw] cleanup stop failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    for (const proxy of proxies.splice(0)) await proxy.close();
  });

  afterAll(async () => {
    await chrome.stop().catch((err: unknown) => {
      console.warn(`[browserclaw] cleanup stop failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    rmSync(userDataDir, { recursive: true, force: true });
  });

  async function connect(): Promise<{ browser: BrowserClaw; proxy: AuthProxy }> {
    const proxy = await startAuthProxy(chrome.url);
    proxies.push(proxy);
    const browser = await BrowserClaw.connect(proxy.url, { authToken: TOKEN });
    connected.push(browser);
    return { browser, proxy };
  }

  it('reconnects to its launched Chrome when only public navigation hosts are allowed', async () => {
    const url = chrome.url;
    const { browser } = await connectBrowser(url);
    await browser.close();
    await vi.waitFor(() => {
      expect(hasCachedPlaywrightBrowserConnection(url)).toBe(false);
    });

    const page = await chrome.currentPage();
    expect(await page.evaluate('() => 1 + 1')).toBe(2);
    await expect(page.goto('http://127.0.0.1/')).rejects.toThrow();
  });

  it('stays authenticated for tab queries and after the connection is re-made', async () => {
    const { browser, proxy } = await connect();
    const page = await browser.currentPage();
    expect(await page.evaluate('() => 1 + 1')).toBe(2);
    expect(await browser.tabs()).toHaveLength(1);
    const dialsBefore = proxy.dials();

    proxy.dropConnections();

    await vi.waitFor(
      async () => {
        const again = await browser.currentPage();
        expect(await again.evaluate('() => 2 + 2')).toBe(4);
      },
      { timeout: 20_000, interval: 250 },
    );
    expect(proxy.dials()).toBeGreaterThan(dialsBefore);
    expect(proxy.refused).toEqual([]);
  }, 60_000);

  it('connects with a new token once the handle that held the old one has stopped', async () => {
    const { browser: old, proxy } = await connect();
    const oldPage = await old.currentPage();
    proxy.setToken(NEXT_TOKEN);
    proxy.dropConnections();
    await vi.waitFor(() => {
      expect(hasCachedPlaywrightBrowserConnection(proxy.url)).toBe(false);
    });
    await expect(BrowserClaw.connect(proxy.url, { authToken: NEXT_TOKEN })).rejects.toThrow('different credentials');

    await old.stop();
    const browser = await BrowserClaw.connect(proxy.url, { authToken: NEXT_TOKEN });
    connected.push(browser);
    const page = await browser.currentPage();

    await expect(old.tabs()).rejects.toThrow('stopped');
    await expect(oldPage.title()).rejects.toThrow('stopped');
    await expect(old.page(page.id).title()).rejects.toThrow('stopped');
    expect(await page.evaluate('() => 3 + 3')).toBe(6);
    expect(proxy.refused).toEqual([]);
  }, 60_000);

  it.each(['shared', 'replacement'] as const)(
    'keeps a delayed retry off a %s handle',
    async (kind) => {
      const { browser: old, proxy } = await connect();
      const shared = kind === 'shared' ? await BrowserClaw.connect(proxy.url, { authToken: TOKEN }) : undefined;
      if (shared) connected.push(shared);
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const read = vi.spyOn(pageTarget, 'pageTargetInfo').mockImplementationOnce(async () => {
        await gate;
        throw new Error('Target page, context or browser has been closed');
      });
      try {
        const pending = old.tabs();
        await vi.waitFor(() => {
          expect(read).toHaveBeenCalled();
        });
        await old.stop();
        let active = shared;
        if (!active) {
          proxy.setToken(NEXT_TOKEN);
          active = await BrowserClaw.connect(proxy.url, { authToken: NEXT_TOKEN });
          connected.push(active);
        }
        const dials = proxy.dials();
        resume();
        await expect(pending).rejects.toThrow('stopped');
        expect(await active.tabs()).toHaveLength(1);
        expect(proxy.dials()).toBe(dials);
      } finally {
        resume();
        read.mockRestore();
      }
    },
    60_000,
  );

  it('keeps each endpoint on one host and port on its own token', async () => {
    const { browser, proxy } = await connect();
    const second = await BrowserClaw.connect(`${proxy.url}${SECOND_PATH}`, { authToken: SECOND_TOKEN });
    connected.push(second);
    expect(await (await second.currentPage()).evaluate('() => 1 + 1')).toBe(2);

    proxy.dropConnections();

    await vi.waitFor(
      async () => {
        expect(await (await browser.currentPage()).evaluate('() => 2 + 2')).toBe(4);
        expect(await (await second.currentPage()).evaluate('() => 3 + 3')).toBe(6);
      },
      { timeout: 20_000, interval: 250 },
    );
    expect(proxy.refused).toEqual([]);
  }, 60_000);

  it('rejects conflicting credentials before the first concurrent connect finishes probing', async () => {
    const proxy = await startAuthProxy(chrome.url);
    proxies.push(proxy);
    const first = BrowserClaw.connect(proxy.url, { authToken: TOKEN });
    await expect(BrowserClaw.connect(proxy.url, { authToken: NEXT_TOKEN })).rejects.toThrow('different credentials');
    connected.push(await first);
    expect(proxy.refused).toEqual([]);

    const requests = proxy.requests();
    await expect(BrowserClaw.connect(proxy.url)).rejects.toThrow('different credentials');
    expect(proxy.requests()).toBe(requests);
  }, 60_000);

  it('keeps a polling operation on its originating handle when another handle shares the adapter', async () => {
    const { browser, proxy } = await connect();
    const other = await BrowserClaw.connect(proxy.url, { authToken: TOKEN });
    connected.push(other);
    const page = await browser.currentPage();
    const polling = expect(browser.waitForTab({ titleContains: 'missing tab', timeoutMs: 3000 })).rejects.toThrow(
      'stopped',
    );
    await browser.stop();
    await polling;
    await expect(page.title()).rejects.toThrow('stopped');
    expect(await other.tabs()).toHaveLength(1);
  }, 60_000);

  it('makes a new client authenticate for itself where only the socket checks the token', async () => {
    const proxy = await startAuthProxy(chrome.url, { openDiscovery: true });
    proxies.push(proxy);
    const first = await BrowserClaw.connect(proxy.url, { authToken: TOKEN });
    connected.push(first);
    const dialsBefore = proxy.dials();

    const requests = proxy.requests();
    await expect(BrowserClaw.connect(proxy.url)).rejects.toThrow('different credentials');
    await expect(BrowserClaw.connect(proxy.url, { authToken: 'wrong-token' })).rejects.toThrow('different credentials');
    expect(proxy.requests()).toBe(requests);
    expect(proxy.refused).toEqual([]);

    proxy.dropConnections();
    await vi.waitFor(() => {
      expect(hasCachedPlaywrightBrowserConnection(proxy.url)).toBe(false);
    });
    await expect(BrowserClaw.connect(proxy.url)).rejects.toThrow('different credentials');
    await expect(BrowserClaw.connect(proxy.url, { authToken: 'wrong-token' })).rejects.toThrow('different credentials');

    expect(proxy.refused).toEqual([]);
    expect(proxy.dials()).toBe(dialsBefore);
    expect(await (await first.currentPage()).evaluate('() => 2 + 2')).toBe(4);
  }, 60_000);

  it('retries a navigation the drop interrupted without an unauthenticated request', async () => {
    const { browser, proxy } = await connect();
    const page = await browser.currentPage();
    const dialsBefore = proxy.dials();

    proxy.dropConnections();
    await page.goto('about:blank');

    expect(proxy.dials()).toBeGreaterThan(dialsBefore);
    expect(proxy.refused).toEqual([]);
  }, 60_000);

  it('settles an action that is in flight when the connection drops', async () => {
    const { browser, proxy } = await connect();
    const page = await browser.currentPage();
    expect(await page.evaluate('() => 1 + 1')).toBe(2);

    proxy.dropConnections();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      page.evaluate('() => 2 + 2').then(
        () => 'answered',
        () => 'failed',
      ),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          resolve('still pending');
        }, 5000);
      }),
    ]);
    clearTimeout(timer);

    expect(outcome).not.toBe('still pending');
  }, 60_000);

  it.each<[string, string, (page: Page) => Promise<unknown>]>([
    ['creating a session', 'Target.attachToTarget', async (page) => await newPageCdpSession(page)],
    [
      'a session command',
      'Performance.getMetrics',
      async (page) => await (await newPageCdpSession(page)).send('Performance.getMetrics'),
    ],
    [
      'detaching a session',
      'Target.detachFromTarget',
      async (page) => {
        await (await newPageCdpSession(page)).detach();
      },
    ],
  ])(
    'fails %s that is outstanding when the connection drops',
    async (_name, method, run) => {
      const { proxy } = await connect();
      const page = (await connectBrowser(proxy.url, TOKEN)).browser.contexts()[0].pages()[0];

      proxy.dropOnceClientSends(method);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        run(page).then(
          () => 'answered',
          () => 'failed',
        ),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => {
            resolve('still pending');
          }, 5000);
        }),
      ]);
      clearTimeout(timer);

      expect(outcome).toBe('failed');
    },
    60_000,
  );
});
