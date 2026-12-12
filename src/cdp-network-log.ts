import type { Browser } from 'playwright-core';

import type { FrameTree } from './cdp-history.js';
import { observe, PageSources, SessionSources, type Observation } from './observation-source.js';
import type { ActionPopup, NetworkRequest, PageState } from './types.js';
import { truncateUtf16Safe } from './utf16.js';

interface InFlightRequest {
  method: string;
  url: string;
  resourceType: string;
  sessionId: string;
  frameId?: string;
  loaderId?: string;
  startedAt: number;
}

interface PopupRecord extends ActionPopup {
  seq: number;
}

interface PendingPopup {
  at: number;
  url: string;
}

export type ReadFrameTree = (session: string, receive: (tree: FrameTree | undefined) => void) => () => void;

interface TargetLog {
  readTree?: ReadFrameTree;
  committed?: FrameTree['frame'];
  revision: number;
  sources: PageSources;
  targetId: string;
  sessionId: string;
  state: Pick<PageState, 'requests' | 'nextRequestId'>;
  pending: Map<string, NetworkRequest>;
  requestKeys: WeakMap<NetworkRequest, string>;
  inFlight: Map<string, InFlightRequest>;
  frameParents: Map<string, string | undefined>;
  history?: (method: string, params: Record<string, unknown>) => void;
  lastActivityAt: number;
  popupSeq: number;
  popups: PopupRecord[];
  pendingOpens: PendingPopup[];
  dispositions: PendingPopup[];
  possibleOpeners?: { targetId: string; intent: PendingPopup }[];
}

const MAX_IN_FLIGHT = 1000;
const MAX_POPUPS = 20;
// A popup's attach trails its windowOpen by a few milliseconds; anything older is not that popup.
const POPUP_PAIRING_WINDOW_MS = 1000;

const pendingByState = new WeakMap<PageState, Map<string, NetworkRequest>>();
const logByState = new WeakMap<PageState, { log: TargetLog; isOpen: (targetId: string) => boolean }>();

export function documentReader(state: PageState | undefined):
  | {
      committed: FrameTree['frame'] | undefined;
      changed: () => boolean;
      current: (signal: AbortSignal) => Promise<FrameTree['frame'] | undefined>;
    }
  | undefined {
  const log = state && logByState.get(state)?.log;
  const read = log?.readTree;
  if (!log || !read) return undefined;
  const revision = log.revision;
  const changed = () => log.revision !== revision || log.state !== state;
  const current = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    let cancel: (() => void) | undefined;
    try {
      const tree = await new Promise<FrameTree | undefined>((resolve) => {
        cancel = read(log.sessionId, resolve);
        signal.addEventListener('abort', cancel, { once: true });
      });
      if (!changed() && tree?.frame.id === log.targetId) log.committed = tree.frame;
      return tree?.frame;
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
      signal.throwIfAborted();
    }
  };
  return { committed: log.committed, changed, current };
}

// Playwright waits for a main-frame commit even when Chromium traverses only a child frame.
export function watchFrameHistory(state: PageState) {
  const log = logByState.get(state)?.log;
  if (!log) return undefined;
  const controller = new AbortController();
  let child: { id: string; loaderId?: string } | undefined;
  const observe = (method: string, params: Record<string, unknown>): void => {
    if (method === 'Page.frameStartedNavigating') {
      const id = optionalString(params.frameId);
      if (id === log.targetId) {
        delete log.history;
        return;
      }
      const type = params.navigationType;
      if (id === undefined) return;
      if (type === 'historySameDocument') child = { id };
      else if (type === 'historyDifferentDocument' && typeof params.loaderId === 'string')
        child = { id, loaderId: params.loaderId };
      else if (child?.id === id) child = undefined;
      return;
    }
    if (!child || params.frameId !== child.id) return;
    if (
      child.loaderId === undefined
        ? method === 'Page.navigatedWithinDocument'
        : method === 'Page.lifecycleEvent' && params.name === 'load' && params.loaderId === child.loaderId
    )
      controller.abort();
  };
  log.history = observe;
  return {
    signal: controller.signal,
    stop() {
      if (log.history === observe) delete log.history;
    },
  };
}

