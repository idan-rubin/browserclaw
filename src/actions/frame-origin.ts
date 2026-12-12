import { randomUUID } from 'node:crypto';

import type { CDPSession, Frame, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

interface FrameTreeNode {
  frame: { id: string };
  childFrames?: FrameTreeNode[];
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

/** The origins the browser gives the documents now in the page, without the opaque ones. */
export async function pageSecurityOrigins(page: Page, timeoutMs: number): Promise<Set<string>> {
  const read = async (session: CDPSession): Promise<string[]> => {
    const origins = await Promise.allSettled(
      (await frameTreeNodes(session)).map(async (node) => {
        const { result } = await session.send('Runtime.callFunctionOn', {
          executionContextId: await originWorld(session, node),
          functionDeclaration: 'function() { return self.origin; }',
          returnByValue: true,
        });
        return typeof result.value === 'string' ? result.value : 'null';
      }),
    );
    return origins.flatMap((origin) => (origin.status === 'fulfilled' ? [origin.value] : []));
  };
  const main = page.mainFrame();
  const reads = await Promise.allSettled(
    page
      .frames()
      .map((frame) =>
        withPlaywrightPageCdpSession(page, read, timeoutMs, frame === main ? undefined : frame, () =>
          Promise.resolve([]),
        ),
      ),
  );
  const origins = new Set(reads.flatMap((outcome) => (outcome.status === 'fulfilled' ? outcome.value : [])));
  origins.delete('null');
  return origins;
}

/**
 * The origin the browser gives the frame's document, `'null'` when it is opaque or cannot be read.
 * A frame's URL cannot tell: a sandboxed or `data:` document has no origin of its own.
 */
export async function frameSecurityOrigin(frame: Frame, timeoutMs: number): Promise<string> {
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
          return { executionContextId, token, origin: typeof result.value === 'string' ? result.value : 'null' };
        }),
      );
      const stamps = stamped.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
      try {
        const token = await frame.locator(':root').getAttribute(attribute, { timeout: timeoutMs });
        return stamps.find((stamp) => stamp.token === token)?.origin ?? 'null';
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
