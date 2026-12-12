import { setTimeout as delay } from 'node:timers/promises';

import type { Frame, JSHandle } from 'playwright-core';

import { pendingRequestsForState } from '../cdp-network-log.js';
import { getPageForTargetId, ensurePageState, normalizeTimeoutMs, resolveBoundedDelayMs } from '../connection.js';
import { LoadStateTimeoutError } from '../errors.js';
import { filterObservations, type ObservationPolicy } from '../observation-policy.js';
import { describeUrlForError } from '../security.js';
import type { PageState, SsrfPolicy, WaitOptions } from '../types.js';

import { assertInteractionNavigationCompletedSafely } from './navigation.js';
import { waitUrlMatcher } from './wait-url.js';

const MAX_WAIT_TIME_MS = 30000;
const MAX_REPORTED_PENDING_REQUESTS = 20;
const READY_STATE_READ_MS = 1000;
const SELECTOR_STATES = new Set(['attached', 'detached', 'visible', 'hidden']);

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || /Timeout \d+ms exceeded/.test(error.message));
}

function describeUrlMatcher(url: NonNullable<WaitOptions['url']>): string {
  if (typeof url === 'string') return JSON.stringify(url);
  if (url instanceof RegExp) return String(url);
  return 'the url predicate';
}

function urlWaitTimeoutError(
  url: NonNullable<WaitOptions['url']>,
  currentUrl: string,
  timeoutMs: number,
  cause: unknown,
): Error {
  const hint =
    typeof url === 'string' && !url.includes('*') && !/^[a-z][a-z0-9+.-]*:/i.test(url)
      ? ` A string must match the whole URL: use '**/${url.replace(/^\/+/, '')}' or a RegExp to match part of it.`
      : '';
  return new Error(
    `waitFor url ${describeUrlMatcher(url)} timed out after ${String(timeoutMs)}ms; the page is at ${describeUrlForError(currentUrl)}.${hint}`,
    { cause },
  );
}

// Adapted from ego lite (MIT): src/driver/page-waits.ts
async function loadStateTimeoutError(
  opts: ObservationPolicy,
  state: PageState,
  loadState: NonNullable<WaitOptions['loadState']>,
  readyState: string,
  timeoutMs: number,
  cause: unknown,
): Promise<LoadStateTimeoutError> {
  const now = Date.now();
  const pendingRequests = (
    await filterObservations(pendingRequestsForState(state).slice(0, MAX_REPORTED_PENDING_REQUESTS), opts)
  ).map(({ method, url, resourceType, startedAt }) => ({ method, url, resourceType, ageMs: now - startedAt }));
  const listed = pendingRequests
    .slice(0, 5)
    .map(
      (request) =>
        `${request.method} ${describeUrlForError(request.url)} (${request.resourceType}, ${String(request.ageMs)}ms)`,
    );
  const more =
    pendingRequests.length > listed.length ? `, and ${String(pendingRequests.length - listed.length)} more` : '';
  const inFlight =
    pendingRequests.length > 0 ? ` Still in flight: ${listed.join('; ')}${more}.` : ' No tracked request is in flight.';
  const next =
    loadState === 'networkidle'
      ? ' Pages that poll or stream never reach networkidle: wait for a selector or text instead.'
      : ' Wait for a selector or text the page shows when it is ready instead.';
  return new LoadStateTimeoutError({
    loadState,
    timeoutMs,
    pendingRequests,
    readyState,
    message: `waitFor loadState "${loadState}" timed out after ${String(timeoutMs)}ms (document.readyState: ${readyState}).${inFlight}${next}`,
    cause,
  });
}

function waitPredicateSource(fn: WaitOptions['fn']): string {
  const source = typeof fn === 'function' ? fn.toString() : (fn?.trim() ?? '');
  if (!source) return '';
  try {
    // Like Playwright, accept method shorthand as well as function/arrow source.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function(`return (${source});`);
    if (typeof fn === 'function' || /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(source)) {
      return source;
    }
    return `(arg) => {
      const value = (${source});
      return typeof value === 'function' ? value(arg) : value;
    }`;
  } catch {
    if (typeof fn === 'string') return `async (arg) => {\n${source}\n}`;
    return source.startsWith('async ') ? `async function ${source.slice(6)}` : `function ${source}`;
  }
}

function createWaitPredicate(source: string): (state: { document: Document; arg: unknown }) => boolean {
  // The generated function is serialized by Playwright, never run in Node.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(
    'state',
    `
    if (state.document !== globalThis.document) throw new Error('Wait predicate document changed');
    state.predicate ??= (${source});
    if (state.settled) {
      const settled = state.settled;
      delete state.settled;
      if (settled.kind === 'error') throw settled.error;
      if (settled.value) return true;
    }
    if (state.pending) return false;
    const predicate = state.predicate;
    const value = predicate(state.arg);
    if (!value || typeof value.then !== 'function') return !!value;
    state.pending = true;
    Promise.resolve(value).then(
      value => { state.settled = { kind: 'value', value }; delete state.pending; },
      error => { state.settled = { kind: 'error', error }; delete state.pending; }
    );
    return false;
  `,
  ) as (state: { document: Document; arg: unknown }) => boolean;
}

