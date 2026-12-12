import { randomUUID } from 'node:crypto';

import type { CDPSession, Frame, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

interface FrameTreeNode {
  frame: { id: string; loaderId: string };
  childFrames?: FrameTreeNode[];
}

export interface LoadedDocument {
  /** The browser's id for this load of the document. A move within the document keeps it. */
  id: string;
  /** `'null'` when the origin is opaque or cannot be read. A frame's URL cannot tell. */
  origin: string;
}

const STAMP_AND_READ_ORIGIN = `function(attribute, token) {
  document.documentElement.setAttribute(attribute, token);
  return self.origin;
}`;

const CLEAR_STAMP = `function(attribute) {
  document.documentElement.removeAttribute(attribute);
}`;

async function frameTreeNodes(session: CDPSession): Promise<FrameTreeNode[]> {
  const { frameTree } = await session.send('Page.getFrameTree');
  const nodes: FrameTreeNode[] = [frameTree];
  for (const node of nodes) nodes.push(...(node.childFrames ?? []));
  return nodes;
}

async function originWorld(session: CDPSession, node: FrameTreeNode): Promise<number> {
  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: node.frame.id,
    worldName: 'browserclaw-origin',
  });
  return executionContextId;
}

/** The documents now in the page, and the origins the browser gives them, without the opaque ones. */
export async function pageDocuments(
  page: Page,
  timeoutMs: number,
): Promise<{ documents: Set<string>; origins: Set<string> }> {
  const read = async (session: CDPSession): Promise<{ documents: string[]; origins: string[] }> => {
    const nodes = await frameTreeNodes(session);
    const origins = await Promise.allSettled(
      nodes.map(async (node) => {
        const { result } = await session.send('Runtime.callFunctionOn', {
          executionContextId: await originWorld(session, node),
          functionDeclaration: 'function() { return self.origin; }',
          returnByValue: true,
        });
        return typeof result.value === 'string' ? result.value : 'null';
      }),
    );
    return {
      documents: nodes.map((node) => node.frame.loaderId),
      origins: origins.flatMap((origin) => (origin.status === 'fulfilled' ? [origin.value] : [])),
    };
  };
  const main = page.mainFrame();
  const reads = await Promise.allSettled(
    page
      .frames()
      .map((frame) =>
        withPlaywrightPageCdpSession(page, read, timeoutMs, frame === main ? undefined : frame, () =>
          Promise.resolve({ documents: [], origins: [] }),
        ),
      ),
  );
  const targets = reads.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const origins = new Set(targets.flatMap((target) => target.origins));
  origins.delete('null');
  return { documents: new Set(targets.flatMap((target) => target.documents)), origins };
}

/** The document now in the frame, as the browser knows it, or `undefined` when the frame cannot be found. */
export async function frameDocument(frame: Frame, timeoutMs: number): Promise<LoadedDocument | undefined> {
  const attribute = `data-bc-origin-${randomUUID()}`;
  return await withPlaywrightPageCdpSession(
    frame.page(),
    async (session) => {
      const stamped = await Promise.allSettled(
        (await frameTreeNodes(session)).map(async (node) => {
          const token = randomUUID();
          const executionContextId = await originWorld(session, node);
          const { result } = await session.send('Runtime.callFunctionOn', {
            executionContextId,
            functionDeclaration: STAMP_AND_READ_ORIGIN,
            arguments: [{ value: attribute }, { value: token }],
            returnByValue: true,
          });
          return {
            executionContextId,
            token,
            id: node.frame.loaderId,
            origin: typeof result.value === 'string' ? result.value : 'null',
          };
        }),
      );
      const stamps = stamped.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
      try {
        const token = await frame.locator(':root').getAttribute(attribute, { timeout: timeoutMs });
        const stamp = stamps.find((candidate) => candidate.token === token);
        return stamp === undefined ? undefined : { id: stamp.id, origin: stamp.origin };
      } finally {
        await Promise.allSettled(
          stamps.map(({ executionContextId }) =>
            session.send('Runtime.callFunctionOn', {
              executionContextId,
              functionDeclaration: CLEAR_STAMP,
              arguments: [{ value: attribute }],
            }),
          ),
        );
      }
    },
    timeoutMs,
    frame,
  );
}
