import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import type { Page } from 'playwright-core';
import { describe, it, expect, vi } from 'vitest';

import type * as ChromeLauncherModule from '../chrome-launcher.js';
import type * as ConnectionModule from '../connection.js';
import { DEFAULT_DOWNLOAD_DIR } from '../security.js';
import type { PageState } from '../types.js';

// These are waiter/save unit tests. Real request-guard integration is exercised
// separately in interaction.navigation.test.ts.
vi.mock('./navigation.js', () => ({
  assertInteractionNavigationCompletedSafely: (opts: { action: () => Promise<unknown> }) => opts.action(),
  withPageNavigationRequestGuard: (opts: { action: () => Promise<unknown> }) => opts.action(),
}));

const { mockGetPageForTargetId, mockEnsurePageState, mockRefLocator, mockNormalizeTimeoutMs, mockBumpDownloadArmId } =
  vi.hoisted(() => ({
    mockGetPageForTargetId: vi.fn<(opts: unknown) => Promise<Page>>(),
    mockEnsurePageState: vi.fn<(page: unknown) => Record<string, number>>(),
    mockRefLocator: vi.fn(),
    mockNormalizeTimeoutMs: vi.fn<() => number>(),
    mockBumpDownloadArmId: vi.fn<() => number>(),
  }));

vi.mock('../connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConnectionModule>();
  return {
    ...actual,
    getPageForTargetId: mockGetPageForTargetId,
    ensurePageState: mockEnsurePageState,
    resolveRefLocator: (page: unknown, ref: string) =>
      Promise.resolve().then(() => ({ locator: mockRefLocator(page, ref) as unknown })),
    normalizeTimeoutMs: mockNormalizeTimeoutMs,
    bumpDownloadArmId: mockBumpDownloadArmId,
    toAIFriendlyError: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  };
});

const { mockIsCdpUrlProxyRouted } = vi.hoisted(() => ({
  mockIsCdpUrlProxyRouted: vi.fn<() => boolean>(() => false),
}));

vi.mock('../chrome-launcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChromeLauncherModule>()),
  isCdpUrlProxyRouted: mockIsCdpUrlProxyRouted,
}));

const { downloadViaPlaywright } = await import('./download.js');

