import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';

import { createCdpNetworkLog } from '../cdp-network-log.js';
import { NavigationRaceError } from '../errors.js';
import { ensurePageState } from '../page-utils.js';

import { withPageDocumentRead } from './document-read.js';

const initial = { loaderId: 'first', url: 'about:blank' };

function fixture(frame: Partial<typeof initial> & { unreachableUrl?: string } = initial) {
  const send = vi.fn().mockResolvedValue({ frameTree: { frame } });
  const detach = vi.fn().mockResolvedValue(undefined);
  const page = Object.assign(new EventEmitter(), {
    url: () => initial.url,
    mainFrame: () => ({ isDetached: () => false }),
    context: () => ({ newCDPSession: () => Promise.resolve({ send, detach }) }),
  });
  const run = vi.fn(() => Promise.resolve('content'));
  const read = (signal?: AbortSignal) =>
    withPageDocumentRead({ page: page as unknown as Page, cdpUrl: 'local', signal, run });
  return { page: page as unknown as Page, read, run, detach, send };
}

it.each([
  { ...initial, loaderId: 'second' },
  { ...initial, urlFragment: '#new' },
])('rejects a changed CDP document without a Playwright navigation event', async (frame) => {
  const { read, run, send, detach } = fixture();
  send.mockResolvedValueOnce({ frameTree: { frame: initial } }).mockResolvedValueOnce({ frameTree: { frame } });
  await expect(read()).rejects.toBeInstanceOf(NavigationRaceError);
  expect(run).toHaveBeenCalledOnce();
  expect(detach).toHaveBeenCalledOnce();
});

it.each([
  { ...initial, unreachableUrl: 'http://127.0.0.1/' },
  { ...initial, url: 'data:text/plain,blocked' },
  { ...initial, url: 'blob:https://example.org/blocked' },
  { ...initial, url: 'not a URL' },
  { url: 'about:blank' },
])('refuses a blocked or unidentified committed document before reading it', async (frame) => {
  const { read, run, detach } = fixture(frame);
  await expect(read()).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(detach).toHaveBeenCalledOnce();
});

it('detaches the session when a stalled read is cancelled', async () => {
  const { read, run, detach } = fixture();
  const controller = new AbortController();
  run.mockImplementationOnce(() => {
    controller.abort(new Error('cancelled'));
    return new Promise(() => undefined);
  });
  await expect(read(controller.signal)).rejects.toThrow('cancelled');
  await vi.waitFor(() => {
    expect(detach).toHaveBeenCalledOnce();
  });
});

function tracked() {
  const f = fixture();
  const frame = { id: 'tab', ...initial };
  const current = vi.fn(() => frame);
  const log = createCdpNetworkLog((_session, receive) => {
    receive({ frame: current() });
    return vi.fn();
  });
  log.receive({
    method: 'Target.attachedToTarget',
    params: { sessionId: 'main', targetInfo: { type: 'page', targetId: 'tab' } },
  });
  log.bind('tab', ensurePageState(f.page));
  const send = (method: string, params: Record<string, unknown>) => log.receive({ method, sessionId: 'main', params });
  const commit = (loaderId = initial.loaderId) => send('Page.frameNavigated', { frame: { ...frame, loaderId } });
  return { ...f, current, commit, event: send };
}

it('uses a matching main commit only for the first identity and always verifies the result', async () => {
  const { read, current, commit, event } = tracked();
  commit();
  event('Page.frameNavigated', {
    frame: { id: 'sub', parentId: 'tab', loaderId: 'child', url: 'https://child.test/' },
  });
  await expect(read()).resolves.toBe('content');
  expect(current).toHaveBeenCalledOnce();
  current.mockReturnValueOnce({ ...initial, id: 'tab', loaderId: 'second' });
  await expect(read()).rejects.toBeInstanceOf(NavigationRaceError);
  expect(current).toHaveBeenCalledTimes(2);
});

it('reads both identities on cold attach, pending navigation, URL mismatch and same-document changes', async () => {
  const { read, current, commit, event } = tracked();
  await read();
  expect(current).toHaveBeenCalledTimes(2);
  await read();
  expect(current).toHaveBeenCalledTimes(3);
  for (const method of ['Page.frameStartedNavigating', 'Page.navigatedWithinDocument']) {
    commit();
    event(method, { frameId: 'tab', url: 'about:blank#change' });
    current.mockClear();
    await read();
    expect(current).toHaveBeenCalledTimes(2);
  }
  event('Page.frameNavigated', { frame: { ...initial, id: 'tab', urlFragment: '#other' } });
  current.mockClear();
  await read();
  expect(current).toHaveBeenCalledTimes(2);
});

it('rejects a raw commit and restore even when the final loader and URL match', async () => {
  const { read, run, commit } = tracked();
  commit();
  run.mockImplementationOnce(() => {
    commit('second');
    commit();
    return Promise.resolve('other document');
  });
  await expect(read()).rejects.toBeInstanceOf(NavigationRaceError);
});

it('checks policy on every matching commit before starting a read', async () => {
  const { page, event, run, read, current } = tracked();
  const url = 'http://127.0.0.1/';
  vi.spyOn(page, 'url').mockReturnValue(url);
  event('Page.frameNavigated', { frame: { ...initial, id: 'tab', url } });
  await expect(read()).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();
});
