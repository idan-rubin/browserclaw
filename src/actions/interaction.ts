import { setTimeout as sleep } from 'node:timers/promises';

import type { ElementHandle, Frame, Locator, Page } from 'playwright-core';

import {
  getPageForTargetId,
  ensurePageState,
  toAIFriendlyError,
  normalizeTimeoutMs,
  bumpUploadArmId,
  requireRef,
  requireRefOrSelector,
  resolveBoundedDelayMs,
  getRestoredPageForTarget,
  withPageScopedCdpClient,
  resolveRefLocator,
  createActionDeadline,
  interactionDeadline,
  raceDeadline,
} from '../connection.js';
import {
  AmbiguousTargetError,
  FieldValueRejectedError,
  NavigationRaceError,
  StaleRefError,
  TargetNotFoundError,
  renderTarget,
  type ActionTarget,
} from '../errors.js';
import { isDeadlineExceededError, type ActionDeadline, type PinnedRef, type ResolvedRef } from '../ref-resolver.js';
import { withRefTarget, evaluateTarget, type RefTarget } from '../ref-target.js';
import type { ActionReceipt, DialogOptions, FormField, SsrfPolicy } from '../types.js';

import { recordActionReceipt } from './action-receipt.js';
import { armPageDialog } from './dialog-arm.js';
import { fillAndVerify, readFieldBeforeEntry } from './fill-verification.js';
import { frameDocument, pageDocuments } from './frame-origin.js';
import { runGuardedInput } from './guarded-input.js';
import { assertInteractionNavigationCompletedSafely, didCrossDocumentUrlChange } from './navigation.js';
import { clickStrictTarget, type StrictTargetSearch } from './strict-target.js';
import { pollTargetPresence, selectorEntersFrame } from './target-presence.js';
import { awaitUploadWithAbort, resolveUploadFiles, type UploadOptions } from './upload-files.js';
import { armPageUpload } from './upload-lifecycle.js';

type MouseButton = 'left' | 'right' | 'middle';
type KeyModifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift';

const MAX_CLICK_DELAY_MS = 5000;
const MAX_HOLD_MS = 30_000;
const MAX_MOUSE_MOVE_STEPS = 100;
const MAX_MOUSE_CLICK_COUNT = 100;
const WHEEL_FRAME_WAIT_MS = 250;
const DRAG_RELEASE_TIMEOUT_MS = 250;
const MOUSE_BUTTONS = new Set(['left', 'right', 'middle']);
const DEFAULT_SCROLL_TIMEOUT_MS = 20_000;
const CHECKABLE_ROLES = new Set(['menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch']);

function interactionError(error: unknown, label: string, signal?: AbortSignal, timeoutMs?: number): Error {
  if (signal?.aborted === true && error === signal.reason) signal.throwIfAborted();
  if (
    signal?.aborted === true &&
    error instanceof Error &&
    error.name === 'AbortError' &&
    error.cause === signal.reason
  ) {
    signal.throwIfAborted();
  }
  return toAIFriendlyError(error, label, timeoutMs);
}

/** The presence gate covers selector targets; refs belong to the ref registry and its StaleRefError. */
function presenceTarget(resolved: { ref?: string; selector?: string }): ActionTarget | undefined {
  if (resolved.ref !== undefined && resolved.ref !== '') return undefined;
  const selector = resolved.selector ?? '';
  if (selector === '' || selectorEntersFrame(selector)) return undefined;
  return { kind: 'selector', selector };
}

async function awaitTargetPresence(
  page: Page,
  locator: Locator,
  target: ActionTarget | undefined,
  deadline: ActionDeadline,
  signal?: AbortSignal,
): Promise<void> {
  if (target === undefined) return;
  await pollTargetPresence({ page, count: () => locator.count(), deadline, target: renderTarget(target), signal });
}

export async function awaitActionWithAbort<T>(actionPromise: Promise<T>, abortPromise?: Promise<never>): Promise<T> {
  if (!abortPromise) return await actionPromise;
  try {
    return await Promise.race([actionPromise, abortPromise]);
  } catch (err) {
    actionPromise.catch(() => {
      /* swallow — surface the abort cause */
    });
    throw err;
  }
}

/**
 * Fallback for setChecked on hidden styled inputs (opacity:0, position:absolute).
 * Sets the checked property directly via the native setter and dispatches events.
 */
async function setCheckedViaEvaluate(locator: RefTarget, checked: boolean): Promise<void> {
  await evaluateTarget(
    locator,
    (el: Element, value: unknown) => {
      const desired = value === true;
      const input = el as HTMLInputElement;
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
      if (desc?.set) desc.set.call(input, desired);
      else input.checked = desired;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    checked,
  );
}

async function resolveLocator(
  page: Page,
  resolved: { ref?: string; selector?: string },
  opts: { deadline: ActionDeadline; signal?: AbortSignal },
): Promise<ResolvedRef> {
  if (resolved.ref !== undefined && resolved.ref !== '') return await resolveRefLocator(page, resolved.ref, opts);
  return { locator: page.locator(resolved.selector ?? '') };
}

async function runClickTargetAction(
  locator: Locator,
  pinned: PinnedRef | undefined,
  locatorAction: (target: Locator) => Promise<void>,
  pinnedAction: (target: PinnedRef) => Promise<void>,
): Promise<void> {
  if (!pinned) {
    await locatorAction(locator);
    return;
  }
  await pinned.assertCurrent();
  try {
    await pinnedAction(pinned);
  } catch (error) {
    await pinned.assertCurrent();
    throw error;
  }
}

export async function mouseClickViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  x: number;
  y: number;
  button?: MouseButton;
  clickCount?: number;
  delayMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  if (opts.clickCount !== undefined && opts.clickCount > MAX_MOUSE_CLICK_COUNT)
    throw new Error(`clickCount must be at most ${String(MAX_MOUSE_CLICK_COUNT)}`);
  const delay =
    opts.delayMs === undefined
      ? undefined
      : resolveBoundedDelayMs(opts.delayMs, 'mouseClick delayMs', MAX_CLICK_DELAY_MS);
  opts.signal?.throwIfAborted();
  const page = await getRestoredPageForTarget(opts);
  return await runGuardedInput(page, { ...opts, fileChooser: 'mouseClick' }, async () => {
    await page.mouse.click(opts.x, opts.y, {
      button: opts.button,
      clickCount: opts.clickCount,
      delay,
    });
  });
}

