import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { WebSocket } from 'ws';

import { BrowserClaw, CrawlPage } from '../browser.js';
import { launchChrome, stopChrome } from '../chrome-launcher.js';
import { InvalidBrowserNavigationUrlError, withBrowserNavigationPolicy } from '../security.js';
import type { RunningChrome, SsrfPolicy } from '../types.js';

import { installNavigationAuthorityFence } from './navigation-fence.js';
import { createPageViaPlaywright, wasBrowserNavigationSourcePreservedAfterPolicyDenial } from './navigation.js';
import { popupFenceTestHooks } from './popup-fence.js';
import { launchScratchBrowser, type ScratchBrowser } from './real-browser.test-support.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const strict: SsrfPolicy = { allowedHostnames: ['localhost'] };
const twoSites: SsrfPolicy = { allowedHostnames: ['localhost', '127.0.0.1'] };
const permissive: SsrfPolicy = { dangerouslyAllowPrivateNetwork: true };

function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => {
      resolve();
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

interface RawCdp {
  send: (method: string, params?: object, sessionId?: string) => Promise<Record<string, unknown>>;
  onEvent: (listener: (message: { method?: string; params?: Record<string, unknown> }) => void) => void;
  errors: unknown[];
  close: () => void;
}

async function connectRawCdp(cdpUrl: string): Promise<RawCdp> {
  const version = (await (await fetch(`${cdpUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  let nextId = 0;
  const replies = new Map<number, (message: Record<string, unknown>) => void>();
  const listeners: ((message: { method?: string; params?: Record<string, unknown> }) => void)[] = [];
  socket.on('message', (raw: Buffer) => {
    const message = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (typeof message.id === 'number') {
      replies.get(message.id)?.(message);
      replies.delete(message.id);
    } else for (const listener of listeners) listener(message);
  });
  return {
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        replies.set(id, (message) => {
          const error = message.error as { message?: string } | undefined;
          if (error) reject(new Error(`${method}: ${error.message ?? 'failed'}`));
          else resolve((message.result ?? {}) as Record<string, unknown>);
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
      }),
    onEvent: (listener) => {
      listeners.push(listener);
    },
    errors: [],
    close: () => {
      socket.terminate();
    },
  };
}

const probe = createServer();
const hasIpv6Loopback = await listen(probe, '::1').then(
  () => true,
  () => false,
);
await close(probe);

const button = (script: string): string =>
  `<button id="t" style="width:300px;height:80px" onclick="${script.replaceAll('"', '&quot;')}">go</button>`;
const link = (href: string, attributes = ''): string =>
  `<a id="t" href="${href}" ${attributes} style="display:block;width:300px;height:80px">go</a>`;
const syntheticClick = (url: string, init: string): string =>
  button(
    `const a = document.createElement('a'); a.href = '${url}'; document.body.append(a); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ${init} }));`,
  );
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

type Act = (page: CrawlPage) => Promise<unknown>;
const click: Act = (page) => page.clickBySelector('#t');
const ctrlClick: Act = (page) => page.clickBySelector('#t', { modifiers: ['ControlOrMeta'] });
const middleClick: Act = (page) => page.clickBySelector('#t', { button: 'middle' });
const shiftClick: Act = (page) => page.clickBySelector('#t', { modifiers: ['Shift'] });
const ctrlEnter: Act = (page) => page.press('ControlOrMeta+Enter');
const clickInFrame: Act = async (page) => {
  const frameButton = /button "go" \[ref=(e\d+)\]/;
  const ref = await vi.waitFor(async () => {
    const found = frameButton.exec((await page.snapshot()).snapshot)?.[1];
    expect(found).toBeDefined();
    return found ?? '';
  });
  await page.click(ref);
};
const focused = (html: string): string => `${html}<script>document.getElementById('t').focus();</script>`;
const workerPage = (href: string): string =>
  `${link(href)}<script>window.workerReady = navigator.serviceWorker.register('/sw/worker.js', { scope: '/sw/' }).then((registration) => new Promise((resolve) => { const worker = registration.installing ?? registration.waiting ?? registration.active; if (worker.state === 'activated') resolve(true); else worker.addEventListener('statechange', () => { if (worker.state === 'activated') resolve(true); }); }));</script>`;
const workerScript = (denied: string): string => `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('fetch', (event) => {
  const path = new URL(event.request.url).pathname;
  const html = (body) => new Response('<!doctype html><title>worker page</title>' + body, { headers: { 'content-type': 'text/html' } });
  if (path === '/sw/frame') event.respondWith(html('<p>worker page</p><iframe src="${denied}/secret-swframe"></iframe>'));
  else if (path === '/sw/selfnav') event.respondWith(html('<p>worker page</p><script>setTimeout(() => { location.href = "${denied}/secret-swnav"; }, 300);</script>'));
  else if (path === '/sw/redirect') event.respondWith(Response.redirect('${denied}/secret-swredir', 302));
});`;

describe.skipIf(executablePath === undefined)('tabs a page opens (real Chromium)', { timeout: 30_000 }, () => {
  let browser: BrowserClaw;
  let managed: BrowserClaw;
  let control: ScratchBrowser | undefined;
  let attached: BrowserClaw | undefined;
  // Controls that need a wider policy cannot override a managed browser's network restrictions.
  const useExternalBrowser = async () => {
    control ??= await launchScratchBrowser();
    const url = new URL(control.cdpUrl);
    url.hostname = 'localhost';
    attached ??= await BrowserClaw.connect(url.href, { ssrfPolicy: strict });
    browser = attached;
  };
  let userDataDir: string;
  let initialTab: string;
  let site: Server;
  let site6: Server;
  let allowed: string;
  let denied: string;
  let second: string;
  let denied6: string;
  let warn: MockInstance;
  const hits: { method: string; path: string; at: number }[] = [];
  const pages = new Map<string, string>();
  const redirects = new Map<string, string>();

  const secretHits = (): string[] =>
    hits.filter((hit) => hit.path.startsWith('/secret')).map((hit) => `${hit.method} ${hit.path}`);
  const warnings = (text: string): number =>
    warn.mock.calls.filter(([message]) => String(message).includes(text)).length;
  const closedTabWarnings = (): number => warnings('closed a tab the page opened');
  const tabIds = async (): Promise<Set<string>> => new Set((await browser.tabs()).map((tab) => tab.targetId));
  const newTabs = async (before: Set<string>) => (await browser.tabs()).filter((tab) => !before.has(tab.targetId));
  const redirectTo = (target: string): string => {
    const id = String(redirects.size);
    redirects.set(id, target);
    return `/redirect?id=${id}`;
  };
  const onlyNewTab = async (before: Set<string>) => {
    const tabs = await newTabs(before);
    expect(tabs).toHaveLength(1);
    return tabs[0];
  };

  const openTab = async (html: string, policy: SsrfPolicy = strict): Promise<CrawlPage> => {
    const path = `/case-${String(pages.size)}`;
    pages.set(path, html);
    if (policy === strict) return await browser.open(`${allowed}${path}`);
    await useExternalBrowser();
    const tab = await createPageViaPlaywright({ cdpUrl: browser.url, url: `${allowed}${path}`, ssrfPolicy: policy });
    return new CrawlPage(browser.url, tab.targetId, policy);
  };

  const expectRefused = async (page: CrawlPage, act: Act): Promise<void> => {
    const before = await tabIds();
    const source = await page.url();
    const error = await act(page).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(InvalidBrowserNavigationUrlError);
    expect(wasBrowserNavigationSourcePreservedAfterPolicyDenial(error)).toBe(true);
    expect(await newTabs(before)).toEqual([]);
    await sleep(500);
    expect(secretHits()).toEqual([]);
    expect(await page.url()).toBe(source);
  };

  const actOrRefused = async (page: CrawlPage, act: Act): Promise<void> => {
    const failure = await act(page).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (failure !== undefined) expect(failure).toBeInstanceOf(InvalidBrowserNavigationUrlError);
  };

  const expectLoaded = async (page: CrawlPage, act: Act): Promise<void> => {
    const before = await tabIds();
    await act(page);
    await vi.waitFor(
      async () => {
        expect(secretHits()).toHaveLength(1);
        expect(await newTabs(before)).toHaveLength(1);
      },
      { timeout: 5000 },
    );
  };

  beforeAll(async () => {
    const serve = (req: IncomingMessage, res: ServerResponse): void => {
      const url = new URL(req.url ?? '/', 'http://placeholder');
      hits.push({ method: req.method ?? 'GET', path: url.pathname, at: Date.now() });
      const html = (body: string): void => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>popup fence</title><style>body{margin:0}</style>${body}`);
      };
      if (url.pathname === '/redirect') {
        const target = redirects.get(url.searchParams.get('id') ?? '');
        res.writeHead(target === undefined ? 404 : 302, target === undefined ? {} : { location: target });
        res.end();
        return;
      }
      if (url.pathname === '/sw/worker.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(workerScript(denied));
        return;
      }
      if (url.pathname.startsWith('/secret')) {
        html(
          `<h1>internal admin</h1>${url.pathname === '/secret-first' ? `<script>setTimeout(() => { location.href = '${denied}/secret-later'; }, 400);</script>` : ''}`,
        );
        return;
      }
      html(pages.get(url.pathname) ?? '<p>home</p>');
    };
    site = createServer(serve);
    site6 = createServer(serve);
    const port = await listen(site);
    allowed = `http://localhost:${String(port)}`;
    denied = `http://127.0.0.1:${String(port)}`;
    second = denied;
    if (hasIpv6Loopback) denied6 = `http://[::1]:${String(await listen(site6, '::1'))}`;
    pages.set('/landing', `<p>landing</p><button id="b" onclick="this.textContent='pressed'">press</button>`);
    pages.set(
      '/selfnav',
      `<p>popup</p><script>setTimeout(() => { location.href = '${denied}/secret-selfnav'; }, 400);</script>`,
    );
    pages.set('/framehost', `<p>host</p><iframe src="${denied}/secret-inframe"></iframe>`);
    pages.set(
      '/framehost-ping',
      `<p>host</p><script>fetch('/ping')</script><iframe src="${denied}/secret-inframe"></iframe>`,
    );
    pages.set('/launder', button(`opener.open('${denied}/secret-launder')`));
    pages.set('/frame-opener', button(`window.open('${denied}/secret-iframe')`));
    pages.set('/popup-opens', button(`window.open('${denied}/secret-grandchild')`));
    if (hasIpv6Loopback) {
      pages.set('/frame-opener6', button(`window.open('${denied6}/secret-oopif')`));
      pages.set(
        '/selfnav-frame',
        `<p>frame</p><script>setTimeout(() => { location.href = '${denied6}/secret-oopif-selfnav'; }, 300);</script>`,
      );
      pages.set('/framehost-selfnav', `<p>host</p><iframe src="${second}/selfnav-frame"></iframe>`);
    }
    userDataDir = mkdtempSync(join(tmpdir(), 'browserclaw-popup-fence-'));
    browser = await BrowserClaw.launch({
      headless: true,
      executablePath,
      userDataDir,
      cdpPort: await freePort(),
      noSandbox: process.platform === 'linux',
      ssrfPolicy: strict,
    });
    managed = browser;
    initialTab = [...(await tabIds())][0] ?? '';
  }, 60_000);
  beforeEach(() => {
    hits.length = 0;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    warn.mockRestore();
    for (const tab of await browser.tabs())
      if (tab.targetId !== initialTab && tab.url !== 'about:blank') await browser.close(tab.targetId);
    browser = managed;
  });
  afterAll(async () => {
    try {
      await attached?.stop();
      await control?.stop();
      await managed.stop();
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
      await Promise.all([close(site), close(site6)]);
    }
  }, 60_000);

  it.each<[string, () => string, Act]>([
    ['window.open', () => button(`window.open('${denied}/secret')`), click],
    ['a target=_blank link', () => link(`${denied}/secret`, 'target="_blank"'), click],
    ['a rel=noopener link', () => link(`${denied}/secret`, 'target="_blank" rel="noopener"'), click],
    ['a rel=noreferrer link', () => link(`${denied}/secret`, 'target="_blank" rel="noreferrer"'), click],
    ["window.open with 'noopener'", () => button(`window.open('${denied}/secret', '_blank', 'noopener')`), click],
    [
      'a form that posts to a new tab',
      () => `<form method="post" target="_blank" action="${denied}/secret"><button id="t">go</button></form>`,
      click,
    ],
    ['window.open of a redirect', () => button(`window.open('${redirectTo(`${denied}/secret`)}')`), click],
    ['a Ctrl/Cmd-click on a redirect', () => link(redirectTo(`${denied}/secret`)), ctrlClick],
    [
      "window.open('') and a location change",
      () => button(`const w = window.open(''); w.location = '${denied}/secret';`),
      click,
    ],
    [
      'window.open from a same-origin iframe',
      () => '<iframe src="/frame-opener" style="border:0;width:400px;height:120px"></iframe>',
      clickInFrame,
    ],
    ['a Ctrl/Cmd-click', () => link(`${denied}/secret`), ctrlClick],
    ['a middle-click', () => link(`${denied}/secret`), middleClick],
    ['a Shift-click', () => link(`${denied}/secret`), shiftClick],
    ['ControlOrMeta+Enter on a focused link', () => focused(link(`${denied}/secret`)), ctrlEnter],
    [
      'a page-dispatched Ctrl/Meta click',
      () => syntheticClick(`${denied}/secret`, 'ctrlKey: true, metaKey: true'),
      click,
    ],
    ['a page-dispatched middle click', () => syntheticClick(`${denied}/secret`, 'button: 1'), click],
  ])('refuses %s onto a blocked address and closes the tab', async (_name, html, act) => {
    await expectRefused(await openTab(html()), act);
    expect(closedTabWarnings()).toBe(0);
  });

  it.each<[string, () => string, Act]>([
    ['window.open', () => button(`window.open('${denied}/secret')`), click],
    ['window.open of a redirect', () => button(`window.open('${redirectTo(`${denied}/secret`)}')`), click],
    ['a Ctrl/Cmd-click on a redirect', () => link(redirectTo(`${denied}/secret`)), ctrlClick],
    [
      'window.open from a same-origin iframe',
      () => '<iframe src="/frame-opener" style="border:0;width:400px;height:120px"></iframe>',
      clickInFrame,
    ],
    ['a Ctrl/Cmd-click', () => link(`${denied}/secret`), ctrlClick],
    ['a middle-click', () => link(`${denied}/secret`), middleClick],
    ['a Shift-click', () => link(`${denied}/secret`), shiftClick],
    ['ControlOrMeta+Enter on a focused link', () => focused(link(`${denied}/secret`)), ctrlEnter],
    ['an opened page that frames the address', () => button(`window.open('/framehost')`), click],
  ])('control: %s reaches the address under a policy that allows it', async (_name, html, act) => {
    const page = await openTab(html(), permissive);
    await expectLoaded(page, act);
  });

  it('closes a tab a page timer opens between actions and warns once', async () => {
    const page = await openTab(button(`setTimeout(() => window.open('${denied}/secret'), 1500)`));
    const before = await tabIds();
    await page.clickBySelector('#t');
    await vi.waitFor(
      () => {
        expect(closedTabWarnings()).toBe(1);
      },
      { timeout: 5000 },
    );
    expect(await newTabs(before)).toEqual([]);
    await sleep(300);
    expect(secretHits()).toEqual([]);
    expect(closedTabWarnings()).toBe(1);
  });

  it('keeps an opened page that later asks for a blocked address on its own', async () => {
    const page = await openTab(button(`window.open('/selfnav')`));
    const before = await tabIds();
    await page.clickBySelector('#t');
    await sleep(1200);
    const opened = await newTabs(before);
    expect(opened.map((tab) => new URL(tab.url).pathname)).toEqual(['/selfnav']);
    expect(secretHits()).toEqual([]);
    expect(warnings('stopped a document the page requested between browser actions')).toBe(1);
    expect(closedTabWarnings()).toBe(0);
  });

  it('keeps a blocked frame out of an opened page and its snapshot', async () => {
    const page = await openTab(button(`window.open('/framehost')`));
    const before = await tabIds();
    await page.clickBySelector('#t');
    await sleep(800);
    const opened = await onlyNewTab(before);
    expect(opened.url).toBe(`${allowed}/framehost`);
    const { snapshot } = await browser.page(opened.targetId).snapshot();
    expect(snapshot).toContain('host');
    expect(snapshot).not.toContain('internal admin');
    expect(secretHits()).toEqual([]);
  });

  it('keeps a blocked frame out of a tab a Ctrl/Cmd-click opens', async () => {
    const page = await openTab(link('/framehost'));
    const before = await tabIds();
    await ctrlClick(page);
    await sleep(800);
    const opened = await onlyNewTab(before);
    expect(opened.url).toBe(`${allowed}/framehost`);
    const { snapshot } = await browser.page(opened.targetId).snapshot();
    expect(snapshot).not.toContain('internal admin');
    expect(secretHits()).toEqual([]);
  });

  it('keeps a blocked frame out of a page a service worker serves to a Ctrl/Cmd-click tab', async () => {
    const page = await openTab(workerPage('/sw/frame'));
    await page.evaluate('() => window.workerReady');
    const before = await tabIds();
    await actOrRefused(page, ctrlClick);
    await sleep(800);
    const opened = await onlyNewTab(before);
    expect(opened.url).toBe(`${allowed}/sw/frame`);
    const { snapshot } = await browser.page(opened.targetId).snapshot();
    expect(snapshot).toContain('worker page');
    expect(snapshot).not.toContain('internal admin');
    expect(secretHits()).toEqual([]);
  });

  it('refuses a Ctrl/Cmd-click whose service worker redirects to a blocked address', async () => {
    await expectRefused(await openTab(workerPage('/sw/redirect')), async (page) => {
      await page.evaluate('() => window.workerReady');
      await ctrlClick(page);
    });
  });

  it('keeps a blocked address out of a Ctrl/Cmd-click tab whose service-worker page navigates there', async () => {
    const page = await openTab(workerPage('/sw/selfnav'));
    await page.evaluate('() => window.workerReady');
    const before = await tabIds();
    await actOrRefused(page, ctrlClick);
    await sleep(1200);
    const paths = (await newTabs(before)).map((tab) => new URL(tab.url).pathname);
    expect(paths.filter((path) => path !== '/sw/selfnav')).toEqual([]);
    expect(secretHits()).toEqual([]);
  });

  it('keeps a blocked frame out of a blob: page a Ctrl/Cmd-click opens', async () => {
    const page = await openTab(
      `${link('#')}<script>document.getElementById('t').href = URL.createObjectURL(new Blob(['<p>blob</p><iframe src="${denied}/secret-blobframe"></iframe>'], { type: 'text/html' }));</script>`,
    );
    await actOrRefused(page, ctrlClick);
    await sleep(800);
    expect(secretHits()).toEqual([]);
  });

  it('fences the tab a popup asks for right before it closes itself', async () => {
    pages.set('/self-closing', button("window.open('/framehost'); window.close();"));
    const page = await openTab(button(`window.open('/self-closing')`));
    const first = await tabIds();
    await page.clickBySelector('#t');
    const popup = await vi.waitFor(async () => {
      const found = (await newTabs(first)).find((tab) => tab.url === `${allowed}/self-closing`);
      expect(found).toBeDefined();
      return found?.targetId ?? '';
    });
    const popupPage = browser.page(popup);
    await popupPage.waitFor({ loadState: 'load', timeoutMs: 5000 });
    await browser.close(page.id);
    const before = await tabIds();
    const outcome = await popupPage.clickBySelector('#t').then(
      () => undefined,
      (failure: unknown) => failure,
    );
    if (outcome !== undefined) expect(outcome).toBeInstanceOf(Error);
    const opened = await vi.waitFor(
      async () => {
        expect((await tabIds()).has(popup)).toBe(false);
        const tab = await onlyNewTab(before);
        expect(tab.url).toBe(`${allowed}/framehost`);
        return browser.page(tab.targetId);
      },
      { timeout: 5000 },
    );
    await opened.waitFor({ loadState: 'load', timeoutMs: 5000 });
    const { snapshot } = await opened.snapshot();
    expect(snapshot).toContain('host');
    expect(snapshot).not.toContain('internal admin');
    expect(secretHits()).toEqual([]);
  });

  it('keeps the opener answering when a tab it opens cannot be fenced', async () => {
    const page = await openTab(button(`window.open('${denied}/secret')`));
    const before = await tabIds();
    popupFenceTestHooks.failArm = true;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const started = Date.now();
        await page.clickBySelector('#t');
        expect(Date.now() - started).toBeLessThan(5000);
        expect(await page.evaluate('() => 1 + 1')).toBe(2);
      }
    } finally {
      popupFenceTestHooks.failArm = false;
    }
    await sleep(500);
    expect(await newTabs(before)).toEqual([]);
    expect(secretHits()).toEqual([]);
    expect(closedTabWarnings()).toBe(5);
  });

  it('refuses a blocked tab an opened page opens', async () => {
    const page = await openTab(button(`window.open('/popup-opens')`));
    const before = await tabIds();
    await page.clickBySelector('#t');
    await vi.waitFor(async () => {
      expect(await newTabs(before)).toHaveLength(1);
    });
    const opened = await onlyNewTab(before);
    await expectRefused(browser.page(opened.targetId), click);
  });

  it('lets an action admit the first document under its own policy but keeps the standing policy', async () => {
    await useExternalBrowser();
    const page = await openTab(button(`window.open('${denied}/secret-first')`));
    const playwrightPage = await page.playwrightPage();
    const failures: unknown[] = [];
    const release = await installNavigationAuthorityFence(
      playwrightPage,
      withBrowserNavigationPolicy(permissive, { standingSsrfPolicy: strict }),
      (error) => failures.push(error),
    );
    await playwrightPage.click('#t');
    await vi.waitFor(
      () => {
        expect(secretHits()).toEqual(['GET /secret-first']);
      },
      { timeout: 5000 },
    );
    await release();
    await sleep(1200);
    expect(secretHits()).toEqual(['GET /secret-first']);
    expect(failures).toEqual([]);
  });

  it('leaves an opened page usable', async () => {
    let routed = 0;
    const page = await openTab(button(`window.open('/landing')`));
    const playwrightPage = await page.playwrightPage();
    await playwrightPage.context().route('**/landing', async (route) => {
      routed++;
      await route.continue();
    });
    try {
      const popup = playwrightPage.waitForEvent('popup');
      const before = await tabIds();
      await page.clickBySelector('#t');
      const popped: Page = await popup;
      await popped.waitForLoadState('domcontentloaded');
      const opened = await onlyNewTab(before);
      expect(opened.url).toBe(`${allowed}/landing`);
      const tab = browser.page(opened.targetId);
      expect((await tab.snapshot()).snapshot).toContain('landing');
      await tab.clickBySelector('#b');
      expect(await tab.evaluate('() => document.getElementById("b").textContent')).toBe('pressed');
      expect(routed).toBe(1);
    } finally {
      await playwrightPage.context().unroute('**/landing');
    }
  });

  it('control: a tab browserclaw has only read from opens tabs it does not intercept', async () => {
    await useExternalBrowser();
    const page = await openTab('<p>first</p>');
    const playwrightPage = await (await page.playwrightPage()).context().newPage();
    pages.set('/unfenced', button(`window.open('${denied}/secret')`));
    await playwrightPage.goto(`${allowed}/unfenced`);
    const targetId = (await browser.tabs()).find((tab) => tab.url === `${allowed}/unfenced`)?.targetId ?? '';
    expect((await browser.page(targetId).snapshot()).snapshot).toContain('go');
    await playwrightPage.click('#t');
    await vi.waitFor(
      () => {
        expect(secretHits()).toHaveLength(1);
      },
      { timeout: 5000 },
    );
  });

  it('refuses window.open onto a blocked address while another client resumes every new tab at once', async () => {
    const other = await connectRawCdp(browser.url);
    other.onEvent((message) => {
      const sessionId = message.params?.sessionId;
      if (message.method !== 'Target.attachedToTarget' || typeof sessionId !== 'string') return;
      other.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch((error: unknown) => other.errors.push(error));
    });
    try {
      await other.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      const page = await openTab(button(`window.open('${denied}/secret')`));
      popupFenceTestHooks.armDelayMs = 500;
      await expectRefused(page, click);
    } finally {
      popupFenceTestHooks.armDelayMs = 0;
      other.close();
    }
  });

  it('leaves a tab another client opens alone after a page asks for a tab it may not open', async () => {
    await useExternalBrowser();
    await openTab(
      `<p>no gesture</p><script>setTimeout(() => { const a = document.createElement('a'); a.href = '${denied}/secret-noact'; document.body.append(a); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, metaKey: true })); }, 100);</script>`,
    );
    await sleep(300);
    const before = await tabIds();
    const other = await connectRawCdp(browser.url);
    try {
      await other.send('Target.createTarget', { url: `${denied}/secret-usertab` });
      await vi.waitFor(() => {
        expect(secretHits()).toEqual(['GET /secret-usertab']);
      });
      await sleep(500);
      expect((await newTabs(before)).map(({ title, url }) => ({ title, url }))).toEqual([{ title: '', url: '' }]);
    } finally {
      other.close();
    }
  });

  it('fences the tab a Ctrl/Cmd-click opens while browserclaw opens another tab', async () => {
    const page = await openTab(link('/framehost'));
    const before = await tabIds();
    await Promise.all([ctrlClick(page), browser.open(`${allowed}/landing`)]);
    await sleep(800);
    const opened = (await newTabs(before)).find((tab) => new URL(tab.url).pathname === '/framehost');
    expect(opened).toBeDefined();
    const { snapshot } = await browser.page(opened?.targetId ?? '').snapshot();
    expect(snapshot).not.toContain('internal admin');
    expect(secretHits()).toEqual([]);
  });

  it.each<[string, Act, () => string]>([
    ['a Ctrl/Cmd-click', ctrlClick, () => link('/framehost-ping')],
    ['window.open', click, () => button(`window.open('/framehost-ping')`)],
  ])('keeps a blocked frame out of a tab %s opens when its fence arms late', async (_name, act, html) => {
    const page = await openTab(html());
    const before = await tabIds();
    popupFenceTestHooks.armDelayMs = 500;
    try {
      const started = Date.now();
      await act(page);
      await vi.waitFor(() => {
        expect(hits.some((hit) => hit.path === '/ping')).toBe(true);
      });
      const ping = hits.find((hit) => hit.path === '/ping');
      expect((ping?.at ?? 0) - started).toBeGreaterThanOrEqual(450);
      await sleep(500);
      const opened = await onlyNewTab(before);
      expect(opened.url).toBe(`${allowed}/framehost-ping`);
      const { snapshot } = await browser.page(opened.targetId).snapshot();
      expect(snapshot).not.toContain('internal admin');
      expect(secretHits()).toEqual([]);
    } finally {
      popupFenceTestHooks.armDelayMs = 0;
    }
  });

  it('control: a fenced tab can still open a tab through an opener browserclaw has not fenced', async () => {
    await useExternalBrowser();
    const reader = await openTab('<p>reader</p>');
    const opener = await (await reader.playwrightPage()).context().newPage();
    pages.set('/launder-opener', button(`window.open('/launder')`));
    await opener.goto(`${allowed}/launder-opener`);
    const popup = opener.waitForEvent('popup');
    await opener.click('#t');
    await (await popup).waitForLoadState('domcontentloaded');
    const launder = (await browser.tabs()).find((tab) => tab.url === `${allowed}/launder`);
    await browser.page(launder?.targetId ?? '').clickBySelector('#t');
    await vi.waitFor(
      () => {
        expect(secretHits()).toEqual(['GET /secret-launder']);
      },
      { timeout: 5000 },
    );
  });

  describe('with the popup blocker off', () => {
    let loose: BrowserClaw;
    let looseDataDir: string;

    beforeAll(async () => {
      looseDataDir = mkdtempSync(join(tmpdir(), 'browserclaw-popup-fence-loose-'));
      loose = await BrowserClaw.launch({
        headless: true,
        executablePath,
        userDataDir: looseDataDir,
        cdpPort: await freePort(),
        noSandbox: process.platform === 'linux',
        chromeArgs: ['--disable-popup-blocking'],
        ssrfPolicy: strict,
      });
    }, 60_000);
    afterAll(async () => {
      try {
        await loose.stop();
      } finally {
        rmSync(looseDataDir, { recursive: true, force: true });
      }
    }, 60_000);

    it.each([
      ['the same address', 'DENIED/secret-twice', 'DENIED/secret-twice'],
      ['addresses that differ by fragment', 'DENIED/secret-twice#0', 'DENIED/secret-twice#1'],
    ])('refuses two page-dispatched Ctrl/Meta clicks to %s and closes both tabs', async (_name, first, second) => {
      const dispatch = (url: string): string =>
        `{ const a = document.createElement('a'); a.href = '${url.replace('DENIED', denied)}'; document.body.append(a); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, metaKey: true })); }`;
      const path = `/case-${String(pages.size)}`;
      pages.set(path, button(`${dispatch(first)} ${dispatch(second)}`));
      const page = await loose.open(`${allowed}${path}`);
      const before = new Set((await loose.tabs()).map((tab) => tab.targetId));
      const error = await page.clickBySelector('#t').then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(InvalidBrowserNavigationUrlError);
      await sleep(800);
      expect(secretHits()).toEqual([]);
      expect((await loose.tabs()).filter((tab) => !before.has(tab.targetId))).toEqual([]);
    });
  });

  describe('connect()', () => {
    let chrome: RunningChrome;
    let chromeDataDir: string;
    let handle: BrowserClaw;
    let cdpUrl: string;

    beforeAll(async () => {
      chromeDataDir = mkdtempSync(join(tmpdir(), 'browserclaw-popup-fence-connect-'));
      chrome = await launchChrome({
        headless: true,
        executablePath,
        userDataDir: chromeDataDir,
        cdpPort: await freePort(),
        noSandbox: process.platform === 'linux',
      });
      const endpoint = new URL(chrome.cdpUrl);
      endpoint.hostname = 'localhost';
      cdpUrl = endpoint.href;
      handle = await BrowserClaw.connect(cdpUrl, { ssrfPolicy: strict });
    }, 60_000);
    afterAll(async () => {
      try {
        await handle.stop();
      } finally {
        await stopChrome(chrome);
        rmSync(chromeDataDir, { recursive: true, force: true });
      }
    }, 60_000);

    it('fences tabs a page opens and loads tabs another client opens', async () => {
      const path = `/case-${String(pages.size)}`;
      pages.set(path, button(`window.open('${denied}/secret')`));
      const page = await handle.open(`${allowed}${path}`);
      const error = await page.clickBySelector('#t').then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(InvalidBrowserNavigationUrlError);
      const other = await connectRawCdp(cdpUrl);
      try {
        await other.send('Target.createTarget', { url: `${allowed}/secret-user-allowed` });
        await other.send('Target.createTarget', { url: `${denied}/secret-user-denied` });
        await vi.waitFor(() => {
          expect(secretHits().sort()).toEqual(['GET /secret-user-allowed', 'GET /secret-user-denied']);
        });
      } finally {
        other.close();
      }
    });

    it('lists a tab outside the policy without its title or address', async () => {
      const other = await connectRawCdp(cdpUrl);
      const shown = `${allowed}/secret-listed-allowed`;
      const opened: string[] = [];
      try {
        for (const url of [shown, `${denied}/secret-listed-denied`])
          opened.push((await other.send('Target.createTarget', { url })).targetId as string);
        const [shownId, hiddenId] = opened;
        await vi.waitFor(
          async () => {
            expect(secretHits().sort()).toEqual(['GET /secret-listed-allowed', 'GET /secret-listed-denied']);
            const tabs = await handle.tabs();
            expect(tabs.find((tab) => tab.targetId === shownId)).toMatchObject({ url: shown });
            expect(tabs.find((tab) => tab.targetId === hiddenId)).toMatchObject({ title: '', url: '' });
          },
          { timeout: 5000 },
        );
      } finally {
        for (const targetId of opened) await other.send('Target.closeTarget', { targetId });
        other.close();
      }
    });

    it('lists a tab on a local file without its title or address', async () => {
      const other = await connectRawCdp(cdpUrl);
      const dir = mkdtempSync(join(tmpdir(), 'browserclaw-local-file-'));
      const file = join(dir, 'notes.html');
      writeFileSync(file, '<title>secret-file-title</title>');
      let targetId = '';
      try {
        targetId = (await other.send('Target.createTarget', { url: pathToFileURL(file).href })).targetId as string;
        await vi.waitFor(
          async () => {
            const { targetInfos } = (await other.send('Target.getTargets')) as {
              targetInfos: { targetId: string; title: string }[];
            };
            expect(targetInfos.find((info) => info.targetId === targetId)?.title).toBe('secret-file-title');
          },
          { timeout: 5000 },
        );
        expect((await handle.tabs()).find((tab) => tab.targetId === targetId)).toMatchObject({ title: '', url: '' });
      } finally {
        if (targetId !== '') await other.send('Target.closeTarget', { targetId });
        other.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('stop() leaves the browser loading pages', async () => {
      await handle.open(`${allowed}/landing`);
      await handle.stop();
      const other = await connectRawCdp(cdpUrl);
      try {
        await other.send('Target.createTarget', { url: `${denied}/secret-after-stop` });
        await vi.waitFor(() => {
          expect(secretHits()).toEqual(['GET /secret-after-stop']);
        });
      } finally {
        other.close();
      }
    });
  });

  describe.skipIf(!hasIpv6Loopback)('separately hosted iframes', () => {
    const crossSiteOpener = (): string =>
      `<iframe src="${second}/frame-opener6" style="border:0;width:400px;height:120px"></iframe>`;

    it('refuses window.open from a cross-site iframe onto a blocked address', async () => {
      await expectRefused(await openTab(crossSiteOpener(), twoSites), clickInFrame);
    });

    it('control: the cross-site iframe reaches the address under a policy that allows it', async () => {
      await expectLoaded(await openTab(crossSiteOpener(), permissive), clickInFrame);
    });

    it('keeps a blocked document out of a cross-site frame in an opened page', async () => {
      const page = await openTab(button(`window.open('/framehost-selfnav')`), twoSites);
      const before = await tabIds();
      await page.clickBySelector('#t');
      await sleep(1200);
      const opened = await onlyNewTab(before);
      expect(opened.url).toBe(`${allowed}/framehost-selfnav`);
      const { snapshot } = await new CrawlPage(browser.url, opened.targetId, twoSites).snapshot();
      expect(snapshot).toContain('frame');
      expect(snapshot).not.toContain('internal admin');
      expect(secretHits()).toEqual([]);
    });
  });
});
