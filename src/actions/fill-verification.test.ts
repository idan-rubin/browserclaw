import type { Locator, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { FieldValueRejectedError } from '../errors.js';
import { createActionDeadline } from '../ref-resolver.js';

import { classifyFillOutcome, fillAndVerify, type FieldState } from './fill-verification.js';

const input = (value = '', maxLength = -1, type = 'text'): FieldState => ({ kind: 'input', type, value, maxLength });

describe('classifyFillOutcome', () => {
  it.each([
    [input(), 'abc', 'abc', 'exact'],
    [input(), '(555) 123-4567', '5551234567', 'formatted'],
    [input('', -1, 'number'), '1.50', '1.5', 'formatted'],
    [input('125', -1, 'number'), '1.25', '125', 'unchanged'],
    [input('', -1, 'number'), '-4', '4', 'mismatched'],
    [input(), 'Jane', 'JANE', 'formatted'],
    [input('', 5), 'abcdefgh', 'abcde', 'truncated'],
    [input(), 'abc', '', 'empty'],
    [input('old'), 'abc', 'old', 'unchanged'],
    [input('old'), 'abc', 'oldabc', 'appended'],
    [input('old'), '', 'old', 'unchanged'],
    [input(), 'abc', 'abc-suggested', 'changed'],
    [{ kind: 'contenteditable', type: '', value: '', maxLength: -1 } as FieldState, 'line', 'line\n', 'exact'],
  ])('%j filled with %j showing %j is %s', (before, text, actual, outcome) => {
    expect(classifyFillOutcome(before, text, actual)).toBe(outcome);
  });
});

function field(readings: string[], before: Partial<FieldState> = {}, focus: boolean[] = []) {
  let reads = 0;
  let focusChecks = 0;
  const evaluate = vi.fn((fn: unknown) => {
    if (String(fn).includes('activeElement')) return Promise.resolve(focus[focusChecks++] ?? true);
    if (reads === 0) {
      reads++;
      return Promise.resolve({ ...input(), ...before });
    }
    const value = readings[Math.min(reads - 1, readings.length - 1)];
    reads++;
    return Promise.resolve({ ...input(), ...before, value });
  });
  const fill = vi.fn(() => Promise.resolve());
  const locator = {
    evaluate,
    fill,
    click: vi.fn(() => Promise.resolve()),
  } as unknown as Locator;
  const keyboard = {
    press: vi.fn<(key: string) => Promise<void>>(() => Promise.resolve()),
    type: vi.fn<(text: string) => Promise<void>>(() => Promise.resolve()),
  };
  const page = { keyboard } as unknown as Page;
  return { locator, page, keyboard, evaluate, fill };
}

describe('fillAndVerify', () => {
  it('accepts a value the page reformats', async () => {
    const { locator, page, keyboard } = field(['555-123-4567']);
    await fillAndVerify({ page, locator, text: '5551234567', label: 'e1', deadline: createActionDeadline(5000) });
    expect(keyboard.type).not.toHaveBeenCalled();
  });

  it('rejects when the key press retry runs out of time', async () => {
    const { locator, page, keyboard } = field(['']);
    keyboard.type.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    const error: unknown = await fillAndVerify({
      page,
      locator,
      text: 'abc',
      label: 'e1',
      deadline: createActionDeadline(1000),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FieldValueRejectedError);
    expect((error as Error).message).toContain('ran out of time');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('stops reading the field when the caller aborts', async () => {
    const { locator, page, evaluate, fill } = field(['abc']);
    const controller = new AbortController();
    evaluate.mockImplementation(
      ((_fn: unknown, _arg: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted read'));
          });
        })) as never,
    );
    const result = fillAndVerify({
      page,
      locator,
      text: 'abc',
      label: 'e1',
      deadline: createActionDeadline(5000),
      signal: controller.signal,
    });
    controller.abort(new Error('caller stopped'));
    await expect(result).rejects.toThrow('caller stopped');
    expect(fill).not.toHaveBeenCalled();
  });

  it('reports maxlength truncation at once, with lengths only', async () => {
    const { locator, page, keyboard } = field(['abcde'], { maxLength: 5 });
    const error: unknown = await fillAndVerify({
      page,
      locator,
      text: 'abcdefgh',
      label: 'e1',
      deadline: createActionDeadline(5000),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FieldValueRejectedError);
    expect(error).toMatchObject({ outcome: 'truncated', attempts: 1, target: 'e1' });
    expect((error as Error).message).toBe(
      'Field "e1" kept only the first 5 of 8 characters (maxlength 5). Shorten the text or use a field that accepts all of it.',
    );
    expect(keyboard.type).not.toHaveBeenCalled();
  });

  it('retries a cleared field with key presses, then rejects it without echoing the text', async () => {
    const { locator, page, keyboard } = field(['']);
    const error: unknown = await fillAndVerify({
      page,
      locator,
      text: 'hunter2',
      label: 'e2',
      deadline: createActionDeadline(5000),
    }).catch((caught: unknown) => caught);
    expect(keyboard.type.mock.calls.map(([typed]) => typed).join('')).toBe('hunter2');
    expect(error).toMatchObject({ name: 'FieldValueRejectedError', outcome: 'empty', attempts: 2 });
    expect((error as Error).message).toContain('expected 7 characters');
    expect((error as Error).message).not.toContain('hunter2');
  });

  it('does not retry text with a line break, so no Enter is pressed', async () => {
    const { locator, page, keyboard } = field(['']);
    const error: unknown = await fillAndVerify({
      page,
      locator,
      text: 'line one\nline two',
      label: 'e2',
      deadline: createActionDeadline(5000),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'FieldValueRejectedError', outcome: 'empty', attempts: 1 });
    expect((error as Error).message).toContain('the text has a line break');
    expect(keyboard.press).not.toHaveBeenCalled();
    expect(keyboard.type).not.toHaveBeenCalled();
  });

  it('stops the key-press retry as soon as focus leaves the field', async () => {
    const { locator, page, keyboard } = field([''], {}, [true, true, false]);
    const error: unknown = await fillAndVerify({
      page,
      locator,
      text: 'hunter2',
      label: 'e2',
      deadline: createActionDeadline(5000),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'FieldValueRejectedError', outcome: 'empty', attempts: 1 });
    expect((error as Error).message).toContain('focus left the field');
    expect(keyboard.type.mock.calls).toEqual([['h']]);
  });

  it('accepts the key-press retry when it works', async () => {
    const { locator, page } = field(['', '', 'hunter2']);
    await fillAndVerify({ page, locator, text: 'hunter2', label: 'e2', deadline: createActionDeadline(5000) });
  });

  it('skips verification for inputs the browser normalizes', async () => {
    const { locator, page, evaluate } = field(['2026-01-01'], { type: 'date' });
    await fillAndVerify({ page, locator, text: '01/01/2026', label: 'e3', deadline: createActionDeadline(5000) });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});
