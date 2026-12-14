import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import type { Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from '../actions/real-browser.test-support.js';
import { connectBrowser, pageTargetId } from '../connection.js';

import {
  getConsoleMessagesViaPlaywright,
  getPageErrorsViaPlaywright,
  getNetworkRequestsViaPlaywright,
} from './activity.js';
import { responseBodyViaPlaywright, waitForRequestViaPlaywright } from './response.js';

async function launch() {
  const { browser, stop } = await launchScratchBrowser();
  try {
    const connection = await connectBrowser(browser.url);
    const page = connection.browser.contexts()[0].pages()[0];
    const targetId = await pageTargetId(page);
    if (targetId === null || targetId === '') throw new Error('Missing fixture tab id');
    return { page, stop, cdpUrl: browser.url, targetId };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function captureDuring<T>(
  page: Page,
  trigger: () => Promise<unknown>,
  count: number,
  capture: () => Promise<T>,
): Promise<T> {
  const waiting = vi.spyOn(page, 'waitForResponse');
  const result = capture();
  try {
    await Promise.race([
      result,
      vi.waitFor(
        () => {
          expect(waiting).toHaveBeenCalledTimes(count);
        },
        { timeout: 3000 },
      ),
    ]);
    await trigger();
    return await result;
  } finally {
    waiting.mockRestore();
  }
}

async function captureNavigation<T>(page: Page, url: string, count: number, capture: () => Promise<T>): Promise<T> {
  return await captureDuring(page, () => page.goto(url), count, capture);
}

it.skipIf(realBrowserExecutable === undefined)(
  'captures an immediately completed response through both APIs in Chromium',
  async () => {
    const { page, stop, cdpUrl, targetId } = await launch();
    const site = await startTestSite();
    try {
      const url = `${site.origin}/data`;
      site.route('/data', (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' }).end('ready');
      });
      const options = { cdpUrl, targetId, url, timeoutMs: 3000, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } };
      const [request, response] = await captureNavigation(page, url, 2, () =>
        Promise.all([waitForRequestViaPlaywright({ ...options, method: 'GET' }), responseBodyViaPlaywright(options)]),
      );
      expect(request).toMatchObject({ responseBody: 'ready', status: 200 });
      expect(response).toMatchObject({ body: 'ready', status: 200 });
    } finally {
      await stop();
      await site.close();
    }
  },
);

it.skipIf(realBrowserExecutable === undefined)(
  'captures a measured disk-cache response through both APIs without replaying it',
  async () => {
    const { page, stop, cdpUrl, targetId } = await launch();
    const site = await startTestSite();
    try {
      const url = `${site.origin}/cached`;
      const text = 'cached 🧭 text';
      const compressed = gzipSync(text);
      let hits = 0;
      site.page('/', '<h1>Ready</h1>');
      site.route('/cached', (_request, response) => {
        hits++;
        response
          .writeHead(200, {
            'cache-control': 'public, max-age=3600',
            'content-encoding': 'gzip',
            'content-length': compressed.length,
            'content-type': 'text/plain; charset=utf-8',
          })
          .end(compressed);
      });
      await page.goto(site.origin);
      const fetchText = () => page.evaluate(async () => (await fetch('/cached')).text());
      expect(await fetchText()).toBe(text);
      const observer = await page.context().newCDPSession(page);
      let diskHit = false;
      observer.on('Network.responseReceived', ({ response }) => {
        if (response.url === url) diskHit = response.fromDiskCache === true;
      });
      await observer.send('Network.enable');
      const options = { cdpUrl, targetId, url, timeoutMs: 3000, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } };
      const [body, request] = await captureDuring(page, fetchText, 2, () =>
        Promise.all([responseBodyViaPlaywright({ ...options, maxChars: 9 }), waitForRequestViaPlaywright(options)]),
      );
      await observer.detach();
      expect(diskHit).toBe(true);
      expect(hits).toBe(1);
      expect(body).toMatchObject({ status: 200, body: 'cached 🧭', truncated: true });
      expect(request).toMatchObject({ status: 200, responseBody: text, truncated: false });
    } finally {
      await stop();
      await site.close();
    }
  },
);

it.skipIf(realBrowserExecutable === undefined).each(['GET', 'OPTIONS'])(
  'captures the requested %s response after a Chromium CORS preflight',
  async (method) => {
    const { page, stop, cdpUrl, targetId } = await launch();
    const site = await startTestSite();
    try {
      const url = `${site.crossOrigin}/cors`;
      const requests: string[] = [];
      site.page('/', `<script>fetch('${url}', {method: '${method}', headers: {'x-sample': '1'}})</script>`);
      site.route('/cors', (request, response) => {
        const preflight = request.headers['access-control-request-method'] !== undefined;
        requests.push(preflight ? 'preflight' : (request.method ?? ''));
        response
          .writeHead(preflight ? 204 : 200, {
            'access-control-allow-origin': site.origin,
            'access-control-allow-headers': 'x-sample',
            'access-control-allow-methods': 'GET, OPTIONS',
            'content-type': 'text/plain',
          })
          .end(preflight ? '' : 'accepted');
      });
      const options = { cdpUrl, targetId, url, timeoutMs: 3000, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } };
      const [body, request, filtered] = await captureNavigation(page, site.origin, 3, () =>
        Promise.all([
          responseBodyViaPlaywright(options),
          waitForRequestViaPlaywright(options),
          waitForRequestViaPlaywright({ ...options, method }),
        ]),
      );
      expect(requests).toEqual(['preflight', method]);
      expect(body).toMatchObject({ status: 200, body: 'accepted' });
      for (const result of [request, filtered])
        expect(result).toMatchObject({ method, status: 200, responseBody: 'accepted' });
    } finally {
      await stop();
      await site.close();
    }
  },
);

