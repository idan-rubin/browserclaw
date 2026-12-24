import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { clickViaPlaywright } from '../actions/interaction.js';
import { CrawlPage } from '../browser.js';
import type * as Connection from '../connection.js';
import type { SnapshotResult } from '../types.js';

const mocks = vi.hoisted(() => ({
  page: vi.fn<() => Promise<Page>>(),
  beforeEnrichment: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

vi.mock('./dom-enrichment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DomEnrichment>();
  return {
    ...actual,
    enrichSnapshotFromDom: async (...args: Parameters<typeof actual.enrichSnapshotFromDom>) => {
      await mocks.beforeEnrichment();
      return await actual.enrichSnapshotFromDom(...args);
    },
  };
});

import { snapshotAi } from './ai-snapshot.js';
import { snapshotRole } from './aria-snapshot.js';
import type * as DomEnrichment from './dom-enrichment.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const ROWS = `<ul id="rows">${Array.from(
  { length: 300 },
  (_, i) => `<li><button onclick="document.title='row ${String(i)}'">Row ${String(i)}</button></li>`,
).join('')}</ul>`;

function refOf(result: SnapshotResult, name: string): string {
  const entry = Object.entries(result.refs).find(([, info]) => info.name === name);
  if (!entry) throw new Error(`no ref named ${name} in:\n${result.snapshot}`);
  return entry[0];
}

function lastLine(text: string): string {
  return text.split('\n').at(-1) ?? '';
}

describe.skipIf(executablePath === undefined)('snapshot scope (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
  }, 30_000);
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    mocks.page.mockResolvedValue(page);
  });
  afterEach(async () => {
    await page.close();
  });
  afterAll(async () => {
    await browser.close();
  });

  it('viewport snapshot lists first-screen rows and a below hint', async () => {
    await page.setContent(ROWS);
    const full = await snapshotAi({ cdpUrl: 'test' });
    const viewport = await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport' } });
    expect(viewport.snapshot).toContain('"Row 0"');
    expect(viewport.snapshot).not.toContain('"Row 299"');
    expect(viewport.snapshot.length).toBeLessThan(full.snapshot.length / 5);
    expect(lastLine(viewport.snapshot)).toMatch(
      /^\[more content below the viewport: scrollY=0, viewport 600 \/ page \d+ px; scroll or use snapshot\(\{ scope: "full_page" \}\)\]$/,
    );
    expect(lastLine(full.snapshot)).not.toContain('more content');
  });

  it('after scrolling, viewport snapshot lists the bottom rows with an above hint', async () => {
    await page.setContent(ROWS);
    await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    const viewport = await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport', interactive: true } });
    expect(viewport.snapshot).toContain('"Row 299"');
    expect(viewport.snapshot).not.toContain('"Row 0"');
    expect(lastLine(viewport.snapshot)).toMatch(/^\[more content above the viewport: scrollY=\d+/);
  });

  it('says nothing when the whole page is on screen', async () => {
    await page.setContent('<button>Only</button>');
    const viewport = await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport' } });
    expect(viewport.snapshot).not.toContain('more content');
  });

  it.each([{}, { mode: 'role' }, { mode: 'role', refsMode: 'aria' }] as const)(
    'applies the node limit after filtering and keeps stable refs in %j',
    async (mode) => {
      await page.setContent('<h1>Heading</h1><button>First</button><button>Second</button>');
      const target = new CrawlPage('test', 'target');
      const opts = { ...mode, interactive: true };
      const full = await target.snapshot(opts);
      const id = refOf(full, 'First');
      const result = await target.snapshot({ ...opts, limit: 1 });
      expect(result.snapshot).toContain('First');
      expect(result.snapshot).not.toContain('Second');
      expect(result.truncated).toBe(true);
      expect(Object.keys(result.refs)).toEqual([id]);
      expect(result.stats?.refs).toBe(1);
      expect(refOf(await target.snapshot(opts), 'Second')).toBe(refOf(full, 'Second'));
    },
  );

  it('preserves the viewport hint with a node limit and character budget', async () => {
    await page.setContent(ROWS);
    const target = new CrawlPage('test', 'target');
    const result = await target.snapshot({ scope: 'viewport', interactive: true, limit: 1, maxChars: 240 });
    expect(result.truncated).toBe(true);
    expect(result.snapshot.length).toBeLessThanOrEqual(240);
    expect(Object.keys(result.refs)).toHaveLength(1);
    expect(lastLine(result.snapshot)).toContain('more content below');
  });

  it('counts the hint toward maxChars', async () => {
    await page.setContent(ROWS);
    const viewport = await snapshotAi({ cdpUrl: 'test', maxChars: 400, options: { scope: 'viewport' } });
    expect(viewport.snapshot.length).toBeLessThanOrEqual(400);
    expect(lastLine(viewport.snapshot)).toContain('more content below');
  });

  it.each([1, 32])('honors maxChars=%i when the viewport hint cannot fit', async (maxChars) => {
    await page.setContent(ROWS);
    const viewport = await snapshotAi({ cdpUrl: 'test', maxChars, options: { scope: 'viewport' } });
    expect(viewport.snapshot.length).toBeLessThanOrEqual(maxChars);
    expect(viewport.refs).toEqual({});
  });

  it('retires a native ref when a replacement inherits its only marker', async () => {
    await page.setContent('<button onclick="document.title=this.textContent">Monday</button>');
    const ref = refOf(await snapshotRole({ cdpUrl: 'test' }), 'Monday');
    await page.locator('button').evaluate((original) => {
      const replacement = original.cloneNode(true);
      replacement.textContent = 'Tuesday';
      original.replaceWith(replacement);
    });
    await expect(clickViaPlaywright({ cdpUrl: 'test', ref, timeoutMs: 1000 })).rejects.toMatchObject({
      name: 'StaleRefError',
      reason: 'removed',
    });
    expect(await page.title()).toBe('');
  });

  it('keeps a native-ref click from dispatching to a clone during actionability checks', async () => {
    await page.setContent('<button onclick="document.title=this.textContent">Monday</button>');
    const ref = refOf(await snapshotRole({ cdpUrl: 'test' }), 'Monday');
    await page.addLocatorHandler(
      page.locator('button'),
      async () => {
        await page.locator('button').evaluate((original) => {
          original.replaceWith(original.cloneNode(true));
        });
      },
      { times: 1, noWaitAfter: true },
    );
    await expect(clickViaPlaywright({ cdpUrl: 'test', ref, timeoutMs: 800 })).rejects.toThrow();
    expect(await page.title()).toBe('');
  });

  it('ref from a full_page snapshot still clicks after a viewport snapshot', async () => {
    await page.setContent(ROWS);
    const full = await snapshotAi({ cdpUrl: 'test' });
    await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport' } });
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(full, 'Row 250') });
    expect(await page.title()).toBe('row 250');
  });

  it("iframe content outside the iframe's visible box is omitted", async () => {
    const inner = `<button>Top inner</button><div style='height:900px'></div><button>Bottom inner</button>`;
    await page.setContent(`<iframe id="f" style="height:200px;width:400px" srcdoc="${inner}"></iframe>`);
    await page.frameLocator('#f').getByRole('button', { name: 'Bottom inner' }).waitFor({ state: 'attached' });
    const viewport = await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport' } });
    expect(viewport.snapshot).toContain('"Top inner"');
    expect(viewport.snapshot).not.toContain('"Bottom inner"');
  });

  it('viewport hint ignores a page that overrides innerHeight', async () => {
    await page.setContent(ROWS);
    await page.evaluate(() => {
      Object.defineProperty(window, 'innerHeight', { value: 100_000 });
      Object.defineProperty(window, 'scrollY', { value: 0 });
    });
    const viewport = await snapshotAi({ cdpUrl: 'test', options: { scope: 'viewport' } });
    expect(lastLine(viewport.snapshot)).toContain('viewport 600 / page');
    expect(viewport.snapshot).not.toContain('"Row 299"');
  });

  it('subtree snapshot of a list ref contains only that list and keeps refs outside it working', async () => {
    await page.setContent(
      '<button onclick="document.title=\'outside\'">Outside</button><ul aria-label="Fruits"><li><button>Apple</button></li><li><button>Pear</button></li></ul>',
    );
    const full = await snapshotAi({ cdpUrl: 'test' });
    const list = refOf(full, 'Fruits');
    const subtree = await snapshotAi({ cdpUrl: 'test', options: { root: list } });
    expect(subtree.snapshot.split('\n')[0]).toMatch(new RegExp(`^- list "Fruits" \\[ref=${list}\\]`));
    expect(subtree.snapshot).toContain('"Apple"');
    expect(subtree.snapshot).not.toContain('"Outside"');
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(full, 'Outside') });
    expect(await page.title()).toBe('outside');
  });

  it('a subtree snapshot keeps an enrichment-only ref from the full snapshot working', async () => {
    await page.setContent(
      '<button role="none" id="domonly" onclick="document.title=\'dom\'">Hidden</button><ul aria-label="Fruits"><li><button>Apple</button></li></ul>',
    );
    const full = await snapshotAi({ cdpUrl: 'test' });
    const domLine = full.snapshot.split('\n').find((line) => line.includes('[id="domonly"]')) ?? '';
    const dom = /\[ref=(e\d+)\]/.exec(domLine)?.[1] ?? '';
    expect(dom).not.toBe('');
    await snapshotAi({ cdpUrl: 'test', options: { root: refOf(full, 'Fruits') } });
    await clickViaPlaywright({ cdpUrl: 'test', ref: dom, timeoutMs: 2000 });
    expect(await page.title()).toBe('dom');
  });

  it('a role-mode root ref after navigation to a document carrying the same marker is document-replaced', async () => {
    await page.setContent('<section aria-label="Panel"><button>In panel</button></section>');
    const full = await snapshotRole({ cdpUrl: 'test' });
    const panel = refOf(full, 'Panel');
    await page.reload();
    await page.setContent(`<div data-browserclaw-ref="${panel}"><button>B only: Delete account</button></div>`);
    await expect(snapshotRole({ cdpUrl: 'test', root: panel })).rejects.toMatchObject({
      name: 'StaleRefError',
      reason: 'document-replaced',
    });
  });

  it('subtree snapshot of an iframe ref lists the frame content', async () => {
    await page.setContent('<button>Outside</button><iframe id="f" srcdoc="<button>Inside</button>"></iframe>');
    await page.frameLocator('#f').getByRole('button').waitFor();
    const full = await snapshotAi({ cdpUrl: 'test' });
    const frameRef = Object.entries(full.refs).find(([, info]) => info.role === 'iframe')?.[0] ?? '';
    const subtree = await snapshotAi({ cdpUrl: 'test', options: { root: frameRef } });
    expect(subtree.snapshot).toContain('"Inside"');
    expect(subtree.snapshot).not.toContain('"Outside"');
  });

  it('a default snapshot rejects a role-mode root and keeps the role-mode refs working', async () => {
    await page.setContent('<nav aria-label="Main"><button onclick="document.title=\'one\'">One</button></nav>');
    const role = await snapshotRole({ cdpUrl: 'test' });
    await expect(snapshotAi({ cdpUrl: 'test', options: { root: refOf(role, 'Main') } })).rejects.toThrow(
      'snapshot({ mode: "role", root })',
    );
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(role, 'One') });
    expect(await page.title()).toBe('one');
  });

  it('waitForHydration counts only the refs in the requested subtree', async () => {
    await page.setContent('<button>Help</button><section aria-label="Results"><p>Loading</p></section>');
    const full = await snapshotAi({ cdpUrl: 'test' });
    const results = /region "Results" \[ref=(e\d+)\]/.exec(full.snapshot)?.[1] ?? '';
    expect(results).not.toBe('');
    await expect(
      snapshotAi({ cdpUrl: 'test', options: { root: results, waitForHydration: 600 } }),
    ).rejects.toMatchObject({ name: 'SnapshotHydrationError' });
  });

  it('retries a role-mode iframe subtree when the iframe navigates mid-capture', async () => {
    await page.setContent('<iframe id="f" srcdoc="<button>Before</button>"></iframe>');
    await page.frameLocator('#f').getByRole('button', { name: 'Before' }).waitFor();
    const full = await snapshotAi({ cdpUrl: 'test' });
    const frameRef = Object.entries(full.refs).find(([, info]) => info.role === 'iframe')?.[0] ?? '';
    mocks.beforeEnrichment.mockImplementationOnce(async () => {
      await page.locator('#f').evaluate((frame) => {
        (frame as HTMLIFrameElement).srcdoc = '<button onclick="parent.document.title=\'after\'">After</button>';
      });
      await page.frameLocator('#f').getByRole('button', { name: 'After' }).waitFor();
    });
    const subtree = await snapshotRole({ cdpUrl: 'test', root: frameRef });
    expect(subtree.snapshot).toContain('"After"');
    expect(subtree.snapshot).not.toContain('"Before"');
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(subtree, 'After') });
    expect(await page.title()).toBe('after');
  });

  it('a stale root fails with StaleRefError', async () => {
    await page.setContent('<ul aria-label="Gone"><li><button>A</button></li></ul>');
    const full = await snapshotAi({ cdpUrl: 'test' });
    await page.locator('ul').evaluate((element) => {
      element.remove();
    });
    await expect(snapshotAi({ cdpUrl: 'test', options: { root: refOf(full, 'Gone') } })).rejects.toMatchObject({
      name: 'StaleRefError',
    });
  });

  it('role-mode subtree from a native ref', async () => {
    await page.setContent(
      '<button>Outside</button><nav aria-label="Menu"><button onclick="document.title=\'home\'">Home</button></nav>',
    );
    const full = await snapshotRole({ cdpUrl: 'test' });
    const subtree = await snapshotRole({ cdpUrl: 'test', root: refOf(full, 'Menu') });
    expect(subtree.snapshot).toContain('"Home"');
    expect(subtree.snapshot).not.toContain('"Outside"');
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(full, 'Outside') });
    await clickViaPlaywright({ cdpUrl: 'test', ref: refOf(subtree, 'Home') });
    expect(await page.title()).toBe('home');
  });

  it('role mode rejects the viewport scope with a clear error', async () => {
    await page.setContent('<button>Only</button>');
    await expect(snapshotRole({ cdpUrl: 'test', scope: 'viewport' })).rejects.toThrow(
      'scope "viewport" needs the default aria snapshot',
    );
  });
});
