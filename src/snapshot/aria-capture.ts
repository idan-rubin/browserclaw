// Adapted from ego lite (MIT): src/page-model.ts
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';

import type { RefCapture, RefRegistry } from '../ref-registry.js';
import {
  createActionDeadline,
  entryLocator,
  raceDeadline,
  refRegistryFor,
  roleMatchLocator,
  type ActionDeadline,
} from '../ref-resolver.js';
import type { RoleRefInfo, SnapshotOptions, SnapshotResult, SnapshotScope, SnapshotStats } from '../types.js';

import {
  enrichmentAnnotations,
  enrichmentRole,
  enrichSnapshotFromDom,
  mergeSnapshotWithEnrichment,
  type DomEnrichedElement,
  type EnrichedLine,
} from './dom-enrichment.js';
import { finalizeSnapshot } from './finalize.js';
import { collectLocatorHints, type HintLine } from './locator-hints.js';
import {
  buildRoleSnapshotFromAiSnapshot,
  getIndentLevel,
  getRoleSnapshotStats,
  INTERACTIVE_ROLES,
  parseSnapshotLine,
  parseStateFromSuffix,
  type ParsedSnapshotLine,
} from './ref-map.js';
import { cutSubtree, filterToViewport, readViewportMetrics, viewportOverflowHint, type Rect } from './scope.js';
import {
  fieldRedactor,
  REDACTED_FIELD_VALUE,
  takeRedactedAiSnapshotText,
  unquotedYamlValue,
} from './sensitive-field-values.js';
import { SnapshotLabelFragments } from './snapshot-labels.js';

const ATTRIBUTE_RUN = /^(?:\s+\[[^\][]*\])*/;
const BOX_TOKEN = /^\[box=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)\]$/;
const REF_TOKEN = /^\[ref=([^\][]+)\]$/;
const BOX_TOLERANCE_PX = 1;
const HINT_DEADLINE_MARGIN_MS = 50;
const MAX_ROLE_GROUPS = 50;
const URL_LINE = /^\s*- \/url: (.*)$/;
const TEXT_LINE = /^\s*- text: (.*)$/;

interface CaptureLine {
  raw: string;
  indent: number;
  parsed: ParsedSnapshotLine | null;
  /** Text up to the attribute run; `undefined` when the line has to be rebuilt. */
  head?: string;
  tokens: string[];
  /** Where `[ref=…]` and annotations go in `tokens`. */
  refAt: number;
  rest: string;
  box?: Rect;
  pwRef?: string;
  frame?: Frame;
  id?: string;
  annotations: string[];
  element?: DomEnrichedElement;
  loc?: string;
}

export interface AriaCaptureOptions extends Pick<SnapshotOptions, 'interactive' | 'compact' | 'maxDepth' | 'locators'> {
  scope?: SnapshotScope;
  root?: string;
}

export interface AriaCaptureResult {
  result: SnapshotResult & { stats: SnapshotStats };
  /** Interactive refs in the requested scope, before the role-snapshot filters and the character budget. */
  interactive: number;
}

function splitLine(raw: string): CaptureLine {
  const indent = getIndentLevel(raw);
  const parsed = parseSnapshotLine(raw);
  const line: CaptureLine = { raw, indent, parsed, tokens: [], refAt: 0, rest: '', annotations: [] };
  if (!parsed) return line;
  const run = ATTRIBUTE_RUN.exec(parsed.suffix)?.[0] ?? '';
  line.rest = parsed.suffix.slice(run.length);
  if (raw.endsWith(parsed.suffix) && !raw.slice(parsed.prefix.length).startsWith("'"))
    line.head = raw.slice(0, raw.length - parsed.suffix.length);
  let refAt: number | undefined;
  for (const token of run.match(/\[[^\][]*\]/g) ?? []) {
    const box = BOX_TOKEN.exec(token);
    if (box) {
      line.box = { x: Number(box[1]), y: Number(box[2]), width: Number(box[3]), height: Number(box[4]) };
      continue;
    }
    const ref = REF_TOKEN.exec(token);
    if (ref) {
      line.pwRef = ref[1];
      refAt = line.tokens.length;
      continue;
    }
    if (refAt === undefined && token.startsWith('[cursor=')) refAt = line.tokens.length;
    line.tokens.push(token);
  }
  line.refAt = refAt ?? line.tokens.length;
  return line;
}

