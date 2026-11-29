import http from 'node:http';
import https from 'node:https';

import type { Browser, Page } from 'playwright-core';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import * as cdpNetwork from './cdp-network.js';
import {
  BrowserTabNotFoundError,
  BlockedBrowserTargetError,
  acquireBrowserConnectionLease,
  getHeadersWithAuth,
  stripUrlCredentials,
  getDirectAgentForCdp,
  isBlockedTarget,
  markTargetBlocked,
  clearBlockedTarget,
  withNoProxyForCdpUrl,
  getAllPages,
  takeAiSnapshotText,
  pickActiveTargetId,
  isRecoverablePlaywrightDisconnectError,
  isRecoverableStalePageSelectionError,
  isBrowserInternalTargetUrl,
  tryTerminateExecutionViaCdp,
} from './connection.js';
import { BrowserCdpEndpointBlockedError, forgetCdpAuthToken, rememberCdpAuthToken } from './security.js';

describe('browser internal target filtering', () => {
  it.each([
    'chrome-extension://extension/options.html',
    'chrome-extension://newtab/',
    'chrome-extension://new-tab-page/',
  ])('filters extension page %s', (url) => {
    expect(isBrowserInternalTargetUrl(url)).toBe(true);
  });

  it('control: preserves ordinary web pages and supported vendor new tabs', () => {
    expect(isBrowserInternalTargetUrl('https://example.com/')).toBe(false);
    expect(isBrowserInternalTargetUrl('chrome://newtab/')).toBe(false);
    expect(isBrowserInternalTargetUrl('edge://newtab/')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Error classes
// ─────────────────────────────────────────────────────────────────────────────

describe('BrowserTabNotFoundError', () => {
  it('has correct name and default message', () => {
    const err = new BrowserTabNotFoundError();
    expect(err.name).toBe('BrowserTabNotFoundError');
    expect(err.message).toBe('Tab not found');
    expect(err).toBeInstanceOf(Error);
  });

  it('accepts custom message', () => {
    const err = new BrowserTabNotFoundError('Custom tab error');
    expect(err.message).toBe('Custom tab error');
  });
});

describe('BlockedBrowserTargetError', () => {
  it('has correct name and message', () => {
    const err = new BlockedBrowserTargetError();
    expect(err.name).toBe('BlockedBrowserTargetError');
    expect(err.message).toContain('SSRF');
    expect(err).toBeInstanceOf(Error);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getHeadersWithAuth
// ─────────────────────────────────────────────────────────────────────────────

describe('getHeadersWithAuth', () => {
  afterEach(() => {
    forgetCdpAuthToken();
  });

  it('adds the remembered token for the same host and port, over HTTP and WebSocket', () => {
    rememberCdpAuthToken('http://127.0.0.1:9333', 'secret');

    expect(getHeadersWithAuth('http://127.0.0.1:9333/json/list')).toEqual({ Authorization: 'Bearer secret' });
    expect(getHeadersWithAuth('ws://127.0.0.1:9333/devtools/browser/abc')).toEqual({ Authorization: 'Bearer secret' });
  });

  it('never sends the remembered token to another host or port', () => {
    rememberCdpAuthToken('http://127.0.0.1:9333', 'secret');

    expect(getHeadersWithAuth('http://127.0.0.1:9334/json/list')).toEqual({});
    expect(getHeadersWithAuth('http://example.com:9333/json/list')).toEqual({});
    expect(getHeadersWithAuth('http://example.com/json/list')).toEqual({});
  });

  it('keeps an explicit header or URL credentials ahead of the remembered token', () => {
    rememberCdpAuthToken('http://127.0.0.1:9333', 'secret');

    expect(getHeadersWithAuth('http://127.0.0.1:9333', { authorization: 'Bearer other' })).toEqual({
      authorization: 'Bearer other',
    });
    expect(getHeadersWithAuth('http://user:pass@127.0.0.1:9333').Authorization).toMatch(/^Basic /);
  });

  it('prefers a token passed in over the remembered one, and URL credentials over both', () => {
    rememberCdpAuthToken('http://127.0.0.1:9333', 'old');

    expect(getHeadersWithAuth('http://127.0.0.1:9333/json/version', {}, 'new')).toEqual({
      Authorization: 'Bearer new',
    });
    expect(getHeadersWithAuth('http://user:pass@127.0.0.1:9333', {}, 'new').Authorization).toMatch(/^Basic /);
  });

  it('forgets the token when the last handle on the endpoint is released', async () => {
    const lease = acquireBrowserConnectionLease('http://127.0.0.1:9333');
    lease.bind({} as Browser);
    rememberCdpAuthToken('http://127.0.0.1:9333', 'secret');

    await lease.release();

    expect(getHeadersWithAuth('http://127.0.0.1:9333/json/list')).toEqual({});
  });

  it('stops sending the token once it is forgotten', () => {
    rememberCdpAuthToken('http://127.0.0.1:9333', 'secret');
    forgetCdpAuthToken('ws://127.0.0.1:9333');

    expect(getHeadersWithAuth('http://127.0.0.1:9333/json/list')).toEqual({});
  });

  it('returns empty headers for URL without credentials', () => {
    const headers = getHeadersWithAuth('http://localhost:9222');
    expect(headers).toEqual({});
  });

  it('extracts Basic auth from URL credentials', () => {
    const headers = getHeadersWithAuth('http://user:pass@localhost:9222');
    expect(headers.Authorization).toBeDefined();
    expect(headers.Authorization).toMatch(/^Basic /);
    const decoded = Buffer.from(headers.Authorization.replace('Basic ', ''), 'base64').toString();
    expect(decoded).toBe('user:pass');
  });

  it('decodes URL-encoded credentials', () => {
    const headers = getHeadersWithAuth('http://us%40er:p%23ss@localhost:9222');
    const decoded = Buffer.from(headers.Authorization.replace('Basic ', ''), 'base64').toString();
    expect(decoded).toBe('us@er:p#ss');
  });

  it('preserves credentials containing a stray percent that is not a valid escape', () => {
    const headers = getHeadersWithAuth('ws://user:aB3%kQ@localhost:9222/');
    expect(headers.Authorization).toBeDefined();
    const decoded = Buffer.from(headers.Authorization.replace('Basic ', ''), 'base64').toString();
    expect(decoded).toBe('user:aB3%kQ');
  });

  it('handles username without password', () => {
    const headers = getHeadersWithAuth('http://user@localhost:9222');
    expect(headers.Authorization).toBeDefined();
    const decoded = Buffer.from(headers.Authorization.replace('Basic ', ''), 'base64').toString();
    expect(decoded).toBe('user:');
  });

  it('preserves existing base headers', () => {
    const headers = getHeadersWithAuth('http://localhost:9222', { 'X-Custom': 'value' });
    expect(headers['X-Custom']).toBe('value');
  });

  it('does not overwrite existing Authorization header', () => {
    const headers = getHeadersWithAuth('http://user:pass@localhost:9222', {
      Authorization: 'Bearer existing-token',
    });
    expect(headers.Authorization).toBe('Bearer existing-token');
  });

  it('case-insensitive check for existing Authorization', () => {
    const headers = getHeadersWithAuth('http://user:pass@localhost:9222', {
      authorization: 'Bearer token',
    });
    expect(headers.authorization).toBe('Bearer token');
    // Should not add a second Authorization header
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === 'authorization')).toHaveLength(1);
  });

  it('handles invalid URL gracefully', () => {
    const headers = getHeadersWithAuth('not-a-url');
    expect(headers).toEqual({});
  });

  it('does not mutate the input headers object', () => {
    const base = { 'X-Foo': 'bar' };
    const result = getHeadersWithAuth('http://user:pass@localhost:9222', base);
    expect(base).toEqual({ 'X-Foo': 'bar' });
    expect(result).not.toBe(base);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// stripUrlCredentials
// ─────────────────────────────────────────────────────────────────────────────

describe('stripUrlCredentials', () => {
  it('removes userinfo from URL', () => {
    expect(stripUrlCredentials('http://user:pass@localhost:9222/json/list')).toBe('http://localhost:9222/json/list');
  });

  it('returns URL unchanged when no credentials present', () => {
    expect(stripUrlCredentials('http://localhost:9222/json/list')).toBe('http://localhost:9222/json/list');
  });

  it('strips username-only', () => {
    expect(stripUrlCredentials('http://user@localhost:9222/')).toBe('http://localhost:9222/');
  });

  it('returns input unchanged when not a valid URL', () => {
    expect(stripUrlCredentials('not-a-url')).toBe('not-a-url');
  });

  it('preserves query string and fragment', () => {
    expect(stripUrlCredentials('https://u:p@host/path?q=1#frag')).toBe('https://host/path?q=1#frag');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getDirectAgentForCdp
// ─────────────────────────────────────────────────────────────────────────────

describe('getDirectAgentForCdp', () => {
  it('returns http.Agent for http:// loopback URL', () => {
    const agent = getDirectAgentForCdp('http://localhost:9222');
    expect(agent).toBeInstanceOf(http.Agent);
  });

  it('returns http.Agent for ws:// loopback URL', () => {
    const agent = getDirectAgentForCdp('ws://127.0.0.1:9222');
    expect(agent).toBeInstanceOf(http.Agent);
  });

  it('returns https.Agent for https:// loopback URL', () => {
    const agent = getDirectAgentForCdp('https://localhost:9222');
    expect(agent).toBeInstanceOf(https.Agent);
  });

  it('returns https.Agent for wss:// loopback URL', () => {
    const agent = getDirectAgentForCdp('wss://[::1]:9222');
    expect(agent).toBeInstanceOf(https.Agent);
  });

  it('returns undefined for non-loopback URL', () => {
    expect(getDirectAgentForCdp('http://example.com:9222')).toBeUndefined();
    expect(getDirectAgentForCdp('ws://192.168.1.1:9222')).toBeUndefined();
  });

  it('returns undefined for invalid URL', () => {
    expect(getDirectAgentForCdp('not-a-url')).toBeUndefined();
    expect(getDirectAgentForCdp('')).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Blocked Target Management
// ─────────────────────────────────────────────────────────────────────────────

describe('blocked target management', () => {
  const CDP_URL = 'ws://localhost:9222';

  beforeEach(() => {
    // Clear any leftover state
    clearBlockedTarget(CDP_URL, 'target1');
    clearBlockedTarget(CDP_URL, 'target2');
    clearBlockedTarget(CDP_URL, 'target3');
  });

  it('target is not blocked by default', () => {
    expect(isBlockedTarget(CDP_URL, 'target1')).toBe(false);
  });

  it('marks and checks blocked target', () => {
    markTargetBlocked(CDP_URL, 'target1');
    expect(isBlockedTarget(CDP_URL, 'target1')).toBe(true);
    expect(isBlockedTarget(CDP_URL, 'target2')).toBe(false);
  });

  it('clears blocked target', () => {
    markTargetBlocked(CDP_URL, 'target1');
    clearBlockedTarget(CDP_URL, 'target1');
    expect(isBlockedTarget(CDP_URL, 'target1')).toBe(false);
  });

  it('ignores empty targetId', () => {
    markTargetBlocked(CDP_URL, '');
    expect(isBlockedTarget(CDP_URL, '')).toBe(false);
  });

  it('ignores undefined targetId', () => {
    markTargetBlocked(CDP_URL, undefined);
    expect(isBlockedTarget(CDP_URL, undefined)).toBe(false);
  });

  it('ignores whitespace-only targetId', () => {
    markTargetBlocked(CDP_URL, '   ');
    expect(isBlockedTarget(CDP_URL, '   ')).toBe(false);
  });

  it('targets are scoped to cdpUrl', () => {
    markTargetBlocked('ws://localhost:9222', 'target1');
    expect(isBlockedTarget('ws://localhost:9222', 'target1')).toBe(true);
    expect(isBlockedTarget('ws://localhost:9223', 'target1')).toBe(false);
  });

  it('normalizes cdpUrl trailing slashes', () => {
    markTargetBlocked('ws://localhost:9222/', 'target1');
    expect(isBlockedTarget('ws://localhost:9222', 'target1')).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// withNoProxyForCdpUrl
// ─────────────────────────────────────────────────────────────────────────────

describe('withNoProxyForCdpUrl', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  beforeEach(() => {
    savedEnv.HTTP_PROXY = process.env.HTTP_PROXY;
    savedEnv.HTTPS_PROXY = process.env.HTTPS_PROXY;
    savedEnv.NO_PROXY = process.env.NO_PROXY;
    savedEnv.no_proxy = process.env.no_proxy;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('passes through directly for non-loopback URLs', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    let called = false;
    await withNoProxyForCdpUrl('ws://example.com:9222', () => {
      called = true;
      return Promise.resolve('result');
    });
    expect(called).toBe(true);
  });

  it('passes through directly when no proxy configured', async () => {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.ALL_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;
    delete process.env.all_proxy;
    const result = await withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.resolve(42));
    expect(result).toBe(42);
  });

  it('sets NO_PROXY for loopback URLs when proxy configured', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    let noProxyDuringFn: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      noProxyDuringFn = process.env.NO_PROXY;
      return Promise.resolve();
    });
    expect(noProxyDuringFn).toContain('localhost');
    expect(noProxyDuringFn).toContain('127.0.0.1');
    expect(noProxyDuringFn).toContain('[::1]');
  });

  it('restores NO_PROXY after function completes', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'original.com';
    delete process.env.no_proxy;

    await withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.resolve());
    expect(process.env.NO_PROXY).toBe('original.com');
  });

  it('restores NO_PROXY even if function throws', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'original.com';
    delete process.env.no_proxy;

    await expect(withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(process.env.NO_PROXY).toBe('original.com');
  });

  it('appends to existing NO_PROXY', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'internal.corp';
    delete process.env.no_proxy;

    let noProxyDuringFn: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      noProxyDuringFn = process.env.NO_PROXY;
      return Promise.resolve();
    });
    expect(noProxyDuringFn).toContain('internal.corp');
    expect(noProxyDuringFn).toContain('localhost');
  });

  it('skips mutation when both NO_PROXY casings already cover localhost', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'foo,localhost,127.0.0.1,[::1],bar';
    process.env.no_proxy = 'localhost,127.0.0.1,[::1]';

    let noProxyDuringFn: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      noProxyDuringFn = process.env.NO_PROXY;
      return Promise.resolve();
    });
    expect(noProxyDuringFn).toBe('foo,localhost,127.0.0.1,[::1],bar');
  });

  it('mutates when only one NO_PROXY casing covers localhost', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'localhost,127.0.0.1,[::1]';
    delete process.env.no_proxy;

    let noProxyLowerDuringFn: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      noProxyLowerDuringFn = process.env.no_proxy;
      return Promise.resolve();
    });
    expect(noProxyLowerDuringFn).toContain('localhost');
    expect(noProxyLowerDuringFn).toContain('127.0.0.1');
    expect(noProxyLowerDuringFn).toContain('[::1]');
  });

  it('does not treat substring matches like "mylocalhost.com" as covering localhost', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'mylocalhost.com,my127.0.0.1.com,[::1]';
    process.env.no_proxy = 'mylocalhost.com,my127.0.0.1.com,[::1]';

    let noProxyDuringFn: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      noProxyDuringFn = process.env.NO_PROXY;
      return Promise.resolve();
    });
    expect(noProxyDuringFn).toContain('mylocalhost.com');
    expect(noProxyDuringFn).toContain(',localhost,127.0.0.1,[::1]');
  });

  it('preserves distinct NO_PROXY and no_proxy base values when appending', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'corp.example';
    process.env.no_proxy = 'lowercase.example';

    let upper: string | undefined;
    let lower: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      upper = process.env.NO_PROXY;
      lower = process.env.no_proxy;
      return Promise.resolve();
    });
    expect(upper).toBe('corp.example,localhost,127.0.0.1,[::1]');
    expect(lower).toBe('lowercase.example,localhost,127.0.0.1,[::1]');
    expect(process.env.NO_PROXY).toBe('corp.example');
    expect(process.env.no_proxy).toBe('lowercase.example');
  });

  it('copies upper-case base into lower-case casing when no_proxy is unset', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'internal.corp';
    delete process.env.no_proxy;

    let upper: string | undefined;
    let lower: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      upper = process.env.NO_PROXY;
      lower = process.env.no_proxy;
      return Promise.resolve();
    });
    expect(upper).toBe('internal.corp,localhost,127.0.0.1,[::1]');
    expect(lower).toBe('internal.corp,localhost,127.0.0.1,[::1]');
    expect(process.env.NO_PROXY).toBe('internal.corp');
    expect(process.env.no_proxy).toBeUndefined();
  });

  it.each(['NO_PROXY', 'no_proxy'])('preserves an explicitly empty %s base while leased', async (emptyKey) => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'upper.example';
    process.env.no_proxy = 'lower.example';
    process.env[emptyKey] = '';
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      expect(process.env[emptyKey]).toBe('localhost,127.0.0.1,[::1]');
      return Promise.resolve();
    });
    expect(process.env[emptyKey]).toBe('');
  });

  it('copies lower-case base into upper-case casing when NO_PROXY is unset', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    delete process.env.NO_PROXY;
    process.env.no_proxy = 'internal.corp';

    let upper: string | undefined;
    let lower: string | undefined;
    await withNoProxyForCdpUrl('ws://localhost:9222', () => {
      upper = process.env.NO_PROXY;
      lower = process.env.no_proxy;
      return Promise.resolve();
    });
    expect(upper).toBe('internal.corp,localhost,127.0.0.1,[::1]');
    expect(lower).toBe('internal.corp,localhost,127.0.0.1,[::1]');
    expect(process.env.NO_PROXY).toBeUndefined();
    expect(process.env.no_proxy).toBe('internal.corp');
  });

  it('deletes NO_PROXY if it was originally undefined', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    await withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.resolve());
    expect(process.env.NO_PROXY).toBeUndefined();
  });

  it.each([0, 1])('keeps bypass until the final staggered caller exits (first exit=%s)', async (first) => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    const firstStarted = deferred();
    const secondStarted = deferred();
    const gates = [deferred(), deferred()];
    const p1 = withNoProxyForCdpUrl('ws://localhost:9222', () => {
      firstStarted.resolve();
      return gates[0].promise;
    });
    await firstStarted.promise;
    const p2 = withNoProxyForCdpUrl('ws://127.0.0.1:9222', () => {
      secondStarted.resolve();
      return gates[1].promise;
    });
    await secondStarted.promise;
    const pending = [p1, p2];
    try {
      gates[first].resolve();
      await pending[first];
      expect(process.env.NO_PROXY).toContain('127.0.0.1');
      expect(process.env.no_proxy).toContain('[::1]');
    } finally {
      for (const gate of gates) gate.resolve();
      await Promise.all(pending);
    }
    expect(process.env.NO_PROXY).toBeUndefined();
    expect(process.env.no_proxy).toBeUndefined();
  });

  it('handles nested rejection and preserves external changes when the final lease exits', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    process.env.NO_PROXY = 'original.upper';
    process.env.no_proxy = 'original.lower';
    await withNoProxyForCdpUrl('ws://localhost:9222', async () => {
      await expect(
        withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.reject(new Error('nested'))),
      ).rejects.toThrow('nested');
      expect(process.env.NO_PROXY).toContain('127.0.0.1');
      process.env.NO_PROXY = 'external.change';
    });
    expect(process.env.NO_PROXY).toBe('external.change');
    expect(process.env.no_proxy).toBe('original.lower');
  });

  it('returns the function result', async () => {
    process.env.HTTP_PROXY = 'http://proxy:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    const result = await withNoProxyForCdpUrl('ws://localhost:9222', () => Promise.resolve('hello'));
    expect(result).toBe('hello');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getAllPages
// ─────────────────────────────────────────────────────────────────────────────

describe('getAllPages', () => {
  it('flattens pages from all contexts', () => {
    const page1 = { url: () => 'page1' };
    const page2 = { url: () => 'page2' };
    const page3 = { url: () => 'page3' };
    const browser = {
      contexts: () => [{ pages: () => [page1, page2] }, { pages: () => [page3] }],
    } as unknown as Browser;
    const pages = getAllPages(browser);
    expect(pages).toHaveLength(3);
  });

  it('returns empty array when no contexts', () => {
    const browser = {
      contexts: () => [],
    } as unknown as Browser;
    expect(getAllPages(browser)).toHaveLength(0);
  });

  it('returns empty array when contexts have no pages', () => {
    const browser = {
      contexts: () => [{ pages: () => [] }, { pages: () => [] }],
    } as unknown as Browser;
    expect(getAllPages(browser)).toHaveLength(0);
  });

  it('skips chrome://omnibox-popup* targets that Chrome surfaces as page targets', () => {
    const real = { url: () => 'https://example.com/' };
    const blank = { url: () => 'about:blank' };
    const omnibox = { url: () => 'chrome://omnibox-popup.top-chrome/' };
    const omniboxAim = { url: () => 'chrome://omnibox-popup.top-chrome/omnibox_popup_aim.html' };
    const settings = { url: () => 'chrome://settings/' };
    const browser = {
      contexts: () => [{ pages: () => [omnibox, real, blank, omniboxAim, settings] }],
    } as unknown as Browser;
    expect(getAllPages(browser).map((p) => p.url())).toEqual([
      'https://example.com/',
      'about:blank',
      'chrome://settings/',
    ]);
  });
});

// Passing track to Playwright makes it return incremental diffs on repeat snapshots, which our parser can't handle.
describe('takeAiSnapshotText', () => {
  it('calls _snapshotForAI without a track option (Playwright <1.59)', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const mockPage = {
      _snapshotForAI: (opts: Record<string, unknown>) => {
        capturedOpts = opts;
        return Promise.resolve({ full: '- button "OK" [ref=e1]' });
      },
    } as unknown as Page;

    await takeAiSnapshotText(mockPage, 5000);

    expect(capturedOpts).toEqual({ timeout: 5000 });
    expect(capturedOpts).not.toHaveProperty('track');
    expect(capturedOpts).not.toHaveProperty('_track');
  });

  it('calls ariaSnapshot without a _track option (Playwright >=1.59)', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const mockPage = {
      ariaSnapshot: (opts: Record<string, unknown>) => {
        capturedOpts = opts;
        return Promise.resolve('- button "OK" [ref=e1]');
      },
    } as unknown as Page;

    await takeAiSnapshotText(mockPage, 5000);

    expect(capturedOpts).toEqual({ timeout: 5000, mode: 'ai' });
    expect(capturedOpts).not.toHaveProperty('_track');
    expect(capturedOpts).not.toHaveProperty('track');
  });

  it('prefers _snapshotForAI when both APIs are available', async () => {
    let snapshotForAICalled = false;
    let ariaSnapshotCalled = false;
    const mockPage = {
      _snapshotForAI: () => {
        snapshotForAICalled = true;
        return Promise.resolve({ full: '' });
      },
      ariaSnapshot: () => {
        ariaSnapshotCalled = true;
        return Promise.resolve('');
      },
    } as unknown as Page;

    await takeAiSnapshotText(mockPage, 5000);

    expect(snapshotForAICalled).toBe(true);
    expect(ariaSnapshotCalled).toBe(false);
  });

  it('throws a descriptive error when neither API is available', async () => {
    const mockPage = {} as unknown as Page;
    await expect(takeAiSnapshotText(mockPage, 5000)).rejects.toThrow(/playwright-core/i);
  });

  it('returns empty string when _snapshotForAI resolves without full', async () => {
    const mockPage = {
      _snapshotForAI: () => Promise.resolve({}),
    } as unknown as Page;
    await expect(takeAiSnapshotText(mockPage, 5000)).resolves.toBe('');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// pickActiveTargetId
// ─────────────────────────────────────────────────────────────────────────────

function pageWithUrl(url: string): Page {
  return { url: () => url } as unknown as Page;
}

describe('pickActiveTargetId', () => {
  it('returns the page matching preferTargetId', async () => {
    const accessible = [pageWithUrl('https://a.test/'), pageWithUrl('https://b.test/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-a'],
      [accessible[1], 't-b'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: 't-b', preferUrl: '', tidOf });
    expect(result).toBe('t-b');
  });

  it('returns the page matching preferUrl when no targetId matches', async () => {
    const accessible = [pageWithUrl('https://a.test/'), pageWithUrl('https://b.test/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-a'],
      [accessible[1], 't-b'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({
      accessible,
      preferTargetId: 't-gone',
      preferUrl: 'https://b.test/',
      tidOf,
    });
    expect(result).toBe('t-b');
  });

  it('prefers non-blank pages over about:blank when no prefer-hints match', async () => {
    const accessible = [pageWithUrl('about:blank'), pageWithUrl('https://real.test/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-blank'],
      [accessible[1], 't-real'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-real');
  });

  it('iterates the final fallback when the first accessible page has no targetId', async () => {
    // All pages blank, first one's pageTargetId returns null (transient CDP
    // failure) — we must still return the second page's tid instead of bailing.
    const accessible = [pageWithUrl('about:blank'), pageWithUrl('about:blank')];
    const tids = new Map<Page, string | null>([
      [accessible[0], null],
      [accessible[1], 't-recovered'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-recovered');
  });

  it('iterates the non-blank branch when the first non-blank page has no targetId', async () => {
    const accessible = [pageWithUrl('https://a.test/'), pageWithUrl('https://b.test/')];
    const tids = new Map<Page, string | null>([
      [accessible[0], null],
      [accessible[1], 't-b'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-b');
  });

  it('returns null only when no accessible page has a usable targetId', async () => {
    const accessible = [pageWithUrl('about:blank'), pageWithUrl('about:blank')];
    const tidOf = () => Promise.resolve(null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBeNull();
  });

  it('skips pages whose tidOf rejects without failing the whole resolve', async () => {
    const accessible = [pageWithUrl('https://a.test/'), pageWithUrl('https://b.test/')];
    const tidOf = (page: Page) => (page === accessible[0] ? Promise.resolve(null) : Promise.resolve('t-b'));

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-b');
  });

  it('skips browser-internal URLs in the non-blank pass so it matches the tabs filter', async () => {
    const accessible = [pageWithUrl('chrome://settings/'), pageWithUrl('https://a.test/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-chrome'],
      [accessible[1], 't-real'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-real');
  });

  it('still honors preferTargetId for browser-internal URLs when explicitly requested', async () => {
    const accessible = [pageWithUrl('chrome://settings/'), pageWithUrl('https://a.test/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-chrome'],
      [accessible[1], 't-real'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: 't-chrome', preferUrl: '', tidOf });
    expect(result).toBe('t-chrome');
  });

  it('prefers a blank tab over a browser-internal page in the final fallback', async () => {
    const accessible = [pageWithUrl('chrome://settings/'), pageWithUrl('about:blank')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-chrome'],
      [accessible[1], 't-blank'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-blank');
  });

  it('returns null when every accessible page is browser-internal', async () => {
    const accessible = [pageWithUrl('chrome://settings/'), pageWithUrl('devtools://devtools/')];
    const tids = new Map<Page, string>([
      [accessible[0], 't-chrome'],
      [accessible[1], 't-devtools'],
    ]);
    const tidOf = (page: Page) => Promise.resolve(tids.get(page) ?? null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBeNull();
  });

  it('keeps the default new-tab page eligible in the final fallback', async () => {
    const accessible = [pageWithUrl('chrome://newtab/')];
    const tidOf = (page: Page) => Promise.resolve(page === accessible[0] ? 't-newtab' : null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-newtab');
  });

  it('keeps chrome://new-tab-page eligible in the final fallback', async () => {
    const accessible = [pageWithUrl('chrome://new-tab-page/')];
    const tidOf = (page: Page) => Promise.resolve(page === accessible[0] ? 't-newtab' : null);

    const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
    expect(result).toBe('t-newtab');
  });

  it('keeps vendor new-tab pages eligible (edge, brave, vivaldi, opera)', async () => {
    const cases: { url: string; expected: string }[] = [
      { url: 'edge://newtab/', expected: 't-edge' },
      { url: 'brave://newtab/', expected: 't-brave' },
      { url: 'vivaldi://newtab', expected: 't-vivaldi' },
      { url: 'opera://newtab/', expected: 't-opera' },
    ];
    for (const { url, expected } of cases) {
      const accessible = [pageWithUrl(url)];
      const tidOf = (page: Page) => Promise.resolve(page === accessible[0] ? expected : null);
      const result = await pickActiveTargetId({ accessible, preferTargetId: '', preferUrl: '', tidOf });
      expect(result).toBe(expected);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// isRecoverableStalePageSelectionError
// ─────────────────────────────────────────────────────────────────────────────

describe('isRecoverableStalePageSelectionError', () => {
  it('returns false when no cached browser was reused', () => {
    expect(isRecoverableStalePageSelectionError(new BrowserTabNotFoundError(), false, false)).toBe(false);
    expect(isRecoverableStalePageSelectionError(new BrowserTabNotFoundError(), false, true)).toBe(false);
  });

  it('returns true for "No pages available" regardless of explicit targetId', () => {
    const err = new Error('No pages available in the connected browser.');
    expect(isRecoverableStalePageSelectionError(err, true, false)).toBe(true);
    expect(isRecoverableStalePageSelectionError(err, true, true)).toBe(true);
  });

  it('returns true for BrowserTabNotFoundError when no explicit targetId was passed', () => {
    expect(isRecoverableStalePageSelectionError(new BrowserTabNotFoundError(), true, false)).toBe(true);
  });

  it('does not evict a healthy adapter for a missing explicit targetId', () => {
    expect(isRecoverableStalePageSelectionError(new BrowserTabNotFoundError(), true, true)).toBe(false);
  });

  it('recovers tab-not-found messages only without an explicit targetId', () => {
    expect(isRecoverableStalePageSelectionError(new Error('Tab Not Found'), true, false)).toBe(true);
    expect(isRecoverableStalePageSelectionError(new Error('Tab Not Found'), true, true)).toBe(false);
  });

  it('returns false for unrelated errors', () => {
    expect(isRecoverableStalePageSelectionError(new Error('boom'), true, false)).toBe(false);
    expect(isRecoverableStalePageSelectionError(new BlockedBrowserTargetError(), true, false)).toBe(false);
  });

  it('handles non-Error inputs', () => {
    expect(isRecoverableStalePageSelectionError('tab not found', true, false)).toBe(true);
    expect(isRecoverableStalePageSelectionError(null, true, false)).toBe(false);
  });
});

describe('isRecoverablePlaywrightDisconnectError', () => {
  it.each([
    'Target page, context or browser has been closed',
    'Browser has been closed',
    'browser disconnected',
    'Target closed',
    'Connection closed',
    'WebSocket closed',
    'CDP socket closed',
  ])('returns true for %s', (msg) => {
    expect(isRecoverablePlaywrightDisconnectError(new Error(msg))).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(isRecoverablePlaywrightDisconnectError(new Error('TARGET CLOSED'))).toBe(true);
  });

  it('returns false for unrelated errors', () => {
    expect(isRecoverablePlaywrightDisconnectError(new Error('boom'))).toBe(false);
    expect(isRecoverablePlaywrightDisconnectError(new Error('No pages available'))).toBe(false);
  });

  it('handles non-Error inputs', () => {
    expect(isRecoverablePlaywrightDisconnectError('target closed')).toBe(true);
    expect(isRecoverablePlaywrightDisconnectError(null)).toBe(false);
  });
});

describe('tryTerminateExecutionViaCdp SSRF validation', () => {
  const craftedList = [{ id: 'T1', webSocketDebuggerUrl: 'ws://192.168.1.100:9222/devtools/page/T1' }];
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects a crafted /json/list webSocketDebuggerUrl pointing at a policy-blocked host', async () => {
    const fetchMock = vi.spyOn(cdpNetwork, 'fetchCdpJson').mockResolvedValue(craftedList);
    const webSocketMock = vi.spyOn(cdpNetwork, 'openPinnedCdpSocket');

    await expect(tryTerminateExecutionViaCdp('http://127.0.0.1:9222', 'T1', {})).rejects.toThrow(
      BrowserCdpEndpointBlockedError,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(webSocketMock).not.toHaveBeenCalled();
  });

  it('blocks a policy-violating cdpUrl at entry, before /json/list is fetched', async () => {
    const fetchMock = vi.spyOn(cdpNetwork, 'fetchCdpJson');

    await expect(tryTerminateExecutionViaCdp('http://192.168.1.100:9222', 'T1', {})).rejects.toThrow(
      BrowserCdpEndpointBlockedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('dials the discovered webSocketDebuggerUrl when no policy is provided', async () => {
    vi.spyOn(cdpNetwork, 'fetchCdpJson').mockResolvedValue(craftedList);
    const webSocketMock = vi
      .spyOn(cdpNetwork, 'openPinnedCdpSocket')
      .mockRejectedValue(new Error('socket unavailable in test'));

    await expect(tryTerminateExecutionViaCdp('http://127.0.0.1:9222', 'T1')).resolves.toBeUndefined();
    expect(webSocketMock).toHaveBeenCalledWith(
      { url: 'ws://192.168.1.100:9222/devtools/page/T1', lookup: undefined },
      { timeoutMs: 2000 },
    );
  });
});
