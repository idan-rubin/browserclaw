import type { Browser } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { createTabFence, popupFenceRegistries, type PopupOpener } from './navigation-fence.js';
import { createFakeNavigationFence, FAKE_MAIN_FRAME_ID } from './navigation-fence.test-support.js';
import { createPopupFence, type PopupFence } from './popup-fence.js';

type Message = Record<string, unknown>;
interface Call {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

const SECRET = 'http://127.0.0.1/secret';

type Handler = (params?: Record<string, unknown>, sessionId?: string) => Promise<Message> | Message;

function setup(handlers: Partial<Record<string, Handler>> = {}) {
  const calls: Call[] = [];
  const fence = createPopupFence({
    send: (method, params, sessionId) => {
      calls.push({ method, ...(params ? { params } : {}), ...(sessionId !== undefined ? { sessionId } : {}) });
      const handler = handlers[method];
      if (handler) return Promise.resolve(handler(params, sessionId));
      if (method === 'Target.attachToBrowserTarget') return Promise.resolve({ sessionId: 'BROWSER' });
      if (method === 'Target.attachToTarget')
        return Promise.resolve({ sessionId: `BIRTH-${String(params?.targetId)}` });
      return Promise.resolve({});
    },
  });
  const browser = {} as Browser;
  fence.bind(browser);
  const registry = popupFenceRegistries.get(browser);
  if (!registry) throw new Error('popup fence did not bind');
  const sent = (method: string, targetId?: string): Call[] =>
    calls.filter(
      (call) =>
        call.method === method &&
        (targetId === undefined || call.params?.targetId === targetId || call.params?.requestId === targetId),
    );
  return { fence, registry, calls, sent };
}

function opener(): PopupOpener & { reportClosedPopup: ReturnType<typeof vi.fn<(error: unknown) => void>> } {
  return {
    interceptChild: () => false,
    detached: () => false,
    claimers: () => [],
    standingPolicy: () => ({ standingSsrfPolicy: { allowedHostnames: ['localhost'] } }),
    reportClosedPopup: vi.fn<(error: unknown) => void>(),
    notify: () => undefined,
    tabOpening: () => undefined,
    tabSettled: () => undefined,
  };
}

const pageAttach = (targetId: string, extra: Record<string, unknown> = {}): Message => ({
  sessionId: `S-${targetId}`,
  waitingForDebugger: true,
  targetInfo: { targetId, type: 'page', url: '', ...extra },
});

function announce(fence: PopupFence, sessionId: string, targetId: string): void {
  fence.receive({
    method: 'Target.attachedToTarget',
    params: { sessionId, waitingForDebugger: false, targetInfo: { targetId, type: 'page', url: 'http://localhost/' } },
  });
}

function requestNewTab(fence: PopupFence, sessionId: string, url = SECRET): void {
  fence.receive({
    sessionId,
    method: 'Page.frameRequestedNavigation',
    params: { frameId: 'OPENER', url, disposition: 'newTab', reason: 'anchorClick' },
  });
}

function paused(fence: PopupFence, requestId: string, frameId: string, url: string): boolean {
  return fence.receive({
    sessionId: 'BROWSER',
    method: 'Fetch.requestPaused',
    params: { requestId, frameId, resourceType: 'Document', request: { url, headers: {} } },
  });
}

describe('createPopupFence', () => {
  let warn: MockInstance;
  let active: PopupFence | undefined;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    active?.close();
    active = undefined;
    warn.mockRestore();
  });

  const start = async (handlers?: Parameters<typeof setup>[0]) => {
    const fixture = setup(handlers);
    active = fixture.fence;
    const tab = opener();
    await fixture.registry.register('OPENER', tab);
    announce(fixture.fence, 'S-OPENER', 'OPENER');
    return { ...fixture, tab };
  };

  const childFixture = async () => {
    const fixture = setup();
    active = fixture.fence;
    const page = createFakeNavigationFence({ url: () => 'http://localhost/' });
    let close!: () => void;
    const tab = createTabFence(
      {
        isClosed: () => false,
        onClose: (listener) => {
          close = listener;
          return () => undefined;
        },
      },
      page.session,
      { targetId: 'TAB', registry: fixture.registry },
    );
    await tab.ready;
    tab.standing.set({ standingSsrfPolicy: { allowedHostnames: ['localhost'] } });
    page.emit('Page.frameAttached', { frameId: 'child', parentFrameId: FAKE_MAIN_FRAME_ID });
    return { ...fixture, page, tab, close };
  };

