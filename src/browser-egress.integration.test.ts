import { describe, expect, it } from 'vitest';

import { launchScratchBrowser, realBrowserExecutable, startTestSite } from './actions/real-browser.test-support.js';
import { browserEgress } from './browser-egress.js';
import { BrowserClaw } from './browser.js';

describe.skipIf(realBrowserExecutable === undefined)('browser network policy', () => {
  it('keeps non-proxied UDP candidates out of managed WebRTC sessions', async () => {
    const site = await startTestSite();
    site.page('/', '<title>Local fixture</title>');
    async function gathersUdp(managed: boolean) {
      const { browser, stop } = await launchScratchBrowser({
        ssrfPolicy: managed ? { allowedHostnames: ['localhost'] } : { dangerouslyAllowPrivateNetwork: true },
      });
      try {
        const page = await browser.open(site.crossOrigin);
        return await page.evaluate(
          `async()=>{
          const peer=new RTCPeerConnection({iceServers:[]});
          try {
            peer.createDataChannel('test');
            const gathered=new Promise(resolve=>{
              peer.onicecandidate=({candidate})=>{
                if(!candidate || candidate.protocol==='udp')resolve(Boolean(candidate));
              };
            });
            await peer.setLocalDescription(await peer.createOffer());
            return await gathered;
          } finally { peer.close(); }
        }`,
          { timeoutMs: 5000 },
        );
      } finally {
        await stop();
      }
    }
    try {
      expect(await gathersUdp(false)).toBe(true);
      expect(await gathersUdp(true)).toBe(false);
    } finally {
      await site.close();
    }
  }, 30000);

  it('delivers the full response when the server closes after a large write', async () => {
    const site = await startTestSite();
    const { browser, stop } = await launchScratchBrowser({ ssrfPolicy: { allowedHostnames: ['localhost'] } });
    try {
      const body = Buffer.alloc(32 * 1024 * 1024, 97);
      site.page('/', '<title>Transfer</title>');
      site.route('/large', (_request, response) => {
        response.writeHead(200, { 'Content-Length': body.length, Connection: 'close' });
        response.end(body);
      });
      const page = await browser.open(site.crossOrigin);
      const size = await page.evaluate(`async () => {
        const reader = (await fetch('/large')).body.getReader();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return bytes;
          bytes += value.length;
          await new Promise(resolve => setTimeout(resolve, 3));
        }
      }`);
      expect(size).toBe(body.length);
    } finally {
      await stop();
      await site.close();
    }
  }, 30000);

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
