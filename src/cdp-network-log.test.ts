import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import {
  clearNetworkRequests,
  createCdpNetworkLog,
  discardUnpairedPopupsSince,
  hasUnpairedPopupSince,
  networkActivityForState,
  pendingRequestsForState,
  popupMarkForState,
  popupsForState,
  streamResponseBodyForState,
  watchFrameHistory,
} from './cdp-network-log.js';
import { ensurePageState } from './page-utils.js';

function fixture(
  send?: (
    method: string,
    params: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>,
) {
  const log = createCdpNetworkLog(undefined, send);
  const state = ensurePageState(new EventEmitter() as unknown as Page);
  const attach = (sessionId: string, type: string, targetId: string, parent?: string) => {
    log.receive({
      method: 'Target.attachedToTarget',
      sessionId: parent,
      params: { sessionId, targetInfo: { type, targetId } },
    });
  };
  const request = (sessionId: string, requestId: string, url: string, redirectResponse?: { status: number }) => {
    return log.receive({
      method: 'Network.requestWillBeSent',
      sessionId,
      params: { requestId, request: { method: 'GET', url }, type: 'XHR', redirectResponse },
    });
  };
  const event = (method: string, sessionId: string, requestId: string, detail: Record<string, unknown>) => {
    return log.receive({ method, sessionId, params: { requestId, ...detail } });
  };
  attach('main', 'page', 'tab');
  return { log, state, attach, request, event };
}

describe('network metadata from the existing CDP transport', () => {
  it('binds a streamed body to its exact response when requests share a URL', async () => {
    const send = vi.fn(() => Promise.resolve({ bufferedData: Buffer.from('first').toString('base64') }));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: ({ url }) => url.endsWith('/same') });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'first', 'https://example.test/same');
    request('main', 'second', 'https://example.test/same');
    const first = event('Network.responseReceived', 'main', 'first', { response: { status: 200 } });
    const second = event('Network.responseReceived', 'main', 'second', { response: { status: 200 } });
    expect(capture.matchesResponse(first?.responseIdentity)).toBe(true);
    expect(capture.matchesResponse(second?.responseIdentity)).toBe(false);
    expect(capture.matchesResponse(undefined)).toBe(false);
    event('Network.loadingFinished', 'main', 'first', {});
    await expect(capture.result).resolves.toEqual({ body: 'first', truncated: false });
  });

  it('does not reuse redirect-hop identity for the final response', async () => {
    const send = vi.fn(() => Promise.resolve({ bufferedData: '' }));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: ({ url }) => url.endsWith('/redirect') });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'hop', 'https://example.test/redirect');
    const redirect = request('main', 'hop', 'https://example.test/final', { status: 302 });
    const final = event('Network.responseReceived', 'main', 'hop', { response: { status: 200 } });
    expect(capture.matchesResponse(redirect?.responseIdentity)).toBe(true);
    expect(capture.matchesResponse(final?.responseIdentity)).toBe(false);
    await expect(capture.result).resolves.toEqual({ body: '', truncated: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('streams buffered and future response bytes without a bulk body command', async () => {
    const bytes = Buffer.from('A🙂B');
    const send = vi.fn(() => Promise.resolve({ bufferedData: bytes.subarray(0, 2).toString('base64') }));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, {
      maxChars: 10,
      matches: ({ url }) => url === 'https://example.test/data',
    });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'body', 'https://example.test/data');
    event('Network.responseReceived', 'main', 'body', { response: { status: 200 } });
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith(
        'Network.streamResourceContent',
        { requestId: 'body' },
        'main',
        expect.any(AbortSignal),
      );
    });
    event('Network.dataReceived', 'main', 'body', { data: bytes.subarray(2).toString('base64') });
    event('Network.loadingFinished', 'main', 'body', {});
    await expect(capture.result).resolves.toEqual({ body: 'A🙂B', truncated: false });
    expect(send).not.toHaveBeenCalledWith('Network.getResponseBody', expect.anything(), expect.anything());
  });

  it.each([
    ['main', 'child', 'main'],
    ['child', 'main', 'child'],
    ['main', 'main', 'child'],
  ])(
    'streams a request from %s with its response on %s and completion on %s',
    async (requestSession, responseSession, completionSession) => {
      const send = vi.fn(() => Promise.resolve({ bufferedData: Buffer.from('prefix-').toString('base64') }));
      const { log, state, attach, request, event } = fixture(send);
      attach('child', 'iframe', 'inner', 'main');
      attach('other', 'page', 'other-tab');
      log.bind('tab', state);
      const capture = streamResponseBodyForState(state, { matches: ({ url }) => url.endsWith('/moved') });
      if (!capture) throw new Error('Response body capture was not registered.');
      request(requestSession, 'moved', 'https://example.test/moved');
      const response = event('Network.responseReceived', responseSession, 'moved', { response: { status: 200 } });
      expect(capture.matchesResponse(response?.responseIdentity)).toBe(true);
      expect(send).toHaveBeenCalledWith(
        'Network.streamResourceContent',
        { requestId: 'moved' },
        responseSession,
        expect.any(AbortSignal),
      );
      request('other', 'moved', 'https://example.test/moved');
      event('Network.responseReceived', 'other', 'moved', { response: { status: 200 } });
      event('Network.dataReceived', 'other', 'moved', { data: Buffer.from('unrelated').toString('base64') });
      event('Network.loadingFinished', 'other', 'moved', {});
      event('Network.dataReceived', completionSession, 'moved', { data: Buffer.from('tail').toString('base64') });
      event('Network.loadingFinished', completionSession, 'moved', {});
      await expect(capture.result).resolves.toEqual({ body: 'prefix-tail', truncated: false });
    },
  );

  it('rejects a cross-session loading failure instead of returning a partial body', async () => {
    const send = vi.fn(() => Promise.resolve({ bufferedData: Buffer.from('partial').toString('base64') }));
    const { log, state, attach, request, event } = fixture(send);
    attach('child', 'iframe', 'inner', 'main');
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: () => true });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'failed', 'https://example.test/failed');
    event('Network.responseReceived', 'main', 'failed', { response: { status: 200 } });
    event('Network.loadingFailed', 'child', 'failed', { errorText: 'net::ERR_FAILED' });
    await expect(capture.result).rejects.toThrow('Response body stream failed: net::ERR_FAILED');
  });

  it('rejects a replaced request identity before later bytes can enter its body', async () => {
    const send = vi.fn(() => Promise.resolve({ bufferedData: Buffer.from('partial').toString('base64') }));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: () => true });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'reused', 'https://example.test/first');
    event('Network.responseReceived', 'main', 'reused', { response: { status: 200 } });
    request('main', 'reused', 'https://example.test/second');
    const replacement = event('Network.responseReceived', 'main', 'reused', { response: { status: 200 } });
    expect(capture.matchesResponse(replacement?.responseIdentity)).toBe(false);
    event('Network.dataReceived', 'main', 'reused', { data: Buffer.from('unrelated').toString('base64') });
    event('Network.loadingFinished', 'main', 'reused', {});
    await expect(capture.result).rejects.toThrow('Request changed before its response body completed.');
  });

  it('aborts a stalled streaming command when its capture is cancelled', async () => {
    let commandSignal: AbortSignal | undefined;
    const { log, state, request, event } = fixture((_method, _params, _sessionId, signal) => {
      commandSignal = signal;
      return Promise.race([]);
    });
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: () => true });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'stalled', 'https://example.test/stalled');
    event('Network.responseReceived', 'main', 'stalled', { response: { status: 200 } });
    event('Network.dataReceived', 'main', 'stalled', { data: Buffer.from('queued').toString('base64') });
    expect(commandSignal?.aborted).toBe(false);
    capture.cancel();
    await expect(capture.result).rejects.toThrow('Response body capture cancelled.');
    expect(commandSignal?.aborted).toBe(true);
  });

  it('discards streamed bytes beyond the character-derived input budget', async () => {
    const send = vi.fn(() => Promise.resolve({ bufferedData: Buffer.from('prefix').toString('base64') }));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, {
      maxChars: 3,
      matches: ({ method, url }) => method === 'GET' && url.endsWith('/large'),
    });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'large', 'https://example.test/large');
    event('Network.responseReceived', 'main', 'large', { response: { status: 200 } });
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledOnce();
    });
    event('Network.dataReceived', 'main', 'large', { data: Buffer.from('ignored-tail').toString('base64') });
    event('Network.loadingFinished', 'main', 'large', {});
    await expect(capture.result).resolves.toEqual({ body: 'pre', truncated: true });
  });

  it('preserves empty successful responses without opening a body stream', async () => {
    const send = vi.fn(() => Promise.resolve({}));
    const { log, state, request, event } = fixture(send);
    log.bind('tab', state);
    const capture = streamResponseBodyForState(state, { matches: ({ url }) => url.endsWith('/empty') });
    if (!capture) throw new Error('Response body capture was not registered.');
    request('main', 'empty', 'https://example.test/empty');
    event('Network.responseReceived', 'main', 'empty', { response: { status: 204 } });
    await expect(capture.result).resolves.toEqual({ body: '', truncated: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('only finishes frame history for the matching history load', () => {
    const { log, state, event } = fixture();
    log.bind('tab', state);
    const history = watchFrameHistory(state);
    const child = { frameId: 'child', loaderId: 'new' };
    const load = { ...child, name: 'load' };
    event('Page.frameStartedNavigating', 'main', '', { ...child, navigationType: 'differentDocument' });
    event('Page.lifecycleEvent', 'main', '', load);
    expect(history?.signal.aborted).toBe(false);
    event('Page.frameStartedNavigating', 'main', '', { ...child, navigationType: 'historyDifferentDocument' });
    event('Page.lifecycleEvent', 'main', '', { ...load, loaderId: 'old' });
    event('Page.lifecycleEvent', 'main', '', { ...load, frameId: 'other' });
    expect(history?.signal.aborted).toBe(false);
    event('Page.lifecycleEvent', 'main', '', load);
    expect(history?.signal.aborted).toBe(true);
    history?.stop();
  });

  it('keeps waiting for a top-level move while a child traverses history', () => {
    const { log, state, event } = fixture();
    log.bind('tab', state);
    const history = watchFrameHistory(state);
    for (const frameId of ['tab', 'child'])
      event('Page.frameStartedNavigating', 'main', '', { frameId, navigationType: 'historySameDocument' });
    event('Page.navigatedWithinDocument', 'main', '', { frameId: 'child' });
    expect(history?.signal.aborted).toBe(false);
    history?.stop();
  });

  it('correlates redirects and cross-session completions, isolates pages, and ignores auxiliary sessions', () => {
    const { log, state, attach, request, event } = fixture();
    attach('other', 'page', 'other-tab');
    attach('helper', 'page', 'tab');
    attach('child', 'iframe', 'inner', 'main');
    request('other', 'a', 'other');
    request('helper', 'a', 'duplicate');
    request('main', 'z', 'data:,ignored');
    request('main', 'a', 'first');
    request('child', 'a', 'second', { status: 302 });
    log.bind('tab', state);
    event('Network.responseReceived', 'main', 'a', { response: { status: 204 } });
    event('Network.loadingFailed', 'child', 'a', { errorText: 'net::ERR_ABORTED' });
    expect(state.requests).toMatchObject([
      { id: 'r1', url: 'first', status: 302, ok: false },
      { id: 'r2', url: 'second', status: 204, ok: true, resourceType: 'xhr' },
    ]);
    log.receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'child' } });
    request('child', 'b', 'detached');
    expect(state.requests).toHaveLength(2);
  });
  it('bounds failure text and evicts pending entries, including when callers clear the log', () => {
    const { log, state, request, event } = fixture();
    log.bind('tab', state);
    const long = 'x'.repeat(2047) + '😀'.repeat(10);
    request('main', 'a', long);
    event('Network.loadingFailed', 'main', 'a', { errorText: long });
    expect(state.requests[0]).toMatchObject({ url: long, ok: false, failureText: 'x'.repeat(2047) });
    request('main', 'b', 'before-clear');
    const old = state.requests[1];
    clearNetworkRequests(state);
    event('Network.responseReceived', 'main', 'b', { response: { status: 200 } });
    expect(old.status).toBeUndefined();
    request('main', 'c', 'oldest');
    const evicted = state.requests[0];
    for (let i = 0; i < 550; i++) request('main', String(i), 'example');
    expect(state.requests).toHaveLength(501);
    event('Network.responseReceived', 'main', 'c', { response: { status: 201 } });
    expect(evicted.status).toBeUndefined();
    expect(state.nextRequestId).toBe(553);
  });
});

