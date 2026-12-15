import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable } from '../actions/real-browser.test-support.js';

it.skipIf(realBrowserExecutable === undefined).each([1, undefined])(
  'enforces the launch trace budget in Chromium (maxTraceBytes=%s)',
  async (maxTraceBytes) => {
    const root = await mkdtemp(join(tmpdir(), 'bc-traces-'));
    const { browser, stop } = await launchScratchBrowser({ maxTraceBytes, allowedOutputRoots: [root] });
    try {
      const page = await browser.currentPage();
      const path = join(root, 'trace.zip');
      await page.traceStart();
      await page.snapshot();
      if (maxTraceBytes === undefined) {
        await page.traceStop(path);
        expect((await stat(path)).size).toBeGreaterThan(0);
      } else {
        await expect(page.traceStop(path)).rejects.toThrow('maxTraceBytes');
        expect(await readdir(root)).toEqual([]);
      }
    } finally {
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
