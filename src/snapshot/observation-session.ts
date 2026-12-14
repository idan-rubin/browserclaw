import type { CDPSession, Page } from 'playwright-core';

import { raceWithAbort } from '../abort.js';
import { newPageCdpSession } from '../cdp-session.js';
import { withPlaywrightPageCdpSession } from '../connection.js';

export interface ObservationTopology {
  mainFrame: string;
  observerContextId?: number;
  roots: { id: number; frame: string; closed: boolean; openHost?: string }[];
  /** The loader of the document each frame shows. */
  documents: Map<string, string>;
  textNodeIds?: Set<number>;
}

const MAX_TEXT_NODE_IDS = 16_384;

// CDP's removal event reports only the node ID. Untracked removals invalidate the topology.
export function rememberTextNode(ids: Set<number> | undefined, nodeId: number): void {
  if (ids && nodeId > 0 && ids.size < MAX_TEXT_NODE_IDS) ids.add(nodeId);
}

export interface TopologyCache {
  revision: number;
  topology?: ObservationTopology;
}

const sessions = new WeakMap<Page, MainRendererSession>();
const structureEvents = [
  'DOM.documentUpdated',
  'DOM.shadowRootPushed',
  'DOM.shadowRootPopped',
  'DOM.childNodeCountUpdated',
  'DOM.setChildNodes',
  'DOM.distributedNodesUpdated',
] as const;

class MainRendererSession {
  readonly cache: TopologyCache = { revision: 0 };
  readonly session: Promise<CDPSession>;
  busy = false;
  idle?: NodeJS.Timeout;
  private closed = false;

  constructor(private page: Page) {
    const onAttribute = ({ name }: { name: string }) => {
      if (['type', 'autocomplete', 'slot', 'name'].includes(name.toLowerCase())) this.reset();
    };
    this.session = newPageCdpSession(page).then((session) => {
      if (!this.closed) {
        for (const event of structureEvents) session.on(event, this.reset);
        session.on('DOM.childNodeInserted', ({ node }) => {
          if (node.nodeType === 3 && node.nodeId > 0) rememberTextNode(this.cache.topology?.textNodeIds, node.nodeId);
          else this.reset();
        });
        session.on('DOM.childNodeRemoved', ({ nodeId }) => {
          if (this.cache.topology?.textNodeIds?.delete(nodeId) !== true) this.reset();
        });
        session.on('DOM.attributeModified', onAttribute);
        session.on('DOM.attributeRemoved', onAttribute);
        session.once('close', this.close);
      }
      return session;
    });
    page.on('close', this.close);
    page.on('crash', this.close);
    page.on('frameattached', this.reset);
    page.on('framedetached', this.reset);
    page.on('framenavigated', this.reset);
  }

  private reset = () => {
    this.cache.revision++;
    delete this.cache.topology;
  };

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.reset();
    clearTimeout(this.idle);
    sessions.delete(this.page);
    this.page.off('close', this.close);
    this.page.off('crash', this.close);
    this.page.off('frameattached', this.reset);
    this.page.off('framedetached', this.reset);
    this.page.off('framenavigated', this.reset);
    void this.session.then((session) => session.detach()).catch(() => undefined);
  };

  release() {
    this.busy = false;
    if (!this.closed) this.idle = setTimeout(this.close, 10_000).unref();
  }
}

export function hasFrameTopology(page: Page): boolean {
  return sessions.get(page)?.cache.topology !== undefined;
}

export async function withMainFrameTopology<T>(
  page: Page,
  timeoutMs: number,
  run: (session: CDPSession, cache?: TopologyCache) => Promise<T>,
): Promise<T> {
  const existing = sessions.get(page);
  if (existing?.busy === true) return await withPlaywrightPageCdpSession(page, (session) => run(session), timeoutMs);
  const lease = existing ?? new MainRendererSession(page);
  sessions.set(page, lease);
  lease.busy = true;
  clearTimeout(lease.idle);
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    let session: CDPSession;
    try {
      session = await raceWithAbort(lease.session, deadline);
    } catch {
      lease.close();
      deadline.throwIfAborted();
      return await raceWithAbort(
        withPlaywrightPageCdpSession(page, (session) => run(session), timeoutMs),
        deadline,
      );
    }
    return await raceWithAbort(run(session, lease.cache), deadline);
  } catch (error) {
    lease.close();
    throw error;
  } finally {
    lease.release();
  }
}
