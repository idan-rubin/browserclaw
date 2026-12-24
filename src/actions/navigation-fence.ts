// Ported from OpenClaw 2026.11.6: pw-session-navigation-standing.ts, pw-session-navigation-fence.ts,
// cdp-fetch-interception.ts.
import { EventEmitter } from 'node:events';

import type { Browser, BrowserContext, Page } from 'playwright-core';

import { usesBrowserEgress } from '../browser-egress.js';
import { newPageCdpSession } from '../cdp-session.js';
import {
  assertBrowserNavigationAllowed,
  isPrivateNetworkAllowedByPolicy,
  type BrowserNavigationPolicyOptions,
} from '../security.js';

export const NAVIGATION_AUTHORITY_TIMEOUT_MS = 20_000;
export const MAX_CHECKED_ORIGINS = 256;
const MAX_HANDLED_DOCUMENTS = 256;
const RESPONSIVE_PROBE_MS = 500;
const RECOVERY_COMMAND_MS = 1000;

type FailureReason = 'Aborted' | 'BlockedByClient' | 'Failed';

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

export interface PausedRequest {
  requestId: string;
  request: { url: string; headers: Record<string, string> };
  frameId?: string;
  resourceType?: string;
  networkId?: string;
  redirectedRequestId?: string;
  responseStatusCode?: number;
  responseStatusText?: string;
  responseErrorReason?: string;
  responseHeaders?: { name: string; value: string }[];
}

interface TrackedRequest {
  requestId: string;
  type?: string;
  frameId?: string;
}

interface AttachedTarget {
  sessionId: string;
  targetInfo: { targetId: string; url: string };
}

interface TargetMessage {
  sessionId: string;
  message: string;
}

interface FenceTarget {
  events: EventEmitter;
  parent?: FenceTarget;
  frameId?: string;
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}

interface TargetState {
  documents: Map<string, string | undefined>;
  finishedDocuments: Set<string>;
  transferredFrames: Set<string>;
  documentPending: () => boolean;
  removeListeners: () => void;
}

export interface FencedDocumentControls {
  continue: () => Promise<void>;
  fallback: () => Promise<void>;
  abort: () => Promise<void>;
  preserve: () => Promise<void>;
}

export interface FencedDocumentRequest {
  url: () => string;
  isTopLevel: () => boolean;
}

export type FencedDocumentHandler = (controls: FencedDocumentControls, request: FencedDocumentRequest) => Promise<void>;

export interface FenceSession {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  on: (event: string, listener: (payload: unknown) => void) => void;
  off: (event: string, listener: (payload: unknown) => void) => void;
  detach: () => Promise<void>;
}

export interface FenceOwner {
  isClosed: () => boolean;
  onClose: (listener: () => void) => () => void;
}

type Interceptor = Pick<FenceTarget, 'send'>;

export interface PopupOpener {
  interceptChild: (event: PausedRequest) => boolean;
  detached: () => boolean;
  claimers: () => FenceInvocation[];
  standingPolicy: () => BrowserNavigationPolicyOptions | undefined;
  reportClosedPopup: (error: unknown) => void;
  notify: () => void;
  /** A tab this page is opening; an action's settle waits for it, within its cap, until `tabSettled`. */
  tabOpening: (tab: object) => void;
  tabSettled: (tab: object) => void;
}

export interface PopupFenceRegistry extends Interceptor {
  register: (targetId: string, opener: PopupOpener) => Promise<void>;
  unregister: (targetId: string, opener: PopupOpener) => void;
  hasBirthFences: () => boolean;
  takeBirthFence: (targetId: string) => TabFence | undefined;
}

export const popupFenceRegistries = new WeakMap<Browser, PopupFenceRegistry>();

interface BirthOptions {
  targetId: string;
  opener: PopupOpener;
  closeTab: () => Promise<void>;
  /** The tab's first page committed, stopped loading or went away. */
  onSettled: () => void;
}

interface FenceInvocation {
  policy: BrowserNavigationPolicyOptions;
  handleDocument?: FencedDocumentHandler;
  inFlight: Set<Promise<void>>;
  admitsDocuments: () => boolean;
  isOpen: () => boolean;
  fail: (error: unknown) => void;
  assertTargetCurrent: () => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Awaited only through races; a rejection nobody is racing must not surface as unhandled.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRetiredFetchInterceptionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Invalid InterceptionId');
}

function isClosedTargetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Target page, context or browser has been closed|Target closed|Session closed|has been detached|frame target detached/i.test(
    message,
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function networkOrigin(url: string): string | undefined {
  const origin = URL.canParse(url) ? new URL(url).origin : 'null';
  return origin !== 'null' ? origin : undefined;
}

type StandingNavigationPolicy = ReturnType<typeof createStandingNavigationPolicy>;

function createStandingNavigationPolicy() {
  let policy: BrowserNavigationPolicyOptions | undefined;
  let policyKey: string | undefined;
  let warned = false;
  const frames = new Set<string>();
  const committedOrigins = new Map<string, string>();
  // A frame can already sit at an origin when the tab is fenced; only a passed check makes that origin exempt.
  const checkedOrigins = new Set<string>();
  const requestedNavigations = new Map<string, string>();
  const requestedHops = new Map<string, string>();
  const frameCommitted = (frameId: string, url: string): void => {
    frames.add(frameId);
    const origin = networkOrigin(url);
    if (origin !== undefined) committedOrigins.set(frameId, origin);
    else committedOrigins.delete(frameId);
  };
  const seed = (tree: FrameTree): void => {
    frameCommitted(tree.frame.id, tree.frame.url);
    for (const child of tree.childFrames ?? []) seed(child);
  };
  return {
    set({ standingSsrfPolicy, browserProxyMode }: BrowserNavigationPolicyOptions): void {
      if (!standingSsrfPolicy) return;
      const next = { ssrfPolicy: standingSsrfPolicy, ...(browserProxyMode ? { browserProxyMode } : {}) };
      const key = JSON.stringify(next);
      // An origin that passed under another policy has not passed under this one.
      if (key !== policyKey) checkedOrigins.clear();
      policyKey = key;
      policy = next;
    },
    current(): BrowserNavigationPolicyOptions | undefined {
      if (!policy) return undefined;
      return {
        standingSsrfPolicy: policy.ssrfPolicy,
        ...(policy.browserProxyMode ? { browserProxyMode: policy.browserProxyMode } : {}),
      };
    },
    frameCommitted,
    seed,
    hasFrame: (frameId: string) => frames.has(frameId),
    observe(events: EventEmitter): () => void {
      const onAttached = (event: { frameId: string }): void => {
        frames.add(event.frameId);
      };
      const onNavigated = (event: { frame: { id: string; url: string } }): void => {
        frameCommitted(event.frame.id, event.frame.url);
      };
      const onRequested = (event: { frameId: string; url: string }): void => {
        requestedNavigations.set(event.frameId, event.url.split('#', 1)[0] ?? event.url);
      };
      const onDetached = (event: { frameId: string; reason?: string }): void => {
        if (event.reason !== 'swap') {
          frames.delete(event.frameId);
          committedOrigins.delete(event.frameId);
          requestedNavigations.delete(event.frameId);
          requestedHops.delete(event.frameId);
        }
      };
      events.on('Page.frameAttached', onAttached);
      events.on('Page.frameNavigated', onNavigated);
      events.on('Page.frameRequestedNavigation', onRequested);
      events.on('Page.frameDetached', onDetached);
      return () => {
        events.off('Page.frameAttached', onAttached);
        events.off('Page.frameNavigated', onNavigated);
        events.off('Page.frameRequestedNavigation', onRequested);
        events.off('Page.frameDetached', onDetached);
      };
    },
    // A redirect hop carries on the navigation that requested the first one, whoever decided that one.
    pageRequested(frameId: string | undefined, event: PausedRequest): boolean {
      if (frameId === undefined) return false;
      const started = requestedNavigations.get(frameId) === event.request.url;
      if (started) requestedNavigations.delete(frameId);
      const requested =
        started ||
        (event.redirectedRequestId !== undefined && requestedHops.get(frameId) === event.redirectedRequestId);
      if (requested) requestedHops.set(frameId, event.requestId);
      else requestedHops.delete(frameId);
      return requested;
    },
    async denial(request: {
      url: string;
      headers: Record<string, string>;
      frameId?: string;
      mainFrameId?: string;
      pageRequested: boolean;
      report?: (error: unknown) => void;
    }): Promise<FailureReason | undefined> {
      const { frameId, mainFrameId, pageRequested } = request;
      if (!policy) return undefined;
      const origin = networkOrigin(request.url);
      for (;;) {
        if (
          origin !== undefined &&
          checkedOrigins.has(origin) &&
          ((frameId !== undefined && committedOrigins.get(frameId) === origin) ||
            (mainFrameId !== undefined && committedOrigins.get(mainFrameId) === origin))
        )
          return undefined;
        const checkedUnder = policyKey;
        const refusal = await assertBrowserNavigationAllowed({ url: request.url, ...policy }).then(
          () => undefined,
          (error: unknown) => ({ error }),
        );
        // A policy that took over while the check ran decides this document, whichever way the old one answered.
        if (checkedUnder !== policyKey) continue;
        if (refusal === undefined) {
          if (origin !== undefined) {
            checkedOrigins.add(origin);
            if (checkedOrigins.size > MAX_CHECKED_ORIGINS) {
              const oldest = checkedOrigins.values().next();
              if (oldest.done !== true) checkedOrigins.delete(oldest.value);
            }
          }
          return undefined;
        }
        if (request.report) request.report(refusal.error);
        else if (!warned) {
          warned = true;
          console.warn(
            `[browserclaw] stopped a document the page requested between browser actions (${refusal.error instanceof Error ? refusal.error.name : 'error'})`,
          );
        }
        break;
      }
      const hasReferer = Object.keys(request.headers).some((name) => name.toLowerCase() === 'referer');
      return frameId === mainFrameId && !pageRequested && !hasReferer ? 'BlockedByClient' : 'Aborted';
    },
  };
}

async function settleInterception(target: Interceptor, method: string, params: Record<string, unknown>): Promise<void> {
  try {
    await target.send(method, params);
  } catch (error) {
    if (!isRetiredFetchInterceptionError(error)) throw error;
  }
}

export function createOpenedTabStanding(opener: PopupOpener): StandingNavigationPolicy {
  const standing = createStandingNavigationPolicy();
  const policy = opener.standingPolicy();
  if (policy) standing.set(policy);
  return standing;
}

export interface OpenedDocument {
  url: string;
  headers: Record<string, string>;
  frameId?: string;
  mainFrameId?: string;
  pageRequested: boolean;
  closesTab: boolean;
}

export interface OpenedDocumentSettlement {
  continue: () => Promise<void>;
  stop: () => Promise<void>;
}

export function decideOpenedDocument(
  opener: PopupOpener,
  document: OpenedDocument,
  standing: StandingNavigationPolicy,
  settle: OpenedDocumentSettlement,
): Promise<void> {
  const chain = async (remaining: FenceInvocation[]): Promise<void> => {
    if (remaining.length === 0) {
      await settle.continue();
      return;
    }
    const [invocation, ...rest] = remaining;
    const next = async (): Promise<void> => {
      if (opener.detached()) {
        if (!standing.current()) {
          await settle.stop();
          return;
        }
        for (const { policy } of remaining) await assertBrowserNavigationAllowed({ url: document.url, ...policy });
        await decideStanding();
        return;
      }
      invocation.assertTargetCurrent();
      await chain(rest);
    };
    try {
      if (invocation.isOpen() && invocation.handleDocument) {
        await invocation.handleDocument(
          { continue: next, fallback: next, abort: settle.stop, preserve: settle.stop },
          { url: () => document.url, isTopLevel: () => false },
        );
        return;
      }
      if (invocation.isOpen() || opener.detached()) {
        await assertBrowserNavigationAllowed({ url: document.url, ...invocation.policy });
        await next();
        return;
      }
    } catch (error) {
      invocation.fail(error);
    }
    await settle.stop().catch((error: unknown) => {
      invocation.fail(error);
    });
  };
  const decideStanding = async (): Promise<void> => {
    const refused = await standing.denial({
      url: document.url,
      headers: document.headers,
      ...(document.frameId !== undefined ? { frameId: document.frameId } : {}),
      ...(document.mainFrameId !== undefined ? { mainFrameId: document.mainFrameId } : {}),
      pageRequested: document.pageRequested,
      ...(document.closesTab ? { report: opener.reportClosedPopup } : {}),
    });
    await (refused === undefined ? settle.continue() : settle.stop());
  };
  const claiming = opener.claimers();
  const operation = (claiming.length > 0 ? chain(claiming) : decideStanding()).catch((error: unknown) => {
    console.warn(
      `[browserclaw] navigation fence decision failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  for (const invocation of claiming) invocation.inFlight.add(operation);
  void operation.then(() => {
    for (const invocation of claiming) invocation.inFlight.delete(operation);
    opener.notify();
  });
  return operation;
}

export type TabFence = ReturnType<typeof createTabFence>;

const tabFences = new WeakMap<Page, TabFence>();

async function readTargetId(session: Pick<FenceSession, 'send'>): Promise<string | undefined> {
  const reply = (await session.send('Target.getTargetInfo')) as { targetInfo?: { targetId?: unknown } } | undefined;
  const targetId = reply?.targetInfo?.targetId;
  return typeof targetId === 'string' && targetId !== '' ? targetId : undefined;
}

function popupFenceRegistry(page: Page): PopupFenceRegistry | undefined {
  const context = page.context() as Partial<BrowserContext>;
  const browser = typeof context.browser === 'function' ? context.browser() : null;
  return browser ? popupFenceRegistries.get(browser) : undefined;
}

function pageOwner(page: Page): FenceOwner {
  return {
    isClosed: () => page.isClosed(),
    onClose: (listener) => {
      page.on('close', listener);
      return () => {
        page.off('close', listener);
      };
    },
  };
}

// A connected browser's worker traffic runs outside the page's Fetch session.
const WORKER_POLICY = `(() => {
  const install = () => {
    if (!document.head) return false;
    const meta = document.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = "worker-src 'none'";
    document.head.prepend(meta);
    meta.remove();
    return true;
  };
  if (!install()) {
    const observer = new MutationObserver(() => {
      if (install()) observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }
})();`;

function requiresWorkerGuard(policy: BrowserNavigationPolicyOptions): boolean {
  const destinations = policy.standingSsrfPolicy ?? policy.ssrfPolicy;
  return destinations?.blockWorkers ?? (!usesBrowserEgress(destinations) && !unrestrictedNetwork(policy));
}

function unrestrictedNetwork(policy: BrowserNavigationPolicyOptions): boolean {
  return [policy.ssrfPolicy ?? policy.standingSsrfPolicy, policy.standingSsrfPolicy ?? policy.ssrfPolicy].every(
    (destinations) =>
      isPrivateNetworkAllowedByPolicy(destinations) &&
      (destinations?.hostnameAllowlist?.length ?? 0) === 0 &&
      (destinations?.blockedHostnames?.length ?? 0) === 0,
  );
}

export function createTabFence(
  initialOwner: FenceOwner,
  session: FenceSession,
  options: { page?: Page; targetId?: string; birth?: BirthOptions; registry?: PopupFenceRegistry } = {},
) {
  const { birth, registry } = options;
  let owner = initialOwner;
  let boundPage = options.page;
  let mainFrameId: string | undefined;
  let committed = birth === undefined;
  let registeredId: string | undefined;
  let warnedClosedPopup = false;
  const states = new Map<FenceTarget, TargetState>();
  const invocations = new Set<FenceInvocation>();
  let released: Promise<unknown> = Promise.resolve();
  let actionFocus: Promise<unknown> | undefined;
  let change = createDeferred<undefined>();
  const standing = birth ? createOpenedTabStanding(birth.opener) : createStandingNavigationPolicy();
  const workerGuards = new WeakMap<FenceTarget, Promise<unknown>>();
  let guardWorkers = birth !== undefined && requiresWorkerGuard(standing.current() ?? {});
  const protectWorkers = (target: FenceTarget): Promise<unknown> => {
    const installed = workerGuards.get(target);
    if (installed) return installed;
    const pending = Promise.all([
      target.send('Network.setBypassServiceWorker', { bypass: true }),
      target.send('Page.addScriptToEvaluateOnNewDocument', {
        worldName: 'browserclaw-worker-policy',
        runImmediately: true,
        source: WORKER_POLICY,
      }),
    ]);
    workerGuards.set(target, pending);
    return pending;
  };
  const admitResource = async (url: string): Promise<void> => {
    if (/^(?:data|blob):/i.test(url)) return;
    const checked = new Set<BrowserNavigationPolicyOptions>();
    for (;;) {
      const current = standing.current();
      const policies = [...invocations].filter((item) => item.isOpen()).map((item) => item.policy);
      if (
        current &&
        !policies.some(
          (item) =>
            item.ssrfPolicy === current.standingSsrfPolicy && item.browserProxyMode === current.browserProxyMode,
        )
      )
        policies.push({ ssrfPolicy: current.standingSsrfPolicy, browserProxyMode: current.browserProxyMode });
      if (!policies.length) policies.push({});
      for (const policy of policies) {
        if (checked.has(policy)) continue;
        await assertBrowserNavigationAllowed({ url, ...policy });
        checked.add(policy);
      }
      const latest = standing.current();
      if (
        current?.standingSsrfPolicy === latest?.standingSsrfPolicy &&
        current?.browserProxyMode === latest?.browserProxyMode &&
        [...invocations].every((item) => !item.isOpen() || checked.has(item.policy))
      )
        return;
    }
  };
  const notify = (): void => {
    change.resolve(undefined);
    change = createDeferred<undefined>();
  };
  const failInvocations = (error: unknown): void => {
    for (const invocation of invocations) invocation.fail(error);
  };
  // Chrome answers a target's renderer commands only once that target's pending document commits or stops.
  const answeredUnlessHeld = async (target: FenceTarget, operation: Promise<unknown>): Promise<void> => {
    const progress = { settled: false };
    const isSettled = (): boolean => progress.settled;
    const isHeld = (): boolean => states.get(target)?.documentPending() === true;
    const settled = operation.finally(() => {
      progress.settled = true;
      notify();
    });
    const held = async (): Promise<void> => {
      for (;;) {
        while (!isSettled() && !isHeld()) await change.promise;
        if (isSettled()) break;
        await session.send('Target.getTargetInfo');
        if (!isSettled() && isHeld()) return;
      }
      await settled;
    };
    await Promise.race([settled, held()]);
  };
  const handled = new Map<string, { frameId: string; url: string }>();
  const continueDocument = (responder: Interceptor, event: PausedRequest) => {
    // Chromium can pause one document in both sessions. A later visit to the same URL needs a fresh check.
    const { networkId, frameId } = event;
    if (
      registry &&
      responder !== registry &&
      networkId !== undefined &&
      networkId !== '' &&
      frameId !== undefined &&
      frameId !== mainFrameId
    ) {
      handled.set(networkId, { frameId, url: event.request.url });
      if (handled.size > MAX_HANDLED_DOCUMENTS) {
        const oldest = handled.keys().next();
        if (oldest.done !== true) handled.delete(oldest.value);
      }
    }
    return settleInterception(responder, 'Fetch.continueRequest', {
      requestId: event.requestId,
      ...(guardWorkers ? { interceptResponse: true } : {}),
    });
  };
  const decideStanding = async (
    target: FenceTarget,
    responder: Interceptor,
    event: PausedRequest,
    frameId: string | undefined,
    pageRequested: boolean,
  ): Promise<void> => {
    const errorReason = await standing.denial({
      url: event.request.url,
      headers: event.request.headers,
      ...(frameId !== undefined ? { frameId } : {}),
      ...(mainFrameId !== undefined ? { mainFrameId } : {}),
      pageRequested,
    });
    await (
      errorReason === undefined
        ? continueDocument(responder, event)
        : settleInterception(responder, 'Fetch.failRequest', { requestId: event.requestId, errorReason })
    ).catch((error: unknown) => {
      if (states.has(target))
        console.warn(
          `[browserclaw] could not settle a document requested between browser actions: ${error instanceof Error ? error.message : String(error)}`,
        );
    });
  };
  const enableFetch = (target: FenceTarget): Promise<unknown> =>
    target.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
  let networkEnabled = new Map<FenceTarget, Promise<unknown>>();
  const enableNetwork = (target: FenceTarget): Promise<unknown> => {
    const pending =
      networkEnabled.get(target) ??
      target.send('Network.enable').catch((error: unknown) => {
        if (states.has(target)) throw error;
      });
    networkEnabled.set(target, pending);
    return pending;
  };
  const attachTarget = async (target: FenceTarget): Promise<void> => {
    const documents = new Map<string, string | undefined>();
    const finishedDocuments = new Set<string>();
    const transferredFrames = new Set<string>();
    let documentPending = false;
    const setDocumentPending = (pending: boolean): void => {
      if (documentPending === pending) return;
      documentPending = pending;
      notify();
    };
    const hostsFrame = (frameId: string | undefined): boolean =>
      frameId === undefined || frameId === (target.parent ? target.frameId : mainFrameId);
    const onRequestWillBeSent = (event: TrackedRequest): void => {
      if (
        invocations.size > 0 &&
        event.type === 'Document' &&
        !finishedDocuments.has(event.requestId) &&
        !(event.frameId !== undefined && transferredFrames.has(event.frameId))
      ) {
        documents.set(event.requestId, event.frameId);
        notify();
      }
    };
    const onLoadingDone = (event: { requestId: string }): void => {
      if (documents.delete(event.requestId)) {
        finishedDocuments.add(event.requestId);
        notify();
      }
    };
    const onFrameNavigated = (event: { frame: { id: string } }): void => {
      for (const [requestId, frameId] of documents)
        if (frameId === event.frame.id) {
          documents.delete(requestId);
          finishedDocuments.add(requestId);
        }
      if (hostsFrame(event.frame.id)) documentPending = false;
      notify();
    };
    const onFrameStoppedLoading = (event: { frameId: string }): void => {
      if (hostsFrame(event.frameId)) setDocumentPending(false);
    };
    const decide = async (
      event: PausedRequest,
      remaining: FenceInvocation[],
      responder: Interceptor,
    ): Promise<void> => {
      if (remaining.length === 0) {
        await continueDocument(responder, event);
        return;
      }
      const [invocation, ...rest] = remaining;
      const { policy, handleDocument } = invocation;
      try {
        if (invocation.isOpen()) {
          if (handleDocument) {
            const isTopLevel = !target.parent && (event.frameId === undefined || event.frameId === mainFrameId);
            const retireDocument = (): void => {
              const frameId = event.frameId ?? (target.parent ? target.frameId : mainFrameId);
              const ids = new Set(
                [event.networkId, event.requestId].filter((id): id is string => id !== undefined && id !== ''),
              );
              for (const [requestId, documentFrameId] of documents)
                if (ids.has(requestId) || (frameId !== undefined && documentFrameId === frameId)) {
                  documents.delete(requestId);
                  finishedDocuments.add(requestId);
                }
              for (const id of ids) finishedDocuments.add(id);
              notify();
            };
            const next = async (): Promise<void> => {
              invocation.assertTargetCurrent();
              await decide(event, rest, responder);
            };
            await handleDocument(
              {
                continue: next,
                fallback: next,
                abort: async () => {
                  await settleInterception(responder, 'Fetch.failRequest', {
                    requestId: event.requestId,
                    errorReason: 'Failed',
                  });
                  retireDocument();
                },
                preserve: async () => {
                  await settleInterception(responder, 'Fetch.failRequest', {
                    requestId: event.requestId,
                    errorReason: 'Aborted',
                  });
                  retireDocument();
                },
              },
              { url: () => event.request.url, isTopLevel: () => isTopLevel },
            );
            return;
          }
          if (event.resourceType === 'Document')
            await assertBrowserNavigationAllowed({ url: event.request.url, ...policy });
          if (!states.has(target)) return;
          if (invocation.isOpen()) {
            await decide(event, rest, responder);
            return;
          }
        }
      } catch (error) {
        if (!states.has(target)) return;
        invocation.fail(error);
      }
      if (!states.has(target)) return;
      await settleInterception(responder, 'Fetch.failRequest', {
        requestId: event.requestId,
        errorReason: 'Aborted',
      }).catch((error: unknown) => {
        if (states.has(target)) invocation.fail(error);
      });
    };
    const onRequestPaused = (event: PausedRequest, responder: Interceptor = target): void => {
      if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
        const { requestId, responseStatusCode, responseStatusText, responseHeaders } = event;
        const response =
          responseStatusCode === undefined
            ? settleInterception(responder, 'Fetch.continueRequest', { requestId })
            : settleInterception(responder, 'Fetch.continueResponse', {
                requestId,
                responseCode: responseStatusCode,
                ...(responseStatusText !== undefined && responseStatusText !== ''
                  ? { responsePhrase: responseStatusText }
                  : {}),
                responseHeaders: [
                  ...(responseHeaders ?? []),
                  { name: 'Content-Security-Policy', value: "worker-src 'none'" },
                ],
              });
        void response.catch(async (error: unknown) => {
          failInvocations(error);
          await settleInterception(responder, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(
            failInvocations,
          );
        });
        return;
      }
      if (event.resourceType !== undefined && event.resourceType !== 'Document') {
        const { requestId } = event;
        void admitResource(event.request.url)
          .then(
            () => settleInterception(responder, 'Fetch.continueRequest', { requestId }),
            () => settleInterception(responder, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }),
          )
          .catch((error: unknown) => {
            if (
              !states.has(target) ||
              owner.isClosed() ||
              isClosedTargetError(error) ||
              describeError(error).includes('CDP transport closed')
            )
              return;
            console.warn('[browserclaw] could not settle a resource request: ' + describeError(error));
          });
        return;
      }
      if (hostsFrame(event.frameId)) setDocumentPending(true);
      if (responder === target && event.networkId !== undefined && event.networkId !== '')
        onRequestWillBeSent({ requestId: event.networkId, type: event.resourceType, frameId: event.frameId });
      const frameId = event.frameId ?? (target.parent ? target.frameId : mainFrameId);
      const pageRequested = standing.pageRequested(frameId, event);
      const claiming = [...invocations].filter((invocation) => invocation.admitsDocuments());
      if (claiming.length === 0 && birth && !committed) {
        const closesTab = !target.parent && (event.frameId === undefined || event.frameId === mainFrameId);
        void decideOpenedDocument(
          birth.opener,
          {
            url: event.request.url,
            headers: event.request.headers,
            ...(frameId !== undefined ? { frameId } : {}),
            ...(mainFrameId !== undefined ? { mainFrameId } : {}),
            pageRequested,
            closesTab,
          },
          standing,
          {
            continue: () => continueDocument(responder, event),
            stop: async () => {
              await settleInterception(responder, 'Fetch.failRequest', {
                requestId: event.requestId,
                errorReason: 'Aborted',
              });
              if (closesTab) await birth.closeTab();
            },
          },
        );
        return;
      }
      const operation = (
        claiming.length > 0
          ? decide(event, claiming, responder)
          : decideStanding(target, responder, event, frameId, pageRequested)
      ).catch((error: unknown) => {
        console.warn(
          `[browserclaw] navigation fence decision failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      for (const invocation of claiming) invocation.inFlight.add(operation);
      void operation.then(() => {
        for (const invocation of claiming) invocation.inFlight.delete(operation);
        notify();
      });
    };
    const stopObserving = standing.observe(target.events);
    const state: TargetState = {
      documents,
      finishedDocuments,
      transferredFrames,
      documentPending: () => documentPending,
      removeListeners: () => {
        target.events.off('Fetch.requestPaused', onRequestPaused);
        target.events.off('Network.requestWillBeSent', onRequestWillBeSent);
        target.events.off('Network.loadingFinished', onLoadingDone);
        target.events.off('Network.loadingFailed', onLoadingDone);
        target.events.off('Page.frameNavigated', onFrameNavigated);
        target.events.off('Page.frameStoppedLoading', onFrameStoppedLoading);
        stopObserving();
      },
    };
    states.set(target, state);
    target.events.on('Fetch.requestPaused', onRequestPaused);
    target.events.on('Network.requestWillBeSent', onRequestWillBeSent);
    target.events.on('Network.loadingFinished', onLoadingDone);
    target.events.on('Network.loadingFailed', onLoadingDone);
    target.events.on('Page.frameNavigated', onFrameNavigated);
    target.events.on('Page.frameStoppedLoading', onFrameStoppedLoading);
    if (target.parent && target.frameId !== undefined) {
      const parentState = states.get(target.parent);
      parentState?.transferredFrames.add(target.frameId);
      for (const [requestId, frameId] of parentState?.documents ?? [])
        if (frameId === target.frameId) {
          parentState?.documents.delete(requestId);
          parentState?.finishedDocuments.add(requestId);
        }
    }
    notify();
    // A popup held for its debugger answers renderer commands only after it is released.
    if (birth && !target.parent) {
      void target.send('Page.enable').catch((error: unknown) => {
        if (states.has(target))
          console.warn(
            `[browserclaw] could not observe a tab the page opened: ${error instanceof Error ? error.message : String(error)}`,
          );
      });
      await enableFetch(target);
      return;
    }
    await target.send('Page.enable');
    if (invocations.size > 0) await enableNetwork(target);
    await enableFetch(target);
  };
  const dispose = (): void => {
    if (boundPage) tabFences.delete(boundPage);
    if (registeredId !== undefined) registry?.unregister(registeredId, opener);
    for (const state of states.values()) state.removeListeners();
    for (const disposer of disposers) disposer();
    disposers.clear();
    states.clear();
    stopOwning();
    void session.detach().catch(() => undefined);
  };
  const detachTarget = (target: FenceTarget): void => {
    states.get(target)?.removeListeners();
    states.delete(target);
    if (target.parent && target.frameId !== undefined)
      states.get(target.parent)?.transferredFrames.delete(target.frameId);
    else if (!owner.isClosed()) {
      dispose();
      failInvocations(new Error('Browser navigation authority target detached'));
    }
    notify();
  };
  // CDPSession has no child-session factory: non-flat Target messages keep frame targets under this session.
  const initialization = new Set<Promise<void>>();
  const disposers = new Set<() => void>();
  const rootEvents = new EventEmitter();
  const rawSession = session;
  const rootTarget: FenceTarget = {
    events: rootEvents,
    send: (method, params) => rawSession.send(method, params),
  };
  for (const name of [
    'Network.requestWillBeSent',
    'Network.loadingFinished',
    'Network.loadingFailed',
    'Fetch.requestPaused',
    'Page.frameAttached',
    'Page.frameNavigated',
    'Page.frameStoppedLoading',
    'Page.frameRequestedNavigation',
    'Page.navigatedWithinDocument',
    'Page.frameDetached',
    'Target.attachedToTarget',
    'Target.receivedMessageFromTarget',
    'Target.detachedFromTarget',
  ]) {
    const forward = (payload: unknown): void => {
      rootEvents.emit(name, payload);
    };
    rawSession.on(name, forward);
    disposers.add(() => {
      rawSession.off(name, forward);
    });
  }
  // A main-frame navigation the page requested stays pending here until it commits, stops or its frame goes away.
  let requestSeq = 0;
  const requestedMain = new Map<number, string>();
  const openingTabs = new Map<object, number>();
  const onRequestedNavigation = (event: { frameId?: string; disposition?: string }): void => {
    if (event.frameId === undefined || event.frameId !== mainFrameId) return;
    if (event.disposition !== undefined && event.disposition !== 'currentTab') return;
    requestedMain.set(++requestSeq, event.frameId);
    notify();
  };
  const onRequestedNavigationEnded = (event: { frameId?: string; frame?: { id?: string } }): void => {
    const frameId = event.frameId ?? event.frame?.id;
    let ended = false;
    for (const [seq, requestedFrameId] of requestedMain)
      if (requestedFrameId === frameId) {
        requestedMain.delete(seq);
        ended = true;
      }
    if (ended) notify();
  };
  rootEvents.on('Page.frameRequestedNavigation', onRequestedNavigation);
  for (const name of [
    'Page.frameNavigated',
    'Page.navigatedWithinDocument',
    'Page.frameStoppedLoading',
    'Page.frameDetached',
  ]) {
    rootEvents.on(name, onRequestedNavigationEnded);
    disposers.add(() => {
      rootEvents.off(name, onRequestedNavigationEnded);
    });
  }
  disposers.add(() => {
    rootEvents.off('Page.frameRequestedNavigation', onRequestedNavigation);
    requestedMain.clear();
  });
  // Adapted from ego lite (MIT): src/page-model.ts
  const settle = async (sinceSeq: number, capMs: number): Promise<void> => {
    if (owner.isClosed()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<'cap'>((resolve) => {
      timer = setTimeout(() => {
        resolve('cap');
      }, capMs);
    });
    try {
      // CDP replies in order, so this drains the events the input caused synchronously.
      const barrier = Promise.all(
        [...states.keys()].map((target) =>
          answeredUnlessHeld(target, target.send('Runtime.evaluate', { expression: 'void 0', returnByValue: true })),
        ),
      ).then(
        () => 'answered' as const,
        (error: unknown) => {
          if (!owner.isClosed() && !isClosedTargetError(error))
            console.warn(`[browserclaw] could not settle the action: ${describeError(error)}`);
          return 'failed' as const;
        },
      );
      if ((await Promise.race([barrier, cap])) !== 'answered') return;
      const awaitingCommit = (): boolean =>
        !owner.isClosed() && [...requestedMain.keys(), ...openingTabs.values()].some((seq) => seq > sinceSeq);
      while (awaitingCommit()) {
        if ((await Promise.race([change.promise.then(() => 'changed' as const), cap])) === 'cap') return;
      }
    } finally {
      clearTimeout(timer);
    }
  };
  const bounded = async (operation: Promise<unknown>, ms: number, action: string): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation.then(
          () => true,
          (error: unknown) => {
            if (!owner.isClosed() && !isClosedTargetError(error))
              console.warn(`[browserclaw] could not ${action}: ${describeError(error)}`);
            return false;
          },
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const answers = (target: FenceTarget): Promise<boolean> =>
    bounded(
      target.send('Runtime.evaluate', { expression: '1', returnByValue: true }),
      RESPONSIVE_PROBE_MS,
      'probe the page',
    );
  // Adapted from ego lite (MIT): src/page-model.ts
  // These sessions were attached before the script ran, so recovery never waits on an attach to a busy renderer.
  const recoverExecution = async ({
    mayStopLoading,
    mayTerminate,
  }: TabExecutionRecoveryGate): Promise<{
    executionStopped: boolean;
    navigationStopped: boolean;
    pageResponsive: boolean;
  }> => {
    if (owner.isClosed()) return { executionStopped: false, navigationStopped: false, pageResponsive: false };
    const targets = [...states.keys()];
    // Chrome holds a target's renderer commands while its document is pending, so stop that document first.
    const pending = targets.filter((target) => states.get(target)?.documentPending() === true);
    const keepPending = pending.length > 0 && !mayStopLoading();
    const stops = await Promise.all(
      (keepPending ? [] : pending).map((target) =>
        bounded(target.send('Page.stopLoading'), RECOVERY_COMMAND_MS, 'stop loading'),
      ),
    );
    const navigationStopped = pending.some((target, index) => !target.parent && stops[index]);
    // A kept document holds its own target, so only the others can be probed or stopped.
    const reachable = keepPending ? targets.filter((target) => !pending.includes(target)) : targets;
    const responsive = await Promise.all(reachable.map(answers));
    const busy = reachable.filter((_, index) => !responsive[index]);
    if (busy.length === 0) return { executionStopped: false, navigationStopped, pageResponsive: !keepPending };
    if (!(await mayTerminate())) return { executionStopped: false, navigationStopped, pageResponsive: false };
    const terminated = await Promise.all(
      busy.map((target) =>
        bounded(target.send('Runtime.terminateExecution'), RECOVERY_COMMAND_MS, 'stop the running script'),
      ),
    );
    const recovered = await Promise.all(busy.map(answers));
    return {
      executionStopped: terminated.some(Boolean),
      navigationStopped,
      pageResponsive: !keepPending && recovered.every(Boolean),
    };
  };
  const onSessionClose = (): void => {
    rootEvents.emit('navigationDetached');
    detachTarget(rootTarget);
  };
  rawSession.on('close', onSessionClose);
  disposers.add(() => {
    rawSession.off('close', onSessionClose);
  });
  const adoptTarget = async (target: FenceTarget, isChild = false): Promise<void> => {
    const children = new Map<string, { target: FenceTarget; reject: (error: Error) => void }>();
    const onAttached = (event: AttachedTarget): void => {
      const events = new EventEmitter();
      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
      let nextId = 0;
      let detached = false;
      const reject = (error: Error): void => {
        if (detached) return;
        detached = true;
        for (const command of pending.values()) command.reject(error);
        pending.clear();
        events.emit('navigationDetached');
        detachTarget(child);
      };
      events.on('protocol', (message: { id?: number; result?: unknown; error?: { message: string } }) => {
        if (message.id === undefined) return;
        const command = pending.get(message.id);
        if (!command) return;
        pending.delete(message.id);
        if (message.error) command.reject(new Error(message.error.message));
        else command.resolve(message.result);
      });
      const child: FenceTarget = {
        events,
        parent: target,
        frameId: event.targetInfo.targetId,
        send: (method, params) => {
          if (detached) return Promise.reject(new Error('Navigation frame target detached'));
          const id = ++nextId;
          const result = new Promise<unknown>((resolve, rejectCommand) => {
            pending.set(id, { resolve, reject: rejectCommand });
          });
          target
            .send('Target.sendMessageToTarget', {
              sessionId: event.sessionId,
              message: JSON.stringify({ id, method, params }),
            })
            .catch((error: unknown) => {
              pending.get(id)?.reject(error);
              pending.delete(id);
            });
          return result;
        },
      };
      children.set(event.sessionId, { target: child, reject });
      standing.frameCommitted(event.targetInfo.targetId, event.targetInfo.url);
      const init = adoptTarget(child, true).catch((error: unknown) => {
        if (!detached) failInvocations(error);
      });
      initialization.add(init);
      notify();
      void init.then(() => {
        initialization.delete(init);
        notify();
      });
    };
    const onMessage = (event: TargetMessage): void => {
      const child = children.get(event.sessionId);
      if (!child) return;
      try {
        const parsed: unknown = JSON.parse(event.message);
        if (!isRecord(parsed)) throw new Error('Invalid navigation target protocol message');
        const message = {
          id: typeof parsed.id === 'number' ? parsed.id : undefined,
          method: typeof parsed.method === 'string' ? parsed.method : undefined,
          params: isRecord(parsed.params) ? parsed.params : undefined,
          result: parsed.result,
          error: isRecord(parsed.error)
            ? {
                message:
                  typeof parsed.error.message === 'string' ? parsed.error.message : 'Navigation target command failed',
              }
            : undefined,
        };
        child.target.events.emit('protocol', message);
        if (message.method !== undefined) child.target.events.emit(message.method, message.params);
      } catch (error) {
        failInvocations(error);
      }
    };
    const onDetached = (event: { sessionId: string }): void => {
      const child = children.get(event.sessionId);
      if (!child) return;
      children.delete(event.sessionId);
      child.reject(new Error('Navigation frame target detached'));
    };
    const removeListeners = (): void => {
      target.events.off('navigationDetached', onAncestorDetached);
      target.events.off('Target.attachedToTarget', onAttached);
      target.events.off('Target.receivedMessageFromTarget', onMessage);
      target.events.off('Target.detachedFromTarget', onDetached);
      for (const child of children.values()) child.reject(new Error('Navigation authority fence ended'));
    };
    const onAncestorDetached = (): void => {
      disposers.delete(removeListeners);
      for (const child of children.values()) child.reject(new Error('Navigation frame ancestor detached'));
      children.clear();
    };
    target.events.on('navigationDetached', onAncestorDetached);
    target.events.on('Target.attachedToTarget', onAttached);
    target.events.on('Target.receivedMessageFromTarget', onMessage);
    target.events.on('Target.detachedFromTarget', onDetached);
    disposers.add(removeListeners);
    await attachTarget(target);
    if (guardWorkers) {
      const protection = protectWorkers(target);
      if (birth && !target.parent) void protection.catch(failInvocations);
      else await protection;
    }
    await target.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
      filter: [{ type: 'iframe' }, { exclude: true }],
    });
    if (isChild) await target.send('Runtime.runIfWaitingForDebugger');
  };
  const onPageClose = (): void => {
    for (const state of states.values()) state.documents.clear();
    requestedMain.clear();
    dispose();
    notify();
  };
  let stopOwning = owner.onClose(onPageClose);
  const opener: PopupOpener = {
    interceptChild: (event) => {
      const { frameId, networkId } = event;
      if (!registry || frameId === undefined || frameId === mainFrameId || !standing.hasFrame(frameId)) return false;
      if (
        networkId !== undefined &&
        event.responseStatusCode === undefined &&
        event.responseErrorReason === undefined
      ) {
        const prior = handled.get(networkId);
        if (prior?.frameId === frameId && prior.url === event.request.url) {
          handled.delete(networkId);
          return false;
        }
      }
      return rootEvents.emit('Fetch.requestPaused', event, registry);
    },
    detached: () => !states.has(rootTarget),
    claimers: () => {
      const own = [...invocations].filter((invocation) => invocation.admitsDocuments());
      return own.length > 0 || !birth || committed ? own : birth.opener.claimers();
    },
    standingPolicy: () => standing.current(),
    reportClosedPopup: (error) => {
      if (warnedClosedPopup) return;
      warnedClosedPopup = true;
      console.warn(
        `[browserclaw] closed a tab the page opened to a blocked address (${error instanceof Error ? error.name : 'error'})`,
      );
    },
    notify,
    tabOpening: (tab) => {
      if (!openingTabs.has(tab)) openingTabs.set(tab, ++requestSeq);
    },
    tabSettled: (tab) => {
      if (openingTabs.delete(tab)) notify();
    },
  };
  if (birth) {
    const onCommitted = (event: { frame: { id: string; url: string } }): void => {
      if (event.frame.id !== mainFrameId || !/^https?:/i.test(event.frame.url)) return;
      committed = true;
      birth.onSettled();
    };
    const onStoppedLoading = (event: { frameId: string }): void => {
      if (event.frameId === mainFrameId) birth.onSettled();
    };
    rootEvents.on('Page.frameNavigated', onCommitted);
    rootEvents.on('Page.frameStoppedLoading', onStoppedLoading);
    disposers.add(() => {
      rootEvents.off('Page.frameNavigated', onCommitted);
      rootEvents.off('Page.frameStoppedLoading', onStoppedLoading);
      birth.onSettled();
    });
  }
  const register = async (targetId: string): Promise<void> => {
    if (!registry) return;
    registeredId = targetId;
    await registry.register(targetId, opener);
  };
  const ready = (async () => {
    if (birth) {
      mainFrameId = birth.targetId;
      await adoptTarget(rootTarget);
      await register(birth.targetId);
      return;
    }
    if (registry) {
      const own = options.targetId ?? (await readTargetId(rootTarget));
      if (own !== undefined) await register(own);
    }
    const tree = (await rootTarget.send('Page.getFrameTree')) as { frameTree: FrameTree };
    mainFrameId = tree.frameTree.frame.id;
    standing.seed(tree.frameTree);
    await adoptTarget(rootTarget);
  })();
  ready.catch(dispose);
  return {
    session: rootTarget,
    states,
    initialization,
    invocations,
    admitResource,
    async restrictWorkers() {
      guardWorkers = true;
      await Promise.all([...states.keys()].map(protectWorkers));
    },
    standing,
    ready,
    notify,
    opener,
    committed: () => committed,
    bind: (page: Page): void => {
      if (boundPage === page) return;
      stopOwning();
      owner = pageOwner(page);
      boundPage = page;
      stopOwning = owner.onClose(onPageClose);
      if (page.isClosed()) onPageClose();
    },
    changed: () => change.promise,
    answeredUnlessHeld,
    requestSeq: (): number => requestSeq,
    settle,
    recoverExecution,
    answers: (): Promise<boolean> => answers(rootTarget),
    untilReleased: async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          released,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error('Browser navigation interception was not released in time'));
            }, NAVIGATION_AUTHORITY_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    claim: () => {
      actionFocus ??= answeredUnlessHeld(
        rootTarget,
        rootTarget.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
      );
      return Promise.all([
        actionFocus,
        ...[...states.keys()].map((target) => answeredUnlessHeld(target, enableNetwork(target))),
      ]);
    },
    release: (): Promise<unknown> => {
      networkEnabled = new Map();
      actionFocus = undefined;
      released = Promise.allSettled(
        [...states.keys()].map((target) => answeredUnlessHeld(target, target.send('Network.disable'))),
      ).then(() => {
        for (const state of states.values()) {
          state.documents.clear();
          state.finishedDocuments.clear();
        }
      });
      return released;
    },
  };
}

export type NavigationAuthorityRelease = ((options?: {
  stopLoading?: boolean;
  handOffPendingDocuments?: boolean;
}) => Promise<unknown>) & {
  stopAdmittingDocuments: () => void;
  /** Wait for the renderer barrier and any main-frame navigation requested since install, at most `capMs`. Never rejects. */
  settle: (capMs: number) => Promise<void>;
};

const socketRoutes = new WeakMap<Page, Promise<void>>();

async function tabFenceFor(page: Page, policy: BrowserNavigationPolicyOptions): Promise<TabFence> {
  let fence = tabFences.get(page);
  if (!fence) {
    const registry = popupFenceRegistry(page);
    const session = (await newPageCdpSession(page)) as unknown as FenceSession;
    const targetId = registry?.hasBirthFences() === true ? await readTargetId(session) : undefined;
    fence = tabFences.get(page);
    const born = fence === undefined && targetId !== undefined ? registry?.takeBirthFence(targetId) : undefined;
    if (born) {
      born.bind(page);
      tabFences.set(page, born);
      fence = born;
    }
    if (fence) void session.detach().catch(() => undefined);
    else {
      fence = createTabFence(pageOwner(page), session, {
        page,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(registry ? { registry } : {}),
      });
      tabFences.set(page, fence);
    }
  }
  if (requiresWorkerGuard(policy)) await fence.restrictWorkers();
  if (!unrestrictedNetwork(policy) && typeof page.routeWebSocket === 'function') {
    let route = socketRoutes.get(page);
    if (!route) {
      route = page.routeWebSocket(/^wss?:/i, async (socket) => {
        const current = tabFences.get(page);
        try {
          if (!current) {
            await socket.close();
            return;
          }
          await current.admitResource(socket.url().replace(/^ws/i, 'http'));
          socket.connectToServer();
        } catch {
          await socket.close();
        }
      });
      socketRoutes.set(page, route);
    }
    await route;
  }
  return fence;
}

export async function ensureTabFence(page: Page, policy: BrowserNavigationPolicyOptions): Promise<void> {
  const fence = await tabFenceFor(page, policy);
  fence.standing.set(policy);
  await fence.ready;
}

export interface TabExecutionRecovery {
  /** A target did not answer and was told to stop its running script. */
  executionStopped: boolean;
  /** A main-frame document that had not committed was stopped. */
  navigationStopped: boolean;
  /** Every target answered a probe at the end. */
  pageResponsive: boolean;
}

export interface TabExecutionRecoveryGate {
  mayStopLoading: () => boolean;
  mayTerminate: () => Promise<boolean>;
}

export async function recoverTabExecution(page: Page, gate: TabExecutionRecoveryGate): Promise<TabExecutionRecovery> {
  const fence = tabFences.get(page);
  if (!fence) {
    console.warn('[browserclaw] could not stop the running script: the tab has no attached session');
    return { executionStopped: false, navigationStopped: false, pageResponsive: false };
  }
  return await fence.recoverExecution(gate);
}

/** True when the tab's main frame answers a probe; a tab without a fence counts as answering. */
export async function tabAnswers(page: Page): Promise<boolean> {
  const fence = tabFences.get(page);
  return fence === undefined || page.isClosed() ? true : await fence.answers();
}

export async function installNavigationAuthorityFence(
  page: Page,
  policy: BrowserNavigationPolicyOptions,
  onFailure: (error: unknown) => void,
  handleDocument?: FencedDocumentHandler,
): Promise<NavigationAuthorityRelease> {
  const tab = await tabFenceFor(page, policy);
  const { session, states, initialization, invocations, notify } = tab;
  const sinceSeq = tab.requestSeq();
  const inFlight = new Set<Promise<void>>();
  let closed = false;
  let failed = false;
  let admitting = true;
  const fail = (error: unknown): void => {
    failed = true;
    onFailure(error);
    notify();
  };
  const assertTargetCurrent = (): void => {
    if (closed || failed) throw new Error('Browser navigation authority fence is no longer admitting targets');
  };
  const invocation: FenceInvocation = {
    policy,
    handleDocument,
    inFlight,
    admitsDocuments: () => admitting,
    isOpen: () => !closed && !failed,
    fail,
    assertTargetCurrent,
  };
  invocations.add(invocation);
  tab.standing.set(policy);
  // Later documents go to the standing policy, so a page that keeps asking cannot hold a finished action open.
  const stopAdmittingDocuments = (): void => {
    admitting = false;
  };
  const cleanUp = async (options: Parameters<NavigationAuthorityRelease>[0] = {}): Promise<unknown> => {
    stopAdmittingDocuments();
    const deadline = createDeferred<never>();
    const timer = setTimeout(() => {
      deadline.reject(new Error('Browser navigation did not settle before authority cleanup'));
    }, NAVIGATION_AUTHORITY_TIMEOUT_MS);
    const bounded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, deadline.promise]);
    const stopLoading = async (): Promise<void> => {
      if (!page.isClosed()) {
        await bounded(session.send('Page.stopLoading'));
        for (const state of states.values()) state.documents.clear();
        notify();
      }
    };
    const drain = async (): Promise<void> => {
      while (!page.isClosed() && (inFlight.size > 0 || initialization.size > 0))
        await bounded(Promise.allSettled([...inFlight, ...initialization]));
    };
    try {
      await bounded(tab.answeredUnlessHeld(session, session.send('Runtime.evaluate', { expression: 'void 0' })));
      let stopped = false;
      for (;;) {
        const changed = tab.changed();
        if (!stopped && options.stopLoading === true) {
          await stopLoading();
          stopped = true;
        }
        const documentsPending =
          options.handOffPendingDocuments !== true && [...states.values()].some((state) => state.documents.size > 0);
        if (failed || page.isClosed() || (!documentsPending && inFlight.size === 0 && initialization.size === 0)) break;
        await bounded(changed);
      }
      closed = true;
      if (failed) await stopLoading();
      await drain();
      if (failed) {
        await stopLoading();
        await drain();
      }
      invocations.delete(invocation);
      notify();
      if (invocations.size === 0) await bounded(tab.release());
      return undefined;
    } catch (error) {
      closed = true;
      if (page.isClosed()) {
        invocations.delete(invocation);
        notify();
        return undefined;
      }
      // The caller receives this as the release result, so an action error keeps precedence over it.
      failed = true;
      notify();
      for (const state of states.values()) state.documents.clear();
      // A closed invocation left here would refuse every later document on the tab.
      invocations.delete(invocation);
      notify();
      if (invocations.size === 0) void tab.release();
      return error;
    } finally {
      clearTimeout(timer);
    }
  };
  const release: NavigationAuthorityRelease = Object.assign(cleanUp, {
    stopAdmittingDocuments,
    settle: (capMs: number) => tab.settle(sinceSeq, capMs),
  });
  let claimed = false;
  try {
    await tab.ready;
    await tab.untilReleased();
    claimed = true;
    await tab.claim();
    while (initialization.size > 0) await Promise.all(initialization);
    assertTargetCurrent();
  } catch (error) {
    fail(error);
    if (claimed) await release();
    else {
      invocations.delete(invocation);
      notify();
    }
    throw error;
  }
  return release;
}
