import { inspect } from 'node:util';

import type { Browser, Page } from 'playwright-core';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type * as ConnectionModule from '../connection.js';
import { NavigationTimeoutError } from '../errors.js';
import type * as SecurityModule from '../security.js';

const {
  mockConnectBrowser,
  mockGetPageForTargetId,
  mockForceDisconnect,
  mockObserveContext,
  mockEnsurePageState,
  mockClearBlockedPageRef,
  mockClearBlockedTarget,
  mockPageTargetId,
  mockGetStealthEnabledForCdpUrl,
  mockAssertBrowserNavigationAllowed,
  mockAssertBrowserNavigationResultAllowed,
  mockAssertBrowserNavigationRedirectChainAllowed,
} = vi.hoisted(() => ({
  mockConnectBrowser: vi.fn<() => Promise<{ browser: Browser; cdpUrl: string }>>(),
  mockGetPageForTargetId: vi.fn<() => Promise<Page>>(),
  mockForceDisconnect: vi.fn().mockResolvedValue(undefined),
  mockObserveContext: vi.fn().mockResolvedValue(undefined),
  mockEnsurePageState: vi.fn().mockReturnValue({}),
  mockClearBlockedPageRef: vi.fn(),
  mockClearBlockedTarget: vi.fn(),
  mockPageTargetId: vi.fn<(page: FakePage) => Promise<string | null>>().mockResolvedValue('t-new'),
  mockGetStealthEnabledForCdpUrl: vi.fn().mockReturnValue(false),
  mockAssertBrowserNavigationAllowed: vi.fn().mockResolvedValue(undefined),
  mockAssertBrowserNavigationResultAllowed: vi.fn().mockResolvedValue(undefined),
  mockAssertBrowserNavigationRedirectChainAllowed: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConnectionModule>();
  return {
    ...actual,
    connectBrowser: mockConnectBrowser,
    getPageForTargetId: mockGetPageForTargetId,
    forceDisconnectPlaywrightConnection: mockForceDisconnect,
    observeContext: mockObserveContext,
    ensurePageState: mockEnsurePageState,
    clearBlockedPageRef: mockClearBlockedPageRef,
    clearBlockedTarget: mockClearBlockedTarget,
    pageTargetId: mockPageTargetId,
    getStealthEnabledForCdpUrl: mockGetStealthEnabledForCdpUrl,
  };
});

vi.mock('../security.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SecurityModule>();
  return {
    ...actual,
    assertBrowserNavigationAllowed: mockAssertBrowserNavigationAllowed,
    assertBrowserNavigationResultAllowed: mockAssertBrowserNavigationResultAllowed,
    assertBrowserNavigationRedirectChainAllowed: mockAssertBrowserNavigationRedirectChainAllowed,
  };
});

vi.mock('../page-target.js', () => ({
  pageTargetId: mockPageTargetId,
  pageTargetInfo: async (page: FakePage) => {
    const targetId = await mockPageTargetId(page);
    return targetId === null ? null : { targetId, title: 'browser-owned title' };
  },
}));

const {
  createPageViaPlaywright,
  assertPageNavigationCompletedSafely,
  listPagesViaPlaywright,
  navigateViaPlaywright,
  waitForTabViaPlaywright,
} = await import('./navigation.js');
const { createFakeNavigationFence } = await import('./navigation-fence.test-support.js');
const { InvalidBrowserNavigationUrlError } = await import('../security.js');

interface FakePage {
  goto: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  context: () => unknown;
  url: () => string;
  title: () => Promise<string>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  waitForEvent: ReturnType<typeof vi.fn>;
  mainFrame: () => unknown;
  isClosed: () => boolean;
}

