import type { Page } from 'playwright-core';

import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import {
  getPageForTargetId,
  ensurePageState,
  resolveRefLocator,
  createActionDeadline,
  normalizeTimeoutMs,
} from '../connection.js';
import { EvaluateTimeoutError } from '../errors.js';
import type { ResolvedRef } from '../ref-resolver.js';
import { isDeadlineExceededError } from '../ref-resolver.js';
import { withRefTarget, evaluateTarget } from '../ref-target.js';
import {
  assertBrowserNavigationResultAllowed,
  InvalidBrowserNavigationUrlError,
  withBrowserNavigationPolicy,
} from '../security.js';
import type { SsrfPolicy } from '../types.js';

import { ensureTabFence, recoverTabExecution, tabAnswers, type TabExecutionRecovery } from './navigation-fence.js';
import { assertInteractionNavigationCompletedSafely, assertPageNavigationCompletedSafely } from './navigation.js';

const IN_PAGE_TIMEOUT = /evaluate timed out after \d+ms/;

function isInPageTimeout(error: unknown): boolean {
  return error instanceof Error && !(error instanceof EvaluateTimeoutError) && IN_PAGE_TIMEOUT.test(error.message);
}

async function prepareRecovery(page: Page, cdpUrl: string, ssrfPolicy: SsrfPolicy | undefined): Promise<void> {
  const policy = ssrfPolicy ?? {};
  await ensureTabFence(
    page,
    withBrowserNavigationPolicy(policy, {
      browserProxyMode: isCdpUrlProxyRouted(cdpUrl) ? 'explicit-browser-proxy' : undefined,
      standingSsrfPolicy: policy,
    }),
  ).catch((error: unknown) => {
    console.warn(`[browserclaw] could not prepare to stop an overrunning script: ${describeError(error)}`);
  });
}

interface RunningEvaluation {
  page: Page;
  done: Promise<void>;
  /** The script sent to the page has not settled, even if its call already timed out or was aborted. */
  scriptPending: boolean;
}

const runningEvaluations = new Set<RunningEvaluation>();
const TERMINATION_SETTLE_MS = 250;
const ELEMENT_WAIT_MARGIN_MS = 50;
const PENDING_DOCUMENT_GRACE_MS = 5000;
const PENDING_DOCUMENT_RECHECK_MS = 250;

function startEvaluation(page: Page): { entry: RunningEvaluation; end: () => void } {
  let resolve: () => void = () => undefined;
  const done = new Promise<void>((settle) => {
    resolve = settle;
  });
  const entry: RunningEvaluation = { page, done, scriptPending: false };
  runningEvaluations.add(entry);
  return {
    entry,
    end: () => {
      runningEvaluations.delete(entry);
      resolve();
    },
  };
}

