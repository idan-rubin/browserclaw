import type { Frame, Page } from 'playwright-core';

import { networkActivityForState } from '../cdp-network-log.js';
import { TargetNotFoundError } from '../errors.js';
import { ensurePageState } from '../page-utils.js';
import { deadlineExceededError, isDeadlineExceededError, type ActionDeadline } from '../ref-resolver.js';

const PRESENCE_POLL_MS = 50;
const IDLE_WINDOW_MS = 500;
const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 250;

interface QuietWindow {
  quiet: boolean;
  readyState: string;
  visible: boolean;
  framesLoading: boolean;
}

// Adapted from ego lite (MIT): src/page-model.ts
// Playwright serializes this function; it must stay self-contained and leave nothing behind in the page.
function quietWindow(windowMs: number): Promise<QuietWindow> {
  return new Promise((resolve) => {
    let mutated = false;
    let done = false;
    const roots: Node[] = [document];
    const collect = (root: Document | ShadowRoot): void => {
      for (const element of Array.from(root.querySelectorAll('*')))
        if (element.shadowRoot) {
          roots.push(element.shadowRoot);
          collect(element.shadowRoot);
        }
    };
    collect(document);
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      observer.disconnect();
      let framesLoading = false;
      // contentDocument is null for cross-origin frames; the network log covers those.
      for (const frame of Array.from(document.querySelectorAll('iframe, frame'))) {
        const doc = (frame as HTMLIFrameElement).contentDocument;
        if (doc && doc.readyState !== 'complete') framesLoading = true;
      }
      resolve({
        quiet: !mutated,
        readyState: document.readyState,
        visible: document.visibilityState === 'visible',
        framesLoading,
      });
    };
    const observer = new MutationObserver(() => {
      mutated = true;
      finish();
    });
    for (const root of roots)
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    const timer = setTimeout(finish, windowMs);
  });
}

/** True for a selector that enters an iframe: the idle probe would watch the wrong document. */
export function selectorEntersFrame(selector: string): boolean {
  return selector.includes('internal:control=enter-frame');
}

export interface TargetPresenceOptions {
  page: Page;
  /** Number of elements the target matches now. */
  count: () => Promise<number>;
  /** Frames whose DOM must be quiet. Default: the main frame. */
  frames?: Frame[];
  deadline: ActionDeadline;
  /** The target, rendered with renderTarget(). */
  target: string;
  signal?: AbortSignal;
}

/** Throws TargetNotFoundError after 500 ms of no match while DOM and network are idle. */
export async function pollTargetPresence(opts: TargetPresenceOptions): Promise<void> {
  const { page, deadline } = opts;
  const startedAt = Date.now();
  let warned = false;
  const counted = async (): Promise<number | 'failed'> => {
    opts.signal?.throwIfAborted();
    if (deadline.expired()) throw deadlineExceededError(deadline);
    const outcome = await deadline.race((async () => await opts.count())().catch(() => 'failed' as const));
    opts.signal?.throwIfAborted();
    if (outcome.timedOut) throw deadlineExceededError(deadline);
    return outcome.value;
  };
  const first = await counted();
  if (first === 'failed' || first > 0) return;
  const frames = opts.frames ?? [page.mainFrame()];
  const state = ensurePageState(page);
  const startProbe = (): { startedAt: number; result: Promise<QuietWindow | undefined>; settled: boolean } => {
    const probe = {
      startedAt: Date.now(),
      settled: false,
      result: Promise.all(frames.map((frame) => frame.evaluate(quietWindow, IDLE_WINDOW_MS))).then(
        (windows) => ({
          quiet: windows.every((window) => window.quiet),
          readyState: windows.every((window) => window.readyState === 'complete') ? 'complete' : 'loading',
          visible: windows.every((window) => window.visible),
          framesLoading: windows.some((window) => window.framesLoading),
        }),
        // Attached at creation: an exit path that never awaits this probe must not leave a rejection behind.
        (error: unknown) => {
          if (!warned) {
            warned = true;
            console.warn(
              `[browserclaw] could not check whether the page is idle: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          return undefined;
        },
      ),
    };
    void probe.result.then(() => {
      probe.settled = true;
    });
    return probe;
  };
  let probe = startProbe();
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      probe.result,
      new Promise((resolve) => {
        timer = setTimeout(resolve, PRESENCE_POLL_MS);
      }),
    ]);
    clearTimeout(timer);
    const matches = await counted();
    if (matches === 'failed' || matches > 0) return;
    if (!probe.settled) continue;
    const window = await probe.result;
    const network = networkActivityForState(state);
    const now = Date.now();
    if (
      window?.quiet === true &&
      window.readyState === 'complete' &&
      window.visible &&
      !window.framesLoading &&
      network?.inflight === 0 &&
      now - network.lastActivityAt >= IDLE_WINDOW_MS &&
      now - startedAt >= IDLE_WINDOW_MS
    )
      throw new TargetNotFoundError({
        target: opts.target,
        idleMs: now - Math.max(probe.startedAt, network.lastActivityAt),
      });
    probe = startProbe();
  }
}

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
