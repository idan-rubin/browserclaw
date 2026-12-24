import type { ElementHandle, Frame, Page } from 'playwright-core';

import {
  getPageForTargetId,
  ensurePageState,
  withPlaywrightPageCdpSession,
  refRegistryFor,
  createActionDeadline,
  raceDeadline,
} from '../connection.js';
import { StaleRefError } from '../errors.js';
import type { RefEntry } from '../ref-registry.js';
import { AX_REF_MARKER_ATTRIBUTE, resolveRefLocator } from '../ref-resolver.js';
import type {
  SnapshotResult,
  AriaSnapshotResult,
  AriaNode,
  RoleRefs,
  SnapshotOptions,
  SsrfPolicy,
  SnapshotScope,
} from '../types.js';

import { captureAriaSnapshot } from './aria-capture.js';
import { checkSnapshotNodes } from './capture-budget.js';
import { snapshotOrigin, withSnapshotFrameGuard, withSnapshotNavigationRetry } from './capture-guard.js';
import { withAllowedCapture } from './capture-policy.js';
import { enrichSnapshotFromDom, mergeSnapshotWithEnrichment } from './dom-enrichment.js';
import { finalizeSnapshot } from './finalize.js';
import { captureNativeRoleSnapshot } from './native-capture.js';
import { markNativeRefs } from './native-markers.js';
import { axValue, type AXNode } from './native-tree.js';
import { fieldRedactor, scrubAXMetadata, redactSensitiveAXNodeValues } from './sensitive-field-values.js';
import { withStableFieldSensitivity } from './sensitivity-guard.js';

interface SnapshotPageOptions {
  cdpUrl: string;
  targetId?: string;
  timeoutMs?: number;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}

function snapshotTimeout(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
    ? Math.max(500, Math.min(60000, Math.floor(timeoutMs)))
    : 5000;
}

async function prepareSnapshotPage(opts: SnapshotPageOptions): Promise<Page> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, ssrfPolicy: opts.ssrfPolicy });
  ensurePageState(page);
  opts.signal?.throwIfAborted();
  return page;
}

async function resolveSnapshotFrame(
  page: Page,
  selector: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<Frame | undefined> {
  if (!selector) return undefined;
  return await withSnapshotFrameGuard({
    page,
    signal,
    timeoutMs: timeout,
    run: async (assertCurrent) => {
      const element = await page.locator(selector).elementHandle({ timeout });
      try {
        assertCurrent();
        const frame = await element.contentFrame();
        assertCurrent();
        if (!frame) throw new Error('Frame was unavailable while its browser snapshot was being captured.');
        return frame;
      } finally {
        await element.dispose();
      }
    },
  });
}

/** The frame an iframe ref shows, found before the capture so the guard can watch it. */
async function resolveRootContentFrame(
  page: Page,
  root: RefEntry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Frame> {
  return await withSnapshotFrameGuard({
    page,
    frame: root.frame,
    signal,
    timeoutMs,
    run: async (assertCurrent, captureSignal) => {
      const deadline = createActionDeadline(timeoutMs);
      const { locator } = await resolveRefLocator(page, root.id, { deadline, signal: captureSignal });
      const element = await locator.elementHandle({ timeout: deadline.remaining() });
      try {
        assertCurrent();
        const frame = await element.contentFrame();
        assertCurrent();
        if (!frame) throw new StaleRefError(root.id, undefined, 'removed');
        return frame;
      } finally {
        await element.dispose();
      }
    },
  });
}

/** Run attempts of one snapshot one after another on the page, retrying once across a document commit. */
async function withSnapshotAttempts<T>(
  opts: SnapshotPageOptions,
  timeoutMs: number,
  attempt: (page: Page, remainingMs: number, sensitiveValues: Set<string>) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  opts.signal?.throwIfAborted();
  const first = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, ssrfPolicy: opts.ssrfPolicy });
  const release = await refRegistryFor(first).lock({ deadline, signal: opts.signal });
  try {
    return await withSnapshotNavigationRetry({
      page: first,
      deadline,
      signal: opts.signal,
      attempt: async (_remainingMs, sensitiveValues) => {
        // Checked after the lock wait, so the check covers the document this attempt captures.
        const page = await prepareSnapshotPage(opts);
        return await attempt(page, Math.max(1, deadline - Date.now()), sensitiveValues);
      },
    });
  } finally {
    release();
  }
}

