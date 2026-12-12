import { describe, expect, it } from 'vitest';

import { waitUrlMatcher } from './wait-url.js';

it.each([
  ['**/{cart,checkout}', '/cart', true],
  ['**/{cart,checkout}', '/checkout', true],
  ['**/{cart,checkout}', '/cartoon', false],
  ['**/{cart,checkout}', '/other', false],
  ['**/{ca*,buy}/{done,paid}', '/cart/done', true],
  ['**/{a,ab}c', '/abc', true],
  ['**/{,abc}d', '/d', true],
  ['**/a\\*b', '/a*b', true],
  ['**/a\\*b', '/abb', false],
  ['**/a\\,b', '/a,b', true],
  ['**/a\\,b', '/ab', false],
])('matches %s against %s', (pattern, path, expected) => {
  expect(waitUrlMatcher(pattern)(new URL(path, 'https://example.test'))).toBe(expected);
});

it('merges overlapping alternatives without expanding their product', () => {
  const matches = waitUrlMatcher('**/' + '{a,aa}'.repeat(40) + 'b');
  expect(matches(new URL('https://example.test/' + 'a'.repeat(60) + 'b'))).toBe(true);
  expect(matches(new URL('https://example.test/' + 'a'.repeat(60) + 'c'))).toBe(false);
});

it.each(['**/{a,b', '**/a,b}', '**/{a,{b,c}}'])('does not expand malformed alternatives in %s', (pattern) => {
  expect(waitUrlMatcher(pattern)(new URL('https://example.test/a'))).toBe(false);
});

describe('URL wait patterns', () => {
  it.each([
    ['HTTPS://EXAMPLE.com:443', 'https://example.com/', true],
    ['https://example.com/', 'https://example.com/login', false],
    ['**/api/*', 'https://example.com/api/nested/value', false],
    ['**/api/**/{done,ready}', 'https://example.com/api/ready', true],
    ['**/api/**/{done,ready}', 'https://example.com/api/v2/items/done', true],
    ['**/api/**/{done,ready}', 'https://example.com/api/v2/no', false],
    ['**/api/*}', 'https://example.com/api/item?q=value}', true],
    [String.raw`**/a\*b`, 'https://example.com/a*b', true],
    [String.raw`**/a\*b`, 'https://example.com/ab', false],
  ] as const)('matches %s against %s', (pattern, url, expected) => {
    expect(waitUrlMatcher(pattern)(new URL(url))).toBe(expected);
  });
});

it('matches a long wildcard segment after a globstar without backtracking', () => {
  const matches = waitUrlMatcher('**/' + 'a*'.repeat(10_000) + 'b');
  const url = new URL('https://example.test/path/' + 'a'.repeat(100_000) + 'b');
  const start = performance.now();
  expect(matches(url)).toBe(true);
  expect(performance.now() - start).toBeLessThan(1000);
});
