import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';
import { AmbiguousTargetError } from '../errors.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

import { clickByRoleViaPlaywright, clickByTextViaPlaywright } from './interaction.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const title = (label: string) => `onclick="document.title='${label}'"`;

describe.skipIf(executablePath === undefined)('strict text and role targeting (real Chromium)', () => {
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

  it('an exact text match wins over substring matches', async () => {
    await page.setContent(`<button ${title('draft')}>Save draft</button><button ${title('save')}>Save</button>`);
    await clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Save' });
    expect(await page.title()).toBe('save');
  });

  it('several exact matches throw AmbiguousTargetError with numbered candidates and click nothing', async () => {
    await page.setContent(
      `<button ${title('one')}>Remove</button><a href="#" ${title('two')}>Remove</a><button disabled>Remove</button>`,
    );
    const error: unknown = await clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Remove' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AmbiguousTargetError);
    const ambiguous = error as AmbiguousTargetError;
    expect(ambiguous.target).toBe('text "Remove"');
    expect(ambiguous.count).toBe(3);
    expect(ambiguous.candidates.map((candidate) => candidate.tag)).toEqual(['button', 'a', 'button']);
    expect(ambiguous.candidates[2].disabled).toBe(true);
    expect(ambiguous.message).toContain('[0] button "Remove"');
    expect(ambiguous.message).toContain('Pass { index: N } (0-based), { exact: true }, or click a snapshot ref.');
    expect(await page.title()).toBe('');
  });

  it('rejects a formerly unique target if two buttons appear before dispatch', async () => {
    await page.setContent('<button disabled>Save</button>');
    await page.addLocatorHandler(
      page.locator('button:disabled'),
      async () => {
        await page.setContent(`<button ${title('one')}>Save</button><button ${title('two')}>Save</button>`);
      },
      { times: 1 },
    );
    await expect(clickByRoleViaPlaywright({ cdpUrl: 'test', role: 'button', name: 'Save' })).rejects.toMatchObject({
      name: 'AmbiguousTargetError',
      count: 2,
    });
    expect(await page.title()).toBe('');
  });

  it('index picks the Nth visible match and skips hidden ones', async () => {
    await page.setContent(
      `<button style="display:none">Open</button><button ${title('first')}>Open</button><button ${title('second')}>Open</button>`,
    );
    await clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Open', index: 1 });
    expect(await page.title()).toBe('second');
  });

  it('an index past the visible matches says how many there are', async () => {
    await page.setContent('<button>Open</button><button>Open</button>');
    await expect(clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Open', index: 5, timeoutMs: 600 })).rejects.toThrow(
      'index 5 is out of range: 2 visible elements match text "Open".',
    );
  });

  it('clickByRole without a name and several buttons is ambiguous', async () => {
    await page.setContent('<button>A</button><button>B</button>');
    await expect(clickByRoleViaPlaywright({ cdpUrl: 'test', role: 'button' })).rejects.toMatchObject({
      name: 'AmbiguousTargetError',
      target: 'role button',
      count: 2,
    });
    await clickByRoleViaPlaywright({ cdpUrl: 'test', role: 'button', index: 1 });
  });

  it('clickByRole prefers the exact name', async () => {
    await page.setContent(`<button ${title('long')}>Delete all</button><button ${title('exact')}>Delete</button>`);
    await clickByRoleViaPlaywright({ cdpUrl: 'test', role: 'button', name: 'Delete' });
    expect(await page.title()).toBe('exact');
  });

  it('candidates never print a typed value', async () => {
    await page.setContent('<input title="Code" aria-label="Code"><input title="Code" type="password" value="hunter2">');
    await page.locator('input').first().fill('typed-secret');
    const error: unknown = await clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Code' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AmbiguousTargetError);
    expect((error as Error).message).not.toContain('typed-secret');
    expect((error as Error).message).not.toContain('hunter2');
  });

  it('a candidate wrapping a contenteditable does not print what was typed there', async () => {
    await page.setContent(
      '<div>Reply <div contenteditable="true" id="c1"></div></div><div>Reply <div contenteditable="true" id="c2"></div></div>',
    );
    await page.locator('#c1').fill('MY PRIVATE DRAFT');
    await page.locator('#c2').fill('second draft');
    const error: unknown = await clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Reply' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AmbiguousTargetError);
    const message = (error as Error).message;
    expect(message).toContain('[0] div "Reply"');
    expect(message).not.toContain('PRIVATE');
    expect(message).not.toContain('second draft');
  });

  it('does not search inside iframes', async () => {
    await page.setContent('<iframe srcdoc="<button>Only inside</button>"></iframe>');
    await page.frameLocator('iframe').getByRole('button').waitFor();
    await expect(clickByTextViaPlaywright({ cdpUrl: 'test', text: 'Only inside', timeoutMs: 600 })).rejects.toThrow(
      /timed out|Timeout/,
    );
  });
});
