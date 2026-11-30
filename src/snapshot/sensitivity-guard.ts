import type { CDPSession, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

import {
  isSensitiveFieldDescriptor,
  SENSITIVE_AUTOCOMPLETE_TOKENS,
  SENSITIVE_FIELD_SELECTOR,
} from './field-descriptor.js';

export class SnapshotFormChangedError extends Error {}

class SnapshotTreeChangedError extends SnapshotFormChangedError {
  constructor() {
    super('The form changed during snapshot redaction. Take a fresh snapshot.');
  }
}

interface SensitivityState {
  sensitivityChanged: boolean;
}

async function retryChangedTree<T>(run: (state: SensitivityState) => Promise<T>): Promise<T> {
  const state = { sensitivityChanged: false };
  try {
    return await run(state);
  } catch (error) {
    if (state.sensitivityChanged || !(error instanceof SnapshotTreeChangedError)) throw error;
    return await run(state);
  }
}

interface DomNode {
  nodeId: number;
  backendNodeId: number;
  nodeName: string;
  attributes?: string[];
  frameId?: string;
  contentDocument?: DomNode;
  shadowRootType?: string;
  shadowRoots?: DomNode[];
  children?: DomNode[];
}

function observationTree(root: DomNode, mainFrame: string) {
  const roots: { id: number; frame: string }[] = [];
  interface ShadowHost {
    slots: number[];
    sensitive: boolean;
  }
  const hosts: ShadowHost[] = [];
  const pending: { node: DomNode; frame: string; observe: boolean; insideField: boolean; host?: ShadowHost }[] = [
    { node: root, frame: mainFrame, observe: true, insideField: false },
  ];
  for (const item of pending) {
    const { node, frame, observe } = item;
    const attrs = node.attributes ?? [];
    let type: string | undefined;
    let autocomplete: string | undefined;
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i].toLowerCase() === 'type') type = attrs[i + 1];
      if (attrs[i].toLowerCase() === 'autocomplete') autocomplete = attrs[i + 1];
    }
    const insideField = item.insideField || isSensitiveFieldDescriptor({ tagName: node.nodeName, type, autocomplete });
    if (observe) roots.push({ id: node.backendNodeId, frame });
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
    for (const shadow of shadows) pending.push({ node: shadow, frame, observe: true, insideField, host });
    if (node.contentDocument && node.frameId !== undefined)
      pending.push({ node: node.contentDocument, frame: node.frameId, observe: true, insideField: false });
  }
  return { roots, ordinarySlots: new Set(hosts.flatMap((host) => (host.sensitive ? [] : host.slots))) };
}

const OBSERVE_FIELDS = `function(selector, tokens, timeout, ...roots) {
  const select = (root, selector) => (root instanceof Element ? Element : root instanceof Document ? Document : DocumentFragment)
    .prototype.querySelectorAll.call(root, selector);
  const protectedNodes = new WeakSet();
  for (const root of roots) {
    for (const field of select(root, selector)) {
      for (let node = field; node; node = node.parentNode) protectedNodes.add(node);
      for (const child of select(field, '*')) protectedNodes.add(child);
    }
  }
  let sensitivityChanged = false;
  let elementsAdded = false;
  const detached = new Set();
  const containsField = node => node instanceof Element &&
    (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector) !== null);
  function inspect(records) {
    try {
      for (const record of records) {
        if (record.type === 'attributes') {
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
  for (const root of roots) observer.observe(root, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['type', 'autocomplete'] });
  const timer = setTimeout(() => {
    observer.disconnect();
    detached.clear();
    sensitivityChanged = true;
  }, timeout);
  return {
    detached,
    finish() {
      clearTimeout(timer);
      inspect(observer.takeRecords());
      observer.disconnect();
      return { sensitivityChanged, elementsAdded, detached: detached.size };
    }
  };
}`;

async function hasDetachedShadowHost(session: CDPSession, observer: string, group: string): Promise<boolean> {
  const { result } = await session.send('Runtime.callFunctionOn', {
    objectId: observer,
    functionDeclaration: 'function() { return Array.from(this.detached); }',
    objectGroup: group,
  });
  if (result.objectId === undefined) throw new SnapshotFormChangedError('Detached form nodes are unavailable.');
  const properties = await session.send('Runtime.getProperties', { objectId: result.objectId, ownProperties: true });
  const hosts = await Promise.all(
    properties.result
      .filter(({ name }) => /^\d+$/.test(name))
      .map(async ({ value }) => {
        const { node } = await session.send('DOM.describeNode', { objectId: value?.objectId, depth: 0, pierce: true });
        return node.shadowRoots?.some((shadow) => shadow.shadowRootType !== 'user-agent') === true;
      }),
  );
  return hosts.includes(true);
}