function renderLine(line: CaptureLine, dedent: number): string {
  const strip = (text: string) => text.slice(Math.min(dedent * 2, /^\s*/.exec(text)?.[0].length ?? 0));
  if (!line.parsed) return strip(line.raw);
  const tokens = [...line.tokens];
  tokens.splice(line.refAt, 0, ...(line.id !== undefined ? [`[ref=${line.id}]`] : []), ...line.annotations);
  if (line.loc !== undefined) tokens.push(`[${line.loc}]`);
  const attributes = tokens.map((token) => ` ${token}`).join('');
  const { prefix, roleRaw, name } = line.parsed;
  const head = line.head ?? `${prefix}${roleRaw}${name !== undefined ? ` ${JSON.stringify(name)}` : ''}`;
  return strip(`${head}${attributes}${line.rest}`);
}

function boxesMatch(box: Rect, rect: Rect): boolean {
  return (
    Math.abs(box.x - Math.round(rect.x)) <= BOX_TOLERANCE_PX &&
    Math.abs(box.y - Math.round(rect.y)) <= BOX_TOLERANCE_PX &&
    Math.abs(box.width - Math.round(rect.width)) <= BOX_TOLERANCE_PX &&
    Math.abs(box.height - Math.round(rect.height)) <= BOX_TOLERANCE_PX
  );
}

const childFramesByDocument = new WeakMap<JSHandle<Document>, Map<string, WeakRef<Frame>>>();

/** Map each line to the frame that owns it, following iframe lines into their content frames. */
async function mapFrames(
  page: Page,
  lines: CaptureLine[],
  race: <T>(work: Promise<T>, onLate?: (value: T) => void) => Promise<T>,
): Promise<void> {
  interface FrameLines {
    indent: number;
    ref?: string;
    lines: CaptureLine[];
    children: FrameLines[];
  }
  const root: FrameLines = { indent: -1, lines: [], children: [] };
  const stack = [root];
  for (const [index, line] of lines.entries()) {
    while (stack.length > 1 && stack[stack.length - 1].indent >= line.indent) stack.pop();
    const owner = stack[stack.length - 1];
    owner.lines.push(line);
    if (line.parsed?.role !== 'iframe' || (lines[index + 1]?.indent ?? -1) <= line.indent) continue;
    const child: FrameLines = { indent: line.indent, ref: line.pwRef, lines: [], children: [] };
    owner.children.push(child);
    stack.push(child);
  }
  const bind = async (scope: FrameLines, frame: Frame): Promise<void> => {
    for (const line of scope.lines) line.frame = frame;
    if (scope.children.length === 0) return;
    const { doc } = await refRegistryFor(page).documentEpoch(frame, race);
    const previous = childFramesByDocument.get(doc);
    const current = new Map<string, WeakRef<Frame>>();
    childFramesByDocument.set(doc, current);
    await Promise.all(
      scope.children.map(async (child) => {
        if (child.ref === undefined) return;
        const cached = previous?.get(child.ref)?.deref();
        if (cached && !cached.isDetached() && cached.parentFrame() === frame) {
          current.set(child.ref, new WeakRef(cached));
          await bind(child, cached);
          return;
        }
        const handle = await race(frame.$(`:root >> aria-ref=${child.ref}`), (late) => {
          void late?.dispose();
        });
        if (!handle) return;
        let content: Frame | null;
        try {
          content = await race(handle.contentFrame());
        } finally {
          await handle.dispose().catch((error: unknown) => {
            console.warn(
              `[browserclaw] could not release an iframe handle (${error instanceof Error ? error.name : 'error'})`,
            );
          });
        }
        if (content) {
          current.set(child.ref, new WeakRef(content));
          await bind(child, content);
        }
      }),
    );
  };
  await bind(root, page.mainFrame());
}

