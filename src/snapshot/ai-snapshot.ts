import { assertPageNavigationCompletedSafely } from '../actions/navigation.js';
import {
  getPageForTargetId,
  ensurePageState,
  normalizeTimeoutMs,
  refRegistryFor,
  createActionDeadline,
} from '../connection.js';
import { NavigationRaceError, SnapshotHydrationError } from '../errors.js';
import type { SnapshotResult, SnapshotOptions, SsrfPolicy } from '../types.js';

import { captureAriaSnapshot } from './aria-capture.js';
import { withSnapshotFrameGuard, withSnapshotNavigationRetry } from './capture-guard.js';

const DEFAULT_HYDRATION_BUDGET_MS = 5000;
const HYDRATION_POLL_INTERVAL_MS = 250;

function resolveHydrationBudgetMs(value: boolean | number | undefined): number {
  if (value === undefined || value === false) return 0;
  if (value === true) return DEFAULT_HYDRATION_BUDGET_MS;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(60_000, Math.floor(value));
}

/**
 * Take an AI-readable snapshot using Playwright's AI-mode snapshot API.
 * This is the primary snapshot method — uses Playwright's built-in AI mode.
 */
export async function snapshotAi(opts: {
  cdpUrl: string;
  targetId?: string;
  maxChars?: number;
  timeoutMs?: number;
  options?: SnapshotOptions;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}): Promise<SnapshotResult> {
  opts.signal?.throwIfAborted();
  const preparePage = async () => {
    const page = await getPageForTargetId({
      cdpUrl: opts.cdpUrl,
      targetId: opts.targetId,
      ssrfPolicy: opts.ssrfPolicy,
    });
    ensurePageState(page);
    opts.signal?.throwIfAborted();
    if (opts.ssrfPolicy) {
      await assertPageNavigationCompletedSafely({
        cdpUrl: opts.cdpUrl,
        page,
        response: null,
        ssrfPolicy: opts.ssrfPolicy,
        targetId: opts.targetId,
      });
    }
    return page;
  };
  const firstPage = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });

  const captureTimeoutMs = normalizeTimeoutMs(opts.timeoutMs, 5000, 60000);
  const hydrationBudgetMs = resolveHydrationBudgetMs(opts.options?.waitForHydration);
  const minInteractive = Math.max(1, Math.floor(opts.options?.minInteractiveRefs ?? 1));
  const started = Date.now();
  const deadline = started + hydrationBudgetMs + captureTimeoutMs;
  const hydrationDeadline = started + hydrationBudgetMs;
  let attempts = 0;
  let lastResult: SnapshotResult | undefined;

  const registry = refRegistryFor(firstPage);
  const release = await registry.lock({ deadline, signal: opts.signal });
  try {
    return await withSnapshotNavigationRetry({
      page: firstPage,
      deadline,
      signal: opts.signal,
      attempt: async () => {
        // Checked after the lock wait, so the check covers the document this attempt captures.
        const page = await preparePage();
        const initialUrl = page.url();
        return await withSnapshotFrameGuard({
          page,
          sourceUrl: initialUrl,
          signal: opts.signal,
          timeoutMs: Math.max(1, deadline - Date.now()),
          run: async (assertCurrent, captureSignal) => {
            for (;;) {
              assertCurrent();
              attempts += 1;
              // A subtree scan cannot see enrichment refs outside its root.
              const capture = refRegistryFor(page).beginCapture({
                complete: true,
                namespace: 'e',
                ...(opts.options?.root !== undefined ? { spare: 'dom' as const } : {}),
              });
              let finished = false;
              try {
                const { result: finalized, interactive } = await captureAriaSnapshot({
                  page,
                  capture,
                  options: opts.options ?? {},
                  maxChars: opts.maxChars,
                  deadline: createActionDeadline(Math.min(captureTimeoutMs, Math.max(1, deadline - Date.now()))),
                  signal: captureSignal,
                  assertCurrent,
                });
                assertCurrent();
                // Capture the URL the refs were built against. Used for contentMeta and
                // for race detection before we return.
                const snapshotUrl = page.url();

                // When the caller asked for hydration and the document changed between
                // the initial resolution and the snapshot we just took, the snapshot is
                // bound to a different document than the one they asked about.
                if (hydrationBudgetMs > 0 && snapshotUrl !== initialUrl) {
                  throw new NavigationRaceError({ fromUrl: initialUrl, toUrl: snapshotUrl });
                }

                const result: SnapshotResult = {
                  ...finalized,
                  untrusted: true,
                  contentMeta: {
                    sourceUrl: snapshotUrl,
                    contentType: 'browser-snapshot',
                    capturedAt: new Date().toISOString(),
                  },
                };
                lastResult = result;

                if (hydrationBudgetMs === 0 || interactive >= minInteractive) {
                  assertCurrent();
                  capture.commit();
                  finished = true;
                  return result;
                }
              } finally {
                // A retry reuses the ids this attempt registered; only the returned snapshot publishes them.
                if (!finished) capture.abandon();
              }

              if (Date.now() >= hydrationDeadline) break;

              const remaining = hydrationDeadline - Date.now();
              await new Promise((r) => setTimeout(r, Math.min(HYDRATION_POLL_INTERVAL_MS, Math.max(50, remaining))));

              // Catch races that happen during the hydration wait as well, so we don't
              // spin on the old URL waiting for refs that will never come.
              const waitUrl = page.url();
              if (waitUrl !== initialUrl) {
                throw new NavigationRaceError({ fromUrl: initialUrl, toUrl: waitUrl });
              }
            }

            throw Object.assign(new SnapshotHydrationError({ attempts, elapsedMs: Date.now() - started }), {
              cause: { snapshot: lastResult },
            });
          },
        });
      },
    });
  } finally {
    release();
  }
}
