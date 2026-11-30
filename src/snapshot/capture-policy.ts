import type { Frame, Page } from 'playwright-core';

import { assertPageNavigationCompletedSafely } from '../actions/navigation.js';
import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import { assertBrowserNavigationAllowed, withBrowserNavigationPolicy } from '../security.js';
import type { SsrfPolicy } from '../types.js';

import { withSnapshotFrameGuard } from './capture-guard.js';

/** Admit the documents the capture reads while their navigation listeners are active. */
export async function withAllowedCapture<T>(opts: {
  page: Page;
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
  frame?: Frame;
  signal?: AbortSignal;
  sourceUrl?: string;
  timeoutMs?: number;
  run: (assertCurrent: () => void, signal: AbortSignal) => Promise<T>;
}): Promise<T> {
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
      const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
        browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
      });
      const checked = new Set<string>();
      for (const frame of frames) {
        assertCurrent();
        const url = frame.url();
        // A child with no committed URL or with srcdoc inherits its admitted parent.
        if (url === '' || url.split('#', 1)[0] === 'about:srcdoc' || checked.has(url)) continue;
        await assertBrowserNavigationAllowed({ url, ...policy, signal });
        checked.add(url);
      }
      assertCurrent();
      return await opts.run(assertCurrent, signal);
    },
  });
}
