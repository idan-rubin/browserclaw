import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from '../actions/real-browser.test-support.js';

it.skipIf(realBrowserExecutable === undefined).each([1, undefined])(
  'enforces the launch trace budget in Chromium (maxTraceBytes=%s)',
  async (maxTraceBytes) => {
    const root = await mkdtemp(join(tmpdir(), 'bc-traces-'));
    const { browser, stop } = await launchScratchBrowser({ maxTraceBytes, allowedOutputRoots: [root] });
    try {
      const page = await browser.currentPage();
      const path = join(root, 'trace.zip');
      const record = async () => {
        await page.traceStart();
        await page.snapshot();
        await page.traceStop(path);
      };
      if (maxTraceBytes === undefined) {
        await record();
        expect((await stat(path)).size).toBeGreaterThan(0);
      } else {
        await expect(record()).rejects.toThrow('maxTraceBytes');
        expect(await readdir(root)).toEqual([]);
      }
    } finally {
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(realBrowserExecutable === undefined)(
  'keeps each archive complete and independent after failed and successful recordings',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bc-archives-'));
    const site = await startTestSite();
    const { browser, stop } = await launchScratchBrowser({ maxTraceBytes: 96 * 1024, allowedOutputRoots: [root] });
    try {
      for (const id of ['first', 'second'])
        site.page('/' + id, '<main>' + id + '</main><!--' + 'x'.repeat(56 * 1024) + '-->');
      const page = await browser.currentPage();
      const record = async (id: string, target: string) => {
        await page.traceStart({ screenshots: false });
        await page.goto(site.origin + '/' + id);
        await page.waitFor({ loadState: 'load' });
        await page.traceStop(target);
      };
      const blocked = join(root, 'directory');
      await mkdir(blocked);
      await expect(record('first', blocked)).rejects.toThrow();
      const archive = async (id: string) => {
        const path = join(root, id + '.zip');
        await record(id, path);
        const entries = (await readFile(path)).toString('latin1');
        const resource = /resources\/[a-f0-9]{40}\.html/.exec(entries)?.[0];
        expect(resource).toBeDefined();
        return resource;
      };
      const first = await archive('first');
      expect(await archive('second')).not.toBe(first);
      expect(await archive('first')).toBe(first);
    } finally {
      await stop();
      await site.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
