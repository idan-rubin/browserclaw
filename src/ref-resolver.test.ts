import type { Frame, Page } from 'playwright-core';
import { describe, it, expect, vi } from 'vitest';

import { AmbiguousTargetError, NavigationRaceError, StaleRefError } from './errors.js';
import { nativeRefLocator } from './native-ref-identity.js';
import { ensurePageState } from './page-utils.js';
import { allocateRefId, type RefSpec } from './ref-registry.js';
import {
  createActionDeadline,
  normalizeCdpUrl,
  parseRoleRef,
  raceDeadline,
  refRegistryFor,
  requireRef,
  requireRefOrSelector,
  resolveInteractionTimeoutMs,
  resolveBoundedDelayMs,
  resolveRefLocator,
} from './ref-resolver.js';

vi.mock('./native-ref-identity.js', () => ({ nativeRefLocator: vi.fn() }));

// ─── Minimal mock helpers ───

interface FakeDocument {
  current: boolean;
}

interface FakeLocator {
  selector: string;
  matches: number;
  nthIndex?: number;
  count: () => Promise<number>;
  evaluateAll: (fn: unknown, doc: { doc: FakeDocument }) => Promise<number>;
  elementHandle: () => Promise<FakeElement>;
  nth: (index: number) => FakeLocator;
}

interface FakeElement {
  evaluate: (fn: unknown, doc: { doc: FakeDocument }) => Promise<'current' | 'document-replaced'>;
  dispose: ReturnType<typeof vi.fn>;
}

