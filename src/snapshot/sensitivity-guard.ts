import type { CDPSession, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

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
  backendNodeId: number;
  frameId?: string;
  contentDocument?: DomNode;
  shadowRootType?: string;
  shadowRoots?: DomNode[];
  children?: DomNode[];
}

function observerRoots(root: DomNode, mainFrame: string) {
  const roots: { id: number; frame: string }[] = [];
  const pending = [{ node: root, frame: mainFrame, observe: true }];
  for (const { node, frame, observe } of pending) {
    if (observe) roots.push({ id: node.backendNodeId, frame });
    for (const child of node.children ?? []) pending.push({ node: child, frame, observe: false });
    for (const shadow of node.shadowRoots ?? [])
      if (shadow.shadowRootType !== 'user-agent') pending.push({ node: shadow, frame, observe: true });
    if (node.contentDocument && node.frameId !== undefined)
      pending.push({ node: node.contentDocument, frame: node.frameId, observe: true });
  }
  return roots;
}

const OBSERVE_FIELDS = `function(selector, timeout) {
  const select = (root, selector) => (root instanceof Element ? Element : root instanceof Document ? Document : DocumentFragment)
    .prototype.querySelectorAll.call(root, selector);
  const original = new WeakSet(select(this, '*'));
  const protectedNodes = new WeakSet();
  for (const field of select(this, selector)) {
    for (let node = field; node; node = node.parentNode) protectedNodes.add(node);
  }
  let changed = false;
  let sensitivityChanged = false;
  let elementsAdded = false;
  const detached = new Set();
  const containsField = node => node instanceof Element &&
    (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector) !== null);
  function inspect(records) {
    try {
      for (const record of records) {
        if (record.type === 'attributes') {
          sensitivityChanged = true;
          continue;
        }
        if (record.target instanceof Element && Element.prototype.closest.call(record.target, selector)) changed = true;
        for (const node of record.addedNodes) {
          if (node instanceof Element) elementsAdded = true;
          if (containsField(node)) changed = true;
        }
        for (const node of record.removedNodes) {
          if (protectedNodes.has(node) || containsField(node)) changed = true;
          if (node instanceof Element && !original.has(node)) {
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
  observer.observe(this, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'autocomplete'] });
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
      return { changed, sensitivityChanged, elementsAdded, detached: detached.size };
    }
  };
}`;

const FIELD_SELECTOR =
  'input,select,textarea,[autocomplete],[contenteditable],[role~="textbox" i],[role~="combobox" i],[role~="listbox" i],[role~="searchbox" i],[role~="spinbutton" i]';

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
  const contexts = new Map<string, number>();
  const group = 'browserclaw-field-observers';
  const observers: string[] = [];
  const state = { elementsAdded: false, treeChanged: false };
  const invalidate = () => {
    state.treeChanged = true;
  };
  const sensitivityChange = ({ name }: { name: string }) => {
    if (name === 'type' || name === 'autocomplete') sensitivity.sensitivityChanged = true;
  };
  const events = [
    'DOM.documentUpdated',
    'DOM.shadowRootPushed',
    'DOM.shadowRootPopped',
    'DOM.distributedNodesUpdated',
  ] as const;
  for (const event of events) session.on(event, invalidate);
  session.on('DOM.attributeModified', sensitivityChange);
  session.on('DOM.attributeRemoved', sensitivityChange);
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
          changed: boolean;
          sensitivityChanged: boolean;
          elementsAdded: boolean;
          detached: number;
        };
        state.treeChanged ||= flags.changed;
        sensitivity.sensitivityChanged ||= flags.sensitivityChanged;
        state.elementsAdded ||= flags.elementsAdded;
        if (flags.detached > 0 && !state.treeChanged && !sensitivity.sensitivityChanged)
          state.treeChanged ||= await hasDetachedShadowHost(session, objectId, group);
      }),
    );
  };
  try {
    const [{ root }, { frameTree }] = await Promise.all([
      session.send('DOM.getDocument', { depth: -1, pierce: true }),
      session.send('Page.getFrameTree'),
    ]);
    const roots = observerRoots(root, frameTree.frame.id);
    for (const { id, frame } of roots) {
      let context = contexts.get(frame);
      if (context === undefined) {
        const { executionContextId } = await session.send('Page.createIsolatedWorld', {
          frameId: frame,
          worldName: 'browserclaw-field-observer',
        });
        context = executionContextId;
        contexts.set(frame, context);
      }
      const { object } = await session.send('DOM.resolveNode', {
        backendNodeId: id,
        executionContextId: context,
        objectGroup: group,
      });
      if (object.objectId === undefined) throw new SnapshotFormChangedError('The form document is unavailable.');
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: OBSERVE_FIELDS,
        arguments: [{ value: FIELD_SELECTOR }, { value: timeoutMs }],
        objectGroup: group,
      });
      if (exceptionDetails || result.objectId === undefined)
        throw new SnapshotFormChangedError('Field observation could not start.');
      observers.push(result.objectId);
    }
    const result = await capture();
    await finish();
    if (sensitivity.sensitivityChanged)
      throw new SnapshotFormChangedError('Field sensitivity changed during the snapshot. Take a fresh snapshot.');
    if (state.elementsAdded && !state.treeChanged) {
      // A shadow tree may have been attached to a subtree before that subtree entered the document.
      const current = await session.send('DOM.getDocument', { depth: -1, pierce: true });
      const initial = new Set(roots.map(({ id }) => id));
      state.treeChanged = observerRoots(current.root, frameTree.frame.id).some(({ id }) => !initial.has(id));
    }
    if (state.treeChanged) throw new SnapshotTreeChangedError();
    return result;
  } finally {
    for (const event of events) session.off(event, invalidate);
    session.off('DOM.attributeModified', sensitivityChange);
    session.off('DOM.attributeRemoved', sensitivityChange);
    try {
      await finish();
    } finally {
      await session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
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
