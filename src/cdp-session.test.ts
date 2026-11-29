import { EventEmitter } from 'node:events';

import type { Browser, CDPSession, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import { failPendingOnDisconnect, newPageCdpSession } from './cdp-session.js';

function fakeSession(
  send: (method: string) => Promise<unknown>,
  detach: () => Promise<void> = () => Promise.resolve(),
): CDPSession {
  return { send, detach } as unknown as CDPSession;
}

function fakePage(browser: EventEmitter | undefined, newCDPSession: () => Promise<CDPSession>): Page {
  const context = browser ? { browser: () => browser, newCDPSession } : { newCDPSession };
  return { context: () => context } as unknown as Page;
}

describe('newPageCdpSession', () => {
  it('rejects a session that is still being created when the browser disconnects', async () => {
    const browser = new EventEmitter();
    const pending = newPageCdpSession(fakePage(browser, () => new Promise(() => undefined)));

    browser.emit('disconnected');

    await expect(pending).rejects.toThrow('Target page, context or browser has been closed');
  });

  it('returns a session whose commands fail on disconnect', async () => {
    const browser = new EventEmitter();
    const session = await newPageCdpSession(
      fakePage(browser, () => Promise.resolve(fakeSession(() => new Promise(() => undefined)))),
    );

    const pending = session.send('Network.enable');
    browser.emit('disconnected');

    await expect(pending).rejects.toThrow('Target page, context or browser has been closed');
  });

  it('returns the plain session for a context that has no browser', async () => {
    const plain = fakeSession(() => Promise.resolve('reply'));

    const session = await newPageCdpSession(fakePage(undefined, () => Promise.resolve(plain)));

    expect(session).toBe(plain);
    await expect(session.send('Network.enable')).resolves.toBe('reply');
  });
});

describe('failPendingOnDisconnect', () => {
  it('rejects a detach that is in flight when the browser disconnects', async () => {
    const browser = new EventEmitter();
    const session = failPendingOnDisconnect(
      fakeSession(
        () => Promise.resolve('reply'),
        () => new Promise(() => undefined),
      ),
      browser as unknown as Browser,
    );

    const pending = session.detach();
    browser.emit('disconnected');

    await expect(pending).rejects.toThrow('Target page, context or browser has been closed');
  });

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