export async function waitForViaPlaywright(
  opts: WaitOptions & {
    cdpUrl: string;
    targetId?: string;
    ssrfPolicy?: SsrfPolicy;
  },
): Promise<void> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  opts.signal?.throwIfAborted();
  const state = ensurePageState(page);
  if (opts.state !== undefined) {
    if (!SELECTOR_STATES.has(opts.state))
      throw new Error(`waitFor state must be 'attached', 'detached', 'visible' or 'hidden'`);
    if (opts.selector === undefined || opts.selector.trim() === '') throw new Error('waitFor state requires selector');
  }
  const totalTimeout = normalizeTimeoutMs(opts.timeoutMs, 20000);
  const deadline = Date.now() + totalTimeout;

  const remaining = () => Math.max(500, deadline - Date.now());
  const step = async (action: () => Promise<unknown>) => {
    opts.signal?.throwIfAborted();
    try {
      await action();
    } catch (error) {
      opts.signal?.throwIfAborted();
      throw error;
    }
    opts.signal?.throwIfAborted();
  };
  const waitForResult = (action: () => Promise<JSHandle>) =>
    step(async () => {
      const handle = await action();
      await handle.dispose();
    });
  const waitOptions = () => ({ timeout: remaining(), signal: opts.signal });
  const source = waitPredicateSource(opts.fn);
  const predicate = source !== '' ? createWaitPredicate(source) : undefined;

  const runWaitSequence = async () => {
    if (typeof opts.timeMs === 'number' && Number.isFinite(opts.timeMs)) {
      await step(() =>
        delay(resolveBoundedDelayMs(opts.timeMs, 'wait timeMs', MAX_WAIT_TIME_MS), undefined, {
          signal: opts.signal,
        }),
      );
    }
    if (opts.text !== undefined && opts.text !== '') {
      const text = opts.text;
      await waitForResult(() =>
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- document.body is null before DOM ready
        page.waitForFunction((text) => (document.body?.innerText ?? '').includes(text), text, waitOptions()),
      );
    }
    if (opts.textGone !== undefined && opts.textGone !== '') {
      const textGone = opts.textGone;
      await waitForResult(() =>
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- document.body is null before DOM ready
        page.waitForFunction((text) => !(document.body?.innerText ?? '').includes(text), textGone, waitOptions()),
      );
    }
    if (opts.selector !== undefined && opts.selector !== '') {
      const selector = opts.selector.trim();
      if (selector !== '')
        await step(() =>
          page
            .locator(selector)
            .first()
            .waitFor({ state: opts.state ?? 'visible', ...waitOptions() }),
        );
    }
    const url = typeof opts.url === 'string' ? opts.url.trim() : opts.url;
    if (url !== undefined && url !== '') {
      const matcher = typeof url === 'string' ? waitUrlMatcher(url) : url;
      await step(async () => {
        try {
          await page.waitForURL(matcher, waitOptions());
        } catch (error) {
          if (!isTimeoutError(error) || opts.signal?.aborted === true) throw error;
          throw urlWaitTimeoutError(url, page.url(), totalTimeout, error);
        }
      });
    }
    if (opts.loadState !== undefined) {
      const loadState = opts.loadState;
      await step(async () => {
        try {
          await page.waitForLoadState(loadState, waitOptions());
        } catch (error) {
          if (!isTimeoutError(error) || opts.signal?.aborted === true) throw error;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const readyState = await Promise.race([
            page
              .evaluate(() => document.readyState)
              .catch((readError: unknown) => {
                console.warn(
                  `[browserclaw] could not read document.readyState: ${readError instanceof Error ? readError.message : String(readError)}`,
                );
                return 'unknown';
              }),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => {
                resolve('unknown');
              }, READY_STATE_READ_MS);
            }),
          ]);
          clearTimeout(timer);
          throw await loadStateTimeoutError(opts, state, loadState, readyState, totalTimeout, error);
        }
      });
    }
    if (predicate) {
      opts.signal?.throwIfAborted();
      const documentController = new AbortController();
      const signal = opts.signal
        ? AbortSignal.any([opts.signal, documentController.signal])
        : documentController.signal;
      try {
        const documentHandle = await page.evaluateHandle(() => globalThis.document);
        const onNavigated = (frame: Frame) => {
          if (frame !== page.mainFrame()) return;
          // Hash/history changes keep the document; a replaced context invalidates its handle.
          void documentHandle
            .evaluate((document) => document === globalThis.document)
            .then(
              (sameDocument) => {
                if (!sameDocument) documentController.abort(new Error('Wait predicate document changed'));
              },
              () => {
                documentController.abort(new Error('Wait predicate document changed'));
              },
            );
        };
        page.on('framenavigated', onNavigated);
        try {
          signal.throwIfAborted();
          await waitForResult(() =>
            page.waitForFunction(
              predicate,
              {
                document: documentHandle,
                arg: opts.arg,
              },
              { ...waitOptions(), signal },
            ),
          );
          signal.throwIfAborted();
        } finally {
          page.off('framenavigated', onNavigated);
          await documentHandle.dispose();
        }
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    }
  };
  if (predicate) {
    await assertInteractionNavigationCompletedSafely({
      ...opts,
      page,
      previousUrl: page.url(),
      action: runWaitSequence,
    });
  } else {
    await runWaitSequence();
  }
}
