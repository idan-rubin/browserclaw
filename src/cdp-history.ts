interface Frame {
  url?: string;
  urlFragment?: string;
  unreachableUrl?: string;
  id: string;
  loaderId: string;
  parentId?: string;
}

export interface FrameTree {
  frame: Frame;
  childFrames?: FrameTree[];
}

interface Context {
  id: number;
  uniqueId: string;
  name: string;
  auxData?: { frameId?: string; type?: string; isDefault?: boolean };
}

interface Params {
  type?: string;
  sessionId?: string;
  targetInfo?: { type: string; targetId: string; parentFrameId?: string };
  frame?: Frame;
  frameId?: string;
  context?: Context;
  executionContextId?: number;
}

interface Renderer {
  id: string;
  target: string;
  parent?: Renderer;
  parentFrameId?: string;
  children: Set<Renderer>;
  utilityWorld?: string;
  contexts?: Map<number, Context>;
  restoring?: Set<string>;
  cancelRead?: () => void;
}

interface Transport {
  emit: (message: Record<string, unknown>) => void;
  readTree: (session: string, receive: (tree: FrameTree | undefined) => void) => () => void;
  resetRefs: (session: string, uniqueId: string) => void;
}

interface Branch {
  renderer: Renderer;
  tree: FrameTree;
}

function replay(transport: Transport, main: Branch, branches: Branch[], changed: Set<string>): void {
  const children = new Map<string, Branch[]>();
  const contexts = new Map<Renderer, Map<string, Context[]>>();
  for (const branch of branches) {
    const parent = branch.tree.frame.parentId;
    if (parent !== undefined) {
      const list = children.get(parent) ?? [];
      list.push(branch);
      children.set(parent, list);
    }
    const byFrame = new Map<string, Context[]>();
    contexts.set(branch.renderer, byFrame);
    for (const context of branch.renderer.contexts?.values() ?? []) {
      const frame = context.auxData?.frameId;
      if (frame === undefined) continue;
      const list = byFrame.get(frame) ?? [];
      list.push(context);
      byFrame.set(frame, list);
    }
  }

  function visit({ renderer, tree }: Branch): void {
    const { id, parentId, loaderId } = tree.frame;
    if (changed.has(id)) return;
    changed.add(id);
    const send = (method: string, params: object) => {
      transport.emit({ method, params, sessionId: renderer.id });
    };
    if (parentId !== undefined) {
      send('Page.frameAttached', { frameId: id, parentFrameId: parentId });
      send('Page.frameNavigated', { frame: tree.frame, type: 'Navigation' });
    }
    for (const context of contexts.get(renderer)?.get(id) ?? []) {
      if (
        context.auxData?.type === 'isolated' &&
        context.auxData.isDefault === false &&
        renderer.utilityWorld !== undefined &&
        context.name === renderer.utilityWorld &&
        context.uniqueId
      )
        transport.resetRefs(renderer.id, context.uniqueId);
      if (parentId !== undefined) send('Runtime.executionContextCreated', { context });
    }
    for (const child of tree.childFrames ?? []) visit({ renderer, tree: child });
    for (const child of children.get(id) ?? []) visit(child);
    for (const name of ['DOMContentLoaded', 'load']) send('Page.lifecycleEvent', { frameId: id, loaderId, name });
  }
  visit(main);
}

