// Ported from OpenClaw 2026.11.6: sensitive-field-values.ts, pw-role-snapshot.ts redactAiSnapshotFieldValues.
import type { CDPSession, Frame, FrameLocator, Locator, Page } from 'playwright-core';

import { raceWithAbort } from '../abort.js';
import { takeAiSnapshotText } from '../connection.js';

import { isSensitiveFieldDescriptor, SENSITIVE_FIELD_SELECTOR, type FieldDescriptor } from './field-descriptor.js';
import { axValue, type AXNode } from './native-tree.js';
import { getIndentLevel, parseAiSnapshotRef, parseSnapshotLine } from './ref-map.js';
import { SnapshotFormChangedError, withPageFieldSensitivity } from './sensitivity-guard.js';

export { isSensitiveFieldDescriptor, SENSITIVE_FIELD_SELECTOR } from './field-descriptor.js';

export const REDACTED_FIELD_VALUE = '[redacted]';

// listbox: a select shown as a list (size, multiple) keeps its choice in its options.
const VALUE_FIELD_ROLES = new Set(['combobox', 'listbox', 'searchbox', 'spinbutton', 'textbox']);

async function describeFieldViaCdp(session: CDPSession, backendNodeId: number): Promise<FieldDescriptor | null> {
  const described = await session.send('DOM.describeNode', { backendNodeId }).catch(() => null);
  if (described === null || described.node.nodeName === '') return null;
  const attributes = described.node.attributes ?? [];
  const attribute = (name: string): string | undefined => {
    for (let i = 0; i + 1 < attributes.length; i += 2)
      if (attributes[i].toLowerCase() === name) return attributes[i + 1];
    return undefined;
  };
  return { tagName: described.node.nodeName, type: attribute('type'), autocomplete: attribute('autocomplete') };
}

export async function redactSensitiveAXNodeValues(session: CDPSession, nodes: AXNode[]): Promise<void> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const redact = (field: AXNode): void => {
    const pending = [field];
    const seen = new Set<AXNode>();
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (axValue(node.value)) node.value = { value: REDACTED_FIELD_VALUE };
      if (node !== field && axValue(node.name)) node.name = { value: REDACTED_FIELD_VALUE };
      // An option's tooltip repeats its text; the aria tree prints it as a description.
      if (node !== field && axValue(node.description)) node.description = { value: REDACTED_FIELD_VALUE };
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child) pending.push(child);
      }
    }
  };
  // A select with nothing selected has no value and still prints its options.
  const printsContent = (field: AXNode): boolean => {
    const pending = [...(field.childIds ?? [])];
    const seen = new Set<string>();
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      const node = seen.has(id) ? undefined : byId.get(id);
      seen.add(id);
      if (!node) continue;
      if ([node.name, node.value, node.description].some((text) => axValue(text) !== '')) return true;
      pending.push(...(node.childIds ?? []));
    }
    return false;
  };
  await Promise.all(
    nodes
      .filter(
        (node) =>
          VALUE_FIELD_ROLES.has(axValue(node.role).toLowerCase()) &&
          (axValue(node.value) !== '' || printsContent(node)),
      )
      .map(async (node) => {
        const field =
          node.backendDOMNodeId !== undefined && node.backendDOMNodeId > 0
            ? await describeFieldViaCdp(session, node.backendDOMNodeId)
            : null;
        if (!field || isSensitiveFieldDescriptor(field)) redact(node);
      }),
  );
}