/** Give each line a registry id: Playwright refs as `aria` entries, ref-less interactive lines as `role` entries. */
async function registerLines(
  registry: RefRegistry,
  capture: RefCapture,
  lines: CaptureLine[],
  race: <T>(work: Promise<T>, onLate?: (value: T) => void) => Promise<T>,
): Promise<void> {
  const epochs = new Map<Frame, number>();
  const frames = new Set<Frame>();
  for (const { frame } of lines) if (frame) frames.add(frame);
  await Promise.all(
    Array.from(frames, async (frame) => {
      epochs.set(frame, (await registry.documentEpoch(frame, race)).epoch);
    }),
  );
  const groups = new Map<string, { frame: Frame; role: string; name?: string; lines: CaptureLine[] }>();
  const frameIds = new Map<Frame, number>();
  const ancestors: CaptureLine[] = [];
  for (const line of lines) {
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].indent >= line.indent) ancestors.pop();
    ancestors.push(line);
    if (!line.frame || !line.parsed) continue;
    // A closed select's options are chosen with select(ref, value), never by ref.
    if (line.parsed.role === 'option' && ancestors.some((ancestor) => ancestor.parsed?.role === 'combobox')) continue;
    if (!frameIds.has(line.frame)) frameIds.set(line.frame, frameIds.size);
    const key = `${String(frameIds.get(line.frame))}\u0000${line.parsed.role}\u0000${line.parsed.name ?? ''}`;
    const group = groups.get(key) ?? {
      frame: line.frame,
      role: line.parsed.role,
      ...(line.parsed.name !== undefined ? { name: line.parsed.name } : {}),
      lines: [],
    };
    group.lines.push(line);
    groups.set(key, group);
  }
  const info = (parsed: ParsedSnapshotLine): RoleRefInfo => ({
    role: parsed.role,
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...parseStateFromSuffix(parsed.suffix),
  });
  for (const line of lines) {
    if (!line.frame || !line.parsed || line.pwRef === undefined) continue;
    const epoch = epochs.get(line.frame) ?? 0;
    line.id = capture.register({
      kind: 'aria',
      frame: line.frame,
      epoch,
      identity: line.pwRef,
      pwRef: line.pwRef,
      info: info(line.parsed),
    });
  }
  const counted = [...groups.values()]
    .filter((group) => INTERACTIVE_ROLES.has(group.role) && group.lines.some((line) => line.pwRef === undefined))
    .slice(0, MAX_ROLE_GROUPS);
  // A role ref resolves through getByRole, so the page must agree on how many elements share the role and name.
  const counts = await Promise.all(
    counted.map((group) => race(roleMatchLocator(group.frame, group.role, group.name).count())),
  );
  for (const [index, group] of counted.entries()) {
    if (counts[index] !== group.lines.length) continue;
    const epoch = epochs.get(group.frame) ?? 0;
    for (const [occurrence, line] of group.lines.entries()) {
      if (line.pwRef !== undefined || !line.parsed) continue;
      line.id = capture.register({
        kind: 'role',
        frame: group.frame,
        epoch,
        identity: `${group.role}|${group.name ?? ''}|${String(occurrence)}`,
        roleMatch: {
          role: group.role,
          ...(group.name !== undefined ? { name: group.name } : {}),
          occurrence,
          total: group.lines.length,
        },
        info: info(line.parsed),
      });
    }
  }
}

function lineText(line: CaptureLine): string[] {
  const text = TEXT_LINE.exec(line.raw)?.[1];
  if (text !== undefined) return [text];
  const out: string[] = [];
  if (line.parsed?.name !== undefined) out.push(line.parsed.name);
  if (line.rest.startsWith(': ') && line.rest.length > 2) out.push(line.rest.slice(2));
  return out;
}

