import type * as Dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

import type { Browser, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as transport from '../cdp-transport.js';
import * as chrome from '../chrome-launcher.js';
import { BlockedBrowserTargetError, disconnectBrowser, getPageForTargetId, isBlockedPageRef } from '../connection.js';
import * as pageUtils from '../page-utils.js';
import { DEFAULT_DOWNLOAD_DIR } from '../security.js';

import { downloadViaPlaywright, waitForDownloadViaPlaywright } from './download.js';
import { evaluateViaPlaywright } from './evaluate.js';
import { pressKeyViaPlaywright } from './keyboard.js';
import { createFakeNavigationFence } from './navigation-fence.test-support.js';
import { assertInteractionNavigationCompletedSafely, withPageNavigationRequestGuard } from './navigation.js';

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', async (original) => ({ ...(await original<typeof Dns>()), lookup: mocks.lookup }));

const cdpUrl = 'ws://127.0.0.1:39921/devtools/browser/review';
const ssrfPolicy = { requireAllowlistedHostnames: false };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(url = 'about:blank') {
  const native = vi.fn().mockResolvedValue(undefined);
  const frame = {};
  const fence = createFakeNavigationFence({
    url: () => url,
    respond: (method) =>
      method === 'Target.getTargetInfo' ? { targetInfo: { targetId: 'T1', type: 'page', url } } : undefined,
  });
  const context = {
    browser: () => browser,
    pages: () => [page],
    newCDPSession: fence.newCDPSession,
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => url,
    context: () => context,
    isClosed: () => false,
    mainFrame: () => frame,
    keyboard: { press: native },
    evaluate: native,
  }) as unknown as Page;
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context],
    isConnected: () => true,
    close: vi.fn().mockResolvedValue(undefined),
    newBrowserCDPSession: () =>
      Promise.resolve({
        send: () => Promise.resolve({ commandLine: '/test/chrome' }),
        detach: () => Promise.resolve(),
      }),
  }) as unknown as Browser;
  return { page, browser, native, fence };
}

beforeEach(() => {
  mocks.lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  vi.spyOn(pageUtils, 'observeBrowser').mockResolvedValue(undefined);
  vi.spyOn(pageUtils, 'guardHeadlessContext').mockResolvedValue(undefined);
  vi.spyOn(chrome, 'getChromeWebSocketEndpoint').mockResolvedValue({ url: cdpUrl });
});
afterEach(async () => {
  await disconnectBrowser();
  vi.restoreAllMocks();
});

