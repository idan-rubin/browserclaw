import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';
import { takeAiSnapshotText } from '../connection.js';
import { getPageState } from '../page-utils.js';
import { createActionDeadline, resolveRefLocator } from '../ref-resolver.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
}));

import { snapshotAi } from './ai-snapshot.js';
import { snapshotRole, snapshotAria } from './aria-snapshot.js';
import { PASSWORD_FIELD_MARKER_ATTRIBUTE } from './field-descriptor.js';
import { takeRedactedAiSnapshotText } from './sensitive-field-values.js';
import { withPageFieldSensitivity } from './sensitivity-guard.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);

describe.skipIf(executablePath === undefined)('native snapshot capture (real Chromium)', () => {
  let browser: Browser;
  let page: Page;
  const locate = async (ref: string) =>
    (await resolveRefLocator(page, ref, { deadline: createActionDeadline(2000) })).locator;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath });
  });
  beforeEach(async () => {
    page = await browser.newPage();
    mocks.page.mockResolvedValue(page);
  });
  afterAll(async () => {
    await browser.close();
  });
  afterEach(async () => {
    await page.close();
  });

  it('scopes duplicate controls and resolves exact native refs through real DOM markers', async () => {
    await page.setContent(
      '<button>Save</button><section id="scope"><button onclick="this.textContent=\'Clicked\'">Save</button></section>',
    );
    const result = await snapshotRole({ cdpUrl: 'test', selector: '#scope' });
    const entry = Object.entries(result.refs).find(([, info]) => info.name === 'Save');
    expect(entry).toBeDefined();
    expect(Object.values(result.refs).filter((info) => info.name === 'Save')).toHaveLength(1);
    expect(entry?.[1].domMarker).toBe(true);
    await (await locate(entry?.[0] ?? '')).click();
    expect(await page.locator('#scope button').innerText()).toBe('Clicked');
    expect(await page.locator('body > button').innerText()).toBe('Save');
  });

  it('keeps an iframe snapshot bound to its actual Frame and invalidates a replacement', async () => {
    await page.setContent('<iframe id="frame" srcdoc="<button>Inside</button>"></iframe><button>Outside</button>');
    await page.frameLocator('#frame').getByRole('button').waitFor();
    const result = await snapshotRole({ cdpUrl: 'test', frameSelector: '#frame' });
    const entry = Object.entries(result.refs).find(([, info]) => info.name === 'Inside');
    expect(entry).toBeDefined();
    expect(getPageState(page)?.refs?.entry(entry?.[0] ?? '')?.frame).toBe(page.frames()[1]);
    expect(await (await locate(entry?.[0] ?? '')).innerText()).toBe('Inside');
    await page.locator('#frame').evaluate((element) => {
      element.outerHTML = '<iframe id="frame" srcdoc="<button>Replacement</button>"></iframe>';
    });
    await expect(locate(entry?.[0] ?? '')).rejects.toMatchObject({ name: 'StaleRefError', reason: 'frame-detached' });
  });

  it('admits the selected frame and all frames used by a whole-page AI capture', async () => {
    const opts = { cdpUrl: 'test', ssrfPolicy: { requireAllowlistedHostnames: true } };
    await page.route('https://fixture.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<button>Fixture</button>' }),
    );
    await page.setContent(
      '<iframe id="external" src="https://fixture.test/"></iframe><iframe id="inline" srcdoc="<button>Inline</button>"></iframe>',
    );
    await page.frameLocator('#external').getByRole('button').waitFor();
    await expect(snapshotRole({ ...opts, frameSelector: '#external' })).rejects.toMatchObject({
      name: 'InvalidBrowserNavigationUrlError',
    });
    await expect(snapshotAi(opts)).rejects.toMatchObject({ name: 'InvalidBrowserNavigationUrlError' });
    expect((await snapshotRole({ ...opts, frameSelector: '#inline' })).snapshot).toContain('Inline');
  });

  it('requires an explicit frame when a selector enters an iframe', async () => {
    await page.setContent('<iframe id="frame" srcdoc="<section><button>Inside</button></section>"></iframe>');
    const opts = { cdpUrl: 'test', ssrfPolicy: {} };
    await page.frameLocator('#frame').locator('section').waitFor();
    await expect(
      snapshotRole({ ...opts, selector: '#frame >> internal:control=enter-frame >> section' }),
    ).rejects.toThrow('Snapshot selector crossed a frame boundary');
    const result = await snapshotRole({ ...opts, frameSelector: '#frame', selector: 'section' });
    expect(result.snapshot).toContain('Inside');
  });

  it('returns a selector no-match promptly and does not capture unrelated controls', async () => {
    await page.setContent('<button>Outside</button>');
    const start = Date.now();
    const result = await snapshotRole({ cdpUrl: 'test', selector: '#missing', timeoutMs: 5000 });
    expect(result.snapshot).toBe('(empty)');
    expect(result.refs).toEqual({});
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('returns capture-local raw ARIA refs that actions reject', async () => {
    await page.setContent('<button>Native</button>');
    const result = await snapshotAria({ cdpUrl: 'test' });
    const node = result.nodes.find((entry) => entry.name === 'Native' && entry.role === 'button');
    expect(node).toBeDefined();
    expect(node?.ref).toMatch(/^ax\d+$/);
    await expect(locate(node?.ref ?? '')).rejects.toMatchObject({ name: 'StaleRefError', reason: 'unknown' });
  });

  it('preserves enrichment and applies the final budget to both native and AI output', async () => {
    await page.setContent(
      '<button>Primary</button>' +
        Array.from({ length: 12 }, (_, i) => `<input type="color" data-testid="custom-${String(i)}">`).join(''),
    );
    const native = await snapshotRole({ cdpUrl: 'test' });
    expect(native.snapshot).toContain('custom-');
    expect(Object.values(native.refs).some((info) => info.selector !== undefined)).toBe(true);
    const boundedNative = await snapshotRole({ cdpUrl: 'test', maxChars: 90 });
    expect(boundedNative.snapshot.length).toBeLessThanOrEqual(90);
    expect(boundedNative.truncated).toBe(true);
    const boundedAi = await snapshotAi({ cdpUrl: 'test', maxChars: 90 });
    expect(boundedAi.snapshot.length).toBeLessThanOrEqual(90);
    expect(boundedAi.truncated).toBe(true);
    for (const ref of Object.keys(boundedAi.refs)) expect(boundedAi.snapshot).toContain(`[ref=${ref}]`);
  });

  describe('sensitive field values', () => {
    const form =
      '<input aria-label="Password" type="password" value="hunter2-secret">' +
      '<input aria-label="Code" autocomplete="one-time-code" value="246810-otp">' +
      '<input aria-label="Card" placeholder="Card number" autocomplete="section-pay cc-number" value="4111-card">' +
      '<input aria-label="City" value="Lisbon-visible">';
    const captures = {
      ai: async () => (await snapshotAi({ cdpUrl: 'test' })).snapshot,
      'aria refs': async () => (await snapshotRole({ cdpUrl: 'test', refsMode: 'aria' })).snapshot,
      role: async () => (await snapshotRole({ cdpUrl: 'test' })).snapshot,
      'aria tree': async () => JSON.stringify((await snapshotAria({ cdpUrl: 'test' })).nodes),
    };

    it('guards the first sample and remembers its field across later captures', async () => {
      await page.setContent('<input aria-label="Step" autocomplete="one-time-code" value="earlier-sample">');
      const capture = page.ariaSnapshot.bind(page);
      const sample = vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (opts) => {
        const snapshot = await capture(opts);
        await page.locator('input').evaluate((field) => {
          if (!(field instanceof HTMLInputElement)) throw new Error('Expected the form input');
          field.value = 'later-sample';
          field.removeAttribute('autocomplete');
        });
        return snapshot;
      });
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      await expect(takeRedactedAiSnapshotText(page, 5_000)).rejects.toThrow('Field sensitivity changed');
      expect(sample).toHaveBeenCalledTimes(1);
      const next = await captures.ai();
      expect(next).toContain('[redacted]');
      expect(next).not.toContain('later-sample');
      expect(next).not.toContain('earlier-sample');
      expect(attach).toHaveBeenCalled();
    });

    it.each(['ai', 'role', 'aria tree'] as const)(
      'reads ordinary fields during live text and chat updates in %s',
      async (mode) => {
        await page.setContent(
          form +
            '<form autocomplete="off"><div contenteditable="false"><div id="clock">0</div><div id="stream"></div></div></form>' +
            '<ul>' +
            '<li>row</li>'.repeat(600) +
            '</ul>',
        );
        await page.evaluate(() => {
          let n = 0;
          const clock = document.querySelector('#clock');
          const stream = document.querySelector('#stream');
          if (!clock || !stream) throw new Error('Missing page fixture');
          stream.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
          setInterval(() => {
            clock.textContent = String(++n);
            const line = document.createElement('article');
            line.innerHTML = '<p><em>new message</em></p>';
            stream.append(line);
            if (stream.childElementCount > 4) stream.firstElementChild?.remove();
          }, 10);
        });
        for (let i = 0; i < 3; i++) {
          const result = await captures[mode]();
          expect(result).toContain('Lisbon-visible');
          expect(result).not.toContain('246810-otp');
        }
        expect(await page.locator('#stream p').count()).toBeGreaterThan(0);
      },
      20_000,
    );

    function afterNativeTreeRead(afterRead: () => Promise<void>) {
      const context = page.context();
      const attach = context.newCDPSession.bind(context);
      vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
        const session = await attach(target);
        const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
        session.send = (async (method: string, params?: object) => {
          const result = await send(method, params);
          if (method === 'Accessibility.queryAXTree' || method === 'Accessibility.getFullAXTree') await afterRead();
          return result;
        }) as typeof session.send;
        return session;
      });
    }

    describe.each(['earlier-sample', 'later-sample'])('when the next form step holds %s', (nextValue) => {
      it.each(['ai', 'role', 'aria tree'] as const)(
        'discards a field from an earlier form step in %s',
        async (mode) => {
          await page.setContent(
            '<input id="step" aria-label="Step" autocomplete="one-time-code" value="earlier-sample">',
          );
          let advanced = false;
          const advanceStep = async () => {
            if (advanced) return;
            advanced = true;
            await page.locator('input').evaluate((field, value) => {
              if (!(field instanceof HTMLInputElement)) throw new Error('Expected the form input');
              field.value = value;
              field.removeAttribute('autocomplete');
            }, nextValue);
          };
          if (mode === 'ai') {
            const capture = page.ariaSnapshot.bind(page);
            vi.spyOn(page, 'ariaSnapshot').mockImplementation(async (opts) => {
              const snapshot = await capture(opts);
              await advanceStep();
              return snapshot;
            });
          } else {
            afterNativeTreeRead(advanceStep);
          }
          await expect(captures[mode]()).rejects.toThrow('Field sensitivity changed');
          expect(advanced).toBe(true);
          const next = await captures[mode]();
          expect(next).toContain('[redacted]');
          expect(next).not.toContain(nextValue);
        },
      );
    });

    it.each(['ai', 'role', 'aria tree'] as const)(
      'discards a shown password whose mark the page removes during a %s capture',
      async (mode) => {
        await page.setContent('<input aria-label="Password" type="password" value="hunter2-secret">');
        expect(await captures[mode]()).not.toContain('hunter2-secret');
        await page.locator('input').evaluate((field) => {
          field.setAttribute('type', 'text');
        });
        let removed = false;
        const removeMark = async () => {
          if (removed) return;
          removed = true;
          await page.locator('input').evaluate((field, mark) => {
            field.removeAttribute(mark);
          }, PASSWORD_FIELD_MARKER_ATTRIBUTE);
        };
        if (mode === 'ai') {
          const capture = page.ariaSnapshot.bind(page);
          vi.spyOn(page, 'ariaSnapshot').mockImplementation(async (opts) => {
            const snapshot = await capture(opts);
            await removeMark();
            return snapshot;
          });
        } else {
          afterNativeTreeRead(removeMark);
        }
        await expect(captures[mode]()).rejects.toThrow('Field sensitivity changed');
        expect(removed).toBe(true);
      },
    );

    it.each(['ai', 'role', 'aria tree'] as const)(
      'keeps a %s capture during which the page removes the mark of a field that is still a password field',
      async (mode) => {
        await page.setContent(
          '<input aria-label="Password" type="password" value="hunter2-secret"><input aria-label="City" value="Lisbon">',
        );
        expect(await captures[mode]()).not.toContain('hunter2-secret');
        let removed = false;
        const removeMark = async () => {
          if (removed) return;
          removed = true;
          await page
            .locator('input')
            .first()
            .evaluate((field, mark) => {
              field.removeAttribute(mark);
            }, PASSWORD_FIELD_MARKER_ATTRIBUTE);
        };
        if (mode === 'ai') {
          const capture = page.ariaSnapshot.bind(page);
          vi.spyOn(page, 'ariaSnapshot').mockImplementation(async (opts) => {
            const snapshot = await capture(opts);
            await removeMark();
            return snapshot;
          });
        } else {
          afterNativeTreeRead(removeMark);
        }
        const result = await captures[mode]();
        expect(removed).toBe(true);
        expect(result).toContain('[redacted]');
        expect(result).toContain('Lisbon');
        expect(result).not.toContain('hunter2-secret');
      },
    );

    it.each(['ai', 'role', 'aria tree'] as const)(
      'discards a password whose mark the page removes and which it then shows during a %s capture',
      async (mode) => {
        await page.setContent('<input aria-label="Password" type="password" value="hunter2-secret">');
        expect(await captures[mode]()).not.toContain('hunter2-secret');
        let shown = false;
        const removeMarkThenShow = async () => {
          if (shown) return;
          shown = true;
          await page.locator('input').evaluate((field, mark) => {
            field.removeAttribute(mark);
          }, PASSWORD_FIELD_MARKER_ATTRIBUTE);
          await page.locator('input').evaluate((field) => {
            field.setAttribute('type', 'text');
          });
        };
        if (mode === 'ai') {
          const capture = page.ariaSnapshot.bind(page);
          vi.spyOn(page, 'ariaSnapshot').mockImplementation(async (opts) => {
            await removeMarkThenShow();
            return await capture(opts);
          });
        } else {
          afterNativeTreeRead(removeMarkThenShow);
        }
        await expect(captures[mode]()).rejects.toThrow('Field sensitivity changed');
        expect(shown).toBe(true);
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks them in a %s snapshot and keeps ordinary values',
      async (mode) => {
        await page.setContent(form);
        const captured = await captures[mode]();
        for (const secret of ['hunter2-secret', '246810-otp', '4111-card']) expect(captured).not.toContain(secret);
        expect(captured).toContain('[redacted]');
        expect(captured).toContain('Lisbon-visible');
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks a sensitive value repeated in the name of its row in a %s snapshot',
      async (mode) => {
        await page.setContent(
          '<table><tr><td>Card <input autocomplete="cc-number" value="4111-card"></td></tr>' +
            '<tr><td>City <input value="Lisbon-visible"></td></tr></table>',
        );
        const captured = await captures[mode]();
        expect(captured).not.toContain('4111-card');
        expect(captured).toContain('[redacted]');
        expect(captured).toContain('Lisbon-visible');
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks text nested inside a sensitive editable field in a %s snapshot',
      async (mode) => {
        const editable = 'role="textbox" contenteditable="true"';
        await page.setContent(
          `<div ${editable} aria-label="Code" autocomplete="one-time-code"><p>246810-otp</p>` +
            '<ul><li>again <a href="https://example.test/">246810-link</a></li></ul></div>' +
            `<div ${editable} aria-label="Notes"><p>Lisbon-visible</p></div>`,
        );
        const captured = await captures[mode]();
        expect(captured).not.toContain('246810');
        expect(captured).toContain('Lisbon-visible');
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks the options of a select marked as a sensitive field in a %s snapshot',
      async (mode) => {
        await page.setContent(
          '<select aria-label="Card" autocomplete="cc-number"><option>1111-first</option>' +
            '<option selected>4242-chosen</option></select>' +
            '<select aria-label="Plan"><option selected>Monthly-visible</option><option>Yearly-visible</option></select>',
        );
        const captured = await captures[mode]();
        for (const secret of ['1111-first', '4242-chosen']) expect(captured).not.toContain(secret);
        for (const shown of ['Monthly-visible', 'Yearly-visible']) expect(captured).toContain(shown);
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks what a sensitive field with no value of its own prints beneath it in a %s snapshot',
      async (mode) => {
        const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        await page.setContent(
          '<select id="none" aria-label="Card" autocomplete="cc-number"><option>1111-first</option>' +
            '<option>4242-second</option></select>' +
            '<select aria-label="Saved" autocomplete="cc-number"><option value="" selected></option>' +
            '<option>5555-saved</option></select>' +
            '<div role="textbox" contenteditable="true" aria-label="Code" autocomplete="one-time-code">' +
            `<img alt="246810-alt" src="${pixel}"></div>` +
            '<select aria-label="Listed" size="2" autocomplete="cc-number"><option>6666-listed</option>' +
            '<option selected>7777-picked</option></select>' +
            '<select aria-label="Many" multiple autocomplete="cc-number"><optgroup label="8888-group">' +
            '<option selected>9999-many</option></optgroup></select>' +
            '<select id="plain" aria-label="Plan"><option>Monthly-visible</option></select>' +
            '<select aria-label="Sizes" size="2"><option selected>Large-visible</option><option>Small</option></select>' +
            "<script>for (const id of ['none', 'plain']) document.getElementById(id).selectedIndex = -1;</script>",
        );
        const captured = await captures[mode]();
        for (const secret of ['1111-first', '4242-second', '5555-saved', '246810-alt', '6666', '7777', '8888', '9999'])
          expect(captured).not.toContain(secret);
        for (const shown of ['Monthly-visible', 'Large-visible']) expect(captured).toContain(shown);
      },
    );

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks names printed between slashes and link addresses inside a sensitive field in a %s snapshot',
      async (mode) => {
        const editable = 'role="textbox" contenteditable="true"';
        await page.setContent(
          '<select aria-label="Card" autocomplete="cc-number"><option>/1111-first/</option>' +
            '<option selected>4242-chosen</option></select>' +
            `<div ${editable} aria-label="Code" autocomplete="one-time-code"><h2>/246810-otp/</h2>` +
            '<a href="https://example.test/reset?token=246810-link">/246810-name/</a></div>' +
            '<select aria-label="Folder"><option selected>/Public-visible/</option></select>',
        );
        const captured = await captures[mode]();
        for (const secret of ['1111-first', '4242-chosen', '246810']) expect(captured).not.toContain(secret);
        expect(captured).toContain('Public-visible');
      },
    );

    it("masks the descriptions beneath a sensitive field in an aria tree snapshot and keeps the field's own", async () => {
      await page.setContent(
        '<select aria-label="Card" title="Card-hint" autocomplete="cc-number"><option title="1111-tip">Visa</option>' +
          '<option selected aria-description="4242-described">Amex</option></select>' +
          '<select aria-label="Saved" autocomplete="cc-number"><option aria-description="5555-only"></option></select>' +
          '<select aria-label="Listed" size="2" autocomplete="cc-number"><option title="6666-tip">Listed</option></select>' +
          '<div role="textbox" contenteditable="true" aria-label="Code" autocomplete="one-time-code">' +
          '<a href="#" title="246810-tip">resend</a></div>' +
          '<select aria-label="Plan"><option title="Monthly-visible" selected>Monthly</option></select>',
      );
      const captured = await captures['aria tree']();
      expect(captured).not.toMatch(/1111|4242|5555|6666|246810/);
      expect(captured).toContain('Card-hint');
      expect(captured).toContain('Monthly-visible');
    });

    it('masks a snapshot scoped to an element inside a sensitive field', async () => {
      const editable = 'role="textbox" contenteditable="true"';
      await page.setContent(
        `<div ${editable} aria-label="Code" autocomplete="one-time-code">` +
          '<p id="code">246810-otp <b id="deep">246810-deep</b></p></div>' +
          '<select aria-label="Card" autocomplete="cc-number"><option id="chosen" selected>4242-chosen</option></select>' +
          '<select aria-label="Saved" autocomplete="cc-number"><option value="" selected></option>' +
          '<option id="unchosen">5555-saved</option></select>' +
          '<select aria-label="Listed" size="2" autocomplete="cc-number"><option id="listed">6666-listed</option></select>' +
          `<div ${editable} aria-label="Notes"><p id="note">Lisbon-visible</p></div>`,
      );
      for (const selector of ['#code', '#deep', '#chosen', '#unchosen', '#listed']) {
        const captured = (await snapshotRole({ cdpUrl: 'test', selector })).snapshot;
        expect(captured).not.toMatch(/246810|4242|5555|6666/);
        expect(captured).toContain('[redacted]');
      }
      expect((await snapshotRole({ cdpUrl: 'test', selector: '#note' })).snapshot).toContain('Lisbon-visible');
    });

    it('discards a scoped sample when its wrapper is moved out of a sensitive field', async () => {
      await page.setContent(
        '<div role="textbox" contenteditable autocomplete="one-time-code"><section id="wrapper"><p id="sample">previous step</p></section></div>',
      );
      afterNativeTreeRead(async () => {
        await page.locator('#wrapper').evaluate((wrapper) => {
          document.body.append(wrapper);
        });
      });
      await expect(snapshotRole({ cdpUrl: 'test', selector: '#sample' })).rejects.toThrow('Field sensitivity changed');
    });

    it('observes nested author roots in shared and separate frame renderers', async () => {
      await page.route('https://forms-parent.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<iframe srcdoc="<p>Inline</p>"></iframe><iframe src="https://forms-child.test/"></iframe>',
        }),
      );
      await page.route('https://forms-child.test/', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<p>Child</p>' }),
      );
      await page.goto('https://forms-parent.test/');
      const children = page.frames().filter((frame) => frame !== page.mainFrame());
      expect(children).toHaveLength(2);
      for (const frame of children) {
        await frame.evaluate(() => {
          const host = document.createElement('section');
          document.body.append(host);
          const innerHost = document.createElement('div');
          host.attachShadow({ mode: 'closed' }).append(innerHost);
          const field = document.createElement('div');
          field.setAttribute('role', 'textbox');
          field.setAttribute('autocomplete', 'one-time-code');
          innerHost.attachShadow({ mode: 'open' }).append(field);
          document.addEventListener(
            'advance-form',
            () => {
              field.removeAttribute('autocomplete');
            },
            { once: true },
          );
        });
        await expect(
          withPageFieldSensitivity(page, 5_000, () =>
            frame.evaluate(() => document.dispatchEvent(new Event('advance-form'))),
          ),
        ).rejects.toThrow('Field sensitivity changed');
      }
    });

    it('reuses renderer roots across text replacements and refreshes them when a closed form root appears', async () => {
      await page.setContent(
        '<p id="ticker">Initial</p><section id="host"></section><div role="textbox">Ordinary</div>',
      );
      const context = page.context();
      const connect = context.newCDPSession.bind(context);
      let deepReads = 0;
      vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
        const session = await connect(target);
        const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
        session.send = (async (method: string, params?: { depth?: number }) => {
          if (method === 'DOM.getDocument' && params?.depth === -1) deepReads++;
          return await send(method, params);
        }) as typeof session.send;
        return session;
      });
      const sample = () => withPageFieldSensitivity(page, 5_000, () => Promise.resolve('sample'));
      await expect(sample()).resolves.toBe('sample');
      const initialReads = deepReads;
      expect(initialReads).toBeGreaterThan(0);
      await expect(sample()).resolves.toBe('sample');
      expect(deepReads).toBe(initialReads);
      for (const text of ['Update one', 'Update two', 'Update three']) {
        await page.locator('#ticker').evaluate((ticker, text) => {
          ticker.replaceChildren(document.createTextNode(text));
        }, text);
        await expect(sample()).resolves.toBe('sample');
        expect(deepReads).toBe(initialReads);
      }
      await page.locator('#host').evaluate((host) => {
        const field = document.createElement('div');
        field.setAttribute('role', 'textbox');
        field.setAttribute('autocomplete', 'one-time-code');
        host.attachShadow({ mode: 'closed' }).append(field);
        document.addEventListener(
          'advance-step',
          () => {
            field.removeAttribute('autocomplete');
          },
          { once: true },
        );
      });
      await expect(
        withPageFieldSensitivity(page, 5_000, () =>
          page.evaluate(() => document.dispatchEvent(new Event('advance-step'))),
        ),
      ).rejects.toThrow('Field sensitivity changed');
      expect(deepReads).toBeGreaterThan(initialReads);
    });

    it('observes author shadow roots together in their isolated frame', async () => {
      await page.setContent('<main></main>');
      await page.evaluate(() => {
        for (let i = 0; i < 20; i++) {
          const host = document.createElement('div');
          const shadow = host.attachShadow({ mode: i % 2 === 0 ? 'open' : 'closed' });
          shadow.innerHTML = '<input aria-label="Address" value="ordinary-address">';
          document.body.append(host);
        }
      });
      const context = page.context();
      const connect = context.newCDPSession.bind(context);
      const closedRootHandles: number[] = [];
      vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
        const session = await connect(target);
        const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
        session.send = (async (
          method: string,
          params?: { objectGroup?: string; arguments?: { objectId?: string }[] },
        ) => {
          if (method === 'Runtime.callFunctionOn' && params?.objectGroup === 'browserclaw-field-observers')
            closedRootHandles.push(params.arguments?.filter((arg) => arg.objectId !== undefined).length ?? 0);
          return await send(method, params);
        }) as typeof session.send;
        return session;
      });
      expect(await captures.ai()).toContain('ordinary-address');
      expect(closedRootHandles.length).toBeGreaterThan(0);
      expect(new Set(closedRootHandles)).toEqual(new Set([10]));
    });

    it.each(['visible', 'hidden'])(
      'reads a prefilled ordinary field in a previously %s, field-free child',
      async (visibility) => {
        await page.setContent(
          `<h1>Trip</h1><iframe ${visibility === 'hidden' ? 'hidden' : ''} srcdoc="<main>Step one</main>"></iframe>`,
        );
        const frame = page.frames()[1];
        expect(await captures.ai()).toContain('Trip');
        await frame.locator('main').evaluate((main) => {
          const input = document.createElement('input');
          input.setAttribute('aria-label', 'Destination');
          input.value = 'Lisbon';
          main.append(input);
        });
        await page.locator('iframe').evaluate((element) => {
          element.removeAttribute('hidden');
        });
        expect(await captures.ai()).toContain('Lisbon');
      },
    );

    it('observes ordinary same-origin child frames with the main document before the first sample', async () => {
      await page.setContent(
        '<label>From<input value="Dublin"></label>' +
          '<iframe hidden srcdoc="<input value=Kyoto>"></iframe>'.repeat(12),
      );
      const context = page.context();
      const connect = context.newCDPSession.bind(context);
      const worlds = new Set<string>();
      vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
        const session = await connect(target);
        const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
        session.send = (async (method: string, params?: { frameId?: string; worldName?: string }) => {
          if (
            method === 'Page.createIsolatedWorld' &&
            params?.worldName === 'browserclaw-field-observer' &&
            params.frameId !== undefined
          )
            worlds.add(params.frameId);
          return await send(method, params);
        }) as typeof session.send;
        return session;
      });
      expect(page.frames()).toHaveLength(13);
      const capture = page.ariaSnapshot.bind(page);
      vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (opts) => {
        await page
          .locator('iframe')
          .first()
          .evaluate((element) => {
            element.removeAttribute('hidden');
          });
        return await capture(opts);
      });
      const text = await takeRedactedAiSnapshotText(page, 5_000);
      expect(text).toContain('Dublin');
      expect(text).toContain('Kyoto');
      expect(worlds.size).toBe(1);
    });

    it('guards each frame that prints a field value before showing it', async () => {
      await page.route('https://trip-main.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body:
            '<input aria-label="From" value="Dublin"><iframe src="https://trip-next.test/"></iframe>' +
            '<iframe id="hidden" hidden src="https://trip-late.test/"></iframe>',
        }),
      );
      await page.route('https://trip-next.test/', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<main>Next</main>' }),
      );
      await page.route('https://trip-late.test/', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<input aria-label="Later" value="Kyoto">' }),
      );
      await page.goto('https://trip-main.test/');
      const next = page.frame({ url: 'https://trip-next.test/' });
      const hidden = page.frame({ url: 'https://trip-late.test/' });
      if (!next || !hidden) throw new Error('Missing fixture frames');
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      const snapshot = () => takeRedactedAiSnapshotText(page, 5_000);
      expect(await snapshot()).toContain('Dublin');
      expect(attach.mock.calls.map(([target]) => target)).toContain(hidden);
      expect(attach.mock.calls.map(([target]) => target)).toContain(next);
      await next.setContent('<input aria-label="To" value="Lisbon">');
      attach.mockClear();
      expect(await snapshot()).toContain('Lisbon');
      expect(attach.mock.calls.map(([target]) => target)).toContain(next);
      expect(attach.mock.calls.map(([target]) => target)).toContain(hidden);
      const original = page.ariaSnapshot.bind(page);
      vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (options) => {
        await page.locator('#hidden').evaluate((element) => {
          element.removeAttribute('hidden');
        });
        return await original(options);
      });
      attach.mockClear();
      const changed = await snapshot();
      expect(changed).toContain('Dublin');
      expect(changed).toContain('Kyoto');
      expect(attach.mock.calls.map(([target]) => target)).toContain(hidden);
    });

    it('samples a page that shows no field in a single read', async () => {
      await page.setContent('<h1>News</h1>' + '<iframe srcdoc="<a href=#>Offer</a>"></iframe>'.repeat(3));
      const evaluate = vi.spyOn(page, 'evaluate');
      const locate = vi.spyOn(page, 'locator');
      const reads = page.frames().map((frame) => vi.spyOn(frame, 'locator'));
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('Offer');
      expect(evaluate).not.toHaveBeenCalled();
      expect(locate).not.toHaveBeenCalled();
      for (const read of reads) expect(read).not.toHaveBeenCalled();
      expect(attach).toHaveBeenCalledTimes(1);
    });

    it('reuses CDP observation for previously seen frames without a second locator scan', async () => {
      await page.setContent('<input aria-label="Password" type="password"><iframe srcdoc="<p>Offer</p>"></iframe>');
      const reads = page.frames().map((frame) => vi.spyOn(frame, 'locator'));
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('Password');
      expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0]);
      expect(attach).toHaveBeenCalled();
      expect(await page.locator('input').getAttribute(PASSWORD_FIELD_MARKER_ATTRIBUTE)).toBe('');

      reads.forEach((read) => read.mockClear());
      attach.mockClear();
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('Password');
      expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0]);
      expect(attach).not.toHaveBeenCalled();
    });

    it('remembers an empty password field shown in a child frame', async () => {
      await page.setContent('<h1>Sign in</h1><iframe></iframe><iframe srcdoc="<p>Offer</p>"></iframe>');
      const frame = page.frames()[1];
      await frame.setContent('<input aria-label="Password" type="password">');
      const offer = vi.spyOn(page.frames()[2], 'locator');
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('Password');
      expect(offer).not.toHaveBeenCalled();
      expect(await frame.locator('input').getAttribute(PASSWORD_FIELD_MARKER_ATTRIBUTE)).toBe('');
      expect(await frame.locator('input').getAttribute(PASSWORD_FIELD_MARKER_ATTRIBUTE)).toBe('');
    });

    describe('when a frame change voids the first attempt', () => {
      function countArmedWatches() {
        const context = page.context();
        const attach = context.newCDPSession.bind(context);
        const armed = { count: 0 };
        vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
          const session = await attach(target);
          const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
          session.send = ((method: string, params?: object) => {
            if (
              method === 'Runtime.callFunctionOn' &&
              String((params as { functionDeclaration?: string }).functionDeclaration).includes('const protectedNodes')
            )
              armed.count += 1;
            return send(method, params);
          }) as typeof session.send;
          return session;
        });
        return armed;
      }
      const replaceChildFrame = async () => {
        const replaced = page.waitForEvent('framenavigated');
        await page.locator('iframe').evaluate((frame) => {
          if (!(frame instanceof HTMLIFrameElement)) throw new Error('Expected the child frame');
          frame.srcdoc = '<p>second</p>';
        });
        await replaced;
      };

      it('arms field observation again after a child frame changes', async () => {
        await page.setContent(
          '<input aria-label="City" value="Lisbon-visible"><iframe srcdoc="<p>first</p>"></iframe>',
        );
        const armed = countArmedWatches();
        expect(await captures.ai()).toContain('Lisbon-visible');
        armed.count = 0;
        const capture = page.ariaSnapshot.bind(page);
        const captured = vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (opts) => {
          await replaceChildFrame();
          return await capture({ ...opts, signal: undefined });
        });
        const result = await captures.ai();
        expect(result).toContain('Lisbon-visible');
        expect(result).toContain('second');
        expect(captured).toHaveBeenCalledTimes(2);
        expect(armed.count).toBe(2);
      });

      it('captures once more when the voided attempt was the first to print a field value', async () => {
        await page.setContent(
          '<input aria-label="City" value="Lisbon-visible"><iframe srcdoc="<p>first</p>"></iframe>',
        );
        const capture = page.ariaSnapshot.bind(page);
        const captured = vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (opts) => {
          await replaceChildFrame();
          return await capture({ ...opts, signal: undefined });
        });
        expect(await captures.ai()).toContain('Lisbon-visible');
        expect(captured).toHaveBeenCalledTimes(2);
      });

      it('discards a field from an earlier form step read inside that watch', async () => {
        await page.setContent(
          '<input aria-label="Step" autocomplete="one-time-code" value="earlier-sample"><iframe srcdoc="<p>first</p>"></iframe>',
        );
        const armed = countArmedWatches();
        expect(await captures.ai()).toContain('[redacted]');
        armed.count = 0;
        const capture = page.ariaSnapshot.bind(page);
        vi.spyOn(page, 'ariaSnapshot')
          .mockImplementationOnce(async (opts) => {
            await replaceChildFrame();
            return await capture(opts);
          })
          .mockImplementationOnce(async (opts) => {
            const snapshot = await capture(opts);
            await page.locator('input').evaluate((field) => {
              field.removeAttribute('autocomplete');
            });
            return snapshot;
          });
        await expect(captures.ai()).rejects.toThrow('Field sensitivity changed');
        expect(armed.count).toBe(2);
      });

      it('arms a new field watch when the main document was replaced', async () => {
        await page.route('http://localhost/retry-main', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<input aria-label="City" value="Lisbon-visible"><iframe srcdoc="<p>first</p>"></iframe>',
          }),
        );
        await page.goto('http://localhost/retry-main');
        const snapshot = async () =>
          (await snapshotAi({ cdpUrl: 'test', ssrfPolicy: { allowedHostnames: ['localhost'] } })).snapshot;
        const armed = countArmedWatches();
        expect(await snapshot()).toContain('Lisbon-visible');
        armed.count = 0;
        const capture = page.ariaSnapshot.bind(page);
        vi.spyOn(page, 'ariaSnapshot').mockImplementationOnce(async (opts) => {
          await page.reload();
          return await capture(opts);
        });
        expect(await snapshot()).toContain('Lisbon-visible');
        expect(armed.count).toBe(2);
      });

      it('arms a new field watch when the retry may run past the first attempt', async () => {
        await page.setContent(
          '<input aria-label="City" value="Lisbon-visible"><iframe srcdoc="<p>first</p>"></iframe>',
        );
        const snapshot = async () =>
          (await snapshotAi({ cdpUrl: 'test', timeoutMs: 1000, options: { waitForHydration: 4000 } })).snapshot;
        const armed = countArmedWatches();
        expect(await snapshot()).toContain('Lisbon-visible');
        armed.count = 0;
        const capture = page.ariaSnapshot.bind(page);
        const slowly = () => new Promise((resolve) => setTimeout(resolve, 650));
        vi.spyOn(page, 'ariaSnapshot')
          .mockImplementationOnce(async (opts) => {
            await slowly();
            await replaceChildFrame();
            return await capture({ ...opts, signal: undefined });
          })
          .mockImplementationOnce(async (opts) => {
            await slowly();
            return await capture(opts);
          });
        const result = await snapshot();
        expect(result).toContain('Lisbon-visible');
        expect(result).toContain('second');
        expect(armed.count).toBe(2);
      });
    });

    it('reuses the observation session for an empty textbox and its next typed value', async () => {
      await page.setContent('<iframe srcdoc="<div id=host></div>"></iframe>');
      const frame = page.frames()[1];
      await captures.ai();
      await frame.locator('#host').evaluate((host) => {
        host.attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="City">';
      });
      expect(await captures.ai()).toContain('City');
      const attach = vi.spyOn(page.context(), 'newCDPSession');
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('City');
      expect(attach).not.toHaveBeenCalled();
      await frame.getByRole('textbox').fill('Lisbon');
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain('Lisbon');
      expect(attach).not.toHaveBeenCalled();
    });

    it.each([
      ['color', '#ff8800'],
      ['date', '2026-12-24'],
      ['datetime-local', '2026-12-24T09:30'],
      ['month', '2026-12'],
      ['time', '09:30'],
      ['week', '2026-W52'],
    ])('reads a %s field in the first sample of a page', async (type, value) => {
      await page.setContent(`<input aria-label="When" type="${type}" value="${value}">`);
      expect(await takeRedactedAiSnapshotText(page, 5_000)).toContain(value);
    });

    it.each(['button', 'checkbox', 'image', 'radio', 'range', 'reset', 'submit'])(
      'guards the first sample of a %s input without a discovery pass',
      async (type) => {
        await page.setContent(`<input aria-label="Control" type="${type}" value="7">`);
        const attach = vi.spyOn(page.context(), 'newCDPSession');
        await takeRedactedAiSnapshotText(page, 5_000);
        expect(attach).toHaveBeenCalledTimes(1);
      },
    );

    it('classifies each field against its own element, not the whole document', async () => {
      await page.setContent(
        Array.from(
          { length: 200 },
          (_, i) => `<input aria-label="Field ${String(i)}" value="value-${String(i)}">`,
        ).join('') +
          '<input aria-label="Password" type="password" value="hunter2-secret">' +
          `<table>${Array.from({ length: 2000 }, (_, i) => `<tr><td>row ${String(i)}</td><td>cell</td></tr>`).join('')}</table>`,
      );
      const timed = async (run: () => Promise<string>): Promise<{ text: string; ms: number }> => {
        const start = performance.now();
        const text = await run();
        return { text, ms: performance.now() - start };
      };
      const plain = await timed(() => takeAiSnapshotText(page, 30_000));
      const redacted = await timed(() => takeRedactedAiSnapshotText(page, 30_000));
      expect(redacted.text).not.toContain('hunter2-secret');
      expect(redacted.text).toContain('value-150');
      expect(redacted.ms).toBeLessThan(plain.ms * 5 + 250);
    });

    it.each(Object.keys(captures) as (keyof typeof captures)[])(
      'masks them in a %s snapshot when the page overrides its own attribute reads',
      async (mode) => {
        await page.setContent(
          `${form}<script>for (const el of document.querySelectorAll('input')) { el.id = el.ariaLabel; el.dataset.typed = el.value; } Element.prototype.getAttribute = () => null; Object.defineProperty(Element.prototype, 'tagName', { get: () => 'DIV' });</script>`,
        );
        const captured = await captures[mode]();
        for (const secret of ['hunter2-secret', '246810-otp', '4111-card']) expect(captured).not.toContain(secret);
        expect(captured).toContain('[redacted]');
        expect(captured).toContain('Lisbon-visible');
      },
    );
  });
});