/** Capture a native, document-bound AX tree, or preserve Playwright AI refs in aria mode. */
export async function snapshotRole(
  opts: SnapshotPageOptions & {
    selector?: string;
    frameSelector?: string;
    refsMode?: 'role' | 'aria';
    scope?: SnapshotScope;
    root?: string;
    locators?: boolean;
    maxChars?: number;
    limit?: number;
    options?: Pick<SnapshotOptions, 'interactive' | 'compact' | 'maxDepth'>;
  },
): Promise<SnapshotResult> {
  const timeoutMs = snapshotTimeout(opts.timeoutMs);
  const frameSelector = opts.frameSelector?.trim() ?? '';
  const selector = opts.selector?.trim() ?? '';
  if (opts.refsMode === 'aria' && (selector || frameSelector))
    throw new Error('refs=aria does not support selector/frame snapshots yet.');
  if (opts.root !== undefined && (selector || frameSelector))
    throw new Error('root cannot be combined with selector or frameSelector.');
  if (opts.scope === 'viewport' && opts.refsMode !== 'aria')
    throw new Error('scope "viewport" needs the default aria snapshot; role mode supports "full_page" and "subtree".');
  if (opts.locators === true && opts.refsMode !== 'aria')
    throw new Error('locators needs the default aria snapshot; role mode does not print locator hints.');
  return await withSnapshotAttempts(opts, timeoutMs, async (page, remainingMs, sensitiveValues) => {
    const deadline = Date.now() + remainingMs;
    const registry = refRegistryFor(page);
    const rootEntry = opts.root !== undefined ? registry.entry(opts.root) : undefined;
    if (opts.root !== undefined && rootEntry?.active !== true) throw registry.staleError(opts.root);
    const frame =
      opts.refsMode === 'aria'
        ? undefined
        : rootEntry
          ? rootEntry.frame
          : await resolveSnapshotFrame(page, frameSelector, remainingMs, opts.signal);
    const rootContent =
      opts.refsMode !== 'aria' && rootEntry?.info.role === 'iframe'
        ? await resolveRootContentFrame(page, rootEntry, Math.max(1, deadline - Date.now()), opts.signal)
        : undefined;
    return await withAllowedCapture({
      ...opts,
      page,
      frame: opts.refsMode === 'aria' ? undefined : (rootContent ?? frame ?? page.mainFrame()),
      timeoutMs: Math.max(1, deadline - Date.now()),
      run: async (assertCurrent, captureSignal) => {
        const sourceUrl = snapshotOrigin(page.url());
        const remaining = () => {
          assertCurrent();
          return Math.max(1, deadline - Date.now());
        };
        const meta = () => ({
          untrusted: true as const,
          contentMeta: { sourceUrl, contentType: 'browser-snapshot', capturedAt: new Date().toISOString() },
        });
        const actionDeadline = createActionDeadline(remaining());
        const complete = opts.refsMode === 'aria' || (!selector && !frameSelector && opts.root === undefined);
        const capture = registry.beginCapture({
          complete,
          namespace: 'e',
          ...(opts.root !== undefined ? { spare: 'dom' as const } : {}),
        });
        try {
          if (opts.refsMode === 'aria') {
            const { result } = await captureAriaSnapshot({
              page,
              capture,
              options: { ...opts.options, scope: opts.scope, root: opts.root, locators: opts.locators },
              maxChars: opts.maxChars,
              limit: opts.limit,
              deadline: actionDeadline,
              signal: captureSignal,
              sensitiveValues,
              assertCurrent,
            });
            assertCurrent();
            capture.commit();
            return { ...result, ...meta() };
          }
          const race = <T>(work: Promise<T>, onLate?: (value: T) => void): Promise<T> =>
            raceDeadline(work, actionDeadline, { signal: captureSignal, onLate });
          const ownFrame = frame ?? page.mainFrame();
          const { epoch } = await registry.documentEpoch(ownFrame, race);
          let rootHandle: ElementHandle | undefined;
          let locator = (frame ?? page).locator(selector || ':root');
          let rootFrame = frame;
          if (rootEntry) {
            if (!rootEntry.active || rootEntry.epoch !== epoch)
              throw new StaleRefError(rootEntry.id, undefined, 'document-replaced');
            if (rootContent) {
              rootFrame = rootContent;
              locator = rootContent.locator(':root');
            } else {
              const { locator: resolved } = await resolveRefLocator(page, rootEntry.id, {
                deadline: actionDeadline,
                signal: captureSignal,
              });
              locator = resolved;
              rootHandle = await resolved.elementHandle({ timeout: remaining() });
            }
          }
          const nativeFrame = rootFrame ?? page.mainFrame();
          const nativeEpoch =
            nativeFrame === ownFrame ? epoch : (await registry.documentEpoch(nativeFrame, race)).epoch;
          try {
            if (selector && (await race(locator.count())) === 0) {
              assertCurrent();
              capture.commit();
              const empty = finalizeSnapshot(
                opts.options?.interactive === true ? '(no interactive elements)' : '(empty)',
                {},
                opts.maxChars,
                opts.limit,
              );
              return { ...empty, ...meta() };
            }
            const built = await captureNativeRoleSnapshot({
              sensitiveValues,
              page,
              frame: rootFrame,
              locator,
              selectorFrame: selector ? nativeFrame : undefined,
              remaining,
              assertCurrent,
              options: opts.options,
              assignRef: (backendNodeId, info) =>
                capture.register({
                  kind: 'native',
                  frame: nativeFrame,
                  epoch: nativeEpoch,
                  identity: String(backendNodeId),
                  backendNodeId,
                  info,
                }),
              keep: () => (complete ? [] : registry.activeNative(nativeFrame, nativeEpoch)),
              onLost: (refs) => {
                for (const ref of refs) registry.markRemoved(ref);
                console.warn(
                  `[browserclaw] ${String(refs.length)} earlier ref(s) lost their element during the snapshot: ${refs.slice(0, 5).join(', ')}`,
                );
              },
            });
            assertCurrent();
            const redact = fieldRedactor(sensitiveValues);
            const enriched = await enrichSnapshotFromDom(page, {
              redact,
              rootSelector: selector,
              frame: nativeFrame,
              skipNativeMarkedElements: true,
              capture,
              deadline: actionDeadline,
              signal: captureSignal,
              ...(rootHandle ? { rootHandle } : {}),
            });
            assertCurrent();
            const merged = mergeSnapshotWithEnrichment(built, enriched);
            const finalized = finalizeSnapshot(merged.snapshot, merged.refs, opts.maxChars, opts.limit);
            assertCurrent();
            capture.commit();
            return {
              ...finalized,
              ...(built.truncated === true ? { truncated: true } : {}),
              ...meta(),
            };
          } finally {
            await rootHandle?.dispose().catch((error: unknown) => {
              console.warn(
                `[browserclaw] could not release a snapshot root (${error instanceof Error ? error.name : 'error'})`,
              );
            });
          }
        } finally {
          capture.abandon();
        }
      },
    });
  });
}

