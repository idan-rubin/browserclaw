import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type BrowserClaw, CrawlPage } from '../browser.js';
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
      site.page(
        '/inner',
        `<!doctype html><title>inner</title>
          <input type="password" aria-label="Password" value="frame-secret">
          <button onclick="this.textContent='Clicked'">Inner button</button>`,
        { cacheable: true },
      );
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

    const changes = (['goBack', 'goForward'] as const).flatMap((move) =>
      (['removes', 'replaces', 'redirects'] as const).map((change) => ({ move, change })),
    );

    it.each(changes)(
      '$move completes when pageshow $change a cross-site frame',
      async ({ move, change }) => {
        site.page('/fresh', `<!doctype html><button onclick="this.textContent='Clicked'">Fresh button</button>`, {
          cacheable: true,
        });
        const tab = await browser.open(site.origin + '/elsewhere');
        try {
          await tab.goto(site.origin + '/host-another-site');
          await tab.waitFor({ loadState: 'load' });
          await tab.evaluate(`() => {
            window.draft = 'unsaved';
            addEventListener('pageshow', (event) => {
              if (!event.persisted) return;
              const frame = document.querySelector('iframe');
              if ('${change}' === 'removes') setTimeout(() => frame.remove(), 0);
              else if ('${change}' === 'redirects') frame.src = '/fresh';
              else {
                const fresh = document.createElement('iframe');
                fresh.src = '${site.crossOrigin}/fresh';
                setTimeout(() => frame.replaceWith(fresh), 0);
              }
            });
          }`);
          if (move === 'goBack') await tab.goto(site.origin + '/plain');
          else await tab.goBack({ timeoutMs: 3000 });
          await tab[move]({ timeoutMs: 3000 });
          expect(await title(tab)).toBe('restored');
          expect(await tab.evaluate('() => window.draft')).toBe('unsaved');
          if (change === 'removes') {
            await expect.poll(async () => (await tab.snapshot()).snapshot).not.toContain('Inner button');
            return;
          }
          await expect.poll(async () => (await tab.snapshot()).snapshot).toContain('Fresh button');
          const { refs } = await tab.snapshot();
          const ref = Object.keys(refs).find((id) => refs[id].name === 'Fresh button');
          expect.assert(ref !== undefined);
          await tab.click(ref);
          expect((await tab.snapshot()).snapshot).toContain('Clicked');
        } finally {
          await browser.close(tab.id);
        }
      },
      30_000,
    );

    it.each(['same-site', 'another-site'])(
      'attributes console and errors to a cached %s child after restore',
      async (frame) => {
        const child = frame === 'same-site' ? site.origin : site.crossOrigin;
        site.page(
          '/activity',
          '<script>addEventListener("message",()=>{console.log("restored-child-log");throw Error("restored-child-error")})</script>',
          { cacheable: true },
        );
        site.page('/activity-host', `<iframe src="${child}/activity"></iframe>${MARK_RESTORED}`, { cacheable: true });
        const tab = await browser.open(site.origin + '/activity-host');
        try {
          await tab.waitFor({ loadState: 'load' });
          await tab.goto(site.crossOrigin + '/elsewhere');
          await tab.goBack({ timeoutMs: 5000 });
          expect(await title(tab)).toBe('restored');
          await tab.evaluate('()=>frames[0].postMessage("report","*")');
          const activity = async (page: CrawlPage) => [
            (await page.consoleLogs()).some((entry) => entry.text.includes('restored-child-log')),
            (await page.pageErrors()).some((entry) => entry.message.includes('restored-child-error')),
          ];
          await expect.poll(() => activity(tab), { timeout: 3000 }).toEqual([true, true]);
          if (frame === 'another-site') {
            const restricted = new CrawlPage(browser.url, tab.id, {
              dangerouslyAllowPrivateNetwork: true,
              blockedHostnames: ['localhost'],
            });
            expect(await activity(restricted)).toEqual([false, false]);
          }
        } finally {
          await browser.close(tab.id);
        }
      },
      15000,
    );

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
          await tab.evaluate("() => { window.draft = 'unsaved'; }");
          expect((await tab.snapshot(options)).snapshot).toContain('Inner button');
          await tab.goto(`${site.origin}/elsewhere`);
          await tab.goBack({ timeoutMs: 5000 });
          expect(await title(tab)).toBe('restored');
          expect(await tab.evaluate('() => window.draft')).toBe('unsaved');
          const { snapshot, refs } = await tab.snapshot(options);
          expect(snapshot).not.toContain('frame-secret');
          expect(snapshot).toContain('[redacted]');
          expect(snapshot).toContain('host page');
          expect(snapshot).toContain('Inner button');
          const ref = Object.keys(refs).find((id) => refs[id].name === 'Inner button');
          expect.assert(ref !== undefined);
          await tab.click(ref);
          expect((await tab.snapshot(options)).snapshot).toContain('Clicked');
        } finally {
          await browser.close(tab.id);
        }
      },
      30_000,
    );

    it.each(['same-site', 'another-site'] as const)(
      'restores nested frames under a %s parent after page-initiated history navigation',
      async (frame) => {
        const origin = frame === 'same-site' ? site.origin : site.crossOrigin;
        site.page('/nested', `<!doctype html><iframe src="${origin}/host-same-site"></iframe>${MARK_RESTORED}`, {
          cacheable: true,
        });
        const tab = await browser.open(`${site.origin}/nested`);
        try {
          await tab.waitFor({ loadState: 'load' });
          expect((await tab.snapshot()).snapshot).toContain('Inner button');
          await tab.goto(`${site.origin}/elsewhere`);
          await restoreByPageTimer(tab, 'back');
          await tab.waitFor({ loadState: 'load', timeoutMs: 5000 });
          expect((await tab.snapshot()).snapshot).toContain('Inner button');
        } finally {
          await browser.close(tab.id);
        }
      },
      30_000,
    );

    it('restores a framed document on forward and keeps its state across same-document moves', async () => {
      const tab = await browser.open(site.origin + '/elsewhere');
      try {
        await tab.goto(site.origin + '/host-same-site');
        await tab.waitFor({ loadState: 'load' });
        await tab.evaluate("() => { window.draft = 'unsaved'; }");
        await tab.goBack({ timeoutMs: 5000 });
        await tab.goForward({ timeoutMs: 5000 });
        expect(await title(tab)).toBe('restored');
        expect(await tab.evaluate('() => window.draft')).toBe('unsaved');
        await tab.evaluate("() => history.pushState({}, '', '#two')");
        await tab.goBack({ timeoutMs: 5000 });
        expect(await tab.evaluate('() => window.draft')).toBe('unsaved');
        expect((await tab.snapshot()).snapshot).toContain('Inner button');
      } finally {
        await browser.close(tab.id);
      }
    }, 30_000);

    const HOST = '<!doctype html><title>host</title><p>host page</p><iframe src="/inner" title="inner"></iframe>';

    it('control: goes back to a page with a frame that was not cached with one load', async () => {
      let loads = 0;
      site.route('/uncached-host', (_request, response) => {
        loads += 1;
        response
          .writeHead(200, {
            'content-type': 'text/html',
            'cache-control': 'no-store',
            'permissions-policy': 'unload=(self)',
          })
          .end(HOST + '<script>addEventListener("unload", () => {});</script>');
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
