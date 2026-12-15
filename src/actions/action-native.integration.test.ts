import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CrawlPage } from '../browser.js';
import { takeScreenshotViaPlaywright } from '../capture/screenshot.js';
import type * as Connection from '../connection.js';
import { markHeadlessBrowser } from '../page-utils.js';

import { setDeviceViaPlaywright } from './emulation.js';
import { clickViaPlaywright } from './interaction.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);
describe.skipIf(executablePath === undefined)('native action state (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
  });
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

  it('captures inline, blob and failed-load frames through the public APIs', async () => {
    await page.route('http://localhost/embedded', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<button>Outer</button>' }),
    );
    await page.route('http://localhost/missing', (route) => route.abort('connectionrefused'));
    await page.goto('http://localhost/embedded');
    await page.evaluate(() => {
      const blob = new Blob(['<button>Blob frame</button>'], { type: 'text/html' });
      for (const url of ['data:text/html,<button>Data frame</button>', URL.createObjectURL(blob), '/missing']) {
        const frame = document.createElement('iframe');
        frame.src = url;
        document.body.appendChild(frame);
      }
    });
    await expect
      .poll(() => page.frames().map((frame) => new URL(frame.url() || 'about:blank').protocol))
      .toEqual(expect.arrayContaining(['data:', 'blob:', 'chrome-error:']));
    const target = new CrawlPage('test', 'target', { allowedHostnames: ['localhost'] });
    const result = await target.snapshot({ interactive: true, compact: true });
    expect(result.snapshot).toContain('Outer');
    expect(result.snapshot).toContain('Data frame');
    expect(result.snapshot).toContain('Blob frame');
    expect((await target.screenshot()).subarray(1, 4).toString()).toBe('PNG');
    const pdf = await target.pdf();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.subarray(-16).toString()).toContain('%%EOF');
  });

  it('exports an untagged PDF even for structured content', async () => {
    await page.setContent('<main><h1>Report</h1><p>Body</p></main>');
    const target = new CrawlPage('test', 'target');
    const pdf = await target.pdf();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.includes('/StructTreeRoot')).toBe(false);
    expect(pdf.includes('/MarkInfo')).toBe(false);
  });

  it('captures a page with an embedded Chromium PDF viewer', async () => {
    await page.setContent('<p>Embedded document</p>');
    const pdf = await page.pdf();
    const documentUrl = 'https://localhost/document.pdf';
    await page.route(documentUrl, (route) => route.fulfill({ contentType: 'application/pdf', body: pdf }));
    await page.route('https://localhost/embedded', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<h1>Document preview</h1><iframe src="/document.pdf"></iframe>',
      }),
    );
    await page.goto('https://localhost/embedded');
    // The PDF frame commits before Chromium finishes building the viewer's shadow tree.
    await expect
      .poll(async () => {
        const viewer = page
          .frames()
          .find(
            (frame) =>
              frame.url() === documentUrl && frame.parentFrame()?.url().startsWith('chrome-extension://') === true,
          )
          ?.parentFrame();
        return await viewer?.evaluate(
          () => document.querySelector<HTMLElement & { loadState_: string }>('pdf-viewer')?.loadState_,
        );
      })
      .toBe('success');
    const target = new CrawlPage('test', 'target', { allowedHostnames: ['localhost'] });
    expect((await target.snapshot()).snapshot).toContain('Document preview');
    expect((await target.screenshot()).subarray(1, 4).toString()).toBe('PNG');
  });

  it('checks a network frame nested inside an inline document', async () => {
    await page.route('https://fixture.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Nested document</p>' }),
    );
    await page.setContent('<iframe srcdoc="<iframe src=https://fixture.test/child></iframe>"></iframe>');
    await page.frameLocator('iframe').frameLocator('iframe').getByText('Nested document').waitFor();
    const target = new CrawlPage('test', 'target', { requireAllowlistedHostnames: true });
    for (const capture of [() => target.snapshot(), () => target.screenshot(), () => target.pdf()]) {
      await expect(capture()).rejects.toMatchObject({ name: 'InvalidBrowserNavigationUrlError' });
    }
  });

  it('caps the PDF it returns and keeps page storage calls working', async () => {
    await page.route('http://localhost/app', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Report</p>' }),
    );
    await page.goto('http://localhost/app');
    const target = new CrawlPage('test', 'target', { allowedHostnames: ['localhost'] });
    await expect(target.pdf({ maxBytes: 16 })).rejects.toThrow('over the 16 byte limit');
    const pdf = await target.pdf();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.subarray(-16).toString()).toContain('%%EOF');
    await target.storageSet('local', 'plan', 'monthly', { timeoutMs: 5000 });
    expect(await target.storageGet('local', 'plan', { timeoutMs: 5000 })).toEqual({ plan: 'monthly' });
    await target.storageClear('local', { timeoutMs: 5000 });
    expect(await target.storageGet('local')).toEqual({});
  });

  it('keeps typed text out of the error when the field goes away mid-action', async () => {
    await page.setContent('<iframe srcdoc="<input aria-label=Code>"></iframe>');
    const field = page.frameLocator('iframe').getByLabel('Code');
    await field.waitFor();
    const target = new CrawlPage('test', 'target');
    const { refs } = await target.snapshot({ interactive: true, compact: true });
    const ref = Object.entries(refs).find(([, info]) => info.role === 'textbox')?.[0] ?? '';
    await field.evaluate((input: HTMLInputElement) => {
      input.disabled = true;
    });
    const pending = target.type(ref, 'hunter2-secret', { timeoutMs: 5000 }).catch((err: unknown) => err);
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      document.querySelector('iframe')?.remove();
    });
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message}\n${String((error as Error).stack)}`).not.toMatch(/hunter2-secret|Call log/);
  });

  it('cancels a waiting click without disconnecting another tab', async () => {
    const other = await browser.newPage();
    try {
      await other.setContent('<button onclick="this.textContent=\'clicked\'">Ready</button>');
      const controller = new AbortController();
      const reason = new Error('cancel only this click');
      const result = clickViaPlaywright({ cdpUrl: 'test', selector: '#not-present', signal: controller.signal });
      const rejected = expect(result).rejects.toBe(reason);
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort(reason);
      await rejected;
      expect(browser.isConnected()).toBe(true);
      await other.getByRole('button').click();
      expect(await other.getByRole('button').innerText()).toBe('clicked');
      await page.setContent('<button>Control</button>');
      await clickViaPlaywright({ cdpUrl: 'test', selector: 'button' });
    } finally {
      await other.close();
    }
  });

  it('activates background tabs for ordinary and labeled screenshots only in detected headless sessions', async () => {
    const other = await browser.newPage();
    try {
      await page.setContent('<main>Hello</main>');
      await other.bringToFront();
      const activate = vi.spyOn(page, 'bringToFront');
      const target = new CrawlPage('test', 'target');
      await target.screenshot();
      expect(activate).not.toHaveBeenCalled();

      markHeadlessBrowser(browser);
      const screenshot = await target.screenshot();
      expect(activate).toHaveBeenCalledTimes(1);
      expect(screenshot.readUInt32BE(16)).toBeGreaterThan(0);
      await other.bringToFront();
      const labeled = await target.screenshotWithLabels([]);
      expect(activate).toHaveBeenCalledTimes(2);
      expect(labeled.buffer.readUInt32BE(16)).toBeGreaterThan(0);

      const nativeCapture = vi.spyOn(page, 'screenshot');
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => {
        release = resolve;
      });
      activate.mockReturnValueOnce(stalled).mockReturnValueOnce(stalled);
      try {
        await expect(target.screenshotWithLabels([], { timeoutMs: 100 })).rejects.toMatchObject({
          name: 'TimeoutError',
        });
        await expect(target.screenshot({ timeoutMs: 100 })).rejects.toThrow('timed out');
        expect(nativeCapture).not.toHaveBeenCalled();
        const retried = await target.screenshot();
        expect(retried.readUInt32BE(16)).toBeGreaterThan(0);
      } finally {
        release();
      }
      await Promise.resolve();
      expect(nativeCapture).toHaveBeenCalledOnce();
    } finally {
      await other.close();
    }
  });
  it('leaves the native timeout for labeled captures to Playwright unless the caller supplies one', async () => {
    page.setDefaultTimeout(150);
    const nativeCapture = vi.spyOn(page, 'screenshot');
    const target = new CrawlPage('test', 'target');
    await target.screenshotWithLabels([]);
    expect(nativeCapture).toHaveBeenLastCalledWith({ type: 'png', timeout: undefined });
    await target.screenshotWithLabels([], { timeoutMs: 0 });
    expect(nativeCapture).toHaveBeenLastCalledWith({ type: 'png', timeout: 0 });
  });
  it('keeps mobile metrics and touch settings across a screenshot', async () => {
    await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><button>Mobile</button>');
    await setDeviceViaPlaywright({ cdpUrl: 'test', name: 'iPhone 13' });
    const before = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      touch: navigator.maxTouchPoints,
    }));
    const result = await takeScreenshotViaPlaywright({ cdpUrl: 'test' });
    expect(result.buffer.readUInt32BE(16)).toBe(1170);
    expect(
      await page.evaluate(() => ({ width: innerWidth, height: innerHeight, touch: navigator.maxTouchPoints })),
    ).toEqual(before);
    expect(before.touch).toBe(5);
  });
});