// A cache restore announces contexts before the parent commit that clears Playwright's child frames.
export function createHistoryRestore(transport: Transport) {
  const sessions = new Map<string, Renderer>();

  function detach(renderer: Renderer): void {
    sessions.delete(renderer.id);
    renderer.parent?.children.delete(renderer);
    for (const child of renderer.children) detach(child);
    renderer.cancelRead?.();
  }

  function restore(root: Renderer, loaderId: string): void {
    const changed = new Set<string>();
    const renderers = [root];
    for (const renderer of renderers) {
      renderers.push(...renderer.children);
      renderer.contexts ??= new Map();
      renderer.restoring = changed;
    }
    const branches: Branch[] = [];
    let pending = renderers.length;
    for (const renderer of renderers) {
      renderer.cancelRead?.();
      renderer.cancelRead = transport.readTree(renderer.id, (tree) => {
        delete renderer.cancelRead;
        if (tree?.frame.id === renderer.target) branches.push({ renderer, tree });
        if (--pending !== 0) return;
        const live = branches.filter(
          ({ renderer }) => renderer.restoring === changed && sessions.get(renderer.id) === renderer,
        );
        const main = live.find(({ renderer }) => renderer === root);
        if (main?.tree.frame.loaderId === loaderId) replay(transport, main, live, changed);
        for (const item of renderers) {
          if (item.restoring !== changed) continue;
          delete item.restoring;
          delete item.contexts;
        }
      });
    }
  }

  function receive(message: Record<string, unknown>): void {
    const { method, sessionId } = message;
    if (
      method !== 'Target.attachedToTarget' &&
      method !== 'Target.detachedFromTarget' &&
      method !== 'Runtime.executionContextsCleared' &&
      method !== 'Runtime.executionContextCreated' &&
      method !== 'Runtime.executionContextDestroyed' &&
      method !== 'Page.frameNavigated' &&
      method !== 'Page.frameAttached' &&
      method !== 'Page.frameDetached'
    )
      return;
    const params = message.params as Params | undefined;
    if (!params) return;
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
    if (method === 'Target.attachedToTarget') {
      const { sessionId: id, targetInfo: target } = params;
      if (typeof id !== 'string' || !id || !target || sessions.has(id)) return;
      if (
        typeof sessionId === 'string' && sessionId !== ''
          ? !session || target.type !== 'iframe'
          : target.type !== 'page'
      )
        return;
      const child: Renderer = {
        id,
        target: target.targetId,
        children: new Set(),
        contexts: session ? new Map() : undefined,
        parent: session,
        parentFrameId: target.parentFrameId,
        utilityWorld: session?.utilityWorld,
      };
      sessions.set(id, child);
      session?.children.add(child);
      return;
    }
    if (method === 'Target.detachedFromTarget' && params.sessionId !== undefined) {
      const detached = sessions.get(params.sessionId);
      if (!detached) return;
      const { restoring, target, parentFrameId } = detached;
      // Playwright needs the old frame for a process swap before its session disappears.
      if (
        restoring &&
        detached.parent?.restoring === restoring &&
        parentFrameId !== undefined &&
        !restoring.has(target)
      )
        transport.emit({
          sessionId: detached.id,
          method: 'Page.frameAttached',
          params: { frameId: target, parentFrameId },
        });
      detach(detached);
      return;
    }
    if (!session) return;
    if (method === 'Runtime.executionContextsCleared') {
      delete session.restoring;
      session.contexts = new Map();
    } else if (method === 'Runtime.executionContextCreated' && params.context) {
      session.contexts?.set(params.context.id, params.context);
    } else if (method === 'Runtime.executionContextDestroyed' && params.executionContextId !== undefined) {
      session.contexts?.delete(params.executionContextId);
    } else if (method === 'Page.frameNavigated' && params.frame) {
      if (params.frame.id !== session.target) session.restoring?.add(params.frame.id);
      else if (!session.parent && params.type === 'BackForwardCacheRestore') restore(session, params.frame.loaderId);
      else {
        delete session.restoring;
        delete session.contexts;
      }
    } else if ((method === 'Page.frameAttached' || method === 'Page.frameDetached') && params.frameId !== undefined)
      session.restoring?.add(params.frameId);
  }

  function registerWorld(sessionId: unknown, name: unknown): void {
    if (typeof sessionId !== 'string' || typeof name !== 'string' || !name.startsWith('__playwright_utility_world_'))
      return;
    const session = sessions.get(sessionId);
    if (session) session.utilityWorld = name;
  }

  return { receive, registerWorld };
}
