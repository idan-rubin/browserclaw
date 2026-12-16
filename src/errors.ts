/**
 * Structured error types raised by BrowserClaw's low-level primitives.
 *
 * Workflow code can `instanceof`-check these to distinguish recoverable
 * cases (stale ref, empty hydration) from harder failures (missing tab,
 * unexpected navigation).
 */

/**
 * Thrown when a targetId is not backed by any open tab on the browser.
 *
 * Typical causes: the tab was closed, the process was restarted, or a
 * stored targetId is being reused across sessions. Call `browser.tabs()`
 * to discover the currently open tabs.
 */
export class BrowserTabNotFoundError extends Error {
  constructor(message = 'Tab not found') {
    super(message);
    this.name = 'BrowserTabNotFoundError';
  }
}

/** Why a ref from an earlier snapshot no longer resolves. */
export type StaleRefReason = 'unknown' | 'expired' | 'removed' | 'document-replaced' | 'frame-detached';

const STALE_REF_CAUSES: Record<Exclude<StaleRefReason, 'unknown'>, string> = {
  expired: 'it is not in the latest snapshot (the element was removed or its role or name changed)',
  removed: 'the element is no longer on the page',
  'document-replaced': 'the page navigated or reloaded since that snapshot',
  'frame-detached': 'the frame it was in has been removed',
};

/**
 * Thrown when a ref from a prior snapshot can no longer be resolved on the page.
 *
 * Refs stay valid while their element is on the page. `reason` says why this
 * one stopped resolving. Recovery is to take a fresh snapshot and use its refs.
 */
export class StaleRefError extends Error {
  /** The ref ID that could not be resolved. */
  readonly ref: string;
  /** Why the ref no longer resolves. */
  readonly reason: StaleRefReason;
  constructor(ref: string, message?: string, reason: StaleRefReason = 'unknown') {
    super(
      message ??
        (reason === 'unknown'
          ? `Unknown ref ${ref}. Take a new snapshot and use a ref from it.`
          : `Stale ref ${ref}: ${STALE_REF_CAUSES[reason]}. Take a new snapshot.`),
    );
    this.name = 'StaleRefError';
    this.ref = ref;
    this.reason = reason;
  }
}

/** One element listed by `AmbiguousTargetError`. */
export interface AmbiguousTargetCandidate {
  /** Pass this back as `index` to pick this element. */
  index: number;
  tag: string;
  role?: string;
  /** Visible name, `[redacted]` for sensitive fields. */
  name: string;
  disabled: boolean;
}

/**
 * Thrown when a target matched more than one element and nothing says which one to use.
 *
 * `candidates` lists up to five of the matches. Pick one with `{ index: N }` where the
 * method accepts it, or take a snapshot and use a ref.
 */
export class AmbiguousTargetError extends Error {
  /** What was searched for, e.g. `text "Save"`, `role button "Save"` or `ref e12`. */
  readonly target: string;
  /** Number of matches. */
  readonly count: number;
  readonly candidates: readonly AmbiguousTargetCandidate[];
  constructor(opts: {
    target: string;
    count: number;
    candidates: readonly AmbiguousTargetCandidate[];
    message?: string;
  }) {
    super(
      opts.message ??
        `${opts.target} matched ${String(opts.count)} elements. ${formatAmbiguousCandidates(opts.candidates, opts.count)} Take a new snapshot and use a ref.`,
    );
    this.name = 'AmbiguousTargetError';
    this.target = opts.target;
    this.count = opts.count;
    this.candidates = opts.candidates;
  }
}

/** @internal */
export function formatAmbiguousCandidates(candidates: readonly AmbiguousTargetCandidate[], count: number): string {
  const listed = candidates.map((candidate) => {
    const role = candidate.role !== undefined && candidate.role !== candidate.tag ? ` role=${candidate.role}` : '';
    const name = candidate.name !== '' ? ` ${JSON.stringify(candidate.name)}` : '';
    return `[${String(candidate.index)}] ${candidate.tag}${role}${name}${candidate.disabled ? ' (disabled)' : ''}`;
  });
  const more = count > candidates.length ? `; and ${String(count - candidates.length)} more` : '';
  return `Candidates: ${listed.join('; ')}${more}.`;
}

