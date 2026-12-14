import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type * as InteractionModule from './actions/interaction.js';
import type * as ScreenshotModule from './capture/screenshot.js';
import type * as ChromeModule from './chrome-launcher.js';
import type * as ConnectionModule from './connection.js';
import { BrowserTabNotFoundError } from './errors.js';
import type { HttpCredentials } from './types.js';

const {
  mockCloseAdapter,
  mockLaunchChrome,
  mockStopChrome,
  mockGetPageForTargetId,
  mockResolveActiveTargetId,
  mockPageTargetId,
  mockClickViaPlaywright,
  mockTakeScreenshotViaPlaywright,
} = vi.hoisted(() => ({
  mockCloseAdapter: vi.fn(),
  mockLaunchChrome: vi.fn(),
  mockStopChrome: vi.fn(),
  mockGetPageForTargetId: vi.fn<(opts: { cdpUrl: string; targetId?: string; ssrfPolicy?: unknown }) => Promise<Page>>(),
  mockResolveActiveTargetId:
    vi.fn<
      (
        cdpUrl: string,
        opts?: { preferTargetId?: string; preferUrl?: string; ssrfPolicy?: unknown },
      ) => Promise<string | null>
    >(),
  mockPageTargetId: vi.fn<(page: Page) => Promise<string | null>>(),
  mockClickViaPlaywright: vi.fn<(opts: Record<string, unknown>) => Promise<void>>(),
  mockTakeScreenshotViaPlaywright: vi.fn<(opts: Record<string, unknown>) => Promise<{ buffer: Buffer }>>(),
}));

vi.mock('./connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConnectionModule>();
  return {
    ...actual,
    closePlaywrightBrowserConnection: mockCloseAdapter,
    acquireBrowserConnectionLease: (endpoint: string) => ({
      endpoint,
      signal: new AbortController().signal,
      bind: () => undefined,
      release: async () => {
        await mockCloseAdapter();
        return true;
      },
    }),
    getPageForTargetId: mockGetPageForTargetId,
    resolveActiveTargetId: mockResolveActiveTargetId,
    pageTargetId: mockPageTargetId,
    connectBrowser: () => Promise.resolve({ browser: {}, cdpUrl: 'http://localhost:9222' }),
  };
});

vi.mock('./actions/interaction.js', async (importOriginal) => {
  const actual = await importOriginal<typeof InteractionModule>();
  return {
    ...actual,
    clickViaPlaywright: mockClickViaPlaywright,
  };
});

vi.mock('./capture/screenshot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ScreenshotModule>();
  return {
    ...actual,
    takeScreenshotViaPlaywright: mockTakeScreenshotViaPlaywright,
  };
});

vi.mock('./chrome-launcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChromeModule>()),
  launchChrome: mockLaunchChrome,
  stopChrome: mockStopChrome,
}));

const { CrawlPage, BrowserClaw } = await import('./browser.js');

it('requires an explicit HTTP credential origin and never derives it from the selected page', async () => {
  const setHTTPCredentials = vi.fn().mockResolvedValue(undefined);
  const page = { on: vi.fn(), context: () => ({ setHTTPCredentials }) } as unknown as Page;
  mockGetPageForTargetId.mockResolvedValue(page);
  const handle = new CrawlPage('http://localhost:9222', 'T1');
  const credentials = { username: 'test', password: 'fixture', origin: 'https://example.test:8443' };

  await handle.setHttpCredentials(credentials);
  expect(setHTTPCredentials).toHaveBeenLastCalledWith(credentials);
  await expect(
    handle.setHttpCredentials({ username: 'test', password: 'fixture' } as unknown as HttpCredentials),
  ).rejects.toThrow('explicit HTTP(S) origin');
  for (const origin of ['', 'file:///tmp/example', 'https://user@example.test', 'https://example.test/private']) {
    await expect(handle.setHttpCredentials({ ...credentials, origin })).rejects.toThrow('HTTP(S) origin');
  }
  expect(setHTTPCredentials).toHaveBeenCalledTimes(1);
  await handle.setHttpCredentials({ ...credentials, origin: 'https://EXAMPLE.test:443/' });
  expect(setHTTPCredentials).toHaveBeenLastCalledWith({ ...credentials, origin: 'https://example.test' });
  await handle.setHttpCredentials({ clear: true });
  expect(setHTTPCredentials).toHaveBeenLastCalledWith(null);
});