function trackScript(entry: RunningEvaluation, script: Promise<unknown>): void {
  entry.scriptPending = true;
  const settled = (): void => {
    entry.scriptPending = false;
  };
  void script.then(settled, settled);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runtime.terminateExecution stops whatever holds the renderer, which may be another evaluate still in its budget.
async function possibleHolders(page: Page, self: RunningEvaluation): Promise<RunningEvaluation[]> {
  const others = [...runningEvaluations].filter((entry) => entry !== self);
  const holds = await Promise.all(others.map(async (entry) => entry.page === page || !(await tabAnswers(entry.page))));
  return others.filter((_, index) => holds[index]);
}

function othersOnTab(page: Page, self: RunningEvaluation): RunningEvaluation[] {
  return [...runningEvaluations].filter((entry) => entry !== self && entry.page === page);
}

async function stopOverrunningScript(
  page: Page,
  self: RunningEvaluation,
  keepPendingDocuments = false,
): Promise<TabExecutionRecovery & { deferred: boolean }> {
  let holders: RunningEvaluation[] = [];
  const recovery = await recoverTabExecution(page, {
    mayStopLoading: () => {
      if (keepPendingDocuments) return false;
      holders = othersOnTab(page, self);
      return holders.length === 0;
    },
    mayTerminate: async () => {
      holders = await possibleHolders(page, self);
      return holders.length === 0;
    },
  });
  if (holders.length > 0) stopOnceReleased(page, holders, self);
  return { ...recovery, deferred: holders.length > 0 };
}

function stopOnceReleased(page: Page, holders: RunningEvaluation[], self: RunningEvaluation): void {
  void Promise.all(holders.map((entry) => entry.done))
    .then(async () => {
      // A document still pending may be one a holder started, so it gets a grace period before it is stopped.
      const graceEnds = Date.now() + PENDING_DOCUMENT_GRACE_MS;
      while (self.scriptPending && !page.isClosed() && othersOnTab(page, self).length === 0) {
        const keepPendingDocuments = Date.now() < graceEnds;
        const { deferred, pageResponsive } = await stopOverrunningScript(page, self, keepPendingDocuments);
        if (deferred || pageResponsive || !keepPendingDocuments) return;
        await new Promise((resolve) => setTimeout(resolve, PENDING_DOCUMENT_RECHECK_MS));
      }
    })
    .catch((error: unknown) => {
      console.warn(`[browserclaw] could not stop the timed-out script: ${describeError(error)}`);
    });
}

async function timeoutAfterRecovery(
  page: Page,
  timeoutMs: number,
  self: RunningEvaluation,
  evaluation: Promise<unknown> | undefined,
): Promise<EvaluateTimeoutError> {
  const { deferred, ...recovery } = await stopOverrunningScript(page, self);
  if (deferred)
    return new EvaluateTimeoutError({
      timeoutMs,
      ...recovery,
      message: `evaluate timed out after ${String(timeoutMs)}ms while another evaluate still held the page (on this tab or a tab sharing its process). This script was not stopped: it runs when that one ends, and browserclaw stops it then if the page is still busy. It may produce late side effects.`,
    });
  if (!recovery.executionStopped || evaluation === undefined)
    return new EvaluateTimeoutError({ timeoutMs, ...recovery });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    evaluation.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, TERMINATION_SETTLE_MS);
    }),
  ]);
  clearTimeout(timer);
  return new EvaluateTimeoutError({ timeoutMs, ...recovery, executionStopped: settled });
}

function leavesPageHeld(error: unknown): boolean {
  return error instanceof EvaluateTimeoutError && !error.pageResponsive;
}

function recoverInBackground(page: Page, self: RunningEvaluation): void {
  void stopOverrunningScript(page, self).catch((error: unknown) => {
    console.warn(`[browserclaw] could not stop the aborted script: ${describeError(error)}`);
  });
}

export interface FrameEvalResult {
  frameUrl: string;
  frameName: string;
  result: unknown;
}

/**
 * Evaluate JavaScript in ALL frames (including cross-origin iframes).
 * Playwright can access cross-origin frames via CDP, bypassing same-origin policy.
 * Returns results from each frame where evaluation succeeded.
 */
export async function evaluateInAllFramesViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  fn: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<FrameEvalResult[]> {
  const fnText = opts.fn.trim();
  if (!fnText) throw new Error('function is required');

  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs, 20000);
  const deadline = Date.now() + timeoutMs;
  const checkTimeout = (): EvaluateTimeoutError =>
    new EvaluateTimeoutError({
      timeoutMs,
      executionStopped: false,
      mayHaveLateEffects: false,
      pageResponsive: true,
      message: `evaluate timed out after ${String(timeoutMs)}ms while checking frame URLs against the navigation policy; no frame script was left running.`,
    });
  await withFrameBudget(
    () =>
      assertPageNavigationCompletedSafely({
        cdpUrl: opts.cdpUrl,
        page,
        response: null,
        ssrfPolicy: opts.ssrfPolicy,
        targetId: opts.targetId,
      }),
    deadline,
    checkTimeout,
  );
  await withFrameBudget(() => prepareRecovery(page, opts.cdpUrl, opts.ssrfPolicy), deadline, checkTimeout);
  const frames = page.frames();
  const results: FrameEvalResult[] = [];
  const framePolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
  });
  const running = startEvaluation(page);
  try {
    for (const frame of frames) {
      try {
        await withFrameBudget(
          () => assertBrowserNavigationResultAllowed({ url: frame.url(), ...framePolicy }),
          deadline,
          checkTimeout,
        );
      } catch (error) {
        if (!(error instanceof InvalidBrowserNavigationUrlError)) throw error;
        console.warn('[browserclaw] skipping SSRF-blocked frame');
        continue;
      }
      let result: unknown;
      let evaluation: Promise<unknown> | undefined;
      const evaluationTimeout = new Error('frame evaluation timed out');
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw evaluationTimeout;
        // Uses the same browser-side expression/statement and promise rules as evaluate().
        const pending = frame.evaluate(BROWSER_EVALUATOR as (...args: unknown[]) => unknown, {
          fnBody: fnText,
          timeoutMs: remaining,
        });
        evaluation = pending;
        trackScript(running.entry, pending);
        result = await withFrameBudget(
          () => pending,
          deadline,
          () => evaluationTimeout,
        );
      } catch (err) {
        if (err === evaluationTimeout || isInPageTimeout(err))
          throw await timeoutAfterRecovery(page, timeoutMs, running.entry, evaluation);
        console.warn('[browserclaw] frame evaluate failed:', err instanceof Error ? err.message : String(err));
        continue;
      }
      try {
        await withFrameBudget(
          () => assertBrowserNavigationResultAllowed({ url: frame.url(), ...framePolicy }),
          deadline,
          checkTimeout,
        );
      } catch (err) {
        if (err instanceof InvalidBrowserNavigationUrlError) {
          console.warn('[browserclaw] skipping SSRF-blocked frame');
          continue;
        }
        throw err;
      }
      results.push({ frameUrl: frame.url(), frameName: frame.name(), result });
    }
  } finally {
    running.end();
  }

  return results;
}

