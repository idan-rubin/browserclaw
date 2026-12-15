import type * as DnsModule from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import type { Page } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ConnectionModule from '../connection.js';
import { StaleRefError } from '../errors.js';
import type * as SecurityModule from '../security.js';
import { DEFAULT_DOWNLOAD_DIR } from '../security.js';
import type { SsrfPolicy } from '../types.js';

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  locator: vi.fn(),
  pinned: vi.fn(),
  info: vi.fn(),
  state: vi.fn(),
  lookup: vi.fn(),
}));
vi.mock('node:dns/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof DnsModule>()),
  lookup: mocks.lookup,
}));
vi.mock(import('../snapshot/sensitivity-guard.js'), async (original) => ({
  ...(await original()),
  withPageFieldSensitivity: (_page, _timeout, capture) => capture(),
}));

vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConnectionModule>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
  resolveRefLocator: (page: unknown, ref: string) =>
    Promise.resolve().then(() => {
      const pinned = mocks.pinned(page, ref) as unknown;
      return {
        locator: mocks.locator(page, ref) as unknown,
        info: mocks.info(page, ref) as unknown,
        ...(pinned !== undefined ? { pin: () => Promise.resolve(pinned) } : {}),
      };
    }),
  ensurePageState: mocks.state,
  tryTerminateExecutionForPage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof SecurityModule>()),
  resolveStrictExistingPathsWithinRoot: (opts: { requestedPaths: string[] }) =>
    Promise.resolve({ ok: true, paths: opts.requestedPaths }),
}));
vi.mock('./frame-origin.js', () => ({
  frameDocument: () => Promise.resolve({ id: 'document', origin: 'null' }),
  pageDocuments: () => Promise.resolve({ documents: new Set(['document']), origins: new Set<string>() }),
}));

import { downloadViaPlaywright, waitForDownloadViaPlaywright } from './download.js';
import { evaluateViaPlaywright } from './evaluate.js';
import {
  hoverViaPlaywright,
  scrollIntoViewViaPlaywright,
  setInputFilesViaPlaywright,
  armFileUploadViaPlaywright,
  clickViaPlaywright,
  typeViaPlaywright,
  selectOptionViaPlaywright,
  dragViaPlaywright,
  fillFormViaPlaywright,
  mouseClickViaPlaywright,
  uploadViaPlaywright,
} from './interaction.js';
import { createFakeNavigationFence } from './navigation-fence.test-support.js';
import { withPageNavigationRequestGuard } from './navigation.js';
import { waitForViaPlaywright } from './wait.js';

beforeEach(() => {
  mocks.lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  mocks.pinned.mockReset().mockReturnValue(undefined);
  mocks.info.mockReset().mockReturnValue(undefined);
});

function fixture(
  afterDispatch?: () => Promise<void>,
  chooserOnly = false,
  requestUrl = 'http://169.254.169.254/latest/meta-data/',
) {
  const frame = { url: () => 'about:blank', parentFrame: () => null };
  const sent = vi.fn();
  const preserved = vi.fn();
  const fence = createFakeNavigationFence({ url: () => page.url() });
  const dispatch = vi.fn(async () => {
    const outcome = await fence.pauseDocument(requestUrl);
    if (outcome.continued) sent();
    else if (outcome.errorReason === 'Aborted') preserved();
    await afterDispatch?.();
  });
  const input = { ownerFrame: () => Promise.resolve(frame), evaluate: () => Promise.resolve() };
  const chooser = { setFiles: dispatch, element: () => input };
  const page = Object.assign(new EventEmitter(), {
    url: (): string => 'about:blank',
    mainFrame: () => frame,
    frames: () => [frame],
    isClosed: () => false,
    context: () => ({ newCDPSession: fence.newCDPSession }),
    waitForFunction: async () => {
      await dispatch();
      return { dispose: () => Promise.resolve() };
    },
    evaluateHandle: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    waitForEvent: () => Promise.resolve(chooser),
    keyboard: { press: vi.fn().mockResolvedValue(undefined) },
    mouse: { click: dispatch, up: vi.fn().mockResolvedValue(undefined) },
    evaluate: dispatch,
  });
  const locator = {
    hover: dispatch,
    waitFor: vi.fn().mockResolvedValue(undefined),
    evaluate: dispatch,
    setInputFiles: dispatch,
    elementHandle: () =>
      Promise.resolve({
        ownerFrame: () => Promise.resolve(frame),
        asElement: vi.fn(),
        fill: dispatch,
        evaluate: () => Promise.resolve({ kind: 'other' }),
        dispose: () => Promise.resolve(),
      }),
    click: chooserOnly ? () => Promise.resolve() : dispatch,
    dblclick: dispatch,
    fill: dispatch,
    selectOption: dispatch,
    dragTo: dispatch,
  };
  mocks.page.mockResolvedValue(page);
  mocks.locator.mockReturnValue(locator);
  mocks.state.mockReturnValue({
    armIdUpload: 0,
    nextArmIdUpload: 0,
    armIdDownload: 0,
    nextArmIdDownload: 0,
    downloadWaiterDepth: 0,
  });
  return { page, locator, fence, sent, preserved, dispatch };
}