function requireFiniteCoordinates(x: number, y: number, label: string): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${label} must be finite numbers`);
}

function requireMouseButton(button: MouseButton | undefined, clickCount: number | undefined): void {
  if (button !== undefined && !MOUSE_BUTTONS.has(button)) throw new Error(`button must be 'left', 'right' or 'middle'`);
  if (clickCount !== undefined && (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3))
    throw new Error('clickCount must be an integer from 1 to 3');
}

export async function mouseMoveViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  x: number;
  y: number;
  steps?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  requireFiniteCoordinates(opts.x, opts.y, 'x and y');
  const steps = opts.steps ?? 1;
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_MOUSE_MOVE_STEPS)
    throw new Error(`steps must be an integer from 1 to ${String(MAX_MOUSE_MOVE_STEPS)}`);
  opts.signal?.throwIfAborted();
  const page = await getRestoredPageForTarget(opts);
  return await runGuardedInput(page, opts, () => page.mouse.move(opts.x, opts.y, { steps }));
}

export async function mouseButtonViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  direction: 'down' | 'up';
  button?: MouseButton;
  clickCount?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  requireMouseButton(opts.button, opts.clickCount);
  opts.signal?.throwIfAborted();
  const page = await getRestoredPageForTarget(opts);
  const options = { button: opts.button, clickCount: opts.clickCount };
  return await runGuardedInput(page, { ...opts, ...(opts.direction === 'up' ? { fileChooser: 'mouseUp' } : {}) }, () =>
    opts.direction === 'down' ? page.mouse.down(options) : page.mouse.up(options),
  );
}

// Adapted from ego lite (MIT): src/driver/pointer.ts
/** A real wheel event scrolls whatever is under the pointer; there is deliberately no window.scrollBy fallback. */
export async function mouseWheelViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  deltaX: number;
  deltaY: number;
  x?: number;
  y?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  requireFiniteCoordinates(opts.deltaX, opts.deltaY, 'deltaX and deltaY');
  if ((opts.x === undefined) !== (opts.y === undefined)) throw new Error('mouseWheel x and y must be given together');
  if (opts.x !== undefined && opts.y !== undefined) requireFiniteCoordinates(opts.x, opts.y, 'x and y');
  opts.signal?.throwIfAborted();
  const page = await getRestoredPageForTarget(opts);
  return await runGuardedInput(page, opts, async () => {
    if (opts.x !== undefined && opts.y !== undefined) await page.mouse.move(opts.x, opts.y);
    await page.mouse.wheel(opts.deltaX, opts.deltaY);
    // The scroll lands about two frames after the wheel resolves; a snapshot right away would read the old position.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      page
        .evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                  resolve();
                });
              });
            }),
        )
        .catch((error: unknown) => {
          console.warn(
            `[browserclaw] mouseWheel could not wait for the scroll to apply: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      new Promise((resolve) => {
        timer = setTimeout(resolve, WHEEL_FRAME_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Input action aborted', { cause: reason });
}

export async function pressAndHoldViaCdp(opts: {
  cdpUrl: string;
  targetId?: string;
  x: number;
  y: number;
  /** Milliseconds between the move and the press, at most 5000. */
  delay?: number;
  /** Milliseconds to hold, at most 30000. */
  holdMs?: number;
  ssrfPolicy?: SsrfPolicy;
  /** Aborting releases the button before the call rejects. */
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const delay = resolveBoundedDelayMs(opts.delay, 'pressAndHold delay', MAX_CLICK_DELAY_MS);
  const holdMs = resolveBoundedDelayMs(opts.holdMs, 'pressAndHold holdMs', MAX_HOLD_MS);
  const { signal } = opts;
  signal?.throwIfAborted();
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  ensurePageState(page);

  const { x, y } = opts;
  const previousUrl = page.url();
  const receipt = recordActionReceipt(page, { ...opts, fileChooser: 'pressAndHold' });
  try {
    // No abortPromise: the call settles only after mouseReleased was sent, so a following action cannot race it.
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        await withPageScopedCdpClient({
          cdpUrl: opts.cdpUrl,
          page,
          targetId: opts.targetId,
          timeoutMs: delay + holdMs + 10_000,
          fn: async (send) => {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
            if (delay > 0) await sleep(delay, undefined, { signal });
            signal?.throwIfAborted();
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            try {
              if (holdMs > 0) await sleep(holdMs, undefined, { signal });
            } finally {
              await send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x,
                y,
                button: 'left',
                clickCount: 1,
              });
            }
          },
        });
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
    });
    return await receipt.finish();
  } catch (error) {
    if (signal?.aborted === true) throw abortError(signal);
    throw error;
  } finally {
    receipt.stop();
  }
}