/**
 * Thrown when a snapshot comes back empty or without interactive refs after
 * hydration retries were exhausted.
 *
 * Typical causes: the page is still hydrating, an SPA has not yet rendered
 * its first interactive frame, or an anti-bot challenge is blocking content.
 */
export class SnapshotHydrationError extends Error {
  /** Number of snapshot attempts made before giving up. */
  readonly attempts: number;
  /** Milliseconds spent waiting for hydration. */
  readonly elapsedMs: number;
  constructor(opts: { attempts: number; elapsedMs: number; message?: string }) {
    super(
      opts.message ??
        `Snapshot returned no interactive elements after ${String(opts.attempts)} attempts (${String(opts.elapsedMs)}ms). The page may still be hydrating or blocked by a challenge.`,
    );
    this.name = 'SnapshotHydrationError';
    this.attempts = opts.attempts;
    this.elapsedMs = opts.elapsedMs;
  }
}

export function isDocumentGoneError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Execution context was destroyed|Frame was detached|Cannot find context with specified id/i.test(error.message)
  );
}

/**
 * Thrown when an operation detects that the page navigated away (or the
 * target URL changed unexpectedly) while the operation was in flight.
 *
 * Recovery: re-acquire the page, re-snapshot, and retry. For navigation
 * races caused by user interaction that deliberately triggers a new page,
 * catch this and re-run the action against the post-navigation page.
 */
export class NavigationRaceError extends Error {
  /** URL the operation started against. */
  readonly fromUrl: string;
  /** URL the page ended up on. */
  readonly toUrl: string;
  constructor(opts: { fromUrl: string; toUrl: string; message?: string; cause?: unknown }) {
    super(
      opts.message ??
        `Page navigated from "${opts.fromUrl}" to "${opts.toUrl}" during the operation. Re-snapshot before retrying.`,
      opts.cause === undefined ? undefined : { cause: opts.cause },
    );
    this.name = 'NavigationRaceError';
    this.fromUrl = opts.fromUrl;
    this.toUrl = opts.toUrl;
  }
}

/**
 * Thrown when connecting to a browser timed out because one of its page
 * targets never answered Playwright's initialization commands.
 *
 * Retrying cannot help while the target is open: close it in the browser or
 * provider dashboard, or restart the browser.
 */
export class UnresponsiveCdpTargetError extends Error {
  /** Target ids of the pages that did not respond (at most three). */
  readonly targetIds: string[];
  constructor(targetIds: string[]) {
    const ids = targetIds.map((id) => JSON.stringify(id)).join(', ');
    super(
      `Playwright connection timed out while page target${targetIds.length === 1 ? '' : 's'} ${ids} did not respond during initialization. Close the target in the browser or provider dashboard, then retry. If it cannot be closed there, restart the browser.`,
    );
    this.name = 'UnresponsiveCdpTargetError';
    this.targetIds = targetIds;
  }
}

/** Thrown before anything runs when a browserclaw method receives option names it does not know. */
export class UnknownOptionError extends TypeError {
  /** The method, for example 'page.click' or 'BrowserClaw.launch'. */
  readonly api: string;
  /** Every unknown key, with its path for nested options, for example 'ssrfPolicy.hostnameAllowList' or 'fields[0].text'. */
  readonly options: readonly string[];
  /** The accepted shape at each location of an unknown key, for example 'page.click(ref, { doubleClick?, button?, … })'. */
  readonly expected: string;
  constructor(opts: { api: string; options: readonly string[]; expected: string }) {
    const quoted = opts.options.map((key) => `"${key}"`).join(', ');
    const lead = opts.expected.startsWith(`${opts.api}(`) ? ':' : '';
    super(
      `${opts.api}() got unknown option${opts.options.length === 1 ? '' : 's'} ${quoted}. Expected${lead} ${opts.expected}. Details: npx browserclaw help ${opts.api}`,
    );
    this.name = 'UnknownOptionError';
    this.api = opts.api;
    this.options = opts.options;
    this.expected = opts.expected;
  }
}

