import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { BrowserClaw } from './browser.js';
import { cdpMessageText } from './cdp-network.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);

const TOKEN = 'test-token';
const NEXT_TOKEN = 'next-token';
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
  setToken: (token: string) => void;
  dropConnections: () => void;
  close: () => Promise<void>;
}

// Stands in for a browser endpoint that requires a bearer token on every request.
async function startAuthProxy(chromePort: number): Promise<AuthProxy> {
  const refused: string[] = [];
  const closers = new Set<() => void>();
  let dials = 0;
  let port = 0;
  let token = TOKEN;
  const allowed = (req: IncomingMessage, kind: string): boolean => {
    const ok = req.headers.authorization === `Bearer ${token}`;
    if (!ok) refused.push(kind);
    return ok;
  };
  const server = createServer((req, res) => {
    const upstreamPath = HTTP_PATHS.get(req.url ?? '');
    if (!allowed(req, 'http') || upstreamPath === undefined) {
      res.writeHead(upstreamPath === undefined ? 404 : 401).end();
      return;
    }
    fetch(`http://127.0.0.1:${String(chromePort)}${upstreamPath}`)
      .then(async (upstream) => {
        const body = (await upstream.text()).replaceAll(`127.0.0.1:${String(chromePort)}`, `127.0.0.1:${String(port)}`);
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(body);
      })
      .catch((err: unknown) => {
        console.warn(`[browserclaw] auth proxy upstream failed: ${err instanceof Error ? err.message : String(err)}`);
        res.writeHead(502).end();
      });
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const socketPath = SOCKET_PATH.exec(req.url ?? '')?.[0];
    if (!allowed(req, 'socket') || socketPath === undefined) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    dials += 1;
    sockets.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WebSocket(`ws://127.0.0.1:${String(chromePort)}${socketPath}`);
      const queued: string[] = [];
      const close = (): void => {
        closers.delete(close);
        client.terminate();
        upstream.terminate();
      };
      closers.add(close);
      client.on('message', (data) => {
        const text = cdpMessageText(data);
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
    setToken: (next) => {
      token = next;
    },
    dropConnections: () => {
      for (const close of [...closers]) close();
    },
    close: async () => {
      for (const close of [...closers]) close();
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
    const proxy = await startAuthProxy(chromePort);
    proxies.push(proxy);
    const browser = await BrowserClaw.connect(proxy.url, { authToken: TOKEN });
    connected.push(browser);
    return { browser, proxy };
  }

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

  it('connects with a new token after the endpoint replaced the old one', async () => {
    const { proxy } = await connect();
    proxy.setToken(NEXT_TOKEN);
    proxy.dropConnections();

    const browser = await BrowserClaw.connect(proxy.url, { authToken: NEXT_TOKEN });
    connected.push(browser);
    const page = await browser.currentPage();

    expect(await page.evaluate('() => 3 + 3')).toBe(6);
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
});
