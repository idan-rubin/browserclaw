import type { CDPSession, Frame, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

import { chargeSnapshot, checkSnapshotValues } from './capture-budget.js';
import {
  isSensitiveFieldDescriptor,
  PASSWORD_FIELD_MARKER_ATTRIBUTE,
  SENSITIVE_AUTOCOMPLETE_TOKENS,
  SENSITIVE_FIELD_SELECTOR,
} from './field-descriptor.js';
import {
  rememberTextNode,
  withMainFrameTopology,
  type ObservationTopology,
  type TopologyCache,
} from './observation-session.js';
import {
  forgetPasswordField,
  passwordFieldMemory,
  rememberedPasswordFields,
  rememberPasswordField,
  trimPasswordHistory,
  type PasswordFieldMemory,
} from './password-field-memory.js';

export class SnapshotFormChangedError extends Error {}

class SnapshotTreeChangedError extends SnapshotFormChangedError {
  constructor() {
    super('The form changed during snapshot redaction. Take a fresh snapshot.');
  }
}

function sensitivityState() {
  return { sensitivityChanged: false, documents: new Map<string, string>() };
}
type SensitivityState = ReturnType<typeof sensitivityState>;

interface DomNode {
  nodeId: number;
  nodeType: number;
  backendNodeId: number;
  nodeName: string;
  localName: string;
  attributes?: string[];
  frameId?: string;
  contentDocument?: DomNode;
  shadowRootType?: string;
  shadowRoots?: DomNode[];
  children?: DomNode[];
}

function observationTree(root: DomNode, mainFrame: string, textNodeIds?: Set<number>) {
  const roots: ObservationTopology['roots'] = [];
  interface ShadowHost {
    slots: number[];
    sensitive: boolean;
  }
  const hosts: ShadowHost[] = [];
  const pending: {
    node: DomNode;
    frame: string;
    observe: boolean;
    insideField: boolean;
    host?: ShadowHost;
    openHost?: string;
  }[] = [{ node: root, frame: mainFrame, observe: true, insideField: false }];
  let visited = 0;
  for (let item = pending.pop(); item; item = pending.pop()) {
    visited++;
    const { node, frame, observe } = item;
    if (node.nodeType === 3) rememberTextNode(textNodeIds, node.nodeId);
    const attrs = node.attributes ?? [];
    let type: string | undefined;
    let autocomplete: string | undefined;
    let marked = false;
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i].toLowerCase() === 'type') type = attrs[i + 1];
      if (attrs[i].toLowerCase() === 'autocomplete') autocomplete = attrs[i + 1];
      if (attrs[i].toLowerCase() === PASSWORD_FIELD_MARKER_ATTRIBUTE) marked = true;
    }
    const insideField =
      item.insideField || isSensitiveFieldDescriptor({ tagName: node.nodeName, type, autocomplete, marked });
    if (observe)
      roots.push({ id: node.backendNodeId, frame, closed: node.shadowRootType === 'closed', openHost: item.openHost });
    const shadows = node.shadowRoots?.filter((shadow) => shadow.shadowRootType !== 'user-agent') ?? [];
    let host = item.host;
    if (!host && shadows.length > 0) {
      host = { slots: [], sensitive: false };
      hosts.push(host);
    }
    if (host) {
      host.sensitive ||= insideField;
      if (node.nodeName === 'SLOT') host.slots.push(node.nodeId);
    }
    for (const child of node.children ?? []) pending.push({ node: child, frame, observe: false, insideField, host });
    for (const shadow of shadows)
      pending.push({
        node: shadow,
        frame,
        observe: true,
        insideField,
        host,
        openHost: shadow.shadowRootType === 'open' ? node.localName : undefined,
      });
    if (node.contentDocument && node.frameId !== undefined)
      pending.push({ node: node.contentDocument, frame: node.frameId, observe: true, insideField: false });
  }
  chargeSnapshot(0, visited);
  return { roots, ordinarySlots: new Set(hosts.flatMap((host) => (host.sensitive ? [] : host.slots))) };
}

interface FrameTree {
  frame: { id: string; loaderId: string };
  childFrames?: FrameTree[];
}

