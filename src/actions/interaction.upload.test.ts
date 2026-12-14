import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';

import { armFileUploadViaPlaywright, setInputFilesViaPlaywright, uploadViaPlaywright } from './interaction.js';
import type * as UploadFiles from './upload-files.js';

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  restored: vi.fn(),
  locator: vi.fn(),
  files: vi.fn(),
  document: vi.fn((frame: { document: string; origin: string }, timeoutMs: number) => {
    void timeoutMs;
    return Promise.resolve({ id: frame.document, origin: frame.origin });
  }),
  documents: vi.fn((page: { frames: () => { document: string; origin: string }[] }) =>
    Promise.resolve({
      documents: new Set(page.frames().map((frame) => frame.document)),
      origins: new Set(
        page
          .frames()
          .map((frame) => frame.origin)
          .filter((origin) => origin !== 'null'),
      ),
    }),
  ),
}));
vi.mock('./frame-origin.js', () => ({ frameDocument: mocks.document, pageDocuments: mocks.documents }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.restored,
  resolveRefLocator: (page: unknown, ref: string) =>
    Promise.resolve().then(() => ({ locator: mocks.locator(page, ref) as unknown })),
}));
vi.mock('./upload-files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof UploadFiles>()),
  resolveUploadFiles: mocks.files,
}));
vi.mock('./navigation.js', () => ({
  assertInteractionNavigationCompletedSafely: (opts: { action: () => Promise<unknown> }) => opts.action(),
}));

interface FakeFrame {
  url: () => string;
  parentFrame: () => FakeFrame | null;
  origin: string;
  document: string;
}

function fakeFrame(
  url: string,
  parent: FakeFrame | null = null,
  origin = URL.canParse(url) ? new URL(url).origin : 'null',
): FakeFrame {
  return { url: () => url, parentFrame: () => parent, origin, document: randomUUID() };
}

function fixture(
  frames: FakeFrame[] = [fakeFrame('about:blank')],
  owner: FakeFrame | null = frames[0],
  target: FakeFrame = frames[0],
) {
  const events: string[] = [];
  const setFiles = vi.fn().mockResolvedValue(undefined);
  const input = { ownerFrame: () => Promise.resolve(owner), evaluate: vi.fn().mockResolvedValue(undefined) };
  const chooser = { setFiles, element: () => input };
  const emitter = new EventEmitter();
  const page = Object.assign(emitter, {
    url: () => 'about:blank',
    frames: () => frames,
    keyboard: { press: vi.fn().mockResolvedValue(undefined) },
    waitForEvent: (_name: string, opts: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        events.push('listener');
        const cleanup = () => {
          emitter.off('filechooser', complete);
          opts.signal.removeEventListener('abort', abort);
        };
        const complete = () => {
          cleanup();
          resolve(chooser);
        };
        const abort = () => {
          cleanup();
          reject(new Error('chooser cancelled'));
        };
        emitter.once('filechooser', complete);
        opts.signal.addEventListener('abort', abort, { once: true });
      }),
  });
  const click = vi.fn(() => {
    events.push('click');
    expect(emitter.listenerCount('filechooser')).toBe(1);
    emitter.emit('filechooser');
    return Promise.resolve();
  });
  mocks.page.mockResolvedValue(page as unknown as Page);
  const current = vi.fn().mockResolvedValue(true);
  mocks.locator.mockReturnValue({
    click,
    elementHandle: () =>
      Promise.resolve({
        ownerFrame: () => Promise.resolve(target),
        evaluate: current,
        dispose: () => Promise.resolve(),
      }),
  });
  mocks.files.mockResolvedValue(['/validated/file.txt']);
  return { events, setFiles, emitter, click, page, current };
}