const options = (ssrfPolicy?: SsrfPolicy) => ({
  cdpUrl: 'http://localhost:9222',
  targetId: 'target',
  ssrfPolicy,
});

describe('fallback role click identity', () => {
  function pinnedTarget() {
    let current = true;
    let checked = false;
    const stale = new StaleRefError('e1', undefined, 'document-replaced');
    const element = {
      asElement: vi.fn(),
      hover: vi.fn().mockResolvedValue(undefined),
      click: vi.fn(() => {
        checked = true;
        return Promise.resolve();
      }),
      dblclick: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockImplementation(() => Promise.resolve(checked ? 'true' : 'false')),
    };
    const pinned = {
      element,
      assertCurrent: vi.fn(() => (current ? Promise.resolve() : Promise.reject(stale))),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    mocks.pinned.mockReturnValue(pinned);
    return {
      element,
      pinned,
      replaceDocument: () => {
        current = false;
      },
    };
  }

  const operations = {
    type: () => typeViaPlaywright({ ...options(), ref: 'e1', text: 'sample' }),
    select: () => selectOptionViaPlaywright({ ...options(), ref: 'e1', values: ['choice'] }),
    fill: () => fillFormViaPlaywright({ ...options(), fields: [{ ref: 'e1', type: 'text', value: 'sample' }] }),
    scroll: () => scrollIntoViewViaPlaywright({ ...options(), ref: 'e1' }),
    drag: () => dragViaPlaywright({ ...options(), startRef: 'e1', endRef: 'e2' }),
    upload: () => setInputFilesViaPlaywright({ ...options(), ref: 'e1', paths: ['/validated/file.txt'] }),
    download: () => downloadViaPlaywright({ ...options(), ref: 'e1', path: join(DEFAULT_DOWNLOAD_DIR, 'report.txt') }),
  };
  it.each(Object.keys(operations) as (keyof typeof operations)[])(
    'keeps %s on its original role element during retries',
    async (name) => {
      const { dispatch } = fixture();
      const target = pinnedTarget();
      const detached = vi.fn(() => {
        target.replaceDocument();
        return Promise.reject(new Error('element detached'));
      });
      Object.assign(target.element, {
        fill: detached,
        selectOption: detached,
        hover: detached,
        setInputFiles: detached,
        click: detached,
      });
      if (name === 'scroll') target.element.evaluate.mockImplementationOnce(detached);
      await expect(operations[name]()).rejects.toMatchObject({ name: 'StaleRefError' });
      expect(detached).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      expect(target.pinned.dispose).toHaveBeenCalled();
    },
  );

  it('keeps a waiting hover bound to its original role element', async () => {
    const { locator } = fixture();
    const target = pinnedTarget();
    target.element.hover.mockImplementationOnce(() => {
      target.replaceDocument();
      return Promise.reject(new Error('element detached'));
    });
    await expect(hoverViaPlaywright({ ...options(), ref: 'e1' })).rejects.toBeInstanceOf(StaleRefError);
    expect(locator.hover).not.toHaveBeenCalled();
    expect(target.pinned.dispose).toHaveBeenCalledOnce();
  });

  it('rejects hover navigation before a delayed click reaches the replacement document', async () => {
    const { locator } = fixture();
    const target = pinnedTarget();
    target.element.hover.mockImplementationOnce(() => {
      target.replaceDocument();
      return Promise.resolve();
    });
    await expect(
      clickViaPlaywright({
        ...options({ dangerouslyAllowPrivateNetwork: true }),
        ref: 'e1',
        delayMs: 1,
      }),
    ).rejects.toMatchObject({ name: 'StaleRefError', reason: 'document-replaced' });
    expect(target.element.click).not.toHaveBeenCalled();
    expect(locator.click).not.toHaveBeenCalled();
    expect(target.pinned.dispose).toHaveBeenCalledOnce();
  });

  it('converts a navigation during pinned click retries to a stale ref without using the lazy locator', async () => {
    const { locator } = fixture();
    const target = pinnedTarget();
    target.element.click.mockImplementationOnce(() => {
      target.replaceDocument();
      return Promise.reject(new Error('element detached during retry'));
    });
    await expect(
      clickViaPlaywright({ ...options({ dangerouslyAllowPrivateNetwork: true }), ref: 'e1' }),
    ).rejects.toMatchObject({ name: 'StaleRefError', reason: 'document-replaced' });
    expect(locator.click).not.toHaveBeenCalled();
    expect(target.pinned.dispose).toHaveBeenCalledOnce();
  });

  it('keeps stable checkable fallback controls on the pinned element', async () => {
    const { locator } = fixture();
    const target = pinnedTarget();
    mocks.info.mockReturnValue({ role: 'checkbox', name: 'Remember me' });
    await clickViaPlaywright({ ...options({ dangerouslyAllowPrivateNetwork: true }), ref: 'e1' });
    expect(target.element.click).toHaveBeenCalledOnce();
    expect(target.element.evaluate).toHaveBeenCalledTimes(2);
    expect(locator.click).not.toHaveBeenCalled();
    expect(locator.evaluate).not.toHaveBeenCalled();
    expect(target.pinned.dispose).toHaveBeenCalledOnce();
  });

  it('reports a stale pinned ref before the checkable JavaScript fallback', async () => {
    const { locator } = fixture();
    const target = pinnedTarget();
    mocks.info.mockReturnValue({ role: 'checkbox', name: 'Remember me' });
    target.element.click.mockResolvedValue(undefined);
    target.pinned.assertCurrent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new StaleRefError('e1', undefined, 'document-replaced'));
    await expect(
      clickViaPlaywright({ ...options({ dangerouslyAllowPrivateNetwork: true }), ref: 'e1' }),
    ).rejects.toMatchObject({ name: 'StaleRefError', reason: 'document-replaced' });
    expect(target.element.evaluate).toHaveBeenCalledTimes(11);
    expect(locator.evaluate).not.toHaveBeenCalled();
    expect(target.pinned.dispose).toHaveBeenCalledOnce();
  });
});