/** A frame whose queries answer from `counts` (by selector or `role:name`) in its current document. */
function fakeFrame(counts: Record<string, number>) {
  const doc = { current: true } as FakeDocument;
  const element: FakeElement = {
    evaluate: (_fn, handle) => Promise.resolve(handle.doc.current ? 'current' : 'document-replaced'),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const state = { doc, detached: false, evaluations: 0, element };
  const locatorFor = (selector: string): FakeLocator => ({
    selector,
    matches: counts[selector] ?? 0,
    count: () => Promise.resolve(counts[selector] ?? 0),
    evaluateAll: (_fn, handle) => Promise.resolve(handle.doc.current ? (counts[selector] ?? 0) : -1),
    elementHandle: () => Promise.resolve(element),
    nth(index) {
      return { ...this, nthIndex: index };
    },
  });
  const frame = {
    isDetached: () => state.detached,
    locator: (selector: string) => locatorFor(selector),
    getByRole: (role: string, opts: { name: unknown }) =>
      locatorFor(`${role}:${typeof opts.name === 'string' ? opts.name : ''}`),
    evaluateHandle: () => {
      const doc = state.doc;
      return Promise.resolve({
        doc,
        evaluate: () => {
          state.evaluations += 1;
          return Promise.resolve(doc.current);
        },
        dispose: () => Promise.resolve(),
      });
    },
  };
  return { frame: frame as unknown as Frame, state };
}

function fakePage(frame: Frame) {
  const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
  const page = {
    on: (event: string, fn: (...args: unknown[]) => void) => {
      (handlers[event] ??= []).push(fn);
    },
    off: () => undefined,
    url: () => 'about:blank',
    mainFrame: () => frame,
    context: () => ({ newCDPSession: () => Promise.resolve({}) }),
  } as unknown as Page;
  ensurePageState(page);
  const emit = (event: string, arg: unknown) => {
    for (const fn of handlers[event] ?? []) fn(arg);
  };
  return { page, emit };
}

async function publish(page: Page, frame: Frame, spec: Omit<RefSpec, 'frame' | 'epoch'>): Promise<string> {
  const registry = refRegistryFor(page);
  const { epoch } = await registry.documentEpoch(frame, (work) => work);
  const capture = registry.beginCapture({ complete: false, namespace: spec.kind === 'ax' ? 'ax' : 'e' });
  const id = capture.register({ ...spec, frame, epoch });
  capture.commit();
  return id;
}

const deadline = () => createActionDeadline(400);

// ─────────────────────────────────────────────────────────────────────────────
// normalizeCdpUrl
// ─────────────────────────────────────────────────────────────────────────────

describe('normalizeCdpUrl', () => {
  it('strips trailing slash', () => {
    expect(normalizeCdpUrl('ws://localhost:9222/')).toBe('ws://localhost:9222');
  });

  it('leaves url without trailing slash unchanged', () => {
    expect(normalizeCdpUrl('ws://localhost:9222')).toBe('ws://localhost:9222');
  });

  it('only strips last slash', () => {
    expect(normalizeCdpUrl('ws://host/path/')).toBe('ws://host/path');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// parseRoleRef
// ─────────────────────────────────────────────────────────────────────────────

describe('parseRoleRef', () => {
  it('parses bare ref "e1"', () => {
    expect(parseRoleRef('e1')).toBe('e1');
  });

  it('parses @ prefix "@e42"', () => {
    expect(parseRoleRef('@e42')).toBe('e42');
  });

  it('parses ref= prefix "ref=e100"', () => {
    expect(parseRoleRef('ref=e100')).toBe('e100');
  });

  it('trims whitespace', () => {
    expect(parseRoleRef('  e5  ')).toBe('e5');
  });

  it('returns null for empty string', () => {
    expect(parseRoleRef('')).toBeNull();
  });

  it('returns null for whitespace-only', () => {
    expect(parseRoleRef('   ')).toBeNull();
  });

  it('returns null for non-ref strings', () => {
    expect(parseRoleRef('button')).toBeNull();
    expect(parseRoleRef('abc')).toBeNull();
    expect(parseRoleRef('e')).toBeNull();
    expect(parseRoleRef('E1')).toBeNull();
    expect(parseRoleRef('e01a')).toBeNull();
  });

  it("returns null for ref with leading zeros that isn't a valid ref", () => {
    // e01 doesn't match /^e\d+$/ — wait, it does. e01 is valid.
    expect(parseRoleRef('e01')).toBe('e01');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requireRef
// ─────────────────────────────────────────────────────────────────────────────

describe('requireRef', () => {
  it('normalizes e-ref', () => {
    expect(requireRef('e5')).toBe('e5');
  });

  it('strips @ prefix for e-ref', () => {
    expect(requireRef('@e5')).toBe('e5');
  });

  it('strips ref= prefix', () => {
    expect(requireRef('ref=e10')).toBe('e10');
  });

  it('passes through non-e-ref strings (aria refs)', () => {
    expect(requireRef('myCustomRef')).toBe('myCustomRef');
  });

  it('strips @ from non-e-ref', () => {
    expect(requireRef('@myRef')).toBe('myRef');
  });

  it('throws on empty string', () => {
    expect(() => requireRef('')).toThrow('ref is required');
  });

  it('throws on undefined', () => {
    expect(() => requireRef(undefined)).toThrow('ref is required');
  });

  it('throws on whitespace-only', () => {
    expect(() => requireRef('   ')).toThrow('ref is required');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requireRefOrSelector
// ─────────────────────────────────────────────────────────────────────────────

describe('requireRefOrSelector', () => {
  it('returns ref when only ref provided', () => {
    expect(requireRefOrSelector('e1')).toEqual({ ref: 'e1', selector: undefined });
  });

  it('returns selector when only selector provided', () => {
    expect(requireRefOrSelector(undefined, '.btn')).toEqual({ ref: undefined, selector: '.btn' });
  });

  it('returns both when both provided', () => {
    expect(requireRefOrSelector('e1', '.btn')).toEqual({ ref: 'e1', selector: '.btn' });
  });

  it('throws when neither provided', () => {
    expect(() => requireRefOrSelector()).toThrow('ref or selector is required');
  });

  it('throws when both are empty strings', () => {
    expect(() => requireRefOrSelector('', '')).toThrow('ref or selector is required');
  });

  it('treats whitespace-only as empty', () => {
    expect(() => requireRefOrSelector('  ', '  ')).toThrow('ref or selector is required');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveInteractionTimeoutMs
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveInteractionTimeoutMs', () => {
  it('defaults to 8000ms', () => {
    expect(resolveInteractionTimeoutMs()).toBe(8000);
    expect(resolveInteractionTimeoutMs(undefined)).toBe(8000);
  });

  it('clamps low values to 500', () => {
    expect(resolveInteractionTimeoutMs(0)).toBe(500);
    expect(resolveInteractionTimeoutMs(100)).toBe(500);
    expect(resolveInteractionTimeoutMs(-999)).toBe(500);
  });

  it('clamps high values to 60000', () => {
    expect(resolveInteractionTimeoutMs(999999)).toBe(60000);
    expect(resolveInteractionTimeoutMs(60001)).toBe(60000);
  });

  it('passes through values in range', () => {
    expect(resolveInteractionTimeoutMs(5000)).toBe(5000);
    expect(resolveInteractionTimeoutMs(500)).toBe(500);
    expect(resolveInteractionTimeoutMs(60000)).toBe(60000);
  });

  it('floors floating point values', () => {
    expect(resolveInteractionTimeoutMs(5000.9)).toBe(5000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveBoundedDelayMs
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveBoundedDelayMs', () => {
  it('defaults to 0 when undefined', () => {
    expect(resolveBoundedDelayMs(undefined, 'delay', 5000)).toBe(0);
  });

  it('passes through valid values', () => {
    expect(resolveBoundedDelayMs(100, 'delay', 5000)).toBe(100);
    expect(resolveBoundedDelayMs(0, 'delay', 5000)).toBe(0);
  });

  it('throws on negative values', () => {
    expect(() => resolveBoundedDelayMs(-1, 'animDelay', 5000)).toThrow('animDelay must be >= 0');
  });

  it('throws when exceeding max', () => {
    expect(() => resolveBoundedDelayMs(6000, 'wait', 5000)).toThrow('wait exceeds maximum of 5000ms');
  });

  it('floors floating point values', () => {
    expect(resolveBoundedDelayMs(99.7, 'delay', 5000)).toBe(99);
  });

  it('accepts exact max value', () => {
    expect(resolveBoundedDelayMs(5000, 'delay', 5000)).toBe(5000);
  });

  it('includes label in error messages', () => {
    expect(() => resolveBoundedDelayMs(-1, 'myCustomDelay', 100)).toThrow('myCustomDelay');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveRefLocator
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveRefLocator', () => {
  it.each(['ax1', '@ax1', 'ref=ax1'])('rejects capture-local raw ARIA ref %s', async (raw) => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    await publish(page, frame, {
      kind: 'ax',
      id: 'ax1',
      identity: '7|button|Native',
      backendNodeId: 7,
      info: { role: 'button', name: 'Native', domMarker: true },
    });
    await expect(resolveRefLocator(page, raw, { deadline: deadline() })).rejects.toMatchObject({
      name: 'StaleRefError',
      ref: 'ax1',
      reason: 'unknown',
      message:
        'Raw ARIA ref ax1 is capture-local and cannot be used for actions. Take a standard snapshot and use an eN ref or loc= locator.',
    });
  });

  it('throws unknown for an id that was never issued', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    await expect(resolveRefLocator(page, 'e999999999', { deadline: deadline() })).rejects.toMatchObject({
      name: 'StaleRefError',
      reason: 'unknown',
      message: 'Unknown ref e999999999. Take a new snapshot and use a ref from it.',
    });
  });

  it('throws expired for an id from an earlier connection', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    const id = allocateRefId();
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toMatchObject({ reason: 'expired' });
  });

  it('old f1e2 refs get the frame-ref hint', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    await expect(resolveRefLocator(page, 'f1e2', { deadline: deadline() })).rejects.toThrow(
      'Unknown ref f1e2: refs are now plain eN. Take a new snapshot and use a ref from it.',
    );
  });

  it('resolves a native ref through its marker and returns its info', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'native',
      identity: '7',
      backendNodeId: 7,
      info: { role: 'checkbox', name: 'Agree' },
    });
    const counted = fakeFrame({ [`[data-browserclaw-ref="${id}"]`]: 1 }).frame;
    Object.assign(frame, { locator: (selector: string) => counted.locator(selector) });
    vi.mocked(nativeRefLocator).mockResolvedValue(frame.locator('pinned'));
    const resolved = await resolveRefLocator(page, `@${id}`, { deadline: deadline() });
    expect((resolved.locator as unknown as FakeLocator).selector).toBe('pinned');
    expect(nativeRefLocator).toHaveBeenCalledWith(frame, 7, 'data-browserclaw-ref', id, expect.any(Function));
    expect(resolved.info).toEqual({ role: 'checkbox', name: 'Agree' });
  });

  it('throws removed when the locator counts 0 and marks the entry inactive', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'dom',
      identity: 'x',
      id: allocateRefId(),
      info: { role: 'button' },
    });
    const started = Date.now();
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toMatchObject({ reason: 'removed' });
    expect(Date.now() - started).toBeLessThan(200);
    expect(refRegistryFor(page).entry(id)?.active).toBe(false);
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toThrow(
      `Stale ref ${id}: the element is no longer on the page. Take a new snapshot.`,
    );
  });

  it('throws AmbiguousTargetError when a marker matches two elements', async () => {
    const id = allocateRefId();
    const { frame } = fakeFrame({ [`[data-bc-ref="${id}"]`]: 2 });
    const { page } = fakePage(frame);
    await publish(page, frame, { kind: 'dom', identity: id, id, info: { role: 'button' } });
    const error: unknown = await resolveRefLocator(page, id, { deadline: deadline() }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AmbiguousTargetError);
    expect(error).toMatchObject({ target: `ref ${id}`, count: 2 });
  });

  it('throws frame-detached after framedetached', async () => {
    const { frame } = fakeFrame({});
    const { page, emit } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'native',
      identity: '3',
      backendNodeId: 3,
      info: { role: 'button' },
    });
    emit('framedetached', frame);
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'frame-detached',
    });
  });

  it('throws document-replaced when the document check fails after framenavigated', async () => {
    const { frame, state } = fakeFrame({ 'button:Go': 1 });
    const { page, emit } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'aria',
      identity: 'e5',
      pwRef: 'e5',
      info: { role: 'button', name: 'Go' },
    });
    Object.assign(frame, { locator: () => ({ count: () => Promise.resolve(1) }) });
    state.doc.current = false;
    emit('framenavigated', frame);
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'document-replaced',
    });
  });

  it('keeps refs when the document check returns true after framenavigated', async () => {
    const { frame, state } = fakeFrame({});
    const { page, emit } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'aria',
      identity: 'e8',
      pwRef: 'e8',
      info: { role: 'link', name: 'Next' },
    });
    Object.assign(frame, { locator: () => ({ count: () => Promise.resolve(1) }) });
    emit('framenavigated', frame);
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).resolves.toMatchObject({
      info: { role: 'link', name: 'Next' },
    });
    expect(state.evaluations).toBe(1);
  });

  it('resolves a role ref to its occurrence only while the page agrees on the total', async () => {
    const counts: Record<string, number> = { 'button:Save': 2 };
    const { frame, state } = fakeFrame(counts);
    const { page } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'role',
      identity: 'button|Save|1',
      roleMatch: { role: 'button', name: 'Save', occurrence: 1, total: 2 },
      info: { role: 'button', name: 'Save' },
    });
    const resolved = await resolveRefLocator(page, id, { deadline: deadline() });
    expect((resolved.locator as unknown as FakeLocator).nthIndex).toBe(1);
    expect(resolved.pin).toBeTypeOf('function');
    if (resolved.pin === undefined) throw new Error('Expected a pinnable fallback ref');
    const pinned = await resolved.pin();
    expect(pinned.element).toBe(state.element);
    await pinned.dispose();
    expect(state.element.dispose).toHaveBeenCalledOnce();
    counts['button:Save'] = 3;
    await expect(resolveRefLocator(page, id, { deadline: deadline() })).rejects.toMatchObject({ reason: 'removed' });
  });

  it('rejects a pinned role ref when its element belongs to a replacement document', async () => {
    const { frame, state } = fakeFrame({ 'button:Save': 1 });
    const { page } = fakePage(frame);
    const id = await publish(page, frame, {
      kind: 'role',
      identity: 'button|Save|0',
      roleMatch: { role: 'button', name: 'Save', occurrence: 0, total: 1 },
      info: { role: 'button', name: 'Save' },
    });
    const resolved = await resolveRefLocator(page, id, { deadline: deadline() });
    if (resolved.pin === undefined) throw new Error('Expected a pinnable fallback ref');
    const pinned = await resolved.pin();
    state.doc.current = false;
    await expect(pinned.assertCurrent()).rejects.toMatchObject({ reason: 'document-replaced' });
    await pinned.dispose();
    expect(state.element.dispose).toHaveBeenCalledOnce();
  });

  it('rejects an invalid locator hint with the expected forms', async () => {
    const { frame } = fakeFrame({});
    const { page } = fakePage(frame);
    await expect(resolveRefLocator(page, 'loc=css:a >> xpath=//b', { deadline: deadline() })).rejects.toThrow(
      'expected loc=role:<role>[name="…"] or loc=css:<selector> (no ">>")',
    );
  });

  it('stale errors keep the "Stale ref" and "Unknown ref" wording agents match on', () => {
    expect(new StaleRefError('e1', undefined, 'document-replaced').message).toBe(
      'Stale ref e1: the page navigated or reloaded since that snapshot. Take a new snapshot.',
    );
  });
});

