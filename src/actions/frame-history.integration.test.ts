import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserClaw, CrawlPage } from '../browser.js';

import {
  launchScratchBrowser,
  realBrowserExecutable,
  startTestSite,
  type TestSite,
} from './real-browser.test-support.js';

async function navigateChild(tab: CrawlPage): Promise<void> {
  await tab.waitFor({ loadState: 'load' });
  await tab.evaluate(`() => new Promise(resolve => {
    const frame = document.querySelector('iframe');
    frame.onload = () => resolve(true);
    frame.src = '/second';
  })`);
}

describe.skipIf(realBrowserExecutable === undefined)('frame navigation in Chromium', () => {
  let site: TestSite;
  let browser: BrowserClaw;
  let stop: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    site = await startTestSite();
    site.page('/first', '<input aria-label="First" value="first">');
    site.page('/second', '<input aria-label="Second" value="second"><input type="password" value="frame-secret">');
    site.page('/cross', `<iframe src="${site.crossOrigin}/first"></iframe>`);
    site.page('/same', '<iframe src="/first"></iframe>');
    ({ browser, stop } = await launchScratchBrowser());
  }, 60_000);
  afterAll(async () => {
    await stop?.();
    await site.close();
  });

  it('expires the old refs when a cross-site frame becomes same-site', async () => {
    const tab = await browser.open(site.origin + '/cross');
    try {
      await tab.waitFor({ loadState: 'load' });
      const { refs } = await tab.snapshot();
      const old = Object.keys(refs).find((id) => refs[id].name === 'First');
      expect.assert(old !== undefined);
      await navigateChild(tab);
      const { snapshot } = await tab.snapshot();
      expect(snapshot).toContain('Second');
      expect(snapshot).toContain('[redacted]');
      expect(snapshot).not.toContain('frame-secret');
      await expect(tab.click(old)).rejects.toThrow(/stale ref/i);
      expect((await tab.snapshot()).snapshot).toContain('Second');
    } finally {
      await browser.close(tab.id);
    }
  }, 15_000);

  it.each(['/same', '/cross'])(
    'moves back and forward through frame history alone on %s',
    async (path) => {
      const tab = await browser.open(site.origin + path);
      try {
        await navigateChild(tab);
        await tab.goBack({ timeoutMs: 3000 });
        expect((await tab.snapshot()).snapshot).toContain('First');
        await tab.goForward({ timeoutMs: 3000 });
        expect((await tab.snapshot()).snapshot).toContain('Second');
        expect(await tab.url()).toBe(site.origin + path);
      } finally {
        await browser.close(tab.id);
      }
    },
    15_000,
  );

  it('follows a history entry within a child document', async () => {
    const tab = await browser.open(site.origin + '/same');
    try {
      await tab.waitFor({ loadState: 'load' });
      await tab.evaluate(`() => document.querySelector('iframe').contentWindow.history.pushState({}, '', '#step')`);
      const hash = async () => await tab.evaluate(`() => document.querySelector('iframe').contentWindow.location.hash`);
      expect(await hash()).toBe('#step');
      await tab.goBack({ timeoutMs: 3000 });
      expect(await hash()).toBe('');
      await tab.goForward({ timeoutMs: 3000 });
      expect(await hash()).toBe('#step');
    } finally {
      await browser.close(tab.id);
    }
  }, 15_000);
});
