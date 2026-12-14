import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ChromeLauncherModule from '../chrome-launcher.js';
import { dispatchObservation } from '../observation-source.js';
import { decodeResponseBody } from '../response-body.js';

const { getPage, proxyRouted, streamBody } = vi.hoisted(() => ({
  getPage: vi.fn(),
  proxyRouted: vi.fn(() => false),
  streamBody: vi.fn(),
}));
vi.mock('../connection.js', () => ({
  getPageForTargetId: getPage,
  ensurePageState: vi.fn(() => ({})),
  normalizeTimeoutMs: (value: number | undefined, fallback: number) => value ?? fallback,
  truncateUtf16Safe: (value: string, max: number) => value.slice(0, max),
}));
vi.mock('../cdp-network-log.js', () => ({ streamResponseBodyForState: streamBody }));
vi.mock('../chrome-launcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChromeLauncherModule>()),
  hasProxyEnvConfigured: () => false,
  isCdpUrlProxyRouted: proxyRouted,
}));

import { responseBodyViaPlaywright, waitForRequestViaPlaywright } from './response.js';

interface RequestFixture {
  method: () => string;
  postData: () => string | null;
  url: () => string;
  redirectedFrom: () => RequestFixture | null;
}

function captureFixture(
  body: () => Promise<Buffer>,
  opts: { url?: string; completion?: string; redirectedFrom?: string; serverAddr?: string; source?: string[] } = {},
) {
  const cancel = vi.fn();
  const identity = {};
  streamBody.mockImplementationOnce((_state: unknown, captureOpts: { maxChars?: number }) => {
    const result = body().then((buffer) => decodeResponseBody(buffer, captureOpts.maxChars));
    void result.catch(() => undefined);
    return { result, cancel, matchesResponse: (candidate: object | undefined) => candidate === identity };
  });
  const url = opts.url ?? 'https://93.184.216.34/data';
  const previous = opts.redirectedFrom;
  const request: RequestFixture = {
    method: () => 'GET',
    postData: () => null,
    url: () => url,
    redirectedFrom: () =>
      previous === undefined ? null : { ...request, url: () => previous, redirectedFrom: () => null },
  };
  const response = {
    body: vi.fn(body),
    ok: () => true,
    request: () => request,
    url: () => url,
    status: () => 200,
    headers: () => ({}),
    serverAddr: () => Promise.resolve(opts.serverAddr === undefined ? null : { ipAddress: opts.serverAddr, port: 443 }),
  };
  const events = new EventEmitter();
  const page = Object.assign(events, {
    waitForResponse: vi.fn((predicate: (value: typeof response) => boolean) => {
      if (
        !dispatchObservation(
          { kind: 'response', source: opts.source ?? ['https://93.184.216.34'], responseIdentity: identity },
          () => predicate(response),
        )
      )
        return Promise.reject(new Error('Response did not match'));
      events.emit(opts.completion ?? 'requestfinished', request);
      return Promise.resolve(response);
    }),
  });
  getPage.mockResolvedValue(page);
  return { cancel, page, response, identity };
}

