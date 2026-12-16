// Adapted from ego lite (MIT): src/element-resolver.ts
import type { Page } from 'playwright-core';

import { cssString, durableId, formatCssHint, formatRoleHint } from '../locator-hint.js';

import { isSnapshotNavigationError } from './capture-guard.js';
import type { DomEnrichedElement } from './dom-enrichment.js';
import { INTERACTIVE_ROLES } from './ref-map.js';
import { ORDINARY_FIELD_SELECTOR, REDACTED_FIELD_VALUE } from './sensitive-field-values.js';

const TEST_ID_ATTRIBUTES = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
const MAX_NAME_CHARS = 80;
const MAX_VALUE_CHARS = 120;

/** One aria line as the hint rules see it. */
export interface HintLine {
  indent: number;
  role?: string;
  name?: string;
  /** Text and names of the descendants, for Playwright's redundant-name rule. */
  content: string[];
  pwRef?: string;
  id?: string;
  /** Whether the line is in the output; hints are only computed for printed lines. */
  printed: boolean;
  mainFrame: boolean;
  redacted: boolean;
  /** The enrichment element paired with this line. */
  element?: DomEnrichedElement;
  /** A link line's `/url` value. */
  url?: string;
}

interface Candidate {
  line: HintLine;
  hint: string;
  css?: string;
  /** Confirm the css matches this line's element; href is exact by construction. */
  confirm: boolean;
  /** The annotation the hint repeats. */
  repeats?: string;
}

function plainValue(value: string): boolean {
  return value !== '' && value.length <= MAX_VALUE_CHARS && !/[[\]\r\n\t\u0000-\u001f"\\]/.test(value);
}

function hrefCss(url: string | undefined): string | undefined {
  if (url === undefined || url.length > MAX_VALUE_CHARS || !plainValue(url) || /[?#]/.test(url)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^https?:\/\//i.test(url)) return undefined;
  return `[href=${cssString(url)}]`;
}

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Candidate hints for a printed line, in priority order: test-id, role, id, href. */
function candidatesFor(line: HintLine, roleNames: Map<string, number>, unnamedContent: Map<string, Set<string>>) {
  const out: Candidate[] = [];
  if (!line.printed || !line.mainFrame || line.redacted || line.id === undefined || line.role === undefined) return out;
  const element = line.element;
  for (const attribute of TEST_ID_ATTRIBUTES) {
    const value = element?.dataAttrs.find((attr) => attr.name === attribute)?.value;
    if (value === undefined || value === REDACTED_FIELD_VALUE || !plainValue(value)) continue;
    const css = `[${attribute}=${cssString(value)}]`;
    out.push({ line, hint: formatCssHint(attribute, value), css, confirm: true, repeats: `[${attribute}="${value}"]` });
    break;
  }
  const name = line.name;
  if (
    INTERACTIVE_ROLES.has(line.role) &&
    name !== undefined &&
    name.length >= 1 &&
    name.length <= MAX_NAME_CHARS &&
    !/[[\]\u0000-\u001f]/.test(name) &&
    roleNames.get(`${line.role}\u0000${name}`) === 1 &&
    unnamedContent.get(line.role)?.has(normalized(name)) !== true
  )
    out.push({ line, hint: formatRoleHint(line.role, name), confirm: false });
  const id = element?.id;
  if (id !== undefined && durableId(id) && plainValue(id)) {
    const css = /^[A-Za-z_][\w-]*$/.test(id) ? `#${id}` : `[id=${cssString(id)}]`;
    out.push({ line, hint: formatCssHint('id', id), css, confirm: true, repeats: `[id="${id}"]` });
  }
  const href = line.role === 'link' ? hrefCss(line.url) : undefined;
  if (href !== undefined) out.push({ line, hint: `loc=css:${href}`, css: href, confirm: false });
  return out;
}

/**
 * Durable `loc=` hints for printed main-frame lines: unique on the page and confirmed to be the line's own element.
 * Returns the hint per line and the annotations each hint repeats.
 */
export async function collectLocatorHints(opts: {
  page: Page;
  lines: HintLine[];
  race: <T>(work: Promise<T>) => Promise<T>;
}): Promise<Map<HintLine, { hint: string; repeats?: string }>> {
  const roleNames = new Map<string, number>();
  const unnamedContent = new Map<string, Set<string>>();
  for (const line of opts.lines) {
    if (line.role === undefined) continue;
    if (line.name !== undefined) {
      const key = `${line.role}\u0000${line.name}`;
      roleNames.set(key, (roleNames.get(key) ?? 0) + 1);
    } else if (line.content.length > 0) {
      const texts = unnamedContent.get(line.role) ?? new Set<string>();
      texts.add(normalized(line.content.join(' ')));
      texts.add(normalized(line.content.join('')));
      unnamedContent.set(line.role, texts);
    }
  }
  const perLine = opts.lines.map((line) => candidatesFor(line, roleNames, unnamedContent));
  const selectors = [
    ...new Set(perLine.flat().flatMap((candidate) => (candidate.css !== undefined ? [candidate.css] : []))),
  ];
  const counts = new Map<string, number>();
  if (selectors.length > 0) {
    const found = await opts
      .race(
        opts.page.mainFrame().evaluate((list: string[]) => {
          const roots: ParentNode[] = [document];
          for (const root of roots)
            root.querySelectorAll('*').forEach((element) => {
              if (element.shadowRoot) roots.push(element.shadowRoot);
            });
          return list.map((selector) =>
            roots.reduce((total, root) => total + root.querySelectorAll(selector).length, 0),
          );
        }, selectors),
      )
      .catch((error: unknown) => {
        if (isSnapshotNavigationError(error)) throw error;
        console.warn(`[browserclaw] locator hints skipped (${error instanceof Error ? error.name : 'error'})`);
        return [] as number[];
      });
    selectors.forEach((selector, index) => counts.set(selector, found[index] ?? -1));
  }
  const out = new Map<HintLine, { hint: string; repeats?: string }>();
  let warned = false;
  const unconfirmed = (error: unknown): number => {
    if (isSnapshotNavigationError(error)) throw error;
    if (!warned)
      console.warn(`[browserclaw] some locator hints were left out (${error instanceof Error ? error.name : 'error'})`);
    warned = true;
    return 0;
  };
  await Promise.all(
    perLine.map(async (candidates) => {
      for (const candidate of candidates) {
        if (candidate.css !== undefined && counts.get(candidate.css) !== 1) continue;
        if (candidate.confirm && candidate.css !== undefined) {
          const pwRef = candidate.line.pwRef;
          if (pwRef === undefined) continue;
          const frame = opts.page.mainFrame();
          // The ordinary-field filter runs outside the page's JavaScript world, as the redaction check does (KD115).
          const own = frame
            .locator(`:root >> aria-ref=${pwRef}`)
            .and(frame.locator(`css=${candidate.css}${ORDINARY_FIELD_SELECTOR}`));
          const confirmed = await opts.race(own.count()).catch(unconfirmed);
          if (confirmed !== 1) continue;
        }
        out.set(candidate.line, {
          hint: candidate.hint,
          ...(candidate.repeats !== undefined ? { repeats: candidate.repeats } : {}),
        });
        return;
      }
    }),
  );
  return out;
}
