import { deadlineExceededError, isDeadlineExceededError, type ActionDeadline } from '../ref-resolver.js';

const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 250;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll `probe` until it returns a value or the deadline passes. The one presence loop for
 * refs, strict text/role targets and locator hints; at the deadline it throws today's timeout wording.
 */
export async function waitForTargetPresence<T>(
  probe: () => Promise<T | undefined>,
  opts: { deadline: ActionDeadline; signal?: AbortSignal; onDeadline?: () => Error },
): Promise<T> {
  let interval = FIRST_POLL_MS;
  for (;;) {
    opts.signal?.throwIfAborted();
    let found: T | undefined;
    try {
      found = await probe();
    } catch (error) {
      if (isDeadlineExceededError(error) && opts.onDeadline) throw opts.onDeadline();
      throw error;
    }
    if (found !== undefined) return found;
    const left = opts.deadline.at - Date.now();
    if (left <= 0) throw opts.onDeadline?.() ?? deadlineExceededError(opts.deadline);
    await pause(Math.min(interval, left), opts.signal);
    interval = Math.min(MAX_POLL_MS, interval + 50);
  }
}
