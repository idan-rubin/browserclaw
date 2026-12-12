import { existsSync } from 'node:fs';

import { chromium, type Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';

const { getPage } = vi.hoisted(() => ({ getPage: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: getPage,
}));
import { responseBodyViaPlaywright, waitForRequestViaPlaywright } from './response.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

it.skipIf(executablePath === undefined)(
  'captures an immediately completed response through both APIs in Chromium',
  async () => {
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      getPage.mockResolvedValue(page);
      const url = 'http://93.184.216.34/data';
      await page.route(url, (route) => route.fulfill({ contentType: 'text/plain', body: 'ready' }));
      const options = { cdpUrl: 'test', url, timeoutMs: 3000 };
      const [request, response] = await Promise.all([
        waitForRequestViaPlaywright({ ...options, method: 'GET' }),
        responseBodyViaPlaywright(options),
        page.goto(url),
      ]);
      expect(request).toMatchObject({ responseBody: 'ready', status: 200 });
      expect(response).toMatchObject({ body: 'ready', status: 200 });
    } finally {
      await browser.close();
    }
  },
);