describe('in-flight requests and popups for actions', () => {
  const inflight = (state: ReturnType<typeof fixture>['state']) => networkActivityForState(state)?.inflight;
  const send = (
    log: ReturnType<typeof fixture>['log'],
    sessionId: string,
    requestId: string,
    detail: { frameId?: string; loaderId?: string },
  ) => {
    log.receive({
      method: 'Network.requestWillBeSent',
      sessionId,
      params: {
        requestId,
        request: { method: 'GET', url: `https://x.test/${requestId}?token=1` },
        type: 'Fetch',
        ...detail,
      },
    });
  };

  it('drops requests of a replaced document and its frames, which Chrome never completes', () => {
    const { log, state, attach } = fixture();
    log.bind('tab', state);
    log.receive({
      method: 'Page.frameAttached',
      sessionId: 'main',
      params: { frameId: 'child', parentFrameId: 'top' },
    });
    send(log, 'main', 'old-top', { frameId: 'top', loaderId: 'L1' });
    send(log, 'main', 'old-child', { frameId: 'child', loaderId: 'C1' });
    attach('worker', 'worker', 'w1', 'main');
    send(log, 'worker', 'worker-request', {});
    expect(inflight(state)).toBe(3);
    expect(pendingRequestsForState(state).map((request) => request.url)).toContain('https://x.test/old-top?token=1');
    send(log, 'main', 'new-top', { frameId: 'top', loaderId: 'L2' });
    log.receive({
      method: 'Page.frameNavigated',
      sessionId: 'main',
      params: { frame: { id: 'top', loaderId: 'L2', url: 'https://x.test/' } },
    });
    expect(pendingRequestsForState(state).map((request) => request.url)).toEqual([
      'https://x.test/worker-request?token=1',
      'https://x.test/new-top?token=1',
    ]);
    log.receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'worker' } });
    expect(inflight(state)).toBe(1);
  });

  it('drops a detached frame and its descendants, and keeps clearNetworkRequests from faking idleness', () => {
    const { log, state } = fixture();
    log.bind('tab', state);
    log.receive({ method: 'Page.frameAttached', sessionId: 'main', params: { frameId: 'a', parentFrameId: 'top' } });
    log.receive({ method: 'Page.frameAttached', sessionId: 'main', params: { frameId: 'b', parentFrameId: 'a' } });
    send(log, 'main', 'in-b', { frameId: 'b' });
    send(log, 'main', 'in-top', { frameId: 'top' });
    clearNetworkRequests(state);
    expect(inflight(state)).toBe(2);
    log.receive({ method: 'Page.frameDetached', sessionId: 'main', params: { frameId: 'a' } });
    expect(pendingRequestsForState(state).map((request) => request.url)).toEqual(['https://x.test/in-top?token=1']);
    log.receive({ method: 'Network.loadingFinished', sessionId: 'main', params: { requestId: 'in-top' } });
    expect(inflight(state)).toBe(0);
    expect(Date.now() - (networkActivityForState(state)?.lastActivityAt ?? 0)).toBeLessThan(50);
  });

  it('pairs popups with the window.open, the opener frame or the link disposition that opened them', () => {
    const { log, state, attach } = fixture();
    log.bind('tab', state);
    const mark = popupMarkForState(state);
    log.receive({ method: 'Page.windowOpen', sessionId: 'main', params: { url: 'https://x.test/opened' } });
    expect(hasUnpairedPopupSince(state, mark)).toBe(true);
    log.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'p1', targetInfo: { type: 'page', targetId: 'popup-1', openerId: 'tab', url: '' } },
    });
    expect(hasUnpairedPopupSince(state, mark)).toBe(false);
    attach('frame', 'iframe', 'oopif', 'main');
    log.receive({ method: 'Page.windowOpen', sessionId: 'frame', params: { url: 'https://x.test/from-frame' } });
    log.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'p2', targetInfo: { type: 'page', targetId: 'popup-2', openerId: 'oopif' } },
    });
    log.receive({
      method: 'Page.frameRequestedNavigation',
      sessionId: 'main',
      params: { frameId: 'top', url: 'https://x.test/middle-click', disposition: 'newTab' },
    });
    log.receive({
      method: 'Target.attachedToTarget',
      params: {
        waitingForDebugger: true,
        sessionId: 'external',
        targetInfo: { type: 'page', targetId: 'other-client', url: 'about:blank' },
      },
    });
    expect(hasUnpairedPopupSince(state, mark)).toBe(true);
    log.receive({
      method: 'Target.attachedToTarget',
      params: { waitingForDebugger: true, sessionId: 'p3', targetInfo: { type: 'page', targetId: 'popup-3', url: '' } },
    });
    log.receive({
      method: 'Page.frameNavigated',
      sessionId: 'p3',
      params: { frame: { id: 'popup-3', url: 'https://x.test/middle-click' } },
    });
    log.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'p1-again', targetInfo: { type: 'page', targetId: 'popup-1', openerId: 'tab' } },
    });
    expect(popupsForState(state, mark)).toEqual([
      { targetId: 'popup-1', url: 'https://x.test/opened' },
      { targetId: 'popup-2', url: 'https://x.test/from-frame' },
      { targetId: 'popup-3', url: 'https://x.test/middle-click' },
    ]);
    log.receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'p2' } });
    expect(popupsForState(state, mark).map((popup) => popup.targetId)).toEqual(['popup-1', 'popup-3']);
    expect(popupsForState(state, popupMarkForState(state))).toEqual([]);
  });

  it('does not pair a later popup with a window.open that never attached', () => {
    const { log, state } = fixture();
    log.bind('tab', state);
    const blocked = popupMarkForState(state);
    log.receive({ method: 'Page.windowOpen', sessionId: 'main', params: { url: 'https://x.test/blocked' } });
    discardUnpairedPopupsSince(state, blocked);
    expect(hasUnpairedPopupSince(state, blocked)).toBe(false);
    const mark = popupMarkForState(state);
    log.receive({ method: 'Page.windowOpen', sessionId: 'main', params: { url: 'https://x.test/b' } });
    log.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'p1', targetInfo: { type: 'page', targetId: 'popup-1', openerId: 'tab' } },
    });
    expect(popupsForState(state, mark)).toEqual([{ targetId: 'popup-1', url: 'https://x.test/b' }]);
  });

  it('pairs a popup with the window.open whose URL it reports', () => {
    const { log, state } = fixture();
    log.bind('tab', state);
    const mark = popupMarkForState(state);
    log.receive({ method: 'Page.windowOpen', sessionId: 'main', params: { url: 'https://x.test/a' } });
    log.receive({ method: 'Page.windowOpen', sessionId: 'main', params: { url: 'https://x.test/b' } });
    log.receive({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'p1',
        targetInfo: { type: 'page', targetId: 'popup-b', openerId: 'tab', url: 'https://x.test/b' },
      },
    });
    log.receive({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'p2',
        targetInfo: { type: 'page', targetId: 'popup-a', openerId: 'tab', url: 'about:blank' },
      },
    });
    expect(popupsForState(state, mark)).toEqual([
      { targetId: 'popup-b', url: 'https://x.test/b' },
      { targetId: 'popup-a', url: 'https://x.test/a' },
    ]);
  });
});

