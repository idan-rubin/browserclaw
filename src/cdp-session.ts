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

// Playwright never settles a CDPSession call that is in flight when the connection drops.
function rejectOnDisconnect<T>(browser: Browser, operation: Promise<T>): Promise<T> {
  const pending = pendingFor(browser);
  return new Promise<T>((resolve, reject) => {
    pending.add(reject);
    void operation.then(resolve, reject).finally(() => pending.delete(reject));
  });
}

export function failPendingOnDisconnect(session: CDPSession, browser: Browser | null): CDPSession {
  if (browser === null) return session;
  const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
  const detach = session.detach.bind(session);
  session.send = ((method: string, params?: object) =>
    rejectOnDisconnect(browser, send(method, params))) as CDPSession['send'];
  session.detach = () => rejectOnDisconnect(browser, detach());
  return session;
}

export async function newPageCdpSession(page: Page, target: Page | Frame = page): Promise<CDPSession> {
  const context = page.context();
  const browser = typeof (context as Partial<BrowserContext>).browser === 'function' ? context.browser() : null;
  if (browser === null) return await context.newCDPSession(target);
  return failPendingOnDisconnect(await rejectOnDisconnect(browser, context.newCDPSession(target)), browser);
}
