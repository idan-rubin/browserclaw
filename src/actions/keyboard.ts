import { getPageForTargetId, ensurePageState } from '../connection.js';
import { resolveBoundedDelayMs } from '../ref-resolver.js';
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

/** Paste text into the currently focused editable control. */
export async function insertTextViaPlaywright(
  opts: KeyboardOptions & {
    text: string;
  },
): Promise<ActionReceipt> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  return await runGuardedInput(page, opts, () => page.keyboard.insertText(opts.text));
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
  return await runGuardedInput(page, { ...opts, fileChooser: opts.direction === 'down' ? 'keyDown' : 'keyUp' }, () =>
    opts.direction === 'down' ? page.keyboard.down(key) : page.keyboard.up(key),
  );
}