describe('drag cleanup', () => {
  const drag = () => dragViaPlaywright({ ...options(), startRef: 'e1', endRef: 'e2' });

  it('releases the mouse after a failed drag and preserves the drag error', async () => {
    const { page, locator } = fixture();
    const reason = new Error('drag interrupted');
    locator.dragTo.mockRejectedValueOnce(reason);
    await expect(drag()).rejects.toThrow(reason.message);
    expect(page.mouse.up).toHaveBeenCalledOnce();
  });

  it('returns the drag error while a stalled mouse release is still pending', async () => {
    const { page, locator } = fixture();
    const reason = new Error('drag interrupted');
    locator.dragTo.mockRejectedValueOnce(reason);
    let finishRelease!: () => void;
    page.mouse.up.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRelease = resolve;
      }),
    );
    try {
      await expect(drag()).rejects.toBe(reason);
      expect(page.mouse.up).toHaveBeenCalledOnce();
    } finally {
      finishRelease();
    }
  });

  it('leaves the native release alone after a successful drag', async () => {
    const { page, locator } = fixture();
    locator.dragTo.mockResolvedValueOnce(undefined);
    await drag();
    expect(page.mouse.up).not.toHaveBeenCalled();
  });
});

const actions = {
  hover: (policy?: SsrfPolicy) => hoverViaPlaywright({ ...options(policy), ref: 'e1' }),
  scroll: (policy?: SsrfPolicy) => scrollIntoViewViaPlaywright({ ...options(policy), ref: 'e1' }),
  upload: (policy?: SsrfPolicy) =>
    setInputFilesViaPlaywright({ ...options(policy), ref: 'e1', paths: ['/validated/file.txt'] }),
  chooser: async (policy?: SsrfPolicy) => {
    const { done } = await armFileUploadViaPlaywright({ ...options(policy), paths: ['/validated/file.txt'] });
    await done;
  },
  predicate: (policy?: SsrfPolicy) => waitForViaPlaywright({ ...options(policy), fn: () => true }),
};

