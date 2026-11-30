import type { Frame } from 'playwright-core';

import { assertPageNavigationCompletedSafely } from '../actions/navigation.js';
import { withSnapshotFrameGuard } from '../snapshot/capture-guard.js';
import { assertCaptureFrameUrlAllowed, type CaptureOptions } from '../snapshot/capture-policy.js';

export async function withAllowedVisualCapture<T>(opts: Omit<CaptureOptions<T>, 'frame'>): Promise<T> {
  const main = opts.page.mainFrame();
  const initial = new Set(
    opts.page
      .frames()
      .filter((frame) => frame !== main)
      .map((frame) => frame.url()),
  );
  const subsequent = new Set<string>();
  const record = (frame: Frame) => {
    if (frame === main) return;
    const url = frame.url();
    if (!initial.has(url)) subsequent.add(url);
  };
  opts.page.on('frameattached', record);
  opts.page.on('framenavigated', record);
  try {
    return await withSnapshotFrameGuard({
      ...opts,
      frame: main,
      // Release the native capture queue before reporting a document change.
      abortOnNavigation: false,
      run: async (assertCurrent, signal) => {
        await assertPageNavigationCompletedSafely({ ...opts, response: null, signal });
        for (const url of initial) await assertCaptureFrameUrlAllowed(url, { ...opts, signal });
        assertCurrent();
        const result = await opts.run(assertCurrent, signal);
        assertCurrent();
        // Include transient frames even if they disappeared before the pixels arrived.
        for (const url of [...subsequent]) await assertCaptureFrameUrlAllowed(url, { ...opts, signal });
        return result;
      },
    });
  } finally {
    opts.page.off('frameattached', record);
    opts.page.off('framenavigated', record);
  }
}
