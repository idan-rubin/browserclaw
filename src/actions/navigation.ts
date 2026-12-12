import type { Browser, BrowserContext, Page, Frame } from 'playwright-core';

import { raceWithAbort } from '../abort.js';
import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import {
  BrowserTabNotFoundError,
  connectBrowser,
  getPageForTargetId,
  ensurePageState,
  observeContext,
  getStealthEnabledForCdpUrl,
  hasCachedPlaywrightBrowserConnection,
  evictStaleConnection,
  isRecoverablePlaywrightDisconnectError,
  pageTargetId,
  getAllPages,
  forceDisconnectPlaywrightConnection,
  resolvePageByTargetIdOrThrow,
  resolvePageByTargetIdForClose,
  withPageScopedCdpClient,
  isBlockedTarget,
  isBlankUrl,
  isBlockedPageRef,
  isBrowserInternalTargetUrl,
  quarantineBlockedTarget,
  assertSelectedPageAllowed,
  clearBlockedPageRef,
  clearBlockedTarget,
} from '../connection.js';
import { NavigationTimeoutError } from '../errors.js';
import { runPageEmulationTransition, setViewportSizeOnPage } from '../page-emulation.js';
import { pageTargetInfo } from '../page-target.js';
import {
  InvalidBrowserNavigationUrlError,
  assertBrowserNavigationAllowed,
  assertBrowserNavigationResultAllowed,
  assertBrowserNavigationRedirectChainAllowed,
  describeUrlForError,
  withBrowserNavigationPolicy,
} from '../security.js';
import type { BrowserTab, DownloadResult, SsrfPolicy } from '../types.js';

import {
  NAVIGATION_DOWNLOAD_GRACE_MS,
  NAVIGATION_DOWNLOAD_TIMEOUT_MESSAGE,
  armNavigationDownloadCapture,
  isDownloadStartingNavigationError,
} from './download.js';
import {
  installNavigationAuthorityFence,
  type FencedDocumentControls,
  type FencedDocumentHandler,
  type NavigationAuthorityRelease,
} from './navigation-fence.js';

/** Navigation-policy proxy-mode addendum for a cdpUrl whose Chrome is proxy-routed. */
function proxyModeOpts(cdpUrl: string): { browserProxyMode?: 'explicit-browser-proxy' } {
  return isCdpUrlProxyRouted(cdpUrl) ? { browserProxyMode: 'explicit-browser-proxy' } : {};
}

const recordingContexts = new Map<string, BrowserContext>();

export function clearRecordingContext(cdpUrl: string): void {
  recordingContexts.delete(cdpUrl);
}

async function createRecordingContext(
  browser: Browser,
  cdpUrl: string,
  recordVideo: { dir: string; size?: { width: number; height: number } },
  stealth?: boolean,
): Promise<BrowserContext> {
  const context = await browser.newContext({ recordVideo });
  await observeContext(context, { stealth: stealth ?? getStealthEnabledForCdpUrl(cdpUrl) });
  recordingContexts.set(cdpUrl, context);
  context.on('close', () => recordingContexts.delete(cdpUrl));
  return context;
}

function isRetryableNavigateError(err: unknown): boolean {
  const msg = typeof err === 'string' ? err.toLowerCase() : err instanceof Error ? err.message.toLowerCase() : '';
  return msg.includes('frame has been detached') || msg.includes('target page, context or browser has been closed');
}

function isPolicyDenyNavigationError(err: unknown): boolean {
  return err instanceof InvalidBrowserNavigationUrlError;
}

const sourcePreservedPolicyDenials = new WeakSet();

export function wasBrowserNavigationSourcePreservedAfterPolicyDenial(error: unknown): boolean {
  return typeof error === 'object' && error !== null && sourcePreservedPolicyDenials.has(error);
}

/** Guard selected-page document requests before an interaction can dispatch them. */
type NavigationPolicyDenialEvent =
  | { state: 'detected'; error: unknown }
  | { state: 'handled'; error: unknown; sourcePreserved: boolean };

interface PageNavigationRequestGuardOptions<T> {
  cdpUrl: string;
  page: Page;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
  /** `settle` waits for what the action triggered synchronously, at most INTERACTION_NAVIGATION_SETTLE_CAP_MS. */
  action: (baselineUrl: string, settle: () => Promise<void>) => Promise<T>;
  onPolicyCheckStarted?: (check: Promise<void>) => void;
  onPolicyDenied?: (event: NavigationPolicyDenialEvent) => void;
  /** Stop the tab's pending document on release when the action failed this way. */
  stopLoadingOnActionError?: (error: unknown) => boolean;
  /** Return the action's error without waiting for a held page to answer; cleanup finishes in the background. */
  releaseInBackgroundOnActionError?: (error: unknown) => boolean;
}

type GuardedActionOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export async function withPageNavigationRequestGuard<T>(opts: PageNavigationRequestGuardOptions<T>): Promise<T> {
  // Keep Browserclaw's secure default even when callers omit a policy.
  const ssrfPolicy = opts.ssrfPolicy ?? {};
  const navigationPolicy = withBrowserNavigationPolicy(ssrfPolicy, {
    ...proxyModeOpts(opts.cdpUrl),
    standingSsrfPolicy: ssrfPolicy,
  });
  const inFlight = new Set<Promise<void>>();
  const guardState = { hasError: false };
  let firstGuardError: unknown;
  let deniedDocumentCount = 0;
  let preservedDeniedDocumentCount = 0;
  let pendingDeniedDocumentCount = 0;
  let unpreservedDocumentCount = 0;
  let policyDeniedDetected = false;
  let lastNotifiedSourcePreserved: boolean | undefined;
  const recordGuardError = (err: unknown): void => {
    if (guardState.hasError) {
      if (!isPolicyDenyNavigationError(firstGuardError) && isPolicyDenyNavigationError(err)) firstGuardError = err;
      return;
    }
    guardState.hasError = true;
    firstGuardError = err;
  };
  const emitPolicyDenied = (event: NavigationPolicyDenialEvent): void => {
    try {
      opts.onPolicyDenied?.(event);
    } catch {
      /* observers cannot weaken the policy guard */
    }
  };
  const updateImmediateSourcePreservation = (): void => {
    if (typeof firstGuardError !== 'object' || firstGuardError === null) return;
    let sourcePreserved: boolean | undefined;
    if (unpreservedDocumentCount > 0) sourcePreserved = false;
    else if (
      isPolicyDenyNavigationError(firstGuardError) &&
      deniedDocumentCount > 0 &&
      pendingDeniedDocumentCount === 0 &&
      preservedDeniedDocumentCount === deniedDocumentCount
    )
      sourcePreserved = true;
    if (sourcePreserved === undefined) {
      sourcePreservedPolicyDenials.delete(firstGuardError);
      return;
    }
    if (sourcePreserved) sourcePreservedPolicyDenials.add(firstGuardError);
    else sourcePreservedPolicyDenials.delete(firstGuardError);
    if (policyDeniedDetected && sourcePreserved !== lastNotifiedSourcePreserved) {
      lastNotifiedSourcePreserved = sourcePreserved;
      emitPolicyDenied({ state: 'handled', error: firstGuardError, sourcePreserved });
    }
  };
  const notifyPolicyDeniedDetected = (): void => {
    if (policyDeniedDetected || !isPolicyDenyNavigationError(firstGuardError)) return;
    policyDeniedDetected = true;
    emitPolicyDenied({ state: 'detected', error: firstGuardError });
  };
  const stopGuardedDocument = async (controls: FencedDocumentControls, requestError: unknown): Promise<void> => {
    if (isPolicyDenyNavigationError(requestError)) {
      deniedDocumentCount++;
      pendingDeniedDocumentCount++;
      try {
        await controls.preserve();
        preservedDeniedDocumentCount++;
        pendingDeniedDocumentCount--;
        updateImmediateSourcePreservation();
        return;
      } catch {
        pendingDeniedDocumentCount--;
      }
    }
    unpreservedDocumentCount++;
    updateImmediateSourcePreservation();
    await controls.abort().catch(() => {
      /* already closed/handled */
    });
  };
  const handleDocument: FencedDocumentHandler = async (controls, request) => {
    const policyCheck = assertBrowserNavigationAllowed({ url: request.url(), ...navigationPolicy });
    try {
      opts.onPolicyCheckStarted?.(policyCheck);
    } catch {
      /* observers cannot weaken the policy guard */
    }
    try {
      await policyCheck;
    } catch (err) {
      recordGuardError(err);
      notifyPolicyDeniedDetected();
      await stopGuardedDocument(controls, err);
      return;
    }
    try {
      await controls.fallback();
    } catch (err) {
      recordGuardError(err);
      await stopGuardedDocument(controls, err);
    }
  };
  const handler: FencedDocumentHandler = (controls, request) => {
    const operation = handleDocument(controls, request).catch(async (err: unknown) => {
      recordGuardError(err);
      await stopGuardedDocument(controls, err);
    });
    inFlight.add(operation);
    void operation.finally(() => inFlight.delete(operation));
    return operation;
  };
  opts.signal?.throwIfAborted();
  let actionStarted = false;
  const run = async () => {
    let release: NavigationAuthorityRelease | undefined;
    let outcome: GuardedActionOutcome<T>;
    try {
      release = await installNavigationAuthorityFence(
        opts.page,
        navigationPolicy,
        (err) => {
          recordGuardError(err);
          notifyPolicyDeniedDetected();
          unpreservedDocumentCount++;
          updateImmediateSourcePreservation();
        },
        handler,
      );
      let baselineUrl = opts.page.url();
      await assertBrowserNavigationResultAllowed({ url: baselineUrl, ...navigationPolicy });
      const latestUrl = opts.page.url();
      if (latestUrl !== baselineUrl) {
        await assertBrowserNavigationResultAllowed({ url: latestUrl, ...navigationPolicy });
        baselineUrl = latestUrl;
      }
      opts.signal?.throwIfAborted();
      actionStarted = true;
      const installed = release;
      outcome = {
        ok: true,
        value: await opts.action(baselineUrl, () => installed.settle(INTERACTION_NAVIGATION_SETTLE_CAP_MS)),
      };
    } catch (err) {
      outcome = { ok: false, error: err };
      if (isPolicyDenyNavigationError(err)) {
        recordGuardError(err);
        notifyPolicyDeniedDetected();
        unpreservedDocumentCount++;
        updateImmediateSourcePreservation();
        if (!actionStarted) await quarantineBlockedTarget(opts);
      }
    }
    release?.stopAdmittingDocuments();
    while (inFlight.size > 0) await Promise.allSettled(inFlight);
    const stopLoading = guardState.hasError || (!outcome.ok && opts.stopLoadingOnActionError?.(outcome.error) === true);
    const cleanup = release?.({ stopLoading, handOffPendingDocuments: true });
    if (!outcome.ok && !guardState.hasError && opts.releaseInBackgroundOnActionError?.(outcome.error) === true) {
      void cleanup?.then((error) => {
        if (error !== undefined)
          console.warn(`[browserclaw] navigation authority cleanup failed: ${formatThrown(error)}`);
      });
      throw toNavigationError(outcome.error);
    }
    const cleanupError = await cleanup;
    if (guardState.hasError) {
      const sourcePreserved =
        isPolicyDenyNavigationError(firstGuardError) &&
        deniedDocumentCount > 0 &&
        preservedDeniedDocumentCount === deniedDocumentCount &&
        unpreservedDocumentCount === 0 &&
        !(!outcome.ok && isPolicyDenyNavigationError(outcome.error));
      if (typeof firstGuardError === 'object' && firstGuardError !== null) {
        if (sourcePreserved) sourcePreservedPolicyDenials.add(firstGuardError);
        else sourcePreservedPolicyDenials.delete(firstGuardError);
      }
      throw toNavigationError(firstGuardError);
    }
    if (!outcome.ok) {
      if (opts.signal?.aborted === true && outcome.error === opts.signal.reason) opts.signal.throwIfAborted();
      if (cleanupError !== undefined)
        console.warn(`[browserclaw] navigation authority cleanup also failed: ${formatThrown(cleanupError)}`);
      throw toNavigationError(outcome.error);
    }
    if (cleanupError !== undefined) throw toNavigationError(cleanupError);
    return outcome.value;
  };
  return await raceWithAbort(run(), opts.signal, () => !actionStarted && !isPolicyDenyNavigationError(firstGuardError));
}

