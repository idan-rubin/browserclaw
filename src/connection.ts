import http from 'node:http';
import https from 'node:https';

import type { Browser, Page, Frame, CDPSession } from 'playwright-core';

import { raceWithAbort } from './abort.js';
import { cdpNetworkLogs } from './cdp-network-log.js';
import { closeCdpSocket, fetchCdpJson, openPinnedCdpSocket, sendCdpCommand, type CdpEndpoint } from './cdp-network.js';
import { CdpRateLimitError } from './cdp-rate-limit.js';
import { newPageCdpSession } from './cdp-session.js';
import { connectOverPinnedCdp } from './cdp-transport.js';
import {
  getChromeWebSocketEndpoint,
  isWebSocketUrl,
  normalizeCdpHttpBaseForJsonEndpoints,
  normalizeCdpWsUrl,
  isLoopbackHost,
  hasProxyEnvConfigured,
  isCdpUrlProxyRouted,
} from './chrome-launcher.js';
import { connectionOwner } from './connection-operation.js';
import { BrowserTabNotFoundError, UnresponsiveCdpTargetError } from './errors.js';
import { pageTargetId } from './page-target.js';
import {
  ensurePageState,
  observeBrowser,
  guardHeadlessContext,
  markHeadlessBrowser,
  setDialogHandlerOnPage,
  type ObserveOptions,
} from './page-utils.js';
import { normalizeCdpUrl } from './ref-resolver.js';
import {
  BrowserCdpEndpointBlockedError,
  InvalidBrowserNavigationUrlError,
  assertCdpEndpointAllowed,
  resolveCdpEndpointPin,
  cdpEndpointAuthority,
  describeCdpEndpointForError,
  getHeadersWithAuth,
  scopeCdpPolicyToConfiguredEndpoint,
  stripUrlCredentials,
  assertBrowserNavigationResultAllowed,
  withBrowserNavigationPolicy,
} from './security.js';
import { withSnapshotFrameGuard } from './snapshot/capture-guard.js';
import type { DialogHandler, SsrfPolicy } from './types.js';

export { pageTargetId } from './page-target.js';

// Re-export everything from sub-modules so existing `import … from './connection.js'`
// paths keep working. When adding a public function to page-utils or ref-resolver,
// add a corresponding re-export here — otherwise downstream imports break silently.
export {
  ensurePageState,
  ensureContextState,
  observeContext,
  findNetworkRequestById,
  bumpUploadArmId,
  bumpDialogArmId,
  bumpDownloadArmId,
  toAIFriendlyError,
  normalizeTimeoutMs,
  truncateUtf16Safe,
} from './page-utils.js';

export {
  refRegistryFor,
  parseRoleRef,
  requireRef,
  requireRefOrSelector,
  resolveInteractionTimeoutMs,
  resolveBoundedDelayMs,
  resolveRefLocator,
  createActionDeadline,
  interactionDeadline,
  raceDeadline,
} from './ref-resolver.js';
export type { ActionDeadline } from './ref-resolver.js';

// ── Errors ──

export {
  AmbiguousTargetError,
  BrowserTabNotFoundError,
  StaleRefError,
  SnapshotHydrationError,
  NavigationRaceError,
  UnresponsiveCdpTargetError,
  UnknownOptionError,
  TargetNotFoundError,
  EvaluateTimeoutError,
  FieldValueRejectedError,
  LoadStateTimeoutError,
  NavigationTimeoutError,
} from './errors.js';

/**
 * Page extended with Playwright's AI-snapshot APIs.
 *
 * Playwright <1.59 exposed `_snapshotForAI` on the client Page class; Playwright >=1.59
 * removed it and promoted the capability to `ariaSnapshot({ mode: 'ai' })`.
 * We keep both shapes here and pick whichever is available at runtime.
 */
export type PageWithAI = Page & {
  _snapshotForAI?: (opts: { timeout: number }) => Promise<{ full?: string }>;
  ariaSnapshot?: (opts: { timeout?: number; mode?: string; boxes?: boolean; signal?: AbortSignal }) => Promise<string>;
};

/**
 * Take an AI-mode snapshot using whichever API the installed playwright-core exposes.
 * Returns the raw snapshot text (the `e1`/`e2` ref-style aria tree). `boxes` adds
 * `[box=x,y,w,h]` to each element line; the legacy API ignores `boxes` and `signal`.
 */
