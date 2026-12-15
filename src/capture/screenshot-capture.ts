import type { CDPSession, Page } from 'playwright-core';

import { raceWithAbort } from '../abort.js';
import { MAX_SCREENSHOT_BYTES } from '../cdp-limits.js';
import { newPageCdpSession } from '../cdp-session.js';
import { getPageEmulationSession, getPageEmulationState, runPageEmulationTransition } from '../page-emulation.js';
import { isHeadlessContext } from '../page-utils.js';
import type { RefTarget } from '../ref-target.js';

interface CaptureOptions {
  type: 'png' | 'jpeg';
  fullPage?: boolean;
  timeoutMs?: number | 'page';
  signal?: AbortSignal;
}

/** Keep the target rendering for the capture without focusing a headed browser. */
async function withScreenshotRendering<T>(page: Page, signal: AbortSignal, capture: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (isHeadlessContext(page.context())) {
    await raceWithAbort(
      page.bringToFront().catch(() => undefined),
      signal,
    );
    signal.throwIfAborted();
    return await capture();
  }

  // A one-pixel screencast keeps Chrome producing frames for a background tab.
  const pending = newPageCdpSession(page).catch(() => undefined);
  let session: CDPSession | undefined;
  let detached: Promise<void> | undefined;
  const detach = () => (detached ??= pending.then((cdp) => cdp?.detach()).catch(() => undefined));
  const onAbort = () => {
    void detach();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    session = await raceWithAbort(pending, signal);
    signal.throwIfAborted();
    if (session) {
      const cdp = session;
      cdp.on('Page.screencastFrame', ({ sessionId }) => {
        void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
      });
      await raceWithAbort(
        cdp
          .send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 1, maxHeight: 1 })
          .catch(() => undefined),
        signal,
      );
    }
    signal.throwIfAborted();
    return await capture();
  } finally {
    try {
      if (session && !signal.aborted) {
        await raceWithAbort(
          session.send('Page.stopScreencast').catch(() => undefined),
          signal,
        );
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      const released = detach();
      if (!signal.aborted) await raceWithAbort(released, signal);
    }
  }
}

const MAX_WIDTH = 16_384;
const MAX_HEIGHT = 131_072;
const MAX_PIXELS = 64 * 1024 * 1024;
const MAX_FULL_PAGE_PIXELS = 128 * 1024 * 1024;

function checkDimensions(size: { width: number; height: number }, scale: number, fullPage = false): void {
  const width = Math.ceil(size.width * scale);
  const height = Math.ceil(size.height * scale);
  const limit = fullPage ? MAX_FULL_PAGE_PIXELS : MAX_PIXELS;
  if (fullPage && size.width * size.height > MAX_PIXELS)
    throw new Error('Screenshot dimensions exceed the capture limit.');
  if (!(width > 0 && height > 0 && width <= MAX_WIDTH && height <= MAX_HEIGHT && width * height <= limit))
    throw new Error('Screenshot dimensions exceed the capture limit.');
}

function checkImageSize(bytes: number): void {
  if (bytes > MAX_SCREENSHOT_BYTES) throw new Error('Screenshot exceeds the capture byte limit.');
}

async function readDeviceScale(session: CDPSession): Promise<number> {
  const { frameTree } = await session.send('Page.getFrameTree');
  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'browserclaw-screenshot',
  });
  const { result } = await session.send('Runtime.evaluate', {
    expression: 'window.devicePixelRatio',
    contextId: executionContextId,
    returnByValue: true,
  });
  const scale: unknown = result.value;
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)
    throw new Error('Cannot determine screenshot pixel scale.');
  return scale;
}

/** Use the session that owns device metrics so capture does not reset mobile emulation. */
async function capturePageScreenshot(
  page: Page,
  options: CaptureOptions,
  signal: AbortSignal,
  locator?: RefTarget,
  deadline?: number,
): Promise<Buffer> {
  signal.throwIfAborted();
  const remaining = () => (deadline === undefined ? 0 : Math.max(1, deadline - Date.now()));
  const state = getPageEmulationState(page);
  const owner = state.metricsOwner;
  const element = locator && 'asElement' in locator ? locator : await locator?.elementHandle({ timeout: remaining() });
  try {
    await element?.scrollIntoViewIfNeeded({ timeout: remaining(), signal });
    signal.throwIfAborted();
    const session = owner?.session ?? (await getPageEmulationSession(page));
    const scale = owner?.deviceScaleFactor ?? (await readDeviceScale(session));
    signal.throwIfAborted();
    if (!owner && !locator && options.fullPage !== true) {
      const viewport = page.viewportSize();
      if (viewport) {
        checkDimensions(viewport, scale);
        const buffer = await page.screenshot({
          type: options.type,
          timeout: options.timeoutMs === 'page' ? undefined : remaining(),
        });
        checkImageSize(buffer.byteLength);
        return buffer;
      }
    }
    const waitForFonts = async () => {
      await document.fonts.ready;
    };
    await raceWithAbort(element ? element.evaluate(waitForFonts) : page.evaluate(waitForFonts), signal);
    signal.throwIfAborted();
    const box = element ? await element.boundingBox() : undefined;
    if (locator && (box === null || box === undefined || box.width === 0 || box.height === 0)) {
      throw new Error('Cannot take a screenshot of an element that is not visible or has no size');
    }
    const metrics = await session.send('Page.getLayoutMetrics');
    const visual = metrics.cssVisualViewport;
    const viewport = owner?.viewport ?? {
      width: visual.clientWidth * visual.scale,
      height: visual.clientHeight * visual.scale,
    };
    let clip = { ...metrics.cssContentSize, scale: 1 };
    if (box) {
      const x = Math.floor(box.x + visual.pageX);
      const y = Math.floor(box.y + visual.pageY);
      clip = {
        x,
        y,
        width: Math.ceil(box.x + visual.pageX + box.width) - x,
        height: Math.ceil(box.y + visual.pageY + box.height) - y,
        scale: 1,
      };
    } else if (options.fullPage !== true) {
      clip = {
        x: visual.pageX,
        y: visual.pageY,
        width: Math.ceil(viewport.width / visual.scale),
        height: Math.ceil(viewport.height / visual.scale),
        scale: visual.scale,
      };
    }
    const captureBeyondViewport =
      (options.fullPage === true || locator !== undefined) &&
      (clip.width > viewport.width || clip.height > viewport.height);
    signal.throwIfAborted();
    checkDimensions(clip, clip.scale * scale, options.fullPage);
    const result = await session.send('Page.captureScreenshot', {
      format: options.type,
      clip,
      captureBeyondViewport,
    });
    checkImageSize(Buffer.byteLength(result.data, 'base64'));
    return Buffer.from(result.data, 'base64');
  } finally {
    try {
      if (state.touch) {
        await state.touch.session.send('Emulation.setTouchEmulationEnabled', {
          enabled: state.touch.enabled,
          maxTouchPoints: state.touch.maxTouchPoints,
        });
      }
    } finally {
      if (element !== locator) await element?.dispose();
    }
  }
}

export async function captureScreenshotWithEmulation(
  page: Page,
  options: CaptureOptions,
  locator?: RefTarget,
): Promise<Buffer> {
  if (locator && options.fullPage === true) throw new Error('fullPage is not supported for element screenshots');
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 20_000;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new Error(`Screenshot via Playwright timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs)
      : undefined;
  try {
    return await runPageEmulationTransition(
      page,
      () =>
        withScreenshotRendering(page, signal, () => capturePageScreenshot(page, options, signal, locator, deadline)),
      signal,
    );
  } finally {
    clearTimeout(timer);
  }
}