async function closeBlockedNavigationTarget(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  await quarantineBlockedTarget(opts);
  await opts.page.close().catch((e: unknown) => {
    console.warn('[browserclaw] failed to close blocked page', e);
  });
}

export async function assertPageNavigationCompletedSafely(opts: {
  cdpUrl: string;
  page: Page;
  response: Awaited<ReturnType<Page['goto']>>;
  ssrfPolicy?: SsrfPolicy;
  targetId?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, proxyModeOpts(opts.cdpUrl));
  try {
    await assertBrowserNavigationRedirectChainAllowed({
      request: opts.response?.request(),
      ...navigationPolicy,
      signal: opts.signal,
    });
  } catch (err) {
    if (isPolicyDenyNavigationError(err))
      await quarantineBlockedTarget({
        cdpUrl: opts.cdpUrl,
        page: opts.page,
        targetId: opts.targetId,
        ssrfPolicy: opts.ssrfPolicy,
      });
    throw err;
  }
  await assertSelectedPageAllowed(opts);
}

// ── Interaction-time navigation guard ──────────────────────────────

const INTERACTION_NAVIGATION_SETTLE_CAP_MS = 250;

export function didCrossDocumentUrlChange(page: Page, previousUrl: string): boolean {
  const currentUrl = page.url();
  if (currentUrl === previousUrl) return false;
  try {
    const prev = new URL(previousUrl);
    const curr = new URL(currentUrl);
    if (prev.origin === curr.origin && prev.pathname === curr.pathname && prev.search === curr.search) return false;
  } catch {
    /* invalid URLs — treat as cross-document */
  }
  return true;
}

function isHashOnlyNavigation(currentUrl: string, previousUrl: string): boolean {
  if (currentUrl === previousUrl) return false;
  try {
    const prev = new URL(previousUrl);
    const curr = new URL(currentUrl);
    return prev.origin === curr.origin && prev.pathname === curr.pathname && prev.search === curr.search;
  } catch {
    return false;
  }
}

function isMainFrameNavigation(page: Page, frame: Frame): boolean {
  if (typeof page.mainFrame !== 'function') return true;
  return frame === page.mainFrame();
}

async function assertSubframeNavigationAllowed(
  cdpUrl: string,
  frameUrl: string,
  ssrfPolicy?: SsrfPolicy,
): Promise<void> {
  if (!ssrfPolicy) return;
  if (!frameUrl.startsWith('http://') && !frameUrl.startsWith('https://')) return;
  await assertBrowserNavigationResultAllowed({
    url: frameUrl,
    ...withBrowserNavigationPolicy(ssrfPolicy, proxyModeOpts(cdpUrl)),
  });
}

function snapshotNetworkFrameUrl(frame: Frame): string | null {
  try {
    const frameUrl = frame.url();
    return frameUrl.startsWith('http://') || frameUrl.startsWith('https://') ? frameUrl : null;
  } catch {
    return null;
  }
}

function formatThrown(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return 'unknown error';
}

function toNavigationError(value: unknown): Error {
  return value instanceof Error ? value : new Error(formatThrown(value));
}

