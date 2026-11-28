import { describe, expect, it } from 'vitest';

import { durableId, formatCssHint, formatRoleHint, parseLocatorHint } from './locator-hint.js';

describe('parseLocatorHint', () => {
  it('parses role hints with JSON-escaped names', () => {
    expect(parseLocatorHint('loc=role:button[name="Save \\"draft\\""]')).toEqual({
      kind: 'role',
      role: 'button',
      name: 'Save "draft"',
    });
    expect(parseLocatorHint(formatRoleHint('link', 'Read more'))).toEqual({
      kind: 'role',
      role: 'link',
      name: 'Read more',
    });
  });

  it('parses css hints and rejects >> chaining, empty and over-long values', () => {
    expect(parseLocatorHint('loc=css:[data-testid="save"]')).toEqual({ kind: 'css', css: '[data-testid="save"]' });
    for (const bad of ['loc=css:div >> xpath=//a', 'loc=css:', 'loc=css:   ', `loc=css:${'a'.repeat(513)}`])
      expect(() => parseLocatorHint(bad)).toThrow('Invalid locator hint');
  });

  it('rejects unknown kinds, non-interactive roles and empty names', () => {
    for (const bad of ['loc=xpath://a', 'e12', 'loc=role:heading[name="Title"]', 'loc=role:button[name=""]'])
      expect(() => parseLocatorHint(bad)).toThrow(
        'expected loc=role:<role>[name="…"] or loc=css:<selector> (no ">>").',
      );
  });
});

describe('formatCssHint and durableId', () => {
  it('formats #id for identifiers and [id="…"] otherwise, escaping only backslash and quote', () => {
    expect(formatCssHint('id', 'email')).toBe('loc=css:#email');
    expect(formatCssHint('id', 'user.email')).toBe('loc=css:[id="user.email"]');
    expect(formatCssHint('data-testid', 'say "hi" \\ now')).toBe('loc=css:[data-testid="say \\"hi\\" \\\\ now"]');
  });

  it('durableId rejects radix-, :r1:, long hex, 4-digit runs and 61-char ids', () => {
    expect(durableId('email')).toBe(true);
    expect(durableId('checkout-submit')).toBe(true);
    for (const id of ['radix-12', ':r1:', 'el-a3f9c0d2e1', 'row-2024', 'x'.repeat(61), 'mui-5', '__next'])
      expect(durableId(id)).toBe(false);
  });
});