it.skipIf(realBrowserExecutable === undefined)(
  'refuses a response from a loopback server unless the policy allows private addresses',
  async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('internal');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/data`;
    const { page, stop, cdpUrl, targetId } = await launch();
    try {
      const options = { cdpUrl, targetId, url, timeoutMs: 3000 };
      const refused = await captureNavigation(page, url, 1, () =>
        responseBodyViaPlaywright(options).then(
          () => 'captured',
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        ),
      );
      expect(refused).toContain('internal/loopback address blocked');

      const allowed = await captureNavigation(page, url, 1, () =>
        responseBodyViaPlaywright({ ...options, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } }),
      );
      expect(allowed).toMatchObject({ body: 'internal', status: 200 });
    } finally {
      await stop();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

it.skipIf(realBrowserExecutable === undefined)('filters the producing frame after it disappears', async () => {
  const { page, stop, cdpUrl, targetId } = await launch();
  const site = await startTestSite();
  try {
    site.page(
      '/',
      `<script>console.log('top-log');throw Error('top-error')</script><iframe src="${site.crossOrigin}/child"></iframe>`,
    );
    site.page('/child', `<script>console.log('child-log');throw Error('child-error')</script>`);
    await page.goto(site.origin);
    await page.locator('iframe').evaluate((node) => {
      node.remove();
    });
    const read = async (blockedHostnames: string[]) => {
      const opts = { cdpUrl, targetId, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true, blockedHostnames } };
      return JSON.stringify(
        await Promise.all([
          getConsoleMessagesViaPlaywright(opts),
          getPageErrorsViaPlaywright(opts),
          getNetworkRequestsViaPlaywright(opts),
        ]),
      );
    };
    const all = await read([]);
    const filtered = await read(['localhost']);
    for (const value of ['child-log', 'child-error', '/child']) {
      expect(all).toContain(value);
      expect(filtered).not.toContain(value);
    }
    for (const value of ['top-log', 'top-error', site.origin]) expect(filtered).toContain(value);
  } finally {
    await stop();
    await site.close();
  }
});
