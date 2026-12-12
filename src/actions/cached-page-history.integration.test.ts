import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserClaw, CrawlPage } from '../browser.js';
import type { SnapshotOptions } from '../types.js';

import {
  launchScratchBrowser,
  realBrowserExecutable,
  startTestSite,
  type TestSite,
} from './real-browser.test-support.js';

const MARK_RESTORED = `<script>addEventListener('pageshow', (event) => { if (event.persisted) document.title = 'restored'; });</script>`;

describe.skipIf(realBrowserExecutable === undefined)(
  'history moves to pages the browser kept in its back/forward cache (real Chromium through BrowserClaw)',
  () => {
    let site: TestSite;
    let browser: BrowserClaw;
    let stop: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      site = await startTestSite();
      site.page('/plain', `<!doctype html><title>plain</title><p>plain page</p>${MARK_RESTORED}`, { cacheable: true });
      site.page('/elsewhere', `<!doctype html><title>elsewhere</title><p>elsewhere</p>${MARK_RESTORED}`, {
        cacheable: true,
      });
      site.page('/inner', '<!doctype html><title>inner</title><button>Inner button</button>', { cacheable: true });
      site.page(
        '/host-same-site',
        `<!doctype html><title>host</title><p>host page</p><iframe src="/inner" title="inner"></iframe>${MARK_RESTORED}`,
        { cacheable: true },
      );
      site.page(
        '/host-another-site',
        `<!doctype html><title>host</title><p>host page</p><iframe src="${site.crossOrigin}/inner" title="inner"></iframe>${MARK_RESTORED}`,
        { cacheable: true },
      );
      ({ browser, stop } = await launchScratchBrowser());
    }, 60_000);

    afterAll(async () => {
      await stop?.();
      await site.close();
    });

    const title = async (tab: CrawlPage): Promise<unknown> =>
      await tab.evaluate('() => document.title').catch(() => undefined);

    const restoreByPageTimer = async (tab: CrawlPage, move: 'back' | 'forward'): Promise<void> => {
      await tab.evaluate(`() => { setTimeout(() => history.${move}(), 50); }`);
      await expect.poll(() => title(tab), { timeout: 10_000 }).toBe('restored');
    };

    it('goes back to a cached page without waiting for a load that never comes', async () => {
      const tab = await browser.open(`${site.origin}/plain`);
      try {
        await tab.goto(`${site.origin}/elsewhere`);
        await tab.goBack({ timeoutMs: 5000 });
        expect(await tab.url()).toBe(`${site.origin}/plain`);
        expect(await title(tab)).toBe('restored');
      } finally {
        await browser.close(tab.id);
      }
    }, 30_000);

    it('goes forward to a cached page without waiting for a load that never comes', async () => {
      const tab = await browser.open(`${site.origin}/plain`);
      try {
        await tab.goto(`${site.origin}/elsewhere`);
        await restoreByPageTimer(tab, 'back');
        await tab.goForward({ timeoutMs: 5000 });
        expect(await tab.url()).toBe(`${site.origin}/elsewhere`);
        expect(await title(tab)).toBe('restored');
      } finally {
        await browser.close(tab.id);
      }
    }, 30_000);

    const modes: [string, SnapshotOptions][] = [
      ['ai', {}],
      ['aria refs', { mode: 'role', refsMode: 'aria' }],
    ];
    const cases = modes.flatMap(([mode, options]) =>
      (['same-site', 'another-site'] as const).map((frame) => ({ mode, options, frame })),
    );

    it.each(cases)(
      'shows the frame contents in a $mode snapshot after going back to a cached page with a frame on $frame',
      async ({ options, frame }) => {
        const tab = await browser.open(`${site.origin}/host-${frame}`);
        try {
          await tab.waitFor({ loadState: 'load' });
          expect((await tab.snapshot(options)).snapshot).toContain('Inner button');
          await tab.goto(`${site.origin}/elsewhere`);
          await tab.goBack({ timeoutMs: 5000 });
          const snapshot = (await tab.snapshot(options)).snapshot;
          expect(snapshot).toContain('host page');
          expect(snapshot).toContain('Inner button');
        } finally {
          await browser.close(tab.id);
        }
      },
      30_000,
    );

    const HOST = '<!doctype html><title>host</title><p>host page</p><iframe src="/inner" title="inner"></iframe>';

    it('control: goes back to a page with a frame that was not cached with one load', async () => {
      let loads = 0;
      site.route('/uncached-host', (_request, response) => {
        loads += 1;
        response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(HOST);
      });
      const tab = await browser.open(`${site.origin}/uncached-host`);
      try {
        await tab.waitFor({ loadState: 'load' });
        await tab.goto(`${site.origin}/elsewhere`);
        await tab.goBack({ timeoutMs: 5000 });
        expect(loads).toBe(2);
        expect((await tab.snapshot()).snapshot).toContain('Inner button');
      } finally {
        await browser.close(tab.id);
      }
    }, 30_000);

    it('control: goes back within a page that has a frame without loading it again', async () => {
      let loads = 0;
      site.route('/steps', (_request, response) => {
        loads += 1;
        response.writeHead(200, { 'content-type': 'text/html' }).end(HOST);
      });
      const tab = await browser.open(`${site.origin}/steps`);
      try {
        await tab.waitFor({ loadState: 'load' });
        await tab.evaluate(`() => { location.hash = 'second'; }`);
        expect(await tab.url()).toBe(`${site.origin}/steps#second`);
        await tab.goBack({ timeoutMs: 5000 });
        expect(await tab.url()).toBe(`${site.origin}/steps`);
        expect(loads).toBe(1);
        expect((await tab.snapshot()).snapshot).toContain('Inner button');
      } finally {
        await browser.close(tab.id);
      }
    }, 30_000);
  },
);
