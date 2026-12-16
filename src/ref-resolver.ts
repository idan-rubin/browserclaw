import type { ElementHandle, Frame, JSHandle, Locator, Page } from 'playwright-core';

import { waitForTargetPresence } from './actions/target-presence.js';
import {
  AmbiguousTargetError,
  formatAmbiguousCandidates,
  isDocumentGoneError,
  NavigationRaceError,
  StaleRefError,
} from './errors.js';
import { resolveLocatorHint } from './locator-hint.js';
import { nativeRefLocator } from './native-ref-identity.js';
import { ensurePageState, getPageState } from './page-utils.js';
import { RefRegistry, refIdIssued, type RefEntry } from './ref-registry.js';
import { describeTargetCandidates } from './target-candidates.js';
import type { RoleRefInfo } from './types.js';

export function normalizeCdpUrl(raw: string): string {
  return raw.replace(/\/$/, '');
}

/** The page's ref registry, created on first use. */
export function refRegistryFor(page: Page): RefRegistry {
  const state = ensurePageState(page);
  state.refs ??= new RefRegistry();
  return state.refs;
}

// ── Ref Parsing ──

/**
 * Parse a role ref string (e.g. "e1", "@e1", "ref=e1") to a normalized ref ID.
 * Returns null if the string is not a valid role ref.
 */
export function parseRoleRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith('@')
    ? trimmed.slice(1)
    : trimmed.startsWith('ref=')
      ? trimmed.slice(4)
      : trimmed;
  return /^e\d+$/.test(normalized) ? normalized : null;
}

/**
 * Require a ref string, normalizing and validating it.
 * Throws if the ref is empty.
 */
export function requireRef(value: string | undefined): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const ref = (raw ? parseRoleRef(raw) : null) ?? (raw.startsWith('@') ? raw.slice(1) : raw);
  if (!ref) throw new Error('ref is required');
  return ref;
}

/**
 * Require either a ref or selector, returning whichever is provided.
 * Throws if neither is provided.
 */
export function requireRefOrSelector(ref?: string, selector?: string): { ref?: string; selector?: string } {
  const trimmedRef = typeof ref === 'string' ? ref.trim() : '';
  const trimmedSelector = typeof selector === 'string' ? selector.trim() : '';
  if (!trimmedRef && !trimmedSelector) throw new Error('ref or selector is required');
  return { ref: trimmedRef || undefined, selector: trimmedSelector || undefined };
}

/** Clamp interaction timeout to [500, 60000]ms range, defaulting to 8000ms. */
export function resolveInteractionTimeoutMs(timeoutMs?: number): number {
  return Math.max(500, Math.min(60000, Math.floor(timeoutMs ?? 8000)));
}

/** One action's time budget, shared by ref resolution, target search, the presence gate and Playwright. */
export interface ActionDeadline {
  readonly timeoutMs: number;
  readonly at: number;
  /** Milliseconds left, never below 1: Playwright treats 0 as no timeout. */
  remaining: () => number;
  expired: () => boolean;
  /** Settles with the operation, or with `{ timedOut: true }` once the budget is spent. */
  race: <T>(operation: Promise<T>) => Promise<{ timedOut: false; value: T } | { timedOut: true }>;
}

