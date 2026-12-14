import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright-core';

import { BrowserClaw } from '../browser.js';
import type { LaunchOptions } from '../types.js';

export const realBrowserExecutable = [
  chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

export interface TestSite {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** The same server on `localhost`, a different site, so its frames run out of process. */
  crossOrigin: string;
  /** `cacheable` leaves out `cache-control: no-store`, so the page can enter the back/forward cache. */
  page: (path: string, html: string, options?: { cacheable?: boolean }) => void;
  route: (path: string, handler: Handler) => void;
  close: () => Promise<void>;
}

export async function startTestSite(): Promise<TestSite> {
  const routes = new Map<string, Handler>();
  const open = new Set<ServerResponse>();
  const server: Server = createServer((request, response) => {
    open.add(response);
    response.on('close', () => open.delete(response));
    const path = (request.url ?? '/').split('?', 1)[0] ?? '/';
    const handler = routes.get(path);
    if (typeof handler === 'function') handler(request, response);
    else response.writeHead(404).end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    crossOrigin: `http://localhost:${String(port)}`,
    page: (path, html, options = {}) => {
      routes.set(path, (_request, response) => {
        response
          .writeHead(200, {
            'content-type': 'text/html',
            ...(options.cacheable === true ? {} : { 'cache-control': 'no-store' }),
          })
          .end(html);
      });
    },
    route: (path, handler) => {
      routes.set(path, handler);
    },
    close: async () => {
      for (const response of open) response.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

export interface ScratchBrowser {
  browser: BrowserClaw;
  cdpUrl: string;
  stop: () => Promise<void>;
}

/** A headless BrowserClaw on a scratch profile and a non-default CDP port; retries once on a port collision. */
export async function launchScratchBrowser(
  limits: Pick<
    LaunchOptions,
    'maxDownloadBytes' | 'maxTotalDownloadBytes' | 'allowedOutputRoots' | 'ssrfPolicy' | 'chromeArgs'
  > = {},
): Promise<ScratchBrowser> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'bc-faster-actions-'));
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cdpPort = 19000 + Math.floor(Math.random() * 900);
    try {
      const browser = await BrowserClaw.launch({
        ...limits,
        headless: true,
        noSandbox: process.platform === 'linux',
        executablePath: realBrowserExecutable,
        userDataDir,
        cdpPort,
        ssrfPolicy: limits.ssrfPolicy ?? { dangerouslyAllowPrivateNetwork: true },
      });
      return {
        browser,
        cdpUrl: browser.url,
        stop: async () => {
          await browser.stop();
          await rm(userDataDir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      lastError = error;
    }
  }
  await rm(userDataDir, { recursive: true, force: true });
  throw lastError;
}