async function observeInteractionNavigationCompletedSafely<T>(opts: {
  action: () => Promise<T>;
  settle: () => Promise<void>;
  cdpUrl: string;
  page: Page;
  previousUrl: string;
  ssrfPolicy?: SsrfPolicy;
  targetId?: string;
}): Promise<T> {
  const navPage = opts.page;
  const navState: { observed: boolean } = { observed: false };
  const subframeNavigationsDuringAction: string[] = [];
  const onFrameNavigated = (frame: Frame): void => {
    if (!isMainFrameNavigation(navPage, frame)) {
      const frameUrl = snapshotNetworkFrameUrl(frame);
      if (frameUrl !== null) subframeNavigationsDuringAction.push(frameUrl);
      return;
    }
    if (!isHashOnlyNavigation(opts.page.url(), opts.previousUrl)) navState.observed = true;
  };
  if (typeof navPage.on === 'function') navPage.on('framenavigated', onFrameNavigated);
  let result: T | undefined;
  let actionError: Error | undefined;
  try {
    try {
      result = await opts.action();
    } catch (err) {
      actionError = err instanceof Error ? err : new Error(formatThrown(err));
    }
    await opts.settle();
  } finally {
    if (typeof navPage.off === 'function') navPage.off('framenavigated', onFrameNavigated);
  }
  const navigationObserved = navState.observed || didCrossDocumentUrlChange(opts.page, opts.previousUrl);
  let subframeError: Error | undefined;
  try {
    for (const frameUrl of subframeNavigationsDuringAction) {
      await assertSubframeNavigationAllowed(opts.cdpUrl, frameUrl, opts.ssrfPolicy ?? {});
    }
  } catch (err) {
    subframeError = err instanceof Error ? err : new Error(formatThrown(err));
  }
  // `?? {}` enforces block-private even with no caller policy (secure by default).
  if (navigationObserved) {
    await assertPageNavigationCompletedSafely({
      cdpUrl: opts.cdpUrl,
      page: opts.page,
      response: null,
      ssrfPolicy: opts.ssrfPolicy ?? {},
      targetId: opts.targetId,
    });
  }
  // Precedence: SSRF block > action error. The security signal wins.
  if (subframeError !== undefined) throw subframeError;
  if (actionError !== undefined) throw actionError;
  return result as T;
}

export async function assertInteractionNavigationCompletedSafely<T>(opts: {
  action: () => Promise<T>;
  abortPromise?: Promise<never>;
  signal?: AbortSignal;
  cdpUrl: string;
  page: Page;
  previousUrl: string;
  ssrfPolicy?: SsrfPolicy;
  targetId?: string;
  stopLoadingOnActionError?: (error: unknown) => boolean;
  releaseInBackgroundOnActionError?: (error: unknown) => boolean;
}): Promise<T> {
  let observedPolicyError: unknown;
  let unsafeSourceQuarantine: Promise<void> | undefined;
  const quarantineUnsafeSource = (): Promise<void> => (unsafeSourceQuarantine ??= quarantineBlockedTarget(opts));
  const guardedAction = withPageNavigationRequestGuard({
    ...opts,
    onPolicyDenied: (event) => {
      observedPolicyError = event.error;
      if (event.state === 'handled' && !event.sourcePreserved) {
        void quarantineUnsafeSource().catch(() => {
          /* final guard reports the denial */
        });
      }
    },
    action: async (baselineUrl, settle) => {
      const progress = { started: false };
      try {
        return await observeInteractionNavigationCompletedSafely({
          ...opts,
          previousUrl: baselineUrl,
          settle,
          action: () => {
            progress.started = true;
            return opts.action();
          },
        });
      } finally {
        // Once input starts, retain late-denial enforcement even after caller cancellation.
        if (progress.started)
          await assertPageNavigationCompletedSafely({
            ...opts,
            response: null,
            ssrfPolicy: opts.ssrfPolicy ?? {},
            signal: undefined,
          });
      }
    },
  }).catch(async (err: unknown) => {
    if (isPolicyDenyNavigationError(err) && !wasBrowserNavigationSourcePreservedAfterPolicyDenial(err)) {
      await quarantineUnsafeSource();
    }
    throw err;
  });
  try {
    return await (opts.abortPromise ? Promise.race([guardedAction, opts.abortPromise]) : guardedAction);
  } catch (err) {
    // Pending checks stay owned by guardedAction; cancellation must not wait for DNS.
    // Denials already observed still outrank the caller's abort.
    if (observedPolicyError !== undefined) {
      await guardedAction;
      throw toNavigationError(observedPolicyError);
    }
    throw err;
  }
}

const PAGE_READ_MS = 1000;

function isPlaywrightTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

async function readFromPage<T>(page: Page, what: string, read: () => Promise<T>, unread: T): Promise<T> {
  if (page.isClosed()) return unread;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => await read())().catch((error: unknown) => {
        console.warn(`[browserclaw] could not read ${what}: ${error instanceof Error ? error.message : String(error)}`);
        return unread;
      }),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          resolve(unread);
        }, PAGE_READ_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readReadyState(page: Page): Promise<string> {
  return await readFromPage(
    page,
    'document.readyState',
    async () => await page.evaluate(() => document.readyState),
    'unknown',
  );
}

/** Playwright drops the frames of a page the browser restores, and the browser does not announce them again. */
async function hasUnseenFrames(page: Page): Promise<boolean> {
  if (page.mainFrame().childFrames().length > 0) return false;
  return await readFromPage(
    page,
    'the frames in the page',
    async () => (await page.locator('iframe, frame').count()) > 0,
    false,
  );
}

/** Track whether the main frame committed a new document while `run` was in progress. */
function watchMainFrameCommit(page: Page): { committed: () => boolean; stop: () => void } {
  let committed = false;
  const onNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) committed = true;
  };
  page.on('framenavigated', onNavigated);
  return {
    committed: () => committed,
    stop: () => {
      page.off('framenavigated', onNavigated);
    },
  };
}

