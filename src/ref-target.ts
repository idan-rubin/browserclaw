import type { ElementHandle, Locator } from 'playwright-core';

import type { PinnedRef, ResolvedRef } from './ref-resolver.js';

export type RefTarget = Locator | ElementHandle;

export async function withRefTarget<T>(
  resolved: ResolvedRef,
  run: (target: RefTarget, pinned?: PinnedRef) => Promise<T>,
): Promise<T> {
  if (!resolved.pin) return run(resolved.locator);
  const pinned = await resolved.pin();
  try {
    return await run(pinned.element, pinned);
  } catch (error) {
    await pinned.assertCurrent();
    throw error;
  } finally {
    await pinned.dispose();
  }
}

export function evaluateTarget<T>(
  target: RefTarget,
  fn: (element: Element, arg: unknown) => T,
  arg?: unknown,
  options?: { timeout: number; signal?: AbortSignal },
): Promise<T> {
  if ('asElement' in target) return target.evaluate(fn, arg);
  return target.evaluate(fn, arg, options);
}
