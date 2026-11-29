import { EventEmitter } from 'node:events';

import type { Browser, CDPSession } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import { failPendingOnDisconnect } from './cdp-session.js';

function fakeSession(send: (method: string) => Promise<unknown>): CDPSession {
  return { send } as unknown as CDPSession;
}

describe('failPendingOnDisconnect', () => {
  it('rejects a command that is in flight when the browser disconnects', async () => {
    const browser = new EventEmitter();
    const session = failPendingOnDisconnect(
      fakeSession(() => new Promise(() => undefined)),
      browser as unknown as Browser,
    );

    const pending = session.send('Network.enable');
    browser.emit('disconnected');

    await expect(pending).rejects.toThrow('Target page, context or browser has been closed');
  });

  it('passes replies and errors through while connected', async () => {
    const browser = new EventEmitter();
    const session = failPendingOnDisconnect(
      fakeSession((method) =>
        method === 'Page.enable' ? Promise.resolve({ ok: true }) : Promise.reject(new Error('nope')),
      ),
      browser as unknown as Browser,
    );

    await expect(session.send('Page.enable')).resolves.toEqual({ ok: true });
    await expect(session.send('Page.disable')).rejects.toThrow('nope');
  });

  it('listens once per browser, however many sessions and commands there are', async () => {
    const browser = new EventEmitter();
    for (let i = 0; i < 20; i++) {
      const session = failPendingOnDisconnect(
        fakeSession(() => Promise.resolve(i)),
        browser as unknown as Browser,
      );
      await session.send('Page.enable');
    }

    expect(browser.listenerCount('disconnected')).toBe(1);
  });

  it('leaves a session without a browser unchanged', () => {
    const send = (): Promise<unknown> => Promise.resolve();
    const session = { send };

    failPendingOnDisconnect(session as unknown as CDPSession, null);

    expect(session.send).toBe(send);
  });
});
