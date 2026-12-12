import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserClaw, CrawlPage } from '../browser.js';
import { getPageForTargetId } from '../connection.js';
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
    let cdpUrl: string;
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
      ({ browser, cdpUrl, stop } = await launchScratchBrowser());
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
      ['role', { mode: 'role' }],
    ];
    const cases = modes.flatMap(([mode, options]) =>
      (['same-site', 'another-site'] as const).map((frame) => ({ mode, options, frame })),
    );

    it.each(cases)(
      'shows the frame contents in a $mode snapshot after going back to a cached page with a frame on $frame',
      async ({ options, frame }) => {
        const tab = await browser.open(`${site.origin}/host-${frame}`);
        try {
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

    it.each(['same-site', 'another-site'] as const)(
      'diagnostics: what Playwright sees after a page with a frame on %s is restored',
      async (frame) => {
        const tab = await browser.open(`${site.origin}/host-${frame}`);
        const log = (label: string, value: unknown): void => {
          console.log(`[diag ${frame}] ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
        };
        try {
          const page = await getPageForTargetId({
            cdpUrl,
            targetId: tab.id,
            ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
          });
          const seen = async (label: string): Promise<void> => {
            log(
              `${label} playwright frames`,
              page.frames().map((entry) => entry.url()),
            );
            log(`${label} dom iframes`, await page.locator('iframe').count());
            log(`${label} readyState`, await page.evaluate(() => document.readyState));
            const session = await page.context().newCDPSession(page);
            try {
              log(`${label} cdp frame tree`, await session.send('Page.getFrameTree'));
            } finally {
              await session.detach();
            }
          };
          await seen('first load');
          await tab.goto(`${site.origin}/elsewhere`);

          const session = await page.context().newCDPSession(page);
          await session.send('Page.enable');
          session.on('Page.frameNavigated', (event) => {
            log('cdp frameNavigated', { url: event.frame.url, parent: event.frame.parentId ?? null, type: event.type });
          });
          session.on('Page.frameAttached', (event) => {
            log('cdp frameAttached', event);
          });
          session.on('Page.lifecycleEvent', (event) => {
            log('cdp lifecycleEvent', event);
          });
          await session.send('Page.setLifecycleEventsEnabled', { enabled: true });

          let started = Date.now();
          await page.goBack({ timeout: 5000, waitUntil: 'commit' }).then(
            () => {
              log('goBack to commit', `returned after ${String(Date.now() - started)}ms`);
            },
            (error: unknown) => {
              log('goBack to commit', `failed after ${String(Date.now() - started)}ms: ${String(error)}`);
            },
          );
          log('title after goBack', await page.title());
          await seen('restored');
          started = Date.now();
          await page.waitForLoadState('load', { timeout: 2000 }).then(
            () => {
              log('waitForLoadState', `returned after ${String(Date.now() - started)}ms`);
            },
            (error: unknown) => {
              log('waitForLoadState', `failed after ${String(Date.now() - started)}ms: ${String(error)}`);
            },
          );
          for (const [mode, options] of modes) log(`restored ${mode} snapshot`, (await tab.snapshot(options)).snapshot);
          await session.detach();

          await page.reload({ timeout: 5000 });
          await seen('reloaded');
          for (const [mode, options] of modes) log(`reloaded ${mode} snapshot`, (await tab.snapshot(options)).snapshot);
        } finally {
          await browser.close(tab.id);
        }
      },
      60_000,
    );
  },
);
