// Adapted from ego lite (MIT): src/page-model.ts
import type { Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A capture line reduced to what the scope cuts need. */
export interface ScopeLine {
  indent: number;
  /** Box in the coordinates of the frame that owns the line. */
  box?: Rect;
  /** The line opens a child frame: its descendants are that frame's content. */
  iframe?: boolean;
}

export interface ViewportMetrics {
  width: number;
  height: number;
  scrollY?: number;
  pageHeight?: number;
}

function intersects(box: Rect, clip: Rect): boolean {
  return (
    clip.width > 0 &&
    clip.height > 0 &&
    box.x < clip.x + clip.width &&
    box.x + box.width > clip.x - (box.width === 0 ? 1 : 0) &&
    box.y < clip.y + clip.height &&
    box.y + box.height > clip.y - (box.height === 0 ? 1 : 0)
  );
}

function intersection(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

/**
 * Which lines a viewport snapshot keeps: lines whose box meets the viewport, plus their ancestors.
 * Lines without a box follow their parent. A child frame's boxes are shifted by its iframe's box and
 * clipped to it. Returns the kept indexes and how many boxed lines were left out.
 */
export function filterToViewport(lines: ScopeLine[], viewport: Rect): { keep: Set<number>; omitted: number } {
  const keep = new Set<number>();
  const parents: number[] = [];
  const contexts: { dx: number; dy: number; clip: Rect }[] = [];
  const stack: { index: number; indent: number; context: number }[] = [];
  contexts.push({ dx: 0, dy: 0, clip: viewport });
  const visible: boolean[] = [];
  const boxed: boolean[] = [];
  for (const [index, line] of lines.entries()) {
    while (stack.length > 0 && stack[stack.length - 1].indent >= line.indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
    parents.push(parent?.index ?? -1);
    const context = contexts[parent?.context ?? 0];
    let own = parent?.context ?? 0;
    if (line.box) {
      const box = { ...line.box, x: line.box.x + context.dx, y: line.box.y + context.dy };
      boxed.push(true);
      visible.push(intersects(box, context.clip));
      if (line.iframe === true) {
        contexts.push({ dx: box.x, dy: box.y, clip: intersection(box, context.clip) });
        own = contexts.length - 1;
      }
    } else {
      boxed.push(false);
      visible.push(false);
    }
    stack.push({ index, indent: line.indent, context: own });
  }
  for (const [index] of lines.entries()) {
    if (!visible[index]) continue;
    for (let at = index; at !== -1 && !keep.has(at); at = parents[at]) keep.add(at);
  }
  for (const [index] of lines.entries())
    if (!boxed[index] && (parents[index] === -1 || keep.has(parents[index]))) keep.add(index);
  let omitted = 0;
  for (const [index] of lines.entries()) if (boxed[index] && !keep.has(index)) omitted += 1;
  return { keep, omitted };
}

/** The root line and its indented descendants, as indexes. */
export function cutSubtree(lines: ScopeLine[], rootIndex: number): number[] {
  const out = [rootIndex];
  const indent = lines[rootIndex].indent;
  for (let i = rootIndex + 1; i < lines.length && lines[i].indent > indent; i++) out.push(i);
  return out;
}

/**
 * Describe content left out of a viewport snapshot, or return '' when nothing was left out.
 * Sub-pixel differences from fractional layout are ignored, so a page that fits never gets a hint.
 */
export function viewportOverflowHint(metrics: ViewportMetrics, omitted: number): string {
  if (omitted === 0) return '';
  if (metrics.scrollY !== undefined && metrics.pageHeight !== undefined) {
    const top = Math.round(metrics.scrollY);
    const viewport = Math.round(metrics.height);
    const page = Math.round(metrics.pageHeight);
    const above = top > 1;
    const below = page - (top + viewport) > 1;
    if (above || below) {
      const where = above && below ? 'above and below' : above ? 'above' : 'below';
      return `[more content ${where} the viewport: scrollY=${String(top)}, viewport ${String(viewport)} / page ${String(page)} px; scroll or use snapshot({ scope: "full_page" })]`;
    }
    return '[more content outside the viewport in scrollable areas; scroll them or use snapshot({ scope: "full_page" })]';
  }
  return '[more content outside the viewport; scroll or use snapshot({ scope: "full_page" })]';
}

/** Layout viewport size and scroll position from CDP, which page script cannot shadow. */
export async function readViewportMetrics(page: Page, timeoutMs: number): Promise<ViewportMetrics | undefined> {
  try {
    return await withPlaywrightPageCdpSession(
      page,
      async (session) => {
        const metrics = await session.send('Page.getLayoutMetrics');
        return {
          width: metrics.cssLayoutViewport.clientWidth,
          height: metrics.cssLayoutViewport.clientHeight,
          scrollY: metrics.cssVisualViewport.pageY,
          pageHeight: metrics.cssContentSize.height,
        };
      },
      timeoutMs,
    );
  } catch (error) {
    console.warn(
      `[browserclaw] could not read the viewport from the browser; using the configured size (${error instanceof Error ? error.message.split('\n', 1)[0] : 'error'})`,
    );
    const size = page.viewportSize();
    return size ? { width: size.width, height: size.height } : undefined;
  }
}