const TEXT_AX_ROLES = new Set(['StaticText', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea']);

/** Capture and bind a raw accessibility tree through one owned, bounded CDP session. */
export async function snapshotAria(opts: SnapshotPageOptions & { limit?: number }): Promise<AriaSnapshotResult> {
  const timeoutMs = snapshotTimeout(opts.timeoutMs);
  const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 500)));
  return await withSnapshotAttempts(opts, timeoutMs, async (page, remainingMs, sensitiveValues) => {
    const registry = refRegistryFor(page);
    const frame = page.mainFrame();
    return await withAllowedCapture({
      ...opts,
      page,
      frame,
      timeoutMs: remainingMs,
      run: async (assertCurrent, captureSignal) => {
        const sourceUrl = snapshotOrigin(page.url());
        const deadline = createActionDeadline(remainingMs);
        const { epoch } = await registry.documentEpoch(frame, (work, onLate) =>
          raceDeadline(work, deadline, { signal: captureSignal, onLate }),
        );
        const capture = registry.beginCapture({ complete: true, namespace: 'ax' });
        try {
          const nodes = await withPlaywrightPageCdpSession(
            page,
            async (session) => {
              await session.send('Accessibility.enable');
              assertCurrent();
              const response = await withStableFieldSensitivity(
                session,
                deadline.remaining(),
                async () => {
                  const response = await session.send('Accessibility.getFullAXTree');
                  checkSnapshotNodes(response.nodes);
                  await redactSensitiveAXNodeValues(session, response.nodes);
                  return response;
                },
                page,
                sensitiveValues,
              );
              scrubAXMetadata(response.nodes, sensitiveValues);
              assertCurrent();
              const nodes = formatAriaNodes(response.nodes, limit);
              const markable = nodes.flatMap((node) =>
                node.backendDOMNodeId !== undefined && node.backendDOMNodeId > 0 && !TEXT_AX_ROLES.has(node.role)
                  ? [{ ref: node.ref, backendDOMNodeId: node.backendDOMNodeId }]
                  : [],
              );
              const marked = await markNativeRefs({
                session,
                attribute: AX_REF_MARKER_ATTRIBUTE,
                refs: markable,
                assertCurrent,
              });
              const unmarked = markable.length - markable.filter(({ ref }) => marked.has(ref)).length;
              if (unmarked > 0)
                console.warn(
                  `[browserclaw] ${String(unmarked)} ariaSnapshot node(s) could not take a marker; their refs resolve by role and name`,
                );
              const refs = buildAriaSnapshotRefs(nodes, marked);
              for (const node of nodes) {
                capture.register({
                  kind: 'ax',
                  frame,
                  epoch,
                  id: node.ref,
                  identity:
                    node.backendDOMNodeId !== undefined
                      ? `${String(node.backendDOMNodeId)}|${refs[node.ref].role}|${refs[node.ref].name ?? ''}`
                      : `${node.ref}|${refs[node.ref].role}|${refs[node.ref].name ?? ''}`,
                  ...(node.backendDOMNodeId !== undefined ? { backendNodeId: node.backendDOMNodeId } : {}),
                  info: refs[node.ref],
                });
              }
              return nodes;
            },
            remainingMs,
          );
          assertCurrent();
          capture.commit();
          return {
            nodes,
            untrusted: true,
            contentMeta: { sourceUrl, contentType: 'browser-aria-tree', capturedAt: new Date().toISOString() },
          };
        } finally {
          capture.abandon();
        }
      },
    });
  });
}