export async function clickByTextViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  text: string;
  exact?: boolean;
  index?: number;
  button?: MouseButton;
  modifiers?: KeyModifier[];
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<ActionReceipt> {
  const page = await getRestoredPageForTarget(opts);
  const deadline = interactionDeadline(opts.timeoutMs);
  const tiers = [page.getByText(opts.text, { exact: true }), page.getByTitle(opts.text, { exact: true })];
  if (opts.exact !== true) tiers.push(page.getByText(opts.text), page.getByTitle(opts.text));
  return await clickStrictTargetWithReceipt({
    ...opts,
    search: {
      page,
      tiers,
      target: renderTarget({ kind: 'text', text: opts.text }),
      call: `clickByText(${JSON.stringify(opts.text)})`,
      options: opts.exact === true ? '' : ', { exact: true }',
      index: opts.index,
      deadline,
    },
    label: `text="${opts.text}"`,
    action: 'clickByText',
  });
}

export async function clickByRoleViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  role: string;
  name?: string;
  index?: number;
  button?: MouseButton;
  modifiers?: KeyModifier[];
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<ActionReceipt> {
  const page = await getRestoredPageForTarget(opts);
  const deadline = interactionDeadline(opts.timeoutMs);
  const named = opts.name !== undefined && opts.name !== '';
  const role = opts.role as Parameters<typeof page.getByRole>[0];
  const tiers = named
    ? [page.getByRole(role, { name: opts.name, exact: true }), page.getByRole(role, { name: opts.name })]
    : [page.getByRole(role)];
  return await clickStrictTargetWithReceipt({
    ...opts,
    search: {
      page,
      tiers,
      target: renderTarget({ kind: 'role', role: opts.role, name: opts.name }),
      call: `clickByRole(${JSON.stringify(opts.role)}${named ? `, ${JSON.stringify(opts.name)}` : ''})`,
      options: '',
      index: opts.index,
      deadline,
    },
    label: `role=${opts.role}${named ? ` name="${opts.name ?? ''}"` : ''}`,
    action: 'clickByRole',
  });
}

async function clickStrictTargetWithReceipt(opts: {
  cdpUrl: string;
  targetId?: string;
  search: StrictTargetSearch;
  label: string;
  action: string;
  button?: MouseButton;
  modifiers?: KeyModifier[];
  ssrfPolicy?: SsrfPolicy;
}): Promise<ActionReceipt> {
  const { page, deadline } = opts.search;
  const receipt = recordActionReceipt(page, { ...opts, fileChooser: opts.action });
  try {
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        await clickStrictTarget(opts.search, { button: opts.button, modifiers: opts.modifiers });
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl: page.url(),
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
    });
    return await receipt.finish();
  } catch (err) {
    throw toAIFriendlyError(err, opts.label, deadline.timeoutMs);
  } finally {
    receipt.stop();
  }
}