it('preserves a newly committed child when the old session reports its swap late', () => {
  const { log, attach } = fixture();
  const send = (method: string, params: Record<string, unknown>, sessionId = 'main') =>
    log.receive({ sessionId, method, params });
  send('Page.frameNavigated', { frame: { id: 'tab', url: 'https://top.test/', loaderId: 'top' } });
  attach('child', 'iframe', 'sub', 'main');
  send(
    'Page.frameNavigated',
    { frame: { id: 'sub', parentId: 'tab', url: 'https://child.test/', loaderId: 'subdoc' } },
    'child',
  );
  send('Page.frameDetached', { frameId: 'sub', reason: 'swap' });
  send('Runtime.executionContextCreated', { context: { id: 1, auxData: { frameId: 'sub' } } }, 'child');
  expect(send('Runtime.consoleAPICalled', { executionContextId: 1 }, 'child')?.source).toEqual([
    'https://top.test',
    'https://child.test',
  ]);
  send('Page.frameDetached', { frameId: 'sub', reason: 'remove' });
  expect(send('Page.javascriptDialogOpening', { frameId: 'sub' }, 'child')?.source).toBeUndefined();
});

function observationFixture() {
  const { log, attach } = fixture();
  const send = (method: string, params: Record<string, unknown>, sessionId = 'main') =>
    log.receive({
      sessionId,
      method,
      params:
        method === 'Network.requestWillBeSent'
          ? {
              request: { url: 'https://api.test/', method: params.initiator !== undefined ? 'OPTIONS' : 'GET' },
              ...params,
            }
          : params,
    })?.source;
  return { send, attach };
}

