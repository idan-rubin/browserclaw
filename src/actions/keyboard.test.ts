import { beforeEach, describe, expect, it, vi } from 'vitest';

import { insertTextViaPlaywright, pressKeyViaPlaywright } from './keyboard.js';

const mocks = vi.hoisted(() => ({ getPage: vi.fn(), guard: vi.fn(), insert: vi.fn(), classify: vi.fn() }));
vi.mock('../snapshot/sensitivity-guard.js', () => ({ withPageFieldSensitivity: mocks.classify }));
vi.mock('../connection.js', () => ({ getPageForTargetId: mocks.getPage, ensurePageState: vi.fn() }));
vi.mock('./navigation.js', () => ({ assertInteractionNavigationCompletedSafely: mocks.guard }));

describe('insert focused text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPage.mockResolvedValue({ url: () => 'https://example.test/', keyboard: { insertText: mocks.insert } });
    mocks.guard.mockImplementation((opts: { action: () => Promise<void> }) => opts.action());
    mocks.insert.mockResolvedValue(undefined);
  });
  it('pastes through the navigation guard with the caller policy and CDP URL', async () => {
    const options = { cdpUrl: 'http://localhost:9222', targetId: 'tab', text: 'pasted text', ssrfPolicy: {} };
    await insertTextViaPlaywright(options);
    expect(mocks.classify.mock.invocationCallOrder[0]).toBeLessThan(mocks.insert.mock.invocationCallOrder[0]);
    expect(mocks.insert).toHaveBeenCalledWith('pasted text');
    expect(mocks.guard).toHaveBeenCalledWith(expect.objectContaining(options));
  });
  it('stops before input if the focused document cannot be classified', async () => {
    mocks.classify.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(insertTextViaPlaywright({ cdpUrl: 'local', text: 'sample' })).rejects.toThrow('Unavailable');
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('preserves operational errors instead of suggesting a focus change', async () => {
    const failure = new Error('Target page, context or browser has been closed');
    mocks.insert.mockRejectedValue(failure);
    await expect(insertTextViaPlaywright({ cdpUrl: 'local', text: 'text' })).rejects.toBe(failure);
  });
});

describe('key press delay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guard.mockImplementation((opts: { action: () => Promise<void> }) => opts.action());
  });
  it.each([5001, -1, Number.NaN])('rejects delayMs %s before acquiring the page', async (delayMs) => {
    await expect(pressKeyViaPlaywright({ cdpUrl: 'local', key: 'Enter', delayMs })).rejects.toThrow('press delayMs');
    expect(mocks.getPage).not.toHaveBeenCalled();
  });
  it('holds the key for a delay within the limit', async () => {
    const press = vi.fn().mockResolvedValue(undefined);
    mocks.getPage.mockResolvedValue({ url: () => 'about:blank', keyboard: { press } });
    await pressKeyViaPlaywright({ cdpUrl: 'local', key: 'Enter', delayMs: 5000 });
    expect(press).toHaveBeenCalledWith('Enter', { delay: 5000 });
    expect(mocks.classify).not.toHaveBeenCalled();
  });
});

describe.each(['press', 'insert'] as const)('keyboard %s cancellation', (kind) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guard.mockImplementation((opts: { action: () => Promise<void> }) => opts.action());
  });
  const run = (signal?: AbortSignal) =>
    kind === 'press'
      ? pressKeyViaPlaywright({ cdpUrl: 'local', key: 'Enter', signal })
      : insertTextViaPlaywright({ cdpUrl: 'local', text: 'hello', signal });

  it('does not dispatch an already-aborted action', async () => {
    const native = vi.fn().mockResolvedValue(undefined);
    mocks.getPage.mockResolvedValue({ url: () => 'about:blank', keyboard: { press: native, insertText: native } });
    const reason = new Error('pre-aborted');
    await expect(run(AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(native).not.toHaveBeenCalled();
    await run();
    expect(native).toHaveBeenCalledOnce();
  });

  it('returns on abort but leaves the request guard until native work settles', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel keyboard');
    let settle!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const native = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
          entered();
        }),
    );
    let guardActive = false;
    mocks.guard.mockImplementation(async (opts: { action: () => Promise<void>; abortPromise: Promise<never> }) => {
      guardActive = true;
      const guarded = opts.action().finally(() => {
        guardActive = false;
      });
      await Promise.race([guarded, opts.abortPromise]);
    });
    mocks.getPage.mockResolvedValue({ url: () => 'about:blank', keyboard: { press: native, insertText: native } });
    const action = run(controller.signal);
    const rejected = expect(action).rejects.toBe(reason);
    await started;
    controller.abort(reason);
    await rejected;
    expect(guardActive).toBe(true);
    settle();
    await vi.waitFor(() => {
      expect(guardActive).toBe(false);
    });
  });
});
