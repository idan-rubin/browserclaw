import { expect, it } from 'vitest';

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

it.each(['**/{a,b', '**/a,b}', '**/{a,{b,c}}'])('rejects invalid glob %s', (pattern) => {
  expect(() => waitUrlMatcher(pattern)).toThrow('Invalid glob pattern');
});