/** Validated `loc=` hints for printed main-frame lines, computed over the whole capture. */
async function locatorHints(
  page: Page,
  lines: CaptureLine[],
  printed: Set<string>,
  deadline: ActionDeadline,
  signal: AbortSignal | undefined,
): Promise<Map<CaptureLine, { hint: string; repeats?: string }>> {
  const hintDeadline = createActionDeadline(Math.max(1, deadline.at - Date.now() - HINT_DEADLINE_MARGIN_MS));
  const hintLines: HintLine[] = [];
  const byHint = new Map<HintLine, CaptureLine>();
  const stack: { indent: number; hint: HintLine; redacted: boolean }[] = [];
  for (const [index, line] of lines.entries()) {
    while (stack.length > 0 && stack[stack.length - 1].indent >= line.indent) stack.pop();
    const ownRedacted = line.raw.includes(REDACTED_FIELD_VALUE);
    for (const ancestor of stack) {
      ancestor.hint.content.push(...lineText(line));
      if (ownRedacted) ancestor.hint.redacted = true;
    }
    if (!line.parsed) continue;
    const next = lines[index + 1] as CaptureLine | undefined;
    const rawUrl =
      line.parsed.role === 'link' && next && next.indent > line.indent ? URL_LINE.exec(next.raw)?.[1] : undefined;
    let url: string | undefined;
    if (rawUrl?.startsWith('"') === true) {
      try {
        url = JSON.parse(rawUrl) as string;
      } catch (error) {
        console.warn(`[browserclaw] skipped an unreadable link url (${error instanceof Error ? error.name : 'error'})`);
      }
    } else url = rawUrl;
    const hint: HintLine = {
      indent: line.indent,
      role: line.parsed.role,
      ...(line.parsed.name !== undefined ? { name: line.parsed.name } : {}),
      content: [],
      ...(line.pwRef !== undefined ? { pwRef: line.pwRef } : {}),
      ...(line.id !== undefined ? { id: line.id } : {}),
      printed: line.id !== undefined && printed.has(line.id),
      mainFrame: line.frame === page.mainFrame(),
      redacted: ownRedacted || stack.some((ancestor) => ancestor.redacted),
      ...(line.element ? { element: line.element } : {}),
      ...(url !== undefined ? { url } : {}),
    };
    hintLines.push(hint);
    byHint.set(hint, line);
    stack.push({ indent: line.indent, hint, redacted: hint.redacted });
  }
  const found = await collectLocatorHints({
    page,
    lines: hintLines,
    race: (work) => raceDeadline(work, hintDeadline, { signal }),
  });
  const out = new Map<CaptureLine, { hint: string; repeats?: string }>();
  for (const [hint, value] of found) {
    const line = byHint.get(hint);
    if (line) out.set(line, value);
  }
  return out;
}

/**
 * One aria capture: the redacted full page with boxes, every line bound to a registry id, enrichment paired with
 * the lines it duplicates, then the scope cut, the role-snapshot filters and the character budget.
 */