it('shows only the CDP origin when an endpoint is unreachable', async () => {
  const chrome = await import('./chrome-launcher.js');
  const probe = vi.spyOn(chrome, 'checkChromeReachability').mockResolvedValue(false);
  try {
    await expect(BrowserClaw.connect('https://test:fixture@127.0.0.1/provider-key?q=fixture#fragment')).rejects.toThrow(
      /^Cannot connect to Chrome at https:\/\/127\.0\.0\.1\. Is Chrome running with --remote-debugging-port\?$/,
    );
  } finally {
    probe.mockRestore();
  }
});

it('preserves a permissive handle policy through storage, activity, and emulation lookups', async () => {
  const policy = { dangerouslyAllowPrivateNetwork: true };
  const context = {
    newCDPSession: () =>
      Promise.resolve({
        send: () => Promise.resolve({ frameTree: { frame: { loaderId: 'doc', url: 'http://127.0.0.1/' } } }),
        detach: () => Promise.resolve(),
      }),
    cookies: vi.fn().mockResolvedValue([]),
    setOffline: vi.fn().mockResolvedValue(undefined),
  };
  const page = {
    on: vi.fn(),
    off: vi.fn(),
    url: () => 'http://127.0.0.1/',
    mainFrame: () => ({ isDetached: () => false }),
    context: () => context,
    evaluate: vi.fn().mockResolvedValue([]),
  } as unknown as Page;
  mockGetPageForTargetId.mockReset().mockResolvedValue(page);
  const handle = new CrawlPage('http://localhost:9222', 'T1', policy);

  await handle.cookies();
  await handle.storageGet('local');
  await handle.consoleLogs();
  await handle.setOffline(false);

  expect(mockGetPageForTargetId).toHaveBeenCalledTimes(4);
  for (const [lookup] of mockGetPageForTargetId.mock.calls) {
    expect(lookup).toMatchObject({ cdpUrl: 'http://localhost:9222', targetId: 'T1', ssrfPolicy: policy });
  }
});

function launchedChrome(exitCode: number | null = null) {
  return {
    cdpPort: 9222,
    cdpUrl: 'http://127.0.0.1:9222/capability',
    launchMs: 1,
    proc: Object.assign(new EventEmitter(), { exitCode, signalCode: null }),
  };
}

it('stops owned Chrome even when closing its adapter fails', async () => {
  const chrome = launchedChrome();
  const failure = new Error('adapter disconnect timed out');
  mockLaunchChrome.mockResolvedValue(chrome);
  mockStopChrome.mockResolvedValue(undefined);
  mockCloseAdapter.mockRejectedValueOnce(failure);
  const browser = await BrowserClaw.launch();
  await expect(browser.stop()).rejects.toBe(failure);
  expect(mockStopChrome).toHaveBeenCalledWith(chrome);
  expect(browser.telemetry().cleanupOk).toBe(false);
});

it('releases its connection when the browser it launched exits', async () => {
  const chrome = launchedChrome();
  mockLaunchChrome.mockResolvedValue(chrome);
  mockCloseAdapter.mockReset();
  await BrowserClaw.launch();
  expect(mockCloseAdapter).not.toHaveBeenCalled();
  chrome.proc.emit('exit', 1, null);
  expect(mockCloseAdapter).toHaveBeenCalledOnce();
});

it('does not connect to the port of a launched browser that has already exited', async () => {
  const chrome = launchedChrome(1);
  mockLaunchChrome.mockResolvedValue(chrome);
  mockStopChrome.mockReset().mockResolvedValue(undefined);
  await expect(BrowserClaw.launch()).rejects.toThrow('The browser this handle launched has exited.');
  expect(mockStopChrome).toHaveBeenCalledWith(chrome);
});