// Adapted from ego lite (MIT): src/driver/page-waits.ts
async function navigationTimeoutError(opts: {
  page: Page;
  action: NavigationTimeoutError['action'];
  url?: string;
  committed: boolean;
  stopped: boolean;
  timeoutMs: number;
  waitUntil: 'commit' | 'load';
}): Promise<NavigationTimeoutError> {
  const currentUrl = opts.page.isClosed() ? '' : opts.page.url();
  const readyState = await readReadyState(opts.page);
  const subject = opts.url !== undefined ? `${opts.action} ${describeUrlForError(opts.url)}` : opts.action;
  const where = currentUrl !== '' ? describeUrlForError(currentUrl) : 'a closed tab';
  const message = opts.committed
    ? `${subject} timed out after ${String(opts.timeoutMs)}ms: the new page committed but did not finish loading (document.readyState: ${readyState}). The tab is on ${where}; take a snapshot to see what loaded, or waitFor({ selector }) for the part you need.`
    : `${subject} timed out after ${String(opts.timeoutMs)}ms before the page started loading${opts.stopped ? '; the navigation was stopped' : ''}. The tab is still on ${where}. The site may be slow or unreachable: retry with a larger timeoutMs, or check the URL.`;
  return new NavigationTimeoutError({
    action: opts.action,
    ...(opts.url !== undefined ? { url: describeUrlForError(opts.url) } : {}),
    committed: opts.committed,
    stopped: opts.stopped,
    currentUrl: currentUrl !== '' ? describeUrlForError(currentUrl) : '',
    readyState,
    timeoutMs: opts.timeoutMs,
    waitUntil: opts.waitUntil,
    message,
  });
}

