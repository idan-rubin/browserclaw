import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CrawlPage } from '../browser.js';
import type * as Connection from '../connection.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (original) => ({
  ...(await original<typeof Connection>()),
  getPageForTargetId: mocks.page,
}));

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);
const fixture = 'https://127.0.0.1';

describe.skipIf(executablePath === undefined)('visual capture with changing frames (Chromium)', () => {
  let browser: Browser;
  let page: Page;
  let target: CrawlPage;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
  });
  beforeEach(async () => {
    page = await browser.newPage();
    mocks.page.mockResolvedValue(page);
    target = new CrawlPage('test', 'target', { allowedHostnames: ['127.0.0.1'], requireAllowlistedHostnames: true });
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<main>Fixture</main>' }));
    await page.goto(fixture);
  });
  afterEach(async () => {
    await page.close();
  });
  afterAll(async () => {
    await browser.close();
  });

  it('returns successive screenshots and a PDF while an allowed ad slot refreshes', async () => {
    let changes = 0;
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) changes++;
    });
    await page.evaluate(() => {
      let slot = document.createElement('iframe');
      document.body.append(slot);
      let generation = 0;
      setInterval(() => {
        if (generation % 2 === 0) {
          const next = document.createElement('iframe');
          slot.replaceWith(next);
          slot = next;
        }
        slot.src = '/slot/' + String(generation++);
      }, 30);
    });
    for (let i = 0; i < 6; i++) {
      const image = i % 2 === 0 ? await target.screenshot() : (await target.screenshotWithLabels([])).buffer;
      expect(image.readUInt32BE(16)).toBeGreaterThan(0);
    }
    expect((await target.pdf()).toString('ascii', 0, 4)).toBe('%PDF');
    expect(changes).toBeGreaterThan(0);
  });

  it('checks child documents committed during capture even when the frame is gone at completion', async () => {
    const screenshot = page.screenshot.bind(page);
    vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
      await page.evaluate(async () => {
        const slot = document.createElement('iframe');
        const loaded = new Promise<void>((resolve) => {
          slot.addEventListener(
            'load',
            () => {
              resolve();
            },
            { once: true },
          );
        });
        slot.src = 'https://unlisted.test/fixture';
        document.body.append(slot);
        await loaded;
        slot.remove();
      });
      return await screenshot(options);
    });
    await expect(target.screenshot()).rejects.toMatchObject({ name: 'InvalidBrowserNavigationUrlError' });
    expect((await target.screenshot()).readUInt32BE(16)).toBeGreaterThan(0);
  });

  it('allows an immediate retry after the main document reloads during a screenshot', async () => {
    const screenshot = page.screenshot.bind(page);
    vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
      await page.reload();
      return await screenshot(options);
    });
    await expect(target.screenshot()).rejects.toMatchObject({
      name: 'NavigationRaceError',
      message: 'The main document changed at the same URL during capture. Retry the capture.',
    });
    expect((await target.screenshot()).readUInt32BE(16)).toBeGreaterThan(0);
  });
});
