import type { Browser, BrowserContext, CDPSession, Frame, Page } from 'playwright-core';

type Reject = (error: Error) => void;

const pendingByBrowser = new WeakMap<Browser, Set<Reject>>();

function pendingFor(browser: Browser): Set<Reject> {
  const existing = pendingByBrowser.get(browser);
  if (existing) return existing;
  const pending = new Set<Reject>();
  pendingByBrowser.set(browser, pending);
  browser.once('disconnected', () => {
    const error = new Error('Target page, context or browser has been closed');
    for (const reject of pending) reject(error);
    pending.clear();
  });
  return pending;
}

// Playwright never settles a CDPSession command that is in flight when the connection drops.
export function failPendingOnDisconnect(session: CDPSession, browser: Browser | null): CDPSession {
  if (browser === null) return session;
  const pending = pendingFor(browser);
  const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
  session.send = ((method: string, params?: object) =>
    new Promise<unknown>((resolve, reject) => {
      pending.add(reject);
      void send(method, params)
        .then(resolve, reject)
        .finally(() => pending.delete(reject));
    })) as CDPSession['send'];
  return session;
}

export async function newPageCdpSession(page: Page, target: Page | Frame = page): Promise<CDPSession> {
  const context = page.context();
  const browser = typeof (context as Partial<BrowserContext>).browser === 'function' ? context.browser() : null;
  return failPendingOnDisconnect(await context.newCDPSession(target), browser);
}
