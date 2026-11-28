import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { clickViaPlaywright } from '../actions/interaction.js';
import type * as Connection from '../connection.js';
import { StaleRefError } from '../errors.js';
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

const LOC = /\[(loc=(?:[^\][]|\[[^\][]*\])+)\]/;

function hintFor(result: SnapshotResult, name: string): string | undefined {
  const entry = Object.values(result.refs).find((info) => info.name === name);
  return entry?.loc;
}

function hintLines(result: SnapshotResult): string[] {
  return result.snapshot.split('\n').filter((line) => LOC.test(line));
}

describe.skipIf(executablePath === undefined)('locator hints (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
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
  });

  const locators = (extra = {}) => snapshotAi({ cdpUrl: 'test', options: { locators: true, ...extra } });

  it('repeated buttons with the same name get no role hint', async () => {
    await page.setContent('<button>Add</button><button>Add</button><button>Remove</button>');
    const result = await locators();
    expect(result.snapshot.match(/button "Add" \[ref=e\d+\](?! \[loc)/g)).toHaveLength(2);
    expect(hintFor(result, 'Remove')).toBe('loc=role:button[name="Remove"]');
  });

  it('a hidden copy and a visible button with the same name: a hint resolves to the visible one', async () => {
    await page.setContent(
      '<div aria-hidden="true"><button>Edit</button></div><div style="display:none"><button>Edit</button></div>' +
        '<button onclick="document.title=\'visible\'">Edit</button>',
    );
    const result = await locators();
    const hint = hintFor(result, 'Edit');
    if (hint !== undefined) {
      await clickViaPlaywright({ cdpUrl: 'test', ref: hint });
      expect(await page.title()).toBe('visible');
    }
  });

  it('the same role and name in the top document and an iframe get no hint', async () => {
    await page.setContent('<button>Pay</button><iframe srcdoc="<button>Pay</button>"></iframe>');
    await page.frameLocator('iframe').getByRole('button').waitFor();
    const result = await locators();
    expect(result.snapshot).not.toContain('loc=role:button[name="Pay"]');
  });

  it('an href shared by a link and a <link rel> gets no hint', async () => {
    await page.setContent(
      '<link rel="help" href="/docs"><a href="/docs">Docs</a><a href="/blog/launch">Read more</a><a href="/blog/launch">Read more</a><a href="/x?token=1">Token</a>',
    );
    const result = await locators();
    expect(result.snapshot).not.toContain('[href="/docs"]');
    expect(hintFor(result, 'Docs')).toBe('loc=role:link[name="Docs"]');
    expect(result.snapshot).not.toContain('token=1"]');
  });

  it('every printed hint counts 1 and matches its ref element', async () => {
    await page.setContent(
      '<button data-testid="save-btn">Save</button><button id="email-go">Go</button><input id="email" aria-label="Email">' +
        '<a href="/about">About</a><a href="/about-us">About</a><button id="radix-12">Open</button><button>Open</button>',
    );
    const result = await locators();
    const lines = hintLines(result);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      const ref = /\[ref=(e\d+)\]/.exec(line)?.[1] ?? '';
      const hint = (LOC.exec(line)?.[1] ?? '').slice('loc='.length);
      expect(result.refs[ref].loc).toBe(`loc=${hint}`);
      const target = hint.startsWith('role:')
        ? page.getByRole(/^role:(\w+)/.exec(hint)?.[1] as 'button', {
            name: JSON.parse(/\[name=(".*")\]$/.exec(hint)?.[1] ?? '""') as string,
            exact: true,
          })
        : page.locator(`css=${hint.slice('css:'.length)}`);
      expect(await target.count()).toBe(1);
    }
    expect(hintFor(result, 'Save')).toBe('loc=css:[data-testid="save-btn"]');
    expect(result.snapshot).toMatch(/- button "Save" \[ref=e\d+\] \[loc=css:\[data-testid="save-btn"\]\]/);
    expect(result.snapshot).not.toContain('[data-testid="save-btn"] [loc');
    expect(hintFor(result, 'Email')).toBe('loc=role:textbox[name="Email"]');
    expect(result.snapshot).not.toContain('radix-12"]]');
  });

  it('click("loc=role:button[name=\\"Save\\"]") clicks after a reload, while the old ref is stale', async () => {
    const html = '<button onclick="document.title=\'saved\'">Save</button>';
    await page.setContent(html);
    const result = await locators();
    const hint = hintFor(result, 'Save') ?? '';
    const ref = Object.entries(result.refs).find(([, info]) => info.name === 'Save')?.[0] ?? '';
    expect(hint).toBe('loc=role:button[name="Save"]');
    await page.setContent(html);
    await expect(clickViaPlaywright({ cdpUrl: 'test', ref, timeoutMs: 1000 })).rejects.toBeInstanceOf(StaleRefError);
    await clickViaPlaywright({ cdpUrl: 'test', ref: hint });
    expect(await page.title()).toBe('saved');
  });

  it('a test-id inside an open shadow root is counted', async () => {
    await page.setContent(
      '<button data-testid="dup">One</button><div id="host"></div><script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = \'<button data-testid="dup">Two</button>\';</script>',
    );
    const result = await locators();
    expect(result.snapshot).not.toContain('loc=css:[data-testid="dup"]');
    expect(hintFor(result, 'One')).toBe('loc=role:button[name="One"]');
  });

  it('a password field gets no css hint and no masked data-* value appears in any hint', async () => {
    await page.setContent(
      '<input type="password" id="pw" data-testid="pw" aria-label="Password"><input id="otp" autocomplete="one-time-code" data-qa="otp-input" aria-label="Code">',
    );
    await page.locator('#pw').fill('hunter2');
    const result = await locators();
    expect(result.snapshot).not.toContain('loc=css:#pw');
    expect(result.snapshot).not.toContain('loc=css:[data-testid="pw"]');
    expect(result.snapshot).not.toContain('loc=css:#otp');
    expect(result.snapshot).not.toContain('hunter2');
    for (const line of hintLines(result)) expect(line).not.toContain('[redacted]');
  });

  it('snapshot text and refs carry no hints when locators is unset', async () => {
    await page.setContent('<button data-testid="save">Save</button>');
    const plain = await snapshotAi({ cdpUrl: 'test' });
    expect(plain.snapshot).not.toContain('[loc=');
    expect(Object.values(plain.refs).some((info) => info.loc !== undefined)).toBe(false);
  });

  it('role mode rejects locators with a clear error', async () => {
    await page.setContent('<button>Only</button>');
    await expect(snapshotRole({ cdpUrl: 'test', locators: true })).rejects.toThrow(
      'locators needs the default aria snapshot',
    );
  });

  it('works with interactive and compact output', async () => {
    await page.setContent('<nav><a href="/pricing">Pricing</a></nav><main><textarea id="prompt"></textarea></main>');
    const result = await locators({ interactive: true, compact: true });
    expect(result.snapshot).toContain('[loc=role:link[name="Pricing"]]');
    expect(result.snapshot).toMatch(/- textbox \[ref=e\d+\] \[loc=css:#prompt\]/);
  });

  it('a loc= hint that later matches two elements throws AmbiguousTargetError and clicks nothing', async () => {
    await page.setContent('<button data-testid="go" onclick="document.title=\'one\'">Go</button>');
    const hint = hintFor(await locators(), 'Go') ?? '';
    expect(hint).toBe('loc=css:[data-testid="go"]');
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<button data-testid="go">Go again</button>');
    });
    await expect(clickViaPlaywright({ cdpUrl: 'test', ref: hint })).rejects.toMatchObject({
      name: 'AmbiguousTargetError',
      target: 'loc css:[data-testid="go"]',
      count: 2,
    });
    expect(await page.title()).toBe('');
  });
});