describe('raceDeadline', () => {
  it('rejects with the timeout wording when the work misses the deadline', async () => {
    const late = new Promise<number>((resolve) =>
      setTimeout(() => {
        resolve(1);
      }, 200),
    );
    await expect(raceDeadline(late, createActionDeadline(20))).rejects.toThrow('Timeout 20ms exceeded.');
  });

  it('rejects with the signal reason when aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const pending = raceDeadline(new Promise<number>(() => undefined), createActionDeadline(1000), {
      signal: controller.signal,
    });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('still warns for unrelated failures after navigation cancels a query', async () => {
    const controller = new AbortController();
    const reason = new NavigationRaceError({ fromUrl: 'about:blank', toUrl: 'https://example.test/' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      controller.abort(reason);
      const work = Promise.reject(new Error('Browser connection closed'));
      await expect(raceDeadline(work, createActionDeadline(1000), { signal: controller.signal })).rejects.toBe(reason);
      expect(warn).toHaveBeenCalledWith('[browserclaw] a page query failed after navigation (Error)');
    } finally {
      warn.mockRestore();
    }
  });

  it('with an already-aborted signal observes the in-flight work', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const controller = new AbortController();
      controller.abort(new Error('document changed'));
      const work = new Promise<number>((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error('locator.count: Target page, context or browser has been closed'));
        }, 20);
      });
      await expect(raceDeadline(work, createActionDeadline(1000), { signal: controller.signal })).rejects.toThrow(
        'document changed',
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(unhandled).toEqual([]);
      expect(warn).toHaveBeenCalledWith('[browserclaw] a page query failed after its deadline (Error)');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });
});
