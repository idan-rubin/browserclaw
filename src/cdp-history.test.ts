import { expect, it, vi } from 'vitest';

import { createHistoryRestore, type FrameTree } from './cdp-history.js';

const frame = { id: 'page', loaderId: 'restore' };
const child = { id: 'child', loaderId: 'inner', parentId: frame.id };
const tree = { frame, childFrames: [{ frame: child }] };
const world = '__playwright_utility_world_test';

function setup() {
  const emit = vi.fn();
  const resetRefs = vi.fn();
  const readTree = vi.fn<(session: string, receive: (tree: FrameTree | undefined) => void) => void>();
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
  return { send, restore, emit, resetRefs, readTree };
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
