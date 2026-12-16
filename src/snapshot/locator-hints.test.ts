import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { NavigationRaceError } from '../errors.js';

import { collectLocatorHints, type HintLine } from './locator-hints.js';

function fakePage(counts: Record<string, number> = {}, confirmed = 1): Page {
  const locator = () => ({ and: () => ({ count: () => Promise.resolve(confirmed) }) });
  const frame = {
    evaluate: (_fn: unknown, selectors: string[]) =>
      Promise.resolve(selectors.map((selector) => counts[selector] ?? 0)),
    locator,
  };
  return { mainFrame: () => frame } as unknown as Page;
}

function line(overrides: Partial<HintLine>): HintLine {
  return {
    indent: 0,
    content: [],
    printed: true,
    mainFrame: true,
    redacted: false,
    id: 'e1',
    pwRef: 'e1',
    ...overrides,
  };
}

async function hints(lines: HintLine[], page = fakePage()) {
  const found = await collectLocatorHints({ page, lines, race: (work) => work });
  return lines.map((entry) => found.get(entry)?.hint);
}

describe('collectLocatorHints', () => {
  it.each(['scan', 'confirmation'])('passes navigation during %s back to the snapshot retry', async (stage) => {
    const element = { id: 'save', dataAttrs: [] } as unknown as HintLine['element'];
    const page = fakePage({ '#save': 1 });
    const error =
      stage === 'scan'
        ? new Error('frame.evaluate: Execution context was destroyed')
        : new NavigationRaceError({ fromUrl: 'about:blank', toUrl: 'https://example.test/' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let queries = 0;
    try {
      await expect(
        collectLocatorHints({
          page,
          lines: [line({ role: 'button', element })],
          race: (work) => (++queries === (stage === 'scan' ? 1 : 2) ? Promise.reject(error) : work),
        }),
      ).rejects.toBe(error);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('role hint needs a unique role+name in the full capture', async () => {
    const save = line({ role: 'button', name: 'Save' });
    const copies = [line({ role: 'button', name: 'Add' }), line({ role: 'button', name: 'Add', printed: false })];
    expect(await hints([save, ...copies])).toEqual(['loc=role:button[name="Save"]', undefined, undefined]);
  });

  it('a name removed by Playwright from an unnamed same-role line blocks the hint', async () => {
    const unnamed = line({ role: 'link', content: ['form'] });
    const named = line({ role: 'link', name: 'form' });
    expect(await hints([unnamed, named])).toEqual([undefined, undefined]);
  });

  it('no role hint for non-interactive roles, iframe content, redacted lines or names over 80 chars', async () => {
    expect(
      await hints([
        line({ role: 'heading', name: 'Title' }),
        line({ role: 'button', name: 'Inner', mainFrame: false }),
        line({ role: 'textbox', name: 'Card', redacted: true }),
        line({ role: 'button', name: 'x'.repeat(81) }),
        line({ role: 'button', name: 'Unprinted', printed: false }),
      ]),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('href hint only for relative or http(s) hrefs without query or fragment', async () => {
    const counts = { '[href="/about"]': 1, '[href="https://x.test/a"]': 1, '[href="/q?x=1"]': 1 };
    const links = ['/about', 'https://x.test/a', '/q?x=1', '/f#top', 'javascript:void(0)', 'data:text/html,x'].map(
      (url) => line({ role: 'link', name: 'Same', url }),
    );
    expect(await hints(links, fakePage(counts))).toEqual([
      'loc=css:[href="/about"]',
      'loc=css:[href="https://x.test/a"]',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('priority test-id > role > id > href, and a css hint names the annotation it repeats', async () => {
    const element = {
      ref: 'e1',
      tag: 'button',
      id: 'save',
      dataAttrs: [{ name: 'data-testid', value: 'save-btn' }],
    } as unknown as HintLine['element'];
    const page = fakePage({ '[data-testid="save-btn"]': 1, '#save': 1 });
    const withTestId = line({ role: 'button', name: 'Save', element });
    const found = await collectLocatorHints({ page, lines: [withTestId], race: (work) => work });
    expect(found.get(withTestId)).toEqual({
      hint: 'loc=css:[data-testid="save-btn"]',
      repeats: '[data-testid="save-btn"]',
    });
    const roleFirst = line({
      role: 'button',
      name: 'Save',
      element: { ...element, dataAttrs: [] } as HintLine['element'],
    });
    expect(await hints([roleFirst], page)).toEqual(['loc=role:button[name="Save"]']);
    const idOnly = line({ role: 'button', element: { ...element, dataAttrs: [] } as HintLine['element'] });
    expect(await hints([idOnly], page)).toEqual(['loc=css:#save']);
  });

  it('a css hint that does not confirm against the line element is left out', async () => {
    const element = { ref: 'e1', tag: 'button', id: 'save', dataAttrs: [] } as unknown as HintLine['element'];
    expect(await hints([line({ role: 'button', element })], fakePage({ '#save': 1 }, 0))).toEqual([undefined]);
    expect(await hints([line({ role: 'button', element })], fakePage({ '#save': 2 }))).toEqual([undefined]);
  });
});
