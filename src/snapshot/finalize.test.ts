import { describe, expect, it } from 'vitest';

import { finalizeSnapshot } from './finalize.js';

describe('final snapshot budgets', () => {
  it('counts nodes without refs and keeps property lines with their node', () => {
    const text = '- heading "Title"\n- link "Go" [ref=e1]\n  - /url: /go\n- button "Later" [ref=e2]';
    const refs = { e1: { role: 'link' }, e2: { role: 'button' } };
    const result = finalizeSnapshot(text, refs, undefined, 2.9);
    expect(result.snapshot).toBe(
      '- heading "Title"\n- link "Go" [ref=e1]\n  - /url: /go\n\n[...TRUNCATED - page too large]',
    );
    expect(result.truncated).toBe(true);
    expect(result.refs).toEqual({ e1: refs.e1 });
    expect(result.stats).toEqual({ chars: result.snapshot.length, lines: 5, refs: 1, interactive: 1 });
  });

  it.each([2, 0, 0.5, -1, Infinity, NaN])('leaves an in-budget snapshot unchanged for limit %s', (limit) => {
    const text = '- text: One\n- text: Two';
    const result = finalizeSnapshot(text, {}, text.length, limit);
    expect(result.snapshot).toBe(text);
    expect(result.truncated).toBeUndefined();
  });

  it('reserves marker space only when a budget is exceeded', () => {
    const text = '- button "A" [ref=e1]\n- text: B';
    const result = finalizeSnapshot(text, { e1: { role: 'button' } }, 30, 1);
    expect(result.snapshot).toBe('- button "A" [ref=e1]\n\n…');
    expect(finalizeSnapshot(text, {}, 12, 1).snapshot).toBe('…');
  });

  it.each([31, 32])('keeps the upstream marker at the %i-character boundary', (maxChars) => {
    const result = finalizeSnapshot('- button "A long button name" [ref=e1]', { e1: { role: 'button' } }, maxChars);
    expect(result.snapshot).toBe('[...TRUNCATED - page too large]');
    expect(result.snapshot.length).toBeLessThanOrEqual(maxChars);
    expect(result.refs).toEqual({});
  });

  it('uses the compact marker below the full-marker boundary', () => {
    expect(finalizeSnapshot('a'.repeat(50), {}, 30).snapshot).toBe('…');
  });
});
