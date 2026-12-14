import type { Frame, Page } from 'playwright-core';

import { FieldValueRejectedError, type FieldValueOutcome } from '../errors.js';
import { isDeadlineExceededError, raceDeadline, type ActionDeadline } from '../ref-resolver.js';
import { evaluateTarget, type RefTarget } from '../ref-target.js';
import { isSensitiveFieldDescriptor } from '../snapshot/field-descriptor.js';
import { rememberPasswordFields } from '../snapshot/sensitivity-guard.js';

const VERIFY_READS = 5;
const VERIFY_INTERVAL_MS = 50;
// Playwright sets these directly, and their value is normalized by the browser.
const UNVERIFIED_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);

export interface FieldState {
  kind: 'input' | 'textarea' | 'contenteditable' | 'other';
  type: string;
  autocomplete?: string | null;
  value: string;
  /** -1 when the field has no maxlength. */
  maxLength: number;
}

export type FillOutcome = 'exact' | 'formatted' | 'changed' | FieldValueOutcome;

function normalize(text: string, kind: FieldState['kind']): string {
  const value = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ');
  return kind === 'contenteditable' && value.endsWith('\n') ? value.slice(0, -1) : value;
}

// Adapted from ego lite (MIT): src/driver/page-actions.ts
/** Classify the value a field shows after filling. */
export function classifyFillOutcome(before: FieldState, expectedText: string, actualText: string): FillOutcome {
  const expected = normalize(expectedText, before.kind);
  const actual = normalize(actualText, before.kind);
  const previous = normalize(before.value, before.kind);
  if (actual === expected) return 'exact';
  if (expected === '') return 'unchanged';
  if (before.maxLength > 0 && expected.length > before.maxLength && actual === expected.slice(0, before.maxLength))
    return 'truncated';
  if (before.type === 'number') {
    if (actual === '') return 'empty';
    if (Number.isFinite(Number(expected)) && Number(actual) === Number(expected)) return 'formatted';
    return actual === previous ? 'unchanged' : 'mismatched';
  }
  if (actual !== '' && actual.toLowerCase() === expected.toLowerCase()) return 'formatted';
  if (/^[\d\s()+\-./,]+$/.test(expected) && /\d/.test(expected)) {
    const digits = (text: string): string => text.replace(/\D/g, '');
    if (digits(actual) === digits(expected)) return 'formatted';
  }
  if (actual === '') return 'empty';
  if (previous !== '' && actual === previous + expected) return 'appended';
  if (previous !== '' && actual === previous) return 'unchanged';
  return 'changed';
}

function isRejected(outcome: FillOutcome): outcome is FieldValueOutcome {
  return (
    outcome === 'empty' ||
    outcome === 'unchanged' ||
    outcome === 'appended' ||
    outcome === 'truncated' ||
    outcome === 'mismatched'
  );
}

/**
 * Read a field's kind, type, value and maxlength. Undefined when the read fails or hits the deadline.
 */
