/**
 * DOM enrichment layer for the accessibility snapshot.
 *
 * Playwright's accessibility tree captures elements with semantic ARIA roles and
 * accessible names. This is excellent coverage for well-structured pages, but it
 * silently omits interactive elements that lack accessible names — icon-only buttons,
 * custom components with only an `id`, elements identified by `data-testid` / `data-cy`,
 * and similar patterns common in real-world SPAs.
 *
 * This module performs a complementary DOM scan that finds those missed elements and
 * adds them to the ref map. The accessibility tree and the DOM scan are peers:
 * together they produce a richer snapshot than either alone.
 *
 * Inspired by Felix Mortas' email-cons-agent, which first demonstrated that a DOM-based
 * secondary scan can reliably surface elements the a11y tree silently drops.
 *
 * Traversal:
 *  - Main document + any iframe named via `frameSelector`
 *  - Recursively descends into open shadow roots
 *  - Optional `rootSelector` scopes the scan to a subtree
 *
 * Not covered: closed shadow roots, and elements made interactive only by
 * untyped listeners (`span[onclick]` without a role). Contributions welcome.
 */

import { randomUUID } from 'node:crypto';

import type { ElementHandle, Frame, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';
import { allocateRefId, type RefCapture } from '../ref-registry.js';
import {
  AX_REF_MARKER_ATTRIBUTE,
  BROWSER_REF_MARKER_ATTRIBUTE,
  DOM_REF_STAMP_ATTRIBUTE,
  raceDeadline,
  refRegistryFor,
  type ActionDeadline,
  createActionDeadline,
} from '../ref-resolver.js';
import type { RoleRefs } from '../types.js';

import { checkEnrichment } from './capture-budget.js';
import { isSnapshotNavigationError } from './capture-guard.js';
import { PASSWORD_FIELD_MARKER_ATTRIBUTE } from './field-descriptor.js';
import { isSensitiveFieldDescriptor, ORDINARY_FIELD_SELECTOR, REDACTED_FIELD_VALUE } from './sensitive-field-values.js';

// ── Tunables ──

/** Upper bound on enriched elements per snapshot. Prevents runaway growth on huge SPAs. */
const MAX_ENRICHED_ELEMENTS = 200;

/** Upper bound on data-* attributes collected per element. */
const MAX_DATA_ATTRS_PER_ELEMENT = 5;

/** Upper bound on the length of any single attribute value included in the snapshot. */
const MAX_ATTR_VALUE_LEN = 120;

// ── Types ──

export interface EnrichmentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * An interactive DOM element found by the enrichment scan.
 * `ref` is the element's `data-bc-ref` stamp: a ref it keeps from an earlier snapshot, or a
 * placeholder the scan wrote that is renamed to a fresh ref once the element gets one.
 */
export interface DomEnrichedElement {
  ref: string;
  /** Lower-cased HTML tag name (e.g. `'button'`, `'input'`, `'a'`) */
  tagName: string;
  /** Explicit `role` attribute value, or `null` if absent */
  explicitRole: string | null;
  /** The element's `id` attribute, or `''` if absent */
  id: string;
  /** `type` attribute for `<input>` elements, otherwise `null` */
  inputType: string | null;
  /** The element's `autocomplete` attribute, or `null` if absent */
  autocomplete?: string | null;
  /** Up to five `data-*` attributes, in source order */
  dataAttrs: { name: string; value: string }[];
  /** `<select multiple>` */
  multiple?: boolean;
  /** `<select size>` */
  size?: number;
  /** An `<input list>` with a datalist */
  hasList?: boolean;
  /** Viewport-relative bounding box from the scan */
  rect?: EnrichmentRect;
}

/** Scope options for the enrichment scan. */
export interface EnrichmentScope {
  redact?: (text: string) => string;
  /** CSS selector scoping the scan to a subtree of the document. Empty = whole document. */
  rootSelector?: string;
  /** Element whose subtree the scan covers (a snapshot `root`). */
  rootHandle?: ElementHandle;
  /** CSS selector targeting an iframe whose document should be scanned. Empty = main frame. */
  frameSelector?: string;
  /** Already-resolved frame; prevents a selector from silently switching to a replacement iframe. */
  frame?: Frame;
  /** Native role capture has already bound these elements in the current snapshot. */
  skipNativeMarkedElements?: boolean;
  /** Registry capture the found elements join; without one the scan commits its own partial capture. */
  capture?: RefCapture;
  /** Return true when the element is already described by an aria line (it then gets no line or ref). */
  pair?: (element: DomEnrichedElement) => boolean;
  deadline?: ActionDeadline;
  signal?: AbortSignal;
}

export interface EnrichedLine {
  ref: string;
  line: string;
  rect?: EnrichmentRect;
}

// ── Role mapping ──

const PRINTABLE_ROLE = /^[\w -]+$/;

/** The role Playwright's aria snapshot gives the element, so a scan result can be paired with its aria line. */
export function enrichmentRole(el: DomEnrichedElement): string {
  const explicitRole = el.explicitRole?.trim();
  if (explicitRole !== undefined && PRINTABLE_ROLE.test(explicitRole)) return explicitRole;

  switch (el.tagName) {
    case 'a':
      return 'link';
    case 'textarea':
      return 'textbox';
    case 'select':
      return el.multiple === true || (el.size ?? 0) > 1 ? 'listbox' : 'combobox';
    case 'input': {
      const t = (el.inputType ?? 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (['submit', 'button', 'reset', 'image', 'file'].includes(t)) return 'button';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (el.hasList === true && ['search', 'text', 'email', 'tel', 'url'].includes(t)) return 'combobox';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    default:
      return PRINTABLE_ROLE.test(el.tagName) ? el.tagName : 'generic';
  }
}

// ── Attribute-value sanitization ──

/**
 * Sanitize a raw attribute value before interpolating it into the snapshot text.
 * Strips characters that could break out of the `[name="value"]` annotation or
 * smuggle new lines into the snapshot — a prompt-injection surface for LLM
 * consumers. Also caps the length so page-controlled data can't balloon the
 * snapshot beyond its budget.
 */
function sanitizeAttrValue(value: string): string {
  let v = value;
  if (v.length > MAX_ATTR_VALUE_LEN) v = `${v.slice(0, MAX_ATTR_VALUE_LEN)}…`;
  return v
    .replace(/["[\]\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cssEscape(text: string): string {
  return text.replace(/[^a-z0-9_-]/giu, (char) => `\\${(char.codePointAt(0) ?? 0).toString(16)} `);
}

function carriesValue({ name, value }: { name: string; value: string }): string {
  const shown = value.slice(0, MAX_ATTR_VALUE_LEN);
  return `[${cssEscape(name)}${shown === value ? '' : '^'}="${cssEscape(shown)}"]`;
}

// One isolated-world read checks the proposed values against their stamped elements.
async function verifyMainFrameAttributes(
  page: Page,
  elements: DomEnrichedElement[],
  timeoutMs: number,
): Promise<boolean[][]> {
  return await withPlaywrightPageCdpSession(
    page,
    async (session) => {
      const { frameTree } = await session.send('Page.getFrameTree');
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'browserclaw-enrichment',
      });
      const rows = elements.map(({ ref, dataAttrs }) => [
        ref,
        dataAttrs.map(({ name, value }) => [
          name,
          value.slice(0, MAX_ATTR_VALUE_LEN),
          value.length > MAX_ATTR_VALUE_LEN,
        ]),
      ]);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        executionContextId,
        returnByValue: true,
        arguments: [{ value: rows }, { value: DOM_REF_STAMP_ATTRIBUTE }, { value: ORDINARY_FIELD_SELECTOR }],
        functionDeclaration: `function(rows, stamp, ordinary) {
        const indices = new Map(rows.map(([ref], i) => [ref, i]));
        const matches = rows.map(([, attrs]) => attrs.map(() => false));
        const roots = [document];
        for (const root of roots) {
          for (const el of root.querySelectorAll('[' + stamp + ']')) {
            const i = indices.get(el.getAttribute(stamp));
            if (i === undefined || !el.matches(ordinary)) continue;
            rows[i][1].forEach(([name, value, prefix], j) => {
              const actual = el.getAttribute(name);
              if (actual !== null && (prefix ? actual.startsWith(value) : actual === value)) matches[i][j] = true;
            });
          }
          if (matches.every(attrs => attrs.every(Boolean))) break;
          for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
        }
        return matches;
      }`,
      });
      const matches: unknown = result.value;
      if (
        exceptionDetails ||
        !Array.isArray(matches) ||
        matches.length !== rows.length ||
        !matches.every(
          (attrs: unknown, i) =>
            Array.isArray(attrs) &&
            attrs.length === elements[i].dataAttrs.length &&
            attrs.every((value) => typeof value === 'boolean'),
        )
      )
        throw new Error('Browser did not verify the enrichment attributes');
      return matches as boolean[][];
    },
    timeoutMs,
  );
}

// ── Pure snapshot builder ──

/**
 * Convert a list of DOM-enriched elements into snapshot lines and ref entries.
 *
 * This function is pure (no I/O) so it can be unit-tested independently of
 * `page.evaluate`. The caller is responsible for supplying elements that have
 * already had `data-bc-ref` written to them in the browser.
 *
 * Output line format:
 *   `- <role> [ref=eN] [id="..."] [type="..."] [data-*="..."]`
 */
function attributeTokens(el: DomEnrichedElement, withType: boolean): string[] {
  const attrs: string[] = [];
  const safeId = sanitizeAttrValue(el.id);
  if (safeId) attrs.push(`[id="${safeId}"]`);
  if (withType && el.tagName === 'input' && el.inputType !== null && el.inputType !== '') {
    attrs.push(`[type="${sanitizeAttrValue(el.inputType)}"]`);
  }
  const sensitive = isSensitiveFieldDescriptor({
    tagName: el.tagName,
    type: el.inputType,
    autocomplete: el.autocomplete,
  });
  for (const { name, value } of el.dataAttrs) {
    const safeName = name.replace(/[^a-z0-9-]/gi, '');
    if (!safeName.startsWith('data-')) continue;
    attrs.push(`[${safeName}="${sanitizeAttrValue(sensitive ? REDACTED_FIELD_VALUE : value)}"]`);
  }
  return attrs;
}

/** The id and data-* tokens printed on the aria line an element pairs with (masked like enrichment lines). */
export function enrichmentAnnotations(el: DomEnrichedElement): string[] {
  return attributeTokens(el, false);
}

export function buildDomEnrichedLines(elements: DomEnrichedElement[]): { lines: string[]; refs: RoleRefs } {
  const lines: string[] = [];
  const refs: RoleRefs = {};

  for (const el of elements) {
    const role = enrichmentRole(el);
    const attrs = attributeTokens(el, true);
    const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
    lines.push(`- ${role} [ref=${el.ref}]${attrStr}`);

    refs[el.ref] = {
      role,
      selector: `[data-bc-ref="${el.ref}"]`,
    };
  }

  return { lines, refs };
}

// ── DOM scan ──

/** CSS selectors for elements that browserclaw considers interactive. */
const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="menuitem"]',
].join(',');

