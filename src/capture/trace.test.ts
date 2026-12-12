import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ConnectionModule from '../connection.js';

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

const { traceStopViaPlaywright } = await import('./trace.js');

describe('traceStopViaPlaywright output path', () => {
  let directory: string;
  const stop = vi.fn(async (opts: { path: string }) => {
    await writeFile(opts.path, 'trace');
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'bc-trace-'));
    stop.mockClear();
    mockGetPageForTargetId.mockReset().mockResolvedValue({ context: () => ({ tracing: { stop } }) } as unknown as Page);
    mockEnsureContextState.mockReset().mockReturnValue({ traceActive: true });
  });

  afterEach(async () => {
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
    const target = join(directory, 'trace.zip');
    await traceStopViaPlaywright({ cdpUrl: 'http://localhost:9222', path: target, outputRoots: [directory] });
    expect(await readFile(target, 'utf8')).toBe('trace');
    expect(await readdir(directory)).toEqual(['trace.zip']);
  });
});