describe('CrawlPage.reacquire', () => {
  beforeEach(() => {
    mockGetPageForTargetId.mockReset();
    mockResolveActiveTargetId.mockReset();
    mockPageTargetId.mockReset();
  });

  it('threads ssrfPolicy through to resolveActiveTargetId', async () => {
    const policy = { dangerouslyAllowPrivateNetwork: false };
    const fakePage = { url: () => 'https://app.example.test/' } as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(fakePage);
    mockResolveActiveTargetId.mockResolvedValue('t-new');

    const page = new CrawlPage('http://localhost:9222', 't-old', policy);
    await page.reacquire();

    expect(mockResolveActiveTargetId).toHaveBeenCalledTimes(1);
    const args = mockResolveActiveTargetId.mock.calls[0];
    expect(args[0]).toBe('http://localhost:9222');
    expect(args[1]?.ssrfPolicy).toBe(policy);
  });

  it('captures the page URL and passes it as preferUrl', async () => {
    const fakePage = { url: () => 'https://app.example.test/dashboard' } as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(fakePage);
    mockResolveActiveTargetId.mockResolvedValue('t-new');

    const page = new CrawlPage('http://localhost:9222', 't-old');
    await page.reacquire();

    const args = mockResolveActiveTargetId.mock.calls[0];
    expect(args[1]?.preferTargetId).toBe('t-old');
    expect(args[1]?.preferUrl).toBe('https://app.example.test/dashboard');
  });

  it('still recovers when the original target is gone', async () => {
    mockGetPageForTargetId.mockRejectedValue(new BrowserTabNotFoundError());
    mockResolveActiveTargetId.mockResolvedValue('t-new');

    const page = new CrawlPage('http://localhost:9222', 't-gone');
    const recovered = await page.reacquire();

    expect(recovered).toBe('t-new');
    const args = mockResolveActiveTargetId.mock.calls[0];
    expect(args[1]?.preferTargetId).toBe('t-gone');
    expect(args[1]?.preferUrl).toBeUndefined();
  });

  it('does not pass about:blank as preferUrl', async () => {
    const fakePage = { url: () => 'about:blank' } as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(fakePage);
    mockResolveActiveTargetId.mockResolvedValue('t-new');

    const page = new CrawlPage('http://localhost:9222', 't-old');
    await page.reacquire();

    const args = mockResolveActiveTargetId.mock.calls[0];
    expect(args[1]?.preferUrl).toBeUndefined();
  });

  it('throws BrowserTabNotFoundError when no pages are available', async () => {
    mockGetPageForTargetId.mockRejectedValue(new BrowserTabNotFoundError());
    mockResolveActiveTargetId.mockResolvedValue(null);

    const page = new CrawlPage('http://localhost:9222', 't-old');
    await expect(page.reacquire()).rejects.toBeInstanceOf(BrowserTabNotFoundError);
  });
});

describe('CrawlPage.refreshTargetId', () => {
  beforeEach(() => {
    mockGetPageForTargetId.mockReset();
    mockResolveActiveTargetId.mockReset();
    mockPageTargetId.mockReset();
  });

  it('threads ssrfPolicy through to getPageForTargetId on the happy path', async () => {
    const policy = { dangerouslyAllowPrivateNetwork: false };
    const fakePage = {} as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(fakePage);
    mockPageTargetId.mockResolvedValue('t-old');

    const page = new CrawlPage('http://localhost:9222', 't-old', policy);
    await page.refreshTargetId();

    expect(mockGetPageForTargetId).toHaveBeenCalledWith({
      cdpUrl: 'http://localhost:9222',
      targetId: 't-old',
      ssrfPolicy: policy,
    });
  });

  it('threads ssrfPolicy through to resolveActiveTargetId on the active fallback', async () => {
    const policy = { dangerouslyAllowPrivateNetwork: false };
    mockGetPageForTargetId.mockRejectedValue(new BrowserTabNotFoundError());
    mockResolveActiveTargetId.mockResolvedValue('t-new');

    const page = new CrawlPage('http://localhost:9222', 't-old', policy);
    await page.refreshTargetId({ fallback: 'active' });

    expect(mockResolveActiveTargetId).toHaveBeenCalledWith('http://localhost:9222', { ssrfPolicy: policy });
  });

  it('rethrows when no fallback is requested', async () => {
    mockGetPageForTargetId.mockRejectedValue(new BrowserTabNotFoundError('gone'));

    const page = new CrawlPage('http://localhost:9222', 't-old');
    await expect(page.refreshTargetId()).rejects.toBeInstanceOf(BrowserTabNotFoundError);
  });
});