export function clearNetworkRequests(state: PageState): void {
  state.requests = [];
  pendingByState.get(state)?.clear();
}

/** In-flight requests of the page, its iframes and workers, or undefined when no CDP tap observes it. */
export function networkActivityForState(state: PageState): { inflight: number; lastActivityAt: number } | undefined {
  const entry = logByState.get(state);
  if (!entry) return undefined;
  return { inflight: entry.log.inFlight.size, lastActivityAt: entry.log.lastActivityAt };
}

/** Requests of the current documents still in flight, oldest first. */
export function pendingRequestsForState(
  state: PageState,
): readonly { method: string; url: string; resourceType: string; startedAt: number }[] {
  const entry = logByState.get(state);
  if (!entry) return [];
  return [...entry.log.inFlight.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/** Where a page's popup record stands, so an action can read only what it opened. */
export interface PopupMark {
  seq: number;
  at: number;
}

export function popupMarkForState(state: PageState): PopupMark {
  return { seq: logByState.get(state)?.log.popupSeq ?? 0, at: Date.now() };
}

/** Popups recorded after `mark` whose tabs are still open. */
export function popupsForState(state: PageState, mark: PopupMark): ActionPopup[] {
  const entry = logByState.get(state);
  if (!entry) return [];
  return entry.log.popups
    .filter((popup) => popup.seq > mark.seq && entry.isOpen(popup.targetId))
    .map(({ targetId, url }) => ({ targetId, url }));
}

/** True while a window the page asked to open since `mark` has not attached yet. */
export function hasUnpairedPopupSince(state: PageState, mark: PopupMark): boolean {
  const entry = logByState.get(state);
  return (
    entry !== undefined &&
    [entry.log.pendingOpens, entry.log.dispositions].some((queue) => queue.some((open) => open.at >= mark.at))
  );
}

/** Forget windows the page asked to open since `mark` that never attached, such as blocked popups. */
export function discardUnpairedPopupsSince(state: PageState, mark: PopupMark): void {
  const log = logByState.get(state)?.log;
  if (!log) return;
  for (const queue of [log.pendingOpens, log.dispositions])
    for (let index = queue.length - 1; index >= 0; index--) if (queue[index].at >= mark.at) queue.splice(index, 1);
}

function resourceType(value: unknown): string {
  switch (value) {
    case 'Document':
    case 'Stylesheet':
    case 'Image':
    case 'Media':
    case 'Font':
    case 'Script':
    case 'TextTrack':
    case 'XHR':
    case 'Fetch':
    case 'EventSource':
    case 'WebSocket':
    case 'Manifest':
    case 'Ping':
      return (value as string).toLowerCase();
    case 'CSPViolationReport':
      return 'cspreport';
    default:
      return 'other';
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function setResponse(request: NetworkRequest | undefined, response: unknown): void {
  const status = record(response)?.status;
  if (request && typeof status === 'number') {
    request.status = status;
    request.ok = status === 0 || (status >= 200 && status < 300);
  }
}

const OBSERVED_METHODS = new Set([
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFailed',
  'Network.loadingFinished',
  'Page.frameStartedNavigating',
  'Page.navigatedWithinDocument',
  'Page.lifecycleEvent',
  'Page.frameAttached',
  'Page.frameNavigated',
  'Page.frameDetached',
  'Page.windowOpen',
  'Page.frameRequestedNavigation',
]);

/** Observe Chromium's existing Playwright sessions without creating remote request handles. */
export function createCdpNetworkLog(readTree?: ReadFrameTree) {
  const targets = new Map<string, TargetLog>();
  const frameTargets = new Map<string, TargetLog>();
  const sessions = new Map<string, { log: TargetLog; sources: SessionSources; parent?: string; targetId: string }>();
  const isOpen = (targetId: string): boolean => targets.has(targetId);

  const dropInFlight = (log: TargetLog, drop: (request: InFlightRequest) => boolean): void => {
    let dropped = false;
    for (const [id, request] of log.inFlight)
      if (drop(request)) {
        log.inFlight.delete(id);
        dropped = true;
      }
    if (dropped) log.lastActivityAt = Date.now();
  };

  const isDescendant = (log: TargetLog, frameId: string | undefined, ancestorId: string): boolean => {
    let current = frameId === undefined ? undefined : log.frameParents.get(frameId);
    for (let depth = 0; current !== undefined && depth < 64; depth++) {
      if (current === ancestorId) return true;
      current = log.frameParents.get(current);
    }
    return false;
  };

  const recordPopup = (log: TargetLog, targetId: string, url: string): void => {
    log.popups.push({ seq: ++log.popupSeq, targetId, url });
    if (log.popups.length > MAX_POPUPS) log.popups.splice(0, log.popups.length - MAX_POPUPS);
  };

  const takeRecent = <T extends { at: number; url: string }>(queue: T[], url: string | undefined): T | undefined => {
    const cutoff = Date.now() - POPUP_PAIRING_WINDOW_MS;
    while (queue.length > 0 && queue[0].at < cutoff) queue.shift();
    const index = url !== undefined && url !== 'about:blank' ? queue.findIndex((entry) => entry.url === url) : -1;
    return index > 0 ? queue.splice(index, 1)[0] : queue.shift();
  };

  function matchFirstDocument(log: TargetLog, frameId: unknown, url: unknown): void {
    if (!log.possibleOpeners || frameId !== log.targetId || typeof url !== 'string' || !url || url === 'about:blank')
      return;
    const candidates = log.possibleOpeners.filter(
      ({ targetId, intent }) =>
        targets.get(targetId)?.dispositions.includes(intent) === true &&
        intent.at >= Date.now() - POPUP_PAIRING_WINDOW_MS &&
        intent.url.split('#', 1)[0] === url.split('#', 1)[0],
    );
    delete log.possibleOpeners;
    if (candidates.length !== 1) return;
    const { targetId, intent } = candidates[0];
    const owner = targets.get(targetId);
    if (!owner) return;
    owner.dispositions.splice(owner.dispositions.indexOf(intent), 1);
    recordPopup(owner, log.targetId, intent.url);
  }

  function detach(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    dropInFlight(session.log, (request) => request.sessionId === sessionId);
    if (session.log.sessionId === sessionId) {
      session.log.revision++;
      delete session.log.committed;
      targets.delete(session.log.targetId);
    } else if (frameTargets.get(session.targetId) === session.log) frameTargets.delete(session.targetId);
    for (const [id, child] of sessions) {
      if (child.parent === sessionId) detach(id);
    }
  }

  function attached(params: Record<string, unknown>, sessionId: unknown): void {
    const id = params.sessionId;
    const info = record(params.targetInfo);
    const targetId = info?.targetId;
    if (typeof id !== 'string' || !id || typeof targetId !== 'string' || !targetId) return;
    if (info.type === 'page' && !targets.has(targetId)) {
      const openerId = optionalString(info.openerId);
      const opener = openerId === undefined ? undefined : (targets.get(openerId) ?? frameTargets.get(openerId));
      const log: TargetLog = {
        readTree,
        revision: 0,
        sources: new PageSources(targetId, info, opener?.sources),
        targetId,
        sessionId: id,
        state: { requests: [], nextRequestId: 0 },
        pending: new Map(),
        requestKeys: new WeakMap(),
        inFlight: new Map(),
        frameParents: new Map(),
        lastActivityAt: Date.now(),
        popupSeq: 0,
        popups: [],
        pendingOpens: [],
        dispositions: [],
      };
      targets.set(targetId, log);
      sessions.set(id, { log, targetId, sources: new SessionSources(log.sources) });
      const url = optionalString(info.url);
      if (opener) {
        const open = takeRecent(opener.pendingOpens, url);
        recordPopup(opener, targetId, open?.url ?? url ?? '');
      } else if (openerId === undefined && params.waitingForDebugger === true && info.url === '') {
        const cutoff = Date.now() - POPUP_PAIRING_WINDOW_MS;
        log.possibleOpeners = [...targets.values()].flatMap((owner) =>
          owner.dispositions
            .filter((intent) => intent.at >= cutoff)
            .map((intent) => ({ targetId: owner.targetId, intent })),
        );
      }
    } else if ((info.type === 'iframe' || info.type === 'worker') && typeof sessionId === 'string') {
      const parent = sessions.get(sessionId);
      if (parent) {
        sessions.set(id, {
          log: parent.log,
          sources: new SessionSources(parent.log.sources, info.type === 'worker', parent.sources, info.parentFrameId),
          parent: sessionId,
          targetId,
        });
        if (info.type === 'iframe') frameTargets.set(targetId, parent.log);
      }
    }
  }

  function page(method: string, params: Record<string, unknown>, sessionId: string, log: TargetLog): void {
    log.history?.(method, params);
    if (sessionId === log.sessionId && params.frameId === log.targetId) {
      if (method === 'Page.navigatedWithinDocument' || method === 'Page.frameDetached') {
        log.revision++;
        delete log.committed;
      } else if (method === 'Page.frameStartedNavigating') delete log.committed;
    }
    if (method === 'Page.frameAttached') {
      const frameId = optionalString(params.frameId);
      if (frameId !== undefined) log.frameParents.set(frameId, optionalString(params.parentFrameId));
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = record(params.frame);
      const frameId = optionalString(frame?.id);
      if (frameId === undefined) return;
      matchFirstDocument(log, frameId, frame?.url);
      const parentId = optionalString(frame?.parentId);
      const loaderId = optionalString(frame?.loaderId);
      if (sessionId === log.sessionId && parentId === undefined) {
        log.revision++;
        const url = optionalString(frame?.url);
        if (frameId === log.targetId && loaderId !== undefined && url !== undefined)
          log.committed = {
            id: frameId,
            loaderId,
            url,
            urlFragment: optionalString(frame?.urlFragment),
            unreachableUrl: optionalString(frame?.unreachableUrl),
          };
        else delete log.committed;
      }
      log.frameParents.set(frameId, parentId);
      // Chrome never reports completion for requests of a replaced document or of its same-process frames.
      dropInFlight(log, (request) => {
        if (request.frameId === frameId) return request.loaderId !== loaderId;
        if (parentId === undefined) return request.sessionId === sessionId;
        return isDescendant(log, request.frameId, frameId);
      });
      return;
    }
    if (method === 'Page.frameDetached') {
      const frameId = optionalString(params.frameId);
      if (frameId === undefined) return;
      dropInFlight(log, (request) => request.frameId === frameId || isDescendant(log, request.frameId, frameId));
      if (params.reason !== 'swap') log.frameParents.delete(frameId);
      return;
    }
    // Only Playwright's own sessions are mapped, so a second session on the same tab does not double-count.
    if (method === 'Page.windowOpen') {
      log.pendingOpens.push({ url: typeof params.url === 'string' ? params.url : '', at: Date.now() });
      if (log.pendingOpens.length > MAX_POPUPS) log.pendingOpens.shift();
      return;
    }
    if (method === 'Page.frameRequestedNavigation') {
      if (params.disposition !== 'newTab' && params.disposition !== 'newWindow') return;
      log.dispositions.push({ url: typeof params.url === 'string' ? params.url : '', at: Date.now() });
      if (log.dispositions.length > MAX_POPUPS) log.dispositions.shift();
    }
  }

  return {
    receive(message: Record<string, unknown>): Observation | undefined {
      const { method, sessionId } = message;
      const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (typeof method !== 'string') {
        if (session) session.sources.tree(record(message.result)?.frameTree);
        return;
      }
      const params = record(message.params);
      if (!params) return;
      if (method === 'Target.attachedToTarget') {
        attached(params, sessionId);
        return;
      }
      if (method === 'Target.detachedFromTarget') {
        if (typeof params.sessionId === 'string') detach(params.sessionId);
        return;
      }
      if (!session || typeof sessionId !== 'string') return;
      const observation = session.sources.receive(method, params, sessionId, session.log.inFlight);
      if (!OBSERVED_METHODS.has(method)) return observation;
      const log = session.log;
      if (method.startsWith('Page.')) {
        page(method, params, sessionId, log);
        return;
      }
      const id = params.requestId;
      if (typeof id !== 'string' || !id) return;
      const previous = log.pending.get(id);
      if (method === 'Network.requestWillBeSent') {
        const request = record(params.request);
        if (params.type === 'Document') matchFirstDocument(log, params.frameId, request?.url);
        if (
          typeof request?.url !== 'string' ||
          !request.url ||
          request.url.startsWith('data:') ||
          typeof request.method !== 'string' ||
          !request.method
        )
          return;
        setResponse(previous, params.redirectResponse);
        const row: NetworkRequest = {
          id: 'r' + String(++log.state.nextRequestId),
          timestamp: new Date().toISOString(),
          method: request.method,
          url: request.url,
          resourceType: resourceType(params.type),
        };
        log.state.requests.push(observe(row, observation?.source));
        log.pending.set(id, row);
        log.requestKeys.set(row, id);
        log.lastActivityAt = Date.now();
        log.inFlight.delete(id);
        log.inFlight.set(
          id,
          observe(
            {
              method: row.method,
              url: row.url,
              resourceType: row.resourceType,
              sessionId,
              frameId: optionalString(params.frameId),
              loaderId: optionalString(params.loaderId),
              startedAt: Date.now(),
            },
            observation?.source,
          ),
        );
        if (log.inFlight.size > MAX_IN_FLIGHT) {
          const oldest = log.inFlight.keys().next().value;
          if (oldest !== undefined) log.inFlight.delete(oldest);
        }
        if (log.state.requests.length > 550) {
          for (const evicted of log.state.requests.splice(0, 50)) {
            const key = log.requestKeys.get(evicted);
            if (key !== undefined && log.pending.get(key) === evicted) log.pending.delete(key);
          }
        }
      } else if (method === 'Network.responseReceived') {
        setResponse(previous, params.response);
      } else {
        // A 204 navigation completes successfully even when Chromium reports its load as aborted.
        if (method === 'Network.loadingFailed' && previous && previous.status !== 204) {
          const failure =
            typeof params.errorText === 'string' && params.errorText !== '' ? params.errorText : params.blockedReason;
          previous.failureText =
            typeof failure === 'string' && failure !== '' ? truncateUtf16Safe(failure, 2048) : undefined;
          previous.ok = false;
        }
        log.pending.delete(id);
        if (log.inFlight.delete(id)) log.lastActivityAt = Date.now();
      }
      return observation;
    },
    bind(targetId: string, state: PageState): void {
      const log = targets.get(targetId);
      if (!log || log.state === state) return;
      state.requests = log.state.requests;
      state.nextRequestId = log.state.nextRequestId;
      log.state = state;
      pendingByState.set(state, log.pending);
      logByState.set(state, { log, isOpen });
    },
    hasPage: isOpen,
    clear(): void {
      for (const log of targets.values()) {
        log.revision++;
        delete log.committed;
        log.pending.clear();
        log.inFlight.clear();
      }
      sessions.clear();
      targets.clear();
      frameTargets.clear();
    },
  };
}

export const cdpNetworkLogs = new WeakMap<Browser, ReturnType<typeof createCdpNetworkLog>>();
