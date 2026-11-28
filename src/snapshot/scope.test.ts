import { describe, expect, it } from 'vitest';

import { cutSubtree, filterToViewport, viewportOverflowHint, type ScopeLine } from './scope.js';

const viewport = { x: 0, y: 0, width: 800, height: 600 };
const box = (y: number, height = 20) => ({ x: 0, y, width: 100, height });

describe('filterToViewport', () => {
  it('keeps on-screen lines with their ancestors and counts the rest', () => {
    const lines: ScopeLine[] = [
      { indent: 0, box: box(0, 5000) },
      { indent: 1, box: box(10) },
      { indent: 2 },
      { indent: 1, box: box(4000) },
      { indent: 2 },
    ];
    const { keep, omitted } = filterToViewport(lines, viewport);
    expect([...keep].sort()).toEqual([0, 1, 2]);
    expect(omitted).toBe(1);
  });

  it('shifts and clips iframe content by the iframe box', () => {
    const lines: ScopeLine[] = [
      { indent: 0, box: { x: 0, y: 500, width: 400, height: 200 }, iframe: true },
      { indent: 1, box: box(0) },
      { indent: 1, box: box(150) },
    ];
    const { keep, omitted } = filterToViewport(lines, viewport);
    expect(keep.has(1)).toBe(true);
    expect(keep.has(2)).toBe(false);
    expect(omitted).toBe(1);
  });

  it('omits the content of an iframe that is entirely off screen', () => {
    const lines: ScopeLine[] = [
      { indent: 0, box: box(0) },
      { indent: 0, box: { x: 0, y: -500, width: 400, height: 100 }, iframe: true },
      { indent: 1, box: box(450, 100) },
    ];
    const { keep, omitted } = filterToViewport(lines, viewport);
    expect([...keep]).toEqual([0]);
    expect(omitted).toBe(2);
  });

  it('keeps boxless root lines and zero-size boxes on the edge', () => {
    const lines: ScopeLine[] = [{ indent: 0 }, { indent: 0, box: { x: 0, y: 600, width: 0, height: 0 } }];
    expect(filterToViewport(lines, viewport).keep.has(0)).toBe(true);
  });
});

describe('cutSubtree', () => {
  it('returns the root and its indented descendants only', () => {
    const lines: ScopeLine[] = [{ indent: 0 }, { indent: 1 }, { indent: 2 }, { indent: 1 }, { indent: 0 }];
    expect(cutSubtree(lines, 1)).toEqual([1, 2]);
    expect(cutSubtree(lines, 0)).toEqual([0, 1, 2, 3]);
  });
});

describe('viewportOverflowHint', () => {
  it('says nothing when nothing was left out', () => {
    expect(viewportOverflowHint({ width: 800, height: 600, scrollY: 0, pageHeight: 6000 }, 0)).toBe('');
  });

  it('names the direction with the scroll numbers', () => {
    expect(viewportOverflowHint({ width: 800, height: 600, scrollY: 0, pageHeight: 6000 }, 3)).toBe(
      '[more content below the viewport: scrollY=0, viewport 600 / page 6000 px; scroll or use snapshot({ scope: "full_page" })]',
    );
    expect(viewportOverflowHint({ width: 800, height: 600, scrollY: 900, pageHeight: 6000 }, 3)).toContain(
      'above and below the viewport: scrollY=900',
    );
    expect(viewportOverflowHint({ width: 800, height: 600, scrollY: 5400.4, pageHeight: 6000 }, 3)).toContain(
      'more content above the viewport',
    );
  });

  it('points at scrollable areas when the page itself fits', () => {
    expect(viewportOverflowHint({ width: 800, height: 600, scrollY: 0, pageHeight: 600.5 }, 2)).toContain(
      'in scrollable areas',
    );
    expect(viewportOverflowHint({ width: 800, height: 600 }, 2)).toBe(
      '[more content outside the viewport; scroll or use snapshot({ scope: "full_page" })]',
    );
  });
});
