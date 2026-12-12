import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable } from '../actions/real-browser.test-support.js';
import { CrawlPage } from '../browser.js';
import { connectBrowser, pageTargetId } from '../connection.js';

it.skipIf(realBrowserExecutable === undefined)(
  'reads existing file and Chrome tabs without admitting new navigations to them',
  async () => {
    const { browser, stop } = await launchScratchBrowser();
    const dir = await mkdtemp(join(tmpdir(), 'bc-read-'));
    try {
      const path = join(dir, 'fixture.html');
      await writeFile(path, '<main>Existing document</main>');
      const connection = await connectBrowser(browser.url);
      const tab = connection.browser.contexts()[0].pages()[0];
      for (const url of [pathToFileURL(path).href, 'chrome://version/']) {
        await tab.goto(url);
        const id = await pageTargetId(tab);
        if (id === null || id === '') throw new Error('Missing tab id');
        const page = new CrawlPage(browser.url, id);
        expect((await page.text()).text.length).toBeGreaterThan(0);
        expect((await page.screenshot()).length).toBeGreaterThan(0);
        expect((await page.pdf()).subarray(0, 4).toString()).toBe('%PDF');
        expect(await page.cookies()).toBeInstanceOf(Array);
        expect(await page.storageGet('local')).toBeTypeOf('object');
        await expect(page.goto(url)).rejects.toThrow(/unsupported protocol/);
      }
    } finally {
      await stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
  20000,
);
