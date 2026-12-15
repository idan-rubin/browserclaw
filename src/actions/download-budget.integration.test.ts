import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from './real-browser.test-support.js';

it.skipIf(realBrowserExecutable === undefined).each([undefined, {}])(
  'handles page-generated downloads with launch policy %j',
  async (ssrfPolicy) => {
    const root = await mkdtemp(join(tmpdir(), 'bc-exports-'));
    const { browser, stop } = await launchScratchBrowser({ ssrfPolicy, allowedOutputRoots: [root] });
    try {
      const page = await browser.currentPage();
      await page.evaluate(`() => {
        const link = document.createElement('a');
        link.textContent = 'Export';
        link.download = 'report.txt';
        link.href = URL.createObjectURL(new Blob(['report']));
        document.body.append(link);
      }`);
      const { refs } = await page.snapshot();
      const ref = Object.keys(refs).find((key) => refs[key].name === 'Export');
      if (ref === undefined) throw new Error('Missing export link');
      const blob = join(root, 'blob.txt');
      const clicked = page.download(ref, blob, { timeoutMs: 5000 });
      if (ssrfPolicy === undefined) {
        await clicked;
        expect(await readFile(blob, 'utf8')).toBe('report');
      } else {
        await expect(clicked).rejects.toThrow('Navigation result blocked');
      }
      const path = join(root, 'data.txt');
      const pending = Promise.all([
        page.waitForDownload({ path, timeoutMs: 5000 }),
        page.evaluate(`() => {
          const link = document.querySelector('a');
          link.href = 'data:text/plain,report';
          link.click();
        }`),
      ]);
      if (ssrfPolicy === undefined) {
        await pending;
        expect(await readFile(path, 'utf8')).toBe('report');
      } else {
        await expect(pending).rejects.toThrow('Navigation result blocked');
        expect(await readdir(root)).toEqual([]);
      }
    } finally {
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.skipIf(realBrowserExecutable === undefined)(
  'limits streamed downloads during staging and shares the quota across tabs',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bc-limits-'));
    const site = await startTestSite();
    const { browser, stop } = await launchScratchBrowser({
      maxDownloadBytes: 4,
      maxTotalDownloadBytes: 6,
      allowedOutputRoots: [root],
    });
    try {
      site.page('/', '<a href="/file">Report</a><a href="/slow">Pending</a>');
      const headers = {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="report.txt"',
      };
      let stopped = false;
      site.route('/unclaimed', (_request, response) => {
        response.on('close', () => {
          stopped = true;
        });
        response.writeHead(200, headers);
        response.write(Buffer.alloc(64 * 1024));
      });
      site.route('/slow', (_request, response) => {
        response.writeHead(200, headers);
        response.write(Buffer.alloc(64 * 1024));
      });
      site.route('/file', (_request, response) => {
        response.writeHead(200, headers);
        response.write('12');
        response.end('34');
      });
      const fetchFile = async (label: string, path: string) => {
        const page = await browser.open(site.origin + '/');
        const { refs } = await page.snapshot();
        const ref = Object.keys(refs).find((key) => refs[key].name === label);
        if (ref === undefined) throw new Error('Missing download link');
        return page.download(ref, join(root, path), { timeoutMs: 6000 });
      };
      const page = await browser.open(site.origin + '/');
      await page.evaluate(`() => {
        const link = document.createElement('a');
        link.href = '/unclaimed';
        link.download = '';
        link.click();
      }`);
      await expect.poll(() => stopped, { timeout: 4000 }).toBe(true);
      await expect(fetchFile('Pending', 'large.txt')).rejects.toThrow('maxDownloadBytes');
      await fetchFile('Report', 'ok.txt');
      expect(await readFile(join(root, 'ok.txt'), 'utf8')).toBe('1234');
      await expect(fetchFile('Report', 'extra.txt')).rejects.toThrow('maxTotalDownloadBytes');
      expect(await readdir(root)).toEqual(['ok.txt']);
    } finally {
      await site.close();
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
