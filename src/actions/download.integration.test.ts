import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CrawlPage } from '../browser.js';
import type * as Connection from '../connection.js';
import { DEFAULT_BROWSER_TMP_DIR, DEFAULT_DOWNLOAD_DIR } from '../security.js';
import { ensureBrowserStagingDirectory } from '../staging-directory.js';
import type { SsrfPolicy } from '../types.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const policy: SsrfPolicy = { allowedHostnames: ['localhost'] };
const PAYLOAD = 'report payload';

describe.skipIf(executablePath === undefined)('output paths (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  let server: Server;
  let origin: string;
  let managed: string;
  let outside: string;

  const linkRef = async (target: CrawlPage, name: string): Promise<string> => {
    const { refs } = await target.snapshot({ interactive: true, compact: true });
    const found = Object.entries(refs).find(([, info]) => info.role === 'link' && info.name === name)?.[0];
    if (found === undefined) throw new Error(`no link "${name}" in the snapshot`);
    return found;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/report.txt') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="report.txt"',
        });
        res.end(PAYLOAD);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>reports</title><a href="/report.txt">Report</a>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    ensureBrowserStagingDirectory(DEFAULT_BROWSER_TMP_DIR, 'downloads');
    managed = await realpath(await mkdtemp(join(DEFAULT_DOWNLOAD_DIR, 'integration-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'browserclaw-output-')));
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
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(managed, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('saves a clicked download under the managed directory and refuses a path outside it', async () => {
    await page.goto(origin);
    const target = new CrawlPage('test', 'target', policy);
    const inside = join(managed, 'report.txt');
    const result = await target.download(await linkRef(target, 'Report'), inside, { timeoutMs: 15_000 });
    expect(result).toMatchObject({ suggestedFilename: 'report.txt', path: inside });
    expect(await readFile(inside, 'utf8')).toBe(PAYLOAD);

    const escaped = join(outside, 'report.txt');
    await expect(target.download(await linkRef(target, 'Report'), escaped, { timeoutMs: 15_000 })).rejects.toThrow(
      'outside allowed directories',
    );
    expect(existsSync(escaped)).toBe(false);
  }, 60_000);

  it('saves a clicked download under a directory the handle was given', async () => {
    await page.goto(origin);
    const target = new CrawlPage('test', 'target', policy, [outside]);
    const chosen = join(outside, 'chosen.txt');
    await target.download(await linkRef(target, 'Report'), chosen, { timeoutMs: 15_000 });
    expect(await readFile(chosen, 'utf8')).toBe(PAYLOAD);
    await expect(
      target.download(await linkRef(target, 'Report'), join(managed, 'chosen.txt'), { timeoutMs: 15_000 }),
    ).rejects.toThrow('outside allowed directories');
  }, 60_000);

  it('refuses a download the page builds itself when no policy is passed', async () => {
    await page.route('http://93.184.216.34/reports', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<a download="report.txt">Report</a>' }),
    );
    await page.goto('http://93.184.216.34/reports');
    const target = new CrawlPage('test', 'target');
    const path = join(managed, 'built.txt');
    const refused = expect(target.waitForDownload({ path, timeoutMs: 15_000 })).rejects.toThrow(
      '"blob:" URLs are not allowed',
    );
    await page.evaluate(() => {
      const link = document.querySelector('a');
      if (link === null) return;
      link.href = URL.createObjectURL(new Blob(['built in the page']));
      setTimeout(() => {
        link.click();
      }, 500);
    });
    await refused;
    expect(existsSync(path)).toBe(false);
  }, 60_000);

  it('writes a trace only inside the managed directory', async () => {
    await page.setContent('<p>Traced</p>');
    const target = new CrawlPage('test', 'target');
    await target.traceStart();
    await expect(target.traceStop(join(outside, 'trace.zip'))).rejects.toThrow('outside allowed directories');
    const inside = join(managed, 'trace.zip');
    await target.traceStop(inside);
    expect((await readFile(inside)).subarray(0, 2).toString()).toBe('PK');
    expect(existsSync(join(outside, 'trace.zip'))).toBe(false);
  }, 60_000);
});
