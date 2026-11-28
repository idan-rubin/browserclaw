// Adapted from ego lite (MIT): src/element-resolver.ts
import type { Locator, Page } from 'playwright-core';

import { waitForTargetPresence } from './actions/target-presence.js';
import { AmbiguousTargetError, formatAmbiguousCandidates } from './errors.js';
import { raceDeadline, type ActionDeadline } from './ref-resolver.js';
import { INTERACTIVE_ROLES } from './snapshot/ref-map.js';
import { describeTargetCandidates } from './target-candidates.js';

export type LocatorHint = { kind: 'role'; role: string; name: string } | { kind: 'css'; css: string };

const MAX_CSS_CHARS = 512;

function invalidHint(hint: string): Error {
  return new Error(
    `Invalid locator hint ${JSON.stringify(hint)}: expected loc=role:<role>[name="…"] or loc=css:<selector> (no ">>").`,
  );
}

export function parseLocatorHint(hint: string): LocatorHint {
  if (hint.startsWith('loc=role:')) {
    const match = /^loc=role:([a-z]+)\[name=("(?:\\.|[^"\\])*")\]$/.exec(hint);
    if (!match || !INTERACTIVE_ROLES.has(match[1])) throw invalidHint(hint);
    let name: unknown;
    try {
      name = JSON.parse(match[2]);
    } catch {
      throw invalidHint(hint);
    }
    if (typeof name !== 'string' || name === '') throw invalidHint(hint);
    return { kind: 'role', role: match[1], name };
  }
  if (hint.startsWith('loc=css:')) {
    const css = hint.slice('loc=css:'.length);
    // Playwright chains selector engines on ">>", which would reach xpath, internal engines or other frames.
    if (css.trim() === '' || css.length > MAX_CSS_CHARS || css.includes('>>')) throw invalidHint(hint);
    return { kind: 'css', css };
  }
  throw invalidHint(hint);
}

/** A CSS string literal; generated values never contain brackets or control characters. */
export function cssString(value: string): string {
  return `"${value.replace(/[\\"]/g, (char) => `\\${char}`)}"`;
}

export function formatRoleHint(role: string, name: string): string {
  return `loc=role:${role}[name=${JSON.stringify(name)}]`;
}

export function formatCssHint(attribute: string, value: string): string {
  if (attribute === 'id' && /^[A-Za-z_][\w-]*$/.test(value)) return `loc=css:#${value}`;
  return `loc=css:[${attribute}=${cssString(value)}]`;
}

const GENERATED_ID_PREFIX = /^(?:radix-|headlessui-|mui-|ember\d|react-aria|rc[-_]|downshift-|__)/i;

/** Ids that look stable across reloads and builds. */
export function durableId(id: string): boolean {
  if (id === '' || id.length > 60) return false;
  if (/[:«»\s"[\]]/.test(id)) return false;
  if (/\d{4,}/.test(id)) return false;
  for (const [run] of id.matchAll(/[0-9a-f]{8,}/gi)) if (/\d/.test(run)) return false;
  return !GENERATED_ID_PREFIX.test(id);
}

export function locatorForHint(page: Page, hint: LocatorHint): Locator {
  return hint.kind === 'role'
    ? page.getByRole(hint.role as Parameters<Page['getByRole']>[0], { name: hint.name, exact: true })
    : page.locator(`css=${hint.css}`);
}

/** Resolve a `loc=` hint in the main frame; it must match exactly one element. */
export async function resolveLocatorHint(
  page: Page,
  raw: string,
  opts: { deadline: ActionDeadline; signal?: AbortSignal },
): Promise<Locator> {
  const locator = locatorForHint(page, parseLocatorHint(raw));
  const count = await waitForTargetPresence(
    async () => {
      const found = await raceDeadline(locator.count(), opts.deadline, opts);
      return found > 0 ? found : undefined;
    },
    { deadline: opts.deadline, signal: opts.signal },
  );
  if (count > 1) {
    const candidates = await describeTargetCandidates(page, locator, opts);
    const target = `loc ${raw.slice('loc='.length)}`;
    throw new AmbiguousTargetError({
      target,
      count,
      candidates,
      message: `${target} matched ${String(count)} elements. ${formatAmbiguousCandidates(candidates, count)} Take a new snapshot and use a ref.`,
    });
  }
  return locator;
}
