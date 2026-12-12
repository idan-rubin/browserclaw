import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';

import { NavigationRaceError } from '../errors.js';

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
  return { read, run, detach, send };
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