function frameDocuments(tree: FrameTree, documents = new Map<string, string>()): Map<string, string> {
  documents.set(tree.frame.id, tree.frame.loaderId);
  for (const child of tree.childFrames ?? []) frameDocuments(child, documents);
  return documents;
}

const OBSERVE_FIELDS = `function(selector, tokens, marker, timeout, openHosts, expectedRoots, closedRoots, sharedDocuments, readValues, purpose, ...nodes) {
  const select = (root, selector) => (root.nodeType === 1 ? Element : root.nodeType === 9 ? Document : DocumentFragment)
    .prototype.querySelectorAll.call(root, selector);
  const roots = [document, ...nodes.slice(0, closedRoots)];
  const known = new Set(nodes.slice(closedRoots));
  if (openHosts.length) {
    const hostsSelector = openHosts.map(name => CSS.escape(name)).join(',');
    const shadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get;
    for (const root of roots) {
      for (const host of select(root, hostsSelector)) {
        const shadow = shadowRoot.call(host);
        if (shadow) roots.push(shadow);
      }
    }
  }
  if (purpose === 'entry' ? roots.length < expectedRoots : roots.length !== expectedRoots) return null;
  if (sharedDocuments > 1) {
    const content = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument').get;
    for (const root of roots) {
      for (const frame of select(root, 'iframe')) {
        const doc = content.call(frame);
        if (!doc || roots.length >= sharedDocuments || Document.prototype.querySelector.call(doc, selector)) return false;
        roots.push(doc);
      }
    }
    if (roots.length !== sharedDocuments) return false;
  }
  const focused = purpose === 'keyboard' ? roots.map(root => root.activeElement) : undefined;
  let sensitivityChanged = false;
  let elementsAdded = false;
  const detached = new Set();
  const containsField = node => node.nodeType === 1 &&
    (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector) !== null);
  function inspect(records) {
    try {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.attributeName === marker) {
            if (record.oldValue !== null && !Element.prototype.matches.call(record.target, selector)) sensitivityChanged = true;
            continue;
          }
          const previous = (record.oldValue || '').toLowerCase();
          const wasSensitive = record.attributeName === 'type'
            ? record.target instanceof HTMLInputElement && previous === 'password'
            : previous.split(/\\s+/).some(token => tokens.includes(token));
          if (wasSensitive || Element.prototype.matches.call(record.target, selector)) sensitivityChanged = true;
          continue;
        }
        if (record.target instanceof Element && Element.prototype.closest.call(record.target, selector)) sensitivityChanged = true;
        for (const node of record.addedNodes) {
          if (node instanceof Element) elementsAdded = true;
          if (containsField(node)) sensitivityChanged = true;
        }
        for (const node of record.removedNodes) {
          if (protectedNodes.has(node) || containsField(node)) sensitivityChanged = true;
          if (node instanceof Element) {
            detached.add(node);
            for (const child of select(node, '*')) detached.add(child);
          }
        }
      }
    } catch {
      sensitivityChanged = true;
    }
  }
  const observer = new MutationObserver(inspect);
  for (const root of roots) observer.observe(root, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['type', 'autocomplete', marker] });
  const fresh = [];
  const mark = field => {
    if (!Element.prototype.hasAttribute.call(field, marker)) Element.prototype.setAttribute.call(field, marker, '');
  };

  const values = new Set();
  const protectedNodes = new WeakSet();
  const collect = (protect) => {
    const pending = new Set([...known, ...fresh]);
    const collectValue = field => {
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
        const value = field.value;
        if (value) {
          values.add(value);
          if (value.length < 4) {
            const own = [field.getAttribute('id'), field.getAttribute('aria-label'), field.getAttribute('aria-description'),
              field.getAttribute('title'), field.getAttribute('placeholder')];
            for (const label of field.labels || []) own.push(label.textContent);
            for (const attr of ['aria-labelledby', 'aria-describedby']) {
              for (const id of (field.getAttribute(attr) || '').split(/\\s+/)) {
                if (id) own.push(field.getRootNode().getElementById?.(id)?.textContent);
              }
            }
            for (const text of own) if (text && text.includes(value)) values.add(text);
          }
        }
        if (field instanceof HTMLSelectElement) for (const option of field.selectedOptions) {
          if (option.label) values.add(option.label);
          if (option.value) values.add(option.value);
        }
        return value;
      }
      if (field.textContent) values.add(field.textContent);
      if (field instanceof HTMLElement && field.innerText) values.add(field.innerText);
      const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if (walker.currentNode.data) values.add(walker.currentNode.data);
      return '';
    };
    for (const root of roots) {
      if (sharedDocuments > 1 && root !== document) {
        if (!protect && Document.prototype.querySelector.call(root, selector)) throw new Error('Child form changed');
        continue;
      }
      const fields = new Set(select(root, selector));
      const previous = fields.size;
      for (const field of pending) if (field.getRootNode() === root) fields.add(field);
      const ordered = [...fields];
      if (previous !== fields.size)
        ordered.sort((a,b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
      let segments = '';
      for (const field of ordered) {
        pending.delete(field);
        const value = readValues ? collectValue(field) : '';
        if (value && value.length < 6) segments += value;
        else if (value) {
          if (segments.length >= 4) values.add(segments);
          segments = '';
        }
        if (protect) {
          if (!known.has(field)) fresh.push(field);
          for (let node = field; node; node = node.parentNode) protectedNodes.add(node);
          for (const child of select(field, '*')) protectedNodes.add(child);
        }
      }
      if (segments.length >= 4) values.add(segments);
    }
    if (readValues) for (const field of pending) collectValue(field);
  };
  collect(true);
  for (const field of [...known, ...fresh]) mark(field);
  const timer = setTimeout(() => {
    observer.disconnect();
    detached.clear();
    sensitivityChanged = true;
  }, timeout);
  return {
    detached,
    fresh,
    finish() {
      clearTimeout(timer);
      if (focused && roots.some((root, index) => root.activeElement !== focused[index])) sensitivityChanged = true;
      inspect(observer.takeRecords());
      observer.disconnect();
      if (readValues) collect();
      return { values: [...values], sensitivityChanged, elementsAdded, detached: detached.size, fresh: fresh.length };
    }
  };
}`;

