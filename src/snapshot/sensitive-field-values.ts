// Ported from OpenClaw 2026.11.6: sensitive-field-values.ts, pw-role-snapshot.ts redactAiSnapshotFieldValues.
import type { CDPSession, Frame, Page } from 'playwright-core';

import { takeAiSnapshotText } from '../connection.js';

import {
  isSensitiveFieldDescriptor,
  PASSWORD_FIELD_MARKER_ATTRIBUTE,
  SENSITIVE_FIELD_SELECTOR,
  UNMARKED_PASSWORD_FIELD_SELECTOR,
  type FieldDescriptor,
} from './field-descriptor.js';
import type { FieldWatchHandover } from './field-watch-handover.js';
import { axValue, type AXNode } from './native-tree.js';
import { getIndentLevel, parseAiSnapshotRef, parseSnapshotLine } from './ref-map.js';
import { rememberPasswordFields, SnapshotFormChangedError, withPageFieldSensitivity } from './sensitivity-guard.js';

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

function unquotedYamlValue(raw: string): string {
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
      for (let line = parents[index]; line >= 0; line = parents[line])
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

const fieldFramesByPage = new WeakMap<Page, { url: string; frames: Set<Frame> }>();

async function ordinaryFieldCount(
  page: Page,
  ref: string,
  guarded: ReadonlySet<Frame> | undefined,
  printed: Set<Frame>,
): Promise<number> {
  const field = page.locator(`aria-ref=${ref}`);
  if (!guarded) {
    for (const frame of page.frames()) printed.add(frame);
    return await field.locator(`:scope${ORDINARY_FIELD_SELECTOR}`).count();
  }
  if (guarded.size === 0 && page.frames().length === 1) {
    printed.add(page.mainFrame());
    return 0;
  }
  const handles = await field.elementHandles();
  try {
    if (handles.length !== 1) return 0;
    const owner = await handles[0].ownerFrame();
    if (!owner) return 0;
    printed.add(owner);
    if (!guarded.has(owner)) return 0;
    // Resolve in the guarded document's own snapshot, including after a node changes documents.
    return await owner.locator(`:root >> aria-ref=${ref}`).locator(`:scope${ORDINARY_FIELD_SELECTOR}`).count();
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  }
}

function shownFields(aiSnapshot: string): { main: boolean; framed: string[] } | undefined {
  const owners: number[] = [];
  const framed = new Map<number, string>();
  let main = false;
  for (const [index, line] of aiSnapshot.split('\n').entries()) {
    const depth = getIndentLevel(line);
    owners.length = Math.min(owners.length, depth);
    const owner = owners.at(depth - 1) ?? -1;
    const parsed = parseSnapshotLine(line);
    owners[depth] = parsed?.role === 'iframe' ? index : owner;
    if (!parsed || !VALUE_FIELD_ROLES.has(parsed.role)) continue;
    if (owner === -1) {
      main = true;
      continue;
    }
    const ref = parseAiSnapshotRef(parsed.ref);
    if (ref === null) return undefined;
    if (!framed.has(owner)) framed.set(owner, ref);
  }
  return { main, framed: [...framed.values()] };
}

async function frameOfRef(page: Page, ref: string): Promise<Frame | null> {
  const handles = await page.locator(`aria-ref=${ref}`).elementHandles();
  try {
    return handles.length === 1 ? await handles[0].ownerFrame() : null;
  } finally {
    void Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  }
}

interface FrameReads {
  loads: WeakMap<Frame, number>;
  read: WeakMap<Frame, number>;
}

const frameReadsByPage = new WeakMap<Page, FrameReads>();

function frameReads(page: Page): FrameReads {
  let reads = frameReadsByPage.get(page);
  if (!reads) {
    const loads = new WeakMap<Frame, number>();
    reads = { loads, read: new WeakMap() };
    frameReadsByPage.set(page, reads);
    page.on('framenavigated', (frame) => {
      loads.set(frame, (loads.get(frame) ?? 0) + 1);
    });
  }
  return reads;
}

async function unmarkedPasswordFrames(
  page: Page,
  aiSnapshot: string,
  guarded: ReadonlySet<Frame>,
  timeoutMs: number,
): Promise<Frame[]> {
  const fields = shownFields(aiSnapshot);
  if (fields?.main === false && fields.framed.length === 0) return [];
  const { loads, read } = frameReads(page);
  const unguarded = (frames: readonly Frame[]): Frame[] => frames.filter((frame) => !guarded.has(frame));
  // A password field hidden in a frame that shows no field is found when the frame's document is first read.
  const known = [
    ...(fields?.main === true ? [page.mainFrame()] : []),
    ...page.frames().filter((frame) => read.get(frame) !== (loads.get(frame) ?? 0)),
  ];
  if (fields?.framed.length === 0 && unguarded(known).length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const framed = fields
          ? await Promise.all(fields.framed.map((ref) => frameOfRef(page, ref))).catch(() => [null])
          : [null];
        const frames = unguarded(
          framed.includes(null) ? page.frames() : [...new Set([...known, ...(framed as Frame[])])],
        );
        const load = frames.map((frame) => loads.get(frame) ?? 0);
        const counts = await Promise.allSettled(
          frames.map(async (frame) => await frame.locator(UNMARKED_PASSWORD_FIELD_SELECTOR).count()),
        );
        // A frame that cannot be read may hold one.
        return frames.filter((frame, index) => {
          const count = counts[index];
          if (count.status === 'rejected') return true;
          read.set(frame, load[index]);
          return count.value > 0;
        });
      })(),
      new Promise<Frame[]>((resolve) => {
        timer = setTimeout(() => {
          resolve(unguarded(page.frames()));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function takeRedactedAiSnapshotText(
  page: Page,
  timeoutMs: number,
  opts: { boxes?: boolean; signal?: AbortSignal; fieldWatch?: FieldWatchHandover } = {},
): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  const until = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(1, Math.ceil(deadline - performance.now()));
  let warned = false;
  let shown = '';
  const sample = async (guarded: ReadonlySet<Frame>): Promise<{ text: string; printed?: Set<Frame> }> => {
    const covered = guarded.size > 0 && page.frames().every((frame) => guarded.has(frame)) ? undefined : guarded;
    const mainDocumentOnly = covered?.size === 1 && covered.has(page.mainFrame());
    const printed = new Set<Frame>();
    let raw: string | undefined;
    const capture = async (): Promise<string> => {
      printed.clear();
      raw = await takeAiSnapshotText(page, remaining(), opts);
      shown = raw;
      if (opts.fieldWatch && mainDocumentOnly) opts.signal?.throwIfAborted();
      return await redactAiSnapshotFieldValues(raw, async (ref) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const ordinary = await Promise.race([
            // Scoped to the referenced element; intersecting with a page-wide locator rescans the document per field.
            ordinaryFieldCount(page, ref, covered, printed),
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
    };
    if (guarded.size === 0) return { text: await capture(), printed };
    const arm = (run: () => Promise<string>) => withPageFieldSensitivity(page, remaining(), run, covered);
    try {
      const text = await (opts.fieldWatch
        ? opts.fieldWatch.capture(page, arm, capture, mainDocumentOnly, until)
        : arm(capture));
      return { text, printed };
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (raw === undefined || !(error instanceof SnapshotFormChangedError)) throw error;
      console.warn('[browserclaw] masked form values because their capture could not be verified');
      return { text: await redactAiSnapshotFieldValues(raw, () => Promise.resolve(true)) };
    }
  };
  const known = fieldFramesByPage.get(page);
  const guarded = new Set(known?.url === page.url() ? page.frames().filter((frame) => known.frames.has(frame)) : []);
  // A guarded frame's guard keeps its password fields.
  const marked = async (text: string): Promise<string> => {
    const frames = new Set<Frame>();
    for (const frame of await unmarkedPasswordFrames(page, shown, guarded, remaining()))
      for (let owner: Frame | null = frame; owner; owner = owner.parentFrame()) frames.add(owner);
    if (frames.size > 0)
      await rememberPasswordFields(page, remaining(), frames).catch((error: unknown) => {
        opts.signal?.throwIfAborted();
        console.warn(
          `[browserclaw] could not keep a password field masked for later snapshots (${error instanceof Error ? error.message.split('\n', 1)[0] : 'error'})`,
        );
      });
    return text;
  };
  for (let last = false; ; last = true) {
    opts.signal?.throwIfAborted();
    const { text, printed } = await sample(guarded);
    if (!printed) return await marked(text);
    const frames = new Set<Frame>();
    for (const frame of printed)
      for (let owner: Frame | null = frame; owner; owner = owner.parentFrame()) frames.add(owner);
    const unguarded = [...frames].filter((frame) => !guarded.has(frame));
    if (unguarded.length === 0 || last) {
      if (frames.size > 0) fieldFramesByPage.set(page, { url: page.url(), frames });
      else fieldFramesByPage.delete(page);
      return await marked(text);
    }
    for (const frame of unguarded) guarded.add(frame);
    fieldFramesByPage.set(page, { url: page.url(), frames });
  }
}