describe('CrawlPage click — AbortSignal forwarding', () => {
  beforeEach(() => {
    mockClickViaPlaywright.mockReset();
    mockClickViaPlaywright.mockResolvedValue(undefined);
  });

  it('forwards the signal from click(ref, { signal }) to clickViaPlaywright', async () => {
    const controller = new AbortController();
    const page = new CrawlPage('http://localhost:9222', 't-1');

    await page.click('e4', { signal: controller.signal });

    expect(mockClickViaPlaywright).toHaveBeenCalledTimes(1);
    expect(mockClickViaPlaywright.mock.calls[0]?.[0]).toMatchObject({
      ref: 'e4',
      signal: controller.signal,
    });
  });

  it('forwards the signal from clickBySelector(selector, { signal }) to clickViaPlaywright', async () => {
    const controller = new AbortController();
    const page = new CrawlPage('http://localhost:9222', 't-1');

    await page.clickBySelector('button.submit', { signal: controller.signal });

    expect(mockClickViaPlaywright).toHaveBeenCalledTimes(1);
    expect(mockClickViaPlaywright.mock.calls[0]?.[0]).toMatchObject({
      selector: 'button.submit',
      signal: controller.signal,
    });
  });

  it('passes signal: undefined when omitted', async () => {
    const page = new CrawlPage('http://localhost:9222', 't-1');

    await page.click('e4');

    expect(mockClickViaPlaywright).toHaveBeenCalledTimes(1);
    expect(mockClickViaPlaywright.mock.calls[0]?.[0]).toMatchObject({ signal: undefined });
  });
});

describe('CrawlPage.screenshot — timeoutMs forwarding', () => {
  beforeEach(() => {
    mockTakeScreenshotViaPlaywright.mockReset();
    mockTakeScreenshotViaPlaywright.mockResolvedValue({ buffer: Buffer.from('') });
  });

  it('forwards timeoutMs to takeScreenshotViaPlaywright', async () => {
    const page = new CrawlPage('http://localhost:9222', 't-1');
    await page.screenshot({ timeoutMs: 5000 });
    expect(mockTakeScreenshotViaPlaywright).toHaveBeenCalledTimes(1);
    expect(mockTakeScreenshotViaPlaywright.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: 5000 });
  });

  it('passes timeoutMs: undefined when omitted', async () => {
    const page = new CrawlPage('http://localhost:9222', 't-1');
    await page.screenshot();
    expect(mockTakeScreenshotViaPlaywright).toHaveBeenCalledTimes(1);
    expect(mockTakeScreenshotViaPlaywright.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: undefined });
  });
});

describe('CrawlPage.snapshot scope validation', () => {
  const page = () => new CrawlPage('http://localhost:9222', 'T1');

  it.each([
    [{ scope: 'page' as never }, 'Unknown snapshot scope "page": use "full_page", "viewport" or "subtree".'],
    [
      { root: 'e3', scope: 'viewport' as const },
      'root lists one element\'s subtree; it cannot be combined with scope "viewport".',
    ],
    [{ scope: 'subtree' as const }, 'scope "subtree" needs a root ref, e.g. { root: "e12" }.'],
    [{ root: 'f1e3' }, 'root must be a ref from an earlier snapshot, like "e12" (got "f1e3").'],
    [
      { root: 'e3', mode: 'role' as const, selector: 'main' },
      'root cannot be combined with selector or frameSelector.',
    ],
    [
      { scope: 'viewport' as const, mode: 'role' as const },
      'scope "viewport" needs the default aria snapshot; role mode supports "full_page" and "subtree".',
    ],
    [
      { locators: true, mode: 'role' as const },
      'locators needs the default aria snapshot; role mode does not print locator hints.',
    ],
  ])('rejects %j before touching the browser', async (options, message) => {
    mockGetPageForTargetId.mockClear();
    await expect(page().snapshot(options)).rejects.toThrow(message);
    expect(mockGetPageForTargetId).not.toHaveBeenCalled();
  });
});
