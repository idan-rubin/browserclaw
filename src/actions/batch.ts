import type { Frame, Page } from 'playwright-core';

import { BrowserTabNotFoundError, BlockedBrowserTargetError, getPageForTargetId } from '../connection.js';
import { InvalidBrowserNavigationUrlError } from '../security.js';
import type { ActionReceipt, SsrfPolicy } from '../types.js';

import { isNonEmptyReceipt } from './action-receipt.js';
import { evaluateViaPlaywright } from './evaluate.js';
import {
  clickViaPlaywright,
  mouseClickViaPlaywright,
  mouseMoveViaPlaywright,
  mouseButtonViaPlaywright,
  mouseWheelViaPlaywright,
  hoverViaPlaywright,
  typeViaPlaywright,
  selectOptionViaPlaywright,
  dragViaPlaywright,
  fillFormViaPlaywright,
  scrollIntoViewViaPlaywright,
} from './interaction.js';
import { pressKeyViaPlaywright, insertTextViaPlaywright, keyTransitionViaPlaywright } from './keyboard.js';
import { resizeViewportViaPlaywright, closePageViaPlaywright } from './navigation.js';
import { waitForViaPlaywright } from './wait.js';

export const MAX_BATCH_DEPTH = 5;
const MAX_BATCH_TIMEOUT_MS = 300_000;
const MAX_BATCH_ACTIONS = 100;

/** A single action within a batch. */
export type BatchAction =
  | {
      kind: 'mouseClick';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      delayMs?: number;
      targetId?: string;
      signal?: AbortSignal;
    }
  | {
      kind: 'click';
      ref?: string;
      selector?: string;
      targetId?: string;
      doubleClick?: boolean;
      button?: string;
      modifiers?: string[];
      delayMs?: number;
      timeoutMs?: number;
    }
  | {
      kind: 'type';
      ref?: string;
      selector?: string;
      text: string;
      targetId?: string;
      submit?: boolean;
      slowly?: boolean;
      timeoutMs?: number;
    }
  | { kind: 'mouseMove'; x: number; y: number; steps?: number; targetId?: string; signal?: AbortSignal }
  | {
      kind: 'mouseDown' | 'mouseUp';
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      targetId?: string;
      signal?: AbortSignal;
    }
  | {
      kind: 'mouseWheel';
      deltaX: number;
      deltaY: number;
      x?: number;
      y?: number;
      targetId?: string;
      signal?: AbortSignal;
    }
  | { kind: 'keyDown' | 'keyUp'; key: string; targetId?: string; signal?: AbortSignal }
  | { kind: 'press'; key: string; targetId?: string; delayMs?: number; signal?: AbortSignal }
  | { kind: 'insertText'; text: string; targetId?: string; signal?: AbortSignal }
  | { kind: 'hover'; ref?: string; selector?: string; targetId?: string; timeoutMs?: number }
  | { kind: 'scrollIntoView'; ref?: string; selector?: string; targetId?: string; timeoutMs?: number }
  | {
      kind: 'drag';
      startRef?: string;
      startSelector?: string;
      endRef?: string;
      endSelector?: string;
      targetId?: string;
      timeoutMs?: number;
    }
  | { kind: 'select'; ref?: string; selector?: string; values: string[]; targetId?: string; timeoutMs?: number }
  | {
      kind: 'fill';
      fields: { ref: string; type?: string; value?: string | number | boolean }[];
      targetId?: string;
      timeoutMs?: number;
    }
  | { kind: 'resize'; width: number; height: number; targetId?: string }
  | {
      kind: 'wait';
      timeMs?: number;
      text?: string;
      textGone?: string;
      selector?: string;
      state?: 'attached' | 'detached' | 'visible' | 'hidden';
      url?: string;
      loadState?: 'load' | 'domcontentloaded' | 'networkidle';
      fn?: string;
      arg?: unknown;
      signal?: AbortSignal;
      targetId?: string;
      timeoutMs?: number;
    }
  | { kind: 'evaluate'; fn: string; ref?: string; targetId?: string; timeoutMs?: number }
  | { kind: 'close'; targetId?: string }
  | { kind: 'batch'; actions: BatchAction[]; targetId?: string; stopOnError?: boolean };