/** How an action addressed its element, rendered the same way in every targeting error. */
export type ActionTarget =
  | { kind: 'ref'; ref: string }
  | { kind: 'selector'; selector: string }
  | { kind: 'text'; text: string }
  | { kind: 'role'; role: string; name?: string };

/** Render a target as `ref e12`, `selector "#id"`, `text "Save"` or `role button "Save"`. */
export function renderTarget(target: ActionTarget): string {
  switch (target.kind) {
    case 'ref':
      return `ref ${target.ref}`;
    case 'selector':
      return `selector ${JSON.stringify(target.selector)}`;
    case 'text':
      return `text ${JSON.stringify(target.text)}`;
    case 'role':
      return target.name !== undefined && target.name !== ''
        ? `role ${target.role} ${JSON.stringify(target.name)}`
        : `role ${target.role}`;
  }
}

/**
 * Thrown when an action's target matched no element and the page went idle
 * (no DOM changes, no network requests in flight), so it is not about to appear.
 *
 * Recovery: take a new snapshot. When the element appears later (after a timer,
 * for example), call `waitFor({ selector })` or `waitFor({ text })` first.
 */
export class TargetNotFoundError extends Error {
  /** The target, rendered like `selector "#id"`, `text "Save"` or `role button "Save"`. */
  readonly target: string;
  /** How long the page had been idle when the action gave up. */
  readonly idleMs: number;
  constructor(opts: { target: string; idleMs: number; message?: string }) {
    super(
      opts.message ??
        `${opts.target} not found: it matched 0 elements and the page has been idle for ${String(opts.idleMs)}ms (no DOM changes, no network requests in flight), so it is not about to appear. Take a new snapshot, or call waitFor({ selector }) or waitFor({ text }) first when it appears later.`,
    );
    this.name = 'TargetNotFoundError';
    this.target = opts.target;
    this.idleMs = opts.idleMs;
  }
}

// Adapted from ego lite (MIT): src/page-model.ts
/** Thrown when evaluate() runs past its timeoutMs. Stopping the script also stops a long task of the page's own. */
export class EvaluateTimeoutError extends Error {
  /** The caller's budget in milliseconds. */
  readonly timeoutMs: number;
  /** True when browserclaw stopped the script holding the page and this call then ended. False while another evaluate held the page. */
  readonly executionStopped: boolean;
  /** True when browserclaw stopped a main-frame navigation that had not committed. */
  readonly navigationStopped: boolean;
  /** Always true: timers or promises the script started can still run. */
  readonly mayHaveLateEffects: boolean;
  /** True when the page answered a probe after the timeout. */
  readonly pageResponsive: boolean;
  constructor(opts: {
    timeoutMs: number;
    executionStopped: boolean;
    navigationStopped?: boolean;
    mayHaveLateEffects?: boolean;
    pageResponsive: boolean;
    message?: string;
  }) {
    const after = `evaluate timed out after ${String(opts.timeoutMs)}ms`;
    super(
      opts.message ??
        (!opts.pageResponsive
          ? `${after} and the page is still not responding after the script was told to stop, so it may be busy or hung. It may still produce side effects. Close the tab or wait before reusing it.`
          : opts.navigationStopped === true
            ? `${after}. A main-frame navigation had started but not committed, which held the page; it was stopped and the page answers again. The script may still produce late side effects.`
            : opts.executionStopped
              ? `${after} and was stopped (the page was not responding). Work it scheduled earlier, such as timers, may still run.`
              : `${after}. The page is responsive, but the script is still pending and may produce late side effects.`),
    );
    this.name = 'EvaluateTimeoutError';
    this.timeoutMs = opts.timeoutMs;
    this.executionStopped = opts.executionStopped;
    this.navigationStopped = opts.navigationStopped ?? false;
    this.mayHaveLateEffects = opts.mayHaveLateEffects ?? true;
    this.pageResponsive = opts.pageResponsive;
  }
}