export function createActionDeadline(timeoutMs: number): ActionDeadline {
  const at = Date.now() + timeoutMs;
  return {
    timeoutMs,
    at,
    remaining: () => Math.max(1, at - Date.now()),
    expired: () => Date.now() >= at,
    race: async <T>(operation: Promise<T>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          operation.then((value) => ({ timedOut: false as const, value })),
          new Promise<{ timedOut: true }>((resolve) => {
            timer = setTimeout(
              () => {
                resolve({ timedOut: true });
              },
              Math.max(0, at - Date.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Bounded delay validator for animation/interaction delays. */
export function resolveBoundedDelayMs(value: number | undefined, label: string, maxMs: number): number {
  const normalized = Math.floor(value ?? 0);
  if (!Number.isFinite(normalized) || normalized < 0) throw new Error(`${label} must be >= 0`);
  if (normalized > maxMs) throw new Error(`${label} exceeds maximum of ${String(maxMs)}ms`);
  return normalized;
}

// ── Action deadline ──

export function interactionDeadline(timeoutMs?: number): ActionDeadline {
  return createActionDeadline(resolveInteractionTimeoutMs(timeoutMs));
}

const deadlineErrors = new WeakSet<Error>();

/** Worded like Playwright's timeout, so `toAIFriendlyError` keeps today's timeout message. */
export function deadlineExceededError(deadline: ActionDeadline): Error {
  const error = new Error(`Timeout ${String(deadline.timeoutMs)}ms exceeded.`);
  error.name = 'TimeoutError';
  deadlineErrors.add(error);
  return error;
}

export function isDeadlineExceededError(error: unknown): boolean {
  return error instanceof Error && deadlineErrors.has(error);
}

/** Race page work against the deadline and the caller's signal; work that loses is observed, never left unhandled. */
export async function raceDeadline<T>(
  work: Promise<T>,
  deadline: ActionDeadline,
  opts: { signal?: AbortSignal; onLate?: (value: T) => void } = {},
): Promise<T> {
  const signal = opts.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            reject(deadlineExceededError(deadline));
          },
          Math.max(0, deadline.at - Date.now()),
        );
        if (signal) {
          onAbort = () => {
            reject(signal.reason as Error);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } catch (error) {
    work.then(
      (value) => {
        opts.onLate?.(value);
      },
      (late: unknown) => {
        if (late === error) return;
        const navigated = error instanceof NavigationRaceError;
        if (navigated && isDocumentGoneError(late)) return;
        const reason = navigated ? 'navigation' : 'its deadline';
        console.warn(
          `[browserclaw] a page query failed after ${reason} (${late instanceof Error ? late.name : 'error'})`,
        );
      },
    );
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

// ── Ref resolution ──

export const BROWSER_REF_MARKER_ATTRIBUTE = 'data-browserclaw-ref';
export const AX_REF_MARKER_ATTRIBUTE = 'data-browserclaw-ax-ref';
export const DOM_REF_STAMP_ATTRIBUTE = 'data-bc-ref';
const UNNAMED = /^$|^.{901,}$/s;

export function normalizeRef(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed.startsWith('ref=') ? trimmed.slice(4) : trimmed;
}

type RoleName = Parameters<Page['getByRole']>[0];

export interface ResolvedRef {
  locator: Locator;
  info?: RoleRefInfo;
  pin?: () => Promise<PinnedRef>;
}

export interface PinnedRef {
  readonly element: ElementHandle;
  assertCurrent: () => Promise<void>;
  dispose: () => Promise<void>;
}

export interface ResolveRefOptions {
  deadline: ActionDeadline;
  signal?: AbortSignal;
}

/** Elements with this role and exact accessible name; no name matches unnamed elements. */
export function roleMatchLocator(scope: Page | Frame, role: string, name?: string): Locator {
  return scope.getByRole(role as RoleName, { name: name !== undefined && name !== '' ? name : UNNAMED, exact: true });
}

/** The ref's locator before uniqueness checks; `role` refs still need `nth(occurrence)`. */
export function entryLocator(entry: RefEntry): Locator {
  switch (entry.kind) {
    case 'aria':
      // `:root >>` skips Playwright's frame-prefix jump, which rejects prefixes from a bfcache-restored page.
      return entry.frame.locator(`:root >> aria-ref=${entry.pwRef ?? ''}`);
    case 'native':
      return entry.frame.locator(`[${BROWSER_REF_MARKER_ATTRIBUTE}="${entry.id}"]`);
    case 'dom':
      return entry.frame.locator(`[${DOM_REF_STAMP_ATTRIBUTE}="${entry.id}"]`);
    case 'ax':
      return entry.info.domMarker === true
        ? entry.frame.locator(`[${AX_REF_MARKER_ATTRIBUTE}="${entry.id}"]`)
        : roleMatchLocator(entry.frame, entry.info.role, entry.info.name);
    case 'role':
      return roleMatchLocator(entry.frame, entry.roleMatch?.role ?? entry.info.role, entry.roleMatch?.name);
  }
}

function staleRef(id: string, reason: ConstructorParameters<typeof StaleRefError>[2]): StaleRefError {
  return new StaleRefError(id, undefined, reason);
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true && error === signal.reason;
}

/** Count the ref's matches in the document it was captured from; a different document is `document-replaced`. */
async function countInDocument(
  registry: RefRegistry,
  entry: RefEntry,
  locator: Locator,
  opts: ResolveRefOptions,
): Promise<number> {
  if (registry.unverified(entry.frame)) {
    const race = <T>(work: Promise<T>, onLate?: (value: T) => void) =>
      raceDeadline(work, opts.deadline, { signal: opts.signal, onLate });
    if ((await registry.documentEpoch(entry.frame, race)).epoch !== entry.epoch)
      throw staleRef(entry.id, 'document-replaced');
  }
  const doc: JSHandle<Document> | undefined = registry.document(entry.frame, entry.epoch);
  if (!doc) throw staleRef(entry.id, 'document-replaced');
  const navigations = registry.navigationCount(entry.frame);
  let count: number | undefined;
  let failure: unknown;
  try {
    // The aria-ref engine lives in Playwright's utility world, so that kind counts there and re-checks the document.
    count =
      entry.kind === 'aria'
        ? await raceDeadline(locator.count(), opts.deadline, opts)
        : await raceDeadline(
            locator.evaluateAll((elements, current) => (current === document ? elements.length : -1), doc),
            opts.deadline,
            opts,
          );
  } catch (error) {
    if (isDeadlineExceededError(error) || isAbort(error, opts.signal)) throw error;
    failure = error;
  }
  if (count === -1) {
    registry.documentReplaced(entry.frame, entry.epoch);
    throw staleRef(entry.id, 'document-replaced');
  }
  if (count === undefined || registry.navigationCount(entry.frame) !== navigations) {
    if (entry.frame.isDetached()) {
      registry.frameDetached(entry.frame);
      throw staleRef(entry.id, 'frame-detached');
    }
    const current = await raceDeadline(
      doc.evaluate((value) => value === document),
      opts.deadline,
      opts,
    ).catch((error: unknown) => {
      if (isDeadlineExceededError(error) || isAbort(error, opts.signal)) throw error;
      return false;
    });
    if (!current) {
      registry.documentReplaced(entry.frame, entry.epoch);
      throw staleRef(entry.id, 'document-replaced');
    }
  }
  if (count === undefined) throw failure;
  return count;
}

async function disposePinnedElement(element: ElementHandle): Promise<void> {
  await element.dispose().catch((error: unknown) => {
    console.warn(`[browserclaw] could not release a pinned ref (${error instanceof Error ? error.name : 'error'})`);
  });
}

async function pinRoleRef(
  registry: RefRegistry,
  entry: RefEntry,
  locator: Locator,
  opts: ResolveRefOptions,
): Promise<PinnedRef> {
  const element = await raceDeadline(locator.elementHandle({ timeout: opts.deadline.remaining() }), opts.deadline, {
    signal: opts.signal,
    onLate: (late) => {
      void disposePinnedElement(late);
    },
  });
  const assertCurrent = async (): Promise<void> => {
    if (registry.entry(entry.id)?.active !== true) throw registry.staleError(entry.id);
    const doc = registry.document(entry.frame, entry.epoch);
    if (!doc) throw staleRef(entry.id, 'document-replaced');
    let state: 'current' | 'removed' | 'document-replaced';
    try {
      state = await raceDeadline(
        element.evaluate((node, captured) => {
          if (node.ownerDocument !== captured || captured !== document) return 'document-replaced';
          return node.isConnected ? 'current' : 'removed';
        }, doc),
        opts.deadline,
        opts,
      );
    } catch (error) {
      if (isDeadlineExceededError(error) || isAbort(error, opts.signal)) throw error;
      if (entry.frame.isDetached()) {
        registry.frameDetached(entry.frame);
        throw staleRef(entry.id, 'frame-detached');
      }
      registry.documentReplaced(entry.frame, entry.epoch);
      throw staleRef(entry.id, 'document-replaced');
    }
    if (state === 'current') return;
    if (state === 'removed') {
      registry.markRemoved(entry.id);
      throw staleRef(entry.id, 'removed');
    }
    registry.documentReplaced(entry.frame, entry.epoch);
    throw staleRef(entry.id, 'document-replaced');
  };
  const pinned: PinnedRef = {
    element,
    assertCurrent,
    dispose: () => disposePinnedElement(element),
  };
  try {
    await assertCurrent();
    return pinned;
  } catch (error) {
    await pinned.dispose();
    throw error;
  }
}

async function ambiguousRef(entry: RefEntry, locator: Locator, count: number, opts: ResolveRefOptions) {
  const candidates = await describeTargetCandidates(entry.frame, locator, opts);
  return new AmbiguousTargetError({
    target: `ref ${entry.id}`,
    count,
    candidates,
    message: `ref ${entry.id} matched ${String(count)} elements (its marker was copied). ${formatAmbiguousCandidates(candidates, count)} Take a new snapshot.`,
  });
}

/**
 * Resolve an actionable snapshot ref (`e12`) or locator hint (`loc=…`) to a locator that
 * matches exactly that element, failing at once with `StaleRefError` when it is gone.
 */
export async function resolveRefLocator(page: Page, ref: string, opts: ResolveRefOptions): Promise<ResolvedRef> {
  const id = normalizeRef(ref);
  if (id === '') throw new Error('ref is required');
  opts.signal?.throwIfAborted();
  if (id.startsWith('loc=')) return { locator: await resolveLocatorHint(page, id, opts) };
  if (/^ax\d+$/.test(id))
    throw new StaleRefError(
      id,
      `Raw ARIA ref ${id} is capture-local and cannot be used for actions. Take a standard snapshot and use an eN ref or loc= locator.`,
      'unknown',
    );
  if (!/^e\d+$/.test(id)) {
    throw new StaleRefError(
      id,
      /^f\d+e\d+$/.test(id)
        ? `Unknown ref ${id}: refs are now plain eN. Take a new snapshot and use a ref from it.`
        : undefined,
      'unknown',
    );
  }
  const registry = getPageState(page)?.refs;
  const entry = registry?.entry(id);
  if (!registry || entry?.active !== true)
    throw registry ? registry.staleError(id) : staleRef(id, refIdIssued(id) ? 'expired' : 'unknown');
  if (entry.frame.isDetached()) {
    registry.frameDetached(entry.frame);
    throw staleRef(id, 'frame-detached');
  }
  const locator = entryLocator(entry);
  if (entry.kind === 'role') {
    const match = entry.roleMatch;
    const total = match?.total ?? 1;
    const count = await waitForTargetPresence(
      async () => {
        const found = await countInDocument(registry, entry, locator, opts);
        return found > 0 ? found : undefined;
      },
      { deadline: opts.deadline, signal: opts.signal },
    );
    if (count !== total) {
      registry.markRemoved(id);
      throw staleRef(id, 'removed');
    }
    const selected = locator.nth(match?.occurrence ?? 0);
    return {
      locator: selected,
      info: entry.info,
      pin: () => pinRoleRef(registry, entry, selected, opts),
    };
  }
  const count = await countInDocument(registry, entry, locator, opts);
  if (entry.kind === 'ax' && entry.info.domMarker !== true) {
    const nth = entry.info.nth ?? 0;
    if (count <= nth) {
      registry.markRemoved(id);
      throw staleRef(id, 'removed');
    }
    return { locator: locator.nth(nth), info: entry.info };
  }
  if (count === 0) {
    registry.markRemoved(id);
    throw staleRef(id, 'removed');
  }
  if (count > 1) throw await ambiguousRef(entry, locator, count, opts);
  if (entry.backendNodeId !== undefined && (entry.kind === 'native' || entry.kind === 'ax')) {
    const attribute = entry.kind === 'native' ? BROWSER_REF_MARKER_ATTRIBUTE : AX_REF_MARKER_ATTRIBUTE;
    const pinned = await raceDeadline(
      nativeRefLocator(entry.frame, entry.backendNodeId, attribute, id, () => opts.deadline.remaining()),
      opts.deadline,
      opts,
    );
    if (pinned) return { locator: pinned, info: entry.info };
    registry.markRemoved(id);
    throw staleRef(id, 'removed');
  }
  return { locator, info: entry.info };
}