// A capture scoped to an element inside a field does not contain the field, so it is looked for above the root.
export async function redactAXNodesInsideSensitiveField(
  session: CDPSession,
  nodes: AXNode[],
  rootBackendNodeId: number,
): Promise<void> {
  const chain = await session.send('Accessibility.getAXNodeAndAncestors', { backendNodeId: rootBackendNodeId });
  const enclosing = chain.nodes.filter(
    (node) => node.backendDOMNodeId !== rootBackendNodeId && VALUE_FIELD_ROLES.has(axValue(node.role).toLowerCase()),
  );
  const sensitive = await Promise.all(
    enclosing.map(async (node) => {
      const field =
        node.backendDOMNodeId !== undefined && node.backendDOMNodeId > 0
          ? await describeFieldViaCdp(session, node.backendDOMNodeId)
          : null;
      return !field || isSensitiveFieldDescriptor(field);
    }),
  );
  if (!sensitive.includes(true)) return;
  for (const node of nodes) {
    if (axValue(node.value)) node.value = { value: REDACTED_FIELD_VALUE };
    if (axValue(node.name)) node.name = { value: REDACTED_FIELD_VALUE };
    if (axValue(node.description)) node.description = { value: REDACTED_FIELD_VALUE };
  }
}

const SNAPSHOT_PROPERTY_LINE = /^(\s*-\s+\/\w+:)\s+\S.*$/s;

function snapshotLineText(line: string): { rest: string; inline: boolean; named: boolean } | null {
  const parsed = parseSnapshotLine(line);
  if (!parsed) return null;
  const attributes = /^(?:\s+\[[^\][]*\])*/.exec(parsed.suffix)?.[0] ?? '';
  const rest = parsed.suffix.slice(attributes.length);
  return { rest, inline: /^: \S/.test(rest) && line.endsWith(rest), named: parsed.name !== undefined };
}

// The parser owns the name's boundaries: Playwright prints some names between slashes instead of quotes.
function withRedactedName(line: string): string {
  const parsed = parseSnapshotLine(line);
  return parsed?.name === undefined
    ? line
    : `${parsed.prefix}${parsed.roleRaw} "${REDACTED_FIELD_VALUE}"${parsed.suffix}`;
}

export async function redactAiSnapshotFieldValues(
  aiSnapshot: string,
  isSensitive: (ref: string) => Promise<boolean>,
): Promise<string> {
  const lines = aiSnapshot.split('\n');
  const fields: { ref: string | null; own: number[]; nested: number[] }[] = [];
  for (const [index, line] of lines.entries()) {
    const parsed = parseSnapshotLine(line);
    if (!parsed || !VALUE_FIELD_ROLES.has(parsed.role)) continue;
    const text = snapshotLineText(line);
    const own = text?.inline === true ? [index] : [];
    const nested: number[] = [];
    if (text?.rest === ':') {
      // A field prints its content as descendants of any role: an editable box its text, a select its options.
      const childDepth = getIndentLevel(line) + 1;
      for (let i = index + 1; i < lines.length && getIndentLevel(lines[i]) >= childDepth; i += 1) {
        const child = snapshotLineText(lines[i]);
        // A property one level down is the field's own (its placeholder); deeper ones belong to its content.
        const property = getIndentLevel(lines[i]) > childDepth && SNAPSHOT_PROPERTY_LINE.test(lines[i]);
        if (child?.inline === true || child?.named === true || property) nested.push(i);
      }
    }
    if (own.length + nested.length > 0) fields.push({ ref: parseAiSnapshotRef(parsed.ref), own, nested });
  }
  const values = new Set<number>();
  const names = new Set<number>();
  await Promise.all(
    fields.map(async ({ ref, own, nested }) => {
      if (ref !== null && !(await isSensitive(ref))) return;
      for (const index of [...own, ...nested]) values.add(index);
      for (const index of nested) names.add(index);
    }),
  );
  for (const index of values) {
    let line = names.has(index) ? withRedactedName(lines[index]) : lines[index];
    const text = snapshotLineText(line);
    if (text?.inline === true) line = `${line.slice(0, line.length - text.rest.length + 2)}${REDACTED_FIELD_VALUE}`;
    else if (text === null) line = line.replace(SNAPSHOT_PROPERTY_LINE, `$1 ${REDACTED_FIELD_VALUE}`);
    lines[index] = line;
  }
  return lines.join('\n');
}