export async function captureAriaSnapshot(opts: {
  page: Page;
  capture: RefCapture;
  options: AriaCaptureOptions;
  maxChars?: number;
  limit?: number;
  deadline: ActionDeadline;
  signal?: AbortSignal;
  sensitiveValues?: Set<string>;
  assertCurrent: () => void;
}): Promise<AriaCaptureResult> {
  const { page, capture, options, deadline, signal, sensitiveValues = new Set<string>(), assertCurrent } = opts;
  const registry = refRegistryFor(page);
  const race = <T>(work: Promise<T>, onLate?: (value: T) => void): Promise<T> =>
    raceDeadline(work, deadline, { signal, onLate });
  const rootEntry = options.root !== undefined ? registry.entry(options.root) : undefined;
  if (options.root !== undefined) {
    if (rootEntry?.active !== true) throw registry.staleError(options.root);
    if (rootEntry.kind === 'dom')
      throw new Error(
        `Ref "${options.root}" cannot be a snapshot root: it is not in the accessibility tree. Use a container ref from the snapshot.`,
      );
    if (rootEntry.kind === 'native' || rootEntry.kind === 'ax')
      throw new Error(
        `Ref "${options.root}" cannot be the root of a default snapshot: it came from ${rootEntry.kind === 'native' ? 'a role-mode snapshot. Use snapshot({ mode: "role", root }), or a' : 'ariaSnapshot(). Use a'} container ref from a default snapshot.`,
      );
  }

  const text = await takeRedactedAiSnapshotText(page, deadline.remaining(), {
    boxes: true,
    signal,
    sensitiveValues,
  });
  const redact = fieldRedactor(sensitiveValues);
  assertCurrent();
  const lines = text.split('\n').map(splitLine);
  await mapFrames(page, lines, race);
  assertCurrent();
  await registerLines(registry, capture, lines, race);
  if (sensitiveValues.size) {
    const labels = new SnapshotLabelFragments(sensitiveValues);
    const parents: string[] = [];
    for (const line of lines) {
      const { parsed, indent } = line;
      const role = parsed?.role ?? '';
      parents.length = indent;
      const parentRole = parents.at(-1);
      parents.push(role);
      labels.enter(indent, role, parsed?.name !== undefined);
      if (!parsed) {
        const placeholder = /^(\s*- \/placeholder: )(.+)$/.exec(line.raw);
        if (placeholder && labels.matches(unquotedYamlValue(placeholder[2])))
          line.raw = placeholder[1] + REDACTED_FIELD_VALUE;
      }
      if (parsed?.name !== undefined) {
        const maskName = () => {
          parsed.name = REDACTED_FIELD_VALUE;
          line.head = undefined;
          line.raw = REDACTED_FIELD_VALUE;
        };
        labels.add(indent, parsed.name, maskName);
        if (redact(parsed.name) !== parsed.name) maskName();
      }
      if (line.rest.startsWith(': ')) {
        const text = line.rest.slice(2);
        // A field's value is separate from its label, even when printed as a child line.
        if (!/^(?:textbox|searchbox|spinbutton)$/.test(role === 'text' ? (parentRole ?? '') : role)) {
          labels.add(indent, unquotedYamlValue(text), () => {
            line.rest = ': ' + REDACTED_FIELD_VALUE;
            line.raw = REDACTED_FIELD_VALUE;
          });
        }
        line.rest = ': ' + redact(text);
      }
      line.raw = redact(line.raw);
    }
    labels.flush();
  }
  assertCurrent();

  let rootIndex: number | undefined;
  if (options.root !== undefined) {
    rootIndex = lines.findIndex((line) => line.id === options.root);
    if (rootIndex === -1) {
      capture.commit();
      throw registry.staleError(options.root);
    }
  }

  const enrichFrame =
    rootIndex === undefined
      ? page.mainFrame()
      : lines[rootIndex].parsed?.role === 'iframe'
        ? lines[rootIndex + 1]?.indent > lines[rootIndex].indent
          ? lines[rootIndex + 1].frame
          : undefined
        : lines[rootIndex].frame;
  let enriched: { lines: string[]; refs: Record<string, RoleRefInfo>; items: EnrichedLine[] } = {
    lines: [],
    refs: {},
    items: [],
  };
  if (enrichFrame) {
    const pairable = lines.filter(
      (line) => line.frame === enrichFrame && line.box !== undefined && line.parsed !== null,
    );
    const paired = new Set<CaptureLine>();
    const pair = (element: DomEnrichedElement): boolean => {
      const rect = element.rect;
      if (!rect) return false;
      const role = enrichmentRole(element);
      const match = pairable.find(
        (line) =>
          !paired.has(line) && line.parsed?.role === role && line.box !== undefined && boxesMatch(line.box, rect),
      );
      if (!match) return false;
      paired.add(match);
      match.element = element;
      match.annotations = enrichmentAnnotations(element);
      return true;
    };
    let rootHandle: ElementHandle | undefined;
    if (rootIndex !== undefined && rootEntry && lines[rootIndex].parsed?.role !== 'iframe') {
      rootHandle = await race(entryLocator(rootEntry).elementHandle({ timeout: deadline.remaining() }), (late) => {
        void late.dispose();
      });
    }
    try {
      enriched = await enrichSnapshotFromDom(page, {
        redact,
        frame: enrichFrame,
        capture,
        pair,
        deadline,
        signal,
        ...(rootHandle ? { rootHandle } : {}),
      });
    } finally {
      await rootHandle?.dispose().catch((error: unknown) => {
        console.warn(
          `[browserclaw] could not release a snapshot root (${error instanceof Error ? error.name : 'error'})`,
        );
      });
    }
    assertCurrent();
  }

  let selected = lines.map((_, index) => index);
  let dedent = 0;
  let hint = '';
  let enrichedItems = enriched.items;
  if (rootIndex !== undefined) {
    selected = cutSubtree(lines, rootIndex);
    dedent = lines[rootIndex].indent;
  } else if (options.scope === 'viewport') {
    const metrics = await readViewportMetrics(page, deadline.remaining());
    assertCurrent();
    if (metrics) {
      const viewport = { x: 0, y: 0, width: metrics.width, height: metrics.height };
      const { keep, omitted } = filterToViewport(
        lines.map((line) => ({
          indent: line.indent,
          ...(line.box ? { box: line.box } : {}),
          ...(line.parsed?.role === 'iframe' ? { iframe: true } : {}),
        })),
        viewport,
      );
      selected = selected.filter((index) => keep.has(index));
      const onScreen = filterToViewport(
        enrichedItems.map((item) => ({ indent: 0, ...(item.rect ? { box: item.rect } : {}) })),
        viewport,
      );
      const before = enrichedItems.length;
      enrichedItems = enrichedItems.filter((_, index) => onScreen.keep.has(index));
      hint = viewportOverflowHint(metrics, omitted + before - enrichedItems.length);
    }
  }

  const interactive =
    selected.filter((index) => {
      const { id, parsed } = lines[index];
      return id !== undefined && parsed !== null && INTERACTIVE_ROLES.has(parsed.role);
    }).length + enrichedItems.filter((item) => INTERACTIVE_ROLES.has(enriched.refs[item.ref].role)).length;

  const render = () => selected.map((index) => renderLine(lines[index], dedent)).join('\n');
  let built = buildRoleSnapshotFromAiSnapshot(render(), options);
  if (options.locators === true) {
    const hints = await locatorHints(page, lines, new Set(Object.keys(built.refs)), deadline, signal);
    if (hints.size > 0) {
      for (const [line, { hint, repeats }] of hints) {
        if (redact(hint) !== hint) continue;
        line.loc = hint;
        if (repeats !== undefined) line.annotations = line.annotations.filter((token) => token !== repeats);
      }
      built = buildRoleSnapshotFromAiSnapshot(render(), options);
      for (const line of hints.keys()) {
        const info = line.id !== undefined ? built.refs[line.id] : undefined;
        if (info && line.loc !== undefined) info.loc = line.loc;
      }
    }
  }
  const keptRefs = new Set(enrichedItems.map((item) => item.ref));
  const merged = mergeSnapshotWithEnrichment(built, {
    lines: enrichedItems.map((item) => item.line),
    refs: Object.fromEntries(Object.entries(enriched.refs).filter(([ref]) => keptRefs.has(ref))),
  });
  const chars = opts.maxChars === undefined ? undefined : Math.floor(opts.maxChars);
  if (hint === '' || (chars !== undefined && chars >= 1 && chars <= hint.length + 1)) {
    return { result: finalizeSnapshot(merged.snapshot, merged.refs, opts.maxChars, opts.limit), interactive };
  }
  const budget = chars === undefined ? undefined : chars - hint.length - 1;
  const finalized = finalizeSnapshot(merged.snapshot, merged.refs, budget, opts.limit);
  const snapshot = `${finalized.snapshot}\n${hint}`;
  return {
    result: { ...finalized, snapshot, stats: getRoleSnapshotStats(snapshot, finalized.refs) },
    interactive,
  };
}