export async function clickViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref?: string;
  selector?: string;
  doubleClick?: boolean;
  button?: MouseButton;
  modifiers?: KeyModifier[];
  delayMs?: number;
  timeoutMs?: number;
  force?: boolean;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
  /** @internal Keeps atomic chooser clicks on the page that owns their listener. */
  resolvedPage?: Page;
  /** @internal Reuses the ref resolved before an atomic chooser listener is armed. */
  resolvedRef?: ResolvedRef;
}): Promise<ActionReceipt> {
  const resolved = requireRefOrSelector(opts.ref, opts.selector);
  const page = opts.resolvedPage ?? (await getRestoredPageForTarget(opts));
  const label = resolved.ref ?? resolved.selector ?? '';
  const deadline = interactionDeadline(opts.timeoutMs);
  const previousUrl = page.url();

  const signal = opts.signal;
  let abortListener: (() => void) | undefined;
  let abortReject: ((reason: unknown) => void) | undefined;
  let abortPromise: Promise<never> | undefined;
  if (signal) {
    abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
    });
    abortPromise.catch(() => {
      /* consumed via awaitActionWithAbort */
    });
    signal.throwIfAborted();
    // Native locator cancellation leaves unrelated tabs connected. The race
    // also interrupts BC's checked-state polling and delayed-click waits.
    abortListener = () => {
      abortReject?.(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', abortListener, { once: true });
  }

  const receipt = recordActionReceipt(page, {
    ...opts,
    fileChooser: opts.doubleClick === true ? 'doubleClick' : 'click',
  });
  try {
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        signal?.throwIfAborted();
        const target = opts.resolvedRef ?? (await resolveLocator(page, resolved, { deadline, signal }));
        const { locator, info } = target;
        const pinned = await target.pin?.();
        try {
          // Determine if this is a checkable role element so we can verify the click worked.
          const checkableRole = info !== undefined && CHECKABLE_ROLES.has(info.role);
          const delayMs = resolveBoundedDelayMs(opts.delayMs, 'click delayMs', MAX_CLICK_DELAY_MS);
          await awaitTargetPresence(page, locator, presenceTarget(resolved), deadline, signal);
          if (delayMs > 0) {
            await runClickTargetAction(
              locator,
              pinned,
              (candidate) => candidate.hover({ timeout: deadline.remaining(), force: opts.force, signal }),
              (candidate) => candidate.element.hover({ timeout: deadline.remaining(), force: opts.force, signal }),
            );
            await awaitActionWithAbort(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), abortPromise);
          }
          signal?.throwIfAborted();

          const checkedState = (el: Element): string | null | undefined => {
            if (!el.isConnected) return undefined;
            const input = el as HTMLInputElement;
            if (input.tagName === 'INPUT' && (input.type === 'checkbox' || input.type === 'radio'))
              return input.checked ? 'true' : 'false';
            return el.getAttribute('aria-checked');
          };
          const readCheckedState = (readTimeout: number): Promise<string | null | undefined> =>
            awaitActionWithAbort(
              (pinned
                ? raceDeadline(
                    pinned.element.evaluate(checkedState),
                    createActionDeadline(Math.min(readTimeout, deadline.remaining())),
                    { signal },
                  )
                : locator.evaluate(checkedState, undefined, { timeout: readTimeout })
              ).catch(() => undefined),
              abortPromise,
            );
          let checkedBefore: string | null | undefined;
          if (checkableRole && opts.doubleClick !== true) {
            checkedBefore = await readCheckedState(deadline.remaining());
          }
          signal?.throwIfAborted();

          if (opts.doubleClick === true) {
            await runClickTargetAction(
              locator,
              pinned,
              (candidate) =>
                candidate.dblclick({
                  timeout: deadline.remaining(),
                  button: opts.button,
                  modifiers: opts.modifiers,
                  force: opts.force,
                  signal,
                }),
              (candidate) =>
                candidate.element.dblclick({
                  timeout: deadline.remaining(),
                  button: opts.button,
                  modifiers: opts.modifiers,
                  force: opts.force,
                  signal,
                }),
            );
          } else {
            await runClickTargetAction(
              locator,
              pinned,
              (candidate) =>
                candidate.click({
                  timeout: deadline.remaining(),
                  button: opts.button,
                  modifiers: opts.modifiers,
                  force: opts.force,
                  signal,
                }),
              (candidate) =>
                candidate.element.click({
                  timeout: deadline.remaining(),
                  button: opts.button,
                  modifiers: opts.modifiers,
                  force: opts.force,
                  signal,
                }),
            );
          }

          // If this is a checkable role and the checked state didn't change, fall back to JS click.
          // Poll briefly to give async frameworks time to update the DOM before concluding
          // the click didn't work — otherwise we'd fire a second click that un-toggles it.
          if (checkableRole && opts.doubleClick !== true && checkedBefore !== undefined) {
            const POLL_INTERVAL_MS = 50;
            const POLL_TIMEOUT_MS = 500;
            const ATTR_TIMEOUT_MS = Math.min(deadline.timeoutMs, POLL_TIMEOUT_MS);
            let current: string | null | undefined;
            for (let elapsed = 0; elapsed < POLL_TIMEOUT_MS; elapsed += POLL_INTERVAL_MS) {
              signal?.throwIfAborted();
              current = await readCheckedState(ATTR_TIMEOUT_MS);
              if (current === undefined) break;
              if (current !== checkedBefore) return;
              await awaitActionWithAbort(
                new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS)),
                abortPromise,
              );
            }
            signal?.throwIfAborted();
            try {
              await pinned?.assertCurrent();
            } catch (error) {
              // A successful toggle can replace its own control during a re-render.
              if (error instanceof StaleRefError && error.reason === 'removed') return;
              throw error;
            }
            if (current !== undefined) {
              await (
                pinned
                  ? raceDeadline(
                      pinned.element.evaluate((el: Element) => {
                        (el as HTMLElement).click();
                      }),
                      deadline,
                      { signal },
                    )
                  : locator.evaluate((el: Element) => {
                      (el as HTMLElement).click();
                    })
              ).catch(async (error: unknown) => {
                signal?.throwIfAborted();
                if (pinned) {
                  if (error instanceof StaleRefError || isDeadlineExceededError(error)) throw error;
                  await pinned.assertCurrent();
                }
                console.warn(
                  `[browserclaw] could not complete a checkable-control fallback (${error instanceof Error ? error.name : 'error'})`,
                );
              });
            }
          }
        } finally {
          await pinned?.dispose();
        }
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
    });
    signal?.throwIfAborted();
    return await receipt.finish();
  } catch (err) {
    throw interactionError(err, label, signal, deadline.timeoutMs);
  } finally {
    receipt.stop();
    if (signal && abortListener) signal.removeEventListener('abort', abortListener);
    abortReject = undefined;
    abortListener = undefined;
  }
}

export async function hoverViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref?: string;
  selector?: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const resolved = requireRefOrSelector(opts.ref, opts.selector);
  const page = await getRestoredPageForTarget(opts);
  const label = resolved.ref ?? resolved.selector ?? '';
  const deadline = interactionDeadline(opts.timeoutMs);
  const receipt = recordActionReceipt(page, opts);

  try {
    opts.signal?.throwIfAborted();
    await assertInteractionNavigationCompletedSafely({
      ...opts,
      page,
      previousUrl: page.url(),
      action: async () => {
        const target = await resolveLocator(page, resolved, { deadline, signal: opts.signal });
        await awaitTargetPresence(page, target.locator, presenceTarget(resolved), deadline, opts.signal);
        await withRefTarget(target, async (locator) => {
          await locator.hover({ timeout: deadline.remaining(), signal: opts.signal });
        });
      },
    });
    opts.signal?.throwIfAborted();
    return await receipt.finish();
  } catch (err) {
    throw interactionError(err, label, opts.signal, deadline.timeoutMs);
  } finally {
    receipt.stop();
  }
}

async function withEntryField<T>(
  target: RefTarget,
  deadline: ActionDeadline,
  run: (field: ElementHandle) => Promise<T>,
): Promise<T> {
  if ('asElement' in target) return await run(target);
  const field = await target.elementHandle({ timeout: deadline.remaining() });
  try {
    return await run(field);
  } finally {
    await field.dispose();
  }
}