function buildFakePage(overrides: Partial<FakePage> = {}): FakePage {
  const fence = createFakeNavigationFence({ url: () => 'https://example.test/' });
  return {
    goto: vi.fn().mockResolvedValue({ request: () => ({ redirectedFrom: () => null }) }),
    close: vi.fn().mockResolvedValue(undefined),
    context: () => ({ newCDPSession: fence.newCDPSession }),
    url: () => 'https://example.test/',
    title: () => Promise.resolve('ok'),
    on: vi.fn(),
    off: vi.fn(),
    once: vi.fn(),
    waitForEvent: vi.fn(),
    mainFrame: () => ({}),
    isClosed: () => false,
    ...overrides,
  };
}

interface FakeContext {
  newPage: ReturnType<typeof vi.fn>;
}

describe('navigateViaPlaywright on a page that keeps requesting documents', () => {
  it('returns once the navigation commits', async () => {
    const fence = createFakeNavigationFence({ url: () => 'https://example.test/' });
    const page = buildFakePage({
      context: () => ({ newCDPSession: fence.newCDPSession }),
      goto: vi.fn(
        () => new Promise((resolve) => setTimeout(resolve, 30, { request: () => ({ redirectedFrom: () => null }) })),
      ),
    });
    mockGetPageForTargetId.mockReset();
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    mockAssertBrowserNavigationAllowed.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 40)));
    const stream = setInterval(() => void fence.pauseDocument('https://example.test/stream'), 5);
    try {
      const navigated = navigateViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        targetId: 'T1',
        url: 'https://example.test/',
      }).catch((error: unknown) => error);
      const outcome = await Promise.race([
        navigated,
        new Promise<string>((resolve) => setTimeout(resolve, 1500, 'still waiting')),
      ]);
      expect(outcome).toEqual({ url: 'https://example.test/' });
    } finally {
      clearInterval(stream);
      mockAssertBrowserNavigationAllowed.mockReset();
      mockAssertBrowserNavigationAllowed.mockResolvedValue(undefined);
    }
  });
});

describe('navigateViaPlaywright retry ownership', () => {
  it('keeps the owning page and connection policy when retrying a detached navigation', async () => {
    const origin = buildFakePage({ goto: vi.fn().mockRejectedValue(new Error('Frame has been detached')) });
    const replacement = buildFakePage();
    mockGetPageForTargetId.mockReset();
    mockGetPageForTargetId
      .mockResolvedValueOnce(origin as unknown as Page)
      .mockResolvedValueOnce(replacement as unknown as Page);
    mockForceDisconnect.mockClear();
    mockEnsurePageState.mockReturnValue({ downloadWaiterDepth: 1 });
    mockAssertBrowserNavigationAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationResultAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationRedirectChainAllowed.mockResolvedValue(undefined);
    const cdpUrl = 'http://localhost:9222';
    const ssrfPolicy = { allowedHostnames: ['localhost'] };
    try {
      await expect(
        navigateViaPlaywright({
          cdpUrl,
          targetId: 'T1',
          url: 'https://example.test/',
          ssrfPolicy,
          allowInternal: true,
        }),
      ).resolves.toEqual({ url: 'https://example.test/' });
      expect(mockForceDisconnect).toHaveBeenCalledOnce();
      expect(mockForceDisconnect).toHaveBeenCalledWith(
        expect.objectContaining({ page: origin, targetId: 'T1', ssrfPolicy }),
      );
      for (const call of [1, 2]) {
        expect(mockGetPageForTargetId).toHaveBeenNthCalledWith(call, {
          cdpUrl,
          targetId: 'T1',
          cdpPolicy: ssrfPolicy,
          ssrfPolicy: { ...ssrfPolicy, dangerouslyAllowPrivateNetwork: true },
        });
      }
      expect(replacement.goto).toHaveBeenCalledOnce();
    } finally {
      mockEnsurePageState.mockReturnValue({});
    }
  });
});

