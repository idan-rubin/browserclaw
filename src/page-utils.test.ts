import { EventEmitter } from 'node:events';

import type { Page, BrowserContext } from 'playwright-core';
import { describe, it, expect } from 'vitest';

import {
  normalizeTimeoutMs,
  toAIFriendlyError,
  bumpUploadArmId,
  bumpDialogArmId,
  bumpDownloadArmId,
  findNetworkRequestById,
  ensurePageState,
  ensureContextState,
  observeContext,
  truncateUtf16Safe,
} from './page-utils.js';
import type { PageState, NetworkRequest } from './types.js';

describe('page-controlled observation bounds', () => {
  it('bounds console and page-error text', () => {
    const events = new EventEmitter();
    const state = ensurePageState(events as unknown as Page);
    const long = `${'x'.repeat(2047)}😀${'y'.repeat(3000)}`;
    events.emit('console', {
      type: () => long,
      text: () => long,
      location: () => ({ url: long, lineNumber: 7, columnNumber: 3 }),
    });
    events.emit('pageerror', { name: long, message: long, stack: long });
    for (const value of [
      state.console[0].type,
      state.console[0].text,
      state.console[0].location?.url,
      state.errors[0].name,
      state.errors[0].message,
      state.errors[0].stack,
    ]) {
      expect(value).toBe('x'.repeat(2047));
    }
    expect(state.console[0].location?.lineNumber).toBe(7);
  });

  it('preserves short console messages', () => {
    const events = new EventEmitter();
    const state = ensurePageState(events as unknown as Page);
    events.emit('console', {
      type: () => 'log',
      text: () => 'hello',
      location: () => ({ url: 'https://example.com/', lineNumber: 1, columnNumber: 2 }),
    });
    expect(state.console[0].text).toBe('hello');
    expect(events.listenerCount('request')).toBe(0);
    expect(events.listenerCount('response')).toBe(0);
    expect(events.listenerCount('requestfailed')).toBe(0);
  });
});

// ─── Minimal mocks ───

function mockPage(): Page {
  return {
    on: () => {
      /* noop */
    },
    off: () => {
      /* noop */
    },
    url: () => 'about:blank',
    evaluate: () => Promise.resolve(undefined),
    context: () => ({ newCDPSession: () => Promise.resolve({}) }),
  } as unknown as Page;
}

function mockContext(): BrowserContext {
  return {
    pages: () => [],
    on: () => {
      /* noop */
    },
    addInitScript: () => Promise.resolve(),
  } as unknown as BrowserContext;
}

// ─────────────────────────────────────────────────────────────────────────────
// normalizeTimeoutMs
// ─────────────────────────────────────────────────────────────────────────────

