import { expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from '../actions/real-browser.test-support.js';
import { CrawlPage } from '../browser.js';

it.skipIf(realBrowserExecutable === undefined)(
  'keeps browser diagnostics, preflights and worker scripts scoped to their producing documents',
  async () => {
    const { browser, stop } = await launchScratchBrowser();
    const site = await startTestSite();
    try {
      for (const name of ['top', 'child']) {
        const destination = name === 'top' ? site.crossOrigin : site.origin;
        site.page(
          '/' + name,
          `<meta http-equiv="Content-Security-Policy" content="img-src 'none'">
        <img src="/${name}-blocked.png">
        <script>
          new Worker('/${name}-worker.js');
          fetch('${destination}/${name}-api',{headers:{'x-test':'yes'}});
        </script>
        ${name === 'top' ? `<iframe src="${site.crossOrigin}/child"></iframe>` : ''}`,
        );
        site.route('/' + name + '-worker.js', (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/javascript' }).end('self.close()');
        });
        site.route('/' + name + '-api', (_req, res) => {
          res
            .writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-test' })
            .end('ok');
        });
      }
      const page = await browser.open(site.origin + '/top');
      const read = async (tab: CrawlPage) => {
        const messages = await tab.consoleLogs();
        const requests = await tab.networkRequests();
        return [
          ...messages.map((m) => 'console ' + m.text),
          ...requests.map((r) => r.method + ' ' + new URL(r.url).pathname),
        ];
      };
      const activity = (rows: string[], name: string) => ({
        csp: rows.some((row) => row.startsWith('console ') && row.includes(name + '-blocked.png')),
        preflight: rows.includes('OPTIONS /' + name + '-api'),
        worker: rows.includes('GET /' + name + '-worker.js'),
      });
      const visible = { csp: true, preflight: true, worker: true };
      await expect
        .poll(
          async () => {
            const all = await read(page);
            return [activity(all, 'top'), activity(all, 'child')];
          },
          { timeout: 4000 },
        )
        .toEqual([visible, visible]);
      const restricted = new CrawlPage(browser.url, page.id, {
        dangerouslyAllowPrivateNetwork: true,
        blockedHostnames: ['localhost'],
      });
      const filtered = await read(restricted);
      expect(activity(filtered, 'top')).toEqual(visible);
      expect(activity(filtered, 'child')).toEqual({ csp: false, preflight: false, worker: false });
    } finally {
      await stop();
      await site.close();
    }
  },
  15000,
);