/** What a field showed when browserclaw gave up filling it. */
export type FieldValueOutcome = 'empty' | 'unchanged' | 'appended' | 'truncated' | 'mismatched';

/**
 * Thrown when a field does not show the typed text after fill and one retry with
 * real key presses, or when its maxlength cut the text. The message carries
 * lengths only, never field values.
 */
export class FieldValueRejectedError extends Error {
  /** The ref or selector of the field. */
  readonly target: string;
  /** What the field showed after the last attempt. */
  readonly outcome: FieldValueOutcome;
  /** Attempts made: 1 (fill) or 2 (fill, then click and keyboard). */
  readonly attempts: number;
  constructor(opts: { target: string; outcome: FieldValueOutcome; attempts: number; message?: string }) {
    super(opts.message ?? `${opts.target} did not accept the text (${opts.outcome}).`);
    this.name = 'FieldValueRejectedError';
    this.target = opts.target;
    this.outcome = opts.outcome;
    this.attempts = opts.attempts;
  }
}

/** A request still in flight when a load-state wait gave up. */
export interface PendingRequestInfo {
  method: string;
  /** The full URL; the error message elides its query string. */
  url: string;
  resourceType: string;
  ageMs: number;
}

/** Thrown when waitFor({ loadState }) times out; names the requests still in flight. */
export class LoadStateTimeoutError extends Error {
  readonly loadState: 'load' | 'domcontentloaded' | 'networkidle';
  readonly timeoutMs: number;
  /** Requests still in flight when the wait gave up, oldest first (at most 20). */
  readonly pendingRequests: readonly PendingRequestInfo[];
  /** document.readyState at the timeout, or 'unknown'. */
  readonly readyState: string;
  constructor(opts: {
    loadState: LoadStateTimeoutError['loadState'];
    timeoutMs: number;
    pendingRequests: readonly PendingRequestInfo[];
    readyState: string;
    message: string;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'LoadStateTimeoutError';
    this.loadState = opts.loadState;
    this.timeoutMs = opts.timeoutMs;
    this.pendingRequests = opts.pendingRequests;
    this.readyState = opts.readyState;
  }
}

/** Thrown when open, goto, reload, goBack or goForward times out. Says whether the navigation committed. */
export class NavigationTimeoutError extends Error {
  readonly action: 'open' | 'goto' | 'reload' | 'goBack' | 'goForward';
  /** Requested URL for open and goto; undefined for the others. Credential-bearing URLs are redacted. */
  readonly url?: string;
  /** True when the new document committed before the timeout. */
  readonly committed: boolean;
  /** True when browserclaw stopped the pending navigation. */
  readonly stopped: boolean;
  /** The tab's URL after the timeout ('' when the tab was closed). */
  readonly currentUrl: string;
  /** document.readyState after the timeout, or 'unknown' when the tab did not answer. */
  readonly readyState: string;
  readonly timeoutMs: number;
  readonly waitUntil: 'commit' | 'load';
  constructor(opts: {
    action: NavigationTimeoutError['action'];
    url?: string;
    committed: boolean;
    stopped: boolean;
    currentUrl: string;
    readyState: string;
    timeoutMs: number;
    waitUntil: 'commit' | 'load';
    message: string;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'NavigationTimeoutError';
    this.action = opts.action;
    if (opts.url !== undefined) this.url = opts.url;
    this.committed = opts.committed;
    this.stopped = opts.stopped;
    this.currentUrl = opts.currentUrl;
    this.readyState = opts.readyState;
    this.timeoutMs = opts.timeoutMs;
    this.waitUntil = opts.waitUntil;
  }
}
