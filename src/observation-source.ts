import { AsyncLocalStorage } from 'node:async_hooks';

import type { DownloadProgress } from './download-budget.js';

type Source = readonly string[] | undefined;
type ActiveRequests = ReadonlyMap<string, { sessionId: string }>;
type Fields = Record<string, unknown>;
interface FrameSource {
  owner: symbol;
  parentId?: string;
  loaderId?: string;
  source: Source;
}

export interface Observation {
  download?: DownloadProgress;
  kind: 'download' | 'console' | 'error' | 'dialog' | 'request' | 'response';
  source: Source;
  responseSource?: Source;
  responseIdentity?: object;
}

const context = new AsyncLocalStorage<Observation>();
const sources = new WeakMap<object, Source>();

export function dispatchObservation<T>(source: Observation | undefined, dispatch: () => T): T {
  return source ? context.run(source, dispatch) : dispatch();
}

export function currentSource(kind: Observation['kind']): Source {
  const event = context.getStore();
  return event?.kind === kind ? event.source : kind === 'response' ? event?.responseSource : undefined;
}

export function currentDownloadProgress(): DownloadProgress | undefined {
  return context.getStore()?.download;
}

export function currentResponseIdentity(): object | undefined {
  return context.getStore()?.responseIdentity;
}

export function observe<T extends object>(row: T, source: Source): T {
  sources.set(row, source);
  return row;
}

export function sourceOf(row: object): Source {
  return sources.get(row);
}

