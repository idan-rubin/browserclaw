import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, vi } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from '../actions/real-browser.test-support.js';
import { CrawlPage } from '../browser.js';
import { connectBrowser, pageTargetId } from '../connection.js';
import { NavigationRaceError } from '../errors.js';
import * as security from '../security.js';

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

it.skipIf(realBrowserExecutable === undefined)(
  'binds metadata and storage writes to the document selected before policy admission',
  async () => {
    const site = await startTestSite();
    const { browser, stop } = await launchScratchBrowser();
    try {
      site.page('/', '<title>Sample</title>');
      const page = await browser.open(site.origin + '/');
      const connection = await connectBrowser(browser.url);
      const tab = connection.browser
        .contexts()[0]
        .pages()
        .find((p) => p.url() === site.origin + '/');
      if (!tab) throw new Error('Missing test page');
      await page.storageSet('local', 'key', 'kept');
      expect(await page.title()).toBe('Sample');
      expect(await page.url()).toBe(site.origin + '/');
      const allow = security.assertBrowserNavigationResultAllowed;
      for (const operation of [
        () => page.title(),
        () => page.url(),
        () => page.storageSet('local', 'key', 'changed'),
        () => page.storageClear('local'),
      ]) {
        const admission = vi
          .spyOn(security, 'assertBrowserNavigationResultAllowed')
          .mockImplementationOnce(async (opts) => {
            await tab.reload();
            await allow(opts);
          });
        try {
          await expect(operation()).rejects.toBeInstanceOf(NavigationRaceError);
        } finally {
          admission.mockRestore();
        }
        expect(await tab.evaluate(() => localStorage.getItem('key'))).toBe('kept');
      }
    } finally {
      await stop();
      await site.close();
    }
  },
  30000,
);
