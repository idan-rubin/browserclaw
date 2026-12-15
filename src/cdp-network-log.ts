import type { Browser } from 'playwright-core';

import type { FrameTree } from './cdp-history.js';
import { observe, PageSources, SessionSources, type Observation } from './observation-source.js';
import { RESPONSE_BODY_MAX_BYTES, ResponseBodyDecoder } from './response-body.js';
import type { ActionPopup, NetworkRequest, PageState } from './types.js';
import { truncateUtf16Safe } from './utf16.js';

type SendCdpCommand = (
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

interface ResponseBodyCaptureOptions {
  maxChars?: number;
  matches: (request: { method: string; url: string }) => boolean;
}

interface PendingBodyCapture {
  decoder: ResponseBodyDecoder;
  log: TargetLog;
  matches: ResponseBodyCaptureOptions['matches'];
  reject: (error: Error) => void;
  resolve: (result: { body: string; truncated: boolean }) => void;
  settled: boolean;
  stream?: ResponseBodyStream;
  request?: InFlightRequest;
}

interface ResponseBodyStream {
  captures: Set<PendingBodyCapture>;
  controller: AbortController;
  completedBodyAllowed: boolean;
  completedBeforeStreaming: boolean;
  finished: boolean;
  queued: string[];
  queuedChars: number;
  queuedTruncated: boolean;
  ready: boolean;
  readingCompletedBody: boolean;
  request: InFlightRequest;
  requestId: string;
  sessionId: string;
}

export interface ResponseBodyCapture {
  result: Promise<{ body: string; truncated: boolean }>;
  matchesResponse: (identity: object | undefined) => boolean;
  cancel: () => void;
}

interface InFlightRequest {
  method: string;
  url: string;
  resourceType: string;
  preflight: boolean;
  sessionId: string;
  frameId?: string;
  loaderId?: string;
  startedAt: number;
  servedFromCache?: boolean;
  receivedBytes: number | undefined;
  sawDecodedBytes: boolean;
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
  historyBytes: number;
  inFlightBytes: number;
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
  responseBodyCaptures: Set<PendingBodyCapture>;
  responseBodyStreams: Map<InFlightRequest, ResponseBodyStream>;
  send?: SendCdpCommand;
}

const MAX_IN_FLIGHT = 1000;
const MAX_URL_BYTES = 8192;
const MAX_REQUEST_BYTES = 1024 * 1024;
const OMITTED_URL = '[URL exceeds limit]';

const MAX_POPUPS = 20;
const MAX_QUEUED_BASE64_CHARS = Math.ceil(RESPONSE_BODY_MAX_BYTES / 3) * 4;
// A popup's attach trails its windowOpen by a few milliseconds; anything older is not that popup.
const POPUP_PAIRING_WINDOW_MS = 1000;

function loggedUrl(url: string): string {
  return url.length <= MAX_URL_BYTES && Buffer.byteLength(url) <= MAX_URL_BYTES ? url : OMITTED_URL;
}

function cacheFrame(log: TargetLog, frame: FrameTree['frame']): void {
  if (
    [frame.url, frame.urlFragment, frame.unreachableUrl].some(
      (value) => value !== undefined && loggedUrl(value) !== value,
    )
  ) {
    delete log.committed;
    return;
  }
  log.committed = frame;
}

function requestBytes(request: Pick<NetworkRequest, 'method' | 'url' | 'failureText'>): number {
  return (
    Buffer.byteLength(request.url) + Buffer.byteLength(request.method) + Buffer.byteLength(request.failureText ?? '')
  );
}

function removeInFlight(log: TargetLog, id: string): boolean {
  const request = log.inFlight.get(id);
  if (!request) return false;
  log.inFlightBytes -= requestBytes(request);
  return log.inFlight.delete(id);
}

function trimHistory(log: TargetLog): void {
  const rows = log.state.requests;
  const limit = rows.length > 550 ? 501 : 550;
  while (rows.length > limit || log.historyBytes > MAX_REQUEST_BYTES) {
    const row = rows.shift();
    if (!row) break;
    log.historyBytes -= requestBytes(row);
    const key = log.requestKeys.get(row);
    if (key !== undefined && log.pending.get(key) === row) log.pending.delete(key);
  }
}

const logByState = new WeakMap<PageState, { log: TargetLog; isOpen: (targetId: string) => boolean }>();

function settleBodyCapture(
  capture: PendingBodyCapture,
  result?: { body: string; truncated: boolean },
  error?: Error,
): void {
  if (capture.settled) return;
  capture.settled = true;
  capture.log.responseBodyCaptures.delete(capture);
  capture.stream?.captures.delete(capture);
  if (error) capture.reject(error);
  else if (result) capture.resolve(result);
}

export function streamResponseBodyForState(
  state: PageState,
  opts: ResponseBodyCaptureOptions,
): ResponseBodyCapture | undefined {
  const log = logByState.get(state)?.log;
  if (!log?.send) return undefined;
  let resolve!: (result: { body: string; truncated: boolean }) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<{ body: string; truncated: boolean }>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void result.catch(() => undefined);
  const capture: PendingBodyCapture = {
    decoder: new ResponseBodyDecoder(opts.maxChars),
    log,
    matches: opts.matches,
    reject,
    resolve,
    settled: false,
  };
  log.responseBodyCaptures.add(capture);
  return {
    result,
    matchesResponse: (identity) => identity !== undefined && capture.request === identity,
    cancel: () => {
      settleBodyCapture(capture, undefined, new Error('Response body capture cancelled.'));
      const stream = capture.stream;
      if (stream?.captures.size === 0 && log.responseBodyStreams.get(stream.request) === stream)
        releaseResponseBodyStream(log, stream);
    },
  };
}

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
      if (!changed() && tree?.frame.id === log.targetId) cacheFrame(log, tree.frame);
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
  const entry = logByState.get(state);
  if (entry) {
    entry.log.historyBytes = 0;
    entry.log.pending.clear();
  }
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

function releaseResponseBodyStream(log: TargetLog, stream: ResponseBodyStream): void {
  if (log.responseBodyStreams.get(stream.request) === stream) log.responseBodyStreams.delete(stream.request);
  stream.queued.length = 0;
  stream.queuedChars = 0;
  stream.controller.abort();
}

function failResponseBodyStream(log: TargetLog, stream: ResponseBodyStream, error: Error): void {
  releaseResponseBodyStream(log, stream);
  for (const capture of [...stream.captures]) settleBodyCapture(capture, undefined, error);
}

function readCompletedResponseBody(log: TargetLog, stream: ResponseBodyStream): void {
  if (!stream.finished || !stream.completedBeforeStreaming || stream.readingCompletedBody) return;
  const send = log.send;
  const bytes = stream.request.receivedBytes;
  if (!send || !stream.completedBodyAllowed || !stream.request.sawDecodedBytes || bytes === undefined) {
    failResponseBodyStream(log, stream, new Error('Completed response body has no verifiable decoded size.'));
    return;
  }
  for (const capture of [...stream.captures])
    if (bytes > capture.decoder.maxBytes)
      settleBodyCapture(capture, undefined, new Error('Completed response body exceeds the capture byte limit.'));
  if (stream.captures.size === 0) {
    releaseResponseBodyStream(log, stream);
    return;
  }
  stream.readingCompletedBody = true;
  // A disk hit can have zero transferred bytes, so only use measured decoded bytes.
  void send('Network.getResponseBody', { requestId: stream.requestId }, stream.sessionId, stream.controller.signal)
    .then((reply) => {
      if (log.responseBodyStreams.get(stream.request) !== stream) return;
      if (
        typeof reply.body !== 'string' ||
        typeof reply.base64Encoded !== 'boolean' ||
        Buffer.byteLength(reply.body, reply.base64Encoded ? 'base64' : 'utf8') !== bytes
      ) {
        failResponseBodyStream(log, stream, new Error('Completed response body disagrees with its measured size.'));
        return;
      }
      releaseResponseBodyStream(log, stream);
      for (const capture of [...stream.captures]) {
        if (reply.base64Encoded) {
          capture.decoder.writeBase64(reply.body);
          settleBodyCapture(capture, capture.decoder.finish());
        } else {
          const body = truncateUtf16Safe(reply.body, capture.decoder.maxChars);
          settleBodyCapture(capture, { body, truncated: body.length < reply.body.length });
        }
      }
    })
    .catch((error: unknown) => {
      if (log.responseBodyStreams.get(stream.request) !== stream) return;
      failResponseBodyStream(
        log,
        stream,
        error instanceof Error ? error : new Error('Could not read completed response body.'),
      );
    });
}

function finishResponseBodyStream(log: TargetLog, stream: ResponseBodyStream): void {
  if (!stream.ready) {
    stream.finished = true;
    readCompletedResponseBody(log, stream);
    return;
  }
  releaseResponseBodyStream(log, stream);
  for (const capture of [...stream.captures]) settleBodyCapture(capture, capture.decoder.finish());
}

function writeResponseBodyData(log: TargetLog, stream: ResponseBodyStream, data: unknown): void {
  if (typeof data !== 'string') {
    if (stream.ready)
      failResponseBodyStream(log, stream, new Error('Chromium omitted data from a streamed response body.'));
    return;
  }
  if (stream.ready) {
    for (const capture of stream.captures) capture.decoder.writeBase64(data);
    return;
  }
  const remaining = MAX_QUEUED_BASE64_CHARS - stream.queuedChars;
  if (remaining <= 0) {
    stream.queuedTruncated = true;
    return;
  }
  const accepted = data.slice(0, remaining - (remaining % 4));
  if (accepted.length > 0) {
    stream.queued.push(accepted);
    stream.queuedChars += accepted.length;
  }
  if (accepted.length < data.length) stream.queuedTruncated = true;
}

function startResponseBodyStream(
  log: TargetLog,
  request: InFlightRequest,
  requestId: string,
  responseSessionId: string,
  response: Record<string, unknown> | undefined,
  captures: PendingBodyCapture[],
): void {
  const send = log.send;
  if (!send) {
    for (const capture of captures)
      settleBodyCapture(capture, undefined, new Error('CDP response streaming is unavailable.'));
    return;
  }
  let stream = log.responseBodyStreams.get(request);
  if (!stream) {
    stream = {
      captures: new Set(),
      controller: new AbortController(),
      completedBodyAllowed:
        /^https?:\/\//.test(request.url) &&
        request.servedFromCache !== true &&
        (response?.fromDiskCache === false ||
          (response?.fromDiskCache === true && request.method === 'GET' && response.status === 200)) &&
        response.fromPrefetchCache === false &&
        response.fromServiceWorker === false &&
        response.cacheStorageCacheName === undefined &&
        response.serviceWorkerResponseSource === undefined &&
        response.serviceWorkerRouterInfo === undefined,
      completedBeforeStreaming: false,
      finished: false,
      queued: [],
      queuedChars: 0,
      queuedTruncated: false,
      ready: false,
      readingCompletedBody: false,
      request,
      requestId,
      sessionId: responseSessionId,
    };
    log.responseBodyStreams.set(request, stream);
    const current = stream;
    void send('Network.streamResourceContent', { requestId }, responseSessionId, current.controller.signal)
      .then((reply) => {
        if (log.responseBodyStreams.get(request) !== current) return;
        const bufferedData = reply.bufferedData;
        if (bufferedData !== undefined && typeof bufferedData !== 'string') {
          failResponseBodyStream(log, current, new Error('Chromium returned an invalid streamed response body.'));
          return;
        }
        for (const capture of current.captures)
          if (typeof bufferedData === 'string') capture.decoder.writeBase64(bufferedData);
        current.ready = true;
        for (const data of current.queued) for (const capture of current.captures) capture.decoder.writeBase64(data);
        if (current.queuedTruncated) for (const capture of current.captures) capture.decoder.truncate();
        current.queued.length = 0;
        current.queuedChars = 0;
        if (current.finished) finishResponseBodyStream(log, current);
      })
      .catch((error: unknown) => {
        if (log.responseBodyStreams.get(request) !== current) return;
        if (error instanceof Error && error.message === 'Request with the provided ID has already finished loading') {
          current.completedBeforeStreaming = true;
          readCompletedResponseBody(log, current);
          return;
        }
        failResponseBodyStream(
          log,
          current,
          error instanceof Error ? error : new Error('Could not stream the response body.'),
        );
      });
  }
  for (const capture of captures) {
    log.responseBodyCaptures.delete(capture);
    capture.stream = stream;
    stream.captures.add(capture);
  }
}

function matchResponseBodyCaptures(
  log: TargetLog,
  request: InFlightRequest | undefined,
  requestId: string,
  responseSessionId: string,
  empty: boolean,
  response?: Record<string, unknown>,
): void {
  // Playwright does not emit a page response for Chromium's CORS preflight.
  if (!request || request.url === OMITTED_URL || request.preflight || log.responseBodyCaptures.size === 0) return;
  const captures: PendingBodyCapture[] = [];
  for (const capture of [...log.responseBodyCaptures]) {
    try {
      if (capture.matches(request)) {
        capture.request = request;
        captures.push(capture);
      }
    } catch (error) {
      settleBodyCapture(
        capture,
        undefined,
        error instanceof Error ? error : new Error('Response body matcher failed.'),
      );
    }
  }
  if (empty) {
    for (const capture of captures) settleBodyCapture(capture, { body: '', truncated: false });
  } else if (captures.length > 0) {
    startResponseBodyStream(log, request, requestId, responseSessionId, response, captures);
  }
}

function failResponseBodies(log: TargetLog, error: Error, sessionId?: string): void {
  if (sessionId === undefined || sessionId === log.sessionId)
    for (const capture of [...log.responseBodyCaptures]) settleBodyCapture(capture, undefined, error);
  for (const stream of [...log.responseBodyStreams.values()])
    if (sessionId === undefined || stream.sessionId === sessionId) failResponseBodyStream(log, stream, error);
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
  'Network.requestServedFromCache',
  'Network.dataReceived',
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
export function createCdpNetworkLog(readTree?: ReadFrameTree, send?: SendCdpCommand) {
  const targets = new Map<string, TargetLog>();
  const frameTargets = new Map<string, TargetLog>();
  const sessions = new Map<string, { log: TargetLog; sources: SessionSources; parent?: string; targetId: string }>();
  const isOpen = (targetId: string): boolean => targets.has(targetId);

  const dropInFlight = (log: TargetLog, drop: (request: InFlightRequest) => boolean): void => {
    let dropped = false;
    for (const [id, request] of log.inFlight)
      if (drop(request)) {
        const stream = log.responseBodyStreams.get(request);
        if (stream) failResponseBodyStream(log, stream, new Error('Request ended before its response body completed.'));
        removeInFlight(log, id);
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
    log.popups.push({ seq: ++log.popupSeq, targetId, url: loggedUrl(url) });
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
    failResponseBodies(session.log, new Error('CDP target detached while streaming a response body.'), sessionId);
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
        historyBytes: 0,
        inFlightBytes: 0,
        requestKeys: new WeakMap(),
        inFlight: new Map(),
        frameParents: new Map(),
        lastActivityAt: Date.now(),
        popupSeq: 0,
        popups: [],
        pendingOpens: [],
        dispositions: [],
        responseBodyCaptures: new Set(),
        responseBodyStreams: new Map(),
        send,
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
          cacheFrame(log, {
            id: frameId,
            loaderId,
            url,
            urlFragment: optionalString(frame?.urlFragment),
            unreachableUrl: optionalString(frame?.unreachableUrl),
          });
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
      log.pendingOpens.push({ url: typeof params.url === 'string' ? loggedUrl(params.url) : '', at: Date.now() });
      if (log.pendingOpens.length > MAX_POPUPS) log.pendingOpens.shift();
      return;
    }
    if (method === 'Page.frameRequestedNavigation') {
      if (params.disposition !== 'newTab' && params.disposition !== 'newWindow') return;
      log.dispositions.push({ url: typeof params.url === 'string' ? loggedUrl(params.url) : '', at: Date.now() });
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
      const inFlight = log.inFlight.get(id);
      if (observation && (method === 'Network.responseReceived' || params.redirectResponse !== undefined))
        observation.responseIdentity = inFlight;
      if (method === 'Network.requestServedFromCache') {
        if (inFlight) {
          inFlight.servedFromCache = true;
          const stream = log.responseBodyStreams.get(inFlight);
          if (stream) stream.completedBodyAllowed = false;
        }
        return observation;
      }
      if (method === 'Network.dataReceived') {
        const stream = inFlight === undefined ? undefined : log.responseBodyStreams.get(inFlight);
        if (inFlight) {
          const size = params.dataLength;
          if (
            inFlight.receivedBytes !== undefined &&
            typeof size === 'number' &&
            Number.isSafeInteger(size) &&
            size >= 0 &&
            size <= RESPONSE_BODY_MAX_BYTES - inFlight.receivedBytes
          ) {
            inFlight.receivedBytes += size;
            if (size > 0) inFlight.sawDecodedBytes = true;
          } else inFlight.receivedBytes = undefined;
        }
        if (stream && (params.dataLength !== 0 || typeof params.data === 'string'))
          writeResponseBodyData(log, stream, params.data);
        return observation;
      }
      if (method === 'Network.requestWillBeSent') {
        const request = record(params.request);
        if (params.type === 'Document') matchFirstDocument(log, params.frameId, request?.url);
        if (params.redirectResponse !== undefined) matchResponseBodyCaptures(log, inFlight, id, sessionId, true);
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
          method: request.method.length <= 128 ? request.method : '[method exceeds limit]',
          url: loggedUrl(request.url),
          resourceType: resourceType(params.type),
        };
        const bytes = requestBytes(row);
        log.historyBytes += bytes;
        log.state.requests.push(observe(row, observation?.source));
        log.pending.set(id, row);
        log.requestKeys.set(row, id);
        log.lastActivityAt = Date.now();
        for (const stream of [...log.responseBodyStreams.values()])
          if (stream.requestId === id)
            failResponseBodyStream(log, stream, new Error('Request changed before its response body completed.'));
        removeInFlight(log, id);
        log.inFlightBytes += bytes;
        log.inFlight.set(
          id,
          observe(
            {
              method: row.method,
              url: row.url,
              resourceType: row.resourceType,
              preflight: params.type === 'Preflight' || record(params.initiator)?.type === 'preflight',
              sessionId,
              frameId: optionalString(params.frameId),
              loaderId: optionalString(params.loaderId),
              startedAt: Date.now(),
              receivedBytes: 0,
              sawDecodedBytes: false,
            },
            observation?.source,
          ),
        );
        while (log.inFlight.size > MAX_IN_FLIGHT || log.inFlightBytes > MAX_REQUEST_BYTES) {
          const oldest = log.inFlight.keys().next().value;
          if (oldest === undefined) break;
          const request = log.inFlight.get(oldest);
          const stream = request === undefined ? undefined : log.responseBodyStreams.get(request);
          if (stream)
            failResponseBodyStream(
              log,
              stream,
              new Error('Request tracking limit reached while streaming a response body.'),
            );
          removeInFlight(log, oldest);
        }
        trimHistory(log);
      } else if (method === 'Network.responseReceived') {
        const response = record(params.response);
        const status = response?.status;
        const empty = inFlight?.method === 'HEAD' || status === 204 || status === 205 || status === 304;
        matchResponseBodyCaptures(log, inFlight, id, sessionId, empty, response);
        setResponse(previous, params.response);
      } else {
        const stream = inFlight === undefined ? undefined : log.responseBodyStreams.get(inFlight);
        if (stream) {
          if (method === 'Network.loadingFinished') finishResponseBodyStream(log, stream);
          else {
            const detail = typeof params.errorText === 'string' ? `: ${params.errorText}` : '';
            failResponseBodyStream(log, stream, new Error(`Response body stream failed${detail}`));
          }
        }
        // A 204 navigation completes successfully even when Chromium reports its load as aborted.
        if (method === 'Network.loadingFailed' && previous && previous.status !== 204) {
          const failure =
            typeof params.errorText === 'string' && params.errorText !== '' ? params.errorText : params.blockedReason;
          previous.failureText =
            typeof failure === 'string' && failure !== ''
              ? Buffer.from(truncateUtf16Safe(failure, 2048)).toString()
              : undefined;
          log.historyBytes += Buffer.byteLength(previous.failureText ?? '');
          trimHistory(log);
          previous.ok = false;
        }
        log.pending.delete(id);
        if (removeInFlight(log, id)) log.lastActivityAt = Date.now();
      }
      return observation;
    },
    bind(targetId: string, state: PageState): void {
      const log = targets.get(targetId);
      if (!log || log.state === state) return;
      state.requests = log.state.requests;
      state.nextRequestId = log.state.nextRequestId;
      log.state = state;
      logByState.set(state, { log, isOpen });
    },
    hasPage: isOpen,
    clear(): void {
      for (const log of targets.values()) {
        log.revision++;
        delete log.committed;
        failResponseBodies(log, new Error('CDP transport closed while streaming a response body.'));
        log.pending.clear();
        log.inFlight.clear();
        log.inFlightBytes = 0;
      }
      sessions.clear();
      targets.clear();
      frameTargets.clear();
    },
  };
}

export const cdpNetworkLogs = new WeakMap<Browser, ReturnType<typeof createCdpNetworkLog>>();
