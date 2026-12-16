import { expect, it, vi } from 'vitest';

import { createHistoryRestore, type FrameTree } from './cdp-history.js';
import { createCdpNetworkLog } from './cdp-network-log.js';

const frame = { id: 'page', loaderId: 'restore' };
const child = { id: 'child', loaderId: 'inner', parentId: frame.id };
const tree = { frame, childFrames: [{ frame: child }] };
const world = '__playwright_utility_world_test';

function setup() {
  const emit = vi.fn<(message: Record<string, unknown>) => void>();
  const resetRefs = vi.fn();
  const readTree = vi.fn((_session: string, receive: (tree: FrameTree | undefined) => void) => () => {
    receive(undefined);
  });
  const history = createHistoryRestore({ emit, resetRefs, readTree });
  history.receive({
    method: 'Target.attachedToTarget',
    params: { sessionId: 's', targetInfo: { type: 'page', targetId: frame.id } },
  });
  history.registerWorld('s', world);
  const send = (method: string, params: object = {}) => {
    history.receive({ sessionId: 's', method, params });
  };
  send('Runtime.executionContextsCleared');
  const restore = () => {
    send('Page.frameNavigated', { frame, type: 'BackForwardCacheRestore' });
  };
  return { send, restore, emit, resetRefs, readTree, receive: history.receive };
}

it('adds no commands or events to normal, same-document or subframe navigation', () => {
  const { send, emit, readTree, resetRefs } = setup();
  send('Page.frameNavigated', { frame, type: 'Navigation' });
  send('Page.navigatedWithinDocument', { frameId: frame.id });
  send('Page.frameNavigated', { frame: child, type: 'BackForwardCacheRestore' });
  expect(readTree).not.toHaveBeenCalled();
  expect(resetRefs).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
});

it('ignores stale trees and superseded restores', () => {
  const { restore, send, emit, readTree } = setup();
  restore();
  readTree.mock.calls[0][1]({ frame: { ...frame, loaderId: 'other' } });
  restore();
  send('Runtime.executionContextsCleared');
  readTree.mock.calls[1][1](tree);
  expect(emit).not.toHaveBeenCalled();
});

it('only clears refs in the registered isolated world and finishes children before the parent', () => {
  const { send, restore, emit, resetRefs, readTree } = setup();
  const auxData = { frameId: child.id, type: 'isolated', isDefault: false };
  for (const context of [
    { id: 1, uniqueId: 'utility', name: world, auxData },
    { id: 2, uniqueId: 'page', name: world, auxData: { ...auxData, isDefault: true, type: 'default' } },
    { id: 3, uniqueId: 'other', name: world + '2', auxData },
    { id: 4, uniqueId: 'gone', name: world, auxData },
  ])
    send('Runtime.executionContextCreated', { context });
  send('Runtime.executionContextDestroyed', { executionContextId: 4 });
  restore();
  readTree.mock.calls[0][1](tree);
  expect(resetRefs).toHaveBeenCalledExactlyOnceWith('s', 'utility');
  expect(emit).toHaveBeenNthCalledWith(1, expect.objectContaining({ method: 'Page.frameAttached' }));
  expect(emit).toHaveBeenNthCalledWith(7, {
    sessionId: 's',
    method: 'Page.lifecycleEvent',
    params: { frameId: child.id, loaderId: child.loaderId, name: 'load' },
  });
  expect(emit).toHaveBeenLastCalledWith({
    sessionId: 's',
    method: 'Page.lifecycleEvent',
    params: { frameId: frame.id, loaderId: frame.loaderId, name: 'load' },
  });
});