async function observedNodes(
  session: CDPSession,
  observer: string,
  nodes: 'detached' | 'fresh',
  group: string,
): Promise<(string | undefined)[]> {
  const { result } = await session.send('Runtime.callFunctionOn', {
    objectId: observer,
    functionDeclaration: `function() { return Array.from(this.${nodes}); }`,
    objectGroup: group,
  });
  if (result.objectId === undefined) throw new SnapshotFormChangedError('Observed form nodes are unavailable.');
  const properties = await session.send('Runtime.getProperties', { objectId: result.objectId, ownProperties: true });
  return properties.result.filter(({ name }) => /^\d+$/.test(name)).map(({ value }) => value?.objectId);
}

async function hasDetachedShadowHost(session: CDPSession, observer: string, group: string): Promise<boolean> {
  const hosts = await Promise.all(
    (await observedNodes(session, observer, 'detached', group)).map(async (objectId) => {
      const { node } = await session.send('DOM.describeNode', { objectId, depth: 0, pierce: true });
      return node.shadowRoots?.some((shadow) => shadow.shadowRootType !== 'user-agent') === true;
    }),
  );
  return hosts.includes(true);
}

async function freshPasswordFields(session: CDPSession, observer: string, group: string): Promise<number[]> {
  return await Promise.all(
    (await observedNodes(session, observer, 'fresh', group)).map(
      async (objectId) => (await session.send('DOM.describeNode', { objectId })).node.backendNodeId,
    ),
  );
}

async function readTopology(
  session: CDPSession,
  cache?: TopologyCache,
  onSlots?: (slots: Set<number>) => void,
): Promise<ObservationTopology> {
  const revision = cache?.revision;
  let topology = cache?.topology;
  if (!topology) {
    const [{ root }, { frameTree }] = await Promise.all([
      session.send('DOM.getDocument', { depth: -1, pierce: true }),
      session.send('Page.getFrameTree'),
    ]);
    const textNodeIds = cache ? new Set<number>() : undefined;
    const tree = observationTree(root, frameTree.frame.id, textNodeIds);
    onSlots?.(tree.ordinarySlots);
    topology = {
      roots: tree.roots,
      mainFrame: frameTree.frame.id,
      documents: frameDocuments(frameTree),
      textNodeIds,
    };
    if (cache && cache.revision === revision) cache.topology = topology;
  }

  return topology;
}

