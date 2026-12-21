import { describe, expect, it } from 'vitest';

import { SnapshotLabelFragments } from './snapshot-labels.js';

describe('snapshot labels', () => {
  it('masks repeated text in a parent and child without joining separate paragraphs', () => {
    const labels = new SnapshotLabelFragments(new Set(['abcdefgh']));
    const masked: string[] = [];
    const add = (depth: number, role: string, text: string) => {
      labels.enter(depth, role, Boolean(text));
      labels.add(depth, text, () => masked.push(text));
    };
    add(0, 'paragraph', '');
    add(1, 'generic', 'ab cd');
    add(2, 'text', 'abcd');
    add(1, 'text', 'efgh');
    add(0, 'paragraph', 'ab');
    add(0, 'paragraph', 'cdefgh');
    labels.flush();
    expect(masked).toEqual(['ab cd', 'abcd', 'efgh']);
  });

  it('normalizes soft hyphens and zero-width spaces while respecting digit boundaries', () => {
    const labels = new SnapshotLabelFragments(new Set(['921748']));
    expect(labels.matches('Code 92\u00ad17\u200b48')).toBe(true);
    expect(labels.matches('Order 192 1748')).toBe(false);
    expect(labels.matches('Order 92 17480')).toBe(false);
  });

  it('masks the remaining labels once the comparison budget runs out', () => {
    const labels = new SnapshotLabelFragments(new Set(['ab']));
    expect(labels.matches('ab'.repeat(6000))).toBe(true);
    labels.enter(0, 'paragraph', false);
    let masked = false;
    labels.add(1, 'ab'.repeat(6000), () => {
      masked = true;
    });
    labels.flush();
    expect(masked).toBe(true);
    expect(labels.matches('unverified')).toBe(true);
  });
});
