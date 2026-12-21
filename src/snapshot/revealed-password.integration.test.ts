import { existsSync } from 'node:fs';

import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { typeViaPlaywright } from '../actions/interaction.js';
import { startTestSite } from '../actions/real-browser.test-support.js';
import { CrawlPage } from '../browser.js';
import type * as Connection from '../connection.js';

import { snapshotAi } from './ai-snapshot.js';
import { snapshotAria, snapshotRole } from './aria-snapshot.js';
import { withMainFrameTopology } from './observation-session.js';
import { SnapshotFormChangedError } from './sensitivity-guard.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

const SECRET = 'hunter2-secret';
const SHOW = "<button onclick=\"document.querySelector('input').type = 'text'\">Show</button>";
const PASSWORD = `<input aria-label="Password" type="password" value="${SECRET}">`;
const dropMarkAndShow = (field: Locator) =>
  field.evaluate((input) => {
    input.removeAttribute('data-bc-password');
    input.setAttribute('type', 'text');
  });

describe.skipIf(executablePath === undefined)('a revealed password field (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
  });
  beforeEach(async () => {
    page = await browser.newPage();
    mocks.page.mockResolvedValue(page);
  });
  afterEach(async () => {
    await page.close();
  });
  afterAll(async () => {
    await browser.close();
  });

  it.each(['text', 'password'])('allows %s entry during unrelated shadow root changes', async (type) => {
    await page.setContent('<input type="' + type + '">');
    await page.locator('input').evaluate((input) => {
      const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (!value?.get) throw new Error('Missing input getter');
      const read = value.get.bind(input) as () => string;
      let host = document.body.appendChild(document.createElement('div'));
      host.attachShadow({ mode: 'open' });
      Object.defineProperty(input, 'value', {
        configurable: true,
        get() {
          host.remove();
          host = document.body.appendChild(document.createElement('div'));
          host.attachShadow({ mode: 'open' });
          return read();
        },
        set: value.set?.bind(input),
      });
    });
    await typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET });
    expect(await page.locator('input').inputValue()).toBe(SECRET);
    if (type === 'password') expect(await page.locator('input').getAttribute('data-bc-password')).toBe('');
  });

  it('classifies fields before the page supplies fill verification data', async () => {
    await page.setContent('<input autocomplete="one-time-code" aria-label="Code">');
    const field = page.locator('input');
    await field.evaluate((el) => {
      Object.defineProperty(el, 'getAttribute', { value: () => null });
    });
    await typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET });
    expect(await field.inputValue()).toBe(SECRET);
    expect(await field.getAttribute('data-bc-password')).toBe('');
  });

  it.each(['password', 'one-time-code'])(
    'masks %s copies in names, descriptions, refs and enrichment',
    async (kind) => {
      const type = kind === 'password' ? 'type="password"' : 'autocomplete="one-time-code"';
      await page.setContent(
        '<input ' +
          type +
          ' value="' +
          SECRET +
          '" id="' +
          SECRET +
          '" aria-label="' +
          SECRET +
          '" aria-description="' +
          SECRET +
          '">' +
          '<button data-key="' +
          SECRET +
          '">Continue</button>',
      );
      for (const result of [
        await snapshotAi({ cdpUrl: 'test', options: { locators: true } }),
        await snapshotRole({ cdpUrl: 'test' }),
        await snapshotAria({ cdpUrl: 'test' }),
      ]) {
        expect(JSON.stringify(result)).not.toContain(SECRET);
        expect(JSON.stringify(result)).toContain('Continue');
      }
    },
  );

  it.each(['Q', '83', '492'])('masks short field metadata for %s without changing other labels', async (value) => {
    await page.setContent(
      `<input autocomplete="cc-csc" value="${value}" aria-label="Code ${value}" aria-description="Entry ${value}"><button>Next</button>`,
    );
    for (const result of [
      await snapshotAi({ cdpUrl: 'test', options: { locators: true } }),
      await snapshotRole({ cdpUrl: 'test' }),
      await snapshotAria({ cdpUrl: 'test' }),
    ]) {
      const output = JSON.stringify(result);
      expect(output).not.toContain('Code ' + value);
      expect(output).not.toContain('Entry ' + value);
      expect(output).toContain('Next');
    }
  });

  it.each(['ai', 'aria refs', 'role', 'aria tree'])('masks split and spaced labels in %s snapshots', async (format) => {
    const capture = () => {
      const opts = { cdpUrl: 'test' };
      if (format === 'aria tree') return snapshotAria(opts);
      if (format === 'role') return snapshotRole(opts);
      if (format === 'aria refs') return snapshotRole({ ...opts, refsMode: 'aria' });
      return snapshotAi({ ...opts, options: { locators: true } });
    };
    const labels =
      '<button aria-label="Verify 8643 2917" aria-description="Copy 8643 2917">Verify</button>' +
      '<input aria-label="Note" placeholder="Copy 8643 2917">' +
      '<p><span>8643</span><strong>2917</strong></p>' +
      '<p>Order 18643 29170</p><button>Next</button>';
    await page.setContent(labels);
    const plain = JSON.stringify(await capture());
    expect(plain).toContain('Verify 8643 2917');
    await page.setContent('<input autocomplete="one-time-code" value="86432917">' + labels);
    const result = JSON.stringify(await capture());
    expect(result).toContain('Order 18643 29170');
    expect(result).toContain('Next');
    expect(result.replaceAll('18643 29170', '')).not.toMatch(/8643|2917/);
  });

  it('keeps ordinary field values separate from their labels', async () => {
    await page.setContent(
      '<input autocomplete="one-time-code" value="1234">' +
        '<input aria-label="Room 12" value="34">' +
        '<textarea aria-label="Address" placeholder="Street">12 34 Main</textarea>',
    );
    for (const result of [
      await snapshotAi({ cdpUrl: 'test' }),
      await snapshotRole({ cdpUrl: 'test', refsMode: 'aria' }),
    ]) {
      expect(result.snapshot).toContain('Room 12');
      expect(result.snapshot).toMatch(/: "?34"?/);
      expect(result.snapshot).toContain('12 34 Main');
      expect(result.snapshot).not.toContain('1234');
    }
  });

  it('uses only the origin for snapshot metadata', async () => {
    await page.route('http://93.184.216.34/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Ready</p>' }),
    );
    await page.goto('http://93.184.216.34/report/section?view=summary#top');
    for (const result of [
      await snapshotAi({ cdpUrl: 'test' }),
      await snapshotRole({ cdpUrl: 'test' }),
      await snapshotAria({ cdpUrl: 'test' }),
    ]) {
      expect(result.contentMeta?.sourceUrl).toBe('http://93.184.216.34/');
    }
  });

  it('keeps roles and refs intact for short values and masks attributes before truncation', async () => {
    const value = 'abcdef'.repeat(25);
    await page.setContent(
      '<input type="password" value="t"><input type="password" value="' +
        value +
        '"><button data-label="' +
        value +
        '">Go</button>',
    );
    for (const result of [await snapshotAi({ cdpUrl: 'test' }), await snapshotRole({ cdpUrl: 'test' })]) {
      expect(result.snapshot).not.toContain(value.slice(0, 80));
      expect(Object.values(result.refs)).toContainEqual(expect.objectContaining({ role: 'button', name: 'Go' }));
    }
  });

  it('rechecks previously empty fields in nested documents before returning metadata', async () => {
    await page.setContent('<button>Next</button><iframe srcdoc="<input type=password>"></iframe>');
    const capture = () => snapshotAi({ cdpUrl: 'test' });
    await capture();
    await capture();
    const field = page.frameLocator('iframe').locator('input');
    await field.fill(SECRET);
    await page.locator('button').evaluate((button, text) => {
      button.setAttribute('data-label', text);
    }, SECRET);
    const result = await capture();
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.snapshot).toContain('Next');
  });

  it('keeps surrounding text and structured labels readable for one-digit code fields', async () => {
    const heading = 'Enter the code we sent to --1234';
    const button = 'Resend code in 10s';
    const total = 'Order #4512 total $19.99';
    const digits = ['1', '2', '4', '5', '9', '0'];
    await page.setContent(
      '<h1>' +
        heading +
        '</h1>' +
        digits
          .map(
            (digit, i) =>
              '<input aria-label="Digit ' + String(i + 1) + '" autocomplete="one-time-code" value="' + digit + '">',
          )
          .join('') +
        '<button>' +
        button +
        '</button><p>' +
        total +
        '</p>',
    );
    for (const result of [await snapshotAi({ cdpUrl: 'test' }), await snapshotRole({ cdpUrl: 'test' })]) {
      for (const text of [heading, button, total]) expect(result.snapshot).toContain(text);
      const fields = Object.values(result.refs).filter((info) => info.role === 'textbox');
      expect(fields.map((field) => field.name)).toEqual(
        digits.map((d, i) => (d === String(i + 1) ? '[redacted]' : 'Digit ' + String(i + 1))),
      );
      const lines = result.snapshot.split('\n').filter((line) => line.includes('textbox '));
      expect(lines).toHaveLength(6);
      for (const line of lines) expect(line).toContain('[redacted]');
    }
    const { nodes } = await snapshotAria({ cdpUrl: 'test' });
    expect(nodes.filter((node) => node.role === 'textbox').map((node) => node.value)).toEqual(
      digits.map(() => '[redacted]'),
    );
    for (const text of [heading, button, total]) expect(nodes.some((node) => node.name === text)).toBe(true);
  });

  it.each(['open', 'closed', 'iframe'] as const)(
    'protects keyboard input in a focused %s root',
    async (kind) => {
      await page.setContent('<div></div><iframe></iframe>');
      await page.evaluate((mode) => {
        const frame = document.querySelector('iframe');
        const host = document.querySelector('div');
        if (!host || !frame?.contentDocument) throw new Error('Missing fixture root');
        const root = mode === 'iframe' ? frame.contentDocument.body : host.attachShadow({ mode });
        const field = root.appendChild(document.createElement('input'));
        field.type = 'password';
        field.oninput = () => {
          field.type = 'text';
          field.removeAttribute('data-bc-password');
          document.title = 'entered';
        };
        field.focus();
      }, kind);
      const target = new CrawlPage('test', 'target');
      await target.insertText(SECRET);
      expect(await page.title()).toBe('entered');
      for (const capture of Object.values(captures)) expect(await capture()).not.toContain(SECRET);
    },
    15000,
  );

  it('refreshes a missing context before dispatching a key once', async () => {
    await page.setContent(
      '<input><input autocomplete="one-time-code" oninput="this.removeAttribute(\'autocomplete\')">',
    );
    const target = new CrawlPage('test', 'target');
    await page.locator('input').first().focus();
    await target.press('a');
    await withMainFrameTopology(page, 1000, (_session, cache) => {
      expect.assert(cache?.focus);
      cache.focus.contextId = 2_000_000_000;
      return Promise.resolve();
    });
    const token = page.locator('input').last();
    await token.focus();
    await target.press('Q');
    expect(await token.inputValue()).toBe('Q');
    expect(await captures.ai()).not.toContain('Q');
  });

  it('stops without input when a fresh context also disappears', async () => {
    const context = page.context();
    const connect = context.newCDPSession.bind(context);
    let attempts = 0;
    vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
      const session = await connect(target);
      const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
      session.send = (async (method: string, params?: object) => {
        if (method === 'Runtime.callFunctionOn') {
          attempts++;
          throw new Error('Cannot find context with specified id');
        }
        return await send(method, params);
      }) as typeof session.send;
      return session;
    });
    await page.setContent('<input>');
    await page.locator('input').focus();
    await expect(new CrawlPage('test', 'target').insertText(SECRET)).rejects.toThrow('Cannot find context');
    expect(attempts).toBe(2);
    expect(await page.locator('input').inputValue()).toBe('');
  });

  it('reuses only the focused cross-site renderer and follows focus changes', async () => {
    const site = await startTestSite();
    try {
      const firstUrl = site.crossOrigin + '/first';
      const lastUrl = site.crossOrigin + '/last';
      site.page('/host', `<iframe src="${firstUrl}"></iframe><iframe src="${lastUrl}"></iframe>`);
      site.page('/first', '<input autocomplete="one-time-code" oninput="this.removeAttribute(\'autocomplete\')">');
      site.page('/last', '<input>');
      await page.goto(site.origin + '/host');
      const target = new CrawlPage('test', 'target', { allowedHostnames: ['127.0.0.1', 'localhost'] });
      const firstFrame = page.frame({ url: firstUrl });
      const lastFrame = page.frame({ url: lastUrl });
      expect.assert(firstFrame && lastFrame);
      const first = firstFrame.locator('input');
      const last = lastFrame.locator('input');
      await last.focus();
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      await target.press('a');
      expect(attach.mock.calls.some(([owner]) => owner === lastFrame)).toBe(true);
      attach.mockClear();
      await target.press('b');
      await page.evaluate(() => {
        const unrelated = document.body.appendChild(document.createElement('iframe'));
        unrelated.remove();
      });
      await target.press('c');
      const children = attach.mock.calls.filter(([owner]) => owner !== page);
      expect(children).toHaveLength(1);
      expect(children[0][0]).toBe(lastFrame);
      expect(await last.inputValue()).toBe('abc');
      await first.focus();
      await target.insertText(SECRET);
      expect(await first.inputValue()).toBe(SECRET);
      const { snapshot: output } = await target.snapshot();
      expect(output).toContain('abc');
      expect(output).toContain('[redacted]');
      expect(output).not.toContain(SECRET);
    } finally {
      await site.close();
    }
  }, 15000);

  it('rechecks the new field once when the focused cross-site frame reloads during lookup', async () => {
    const site = await startTestSite();
    try {
      const url = site.crossOrigin + '/entry';
      site.page('/host', `<iframe src="${url}"></iframe>`);
      site.page('/entry', '<input>');
      await page.goto(site.origin + '/host');
      const target = new CrawlPage('test', 'target', { allowedHostnames: ['127.0.0.1', 'localhost'] });
      const frame = page.frame({ url });
      expect.assert(frame);
      const field = frame.locator('input');
      await field.focus();
      await target.press('a');
      await target.press('b');
      const session = await withMainFrameTopology(page, 1000, async (_main, cache) => {
        expect.assert(cache?.focus?.child?.session);
        return await cache.focus.child.session;
      });
      const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
      session.send = (async (method: string, params?: object) => {
        const result = await send(method, params);
        if (method === 'Page.getFrameTree') {
          site.page('/entry', '<input autocomplete="one-time-code" oninput="this.removeAttribute(\'autocomplete\')">');
          await frame.goto(url);
          await field.focus();
        }
        return result;
      }) as typeof session.send;
      await target.press('Q');
      expect(await field.inputValue()).toBe('Q');
      const { snapshot } = await target.snapshot();
      expect(snapshot).toContain('[redacted]');
      expect(snapshot).not.toContain('Q');
    } finally {
      await site.close();
    }
  }, 15000);

  it('keeps keyboard input on the focused field during unrelated DOM changes', async () => {
    await page.setContent('<input><ul></ul>');
    const target = new CrawlPage('test', 'target');
    await page.locator('input').focus();
    await page.evaluate(() => {
      const list = document.querySelector('ul');
      if (!list) throw new Error('Missing list');
      setInterval(() => {
        list.firstChild?.remove();
        list.appendChild(document.createElement('li')).attachShadow({ mode: 'open' });
      }, 5);
    });
    for (let i = 0; i < 15; i++) {
      await target.press('a');
      await target.insertText('b');
      await target.keyDown('c');
      await target.keyUp('c');
    }
    expect(await page.locator('input').inputValue()).toBe('abc'.repeat(15));
  }, 15000);

  it.each(['insertText', 'press', 'keyDown', 'batch', 'nested batch'] as const)(
    'remembers focused fields before %s without an earlier snapshot',
    async (action) => {
      const target = new CrawlPage('test', 'target');
      const text = action === 'press' || action === 'keyDown' ? 'Q' : SECRET;
      const kind = action === 'insertText' ? 'type="password"' : 'autocomplete="one-time-code"';
      await page.setContent(
        `<input ${kind} aria-label="Token" oninput="this.type='text'; this.removeAttribute('autocomplete'); this.removeAttribute('data-bc-password')"><button>Next</button>`,
      );
      await page.locator('input').focus();
      if (action === 'insertText') await target.insertText(text);
      else if (action === 'press') await target.press(text);
      else if (action === 'keyDown') {
        await target.keyDown(text);
        await target.keyUp(text);
      } else {
        const entry = { kind: 'insertText', text } as const;
        const result = await target.batch([action === 'batch' ? entry : { kind: 'batch', actions: [entry] }]);
        expect(result.results[0].ok).toBe(true);
      }
      expect(await page.locator('input').inputValue()).toBe(text);
      for (const capture of Object.values(captures)) {
        const output = await capture();
        expect(output).not.toContain(text);
        expect(output).toContain('[redacted]');
        expect(output).toContain('Next');
      }
    },
    15000,
  );

  it.each([false, true])('masks short codes inside field IDs with locators=%s', async (locators) => {
    const digits = '784629';
    await page.setContent(
      '<input autocomplete="cc-csc" id="cvv-492" value="492" aria-label="Card code">' +
        Array.from(digits)
          .map((digit) => `<input autocomplete="one-time-code" value="${digit}" id="digit-${digit}">`)
          .join('') +
        '<button id="order-492">Next</button>',
    );
    for (const result of [
      await snapshotAi({ cdpUrl: 'test', options: { locators } }),
      await snapshotRole({ cdpUrl: 'test' }),
      await snapshotAria({ cdpUrl: 'test' }),
    ]) {
      const output = JSON.stringify(result);
      expect(output).not.toContain('cvv-492');
      expect(output).not.toMatch(/digit-[0-9]/);
      expect(output).not.toContain(digits);
      expect(output).toContain('Next');
    }
    const field = page.locator('input').first();
    await field.evaluate((node) => {
      node.removeAttribute('autocomplete');
      node.removeAttribute('data-bc-password');
    });
    const next = await snapshotAi({ cdpUrl: 'test', options: { locators } });
    expect(JSON.stringify(next)).not.toContain('cvv-492');
    expect(JSON.stringify(next)).toContain('order-492');
  });

  it('keeps an OTP entered before the first snapshot masked', async () => {
    await page.setContent(
      `<input autocomplete="one-time-code" oninput="this.removeAttribute('autocomplete'); this.removeAttribute('data-bc-password')">`,
    );
    await typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET });
    expect(await page.locator('input').inputValue()).toBe(SECRET);
    for (const capture of Object.values(captures)) expect(await capture()).not.toContain(SECRET);
  });

  it.each(['input', 'textarea'])('remembers a sensitive %s after autocomplete and marker removal', async (tag) => {
    await page.setContent(`<${tag} autocomplete="section-a one-time-code"></${tag}><button>Continue</button>`);
    const field = page.locator(tag);
    await snapshotAi({ cdpUrl: 'test' });
    await field.fill(SECRET);
    await field.evaluate((el) => {
      el.removeAttribute('autocomplete');
      el.removeAttribute('data-bc-password');
    });
    for (const capture of Object.values(captures)) {
      const result = await capture();
      expect(result).not.toContain(SECRET);
      expect(result).toContain('Continue');
    }
  });

  it.each(
    [
      ['7', '', '3', '', '79'],
      ['7', '3', '7', '9'],
      ['7', '3', '7', '9', '3', '1'],
      ['1234', '4321', '1234', '7890'],
    ].map((parts) => ({ parts })),
  )('masks segmented codes in ordinary metadata for $parts', async ({ parts }) => {
    const code = parts.join('');
    await page.setContent(
      parts.map((value) => `<input autocomplete="one-time-code" value="${value}">`).join('') +
        `<button aria-label="Verify ${code}" data-key="key-${code}" id="id-${code}">Continue</button>`,
    );
    for (const result of [
      await snapshotAi({ cdpUrl: 'test', options: { locators: true } }),
      await snapshotRole({ cdpUrl: 'test' }),
      await snapshotAria({ cdpUrl: 'test' }),
    ]) {
      expect(JSON.stringify(result)).not.toContain(code);
      expect(JSON.stringify(result)).toContain('[redacted]');
    }
  });

  const captures = {
    ai: async () => (await snapshotAi({ cdpUrl: 'test' })).snapshot,
    'aria refs': async () => (await snapshotRole({ cdpUrl: 'test', refsMode: 'aria' })).snapshot,
    role: async () => (await snapshotRole({ cdpUrl: 'test' })).snapshot,
    'aria tree': async () => JSON.stringify((await snapshotAria({ cdpUrl: 'test' })).nodes),
  };

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'stays masked in a %s snapshot after the page shows the password',
    async (mode) => {
      await page.setContent(
        `<input aria-label="Password" type="password" value="${SECRET}">` +
          `<input aria-label="City" value="Lisbon-visible">${SHOW}`,
      );
      expect(await captures[mode]()).not.toContain(SECRET);

      await page.getByRole('button', { name: 'Show' }).click();
      expect(await page.locator('input').first().getAttribute('type')).toBe('text');
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
      expect(revealed).toContain('Lisbon-visible');
      expect(revealed).not.toContain('data-bc-password');
    },
  );

  it.each(['ai', 'aria refs'] as const)(
    'stays masked in a %s snapshot when it was empty at the last snapshot and someone else filled it',
    async (mode) => {
      await page.setContent(`<input aria-label="Password" type="password">${SHOW}`);
      expect(await captures[mode]()).toContain('Password');

      await page.locator('input').pressSequentially(SECRET);
      await page.getByRole('button', { name: 'Show' }).click();
      expect(await page.locator('input').getAttribute('type')).toBe('text');
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    },
  );

  const hiddenPasswords = (['ai', 'aria refs'] as const).flatMap((mode) =>
    (['before', 'after'] as const).map((timing) => ({ mode, timing })),
  );

  it.each(hiddenPasswords)(
    'keeps a hidden child password inserted $timing the first snapshot masked when revealed as text in $mode',
    async ({ mode, timing }) => {
      await page.setContent('<input aria-label="City" value="Lisbon-visible"><iframe></iframe>');
      const frame = page.frames()[1];
      await frame.setContent('<section hidden></section>');
      if (timing === 'after') expect(await captures[mode]()).toContain('Lisbon-visible');
      await frame.locator('section').evaluate((panel, html) => {
        panel.insertAdjacentHTML('beforeend', html);
      }, PASSWORD);
      const initial = await captures[mode]();
      expect(initial).toContain('Lisbon-visible');
      expect(initial).not.toContain('Password');
      await dropMarkAndShow(frame.locator('input'));
      await frame.locator('section').evaluate((panel) => {
        panel.removeAttribute('hidden');
      });
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
      expect(revealed).toContain('Lisbon-visible');
    },
  );

  it('stays masked when it was empty in a frame beside a page field that prints its value', async () => {
    await page.setContent('<input aria-label="City" value="Lisbon-visible"><iframe></iframe>');
    const frame = page.frames()[1];
    await frame.setContent(`<input aria-label="Password" type="password">${SHOW}`);
    expect(await captures.ai()).toContain('Lisbon-visible');

    await frame.locator('input').pressSequentially(SECRET);
    await frame.getByRole('button', { name: 'Show' }).click();
    expect(await frame.locator('input').getAttribute('type')).toBe('text');
    const revealed = await captures.ai();
    expect(revealed).not.toContain(SECRET);
    expect(revealed).toContain('[redacted]');
    expect(revealed).toContain('Lisbon-visible');
  });

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'stays masked in a %s snapshot after the page removes the mark and shows the password',
    async (mode) => {
      await page.setContent(`${PASSWORD}<input aria-label="City" value="Lisbon-visible">`);
      expect(await captures[mode]()).not.toContain(SECRET);
      const field = page.locator('input').first();
      expect(await field.getAttribute('data-bc-password')).toBe('');

      await dropMarkAndShow(field);
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
      expect(revealed).toContain('Lisbon-visible');
    },
  );

  it.each(['ai', 'aria refs', 'role'] as const)(
    'stays masked in a %s snapshot when it was empty at the last snapshot and the page removed the mark since',
    async (mode) => {
      await page.setContent('<input aria-label="Password" type="password">');
      expect(await captures[mode]()).toContain('Password');

      await page.locator('input').pressSequentially(SECRET);
      await dropMarkAndShow(page.locator('input'));
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    },
  );

  it.each(['ai', 'aria refs'] as const)(
    'stays masked in a %s snapshot after a frame removes the mark and shows the password',
    async (mode) => {
      await page.setContent('<input aria-label="City" value="Lisbon-visible"><iframe></iframe>');
      const frame = page.frames()[1];
      await frame.setContent(PASSWORD);
      expect(await captures[mode]()).not.toContain(SECRET);

      await dropMarkAndShow(frame.locator('input'));
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
      expect(revealed).toContain('Lisbon-visible');
    },
  );

  it.each(['ai', 'role'] as const)(
    'stays masked in a %s snapshot when the mark is removed in a document loaded after the first snapshot',
    async (mode) => {
      await page.setContent('<input aria-label="Password" type="password" value="earlier-secret">');
      expect(await captures[mode]()).not.toContain('earlier-secret');

      await page.reload();
      await page.setContent(PASSWORD);
      expect(await captures[mode]()).not.toContain(SECRET);
      await dropMarkAndShow(page.locator('input'));
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    },
  );

  it.each([false, true])('stops entry when the page strips the first password marker (slowly=%s)', async (slowly) => {
    await page.setContent('<input aria-label="Password" type="password">');
    const field = page.locator('input');
    await field.evaluate((input) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        input.removeAttribute('data-bc-password');
        input.setAttribute('type', 'text');
      });
      observer.observe(input, { attributes: true, attributeFilter: ['data-bc-password'] });
    });
    await expect(typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET, slowly })).rejects.toThrow(
      /form|sensitivity/i,
    );
    expect(await field.getAttribute('type')).toBe('text');
    expect(await field.inputValue()).toBe('');
    expect(await captures.ai()).not.toContain(SECRET);
  });

  it('masks a remembered password when the page immediately removes every restored marker', async () => {
    await page.setContent(PASSWORD);
    expect(await captures.ai()).not.toContain(SECRET);
    await page.locator('input').evaluate((field) => {
      field.removeAttribute('data-bc-password');
      field.setAttribute('type', 'text');
      new MutationObserver(() => {
        if (field.hasAttribute('data-bc-password')) {
          field.removeAttribute('data-bc-password');
          field.setAttribute('data-restored', 'yes');
        }
      }).observe(field, { attributes: true, attributeFilter: ['data-bc-password'] });
    });
    const revealed = await captures.ai().catch((error: unknown) => {
      if (!(error instanceof SnapshotFormChangedError)) throw error;
      return error;
    });
    if (typeof revealed === 'string') {
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    }
    expect(await page.locator('input').getAttribute('data-restored')).toBe('yes');
  });

  it('keeps all 33 active password frames masked when each removes its marker', async () => {
    await page.setContent(("<iframe srcdoc='" + PASSWORD + "'></iframe>").repeat(33));
    const frames = page.frames().slice(1);
    expect(frames).toHaveLength(33);
    expect(await captures.ai()).not.toContain(SECRET);
    await Promise.all(
      frames.map(async (frame) => {
        const field = frame.locator('input');
        expect(await field.getAttribute('data-bc-password')).toBe('');
        await dropMarkAndShow(field);
      }),
    );
    const revealed = await captures.ai();
    expect(revealed).not.toContain(SECRET);
    expect(revealed.match(/\[redacted\]/g)).toHaveLength(33);
  }, 30_000);

  const closedPasswordField = (dropsMark: boolean) =>
    page.locator('#host').evaluate(
      (host, { secret, dropsMark }) => {
        const field = document.createElement('input');
        field.type = 'password';
        field.value = secret;
        field.setAttribute('aria-label', 'Password');
        host.attachShadow({ mode: 'closed' }).append(field);
        document.addEventListener('show-password', () => {
          if (dropsMark) field.removeAttribute('data-bc-password');
          field.type = 'text';
        });
      },
      { secret: SECRET, dropsMark },
    );
  const showPassword = () => page.evaluate(() => document.dispatchEvent(new Event('show-password')));

  it.each([
    { mode: 'role', change: 'shows the password', dropsMark: false },
    { mode: 'aria tree', change: 'shows the password', dropsMark: false },
    { mode: 'role', change: 'removes the mark and shows the password', dropsMark: true },
    { mode: 'aria tree', change: 'removes the mark and shows the password', dropsMark: true },
  ] as const)('stays masked in a $mode snapshot after a closed shadow root $change', async ({ mode, dropsMark }) => {
    await page.setContent('<input aria-label="City" value="Lisbon-visible"><div id="host"></div>');
    await closedPasswordField(dropsMark);
    const masked = await captures[mode]();
    expect(masked).not.toContain(SECRET);
    expect(masked).toContain('Password');

    await showPassword();
    const revealed = await captures[mode]();
    expect(revealed).not.toContain(SECRET);
    expect(revealed).toContain('[redacted]');
    expect(revealed).toContain('Lisbon-visible');
  });

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'stays masked in a %s snapshot after a page that keeps every set made in it empties them and removes the mark',
    async (mode) => {
      await page.setContent(
        '<script>const made = []; const NativeSet = Set;' +
          'globalThis.Set = class extends NativeSet { constructor(values) { super(values); made.push(this); } };' +
          "document.addEventListener('show-password', () => { for (const set of made) set.clear(); });</script>" +
          PASSWORD,
      );
      expect(await captures[mode]()).not.toContain(SECRET);

      await showPassword();
      await dropMarkAndShow(page.locator('input'));
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    },
  );

  it.each(['type', 'type slowly'] as const)(
    'stays masked when browserclaw entered it with %s in a document loaded after a snapshot and the page removed the mark since',
    async (entry) => {
      await page.setContent(PASSWORD);
      expect(await captures.role()).not.toContain(SECRET);

      await page.reload();
      await page.setContent('<input aria-label="Password" type="password">');
      await typeViaPlaywright({
        cdpUrl: 'test',
        selector: 'input',
        text: 'typed-secret',
        slowly: entry === 'type slowly',
      });
      await dropMarkAndShow(page.locator('input'));
      expect(await page.locator('input').inputValue()).toBe('typed-secret');
      for (const mode of ['ai', 'role'] as const) {
        const revealed = await captures[mode]();
        expect(revealed).not.toContain('typed-secret');
        expect(revealed).toContain('[redacted]');
      }
    },
    30_000,
  );

  const strippingField = (strips: string) =>
    `<script>
      customElements.define('stripping-field', class extends HTMLInputElement {
        static observedAttributes = ['data-bc-password'];
        attributeChangedCallback(name, previous, value) {
          if (value !== null && ${strips}) this.removeAttribute(name);
        }
      }, { extends: 'input' });
    </script><input is="stripping-field" aria-label="Password" type="password" value="${SECRET}">`;
  const captured = (mode: keyof typeof captures) => captures[mode]().catch((error: unknown) => String(error));
  const expectNotShown = (outcome: string) => {
    expect(outcome).not.toContain(SECRET);
    expect(outcome).toMatch(/\[redacted\]|Take a fresh snapshot/);
  };

  it.each(['aria refs', 'role', 'aria tree'] as const)(
    'is not shown in a %s snapshot when the page removes the mark again as soon as it is put back',
    async (mode) => {
      await page.setContent(PASSWORD);
      expect(await captures[mode]()).not.toContain(SECRET);

      await page.locator('input').evaluate((input) => {
        input.removeAttribute('data-bc-password');
        input.setAttribute('type', 'text');
        new MutationObserver(() => {
          input.removeAttribute('data-bc-password');
        }).observe(input, { attributes: true, attributeFilter: ['data-bc-password'] });
      });
      expectNotShown(await captured(mode));
      expectNotShown(await captured(mode));
    },
  );

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'is not shown in a %s snapshot when the field itself drops the mark the moment it is put back',
    async (mode) => {
      await page.setContent(strippingField("this.type === 'text'") + '<button>Copy ' + SECRET + '</button>');
      expect(await captures[mode]()).not.toContain(SECRET);
      expect(await page.locator('input').getAttribute('data-bc-password')).toBe('');

      await dropMarkAndShow(page.locator('input'));
      expectNotShown(await captured(mode));
      expectNotShown(await captured(mode));
    },
  );

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'is not shown in a %s snapshot when the field itself drops every mark the moment it is set',
    async (mode) => {
      await page.setContent(strippingField('true'));
      expect(await captured(mode)).not.toContain(SECRET);
      expect(await page.locator('input').getAttribute('data-bc-password')).toBeNull();

      await dropMarkAndShow(page.locator('input'));
      expectNotShown(await captured(mode));
      expectNotShown(await captured(mode));
    },
  );

  const removesUnknownAttributes = (password: string) =>
    `<input aria-label="City" value="Lisbon-visible">${password}<script>
      new MutationObserver((records) => {
        for (const { target, attributeName } of records)
          if (attributeName.startsWith('data-')) target.removeAttribute(attributeName);
      }).observe(document.body, { attributes: true, subtree: true });
    </script>`;

  it.each(Object.keys(captures) as (keyof typeof captures)[])(
    'masks only the password in a %s snapshot of a page that removes attributes it does not know',
    async (mode) => {
      await page.setContent(removesUnknownAttributes(PASSWORD));
      for (let i = 0; i < 2; i++) {
        const snapshot = await captures[mode]();
        expect(snapshot).not.toContain(SECRET);
        expect(snapshot).toContain('[redacted]');
        expect(snapshot).toContain('Lisbon-visible');
      }
      expect(await page.locator('input').last().getAttribute('data-bc-password')).toBeNull();

      await page
        .locator('input')
        .last()
        .evaluate((input) => {
          input.setAttribute('type', 'text');
        });
      expectNotShown(await captured(mode));
      expectNotShown(await captured(mode));
    },
  );

  it.each([false, true])(
    'enters a password on a page that removes attributes it does not know (slowly=%s)',
    async (slowly) => {
      await page.setContent(removesUnknownAttributes('<input aria-label="Password" type="password">'));
      await typeViaPlaywright({ cdpUrl: 'test', selector: 'input[type=password]', text: SECRET, slowly });
      expect(await page.locator('input[type=password]').inputValue()).toBe(SECRET);
      for (const mode of Object.keys(captures) as (keyof typeof captures)[]) {
        const snapshot = await captures[mode]();
        expect(snapshot).not.toContain(SECRET);
        expect(snapshot).toContain('[redacted]');
        expect(snapshot).toContain('Lisbon-visible');
      }
    },
    30_000,
  );

  it.each([false, true])('watches only the frame of the password it enters (slowly=%s)', async (slowly) => {
    await page.setContent('<input aria-label="Password" type="password"><iframe srcdoc="<p>Offer</p>"></iframe>');
    const attach = vi.spyOn(page.context(), 'newCDPSession');
    await typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET, slowly });
    expect(attach.mock.calls.map(([target]) => target)).not.toContain(page.frames()[1]);
    expect(await page.locator('input').getAttribute('data-bc-password')).toBe('');
  });

  it('stays masked when browserclaw entered it in a child frame before any snapshot and the page removed the mark since', async () => {
    await page.setContent('<h1>Sign in</h1><iframe></iframe><iframe srcdoc="<p>Offer</p>"></iframe>');
    const [, frame, offer] = page.frames();
    await frame.setContent('<input aria-label="Password" type="password">');
    const attach = vi.spyOn(page.context(), 'newCDPSession');
    await typeViaPlaywright({
      cdpUrl: 'test',
      selector: 'iframe >> nth=0 >> internal:control=enter-frame >> input',
      text: SECRET,
    });
    expect(await frame.locator('input').inputValue()).toBe(SECRET);
    expect(attach.mock.calls.map(([target]) => target)).not.toContain(offer);

    await dropMarkAndShow(frame.locator('input'));
    for (const mode of ['ai', 'aria refs'] as const) {
      const revealed = await captures[mode]();
      expect(revealed).not.toContain(SECRET);
      expect(revealed).toContain('[redacted]');
    }
  }, 30_000);

  it('lets the page free a password field it has removed', async () => {
    await page.setContent(PASSWORD);
    await captures.role();
    await page.locator('input').evaluate((input) => {
      (window as unknown as { removed: WeakRef<Element> }).removed = new WeakRef(input);
      input.remove();
    });
    await captures.role();

    const session = await page.context().newCDPSession(page);
    await expect
      .poll(
        async () => {
          await session.send('HeapProfiler.collectGarbage');
          return await page.evaluate(
            () => (window as unknown as { removed: WeakRef<Element> }).removed.deref() === undefined,
          );
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  }, 30_000);

  it.each(['type', 'type slowly'] as const)(
    'stays masked when browserclaw entered it with %s before any snapshot and the page removed the mark since',
    async (entry) => {
      await page.setContent('<input aria-label="Password" type="password">');
      await typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET, slowly: entry === 'type slowly' });

      await dropMarkAndShow(page.locator('input'));
      expect(await page.locator('input').inputValue()).toBe(SECRET);
      for (const mode of ['ai', 'role'] as const) {
        const revealed = await captures[mode]();
        expect(revealed).not.toContain(SECRET);
        expect(revealed).toContain('[redacted]');
      }
    },
    30_000,
  );

  it.each(['type', 'type slowly'] as const)(
    'refuses %s each time a field removes the mark before entry',
    async (entry) => {
      await page.setContent('<input aria-label="Password" type="password">');
      await page.locator('input').evaluate((input) => {
        new MutationObserver(() => {
          input.removeAttribute('data-bc-password');
          input.setAttribute('type', 'text');
        }).observe(input, { attributes: true, attributeFilter: ['data-bc-password'] });
      });
      const enter = () =>
        typeViaPlaywright({ cdpUrl: 'test', selector: 'input', text: SECRET, slowly: entry === 'type slowly' });
      await expect(enter()).rejects.toThrow(/sensitivity/i);
      await expect(enter()).rejects.toThrow(/sensitivity/i);
      expect(await page.locator('input').inputValue()).toBe('');
    },
    30_000,
  );

  it.each(['type', 'type slowly', 'fill'] as const)(
    'stays masked when browserclaw entered it with %s and the page showed it before any snapshot',
    async (entry) => {
      await page.setContent(`<input aria-label="Password" type="password">${SHOW}`);
      const target = new CrawlPage('test', 'target');
      const { refs } = await target.snapshot({ interactive: true, compact: true });
      const ref = (role: string): string => Object.entries(refs).find(([, info]) => info.role === role)?.[0] ?? '';
      if (entry === 'fill') await target.fill([{ ref: ref('textbox'), type: 'text', value: SECRET }]);
      else await target.type(ref('textbox'), SECRET, { slowly: entry === 'type slowly' });

      await target.click(ref('button'));
      expect(await page.locator('input').getAttribute('type')).toBe('text');
      expect(await page.locator('input').inputValue()).toBe(SECRET);
      for (const mode of ['aria', 'role'] as const) {
        const { snapshot } = await target.snapshot({ mode });
        expect(snapshot).not.toContain(SECRET);
        expect(snapshot).toContain('[redacted]');
      }
    },
    30_000,
  );
});
