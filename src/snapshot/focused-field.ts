import type { CDPSession, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

import { SENSITIVE_FIELD_SELECTOR } from './field-descriptor.js';
import { withMainFrameTopology } from './observation-session.js';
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

/** Remember the active field before input without observing unrelated mutations. */
export async function rememberFocusedField(page: Page): Promise<void> {
  const deadline = performance.now() + 5000;
  let target = await withMainFrameTopology(page, 5000, async (session, cache) => {
    if (cache?.focus) {
      const next = await checkFocus(page, session, cache.focus, cache.focus.contextId);
      if (next === undefined) return;
      const { frameTree } = await session.send('Page.getFrameTree');
      const child = frameTree.childFrames?.find((item) => item.frame.id === next);
      return child ? await followFocus(page, session, child) : next;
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
  });
  while (target !== undefined) {
    const expected = target;
    let found = false;
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error('Focused frame check timed out.');
      const result = await withPlaywrightPageCdpSession(
        page,
        async (session) => {
          const { frameTree } = await session.send('Page.getFrameTree');
          if (frameTree.frame.id !== expected) return;
          return { next: await followFocus(page, session, frameTree) };
        },
        remaining,
        frame,
        () => Promise.resolve(undefined),
      );
      if (result) {
        target = result.next;
        found = true;
        break;
      }
    }
    if (!found) throw new Error('Focused frame changed before keyboard entry.');
  }
}