describe('atomic upload', () => {
  it('rejects an element detached while its upload document is identified', async () => {
    const control = fixture();
    control.current.mockResolvedValue(false);
    await expect(uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] })).rejects.toMatchObject({
      name: 'StaleRefError',
      reason: 'document-replaced',
    });
    expect(control.click).not.toHaveBeenCalled();
    expect(mocks.files).not.toHaveBeenCalled();
    expect(control.setFiles).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['ordinary', 'unrelated abort', 'matching abort'] as const)(
    'preserves direct file setter errors during cancellation: %s',
    async (kind) => {
      const control = fixture();
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      const error = new Error('native file setter failed', {
        cause: kind === 'matching abort' ? reason : new Error('other'),
      });
      if (kind !== 'ordinary') error.name = 'AbortError';
      const elementHandle = vi.fn();
      mocks.restored.mockResolvedValue(control.page);
      mocks.locator.mockReturnValue({
        setInputFiles: () => {
          controller.abort(reason);
          return Promise.reject(error);
        },
        elementHandle,
      });
      await expect(
        setInputFilesViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], signal: controller.signal }),
      ).rejects.toBe(kind === 'matching abort' ? reason : error);
      expect(elementHandle).not.toHaveBeenCalled();
    },
  );

  it('registers the chooser before clicking and reuses its page for the entire operation', async () => {
    const control = fixture();
    await uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], browserFilesystemLocal: false });
    expect(control.events).toEqual(['listener', 'click']);
    expect(mocks.page).toHaveBeenCalledOnce();
    expect(mocks.restored).not.toHaveBeenCalled();
    expect(mocks.files).toHaveBeenCalledWith(expect.objectContaining({ browserFilesystemLocal: false }));
    expect(control.setFiles).toHaveBeenCalledWith(['/validated/file.txt'], expect.anything());
    const options: unknown = control.setFiles.mock.calls[0]?.[1];
    expect(options).toHaveProperty('signal', expect.any(AbortSignal));
  });

  it.each([
    ['cross-origin', 'https://ads.example/collect'],
    ['same-origin', 'https://app.example/widget'],
  ])('refuses the winning chooser from an unrelated pre-existing %s frame', async (_name, attackerUrl) => {
    const main = fakeFrame('https://app.example/form');
    const attacker = fakeFrame(attackerUrl, main);
    const control = fixture([main, attacker], attacker, main);
    await expect(uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] })).rejects.toThrow(
      'different document than the clicked ref',
    );
    expect(mocks.document).toHaveBeenCalledOnce();
    expect(mocks.document).toHaveBeenCalledWith(main, expect.any(Number));
    expect(mocks.documents).not.toHaveBeenCalled();
    expect(mocks.files).not.toHaveBeenCalled();
    expect(control.setFiles).not.toHaveBeenCalled();
    expect(control.page.keyboard.press).toHaveBeenCalledWith('Escape');
  });

  it('refuses the clicked frame after it replaces its document before opening the chooser', async () => {
    const main = fakeFrame('https://app.example/form');
    const control = fixture([main], main, main);
    control.click.mockImplementation(() => {
      main.document = randomUUID();
      control.emitter.emit('filechooser');
      return Promise.resolve();
    });
    await expect(uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] })).rejects.toThrow(
      'different document than the clicked ref',
    );
    expect(mocks.files).not.toHaveBeenCalled();
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it.each([
    ['another origin', fakeFrame('https://other.example/collect')],
    [
      'another origin nested in the page',
      fakeFrame('https://other.example/collect', fakeFrame('https://app.example/form')),
    ],
    [
      'a blank document under another origin',
      fakeFrame('about:blank', fakeFrame('https://other.example/collect'), 'https://other.example'),
    ],
    ['the same host over another scheme', fakeFrame('http://app.example/form')],
    [
      'a data document in the page',
      fakeFrame('data:text/html,<input type=file>', fakeFrame('https://app.example/form')),
    ],
    [
      'a sandboxed frame at the armed address',
      fakeFrame('https://app.example/form', fakeFrame('https://app.example/form'), 'null'),
    ],
    ['a detached document', null],
  ])('refuses a chooser opened by %s after arming', async (_name, owner) => {
    const control = fixture([fakeFrame('https://app.example/form')], owner);
    await expect(uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] })).rejects.toThrow(
      'different document than the clicked ref',
    );
    expect(mocks.files).not.toHaveBeenCalled();
    expect(control.setFiles).not.toHaveBeenCalled();
    expect(control.page.keyboard.press).toHaveBeenCalledWith('Escape');
  });

  it('refuses a foreign chooser for a two-phase arm as well', async () => {
    const control = fixture([fakeFrame('https://app.example/form')], fakeFrame('https://other.example/collect'));
    const { done } = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: ['file.txt'] });
    control.emitter.emit('filechooser');
    await expect(done).rejects.toThrow('not in the page when the upload was armed');
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it('refuses a chooser from a frame that left the armed origin after arming', async () => {
    const main = fakeFrame('https://app.example/form');
    const widget = fakeFrame('https://app.example/widget', main);
    const control = fixture([main, widget], widget);
    const { done } = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: ['file.txt'] });
    widget.url = () => 'https://other.example/collect';
    widget.origin = 'https://other.example';
    widget.document = randomUUID();
    control.emitter.emit('framenavigated', widget);
    control.emitter.emit('filechooser');
    await expect(done).rejects.toThrow('not in the page when the upload was armed');
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it('refuses a frame added after arming at the address of a frame with no origin of its own', async () => {
    const main = fakeFrame('https://app.example/form');
    const sandboxed = fakeFrame('https://widget.example/upload', main, 'null');
    const control = fixture([main, sandboxed], fakeFrame('https://widget.example/upload', main));
    await expect(uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] })).rejects.toThrow(
      'different document than the clicked ref',
    );
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it('delivers files to an armed document with no origin of its own that moved within itself', async () => {
    const main = fakeFrame('https://app.example/form');
    const embedded = fakeFrame('data:text/html,<input type=file>', main);
    const control = fixture([main, embedded], embedded);
    const { done } = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: ['file.txt'] });
    embedded.url = () => 'data:text/html,<input type=file>#details';
    control.emitter.emit('framenavigated', embedded);
    control.emitter.emit('filechooser');
    await done;
    expect(control.setFiles).toHaveBeenCalledWith(['/validated/file.txt'], expect.anything());
  });

  it('refuses an armed frame that loaded another document at the same address', async () => {
    const main = fakeFrame('https://app.example/form');
    const sandboxed = fakeFrame('https://widget.example/upload', main, 'null');
    const control = fixture([main, sandboxed], sandboxed);
    const { done } = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: ['file.txt'] });
    sandboxed.origin = 'https://widget.example';
    sandboxed.document = randomUUID();
    control.emitter.emit('framenavigated', sandboxed);
    control.emitter.emit('filechooser');
    await expect(done).rejects.toThrow('not in the page when the upload was armed');
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it('delivers files to the clicked document when it has no origin of its own', async () => {
    const main = fakeFrame('https://app.example/form');
    const sandboxed = fakeFrame('https://app.example/form', main, 'null');
    const control = fixture([main, sandboxed], sandboxed, sandboxed);
    await uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] });
    expect(control.setFiles).toHaveBeenCalledWith(['/validated/file.txt'], expect.anything());
    expect(mocks.document).toHaveBeenCalledTimes(2);
    expect(mocks.document).toHaveBeenNthCalledWith(1, sandboxed, expect.any(Number));
    expect(mocks.document).toHaveBeenNthCalledWith(2, sandboxed, expect.any(Number));
  });

  it.each([
    ['the main document', (main: FakeFrame) => main],
    ['an embedded document', (main: FakeFrame) => fakeFrame('https://widget.example/upload', main)],
    ['an inherited blank document', (main: FakeFrame) => fakeFrame('about:blank', main, 'https://app.example')],
  ])('delivers files to the clicked ref in %s', async (_name, target) => {
    const main = fakeFrame('https://app.example/form');
    const clicked = target(main);
    const control = fixture(clicked === main ? [main] : [main, clicked], clicked, clicked);
    await uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'] });
    expect(control.setFiles).toHaveBeenCalledWith(['/validated/file.txt'], expect.anything());
  });

  it('cancels the armed chooser immediately when the click fails', async () => {
    const blocked = fixture();
    blocked.click.mockRejectedValue(new Error('click failed'));
    await expect(
      uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], timeoutMs: 30000 }),
    ).rejects.toThrow('click failed');
    expect(blocked.emitter.listenerCount('filechooser')).toBe(0);
    expect(blocked.setFiles).not.toHaveBeenCalled();
  });

  it('cancels page acquisition without installing a late listener', async () => {
    const control = fixture();
    let resolvePage: (page: unknown) => void = () => undefined;
    mocks.page.mockReturnValue(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );
    const controller = new AbortController();
    const pending = uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], signal: controller.signal });
    controller.abort(new Error('cancel before page'));
    await expect(pending).rejects.toThrow('cancel before page');
    resolvePage(control.emitter);
    await Promise.resolve();
    expect(control.events).toEqual([]);
    expect(control.setFiles).not.toHaveBeenCalled();
  });

  it('disposes an element handle that arrives after upload cancellation', async () => {
    const control = fixture();
    const controller = new AbortController();
    const dispose = vi.fn().mockResolvedValue(undefined);
    let resolveHandle!: (handle: { dispose: typeof dispose }) => void;
    const elementHandle = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveHandle = resolve;
        }),
    );
    mocks.locator.mockReturnValue({ elementHandle });
    const pending = uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], signal: controller.signal });
    await vi.waitFor(() => {
      expect(elementHandle).toHaveBeenCalledOnce();
    });
    controller.abort(new Error('cancel during lookup'));
    await expect(pending).rejects.toThrow('cancel during lookup');
    resolveHandle({ dispose });
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledOnce();
    expect(control.events).toEqual([]);
  });

  it('includes page acquisition in the atomic operation deadline', async () => {
    const control = fixture();
    mocks.page.mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const rejected = expect(
        uploadViaPlaywright({ cdpUrl: 'test', ref: 'e1', paths: ['file.txt'], timeoutMs: 500 }),
      ).rejects.toThrow('Timeout 500ms');
      await vi.advanceTimersByTimeAsync(500);
      await rejected;
      expect(control.events).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('rejects an older late lookup when the newer upload has completed=%s', async (completed) => {
    const control = fixture();
    let resolveOlder!: (page: unknown) => void;
    mocks.page.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOlder = resolve;
        }),
    );
    const options = { cdpUrl: 'test', paths: ['file.txt'] };
    const older = armFileUploadViaPlaywright(options);
    const olderRejected = expect(older).rejects.toThrow('superseded');
    const newer = await armFileUploadViaPlaywright(options);
    if (completed) {
      control.emitter.emit('filechooser');
      await newer.done;
    }
    resolveOlder(control.page);
    await olderRejected;
    // The stale request neither registers nor cancels the newer chooser.
    expect(control.events).toEqual(['listener']);
    if (!completed) {
      expect(control.emitter.listenerCount('filechooser')).toBe(1);
      control.emitter.emit('filechooser');
      await newer.done;
    }
    expect(control.setFiles).toHaveBeenCalledOnce();
  });

  it('keeps reordered uploads on different pages independent', async () => {
    const first = fixture();
    const second = fixture();
    let resolveFirst!: (page: unknown) => void;
    mocks.page.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    mocks.page.mockResolvedValueOnce(second.page);
    const older = armFileUploadViaPlaywright({ cdpUrl: 'test', targetId: 'first', paths: ['file.txt'] });
    const newer = await armFileUploadViaPlaywright({ cdpUrl: 'test', targetId: 'second', paths: ['file.txt'] });
    resolveFirst(first.page);
    const firstArmed = await older;
    expect(first.emitter.listenerCount('filechooser')).toBe(1);
    expect(second.emitter.listenerCount('filechooser')).toBe(1);
    first.emitter.emit('filechooser');
    second.emitter.emit('filechooser');
    await Promise.all([firstArmed.done, newer.done]);
    expect(first.setFiles).toHaveBeenCalledOnce();
    expect(second.setFiles).toHaveBeenCalledOnce();
  });
});
