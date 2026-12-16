import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserClaw, CrawlPage } from '../browser.js';
import { getPageForTargetId } from '../connection.js';
import { EvaluateTimeoutError, LoadStateTimeoutError, NavigationTimeoutError, TargetNotFoundError } from '../errors.js';

import { clickViaPlaywright } from './interaction.js';
import {
  launchScratchBrowser,
  realBrowserExecutable,
  startTestSite,
  type TestSite,
} from './real-browser.test-support.js';

const html = (body: string, head = ''): string =>
  `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

describe.skipIf(realBrowserExecutable === undefined)('faster actions (real Chromium through BrowserClaw)', () => {
  let site: TestSite;
  let browser: BrowserClaw;
  let stop: (() => Promise<void>) | undefined;
  let cdpUrl: string;
  let page: CrawlPage;

  beforeAll(async () => {
    site = await startTestSite();
    site.page('/', html('<p>home</p><button id="noop">No-op</button><a id="next" href="/next">Next</a>'));
    site.page('/next', html('<p>next</p><button id="back" onclick="history.back()">Back</button>'));
    site.page(
      '/late',
      html(
        `<p>late</p><script>setTimeout(() => { const b = document.createElement('button'); b.id = 'late'; b.textContent = 'Late'; b.onclick = () => { document.body.dataset.clicked = 'yes'; }; document.body.append(b); }, 300);</script>`,
      ),
    );
    site.route('/slow-json', (_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      }, 900);
    });
    site.page(
      '/after-fetch',
      html(
        `<p>fetching</p><script>fetch('/slow-json').then(() => { const b = document.createElement('button'); b.id = 'loaded'; b.textContent = 'Loaded'; document.body.append(b); });</script>`,
      ),
    );
    site.route('/hang', () => undefined);
    site.page(
      '/blocked',
      html(
        `<button id="under">Under</button>
         <div id="consent" role="dialog" aria-modal="true" aria-label="Cookie consent" data-token="secret-token" style="position:fixed;inset:0;background:#fff8">Accept cookies</div>`,
      ),
    );
    site.page(
      '/fields',
      html(
        `<input id="short" maxlength="5">
         <input id="reject" oninput="this.value = ''">
         <input id="ok">`,
      ),
    );
    site.page(
      '/input',
      html(
        `<div id="scroller" style="width:200px;height:200px;overflow:auto"><div style="height:2000px">tall</div></div>
         <div id="pad" style="position:absolute;left:300px;top:0;width:300px;height:200px;background:#eee"></div>
         <script>
           window.events = [];
           const pad = document.getElementById('pad');
           for (const type of ['pointerdown', 'pointermove', 'pointerup']) pad.addEventListener(type, (e) => { if (type !== 'pointermove' || e.buttons) window.events.push(type + ':' + Math.round(e.clientX) + ':' + e.shiftKey); });
           document.addEventListener('keydown', (e) => window.events.push('keydown:' + e.key));
           document.addEventListener('keyup', (e) => window.events.push('keyup:' + e.key));
         </script>`,
      ),
    );
    site.page('/eval', html('<p>eval</p>'));
    site.page(
      '/reveal',
      html(
        `<style>@keyframes reveal { from { visibility: hidden } to { visibility: visible } }
         #soon { animation: reveal 1ms 1800ms both }</style>
         <button id="soon" onclick="document.body.dataset.clicked = 'yes'">Reveal me</button>`,
      ),
    );
    site.page('/late-element', html('<button id="late">Late</button>'));
    site.route('/poll', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('open');
    });
    site.page('/polling', html(`<p>polling</p><script>fetch('/poll?session=secret-token')</script>`));
    const fixed = (body: string): string =>
      body.replaceAll('CROSS', site.crossOrigin).replaceAll('ORIGIN', site.origin);
    site.page(
      '/popups',
      fixed(
        html(
          `<a id="blank" href="/" target="_blank">New tab</a>
       <button id="open" onclick="window.open('/next')">Open</button>
       <button id="alert" onclick="alert('Saved')">Alert</button>
       <input id="file" type="file">
       <iframe id="frame" src="CROSS/frame-opener"></iframe>`,
        ),
      ),
    );
    site.page(
      '/frame-opener',
      fixed(html(`<button id="frame-open" onclick="window.open('ORIGIN/next')">Frame open</button>`)),
    );
    site.page(
      '/dialog-frames',
      html(
        `<button id="main" onclick="document.title = String(prompt('Name?'))">Main</button>
         <iframe id="selected" src="/dialog-frame"></iframe>
         <iframe id="sibling" src="/dialog-frame"></iframe>`,
      ),
    );
    site.page(
      '/dialog-frame',
      html(
        `<button onclick="parent.document.title = String(prompt('Name?'))"></button>
         <script>document.querySelector('button').textContent = frameElement.id</script>`,
      ),
    );
    ({ browser, stop, cdpUrl } = await launchScratchBrowser());
    page = await browser.open(`${site.origin}/`);
  }, 60_000);

  afterAll(async () => {
    await stop?.();
    await site.close();
  }, 30_000);

  it('returns from a no-op click without a fixed pause and waits for a click that navigates', async () => {
    await page.goto(`${site.origin}/`);
    const started = Date.now();
    for (let index = 0; index < 5; index++) await page.clickBySelector('#noop');
    expect((Date.now() - started) / 5).toBeLessThan(200);
    await page.clickBySelector('#next');
    expect(await page.url()).toBe(`${site.origin}/next`);
  });

  it('settles history.back() before returning', async () => {
    await page.goto(`${site.origin}/`);
    await page.goto(`${site.origin}/next`);
    await page.clickBySelector('#back');
    expect(await page.url()).toBe(`${site.origin}/`);
  });

  it('refuses a private page that history.back() restores from the back/forward cache under a stricter policy', async () => {
    site.page('/cached', html('<p>cached private page</p>'), { cacheable: true });
    site.page('/public-back', html('<button id="back" onclick="history.back()">Back</button>'), { cacheable: true });
    const tab = await browser.open(`${site.crossOrigin}/cached`);
    await tab.goto(`${site.origin}/public-back`);
    const strict = { allowedHostnames: ['127.0.0.1'] };
    await expect(
      clickViaPlaywright({ cdpUrl, targetId: tab.id, selector: '#back', ssrfPolicy: strict }),
    ).rejects.toMatchObject({ name: 'InvalidBrowserNavigationUrlError' });
    await expect(getPageForTargetId({ cdpUrl, targetId: tab.id, ssrfPolicy: strict })).rejects.toMatchObject({
      name: 'BlockedBrowserTargetError',
    });
    await browser.close(tab.id).catch((error: unknown) => {
      console.warn(`could not close the test tab: ${String(error)}`);
    });
  });

  it('refuses a private page that a page timer restores from the back/forward cache at the next lookup', async () => {
    let hits = 0;
    site.route('/timer-cached', (_request, response) => {
      hits += 1;
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          html(
            `<p>cached private page</p><script>addEventListener('pageshow', (e) => { if (e.persisted) document.title = 'restored'; })</script>`,
          ),
        );
    });
    let release!: () => void;
    const clicked = new Promise<void>((resolve) => {
      release = resolve;
    });
    site.route('/after-click', (_request, response) => {
      void clicked.then(() => response.end());
    });
    site.page(
      '/timer-back',
      html(
        `<button id="back" onclick="fetch('/after-click').then(() => setTimeout(() => history.back(), 0))">Back</button>`,
      ),
      { cacheable: true },
    );
    const tab = await browser.open(`${site.crossOrigin}/timer-cached`);
    await tab.goto(`${site.origin}/timer-back`);
    const strict = { allowedHostnames: ['127.0.0.1'] };
    await expect(
      clickViaPlaywright({ cdpUrl, targetId: tab.id, selector: '#back', ssrfPolicy: strict }),
    ).resolves.toEqual({});
    release();
    await expect
      .poll(async () => (await browser.tabs()).find((entry) => entry.targetId === tab.id))
      .toMatchObject({
        url: `${site.crossOrigin}/timer-cached`,
        title: 'restored',
      });
    expect(hits).toBe(1);
    await expect(getPageForTargetId({ cdpUrl, targetId: tab.id, ssrfPolicy: strict })).rejects.toMatchObject({
      name: 'InvalidBrowserNavigationUrlError',
    });
    await expect(getPageForTargetId({ cdpUrl, targetId: tab.id, ssrfPolicy: strict })).rejects.toMatchObject({
      name: 'BlockedBrowserTargetError',
    });
    await browser.close(tab.id).catch((error: unknown) => {
      console.warn(`could not close the test tab: ${String(error)}`);
    });
  });

  it('stops a private document a page timer requests after the click through the standing fence', async () => {
    let hits = 0;
    site.route('/timer-private', (_request, response) => {
      hits += 1;
      response.writeHead(200, { 'content-type': 'text/html' }).end(html('<p>private</p>'));
    });
    site.page(
      '/timer-go',
      html(
        `<button id="go" onclick="setTimeout(() => { location.href = '${site.crossOrigin}/timer-private'; }, 50)">Go</button>`,
      ),
    );
    const tab = await browser.open(`${site.origin}/timer-go`);
    await expect(
      clickViaPlaywright({
        cdpUrl,
        targetId: tab.id,
        selector: '#go',
        ssrfPolicy: { allowedHostnames: ['127.0.0.1'] },
      }),
    ).resolves.toEqual({});
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(hits).toBe(0);
    expect((await browser.tabs()).find((entry) => entry.targetId === tab.id)?.url).toBe(`${site.origin}/timer-go`);
    await browser.close(tab.id).catch((error: unknown) => {
      console.warn(`could not close the test tab: ${String(error)}`);
    });
  });

  it('fails fast on a selector that matches nothing on an idle page', async () => {
    await page.goto(`${site.origin}/`);
    const started = Date.now();
    const error: unknown = await page.clickBySelector('#missing').catch((caught: unknown) => caught);
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(TargetNotFoundError);
    expect((error as Error).message).toContain('selector "#missing" not found');
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(2500);
  });

  it('fails fast on clickByText and clickByRole', async () => {
    await page.goto(`${site.origin}/`);
    await expect(page.clickByText('Nothing like this')).rejects.toBeInstanceOf(TargetNotFoundError);
    await expect(page.clickByRole('button', 'Nothing like this')).rejects.toBeInstanceOf(TargetNotFoundError);
  });

  it('waits for text that is on the page but still hidden', async () => {
    await page.goto(`${site.origin}/reveal`);
    await page.clickByText('Reveal me');
    expect(await page.evaluate('() => document.body.dataset.clicked')).toBe('yes');
  });

  it('waits for a target a timer or a late response creates', async () => {
    await page.goto(`${site.origin}/late`);
    await page.clickBySelector('#late');
    expect(await page.evaluate('() => document.body.dataset.clicked')).toBe('yes');
    await page.goto(`${site.origin}/after-fetch`);
    await page.clickBySelector('#loaded');
  });

  it('clicks a fallback checkbox once when it replaces itself with a checked copy', async () => {
    site.page(
      '/checkbox',
      html(
        `<button id="toggle" role="checkbox" aria-checked="false" style="pointer-events:none" onclick="
          document.title += 'click';
          const copy = this.cloneNode(true);
          copy.setAttribute('aria-checked', 'true');
          this.replaceWith(copy);
        ">Toggle</button>`,
      ),
    );
    await page.goto(`${site.origin}/checkbox`);
    const { refs } = await page.snapshot({ interactive: true });
    const ref = Object.entries(refs).find(([, info]) => info.name === 'Toggle')?.[0] ?? '';
    await page.evaluate('() => { document.querySelector("#toggle").style.pointerEvents = "auto"; }');
    await page.click(ref);
    expect(await page.title()).toBe('click');
    expect(await page.evaluate('() => document.querySelector("#toggle").getAttribute("aria-checked")')).toBe('true');
  });

  it('reports new-tab and window.open popups in their action receipts', async () => {
    await page.goto(`${site.origin}/popups`);
    const blank = await page.clickBySelector('#blank');
    expect(blank.popups).toHaveLength(1);
    expect(blank.popups?.[0]?.url).toBe(`${site.origin}/`);
    await browser.close(blank.popups?.[0]?.targetId ?? '');
    const opened = await page.clickBySelector('#open');
    expect(opened.popups?.[0]?.url).toBe(`${site.origin}/next`);
    await browser.close(opened.popups?.[0]?.targetId ?? '');
  });

  it('reports default dialog dismissal in the action receipt', async () => {
    await page.goto(`${site.origin}/popups`);
    const dialog = await page.clickBySelector('#alert');
    expect(dialog.dialogs).toEqual([{ type: 'alert', message: 'Saved', handled: 'dismissed', by: 'default' }]);
  });

  it('reports an armed dialog acceptance in the action receipt', async () => {
    await page.goto(`${site.origin}/popups`);
    await page.armDialog({ accept: true });
    const armed = await page.clickBySelector('#alert');
    expect(armed.dialogs).toEqual([{ type: 'alert', message: 'Saved', handled: 'accepted', by: 'armDialog' }]);
  });

  async function dialogFrameRefs() {
    await page.goto(`${site.origin}/dialog-frames`);
    await page.waitFor({ loadState: 'load' });
    const { refs } = await page.snapshot();
    const entries = Object.entries(refs);
    return {
      selected: entries.find(([, info]) => info.name === 'selected')?.[0] ?? '',
      sibling: entries.find(([, info]) => info.name === 'sibling')?.[0] ?? '',
      frame: entries.find(([, info]) => info.role === 'iframe')?.[0] ?? '',
    };
  }

  it('keeps dialog handling on the top-level document unless a frame is selected', async () => {
    const { selected } = await dialogFrameRefs();
    await page.armDialog({ accept: true, promptText: 'top' });
    await page.click(selected);
    expect(await page.title()).toBe('null');
    await page.clickBySelector('#main');
    expect(await page.title()).toBe('top');
  });

  it.each(['selected', 'frame'] as const)('arms only the dialog frame identified by the %s ref', async (key) => {
    const refs = await dialogFrameRefs();
    await page.armDialog({ accept: true, frameRef: refs[key], expectedMessage: 'Name?', promptText: 'answer' });
    await page.click(refs.sibling);
    expect(await page.title()).toBe('null');
    await page.clickBySelector('#main');
    expect(await page.title()).toBe('null');
    await page.click(refs.selected);
    expect(await page.title()).toBe('answer');
  });

  it('retires a frame dialog arm when the frame reloads at the same URL', async () => {
    const { selected } = await dialogFrameRefs();
    await page.armDialog({ accept: true, frameRef: selected, promptText: 'answer' });
    await page.evaluate(`() => new Promise(resolve => {
      const iframe = document.querySelector('#selected');
      iframe.onload = () => resolve(true);
      iframe.contentWindow.location.reload();
    })`);
    const { refs } = await page.snapshot();
    const next = Object.entries(refs).find(([, info]) => info.name === 'selected')?.[0] ?? '';
    await page.click(next);
    expect(await page.title()).toBe('null');
    await expect(page.armDialog({ accept: true, frameRef: selected })).rejects.toMatchObject({ name: 'StaleRefError' });
  });

  it('arms a dialog from a selected inline frame', async () => {
    site.page(
      '/dialog-inline',
      html(
        `<iframe srcdoc="<button onclick=&quot;parent.document.title = String(confirm('Continue?'))&quot;>Ask</button>"></iframe>`,
      ),
    );
    await page.goto(`${site.origin}/dialog-inline`);
    await page.waitFor({ loadState: 'load' });
    const { refs } = await page.snapshot();
    const frameRef = Object.entries(refs).find(([, info]) => info.name === 'Ask')?.[0] ?? '';
    await page.armDialog({ accept: true, frameRef, expectedType: 'confirm', expectedMessage: 'Continue?' });
    await page.click(frameRef);
    expect(await page.title()).toBe('true');
  });

  it('reports a persistent dialog handler in the action receipt', async () => {
    await page.goto(`${site.origin}/popups`);
    await page.onDialog((event) => event.dismiss());
    try {
      const handled = await page.clickBySelector('#alert');
      expect(handled.dialogs).toEqual([{ type: 'alert', message: 'Saved', handled: 'dismissed', by: 'onDialog' }]);
    } finally {
      await page.onDialog(null);
    }
  });

  it('reports unarmed file choosers without repeating earlier popups in the receipt', async () => {
    await page.goto(`${site.origin}/popups`);
    const chooser = await page.clickBySelector('#file');
    expect(chooser.fileChoosers).toEqual([{ multiple: false }]);
    expect(await page.clickBySelector('#alert').then((receipt) => receipt.popups)).toBeUndefined();
  });

  it('reaches a popup through its receipt before its slow first response arrives', async () => {
    site.route('/slow-popup', (_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/html' }).end(html('<p>slow popup</p>'));
      }, 1000);
    });
    site.page('/opens-slow', html(`<button id="slow" onclick="window.open('/slow-popup')">Slow</button>`));
    await page.goto(`${site.origin}/opens-slow`);
    const { popups } = await page.clickBySelector('#slow');
    expect(popups?.[0]?.url).toBe(`${site.origin}/slow-popup`);
    const tab = browser.page(popups?.[0]?.targetId ?? '');
    await tab.waitFor({ loadState: 'domcontentloaded' });
    expect(await tab.url()).toBe(`${site.origin}/slow-popup`);
    await browser.close(tab.id);
  });

  it('attributes a popup an out-of-process iframe opens to the page', async () => {
    await page.goto(`${site.origin}/popups`);
    await page.waitFor({ loadState: 'load' });
    // Chrome drops input to an out-of-process frame until that frame has painted, so a miss opens no tab at all.
    for (let attempt = 0; attempt < 10; attempt++) {
      const before = (await browser.tabs()).length;
      const receipt = await page.mouseClick(...(await centerOfFrameButton(page)));
      await new Promise((resolve) => setTimeout(resolve, 300));
      if ((await browser.tabs()).length === before) continue;
      expect(receipt.popups).toHaveLength(1);
      expect(receipt.popups?.[0]?.url).toBe(`${site.origin}/next`);
      await browser.close(receipt.popups?.[0]?.targetId ?? '');
      return;
    }
    throw new Error('the frame never received the click');
  });

  it('stops a synchronous loop at the evaluate timeout and keeps the tab usable', async () => {
    await page.goto(`${site.origin}/eval`);
    const started = Date.now();
    const error: unknown = await page
      .evaluate('() => { while (true) {} }', { timeoutMs: 1000 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EvaluateTimeoutError);
    expect(error).toMatchObject({ executionStopped: true, pageResponsive: true });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await page.evaluate('() => 1 + 1')).toBe(2);
  });

  it('never runs a script on a removed element that comes back later', async () => {
    await page.goto(`${site.origin}/late-element`);
    const { refs } = await page.snapshot();
    const ref = Object.entries(refs).find(([, info]) => info.name === 'Late')?.[0] ?? '';
    await page.evaluate('() => { window.late = document.querySelector("#late"); window.late.remove(); }');
    await expect(page.evaluate('() => { document.title = "ran"; }', { ref, timeoutMs: 1000 })).rejects.toMatchObject({
      name: 'StaleRefError',
      reason: 'removed',
    });
    await page.evaluate('() => { document.body.append(window.late); }');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await page.evaluate('() => document.title')).not.toBe('ran');
  });

  it('does not stop another evaluate that is within its budget when one times out', async () => {
    const loop = (tag: string): string =>
      `() => { const t = Date.now(); while (Date.now() - t < 2000) {} return '${tag} done'; }`;
    await page.goto(`${site.origin}/eval`);
    const earlier = page.evaluate(loop('same tab'), { timeoutMs: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(page.evaluate('() => 1', { timeoutMs: 1000 })).rejects.toMatchObject({
      name: 'EvaluateTimeoutError',
      executionStopped: false,
    });
    await expect(earlier).resolves.toBe('same tab done');

    await page.goto(`${site.origin}/popups`);
    const { popups } = await page.clickBySelector('#open');
    const popup = browser.page(popups?.[0]?.targetId ?? '');
    await popup.evaluate('() => 1');
    const opener = page.evaluate('() => new Promise((resolve) => setTimeout(() => resolve(1), 300))', {
      timeoutMs: 1000,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const busy = popup.evaluate(loop('popup'), { timeoutMs: 15_000 });
    await expect(opener).rejects.toMatchObject({ name: 'EvaluateTimeoutError', executionStopped: false });
    await expect(busy).resolves.toBe('popup done');
    await browser.close(popup.id);
  }, 30_000);

  it('names the element that blocks a click by tag and allow-listed attributes only', async () => {
    await page.goto(`${site.origin}/blocked`);
    const error: unknown = await page.clickBySelector('#under', { timeoutMs: 1000 }).catch((caught: unknown) => caught);
    const message = (error as Error).message;
    expect(message).toContain('<div id="consent" role="dialog" aria-label="Cookie consent" aria-modal="true">');
    expect(message).toContain('It is a dialog ("Cookie consent")');
    expect(message).not.toContain('secret-token');
    expect(message).not.toContain('Accept cookies');
  });

  it('rejects a fill the field truncates or clears, reporting lengths only', async () => {
    await page.goto(`${site.origin}/fields`);
    const errorOf = async (selector: string, text: string): Promise<string> => {
      const [result] = (await page.batch([{ kind: 'type', selector, text }])).results;
      return result.ok ? 'accepted' : result.error;
    };
    expect(await errorOf('#short', 'abcdefgh')).toContain('kept only the first 5 of 8 characters');
    const cleared = await errorOf('#reject', 'hunter2');
    expect(cleared).toContain('still empty after fill and after a retry with real key presses');
    expect(cleared).not.toContain('hunter2');
    await expect(page.batch([{ kind: 'type', selector: '#ok', text: 'fine' }])).resolves.toEqual({
      results: [{ ok: true }],
    });
  });

  it('scrolls the element under the wheel coordinates', async () => {
    await page.goto(`${site.origin}/input`);
    await page.mouseWheel(0, 500, { x: 100, y: 100 });
    expect(await page.evaluate('() => document.getElementById("scroller").scrollTop')).toBeGreaterThan(0);
  });

  it('holds a key across a mouse drag until it is released', async () => {
    await page.goto(`${site.origin}/input`);
    await page.keyDown('Shift');
    await page.mouseMove(320, 100);
    await page.mouseDown();
    await page.mouseMove(500, 100, { steps: 4 });
    await page.mouseUp();
    await page.keyUp('Shift');
    const events = (await page.evaluate('() => window.events')) as string[];
    expect(events[0]).toBe('keydown:Shift');
    expect(events).toContain('pointerdown:320:true');
    expect(events).toContain('pointerup:500:true');
    expect(events.at(-1)).toBe('keyup:Shift');
  });

  it('returns successful batch results for wheel, mouse buttons and keys', async () => {
    await page.goto(`${site.origin}/input`);
    const batch = await page.batch([
      { kind: 'mouseMove', x: 350, y: 50 },
      { kind: 'mouseDown' },
      { kind: 'mouseUp' },
      { kind: 'mouseWheel', deltaX: 0, deltaY: -500, x: 100, y: 100 },
      { kind: 'keyDown', key: 'a' },
      { kind: 'keyUp', key: 'a' },
    ]);
    expect(batch.results.every((result) => result.ok)).toBe(true);
  });

  it('waits for selector states and URL matchers, and explains a URL string that cannot match', async () => {
    await page.goto(`${site.origin}/next`);
    await page.waitFor({ selector: '#missing', state: 'detached', timeoutMs: 1000 });
    await page.waitFor({ selector: '#back', state: 'attached', timeoutMs: 1000 });
    await page.waitFor({ url: /\/next$/, timeoutMs: 1000 });
    await page.waitFor({ url: (url) => url.pathname === '/next', timeoutMs: 1000 });
    await page.waitFor({ url: '**/next', timeoutMs: 1000 });
    await expect(page.waitFor({ url: 'next', timeoutMs: 1000 })).rejects.toThrow("use '**/next'");
  });

  it('names the requests still in flight when a load state times out, without query strings', async () => {
    await page.goto(`${site.origin}/polling`);
    const error: unknown = await page
      .waitFor({ loadState: 'networkidle', timeoutMs: 1500 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LoadStateTimeoutError);
    const { pendingRequests, message } = error as LoadStateTimeoutError;
    expect(pendingRequests.some((request) => request.url.includes('/poll'))).toBe(true);
    expect(message).toContain(`${site.origin}/poll?…`);
    expect(message).not.toContain('secret-token');
  });

  it('reports an uncommitted reload timeout and stops it', async () => {
    site.page('/reload-once', html('<p>first</p>'));
    await page.goto(`${site.origin}/reload-once`);
    site.route('/reload-once', () => undefined);
    const error: unknown = await page.reload({ timeoutMs: 1000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NavigationTimeoutError);
    expect(error).toMatchObject({ action: 'reload', committed: false, stopped: true });
    expect(await page.evaluate('() => document.querySelector("p").textContent')).toBe('first');
  });

  it('releases the mouse when pressAndHold is aborted', async () => {
    await page.goto(`${site.origin}/input`);
    const controller = new AbortController();
    const reason = new Error('stop holding');
    const pending = page.pressAndHold(400, 100, { holdMs: 10_000, signal: controller.signal });
    setTimeout(() => {
      controller.abort(reason);
    }, 300);
    const started = Date.now();
    await expect(pending).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(2000);
    const events = (await page.evaluate('() => window.events')) as string[];
    expect(events.filter((event) => event.startsWith('pointerdown'))).toHaveLength(1);
    expect(events.filter((event) => event.startsWith('pointerup'))).toHaveLength(1);
    await expect(page.pressAndHold(1, 1, { holdMs: 30_001 })).rejects.toThrow('holdMs exceeds maximum of 30000ms');
  });

  it('returns evaluate results and receipts from batch steps', async () => {
    await page.goto(`${site.origin}/popups`);
    const { results } = await page.batch([
      { kind: 'evaluate', fn: '() => 40 + 2' },
      { kind: 'click', selector: '#open' },
      { kind: 'batch', actions: [{ kind: 'evaluate', fn: '() => "nested"' }] },
    ]);
    expect(results[0]).toEqual({ ok: true, result: 42 });
    const popup = results[1];
    if (!popup.ok) throw new Error(popup.error);
    expect(popup.receipt?.popups?.[0]?.url).toBe(`${site.origin}/next`);
    await browser.close(popup.receipt?.popups?.[0]?.targetId ?? '');
    expect(results[2]).toEqual({ ok: true, result: { results: [{ ok: true, result: 'nested' }] } });
  });
});

async function centerOfFrameButton(page: CrawlPage): Promise<[number, number]> {
  const box = (await page.evaluate(
    '() => { const r = document.getElementById("frame").getBoundingClientRect(); return [r.left, r.top]; }',
  )) as [number, number];
  return [box[0] + 40, box[1] + 15];
}