async function observeFieldSensitivity<T>(
  session: CDPSession,
  sensitivity: SensitivityState,
  timeoutMs: number,
  capture: () => Promise<T>,
  fields: PasswordFieldMemory,
  cache?: TopologyCache,
  mainDocumentOnly = false,
  values?: Set<string>,
  reportCoverage?: (count: number) => void,
  purpose: 'entry' | 'keyboard' | 'snapshot' = 'snapshot',
): Promise<T> {
  const entering = purpose === 'entry';
  // Flush prior DOM events before consulting the cached document.
  if (cache) await session.send('DOM.enable');
  const group = 'browserclaw-field-observers';
  const observers: { objectId: string; frame: string; loaderId?: string }[] = [];
  const state = { elementsAdded: false, treeChanged: false };
  const invalidate = () => {
    state.treeChanged = true;
  };
  // Targeted entry already pins its field. Keyboard entry and snapshots need the complete tree.
  const onShadowRoot = ({ root }: { root: { shadowRootType?: string } }) => {
    if (!entering && root.shadowRootType !== 'user-agent') invalidate();
  };
  const events = ['DOM.documentUpdated', 'DOM.shadowRootPopped'] as const;
  let ordinarySlots = new Set<number>();
  const onDistribution = ({ insertionPointId }: { insertionPointId: number }) => {
    if (!ordinarySlots.has(insertionPointId)) invalidate();
  };
  session.on('DOM.shadowRootPushed', onShadowRoot);
  for (const event of events) session.on(event, invalidate);
  const onAddedDuringSetup = ({ node }: { node: { nodeType: number } }) => {
    if (node.nodeType !== 3) state.elementsAdded = true;
  };
  session.on('DOM.childNodeInserted', onAddedDuringSetup);
  const finish = async () => {
    await Promise.all(
      observers.splice(0).map(async ({ objectId, frame, loaderId }) => {
        const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function() { return this.finish(); }',
          returnByValue: true,
        });
        if (exceptionDetails || typeof result.value !== 'object' || result.value === null)
          throw new SnapshotFormChangedError('Field observation was interrupted.');
        const flags = result.value as {
          sensitivityChanged: boolean;
          elementsAdded: boolean;
          detached: number;
          fresh: number;
          values?: unknown;
        };
        if (values) {
          if (!Array.isArray(flags.values) || !flags.values.every((v: unknown) => typeof v === 'string'))
            throw new SnapshotFormChangedError('Field values could not be verified.');
          checkSnapshotValues(flags.values);
          for (const value of flags.values) values.add(value);
        }
        sensitivity.sensitivityChanged ||= flags.sensitivityChanged;
        state.elementsAdded ||= flags.elementsAdded;
        if (flags.fresh > 0 && loaderId !== undefined)
          for (const id of await freshPasswordFields(session, objectId, group))
            rememberPasswordField(fields, frame, loaderId, id);
        if (
          flags.detached > 0 &&
          !state.treeChanged &&
          !sensitivity.sensitivityChanged &&
          (await hasDetachedShadowHost(session, objectId, group))
        )
          state.treeChanged = true;
      }),
    );
  };
  try {
    const revision = cache?.revision;
    const cached = cache?.topology;
    const topology = await readTopology(session, cache, (slots) => {
      ordinarySlots = slots;
    });
    const { roots, mainFrame, documents } = topology;
    for (const [frame, loader] of documents) sensitivity.documents.set(frame, loader);
    const rootsByFrame = new Map<string, typeof roots>();
    for (const root of roots) {
      if (mainDocumentOnly && root.frame !== mainFrame) continue;
      const frameRoots = rootsByFrame.get(root.frame) ?? [];
      frameRoots.push(root);
      rootsByFrame.set(root.frame, frameRoots);
    }
    let shared =
      rootsByFrame.size > 1 &&
      roots.length === rootsByFrame.size &&
      roots.every(
        (root) =>
          root.frame === mainFrame ||
          !rememberedPasswordFields(fields, root.frame, documents.get(root.frame) ?? '').length,
      );
    const install = async ([frame, groupRoots]: [string, typeof roots]): Promise<boolean> => {
      const executionContextId =
        (frame === mainFrame ? topology.observerContextId : undefined) ??
        (
          await session.send('Page.createIsolatedWorld', {
            frameId: frame,
            worldName: 'browserclaw-field-observer',
          })
        ).executionContextId;
      if (frame === mainFrame) topology.observerContextId = executionContextId;
      const closedRoots = await Promise.all(
        groupRoots
          .filter((root) => root.closed)
          .map(async ({ id }) => {
            const { object } = await session.send('DOM.resolveNode', {
              backendNodeId: id,
              executionContextId,
              objectGroup: group,
            });
            if (object.objectId === undefined) throw new SnapshotFormChangedError('The form document is unavailable.');
            return { objectId: object.objectId };
          }),
      );
      const loaderId = documents.get(frame);
      const known =
        loaderId === undefined
          ? []
          : await Promise.all(
              rememberedPasswordFields(fields, frame, loaderId).map(async (id) => {
                const objectId = await session
                  .send('DOM.resolveNode', { backendNodeId: id, executionContextId, objectGroup: group })
                  .then(({ object }) => object.objectId)
                  .catch((error: unknown) => {
                    if (
                      error instanceof Error &&
                      /No node with given id|Could not find node with given id/i.test(error.message)
                    )
                      return undefined;
                    throw new SnapshotFormChangedError('A remembered field could not be checked.');
                  });
                // A field that no longer resolves has been freed by the browser.
                if (objectId === undefined) forgetPasswordField(fields, frame, loaderId, id);
                return objectId === undefined ? [] : [{ objectId }];
              }),
            );
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        executionContextId,
        functionDeclaration: OBSERVE_FIELDS,
        objectGroup: group,
        arguments: [
          { value: SENSITIVE_FIELD_SELECTOR },
          { value: [...SENSITIVE_AUTOCOMPLETE_TOKENS] },
          { value: PASSWORD_FIELD_MARKER_ATTRIBUTE },
          { value: timeoutMs },
          { value: [...new Set(groupRoots.flatMap((root) => (root.openHost !== undefined ? [root.openHost] : [])))] },
          { value: groupRoots.length },
          { value: closedRoots.length },
          { value: shared ? rootsByFrame.size : 1 },
          { value: values !== undefined },
          { value: purpose },
          ...closedRoots,
          ...known.flat(),
        ],
      });
      if (!exceptionDetails && result.value === false && shared) return false;
      if (!exceptionDetails && result.subtype === 'null') throw new SnapshotTreeChangedError();
      if (exceptionDetails || result.objectId === undefined)
        throw new SnapshotFormChangedError('Field observation could not start.');
      observers.push({ objectId: result.objectId, frame, loaderId });
      return true;
    };
    const mainRoots = rootsByFrame.get(mainFrame);
    if (!shared || !mainRoots || !(await install([mainFrame, mainRoots]))) {
      shared = false;
      const installed = await Promise.allSettled(Array.from(rootsByFrame, install));
      for (const entry of installed) if (entry.status === 'rejected') throw entry.reason;
    }
    if (!entering && cached && cache.revision !== revision) throw new SnapshotTreeChangedError();
    reportCoverage?.(rootsByFrame.size);
    session.off('DOM.childNodeInserted', onAddedDuringSetup);
    session.on('DOM.distributedNodesUpdated', onDistribution);
    const result = await capture();
    await finish();
    session.off('DOM.distributedNodesUpdated', onDistribution);
    if (sensitivity.sensitivityChanged)
      throw new SnapshotFormChangedError('Field sensitivity changed during the snapshot. Take a fresh snapshot.');
    if (!entering && state.elementsAdded && !state.treeChanged) {
      // A shadow tree may have been attached to a subtree before that subtree entered the document.
      if (cache) delete cache.topology;
      const current = await session.send('DOM.getDocument', { depth: -1, pierce: true });
      const initial = new Set(roots.map(({ id }) => id));
      const addedRoot = observationTree(current.root, mainFrame).roots.some(
        ({ id, frame }) => !initial.has(id) && (!mainDocumentOnly || frame === mainFrame),
      );
      if (addedRoot) state.treeChanged = true;
    }
    if (state.treeChanged) throw new SnapshotTreeChangedError();
    return result;
  } finally {
    session.off('DOM.shadowRootPushed', onShadowRoot);
    for (const event of events) session.off(event, invalidate);
    session.off('DOM.distributedNodesUpdated', onDistribution);
    session.off('DOM.childNodeInserted', onAddedDuringSetup);
    await finish().catch(() => undefined);
    // On a reused session CDP queues the release before the next capture.
    const released = session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    if (!cache) await released;
  }
}