async function withFrameBudget<T>(task: () => Promise<T>, deadline: number, timedOut: () => Error): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timedOut();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timedOut());
    }, remaining);
  });
  const operation = task();
  // The task keeps running after a timeout; its later rejection is already reported as the timeout.
  operation.catch(() => undefined);
  try {
    return await Promise.race([operation, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Browser-side evaluators: intentionally use eval() to execute user-provided
// browser-side code. This is the core purpose — running arbitrary JS in the
// page sandbox. The fallback path handles statement-form code (template
// literals, multi-statement blocks) that fail expression-mode eval.

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const BROWSER_EVALUATOR = new Function(
  'args',
  [
    '"use strict";',
    'var fnBody = args.fnBody, timeoutMs = args.timeoutMs;',
    'try {',
    '  var candidate;',
    '  try { candidate = eval("(" + fnBody + ")"); }',
    '  catch (_) { candidate = (0, eval)(fnBody); }',
    '  var result = typeof candidate === "function" ? candidate() : candidate;',
    '  if (result && typeof result.then === "function") {',
    '    var tid;',
    '    return Promise.race([',
    '      result.then(function(v) { clearTimeout(tid); return v; }, function(e) { clearTimeout(tid); throw e; }),',
    '      new Promise(function(_, reject) {',
    '        tid = setTimeout(function() { reject(new Error("evaluate timed out after " + timeoutMs + "ms")); }, timeoutMs);',
    '      })',
    '    ]);',
    '  }',
    '  return result;',
    '} catch (err) {',
    '  throw new Error("Invalid evaluate function: " + (err && err.message ? err.message : String(err)));',
    '}',
  ].join('\n'),
);

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const ELEMENT_EVALUATOR = new Function(
  'el',
  'args',
  [
    '"use strict";',
    'var fnBody = args.fnBody, timeoutMs = args.timeoutMs;',
    'try {',
    '  var candidate;',
    '  try { candidate = eval("(" + fnBody + ")"); }',
    '  catch (_) { candidate = (0, eval)(fnBody); }',
    '  var result = typeof candidate === "function" ? candidate(el) : candidate;',
    '  if (result && typeof result.then === "function") {',
    '    var tid;',
    '    return Promise.race([',
    '      result.then(function(v) { clearTimeout(tid); return v; }, function(e) { clearTimeout(tid); throw e; }),',
    '      new Promise(function(_, reject) {',
    '        tid = setTimeout(function() { reject(new Error("evaluate timed out after " + timeoutMs + "ms")); }, timeoutMs);',
    '      })',
    '    ]);',
    '  }',
    '  return result;',
    '} catch (err) {',
    '  throw new Error("Invalid evaluate function: " + (err && err.message ? err.message : String(err)));',
    '}',
  ].join('\n'),
);

/**
 * Evaluate JavaScript in the browser page context.
 * This is intentionally using eval() to execute user-provided browser-side code,
 * which is the core purpose of this function — running arbitrary JS in the page.
 * The code runs in the browser sandbox, not in Node.js.
 */
export async function evaluateViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  fn: string;
  ref?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  ssrfPolicy?: SsrfPolicy;
}): Promise<unknown> {
  const fnText = opts.fn.trim();
  if (!fnText) throw new Error('function is required');

  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  ensurePageState(page);

  const outerTimeout = normalizeTimeoutMs(opts.timeoutMs, 20000);
  // Reserve time for Playwright to surface the error without exceeding a small caller budget.
  const evaluateTimeout = Math.min(outerTimeout, Math.max(1000, Math.min(120000, outerTimeout - 1000)));

  const signal = opts.signal;
  let running: RunningEvaluation | undefined;
  let abortListener: (() => void) | undefined;
  let abortReject: ((reason: unknown) => void) | undefined;
  let abortPromise: Promise<never> | undefined;

  if (signal !== undefined) {
    abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
    });
    abortPromise.catch(() => {
      /* suppress unhandled rejection */
    });
  }

  if (signal !== undefined) {
    signal.throwIfAborted();
    abortListener = () => {
      if (running) recoverInBackground(page, running);
      abortReject?.(signal.reason);
    };
    signal.addEventListener('abort', abortListener, { once: true });
    // Re-check after adding listener to handle race where signal was aborted between checks
    if (signal.aborted) {
      abortListener();
      signal.throwIfAborted();
    }
  }

  const elementWaitTimeout = async (): Promise<EvaluateTimeoutError> =>
    new EvaluateTimeoutError({
      timeoutMs: outerTimeout,
      executionStopped: false,
      mayHaveLateEffects: false,
      pageResponsive: await tabAnswers(page),
      message: `evaluate timed out after ${String(outerTimeout)}ms waiting for its element; the script did not run.`,
    });

  // Node-side deadline: a synchronous loop never lets the in-page timer fire. The guard attached the fence first.
  const runEvaluation = async (
    evaluate: (elementWaitMs: number) => Promise<unknown>,
    deadline = createActionDeadline(outerTimeout),
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    const started = startEvaluation(page);
    running = started.entry;
    try {
      // Playwright must give up on the element before the deadline, or the script could run after the timeout.
      const evaluation = evaluate(Math.max(1, deadline.remaining() - ELEMENT_WAIT_MARGIN_MS));
      trackScript(started.entry, evaluation);
      // The script keeps running after a timeout; its later rejection is already reported as the timeout.
      evaluation.catch(() => undefined);
      const outcome = await deadline.race(evaluation);
      if (outcome.timedOut) {
        running = undefined;
        throw await timeoutAfterRecovery(page, outerTimeout, started.entry, evaluation);
      }
      return outcome.value;
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw await elementWaitTimeout();
      if (isInPageTimeout(error))
        throw new EvaluateTimeoutError({ timeoutMs: outerTimeout, executionStopped: false, pageResponsive: true });
      throw error;
    } finally {
      running = undefined;
      started.end();
    }
  };

  const previousUrl = page.url();
  try {
    if (opts.ref !== undefined && opts.ref !== '') {
      const ref = opts.ref;
      return await assertInteractionNavigationCompletedSafely({
        action: async () => {
          const deadline = createActionDeadline(outerTimeout);
          let target: ResolvedRef;
          try {
            target = await resolveRefLocator(page, ref, { deadline, signal });
          } catch (error) {
            throw isDeadlineExceededError(error) ? await elementWaitTimeout() : error;
          }
          return await withRefTarget(target, (locator) =>
            runEvaluation(
              (elementWaitMs) =>
                evaluateTarget(
                  locator,
                  ELEMENT_EVALUATOR as (...args: unknown[]) => unknown,
                  { fnBody: fnText, timeoutMs: evaluateTimeout },
                  { timeout: elementWaitMs },
                ),
              deadline,
            ),
          );
        },
        abortPromise,
        cdpUrl: opts.cdpUrl,
        page,
        previousUrl,
        ssrfPolicy: opts.ssrfPolicy,
        targetId: opts.targetId,
        signal: opts.signal,
        releaseInBackgroundOnActionError: leavesPageHeld,
      });
    }

    return await assertInteractionNavigationCompletedSafely({
      action: () =>
        runEvaluation(() =>
          page.evaluate(BROWSER_EVALUATOR as (...args: unknown[]) => unknown, {
            fnBody: fnText,
            timeoutMs: evaluateTimeout,
          }),
        ),
      abortPromise,
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
      releaseInBackgroundOnActionError: leavesPageHeld,
    });
  } finally {
    if (signal && abortListener) signal.removeEventListener('abort', abortListener);
    // Release closure references to prevent memory leaks in long-lived signals
    abortReject = undefined;
    abortListener = undefined;
  }
}