describe('navigateViaPlaywright stop-loading scope', () => {
  const stopsAfterFailedNavigation = async (error: Error): Promise<number> => {
    const fence = createFakeNavigationFence({ url: () => 'https://example.test/' });
    const page = buildFakePage({
      goto: vi.fn().mockRejectedValue(error),
      context: () => ({ newCDPSession: fence.newCDPSession }),
    });
    mockGetPageForTargetId.mockReset();
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);
    await expect(
      navigateViaPlaywright({ cdpUrl: 'http://localhost:9222', targetId: 'T1', url: 'https://example.test/next' }),
    ).rejects.toSatisfy((thrown: unknown) =>
      thrown instanceof NavigationTimeoutError
        ? thrown.cause === undefined
        : (thrown as Error).message === error.message,
    );
    return fence.stops();
  };

  it('stops loading when its own navigation timed out and reports it as uncommitted', async () => {
    const timeout = Object.assign(new Error('page.goto: Timeout 1000ms exceeded.'), { name: 'TimeoutError' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await stopsAfterFailedNavigation(timeout)).toBe(1);
  });

  it('leaves loading alone when the navigation failed because another one replaced it', async () => {
    const replaced = new Error('page.goto: net::ERR_ABORTED at https://example.test/next');
    expect(await stopsAfterFailedNavigation(replaced)).toBe(0);
  });
});

interface FakeBrowser {
  contexts: () => FakeContext[];
  newContext: ReturnType<typeof vi.fn>;
}

function buildFakeBrowser(page: FakePage): { browser: FakeBrowser; context: FakeContext } {
  const context: FakeContext = {
    newPage: vi.fn().mockResolvedValue(page),
  };
  const browser: FakeBrowser = {
    contexts: () => [context],
    newContext: vi.fn().mockResolvedValue(context),
  };
  return { browser, context };
}

describe('createPageViaPlaywright leak prevention', () => {
  beforeEach(() => {
    mockConnectBrowser.mockReset();
    mockObserveContext.mockClear();
    mockEnsurePageState.mockClear();
    mockClearBlockedPageRef.mockClear();
    mockClearBlockedTarget.mockClear();
    mockPageTargetId.mockReset();
    mockPageTargetId.mockResolvedValue('t-new');
    mockAssertBrowserNavigationAllowed.mockReset();
    mockAssertBrowserNavigationAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationResultAllowed.mockReset();
    mockAssertBrowserNavigationResultAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationRedirectChainAllowed.mockReset();
    mockAssertBrowserNavigationRedirectChainAllowed.mockResolvedValue(undefined);
  });

  it('does not allocate a tab when URL preflight policy denies the URL', async () => {
    const page = buildFakePage();
    const { browser, context } = buildFakeBrowser(page);
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    mockAssertBrowserNavigationAllowed.mockRejectedValue(
      new InvalidBrowserNavigationUrlError('Navigation blocked: example denial'),
    );

    await expect(
      createPageViaPlaywright({ cdpUrl: 'http://localhost:9222', url: 'https://blocked.example/' }),
    ).rejects.toThrow(/example denial/);

    // The fix: preflight runs before connectBrowser, so neither connection nor
    // tab allocation happens.
    expect(mockConnectBrowser).not.toHaveBeenCalled();
    expect(context.newPage).not.toHaveBeenCalled();
    expect(page.close).not.toHaveBeenCalled();
  });

  it('closes the freshly-created tab when navigation throws', async () => {
    const page = buildFakePage({
      goto: vi.fn().mockRejectedValue(new Error('net::ERR_NAME_NOT_RESOLVED')),
    });
    const { browser, context } = buildFakeBrowser(page);
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });

    await expect(
      createPageViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        url: 'https://no-such-host.invalid/',
      }),
    ).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);

    expect(context.newPage).toHaveBeenCalledTimes(1);
    // Tab must be closed so we don't leak a chrome-error://chromewebdata/ page.
    expect(page.close).toHaveBeenCalled();
  });

  it('reports an open timeout against the tab it closed', async () => {
    const timeout = Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
    const page = buildFakePage({ goto: vi.fn().mockRejectedValue(timeout), url: () => 'about:blank' });
    const { browser } = buildFakeBrowser(page);
    mockConnectBrowser.mockResolvedValue({ browser: browser as unknown as Browser, cdpUrl: 'http://localhost:9222' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const error: unknown = await createPageViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      url: 'https://slow.example/',
    }).catch((caught: unknown) => caught);

    expect(page.close).toHaveBeenCalled();
    expect(error).toBeInstanceOf(NavigationTimeoutError);
    expect(error).toMatchObject({ action: 'open', committed: false, currentUrl: '', readyState: 'unknown' });
    expect((error as Error).message).toContain('the new tab was closed');
    expect((error as Error).message).not.toContain('still on');
    expect((error as Error).message).not.toContain('timeoutMs');
    expect((error as NavigationTimeoutError).cause).toBeUndefined();
  });

  it('keeps URL secrets out of a navigation timeout error', async () => {
    const secretUrl = 'https://agent:hunter2@slow.example/inbox?token=s3cr3t#fragment-k3y';
    const timeout = Object.assign(new Error(`page.goto: Timeout 30000ms exceeded. navigating to "${secretUrl}"`), {
      name: 'TimeoutError',
    });
    const fence = createFakeNavigationFence({ url: () => secretUrl });
    const page = buildFakePage({
      goto: vi.fn().mockRejectedValue(timeout),
      url: () => secretUrl,
      context: () => ({ newCDPSession: fence.newCDPSession }),
    });
    mockGetPageForTargetId.mockReset();
    mockGetPageForTargetId.mockResolvedValue(page as unknown as Page);

    const error: unknown = await navigateViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      targetId: 'T1',
      url: secretUrl,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NavigationTimeoutError);
    const shown = inspect(error, { depth: 10 });
    for (const secret of ['hunter2', 's3cr3t', 'fragment-k3y']) expect(shown).not.toContain(secret);
  });

  it('opens a tab with the private navigation override scoped to the page', async () => {
    const page = buildFakePage();
    const { browser } = buildFakeBrowser(page);
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });

    const tab = await createPageViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      url: 'https://example.test/',
      allowInternal: true,
    });

    expect(mockConnectBrowser).toHaveBeenCalledWith('http://localhost:9222', undefined, undefined, {
      stealth: undefined,
    });
    expect(mockAssertBrowserNavigationAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } }),
    );
    expect(tab.targetId).toBe('t-new');
    expect(page.close).not.toHaveBeenCalled();
  });
});

