import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Browser, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CrawlPage } from '../browser.js';
import { bindConnectionOwner } from '../connection-operation.js';
import type * as ConnectionModule from '../connection.js';
import { createTraceBudget, traceDirectory, withBrowserArtifacts } from '../trace-budget.js';

const { mockGetPageForTargetId, mockEnsureContextState } = vi.hoisted(() => ({
  mockGetPageForTargetId: vi.fn<(opts: unknown) => Promise<Page>>(),
  mockEnsureContextState: vi.fn<() => { traceActive: boolean }>(),
}));

vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConnectionModule>()),
  getPageForTargetId: mockGetPageForTargetId,
  ensurePageState: () => ({}),
  ensureContextState: mockEnsureContextState,
}));

const { traceStartViaPlaywright, traceStopViaPlaywright } = await import('./trace.js');

describe('traceStopViaPlaywright output path', () => {
  let directory: string;
  let browser: Browser;
  const start = vi.fn<(options: { name: string }) => Promise<void>>(() => Promise.resolve());
  const controller = () => new AbortController();
  const handle = (limits: Parameters<typeof createTraceBudget>[0], lifetime = controller()) => {
    const page = new CrawlPage('test', 'tab', undefined, [directory]);
    bindConnectionOwner(page, {
      endpoint: 'test',
      signal: lifetime.signal,
      cdpPolicy: {},
      traces: createTraceBudget(limits),
    });
    return page;
  };
  const stop = vi.fn(async (opts?: { path: string }) => {
    if (opts) await writeFile(opts.path, 'trace');
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'bc-trace-'));
    stop.mockClear();
    start.mockClear();
    browser = await withBrowserArtifacts(() =>
      Promise.resolve(Object.assign(new EventEmitter(), { isConnected: () => true }) as unknown as Browser),
    );
    const context = Object.assign(new EventEmitter(), { browser: () => browser, tracing: { start, stop } });
    mockGetPageForTargetId.mockReset().mockResolvedValue({ context: () => context } as unknown as Page);
    mockEnsureContextState.mockReset().mockReturnValue({ traceActive: false });
  });

  afterEach(async () => {
    (browser as unknown as EventEmitter).emit('disconnected');
    await rm(directory, { recursive: true, force: true });
  });

  it('refuses a path outside the output directories and leaves the trace running', async () => {
    const outside = join(directory, 'trace.zip');
    await expect(traceStopViaPlaywright({ cdpUrl: 'http://localhost:9222', path: outside })).rejects.toThrow(
      /outside allowed directories.*allowedOutputRoots/,
    );
    await expect(
      traceStopViaPlaywright({ cdpUrl: 'http://localhost:9222', path: outside, outputRoots: [] }),
    ).rejects.toThrow(/outside allowed directories/);
    expect(mockGetPageForTargetId).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it('writes the trace inside a configured output directory', async () => {
    await traceStartViaPlaywright({ cdpUrl: 'http://localhost:9222' });
    const target = join(directory, 'trace.zip');
    await traceStopViaPlaywright({ cdpUrl: 'http://localhost:9222', path: target, outputRoots: [directory] });
    expect(await readFile(target, 'utf8')).toBe('trace');
    expect(await readdir(directory)).toEqual(['trace.zip']);
  });

  it('discards expired traces and allows a fresh recording', async () => {
    const page = handle({ maxTraceDurationMs: 30 });
    await page.traceStart();
    await vi.waitFor(() => {
      expect(stop).toHaveBeenCalledWith();
    });
    await expect(page.traceStop(join(directory, 'expired.zip'))).rejects.toThrow('maxTraceDurationMs');
    expect(await readdir(directory)).toEqual([]);
    const next = handle({});
    await next.traceStart();
    await next.traceStop(join(directory, 'ok.zip'));
  });

  it('discards active trace artifacts over budget and keeps other files', async () => {
    const page = handle({ maxTraceBytes: 3 });
    await page.traceStart();
    const dir = traceDirectory(browser);
    const file = start.mock.calls[0][0].name + '.trace';
    await writeFile(join(dir, 'other'), 'kept');
    await writeFile(join(dir, file), 'long');
    await vi.waitFor(async () => {
      expect(await readdir(dir)).toEqual(['other']);
    });
    await expect(page.traceStop(join(directory, 'large.zip'))).rejects.toThrow('maxTraceBytes');
    expect(stop).toHaveBeenCalledWith();
  });

  it('includes screenshots in the recording budget', async () => {
    const page = handle({ maxTraceBytes: 3 });
    await page.traceStart();
    const dir = traceDirectory(browser);
    await mkdir(join(dir, 'screencast'));
    await writeFile(join(dir, 'screencast', 'frame.jpeg'), 'frame');
    await expect(page.traceStop(join(directory, 'shot.zip'))).rejects.toThrow('maxTraceBytes');
    expect(await readdir(directory)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('releases the reserved bytes when publication fails', async () => {
    const page = handle({ maxTotalTraceBytes: 5 });
    await page.traceStart();
    const dest = join(directory, 'not-a-file');
    await mkdir(dest);
    await expect(page.traceStop(dest)).rejects.toThrow();
    await page.traceStart();
    await page.traceStop(join(directory, 'ok.zip'));
    expect(await readFile(join(directory, 'ok.zip'), 'utf8')).toBe('trace');
  });

  it('checks the archive before publishing and accounts for earlier traces', async () => {
    const page = handle({ maxTotalTraceBytes: 9 });
    await page.traceStart();
    await page.traceStop(join(directory, 'first.zip'));
    await page.traceStart();
    await expect(page.traceStop(join(directory, 'second.zip'))).rejects.toThrow('maxTotalTraceBytes');
    const small = handle({ maxTraceBytes: 4 });
    await small.traceStart();
    await expect(small.traceStop(join(directory, 'third.zip'))).rejects.toThrow('maxTraceBytes');
    expect(await readdir(directory)).toEqual(['first.zip']);
  });

  it('discards an active trace when its owner closes', async () => {
    const lifetime = controller();
    await handle({}, lifetime).traceStart();
    lifetime.abort();
    await vi.waitFor(() => {
      expect(stop).toHaveBeenCalledWith();
    });
  });

  it.each([{ maxTraceDurationMs: -1 }, { maxTraceBytes: Infinity }, { maxTotalTraceBytes: 1.5 }])(
    'validates limits %j',
    (opts) => {
      expect(() => createTraceBudget(opts)).toThrow(RangeError);
    },
  );
});
