import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';
import { NavigationRaceError } from '../errors.js';

import { pdfViaPlaywright } from './pdf.js';
import { screenshotWithLabelsViaPlaywright, takeScreenshotViaPlaywright } from './screenshot.js';

const mocks = vi.hoisted(() => ({ getPage: vi.fn(), bounds: vi.fn() }));
vi.mock('../connection.js', async (original) => ({
  ...(await original<typeof Connection>()),
  getPageForTargetId: mocks.getPage,
  resolveRefLocator: () => Promise.resolve({ locator: { boundingBox: mocks.bounds } }),
}));
vi.mock('./screenshot-capture.js', () => ({
  captureScreenshotWithEmulation: (page: Page) => page.screenshot(),
  withScreenshotRendering: <T>(_page: Page, _signal: AbortSignal, capture: () => Promise<T>) => capture(),
}));

const cdpUrl = 'http://localhost:9222';
const captures = [
  ['screenshot', () => takeScreenshotViaPlaywright({ cdpUrl })],
  ['labeled screenshot', () => screenshotWithLabelsViaPlaywright({ cdpUrl, refs: [] })],
  ['PDF', () => pdfViaPlaywright({ cdpUrl })],
] as const;

function fixture() {
  const frame = { url: () => 'about:blank', isDetached: () => false };
  const render = vi.fn(() => Promise.resolve(Buffer.from('fixture')));
  const overlay = { evaluate: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined) };
  const page = Object.assign(new EventEmitter(), {
    url: frame.url,
    mainFrame: () => frame,
    frames: () => [frame],
    pdf: render,
    screenshot: render,
    evaluate: () => Promise.resolve({ width: 100, height: 100 }),
    evaluateHandle: () => Promise.resolve(overlay),
  });
  mocks.getPage.mockResolvedValue(page);
  return { page, frame, render, overlay };
}

describe.each(captures)('%s document admission', (_name, capture) => {
  it('discards bytes on a same-URL commit and allows a fresh capture', async () => {
    const { page, frame, render } = fixture();
    render.mockImplementationOnce(() => {
      page.emit('framenavigated', frame);
      return Promise.resolve(Buffer.from('changed'));
    });
    await expect(capture()).rejects.toBeInstanceOf(NavigationRaceError);
    expect(page.listenerCount('frameattached')).toBe(0);
    await expect(capture()).resolves.toMatchObject({ buffer: Buffer.from('fixture') });
  });

  it.each(['http://127.0.0.1/', 'blob:http://127.0.0.1/fixture'])(
    'checks the network origin of %s before rendering',
    async (url) => {
      const { page, frame, render } = fixture();
      vi.spyOn(page, 'frames').mockReturnValue([frame, { ...frame, url: () => url }]);
      await expect(capture()).rejects.toMatchObject({ name: 'InvalidBrowserNavigationUrlError' });
      expect(render).not.toHaveBeenCalled();
    },
  );
});

describe('PDF limits', () => {
  it('refuses a document over the requested size and returns one within it', async () => {
    const { render } = fixture();
    render.mockResolvedValue(Buffer.alloc(11));
    await expect(pdfViaPlaywright({ cdpUrl, maxBytes: 10 })).rejects.toThrow('PDF is 11 bytes, over the 10 byte limit');
    await expect(pdfViaPlaywright({ cdpUrl, maxBytes: 11 })).resolves.toMatchObject({ buffer: Buffer.alloc(11) });
  });

  it('caps a document at 64 MiB by default', async () => {
    const { render } = fixture();
    const limit = 64 * 1024 * 1024;
    render.mockResolvedValueOnce({ byteLength: limit + 1 } as Buffer<ArrayBuffer>);
    await expect(pdfViaPlaywright({ cdpUrl })).rejects.toThrow(`over the ${String(limit)} byte limit`);
    const allowed = { byteLength: limit } as Buffer<ArrayBuffer>;
    render.mockResolvedValueOnce(allowed);
    await expect(pdfViaPlaywright({ cdpUrl })).resolves.toEqual({ buffer: allowed });
  });

  it('stops waiting for an export that never finishes', async () => {
    const { page, render } = fixture();
    render.mockReturnValue(new Promise<Buffer<ArrayBuffer>>(() => undefined));
    vi.useFakeTimers();
    try {
      const byDefault = expect(pdfViaPlaywright({ cdpUrl })).rejects.toThrow('timed out');
      const shortened = expect(pdfViaPlaywright({ cdpUrl, timeoutMs: 500 })).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(500);
      await shortened;
      expect(page.listenerCount('framenavigated')).toBe(2);
      await vi.advanceTimersByTimeAsync(29500);
      await byDefault;
      expect(render).toHaveBeenCalledTimes(2);
      expect(page.listenerCount('framenavigated')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('removes the original label overlay when an extension and its blob frame attach during capture', async () => {
  const { page, render, overlay } = fixture();
  mocks.bounds.mockResolvedValue({ x: 5, y: 5, width: 20, height: 20 });
  render.mockImplementationOnce(() => {
    const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    page.emit('frameattached', { url: () => `${origin}/panel.html` });
    page.emit('framenavigated', { url: () => `blob:${origin}/fixture` });
    return Promise.resolve(Buffer.from('changed'));
  });
  await expect(screenshotWithLabelsViaPlaywright({ cdpUrl, refs: ['e1'] })).resolves.toMatchObject({
    buffer: Buffer.from('changed'),
  });
  expect(overlay.evaluate).toHaveBeenCalledOnce();
  expect(overlay.dispose).toHaveBeenCalledOnce();
});