export async function withStableFieldSensitivity<T>(
  session: CDPSession,
  timeoutMs: number,
  capture: () => Promise<T>,
  page: Page,
  values?: Set<string>,
): Promise<T> {
  const fields = passwordFieldMemory(page);
  const state = sensitivityState();
  const result = await observeFieldSensitivity(session, state, timeoutMs, capture, fields, undefined, false, values);
  trimPasswordHistory(fields, state.documents, page);
  return result;
}

/** Playwright composes AI text from every frame, including frames in separate renderer processes. */
export async function withPageFieldSensitivity<T>(
  page: Page,
  timeoutMs: number,
  capture: () => Promise<T>,
  options:
    | { kind: 'entry'; covered?: ReadonlySet<Frame> }
    | { kind: 'keyboard' }
    | { kind: 'snapshot'; values?: Set<string> } = {
    kind: 'snapshot',
  },
): Promise<T> {
  const covered = options.kind === 'entry' ? options.covered : undefined;
  const values = options.kind === 'snapshot' ? options.values : undefined;
  const deadline = performance.now() + timeoutMs;
  const fields = passwordFieldMemory(page);
  const sensitivity = sensitivityState();
  const frames = covered ? [...covered] : page.frames();
  const mainDocumentOnly = covered?.size === 1 && covered.has(page.mainFrame());
  let finishCapture!: () => void;
  const capturing = new Promise<void>((resolve) => {
    finishCapture = resolve;
  });
  const checks: Promise<void>[] = [];
  let coveredDocuments = 0;
  const install = (frame: (typeof frames)[number]) =>
    new Promise<void>((ready, failed) => {
      const waitForCapture = () => {
        ready();
        return capturing;
      };
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const run = (session: CDPSession, cache?: TopologyCache) =>
        observeFieldSensitivity(
          session,
          sensitivity,
          remaining,
          waitForCapture,
          fields,
          cache,
          mainDocumentOnly,
          values,
          (count) => {
            coveredDocuments += count;
          },
          options.kind,
        );
      const check =
        frame === page.mainFrame()
          ? withMainFrameTopology(page, remaining, run)
          : withPlaywrightPageCdpSession(page, run, remaining, frame, waitForCapture);
      checks.push(check);
      void check.catch(failed);
    });
  const state = { framesChanged: false };
  const onFrameChanged = (frame: Frame) => {
    if (!covered || covered.has(frame)) state.framesChanged = true;
  };
  page.on('frameattached', onFrameChanged);
  page.on('framedetached', onFrameChanged);
  if (options.kind !== 'snapshot') page.on('framenavigated', onFrameChanged);
  try {
    // Limit simultaneous deep DOM reads while arming every renderer before the shared capture.
    const main = page.mainFrame();
    await install(main);
    if (coveredDocuments !== page.frames().length) {
      const children = frames.filter((frame) => frame !== main);
      for (let i = 0; i < children.length; i += 8) await Promise.all(children.slice(i, i + 8).map(install));
    }
    const result = await new Promise<T>((resolve, reject) => {
      for (const check of checks) void check.catch(reject);
      void capture().then(resolve, reject);
    });
    finishCapture();
    await Promise.all(checks);
    if (state.framesChanged) throw new SnapshotTreeChangedError();
    trimPasswordHistory(fields, sensitivity.documents, page);
    return result;
  } finally {
    finishCapture();
    await Promise.allSettled(checks);
    page.off('frameattached', onFrameChanged);
    page.off('framedetached', onFrameChanged);
    if (options.kind !== 'snapshot') page.off('framenavigated', onFrameChanged);
  }
}
