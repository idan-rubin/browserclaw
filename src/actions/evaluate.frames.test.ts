import type { Page } from 'playwright-core';
import { afterEach, describe, it, expect, vi } from 'vitest';

import type * as ConnectionModule from '../connection.js';
import { EvaluateTimeoutError } from '../errors.js';
import * as security from '../security.js';

import type * as FenceModule from './navigation-fence.js';

const { mockGetPageForTargetId, mockRecoverTabExecution, mockEnsureTabFence } = vi.hoisted(() => ({
  mockGetPageForTargetId: vi.fn<(opts: unknown) => Promise<Page>>(),
  mockRecoverTabExecution: vi
    .fn<() => Promise<{ executionStopped: boolean; navigationStopped: boolean; pageResponsive: boolean }>>()
    .mockResolvedValue({ executionStopped: true, navigationStopped: false, pageResponsive: true }),
  mockEnsureTabFence: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock('../connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConnectionModule>();
  return { ...actual, getPageForTargetId: mockGetPageForTargetId };
});

vi.mock('./navigation-fence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof FenceModule>();
  return { ...actual, ensureTabFence: mockEnsureTabFence, recoverTabExecution: mockRecoverTabExecution };
});

const { evaluateInAllFramesViaPlaywright } = await import('./evaluate.js');

afterEach(() => vi.restoreAllMocks());

describe('evaluateInAllFramesViaPlaywright — per-frame SSRF validation', () => {
  it('applies the total timeout to frame policy validation', async () => {
    const frame = {
      url: () => 'https://93.184.216.34/slow',
      name: () => 'slow',
      evaluate: vi.fn(),
    };
    mockGetPageForTargetId.mockResolvedValue({ url: () => 'about:blank', frames: () => [frame] } as unknown as Page);
    const original = security.assertBrowserNavigationResultAllowed;
    vi.spyOn(security, 'assertBrowserNavigationResultAllowed').mockImplementation((opts) =>
      opts.url.endsWith('/slow') ? new Promise<void>(() => undefined) : original(opts),
    );

    await expect(
      evaluateInAllFramesViaPlaywright({ cdpUrl: 'http://localhost:9222', fn: '() => 1', timeoutMs: 500 }),
    ).rejects.toThrow(EvaluateTimeoutError);
    expect(frame.evaluate).not.toHaveBeenCalled();
  });

  it('does not terminate page execution when post-evaluation validation times out', async () => {
    mockRecoverTabExecution.mockClear();
    let url = 'about:blank';
    const frame = {
      url: () => url,
      name: () => 'main',
      evaluate: vi.fn().mockImplementation(() => {
        url = 'https://93.184.216.34/slow';
        return Promise.resolve(1);
      }),
    };
    mockGetPageForTargetId.mockResolvedValue({ url: () => 'about:blank', frames: () => [frame] } as unknown as Page);
    const original = security.assertBrowserNavigationResultAllowed;
    vi.spyOn(security, 'assertBrowserNavigationResultAllowed').mockImplementation((opts) =>
      opts.url.endsWith('/slow') ? new Promise<void>(() => undefined) : original(opts),
    );

    await expect(
      evaluateInAllFramesViaPlaywright({
        cdpUrl: 'http://localhost:9222',
        targetId: 'T1',
        fn: '() => 1',
        timeoutMs: 500,
      }),
    ).rejects.toMatchObject({ name: 'EvaluateTimeoutError', executionStopped: false, mayHaveLateEffects: false });
    expect(frame.evaluate).toHaveBeenCalledOnce();
    expect(mockRecoverTabExecution).not.toHaveBeenCalled();
  });

  it('does not log blocked frame URL credentials or query tokens', async () => {
    const frame = {
      url: () => 'http://user:password@169.254.169.254/?token=secret',
      name: () => 'blocked',
      evaluate: vi.fn(),
    };
    mockGetPageForTargetId.mockResolvedValue({ url: () => 'about:blank', frames: () => [frame] } as unknown as Page);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(evaluateInAllFramesViaPlaywright({ cdpUrl: 'http://localhost:9222', fn: '() => 1' })).resolves.toEqual(
      [],
    );
    expect(warn).toHaveBeenCalledWith('[browserclaw] skipping SSRF-blocked frame');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('password');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it.each([undefined, 'T1'])(
    'stops a frame whose evaluation never settles through the fence session (targetId=%s)',
    async (targetId) => {
      mockRecoverTabExecution.mockClear();
      mockEnsureTabFence.mockClear();
      let stop: (error: Error) => void = () => undefined;
      const frame = {
        url: () => 'about:blank',
        name: () => 'main',
        evaluate: vi.fn(
          () =>
            new Promise<never>((_, reject) => {
              stop = reject;
            }),
        ),
      };
      const page = { url: () => 'about:blank', frames: () => [frame] } as unknown as Page;
      mockGetPageForTargetId.mockResolvedValue(page);
      mockRecoverTabExecution.mockImplementationOnce(() => {
        stop(new Error('Execution was terminated'));
        return Promise.resolve({ executionStopped: true, navigationStopped: false, pageResponsive: true });
      });

      await expect(
        evaluateInAllFramesViaPlaywright({ cdpUrl: 'http://localhost:9222', targetId, fn: '() => 1', timeoutMs: 500 }),
      ).rejects.toMatchObject({
        name: 'EvaluateTimeoutError',
        timeoutMs: 500,
        executionStopped: true,
        pageResponsive: true,
      });
      expect(frame.evaluate).toHaveBeenCalledOnce();
      expect(mockEnsureTabFence).toHaveBeenCalledWith(page, expect.anything());
      expect(mockRecoverTabExecution).toHaveBeenCalledWith(page, {
        mayStopLoading: expect.any(Function) as unknown,
        mayTerminate: expect.any(Function) as unknown,
      });
    },
  );

  it('uses the shared evaluator for statement-form code', async () => {
    const frame = {
      url: () => 'about:blank',
      name: () => 'main',
      evaluate: vi.fn(
        (
          evaluator: (args: { fnBody: string; timeoutMs: number }) => unknown,
          args: { fnBody: string; timeoutMs: number },
        ) => Promise.resolve(evaluator(args)),
      ),
    };
    mockGetPageForTargetId.mockResolvedValue({ url: () => 'about:blank', frames: () => [frame] } as unknown as Page);

    await expect(
      evaluateInAllFramesViaPlaywright({ cdpUrl: 'http://localhost:9222', fn: 'const value = 40; value + 2' }),
    ).resolves.toEqual([{ frameUrl: 'about:blank', frameName: 'main', result: 42 }]);
  });

  it.each([undefined, {}])('skips an SSRF-blocked frame with policy %j', async (ssrfPolicy) => {
    const publicFrame = {
      url: () => 'http://93.184.216.34/',
      name: () => 'main',
      evaluate: vi.fn().mockResolvedValue(1),
    };
    const metadataFrame = {
      url: () => 'http://169.254.169.254/',
      name: () => 'meta',
      evaluate: vi.fn().mockResolvedValue('secret'),
    };
    const page = {
      url: () => 'http://93.184.216.34/',
      frames: () => [publicFrame, metadataFrame],
    } as unknown as Page;
    mockGetPageForTargetId.mockResolvedValue(page);

    const results = await evaluateInAllFramesViaPlaywright({
      cdpUrl: 'http://localhost:9222',
      fn: '() => 1',
      ssrfPolicy,
    });

    expect(publicFrame.evaluate).toHaveBeenCalledTimes(1);
    expect(metadataFrame.evaluate).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0].frameUrl).toBe('http://93.184.216.34/');
  });
});