interface ScanArgs {
  selector: string;
  rootSelector: string;
  rootHandle: Node | null;
  maxElements: number;
  maxDataAttrs: number;
  skipNativeMarkedElements: boolean;
  reusable: string[];
  nonce: string;
  stamp: string;
  marker: string;
  axMarker: string;
  passwordMarker: string;
}

/**
 * Scan the live DOM for interactive elements that the accessibility snapshot missed.
 *
 * **What it finds:** Elements matching standard interactive selectors. Shadow roots are
 * traversed recursively so web-component-based UIs are discoverable too. Elements with no
 * identifying attributes (`id` or `data-*`) are skipped.
 *
 * **What it does:** Each found element keeps its `data-bc-ref` stamp from an earlier snapshot
 * when that stamp is still one of this document's enrichment refs, and gets a fresh ref
 * otherwise. Stamps that are not enrichment refs are removed from the document. Elements the
 * caller pairs with an aria line get no line and no ref; the line carries their id and data-*.
 *
 * @param page   Playwright page (must have completed its AI snapshot first)
 * @param scope  Optional root / frame scope, the registry capture to join and the aria pairing
 */
export async function enrichSnapshotFromDom(
  page: Page,
  scope: EnrichmentScope = {},
): Promise<{ lines: string[]; refs: RoleRefs; items: EnrichedLine[] }> {
  const rootSelector = scope.rootSelector?.trim() ?? '';
  const frameSelector = scope.frameSelector?.trim() ?? '';
  const deadline = scope.deadline ?? createActionDeadline(5000);
  const race = <T>(work: Promise<T>, onLate?: (value: T) => void): Promise<T> =>
    raceDeadline(work, deadline, { signal: scope.signal, onLate });

  let context: Page | Frame = scope.frame ?? page;
  if (!scope.frame && frameSelector !== '') {
    const handle = await page.$(frameSelector);
    const frame = handle ? await handle.contentFrame() : null;
    if (handle) await handle.dispose();
    if (!frame) return { lines: [], refs: {}, items: [] };
    context = frame;
  }
  const frame = scope.frame ?? (context === page ? page.mainFrame() : (context as Frame));
  const registry = refRegistryFor(page);
  const { epoch } = await registry.documentEpoch(frame, race);
  const reusable = registry.domStamps(frame, epoch);
  const nonce = randomUUID();

  const scanned = await race(
    context.evaluate(
      (args: ScanArgs): DomEnrichedElement[] => {
        const reusable = new Set(args.reusable);
        const scanRoot: ParentNode | null =
          (args.rootHandle as ParentNode | null) ??
          (args.rootSelector !== '' ? document.querySelector(args.rootSelector) : document);

        const found: { el: Element; info: Omit<DomEnrichedElement, 'ref'> }[] = [];

        const processElement = (el: Element): void => {
          if (found.length >= args.maxElements) return;
          if (args.skipNativeMarkedElements && /^e\d+$/.test(el.getAttribute(args.marker) ?? '')) return;

          const id = (el as HTMLElement).id;

          const dataAttrs: { name: string; value: string }[] = [];
          for (let i = 0; i < el.attributes.length && dataAttrs.length < args.maxDataAttrs; i++) {
            const attr = el.attributes.item(i);
            if (
              attr &&
              attr.name.startsWith('data-') &&
              attr.name !== args.stamp &&
              attr.name !== args.marker &&
              attr.name !== args.axMarker &&
              attr.name !== args.passwordMarker &&
              !attr.name.startsWith('data-browserclaw-capture-')
            ) {
              dataAttrs.push({ name: attr.name, value: attr.value });
            }
          }

          if (id === '' && dataAttrs.length === 0) return;

          const ariaHidden = el.getAttribute('aria-hidden');
          if (ariaHidden !== null && ariaHidden !== 'false') return;
          const style = window.getComputedStyle(el as HTMLElement);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const rect = (el as HTMLElement).getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return;

          const size = Number(el.getAttribute('size') ?? '0');
          found.push({
            el,
            info: {
              tagName: el.tagName.toLowerCase(),
              explicitRole: el.getAttribute('role'),
              id,
              inputType: el.getAttribute('type'),
              autocomplete: el.getAttribute('autocomplete'),
              dataAttrs,
              ...(el.hasAttribute('multiple') ? { multiple: true } : {}),
              ...(Number.isFinite(size) && size > 0 ? { size } : {}),
              ...(el.hasAttribute('list') ? { hasList: true } : {}),
              rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            },
          });
        };

        const walk = (root: ParentNode, scan: boolean): void => {
          const candidates =
            scan && found.length < args.maxElements
              ? new Set(Array.from(root.querySelectorAll(args.selector)))
              : undefined;
          root.querySelectorAll('*').forEach((el) => {
            const stamp = el.getAttribute(args.stamp);
            if (stamp !== null && !reusable.has(stamp)) el.removeAttribute(args.stamp);
            if (candidates?.has(el) === true) processElement(el);
            if (el.shadowRoot) walk(el.shadowRoot, scan);
          });
        };
        if (scanRoot === document) {
          walk(document, true);
        } else {
          walk(document, false);
          if (scanRoot) walk(scanRoot, true);
        }
        // A stamp keeps its ref only on the one element carrying it; copies of a stamp all get fresh refs.
        const carriers = new Map<string, number>();
        for (const { el } of found) {
          const stamp = el.getAttribute(args.stamp) ?? '';
          if (reusable.has(stamp)) carriers.set(stamp, (carriers.get(stamp) ?? 0) + 1);
        }
        let fresh = 0;
        const results: DomEnrichedElement[] = [];
        for (const { el, info } of found) {
          const stamp = el.getAttribute(args.stamp) ?? '';
          if (reusable.has(stamp) && carriers.get(stamp) === 1) {
            results.push({ ...info, ref: stamp });
            continue;
          }
          const ref = `${args.nonce}:${String(fresh++)}`;
          el.setAttribute(args.stamp, ref);
          results.push({ ...info, ref });
        }
        return results;
      },
      {
        selector: INTERACTIVE_SELECTOR,
        rootSelector,
        rootHandle: scope.rootHandle ?? null,
        maxElements: MAX_ENRICHED_ELEMENTS,
        maxDataAttrs: MAX_DATA_ATTRS_PER_ELEMENT,
        skipNativeMarkedElements: scope.skipNativeMarkedElements === true,
        reusable,
        nonce,
        stamp: DOM_REF_STAMP_ATTRIBUTE,
        marker: BROWSER_REF_MARKER_ATTRIBUTE,
        axMarker: AX_REF_MARKER_ATTRIBUTE,
        passwordMarker: PASSWORD_FIELD_MARKER_ATTRIBUTE,
      },
    ),
  );

  // The scan ran in the page's JavaScript world. A ref it returns goes into selectors and the snapshot's ref map, so
  // it must be a stamp this document may keep, carried once, or a later placeholder the scan was told to write; a
  // data value is kept only when a selector, matched outside that world, finds an ordinary element that carries this
  // stamp and that value. A stamp alone can be stale or shared.
  checkEnrichment(scanned);
  const reusableSet = new Set(reusable);
  const kept = new Set<string>();
  let nextPlaceholder = 0;
  const elements = scanned.filter((el) => {
    const placeholder = el.ref.startsWith(`${nonce}:`) ? Number(el.ref.slice(nonce.length + 1)) : NaN;
    if (
      Number.isInteger(placeholder) &&
      placeholder >= nextPlaceholder &&
      el.ref === `${nonce}:${String(placeholder)}`
    ) {
      nextPlaceholder = placeholder + 1;
      return true;
    }
    if (!reusableSet.has(el.ref) || kept.has(el.ref)) return false;
    kept.add(el.ref);
    return true;
  });
  if (elements.length !== scanned.length)
    console.warn(
      `[browserclaw] dropped ${String(scanned.length - elements.length)} enrichment result(s) whose stamp did not match`,
    );
  let warned = false;
  const carried = async (ref: string, attrs: DomEnrichedElement['dataAttrs']): Promise<boolean> => {
    const selector = `[data-bc-ref="${ref}"]${attrs.map(carriesValue).join('')}${ORDINARY_FIELD_SELECTOR}`;
    // A query that enters shadow roots walks the whole document, so it runs only when the plain one finds nothing.
    for (const engine of ['css:light', 'css']) {
      const found = await Promise.resolve()
        .then(() => race(context.locator(`${engine}=${selector}`).count()))
        .catch((error: unknown) => {
          if (isSnapshotNavigationError(error)) throw error;
          // The message can quote the selector, which carries the data values.
          if (!warned)
            console.warn(
              `[browserclaw] masked data values that could not be checked (${error instanceof Error ? error.name : 'error'})`,
            );
          warned = true;
          return 0;
        });
      if (found > 0) return true;
    }
    return false;
  };
  const withData = elements.filter((el) => el.dataAttrs.length > 0);
  const verified =
    frame === page.mainFrame() && withData.length > 4
      ? await race(verifyMainFrameAttributes(page, withData, deadline.remaining())).catch((error: unknown) => {
          if (isSnapshotNavigationError(error)) throw error;
          return undefined;
        })
      : undefined;
  if (verified) {
    for (const [i, element] of withData.entries()) {
      element.dataAttrs = element.dataAttrs.map((attr, j) =>
        verified[i][j] ? attr : { name: attr.name, value: REDACTED_FIELD_VALUE },
      );
    }
  } else {
    await Promise.all(
      withData.map(async (el) => {
        if (await carried(el.ref, el.dataAttrs)) return;
        el.dataAttrs = await Promise.all(
          el.dataAttrs.map(async (attr) =>
            (await carried(el.ref, [attr])) ? attr : { name: attr.name, value: REDACTED_FIELD_VALUE },
          ),
        );
      }),
    );
  }

  const capture = scope.capture ?? registry.beginCapture({ complete: false, namespace: 'e' });
  const rename: Record<string, string> = {};
  const remove: string[] = [];
  const listed: DomEnrichedElement[] = [];
  for (const el of elements) {
    const placeholder = el.ref.startsWith(`${nonce}:`);
    if (scope.redact) {
      el.id = scope.redact(el.id);
      for (const attr of el.dataAttrs) attr.value = scope.redact(attr.value);
    }
    if (scope.pair?.(el) === true) {
      if (!placeholder) {
        remove.push(el.ref);
        capture.retire(el.ref);
      }
      continue;
    }
    const id = placeholder ? allocateRefId() : el.ref;
    capture.register({
      kind: 'dom',
      frame,
      epoch,
      identity: id,
      id,
      info: { role: enrichmentRole(el), selector: `[${DOM_REF_STAMP_ATTRIBUTE}="${id}"]` },
    });
    if (placeholder) rename[el.ref] = id;
    listed.push({ ...el, ref: id });
  }
  if (Object.keys(rename).length > 0 || remove.length > 0 || nextPlaceholder > 0) {
    await race(
      context.evaluate(
        (args: { stamp: string; nonce: string; rename: Record<string, string>; remove: string[] }) => {
          const remove = new Set(args.remove);
          const roots: ParentNode[] = [document];
          for (const root of roots) {
            root.querySelectorAll('*').forEach((el) => {
              const stamp = el.getAttribute(args.stamp);
              if (stamp !== null) {
                const renamed = Object.hasOwn(args.rename, stamp) ? args.rename[stamp] : undefined;
                if (renamed !== undefined) el.setAttribute(args.stamp, renamed);
                else if (remove.has(stamp) || stamp.startsWith(`${args.nonce}:`)) el.removeAttribute(args.stamp);
              }
              if (el.shadowRoot) roots.push(el.shadowRoot);
            });
          }
        },
        { stamp: DOM_REF_STAMP_ATTRIBUTE, nonce, rename, remove },
      ),
    );
  }
  if (!scope.capture) capture.commit();
  const built = buildDomEnrichedLines(listed);
  return {
    ...built,
    items: listed.map((el, index) => ({
      ref: el.ref,
      line: built.lines[index],
      ...(el.rect ? { rect: el.rect } : {}),
    })),
  };
}

// ── Merge helper ──

/**
 * Merge the baseline a11y snapshot with the DOM-enriched addendum.
 * No-op when the enrichment produced no new elements.
 */
export function mergeSnapshotWithEnrichment(
  built: { snapshot: string; refs: RoleRefs },
  enriched: { lines: string[]; refs: RoleRefs },
): { snapshot: string; refs: RoleRefs } {
  if (enriched.lines.length === 0) return built;
  return {
    snapshot: `${built.snapshot}\n${enriched.lines.join('\n')}`,
    refs: { ...built.refs, ...enriched.refs },
  };
}