  it('applies the owning tab policy to browser-only child document events until detachment', async () => {
    const { page, fence, sent, close } = await childFixture();
    paused(fence, 'allowed', 'child', 'http://localhost/ok');
    paused(fence, 'blocked', 'child', SECRET);
    page.emit('Page.frameDetached', { frameId: 'child', reason: 'swap' });
    paused(fence, 'swap', 'child', SECRET);
    page.emit('Page.frameDetached', { frameId: 'child', reason: 'remove' });
    paused(fence, 'removed', 'child', SECRET);
    paused(fence, 'main', FAKE_MAIN_FRAME_ID, SECRET);
    await vi.waitFor(() => {
      expect(sent('Fetch.failRequest', 'blocked')).toMatchObject([{ sessionId: 'BROWSER' }]);
      expect(sent('Fetch.failRequest', 'swap')).toHaveLength(1);
      for (const id of ['allowed', 'removed', 'main']) expect(sent('Fetch.continueRequest', id)).toHaveLength(1);
    });
    expect(sent('Fetch.continueRequest', 'blocked')).toHaveLength(0);
    close();
  });

  it('keeps worker restrictions on child responses paused in the browser session', async () => {
    const { fence, sent, tab, close } = await childFixture();
    await tab.restrictWorkers();
    tab.standing.seed({
      frame: { id: FAKE_MAIN_FRAME_ID, url: 'http://localhost/' },
      childFrames: [{ frame: { id: 'seeded', url: 'about:blank' } }],
    });
    const params = {
      requestId: 'browser-response',
      networkId: 'net',
      frameId: 'seeded',
      resourceType: 'Document',
      request: { url: 'http://localhost/frame', headers: {} },
    };
    fence.receive({ sessionId: 'BROWSER', method: 'Fetch.requestPaused', params });
    await vi.waitFor(() => {
      expect(sent('Fetch.continueRequest', params.requestId)).toMatchObject([
        { sessionId: 'BROWSER', params: { interceptResponse: true } },
      ]);
    });
    const original = { name: 'Content-Security-Policy', value: "script-src 'self'" };
    fence.receive({
      sessionId: 'BROWSER',
      method: 'Fetch.requestPaused',
      params: { ...params, responseStatusCode: 200, responseHeaders: [original] },
    });
    expect(sent('Fetch.continueResponse', params.requestId)).toMatchObject([
      {
        sessionId: 'BROWSER',
        params: { responseHeaders: [original, { name: 'Content-Security-Policy', value: "worker-src 'none'" }] },
      },
    ]);
    close();
    paused(fence, 'after-close', 'seeded', SECRET);
    expect(sent('Fetch.continueRequest', 'after-close')).toHaveLength(1);
  });

