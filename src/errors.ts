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