describe('response body completion budget', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fixture(body: () => Promise<Buffer>, completion = 'requestfinished') {
    return captureFixture(body, { completion });
  }

  it.each([responseBodyViaPlaywright, waitForRequestViaPlaywright])(
    'times out after headers when a body read stalls',
    async (capture) => {
      const { cancel, page, response } = fixture(
        () =>
          new Promise(() => {
            /* deliberately stalled */
          }),
      );
      const result = capture({ cdpUrl: 'http://localhost:9222', url: '/data', timeoutMs: 50 });
      const rejected = expect(result).rejects.toThrow('Response body timed out after 50ms');
      await vi.advanceTimersByTimeAsync(50);
      await rejected;
      expect(response.body).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(page.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('uses the original deadline after a late match and never reads a stream that finishes after timeout', async () => {
    const { cancel, page, response, identity } = fixture(() => Promise.resolve(Buffer.from('late')));
    page.waitForResponse.mockImplementation(async (predicate) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        dispatchObservation({ kind: 'response', source: ['https://93.184.216.34'], responseIdentity: identity }, () =>
          predicate(response),
        ),
      ).toBe(true);
      return response;
    });
    const result = waitForRequestViaPlaywright({ cdpUrl: 'http://localhost:9222', url: '/data', timeoutMs: 50 });
    const rejected = expect(result).rejects.toThrow('Response body timed out after 50ms');
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(page.listenerCount('requestfinished')).toBe(0);
    expect(page.listenerCount('requestfailed')).toBe(0);
    page.emit('requestfinished', response.request());
    await vi.advanceTimersByTimeAsync(1);
    expect(response.body).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(page.listenerCount('close')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves request metadata when an ordinary body read fails', async () => {
    fixture(() => Promise.reject(new Error('unavailable')), 'requestfailed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        waitForRequestViaPlaywright({ cdpUrl: 'http://localhost:9222', url: '/data', method: 'get' }),
      ).resolves.toMatchObject({ method: 'GET', status: 200, responseBody: undefined, truncated: false });
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('accepts a body which completes inside the same budget (control)', async () => {
    const { page } = fixture(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(Buffer.from('ready'));
          }, 40),
        ),
    );
    const result = responseBodyViaPlaywright({ cdpUrl: 'http://localhost:9222', url: '/data', timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(40);
    await expect(result).resolves.toMatchObject({ body: 'ready', truncated: false, status: 200 });
    expect(page.listenerCount('close')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([responseBodyViaPlaywright, waitForRequestViaPlaywright])(
    'uses the bounded matcher for capture subscriptions',
    async (capture) => {
      const { page, response, identity } = fixture(() => Promise.resolve(Buffer.from('ready')));
      const responseUrl = 'https://93.184.216.34/api/nested/items';
      Object.assign(response, { url: () => responseUrl });
      page.waitForResponse.mockImplementation((predicate: (value: typeof response) => boolean) => {
        expect(
          dispatchObservation({ kind: 'response', source: ['https://93.184.216.34'], responseIdentity: identity }, () =>
            predicate(response),
          ),
        ).toBe(true);
        expect(predicate({ ...response, url: () => responseUrl + '/suffix' })).toBe(false);
        page.emit('requestfinished', response.request());
        return Promise.resolve(response);
      });
      await expect(capture({ cdpUrl: 'http://localhost:9222', url: '  */api/*/items  ' })).resolves.toMatchObject({
        url: responseUrl,
        status: 200,
      });
    },
  );

  it('ignores a different response with the same URL until the captured response arrives', async () => {
    const { page, response, identity } = fixture(() => Promise.resolve(Buffer.from('correct body')));
    page.waitForResponse.mockImplementation((predicate: (value: typeof response) => boolean) => {
      const source = ['https://93.184.216.34'];
      expect(dispatchObservation({ kind: 'response', source, responseIdentity: {} }, () => predicate(response))).toBe(
        false,
      );
      expect(
        dispatchObservation({ kind: 'response', source, responseIdentity: identity }, () => predicate(response)),
      ).toBe(true);
      page.emit('requestfinished', response.request());
      return Promise.resolve(response);
    });
    await expect(responseBodyViaPlaywright({ cdpUrl: 'http://localhost:9222', url: '/data' })).resolves.toMatchObject({
      body: 'correct body',
    });
  });

  it('rejects page closure while consuming the body', async () => {
    const { page } = fixture(
      () =>
        new Promise(() => {
          /* deliberately stalled */
        }),
    );
    const result = responseBodyViaPlaywright({ cdpUrl: 'http://localhost:9222', url: '/data', timeoutMs: 50 });
    const rejected = expect(result).rejects.toThrow('Page closed before response body');
    await vi.advanceTimersByTimeAsync(1);
    page.emit('close');
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects cancellation while consuming the body and removes its listener', async () => {
    fixture(
      () =>
        new Promise(() => {
          /* deliberately stalled */
        }),
    );
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const result = responseBodyViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      url: '/data',
      timeoutMs: 50,
      signal: controller.signal,
    });
    const rejected = expect(result).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(new Error('cancelled'));
    await rejected;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('response capture address policy', () => {
  const captures = [responseBodyViaPlaywright, waitForRequestViaPlaywright];
  const ready = () => Promise.resolve(Buffer.from('ready'));
  const cdpUrl = 'http://localhost:9222';

  afterEach(() => {
    proxyRouted.mockReturnValue(false);
  });

  it.each(captures)('requires a known and allowed producer for a public response', async (capture) => {
    for (const source of [[], ['https://93.184.216.34', 'http://127.0.0.1']]) {
      const { response } = captureFixture(ready, { source });
      await expect(capture({ cdpUrl, url: '/data' })).rejects.toThrow(/producing document|internal\/loopback/);
      expect(response.body).not.toHaveBeenCalled();
    }
  });

  it.each(captures)('refuses a response from a private address without reading its body', async (capture) => {
    const { page, response } = captureFixture(ready, { url: 'http://169.254.169.254/latest/meta-data' });
    await expect(capture({ cdpUrl, url: '/latest/' })).rejects.toThrow('internal/loopback address blocked');
    expect(response.body).not.toHaveBeenCalled();
    expect(page.listenerCount('close')).toBe(0);
    expect(page.listenerCount('requestfinished')).toBe(0);
  });

  it.each(captures)('refuses a response reached through a private redirect hop', async (capture) => {
    const { response } = captureFixture(ready, { redirectedFrom: 'http://127.0.0.1:8080/start' });
    await expect(capture({ cdpUrl, url: '/data' })).rejects.toThrow('internal/loopback address blocked');
    expect(response.body).not.toHaveBeenCalled();
  });

  it.each(captures)('refuses a public URL served from a private address', async (capture) => {
    const { response } = captureFixture(ready, { serverAddr: '[::1]' });
    await expect(capture({ cdpUrl, url: '/data' })).rejects.toThrow('resolves to an internal address');
    expect(response.body).not.toHaveBeenCalled();
  });

  it.each(captures)('refuses a response from a blocklisted address', async (capture) => {
    const { response } = captureFixture(ready, { serverAddr: '1.1.1.1' });
    await expect(capture({ cdpUrl, url: '/data', ssrfPolicy: { blockedHostnames: ['1.1.1.1'] } })).rejects.toThrow(
      'resolves to an address in the configured blocklist',
    );
    expect(response.body).not.toHaveBeenCalled();
  });

  it.each(captures)('refuses a response under a strict policy when the browser is proxy-routed', async (capture) => {
    proxyRouted.mockReturnValue(true);
    const { response } = captureFixture(ready);
    await expect(capture({ cdpUrl, url: '/data' })).rejects.toThrow('proxy-routed');
    expect(response.body).not.toHaveBeenCalled();
  });

  it.each(captures)('returns a private response when the policy allows private networks', async (capture) => {
    captureFixture(ready, {
      url: 'http://127.0.0.1:3000/data',
      redirectedFrom: 'http://127.0.0.1:3000/start',
      serverAddr: '127.0.0.1',
    });
    await expect(
      capture({ cdpUrl, url: '/data', ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } }),
    ).resolves.toMatchObject({ url: 'http://127.0.0.1:3000/data', status: 200 });
  });

  it.each(captures)('returns a public response served from a public address (control)', async (capture) => {
    captureFixture(ready, { redirectedFrom: 'https://93.184.216.34/start', serverAddr: '93.184.216.34' });
    await expect(capture({ cdpUrl, url: '/data' })).resolves.toMatchObject({ status: 200 });
  });
});