function field(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function fields(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null ? (value as Fields) : undefined;
}

function origin(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined;
}

function add(source: Source, url: string | undefined): Source {
  return source && url !== undefined && !source.includes(url) ? [...source, url] : source;
}

function remember<T>(map: Map<string, T>, key: string, source: T) {
  map.delete(key);
  map.set(key, source);
  if (map.size > 500) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
}

// Adapted from OpenClaw's createCdpObservationSources.
export class PageSources {
  readonly frames = new Map<string, FrameSource>();
  readonly loaders = new Map<string, Source>();
  readonly requests = new Map<string, Source>();
  source: Source;

  constructor(
    public main: string,
    info: Fields,
    opener?: PageSources,
  ) {
    const url = origin(info.url);
    this.source =
      url !== undefined
        ? [url]
        : field(info.openerId) !== undefined
          ? opener?.frames.get(field(info.openerFrameId) ?? '')?.source
          : info.url === 'about:blank'
            ? ['about:blank']
            : undefined;
  }

  remove(id: string) {
    if (id === this.main) this.source = undefined;
    this.frames.delete(id);
    for (const [child, frame] of this.frames) if (frame.parentId === id) this.remove(child);
  }
}

export class SessionSources {
  private readonly owner = Symbol();
  private readonly root: boolean;
  private readonly contexts = new Map<number, { frameId?: string; origin?: string; source: Source }>();
  private readonly preflights = new Map<string, string[]>();
  private readonly workerSource: Source;

  constructor(
    private readonly page: PageSources,
    private readonly worker = false,
    parent?: SessionSources,
    parentFrame?: unknown,
  ) {
    this.root = parent === undefined;
    this.workerSource =
      parent?.worker === true ? parent.workerSource : page.frames.get(field(parentFrame) ?? '')?.source;
  }

  private documents(): Source {
    if (this.worker) return this.workerSource;
    const origins = new Set<string>();
    for (const frame of this.page.frames.values()) {
      if (frame.owner !== this.owner) continue;
      if (!frame.source) return undefined;
      for (const url of frame.source) origins.add(url);
    }
    return origins.size > 0 ? [...origins] : undefined;
  }

  private frame(frame?: Fields) {
    const id = field(frame?.id);
    if (id === undefined || !frame) return;
    const page = this.page;
    const parentId = field(frame.parentId);
    const loaderId = field(frame.loaderId);
    const url = origin(frame.securityOrigin) ?? origin(frame.url);
    const previous = page.frames.get(id);
    const main = this.root && parentId === undefined;
    if (main) page.main = id;
    let source: Source;
    if (loaderId !== undefined && page.loaders.has(loaderId)) source = add(page.loaders.get(loaderId), url);
    else if (main) {
      if (url !== undefined) source = [url];
      else if (!previous) source = page.source;
      else if (loaderId !== undefined && previous.loaderId === loaderId) source = previous.source;
    } else if (url !== undefined) source = add(page.source, url);
    else source = parentId !== undefined ? page.frames.get(parentId)?.source : this.workerSource;
    if (main) page.source = source;
    page.frames.set(id, { owner: this.owner, parentId, loaderId, source });
    if (loaderId !== undefined) remember(page.loaders, loaderId, source);
  }

  tree(value: unknown) {
    const tree = fields(value);
    if (!tree) return;
    this.frame(fields(tree.frame));
    if (Array.isArray(tree.childFrames)) for (const child of tree.childFrames) this.tree(child);
  }

  private request(id: string, session: string, active: ActiveRequests) {
    const key = session + ':' + id;
    if (this.page.requests.has(key)) return this.page.requests.get(key);
    const row = active.get(id);
    return row?.sessionId === session ? sourceOf(row) : undefined;
  }

  receive(method: string, params: Fields, session: string, active: ActiveRequests): Observation | undefined {
    const page = this.page;
    switch (method) {
      case 'Page.frameNavigated':
        this.frame(fields(params.frame));
        if (params.type === 'BackForwardCacheRestore') {
          const id = field(fields(params.frame)?.id);
          const frame = id === undefined ? undefined : page.frames.get(id);
          if (frame?.owner === this.owner)
            for (const ctx of this.contexts.values())
              if (ctx.frameId === id) ctx.source = add(frame.source, ctx.origin);
        }
        break;
      case 'Page.frameDetached':
        // A swap from the old renderer can arrive after the new renderer commits.
        if (
          typeof params.frameId === 'string' &&
          (params.reason !== 'swap' || page.frames.get(params.frameId)?.owner === this.owner)
        )
          page.remove(params.frameId);
        break;
      case 'Runtime.executionContextCreated': {
        const ctx = fields(params.context);
        if (typeof ctx?.id !== 'number') break;
        const id = field(fields(ctx.auxData)?.frameId);
        const source = this.worker
          ? this.workerSource
          : id === page.main
            ? page.source
            : id !== undefined
              ? page.frames.get(id)?.source
              : undefined;
        const site = origin(ctx.origin);
        this.contexts.set(ctx.id, { frameId: id, origin: site, source: add(source, site) });
        break;
      }
      case 'Runtime.executionContextDestroyed':
        if (typeof params.executionContextId === 'number') this.contexts.delete(params.executionContextId);
        break;
      case 'Runtime.executionContextsCleared':
        this.contexts.clear();
        break;
      case 'Runtime.consoleAPICalled':
      case 'Runtime.exceptionThrown': {
        const error = method === 'Runtime.exceptionThrown';
        const id = error ? fields(params.exceptionDetails)?.executionContextId : params.executionContextId;
        return {
          kind: error ? 'error' : 'console',
          source: typeof id === 'number' ? this.contexts.get(id)?.source : undefined,
        };
      }
      case 'Page.javascriptDialogOpening':
        return {
          kind: 'dialog',
          source: add(page.frames.get(field(params.frameId) ?? '')?.source, origin(params.url)),
        };
      case 'Network.requestWillBeSent': {
        const loader = field(params.loaderId);
        const requestId = field(params.requestId);
        const previous = requestId !== undefined ? this.request(requestId, session, active) : undefined;
        let source: Source;
        if (params.type === 'Document') {
          const url = origin(fields(params.request)?.url);
          if (params.redirectResponse !== undefined) source = add(previous, url);
          else if (url !== undefined) source = params.frameId === page.main ? [url] : add(page.source, url);
          if (loader !== undefined) remember(page.loaders, loader, source);
        } else if (this.worker) source = this.workerSource;
        else if (loader !== undefined) {
          source = page.loaders.get(loader);
          if (source === undefined && !page.loaders.has(loader)) {
            const frame = page.frames.get(field(params.frameId) ?? '');
            if (frame?.loaderId === loader && frame.owner === this.owner) source = frame.source;
          }
        } else {
          const initiator = fields(params.initiator);
          if (initiator?.type === 'preflight') {
            const id = field(initiator.requestId);
            if (id !== undefined) {
              const trigger = session + ':' + id;
              source = this.request(id, session, active);
              if (source === undefined && !page.requests.has(trigger)) {
                // Chrome can announce OPTIONS before the initiating request.
                const pending = this.preflights.get(id) ?? [];
                remember(this.preflights, id, pending);
                source = pending;
              }
            }
          } else {
            const frame = page.frames.get(field(params.frameId) ?? '');
            if (frame?.owner === this.owner) source = frame.source;
          }
        }
        if (requestId !== undefined) {
          const key = session + ':' + requestId;
          if (previous !== undefined || page.requests.has(key) || params.redirectResponse !== undefined)
            source = previous && source ? [...new Set([...previous, ...source])] : undefined;
          remember(page.requests, key, source);
          const pending = this.preflights.get(requestId);
          if (pending) {
            this.preflights.delete(requestId);
            if (source) pending.push(...source);
          }
        }
        return {
          kind: 'request',
          source,
          responseSource: params.redirectResponse !== undefined ? previous : undefined,
        };
      }
      case 'Network.responseReceived':
      case 'Log.entryAdded': {
        const log = method === 'Log.entryAdded';
        const id = field(log ? fields(params.entry)?.networkRequestId : params.requestId);
        return {
          kind: log ? 'console' : 'response',
          source: id !== undefined ? this.request(id, session, active) : log ? this.documents() : undefined,
        };
      }
    }
    return undefined;
  }
}
