import { describe, expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from './actions/real-browser.test-support.js';
import { browserEgress } from './browser-egress.js';
import { BrowserClaw } from './browser.js';

describe.skipIf(realBrowserExecutable === undefined)('browser network policy', () => {
  it('uses the checked address for pages and worker connections, even with a different Chrome resolver', async () => {
    const site = await startTestSite();
    const { browser, stop } = await launchScratchBrowser({
      ssrfPolicy: { allowedHostnames: ['localhost'] },
      chromeArgs: ['--host-resolver-rules=MAP localhost ~NOTFOUND'],
    });
    const endpoint = browser.url;
    try {
      const hits: string[] = [];
      site.page('/', '<title>Local fixture</title>');
      for (const path of ['/allowed', '/denied']) {
        site.route(path, (_request, response) => {
          hits.push(path);
          response.end('ok');
        });
      }
      site.route('/worker.js', (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.end(`onmessage = async ({data}) => {
          const results = await Promise.all(data.map(url => fetch(url, {mode: 'no-cors'}).then(() => true, () => false)));
          postMessage(results);
        };`);
      });
      const page = await browser.open(site.crossOrigin);
      const result = await page.evaluate(`() => new Promise((resolve, reject) => {
        const worker = new Worker('/worker.js');
        worker.onerror = () => reject(new Error('Worker did not start'));
        worker.onmessage = ({data}) => { worker.terminate(); resolve(data); };
        worker.postMessage(['/allowed', '${site.origin}/denied']);
      })`);
      expect(result).toEqual([true, false]);
      expect(hits).toEqual(['/allowed']);
      expect(browserEgress(endpoint)).toBeDefined();
    } finally {
      await stop();
      await site.close();
    }
    expect(browserEgress(endpoint)).toBeUndefined();
  }, 30000);

  it('refuses untrusted names on an attached browser before DNS lookup', async () => {
    const { browser, stop } = await launchScratchBrowser();
    try {
      const attached = await BrowserClaw.connect(browser.url);
      try {
        const page = await attached.currentPage();
        await expect(page.goto('https://untrusted.invalid')).rejects.toThrow('requireAllowlistedHostnames');
        await page.goto('about:blank');
      } finally {
        await attached.stop();
      }
    } finally {
      await stop();
    }
  }, 30000);
});