/** A batch step that succeeded. */
export interface BatchActionOk {
  ok: true;
  /** What the browser reported during the step, as an input action's receipt. Present only when non-empty. */
  receipt?: ActionReceipt;
  /** The value an `evaluate` step returned, or `{ results }` for a nested `batch`. */
  result?: unknown;
}

/** Result of a single action within a batch. */
export type BatchActionResult = BatchActionOk | { ok: false; error: string };

interface BatchBoundary {
  navigated: boolean;
  observed: Map<Page, (frame: Frame) => void>;
}

function stepResult(receipt: ActionReceipt): BatchActionOk {
  return isNonEmptyReceipt(receipt) ? { ok: true, receipt } : { ok: true };
}

/**
 * Execute a single batch action.
 */
export async function executeSingleAction(
  action: BatchAction,
  cdpUrl: string,
  targetId: string | undefined,
  evaluateEnabled: boolean,
  depth = 0,
  ssrfPolicy?: SsrfPolicy,
  signal?: AbortSignal,
): Promise<BatchActionOk> {
  return await executeSingleActionWithBoundary(action, cdpUrl, targetId, evaluateEnabled, depth, ssrfPolicy, signal);
}

async function executeSingleActionWithBoundary(
  action: BatchAction,
  cdpUrl: string,
  targetId: string | undefined,
  evaluateEnabled: boolean,
  depth = 0,
  ssrfPolicy?: SsrfPolicy,
  signal?: AbortSignal,
  boundary?: BatchBoundary,
): Promise<BatchActionOk> {
  if (depth > MAX_BATCH_DEPTH) throw new Error(`Batch nesting depth exceeds maximum of ${String(MAX_BATCH_DEPTH)}`);
  const effectiveTargetId = action.targetId ?? targetId;
  const actionSignal = 'signal' in action ? action.signal : undefined;
  const effectiveSignal = signal && actionSignal ? AbortSignal.any([signal, actionSignal]) : (signal ?? actionSignal);
  effectiveSignal?.throwIfAborted();

  switch (action.kind) {
    case 'mouseClick':
      return stepResult(
        await mouseClickViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          x: action.x,
          y: action.y,
          button: action.button,
          clickCount: action.clickCount,
          delayMs: action.delayMs,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'click':
      return stepResult(
        await clickViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          ref: action.ref,
          selector: action.selector,
          doubleClick: action.doubleClick,
          button: action.button as 'left' | 'right' | 'middle' | undefined,
          modifiers: action.modifiers as ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[] | undefined,
          signal: effectiveSignal,
          delayMs: action.delayMs,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'type':
      return stepResult(
        await typeViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          ref: action.ref,
          selector: action.selector,
          text: action.text,
          submit: action.submit,
          slowly: action.slowly,
          signal: effectiveSignal,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'press':
      return stepResult(
        await pressKeyViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          key: action.key,
          delayMs: action.delayMs,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'hover':
      return stepResult(
        await hoverViaPlaywright({
          signal: effectiveSignal,
          cdpUrl,
          targetId: effectiveTargetId,
          ref: action.ref,
          selector: action.selector,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'insertText':
      return stepResult(
        await insertTextViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          text: action.text,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'scrollIntoView':
      await scrollIntoViewViaPlaywright({
        signal: effectiveSignal,
        cdpUrl,
        targetId: effectiveTargetId,
        ref: action.ref,
        selector: action.selector,
        timeoutMs: action.timeoutMs,
        ssrfPolicy,
      });
      return { ok: true };
    case 'drag':
      return stepResult(
        await dragViaPlaywright({
          signal: effectiveSignal,
          cdpUrl,
          targetId: effectiveTargetId,
          startRef: action.startRef,
          startSelector: action.startSelector,
          endRef: action.endRef,
          endSelector: action.endSelector,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'select':
      return stepResult(
        await selectOptionViaPlaywright({
          signal: effectiveSignal,
          cdpUrl,
          targetId: effectiveTargetId,
          ref: action.ref,
          selector: action.selector,
          values: action.values,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'fill':
      return stepResult(
        await fillFormViaPlaywright({
          signal: effectiveSignal,
          cdpUrl,
          targetId: effectiveTargetId,
          fields: action.fields,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      );
    case 'resize':
      await resizeViewportViaPlaywright({
        signal: effectiveSignal,
        cdpUrl,
        targetId: effectiveTargetId,
        width: action.width,
        height: action.height,
        ssrfPolicy,
      });
      return { ok: true };
    case 'wait':
      if (action.fn !== undefined && action.fn !== '' && !evaluateEnabled)
        throw new Error('wait --fn is disabled by config (browser.evaluateEnabled=false)');
      await waitForViaPlaywright({
        cdpUrl,
        targetId: effectiveTargetId,
        timeMs: action.timeMs,
        text: action.text,
        textGone: action.textGone,
        selector: action.selector,
        state: action.state,
        url: action.url,
        loadState: action.loadState,
        fn: action.fn,
        arg: action.arg,
        signal: effectiveSignal,
        timeoutMs: action.timeoutMs,
        ssrfPolicy,
      });
      return { ok: true };
    case 'evaluate':
      if (!evaluateEnabled) throw new Error('act:evaluate is disabled by config (browser.evaluateEnabled=false)');
      return {
        ok: true,
        result: await evaluateViaPlaywright({
          signal: effectiveSignal,
          cdpUrl,
          targetId: effectiveTargetId,
          fn: action.fn,
          ref: action.ref,
          timeoutMs: action.timeoutMs,
          ssrfPolicy,
        }),
      };
    case 'close':
      await closePageViaPlaywright({
        cdpUrl,
        targetId: effectiveTargetId,
        ssrfPolicy,
      });
      return { ok: true };
    case 'batch': {
      const nestedOptions = {
        signal: effectiveSignal,
        cdpUrl,
        targetId: effectiveTargetId,
        actions: action.actions,
        stopOnError: action.stopOnError,
        evaluateEnabled,
        depth: depth + 1,
        ssrfPolicy,
      };
      const nested = boundary
        ? await executeBatchWithBoundary(nestedOptions, boundary)
        : await batchViaPlaywright(nestedOptions);
      const failure = nested.results.find((result) => !result.ok);
      if (failure?.ok === false) throw new Error(failure.error);
      return { ok: true, result: nested };
    }
    case 'mouseMove':
      return stepResult(
        await mouseMoveViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          x: action.x,
          y: action.y,
          steps: action.steps,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'mouseDown':
    case 'mouseUp':
      return stepResult(
        await mouseButtonViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          direction: action.kind === 'mouseDown' ? 'down' : 'up',
          button: action.button,
          clickCount: action.clickCount,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'mouseWheel':
      return stepResult(
        await mouseWheelViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          deltaX: action.deltaX,
          deltaY: action.deltaY,
          x: action.x,
          y: action.y,
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    case 'keyDown':
    case 'keyUp':
      return stepResult(
        await keyTransitionViaPlaywright({
          cdpUrl,
          targetId: effectiveTargetId,
          key: action.key,
          direction: action.kind === 'keyDown' ? 'down' : 'up',
          signal: effectiveSignal,
          ssrfPolicy,
        }),
      );
    default:
      throw new Error(`Unsupported batch action kind: ${String((action as Record<string, unknown>).kind)}`);
  }
}

function hasCrossedBatchBoundary(boundary: BatchBoundary): boolean {
  return boundary.navigated || [...boundary.observed.keys()].some((page) => page.isClosed());
}

function appendBoundaryError(results: BatchActionResult[]): void {
  results.push({ ok: false, error: 'Batch stopped before this action because a target navigated or closed.' });
}

async function observeBatchTarget(
  opts: Parameters<typeof batchViaPlaywright>[0],
  boundary: BatchBoundary,
  targetId: string | undefined,
): Promise<void> {
  const page = await getPageForTargetId({ ...opts, targetId });
  if (boundary.observed.has(page)) return;
  const onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) boundary.navigated = true;
  };
  boundary.observed.set(page, onNavigated);
  page.on('framenavigated', onNavigated);
}

/**
 * Execute multiple browser actions in sequence.
 * Stops after a target navigates or closes; the first skipped action receives an error result.
 *
 * @param opts.actions - Array of actions to execute
 * @param opts.stopOnError - Stop on first error (default: true)
 * @param opts.evaluateEnabled - Whether evaluate/wait:fn actions are permitted
 * @param opts.depth - Internal recursion depth (do not set manually)
 */
export async function batchViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  actions: BatchAction[];
  stopOnError?: boolean;
  evaluateEnabled?: boolean;
  depth?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<{ results: BatchActionResult[] }> {
  const boundary: BatchBoundary = { navigated: false, observed: new Map() };
  try {
    return await executeBatchWithBoundary(opts, boundary);
  } finally {
    for (const [page, onNavigated] of boundary.observed) page.off('framenavigated', onNavigated);
  }
}

async function executeBatchWithBoundary(
  opts: Parameters<typeof batchViaPlaywright>[0],
  boundary: BatchBoundary,
): Promise<{ results: BatchActionResult[] }> {
  const depth = opts.depth ?? 0;
  if (depth > MAX_BATCH_DEPTH) throw new Error(`Batch nesting depth exceeds maximum of ${String(MAX_BATCH_DEPTH)}`);
  if (opts.actions.length > MAX_BATCH_ACTIONS)
    throw new Error(`Batch exceeds maximum of ${String(MAX_BATCH_ACTIONS)} actions`);

  const results: BatchActionResult[] = [];
  const evaluateEnabled = opts.evaluateEnabled !== false;
  const deadline = Date.now() + MAX_BATCH_TIMEOUT_MS;

  for (const [index, action] of opts.actions.entries()) {
    opts.signal?.throwIfAborted();
    if (hasCrossedBatchBoundary(boundary)) {
      appendBoundaryError(results);
      break;
    }
    if (Date.now() > deadline) {
      results.push({ ok: false, error: 'Batch timeout exceeded' });
      break;
    }
    try {
      try {
        await observeBatchTarget(opts, boundary, action.targetId ?? opts.targetId);
      } catch (error) {
        // Closing an already missing explicit target remains idempotent.
        if (action.kind !== 'close' || !(error instanceof BrowserTabNotFoundError)) throw error;
      }
      if (hasCrossedBatchBoundary(boundary)) {
        appendBoundaryError(results);
        break;
      }
      results.push(
        await executeSingleActionWithBoundary(
          action,
          opts.cdpUrl,
          opts.targetId,
          evaluateEnabled,
          depth,
          opts.ssrfPolicy,
          opts.signal,
          boundary,
        ),
      );
      if (hasCrossedBatchBoundary(boundary)) {
        if (index + 1 < opts.actions.length) appendBoundaryError(results);
        break;
      }
    } catch (err) {
      if (err instanceof InvalidBrowserNavigationUrlError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      results.push({ ok: false, error: message });
      // Always stop on page-destroying errors regardless of stopOnError setting
      if (err instanceof BrowserTabNotFoundError || err instanceof BlockedBrowserTargetError) break;
      if (opts.stopOnError !== false) break;
      if (hasCrossedBatchBoundary(boundary)) {
        if (index + 1 < opts.actions.length) appendBoundaryError(results);
        break;
      }
    }
  }
  return { results };
}
