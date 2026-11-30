import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getPage } = vi.hoisted(() => ({ getPage: vi.fn() }));
vi.mock('../connection.js', () => ({
  getPageForTargetId: getPage,
  ensurePageState: vi.fn(),
  normalizeTimeoutMs: (value: number | undefined, fallback: number) => value ?? fallback,
  truncateUtf16Safe: (value: string, max: number) => value.slice(0, max),
}));

import { responseBodyViaPlaywright, waitForRequestViaPlaywright } from './response.js';

describe('response body completion budget', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fixture(body: () => Promise<Buffer>, completion = 'requestfinished') {
    const request = { method: () => 'GET', postData: () => null };
    const response = {
      body: vi.fn(body),
      ok: () => true,
      request: () => request,
      url: () => 'https://example.com/data',
      status: () => 200,
      headers: () => ({}),
    };
    const events = new EventEmitter();
    const page = Object.assign(events, {
      waitForResponse: vi.fn((predicate: (value: typeof response) => boolean) => {
        if (!predicate(response)) return Promise.reject(new Error('Response did not match'));
        events.emit(completion, request);
        return Promise.resolve(response);
      }),
    });
    getPage.mockResolvedValue(page);
    return { page, response };
  }

  it.each([responseBodyViaPlaywright, waitForRequestViaPlaywright])(
    'times out after headers when a body read stalls',
    async (capture) => {
      const { page, response } = fixture(
        () =>
          new Promise(() => {
            /* deliberately stalled */
          }),
      );
      const result = capture({ cdpUrl: 'http://localhost:9222', url: '/data', timeoutMs: 50 });
      const rejected = expect(result).rejects.toThrow('Response body timed out after 50ms');
      await vi.advanceTimersByTimeAsync(50);
      await rejected;
      expect(response.body).toHaveBeenCalledOnce();
      expect(page.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('uses the original deadline after a late match and never reads a stream that finishes after timeout', async () => {
    const { page, response } = fixture(() => Promise.resolve(Buffer.from('late')));
    page.waitForResponse.mockImplementation(async (predicate) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(predicate(response)).toBe(true);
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
      const { page, response } = fixture(() => Promise.resolve(Buffer.from('ready')));
      const responseUrl = 'https://example.com/api/nested/items';
      Object.assign(response, { url: () => responseUrl });
      page.waitForResponse.mockImplementation((predicate: (value: typeof response) => boolean) => {
        expect(predicate(response)).toBe(true);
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
