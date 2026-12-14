import { randomUUID } from 'node:crypto';

import type { CDPSession, Frame, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

interface FrameTreeNode {
  frame: { id: string; loaderId: string; url: string; urlFragment?: string };
  childFrames?: FrameTreeNode[];
}

export interface LoadedDocument {
  frameId: string;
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
  const frames = page.frames();
  const started = performance.now();
  const read = async (session: CDPSession): Promise<{ documents: string[]; origins: string[] }> => {
    const nodes = await frameTreeNodes(session);
    const origins = await Promise.allSettled(
      nodes.map(async (node) => {
        // srcdoc inherits its parent's origin or is opaque. Data documents are opaque.
        if (node.frame.url === 'about:srcdoc' || node.frame.url.startsWith('data:')) return 'null';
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
  const first = await withPlaywrightPageCdpSession(page, read, timeoutMs).catch((err: unknown) => {
    console.warn(`[browserclaw] could not read the armed documents (${err instanceof Error ? err.name : 'error'})`);
    return { documents: [], origins: [] };
  });
  const targets = [first];
  // Only out-of-process frames need additional CDP sessions.
  if (first.documents.length < frames.length) {
    const main = page.mainFrame();
    const remaining = Math.max(1, Math.floor(timeoutMs - (performance.now() - started)));
    const reads = await Promise.allSettled(
      frames
        .filter((frame) => frame !== main)
        .map((frame) =>
          withPlaywrightPageCdpSession(page, read, remaining, frame, () =>
            Promise.resolve({ documents: [], origins: [] }),
          ),
        ),
    );
    for (const result of reads) if (result.status === 'fulfilled') targets.push(result.value);
  }
  const origins = new Set(targets.flatMap((target) => target.origins));
  origins.delete('null');
  const documents = new Set(targets.flatMap((target) => target.documents));
  documents.delete('');
  return { documents, origins };
}

/** The document now in the frame, as the browser knows it, or `undefined` when the frame cannot be found. */
export async function frameDocument(frame: Frame, timeoutMs: number): Promise<LoadedDocument | undefined> {
  const attribute = `data-bc-origin-${randomUUID()}`;
  return await withPlaywrightPageCdpSession(
    frame.page(),
    async (session) => {
      const nodes = await frameTreeNodes(session);
      const url = frame.url();
      const root = frame.locator(':root');
      // A URL match alone cannot establish identity. Confirm the owner with the isolated world's token.
      for (const node of nodes.reverse()) {
        if (node.frame.url + (node.frame.urlFragment ?? '') !== url) continue;
        const token = randomUUID();
        const executionContextId = await originWorld(session, node);
        try {
          const { result } = await session.send('Runtime.callFunctionOn', {
            executionContextId,
            functionDeclaration: STAMP_AND_READ_ORIGIN,
            arguments: [{ value: attribute }, { value: token }],
            returnByValue: true,
          });
          if ((await root.getAttribute(attribute, { timeout: timeoutMs })) === token)
            return {
              frameId: node.frame.id,
              id: node.frame.loaderId,
              origin: typeof result.value === 'string' ? result.value : 'null',
            };
        } finally {
          await session.send('Runtime.callFunctionOn', {
            executionContextId,
            functionDeclaration: CLEAR_STAMP,
            arguments: [{ value: attribute }],
          });
        }
      }
      return undefined;
    },
    timeoutMs,
    frame,
  );
}