async function observeFieldSensitivity<T>(
  session: CDPSession,
  sensitivity: SensitivityState,
  timeoutMs: number,
  capture: () => Promise<T>,
): Promise<T> {
  const group = 'browserclaw-field-observers';
  const observers: string[] = [];
  const state = { elementsAdded: false, treeChanged: false };
  const invalidate = () => {
    state.treeChanged = true;
  };
  const events = ['DOM.documentUpdated', 'DOM.shadowRootPushed', 'DOM.shadowRootPopped'] as const;
  let ordinarySlots = new Set<number>();
  const onDistribution = ({ insertionPointId }: { insertionPointId: number }) => {
    if (!ordinarySlots.has(insertionPointId)) invalidate();
  };
  for (const event of events) session.on(event, invalidate);
  const onAddedDuringSetup = () => {
    state.elementsAdded = true;
  };
  session.on('DOM.childNodeInserted', onAddedDuringSetup);
  const finish = async () => {
    await Promise.all(
      observers.splice(0).map(async (objectId) => {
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
        };
        sensitivity.sensitivityChanged ||= flags.sensitivityChanged;
        state.elementsAdded ||= flags.elementsAdded;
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
    const [{ root }, { frameTree }] = await Promise.all([
      session.send('DOM.getDocument', { depth: -1, pierce: true }),
      session.send('Page.getFrameTree'),
    ]);
    const tree = observationTree(root, frameTree.frame.id);
    const { roots } = tree;
    ordinarySlots = tree.ordinarySlots;
    const rootsByFrame = new Map<string, number[]>();
    for (const { id, frame } of roots) {
      const ids = rootsByFrame.get(frame) ?? [];
      ids.push(id);
      rootsByFrame.set(frame, ids);
    }
    const installed = await Promise.allSettled(
      Array.from(rootsByFrame, async ([frame, groupRoots]) => {
        const { executionContextId } = await session.send('Page.createIsolatedWorld', {
          frameId: frame,
          worldName: 'browserclaw-field-observer',
        });
        const roots = await Promise.all(
          groupRoots.map(async (id) => {
            const { object } = await session.send('DOM.resolveNode', {
              backendNodeId: id,
              executionContextId,
              objectGroup: group,
            });
            if (object.objectId === undefined) throw new SnapshotFormChangedError('The form document is unavailable.');
            return { objectId: object.objectId };
          }),
        );
        const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: OBSERVE_FIELDS,
          objectGroup: group,
          arguments: [
            { value: SENSITIVE_FIELD_SELECTOR },
            { value: [...SENSITIVE_AUTOCOMPLETE_TOKENS] },
            { value: timeoutMs },
            ...roots,
          ],
        });
        if (exceptionDetails || result.objectId === undefined)
          throw new SnapshotFormChangedError('Field observation could not start.');
        observers.push(result.objectId);
      }),
    );
    for (const entry of installed) if (entry.status === 'rejected') throw entry.reason;
    session.off('DOM.childNodeInserted', onAddedDuringSetup);
    session.on('DOM.distributedNodesUpdated', onDistribution);
    const result = await capture();
    await finish();
    session.off('DOM.distributedNodesUpdated', onDistribution);
    if (sensitivity.sensitivityChanged)
      throw new SnapshotFormChangedError('Field sensitivity changed during the snapshot. Take a fresh snapshot.');
    if (state.elementsAdded && !state.treeChanged) {
      // A shadow tree may have been attached to a subtree before that subtree entered the document.
      const current = await session.send('DOM.getDocument', { depth: -1, pierce: true });
      const initial = new Set(roots.map(({ id }) => id));
      if (observationTree(current.root, frameTree.frame.id).roots.some(({ id }) => !initial.has(id)))
        state.treeChanged = true;
    }
    if (state.treeChanged) throw new SnapshotTreeChangedError();
    return result;
  } finally {
    for (const event of events) session.off(event, invalidate);
    session.off('DOM.distributedNodesUpdated', onDistribution);
    session.off('DOM.childNodeInserted', onAddedDuringSetup);
    await finish().catch(() => undefined);
    await session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
  }
}

export function withStableFieldSensitivity<T>(
  session: CDPSession,
  timeoutMs: number,
  capture: () => Promise<T>,
): Promise<T> {
  return retryChangedTree((state) => observeFieldSensitivity(session, state, timeoutMs, capture));
}

/** Playwright composes AI text from every frame, including frames in separate renderer processes. */
export async function withPageFieldSensitivity<T>(
  page: Page,
  timeoutMs: number,
  capture: () => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  return await retryChangedTree(async (sensitivity) => {
    const frames = page.frames();
    const guardedTargets = new Set<string>();
    const guard = async (index: number): Promise<T> => {
      const frame = frames.at(index);
      if (!frame) return await capture();
      const guarded = await withPlaywrightPageCdpSession(
        page,
        async (session) => {
          if (frames.length > 1) {
            const { targetInfo } = await session.send('Target.getTargetInfo');
            if (guardedTargets.has(targetInfo.targetId)) return undefined;
            guardedTargets.add(targetInfo.targetId);
          }
          return {
            result: await observeFieldSensitivity(session, sensitivity, Math.max(1, deadline - performance.now()), () =>
              guard(index + 1),
            ),
          };
        },
        Math.max(1, Math.ceil(deadline - performance.now())),
        frame,
      );
      return guarded === undefined ? await guard(index + 1) : guarded.result;
    };
    const state = { framesChanged: false };
    const onFrameChanged = () => {
      state.framesChanged = true;
    };
    page.on('frameattached', onFrameChanged);
    page.on('framedetached', onFrameChanged);
    try {
      const result = await guard(0);
      if (state.framesChanged) throw new SnapshotTreeChangedError();
      return result;
    } finally {
      page.off('frameattached', onFrameChanged);
      page.off('framedetached', onFrameChanged);
    }
  });
}
