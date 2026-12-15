import type { CDPSession, Page } from 'playwright-core';

import { newPageCdpSession } from '../cdp-session.js';
import { withPlaywrightPageCdpSession } from '../connection.js';

import { SENSITIVE_FIELD_SELECTOR } from './field-descriptor.js';
import { releaseFocusedChild, type TopologyCache, withMainFrameTopology } from './observation-session.js';
import { passwordFieldMemory, rememberPasswordField, trimPasswordHistory } from './password-field-memory.js';

interface FrameTree {
  frame: { id: string; loaderId: string };
  childFrames?: FrameTree[];
}

const FOCUSED_FIELD = `function(selector) {
  let field = (this instanceof ShadowRoot ? this : document).activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  if (!field) return null;
  const sensitive = field.closest(selector);
  if (sensitive) return [sensitive];
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) return null;
  return field;
}`;

async function checkFocus(
  page: Page,
  session: CDPSession,
  tree: FrameTree,
  context: number,
): Promise<string | undefined> {
  const group = 'browserclaw-keyboard';
  let root: string | undefined;
  let release = false;
  try {
    for (;;) {
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        ...(root === undefined ? { executionContextId: context } : { objectId: root }),
        functionDeclaration: FOCUSED_FIELD,
        objectGroup: group,
        arguments: [{ value: SENSITIVE_FIELD_SELECTOR }],
      });
      if (exceptionDetails) throw new Error('Could not verify the focused field.');
      if (result.subtype === 'null') return;
      if (result.objectId === undefined) throw new Error('Focused field is unavailable.');
      release = true;
      if (result.subtype === 'array') {
        const entries = await session.send('Runtime.getProperties', { objectId: result.objectId, ownProperties: true });
        const objectId = entries.result.find((item) => item.name === '0')?.value?.objectId;
        if (objectId === undefined) throw new Error('Sensitive field is unavailable.');
        const { node } = await session.send('DOM.describeNode', { objectId });
        const fields = passwordFieldMemory(page);
        rememberPasswordField(fields, tree.frame.id, tree.frame.loaderId, node.backendNodeId);
        trimPasswordHistory(fields, new Map([[tree.frame.id, tree.frame.loaderId]]), page);
        return;
      }
      const { node } = await session.send('DOM.describeNode', { objectId: result.objectId, depth: 0, pierce: true });
      if (node.frameId !== undefined && (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME')) return node.frameId;
      const shadow = node.shadowRoots?.find((item) => item.shadowRootType === 'closed');
      if (shadow) {
        const { object } = await session.send('DOM.resolveNode', {
          backendNodeId: shadow.backendNodeId,
          executionContextId: context,
          objectGroup: group,
        });
        if (object.objectId === undefined) throw new Error('Focused shadow root is unavailable.');
        root = object.objectId;
        continue;
      }
      return;
    }
  } finally {
    if (release)
      void session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch((error: unknown) => {
        console.warn('[browserclaw] could not release focused field', error);
      });
  }
}

async function followFocus(
  page: Page,
  session: CDPSession,
  tree: FrameTree,
  contextId?: number,
): Promise<string | undefined> {
  const context =
    contextId ??
    (
      await session.send('Page.createIsolatedWorld', {
        frameId: tree.frame.id,
        worldName: 'browserclaw-field-observer',
      })
    ).executionContextId;
  const next = await checkFocus(page, session, tree, context);
  if (next === undefined) return;
  const child = tree.childFrames?.find((c) => c.frame.id === next);
  if (child) return await followFocus(page, session, child);
  return next;
}

async function findFocusedFrame(page: Page, session: CDPSession, cache?: TopologyCache): Promise<string | undefined> {
  const focus = cache?.focus;
  if (focus) {
    const next = await checkFocus(page, session, focus, focus.contextId);
    if (next === undefined || next === focus.child?.id) return next;
    const { frameTree } = await session.send('Page.getFrameTree');
    const local = frameTree.childFrames?.find((item) => item.frame.id === next);
    return local ? await followFocus(page, session, local) : next;
  }
  const { frameTree } = await session.send('Page.getFrameTree');
  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'browserclaw-field-observer',
  });
  if (cache)
    cache.focus = {
      frame: { id: frameTree.frame.id, loaderId: frameTree.frame.loaderId },
      contextId: executionContextId,
    };
  return await followFocus(page, session, frameTree, executionContextId);
}

class FocusedFrameNavigatedError extends Error {}

async function remoteFocus(
  page: Page,
  expected: string,
  deadline: number,
  cache?: TopologyCache,
): Promise<string | undefined> {
  const inspect = async (session: CDPSession) => {
    const { frameTree } = await session.send('Page.getFrameTree');
    if (frameTree.frame.id !== expected) return;
    return { next: await followFocus(page, session, frameTree) };
  };
  const child = cache?.focus?.child;
  if (child?.id === expected && !child.frame.isDetached()) {
    child.session ??= newPageCdpSession(page, child.frame);
    let result;
    try {
      result = await inspect(await child.session);
    } catch (error) {
      if (!child.navigated) throw error;
      throw new FocusedFrameNavigatedError('Focused frame navigated during lookup.', { cause: error });
    }
    if (child.navigated) throw new FocusedFrameNavigatedError('Focused frame navigated during lookup.');
    if (result) return result.next;
  }
  if (cache) releaseFocusedChild(cache);
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const result = await withPlaywrightPageCdpSession(page, inspect, remainingTime(deadline), frame, () =>
      Promise.resolve(undefined),
    );
    if (result) {
      if (cache?.focus) cache.focus.child = { id: expected, frame, navigated: false };
      return result.next;
    }
  }
  throw new Error('Focused frame changed before keyboard entry.');
}

function remainingTime(deadline: number): number {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw new Error('Focused frame check timed out.');
  return ms;
}

async function lookupFocus(page: Page, deadline: number): Promise<void> {
  await withMainFrameTopology(page, remainingTime(deadline), async (session, cache) => {
    let target = await findFocusedFrame(page, session, cache);
    if (target === undefined) return;
    target = await remoteFocus(page, target, deadline, cache);
    while (target !== undefined) target = await remoteFocus(page, target, deadline);
  });
}

/** Remember the active field before input without observing unrelated mutations. */
export async function rememberFocusedField(page: Page): Promise<void> {
  const deadline = performance.now() + 5000;
  try {
    await lookupFocus(page, deadline);
  } catch (error) {
    if (
      !(error instanceof FocusedFrameNavigatedError) &&
      !(error instanceof Error && error.message.includes('Cannot find context with specified id'))
    )
      throw error;
    // The failed renderer lease has been discarded and no key has been dispatched.
    await lookupFocus(page, deadline);
  }
}
