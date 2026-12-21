// Ported from OpenClaw 2026.11.6: sensitive-field-values.ts, pw-role-snapshot.ts redactAiSnapshotFieldValues.
import type { CDPSession, Page } from 'playwright-core';

import { takeAiSnapshotText } from '../connection.js';

import { checkSnapshotText } from './capture-budget.js';
import {
  isSensitiveFieldDescriptor,
  PASSWORD_FIELD_MARKER_ATTRIBUTE,
  SENSITIVE_FIELD_SELECTOR,
  type FieldDescriptor,
} from './field-descriptor.js';
import { axValue, type AXNode } from './native-tree.js';
import { getIndentLevel, parseAiSnapshotRef, parseSnapshotLine } from './ref-map.js';
import { SnapshotFormChangedError, withPageFieldSensitivity } from './sensitivity-guard.js';
import { SnapshotLabelFragments } from './snapshot-labels.js';

export { isSensitiveFieldDescriptor, SENSITIVE_FIELD_SELECTOR } from './field-descriptor.js';

export const REDACTED_FIELD_VALUE = '[redacted]';

// listbox: a select shown as a list (size, multiple) keeps its choice in its options.
const VALUE_FIELD_ROLES = new Set(['combobox', 'listbox', 'searchbox', 'spinbutton', 'textbox']);

