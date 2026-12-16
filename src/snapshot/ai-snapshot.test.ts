import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { NavigationRaceError, SnapshotHydrationError } from '../errors.js';

import { withSnapshotFrameGuard } from './capture-guard.js';

vi.mock('../actions/navigation.js', () => ({
  assertPageNavigationCompletedSafely: () => Promise.resolve(),
}));

const { mockGetPageForTargetId, mockTakeAiSnapshotText, captures } = vi.hoisted(() => ({
  mockGetPageForTargetId: vi.fn<(opts: unknown) => Promise<Page>>(),
  mockTakeAiSnapshotText: vi.fn<(page: Page, timeoutMs: number) => Promise<string>>(),
  captures: [] as { commit: () => void; abandon: () => void; committed: boolean }[],
}));

vi.mock('./aria-capture.js', () => ({
  captureAriaSnapshot: async (opts: { page: Page; signal?: AbortSignal }) => {
    const text = await mockTakeAiSnapshotText(opts.page, 1000);
    opts.signal?.throwIfAborted();
    const refs = Object.fromEntries(
      [...text.matchAll(/- (\w+) "([^"]*)" \[ref=(e\d+)\]/g)].map((match) => [
        match[3],
        { role: match[1], name: match[2] },
      ]),
    );
    const count = Object.keys(refs).length;
    return {
      result: {
        snapshot: text || '(empty)',
        refs,
        stats: { lines: 1, chars: text.length, refs: count, interactive: count },
      },
      interactive: count,
    };
  },
}));

vi.mock('../connection.js', () => ({
  getPageForTargetId: mockGetPageForTargetId,
  ensurePageState: () => ({}),
  normalizeTimeoutMs: (timeoutMs: number | undefined, fallback: number) => timeoutMs ?? fallback,
  createActionDeadline: (timeoutMs: number) => ({ timeoutMs, at: Date.now() + timeoutMs, remaining: () => timeoutMs }),
  refRegistryFor: () => ({
    lock: () => Promise.resolve(() => undefined),
    beginCapture: () => {
      const capture = {
        committed: false,
        commit: () => {
          capture.committed = true;
        },
        abandon: () => undefined,
      };
      captures.push(capture);
      return capture;
    },
  }),
}));

const { snapshotAi } = await import('./ai-snapshot.js');

const commits = () => captures.filter((capture) => capture.committed).length;

function makeMockPage(urls: string[]): Page {
  let i = 0;
  const main = {};
  return Object.assign(new EventEmitter(), {
    url: () => urls[Math.min(i++, urls.length - 1)] ?? '',
    mainFrame: () => main,
    frames: () => [main],
  }) as unknown as Page;
}

it('minimizes both URLs in capture race messages and properties', async () => {
  const page = makeMockPage(['https://site.test/private-path', 'https://site.test/landing?query=private#private']);
  const error: unknown = await withSnapshotFrameGuard({
    page,
    run: () => {
      (page as unknown as EventEmitter).emit('framenavigated', page.mainFrame());
      return Promise.resolve();
    },
  }).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(NavigationRaceError);
  expect(error).toMatchObject({ fromUrl: 'https://site.test/', toUrl: 'https://site.test/' });
  expect(String(error)).not.toContain('private');
  expect(JSON.stringify(error)).not.toContain('private');
});

