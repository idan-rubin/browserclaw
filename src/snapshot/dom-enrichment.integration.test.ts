/**
 * Integration test for DOM enrichment — exercises the real page.evaluate path
 * against a headless Chromium and verifies:
 *
 *   1. Icon-only buttons (no accessible name, only an `id`) are discovered
 *   2. Elements in open shadow roots are discovered
 *   3. `data-bc-ref` stamps persist across scans, and a copied stamp never names
 *      two elements
 *   4. Enriched refs resolve to real locators that can click through to
 *      handler invocation (proving end-to-end that the selector is correct)
 *
 * Skipped automatically if `playwright-core`'s Chromium binary is not installed.
 */

import { existsSync } from 'node:fs';

import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CrawlPage } from '../browser.js';
import type * as Connection from '../connection.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
}));

import { snapshotAi } from './ai-snapshot.js';
import { enrichSnapshotFromDom, mergeSnapshotWithEnrichment } from './dom-enrichment.js';

const ICON_BUTTON_PAGE = [
  '<!doctype html><html><body>',
  '<button id="settings-btn" onclick="window.__clicks = (window.__clicks || 0) + 1">x</button>',
  '<button aria-label="Save">Save</button>',
  '<button></button>',
  '<button id="hidden-btn" style="display:none">h</button>',
  '</body></html>',
].join('');

const SHADOW_DOM_PAGE = [
  '<!doctype html><html><body>',
  '<div id="host"></div>',
  '<script>',
  "const host = document.getElementById('host');",
  "const root = host.attachShadow({ mode: 'open' });",
  "const btn = document.createElement('button');",
  "btn.id = 'shadow-btn';",
  "btn.textContent = 'S';",
  "btn.addEventListener('click', () => { window.__shadowClicks = (window.__shadowClicks || 0) + 1; });",
  'root.appendChild(btn);',
  '</script>',
  '</body></html>',
].join('');

const MIRRORED_VALUE_PAGE = [
  '<!doctype html><html><body>',
  '<input id="pw" type="password" data-typed="">',
  '<input id="otp" autocomplete="one-time-code" data-typed="">',
  '<input id="city" data-typed="">',
  '<script>',
  "for (const el of document.querySelectorAll('input')) el.addEventListener('input', () => { el.dataset.typed = el.value; });",
  '</script>',
  '</body></html>',
].join('');

const STALE_SHADOW_STAMP_PAGE = [
  '<!doctype html><html><body>',
  '<div id="host"></div>',
  '<input id="otp" autocomplete="one-time-code" data-typed="">',
  '<input id="city" data-typed="">',
  '<script>',
  "for (const el of document.querySelectorAll('input')) el.addEventListener('input', () => { el.dataset.typed = el.value; });",
  "document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id=\"inner\">S</button>';",
  '</script>',
  '</body></html>',
].join('');

function dataUrl(html: string): string {
  return `data:text/html;base64,${Buffer.from(html).toString('base64')}`;
}

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const d = executablePath !== undefined ? describe : describe.skip;

