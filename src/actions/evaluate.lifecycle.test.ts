import type { Browser, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startConnectionCdpServer } from '../connection-cdp.test-support.js';
import * as connection from '../connection.js';

import { evaluateViaPlaywright } from './evaluate.js';

vi.mock('./navigation.js', () => ({
  assertInteractionNavigationCompletedSafely: async (opts: {
    action: () => Promise<unknown>;
    abortPromise?: Promise<never>;
  }) => await Promise.race([opts.action(), ...(opts.abortPromise ? [opts.abortPromise] : [])]),
  assertPageNavigationCompletedSafely: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function evaluationPage(browser: Browser) {
  const started = deferred<undefined>();
  const completed = deferred<unknown>();
  const evaluate = vi.fn<(_fn: unknown, args: unknown) => Promise<unknown>>(() => {
    started.resolve(undefined);
    return completed.promise;
  });
  const page = {
    context: () => ({ browser: () => browser }),
    url: () => 'https://example.com/',
    on: vi.fn(),
    evaluate,
  } as unknown as Page;
  vi.spyOn(connection, 'getPageForTargetId').mockResolvedValue(page);
  return { page, started, completed, evaluate };
}

describe('evaluate abort connection ownership', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await connection.disconnectBrowser();
  });

  it.each([true, false])(
    'an abort leaves the shared connection alone and opens no new CDP session (targeted=%s)',
    async (targeted) => {
      const cdp = await startConnectionCdpServer({ targetSocket: 'browser' });
      const current = await connection.connectBrowser(cdp.httpUrl);
      const evaluation = evaluationPage(current.browser);
      const disconnect = vi.spyOn(connection, 'forceDisconnectPlaywrightConnection');
      const terminate = vi.spyOn(connection, 'tryTerminateExecutionForPage');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      const result = evaluateViaPlaywright({
        cdpUrl: cdp.httpUrl,
        targetId: targeted ? 'T1' : undefined,
        fn: '() => new Promise(() => {})',
        signal: controller.signal,
      });
      const rejected = expect(result).rejects.toThrow('cancel evaluation');
      try {
        await evaluation.started.promise;
        controller.abort(new Error('cancel evaluation'));
        await rejected;
        await vi.waitFor(() => {
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('the tab has no attached session'));
        });
        expect(disconnect).not.toHaveBeenCalled();
        expect(terminate).not.toHaveBeenCalled();
        expect(cdp.frames.some((frame) => frame.method === 'Runtime.terminateExecution')).toBe(false);
        expect(cdp.frames.some((frame) => frame.method === 'Target.attachToTarget')).toBe(false);
        expect(current.browser.isConnected()).toBe(true);
        expect(cdp.connections).toBe(1);
      } finally {
        controller.abort(new Error('cancel evaluation'));
        evaluation.completed.resolve(undefined);
        await connection.disconnectBrowser();
        await cdp.close();
      }
    },
  );

  it.each([
    [500, 500],
    [undefined, 19000],
  ])('caps the browser-side payload at the caller budget (%s)', async (timeoutMs, expected) => {
    const cdp = await startConnectionCdpServer();
    const current = await connection.connectBrowser(cdp.httpUrl);
    const evaluation = evaluationPage(current.browser);
    try {
      const result = evaluateViaPlaywright({ cdpUrl: cdp.httpUrl, fn: '() => 1', timeoutMs });
      await evaluation.started.promise;
      expect(evaluation.evaluate.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: expected });
      evaluation.completed.resolve(1);
      await expect(result).resolves.toBe(1);
    } finally {
      evaluation.completed.resolve(undefined);
      await connection.disconnectBrowser();
      await cdp.close();
    }
  });
});