  it('routes browser-only child documents through active action checks exactly once', async () => {
    const { page, fence, sent, tab, close } = await childFixture();
    const fail = vi.fn();
    const check = vi.fn();
    tab.invocations.add({
      policy: {},
      inFlight: new Set(),
      admitsDocuments: () => true,
      isOpen: () => true,
      assertTargetCurrent: () => undefined,
      fail,
      handleDocument: async (controls, request) => {
        check(request.url(), request.isTopLevel());
        if (request.url() === SECRET) await controls.abort();
        else await controls.continue();
      },
    });
    const request = {
      frameId: 'child',
      resourceType: 'Document',
      request: { url: 'http://localhost/ok', headers: {} },
    };
    page.emit('Fetch.requestPaused', { ...request, networkId: 'n1', requestId: 'tab' });
    await vi.waitFor(() => {
      expect(page.session.send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'tab' });
    });
    for (const networkId of ['n1', 'n2']) {
      fence.receive({
        sessionId: 'BROWSER',
        method: 'Fetch.requestPaused',
        params: { ...request, networkId, requestId: networkId },
      });
    }
    paused(fence, 'denied', 'child', SECRET);
    await vi.waitFor(() => {
      expect(sent('Fetch.failRequest', 'denied')).toHaveLength(1);
      expect(sent('Fetch.continueRequest', 'n1')).toHaveLength(1);
      expect(sent('Fetch.continueRequest', 'n2')).toHaveLength(1);
    });
    expect(check.mock.calls).toEqual([
      [request.request.url, false],
      [request.request.url, false],
      [SECRET, false],
    ]);
    expect(fail).not.toHaveBeenCalled();
    close();
  });

  it('watches document requests browser-wide while it holds a fenced tab, and continues the ones it cannot place at once', async () => {
    const { fence, registry, sent, tab } = await start();
    expect(sent('Fetch.enable').map((call) => call.sessionId)).toEqual(['BROWSER']);
    expect(paused(fence, 'r1', 'SOMEONE-ELSE', SECRET)).toBe(true);
    expect(sent('Fetch.continueRequest', 'r1')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'r1' }, sessionId: 'BROWSER' },
    ]);
    registry.unregister('OPENER', tab);
    await vi.waitFor(() => {
      expect(sent('Fetch.disable')).toHaveLength(1);
    });
  });

  it('keeps its own sessions away from Playwright', async () => {
    const { fence } = await start();
    expect(
      fence.receive({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'BROWSER', targetInfo: { targetId: 'B', type: 'browser' } },
      }),
    ).toBe(true);
    expect(fence.receive({ sessionId: 'BROWSER', method: 'Target.targetInfoChanged', params: {} })).toBe(true);
    expect(fence.receive({ sessionId: 'S-OPENER', method: 'Page.loadEventFired', params: {} })).toBe(false);
  });

  it('holds a tab its fenced opener opens until the tab is fenced', async () => {
    const { fence, sent } = await start();
    const held = fence.attach(pageAttach('P1', { openerId: 'OPENER' }));
    expect(held).toBeInstanceOf(Promise);
    await held;
    expect(sent('Target.attachToTarget', 'P1')).toHaveLength(1);
    expect(sent('Fetch.enable').map((call) => call.sessionId)).toContain('BIRTH-P1');
    expect(fence.attach(pageAttach('P2', { openerId: 'UNFENCED' }))).toBeUndefined();
  });

  it('claims only an opener-less, blank tab, and only right after a fenced page asked for a new tab', async () => {
    const { fence } = await start();
    expect(fence.attach(pageAttach('P1'))).toBeUndefined();
    requestNewTab(fence, 'S-OPENER');
    expect(fence.attach(pageAttach('P2', { url: 'about:blank' }))).toBeUndefined();
    expect(fence.attach(pageAttach('P3', { url: 'chrome://newtab/' }))).toBeUndefined();
    expect(fence.attach(pageAttach('P4'))).toBeInstanceOf(Promise);
  });

  it('closes opener-less tabs when different pending openers cannot be distinguished', async () => {
    const { fence, registry, sent } = await start();
    const other = opener();
    other.standingPolicy = () => ({ standingSsrfPolicy: { allowedHostnames: ['other.example'] } });
    await registry.register('OTHER', other);
    announce(fence, 'S-OTHER', 'OTHER');
    requestNewTab(fence, 'S-OPENER', 'https://first.example/');
    requestNewTab(fence, 'S-OTHER', 'https://other.example/');

    await fence.attach(pageAttach('P1'));
    requestNewTab(fence, 'S-OTHER', 'https://other.example/again');
    await Promise.all([fence.attach(pageAttach('P2')), fence.attach(pageAttach('P3'))]);
    expect(sent('Target.closeTarget').map((call) => call.params?.targetId)).toEqual(['P1', 'P2', 'P3']);
    expect(registry.hasBirthFences()).toBe(false);

    await fence.attach(pageAttach('EXPLICIT', { openerId: 'OTHER' }));
    expect(registry.takeBirthFence('EXPLICIT')?.opener.standingPolicy()).toEqual(other.standingPolicy());
  });

  it('discards an in-flight birth fence when a second possible opener appears', async () => {
    let arm!: () => void;
    const armed = new Promise<void>((resolve) => {
      arm = resolve;
    });
    const { fence, registry, sent } = await start({
      'Target.attachToTarget': async () => {
        await armed;
        return { sessionId: 'BIRTH-P1' };
      },
    });
    await registry.register('OTHER', opener());
    announce(fence, 'S-OTHER', 'OTHER');
    requestNewTab(fence, 'S-OPENER', 'https://first.example/');
    const first = fence.attach(pageAttach('P1'));
    requestNewTab(fence, 'S-OTHER', 'https://other.example/');
    const second = fence.attach(pageAttach('P2'));

    arm();
    await Promise.all([first, second]);
    expect(sent('Target.closeTarget').map((call) => call.params?.targetId)).toEqual(['P1', 'P2']);
    await vi.waitFor(() => {
      expect(sent('Target.detachFromTarget')).toHaveLength(1);
    });
    expect(registry.hasBirthFences()).toBe(false);
  });

  it('fences the blank tab that claims the request, whatever its first document turns out to be', async () => {
    const { fence, sent } = await start();
    requestNewTab(fence, 'S-OPENER', 'http://localhost/asked');
    const held = fence.attach(pageAttach('P1'));
    paused(fence, 'r1', 'P1', 'http://127.0.0.1/intranet');
    await held;
    expect(sent('Target.attachToTarget', 'P1')).toHaveLength(1);
    await vi.waitFor(() => {
      expect(sent('Target.closeTarget', 'P1')).toHaveLength(1);
    });
    expect(sent('Fetch.failRequest', 'r1')).toHaveLength(1);
    expect(sent('Fetch.continueRequest', 'r1')).toEqual([]);
    fence.delivered('P1');
  });

  it('decides documents it cannot place under the opener policy while a claimed tab is not fenced yet', async () => {
    let arm!: () => void;
    const armed = new Promise<void>((resolve) => {
      arm = resolve;
    });
    const { fence, sent } = await start({
      'Target.attachToTarget': async (params) => {
        await armed;
        return { sessionId: `BIRTH-${String(params?.targetId)}` };
      },
    });
    requestNewTab(fence, 'S-OPENER', 'http://localhost/served-by-a-worker');
    const held = fence.attach(pageAttach('P1'));
    paused(fence, 'r1', 'FRAME', SECRET);
    paused(fence, 'r2', 'FRAME', 'http://localhost/ok');
    await vi.waitFor(() => {
      expect(sent('Fetch.failRequest', 'r1')).toHaveLength(1);
      expect(sent('Fetch.continueRequest', 'r2')).toHaveLength(1);
    });
    arm();
    await held;
    await new Promise((resolve) => setImmediate(resolve));
    paused(fence, 'r3', 'FRAME', SECRET);
    expect(sent('Fetch.continueRequest', 'r3')).toHaveLength(1);
  });

  it('continues documents in known independent tabs and their frames while a popup is arming', async () => {
    let arm!: () => void;
    const armed = new Promise<void>((resolve) => {
      arm = resolve;
    });
    const { fence, sent, tab } = await start({
      'Target.attachToTarget': async () => {
        await armed;
        return { sessionId: 'BIRTH-P1' };
      },
    });
    tab.standingPolicy = () => ({ standingSsrfPolicy: { blockedHostnames: ['news.example'] } });
    announce(fence, 'S-NEWS', 'NEWS');
    fence.receive({
      sessionId: 'S-NEWS',
      method: 'Page.frameAttached',
      params: { frameId: 'NEWS-FRAME', parentFrameId: 'NEWS' },
    });
    fence.receive({
      sessionId: 'S-NEWS',
      method: 'Target.attachedToTarget',
      params: { sessionId: 'S-SUBFRAME', targetInfo: { targetId: 'NEWS-OOPIF', type: 'iframe' } },
    });
    requestNewTab(fence, 'S-OPENER', 'https://first.example/');
    const held = fence.attach(pageAttach('P1'));
    for (const frame of ['NEWS', 'NEWS-FRAME', 'NEWS-OOPIF']) paused(fence, frame, frame, 'https://news.example/');

    arm();
    await held;
    expect(sent('Fetch.continueRequest').map((call) => call.params?.requestId)).toEqual([
      'NEWS',
      'NEWS-FRAME',
      'NEWS-OOPIF',
    ]);
    expect(sent('Fetch.failRequest')).toEqual([]);
  });

  it('keeps the browser-wide watcher on until the tab its last fenced page asked for is fenced', async () => {
    let arm!: () => void;
    const armed = new Promise<void>((resolve) => {
      arm = resolve;
    });
    const { fence, registry, sent, tab } = await start({
      'Target.attachToTarget': async (params) => {
        await armed;
        return { sessionId: `BIRTH-${String(params?.targetId)}` };
      },
    });
    requestNewTab(fence, 'S-OPENER', 'http://localhost/next');
    const held = fence.attach(pageAttach('C'));
    paused(fence, 'r1', 'C', 'http://localhost/next');
    registry.unregister('OPENER', tab);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent('Fetch.disable')).toEqual([]);
    expect(sent('Fetch.continueRequest', 'r1')).toEqual([]);
    arm();
    await held;
    await vi.waitFor(() => {
      expect(sent('Fetch.continueRequest', 'r1')).toHaveLength(1);
    });
    expect(sent('Fetch.disable').filter((call) => call.sessionId === 'BROWSER')).toEqual([]);
  });

  it('turns the browser-wide watcher off once a request no tab answered expires', async () => {
    const { fence, registry, sent, tab } = await start();
    requestNewTab(fence, 'S-OPENER');
    registry.unregister('OPENER', tab);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent('Fetch.disable')).toEqual([]);
    await vi.waitFor(
      () => {
        expect(sent('Fetch.disable').map((call) => call.sessionId)).toEqual(['BROWSER']);
      },
      { timeout: 3000 },
    );
  });

  it('stops a claimed tab whose first document is blocked and closes the tab', async () => {
    const { fence, sent, tab } = await start();
    requestNewTab(fence, 'S-OPENER', `${SECRET}#top`);
    void fence.attach(pageAttach('P1'));
    paused(fence, 'r1', 'P1', SECRET);
    await vi.waitFor(() => {
      expect(sent('Target.closeTarget', 'P1')).toEqual([{ method: 'Target.closeTarget', params: { targetId: 'P1' } }]);
    });
    expect(sent('Fetch.failRequest', 'r1')).toEqual([
      { method: 'Fetch.failRequest', params: { requestId: 'r1', errorReason: 'Aborted' }, sessionId: 'BROWSER' },
    ]);
    expect(sent('Fetch.continueRequest', 'r1')).toEqual([]);
    expect(tab.reportClosedPopup).toHaveBeenCalledTimes(1);
    fence.delivered('P1');
  });

  it.each([
    { url: 'http://localhost/next', allowedHostnames: ['localhost'], allowed: true },
    { url: 'http://localhost/next', allowedHostnames: [], allowed: false },
    { url: SECRET, allowedHostnames: ['127.0.0.1'], allowed: false },
  ])(
    'checks both policies if the opener closes during a request to $url (allowed=$allowed)',
    async ({ url, allowedHostnames, allowed }) => {
      const { fence, sent, tab } = await start();
      let closed = false;
      tab.detached = () => closed;
      tab.claimers = () => [
        {
          policy: { ssrfPolicy: { allowedHostnames } },
          inFlight: new Set(),
          admitsDocuments: () => !closed,
          isOpen: () => !closed,
          fail: vi.fn(),
          assertTargetCurrent: () => {
            if (closed) throw new Error('opener closed');
          },
          handleDocument: async (controls) => {
            closed = true;
            await controls.continue();
          },
        },
      ];
      requestNewTab(fence, 'S-OPENER', url);
      const held = fence.attach(pageAttach('P1'));
      paused(fence, 'r1', 'P1', url);
      await held;
      await vi.waitFor(() => {
        expect(sent(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', 'r1')).toHaveLength(1);
      });
      expect(closed).toBe(true);
      expect(sent(allowed ? 'Fetch.failRequest' : 'Fetch.continueRequest', 'r1')).toHaveLength(0);
      fence.delivered('P1');
    },
  );

  it('counts the same address asked for twice by one session as two tabs, and copies from other sessions as one', async () => {
    const { fence, sent } = await start();
    announce(fence, 'S-COPY', 'OPENER');
    requestNewTab(fence, 'S-OPENER');
    requestNewTab(fence, 'S-COPY');
    requestNewTab(fence, 'S-OPENER');
    requestNewTab(fence, 'S-COPY');
    for (const id of ['P1', 'P2']) void fence.attach(pageAttach(id));
    expect(fence.attach(pageAttach('P3'))).toBeUndefined();
    paused(fence, 'r1', 'P1', SECRET);
    paused(fence, 'r2', 'P2', SECRET);
    await vi.waitFor(() => {
      expect(sent('Target.closeTarget').map((call) => call.params?.targetId)).toEqual(['P1', 'P2']);
    });
  });

  it('holds an allowed first document until the tab is fenced', async () => {
    let arm!: () => void;
    const armed = new Promise<void>((resolve) => {
      arm = resolve;
    });
    const { fence, sent } = await start({
      'Target.attachToTarget': async (params) => {
        await armed;
        return { sessionId: `BIRTH-${String(params?.targetId)}` };
      },
    });
    requestNewTab(fence, 'S-OPENER', 'http://localhost/next');
    const held = fence.attach(pageAttach('P1'));
    paused(fence, 'r1', 'P1', 'http://localhost/next');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent('Fetch.continueRequest', 'r1')).toEqual([]);
    arm();
    await held;
    await vi.waitFor(() => {
      expect(sent('Fetch.continueRequest', 'r1')).toHaveLength(1);
    });
    expect(sent('Target.closeTarget')).toEqual([]);
  });

  it('keeps fencing tabs and closes the tabs pages open when the endpoint refuses a browser session', async () => {
    const { fence, registry, sent, calls } = await start({
      'Target.attachToBrowserTarget': () => Promise.reject(new Error('Target.attachToBrowserTarget: not allowed')),
    });
    await expect(registry.register('SECOND', opener())).resolves.toBeUndefined();
    expect(warn.mock.calls.filter(([message]) => String(message).includes('cannot fence tabs pages open'))).toEqual([
      ['[browserclaw] cannot fence tabs pages open on this endpoint (Target.attachToBrowserTarget: not allowed)'],
    ]);
    await fence.attach(pageAttach('P1', { openerId: 'OPENER' }));
    await vi.waitFor(() => {
      expect(sent('Target.closeTarget', 'P1')).toHaveLength(1);
    });
    const p1 = calls
      .filter((call) => call.sessionId === 'S-P1' || call.params?.targetId === 'P1')
      .map((call) => `${call.method}${call.sessionId !== undefined ? ` @${call.sessionId}` : ''}`);
    expect(p1).toEqual(['Fetch.enable @S-P1', 'Runtime.runIfWaitingForDebugger @S-P1', 'Target.closeTarget']);
    expect(
      fence.receive({
        sessionId: 'S-P1',
        method: 'Fetch.requestPaused',
        params: { requestId: 'r1', frameId: 'P1', resourceType: 'Document', request: { url: SECRET, headers: {} } },
      }),
    ).toBe(true);
    expect(sent('Fetch.failRequest', 'r1')).toEqual([
      { method: 'Fetch.failRequest', params: { requestId: 'r1', errorReason: 'Aborted' }, sessionId: 'S-P1' },
    ]);
  });

  it('closes a tab a modifier click opens when the endpoint refuses the browser-wide watcher', async () => {
    const { fence, sent } = await start({
      'Fetch.enable': (_params, sessionId) =>
        sessionId === 'BROWSER' ? Promise.reject(new Error('Fetch.enable: not allowed')) : {},
    });
    expect(warn.mock.calls.filter(([message]) => String(message).includes('cannot fence tabs pages open'))).toEqual([
      ['[browserclaw] cannot fence tabs pages open on this endpoint (Fetch.enable: not allowed)'],
    ]);
    requestNewTab(fence, 'S-OPENER');
    await fence.attach(pageAttach('P1'));
    await vi.waitFor(() => {
      expect(sent('Target.closeTarget', 'P1')).toHaveLength(1);
    });
    expect(sent('Target.attachToTarget', 'P1')).toEqual([]);
    expect(sent('Runtime.runIfWaitingForDebugger').map((call) => call.sessionId)).toEqual(['S-P1']);
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes('this endpoint cannot fence it')),
    ).toHaveLength(1);
  });
});
