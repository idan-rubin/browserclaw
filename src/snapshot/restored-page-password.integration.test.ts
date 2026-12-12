import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  launchScratchBrowser,
  realBrowserExecutable,
  startTestSite,
  type TestSite,
} from '../actions/real-browser.test-support.js';
import type { BrowserClaw } from '../browser.js';
import type { SnapshotOptions } from '../types.js';

const SECRET = 'hunter2-secret';
const SIGN_IN = `<!doctype html><title>sign in</title>
  <input aria-label="Password" type="password" value="${SECRET}">
  <input aria-label="City" value="Lisbon-visible">
  <script>
    addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      const field = document.querySelector('input');
      field.removeAttribute('data-bc-password');
      field.type = 'text';
      document.title = 'restored';
    });
  </script>`;

const FRAMED_SIGN_IN = `<!doctype html><title>framed sign in</title>
  <iframe src="/sign-in"></iframe>
  <script>
    addEventListener('pageshow', (event) => {
      if (event.persisted) document.title = 'restored';
    });
  </script>`;

describe.skipIf(realBrowserExecutable === undefined)(
  'a password page restored by going back (real Chromium through BrowserClaw)',
  () => {
    let site: TestSite;
    let browser: BrowserClaw;
    let stop: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      site = await startTestSite();
      site.page('/sign-in', SIGN_IN, { cacheable: true });
      site.page('/framed-sign-in', FRAMED_SIGN_IN, { cacheable: true });
      site.page('/elsewhere', '<!doctype html><title>elsewhere</title><p>elsewhere</p>', { cacheable: true });
      ({ browser, stop } = await launchScratchBrowser());
    }, 60_000);

    afterAll(async () => {
      await stop?.();
      await site.close();
    });

    const modes: [string, SnapshotOptions][] = [
      ['ai', {}],
      ['aria refs', { mode: 'role', refsMode: 'aria' }],
      ['role', { mode: 'role' }],
    ];
    const places = [
      { where: 'a page', path: '/sign-in', field: 'document.querySelector("input")', modes },
      {
        where: 'a frame of a page',
        path: '/framed-sign-in',
        field: 'document.querySelector("iframe").contentDocument.querySelector("input")',
        modes: modes.slice(0, 2),
      },
    ];
    const cases = places.flatMap(({ modes: covered, ...place }) =>
      covered.flatMap(([mode, options]) =>
        (['the same site', 'another site'] as const).map((next) => ({ ...place, mode, options, next })),
      ),
    );

    it.each(cases)(
      'stays masked in a $mode snapshot of $where after a snapshot of a page on $next, when the restored page shows the password',
      async ({ path, field, options, next }) => {
        const tab = await browser.open(`${site.origin}${path}`);
        try {
          expect((await tab.snapshot(options)).snapshot).not.toContain(SECRET);

          await tab.goto(`${next === 'the same site' ? site.origin : site.crossOrigin}/elsewhere`);
          expect((await tab.snapshot(options)).snapshot).toContain('elsewhere');

          await tab.evaluate('() => { setTimeout(() => history.back(), 50); }');
          await expect
            .poll(() => tab.evaluate(`() => document.title + ' ' + ${field}.type`).catch(() => undefined), {
              timeout: 10_000,
            })
            .toBe('restored text');
          const restored = (await tab.snapshot(options)).snapshot;
          expect(restored).not.toContain(SECRET);
          expect(restored).toContain('[redacted]');
          expect(restored).toContain('Lisbon-visible');
        } finally {
          await browser.close(tab.id);
        }
      },
      30_000,
    );
  },
);