describe('normalizeTimeoutMs', () => {
  it('uses fallback when undefined', () => {
    expect(normalizeTimeoutMs(undefined, 5000)).toBe(5000);
  });

  it('uses provided value when defined', () => {
    expect(normalizeTimeoutMs(10000, 5000)).toBe(10000);
  });

  it('clamps to minimum 500ms', () => {
    expect(normalizeTimeoutMs(0, 5000)).toBe(500);
    expect(normalizeTimeoutMs(100, 5000)).toBe(500);
    expect(normalizeTimeoutMs(-999, 5000)).toBe(500);
  });

  it('clamps to default max 120000ms', () => {
    expect(normalizeTimeoutMs(999999, 5000)).toBe(120000);
  });

  it('clamps to custom max', () => {
    expect(normalizeTimeoutMs(10000, 5000, 8000)).toBe(8000);
  });

  it('accepts exact boundary values', () => {
    expect(normalizeTimeoutMs(500, 5000)).toBe(500);
    expect(normalizeTimeoutMs(120000, 5000)).toBe(120000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// truncateUtf16Safe
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateUtf16Safe', () => {
  it('returns short strings unchanged', () => {
    expect(truncateUtf16Safe('abc', 5)).toBe('abc');
    expect(truncateUtf16Safe('abc', 3)).toBe('abc');
  });

  it('truncates to the limit', () => {
    expect(truncateUtf16Safe('abcdef', 4)).toBe('abcd');
  });

  it('backs off one unit rather than splitting a surrogate pair', () => {
    // 'aaa😀' is 5 UTF-16 units; cutting at 4 would leave a lone high surrogate.
    expect(truncateUtf16Safe('aaa\u{1F600}', 4)).toBe('aaa');
    expect(truncateUtf16Safe('aaa\u{1F600}', 5)).toBe('aaa\u{1F600}');
  });

  it('handles a zero limit', () => {
    expect(truncateUtf16Safe('abc', 0)).toBe('');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// toAIFriendlyError
// ─────────────────────────────────────────────────────────────────────────────

describe('toAIFriendlyError', () => {
  it('transforms strict mode violation', () => {
    const err = new Error('locator(foo).click: strict mode violation, resolved to 3 elements');
    const result = toAIFriendlyError(err, 'e5');
    expect(result.message).toContain('matched 3 elements');
    expect(result.message).toContain('e5');
    expect(result.message).toContain('snapshot');
  });

  it('transforms strict mode violation without count', () => {
    const err = new Error('strict mode violation');
    const result = toAIFriendlyError(err, 'e1');
    expect(result.message).toContain('matched multiple elements');
  });

  it('transforms timeout with visibility issue', () => {
    const err = new Error('Timeout 8000ms exceeded waiting for to be visible');
    const result = toAIFriendlyError(err, '.btn');
    expect(result.message).toContain('not found or not visible');
    expect(result.message).toContain('.btn');
  });

  it('transforms not visible error', () => {
    const err = new Error('element is not visible');
    const result = toAIFriendlyError(err, 'e3');
    expect(result.message).toContain('not interactable');
  });

  it('transforms pointer interception error', () => {
    const err = new Error('element intercepts pointer events');
    const result = toAIFriendlyError(err, 'e7');
    expect(result.message).toContain('not interactable');
    expect(result.message).toContain('hidden or covered');
  });

  it('names a blocking dialog by allow-listed attributes only', () => {
    const err = new Error(
      [
        'locator.click: Timeout 8000ms exceeded.',
        'Call log:',
        "  - waiting for locator('#save')",
        '    - <div id="consent" role="dialog" class="modal x" data-token="secret" aria-modal="true" aria-label="Cookie consent">We use cookies</div> intercepts pointer events',
      ].join('\n'),
    );
    const result = toAIFriendlyError(err, '#save', 3000);
    expect(result.message).toBe(
      'Element "#save" is not interactable (covered): <div id="consent" role="dialog" aria-label="Cookie consent" aria-modal="true"> intercepts pointer events. It is a dialog ("Cookie consent"): close or answer it (find its close, accept or cancel button in a new snapshot, or press Escape), then retry. If the dialog is what you meant to use, act on its controls instead.',
    );
  });

  it('names the hit element and its covering ancestor, and drops values on a parse failure', () => {
    const subtree = toAIFriendlyError(
      new Error(
        '<span class="icon"></span> from <iframe title="Chat" src="https://chat.test/?t=secret"></iframe> subtree intercepts pointer events',
      ),
      'e4',
    );
    expect(subtree.message).toContain('<iframe title="Chat"> intercepts pointer events at the click point (<span>)');
    expect(subtree.message).toContain('It is an embedded frame');
    expect(subtree.message).not.toContain('secret');
    const unparsable = toAIFriendlyError(
      new Error('<div title="a "quoted" thing" id="x">text</div> intercepts pointer events'),
      'e5',
    );
    expect(unparsable.message).toContain('<div> intercepts pointer events');
    expect(unparsable.message).not.toContain('quoted');
  });

  it('reports the caller timeout instead of the remaining budget', () => {
    expect(toAIFriendlyError(new Error('Timeout 7312ms exceeded'), 'e2', 8000).message).toContain(
      'timed out after 8000ms',
    );
  });

  it('transforms generic timeout', () => {
    const err = new Error('Timeout 5000ms exceeded');
    const result = toAIFriendlyError(err, 'e2');
    expect(result.message).toContain('timed out after 5000ms');
  });

  it('strips locator internals from unknown errors', () => {
    const err = new Error('locator(#foo).click: something went wrong');
    const result = toAIFriendlyError(err, '#foo');
    expect(result.message).not.toContain('locator(');
  });

  it('handles non-Error inputs', () => {
    const result = toAIFriendlyError('string error', 'e1');
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('string error');
  });

  it('handles null/undefined inputs', () => {
    const result = toAIFriendlyError(null, 'e1');
    expect(result).toBeInstanceOf(Error);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Arm ID bumping
// ─────────────────────────────────────────────────────────────────────────────

describe('arm ID bumping', () => {
  function makeState(): PageState {
    return {
      console: [],
      errors: [],
      requests: [],
      requestIds: new WeakMap(),
      nextRequestId: 0,
      armIdUpload: 0,
      armIdDialog: 0,
      armIdDownload: 0,
      nextArmIdUpload: 0,
      nextArmIdDialog: 0,
      nextArmIdDownload: 0,
      downloadWaiterDepth: 0,
    };
  }

  it('bumpUploadArmId increments and returns new value', () => {
    const state = makeState();
    expect(bumpUploadArmId(state)).toBe(1);
    expect(bumpUploadArmId(state)).toBe(2);
    expect(state.nextArmIdUpload).toBe(2);
  });

  it('bumpDialogArmId increments and returns new value', () => {
    const state = makeState();
    expect(bumpDialogArmId(state)).toBe(1);
    expect(bumpDialogArmId(state)).toBe(2);
    expect(state.nextArmIdDialog).toBe(2);
  });

  it('bumpDownloadArmId increments and returns new value', () => {
    const state = makeState();
    expect(bumpDownloadArmId(state)).toBe(1);
    expect(bumpDownloadArmId(state)).toBe(2);
    expect(state.nextArmIdDownload).toBe(2);
  });

  it('arm IDs are independent per type', () => {
    const state = makeState();
    bumpUploadArmId(state);
    bumpUploadArmId(state);
    bumpDialogArmId(state);
    expect(state.nextArmIdUpload).toBe(2);
    expect(state.nextArmIdDialog).toBe(1);
    expect(state.nextArmIdDownload).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// findNetworkRequestById
// ─────────────────────────────────────────────────────────────────────────────

describe('findNetworkRequestById', () => {
  function makeStateWithRequests(requests: NetworkRequest[]): PageState {
    return {
      console: [],
      errors: [],
      requests,
      requestIds: new WeakMap(),
      nextRequestId: requests.length,
      armIdUpload: 0,
      armIdDialog: 0,
      armIdDownload: 0,
      nextArmIdUpload: 0,
      nextArmIdDialog: 0,
      nextArmIdDownload: 0,
      downloadWaiterDepth: 0,
    };
  }

  it('finds request by ID', () => {
    const req: NetworkRequest = {
      id: 'r1',
      timestamp: '2026-01-01T00:00:00Z',
      method: 'GET',
      url: 'https://example.com',
      resourceType: 'document',
    };
    const state = makeStateWithRequests([req]);
    expect(findNetworkRequestById(state, 'r1')).toBe(req);
  });

  it('returns the last matching request (searches from end)', () => {
    const req1: NetworkRequest = {
      id: 'r1',
      timestamp: '2026-01-01T00:00:00Z',
      method: 'GET',
      url: 'https://example.com/1',
      resourceType: 'document',
    };
    const req2: NetworkRequest = {
      id: 'r1',
      timestamp: '2026-01-01T00:00:01Z',
      method: 'POST',
      url: 'https://example.com/2',
      resourceType: 'xhr',
    };
    const state = makeStateWithRequests([req1, req2]);
    expect(findNetworkRequestById(state, 'r1')).toBe(req2);
  });

  it('returns undefined for non-existent ID', () => {
    const state = makeStateWithRequests([]);
    expect(findNetworkRequestById(state, 'r999')).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ensurePageState
// ─────────────────────────────────────────────────────────────────────────────

describe('ensurePageState', () => {
  it('returns a new state for a fresh page', () => {
    const page = mockPage();
    const state = ensurePageState(page);
    expect(state.console).toEqual([]);
    expect(state.errors).toEqual([]);
    expect(state.requests).toEqual([]);
    expect(state.nextRequestId).toBe(0);
    expect(state.nextArmIdUpload).toBe(0);
    expect(state.nextArmIdDialog).toBe(0);
    expect(state.nextArmIdDownload).toBe(0);
  });

  it('returns the same state on subsequent calls (idempotent)', () => {
    const page = mockPage();
    const state1 = ensurePageState(page);
    const state2 = ensurePageState(page);
    expect(state1).toBe(state2);
  });

  it('returns different states for different pages', () => {
    const page1 = mockPage();
    const page2 = mockPage();
    const state1 = ensurePageState(page1);
    const state2 = ensurePageState(page2);
    expect(state1).not.toBe(state2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ensureContextState
// ─────────────────────────────────────────────────────────────────────────────

describe('ensureContextState', () => {
  it('returns a new state for a fresh context', () => {
    const ctx = mockContext();
    const state = ensureContextState(ctx);
    expect(state.traceActive).toBe(false);
  });

  it('returns the same state on subsequent calls (idempotent)', () => {
    const ctx = mockContext();
    const state1 = ensureContextState(ctx);
    const state2 = ensureContextState(ctx);
    expect(state1).toBe(state2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stealth gating
// ─────────────────────────────────────────────────────────────────────────────

describe('observeContext stealth gating', () => {
  it('does NOT inject stealth when disabled (default)', async () => {
    let calls = 0;
    const ctx = {
      addInitScript: () => {
        calls++;
        return Promise.resolve();
      },
      pages: () => [],
      on: () => {
        /* noop */
      },
      off: () => {
        /* noop */
      },
      once: () => {
        /* noop */
      },
    } as unknown as BrowserContext;
    await observeContext(ctx);
    expect(calls).toBe(0);
  });

  it('injects stealth via addInitScript when enabled', async () => {
    let calls = 0;
    const ctx = {
      addInitScript: () => {
        calls++;
        return Promise.resolve();
      },
      pages: () => [],
      on: () => {
        /* noop */
      },
      off: () => {
        /* noop */
      },
      once: () => {
        /* noop */
      },
    } as unknown as BrowserContext;
    await observeContext(ctx, { stealth: true });
    expect(calls).toBe(1);
  });

  it('does not leak stealth between contexts', async () => {
    let stealthCalls = 0;
    let plainCalls = 0;
    const stealthCtx = {
      addInitScript: () => {
        stealthCalls++;
        return Promise.resolve();
      },
      pages: () => [],
      on: () => {
        /* noop */
      },
      off: () => {
        /* noop */
      },
      once: () => {
        /* noop */
      },
    } as unknown as BrowserContext;
    const plainCtx = {
      addInitScript: () => {
        plainCalls++;
        return Promise.resolve();
      },
      pages: () => [],
      on: () => {
        /* noop */
      },
      off: () => {
        /* noop */
      },
      once: () => {
        /* noop */
      },
    } as unknown as BrowserContext;

    await observeContext(stealthCtx, { stealth: true });
    await observeContext(plainCtx);

    expect(stealthCalls).toBe(1);
    expect(plainCalls).toBe(0);
  });

  it('can enable stealth after a context was already observed', async () => {
    let calls = 0;
    const ctx = {
      addInitScript: () => {
        calls++;
        return Promise.resolve();
      },
      pages: () => [],
      on: () => {
        /* noop */
      },
      off: () => {
        /* noop */
      },
      once: () => {
        /* noop */
      },
    } as unknown as BrowserContext;

    await observeContext(ctx, { stealth: false });
    await observeContext(ctx, { stealth: true });

    expect(calls).toBe(1);
  });
});