it.each(['before', 'after'])('restores live child contexts announced %s the parent commit', (order) => {
  const { send, restore, emit, resetRefs, readTree, receive } = setup();
  const sessionId = 'child-session';
  send('Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: child.id } });
  const nested = { id: 'nested', parentId: child.id, loaderId: 'nested-loader' };
  const context = {
    id: 1,
    uniqueId: 'utility',
    name: world,
    auxData: { frameId: child.id, type: 'isolated', isDefault: false },
  };
  const inner = {
    id: 2,
    uniqueId: 'nested',
    name: '',
    auxData: { frameId: nested.id, type: 'default', isDefault: true },
  };
  if (order === 'after') restore();
  for (const item of [context, inner, { ...context, id: 3, uniqueId: 'gone' }]) {
    receive({ sessionId, method: 'Runtime.executionContextCreated', params: { context: item } });
  }
  receive({ sessionId, method: 'Runtime.executionContextDestroyed', params: { executionContextId: 3 } });
  if (order === 'before') restore();
  readTree.mock.calls[1][1]({ frame: child, childFrames: [{ frame: nested }] });
  expect(emit).not.toHaveBeenCalled();
  readTree.mock.calls[0][1]({ frame });
  const replayed = emit.mock.calls
    .map(([message]) => message)
    .filter((message) => message.method === 'Runtime.executionContextCreated');
  expect(replayed).toEqual(
    [context, inner].map((item) => ({
      sessionId,
      method: 'Runtime.executionContextCreated',
      params: { context: item },
    })),
  );
  expect(resetRefs).toHaveBeenCalledExactlyOnceWith(sessionId, 'utility');
});

it.each(['pending', 'complete'])('finishes the live page when a child detaches with its tree read %s', (state) => {
  const { send, restore, emit, readTree } = setup();
  send('Target.attachedToTarget', { sessionId: 'child-session', targetInfo: { type: 'iframe', targetId: child.id } });
  restore();
  const [, readMain] = readTree.mock.calls[0];
  const [, readChild] = readTree.mock.calls[1];
  if (state === 'complete') readChild({ frame: child });
  else readMain({ frame });
  expect(emit).not.toHaveBeenCalled();
  send('Target.detachedFromTarget', { sessionId: 'child-session' });
  if (state === 'complete') readMain({ frame });
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenLastCalledWith({
    sessionId: 's',
    method: 'Page.lifecycleEvent',
    params: { frameId: frame.id, loaderId: frame.loaderId, name: 'load' },
  });
});

it('rebinds a detached child context through the replayed commit before reporting its activity', () => {
  const log = createCdpNetworkLog();
  const { send, restore, emit, readTree } = setup();
  log.receive({
    method: 'Target.attachedToTarget',
    params: { sessionId: 's', targetInfo: { type: 'page', targetId: frame.id } },
  });
  const event = (method: string, params: object) => log.receive({ sessionId: 's', method, params })?.source;
  const parent = { ...frame, url: 'https://parent.test/' };
  const inner = { ...child, url: 'https://child.test/' };
  event('Page.frameNavigated', { frame: parent });
  event('Page.frameNavigated', { frame: inner });
  event('Page.frameDetached', { frameId: child.id, reason: 'remove' });
  event('Page.frameNavigated', { frame: { ...frame, url: 'https://away.test/', loaderId: 'away' } });
  const context = {
    id: 3,
    uniqueId: 'restored',
    name: '',
    origin: 'https://child.test',
    auxData: { frameId: child.id },
  };
  event('Runtime.executionContextCreated', { context });
  send('Runtime.executionContextCreated', { context });
  const activity = () => event('Runtime.consoleAPICalled', { executionContextId: 3 });
  expect(activity()).toBeUndefined();
  emit.mockImplementation((message: Record<string, unknown>) => log.receive(message));
  restore();
  event('Page.frameNavigated', { frame: parent, type: 'BackForwardCacheRestore' });
  readTree.mock.calls[0][1]({ frame: parent, childFrames: [{ frame: inner }] });
  expect(activity()).toEqual(['https://parent.test', 'https://child.test']);
  expect(event('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 3 } })).toEqual(activity());
});
