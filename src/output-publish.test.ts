import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';

import { prepareOutputPublisher, retainOutputPublisher } from './output-publish.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

it('keeps one unreferenced publisher until the last browser releases it', () => {
  const first = new AbortController();
  const second = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    disconnect: vi.fn(),
    unref: vi.fn(),
    channel: { unref: vi.fn() },
  });
  spawn.mockReturnValue(child);
  retainOutputPublisher(first.signal, false);
  expect(spawn).not.toHaveBeenCalled();
  retainOutputPublisher(second.signal, true);
  expect(spawn).toHaveBeenCalledOnce();
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.channel.unref).toHaveBeenCalledOnce();
  second.abort();
  prepareOutputPublisher();
  expect(spawn).toHaveBeenCalledOnce();
  expect(child.disconnect).not.toHaveBeenCalled();
  first.abort();
  expect(child.disconnect).toHaveBeenCalledOnce();
});
