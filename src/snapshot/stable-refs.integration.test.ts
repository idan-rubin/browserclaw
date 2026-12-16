import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { clickViaPlaywright } from '../actions/interaction.js';
import type * as Connection from '../connection.js';
import { StaleRefError } from '../errors.js';
import { createActionDeadline, resolveRefLocator } from '../ref-resolver.js';
import type { SnapshotResult } from '../types.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

import { snapshotAi } from './ai-snapshot.js';
import { snapshotRole } from './aria-snapshot.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const PAGES: Record<string, string> = {
  '/a': '<button onclick="document.title=\'a\'">Next</button>',
  '/b': '<button onclick="document.title=\'b\'">Next</button>',
  '/widget': '<button onclick="parent.document.title=\'widget\'">Widget</button>',
  '/danger': '<button onclick="parent.document.title=\'deleted\'">Delete account</button>',
  '/busy': `<ul>${Array.from({ length: 400 }, (_, i) => `<li><button data-testid="t${String(i)}">Row ${String(i)}</button></li>`).join('')}</ul><iframe id="ad" src="/widget"></iframe>
<script>window.arm = (x, y) => {
  setTimeout(() => { document.getElementById('ad').src = '/widget?' + Math.random(); }, x);
  setTimeout(() => { location.href = '/b'; }, x + y);
};</script>`,
};

function refOf(result: SnapshotResult, name: string): string {
  const entry = Object.entries(result.refs).find(([, info]) => info.name === name);
  if (!entry) throw new Error(`no ref named ${name} in:\n${result.snapshot}`);
  return entry[0];
}

const ALLOW_LOCAL = { dangerouslyAllowPrivateNetwork: true };

async function click(ref: string): Promise<void> {
  await clickViaPlaywright({ cdpUrl: 'test', ref, ssrfPolicy: ALLOW_LOCAL });
}

async function staleReason(ref: string): Promise<string | undefined> {
  const error: unknown = await clickViaPlaywright({
    cdpUrl: 'test',
    ref,
    timeoutMs: 2000,
    ssrfPolicy: ALLOW_LOCAL,
  }).catch((caught: unknown) => caught);
  return error instanceof StaleRefError ? error.reason : `not stale: ${String(error)}`;
}

