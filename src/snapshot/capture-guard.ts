import type { Frame, Page } from 'playwright-core';

import { isDocumentGoneError, NavigationRaceError } from '../errors.js';

import { withinSnapshotBudget } from './capture-budget.js';

export function snapshotOrigin(url: string): string {
  if (!URL.canParse(url)) return '[redacted]';
  const { origin } = new URL(url);
  return origin === 'null' ? (url === 'about:blank' ? url : '[redacted]') : origin + '/';
}

const MIN_RETRY_BUDGET_MS = 500;
const COMMIT_WAIT_MS = 1000;

export function isSnapshotNavigationError(error: unknown): boolean {
  return error instanceof NavigationRaceError || isDocumentGoneError(error);
}

/** Keep every stage of a capture bound to the same document, including same-URL reloads. */
export async function withSnapshotFrameGuard<T>(opts: {
  page: Page;
  frame?: Frame;
  abortOnNavigation?: boolean;
  timeoutMs?: number;
  sourceUrl?: string;
  signal?: AbortSignal;
  run: (assertCurrent: () => void, captureSignal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const sourceUrl = opts.sourceUrl ?? opts.page.url();
  const deadline = opts.timeoutMs === undefined ? undefined : Date.now() + opts.timeoutMs;
  let current = true;
  let changedFrame: Frame | undefined;
  const documentChanged = new AbortController();
  const captureSignal = opts.signal ? AbortSignal.any([opts.signal, documentChanged.signal]) : documentChanged.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void = () => undefined;
  const raceError = () => {
    const toUrl = opts.page.url();
    let message: string | undefined;
    if (changedFrame && changedFrame !== opts.page.mainFrame())
      message = 'A child frame changed during capture. Retry to capture the updated frames.';
    else if (changedFrame && sourceUrl === toUrl)
      message = 'The main document changed at the same URL during capture. Retry the capture.';
    return new NavigationRaceError({ fromUrl: snapshotOrigin(sourceUrl), toUrl: snapshotOrigin(toUrl), message });
  };
  const onFrameChanged = (frame: Frame) => {
    const main = opts.page.mainFrame();
    if (opts.frame && frame !== opts.frame && frame !== main) return;
    if (!changedFrame || frame === main) changedFrame = frame;
    current = false;
    if (opts.abortOnNavigation !== false) documentChanged.abort(raceError());
  };
  const assertCurrent = () => {
    opts.signal?.throwIfAborted();
    if (!current || opts.frame?.isDetached() === true) throw raceError();
    if (deadline !== undefined && Date.now() >= deadline) throw new Error('Browser snapshot capture timed out.');
  };
  if (!opts.frame) opts.page.on('frameattached', onFrameChanged);
  opts.page.on('framenavigated', onFrameChanged);
  opts.page.on('framedetached', onFrameChanged);
  try {
    assertCurrent();
    const pending: Promise<T>[] = [];
    if (opts.signal) {
      pending.push(
        new Promise<never>((_, reject) => {
          onAbort = () => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(opts.signal?.reason);
          };
          opts.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }
    pending.push(
      Promise.resolve().then(async () => {
        assertCurrent();
        try {
          const result = await opts.run(assertCurrent, captureSignal);
          assertCurrent();
          return result;
        } catch (error) {
          if (opts.signal?.aborted === true || error instanceof NavigationRaceError) throw error;
          if (!current) throw raceError();
          throw error;
        }
      }),
    );
    if (opts.timeoutMs !== undefined) {
      pending.push(
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            current = false;
            const error = new Error('Browser snapshot capture timed out.');
            documentChanged.abort(error);
            reject(error);
          }, opts.timeoutMs);
        }),
      );
    }
    return await Promise.race(pending);
  } finally {
    current = false;
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    if (!opts.frame) opts.page.off('frameattached', onFrameChanged);
    opts.page.off('framenavigated', onFrameChanged);
    opts.page.off('framedetached', onFrameChanged);
  }
}

interface SnapshotAttempts<T> {
  page: Page;
  deadline: number;
  signal?: AbortSignal;
  attempt: (remainingMs: number, sensitiveValues: Set<string>) => Promise<T>;
}

// Adapted from ego lite (MIT): src/page-model.ts
/** Capture once more when a document commit lands inside the first capture. */
export function withSnapshotNavigationRetry<T>(opts: SnapshotAttempts<T>): Promise<T> {
  return withinSnapshotBudget(() => captureAcrossNavigation(opts));
}

async function captureAcrossNavigation<T>(opts: SnapshotAttempts<T>): Promise<T> {
  const sensitiveValues = new Set<string>();
  const navigation = { committed: false };
  let onCommitted: () => void = () => undefined;
  const onFrameNavigated = (frame: Frame) => {
    if (frame !== opts.page.mainFrame()) return;
    navigation.committed = true;
    onCommitted();
  };
  opts.page.on('framenavigated', onFrameNavigated);
  try {
    let first: unknown;
    try {
      return await opts.attempt(Math.max(1, opts.deadline - Date.now()), sensitiveValues);
    } catch (error) {
      if (opts.signal?.aborted === true) throw error;
      const commitRace = isDocumentGoneError(error);
      if (!(error instanceof NavigationRaceError) && !commitRace) throw error;
      first = error;
      // Runtime.executionContextDestroyed reaches us before Page.frameNavigated.
      const waitMs = Math.min(COMMIT_WAIT_MS, opts.deadline - Date.now() - MIN_RETRY_BUDGET_MS);
      if (commitRace && !navigation.committed && waitMs > 0) {
        await new Promise<void>((resolve) => {
          onCommitted = () => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onCommitted);
            resolve();
          };
          const timer = setTimeout(onCommitted, waitMs);
          opts.signal?.addEventListener('abort', onCommitted, { once: true });
        });
      }
      opts.signal?.throwIfAborted();
      if (navigation.committed) {
        const timeout = opts.deadline - Date.now() - MIN_RETRY_BUDGET_MS;
        if (timeout <= 0) throw asRaceError(error);
        try {
          await opts.page.waitForLoadState('domcontentloaded', { timeout, signal: opts.signal });
        } catch (failure) {
          opts.signal?.throwIfAborted();
          if (failure instanceof Error && failure.name === 'TimeoutError') throw asRaceError(error);
          throw failure;
        }
      }
      opts.signal?.throwIfAborted();
      if (opts.deadline - Date.now() < MIN_RETRY_BUDGET_MS) throw asRaceError(error);
    }
    try {
      return await opts.attempt(opts.deadline - Date.now(), sensitiveValues);
    } catch (error) {
      if (!isSnapshotNavigationError(error)) throw error;
      opts.signal?.throwIfAborted();
      console.warn('[browserclaw] discarded the snapshot because the page changed during both attempts');
      throw asRaceError(error, first);
    }
  } finally {
    opts.page.off('framenavigated', onFrameNavigated);
  }

  function asRaceError(error: unknown, earlier?: unknown): unknown {
    if (error instanceof NavigationRaceError || !(error instanceof Error)) return error;
    const fromUrl = earlier instanceof NavigationRaceError ? earlier.fromUrl : opts.page.url();
    return new NavigationRaceError({ fromUrl: snapshotOrigin(fromUrl), toUrl: snapshotOrigin(opts.page.url()) });
  }
}
