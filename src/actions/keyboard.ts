import type { Page } from 'playwright-core';

import { getPageForTargetId, ensurePageState } from '../connection.js';
import { resolveBoundedDelayMs } from '../ref-resolver.js';
import { withPageFieldSensitivity } from '../snapshot/sensitivity-guard.js';
import type { ActionReceipt, SsrfPolicy } from '../types.js';

import { runGuardedInput } from './guarded-input.js';

interface KeyboardOptions {
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}

const MAX_PRESS_DELAY_MS = 5000;

function requireKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) throw new Error('key is required');
  return trimmed;
}

const NON_TEXT_KEYS = new Set([
  'Alt',
  'Control',
  'ControlOrMeta',
  'Meta',
  'Shift',
  'Escape',
  'Tab',
  'Enter',
  'Backspace',
  'Delete',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'Home',
  'End',
  'PageDown',
  'PageUp',
]);

async function prepareKeyboardEntry(page: Page, signal?: AbortSignal, key?: string): Promise<void> {
  if (key !== undefined && NON_TEXT_KEYS.has(key)) return;
  // Any frame can hold focus. Finish recording field identities before input handlers run.
  await withPageFieldSensitivity(page, 5000, () => Promise.resolve(), { kind: 'keyboard' });
  signal?.throwIfAborted();
}

/** Paste text into the currently focused editable control. */
export async function insertTextViaPlaywright(
  opts: KeyboardOptions & {
    text: string;
  },
): Promise<ActionReceipt> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  return await runGuardedInput(page, opts, async () => {
    await prepareKeyboardEntry(page, opts.signal);
    await page.keyboard.insertText(opts.text);
  });
}

export async function pressKeyViaPlaywright(
  opts: KeyboardOptions & {
    key: string;
    delayMs?: number;
  },
): Promise<ActionReceipt> {
  opts.signal?.throwIfAborted();
  const key = requireKey(opts.key);
  const delay = resolveBoundedDelayMs(opts.delayMs, 'press delayMs', MAX_PRESS_DELAY_MS);
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  return await runGuardedInput(page, { ...opts, fileChooser: 'press' }, async () => {
    await prepareKeyboardEntry(page, opts.signal, key);
    await page.keyboard.press(key, { delay });
  });
}

/** Hold a key down, or release one held with keyDown. Held state lives in Playwright's per-page keyboard. */
export async function keyTransitionViaPlaywright(
  opts: KeyboardOptions & {
    key: string;
    direction: 'down' | 'up';
  },
): Promise<ActionReceipt> {
  opts.signal?.throwIfAborted();
  const key = requireKey(opts.key);
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  return await runGuardedInput(
    page,
    { ...opts, fileChooser: opts.direction === 'down' ? 'keyDown' : 'keyUp' },
    async () => {
      if (opts.direction === 'up') {
        await page.keyboard.up(key);
        return;
      }
      await prepareKeyboardEntry(page, opts.signal, key);
      await page.keyboard.down(key);
    },
  );
}