describe('downloadViaPlaywright — proxy-routed browser under a strict policy', () => {
  function pageWithDownloadEmitter(): {
    page: Page;
    emit: (download: unknown) => void;
    armed: () => Promise<void>;
  } {
    let downloadHandler: ((download: unknown) => void) | undefined;
    const page = {
      url: () => 'about:blank',
      on: (event: string, handler: (download: unknown) => void) => {
        if (event === 'download') downloadHandler = handler;
      },
      off: () => undefined,
    } as unknown as Page;
    return {
      page,
      emit: (d: unknown) => downloadHandler?.(d),
      armed: () =>
        vi.waitFor(() => {
          expect(downloadHandler).toBeDefined();
        }),
    };
  }

  function armClickDownload(page: Page) {
    mockGetPageForTargetId.mockResolvedValue(page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(1000);
    mockRefLocator.mockReturnValue({ click: () => Promise.resolve() });
  }

  it('rejects before saving when the browser is proxy-routed', async () => {
    mockIsCdpUrlProxyRouted.mockReturnValue(true);
    const { page, emit, armed } = pageWithDownloadEmitter();
    armClickDownload(page);
    const createReadStream = vi.fn(() => Promise.resolve());
    const pending = downloadViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      ref: 'e1',
      path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-proxy-download.bin'),
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
    });
    const rejected = expect(pending).rejects.toThrow(/proxy-routed/);
    await armed();
    emit({ url: () => 'http://93.184.216.34/file.zip', suggestedFilename: () => 'file.zip', createReadStream });
    await rejected;
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('control: the same download saves when the browser is direct', async () => {
    mockIsCdpUrlProxyRouted.mockReturnValue(false);
    const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'browserclaw-proxy-control-'));
    const outPath = join(dir, 'file.zip');
    const { page, emit, armed } = pageWithDownloadEmitter();
    armClickDownload(page);
    const createReadStream = vi.fn(() => Promise.resolve(Readable.from([Buffer.from('payload')])));
    const pending = downloadViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      ref: 'e1',
      path: outPath,
      outputRoots: [dir],
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
    });
    await armed();
    emit({ url: () => 'http://93.184.216.34/file.zip', suggestedFilename: () => 'file.zip', createReadStream });
    await expect(pending).resolves.toMatchObject({ path: outPath });
    expect(existsSync(outPath)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('downloadViaPlaywright — waiter rejection safety', () => {
  it('does not emit an unhandledRejection when the click fails after the waiter timeout', async () => {
    const fakePage = { url: () => 'about:blank', on: () => undefined, off: () => undefined } as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(fakePage);
    mockEnsurePageState.mockReturnValue({});
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(50);
    // Click hangs past the 50ms waiter timeout, then rejects. The waiter's
    // timeout fires first, on a promise the caller has not yet awaited.
    mockRefLocator.mockReturnValue({
      click: () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => {
            reject(new Error('click timeout'));
          }, 120),
        ),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        downloadViaPlaywright({
          cdpUrl: 'http://localhost:9222',
          ref: 'e1',
          path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-download-test.bin'),
        }),
      ).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

const { waitForDownloadViaPlaywright, isDownloadStartingNavigationError } = await import('./download.js');

describe('isDownloadStartingNavigationError', () => {
  it('matches the Playwright download-start message', () => {
    expect(isDownloadStartingNavigationError(new Error('page.goto: Download is starting'))).toBe(true);
  });

  it('accepts net::ERR_ABORTED as a candidate even after redirect or URL normalization', () => {
    const err = new Error('page.goto: net::ERR_ABORTED at https://example.com/file.zip');
    expect(isDownloadStartingNavigationError(err, 'https://example.com/file.zip')).toBe(true);
    expect(isDownloadStartingNavigationError(err, 'https://other.com/file.zip')).toBe(true);
    expect(isDownloadStartingNavigationError(err)).toBe(true);
  });

  it('rejects unrelated errors', () => {
    expect(isDownloadStartingNavigationError(new Error('boom'), 'https://example.com')).toBe(false);
  });
});

describe('download URL validation before saving bytes', () => {
  function pageWithDownloadEmitter(): { page: Page; emit: (download: unknown) => void } {
    let downloadHandler: ((download: unknown) => void) | undefined;
    const page = {
      url: () => 'about:blank',
      on: (event: string, handler: (download: unknown) => void) => {
        if (event === 'download') downloadHandler = handler;
      },
      off: () => undefined,
    } as unknown as Page;
    return {
      page,
      emit: (download: unknown) => {
        downloadHandler?.(download);
      },
    };
  }

  it.each(['data:text/plain,report', 'blob:https://example.com/report'])(
    'rejects %s under an explicit policy before saving',
    async (url) => {
      const { page, emit } = pageWithDownloadEmitter();
      mockGetPageForTargetId.mockResolvedValue(page);
      mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
      mockBumpDownloadArmId.mockReturnValue(1);
      mockNormalizeTimeoutMs.mockReturnValue(1000);
      const createReadStream = vi.fn(() => Promise.resolve());
      const fakeDownload = {
        url: () => url,
        suggestedFilename: () => 'file.bin',
        createReadStream,
      };

      const pending = waitForDownloadViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-download-validate.bin'),
        ssrfPolicy: {},
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      emit(fakeDownload);
      await expect(pending).rejects.toThrow('Navigation result blocked');
      expect(createReadStream).not.toHaveBeenCalled();
    },
  );

  it.each(['http://127.0.0.1/report', 'blob:http://127.0.0.1/report'])(
    'rejects private %s by default before saving',
    async (url) => {
      const { page, emit } = pageWithDownloadEmitter();
      mockGetPageForTargetId.mockResolvedValue(page);
      mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
      mockBumpDownloadArmId.mockReturnValue(1);
      mockNormalizeTimeoutMs.mockReturnValue(1000);
      const createReadStream = vi.fn(() => Promise.resolve());

      const pending = waitForDownloadViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-download-validate.bin'),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      emit({ url: () => url, suggestedFilename: () => 'file.bin', createReadStream });
      await expect(pending).rejects.toThrow(/blocked/i);
      expect(createReadStream).not.toHaveBeenCalled();
    },
  );

  it('saves a public download when no policy is provided (control)', async () => {
    const { mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'bc-dl-test-'));
    const outPath = join(dir, 'file.bin');

    const { page, emit } = pageWithDownloadEmitter();
    mockGetPageForTargetId.mockResolvedValue(page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(1000);
    const createReadStream = vi.fn(() => Promise.resolve(Readable.from([Buffer.from('payload')])));
    const fakeDownload = {
      url: () => 'http://93.184.216.34/file.bin',
      suggestedFilename: () => 'file.bin',
      createReadStream,
    };

    const pending = waitForDownloadViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      path: outPath,
      outputRoots: [dir],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    emit(fakeDownload);
    const result = await pending;
    expect(createReadStream).toHaveBeenCalledTimes(1);
    expect(result.path).toBe(outPath);
    expect(existsSync(outPath)).toBe(true);
  });
});

const { armNavigationDownloadCapture, NAVIGATION_DOWNLOAD_TIMEOUT_MESSAGE } = await import('./download.js');

describe('download save deadline', () => {
  it('aborts the native explicit-download click and removes its waiter', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel click download');
    const page = Object.assign(new EventEmitter(), { url: () => 'about:blank' });
    const state = { armIdDownload: 0, downloadWaiterDepth: 0 };
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    mockEnsurePageState.mockReturnValue(state);
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(3000);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const click = vi.fn(
      (opts: { signal: AbortSignal }) =>
        new Promise<void>((_, reject) => {
          opts.signal.addEventListener(
            'abort',
            () => {
              reject(reason);
            },
            { once: true },
          );
          started();
        }),
    );
    mockRefLocator.mockReturnValue({ click });
    const pending = downloadViaPlaywright({
      cdpUrl: 'local',
      ref: 'e1',
      path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-cancelled-download.bin'),
      signal: controller.signal,
    });
    const rejected = expect(pending).rejects.toBe(reason);
    await ready;
    controller.abort(reason);
    await rejected;
    expect(click.mock.calls[0][0].signal.aborted).toBe(true);
    expect(page.listenerCount('download')).toBe(0);
    expect(state.downloadWaiterDepth).toBe(0);
    await expect(
      downloadViaPlaywright({
        cdpUrl: 'local',
        ref: 'e1',
        path: join(DEFAULT_DOWNLOAD_DIR, 'browserclaw-cancelled-download.bin'),
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(click).toHaveBeenCalledOnce();
  });

  it('cancels an in-progress save on external abort and never publishes the late result', async () => {
    const { mkdtemp, readdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const directory = await mkdtemp(join(tmpdir(), 'bc-dl-abort-'));
    const controller = new AbortController();
    const reason = new Error('cancel save');
    const page = new EventEmitter();
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(3000);
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cancel = vi.fn().mockResolvedValue(undefined);
    try {
      const pending = waitForDownloadViaPlaywright({
        cdpUrl: 'local',
        path: join(directory, 'result.bin'),
        outputRoots: [directory],
        signal: controller.signal,
      });
      const rejected = expect(pending).rejects.toBe(reason);
      await vi.waitFor(() => {
        expect(page.listenerCount('download')).toBe(1);
      });
      page.emit('download', {
        url: () => 'https://93.184.216.34/file',
        suggestedFilename: () => 'file',
        cancel,
        createReadStream: async () => {
          await new Promise<void>((resolve) => {
            finish = resolve;
            entered();
          });
          return Readable.from([Buffer.from('late bytes')]);
        },
      });
      await started;
      controller.abort(reason);
      await rejected;
      expect(cancel).toHaveBeenCalledOnce();
      finish();
      await vi.waitFor(async () => {
        expect(await readdir(directory)).toEqual([]);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not cancel the shared download when an older waiter is superseded', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const directory = await mkdtemp(join(tmpdir(), 'bc-dl-ownership-'));
    const page = new EventEmitter();
    const state = { armIdDownload: 0, downloadWaiterDepth: 0 };
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    mockEnsurePageState.mockReturnValue(state);
    mockBumpDownloadArmId.mockReturnValueOnce(1).mockReturnValueOnce(2);
    mockNormalizeTimeoutMs.mockReturnValue(3000);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const currentPath = join(directory, 'current.bin');
    try {
      const older = waitForDownloadViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        path: join(directory, 'old.bin'),
        outputRoots: [directory],
      });
      const superseded = expect(older).rejects.toThrow('superseded');
      await vi.waitFor(() => {
        expect(page.listenerCount('download')).toBe(1);
      });
      const current = waitForDownloadViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        path: currentPath,
        outputRoots: [directory],
      });
      await vi.waitFor(() => {
        expect(page.listenerCount('download')).toBe(2);
      });
      page.emit('download', {
        url: () => 'https://93.184.216.34/file',
        suggestedFilename: () => 'file',
        cancel,
        createReadStream: () => Promise.resolve(Readable.from([Buffer.from('owned payload')])),
      });
      await superseded;
      await expect(current).resolves.toMatchObject({ path: currentPath });
      expect(await readFile(currentPath, 'utf8')).toBe('owned payload');
      expect(cancel).not.toHaveBeenCalled();
      expect(state.downloadWaiterDepth).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('cancels a stalled save and refuses late publication after timeout', async () => {
    const { mkdtempSync, existsSync, rmSync, readdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'bc-dl-deadline-'));
    const outPath = join(dir, 'result.bin');
    let emit: ((download: unknown) => void) | undefined;
    let finishSave: (() => void) | undefined;
    let saveStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const page = {
      on: (_: string, handler: (download: unknown) => void) => {
        emit = handler;
      },
      off: vi.fn(),
    };
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(80);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const pending = waitForDownloadViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      path: outPath,
      outputRoots: [dir],
    });
    const rejected = expect(pending).rejects.toThrow('Timeout waiting for download');
    await new Promise((resolve) => setTimeout(resolve, 0));
    emit?.({
      url: () => 'https://93.184.216.34/file',
      suggestedFilename: () => 'file',
      cancel,
      createReadStream: () =>
        new Promise<Readable>((resolve) => {
          finishSave = () => {
            resolve(Readable.from([Buffer.from('late payload')]));
          };
          saveStarted?.();
        }),
    });
    await started;
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(existsSync(outPath)).toBe(false);
    finishSave?.();
    await vi.waitFor(() => {
      expect(readdirSync(dir)).toEqual([]);
    });
    expect(existsSync(outPath)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('armNavigationDownloadCapture — secure-by-default URL validation', () => {
  function pageWithDownloadEmitter(): { page: Page; emit: (download: unknown) => void } {
    let downloadHandler: ((download: unknown) => void) | undefined;
    const page = {
      url: () => 'about:blank',
      on: (event: string, handler: (download: unknown) => void) => {
        if (event === 'download') downloadHandler = handler;
      },
      off: () => undefined,
    } as unknown as Page;
    return { page, emit: (d: unknown) => downloadHandler?.(d) };
  }

  function makeState() {
    return {
      armIdDownload: 0,
      downloadWaiterDepth: 0,
    } as unknown as PageState;
  }

  it('blocks a data: download URL even when no ssrfPolicy is set', async () => {
    const { page, emit } = pageWithDownloadEmitter();
    const capture = armNavigationDownloadCapture(page, makeState(), 1000, 'https://example.com/page');
    expect(capture.armed).toBe(true);
    emit({ url: () => 'data:text/plain,exfil', suggestedFilename: () => 'x.bin', createReadStream: vi.fn() });
    await expect(capture.settle(1000)).rejects.toThrow(/data:|not allowed/i);
  });

  it('blocks a private-host download URL with no policy (secure-by-default)', async () => {
    const { page, emit } = pageWithDownloadEmitter();
    const createReadStream = vi.fn(() => Promise.resolve());
    const capture = armNavigationDownloadCapture(page, makeState(), 1000, 'https://example.com/page');
    emit({ url: () => 'http://169.254.169.254/latest/meta-data', suggestedFilename: () => 'x.bin', createReadStream });
    await expect(capture.settle(1000)).rejects.toThrow();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('falls back to the navigation URL when the download URL is empty', async () => {
    const { page, emit } = pageWithDownloadEmitter();
    const createReadStream = vi.fn(() => Promise.resolve());
    const capture = armNavigationDownloadCapture(page, makeState(), 1000, 'http://169.254.169.254/');
    emit({ url: () => '', suggestedFilename: () => 'x.bin', createReadStream });
    await expect(capture.settle(1000)).rejects.toThrow();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('rejects on close before a download and releases both listeners and the waiter depth', async () => {
    const page = new EventEmitter();
    const state = makeState();
    const capture = armNavigationDownloadCapture(
      page as unknown as Page,
      state,
      60_000,
      'https://example.com/report.pdf',
    );
    page.emit('close');
    await expect(capture.settle(1000)).rejects.toThrow('Page closed before download started');
    expect(state.downloadWaiterDepth).toBe(0);
    expect(page.listenerCount('close')).toBe(0);
    expect(page.listenerCount('download')).toBe(0);
  });

  it('saves a download that fired before the navigation error surfaced', async () => {
    const { existsSync, rmSync } = await import('node:fs');
    const page = new EventEmitter();
    const createReadStream = vi.fn(() => Promise.resolve(Readable.from([Buffer.from('payload')])));
    const capture = armNavigationDownloadCapture(
      page as unknown as Page,
      makeState(),
      1000,
      'https://93.184.216.34/report.pdf',
    );
    page.emit('download', {
      url: () => 'https://93.184.216.34/report.pdf',
      suggestedFilename: () => 'report.pdf',
      createReadStream,
    });
    expect(page.listenerCount('close')).toBe(0);
    page.emit('close');
    const result = await capture.settle(1000);
    expect(createReadStream).toHaveBeenCalledTimes(1);
    expect(result.path.startsWith(DEFAULT_DOWNLOAD_DIR)).toBe(true);
    expect(existsSync(result.path)).toBe(true);
    rmSync(result.path, { force: true });
  });

  it('does not save a download that arrives during a navigation that then succeeds', async () => {
    const { page, emit } = pageWithDownloadEmitter();
    const createReadStream = vi.fn(() => Promise.resolve());
    const capture = armNavigationDownloadCapture(page, makeState(), 1000, 'https://example.com/page');
    emit({ url: () => 'https://example.com/auto.zip', suggestedFilename: () => 'auto.zip', createReadStream });
    capture.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('gives up after the grace window instead of the full navigation timeout', async () => {
    const { page } = pageWithDownloadEmitter();
    const capture = armNavigationDownloadCapture(page, makeState(), 60_000, 'https://example.com/page');
    const started = Date.now();
    await expect(capture.settle(30)).rejects.toThrow(NAVIGATION_DOWNLOAD_TIMEOUT_MESSAGE);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('is not armed when an explicit download waiter is already active', () => {
    const { page } = pageWithDownloadEmitter();
    const state = makeState();
    (state as { downloadWaiterDepth: number }).downloadWaiterDepth = 1;
    const capture = armNavigationDownloadCapture(page, state, 1000, 'https://example.com/');
    expect(capture.armed).toBe(false);
  });
});

describe('waitForDownloadViaPlaywright — no-path default location', () => {
  function pageWithDownloadEmitter(): { page: Page; emit: (download: unknown) => void } {
    let downloadHandler: ((download: unknown) => void) | undefined;
    const page = {
      url: () => 'about:blank',
      on: (event: string, handler: (download: unknown) => void) => {
        if (event === 'download') downloadHandler = handler;
      },
      off: () => undefined,
    } as unknown as Page;
    return { page, emit: (d: unknown) => downloadHandler?.(d) };
  }

  it('saves into the managed downloads dir (not CWD) with a UUID prefix when no path is given', async () => {
    const { existsSync, rmSync } = await import('node:fs');
    const { page, emit } = pageWithDownloadEmitter();
    mockGetPageForTargetId.mockResolvedValue(page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(1000);
    const createReadStream = vi.fn(() => Promise.resolve(Readable.from([Buffer.from('payload')])));

    const pending = waitForDownloadViaPlaywright({ cdpUrl: 'http://localhost:9222' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    emit({ url: () => 'https://93.184.216.34/report.pdf', suggestedFilename: () => 'report.pdf', createReadStream });
    const result = await pending;

    expect(result.path.startsWith(DEFAULT_DOWNLOAD_DIR)).toBe(true);
    expect(result.path).toMatch(/[0-9a-f-]{36}-report\.pdf$/);
    expect(existsSync(result.path)).toBe(true);
    rmSync(result.path, { force: true });
  });
});

describe('caller-chosen output paths', () => {
  function pageWithDownloadEmitter(): { page: Page; emit: (download: unknown) => void } {
    let downloadHandler: ((download: unknown) => void) | undefined;
    const page = {
      url: () => 'about:blank',
      on: (event: string, handler: (download: unknown) => void) => {
        if (event === 'download') downloadHandler = handler;
      },
      off: () => undefined,
    } as unknown as Page;
    return { page, emit: (d: unknown) => downloadHandler?.(d) };
  }

  async function makeTempDir(): Promise<string> {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    return await mkdtemp(join(tmpdir(), 'bc-dl-roots-'));
  }

  it('refuses a click download outside the output directories before touching the page', async () => {
    const { rm } = await import('node:fs/promises');
    const directory = await makeTempDir();
    mockGetPageForTargetId.mockClear();
    try {
      await expect(
        downloadViaPlaywright({ cdpUrl: 'http://localhost:9222', ref: 'e1', path: join(directory, 'file.bin') }),
      ).rejects.toThrow(/outside allowed directories.*allowedOutputRoots/);
      await expect(
        downloadViaPlaywright({
          cdpUrl: 'http://localhost:9222',
          ref: 'e1',
          path: join(DEFAULT_DOWNLOAD_DIR, 'file.bin'),
          outputRoots: [],
        }),
      ).rejects.toThrow(/outside allowed directories/);
      await expect(
        downloadViaPlaywright({
          cdpUrl: 'http://localhost:9222',
          ref: 'e1',
          path: join(directory, 'file.bin'),
          outputRoots: [DEFAULT_DOWNLOAD_DIR],
          allowedOutputRoots: [directory],
        }),
      ).rejects.toThrow(/outside allowed directories/);
      expect(mockGetPageForTargetId).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses to save a waited download outside the output directories', async () => {
    const { readdir, rm } = await import('node:fs/promises');
    const directory = await makeTempDir();
    const { page, emit } = pageWithDownloadEmitter();
    mockGetPageForTargetId.mockResolvedValue(page);
    mockEnsurePageState.mockReturnValue({ armIdDownload: 0, downloadWaiterDepth: 0 });
    mockBumpDownloadArmId.mockReturnValue(1);
    mockNormalizeTimeoutMs.mockReturnValue(1000);
    const createReadStream = vi.fn(() => Promise.resolve());
    try {
      const pending = waitForDownloadViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        path: join(directory, 'file.bin'),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      emit({ url: () => 'https://93.184.216.34/file.bin', suggestedFilename: () => 'file.bin', createReadStream });
      await expect(pending).rejects.toThrow(/outside allowed directories.*allowedOutputRoots/);
      expect(createReadStream).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
