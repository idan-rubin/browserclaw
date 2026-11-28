import { EventEmitter } from 'node:events';

import type { Frame, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TargetNotFoundError } from '../errors.js';
import { ensurePageState } from '../page-utils.js';
import { createActionDeadline } from '../ref-resolver.js';

import { pollTargetPresence, selectorEntersFrame } from './target-presence.js';

const networkLog = vi.hoisted(() => ({
  activity: vi.fn<() => { inflight: number; lastActivityAt: number } | undefined>(),
}));
vi.mock('../cdp-network-log.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  networkActivityForState: networkLog.activity,
}));

afterEach(() => vi.restoreAllMocks());

function quietPage(window: { quiet?: boolean; readyState?: string } = {}) {
  const evaluate = vi.fn(async (_fn: unknown, ms: number) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { quiet: true, readyState: 'complete', visible: true, framesLoading: false, ...window };
  });
  const frame = { evaluate } as unknown as Frame;
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame }) as unknown as Page;
  ensurePageState(page);
  return { page, evaluate };
}

describe('pollTargetPresence', () => {
  it('returns at once when the target matches', async () => {
    const { page, evaluate } = quietPage();
    await pollTargetPresence({
      page,
      count: () => Promise.resolve(1),
      deadline: createActionDeadline(5000),
      target: 'x',
    });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('throws TargetNotFoundError after 500 ms of DOM and network idle with no match', async () => {
    networkLog.activity.mockReturnValue({ inflight: 0, lastActivityAt: Date.now() - 10_000 });
    const { page } = quietPage();
    const started = Date.now();
    const error: unknown = await pollTargetPresence({
      page,
      count: () => Promise.resolve(0),
      deadline: createActionDeadline(8000),
      target: 'selector "#missing"',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TargetNotFoundError);
    expect((error as TargetNotFoundError).idleMs).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('keeps waiting while a request is in flight and returns when the target appears', async () => {
    networkLog.activity.mockReturnValue({ inflight: 1, lastActivityAt: Date.now() });
    const { page } = quietPage();
    let matches = 0;
    setTimeout(() => {
      matches = 1;
    }, 1200);
    await pollTargetPresence({
      page,
      count: () => Promise.resolve(matches),
      deadline: createActionDeadline(8000),
      target: 'x',
    });
  });

  it.each([{ quiet: false }, { readyState: 'interactive' }])(
    'does not fail fast while the DOM is busy or loading (%j)',
    async (window) => {
      networkLog.activity.mockReturnValue({ inflight: 0, lastActivityAt: 0 });
      const { page } = quietPage(window);
      await expect(
        pollTargetPresence({
          page,
          count: () => Promise.resolve(0),
          deadline: createActionDeadline(1200),
          target: 'x',
        }),
      ).rejects.toThrow('Timeout 1200ms exceeded.');
    },
  );

  it('never fails fast without the network log (a page outside BrowserClaw connections)', async () => {
    networkLog.activity.mockReturnValue(undefined);
    const { page } = quietPage();
    await expect(
      pollTargetPresence({ page, count: () => Promise.resolve(0), deadline: createActionDeadline(1200), target: 'x' }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('warns once and treats a failed idle probe as busy', async () => {
    networkLog.activity.mockReturnValue({ inflight: 0, lastActivityAt: 0 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { page, evaluate } = quietPage();
    evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    await expect(
      pollTargetPresence({ page, count: () => Promise.resolve(0), deadline: createActionDeadline(800), target: 'x' }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves a count failure to the action that follows', async () => {
    const { page } = quietPage();
    await pollTargetPresence({
      page,
      count: () => Promise.reject(new Error('malformed selector')),
      deadline: createActionDeadline(1000),
      target: 'x',
    });
  });

  it('recognizes selectors that enter an iframe', () => {
    expect(selectorEntersFrame('iframe >> internal:control=enter-frame >> #x')).toBe(true);
    expect(selectorEntersFrame('#x')).toBe(false);
  });
});