export async function typeViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref?: string;
  selector?: string;
  text: string;
  submit?: boolean;
  slowly?: boolean;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const resolved = requireRefOrSelector(opts.ref, opts.selector);
  const text = opts.text;
  const page = await getRestoredPageForTarget(opts);
  const label = resolved.ref ?? resolved.selector ?? '';
  const deadline = interactionDeadline(opts.timeoutMs);
  const receipt = recordActionReceipt(page, opts);

  try {
    opts.signal?.throwIfAborted();
    // Guard the entire fill/type sequence, not just submit — an input/change
    // handler can trigger a JS navigation on fill alone.
    const previousUrl = page.url();
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        opts.signal?.throwIfAborted();
        const target = await resolveLocator(page, resolved, { deadline, signal: opts.signal });
        await awaitTargetPresence(page, target.locator, presenceTarget(resolved), deadline, opts.signal);
        await withRefTarget(target, (targetField) =>
          withEntryField(targetField, deadline, async (locator) => {
            if (opts.slowly === true) {
              await readFieldBeforeEntry(page, locator, deadline, label, opts.signal);
              await locator.click({ timeout: deadline.remaining(), signal: opts.signal });
              opts.signal?.throwIfAborted();
              const options = { timeout: deadline.remaining(), delay: 75, signal: opts.signal };
              // eslint-disable-next-line @typescript-eslint/no-deprecated -- ElementHandle has no pressSequentially.
              await locator.type(text, options);
            } else {
              await fillAndVerify({ page, locator, text, label, deadline, signal: opts.signal });
            }
            opts.signal?.throwIfAborted();
            if (opts.submit === true)
              await locator.press('Enter', { timeout: deadline.remaining(), signal: opts.signal });
          }),
        );
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
    });
    opts.signal?.throwIfAborted();
    return await receipt.finish();
  } catch (err) {
    throw interactionError(err, label, opts.signal, deadline.timeoutMs);
  } finally {
    receipt.stop();
  }
}

export async function selectOptionViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref?: string;
  selector?: string;
  values: string[];
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const resolved = requireRefOrSelector(opts.ref, opts.selector);
  if (opts.values.length === 0) throw new Error('values are required');
  const page = await getRestoredPageForTarget(opts);
  const label = resolved.ref ?? resolved.selector ?? '';
  const deadline = interactionDeadline(opts.timeoutMs);
  const previousUrl = page.url();
  const receipt = recordActionReceipt(page, opts);

  try {
    opts.signal?.throwIfAborted();
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        const target = await resolveLocator(page, resolved, { deadline, signal: opts.signal });
        await awaitTargetPresence(page, target.locator, presenceTarget(resolved), deadline, opts.signal);
        await withRefTarget(target, async (locator) => {
          await locator.selectOption(opts.values, { timeout: deadline.remaining(), signal: opts.signal });
        });
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
    });
    opts.signal?.throwIfAborted();
    return await receipt.finish();
  } catch (err) {
    throw interactionError(err, label, opts.signal, deadline.timeoutMs);
  } finally {
    receipt.stop();
  }
}

export async function dragViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  startRef?: string;
  startSelector?: string;
  endRef?: string;
  endSelector?: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const resolvedStart = requireRefOrSelector(opts.startRef, opts.startSelector);
  const resolvedEnd = requireRefOrSelector(opts.endRef, opts.endSelector);
  const page = await getRestoredPageForTarget(opts);
  const startLabel = resolvedStart.ref ?? resolvedStart.selector ?? '';
  const endLabel = resolvedEnd.ref ?? resolvedEnd.selector ?? '';
  const deadline = interactionDeadline(opts.timeoutMs);
  const previousUrl = page.url();
  const receipt = recordActionReceipt(page, opts);
  let rejectCleanupWait!: (reason: Error) => void;
  const cleanupTimeout = new Promise<never>((_, reject) => {
    rejectCleanupWait = reject;
  });

  try {
    opts.signal?.throwIfAborted();
    await assertInteractionNavigationCompletedSafely({
      abortPromise: cleanupTimeout,
      action: async () => {
        const start = await resolveLocator(page, resolvedStart, { deadline, signal: opts.signal });
        const end = await resolveLocator(page, resolvedEnd, { deadline, signal: opts.signal });
        await awaitTargetPresence(page, start.locator, presenceTarget(resolvedStart), deadline, opts.signal);
        await awaitTargetPresence(page, end.locator, presenceTarget(resolvedEnd), deadline, opts.signal);
        try {
          if (!start.pin && !end.pin)
            await start.locator.dragTo(end.locator, { timeout: deadline.remaining(), signal: opts.signal });
          else
            await withRefTarget(start, (source, from) =>
              withRefTarget(end, async (destination, to) => {
                await source.hover({ timeout: deadline.remaining(), signal: opts.signal });
                await from?.assertCurrent();
                await to?.assertCurrent();
                await page.mouse.down();
                await destination.hover({ timeout: deadline.remaining(), signal: opts.signal });
                await from?.assertCurrent();
                await to?.assertCurrent();
                await page.mouse.up();
              }),
            );
        } catch (error) {
          // Keep late mouse-up navigation guarded even when the caller's cleanup budget expires.
          const timer = setTimeout(rejectCleanupWait, Math.min(deadline.remaining(), DRAG_RELEASE_TIMEOUT_MS), error);
          try {
            await page.mouse.up();
          } catch {
            console.warn('[browserclaw] could not release the mouse after a failed drag');
          } finally {
            clearTimeout(timer);
          }
          throw error;
        }
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
    });
    opts.signal?.throwIfAborted();
    return await receipt.finish();
  } catch (err) {
    throw interactionError(err, `${startLabel} -> ${endLabel}`, opts.signal, deadline.timeoutMs);
  } finally {
    receipt.stop();
  }
}