describe('new mutation navigation guard call sites', () => {
  it.each(Object.keys(actions) as (keyof typeof actions)[])(
    '%s blocks a document before dispatch and allows explicit private opt-in',
    async (name) => {
      const blocked = fixture();
      await expect(actions[name]()).rejects.toThrow();
      expect(blocked.sent).not.toHaveBeenCalled();
      expect(blocked.preserved).toHaveBeenCalledOnce();
      const control = fixture();
      await actions[name]({ dangerouslyAllowPrivateNetwork: true });
      expect(control.sent).toHaveBeenCalled();
      expect(control.preserved).not.toHaveBeenCalled();
    },
  );

  it('guards the explicit download click before any network request', async () => {
    const blocked = fixture();
    await expect(
      downloadViaPlaywright({
        ...options(),
        ref: 'e1',
        path: join(DEFAULT_DOWNLOAD_DIR, 'bc-never-written.bin'),
        timeoutMs: 1000,
      }),
    ).rejects.toThrow();
    expect(blocked.sent).not.toHaveBeenCalled();
    expect(blocked.preserved).toHaveBeenCalledOnce();
  });

  it('allows the same download click with private opt-in and publishes its payload', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'bc-guard-download-'));
    const path = join(directory, 'payload.txt');
    const control = fixture();
    try {
      const pending = downloadViaPlaywright({
        ...options({ dangerouslyAllowPrivateNetwork: true }),
        ref: 'e1',
        path,
        outputRoots: [directory],
        timeoutMs: 3000,
      });
      await vi.waitFor(() => {
        expect(control.sent).toHaveBeenCalled();
      });
      control.page.emit('download', {
        url: () => 'http://169.254.169.254/file',
        suggestedFilename: () => 'payload.txt',
        createReadStream: () => Promise.resolve(Readable.from([Buffer.from('payload')])),
      });
      await expect(pending).resolves.toMatchObject({ path });
      expect(await readFile(path, 'utf8')).toBe('payload');
      expect(control.preserved).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects an unparsable wait predicate before any passive wait starts', async () => {
    const { dispatch } = fixture();
    const started = Date.now();
    await expect(
      waitForViaPlaywright({ ...options({ dangerouslyAllowPrivateNetwork: true }), timeMs: 400, fn: 'return (' }),
    ).rejects.toBeInstanceOf(SyntaxError);
    expect(Date.now() - started).toBeLessThan(300);
    expect(dispatch).not.toHaveBeenCalled();
    await waitForViaPlaywright({ ...options({ dangerouslyAllowPrivateNetwork: true }), timeMs: 400, fn: 'true' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('matches a wildcard url wait without regex backtracking', async () => {
    const { page } = fixture();
    const waitForURL = vi.fn().mockResolvedValue(undefined);
    Object.assign(page, { waitForURL });
    const policy = { dangerouslyAllowPrivateNetwork: true };
    await waitForViaPlaywright({ ...options(policy), url: '**/checkout/*' });
    const matcher = waitForURL.mock.calls[0]?.[0] as (url: URL) => boolean;
    expect(matcher(new URL('https://shop.example/checkout/success'))).toBe(true);
    expect(matcher(new URL('https://shop.example/cart'))).toBe(false);

    await waitForViaPlaywright({ ...options(policy), url: `${'*a'.repeat(28)}b` });
    const adversarial = waitForURL.mock.calls[1]?.[0] as (url: URL) => boolean;
    const started = Date.now();
    expect(adversarial(new URL(`https://shop.example/${'a'.repeat(2000)}`))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);

    await waitForViaPlaywright({ ...options(policy), url: 'https://shop.example/cart' });
    const exact = waitForURL.mock.calls[2]?.[0] as (url: URL) => boolean;
    expect(exact(new URL('https://shop.example/cart'))).toBe(true);
    expect(exact(new URL('https://shop.example/cart/extra'))).toBe(false);
  });

  it('saves to the literal path it validated instead of a trimmed one', async () => {
    const { mkdtemp, readFile, rm, stat } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'bc-literal-download-'));
    const path = join(directory, 'payload.txt ');
    const control = fixture();
    try {
      const pending = downloadViaPlaywright({
        ...options({ dangerouslyAllowPrivateNetwork: true }),
        ref: 'e1',
        path,
        outputRoots: [directory],
        allowedOutputRoots: [directory],
        timeoutMs: 3000,
      });
      await vi.waitFor(() => {
        expect(control.sent).toHaveBeenCalled();
      });
      control.page.emit('download', {
        url: () => 'http://169.254.169.254/file',
        suggestedFilename: () => 'payload.txt',
        createReadStream: () => Promise.resolve(Readable.from([Buffer.from('payload')])),
      });
      await expect(pending).resolves.toMatchObject({ path });
      expect(await readFile(path, 'utf8')).toBe('payload');
      await expect(stat(path.trim())).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(downloadViaPlaywright({ ...options(), ref: 'e1', path: '  ', timeoutMs: 1000 })).rejects.toThrow(
        'path is required',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a download waiter immediately on policy denial rather than its full timeout', async () => {
    const blocked = fixture();
    const pending = waitForDownloadViaPlaywright({
      ...options(),
      path: join(DEFAULT_DOWNLOAD_DIR, 'bc-never-written.bin'),
      timeoutMs: 30000,
    });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => {
      expect(blocked.page.listenerCount('download')).toBe(1);
    });
    await blocked.dispatch();
    await rejected;
    expect(blocked.sent).not.toHaveBeenCalled();
    expect(blocked.preserved).toHaveBeenCalledOnce();
    expect(blocked.page.listenerCount('download')).toBe(0);
  });
});

const cancellableActions = {
  click: (signal: AbortSignal) => clickViaPlaywright({ ...options(), ref: 'e1', signal }),
  doubleClick: (signal: AbortSignal) => clickViaPlaywright({ ...options(), ref: 'e1', doubleClick: true, signal }),
  delayedClick: (signal: AbortSignal) => clickViaPlaywright({ ...options(), ref: 'e1', delayMs: 1, signal }),
  hover: (signal: AbortSignal) => hoverViaPlaywright({ ...options(), ref: 'e1', signal }),
  type: (signal: AbortSignal) => typeViaPlaywright({ ...options(), ref: 'e1', text: 'value', signal }),
  select: (signal: AbortSignal) => selectOptionViaPlaywright({ ...options(), ref: 'e1', values: ['value'], signal }),
  drag: (signal: AbortSignal) => dragViaPlaywright({ ...options(), startRef: 'e1', endRef: 'e2', signal }),
  scroll: (signal: AbortSignal) => scrollIntoViewViaPlaywright({ ...options(), ref: 'e1', signal }),
  atomicUpload: (signal: AbortSignal) =>
    uploadViaPlaywright({ ...options(), ref: 'e1', paths: ['/validated/file.txt'], signal }),
};

describe('interaction policy preflight cancellation', () => {
  const preflightActions = {
    ...cancellableActions,
    fill: (signal: AbortSignal) =>
      fillFormViaPlaywright({ ...options(), fields: [{ ref: 'e1', type: 'text', value: 'value' }], signal }),
    mouse: (signal: AbortSignal) => mouseClickViaPlaywright({ ...options(), x: 1, y: 2, signal }),
    evaluate: (signal: AbortSignal) => evaluateViaPlaywright({ ...options(), fn: '() => 42', signal }),
    evaluateRef: (signal: AbortSignal) => evaluateViaPlaywright({ ...options(), ref: 'e1', fn: '() => 42', signal }),
  };

  it.each(Object.keys(preflightActions) as (keyof typeof preflightActions)[])(
    '%s cancels stalled DNS before dispatch and releases its fence',
    async (name) => {
      const { page, locator, fence, sent, preserved, dispatch } = fixture();
      page.url = () => `https://${name.toLowerCase()}.preflight.example/`;
      let finishLookup!: (addresses: { address: string; family: number }[]) => void;
      const lookup = new Promise((resolve) => {
        finishLookup = resolve;
      });
      mocks.lookup.mockReturnValue(lookup);
      const controller = new AbortController();
      const reason = new Error('cancel stalled preflight');
      const pending = preflightActions[name](controller.signal);
      const settled = vi.fn();
      void pending.then(settled, settled);
      try {
        await vi.waitFor(() => {
          expect(mocks.lookup).toHaveBeenCalled();
        });
        controller.abort(reason);
        await vi.waitFor(() => {
          expect(settled).toHaveBeenCalledWith(reason);
        });
        await expect(pending).rejects.toBe(reason);
      } finally {
        finishLookup([{ address: '93.184.216.34', family: 4 }]);
        await pending.catch(() => undefined);
      }
      await vi.waitFor(() => {
        expect(fence.releases()).toBe(1);
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(preserved).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
      // Assert native dispatch itself, not just requests allowed by the fence.
      expect(locator.waitFor).not.toHaveBeenCalled();
    },
  );

  it('dispatches normally after an uncancelled DNS preflight', async () => {
    const { page, sent } = fixture(undefined, false, 'https://allowed.preflight.example/next');
    page.url = () => 'https://allowed.preflight.example/';
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const controller = new AbortController();
    await hoverViaPlaywright({ ...options(), ref: 'e1', signal: controller.signal });
    expect(mocks.lookup).toHaveBeenCalled();
    expect(sent).toHaveBeenCalled();
  });

  it('cancels the reread current URL check before dispatch', async () => {
    const { page, fence } = fixture();
    let url = 'https://first.preflight.example/';
    page.url = () => url;
    let finishLookup!: (addresses: { address: string; family: number }[]) => void;
    mocks.lookup
      .mockImplementationOnce(() => {
        url = 'https://second.preflight.example/';
        return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLookup = resolve;
          }),
      );
    const controller = new AbortController();
    const reason = new Error('cancel second preflight');
    const action = vi.fn().mockResolvedValue(undefined);
    const pending = withPageNavigationRequestGuard({
      ...options(),
      page: page as unknown as Page,
      action,
      signal: controller.signal,
    });
    const settled = vi.fn();
    void pending.then(settled, settled);
    try {
      await vi.waitFor(() => {
        expect(mocks.lookup).toHaveBeenCalledTimes(2);
      });
      controller.abort(reason);
      await vi.waitFor(() => {
        expect(settled).toHaveBeenCalledWith(reason);
      });
      await expect(pending).rejects.toBe(reason);
    } finally {
      finishLookup([{ address: '93.184.216.34', family: 4 }]);
      await pending.catch(() => undefined);
    }
    await vi.waitFor(() => {
      expect(fence.releases()).toBe(1);
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('cancels evaluator current-page validation before dispatch', async () => {
    const { page, fence, sent } = fixture();
    page.url = () => 'https://explicit-evaluate.preflight.example/';
    let finishLookup!: (addresses: { address: string; family: number }[]) => void;
    mocks.lookup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = resolve;
        }),
    );
    const controller = new AbortController();
    const reason = new Error('cancel evaluator preflight');
    const pending = evaluateViaPlaywright({ ...options({}), fn: '() => 42', signal: controller.signal });
    const settled = vi.fn();
    void pending.then(settled, settled);
    try {
      await vi.waitFor(() => {
        expect(mocks.lookup).toHaveBeenCalledOnce();
      });
      controller.abort(reason);
      await vi.waitFor(() => {
        expect(settled).toHaveBeenCalledWith(reason);
      });
      await expect(pending).rejects.toBe(reason);
    } finally {
      finishLookup([{ address: '93.184.216.34', family: 4 }]);
      await pending.catch(() => undefined);
    }
    expect(sent).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(fence.releases()).toBe(1);
    });
  });
});

describe('native mutation cancellation and navigation policy precedence', () => {
  const cases = (Object.keys(cancellableActions) as (keyof typeof cancellableActions)[]).map((name) => ({
    name,
    chooserOnly: false,
  }));
  cases.push({ name: 'atomicUpload', chooserOnly: true });
  it.each(cases)(
    '$name retains its guard and policy error when native work ignores cancellation (chooserOnly=$chooserOnly)',
    async ({ name, chooserOnly }) => {
      const controller = new AbortController();
      let finishNative!: () => void;
      const native = new Promise<void>((resolve) => {
        finishNative = resolve;
      });
      let nativeStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        nativeStarted = resolve;
      });
      const blocked = fixture(async () => {
        controller.abort(new Error('caller cancelled'));
        nativeStarted();
        await native;
      }, chooserOnly);
      const pending = cancellableActions[name](controller.signal);
      const settled = vi.fn();
      void pending.then(settled, settled);
      const rejected = expect(pending).rejects.toThrow(/private|blocked|link-local/i);
      await started;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(blocked.sent).not.toHaveBeenCalled();
      expect(blocked.preserved).toHaveBeenCalledOnce();
      expect(blocked.fence.releases()).toBe(chooserOnly ? 1 : 0);
      expect(settled).not.toHaveBeenCalled();
      finishNative();
      await rejected;
      expect(blocked.fence.releases()).toBe(chooserOnly ? 2 : 1);
    },
  );
});