// Selectors are matched outside the page's JavaScript world, so page code cannot change the answer.
export const ORDINARY_FIELD_SELECTOR = `:not(${SENSITIVE_FIELD_SELECTOR})`;

const FIELD_HINT_SELECTOR = `:is(input:not([type=hidden i]), textarea, select, [contenteditable]:not([contenteditable=false i]), ${[...VALUE_FIELD_ROLES].map((role) => `[role~="${role}" i]`).join(', ')})`;
interface FieldHint {
  populated: boolean;
  frames: number;
}

function fieldHint(
  source: { selector: string; valueRoles: string[] } | Element[],
  visibleFieldRoles: string[] = [],
): FieldHint | undefined {
  const valueRoles = Array.isArray(source) ? visibleFieldRoles : source.valueRoles;
  const hint = { populated: false, frames: 0 };
  function mayPrint(element: Element): boolean {
    if (
      element.hasAttribute('aria-owns') ||
      element.hasAttribute('aria-valuenow') ||
      element.hasAttribute('aria-valuetext')
    )
      return true;
    if (element instanceof HTMLTextAreaElement) return element.value !== '';
    if (!(element instanceof HTMLInputElement)) return true;
    if (!['button', 'checkbox', 'file', 'image', 'radio', 'range', 'reset', 'submit'].includes(element.type))
      return element.value !== '';
    const roles = (element.getAttribute('role') ?? '').toLowerCase().split(/\s+/);
    return roles.some((role) => valueRoles.includes(role));
  }
  function visible(element: Element): boolean | undefined {
    const style = getComputedStyle(element);
    if (style.display === 'contents' || typeof element.checkVisibility !== 'function') return undefined;
    if (style.visibility !== 'visible' || !element.checkVisibility()) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function collect(elements: Iterable<Element>, checkVisibility: boolean): boolean {
    for (const element of elements) {
      const frame = element.localName === 'iframe' || element.localName === 'frame';
      if (!frame && (hint.populated || !mayPrint(element))) continue;
      if (checkVisibility) {
        const rendered = visible(element);
        if (rendered === undefined) return false;
        if (!rendered) continue;
      }
      if (frame) hint.frames++;
      else hint.populated = true;
    }
    return true;
  }
  if (Array.isArray(source)) {
    collect(source, false);
  } else {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of roots) {
      if (!collect(Array.from(root.querySelectorAll(source.selector)), true)) return undefined;
      for (const element of Array.from(root.querySelectorAll('*')))
        if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  return hint;
}

const VISIBLE_FRAME_SELECTOR = ':is(iframe, frame):visible';
const pagesWithUnpredictedFields = new WeakMap<Page, string>();

/** Undefined requests the full guard when frame discovery is inconclusive. */
async function framesWithFieldValues(
  page: Page,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Set<Frame> | undefined> {
  if (pagesWithUnpredictedFields.get(page) === page.url()) return undefined;
  const budget = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(250, timeoutMs / 4))));
  const stop = signal ? AbortSignal.any([budget, signal]) : budget;
  const covered = new Set<Frame>();
  let remainingFrames = 32;
  const probe = async (scope: Page | FrameLocator, frameElement?: Locator, hint?: FieldHint): Promise<void> => {
    stop.throwIfAborted();
    if (--remainingFrames < 0) throw new Error('Too many visible frames');
    const result =
      hint ??
      (await scope
        .locator(`${FIELD_HINT_SELECTOR}:visible, ${VISIBLE_FRAME_SELECTOR}`)
        .evaluateAll(fieldHint, [...VALUE_FIELD_ROLES]));
    if (!result) throw new Error('Visible fields are unavailable');
    if (result.populated) {
      let frame: Frame | null = page.mainFrame();
      if (frameElement) {
        const handles = await frameElement.elementHandles();
        try {
          frame = handles.length === 1 ? await handles[0].contentFrame() : null;
          if (!frame) throw new Error('Visible frame is unavailable');
        } finally {
          await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
        }
      }
      for (let owner: Frame | null = frame; owner; owner = owner.parentFrame()) covered.add(owner);
    }
    if (result.frames > remainingFrames) throw new Error('Too many visible frames');
    stop.throwIfAborted();
    const children = scope.locator(VISIBLE_FRAME_SELECTOR);
    await Promise.all(
      Array.from({ length: result.frames }, (_, i) => {
        const element = children.nth(i);
        return probe(element.contentFrame(), element);
      }),
    );
  };
  let mainHint: FieldHint | undefined;
  try {
    mainHint = await raceWithAbort(
      page.evaluate(fieldHint, {
        selector: `${FIELD_HINT_SELECTOR}, iframe, frame`,
        valueRoles: [...VALUE_FIELD_ROLES],
      }),
      stop,
    );
  } catch {
    signal?.throwIfAborted();
    if (stop.aborted) return undefined;
  }
  try {
    await raceWithAbort(probe(page, undefined, mainHint), stop);
    return page.frames().every((frame) => covered.has(frame)) ? undefined : covered;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

async function ordinaryFieldCount(page: Page, ref: string, covered?: Set<Frame>): Promise<number> {
  const field = page.locator(`aria-ref=${ref}`);
  if (!covered) return await field.locator(`:scope${ORDINARY_FIELD_SELECTOR}`).count();
  const handles = await field.elementHandles();
  try {
    if (handles.length !== 1) return 0;
    const owner = await handles[0].ownerFrame();
    if (!owner || !covered.has(owner)) {
      pagesWithUnpredictedFields.set(page, page.url());
      return 0;
    }
    // Resolve in the guarded document's own snapshot, including after a node changes documents.
    return await owner.locator(`:root >> aria-ref=${ref}`).locator(`:scope${ORDINARY_FIELD_SELECTOR}`).count();
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  }
}

export async function takeRedactedAiSnapshotText(
  page: Page,
  timeoutMs: number,
  opts: { boxes?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  const covered = await framesWithFieldValues(page, timeoutMs, opts.signal);
  if (covered?.size === 0) {
    const text = await takeAiSnapshotText(page, Math.max(1, Math.ceil(deadline - performance.now())), opts);
    // The hint precedes the sample, so every value that appeared in the meantime must be masked.
    const redacted = await redactAiSnapshotFieldValues(text, () => Promise.resolve(true));
    if (text !== redacted) pagesWithUnpredictedFields.set(page, page.url());
    return redacted;
  }
  let warned = false;
  let raw: string | undefined;
  try {
    return await withPageFieldSensitivity(
      page,
      Math.max(1, Math.ceil(deadline - performance.now())),
      async () => {
        raw = await takeAiSnapshotText(page, Math.max(1, Math.ceil(deadline - performance.now())), opts);
        return await redactAiSnapshotFieldValues(raw, async (ref) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const ordinary = await Promise.race([
              // Scoped to the referenced element; intersecting with a page-wide locator rescans the document per field.
              ordinaryFieldCount(page, ref, covered),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => {
                    reject(new Error('Sensitive field check timed out'));
                  },
                  Math.max(1, Math.ceil(deadline - performance.now() - Math.min(25, timeoutMs / 4))),
                );
              }),
            ]);
            return ordinary !== 1;
          } catch (error) {
            if (!warned)
              console.warn(
                `[browserclaw] masked a field value that could not be checked (${error instanceof Error ? error.message.split('\n', 1)[0] : 'error'})`,
              );
            warned = true;
            return true;
          } finally {
            clearTimeout(timer);
          }
        });
      },
      covered,
    );
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (raw === undefined || !(error instanceof SnapshotFormChangedError)) throw error;
    console.warn('[browserclaw] masked form values because their capture could not be verified');
    return await redactAiSnapshotFieldValues(raw, () => Promise.resolve(true));
  }
}