function prefixFieldError(error: Error, prefix: string): Error {
  if (error instanceof FieldValueRejectedError)
    return new FieldValueRejectedError({
      target: error.target,
      outcome: error.outcome,
      attempts: error.attempts,
      message: prefix + error.message,
    });
  if (error instanceof TargetNotFoundError)
    return new TargetNotFoundError({ target: error.target, idleMs: error.idleMs, message: prefix + error.message });
  if (error instanceof StaleRefError) return new StaleRefError(error.ref, prefix + error.message, error.reason);
  if (error instanceof AmbiguousTargetError)
    return new AmbiguousTargetError({
      target: error.target,
      count: error.count,
      candidates: error.candidates,
      message: prefix + error.message,
    });
  return new Error(prefix + error.message);
}

export async function fillFormViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  fields: FormField[];
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<ActionReceipt> {
  const page = await getRestoredPageForTarget(opts);
  const previousUrl = page.url();
  const receipt = recordActionReceipt(page, opts);

  try {
    await assertInteractionNavigationCompletedSafely({
      action: async () => {
        let filledCount = 0;
        let navigated = false;
        for (const field of opts.fields) {
          opts.signal?.throwIfAborted();
          if (didCrossDocumentUrlChange(page, previousUrl)) {
            navigated = true;
            break;
          }
          const ref = field.ref.trim();
          const type = (typeof field.type === 'string' ? field.type.trim() : '') || 'text';
          const rawValue = field.value;
          const value =
            typeof rawValue === 'string'
              ? rawValue
              : typeof rawValue === 'number' || typeof rawValue === 'boolean'
                ? String(rawValue)
                : '';

          if (!ref) continue;
          const deadline = interactionDeadline(opts.timeoutMs);
          const prefix = `Failed at field "${ref}" (${String(filledCount)}/${String(opts.fields.length)} filled): `;
          try {
            const target = await resolveRefLocator(page, ref, { deadline, signal: opts.signal });
            await withRefTarget(target, async (locator, pinned) => {
              if (type === 'checkbox' || type === 'radio') {
                const checked = rawValue === true || rawValue === 1 || rawValue === '1' || rawValue === 'true';
                try {
                  await locator.setChecked(checked, {
                    timeout: deadline.remaining(),
                    force: true,
                    signal: opts.signal,
                  });
                } catch (setCheckedErr) {
                  opts.signal?.throwIfAborted();
                  console.warn(
                    `[browserclaw] setChecked fallback for ref "${ref}": ${setCheckedErr instanceof Error ? setCheckedErr.message : String(setCheckedErr)}`,
                  );
                  try {
                    await pinned?.assertCurrent();
                    await setCheckedViaEvaluate(locator, checked);
                  } catch (err) {
                    throw toAIFriendlyError(err, ref);
                  }
                }
                return;
              }
              await withEntryField(locator, deadline, (field) =>
                fillAndVerify({ page, locator: field, text: value, label: ref, deadline, signal: opts.signal }),
              );
            });
          } catch (err) {
            throw prefixFieldError(interactionError(err, ref, opts.signal, deadline.timeoutMs), prefix);
          }
          filledCount += 1;
        }
        if (navigated) throw new NavigationRaceError({ fromUrl: previousUrl, toUrl: page.url() });
        opts.signal?.throwIfAborted();
      },
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      signal: opts.signal,
    });
    return await receipt.finish();
  } finally {
    receipt.stop();
  }
}

export async function scrollIntoViewViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref?: string;
  selector?: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<void> {
  const resolved = requireRefOrSelector(opts.ref, opts.selector);
  const page = await getRestoredPageForTarget(opts);
  const label = resolved.ref ?? resolved.selector ?? '';
  const deadline = createActionDeadline(normalizeTimeoutMs(opts.timeoutMs, DEFAULT_SCROLL_TIMEOUT_MS));

  try {
    opts.signal?.throwIfAborted();
    await assertInteractionNavigationCompletedSafely({
      ...opts,
      page,
      previousUrl: page.url(),
      action: async () => {
        const target = await resolveLocator(page, resolved, { deadline, signal: opts.signal });
        await awaitTargetPresence(page, target.locator, presenceTarget(resolved), deadline, opts.signal);
        await withRefTarget(target, async (locator, pinned) => {
          if (!pinned)
            await target.locator.waitFor({
              state: 'attached',
              timeout: deadline.remaining(),
              signal: opts.signal,
            });
          opts.signal?.throwIfAborted();
          await evaluateTarget(locator, (el: Element) => {
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
          });
        });
      },
    });
    opts.signal?.throwIfAborted();
  } catch (err) {
    throw interactionError(err, label, opts.signal, deadline.timeoutMs);
  }
}

export async function highlightViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const page = await getRestoredPageForTarget(opts);
  const ref = requireRef(opts.ref);

  try {
    const target = await resolveRefLocator(page, ref, { deadline: interactionDeadline() });
    await withRefTarget(target, async (_element, pinned) => {
      const highlight = await target.locator.highlight();
      try {
        await pinned?.assertCurrent();
      } catch (error) {
        await highlight.dispose();
        throw error;
      }
    });
  } catch (err) {
    throw toAIFriendlyError(err, ref);
  }
}

