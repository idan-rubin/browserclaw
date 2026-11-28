// Adapted from ego lite (MIT): src/element-resolver.ts
import type { Locator, Page } from 'playwright-core';

import { AmbiguousTargetError, formatAmbiguousCandidates } from '../errors.js';
import { deadlineExceededError, raceDeadline, type ActionDeadline } from '../ref-resolver.js';
import { describeTargetCandidates } from '../target-candidates.js';

import { waitForTargetPresence } from './target-presence.js';

export interface StrictTargetSearch {
  page: Page;
  /** Searched in order; the first tier with a visible match decides. */
  tiers: Locator[];
  /** How the target reads in errors, e.g. `text "Save"`. */
  target: string;
  /** How the call reads in the ambiguity error, e.g. `clickByText("Save")`. */
  call: string;
  /** Extra ways out listed in the ambiguity error. */
  options: string;
  index?: number;
  deadline: ActionDeadline;
  signal?: AbortSignal;
}

/** Find the one visible element a text or role target means, in the main document only. */
export async function findStrictTarget(search: StrictTargetSearch): Promise<Locator> {
  if (search.index !== undefined && (!Number.isInteger(search.index) || search.index < 0))
    throw new Error(`index must be a non-negative integer, got ${String(search.index)}.`);
  const visible = search.tiers.map((tier) => tier.filter({ visible: true }));
  let shortOf: number | undefined;
  const decided = await waitForTargetPresence(
    async () => {
      for (const tier of visible) {
        const count = await raceDeadline(tier.count(), search.deadline, search);
        if (count === 0) continue;
        if (search.index !== undefined && search.index >= count) {
          shortOf = count;
          return undefined;
        }
        return { tier, count };
      }
      shortOf = undefined;
      return undefined;
    },
    {
      deadline: search.deadline,
      signal: search.signal,
      ...(search.index !== undefined
        ? {
            onDeadline: () =>
              shortOf !== undefined
                ? new Error(
                    `index ${String(search.index)} is out of range: ${String(shortOf)} visible element${shortOf === 1 ? '' : 's'} match ${search.target}.`,
                  )
                : deadlineExceededError(search.deadline),
          }
        : {}),
    },
  );
  if (search.index !== undefined) return decided.tier.nth(search.index);
  if (decided.count === 1) return decided.tier.first();
  const candidates = await describeTargetCandidates(search.page, decided.tier, search);
  throw new AmbiguousTargetError({
    target: search.target,
    count: decided.count,
    candidates,
    message: `${search.call} matched ${String(decided.count)} visible elements on the page. ${formatAmbiguousCandidates(candidates, decided.count)} Pass { index: N } (0-based)${search.options}, or click a snapshot ref.`,
  });
}