describe.skipIf(executablePath === undefined)('stable refs (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>stable refs</title>${PAGES[path] ?? ''}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  }, 30_000);
  beforeEach(async () => {
    page = await browser.newPage();
    mocks.page.mockResolvedValue(page);
  });
  afterEach(async () => {
    await page.close();
  });
  afterAll(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('aria ref keeps its id across snapshots after unrelated DOM changes', async () => {
    await page.setContent('<div id="list"></div><button onclick="document.title=\'saved\'">Save</button>');
    const first = await snapshotAi({ cdpUrl: 'test' });
    await page.evaluate(() => {
      document
        .getElementById('list')
        ?.insertAdjacentHTML('beforeend', '<button>Added 1</button><button>Added 2</button>');
    });
    const second = await snapshotAi({ cdpUrl: 'test' });
    expect(refOf(second, 'Save')).toBe(refOf(first, 'Save'));
    await click(refOf(first, 'Save'));
    expect(await page.title()).toBe('saved');
  });

  it('role-mode ref keeps its id across snapshots after a re-render that keeps the node', async () => {
    await page.setContent(
      '<div id="root"><button onclick="document.title=\'Save\'">Save</button><button onclick="document.title=\'Delete\'">Delete</button></div>',
    );
    const first = await snapshotRole({ cdpUrl: 'test' });
    await page.evaluate(() => {
      const added = document.createElement('button');
      added.textContent = 'New';
      document.getElementById('root')?.prepend(added);
    });
    const second = await snapshotRole({ cdpUrl: 'test' });
    expect(refOf(second, 'Delete')).toBe(refOf(first, 'Delete'));
    expect(refOf(second, 'New')).not.toBe(refOf(first, 'Save'));
    await click(refOf(first, 'Delete'));
    expect(await page.title()).toBe('Delete');
  });

  it('ids are not reused after page navigation and old ones are document-replaced', async () => {
    await page.goto(`${base}/a`);
    const first = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.goto(`${base}/b`);
    const second = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    const firstIds = new Set(Object.keys(first.refs));
    expect(Object.keys(second.refs).some((ref) => firstIds.has(ref))).toBe(false);
    expect(await staleReason(refOf(first, 'Next'))).toBe('document-replaced');
    await click(refOf(second, 'Next'));
    expect(await page.title()).toBe('b');
  });

  it('refs after reload are document-replaced', async () => {
    await page.goto(`${base}/a`);
    const before = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.reload();
    expect(await staleReason(refOf(before, 'Next'))).toBe('document-replaced');
  });

  it('refs survive history.pushState', async () => {
    await page.goto(`${base}/a`);
    const before = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.evaluate(() => {
      history.pushState({}, '', '/a?step=2');
    });
    await click(refOf(before, 'Next'));
    expect(await page.title()).toBe('a');
  });

  it('iframe refs are plain eN and survive a sibling iframe navigating', async () => {
    await page.goto(`${base}/a`);
    await page.setContent(
      `<button onclick="document.title='main'">Main</button><iframe id="ad" src="${base}/a"></iframe><iframe id="w" src="${base}/widget"></iframe>`,
    );
    await page.frameLocator('#w').getByRole('button').waitFor();
    const snap = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    expect(Object.keys(snap.refs).every((ref) => /^e\d+$/.test(ref))).toBe(true);
    await page.locator('#ad').evaluate((frame: HTMLIFrameElement, url) => {
      frame.src = url;
    }, `${base}/b`);
    await page.frameLocator('#ad').getByRole('button').waitFor();
    await click(refOf(snap, 'Widget'));
    expect(await page.title()).toBe('widget');
    await click(refOf(snap, 'Main'));
    expect(await page.title()).toBe('main');
  });

  it('binds nested refs to the current iframe after its element is replaced', async () => {
    await page.goto(`${base}/a`);
    const nested = `<iframe id="outer" srcdoc="&lt;iframe src='/widget'&gt;&lt;/iframe&gt;"></iframe>`;
    await page.setContent(nested);
    const button = page.frameLocator('#outer').frameLocator('iframe').getByRole('button', { name: 'Widget' });
    await button.waitFor();
    const snapshot = () => snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    const original = refOf(await snapshot(), 'Widget');
    expect(refOf(await snapshot(), 'Widget')).toBe(original);
    await page.locator('#outer').evaluate((frame) => {
      frame.replaceWith(frame.cloneNode(true));
    });
    await button.waitFor();
    const replacement = refOf(await snapshot(), 'Widget');
    expect(replacement).not.toBe(original);
    expect(await staleReason(original)).toBe('frame-detached');
    await click(replacement);
    expect(await page.frameLocator('#outer').locator('title').textContent()).toBe('widget');
  });

  it('refs inside a navigated iframe are document-replaced and never click the new content', async () => {
    await page.setContent(`<iframe id="w" src="${base}/widget"></iframe>`);
    await page.frameLocator('#w').getByRole('button').waitFor();
    const before = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.locator('#w').evaluate((frame: HTMLIFrameElement, url) => {
      frame.src = url;
    }, `${base}/danger`);
    await page.frameLocator('#w').getByRole('button', { name: 'Delete account' }).waitFor();
    await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.evaluate(() => {
      document.title = 'untouched';
    });
    expect(await staleReason(refOf(before, 'Widget'))).toBe('document-replaced');
    expect(await page.title()).toBe('untouched');
  });

  it('refs in a removed iframe are frame-detached', async () => {
    await page.setContent(`<iframe id="w" src="${base}/widget"></iframe>`);
    await page.frameLocator('#w').getByRole('button').waitFor();
    const before = await snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL });
    await page.locator('#w').evaluate((frame) => {
      frame.remove();
    });
    expect(await staleReason(refOf(before, 'Widget'))).toBe('frame-detached');
  });

  it('click on a removed element fails with StaleRefError in under 1000 ms', async () => {
    await page.setContent('<button>Keep</button><button id="gone">Gone</button>');
    const snap = await snapshotAi({ cdpUrl: 'test' });
    await page.locator('#gone').evaluate((element) => {
      element.remove();
    });
    const started = Date.now();
    expect(await staleReason(refOf(snap, 'Gone'))).toBe('removed');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('an element that disappears and comes back gets its old id', async () => {
    await page.setContent('<div id="slot"><button id="b" onclick="document.title=\'back\'">Back</button></div>');
    const first = await snapshotAi({ cdpUrl: 'test' });
    await page.evaluate(() => {
      const button = document.getElementById('b');
      if (button) (window as unknown as { parked: Element }).parked = button;
      button?.remove();
    });
    const without = await snapshotAi({ cdpUrl: 'test' });
    expect(Object.values(without.refs).some((info) => info.name === 'Back')).toBe(false);
    expect(await staleReason(refOf(first, 'Back'))).toBe('expired');
    await page.evaluate(() => {
      document.getElementById('slot')?.append((window as unknown as { parked: Element }).parked);
    });
    const back = await snapshotAi({ cdpUrl: 'test' });
    expect(refOf(back, 'Back')).toBe(refOf(first, 'Back'));
    await click(refOf(back, 'Back'));
    expect(await page.title()).toBe('back');
  });

  it('renamed element gets a new id and the old id is stale', async () => {
    await page.setContent('<button id="b">Before</button>');
    const first = await snapshotAi({ cdpUrl: 'test' });
    await page.locator('#b').evaluate((element) => {
      element.textContent = 'After';
    });
    const second = await snapshotAi({ cdpUrl: 'test' });
    expect(refOf(second, 'After')).not.toBe(refOf(first, 'Before'));
    expect(await staleReason(refOf(first, 'Before'))).toBe('expired');
  });

  it('a ref for a zero-size radio resolves to that radio', async () => {
    await page.setContent(
      '<label><input type="radio" name="r" value="a" style="width:0;height:0;margin:0;border:0">Alpha</label>' +
        '<label><input type="radio" name="r" value="b">Beta</label>',
    );
    const snap = await snapshotAi({ cdpUrl: 'test' });
    const { locator } = await resolveRefLocator(page, refOf(snap, 'Alpha'), { deadline: createActionDeadline(2000) });
    expect(await locator.evaluate((element: HTMLInputElement) => element.value)).toBe('a');
  });

  it('a ref for a pointer-events:none button resolves to that button', async () => {
    await page.setContent(
      '<button style="pointer-events:none" onclick="document.title=\'ghost\'">Ghost</button><button>Other</button>',
    );
    const snap = await snapshotAi({ cdpUrl: 'test' });
    const ref = refOf(snap, 'Ghost');
    expect(snap.snapshot).toContain(`button "Ghost" [ref=${ref}]`);
    const { locator } = await resolveRefLocator(page, ref, { deadline: createActionDeadline(2000) });
    expect(await locator.evaluate((element) => element.getAttribute('onclick'))).toContain('ghost');
  });

  it('a role ref from an earlier snapshot never clicks a different element with the same name', async () => {
    await page.setContent(
      '<div id="root"><button style="pointer-events:none" onclick="document.title=\'first\'">Ghost</button></div>',
    );
    const first = await snapshotAi({ cdpUrl: 'test' });
    await page.evaluate(() => {
      document
        .getElementById('root')
        ?.insertAdjacentHTML(
          'afterbegin',
          '<button style="pointer-events:none" onclick="document.title=\'second\'">Ghost</button>',
        );
    });
    await snapshotAi({ cdpUrl: 'test' });
    await page.evaluate(() => {
      document.title = 'untouched';
    });
    expect(await staleReason(refOf(first, 'Ghost'))).toBe('expired');
    expect(await page.title()).toBe('untouched');
  });

  it('a 1,500-option select snapshots quickly and its options print without refs', async () => {
    const options = Array.from({ length: 1500 }, (_, i) => `<option>Option ${String(i)}</option>`).join('');
    await page.setContent(`<select aria-label="Pick">${options}</select><button>Go</button>`);
    await snapshotAi({ cdpUrl: 'test', options: { interactive: true, compact: true } });
    const started = Date.now();
    const snap = await snapshotAi({ cdpUrl: 'test', options: { interactive: true, compact: true } });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(snap.snapshot).toContain('option "Option 1499"');
    expect(snap.snapshot).not.toMatch(/option "Option \d+" \[ref=/);
    expect(Object.values(snap.refs).some((info) => info.role === 'option')).toBe(false);
    expect(snap.refs[refOf(snap, 'Pick')].role).toBe('combobox');
  });

  it('gives role refs to at most 50 groups of unbound controls per snapshot', async () => {
    await page.setContent(
      Array.from(
        { length: 60 },
        (_, i) => `<button style="pointer-events:none">Ghost ${String(i).padStart(2, '0')}</button>`,
      ).join(''),
    );
    const snap = await snapshotAi({ cdpUrl: 'test' });
    const named = Object.values(snap.refs)
      .map((info) => info.name ?? '')
      .filter((name) => name.startsWith('Ghost'));
    expect(named).toHaveLength(50);
    expect(named).toContain('Ghost 49');
    expect(snap.snapshot).toMatch(/button "Ghost 59"$/m);
  });

  it('a snapshot waiting for the lock still refuses a document that committed meanwhile', async () => {
    await page.goto(`${base}/a`);
    const firstOutcome = snapshotAi({
      cdpUrl: 'test',
      ssrfPolicy: ALLOW_LOCAL,
      timeoutMs: 500,
      options: { waitForHydration: 1500, minInteractiveRefs: 50 },
    }).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.name : 'error'),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = snapshotAi({ cdpUrl: 'test', ssrfPolicy: ALLOW_LOCAL }).then(
      (result) => `resolved on ${result.contentMeta?.sourceUrl ?? ''}`,
      (error: unknown) => (error instanceof Error ? error.name : 'error'),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await page.evaluate(() => {
      setTimeout(() => {
        location.href = URL.createObjectURL(new Blob(['<p>BLOB DOCUMENT</p>'], { type: 'text/html' }));
      }, 0);
    });
    await page.waitForURL(/^blob:/);
    expect(await second).toBe('InvalidBrowserNavigationUrlError');
    expect(await firstOutcome).not.toBe('resolved');
  });

  it('a snapshot aborted by a frame change, then the page leaving, emits no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const [x, y] of [
        [20, 0],
        [40, 5],
        [60, 15],
        [100, 30],
        [160, 60],
      ]) {
        await page.goto(`${base}/busy`);
        await page.evaluate(
          ([delay, gap]) => {
            (window as unknown as { arm: (x: number, y: number) => void }).arm(delay, gap);
          },
          [x, y],
        );
        await snapshotAi({ cdpUrl: 'test', timeoutMs: 5000, ssrfPolicy: ALLOW_LOCAL }).catch((error: unknown) => {
          expect(error).toBeInstanceOf(Error);
        });
        await page.waitForURL(`${base}/b`, { timeout: 5000 });
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 30_000);

  it('an old frame-prefixed ref gets the plain-ref hint', async () => {
    await page.setContent('<button>Go</button>');
    await snapshotAi({ cdpUrl: 'test' });
    await expect(clickViaPlaywright({ cdpUrl: 'test', ref: 'f1e2' })).rejects.toThrow('refs are now plain eN');
  });
});