export async function setInputFilesViaPlaywright(
  opts: UploadOptions & {
    cdpUrl: string;
    targetId?: string;
    ref?: string;
    element?: string;
    paths: string[];
    ssrfPolicy?: SsrfPolicy;
  },
): Promise<void> {
  opts.signal?.throwIfAborted();
  const page = await awaitUploadWithAbort(getRestoredPageForTarget(opts), opts.signal);

  if (!opts.paths.length) throw new Error('paths are required');

  const inputRef = typeof opts.ref === 'string' ? opts.ref.trim() : '';
  const element = typeof opts.element === 'string' ? opts.element.trim() : '';
  if (inputRef && element) throw new Error('ref and element are mutually exclusive');
  if (!inputRef && !element) throw new Error('Either ref or element is required for setInputFiles');

  const resolvedFiles = await resolveUploadFiles(opts);
  const deadline = createActionDeadline(normalizeTimeoutMs(opts.timeoutMs, 120000));

  await assertInteractionNavigationCompletedSafely({
    ...opts,
    page,
    previousUrl: page.url(),
    action: async () => {
      try {
        const target: ResolvedRef = inputRef
          ? await resolveRefLocator(page, inputRef, { deadline, signal: opts.signal })
          : { locator: page.locator(element).first() };
        await awaitTargetPresence(
          page,
          target.locator,
          inputRef ? undefined : presenceTarget({ selector: element }),
          deadline,
          opts.signal,
        );
        await withRefTarget(target, async (locator, pinned) => {
          await locator.setInputFiles(resolvedFiles, {
            timeout: deadline.remaining(),
            signal: opts.signal,
          });
          try {
            opts.signal?.throwIfAborted();
            const handle = pinned?.element ?? (await target.locator.elementHandle());
            opts.signal?.throwIfAborted();
            await handle.evaluate((el: Element) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            });
          } catch {
            opts.signal?.throwIfAborted();
            console.warn('[browserclaw] upload change events could not be dispatched');
          }
        });
      } catch (err) {
        throw interactionError(err, inputRef || element, opts.signal, deadline.timeoutMs);
      }
    },
  });
}

export async function armDialogViaPlaywright(
  opts: DialogOptions & { cdpUrl: string; targetId?: string; ssrfPolicy?: SsrfPolicy },
): Promise<void> {
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  await armPageDialog(page, {
    accept: opts.accept,
    frameRef: opts.frameRef,
    expectedMessage: opts.expectedMessage,
    expectedType: opts.expectedType,
    promptText: opts.promptText,
    timeoutMs: normalizeTimeoutMs(opts.timeoutMs, 120000),
  });
}

interface FileChooserUploadOptions extends UploadOptions {
  cdpUrl: string;
  targetId?: string;
  paths?: string[];
  ssrfPolicy?: SsrfPolicy;
}

const ARMED_DOCUMENTS_READ_MS = 5000;

interface AtomicUploadTarget {
  ref: string;
  resolved: ResolvedRef;
  frame: Frame;
  documentId: string;
}

async function disposeUploadTarget(handle: ElementHandle): Promise<void> {
  await handle.dispose().catch((err: unknown) => {
    console.warn(
      `[browserclaw] upload: could not release the clicked ref handle: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

async function resolveAtomicUploadTarget(
  page: Page,
  ref: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AtomicUploadTarget> {
  const deadline = interactionDeadline(timeoutMs);
  try {
    const resolved = await resolveRefLocator(page, ref, { deadline, signal });
    const handle = await raceDeadline(resolved.locator.elementHandle({ timeout: deadline.remaining() }), deadline, {
      signal,
      onLate: (late) => {
        void disposeUploadTarget(late);
      },
    });
    try {
      const frame = await awaitUploadWithAbort(handle.ownerFrame(), signal);
      if (frame === null) throw new Error('upload: could not identify the frame containing the clicked ref');
      const document = await awaitUploadWithAbort(frameDocument(frame, deadline.remaining()), signal);
      if (document === undefined) throw new Error('upload: could not identify the document containing the clicked ref');
      const current = await raceDeadline(
        handle.evaluate((element) => element.isConnected && element.ownerDocument === globalThis.document),
        deadline,
        { signal },
      );
      if (!current) throw new StaleRefError(ref, undefined, 'document-replaced');
      return { ref, resolved, frame, documentId: document.id };
    } finally {
      await disposeUploadTarget(handle);
    }
  } catch (err) {
    throw interactionError(err, ref, signal, deadline.timeoutMs);
  }
}

// Invocation order must survive asynchronous page lookup and completed uploads.
// The public arm counters remain Page-local; this sequence only orders admission.
let nextUploadRequestSequence = 0;
const lastUploadRequestByPage = new WeakMap<Page, number>();

export async function armFileUploadViaPlaywright(opts: FileChooserUploadOptions): Promise<{ done: Promise<void> }> {
  // Resolve only after the chooser listener is armed; callers trigger the chooser,
  // then await `done` for file-setting completion or failure.
  return armFileChooserUpload(opts);
}

/** Click a ref and complete its file chooser without a listener-registration race. */
export async function uploadViaPlaywright(
  opts: FileChooserUploadOptions & { ref: string; paths: string[] },
): Promise<void> {
  if (opts.paths.length === 0) throw new Error('paths are required');
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120000);
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timeout ${String(timeout)}ms exceeded while completing file upload`));
  }, timeout);
  try {
    const { done } = await armFileChooserUpload({ ...opts, signal }, requireRef(opts.ref));
    await done;
  } finally {
    clearTimeout(timer);
  }
}