it('requires every document in a shared renderer for unattributed diagnostics and preserves missing request sources', () => {
  const { send } = observationFixture();
  const diagnostic = (entry: object = {}) => send('Log.entryAdded', { entry });
  expect(diagnostic()).toBeUndefined();
  send('Page.frameNavigated', { frame: { id: 'tab', url: 'https://top.test/', loaderId: 'top' } });
  send('Page.frameNavigated', {
    frame: { id: 'frame', parentId: 'tab', url: 'https://sub.top.test/', loaderId: 'child' },
  });
  expect(diagnostic()).toEqual(['https://top.test', 'https://sub.top.test']);
  expect(diagnostic({ networkRequestId: 'missing' })).toBeUndefined();
  expect(send('Network.responseReceived', {})).toBeUndefined();
  const request = { frameId: 'tab', requestId: 'preflight', initiator: { type: 'preflight', requestId: 'unknown' } };
  expect(send('Network.requestWillBeSent', request)).toEqual([]);
  expect(send('Network.requestWillBeSent', { frameId: 'tab', loaderId: 'stale', requestId: 'late' })).toBeUndefined();
  send('Page.frameDetached', { frameId: 'frame', reason: 'remove' });
  expect(diagnostic()).toEqual(['https://top.test']);
});

it('attributes early restored contexts to the committed document without changing old events', () => {
  const { send } = observationFixture();
  const frame = { id: 'tab', url: 'https://a.test/', loaderId: 'a' };
  send('Page.frameNavigated', { frame });
  send('Page.frameNavigated', { frame: { ...frame, url: 'https://b.test/', loaderId: 'b' } });
  send('Runtime.executionContextCreated', {
    context: { id: 1, origin: 'https://a.test', auxData: { frameId: 'tab' } },
  });
  const before = send('Runtime.consoleAPICalled', { executionContextId: 1 });
  send('Page.frameNavigated', { frame, type: 'BackForwardCacheRestore' });
  expect(before).toEqual(['https://b.test', 'https://a.test']);
  expect(send('Runtime.consoleAPICalled', { executionContextId: 1 })).toEqual(['https://a.test']);
  expect(send('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1 } })).toEqual(['https://a.test']);
});

it('recovers only an exact live loader after the loader cache turns over', () => {
  const { send } = observationFixture();
  send('Page.frameNavigated', { frame: { id: 'tab', url: 'https://top.test/', loaderId: 'top' } });
  for (let i = 0; i < 501; i++)
    send('Page.frameNavigated', {
      frame: { id: 'sub', parentId: 'tab', url: 'https://child.test/', loaderId: String(i) },
    });
  const request = { frameId: 'tab', loaderId: 'top', requestId: 'fetch' };
  expect(send('Network.requestWillBeSent', request)).toEqual(['https://top.test']);
  expect(send('Network.responseReceived', { requestId: 'fetch' })).toEqual(['https://top.test']);
  expect(send('Network.requestWillBeSent', { ...request, frameId: 'sub' })).toBeUndefined();
  expect(send('Network.requestWillBeSent', { ...request, loaderId: '0' })).toBeUndefined();
});

it('keeps early preflights hidden until their own session identifies the request', () => {
  const { send, attach } = observationFixture();
  send('Page.frameNavigated', { frame: { id: 'tab', url: 'https://top.test/', loaderId: 'top' } });
  attach('child', 'iframe', 'sub', 'main');
  send(
    'Page.frameNavigated',
    { frame: { id: 'sub', parentId: 'tab', url: 'https://child.test/', loaderId: 'subdoc' } },
    'child',
  );
  const pending = send(
    'Network.requestWillBeSent',
    { requestId: 'options', initiator: { type: 'preflight', requestId: 'fetch' } },
    'child',
  );
  send('Network.requestWillBeSent', { requestId: 'fetch', loaderId: 'top' });
  expect(pending).toEqual([]);
  send('Network.requestWillBeSent', { requestId: 'fetch', loaderId: 'subdoc' }, 'child');
  expect(pending).toEqual(['https://top.test', 'https://child.test']);
});

it('retains a delayed response source through history eviction only in the owning session until completion', () => {
  const { send, attach } = observationFixture();
  send('Page.frameNavigated', { frame: { id: 'tab', url: 'https://top.test/', loaderId: 'top' } });
  attach('child', 'iframe', 'sub', 'main');
  const start = (requestId: string) =>
    send('Network.requestWillBeSent', { frameId: 'tab', loaderId: 'top', requestId });
  start('slow');
  start('failed');
  for (let i = 0; i < 501; i++) {
    const requestId = String(i);
    start(requestId);
    send('Network.loadingFinished', { requestId });
  }
  const response = (requestId: string, session = 'main') => send('Network.responseReceived', { requestId }, session);
  expect(response('slow', 'child')).toBeUndefined();
  expect(response('slow')).toEqual(['https://top.test']);
  expect(response('failed')).toEqual(['https://top.test']);
  send('Network.loadingFinished', { requestId: 'slow' });
  send('Network.loadingFailed', { requestId: 'failed' });
  expect(response('slow')).toBeUndefined();
  expect(response('failed')).toBeUndefined();
});
