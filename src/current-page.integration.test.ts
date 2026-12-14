import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { aroundAll, describe, expect, it } from 'vitest';

import { installNavigationAuthorityFence } from './actions/navigation-fence.js';
import { BrowserClaw, type CrawlPage } from './browser.js';
import { connectBrowser } from './connection.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);
const headed = process.env.BROWSERCLAW_TEST_HEADED === '1';

const PAGES = new Map([
  ['/one', '<!doctype html><title>one</title><h1>One</h1>'],
  ['/two', '<!doctype html><title>two</title><h1>Two</h1>'],
  ['/three', '<!doctype html><title>three</title><h1>Three</h1>'],
  [
    '/background',
    '<title>background</title><script>document.hasFocus = () => true; Object.defineProperty(document, "visibilityState", { value: "visible" });</script>',
  ],
  ['/window', '<title>other window</title>'],
  [
    '/app',
    `<!doctype html><title>app</title><a href="/one?popup" target="_blank">Details</a>
    <button id="load">Load</button><p id="timer"></p><p id="out">idle</p>
    <script>load.onclick = () => {
      out.textContent = 'loading';
      setTimeout(() => {
        timer.textContent = 'timer fired';
        requestAnimationFrame(() => { out.textContent = 'results shown'; });
      }, 300);
    };</script>`,
  ],
  ['/one?popup', '<title>popup</title>'],
]);

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe.skipIf(executablePath === undefined)('currentPage returns the tab in front (real Chromium)', () => {
  let origin: string;
  let browser: BrowserClaw;
  let one: CrawlPage;
  let two: CrawlPage;
  let three: CrawlPage;

  const titleInFront = async (handle: BrowserClaw = browser): Promise<string> =>
    await (await handle.currentPage()).title();

  // What Chrome does when the person at the browser clicks a tab.
  const bringToFrontOutsideThisHandle = async (page: CrawlPage): Promise<void> => {
    const connection = await connectBrowser(browser.url);
    const cdp = await connection.browser.newBrowserCDPSession();
    try {
      await cdp.send('Target.activateTarget', { targetId: page.id });
    } finally {
      await cdp.detach();
    }
  };

  aroundAll(async (runSuite) => {
    const server = createServer((req, res) => {
      const body = PAGES.get(req.url ?? '');
      res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html' });
      res.end(body ?? '');
    });
    const profile = mkdtempSync(path.join(tmpdir(), 'browserclaw-current-page-'));
    try {
      origin = `http://localhost:${String(await listen(server))}`;
      browser = await BrowserClaw.launch({
        url: `${origin}/one`,
        headless: !headed,
        userDataDir: profile,
        cdpPort: await freePort(),
        noSandbox: process.platform === 'linux',
        executablePath,
        ssrfPolicy: { allowedHostnames: ['localhost'] },
      });
      try {
        one = await browser.currentPage();
        two = await browser.open(`${origin}/two`);
        three = await browser.open(`${origin}/three`);
        await runSuite();
      } finally {
        await browser.stop();
      }
    } finally {
      rmSync(profile, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 60_000);

  async function withExternalTab(
    pathname: string,
    options: { background?: boolean; newWindow?: boolean },
    verify: (page: CrawlPage) => Promise<void>,
  ) {
    const connection = await connectBrowser(browser.url);
    const cdp = await connection.browser.newBrowserCDPSession();
    try {
      const { targetId } = await cdp.send('Target.createTarget', { url: origin + pathname, ...options });
      try {
        const page = browser.page(targetId);
        await page.waitFor({ loadState: 'load' });
        await verify(page);
      } finally {
        await cdp.send('Target.closeTarget', { targetId });
      }
    } finally {
      await cdp.detach();
    }
  }

  it('returns the tab opened last', async () => {
    expect(await titleInFront()).toBe('three');
  }, 30_000);

  it('rejects empty tab filters without switching tabs', async () => {
    const before = (await browser.currentPage()).id;
    for (const filters of [{}, { titleContains: '' }, { urlContains: '' }, { urlContains: '', titleContains: '' }]) {
      await expect(browser.waitForTab(filters)).rejects.toThrow('urlContains or titleContains is required');
    }
    expect((await browser.currentPage()).id).toBe(before);
  }, 30_000);

  it('matches the supplied tab filter when the other is empty', async () => {
    await withExternalTab('/window', { background: true }, async (tab) => {
      expect((await browser.waitForTab({ urlContains: '', titleContains: ' ' })).id).toBe(tab.id);
      expect((await browser.waitForTab({ urlContains: '/two', titleContains: '' })).id).toBe(two.id);
    });
  }, 30_000);

  it('follows a tab this handle brings to the front', async () => {
    await browser.focus(one.id);
    expect(await titleInFront()).toBe('one');
    await browser.focus(two.id);
    expect(await titleInFront()).toBe('two');
  }, 30_000);

  it('follows a tab brought to the front outside this handle', async () => {
    await bringToFrontOutsideThisHandle(three);
    expect(await titleInFront()).toBe('three');
    await bringToFrontOutsideThisHandle(one);
    expect(await titleInFront()).toBe('one');
  }, 30_000);

  it('finds the active tab on a fresh connection through a gateway serving only /cdp/json/version', async () => {
    await bringToFrontOutsideThisHandle(two);
    const version = await (await fetch(browser.url + '/json/version')).text();
    const requests: (string | undefined)[] = [];
    const gateway = createServer((req, res) => {
      requests.push(req.url);
      if (req.url === '/cdp/json/version' && req.headers.authorization === 'Bearer test-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(version);
      } else {
        res.writeHead(404).end();
      }
    });
    let attached: BrowserClaw | undefined;
    try {
      attached = await BrowserClaw.connect(`http://127.0.0.1:${String(await listen(gateway))}/cdp`, {
        authToken: 'test-token',
        allowInternal: true,
      });
      expect(await titleInFront(attached)).toBe('two');
      await bringToFrontOutsideThisHandle(one);
      expect(await titleInFront(attached)).toBe('one');
      expect(new Set(requests)).toEqual(new Set(['/cdp/json/version']));
    } finally {
      await attached?.stop();
      gateway.closeAllConnections();
      await new Promise((resolve) => gateway.close(resolve));
    }
  }, 30_000);

  it('uses the authenticated list under the configured HTTP path when the active tab is blank', async () => {
    await bringToFrontOutsideThisHandle(two);
    const blank = await browser.open('about:blank');
    const requests: string[] = [];
    const gateway = createServer((req, res) => {
      const route = req.url ?? '';
      requests.push(route);
      if (
        req.headers.authorization !== 'Bearer mounted-token' ||
        (route !== '/team/cdp/json/version' && route !== '/team/cdp/json/list')
      ) {
        res.writeHead(403).end();
        return;
      }
      void fetch(browser.url + route.slice('/team/cdp'.length))
        .then(async (response) => {
          res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text());
        })
        .catch(() => res.writeHead(502).end());
    });
    let attached: BrowserClaw | undefined;
    try {
      attached = await BrowserClaw.connect(`http://127.0.0.1:${String(await listen(gateway))}/team/cdp`, {
        authToken: 'mounted-token',
        allowInternal: true,
      });
      expect((await attached.currentPage()).id).toBe(two.id);
      expect(new Set(requests)).toEqual(new Set(['/team/cdp/json/version', '/team/cdp/json/list']));
    } finally {
      await attached?.stop();
      gateway.closeAllConnections();
      await new Promise((resolve) => gateway.close(resolve));
      await browser.close(blank.id);
    }
  }, 30_000);

  it('keeps the active tab when another tab opens in the background', async () => {
    await bringToFrontOutsideThisHandle(one);
    await withExternalTab('/background', { background: true }, async (page) => {
      expect(await page.title()).toBe('background');
      expect(await titleInFront()).toBe('one');
    });
  }, 30_000);

  it('ignores the focus emulated for an operation in a background tab', async () => {
    await bringToFrontOutsideThisHandle(one);
    const background = await three.playwrightPage();
    const failures: unknown[] = [];
    const release = await installNavigationAuthorityFence(
      background,
      { ssrfPolicy: { allowedHostnames: ['localhost'] } },
      (error) => failures.push(error),
    );
    try {
      expect(await background.evaluate(() => document.hasFocus())).toBe(true);
      expect(await titleInFront()).toBe('one');
      await bringToFrontOutsideThisHandle(three);
      expect(await titleInFront()).toBe('three');
    } finally {
      await release();
    }
    expect(failures).toEqual([]);
  }, 30_000);

  it.skipIf(!headed)(
    'follows focus between windows whose selected tabs are both visible',
    async () => {
      await withExternalTab('/window', { newWindow: true }, async (secondWindow) => {
        await bringToFrontOutsideThisHandle(secondWindow);
        await expect.poll(() => titleInFront()).toBe('other window');
        await bringToFrontOutsideThisHandle(one);
        await expect.poll(() => titleInFront()).toBe('one');
      });
    },
    30_000,
  );

  it('keeps the last activation across windows between tab queries', async () => {
    await bringToFrontOutsideThisHandle(two);
    await withExternalTab('/window', { newWindow: true }, async (secondWindow) => {
      expect(await titleInFront()).toBe('other window');
      await bringToFrontOutsideThisHandle(one);
      expect(await titleInFront()).toBe('one');
      await bringToFrontOutsideThisHandle(two);
      await bringToFrontOutsideThisHandle(secondWindow);
      expect(await titleInFront()).toBe('other window');
    });
  }, 30_000);

  it('skips a blank tab in front while another tab exists', async () => {
    await browser.focus(three.id);
    const blank = await browser.open('about:blank');
    try {
      expect(await titleInFront()).toBe('three');
    } finally {
      await browser.close(blank.id);
    }
  }, 30_000);

  it('falls back to a previously selected popup when a blank tab opens', async () => {
    const app = await browser.open(`${origin}/app`);
    let popupId: string | undefined;
    let blank: CrawlPage | undefined;
    try {
      const receipt = await app.clickByRole('link', 'Details');
      popupId = receipt.popups?.[0]?.targetId;
      expect(popupId).toBeDefined();
      await expect.poll(async () => (await browser.currentPage()).id).toBe(popupId);
      blank = await browser.open('about:blank');
      expect((await browser.currentPage()).id).toBe(popupId);
    } finally {
      if (blank) await browser.close(blank.id);
      if (popupId !== undefined) await browser.close(popupId);
      await browser.close(app.id);
    }
  }, 30_000);

  it('renders the original tab between actions after a link opens another tab in front', async () => {
    const app = await browser.open(`${origin}/app`);
    let popup: CrawlPage | undefined;
    try {
      await app.clickByRole('link', 'Details');
      await expect.poll(() => titleInFront()).toBe('popup');
      popup = await browser.currentPage();
      await app.clickByRole('button', 'Load');
      await app.waitFor({ text: 'timer fired', timeoutMs: 5000 });
      await expect.poll(async () => (await app.snapshot()).snapshot, { timeout: 5000 }).toContain('results shown');
      expect((await browser.currentPage()).id).toBe(popup.id);
    } finally {
      if (popup) await browser.close(popup.id);
      await browser.close(app.id);
    }
  }, 30_000);

  it('identifies the selected page when two tabs have the same URL and title', async () => {
    const same = await browser.open(`${origin}/one`);
    try {
      expect((await browser.currentPage()).id).toBe(same.id);
      await bringToFrontOutsideThisHandle(one);
      expect((await browser.currentPage()).id).toBe(one.id);
    } finally {
      await browser.close(same.id);
    }
  }, 30_000);
});