describe('snapshotAi hydration retry', () => {
  beforeEach(() => {
    mockGetPageForTargetId.mockReset();
    mockTakeAiSnapshotText.mockReset();
    captures.length = 0;
  });

  it('returns immediately when waitForHydration is disabled, even with empty snapshot', async () => {
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://example.test/']));
    mockTakeAiSnapshotText.mockResolvedValue('');

    const result = await snapshotAi({ cdpUrl: 'http://localhost:9222', targetId: 't1' });

    expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(1);
    expect(result.refs).toEqual({});
  });

  it('waits for the committed document to parse before spending the only retry', async () => {
    let parsed = false;
    const waitForLoadState = vi.fn<Page['waitForLoadState']>((state, options) => {
      expect(state).toBe('domcontentloaded');
      expect(options?.timeout).toBeGreaterThan(0);
      expect(options?.timeout).toBeLessThanOrEqual(1500);
      expect(commits()).toBe(0);
      expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(1);
      parsed = true;
      return Promise.resolve();
    });
    const page = Object.assign(makeMockPage(['https://example.test/']), { waitForLoadState });
    mockGetPageForTargetId.mockResolvedValue(page);
    mockTakeAiSnapshotText
      .mockImplementationOnce(() => {
        (page as unknown as EventEmitter).emit('framenavigated', page.mainFrame());
        return Promise.resolve('- button "Old" [ref=e1]');
      })
      .mockImplementationOnce(() => Promise.resolve(parsed ? '- button "New" [ref=e2]' : 'Loading'));
    const result = await snapshotAi({ cdpUrl: 'test', timeoutMs: 2000 });
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(result.refs).toEqual({ e2: { role: 'button', name: 'New' } });
    expect(commits()).toBe(1);
  });

  it.each(['timeout', 'abort'])('publishes no refs on %s while the new document is parsing', async (outcome) => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const page = Object.assign(makeMockPage(['https://example.test/']), {
      waitForLoadState: () => {
        if (outcome === 'abort') controller.abort(reason);
        return Promise.reject(Object.assign(new Error('wait expired'), { name: 'TimeoutError' }));
      },
    });
    mockGetPageForTargetId.mockResolvedValue(page);
    mockTakeAiSnapshotText.mockImplementationOnce(() => {
      (page as unknown as EventEmitter).emit('framenavigated', page.mainFrame());
      return Promise.resolve('- button "Old" [ref=e1]');
    });
    const pending = snapshotAi({ cdpUrl: 'test', signal: controller.signal });
    if (outcome === 'abort') await expect(pending).rejects.toBe(reason);
    else await expect(pending).rejects.toBeInstanceOf(NavigationRaceError);
    expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(1);
    expect(commits()).toBe(0);
    expect((page as unknown as EventEmitter).listenerCount('framenavigated')).toBe(0);
  });

  it('retries a child frame change and identifies it if it happens during both attempts', async () => {
    const page = makeMockPage(['https://example.test/']);
    mockGetPageForTargetId.mockResolvedValue(page);
    mockTakeAiSnapshotText.mockImplementationOnce(() => {
      (page as unknown as EventEmitter).emit('framenavigated', {});
      return Promise.resolve('- button "Old" [ref=e1]');
    });
    mockTakeAiSnapshotText.mockResolvedValueOnce('- button "New" [ref=e2]');
    const result = await snapshotAi({ cdpUrl: 'http://localhost:9222' });
    expect(result.snapshot).toContain('New');
    expect(commits()).toBe(1);

    captures.length = 0;
    mockTakeAiSnapshotText.mockClear();
    mockTakeAiSnapshotText.mockImplementation(() => {
      (page as unknown as EventEmitter).emit('framenavigated', {});
      return Promise.resolve('- button "Old" [ref=e1]');
    });
    await expect(snapshotAi({ cdpUrl: 'http://localhost:9222' })).rejects.toMatchObject({
      name: 'NavigationRaceError',
      message: 'A child frame changed during capture. Retry to capture the updated frames.',
    });
    expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(2);
    expect(commits()).toBe(0);
  });

  it('does not publish refs after cancellation during capture, with a successful control', async () => {
    const reason = new Error('cancel snapshot');
    const controller = new AbortController();
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['about:blank']));
    mockTakeAiSnapshotText.mockImplementationOnce(() => {
      controller.abort(reason);
      return Promise.resolve('- button "Discard" [ref=e1]');
    });
    await expect(snapshotAi({ cdpUrl: 'test', signal: controller.signal })).rejects.toBe(reason);
    expect(commits()).toBe(0);
    mockTakeAiSnapshotText.mockResolvedValue('- button "Keep" [ref=e2]');
    const kept = await snapshotAi({ cdpUrl: 'test' });
    expect(kept.refs).toEqual({ e2: { role: 'button', name: 'Keep' } });
    expect(commits()).toBe(1);
    mockTakeAiSnapshotText.mockClear();
    await expect(snapshotAi({ cdpUrl: 'test', signal: controller.signal })).rejects.toBe(reason);
    expect(mockTakeAiSnapshotText).not.toHaveBeenCalled();
  });

  it('retries until interactive refs appear when waitForHydration is enabled', async () => {
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://example.test/']));
    mockTakeAiSnapshotText
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('- button "OK" [ref=e1]');

    const result = await snapshotAi({
      cdpUrl: 'http://localhost:9222',
      targetId: 't1',
      options: { waitForHydration: 2000 },
    });

    expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(3);
    expect(Object.keys(result.refs).length).toBeGreaterThan(0);
  });

  it('throws SnapshotHydrationError when budget exhausts without interactive refs', async () => {
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://example.test/']));
    mockTakeAiSnapshotText.mockResolvedValue('');

    await expect(
      snapshotAi({
        cdpUrl: 'http://localhost:9222',
        targetId: 't1',
        options: { waitForHydration: 250 },
      }),
    ).rejects.toBeInstanceOf(SnapshotHydrationError);
  });

  it('captures the new document when the URL changes between hydration retries', async () => {
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://a.test/', 'https://a.test/', 'https://b.test/']));
    mockTakeAiSnapshotText.mockResolvedValueOnce('').mockResolvedValue('- button "OK" [ref=e1]');

    const result = await snapshotAi({
      cdpUrl: 'http://localhost:9222',
      targetId: 't1',
      options: { waitForHydration: 2000 },
    });
    expect(result.contentMeta?.sourceUrl).toBe('https://b.test/');
    expect(commits()).toBe(1);
  });

  it('captures once more when the URL drifted during a hydration capture', async () => {
    // initialUrl=A, then snapshotUrl=B: the page navigated while the capture ran, so the retry captures B.
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://a.test/', 'https://b.test/']));
    mockTakeAiSnapshotText.mockResolvedValue('- button "OK" [ref=e1]');

    const result = await snapshotAi({
      cdpUrl: 'http://localhost:9222',
      targetId: 't1',
      options: { waitForHydration: 2000 },
    });
    expect(result.contentMeta?.sourceUrl).toBe('https://b.test/');
    expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(2);
    expect(commits()).toBe(1);
  });

  it('threads ssrfPolicy into getPageForTargetId', async () => {
    const policy = { dangerouslyAllowPrivateNetwork: false };
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://example.test/']));
    mockTakeAiSnapshotText.mockResolvedValue('');

    await snapshotAi({ cdpUrl: 'http://localhost:9222', targetId: 't1', ssrfPolicy: policy });

    expect(mockGetPageForTargetId).toHaveBeenCalledWith({
      cdpUrl: 'http://localhost:9222',
      targetId: 't1',
      ssrfPolicy: policy,
    });
  });

  it('records the snapshot-time URL in contentMeta, not the initial URL', async () => {
    // Without hydration, a mid-snapshot redirect is not a race — but the metadata
    // should still reflect the document the refs were actually built against.
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://a.test/', 'https://b.test/']));
    mockTakeAiSnapshotText.mockResolvedValue('- button "OK" [ref=e1]');

    const result = await snapshotAi({ cdpUrl: 'http://localhost:9222', targetId: 't1' });

    expect(result.contentMeta?.sourceUrl).toBe('https://b.test/');
  });

  it('does not publish refs when both captures race a navigation', async () => {
    // A caller that caught the race error and acted without re-snapshotting must not find refs bound to a discarded document.
    const urls = ['https://a.test/', 'https://b.test/', 'https://b.test/', 'https://c.test/'];
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(urls));
    mockTakeAiSnapshotText.mockResolvedValue('- button "OK" [ref=e1]');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        snapshotAi({
          cdpUrl: 'http://localhost:9222',
          targetId: 't1',
          options: { waitForHydration: 2000 },
        }),
      ).rejects.toBeInstanceOf(NavigationRaceError);
      expect(mockTakeAiSnapshotText).toHaveBeenCalledTimes(2);
      expect(commits()).toBe(0);
      expect(warn.mock.calls).toEqual([
        ['[browserclaw] discarded the snapshot because the page changed during both attempts'],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('publishes refs only for the returned snapshot, not for hydration retries', async () => {
    mockGetPageForTargetId.mockResolvedValue(makeMockPage(['https://a.test/']));
    mockTakeAiSnapshotText
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('- button "OK" [ref=e1]');

    await snapshotAi({
      cdpUrl: 'http://localhost:9222',
      targetId: 't1',
      options: { waitForHydration: 2000 },
    });

    expect(captures).toHaveLength(3);
    expect(commits()).toBe(1);
    expect(captures[2].committed).toBe(true);
  });
});
