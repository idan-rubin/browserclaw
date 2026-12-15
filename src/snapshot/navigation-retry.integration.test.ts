import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';
import { NavigationRaceError } from '../errors.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
}));

import { snapshotAi } from './ai-snapshot.js';
import { snapshotAria, snapshotRole } from './aria-snapshot.js';
import * as markers from './native-markers.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const localFixture = { cdpUrl: 'test', ssrfPolicy: { allowedHostnames: ['127.0.0.1'] } };
const rows = Array.from({ length: 400 }, (_, i) => `<li><button>Item ${String(i)}</button></li>`).join('');

describe.skipIf(executablePath === undefined)('snapshot retry across navigation (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      res.writeHead(200, { 'content-type': 'text/html' });
      if (path === '/next') {
        res.end('<button>Continue previous-field-value</button>');
        return;
      }
      const label = path === '/b' ? 'Landed' : 'Leaving';
      const loop = path === '/loop' ? `<script>setTimeout(() => location.reload(), 40)</script>` : '';
      res.end(`<!doctype html><title>stable refs</title><button>${label}</button><ul>${rows}</ul>${loop}`);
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

  it.each(['role', 'aria'])('keeps field redaction across a %s navigation retry', async (mode) => {
    await page.setContent('<input type="password" value="previous-field-value"><button>Next</button>');
    const mark = vi.spyOn(markers, 'markNativeRefs').mockImplementationOnce(async () => {
      await page.goto(base + '/next');
      throw new Error('Document changed before marking');
    });
    try {
      const result = await (mode === 'role' ? snapshotRole(localFixture) : snapshotAria(localFixture));
      const output = JSON.stringify(result);
      expect(output).toContain('Continue');
      expect(output).not.toContain('previous-field-value');
      expect(mark).toHaveBeenCalledTimes(2);
    } finally {
      mark.mockRestore();
    }
  });

  const navigateSoon = async () => {
    await page.goto(`${base}/a`);
    await page.evaluate((url) => {
      setTimeout(() => {
        location.assign(url);
      }, 0);
    }, `${base}/b`);
  };

  it('a snapshot taken while the page navigates describes one whole document', async () => {
    for (let round = 0; round < 10; round++) {
      await navigateSoon();
      const result = await snapshotAi({ ...localFixture, timeoutMs: 5000 });
      expect(result.contentMeta?.sourceUrl).toBe(new URL(base).origin + '/');
      const landed = result.snapshot.includes('"Landed"');
      expect(result.snapshot).toMatch(/"(?:Landed|Leaving)"/);
      expect(result.snapshot).not.toContain(landed ? '"Leaving"' : '"Landed"');
    }
  }, 60_000);

  it('role and raw aria snapshots retry the same way', async () => {
    for (let round = 0; round < 5; round++) {
      await navigateSoon();
      const role = await snapshotRole({ ...localFixture, timeoutMs: 5000 });
      expect(role.snapshot).toMatch(/"(?:Landed|Leaving)"/);
      await navigateSoon();
      const raw = await snapshotAria({ ...localFixture, timeoutMs: 5000 });
      expect(raw.nodes.some((node) => node.name === 'Landed' || node.name === 'Leaving')).toBe(true);
    }
  }, 60_000);

  it('a page that never stops reloading fails with NavigationRaceError, not Playwright text', async () => {
    await page.goto(`${base}/loop`);
    const outcomes: string[] = [];
    for (let round = 0; round < 5; round++) {
      const outcome = await snapshotAi({ ...localFixture, timeoutMs: 3000 }).then(
        () => 'ok',
        (error: unknown) => (error instanceof NavigationRaceError ? 'race' : String(error)),
      );
      outcomes.push(outcome);
    }
    expect(outcomes.every((outcome) => outcome === 'ok' || outcome === 'race')).toBe(true);
  }, 60_000);
});
