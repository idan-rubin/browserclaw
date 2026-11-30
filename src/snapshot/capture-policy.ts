import type { Frame, Page } from 'playwright-core';

import { assertPageNavigationCompletedSafely } from '../actions/navigation.js';
import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import { assertBrowserNavigationAllowed, withBrowserNavigationPolicy } from '../security.js';
import type { SsrfPolicy } from '../types.js';

import { withSnapshotFrameGuard } from './capture-guard.js';

export interface CaptureOptions<T> {
  page: Page;
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  frame?: Frame;
  signal?: AbortSignal;
  sourceUrl?: string;
  timeoutMs?: number;
  run: (assertCurrent: () => void, signal: AbortSignal) => Promise<T>;
}

export async function assertCaptureFrameUrlAllowed(
  url: string,
  opts: { cdpUrl: string; ssrfPolicy?: SsrfPolicy; signal: AbortSignal },
): Promise<void> {
  opts.signal.throwIfAborted();
  // Inline documents, extension resources and Chromium error pages have no network destination of their own.
  if (
    url === '' ||
    /^about:(?:blank|srcdoc)(?:[?#]|$)/.test(url) ||
    url.startsWith('data:') ||
    url.startsWith('blob:null/') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('chrome-error://chromewebdata/')
  )
    return;
  await assertBrowserNavigationAllowed({
    url: url.startsWith('blob:') ? url.slice('blob:'.length) : url,
    ...withBrowserNavigationPolicy(opts.ssrfPolicy, {
      browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
    }),
    signal: opts.signal,
  });
}

/** Admit the documents the capture reads while their navigation listeners are active. */
export async function withAllowedCapture<T>(opts: CaptureOptions<T>): Promise<T> {
  return await withSnapshotFrameGuard({
    ...opts,
    run: async (assertCurrent, signal) => {
      await assertPageNavigationCompletedSafely({ ...opts, response: null, signal });
      const main = opts.page.mainFrame();
      const frames: Frame[] = [];
      if (opts.frame) {
        for (let frame: Frame | null = opts.frame; frame && frame !== main; frame = frame.parentFrame()) {
          frames.push(frame);
        }
      } else {
        frames.push(...opts.page.frames().filter((frame) => frame !== main));
      }
      const checked = new Set<string>();
      for (const frame of frames) {
        assertCurrent();
        const url = frame.url();
        if (checked.has(url)) continue;
        await assertCaptureFrameUrlAllowed(url, { ...opts, signal });
        checked.add(url);
      }
      assertCurrent();
      return await opts.run(assertCurrent, signal);
    },
  });
}
