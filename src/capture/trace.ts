import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';

import type { BrowserContext } from 'playwright-core';

import { currentTraceOwner } from '../connection-operation.js';
import { getPageForTargetId, ensurePageState, ensureContextState } from '../connection.js';
import { resolveConfinedOutputRoot, writeConfinedOutput } from '../security.js';
import {
  checkTraceStorage,
  clearTraceStorage,
  createTraceBudget,
  traceDirectory,
  traceResourceCache,
  type TraceBudget,
} from '../trace-budget.js';
import type { SsrfPolicy } from '../types.js';

const active = new WeakMap<BrowserContext, ReturnType<typeof recording>>();
const busy = new Set<string>();
const defaults = new WeakMap<BrowserContext, TraceBudget>();

function recording(context: BrowserContext, directory: string, budget: TraceBudget, signal?: AbortSignal) {
  const resources = traceResourceCache(context.tracing);
  const name = randomUUID();
  const state = ensureContextState(context);
  const expires = performance.now() + budget.maxTraceDurationMs;
  let failure: Error | undefined;
  let checking: Promise<void> | undefined;
  let stopping = false;
  let started: Promise<void>;
  let archive: string | undefined;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (performance.now() >= expires) throw new Error('Trace exceeds maxTraceDurationMs');
  };
  const check = async () => {
    assertCurrent();
    await checkTraceStorage(directory, name, budget);
    if (archive !== undefined) {
      const file = await stat(archive).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      });
      if (file) budget.check(file.size);
    }
    assertCurrent();
  };
  const release = async () => {
    clearTimeout(timer);
    clearInterval(interval);
    signal?.removeEventListener('abort', abort);
    context.off('close', abort);
    await checking;
    resources.clear();
    await clearTraceStorage(directory, name).catch((error: unknown) => {
      if (context.browser()?.isConnected() === true) console.warn('[browserclaw] could not clean trace storage', error);
    });
    busy.delete(directory);
    state.traceActive = false;
    if (!failure) active.delete(context);
  };
  const discard = async () => {
    try {
      await started;
      await context.tracing.stop();
    } catch (error) {
      if (context.browser()?.isConnected() === true) console.warn('[browserclaw] could not discard trace', error);
    } finally {
      await release();
    }
  };
  const expire = (error: unknown) => {
    failure ??= error instanceof Error ? error : new Error('Trace storage could not be verified');
    if (stopping) return;
    stopping = true;
    void discard();
  };
  const abort = () => {
    expire(new Error('Trace owner closed'));
  };
  const timer = setTimeout(() => {
    expire(new Error('Trace exceeds maxTraceDurationMs'));
  }, budget.maxTraceDurationMs).unref();
  const interval = setInterval(() => {
    if (checking || failure) return;
    checking = check()
      .catch(expire)
      .finally(() => {
        checking = undefined;
      });
  }, 100).unref();
  signal?.addEventListener('abort', abort, { once: true });
  context.once('close', abort);
  return {
    async start(options: { screenshots: boolean; snapshots: boolean; sources: boolean }) {
      try {
        started = context.tracing.start({ ...options, name });
        await started;
        if (failure) throw failure;
      } catch (error) {
        if (!stopping) {
          stopping = true;
          await release();
        }
        throw error;
      }
    },
    async save(path: string, rootDir: string) {
      if (failure) throw failure;
      if (stopping) throw new Error('Trace already stopping');
      stopping = true;
      let refund: (() => void) | undefined;
      const status = { stopped: false };
      let saved = false;
      try {
        await started;
        await checking;
        await check();
        await writeConfinedOutput({
          rootDir,
          targetPath: path,
          writeTemp: async (tempPath) => {
            archive = tempPath;
            await context.tracing.stop({ path: tempPath });
            status.stopped = true;
            clearInterval(interval);
            await checking;
            await check();
            const bytes = (await stat(tempPath)).size;
            assertCurrent();
            refund = budget.reserve(bytes);
            clearTimeout(timer);
          },
        });
        saved = true;
      } finally {
        if (!saved) refund?.();
        if (!status.stopped) await discard();
        else await release();
      }
    },
  };
}

export async function traceStartViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  screenshots?: boolean;
  snapshots?: boolean;
  sources?: boolean;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  const context = page.context();
  const directory = traceDirectory(context.browser());
  const state = ensureContextState(context);
  if (state.traceActive || busy.has(directory))
    throw new Error('Trace already running. Stop the current trace before starting a new one.');
  const owner = currentTraceOwner();
  owner?.signal.throwIfAborted();
  const budget = owner?.traces ?? defaults.get(context) ?? createTraceBudget();
  if (!owner?.traces) defaults.set(context, budget);
  budget.check(1);
  if (budget.maxTraceDurationMs === 0) throw new Error('Trace exceeds maxTraceDurationMs');
  const trace = recording(context, directory, budget, owner?.signal);
  busy.add(directory);
  state.traceActive = true;
  active.set(context, trace);
  await trace.start({
    screenshots: opts.screenshots ?? true,
    snapshots: opts.snapshots ?? true,
    sources: opts.sources ?? false,
  });
}

export async function traceStopViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  path: string;
  outputRoots?: string[];
  allowedOutputRoots?: string[];
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const rootDir = await resolveConfinedOutputRoot(opts.path, opts);
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  const context = page.context();
  const trace = active.get(context);
  if (!trace) throw new Error('No active trace. Start a trace before stopping it.');
  await trace.save(opts.path, rootDir);
}