async function armFileChooserUpload(
  opts: FileChooserUploadOptions,
  clickRef?: string,
): Promise<{ done: Promise<void> }> {
  opts.signal?.throwIfAborted();
  const requestSequence = ++nextUploadRequestSequence;
  const page = await awaitUploadWithAbort(
    getPageForTargetId({
      cdpUrl: opts.cdpUrl,
      targetId: opts.targetId,
      ssrfPolicy: opts.ssrfPolicy,
    }),
    opts.signal,
  );
  opts.signal?.throwIfAborted();
  if ((lastUploadRequestByPage.get(page) ?? 0) > requestSequence)
    throw new Error('File upload was superseded by another waiter');
  lastUploadRequestByPage.set(page, requestSequence);
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120000);
  const state = ensurePageState(page);

  state.armIdUpload = bumpUploadArmId(state);
  const armId = state.armIdUpload;

  return armPageUpload(
    page,
    { timeoutMs: timeout, signal: opts.signal, awaitStartedCompletion: clickRef !== undefined },
    async (lifetime, markArmed) => {
      const assertCurrent = () => {
        lifetime.assertCurrent();
        if (state.armIdUpload !== armId) throw new Error('File upload was superseded by another waiter');
      };
      const dismiss = async () => {
        assertCurrent();
        await lifetime.run(page.keyboard.press('Escape')).catch(() => {
          lifetime.assertCurrent();
          // Dismissal is best-effort, but aborts must still terminate the upload.
        });
      };
      let atomicTarget: AtomicUploadTarget | undefined;
      const armedFrames = new Set<Frame>();
      let armed: Awaited<ReturnType<typeof pageDocuments>> | undefined;
      const forgetFrame = (frame: Frame) => {
        armedFrames.delete(frame);
      };
      try {
        if (clickRef !== undefined)
          atomicTarget = await resolveAtomicUploadTarget(page, clickRef, lifetime.remainingMs(), lifetime.signal);
        assertCurrent();
        const fileChooserPromise = lifetime.run(
          page.waitForEvent('filechooser', {
            timeout: lifetime.remainingMs(),
            signal: lifetime.signal,
          }),
        );
        void fileChooserPromise.catch(() => undefined);
        if (atomicTarget === undefined) {
          for (const frame of page.frames()) armedFrames.add(frame);
          page.on('framenavigated', forgetFrame);
          armed = await lifetime.run(pageDocuments(page, Math.min(lifetime.remainingMs(), ARMED_DOCUMENTS_READ_MS)));
        }
        assertCurrent();
        markArmed();
        if (atomicTarget !== undefined) {
          await lifetime.run(
            clickViaPlaywright({
              ...opts,
              ref: atomicTarget.ref,
              resolvedPage: page,
              resolvedRef: atomicTarget.resolved,
              timeoutMs: lifetime.remainingMs(),
              signal: lifetime.signal,
            }),
          );
        }
        const fileChooser = await fileChooserPromise;
        assertCurrent();

        if (opts.paths === undefined || opts.paths.length === 0) {
          await dismiss();
          return;
        }

        const input = fileChooser.element();
        const owner = await lifetime.run(input.ownerFrame());
        assertCurrent();
        let answers = false;
        if (atomicTarget !== undefined) {
          const loaded =
            owner === atomicTarget.frame
              ? await lifetime.run(frameDocument(owner, lifetime.remainingMs())).catch((err: unknown) => {
                  lifetime.assertCurrent();
                  console.warn(
                    `[browserclaw] upload: could not read the chooser's document: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  return undefined;
                })
              : undefined;
          answers = loaded?.id === atomicTarget.documentId;
        } else if (owner !== null && armed !== undefined) {
          const admitted = armed;
          // A frame that has not navigated since arming may answer. Any other is judged by what the browser says is in it.
          const admits = async (frame: Frame): Promise<boolean> => {
            if (armedFrames.has(frame)) return true;
            const loaded = await lifetime.run(frameDocument(frame, lifetime.remainingMs())).catch((err: unknown) => {
              lifetime.assertCurrent();
              console.warn(
                `[browserclaw] armFileUpload: could not read the chooser's document: ${err instanceof Error ? err.message : String(err)}`,
              );
              return undefined;
            });
            return loaded !== undefined && (admitted.documents.has(loaded.id) || admitted.origins.has(loaded.origin));
          };
          answers = await admits(owner);
        }
        assertCurrent();
        if (!answers) {
          await dismiss();
          throw new Error(
            atomicTarget === undefined
              ? 'armFileUpload: the file chooser was opened by a document that was not in the page when the upload was armed. No file was sent.'
              : 'upload: the file chooser was opened by a different document than the clicked ref. No file was sent.',
          );
        }

        let resolvedFiles: Awaited<ReturnType<typeof resolveUploadFiles>>;
        try {
          resolvedFiles = await lifetime.wait(
            resolveUploadFiles({ ...opts, paths: opts.paths, signal: lifetime.signal }),
          );
        } catch (error) {
          assertCurrent();
          await dismiss();
          throw new Error(
            `armFileUpload: path validation failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        assertCurrent();

        await lifetime.run(
          assertInteractionNavigationCompletedSafely({
            ...opts,
            page,
            previousUrl: page.url(),
            action: async () => {
              assertCurrent();
              await fileChooser.setFiles(resolvedFiles, {
                timeout: lifetime.remainingMs(),
                signal: lifetime.signal,
              });
              assertCurrent();

              try {
                await input.evaluate((el: Element) => {
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                });
              } catch (e: unknown) {
                lifetime.assertCurrent();
                console.warn(
                  `[browserclaw] armFileUpload: dispatch events failed: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
            },
          }),
        );
      } finally {
        page.off('framenavigated', forgetFrame);
        if (state.armIdUpload === armId) state.armIdUpload = 0;
      }
    },
  );
}