describe('review: real selected-page policy cancellation', () => {
  const actions = {
    evaluate: (signal: AbortSignal) =>
      evaluateViaPlaywright({ cdpUrl, ssrfPolicy, targetId: 'T1', fn: '() => 42', signal }),
    key: (signal: AbortSignal) => pressKeyViaPlaywright({ cdpUrl, ssrfPolicy, targetId: 'T1', key: 'Enter', signal }),
    download: (signal: AbortSignal) =>
      downloadViaPlaywright({
        cdpUrl,
        ssrfPolicy,
        targetId: 'T1',
        ref: 'e1',
        path: join(DEFAULT_DOWNLOAD_DIR, 'review-never-written'),
        signal,
      }),
    waiter: (signal: AbortSignal) => waitForDownloadViaPlaywright({ cdpUrl, ssrfPolicy, targetId: 'T1', signal }),
  };
  it.each(Object.keys(actions) as (keyof typeof actions)[])(
    '%s cancels the first DNS check without dispatch',
    async (name) => {
      const f = fixture(`https://selection-${name}.review.example/`);
      vi.spyOn(transport, 'connectOverPinnedCdp').mockResolvedValue(f.browser);
      const dns = deferred<{ address: string; family: number }[]>();
      mocks.lookup.mockReturnValue(dns.promise);
      const controller = new AbortController();
      const reason = new Error('cancel selected-page DNS');
      const pending = actions[name](controller.signal);
      const settled = vi.fn();
      void pending.then(settled, settled);
      try {
        await vi.waitFor(() => {
          expect(mocks.lookup).toHaveBeenCalled();
        });
        controller.abort(reason);
        await vi.waitFor(
          () => {
            expect(settled).toHaveBeenCalledWith(reason);
          },
          { timeout: 150 },
        );
      } finally {
        dns.resolve([{ address: '93.184.216.34', family: 4 }]);
        await pending.catch(() => undefined);
      }
      expect(f.native).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('retains selected-document validation after abort (private=%s)', async (privateAddress) => {
    const f = fixture(`https://selected-late-${String(privateAddress)}.review.example/`);
    vi.spyOn(transport, 'connectOverPinnedCdp').mockResolvedValue(f.browser);
    const dns = deferred<{ address: string; family: number }[]>();
    mocks.lookup.mockReturnValue(dns.promise);
    const controller = new AbortController();
    const reason = new Error('cancel selected document');
    const pending = getPageForTargetId({ cdpUrl, ssrfPolicy, targetId: 'T1', signal: controller.signal });
    const settled = vi.fn();
    void pending.then(settled, settled);
    try {
      await vi.waitFor(() => {
        expect(mocks.lookup).toHaveBeenCalled();
      });
      controller.abort(reason);
      await vi.waitFor(
        () => {
          expect(settled).toHaveBeenCalledWith(reason);
        },
        { timeout: 150 },
      );
    } finally {
      dns.resolve([{ address: privateAddress ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
      await pending.catch(() => undefined);
    }
    if (privateAddress) {
      await vi.waitFor(() => {
        expect(isBlockedPageRef(cdpUrl, f.page, ssrfPolicy)).toBe(true);
      });
      await expect(getPageForTargetId({ cdpUrl, ssrfPolicy, targetId: 'T1' })).rejects.toBeInstanceOf(
        BlockedBrowserTargetError,
      );
    } else {
      await expect(getPageForTargetId({ cdpUrl, ssrfPolicy, targetId: 'T1' })).resolves.toBe(f.page);
      expect(isBlockedPageRef(cdpUrl, f.page, ssrfPolicy)).toBe(false);
    }
  });
});

describe('review: background preflight security ownership', () => {
  it.each([false, true])('retains a late current-document denial after abort (private=%s)', async (privateAddress) => {
    const f = fixture(`https://late-baseline-${String(privateAddress)}.review.example/`);
    const dns = deferred<{ address: string; family: number }[]>();
    mocks.lookup.mockReturnValue(dns.promise);
    const controller = new AbortController();
    const reason = new Error('cancel pending baseline');
    const pending = assertInteractionNavigationCompletedSafely({
      cdpUrl,
      ssrfPolicy,
      page: f.page,
      previousUrl: f.page.url(),
      signal: controller.signal,
      action: f.native,
    });
    const settled = vi.fn();
    void pending.then(settled, settled);
    try {
      await vi.waitFor(() => {
        expect(mocks.lookup).toHaveBeenCalled();
      });
      controller.abort(reason);
      await vi.waitFor(
        () => {
          expect(settled).toHaveBeenCalledWith(reason);
        },
        { timeout: 150 },
      );
    } finally {
      dns.resolve([{ address: privateAddress ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
      await pending.catch(() => undefined);
    }
    await vi.waitFor(() => {
      expect(isBlockedPageRef(cdpUrl, f.page, ssrfPolicy)).toBe(privateAddress);
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'releases a pre-input abort without awaiting unrelated document DNS (deny=%s)',
    async (deny) => {
      const f = fixture();
      const dns = deferred<{ address: string; family: number }[]>();
      mocks.lookup.mockReturnValue(dns.promise);
      const controller = new AbortController();
      const reason = new Error('cancel before input');
      let document: ReturnType<typeof f.fence.pauseDocument> | undefined;
      const send = f.fence.session.send.getMockImplementation();
      f.fence.session.send.mockImplementation((method, params) => {
        if (method === 'Network.enable' && !document) {
          document = f.fence.pauseDocument(`https://document-${String(deny)}.review.example/`, { subframe: true });
          controller.abort(reason);
        }
        return send?.(method, params) ?? Promise.resolve({});
      });
      const pending = withPageNavigationRequestGuard({
        cdpUrl,
        ssrfPolicy,
        page: f.page,
        signal: controller.signal,
        action: f.native,
      });
      const settled = vi.fn();
      void pending.then(settled, settled);
      try {
        await vi.waitFor(() => {
          expect(mocks.lookup).toHaveBeenCalled();
        });
        await vi.waitFor(
          () => {
            expect(settled).toHaveBeenCalledWith(reason);
          },
          { timeout: 150 },
        );
        expect(f.native).not.toHaveBeenCalled();
      } finally {
        dns.resolve([{ address: deny ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
        await pending.catch(() => undefined);
      }
      expect(await document).toEqual(deny ? { continued: false, errorReason: 'Aborted' } : { continued: true });
    },
  );
});
