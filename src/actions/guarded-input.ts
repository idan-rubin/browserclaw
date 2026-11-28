import type { Page } from 'playwright-core';

import type { ActionReceipt, SsrfPolicy } from '../types.js';

import { recordActionReceipt } from './action-receipt.js';
import { assertInteractionNavigationCompletedSafely } from './navigation.js';

interface GuardedInputOptions {
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
  /** Action name for an input that can open a file chooser; watches for one while no upload is armed. */
  fileChooser?: string;
}

export async function runGuardedInput(
  page: Page,
  opts: GuardedInputOptions,
  action: () => Promise<void>,
): Promise<ActionReceipt> {
  opts.signal?.throwIfAborted();
  let onAbort = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const reason: unknown = opts.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('Input action aborted', { cause: reason }));
    };
  });
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const receipt = recordActionReceipt(page, { fileChooser: opts.fileChooser });
  try {
    // Mouse/keyboard dispatch cannot be undone; retain the request guard until native work settles.
    await assertInteractionNavigationCompletedSafely({
      ...opts,
      page,
      abortPromise: aborted,
      previousUrl: page.url(),
      action: async () => {
        opts.signal?.throwIfAborted();
        await action();
        opts.signal?.throwIfAborted();
      },
    });
    opts.signal?.throwIfAborted();
    return await receipt.finish();
  } finally {
    receipt.stop();
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