export async function takeAiSnapshotText(
  page: Page,
  timeoutMs: number,
  opts: { boxes?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const pageWithAI = page as PageWithAI;
  if (typeof pageWithAI._snapshotForAI === 'function') {
    const result = await pageWithAI._snapshotForAI({ timeout: timeoutMs });
    return result.full ?? '';
  }
  if (typeof pageWithAI.ariaSnapshot === 'function') {
    return await pageWithAI.ariaSnapshot({
      timeout: timeoutMs,
      mode: 'ai',
      ...(opts.boxes === true ? { boxes: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }
  throw new Error(
    'AI snapshot API not available. Install playwright-core >=1.50 (uses _snapshotForAI) or >=1.59 (uses ariaSnapshot with mode: "ai").',
  );
}

async function fetchJsonForCdp(
  url: string,
  timeoutMs: number,
  ssrfPolicy: SsrfPolicy | undefined,
  configuredUrl: string,
  token: string | undefined,
): Promise<unknown> {
  try {
    const headers = bearerHeadersFor(configuredUrl, url, token);
    return await fetchCdpJson(url, { timeoutMs, ssrfPolicy, configuredUrl, ...(headers ? { headers } : {}) });
  } catch {
    if (process.env.DEBUG !== undefined && process.env.DEBUG !== '')
      console.warn(`[browserclaw] CDP discovery request to ${describeCdpEndpointForError(url)} failed`);
    return null;
  }
}

function appendCdpPath(cdpUrl: string, cdpPath: string): string {
  try {
    const url = new URL(cdpUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}${cdpPath.startsWith('/') ? cdpPath : `/${cdpPath}`}`;
    return url.toString();
  } catch {
    return `${cdpUrl.replace(/\/$/, '')}${cdpPath}`;
  }
}

// ── CDP Session Helpers ──

/**
 * Run a function with a scoped Playwright CDP session, detaching when done.
 */
export async function withPlaywrightPageCdpSession<T>(
  page: Page,
  fn: (session: CDPSession) => Promise<T>,
  timeoutMs = 10_000,
  frame?: Frame,
  onSharedFrame?: () => Promise<T>,
): Promise<T> {
  let session: CDPSession | undefined;
  let expired = false;
  const isExpired = (): boolean => expired;
  let detach: Promise<void> | undefined;
  const releaseSession = (): Promise<void> | undefined => {
    if (session) detach ??= session.detach().catch(() => undefined);
    return detach;
  };
  const operation = (async () => {
    let ownerFrame = frame;
    for (;;) {
      try {
        session = await newPageCdpSession(page, ownerFrame ?? page);
        break;
      } catch (error) {
        if (!ownerFrame || !(error instanceof Error) || !error.message.includes('does not have a separate CDP session'))
          throw error;
        if (isExpired()) throw error;
        if (onSharedFrame) return await onSharedFrame();
        ownerFrame = ownerFrame.parentFrame() ?? undefined;
      }
    }
    try {
      if (isExpired()) throw new Error('Page CDP operation has already expired.');
      return await fn(session);
    } finally {
      await releaseSession();
    }
  })();
  try {
    return await withOperationTimeout(operation, timeoutMs, 'Page CDP operation');
  } finally {
    expired = true;
    void releaseSession();
  }
}

async function withOperationTimeout<T>(task: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            reject(new Error(`${label} timed out.`));
          },
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a function with a page-scoped CDP client.
 */
export async function withPageScopedCdpClient<T>(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  timeoutMs?: number;
  frame?: Frame;
  fn: (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>;
}): Promise<T> {
  return await withPlaywrightPageCdpSession(
    opts.page,
    async (session) => opts.fn((method, params) => session.send(method as Parameters<CDPSession['send']>[0], params)),
    opts.timeoutMs,
    opts.frame,
  );
}

// ── NO_PROXY Lease Manager (for loopback CDP URLs) ──

const LOOPBACK_ENTRIES = 'localhost,127.0.0.1,[::1]';

function noProxyValueCoversLocalhost(value: string | undefined): boolean {
  const entries = new Set(
    (value ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  return entries.has('localhost') && entries.has('127.0.0.1') && (entries.has('[::1]') || entries.has('::1'));
}

function noProxyAlreadyCoversLocalhost(): boolean {
  return noProxyValueCoversLocalhost(process.env.NO_PROXY) && noProxyValueCoversLocalhost(process.env.no_proxy);
}

function appendLoopbackEntries(value: string | undefined): string {
  return value !== undefined && value !== '' ? `${value},${LOOPBACK_ENTRIES}` : LOOPBACK_ENTRIES;
}

function isLoopbackCdpUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

// Every overlapping operation owns a lease; restoring on an earlier completion
// would expose the remaining caller's loopback traffic to its configured proxy.
let noProxyLeaseCount = 0;
let noProxySnapshot: { upper?: string; lower?: string; appliedUpper: string; appliedLower: string } | undefined;

/**
 * Scoped NO_PROXY bypass for loopback CDP URLs.
 * Restores after the final lease, without overwriting external environment changes.
 */
export async function withNoProxyForCdpUrl<T>(url: string, fn: () => Promise<T>): Promise<T> {
  if (!isLoopbackCdpUrl(url) || !hasProxyEnvConfigured()) return fn();

  if (noProxyLeaseCount === 0 && !noProxyAlreadyCoversLocalhost()) {
    const upper = process.env.NO_PROXY;
    const lower = process.env.no_proxy;
    const appliedUpper = appendLoopbackEntries(upper ?? lower);
    const appliedLower = appendLoopbackEntries(lower ?? upper);
    noProxySnapshot = { upper, lower, appliedUpper, appliedLower };
    process.env.NO_PROXY = appliedUpper;
    process.env.no_proxy = appliedLower;
  }
  noProxyLeaseCount += 1;
  try {
    return await fn();
  } finally {
    noProxyLeaseCount -= 1;
    if (noProxyLeaseCount === 0 && noProxySnapshot) {
      const snapshot = noProxySnapshot;
      noProxySnapshot = undefined;
      if (process.env.NO_PROXY === snapshot.appliedUpper) {
        if (snapshot.upper !== undefined) process.env.NO_PROXY = snapshot.upper;
        else delete process.env.NO_PROXY;
      }
      if (process.env.no_proxy === snapshot.appliedLower) {
        if (snapshot.lower !== undefined) process.env.no_proxy = snapshot.lower;
        else delete process.env.no_proxy;
      }
    }
  }
}

/** HTTP agent that never uses a proxy — for localhost CDP connections. */
const directHttpAgent = new http.Agent();
const directHttpsAgent = new https.Agent();

/**
 * Returns a plain (non-proxy) agent for WebSocket or HTTP connections
 * when the target is a loopback address. Returns `undefined` otherwise.
 */
export function getDirectAgentForCdp(url: string): http.Agent | https.Agent | undefined {
  try {
    const parsed = new URL(url);
    if (isLoopbackHost(parsed.hostname)) {
      return parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? directHttpsAgent : directHttpAgent;
    }
  } catch {
    // url is not a valid URL string — return undefined (no direct agent)
  }
  return undefined;
}

// ── Auth Headers ──

/**
 * Resolve auth headers for a CDP endpoint URL.
 * Supports URL credentials (user:pass@host).
 */
export { getHeadersWithAuth, stripUrlCredentials } from './security.js';

// ── Persistent Connection Cache ──

interface CachedConnection {
  endpointPolicy?: SsrfPolicy;
  dial?: { endpoint: CdpEndpoint; policyKey: string };
  browser: Browser;
  cdpUrl: string;
  onDisconnected?: () => void;
  authToken?: string;
}

interface ConnectionAttempt {
  cancelled: boolean;
  retired?: CachedConnection;
  browser?: Browser;
}

interface PendingConnection {
  waiters: number;
  attempt: ConnectionAttempt;
  promise: Promise<CachedConnection>;
  authToken: string | undefined;
}

const cachedByCdpUrl = new Map<string, CachedConnection>();
const connectingByCdpUrl = new Map<string, PendingConnection>();
const retainedClosingByCdpUrl = new Map<string, Set<CachedConnection>>();
const closeConnectionPromises = new WeakMap<CachedConnection, Promise<void>>();
const PLAYWRIGHT_CONNECTION_CLOSE_TIMEOUT_MS = 2000;
const stealthByCdpUrl = new Map<string, boolean>();
// Remembered per-URL so reconnects re-run assertCdpEndpointAllowed even when
// the action function chain doesn't thread a policy through. Closes the
// DNS-rebinding window between connect attempts.
const lastPolicyByCdpUrl = new Map<string, SsrfPolicy>();
// While a handle is open on an endpoint, the endpoint keeps the credentials its first connection was made with: a token, or none.
interface EndpointSession {
  token: string | undefined;
}
const sessionByCdpUrl = new Map<string, EndpointSession>();
const OTHER_CREDENTIALS_MESSAGE =
  'Another handle in this process is open on this endpoint with different credentials. Stop it first, or pass the same authToken.';
const SESSION_ENDED_MESSAGE = 'The browser handle this operation belongs to was stopped before it could reconnect.';

// A saved token goes only to the configured endpoint's own authority, and never over credentials a URL carries.
function bearerHeadersFor(
  cdpUrl: string,
  dialUrl: string,
  token: string | undefined,
): Record<string, string> | undefined {
  if (token === undefined) return undefined;
  if (stripUrlCredentials(cdpUrl) !== cdpUrl || stripUrlCredentials(dialUrl) !== dialUrl) return undefined;
  if (!URL.canParse(cdpUrl) || !URL.canParse(dialUrl)) return undefined;
  if (cdpEndpointAuthority(dialUrl) !== cdpEndpointAuthority(cdpUrl)) return undefined;
  return { Authorization: `Bearer ${token}` };
}
interface ConnectionLeaseState {
  credentials?: EndpointSession;
  records: Set<{ browser?: Browser }>;
  transferable: Set<Browser>;
}

const connectionLeasesByCdpUrl = new Map<string, ConnectionLeaseState>();
const leaseRetirements = new Map<string, Promise<void>>();

function markBrowserForLeaseTransfer(normalized: string, browser: Browser): void {
  const state = connectionLeasesByCdpUrl.get(normalized);
  if (state && [...state.records].some((record) => record.browser === browser)) state.transferable.add(browser);
}

function transferBrowserLeases(normalized: string, successor: Browser): void {
  const state = connectionLeasesByCdpUrl.get(normalized);
  if (!state) return;
  for (const record of state.records) {
    if (record.browser && state.transferable.has(record.browser)) record.browser = successor;
  }
  state.transferable.clear();
}

/** A BrowserClaw handle owns one lease on the adapter it actually connected to. */
export function acquireBrowserConnectionLease(
  cdpUrl: string,
  credentials?: { authToken?: string },
): {
  endpoint: string;
  signal: AbortSignal;
  bind: (browser: Browser) => void;
  release: (reason?: string) => Promise<boolean>;
} {
  const normalized = normalizeCdpUrl(cdpUrl);
  const state: ConnectionLeaseState = connectionLeasesByCdpUrl.get(normalized) ?? {
    records: new Set<{ browser?: Browser }>(),
    transferable: new Set<Browser>(),
  };
  if (credentials) {
    const token = credentials.authToken === '' ? undefined : credentials.authToken;
    const existing = state.credentials ?? sessionByCdpUrl.get(normalized);
    if (existing && existing.token !== token) throw new Error(OTHER_CREDENTIALS_MESSAGE);
    state.credentials = { token };
  }
  connectionLeasesByCdpUrl.set(normalized, state);
  const record: { browser?: Browser } = {};
  state.records.add(record);
  const controller = new AbortController();
  return {
    endpoint: normalized,
    signal: controller.signal,
    bind: (connected) => {
      if (controller.signal.aborted || record.browser)
        throw new Error('Browser connection lease is already bound or released.');
      record.browser = connected;
    },
    release: async (reason = SESSION_ENDED_MESSAGE) => {
      if (controller.signal.aborted) return false;
      controller.abort(new Error(reason));
      state.records.delete(record);
      const browser = record.browser;
      const shouldRetire =
        [...state.records].every((active) => active.browser !== undefined) &&
        (browser
          ? ![...state.records].some((active) => active.browser === browser) &&
            cachedByCdpUrl.get(normalized)?.browser === browser
          : state.records.size === 0);
      // With no handle left, a re-dial still in flight would cache a browser nobody can close.
      const orphanedRedial = state.records.size === 0 && connectingByCdpUrl.has(normalized);
      if (state.records.size === 0 && connectionLeasesByCdpUrl.get(normalized) === state) {
        delete state.credentials;
        connectionLeasesByCdpUrl.delete(normalized);
        lastPolicyByCdpUrl.delete(normalized);
        sessionByCdpUrl.delete(normalized);
      }
      if (!shouldRetire && !orphanedRedial) return false;
      const retiring = closePlaywrightBrowserConnection({ cdpUrl: normalized });
      leaseRetirements.set(normalized, retiring);
      try {
        await retiring;
      } finally {
        if (leaseRetirements.get(normalized) === retiring) leaseRetirements.delete(normalized);
      }
      return true;
    },
  };
}

/** Validate a selected document before any caller can read or interact with it. */
export async function assertSelectedPageAllowed(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<void> {
  opts.signal?.throwIfAborted();
  const check = async () => {
    try {
      await assertBrowserNavigationResultAllowed({
        url: opts.page.url(),
        ...withBrowserNavigationPolicy(opts.ssrfPolicy, {
          browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
        }),
      });
    } catch (error) {
      if (error instanceof InvalidBrowserNavigationUrlError) {
        await quarantineBlockedTarget(opts);
      }
      throw error;
    }
  };
  // A caller abort must not discard a later denial for the selected document.
  await raceWithAbort(check(), opts.signal);
}

export function getStealthEnabledForCdpUrl(cdpUrl: string): boolean {
  return stealthByCdpUrl.get(normalizeCdpUrl(cdpUrl)) ?? false;
}

// Only operations for the same endpoint need serialization.
const connectionLocks = new Map<string, Promise<void>>();

async function withConnectionLock<T>(normalized: string, fn: () => Promise<T>): Promise<T> {
  const prev = connectionLocks.get(normalized) ?? Promise.resolve();
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  let release: () => void = () => {};
  const current = new Promise<void>((r) => {
    release = r;
  });
  connectionLocks.set(normalized, current);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (connectionLocks.get(normalized) === current) connectionLocks.delete(normalized);
  }
}

// ── Blocked Target Tracking ──

export class BlockedBrowserTargetError extends Error {
  constructor() {
    super('Browser target is unavailable after SSRF policy blocked its navigation.');
    this.name = 'BlockedBrowserTargetError';
  }
}

const MAX_BLOCKED_TARGETS = 200;
const blockedTargetsByCdpUrl = new Map<string, Set<string>>();
const blockedPageRefsByCdpUrl = new Map<string, WeakMap<Page, Set<string>>>();

function blockedPolicyKey(policy?: SsrfPolicy): string {
  return JSON.stringify(Object.entries(policy ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

function blockedTargetKey(cdpUrl: string, targetId: string): string {
  return `${normalizeCdpUrl(cdpUrl)}::${targetId}`;
}

export function isBlockedTarget(cdpUrl: string, targetId?: string, ssrfPolicy?: SsrfPolicy): boolean {
  const normalized = targetId?.trim() ?? '';
  if (normalized === '') return false;
  return blockedTargetsByCdpUrl.get(blockedTargetKey(cdpUrl, normalized))?.has(blockedPolicyKey(ssrfPolicy)) ?? false;
}

export function markTargetBlocked(cdpUrl: string, targetId?: string, ssrfPolicy?: SsrfPolicy): void {
  const normalized = targetId?.trim() ?? '';
  if (normalized === '') return;
  const key = blockedTargetKey(cdpUrl, normalized);
  const policies = blockedTargetsByCdpUrl.get(key) ?? new Set<string>();
  policies.add(blockedPolicyKey(ssrfPolicy));
  blockedTargetsByCdpUrl.set(key, policies);
  // Evict oldest entries if the set grows too large
  if (blockedTargetsByCdpUrl.size > MAX_BLOCKED_TARGETS) {
    const first = blockedTargetsByCdpUrl.keys().next();
    if (first.done !== true) blockedTargetsByCdpUrl.delete(first.value);
  }
}

export function clearBlockedTarget(cdpUrl: string, targetId?: string): void {
  const normalized = targetId?.trim() ?? '';
  if (normalized === '') return;
  blockedTargetsByCdpUrl.delete(blockedTargetKey(cdpUrl, normalized));
}

function hasBlockedTargetsForCdpUrl(cdpUrl: string, ssrfPolicy?: SsrfPolicy): boolean {
  const prefix = `${normalizeCdpUrl(cdpUrl)}::`;
  for (const [key, policies] of blockedTargetsByCdpUrl) {
    if (key.startsWith(prefix) && policies.has(blockedPolicyKey(ssrfPolicy))) return true;
  }
  return false;
}

function clearBlockedTargetsForCdpUrl(cdpUrl?: string): void {
  if (cdpUrl === undefined) {
    blockedTargetsByCdpUrl.clear();
    return;
  }
  const prefix = `${normalizeCdpUrl(cdpUrl)}::`;
  for (const key of blockedTargetsByCdpUrl.keys()) {
    if (key.startsWith(prefix)) blockedTargetsByCdpUrl.delete(key);
  }
}

function blockedPageRefsForCdpUrl(cdpUrl: string): WeakMap<Page, Set<string>> {
  const normalized = normalizeCdpUrl(cdpUrl);
  const existing = blockedPageRefsByCdpUrl.get(normalized);
  if (existing) return existing;
  const created = new WeakMap<Page, Set<string>>();
  blockedPageRefsByCdpUrl.set(normalized, created);
  return created;
}

export function isBlockedPageRef(cdpUrl: string, page: Page, ssrfPolicy?: SsrfPolicy): boolean {
  return blockedPageRefsByCdpUrl.get(normalizeCdpUrl(cdpUrl))?.get(page)?.has(blockedPolicyKey(ssrfPolicy)) ?? false;
}

export function markPageRefBlocked(cdpUrl: string, page: Page, ssrfPolicy?: SsrfPolicy): void {
  const refs = blockedPageRefsForCdpUrl(cdpUrl);
  const policies = refs.get(page) ?? new Set<string>();
  policies.add(blockedPolicyKey(ssrfPolicy));
  refs.set(page, policies);
}

export async function quarantineBlockedTarget(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  markPageRefBlocked(opts.cdpUrl, opts.page, opts.ssrfPolicy);
  const targetId = (await pageTargetId(opts.page).catch(() => null)) ?? opts.targetId;
  if (targetId !== undefined && targetId !== '') markTargetBlocked(opts.cdpUrl, targetId, opts.ssrfPolicy);
}

function clearBlockedPageRefsForCdpUrl(cdpUrl?: string): void {
  if (cdpUrl === undefined) {
    blockedPageRefsByCdpUrl.clear();
    return;
  }
  blockedPageRefsByCdpUrl.delete(normalizeCdpUrl(cdpUrl));
}

export function clearBlockedPageRef(cdpUrl: string, page: Page): void {
  blockedPageRefsByCdpUrl.get(normalizeCdpUrl(cdpUrl))?.delete(page);
}

// ── Dialog Handler ──

/**
 * Set or clear a persistent dialog handler for a page.
 * When set, this handler is called for every dialog that is not covered by armDialog().
 * Pass `undefined` to clear the handler and restore default auto-dismiss.
 */
export async function setDialogHandler(opts: {
  cdpUrl: string;
  targetId?: string;
  handler?: DialogHandler;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  setDialogHandlerOnPage(page, opts.handler);
}

// ── Connect to Browser ──

/** Keep failed or slow adapter closes reachable so a later close can retry them. */
function closeTrackedConnection(connection: CachedConnection): Promise<void> {
  const existing = closeConnectionPromises.get(connection);
  if (existing) return existing;
  const retained = retainedClosingByCdpUrl.get(connection.cdpUrl) ?? new Set<CachedConnection>();
  retained.add(connection);
  retainedClosingByCdpUrl.set(connection.cdpUrl, retained);
  const closing = Promise.resolve()
    .then(() => connection.browser.close())
    .then(
      () => {
        retained.delete(connection);
        if (retained.size === 0 && retainedClosingByCdpUrl.get(connection.cdpUrl) === retained)
          retainedClosingByCdpUrl.delete(connection.cdpUrl);
      },
      (error: unknown) => {
        closeConnectionPromises.delete(connection);
        throw error;
      },
    );
  closeConnectionPromises.set(connection, closing);
  return closing;
}

function takeCachedConnection(normalized: string, expectedBrowser?: Browser): CachedConnection | undefined {
  const connection = cachedByCdpUrl.get(normalized);
  if (expectedBrowser && connection?.browser !== expectedBrowser) return undefined;
  cachedByCdpUrl.delete(normalized);
  const pending = connectingByCdpUrl.get(normalized);
  if (pending) pending.attempt.cancelled = true;
  connectingByCdpUrl.delete(normalized);
  if (connection?.onDisconnected) connection.browser.off('disconnected', connection.onDisconnected);
  return connection;
}

export function evictStaleConnection(cdpUrl: string, expectedBrowser: Browser): void {
  const normalized = normalizeCdpUrl(cdpUrl);
  if (connectionOwner(normalized)?.signal.aborted !== true) retireStaleAdapter(normalized, expectedBrowser);
}

function retireStaleAdapter(normalized: string, expectedBrowser: Browser): void {
  const connection = takeCachedConnection(normalized, expectedBrowser);
  if (connection) markBrowserForLeaseTransfer(normalized, expectedBrowser);
  if (connection) void closeTrackedConnection(connection).catch(() => undefined);
}

async function awaitPendingConnection(
  normalized: string,
  pending: PendingConnection,
  signal?: AbortSignal,
): Promise<CachedConnection> {
  pending.waiters++;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
  });
  try {
    return await Promise.race([pending.promise, aborted]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    pending.waiters--;
    // Only retire an unfinished attempt when its last waiter cancels.
    if (signal?.aborted === true && pending.waiters === 0 && connectingByCdpUrl.get(normalized) === pending) {
      pending.attempt.cancelled = true;
      connectingByCdpUrl.delete(normalized);
      if (pending.attempt.browser) retireStaleAdapter(normalized, pending.attempt.browser);
    }
  }
}

async function isHeadlessChromium(browser: Browser): Promise<boolean> {
  let session: CDPSession | undefined;
  let settled = false;
  const isSettled = (): boolean => settled;
  const release = (): void => {
    void session?.detach().catch(() => undefined);
  };
  try {
    return await withOperationTimeout(
      (async () => {
        session = await browser.newBrowserCDPSession();
        if (isSettled()) {
          release();
          return false;
        }
        const { commandLine } = await session.send('SystemInfo.getInfo');
        return (
          commandLine.split(/\s+/).some((arg) => /^['"]?--headless(?:=.*)?['"]?$/i.test(arg)) ||
          /(?:^["']?|[\\/])(?:chrome-headless-shell|headless_shell)(?:\.exe)?(?=\s|$|["'])/i.test(commandLine)
        );
      })(),
      5000,
      'Browser launch mode detection',
    );
  } catch {
    console.warn(
      '[browserclaw] Could not read the browser launch mode. If headless, passkey requests may block clicks and keys; use a headed profile for such sites.',
    );
    return false;
  } finally {
    settled = true;
    release();
  }
}

/** Snapshot ownership before awaiting anything; never collect a later successor. */
function retireConnectionExact(normalized: string): Promise<void> {
  const pending = connectingByCdpUrl.get(normalized);
  const connection = takeCachedConnection(normalized);
  const captured = new Set(retainedClosingByCdpUrl.get(normalized));
  if (connection) captured.add(connection);
  const closing = [...captured].map(closeTrackedConnection);
  if (pending) {
    closing.push(
      pending.promise.then(
        async (connected) => closeTrackedConnection(connected),
        async () => {
          if (pending.attempt.retired) await closeTrackedConnection(pending.attempt.retired);
        },
      ),
    );
  }
  return withOperationTimeout(
    Promise.allSettled(closing).then((results) => {
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }),
    PLAYWRIGHT_CONNECTION_CLOSE_TIMEOUT_MS,
    'Playwright adapter disconnect',
  );
}

export async function connectBrowser(
  cdpUrl: string,
  authToken?: string,
  ssrfPolicy?: SsrfPolicy,
  observeOptions?: ObserveOptions,
  signal?: AbortSignal,
  credentials: 'saved' | 'own' = 'saved',
): Promise<CachedConnection> {
  signal?.throwIfAborted();
  const normalized = normalizeCdpUrl(cdpUrl);
  const ownToken = authToken !== undefined && authToken !== '' ? authToken : undefined;
  const owner = credentials === 'saved' && ownToken === undefined ? connectionOwner(normalized) : undefined;
  const bringsCredentials = owner === undefined;
  const ownerSignal = owner?.signal;
  if (ownerSignal) {
    signal = signal ? AbortSignal.any([ownerSignal, signal]) : ownerSignal;
    signal.throwIfAborted();
  }
  const sessionAtStart = sessionByCdpUrl.get(normalized);
  // An open handle's call never outlives the session it began in, even if a new handle has opened another since.
  const sessionEnded = (): boolean =>
    !bringsCredentials && sessionAtStart !== undefined && sessionByCdpUrl.get(normalized) !== sessionAtStart;
  const assertSameSession = (): void => {
    if (sessionEnded()) throw new Error(SESSION_ENDED_MESSAGE);
    const session = sessionByCdpUrl.get(normalized);
    if (bringsCredentials && session !== undefined && session.token !== ownToken)
      throw new Error(OTHER_CREDENTIALS_MESSAGE);
  };
  await leaseRetirements.get(normalized)?.catch(() => undefined);
  assertSameSession();
  signal?.throwIfAborted();
  const wantsStealth = observeOptions?.stealth === true;

  // Only return a cached connection once its initialization has completed.
  // A new client presents only its own token; a re-dial for an open handle reuses the session's.
  const tokenToDial = (): string | undefined => (bringsCredentials ? ownToken : sessionByCdpUrl.get(normalized)?.token);
  let dialToken = tokenToDial();
  const effectivePolicy =
    owner?.cdpPolicy ?? ssrfPolicy ?? (bringsCredentials ? {} : lastPolicyByCdpUrl.get(normalized)) ?? {};
  const policyKey = blockedPolicyKey(effectivePolicy);
  const observeCached = async (connected: CachedConnection): Promise<CachedConnection> => {
    const dial = connected.dial;
    if (dial && dial.policyKey !== policyKey) {
      await resolveCdpEndpointPin(normalized, effectivePolicy, undefined, signal);
      const allowed = await resolveCdpEndpointPin(
        dial.endpoint.url,
        scopeCdpPolicyToConfiguredEndpoint(normalized, effectivePolicy),
        { source: 'discovered', configuredUrl: normalized },
        signal,
      );
      if (dial.endpoint.addresses?.every((address) => allowed.addresses.includes(address)) !== true)
        throw new BrowserCdpEndpointBlockedError('CDP endpoint blocked: cached socket addresses changed');
      assertSameSession();
      signal?.throwIfAborted();
    }
    if (wantsStealth) {
      await observeBrowser(connected.browser, { stealth: true });
      if (cachedByCdpUrl.get(normalized) === connected) stealthByCdpUrl.set(normalized, true);
    }
    return connected;
  };
  const existing_cached = cachedByCdpUrl.get(normalized);
  if (
    existing_cached &&
    !connectingByCdpUrl.has(normalized) &&
    (!bringsCredentials || existing_cached.authToken === dialToken)
  )
    return await observeCached(existing_cached);
  const configuredPin = await resolveCdpEndpointPin(normalized, effectivePolicy, undefined, signal);
  signal?.throwIfAborted();

  const dialHeaders = (targetUrl: string): Record<string, string> => {
    const headers: Record<string, string> = getHeadersWithAuth(targetUrl);
    const bearer = bearerHeadersFor(normalized, targetUrl, dialToken);
    if (bearer !== undefined && !headers.Authorization) headers.Authorization = bearer.Authorization;
    return headers;
  };

  for (;;) {
    signal?.throwIfAborted();
    assertSameSession();
    dialToken = tokenToDial();
    const cached = cachedByCdpUrl.get(normalized);
    const pending = connectingByCdpUrl.get(normalized);
    if (cached === undefined && pending === undefined) break;
    const openedWith = pending !== undefined ? pending.authToken : cached?.authToken;
    const shares = openedWith === dialToken || (cached !== undefined && !bringsCredentials);
    if (shares && pending !== undefined)
      return await observeCached(await awaitPendingConnection(normalized, pending, signal));
    if (shares && cached !== undefined) return await observeCached(cached);
    if (cached !== undefined) throw new Error(OTHER_CREDENTIALS_MESSAGE);
    // Never cancel or join a dial made with other credentials; decide again once it has settled.
    if (pending !== undefined)
      await raceWithAbort(
        pending.promise.then(
          () => undefined,
          () => undefined,
        ),
        signal,
      );
  }

  const connectionAttempt: ConnectionAttempt = { cancelled: false };
  // Once every handle this dial was for has stopped, nobody could close the browser it would cache.
  const isCancelled = (): boolean => connectionAttempt.cancelled || sessionEnded();
  const isPolicyError = (err: unknown): boolean =>
    err instanceof BrowserCdpEndpointBlockedError || err instanceof InvalidBrowserNavigationUrlError;
  const connectWithRetry = async (): Promise<CachedConnection> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (isCancelled()) break;
      try {
        const timeout = 5000 + attempt * 2000;
        let discovered: CdpEndpoint | null;
        try {
          discovered = await getChromeWebSocketEndpoint(normalized, timeout, dialToken, effectivePolicy);
        } catch (discoveryErr) {
          if (isPolicyError(discoveryErr) || discoveryErr instanceof CdpRateLimitError) throw discoveryErr;
          discovered = null;
        }
        if (discovered === null && !isWebSocketUrl(normalized)) {
          if (stripUrlCredentials(normalized) !== normalized)
            throw new Error('Authenticated CDP HTTP endpoint did not expose a usable WebSocket URL.');
          throw new Error('CDP HTTP endpoint did not expose a usable WebSocket URL; refusing an unvalidated dial.');
        }
        const configuredEndpoint = {
          url: normalized,
          lookup: configuredPin.lookup,
          addresses: configuredPin.addresses,
        };
        let endpoint: CdpEndpoint = discovered ?? configuredEndpoint;
        const connectAt = async (target: CdpEndpoint) => {
          const headers = dialHeaders(target.url);
          // Credentials travel in the Authorization header; never in the dialed URL.
          const connectionUrl = stripUrlCredentials(target.url);
          // The custom transport only accepts an actual WebSocket endpoint; it
          // never delegates unvalidated HTTP discovery to a dependency.
          return await connectOverPinnedCdp(
            { ...target, url: connectionUrl },
            { timeoutMs: timeout, headers, configuredUrl: normalized },
          );
        };
        let browser: Browser;
        try {
          browser = await connectAt(endpoint);
        } catch (connectErr) {
          if (
            connectErr instanceof UnresponsiveCdpTargetError ||
            !isWebSocketUrl(normalized) ||
            endpoint.url === normalized
          )
            throw connectErr;
          endpoint = {
            ...configuredEndpoint,
            advertisedUrl: endpoint.advertisedUrl,
            discoveryRedirected: endpoint.discoveryRedirected,
          };
          browser = await connectAt(endpoint);
        }
        if (isCancelled()) {
          connectionAttempt.retired = { browser, cdpUrl: normalized };
          void closeTrackedConnection(connectionAttempt.retired).catch(() => undefined);
          throw new Error('Playwright connection attempt was superseded.');
        }
        let disconnected = false;
        const isDisconnected = (): boolean => disconnected;
        const onDisconnected = () => {
          disconnected = true;
          if (cachedByCdpUrl.get(normalized)?.browser === browser) {
            markBrowserForLeaseTransfer(normalized, browser);
            cachedByCdpUrl.delete(normalized);
          }
        };
        const connected: CachedConnection = { browser, cdpUrl: normalized, onDisconnected, authToken: dialToken };
        connectionAttempt.browser = browser;
        cachedByCdpUrl.set(normalized, connected);
        if (!sessionByCdpUrl.has(normalized)) sessionByCdpUrl.set(normalized, { token: dialToken });
        transferBrowserLeases(normalized, browser);
        browser.on('disconnected', onDisconnected);
        connected.endpointPolicy = effectivePolicy;
        connected.dial = { endpoint, policyKey };
        lastPolicyByCdpUrl.set(normalized, effectivePolicy);
        try {
          if (await isHeadlessChromium(browser)) markHeadlessBrowser(browser);
          await observeBrowser(browser, { stealth: wantsStealth || getStealthEnabledForCdpUrl(normalized) });
          if (isDisconnected()) throw new Error('Browser disconnected while connecting.');
          if (isCancelled()) throw new Error('Playwright connection attempt was superseded.');
        } catch (error) {
          connectionAttempt.retired = connected;
          retireStaleAdapter(normalized, browser);
          void closeTrackedConnection(connected).catch(() => undefined);
          throw error;
        }
        if (wantsStealth) stealthByCdpUrl.set(normalized, true);
        return connected;
      } catch (err) {
        if (isPolicyError(err) || err instanceof CdpRateLimitError) throw err;
        lastErr = err;
        if (isCancelled() || err instanceof UnresponsiveCdpTargetError) break;
        const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
        if (attempt === 2) break;
        const backoff =
          message.includes('rate limit') || message.includes('cdp websocket http 429')
            ? 1000 + attempt * 1000
            : 250 + attempt * 250;
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('CDP connect failed');
  };

  const promise = withConnectionLock(normalized, async () => {
    if (isCancelled()) throw new Error('Playwright connection attempt was cancelled before it started.');
    assertSameSession();
    const rechecked = cachedByCdpUrl.get(normalized);
    if (rechecked && bringsCredentials && rechecked.authToken !== dialToken) throw new Error(OTHER_CREDENTIALS_MESSAGE);
    if (rechecked) return await observeCached(rechecked);
    return await connectWithRetry();
  }).finally(() => {
    if (connectingByCdpUrl.get(normalized)?.attempt === connectionAttempt) connectingByCdpUrl.delete(normalized);
  });
  const pending = { attempt: connectionAttempt, promise, waiters: 0, authToken: dialToken };
  connectingByCdpUrl.set(normalized, pending);
  return await awaitPendingConnection(normalized, pending, signal);
}

export async function disconnectBrowser(): Promise<void> {
  const urls = new Set([...cachedByCdpUrl.keys(), ...connectingByCdpUrl.keys(), ...retainedClosingByCdpUrl.keys()]);
  stealthByCdpUrl.clear();
  lastPolicyByCdpUrl.clear();
  sessionByCdpUrl.clear();
  for (const state of connectionLeasesByCdpUrl.values()) state.transferable.clear();
  clearBlockedTargetsForCdpUrl();
  clearBlockedPageRefsForCdpUrl();
  const results = await Promise.allSettled([...urls].map(retireConnectionExact));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

/**
 * Close the Playwright connection for a specific CDP URL without affecting other connections.
 */
export async function closePlaywrightBrowserConnection(opts?: {
  cdpUrl?: string;
  preserveSsrfState?: boolean;
}): Promise<void> {
  if (opts?.cdpUrl !== undefined && opts.cdpUrl !== '') {
    const normalized = normalizeCdpUrl(opts.cdpUrl);
    connectionLeasesByCdpUrl.get(normalized)?.transferable.clear();
    if (opts.preserveSsrfState !== true) {
      clearBlockedTargetsForCdpUrl(normalized);
      clearBlockedPageRefsForCdpUrl(normalized);
      stealthByCdpUrl.delete(normalized);
      lastPolicyByCdpUrl.delete(normalized);
      sessionByCdpUrl.delete(normalized);
    }
    await retireConnectionExact(normalized);
  } else {
    await disconnectBrowser();
  }
}

function cdpSocketNeedsAttach(wsUrl: string): boolean {
  try {
    const pathname = new URL(wsUrl).pathname;
    return (
      pathname === '/cdp' || pathname.endsWith('/cdp') || pathname.includes('/devtools/browser/') || pathname === '/'
    );
  } catch {
    return false;
  }
}

/**
 * Best-effort termination of stuck page operations via raw CDP websocket.
 * Bypasses Playwright entirely — important because Playwright may be stuck.
 * If the wsUrl is a browser-level endpoint, attaches to the target first.
 */
async function tryTerminateExecutionViaCdp(
  cdpUrl: string,
  targetId: string,
  ssrfPolicy?: SsrfPolicy,
  ownsAdapter: () => boolean = () => true,
): Promise<void> {
  const endpoint = normalizeCdpUrl(cdpUrl);
  const owner = connectionOwner(endpoint);
  const session = sessionByCdpUrl.get(endpoint);
  const isCurrent = (): boolean =>
    owner?.signal.aborted !== true && sessionByCdpUrl.get(endpoint) === session && ownsAdapter();
  if (!isCurrent()) return;
  const endpointPolicy = owner?.cdpPolicy ?? ssrfPolicy ?? lastPolicyByCdpUrl.get(endpoint);
  await assertCdpEndpointAllowed(cdpUrl, endpointPolicy);
  if (!isCurrent()) return;
  const httpBase = isWebSocketUrl(cdpUrl) ? normalizeCdpHttpBaseForJsonEndpoints(cdpUrl) : cdpUrl;
  const listUrl = appendCdpPath(httpBase, '/json/list');
  const controlPolicy = scopeCdpPolicyToConfiguredEndpoint(cdpUrl, endpointPolicy);
  const targets = await fetchJsonForCdp(listUrl, 2000, controlPolicy, cdpUrl, session?.token);

  if (!Array.isArray(targets) || !isCurrent()) return;
  const target = targets.find((entry: unknown) => {
    const e = entry as { id?: string; webSocketDebuggerUrl?: string };
    return (e.id ?? '').trim() === targetId;
  }) as { id?: string; webSocketDebuggerUrl?: string } | undefined;
  const wsUrlRaw = (target?.webSocketDebuggerUrl ?? '').trim();
  if (wsUrlRaw === '') return;

  const wsUrl = normalizeCdpWsUrl(wsUrlRaw, httpBase);
  const pin = await resolveCdpEndpointPin(wsUrl, controlPolicy, {
    source: 'discovered',
    configuredUrl: cdpUrl,
  });
  if (!isCurrent()) return;
  const headers = bearerHeadersFor(cdpUrl, wsUrl, session?.token);
  const socket = await openPinnedCdpSocket(
    { url: wsUrl, lookup: pin.lookup },
    { timeoutMs: 2000, ...(headers ? { headers } : {}) },
  ).catch(() => null);
  if (socket === null) return;
  let sessionId: string | undefined;
  try {
    if (!isCurrent()) return;
    if (cdpSocketNeedsAttach(wsUrl)) {
      const attached = await sendCdpCommand(socket, 'Target.attachToTarget', { targetId, flatten: true });
      sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : undefined;
      if (sessionId === undefined || sessionId === '') return;
    }
    if (isCurrent()) await sendCdpCommand(socket, 'Runtime.terminateExecution', undefined, sessionId);
  } catch {
    /* Termination is best effort. */
  } finally {
    if (sessionId !== undefined && sessionId !== '')
      await sendCdpCommand(socket, 'Target.detachFromTarget', { sessionId }, undefined, 300).catch(() => undefined);
    closeCdpSocket(socket);
  }
}

/** Terminate only while the originating page still owns this exact adapter. */
export async function tryTerminateExecutionForPage(opts: {
  cdpUrl: string;
  targetId: string;
  page: Page;
  ssrfPolicy?: SsrfPolicy;
}): Promise<void> {
  const normalized = normalizeCdpUrl(opts.cdpUrl);
  const connection = cachedByCdpUrl.get(normalized);
  if (!connection) return;
  if (opts.page.context().browser() !== connection.browser) return;
  await tryTerminateExecutionViaCdp(
    normalized,
    opts.targetId,
    opts.ssrfPolicy,
    () => cachedByCdpUrl.get(normalized) === connection,
  );
}

/**
 * Force-disconnect the ENTIRE Playwright browser connection, not just one target.
 * Clears the connection cache, optionally sends Runtime.terminateExecution to
 * a specific target via raw CDP websocket to kill stuck evals (bypassing
 * Playwright), then closes the browser — which disconnects ALL tabs.
 * The targetId parameter is only used to send Runtime.terminateExecution before closing.
 */
export async function forceDisconnectPlaywrightConnection(opts: {
  cdpUrl: string;
  targetId?: string;
  reason?: string;
  ssrfPolicy?: SsrfPolicy;
  page?: Page;
}): Promise<void> {
  const normalized = normalizeCdpUrl(opts.cdpUrl);
  const owner = connectionOwner(normalized);
  if (owner?.signal.aborted === true) return;
  const cur = cachedByCdpUrl.get(normalized);
  if (!cur) {
    // Legacy callers can time out while their first connection is still queued.
    // An originating page, however, must never cancel an unrelated successor.
    if (!opts.page) takeCachedConnection(normalized);
    return;
  }
  if (opts.page && opts.page.context().browser() !== cur.browser) return;

  const targetId = opts.targetId?.trim() ?? '';
  if (targetId !== '') {
    await tryTerminateExecutionViaCdp(
      normalized,
      targetId,
      opts.ssrfPolicy,
      () => cachedByCdpUrl.get(normalized) === cur,
    ).catch(() => {
      /* noop */
    });
  }

  evictStaleConnection(normalized, cur.browser);
}

/**
 * Terminate JavaScript execution on a specific CDP target without tearing down
 * the shared Playwright connection. Use this to abort a stuck evaluate on one
 * tab without affecting other tabs.
 */
export { tryTerminateExecutionViaCdp };

/** @deprecated Use `forceDisconnectPlaywrightConnection` instead. */
export const forceDisconnectPlaywrightForTarget = forceDisconnectPlaywrightConnection;

// ── Page Lookup ──

export function getAllPages(browser: Browser) {
  return browser.contexts().flatMap((c) => c.pages().filter((p) => !p.url().startsWith('chrome://omnibox-popup')));
}

export async function findPageByTargetId(browser: Browser, targetId: string, cdpUrl?: string, ssrfPolicy?: SsrfPolicy) {
  // Retain the exported signature, but never infer identity from a URL or list order.
  if (cdpUrl !== undefined && cdpUrl !== '' && isBlockedTarget(cdpUrl, targetId, ssrfPolicy)) return null;
  const pages = getAllPages(browser);

  const results = await Promise.all(
    pages.map(async (page) => {
      if (cdpUrl !== undefined && cdpUrl !== '' && isBlockedPageRef(cdpUrl, page, ssrfPolicy))
        return { page, tid: null };
      try {
        const tid = await pageTargetId(page);
        return { page, tid };
      } catch {
        return { page, tid: null as string | null };
      }
    }),
  );

  const matched = results.find(({ tid }) => tid !== null && tid !== '' && tid === targetId);
  if (matched) return matched.page;

  return null;
}

async function partitionAccessiblePages(opts: {
  browser: Browser;
  cdpUrl: string;
  pages: Page[];
  ssrfPolicy?: SsrfPolicy;
}): Promise<{ accessible: Page[]; blockedCount: number }> {
  const accessible: Page[] = [];
  let blockedCount = 0;
  const candidates = await Promise.all(
    opts.pages.map(async (page) => ({
      page,
      targetId: isBlockedPageRef(opts.cdpUrl, page, opts.ssrfPolicy)
        ? null
        : await pageTargetId(page).catch(() => null),
    })),
  );
  for (const { page, targetId } of candidates) {
    if (isBlockedPageRef(opts.cdpUrl, page, opts.ssrfPolicy)) {
      blockedCount += 1;
      continue;
    }
    if (targetId === null || targetId === '') {
      if (hasBlockedTargetsForCdpUrl(opts.cdpUrl, opts.ssrfPolicy)) {
        blockedCount += 1;
        continue;
      }
      accessible.push(page);
      continue;
    }
    if (isBlockedTarget(opts.cdpUrl, targetId, opts.ssrfPolicy)) {
      blockedCount += 1;
      continue;
    }
    const log = cdpNetworkLogs.get(opts.browser);
    if (log) log.bind(targetId, ensurePageState(page));
    accessible.push(page);
  }
  return { accessible, blockedCount };
}

export function hasCachedPlaywrightBrowserConnection(cdpUrl: string): boolean {
  return cachedByCdpUrl.has(normalizeCdpUrl(cdpUrl));
}

export function isRecoverablePlaywrightDisconnectError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    message.includes('target page, context or browser has been closed') ||
    message.includes('browser has been closed') ||
    message.includes('browser disconnected') ||
    message.includes('target closed') ||
    message.includes('connection closed') ||
    message.includes('websocket closed') ||
    message.includes('cdp socket closed')
  );
}

export function isRecoverableStalePageSelectionError(
  err: unknown,
  reusedCachedBrowser: boolean,
  hadExplicitTargetId?: boolean,
): boolean {
  if (!reusedCachedBrowser) return false;
  if (err instanceof Error && err.message.includes('No pages available in the connected browser.')) return true;
  if (hadExplicitTargetId === true) return false;
  if (err instanceof BrowserTabNotFoundError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return message.toLowerCase().includes('tab not found');
}

interface PageSelectionOptions {
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}

interface PageLookupOptions extends PageSelectionOptions {
  bindDocument?: boolean;
  cdpPolicy?: SsrfPolicy;
}

const ATTACHING_PAGE_WAIT_MS = 10_000;
const ATTACHING_PAGE_POLL_MS = 50;

// Playwright surfaces a new tab, such as a popup, only once its first document commits.
async function waitForAttachingPage(
  browser: Browser,
  known: Page[],
  targetId: string,
  signal: AbortSignal | undefined,
): Promise<Page | 'loading' | undefined> {
  const log = cdpNetworkLogs.get(browser);
  if (log?.hasPage(targetId) !== true) return undefined;
  const seen = new Set(known);
  const deadline = Date.now() + ATTACHING_PAGE_WAIT_MS;
  while (log.hasPage(targetId) && browser.isConnected()) {
    signal?.throwIfAborted();
    for (const page of getAllPages(browser)) {
      if (seen.has(page)) continue;
      seen.add(page);
      if ((await pageTargetId(page).catch(() => null)) === targetId) return page;
    }
    if (Date.now() >= deadline) return 'loading';
    await new Promise((resolve) => setTimeout(resolve, ATTACHING_PAGE_POLL_MS));
  }
  return undefined;
}

async function admitSelectedPage(opts: PageLookupOptions, page: Page): Promise<void> {
  const run = () => assertSelectedPageAllowed({ ...opts, page });
  if (opts.bindDocument !== true) return run();
  await withSnapshotFrameGuard({ page, frame: page.mainFrame(), signal: opts.signal, run });
}

async function getPageForTargetIdOnce(opts: PageLookupOptions) {
  opts.signal?.throwIfAborted();
  if (
    opts.targetId !== undefined &&
    opts.targetId !== '' &&
    isBlockedTarget(opts.cdpUrl, opts.targetId, opts.ssrfPolicy)
  )
    throw new BlockedBrowserTargetError();
  const cdpPolicy = 'cdpPolicy' in opts ? opts.cdpPolicy : opts.ssrfPolicy;
  const { browser } = await connectBrowser(opts.cdpUrl, undefined, cdpPolicy, undefined, opts.signal);
  const pages = getAllPages(browser);
  if (!pages.length) throw new Error('No pages available in the connected browser.');
  const { accessible, blockedCount } = await partitionAccessiblePages({
    browser,
    cdpUrl: opts.cdpUrl,
    pages,
    ssrfPolicy: opts.ssrfPolicy,
  });
  if (!accessible.length) {
    if (blockedCount > 0) throw new BlockedBrowserTargetError();
    throw new Error('No pages available in the connected browser.');
  }
  const first = accessible[0];
  if (opts.targetId === undefined || opts.targetId === '') {
    await guardHeadlessContext(first.context());
    await admitSelectedPage(opts, first);
    return first;
  }
  const identities = await Promise.all(
    accessible.map(async (page) => ({ page, targetId: await pageTargetId(page).catch(() => null) })),
  );
  let found = identities.find((entry) => entry.targetId === opts.targetId)?.page;
  if (!found) {
    const attaching = await waitForAttachingPage(browser, pages, opts.targetId, opts.signal);
    if (attaching === 'loading')
      throw new BrowserTabNotFoundError(
        `Tab ${opts.targetId} has not loaded its first page after ${String(ATTACHING_PAGE_WAIT_MS)}ms. The site may be slow: retry, or call browser.tabs() to list open tabs.`,
      );
    if (attaching !== undefined) {
      const admitted = await partitionAccessiblePages({
        browser,
        cdpUrl: opts.cdpUrl,
        pages: [attaching],
        ssrfPolicy: opts.ssrfPolicy,
      });
      if (admitted.accessible.length === 0) throw new BlockedBrowserTargetError();
      found = attaching;
    }
  }
  if (!found) {
    throw new BrowserTabNotFoundError(
      `Tab not found (targetId: ${opts.targetId}). Call browser.tabs() to list open tabs.`,
    );
  }
  await guardHeadlessContext(found.context());
  if (isBlockedPageRef(opts.cdpUrl, found, opts.ssrfPolicy)) throw new BlockedBrowserTargetError();
  const foundTargetId = await pageTargetId(found).catch(() => null);
  if (foundTargetId !== null && foundTargetId !== '' && isBlockedTarget(opts.cdpUrl, foundTargetId, opts.ssrfPolicy))
    throw new BlockedBrowserTargetError();
  await admitSelectedPage(opts, found);
  return found;
}

export async function getPageForTargetId(opts: PageLookupOptions) {
  opts.signal?.throwIfAborted();
  const cachedBrowser = cachedByCdpUrl.get(normalizeCdpUrl(opts.cdpUrl))?.browser;
  const select = async () => {
    try {
      return await getPageForTargetIdOnce(opts);
    } catch (err) {
      opts.signal?.throwIfAborted();
      if (
        !cachedBrowser ||
        !isRecoverableStalePageSelectionError(err, true, opts.targetId !== undefined && opts.targetId !== '')
      )
        throw err;
      evictStaleConnection(opts.cdpUrl, cachedBrowser);
      return await getPageForTargetIdOnce(opts);
    }
  };
  return await raceWithAbort(select(), opts.signal);
}

/**
 * Resolve a page by targetId or throw BrowserTabNotFoundError.
 */
export async function resolvePageByTargetIdOrThrow(opts: {
  cdpUrl: string;
  targetId: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<Page> {
  if (opts.targetId === '') throw new BrowserTabNotFoundError();
  try {
    return await getPageForTargetId(opts);
  } catch (error) {
    if (error instanceof Error && error.message === 'No pages available in the connected browser.')
      throw new BrowserTabNotFoundError();
    throw error;
  }
}

/** Resolve an exact target for closing without reading or validating its document. */
export async function resolvePageByTargetIdForClose(opts: {
  cdpUrl: string;
  targetId: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<Page> {
  if (opts.targetId === '') throw new BrowserTabNotFoundError();
  const cachedBrowser = cachedByCdpUrl.get(normalizeCdpUrl(opts.cdpUrl))?.browser;
  const select = async (): Promise<Page> => {
    const { browser } = await connectBrowser(opts.cdpUrl, undefined, opts.ssrfPolicy);
    if (getAllPages(browser).length === 0) throw new Error('No pages available in the connected browser.');
    const page = await findPageByTargetId(browser, opts.targetId);
    if (!page) throw new BrowserTabNotFoundError();
    return page;
  };
  try {
    return await select();
  } catch (error) {
    if (cachedBrowser && isRecoverableStalePageSelectionError(error, true, true)) {
      evictStaleConnection(opts.cdpUrl, cachedBrowser);
      try {
        return await select();
      } catch (retryError) {
        if (retryError instanceof Error && retryError.message === 'No pages available in the connected browser.')
          throw new BrowserTabNotFoundError();
        throw retryError;
      }
    }
    if (error instanceof Error && error.message === 'No pages available in the connected browser.')
      throw new BrowserTabNotFoundError();
    throw error;
  }
}

/**
 * Get a page for a target, ensuring page state is initialized.
 */
export async function getRestoredPageForTarget(opts: PageSelectionOptions): Promise<Page> {
  const page = await getPageForTargetId(opts);
  ensurePageState(page);
  return page;
}

const BROWSER_INTERNAL_TARGET_URL_PREFIXES = [
  'chrome://',
  'chrome-untrusted://',
  'chrome-extension://',
  'devtools://',
  'edge://',
  'brave://',
  'vivaldi://',
  'opera://',
];

function isVendorNewTabUrl(normalized: string): boolean {
  if (normalized.startsWith('chrome-extension://')) return false;
  for (const prefix of BROWSER_INTERNAL_TARGET_URL_PREFIXES) {
    if (!normalized.startsWith(prefix)) continue;
    const rest = normalized.slice(prefix.length);
    if (rest === 'newtab' || rest === 'newtab/' || rest.startsWith('new-tab-page')) return true;
  }
  return false;
}

export function isBlankUrl(url: string): boolean {
  if (url === '' || url === 'about:blank') return true;
  return isVendorNewTabUrl(url.trim().toLowerCase());
}

export function isBrowserInternalTargetUrl(url: string): boolean {
  const normalized = url.trim().toLowerCase();
  if (normalized === '' || normalized === 'about:blank') return false;
  if (isVendorNewTabUrl(normalized)) return false;
  return BROWSER_INTERNAL_TARGET_URL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** Resolve an accessible tab, honoring recovery hints before checking focus. */
export async function resolveActiveTargetId(
  cdpUrl: string,
  opts?: { preferTargetId?: string; preferUrl?: string; ssrfPolicy?: SsrfPolicy },
): Promise<string | null> {
  const connection = await connectBrowser(cdpUrl, undefined, opts?.ssrfPolicy);
  const { browser } = connection;
  const pages = getAllPages(browser);
  if (!pages.length) return null;
  const { accessible } = await partitionAccessiblePages({ browser, cdpUrl, pages, ssrfPolicy: opts?.ssrfPolicy });
  if (!accessible.length) return null;

  const tidOf = async (page: Page): Promise<string | null> => {
    const id = await pageTargetId(page).catch(() => null);
    if (
      page.isClosed() ||
      isBlockedPageRef(cdpUrl, page, opts?.ssrfPolicy) ||
      (id !== null && isBlockedTarget(cdpUrl, id, opts?.ssrfPolicy))
    )
      return null;
    return id;
  };
  return pickActiveTargetId({
    accessible,
    preferTargetId: opts?.preferTargetId?.trim() ?? '',
    preferUrl: opts?.preferUrl?.trim() ?? '',
    tidOf,
    orderPages: (candidates) => orderByTabSelection(candidates, connection),
  });
}

async function selectedPageTargetIds(browser: Browser): Promise<Set<string>> {
  const ids = new Set<string>();
  let session: CDPSession | undefined;
  let finished = false;
  const query = async (): Promise<void> => {
    const client = await browser.newBrowserCDPSession();
    if (finished) {
      await client.detach();
      return;
    }
    session = client;
    const { targetInfos } = await client.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    client.on('Target.attachedToTarget', ({ targetInfo }) => {
      if (targetInfo.type === 'page' && (targetInfo.subtype === undefined || targetInfo.subtype === ''))
        ids.add(targetInfo.targetId);
    });
    for (const tab of targetInfos) {
      if ((tab.embedderData?.tabActive as unknown) === true) {
        await client.send('Target.autoAttachRelated', {
          targetId: tab.targetId,
          waitForDebuggerOnStart: false,
          filter: [{ type: 'page' }],
        });
      }
    }
  };
  try {
    await withOperationTimeout(query(), 2000, 'Chrome tab selection');
    return ids;
  } catch {
    return new Set();
  } finally {
    finished = true;
    void session?.detach().catch(() => undefined);
  }
}

async function recentlyShownPageIds(connection: CachedConnection): Promise<string[]> {
  const { cdpUrl, authToken } = connection;
  if (cachedByCdpUrl.get(cdpUrl) !== connection) return [];
  const base = new URL(cdpUrl);
  if (isWebSocketUrl(cdpUrl)) {
    const browserSocket = /\/devtools\/browser\/[^/]+$/;
    if (!browserSocket.test(base.pathname)) return [];
    base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:';
    base.pathname = base.pathname.replace(browserSocket, '');
  }
  const url = appendCdpPath(base.href, '/json/list');
  const headers = getHeadersWithAuth(url);
  if (!headers.Authorization && authToken !== undefined) headers.Authorization = `Bearer ${authToken}`;
  const targets: unknown = await fetchCdpJson(url, {
    timeoutMs: 2000,
    ssrfPolicy: scopeCdpPolicyToConfiguredEndpoint(
      cdpUrl,
      connectionOwner(cdpUrl)?.cdpPolicy ?? connection.endpointPolicy,
    ),
    configuredUrl: cdpUrl,
    headers,
  }).catch(() => undefined);
  if (!Array.isArray(targets)) return [];
  return targets.flatMap((entry: unknown) => {
    const id = (entry as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? [id] : [];
  });
}

async function orderByTabSelection(pages: Page[], connection: CachedConnection): Promise<Page[]> {
  const [selected, candidates] = await Promise.all([
    selectedPageTargetIds(connection.browser),
    Promise.all(pages.map(async (page) => ({ page, id: await pageTargetId(page).catch(() => null) }))),
  ]);
  const active = candidates.filter(({ id }) => id !== null && selected.has(id));
  if (active.length === 1) return [active[0].page, ...pages.filter((page) => page !== active[0].page)];
  // Chrome selects one tab per window. Its target list breaks ties by last activity.
  const recent = await recentlyShownPageIds(connection);
  const rank = new Map(recent.map((id, index) => [id, index]));
  return candidates
    .sort(
      (a, b) =>
        Number(selected.has(b.id ?? '')) - Number(selected.has(a.id ?? '')) ||
        (rank.get(a.id ?? '') ?? recent.length) - (rank.get(b.id ?? '') ?? recent.length),
    )
    .map(({ page }) => page);
}

/**
 * Pure selection logic for `resolveActiveTargetId`. Extracted so it can be
 * unit-tested without a live CDP connection.
 *
 * @internal Exported for testing.
 */
export async function pickActiveTargetId(opts: {
  accessible: Page[];
  preferTargetId: string;
  preferUrl: string;
  tidOf: (page: Page) => Promise<string | null>;
  orderPages?: (pages: Page[]) => Promise<Page[]>;
}): Promise<string | null> {
  const { accessible, preferTargetId, preferUrl, tidOf } = opts;

  if (preferTargetId !== '') {
    for (const page of accessible) {
      const tid = await tidOf(page);
      if (tid === preferTargetId) return tid;
    }
  }

  const pickFrom = async (pages: Page[]) => {
    const ordered = pages.length > 1 && opts.orderPages ? await opts.orderPages(pages) : pages;
    for (const page of ordered) {
      const tid = await tidOf(page);
      if (tid !== null && tid !== '') return tid;
    }
    return null;
  };
  if (preferUrl !== '') {
    const match = await pickFrom(accessible.filter((page) => page.url() === preferUrl));
    if (match !== null) return match;
  }

  const usable = accessible.filter((page) => !isBrowserInternalTargetUrl(page.url()));
  return (
    (await pickFrom(usable.filter((page) => !isBlankUrl(page.url())))) ??
    (await pickFrom(usable.filter((page) => isBlankUrl(page.url()))))
  );
}
