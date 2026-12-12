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
  let exported = Buffer.alloc(0);
  let offset = 0;
  const send = vi.fn(async (method: string, params?: { size?: number }) => {
    if (method === 'Page.printToPDF') {
      exported = await render();
      offset = 0;
      return { stream: 'pdf-stream' };
    }
    if (method !== 'IO.read') return {};
    const chunk = exported.subarray(offset, offset + (params?.size ?? exported.byteLength));
    offset += chunk.byteLength;
    return { data: chunk.toString('base64'), base64Encoded: true, eof: offset >= exported.byteLength };
  });
  const session = {
    send: (method: string, params?: { size?: number }) =>
      method === 'Page.getFrameTree'
        ? Promise.resolve({ frameTree: { frame: { loaderId: 'doc', url: frame.url() } } })
        : send(method, params),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const page = Object.assign(new EventEmitter(), {
    url: frame.url,
    mainFrame: () => frame,
    frames: () => [frame],
    context: () => ({ newCDPSession: () => Promise.resolve(session) }),
    screenshot: render,
    evaluate: () => Promise.resolve({ width: 100, height: 100 }),
    evaluateHandle: () => Promise.resolve(overlay),
  });
  mocks.getPage.mockResolvedValue(page);
  return { page, frame, render, overlay, send };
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
    await expect(pdfViaPlaywright({ cdpUrl, maxBytes: 10 })).rejects.toThrow('PDF is over the 10 byte limit');
    await expect(pdfViaPlaywright({ cdpUrl, maxBytes: 11 })).resolves.toMatchObject({ buffer: Buffer.alloc(11) });
  });

  it('stops reading the export once it passes the limit', async () => {
    const { send } = fixture();
    const chunk = Buffer.alloc(1024 * 1024).toString('base64');
    send.mockImplementation((method: string) =>
      Promise.resolve(
        method === 'Page.printToPDF' ? { stream: 'pdf-stream' } : { data: chunk, base64Encoded: true, eof: false },
      ),
    );
    await expect(pdfViaPlaywright({ cdpUrl, maxBytes: 1024 * 1024 + 1 })).rejects.toThrow(
      'over the 1048577 byte limit',
    );
    expect(send.mock.calls.filter(([method]) => method === 'IO.read')).toHaveLength(2);
    expect(send).toHaveBeenLastCalledWith('IO.close', { handle: 'pdf-stream' });
  });

  it('caps a document at 64 MiB by default', async () => {
    const { send } = fixture();
    const chunk = Buffer.alloc(1024 * 1024).toString('base64');
    let reads = 0;
    send.mockImplementation((method: string) => {
      if (method === 'Page.printToPDF') return Promise.resolve({ stream: 'pdf-stream' });
      if (method === 'IO.read') reads += 1;
      return Promise.resolve({ data: chunk, base64Encoded: true, eof: reads === 64 });
    });
    await expect(pdfViaPlaywright({ cdpUrl })).resolves.toMatchObject({ buffer: { byteLength: 64 * 1024 * 1024 } });
    reads = -1;
    await expect(pdfViaPlaywright({ cdpUrl })).rejects.toThrow(`over the ${String(64 * 1024 * 1024)} byte limit`);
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
      expect(page.listenerCount('frameattached')).toBe(1);
      await vi.advanceTimersByTimeAsync(29500);
      await byDefault;
      expect(render).toHaveBeenCalledTimes(2);
      expect(page.listenerCount('frameattached')).toBe(0);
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