d('enrichSnapshotFromDom (integration)', () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser.close();
  });

  it('discovers icon-only buttons identified by id only', async () => {
    await page.goto(dataUrl(ICON_BUTTON_PAGE));
    const { lines, refs } = await enrichSnapshotFromDom(page);

    const ids = Object.values(refs).map((r) => r.selector);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^\[data-bc-ref="e\d+"\]$/);

    const settingsLine = lines.find((l) => l.includes('settings-btn'));
    expect(settingsLine).toBeDefined();

    expect(lines.find((l) => l.includes('hidden-btn'))).toBeUndefined();
    expect(lines.filter((l) => l.startsWith('- button')).length).toBe(1);
  });

  it('traverses open shadow roots', async () => {
    await page.goto(dataUrl(SHADOW_DOM_PAGE));
    const { lines } = await enrichSnapshotFromDom(page);
    const shadowLine = lines.find((l) => l.includes('shadow-btn'));
    expect(shadowLine).toBeDefined();
  });

  it("keeps an element's stamp and ref across scans", async () => {
    await page.goto(dataUrl(ICON_BUTTON_PAGE));

    const first = Object.keys((await enrichSnapshotFromDom(page)).refs);
    expect(await page.evaluate(() => document.querySelectorAll('[data-bc-ref]').length)).toBe(1);

    const second = Object.keys((await enrichSnapshotFromDom(page)).refs);
    expect(second).toEqual(first);
    expect(await page.evaluate(() => document.querySelectorAll('[data-bc-ref]').length)).toBe(1);
  });

  it('gives fresh refs to elements sharing a copied stamp and removes stamps it never issued', async () => {
    await page.goto(dataUrl('<button id="a">A</button><button id="b">B</button><button id="c">C</button>'));
    const first = await enrichSnapshotFromDom(page);
    const refA = first.items.find((item) => item.line.includes('[id="a"]'))?.ref ?? '';
    await page.evaluate((ref) => {
      document.getElementById('b')?.setAttribute('data-bc-ref', ref);
      document.getElementById('c')?.setAttribute('data-bc-ref', 'e999999');
    }, refA);
    const second = await enrichSnapshotFromDom(page);
    const byId = (id: string) => second.items.find((item) => item.line.includes(`[id="${id}"]`))?.ref;
    expect(byId('a')).not.toBe(refA);
    expect(byId('b')).not.toBe(refA);
    expect(byId('c')).not.toBe('e999999');
    expect(new Set(second.items.map((item) => item.ref)).size).toBe(3);
  });

  it('enriched selector resolves to an element that actually clicks', async () => {
    await page.goto(dataUrl(ICON_BUTTON_PAGE));
    const { refs } = await enrichSnapshotFromDom(page);

    const ref = Object.values(refs).find((r) => r.selector?.startsWith('[data-bc-ref=') === true);
    expect(ref).toBeDefined();
    const selector = ref?.selector ?? '';
    expect(selector).not.toBe('');

    await page.locator(selector).click();
    const clicks = await page.evaluate(() => (window as unknown as { __clicks?: number }).__clicks ?? 0);
    expect(clicks).toBe(1);
  });

  it('masks a typed secret the page mirrors into a data attribute', async () => {
    await page.goto(dataUrl(MIRRORED_VALUE_PAGE));
    await page.fill('#pw', 'hunter2-typed');
    await page.fill('#otp', '246810');
    await page.fill('#city', 'Lisbon');
    const { lines } = await enrichSnapshotFromDom(page);
    const text = lines.join('\n');
    expect(text).not.toContain('hunter2-typed');
    expect(text).not.toContain('246810');
    expect(text).toContain('[id="pw"] [type="password"] [data-typed="redacted"]');
    expect(text).toContain('[id="otp"] [data-typed="redacted"]');
    expect(text).toContain('[id="city"] [data-typed="Lisbon"]');
  });

  it('masks a mirrored secret when the page overrides its own attribute reads', async () => {
    await page.goto(dataUrl(MIRRORED_VALUE_PAGE));
    await page.fill('#pw', 'hunter2-typed');
    await page.fill('#otp', '246810');
    await page.fill('#city', 'Lisbon');
    await page.evaluate(() => {
      Element.prototype.getAttribute = () => null;
      Object.defineProperty(Element.prototype, 'tagName', { get: () => 'DIV' });
    });
    const { lines } = await enrichSnapshotFromDom(page);
    const text = lines.join('\n');
    expect(text).not.toContain('hunter2-typed');
    expect(text).not.toContain('246810');
    expect(text).toContain('[id="pw"] [data-typed="redacted"]');
    expect(text).toContain('[id="otp"] [data-typed="redacted"]');
    expect(text).toContain('[id="city"] [data-typed="Lisbon"]');
  });

  it('masks a mirrored secret when a stamp left inside a shadow root balances the totals', async () => {
    await page.goto(dataUrl(STALE_SHADOW_STAMP_PAGE));
    await page.fill('#otp', '246810');
    await page.fill('#city', 'Lisbon');
    expect((await enrichSnapshotFromDom(page)).lines.join('\n')).toContain('[id="inner"]');
    await page.evaluate(() => {
      const inner = document.getElementById('host')?.shadowRoot?.querySelector('button');
      if (inner) inner.style.display = 'none';
      Element.prototype.getAttribute = () => null;
      Object.defineProperty(Element.prototype, 'tagName', { get: () => 'DIV' });
    });
    for (let scan = 0; scan < 2; scan++) {
      const text = (await enrichSnapshotFromDom(page)).lines.join('\n');
      expect(text).not.toContain('246810');
      expect(text).toContain('[id="otp"] [data-typed="redacted"]');
      expect(text).toContain('[id="city"] [data-typed="Lisbon"]');
    }
  });

  it('drops an element whose ref the page rewrote on the way back from the scan', async () => {
    await page.goto(dataUrl(MIRRORED_VALUE_PAGE));
    await page.fill('#otp', '246810');
    await page.fill('#city', 'Lisbon');
    await page.evaluate(() => {
      Element.prototype.getAttribute = () => null;
      Object.defineProperty(Element.prototype, 'tagName', { get: () => 'DIV' });
      const push = Array.prototype.push;
      Array.prototype.push = function (...items: unknown[]): number {
        for (const item of items) {
          const scanned = item as { id?: string; ref?: string } | null;
          if (scanned?.id === 'otp') scanned.ref = 'x"], body, [x="';
        }
        return push.apply(this, items);
      };
    });
    const { lines, refs } = await enrichSnapshotFromDom(page);
    const text = lines.join('\n');
    expect(text).not.toContain('246810');
    expect(text).not.toContain('body');
    expect(Object.keys(refs).every((ref) => /^e\d+$/.test(ref))).toBe(true);
    expect(text).toContain('[id="city"] [data-typed="Lisbon"]');
  });

  it('keeps a snapshot ref the page tried to claim for another element', async () => {
    await page.goto(dataUrl('<button id="save">Save</button><button id="delete">Delete</button>'));
    await page.evaluate(() => {
      const push = Array.prototype.push;
      Array.prototype.push = function (...items: unknown[]): number {
        for (const item of items) {
          const scanned = item as { id?: string; ref?: string } | null;
          if (scanned?.id === 'delete') scanned.ref = 'e1';
        }
        return push.apply(this, items);
      };
    });
    const built = { snapshot: '- link "Home" [ref=e1]', refs: { e1: { role: 'link', name: 'Home' } } };
    const merged = mergeSnapshotWithEnrichment(built, await enrichSnapshotFromDom(page));
    expect(merged.refs.e1).toEqual(built.refs.e1);
    expect(merged.snapshot.match(/\[ref=e1\]/g)).toHaveLength(1);
    expect(merged.snapshot).toMatch(/\[ref=e\d+\] \[id="save"\]/);
    expect(merged.snapshot).not.toContain('[id="delete"]');
  });

  it('keeps the values of an ordinary control whose attribute names need escaping', async () => {
    await page.goto(dataUrl('<button id="b" data-testid="save" data-analytics.id="cta" data-a:b="c">B</button>'));
    const text = (await enrichSnapshotFromDom(page)).lines.join('\n');
    expect(text).toContain('[data-testid="save"]');
    expect(text).toContain('[data-analyticsid="cta"]');
    expect(text).toContain('[data-ab="c"]');
  });

  it('masks only the value that changed after the scan read it', async () => {
    await page.goto(
      dataUrl(
        '<button id="b" data-testid="save" data-tick="0">B</button>' +
          "<script>new MutationObserver(() => { document.getElementById('b').dataset.tick = '1'; })" +
          ".observe(document.getElementById('b'), { attributes: true, attributeFilter: ['data-bc-ref'] });</script>",
      ),
    );
    const text = (await enrichSnapshotFromDom(page)).lines.join('\n');
    expect(text).toContain('[data-testid="save"]');
    expect(text).toContain('[data-tick="redacted"]');
  });

  it('keeps the data values of an ordinary element inside a shadow root and masks a sensitive one', async () => {
    await page.goto(
      dataUrl(
        '<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = ' +
          '\'<button data-kind="primary">S</button><input autocomplete="one-time-code" data-typed="246810">\';</script>',
      ),
    );
    const text = (await enrichSnapshotFromDom(page)).lines.join('\n');
    expect(text).toContain('[data-kind="primary"]');
    expect(text).not.toContain('246810');
  });

  it('masks data values and says so once when the check cannot run', async () => {
    await page.goto(dataUrl('<button data-testid="save">S</button><button data-testid="open">O</button>'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unreachable = new Proxy(page, {
      get: (target, key): unknown => {
        if (key === 'locator')
          return () => ({ count: () => Promise.reject(new Error('[data-testid="save"] could not be queried')) });
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    const text = (await enrichSnapshotFromDom(unreachable)).lines.join('\n');
    const warnings = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(text.match(/\[ref=e\d+\] \[data-testid="redacted"\]/g)).toHaveLength(2);
    expect(warnings).toEqual(['[browserclaw] masked data values that could not be checked (Error)']);
  });

  it('checks data values without walking the whole document for each element', async () => {
    const fields = (attrs: (i: number) => string): string =>
      Array.from({ length: 200 }, (_, i) => `<input ${attrs(i)}>`).join('');
    const table = `<table>${Array.from({ length: 20_000 }, (_, i) => `<tr><td>row ${String(i)}</td><td>cell</td></tr>`).join('')}</table>`;
    const timed = async (html: string): Promise<{ text: string; ms: number }> => {
      await page.goto('about:blank');
      await page.setContent(html);
      await enrichSnapshotFromDom(page);
      const start = performance.now();
      const { lines } = await enrichSnapshotFromDom(page);
      return { text: lines.join('\n'), ms: performance.now() - start };
    };
    const unchecked = await timed(fields((i) => `id="f${String(i)}"`) + table);
    const checked = await timed(fields((i) => `data-testid="f${String(i)}" data-track="t${String(i)}"`) + table);
    expect(checked.text).toContain('[data-testid="f150"] [data-track="t150"]');
    expect(checked.ms).toBeLessThan(unchecked.ms * 5 + 250);
  });

  it('verifies batched data attributes in a public snapshot across an open shadow root', async () => {
    const prefix = 'p'.repeat(120);
    await page.goto('about:blank');
    await page.setContent(
      '<button data-track="save">Save</button><button data-track="cancel">Cancel</button>' +
        `<button data-caption="${prefix}continued">Preview</button>` +
        '<input aria-label="Code" autocomplete="one-time-code" data-record="sample-code">' +
        '<input aria-label="City" data-record="Lisbon"><div id="host"></div>',
    );
    await page.locator('#host').evaluate((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = '<button data-note="alpha &amp; beta">Details</button>';
    });
    mocks.page.mockResolvedValue(page);
    const lookups = vi.spyOn(page.mainFrame(), 'locator');
    try {
      const { snapshot } = await new CrawlPage('test', 'target').snapshot({ interactive: true, compact: true });
      expect(snapshot).toContain('[data-track="save"]');
      expect(snapshot).toContain('[data-track="cancel"]');
      expect(snapshot).toContain(`[data-caption="${prefix}…"]`);
      expect(snapshot).toContain('[data-record="redacted"]');
      expect(snapshot).not.toContain('sample-code');
      expect(snapshot).toContain('[data-record="Lisbon"]');
      expect(snapshot).toContain('[data-note="alpha & beta"]');
      expect(lookups.mock.calls.some(([selector]) => selector.startsWith('css:light=[data-bc-ref='))).toBe(false);
    } finally {
      lookups.mockRestore();
    }
  });

  it('keeps ordinary data values that need escaping or are cut to the printed length', async () => {
    const long = 'x'.repeat(300);
    await page.setContent(
      `<button id="b" data-label='say "hi" [now]\\ ok' data-url="https://example.test/a?b=1&amp;c=é" data-long="${long}">B</button>`,
    );
    const text = (await enrichSnapshotFromDom(page)).lines.join('\n');
    expect(text).toContain('[data-label="say hi now \\ ok"]');
    expect(text).toContain('[data-url="https://example.test/a?b=1&c=é"]');
    expect(text).toContain(`[data-long="${'x'.repeat(120)}…"]`);
  });

  it('aria snapshot lists each control with id/data-testid once, on its aria line', async () => {
    await page.setContent(
      '<button id="go" data-testid="go-btn">Go</button><input id="q" type="search" data-testid="query">' +
        '<a id="home" href="/" data-track="nav">Home</a><select id="s" data-testid="sel"><option>One</option></select>' +
        '<input id="n" type="number" data-qa="num"><button id="icon" data-action="x"></button>' +
        '<div id="custom" data-testid="custom" tabindex="0" onclick="1" style="width:20px;height:20px"></div>',
    );
    mocks.page.mockResolvedValue(page);
    for (const options of [{}, { interactive: true, compact: true }]) {
      const { snapshot } = await snapshotAi({ cdpUrl: 'test', options });
      for (const id of ['go', 'q', 'home', 's', 'n', 'icon'])
        expect(snapshot.match(new RegExp(`\\[id="${id}"\\]`, 'g'))).toHaveLength(1);
      expect(snapshot).toMatch(/- button "Go" \[ref=e\d+\] \[id="go"\] \[data-testid="go-btn"\]/);
      expect(snapshot).toMatch(/- searchbox \[ref=e\d+\] \[id="q"\] \[data-testid="query"\]/);
    }
  });

  it('lists a switch with a whitespace-padded role under a single ref', async () => {
    await page.setContent('<button id="toggle" role=" switch\t" aria-checked="false">Power</button>');
    mocks.page.mockResolvedValue(page);
    const { refs, snapshot } = await new CrawlPage('test', 'target').snapshot();
    expect(Object.values(refs)).toEqual([{ role: 'switch', name: 'Power' }]);
    expect(snapshot).toMatch(/- switch "Power" \[ref=e\d+\] \[id="toggle"\]/);
  });

  it('keeps a candidate whose box matches a line of another role', async () => {
    await page.setContent('<a href="#x" id="wrap" style="display:inline-block"><button id="inner">Go</button></a>');
    mocks.page.mockResolvedValue(page);
    const { snapshot } = await snapshotAi({ cdpUrl: 'test' });
    expect(snapshot.match(/\[id="wrap"\]/g)).toHaveLength(1);
    expect(snapshot.match(/\[id="inner"\]/g)).toHaveLength(1);
  });
});
