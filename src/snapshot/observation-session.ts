import type { CDPSession, Frame, Page } from 'playwright-core';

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
  focus?: {
    frame: { id: string; loaderId: string };
    contextId: number;
    child?: { id: string; frame: Frame; session?: Promise<CDPSession>; navigated: boolean };
  };
  topology?: ObservationTopology;
}

export function releaseFocusedChild(cache: TopologyCache): void {
  const focus = cache.focus;
  if (!focus?.child) return;
  void focus.child.session?.then((session) => session.detach()).catch(() => undefined);
  delete focus.child;
}

const sessions = new WeakMap<Page, MainRendererSession>();
const structureEvents = [
  'DOM.documentUpdated',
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
        session.on('DOM.shadowRootPushed', ({ root }) => {
          if (root.shadowRootType !== 'user-agent') this.reset();
        });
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
    page.on('framedetached', this.resetDocument);
    page.on('framenavigated', this.resetDocument);
  }

  private resetDocument = (frame?: Frame) => {
    const child = this.cache.focus?.child;
    if (!frame || frame === this.page.mainFrame()) {
      releaseFocusedChild(this.cache);
      delete this.cache.focus;
    } else if (child?.frame === frame) {
      child.navigated = !frame.isDetached();
      releaseFocusedChild(this.cache);
    }
    this.reset();
  };

  private reset = () => {
    this.cache.revision++;
    delete this.cache.topology;
  };

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.resetDocument();
    clearTimeout(this.idle);
    sessions.delete(this.page);
    this.page.off('close', this.close);
    this.page.off('crash', this.close);
    this.page.off('frameattached', this.reset);
    this.page.off('framedetached', this.resetDocument);
    this.page.off('framenavigated', this.resetDocument);
    void this.session.then((session) => session.detach()).catch(() => undefined);
  };

  release() {
    this.busy = false;
    if (!this.closed) this.idle = setTimeout(this.close, 10_000).unref();
  }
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
    const session = await raceWithAbort(lease.session, deadline);
    return await raceWithAbort(run(session, lease.cache), deadline);
  } catch (error) {
    lease.close();
    throw error;
  } finally {
    lease.release();
  }
}
