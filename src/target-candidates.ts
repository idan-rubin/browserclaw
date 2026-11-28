// Adapted from ego lite (MIT): src/element-resolver.ts
import type { Frame, Locator, Page } from 'playwright-core';

import type { AmbiguousTargetCandidate } from './errors.js';
import { raceDeadline, type ActionDeadline } from './ref-resolver.js';
import { REDACTED_FIELD_VALUE, SENSITIVE_FIELD_SELECTOR } from './snapshot/sensitive-field-values.js';

const MAX_CANDIDATES = 5;
const MAX_NAME_CHARS = 80;
const VALUE_FIELD_ROLES = ['combobox', 'listbox', 'searchbox', 'spinbutton', 'textbox'];
const VALUE_FIELD_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  ...VALUE_FIELD_ROLES.map((role) => `[role=${role}]`),
].join(', ');
// Matched by Playwright's isolated selector engine, so page code cannot hide a secret from it.
const SENSITIVE_OR_AROUND = `:is(${SENSITIVE_FIELD_SELECTOR}), :is(${SENSITIVE_FIELD_SELECTOR}) *, :has(${SENSITIVE_FIELD_SELECTOR})`;

interface Described {
  tag: string;
  role: string | null;
  name: string;
  disabled: boolean;
}

/** Describe up to five matches without reading any form value; sensitive fields print `[redacted]`. */
export async function describeTargetCandidates(
  scope: Page | Frame,
  locator: Locator,
  opts: { deadline: ActionDeadline; signal?: AbortSignal },
): Promise<AmbiguousTargetCandidate[]> {
  let described: Described[];
  try {
    described = await raceDeadline(
      locator.evaluateAll(
        (elements, limits): Described[] =>
          elements.slice(0, limits.max).map((element) => {
            const tag = element.tagName.toLowerCase();
            const role = element.getAttribute('role');
            const valueField =
              ['input', 'textarea', 'select'].includes(tag) ||
              (element instanceof HTMLElement && element.isContentEditable) ||
              limits.valueRoles.includes(role ?? '');
            const attribute = (names: string[]): string => {
              for (const name of names) {
                const value = element.getAttribute(name);
                if (value !== null && value.trim() !== '') return value;
              }
              return '';
            };
            const ownText = (): string => {
              if (!element.querySelector(limits.valueFields))
                return element instanceof HTMLElement ? element.innerText : element.textContent;
              const parts: string[] = [];
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const field = node.parentElement?.closest(limits.valueFields);
                if (field && field !== element && element.contains(field)) continue;
                parts.push(node.textContent ?? '');
              }
              return parts.join(' ');
            };
            const text = valueField
              ? attribute(['aria-label', 'title', 'placeholder'])
              : attribute(['aria-label', 'alt', 'title']) || ownText();
            return {
              tag,
              role,
              name: text.replace(/\s+/g, ' ').trim().slice(0, limits.chars),
              disabled: element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true',
            };
          }),
        {
          max: MAX_CANDIDATES,
          chars: MAX_NAME_CHARS,
          valueRoles: VALUE_FIELD_ROLES,
          valueFields: VALUE_FIELD_SELECTOR,
        },
      ),
      opts.deadline,
      opts,
    );
  } catch (error) {
    if (opts.signal?.aborted === true) throw error;
    console.warn(
      `[browserclaw] could not describe the matching elements (${error instanceof Error ? error.name : 'error'})`,
    );
    return [];
  }
  const sensitive = await Promise.all(
    described.map((_, index) =>
      raceDeadline(locator.nth(index).and(scope.locator(SENSITIVE_OR_AROUND)).count(), opts.deadline, opts).then(
        (count) => count > 0,
        (error: unknown) => {
          console.warn(
            `[browserclaw] masked a candidate that could not be checked (${error instanceof Error ? error.name : 'error'})`,
          );
          return true;
        },
      ),
    ),
  );
  return described.map((candidate, index) => ({
    index,
    tag: candidate.tag,
    ...(candidate.role !== null && candidate.role !== '' ? { role: candidate.role } : {}),
    name: sensitive[index] ? REDACTED_FIELD_VALUE : candidate.name,
    disabled: candidate.disabled,
  }));
}