function buildAriaSnapshotRefs(nodes: AriaNode[], marked: Set<string>): RoleRefs {
  const refs: RoleRefs = {};
  const groups = new Map<string, string[]>();
  for (const node of nodes) {
    const role = (node.role || 'unknown').toLowerCase();
    const name = node.name.trim();
    const key = `${role}:${name}`;
    const group = groups.get(key) ?? [];
    refs[node.ref] = {
      role,
      name,
      nth: group.length,
      ...(marked.has(node.ref) ? { domMarker: true } : {}),
    };
    group.push(node.ref);
    groups.set(key, group);
  }
  for (const group of groups.values()) if (group.length === 1) delete refs[group[0]].nth;
  return refs;
}

function formatAriaNodes(nodes: AXNode[], limit: number): AriaNode[] {
  if (!nodes.length) return [];
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const referenced = new Set(nodes.flatMap((node) => node.childIds ?? []));
  const root = nodes.find((node) => node.nodeId !== '' && !referenced.has(node.nodeId)) ?? nodes[0];
  const pending = [{ id: root.nodeId, depth: 0 }];
  const seen = new Set<string>();
  const out: AriaNode[] = [];
  while (pending.length && out.length < limit) {
    const next = pending.pop();
    if (!next || seen.has(next.id)) continue;
    const node = byId.get(next.id);
    if (!node) continue;
    seen.add(next.id);
    const value = axValue(node.value);
    const description = axValue(node.description);
    out.push({
      ref: `ax${String(out.length + 1)}`,
      role: axValue(node.role) || 'unknown',
      name: axValue(node.name),
      depth: next.depth,
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
      ...(node.backendDOMNodeId !== undefined && node.backendDOMNodeId > 0
        ? { backendDOMNodeId: node.backendDOMNodeId }
        : {}),
    });
    for (const id of [...(node.childIds ?? [])].reverse()) pending.push({ id, depth: next.depth + 1 });
  }
  return out;
}