function normalizePrintedText(text: string): string {
  return text
    .replace(/[\u200b\u00ad]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function fieldRedactor(values: ReadonlySet<string>): (text: string) => string {
  const variants = new Set<string>();
  for (const value of values) {
    for (const form of [value, normalizePrintedText(value)]) {
      if (!form) continue;
      variants.add(form);
      variants.add(JSON.stringify(form).slice(1, -1));
    }
  }
  if (!variants.size) return (text) => text;
  const long = [...variants].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
  return (text) => {
    if (!text || text === REDACTED_FIELD_VALUE) return text;
    const normalized = normalizePrintedText(text);
    if (variants.has(text) || variants.has(normalized)) return REDACTED_FIELD_VALUE;
    for (const value of long) {
      if (text.includes(value)) text = text.replaceAll(value, REDACTED_FIELD_VALUE);
      if (normalized.includes(value) && normalizePrintedText(text).includes(value)) return REDACTED_FIELD_VALUE;
    }
    return text;
  };
}

export function scrubAXMetadata(nodes: AXNode[], values: ReadonlySet<string>): void {
  if (!values.size) return;
  const redact = fieldRedactor(values);
  const labels = new SnapshotLabelFragments(values);
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const seen = new Set<string>();
  const pending = nodes.map((node) => ({ node, depth: 0 })).reverse();
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { node, depth } = entry;
    if (seen.has(node.nodeId)) continue;
    seen.add(node.nodeId);
    for (const attr of [node.name, node.description, node.value]) {
      if (attr && typeof attr.value === 'string') attr.value = redact(attr.value);
    }
    const role = axValue(node.role).toLowerCase();
    const name = axValue(node.name);
    const children = node.childIds?.map((id) => byId.get(id)).filter((child) => child !== undefined) ?? [];
    labels.enter(depth, role, role !== 'statictext' && role !== 'inlinetextbox' && Boolean(name));
    if (role !== 'inlinetextbox') {
      labels.add(depth, name, () => {
        node.name = { value: REDACTED_FIELD_VALUE };
        for (const child of children)
          if (axValue(child.role) === 'InlineTextBox') child.name = { value: REDACTED_FIELD_VALUE };
      });
    }
    if (labels.matches(axValue(node.description))) node.description = { value: REDACTED_FIELD_VALUE };
    if (/^(?:option|combobox|listbox)$/.test(role) && labels.matches(axValue(node.value)))
      node.value = { value: REDACTED_FIELD_VALUE };
    for (let i = children.length - 1; i >= 0; i--) pending.push({ node: children[i], depth: depth + 1 });
  }
  labels.flush();
}

function repeatsPrintedText(name: string, printed: ReadonlySet<string>): boolean {
  if (name === '' || printed.size === 0) return false;
  const normalized = normalizePrintedText(name);
  for (const text of printed) if (normalized.includes(text)) return true;
  return false;
}

async function describeFieldViaCdp(session: CDPSession, backendNodeId: number): Promise<FieldDescriptor | null> {
  const described = await session.send('DOM.describeNode', { backendNodeId }).catch(() => null);
  if (described === null || described.node.nodeName === '') return null;
  const attributes = described.node.attributes ?? [];
  const attribute = (name: string): string | undefined => {
    for (let i = 0; i + 1 < attributes.length; i += 2)
      if (attributes[i].toLowerCase() === name) return attributes[i + 1];
    return undefined;
  };
  return {
    tagName: described.node.nodeName,
    type: attribute('type'),
    autocomplete: attribute('autocomplete'),
    marked: attribute(PASSWORD_FIELD_MARKER_ATTRIBUTE) !== undefined,
  };
}

export async function redactSensitiveAXNodeValues(session: CDPSession, nodes: AXNode[]): Promise<void> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const parents = new Map<string, AXNode>();
  for (const node of nodes) for (const id of node.childIds ?? []) parents.set(id, node);
  const redact = (field: AXNode): void => {
    const printed = new Set<string>();
    const pending = [field];
    const seen = new Set<AXNode>();
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (seen.has(node)) continue;
      seen.add(node);
      printed.add(normalizePrintedText(axValue(node.value)));
      if (axValue(node.value)) node.value = { value: REDACTED_FIELD_VALUE };
      if (node !== field) {
        printed.add(normalizePrintedText(axValue(node.name)));
        printed.add(normalizePrintedText(axValue(node.description)));
        if (axValue(node.name)) node.name = { value: REDACTED_FIELD_VALUE };
        // An option's tooltip repeats its text; the aria tree prints it as a description.
        if (axValue(node.description)) node.description = { value: REDACTED_FIELD_VALUE };
      }
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child) pending.push(child);
      }
    }
    printed.delete('');
    // A cell or row is named from its content, the value of a field inside it included.
    if (repeatsPrintedText(axValue(field.name), printed)) field.name = { value: REDACTED_FIELD_VALUE };
    if (repeatsPrintedText(axValue(field.description), printed)) field.description = { value: REDACTED_FIELD_VALUE };
    for (let node = parents.get(field.nodeId); node && !seen.has(node); node = parents.get(node.nodeId)) {
      seen.add(node);
      if (repeatsPrintedText(axValue(node.name), printed)) node.name = { value: REDACTED_FIELD_VALUE };
      if (repeatsPrintedText(axValue(node.description), printed)) node.description = { value: REDACTED_FIELD_VALUE };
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
  const fields = nodes.filter(
    (node) =>
      VALUE_FIELD_ROLES.has(axValue(node.role).toLowerCase()) && (axValue(node.value) !== '' || printsContent(node)),
  );
  const sensitive = await Promise.all(
    fields.map(async (node) => {
      const field =
        node.backendDOMNodeId !== undefined && node.backendDOMNodeId > 0
          ? await describeFieldViaCdp(session, node.backendDOMNodeId)
          : null;
      return !field || isSensitiveFieldDescriptor(field);
    }),
  );
  for (const [index, field] of fields.entries()) if (sensitive[index]) redact(field);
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

const YAML_ESCAPES = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

export function unquotedYamlValue(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw
    .slice(1, -1)
    .replace(/\\(?:x([0-9a-fA-F]{2})|(.))/gs, (_escape, hex: string | undefined, char: string) =>
      hex === undefined ? (YAML_ESCAPES.get(char) ?? char) : String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

function printedInlineText(line: string): string {
  const text = snapshotLineText(line);
  return text?.inline === true ? unquotedYamlValue(text.rest.slice(2)) : '';
}

export async function redactAiSnapshotFieldValues(
  aiSnapshot: string,
  isSensitive: (ref: string) => Promise<boolean>,
): Promise<string> {
  const lines = aiSnapshot.split('\n');
  const parents: number[] = [];
  const open: number[] = [];
  const fields: { ref: string | null; index: number; own: number[]; nested: number[] }[] = [];
  for (const [index, line] of lines.entries()) {
    const depth = getIndentLevel(line);
    open.length = Math.min(open.length, depth);
    parents.push(open.at(depth - 1) ?? -1);
    open[depth] = index;
    const parsed = parseSnapshotLine(line);
    if (!parsed || !VALUE_FIELD_ROLES.has(parsed.role)) continue;
    const text = snapshotLineText(line);
    const own = text?.inline === true ? [index] : [];
    const nested: number[] = [];
    if (text?.rest === ':') {
      // A field prints its content as descendants of any role: an editable box its text, a select its options.
      const childDepth = depth + 1;
      for (let i = index + 1; i < lines.length && getIndentLevel(lines[i]) >= childDepth; i += 1) {
        const child = snapshotLineText(lines[i]);
        // A property one level down is the field's own (its placeholder); deeper ones belong to its content.
        const property = getIndentLevel(lines[i]) > childDepth && SNAPSHOT_PROPERTY_LINE.test(lines[i]);
        if (child?.inline === true || child?.named === true || property) nested.push(i);
      }
    }
    if (own.length + nested.length > 0) fields.push({ ref: parseAiSnapshotRef(parsed.ref), index, own, nested });
  }
  const values = new Set<number>();
  const names = new Set<number>();
  await Promise.all(
    fields.map(async ({ ref, index, own, nested }) => {
      if (ref !== null && !(await isSensitive(ref))) return;
      for (const line of [...own, ...nested]) values.add(line);
      for (const line of nested) names.add(line);
      const printed = new Set<string>();
      for (const line of [...own, ...nested]) printed.add(normalizePrintedText(printedInlineText(lines[line])));
      for (const line of nested) printed.add(normalizePrintedText(parseSnapshotLine(lines[line])?.name ?? ''));
      printed.delete('');
      // A cell or row is named from its content, the value of a field inside it included.
      for (let line = index; line >= 0; line = parents[line])
        if (repeatsPrintedText(parseSnapshotLine(lines[line])?.name ?? '', printed)) names.add(line);
    }),
  );
  for (const index of new Set([...values, ...names])) {
    let line = names.has(index) ? withRedactedName(lines[index]) : lines[index];
    if (values.has(index)) {
      const text = snapshotLineText(line);
      if (text?.inline === true) line = `${line.slice(0, line.length - text.rest.length + 2)}${REDACTED_FIELD_VALUE}`;
      else if (text === null) line = line.replace(SNAPSHOT_PROPERTY_LINE, `$1 ${REDACTED_FIELD_VALUE}`);
    }
    lines[index] = line;
  }
  return lines.join('\n');
}

// Selectors are matched outside the page's JavaScript world, so page code cannot change the answer.
export const ORDINARY_FIELD_SELECTOR = `:not(${SENSITIVE_FIELD_SELECTOR})`;

export async function takeRedactedAiSnapshotText(
  page: Page,
  timeoutMs: number,
  opts: { boxes?: boolean; signal?: AbortSignal; sensitiveValues?: Set<string> } = {},
): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const values = opts.sensitiveValues ?? new Set<string>();
  opts.signal?.throwIfAborted();
  return await withPageFieldSensitivity(
    page,
    remaining(),
    async () => {
      const raw = await takeAiSnapshotText(page, remaining(), opts);
      checkSnapshotText(raw);
      opts.signal?.throwIfAborted();
      return await redactAiSnapshotFieldValues(raw, async (ref) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const ordinary = await Promise.race([
            // Scoped to the referenced element; intersecting with a page-wide locator rescans the document per field.
            page
              .locator('aria-ref=' + ref)
              .locator(':scope' + ORDINARY_FIELD_SELECTOR)
              .count()
              .catch(() => {
                throw new SnapshotFormChangedError('Field sensitivity could not be verified.');
              }),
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
        } finally {
          clearTimeout(timer);
        }
      });
    },
    { kind: 'snapshot', values },
  );
}