async function readFieldState(
  locator: RefTarget,
  deadline: ActionDeadline,
  label: string,
  signal?: AbortSignal,
): Promise<FieldState | undefined> {
  try {
    const outcome = await deadline.race(
      evaluateTarget(
        locator,
        (el: Element) => {
          const tag = el.tagName.toLowerCase();
          const autocomplete = el.getAttribute('autocomplete');
          if (tag === 'input' || tag === 'textarea') {
            const field = el as HTMLInputElement | HTMLTextAreaElement;
            const type = tag === 'input' ? (field as HTMLInputElement).type.toLowerCase() : '';
            return { kind: tag, type, autocomplete, value: field.value, maxLength: field.maxLength };
          }
          if ((el as HTMLElement).isContentEditable)
            return {
              kind: 'contenteditable',
              type: '',
              autocomplete,
              value: (el as HTMLElement).innerText,
              maxLength: -1,
            };
          return { kind: 'other', type: '', value: '', maxLength: -1 };
        },
        undefined,
        { timeout: deadline.remaining(), signal },
      ),
    );
    if (!outcome.timedOut) return outcome.value as FieldState;
    console.warn(`[browserclaw] could not verify field "${label}": the read did not answer before the action timeout`);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(
      `[browserclaw] could not verify field "${label}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return undefined;
}

async function framesHolding(
  page: Page,
  locator: RefTarget,
  deadline: ActionDeadline,
): Promise<Set<Frame> | undefined> {
  if (page.frames().length === 1) return undefined;
  try {
    const field = 'elementHandle' in locator ? await locator.elementHandle({ timeout: deadline.remaining() }) : locator;
    try {
      const frames = new Set<Frame>();
      for (let frame = await field.ownerFrame(); frame; frame = frame.parentFrame()) frames.add(frame);
      return frames.size > 0 ? frames : undefined;
    } finally {
      if (field !== locator) void field.dispose().catch(() => undefined);
    }
  } catch (error) {
    console.warn(
      `[browserclaw] could not tell the frame of a password field: ${error instanceof Error ? error.message.split('\n', 1)[0] : String(error)}`,
    );
    return undefined;
  }
}

/** Remember sensitive fields before input handlers can change their attributes. */
export async function readFieldBeforeEntry(
  page: Page,
  locator: RefTarget,
  deadline: ActionDeadline,
  label: string,
  signal?: AbortSignal,
): Promise<FieldState | undefined> {
  const state = await readFieldState(locator, deadline, label, signal);
  if (
    state?.type === 'password' ||
    (state?.autocomplete != null &&
      isSensitiveFieldDescriptor({ tagName: state.kind, autocomplete: state.autocomplete }))
  )
    await raceDeadline(
      framesHolding(page, locator, deadline).then((frames) =>
        rememberPasswordFields(page, deadline.remaining(), frames),
      ),
      deadline,
      { signal },
    );
  return state;
}

async function settledOutcome(
  locator: RefTarget,
  before: FieldState,
  text: string,
  deadline: ActionDeadline,
  label: string,
  signal?: AbortSignal,
): Promise<FillOutcome | undefined> {
  let previous: string | undefined;
  let outcome: FillOutcome | undefined;
  for (let read = 0; read < VERIFY_READS; read++) {
    const state = await readFieldState(locator, deadline, label, signal);
    if (state === undefined) return undefined;
    outcome = classifyFillOutcome(before, text, state.value);
    if (!isRejected(outcome) || outcome === 'truncated') return outcome;
    // Two equal readings mean the page is done reacting.
    const reading = `${outcome}\u0000${state.value}`;
    if (reading === previous) return outcome;
    previous = reading;
    if (read + 1 < VERIFY_READS) await new Promise((resolve) => setTimeout(resolve, VERIFY_INTERVAL_MS));
  }
  return outcome;
}

const AFTER_RETRY = 'after fill and after a retry with real key presses';

function rejectionMessage(
  label: string,
  outcome: FieldValueOutcome,
  text: string,
  maxLength: number,
  attempted: string = AFTER_RETRY,
): string {
  const expected = `expected ${String(text.length)} characters`;
  const next =
    'The page may need a different input (type(ref, text, { slowly: true }), or click the field first), or it rejects this value.';
  switch (outcome) {
    case 'truncated':
      return `Field "${label}" kept only the first ${String(maxLength)} of ${String(text.length)} characters (maxlength ${String(maxLength)}). Shorten the text or use a field that accepts all of it.`;
    case 'empty':
      return `Field "${label}" did not accept the text: it is still empty ${attempted} (${expected}). ${next}`;
    case 'unchanged':
      return `Field "${label}" did not accept the text: it still shows its previous value ${attempted} (${expected}). ${next}`;
    case 'mismatched':
      return `Field "${label}" contains a different numeric value ${attempted} (${expected}). ${next}`;
    case 'appended':
      return `Field "${label}" did not accept the text: the text was added after the existing value instead of replacing it, ${attempted} (${expected}). ${next}`;
  }
}

async function fieldHasFocus(locator: RefTarget, deadline: ActionDeadline, signal?: AbortSignal): Promise<boolean> {
  try {
    const focused = await raceDeadline(
      evaluateTarget(
        locator,
        (el: Element) => {
          let active = el.ownerDocument.activeElement;
          while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
          return active === el && el.ownerDocument.hasFocus();
        },
        undefined,
        { timeout: deadline.remaining(), signal },
      ),
      deadline,
      { signal },
    );
    signal?.throwIfAborted();
    return focused;
  } catch (error) {
    if (isDeadlineExceededError(error)) return false;
    throw error;
  }
}

export async function fillAndVerify(opts: {
  page: Page;
  locator: RefTarget;
  text: string;
  label: string;
  deadline: ActionDeadline;
  signal?: AbortSignal;
}): Promise<void> {
  const { page, locator, text, label, deadline, signal } = opts;
  const before = await readFieldBeforeEntry(page, locator, deadline, label, signal);
  await locator.fill(text, { timeout: deadline.remaining(), signal });
  if (before === undefined || before.kind === 'other' || UNVERIFIED_INPUT_TYPES.has(before.type)) return;
  const first = await settledOutcome(locator, before, text, deadline, label, signal);
  if (first === undefined || !isRejected(first)) return;
  const { maxLength } = before;
  const rejected = (outcome: FieldValueOutcome, attempts: number, attempted?: string): FieldValueRejectedError =>
    new FieldValueRejectedError({
      target: label,
      outcome,
      attempts,
      message: rejectionMessage(label, outcome, text, maxLength, attempted),
    });
  if (first === 'truncated') throw rejected(first, 1);
  // Typing a line break presses Enter, which can submit a form.
  if (/[\r\n]/.test(text))
    throw rejected(first, 1, 'after fill (not retried with key presses: the text has a line break)');
  const focusLost = 'after fill (the retry with key presses stopped because focus left the field)';
  const outOfTime = 'after fill (the retry with key presses ran out of time)';
  const withinBudget = async (input: Promise<void>): Promise<void> => {
    try {
      await raceDeadline(input, deadline, { signal });
    } catch (error) {
      throw isDeadlineExceededError(error) ? rejected(first, 1, outOfTime) : error;
    }
  };
  signal?.throwIfAborted();
  await locator.click({ timeout: deadline.remaining(), signal });
  signal?.throwIfAborted();
  if (!(await fieldHasFocus(locator, deadline, signal)))
    throw rejected(first, 1, deadline.expired() ? outOfTime : focusLost);
  await withinBudget(page.keyboard.press('ControlOrMeta+a'));
  if (text === '') await withinBudget(page.keyboard.press('Backspace'));
  else
    for (const char of text) {
      signal?.throwIfAborted();
      if (!(await fieldHasFocus(locator, deadline, signal)))
        throw rejected(first, 1, deadline.expired() ? outOfTime : focusLost);
      await withinBudget(page.keyboard.type(char));
    }
  const second = await settledOutcome(locator, before, text, deadline, label, signal);
  if (second === undefined && deadline.expired()) throw rejected(first, 1, outOfTime);
  if (second === undefined || !isRejected(second)) return;
  throw rejected(second, 2);
}