async function gotoPageWithNavigationGuard(opts: {
  cdpUrl: string;
  page: Page;
  url: string;
  timeoutMs: number;
  ssrfPolicy?: SsrfPolicy;
  standingSsrfPolicy: SsrfPolicy;
  targetId?: string;
  action: 'goto' | 'open';
}): Promise<Awaited<ReturnType<Page['goto']>>> {
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    ...proxyModeOpts(opts.cdpUrl),
    standingSsrfPolicy: opts.standingSsrfPolicy,
  });
  const state: { blocked: unknown } = { blocked: undefined };
  const safeAbort = async (controls: FencedDocumentControls): Promise<void> => {
    try {
      await controls.abort();
    } catch (e) {
      console.warn('[browserclaw] document abort failed', e);
    }
  };
  const handler: FencedDocumentHandler = async (controls, request) => {
    if (state.blocked !== undefined) {
      await safeAbort(controls);
      return;
    }
    try {
      await assertBrowserNavigationAllowed({ url: request.url(), ...navigationPolicy });
    } catch (err) {
      if (isPolicyDenyNavigationError(err)) {
        if (request.isTopLevel()) {
          state.blocked = err;
        } else {
          console.warn(
            `[browserclaw] blocked subframe navigation to ${request.url()}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        await safeAbort(controls);
        return;
      }
      throw err;
    }
    await controls.continue();
  };
  let release: NavigationAuthorityRelease | undefined;
  let response: Awaited<ReturnType<Page['goto']>> = null;
  let navigationFailed = false;
  let navigationError: unknown;
  const commit = watchMainFrameCommit(opts.page);
  try {
    release = await installNavigationAuthorityFence(
      opts.page,
      navigationPolicy,
      (err) => {
        state.blocked ??= err;
      },
      handler,
    );
    response = await opts.page.goto(opts.url, { timeout: opts.timeoutMs, waitUntil: 'commit' });
  } catch (err) {
    navigationFailed = true;
    navigationError = err;
  } finally {
    commit.stop();
  }
  // Only a timeout leaves this call's own navigation pending; after any other failure a newer one may have replaced it.
  const stopLoading = isPlaywrightTimeout(navigationError);
  const cleanupError = await release?.({ stopLoading, handOffPendingDocuments: true });
  if (state.blocked !== undefined) {
    if (isPolicyDenyNavigationError(state.blocked)) await closeBlockedNavigationTarget(opts);
    throw toNavigationError(state.blocked);
  }
  if (navigationFailed && stopLoading)
    throw await navigationTimeoutError({
      page: opts.page,
      action: opts.action,
      url: opts.url,
      committed: commit.committed(),
      stopped: cleanupError === undefined,
      timeoutMs: opts.timeoutMs,
      waitUntil: 'commit',
    });
  if (navigationFailed) throw toNavigationError(navigationError);
  if (cleanupError !== undefined) throw toNavigationError(cleanupError);
  return response;
}

export async function navigateViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  url: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  /** @deprecated Use ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } instead */
  allowInternal?: boolean;
}): Promise<{ url: string; download?: DownloadResult }> {
  const url = opts.url.trim();
  if (!url) throw new Error('url is required');
  /* eslint-disable @typescript-eslint/no-deprecated */
  const policy =
    opts.allowInternal === true ? { ...opts.ssrfPolicy, dangerouslyAllowPrivateNetwork: true } : opts.ssrfPolicy;
  /* eslint-enable @typescript-eslint/no-deprecated */
  await assertBrowserNavigationAllowed({ url, ...withBrowserNavigationPolicy(policy, proxyModeOpts(opts.cdpUrl)) });

  const timeout = Math.max(1000, Math.min(120000, opts.timeoutMs ?? 20000));
  const pageSelection = {
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    cdpPolicy: opts.ssrfPolicy,
    ssrfPolicy: policy,
  };
  let page = await getPageForTargetId(pageSelection);
  let pageState = ensurePageState(page);

  const navigate = async () =>
    await gotoPageWithNavigationGuard({
      cdpUrl: opts.cdpUrl,
      page,
      url,
      timeoutMs: timeout,
      ssrfPolicy: policy,
      standingSsrfPolicy: opts.ssrfPolicy ?? {},
      targetId: opts.targetId,
      action: 'goto',
    });

  const navigateWithDownloadCapture = async (): Promise<{
    response: Awaited<ReturnType<typeof navigate>>;
    download?: DownloadResult;
  }> => {
    const capture = armNavigationDownloadCapture(page, pageState, timeout, url, policy, opts.cdpUrl);
    try {
      const response = await navigate();
      capture.cancel();
      return { response };
    } catch (err) {
      if (!capture.armed || !isDownloadStartingNavigationError(err, url)) {
        capture.cancel();
        throw err;
      }
      try {
        return { response: null, download: await capture.settle(NAVIGATION_DOWNLOAD_GRACE_MS) };
      } catch (downloadErr) {
        if (downloadErr instanceof Error && downloadErr.message === NAVIGATION_DOWNLOAD_TIMEOUT_MESSAGE) throw err;
        if (isPolicyDenyNavigationError(downloadErr))
          await closeBlockedNavigationTarget({
            cdpUrl: opts.cdpUrl,
            page,
            targetId: opts.targetId,
            ssrfPolicy: policy,
          });
        throw downloadErr;
      }
    }
  };

  let navigationResult;
  try {
    navigationResult = await navigateWithDownloadCapture();
  } catch (err) {
    if (!isRetryableNavigateError(err)) throw err;
    const recordingContext = recordingContexts.get(opts.cdpUrl);
    if (recordingContext) {
      if (recordingContext.browser() === page.context().browser()) recordingContexts.delete(opts.cdpUrl);
    }
    await forceDisconnectPlaywrightConnection({
      cdpUrl: opts.cdpUrl,
      page,
      targetId: opts.targetId,
      reason: 'retry navigate after detached frame',
      ssrfPolicy: opts.ssrfPolicy,
    }).catch(() => {
      /* intentional no-op */
    });
    page = await getPageForTargetId(pageSelection);
    pageState = ensurePageState(page);
    navigationResult = await navigateWithDownloadCapture();
  }

  if (!navigationResult.download) {
    try {
      await assertPageNavigationCompletedSafely({
        cdpUrl: opts.cdpUrl,
        page,
        response: navigationResult.response,
        ssrfPolicy: policy,
        targetId: opts.targetId,
      });
    } catch (err) {
      if (isPolicyDenyNavigationError(err))
        await closeBlockedNavigationTarget({ cdpUrl: opts.cdpUrl, page, targetId: opts.targetId, ssrfPolicy: policy });
      throw err;
    }
  }
  return {
    url: navigationResult.download?.url ?? page.url(),
    ...(navigationResult.download ? { download: navigationResult.download } : {}),
  };
}

export async function traverseHistoryViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  move: 'reload' | 'goBack' | 'goForward';
  timeoutMs: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, ssrfPolicy: opts.ssrfPolicy });
  ensurePageState(page);
  const deadline = Date.now() + opts.timeoutMs;
  const commit = watchMainFrameCommit(page);
  const guarded = async <T>(action: () => Promise<T>): Promise<T> =>
    await assertInteractionNavigationCompletedSafely({
      action,
      cdpUrl: opts.cdpUrl,
      page,
      previousUrl: page.url(),
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
      // A committed document is the user's page now; only an uncommitted move is still ours to stop.
      stopLoadingOnActionError: (error) => isPlaywrightTimeout(error) && !commit.committed(),
    });
  const remaining = (): number => Math.max(1, deadline - Date.now());
  try {
    const alreadyLoaded = await guarded(async () => {
      if (opts.move === 'reload') {
        await page.reload({ timeout: opts.timeoutMs });
        return false;
      }
      await page[opts.move]({ timeout: opts.timeoutMs, waitUntil: 'commit' });
      if (!commit.committed()) return false;
      // The browser fires no load event for a page it restores from its back/forward cache.
      if ((await readReadyState(page)) === 'complete') return true;
      await page.waitForLoadState('load', { timeout: remaining() });
      return false;
    });
    if (alreadyLoaded && (await hasUnseenFrames(page))) await guarded(() => page.reload({ timeout: remaining() }));
  } catch (error) {
    if (!isPlaywrightTimeout(error)) throw error;
    throw await navigationTimeoutError({
      page,
      action: opts.move,
      committed: commit.committed(),
      stopped: !commit.committed(),
      timeoutMs: opts.timeoutMs,
      waitUntil: 'load',
    });
  } finally {
    commit.stop();
  }
}

async function isTabUrlAllowed(
  cdpUrl: string,
  url: string,
  ssrfPolicy?: SsrfPolicy,
  signal?: AbortSignal,
): Promise<boolean> {
  if (isBlankUrl(url)) return true;
  try {
    await assertBrowserNavigationAllowed({
      url,
      ...withBrowserNavigationPolicy(ssrfPolicy, proxyModeOpts(cdpUrl)),
      signal,
    });
    return true;
  } catch (err) {
    if (isPolicyDenyNavigationError(err)) return false;
    throw err;
  }
}

interface TabFilter {
  urlContains: string;
  titleContains: string;
}

async function listPagesViaPlaywrightOnce(
  cdpUrl: string,
  browser: Browser,
  ssrfPolicy?: SsrfPolicy,
  signal?: AbortSignal,
  filter?: TabFilter,
): Promise<BrowserTab[]> {
  const pages = getAllPages(browser);
  const results = await Promise.all(
    pages.map(async (page): Promise<BrowserTab | null> => {
      if (isBlockedPageRef(cdpUrl, page, ssrfPolicy)) return null;
      if (filter && filter.urlContains !== '' && !page.url().includes(filter.urlContains)) return null;
      const info = await pageTargetInfo(page).catch((error: unknown) => {
        if (isRecoverablePlaywrightDisconnectError(error) && (!page.isClosed() || !browser.isConnected())) throw error;
        return null;
      });
      if (info === null || isBlockedTarget(cdpUrl, info.targetId, ssrfPolicy)) return null;
      const url = page.url();
      if (isBrowserInternalTargetUrl(url)) return null;
      if (filter && (!url.includes(filter.urlContains) || !info.title.includes(filter.titleContains))) return null;
      // A tab outside the policy stays listed so it can be closed, without what it shows.
      const allowed = await isTabUrlAllowed(cdpUrl, url, ssrfPolicy, signal);
      if (filter && (!allowed || page.url() !== url)) return null;
      return {
        targetId: info.targetId,
        title: allowed ? info.title : '',
        url: allowed ? url : '',
        type: 'page',
      };
    }),
  );
  return results.filter((tab): tab is BrowserTab => tab !== null);
}

interface PageEnumerationAttempt {
  cancelled: boolean;
  browser?: Browser;
  signal?: AbortSignal;
}

async function listPagesWithRecovery(
  cdpUrl: string,
  ssrfPolicy?: SsrfPolicy,
  attempt: PageEnumerationAttempt = { cancelled: false },
  filter?: TabFilter,
): Promise<BrowserTab[]> {
  const reusedCachedBrowser = hasCachedPlaywrightBrowserConnection(cdpUrl);
  const cancelled = (): boolean => attempt.cancelled;
  const read = async (): Promise<BrowserTab[]> => {
    const { browser } = await connectBrowser(cdpUrl, undefined, ssrfPolicy, undefined, attempt.signal);
    attempt.browser = browser;
    if (cancelled()) {
      evictStaleConnection(cdpUrl, browser);
      throw new Error('Playwright page enumeration was cancelled.');
    }
    return await listPagesViaPlaywrightOnce(cdpUrl, browser, ssrfPolicy, attempt.signal, filter);
  };
  try {
    return await read();
  } catch (err) {
    if (!reusedCachedBrowser || !isRecoverablePlaywrightDisconnectError(err) || cancelled()) throw err;
    if (attempt.browser) evictStaleConnection(cdpUrl, attempt.browser);
    if (cancelled()) throw err;
    return await read();
  }
}

export async function listPagesViaPlaywright(opts: {
  cdpUrl: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<BrowserTab[]> {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
      ? Math.max(1, Math.floor(opts.timeoutMs))
      : undefined;
  if (timeoutMs === undefined) return await listPagesWithRecovery(opts.cdpUrl, opts.ssrfPolicy, { cancelled: false });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  const controller = new AbortController();
  const attempt: PageEnumerationAttempt = { cancelled: false, signal: controller.signal };
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      attempt.cancelled = true;
      timeoutError = new Error(`Playwright page enumeration timed out after ${String(timeoutMs)}ms`);
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([listPagesWithRecovery(opts.cdpUrl, opts.ssrfPolicy, attempt), timeout]);
  } catch (err) {
    if (timeoutError !== undefined && err === timeoutError && attempt.browser)
      evictStaleConnection(opts.cdpUrl, attempt.browser);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createPageViaPlaywright(opts: {
  cdpUrl: string;
  url?: string;
  ssrfPolicy?: SsrfPolicy;
  stealth?: boolean;
  /** @deprecated Use ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } instead */
  allowInternal?: boolean;
  recordVideo?: { dir: string; size?: { width: number; height: number } };
}): Promise<BrowserTab> {
  /* eslint-disable @typescript-eslint/no-deprecated */
  const policy =
    opts.allowInternal === true ? { ...opts.ssrfPolicy, dangerouslyAllowPrivateNetwork: true } : opts.ssrfPolicy;
  /* eslint-enable @typescript-eslint/no-deprecated */
  const targetUrl = (opts.url ?? '').trim() || 'about:blank';

  // Preflight URL policy *before* allocating a tab. Otherwise a denial would
  // leak the freshly-created blank tab into the browser session.
  if (targetUrl !== 'about:blank') {
    await assertBrowserNavigationAllowed({
      url: targetUrl,
      ...withBrowserNavigationPolicy(policy, proxyModeOpts(opts.cdpUrl)),
    });
  }

  const { browser } = await connectBrowser(opts.cdpUrl, undefined, opts.ssrfPolicy, { stealth: opts.stealth });
  const context = opts.recordVideo
    ? (recordingContexts.get(opts.cdpUrl) ??
      (await createRecordingContext(browser, opts.cdpUrl, opts.recordVideo, opts.stealth)))
    : (browser.contexts()[0] ?? (await browser.newContext()));
  await observeContext(context, { stealth: opts.stealth ?? getStealthEnabledForCdpUrl(opts.cdpUrl) });
  const page = await context.newPage();

  try {
    ensurePageState(page);
    clearBlockedPageRef(opts.cdpUrl, page);
    const createdTargetId = await pageTargetId(page).catch(() => null);
    clearBlockedTarget(opts.cdpUrl, createdTargetId ?? undefined);

    if (targetUrl !== 'about:blank') {
      const response = await gotoPageWithNavigationGuard({
        cdpUrl: opts.cdpUrl,
        page,
        url: targetUrl,
        timeoutMs: 30000,
        ssrfPolicy: policy,
        standingSsrfPolicy: opts.ssrfPolicy ?? {},
        targetId: createdTargetId ?? undefined,
        action: 'open',
      });
      await assertPageNavigationCompletedSafely({
        cdpUrl: opts.cdpUrl,
        page,
        response,
        ssrfPolicy: policy,
        targetId: createdTargetId ?? undefined,
      });
    }

    const tid = createdTargetId ?? (await pageTargetId(page).catch(() => null));
    if (tid === null || tid === '') throw new Error('Failed to get targetId for new page');
    return {
      targetId: tid,
      title: await page.title().catch(() => ''),
      url: page.url(),
      type: 'page',
    };
  } catch (err) {
    await page.close().catch(() => undefined);
    if (err instanceof NavigationTimeoutError) throw closedTabOpenTimeout(err);
    throw err;
  }
}

function closedTabOpenTimeout(error: NavigationTimeoutError): NavigationTimeoutError {
  const subject = error.url !== undefined ? `open ${error.url}` : 'open';
  const progress = error.committed
    ? `the page committed but did not finish loading (document.readyState: ${error.readyState})`
    : 'the page did not start loading';
  return new NavigationTimeoutError({
    action: error.action,
    ...(error.url !== undefined ? { url: error.url } : {}),
    committed: error.committed,
    stopped: error.stopped,
    currentUrl: '',
    readyState: 'unknown',
    timeoutMs: error.timeoutMs,
    waitUntil: error.waitUntil,
    message: `${subject} timed out after ${String(error.timeoutMs)}ms: ${progress}, so the new tab was closed. The site may be slow or unreachable: check the URL, or retry.`,
  });
}

export async function closePageViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  if (opts.targetId !== undefined && opts.targetId !== '') {
    await closePageByTargetIdViaPlaywright({
      cdpUrl: opts.cdpUrl,
      targetId: opts.targetId,
      ssrfPolicy: opts.ssrfPolicy,
    });
    return;
  }
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  ensurePageState(page);
  await page.close();
}

export async function closePageByTargetIdViaPlaywright(opts: {
  cdpUrl: string;
  targetId: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  try {
    await (await resolvePageByTargetIdForClose(opts)).close();
  } catch (err) {
    if (err instanceof BrowserTabNotFoundError) return;
    throw err;
  }
}

export async function focusPageByTargetIdViaPlaywright(opts: {
  cdpUrl: string;
  targetId: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const page = await resolvePageByTargetIdOrThrow(opts);
  try {
    await page.bringToFront();
  } catch (err) {
    try {
      await withPageScopedCdpClient({
        cdpUrl: opts.cdpUrl,
        page,
        targetId: opts.targetId,
        fn: async (send) => {
          await send('Page.bringToFront');
        },
      });
      return;
    } catch {
      throw err;
    }
  }
}

export async function waitForTabViaPlaywright(opts: {
  cdpUrl: string;
  urlContains?: string;
  titleContains?: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<BrowserTab> {
  const urlContains = opts.urlContains ?? '';
  const titleContains = opts.titleContains ?? '';
  if (urlContains === '' && titleContains === '')
    throw new Error('A nonempty urlContains or titleContains is required');
  const timeout = Math.max(1000, Math.min(120000, opts.timeoutMs ?? 30000));
  const POLL_INTERVAL_MS = 250;
  const expiry = new AbortController();
  const timer = setTimeout(() => {
    expiry.abort();
  }, timeout);
  const expired = new Promise<undefined>((resolve) => {
    expiry.signal.addEventListener(
      'abort',
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });

  try {
    while (!expiry.signal.aborted) {
      const listing = listPagesWithRecovery(
        opts.cdpUrl,
        opts.ssrfPolicy,
        { cancelled: false, signal: expiry.signal },
        { urlContains, titleContains },
      );
      const tabs = await Promise.race([listing, expired]);
      const match = tabs?.[0];
      if (match) return match;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS)), expired]);
    }
  } finally {
    clearTimeout(timer);
  }

  const criteria: string[] = [];
  if (urlContains !== '') criteria.push(`url contains "${urlContains}"`);
  if (titleContains !== '') criteria.push(`title contains "${titleContains}"`);
  throw new Error(`Timed out waiting for tab: ${criteria.join(', ')}`);
}

export async function resizeViewportViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  width: number;
  height: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<void> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  ensurePageState(page);
  await runPageEmulationTransition(
    page,
    () =>
      setViewportSizeOnPage(page, {
        width: Math.max(1, Math.floor(opts.width)),
        height: Math.max(1, Math.floor(opts.height)),
      }),
    opts.signal,
  );
}