describe('assertPageNavigationCompletedSafely policy denial', () => {
  beforeEach(() => {
    mockAssertBrowserNavigationResultAllowed.mockReset();
    mockAssertBrowserNavigationResultAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationRedirectChainAllowed.mockReset();
    mockAssertBrowserNavigationRedirectChainAllowed.mockResolvedValue(undefined);
  });

  it('does not close the page on policy denial (read-only assertion)', async () => {
    const page = buildFakePage({ url: () => 'https://blocked.example/' });
    mockAssertBrowserNavigationResultAllowed.mockRejectedValue(
      new InvalidBrowserNavigationUrlError('Navigation blocked: example denial'),
    );

    await expect(
      assertPageNavigationCompletedSafely({
        cdpUrl: 'http://localhost:9222',
        page: page as never,
        response: null,
      }),
    ).rejects.toThrow(/example denial/);

    expect(page.close).not.toHaveBeenCalled();
  });
});

describe('listPagesViaPlaywright browser-internal filter', () => {
  beforeEach(() => {
    mockConnectBrowser.mockReset();
    mockPageTargetId.mockReset();
    mockAssertBrowserNavigationAllowed.mockReset();
    mockAssertBrowserNavigationAllowed.mockResolvedValue(undefined);
    mockAssertBrowserNavigationResultAllowed.mockReset();
    mockAssertBrowserNavigationResultAllowed.mockResolvedValue(undefined);
  });

  function pageWithUrl(url: string): FakePage {
    return buildFakePage({ url: () => url });
  }

  it('filters out browser-internal and extension pages from listings', async () => {
    const realPage = pageWithUrl('https://example.test/');
    const chromePage = pageWithUrl('chrome://settings/');
    const devtoolsPage = pageWithUrl('devtools://devtools/bundled/inspector.html');
    const edgePage = pageWithUrl('edge://flags/');
    const extensionPage = pageWithUrl('chrome-extension://example/options.html');
    const extensionNewtab = pageWithUrl('chrome-extension://newtab/');
    const context = { pages: () => [realPage, chromePage, devtoolsPage, edgePage, extensionPage, extensionNewtab] };
    const browser = { contexts: () => [context] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });

    const calls = new Map<FakePage, string>([
      [realPage, 't-real'],
      [chromePage, 't-chrome'],
      [devtoolsPage, 't-devtools'],
      [edgePage, 't-edge'],
      [extensionPage, 't-extension'],
      [extensionNewtab, 't-extension-newtab'],
    ]);
    mockPageTargetId.mockImplementation((p: FakePage) => Promise.resolve(calls.get(p) ?? ''));

    const tabs = await listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222' });
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.targetId).toBe('t-real');
    expect(tabs[0]?.url).toBe('https://example.test/');
    expect(tabs[0]?.title).toBe('browser-owned title');
  });

  it('keeps default new-tab pages in the listing across vendors', async () => {
    const chromeNewtab = pageWithUrl('chrome://newtab/');
    const chromeNtp = pageWithUrl('chrome://new-tab-page/');
    const edgeNewtab = pageWithUrl('edge://newtab/');
    const braveNewtab = pageWithUrl('brave://newtab/');
    const settings = pageWithUrl('chrome://settings/');
    const real = pageWithUrl('https://example.test/');
    const context = { pages: () => [chromeNewtab, chromeNtp, edgeNewtab, braveNewtab, settings, real] };
    const browser = { contexts: () => [context] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    const calls = new Map<FakePage, string>([
      [chromeNewtab, 't-cnt'],
      [chromeNtp, 't-cntp'],
      [edgeNewtab, 't-enewtab'],
      [braveNewtab, 't-bnewtab'],
      [settings, 't-settings'],
      [real, 't-real'],
    ]);
    mockPageTargetId.mockImplementation((p: FakePage) => Promise.resolve(calls.get(p) ?? ''));

    const tabs = await listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222' });
    expect(tabs.map((t) => t.targetId)).toEqual(['t-cnt', 't-cntp', 't-enewtab', 't-bnewtab', 't-real']);
  });

  it.each(['http://169.254.169.254/latest/meta-data/', 'file:///etc/hosts'])(
    'lists a tab at %s, which the policy blocks, without its title or address',
    async (blockedUrl) => {
      const blockedPage = pageWithUrl(blockedUrl);
      const realPage = pageWithUrl('https://example.test/');
      const browser = { contexts: () => [{ pages: () => [blockedPage, realPage] }] };
      mockConnectBrowser.mockResolvedValue({
        browser: browser as unknown as Browser,
        cdpUrl: 'http://localhost:9222',
      });
      mockPageTargetId.mockImplementation((p: FakePage) => Promise.resolve(p === blockedPage ? 't-blocked' : 't-real'));
      mockAssertBrowserNavigationAllowed.mockImplementation((opts: { url: string }) =>
        opts.url === blockedUrl ? Promise.reject(new InvalidBrowserNavigationUrlError('blocked')) : Promise.resolve(),
      );
      const ssrfPolicy = { dangerouslyAllowPrivateNetwork: false };

      const tabs = await listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222', ssrfPolicy });
      expect(tabs).toEqual([
        { targetId: 't-blocked', title: '', url: '', type: 'page' },
        { targetId: 't-real', title: 'browser-owned title', url: 'https://example.test/', type: 'page' },
      ]);
      expect(mockAssertBrowserNavigationAllowed).toHaveBeenCalledWith(
        expect.objectContaining({ url: blockedUrl, ssrfPolicy }),
      );
    },
  );

  it('lists a blank tab without checking its address', async () => {
    const browser = { contexts: () => [{ pages: () => [pageWithUrl('about:blank')] }] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    mockPageTargetId.mockResolvedValue('t-blank');
    mockAssertBrowserNavigationAllowed.mockRejectedValue(new InvalidBrowserNavigationUrlError('blocked'));

    await expect(listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222' })).resolves.toEqual([
      { targetId: 't-blank', title: 'browser-owned title', url: 'about:blank', type: 'page' },
    ]);
  });

  it('fails the listing when a tab address cannot be checked', async () => {
    const browser = { contexts: () => [{ pages: () => [pageWithUrl('https://example.test/')] }] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    mockPageTargetId.mockResolvedValue('t-real');
    mockAssertBrowserNavigationAllowed.mockRejectedValue(new Error('policy check failed'));

    await expect(listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222' })).rejects.toThrow('policy check failed');
  });

  it('checks only matching tabs and skips a denied match', async () => {
    const unrelated = pageWithUrl('https://other.test/');
    const denied = pageWithUrl('https://blocked.test/orders');
    const allowed = pageWithUrl('https://allowed.test/orders');
    const browser = { contexts: () => [{ pages: () => [unrelated, denied, allowed] }] };
    mockConnectBrowser.mockResolvedValue({ browser: browser as unknown as Browser, cdpUrl: 'test' });
    mockPageTargetId.mockImplementation((page) => Promise.resolve(page === allowed ? 'allowed' : 'other'));
    mockAssertBrowserNavigationAllowed.mockImplementation(({ url }: { url: string }) => {
      if (url === denied.url()) throw new InvalidBrowserNavigationUrlError('blocked');
      return Promise.resolve();
    });
    const tab = await waitForTabViaPlaywright({
      cdpUrl: 'test',
      urlContains: '/orders',
      titleContains: 'browser-owned',
    });
    expect(tab.targetId).toBe('allowed');
    expect(mockPageTargetId).not.toHaveBeenCalledWith(unrelated);
    expect(mockAssertBrowserNavigationAllowed).toHaveBeenCalledTimes(2);
    expect(mockAssertBrowserNavigationAllowed).toHaveBeenCalledWith(expect.objectContaining({ url: allowed.url() }));
  });

  it('stops waiting for a tab at its deadline while a tab address is still being checked', async () => {
    const browser = { contexts: () => [{ pages: () => [pageWithUrl('https://example.test/')] }] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    mockPageTargetId.mockResolvedValue('t-real');
    const slowCheck = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1600));
    mockAssertBrowserNavigationAllowed.mockImplementation(slowCheck);
    mockAssertBrowserNavigationResultAllowed.mockImplementation(slowCheck);
    vi.useFakeTimers();
    try {
      const outcome = expect(
        waitForTabViaPlaywright({ cdpUrl: 'http://localhost:9222', urlContains: 'example.test', timeoutMs: 1000 }),
      ).rejects.toThrow('Timed out waiting for tab: url contains "example.test"');
      await vi.advanceTimersByTimeAsync(1600);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches prefixes case-insensitively and after trimming', async () => {
    const upperChrome = pageWithUrl('  CHROME://VERSION  ');
    const realPage = pageWithUrl('https://example.test/');
    const context = { pages: () => [upperChrome, realPage] };
    const browser = { contexts: () => [context] };
    mockConnectBrowser.mockResolvedValue({
      browser: browser as unknown as Browser,
      cdpUrl: 'http://localhost:9222',
    });
    const calls = new Map<FakePage, string>([
      [upperChrome, 't-up'],
      [realPage, 't-real'],
    ]);
    mockPageTargetId.mockImplementation((p: FakePage) => Promise.resolve(calls.get(p) ?? ''));

    const tabs = await listPagesViaPlaywright({ cdpUrl: 'http://localhost:9222' });
    expect(tabs.map((t) => t.targetId)).toEqual(['t-real']);
  });
});
