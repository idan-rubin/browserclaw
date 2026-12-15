import { mkdtemp, opendir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Browser, Tracing } from 'playwright-core';

import type { LaunchOptions } from './types.js';

type TraceLimits = Pick<LaunchOptions, 'maxTraceDurationMs' | 'maxTraceBytes' | 'maxTotalTraceBytes'>;

export function createTraceBudget({
  maxTraceDurationMs = 60_000,
  maxTraceBytes = 100 * 1024 ** 2,
  maxTotalTraceBytes = 512 * 1024 ** 2,
}: TraceLimits = {}) {
  for (const [key, limit] of Object.entries({ maxTraceDurationMs, maxTraceBytes, maxTotalTraceBytes })) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(key + ' must be a non-negative safe integer');
  }
  if (maxTraceDurationMs > 2_147_483_647) throw new RangeError('maxTraceDurationMs exceeds the timer limit');
  let remaining = maxTotalTraceBytes;
  return {
    maxTraceDurationMs,
    maxTraceBytes,
    check(bytes: number) {
      if (bytes > maxTraceBytes) throw new Error('Trace exceeds maxTraceBytes');
      if (bytes > remaining) throw new Error('Trace exceeds maxTotalTraceBytes');
    },
    reserve(bytes: number) {
      this.check(bytes);
      remaining -= bytes;
      return () => {
        remaining += bytes;
      };
    },
  };
}

export type TraceBudget = ReturnType<typeof createTraceBudget>;

const directories = new WeakMap<Browser, string>();

export async function withBrowserArtifacts(connect: (directory: string) => Promise<Browser>): Promise<Browser> {
  const directory = await mkdtemp(join(tmpdir(), 'playwright-artifacts-'));
  const cleanup = () =>
    rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      console.warn('[browserclaw] could not remove the browser artifacts directory', error);
    });
  try {
    const browser = await connect(directory);
    directories.set(browser, directory);
    browser.once('disconnected', () => {
      directories.delete(browser);
      void cleanup();
    });
    if (!browser.isConnected()) await cleanup();
    return browser;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function traceDirectory(browser: Browser | null): string {
  const directory = browser && directories.get(browser);
  if (directory == null) throw new Error('Trace storage is unavailable for this browser');
  return directory;
}

// Playwright deduplicates resources for the lifetime of the context, even across discarded recordings.
export function traceResourceCache(tracing: Tracing): Set<string> {
  const client = tracing as Tracing & {
    _connection?: { toImpl?: (client: Tracing) => { _allResources?: Set<string> } | undefined };
  };
  const resources = client._connection?.toImpl?.(tracing)?._allResources;
  if (!(resources instanceof Set)) throw new Error('This Playwright version cannot reset trace resources safely');
  return resources;
}

const transient = new Set(['screencast', 'screenshots', 'aria', 'resources']);

export async function checkTraceStorage(directory: string, name: string, budget: TraceBudget) {
  let bytes = 0;
  const visit = async (path: string, top: boolean): Promise<void> => {
    for await (const item of await opendir(path)) {
      if (top && !item.name.startsWith(name) && !transient.has(item.name)) continue;
      const file = join(path, item.name);
      if (item.isDirectory()) await visit(file, false);
      else if (item.isFile()) {
        bytes += (await stat(file)).size;
        budget.check(bytes);
      }
    }
  };
  await visit(directory, true);
}

export async function clearTraceStorage(directory: string, name: string) {
  for await (const item of await opendir(directory)) {
    if (item.name.startsWith(name) || transient.has(item.name))
      await rm(join(directory, item.name), { force: true, recursive: true });
  }
}
