import type { CDPSession, Frame, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { FieldWatchHandover } from './field-watch-handover.js';
import type { AXNode } from './native-tree.js';
import {
  isSensitiveFieldDescriptor,
  redactAiSnapshotFieldValues,
  redactAXNodesInsideSensitiveField,
  redactSensitiveAXNodeValues,
  takeRedactedAiSnapshotText,
} from './sensitive-field-values.js';

const guarded = vi.hoisted(() => vi.fn());
const remembered = vi.hoisted(() =>
  vi.fn<(page: Page, timeoutMs: number, frames?: ReadonlySet<Frame>) => Promise<void>>(() => Promise.resolve()),
);
vi.mock(import('./sensitivity-guard.js'), async (original) => ({
  ...(await original()),
  withPageFieldSensitivity: (_page, _timeout, capture) => {
    guarded();
    return capture();
  },
  rememberPasswordFields: remembered,
}));

describe('isSensitiveFieldDescriptor', () => {
  it.each([
    [{ tagName: 'INPUT', type: 'PASSWORD', autocomplete: null }, true],
    [{ tagName: 'INPUT', type: 'text', autocomplete: 'section-pay CC-NUMBER' }, true],
    [{ tagName: 'TEXTAREA', type: null, autocomplete: 'one-time-code' }, true],
    [{ tagName: 'INPUT', type: 'text', autocomplete: 'cc-name' }, false],
    [{ tagName: 'DIV', type: 'password', autocomplete: null }, false],
  ])('%o -> %s', (field, sensitive) => {
    expect(isSensitiveFieldDescriptor(field)).toBe(sensitive);
  });
});

describe('redactAiSnapshotFieldValues', () => {
  const snapshot = [
    '- generic [ref=e1]:',
    '  - textbox "Password" [ref=e2]: hunter2',
    '  - textbox "Card" [ref=e3]:',
    '    - /placeholder: Card number',
    '    - text: 4111 1111',
    '  - textbox "City" [ref=e4]: Lisbon',
    '  - textbox "Unbound": orphan-value',
    '  - button "Save" [ref=e5]: Save: now',
  ].join('\n');

  it('masks inline and nested values of sensitive fields and of fields without a ref', async () => {
    const isSensitive = vi.fn((ref: string) => Promise.resolve(ref !== 'e4'));
    const redacted = await redactAiSnapshotFieldValues(snapshot, isSensitive);
    expect(redacted.split('\n')).toEqual([
      '- generic [ref=e1]:',
      '  - textbox "Password" [ref=e2]: [redacted]',
      '  - textbox "Card" [ref=e3]:',
      '    - /placeholder: Card number',
      '    - text: [redacted]',
      '  - textbox "City" [ref=e4]: Lisbon',
      '  - textbox "Unbound": [redacted]',
      '  - button "Save" [ref=e5]: Save: now',
    ]);
    expect(isSensitive.mock.calls.map(([ref]) => ref).sort()).toEqual(['e2', 'e3', 'e4']);
  });

  it('masks the text and names a sensitive field prints as descendants, at any depth', async () => {
    const rich = [
      '- textbox "Code" [ref=e2]:',
      '  - paragraph [ref=e3]: 246810',
      '  - list [ref=e4]:',
      '    - listitem [ref=e5]:',
      '      - text: 246',
      '      - link "810" [ref=e6]:',
      '        - /url: https://example.test/',
      '  - \'paragraph [ref=e7]\': "code: 246810"',
      '- textbox "Notes" [ref=e8]:',
      '  - paragraph [ref=e9]: Lisbon',
      '- combobox "Plan" [ref=e10]:',
      '  - option "Monthly" [selected]',
      '- combobox "Card" [ref=e13]:',
      '  - option "1111" [ref=e14]',
      '  - option "4242" [ref=e15] [selected]',
      '- combobox "Unbound":',
      '  - option "Visa" [selected]',
      '- textbox "Unbound":',
      '  - paragraph: orphan',
      '  - link "orphan" [ref=e12]',
      '- button "246810" [ref=e11]',
    ].join('\n');
    const isSensitive = vi.fn((ref: string) => Promise.resolve(ref === 'e2' || ref === 'e13'));
    expect((await redactAiSnapshotFieldValues(rich, isSensitive)).split('\n')).toEqual([
      '- textbox "Code" [ref=e2]:',
      '  - paragraph [ref=e3]: [redacted]',
      '  - list [ref=e4]:',
      '    - listitem [ref=e5]:',
      '      - text: [redacted]',
      '      - link "[redacted]" [ref=e6]:',
      '        - /url: [redacted]',
      "  - 'paragraph [ref=e7]': [redacted]",
      '- textbox "Notes" [ref=e8]:',
      '  - paragraph [ref=e9]: Lisbon',
      '- combobox "Plan" [ref=e10]:',
      '  - option "Monthly" [selected]',
      '- combobox "Card" [ref=e13]:',
      '  - option "[redacted]" [ref=e14]',
      '  - option "[redacted]" [ref=e15] [selected]',
      '- combobox "Unbound":',
      '  - option "[redacted]" [selected]',
      '- textbox "Unbound":',
      '  - paragraph: [redacted]',
      '  - link "[redacted]" [ref=e12]',
      '- button "246810" [ref=e11]',
    ]);
    expect(isSensitive.mock.calls.map(([ref]) => ref)).toEqual(['e2', 'e8', 'e10', 'e13']);
  });

  it('masks a name printed between slashes and the address of a link inside a sensitive field', async () => {
    const printed = [
      '- combobox "Card" [ref=e1]:',
      '  - option /Documents/ [ref=e2]',
      "  - 'option /a: b/ [ref=e3] [selected]'",
      '- textbox "Code" [ref=e4]:',
      '  - /placeholder: 6 digits',
      '  - heading /246810/ [level=2] [ref=e5]',
      '  - link /246810/ [ref=e6]:',
      '    - /url: https://example.test/reset?token=246810',
      '- combobox "Folder" [ref=e7]:',
      '  - option /Public/ [ref=e8]',
      '- textbox "Site" [ref=e9]:',
      '  - link "docs" [ref=e10]:',
      '    - /url: https://example.test/docs',
    ].join('\n');
    const isSensitive = vi.fn((ref: string) => Promise.resolve(ref === 'e1' || ref === 'e4'));
    expect((await redactAiSnapshotFieldValues(printed, isSensitive)).split('\n')).toEqual([
      '- combobox "Card" [ref=e1]:',
      '  - option "[redacted]" [ref=e2]',
      '  - option "[redacted]" [ref=e3] [selected]',
      '- textbox "Code" [ref=e4]:',
      '  - /placeholder: 6 digits',
      '  - heading "[redacted]" [level=2] [ref=e5]',
      '  - link "[redacted]" [ref=e6]:',
      '    - /url: [redacted]',
      '- combobox "Folder" [ref=e7]:',
      '  - option /Public/ [ref=e8]',
      '- textbox "Site" [ref=e9]:',
      '  - link "docs" [ref=e10]:',
      '    - /url: https://example.test/docs',
    ]);
    expect(isSensitive.mock.calls.map(([ref]) => ref)).toEqual(['e1', 'e4', 'e7', 'e9']);
  });

  it('masks the options of a sensitive select shown as a list', async () => {
    const printed = [
      '- listbox "Saved" [ref=e1]:',
      '  - group [ref=e2]:',
      '    - option "4242" [selected] [ref=e3]',
      '  - option "1111" [ref=e4]',
      '- listbox "Plans" [ref=e5]:',
      '  - option "Monthly" [selected] [ref=e6]',
    ].join('\n');
    const isSensitive = vi.fn((ref: string) => Promise.resolve(ref === 'e1'));
    expect((await redactAiSnapshotFieldValues(printed, isSensitive)).split('\n')).toEqual([
      '- listbox "Saved" [ref=e1]:',
      '  - group [ref=e2]:',
      '    - option "[redacted]" [selected] [ref=e3]',
      '  - option "[redacted]" [ref=e4]',
      '- listbox "Plans" [ref=e5]:',
      '  - option "Monthly" [selected] [ref=e6]',
    ]);
    expect(isSensitive.mock.calls.map(([ref]) => ref)).toEqual(['e1', 'e5']);
  });

  it('masks the name of every enclosing line that repeats a sensitive field value', async () => {
    const table = [
      '- table [ref=e1]:',
      '  - rowgroup [ref=e2]:',
      '    - row "Password hunter2" [ref=e3]:',
      '      - cell "Password hunter2" [ref=e4]:',
      '        - generic [ref=e5]: Password',
      '        - textbox [ref=e6]: hunter2',
      '    - row "City Lisbon" [ref=e7]:',
      '      - cell "City Lisbon" [ref=e8]:',
      '        - textbox [ref=e9]: Lisbon',
      '    - row "Notes hunter2" [ref=e10]:',
      '      - cell "Notes" [ref=e11]:',
      '        - textbox [ref=e12]: 246810',
      '    - row "Unbound orphan" [ref=e13]:',
      '      - textbox: orphan',
    ].join('\n');
    const isSensitive = vi.fn((ref: string) => Promise.resolve(ref !== 'e9'));
    expect((await redactAiSnapshotFieldValues(table, isSensitive)).split('\n')).toEqual([
      '- table [ref=e1]:',
      '  - rowgroup [ref=e2]:',
      '    - row "[redacted]" [ref=e3]:',
      '      - cell "[redacted]" [ref=e4]:',
      '        - generic [ref=e5]: Password',
      '        - textbox [ref=e6]: [redacted]',
      '    - row "City Lisbon" [ref=e7]:',
      '      - cell "City Lisbon" [ref=e8]:',
      '        - textbox [ref=e9]: Lisbon',
      '    - row "Notes hunter2" [ref=e10]:',
      '      - cell "Notes" [ref=e11]:',
      '        - textbox [ref=e12]: [redacted]',
      '    - row "[redacted]" [ref=e13]:',
      '      - textbox: [redacted]',
    ]);
  });

  it('matches a quoted, escaped or respaced value against the enclosing name', async () => {
    const printed = [
      '- row "PIN 12: 34 \\"x\\"" [ref=e1]:',
      '  - \'cell "PIN 12: 34 \\"x\\"" [ref=e2]\':',
      '    - textbox "PIN" [ref=e3]: "12:  34 \\"x\\""',
      '- cell "Code a b" [ref=e4]:',
      '  - textbox [ref=e5]: "a\\x09b "',
      '- cell /saved 4242/ [ref=e6]:',
      '  - combobox [ref=e7]:',
      '    - option "4242" [selected]',
      '- cell "Reset 246 810" [ref=e8]:',
      '  - textbox [ref=e9]:',
      '    - paragraph [ref=e10]: "246"',
      '    - link "810" [ref=e11]',
    ].join('\n');
    expect((await redactAiSnapshotFieldValues(printed, () => Promise.resolve(true))).split('\n')).toEqual([
      '- row "[redacted]" [ref=e1]:',
      '  - cell "[redacted]" [ref=e2]:',
      '    - textbox "PIN" [ref=e3]: [redacted]',
      '- cell "[redacted]" [ref=e4]:',
      '  - textbox [ref=e5]: [redacted]',
      '- cell "[redacted]" [ref=e6]:',
      '  - combobox [ref=e7]:',
      '    - option "[redacted]" [selected]',
      '- cell "[redacted]" [ref=e8]:',
      '  - textbox [ref=e9]:',
      '    - paragraph [ref=e10]: [redacted]',
      '    - link "[redacted]" [ref=e11]',
    ]);
  });

  it('control: keeps enclosing names when the sensitive field is empty or ordinary', async () => {
    const printed = [
      '- cell "Password" [ref=e1]:',
      '  - textbox [ref=e2]: ""',
      '- cell "City Lisbon" [ref=e3]:',
      '  - textbox [ref=e4]: Lisbon',
    ].join('\n');
    expect((await redactAiSnapshotFieldValues(printed, (ref) => Promise.resolve(ref === 'e2'))).split('\n')).toEqual([
      '- cell "Password" [ref=e1]:',
      '  - textbox [ref=e2]: [redacted]',
      '- cell "City Lisbon" [ref=e3]:',
      '  - textbox [ref=e4]: Lisbon',
    ]);
  });

  it('control: leaves every value in place when no field is sensitive', async () => {
    const redacted = await redactAiSnapshotFieldValues(snapshot, () => Promise.resolve(false));
    expect(redacted).toBe(snapshot.replace('orphan-value', '[redacted]'));
  });
});

describe('takeRedactedAiSnapshotText', () => {
  const snapshot = '- textbox "Password" [ref=e2]: hunter2\n- textbox "City" [ref=e4]: Lisbon';
  function singleFramePage(api: object): Page {
    const frame = { ...api, parentFrame: () => null };
    return { ...api, on: () => undefined, mainFrame: () => frame, frames: () => [frame] } as unknown as Page;
  }
  const pageAnswering = (ordinary: (selector: string) => Promise<number>, present = 1): Page =>
    singleFramePage({
      url: () => 'about:blank',
      ariaSnapshot: () => Promise.resolve(snapshot),
      locator: (selector: string) => ({
        count: () => Promise.resolve(present),
        locator: () => ({ count: () => ordinary(selector) }),
      }),
    });

  it('samples a page that prints no field content without reading it first', async () => {
    guarded.mockClear();
    const read = vi.fn(() => Promise.reject(new Error('The page was read outside its sample')));
    const frames = Array.from({ length: 10 }, () => ({ parentFrame: () => null, locator: read }));
    const page = {
      url: () => 'about:blank',
      evaluate: read,
      locator: read,
      mainFrame: () => frames[0],
      frames: () => frames,
      ariaSnapshot: () => Promise.resolve('- heading "Feed"'),
    } as unknown as Page;
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe('- heading "Feed"');
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe('- heading "Feed"');
    expect(read).not.toHaveBeenCalled();
    expect(guarded).not.toHaveBeenCalled();
  });

  function pageShowingField(count: () => Promise<number>): Page {
    return singleFramePage({
      url: () => 'about:blank',
      ariaSnapshot: () => Promise.resolve('- textbox "Password" [ref=e1]'),
      locator: () => ({ count }),
    });
  }

  it.each([
    ['shows a password field', (): Promise<number> => Promise.resolve(1)],
    ['cannot be read', (): Promise<number> => Promise.reject(new Error('Frame was detached'))],
  ])('keeps the password fields of a page that %s, once its sample is taken', async (_name, count) => {
    guarded.mockClear();
    remembered.mockClear();
    const page = pageShowingField(count);
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe('- textbox "Password" [ref=e1]');
    expect(remembered.mock.calls.map(([kept, , frames]) => [kept, frames])).toEqual([
      [page, new Set([page.mainFrame()])],
    ]);
    expect(guarded).not.toHaveBeenCalled();
  });

  it('control: keeps nothing for a page whose fields are not password fields', async () => {
    remembered.mockClear();
    await takeRedactedAiSnapshotText(
      pageShowingField(() => Promise.resolve(0)),
      1000,
    );
    expect(remembered).not.toHaveBeenCalled();
  });

  it('leaves a sample that prints no field value unguarded once the password fields it shows are marked', async () => {
    guarded.mockClear();
    remembered.mockClear();
    const unmarked = [1, 0, 0];
    const count = vi.fn(() => Promise.resolve(unmarked.shift() ?? 0));
    const page = pageShowingField(count);
    for (let i = 0; i < 3; i++) await takeRedactedAiSnapshotText(page, 1000);
    expect(count).toHaveBeenCalledTimes(3);
    expect(remembered).toHaveBeenCalledTimes(1);
    expect(guarded).not.toHaveBeenCalled();
  });

  function framedPage(text: string, fieldFrame = 1) {
    const unmarked = [1, 1, 1, 1];
    const counts: ReturnType<typeof vi.fn<() => Promise<number>>>[] = [];
    const frames: Frame[] = [];
    for (let i = 0; i < 4; i++) {
      const count = vi.fn(() => Promise.resolve(unmarked[i]));
      counts.push(count);
      frames.push({ parentFrame: () => (i === 0 ? null : frames[0]), locator: () => ({ count }) } as unknown as Frame);
    }
    const resolved: string[] = [];
    let navigated: (frame: Frame) => void = () => undefined;
    const page = {
      url: () => 'about:blank',
      on: (_event: string, listener: (frame: Frame) => void) => {
        navigated = listener;
      },
      mainFrame: () => frames[0],
      frames: () => frames,
      ariaSnapshot: () => Promise.resolve(text),
      locator: (selector: string) => {
        resolved.push(selector);
        return {
          elementHandles: () =>
            Promise.resolve([
              { ownerFrame: () => Promise.resolve(frames[fieldFrame]), dispose: () => Promise.resolve() },
            ]),
        };
      },
    } as unknown as Page;
    const reads = () => counts.map((count) => count.mock.calls.length);
    return {
      page,
      frames,
      unmarked,
      reads,
      resolved,
      navigate: (frame: Frame) => {
        navigated(frame);
      },
    };
  }
  const keptFrames = () => remembered.mock.calls.map(([, , frames]) => [...(frames ?? [])]);

  it('reads every frame of a document once, then only the frame that shows a field', async () => {
    remembered.mockClear();
    const { page, frames, unmarked, reads, resolved, navigate } = framedPage(
      '- heading "News"\n- iframe [ref=f1e4]:\n  - link "Offer" [ref=f2e1]\n- searchbox "Search" [ref=f1e3]',
    );
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([1, 1, 1, 1]);
    expect(keptFrames()).toEqual([frames]);

    unmarked.fill(0);
    remembered.mockClear();
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([2, 1, 1, 1]);

    unmarked[2] = 1;
    navigate(frames[2]);
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([3, 1, 2, 1]);
    expect(keptFrames()).toEqual([[frames[2], frames[0]]]);
    expect(resolved).toEqual([]);
  });

  it('keeps the password fields of a child frame that shows a field, with the frames above it', async () => {
    const { page, frames, unmarked, reads, resolved } = framedPage(
      '- iframe [ref=e2]:\n  - group [ref=f2e3]:\n    - textbox "Password" [ref=f2e4]\n    - textbox "Code" [ref=f2e5]\n- link "Help" [ref=e6]',
      2,
    );
    unmarked.fill(0);
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([1, 1, 1, 1]);

    unmarked[2] = 1;
    remembered.mockClear();
    resolved.length = 0;
    await takeRedactedAiSnapshotText(page, 1000);
    expect(resolved).toEqual(['aria-ref=f2e4']);
    expect(reads()).toEqual([1, 1, 2, 1]);
    expect(keptFrames()).toEqual([[frames[2], frames[0]]]);
  });

  it('reads a frame again when its last read failed', async () => {
    const { page, frames, unmarked, reads } = framedPage('- searchbox "Search" [ref=e3]');
    unmarked.fill(0);
    vi.spyOn(frames[3], 'locator').mockImplementationOnce(() => {
      throw new Error('Frame was detached');
    });
    remembered.mockClear();
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([1, 1, 1, 0]);
    expect(keptFrames()).toEqual([[frames[3], frames[0]]]);
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([2, 1, 1, 1]);
  });

  it('looks in every frame when a field of a child frame has no ref to tell its frame by', async () => {
    const { page, frames, reads } = framedPage('- iframe [ref=e2]:\n  - textbox "Password"');
    await takeRedactedAiSnapshotText(page, 1000);
    remembered.mockClear();
    await takeRedactedAiSnapshotText(page, 1000);
    expect(reads()).toEqual([2, 2, 2, 2]);
    expect(keptFrames()).toEqual([frames]);
  });

  it('returns the sample and says why when its password fields could not be kept', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    remembered.mockRejectedValueOnce(new Error('Field observation could not start.'));
    const page = pageShowingField(() => Promise.resolve(1));
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe('- textbox "Password" [ref=e1]');
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      '[browserclaw] could not keep a password field masked for later snapshots (Field observation could not start.)',
    ]);
    warn.mockRestore();
  });

  it('guards a page from the sample that prints a field value until a sample prints none', async () => {
    guarded.mockClear();
    let text = '- textbox "City" [ref=e1]: Lisbon';
    const sample = vi.fn(() => Promise.resolve(text));
    const page = singleFramePage({
      url: () => 'about:blank',
      ariaSnapshot: sample,
      locator: () => ({ locator: () => ({ count: () => Promise.resolve(1) }) }),
    });
    expect(await takeRedactedAiSnapshotText(page, 1000)).toContain('Lisbon');
    expect(sample).toHaveBeenCalledTimes(2);
    expect(guarded).toHaveBeenCalledTimes(1);
    expect(await takeRedactedAiSnapshotText(page, 1000)).toContain('Lisbon');
    expect(sample).toHaveBeenCalledTimes(3);
    expect(guarded).toHaveBeenCalledTimes(2);
    text = '- textbox "City" [ref=e1]';
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe(text);
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe(text);
    expect(sample).toHaveBeenCalledTimes(5);
    expect(guarded).toHaveBeenCalledTimes(3);
  });

  it('stops at a cancelled capture whose watch a later attempt can use, without checking its fields', async () => {
    const attempt = new AbortController();
    let cancelled = false;
    const main = {
      parentFrame: () => null,
      locator: () => ({ locator: () => ({ count: () => Promise.resolve(1) }) }),
    };
    const checked = vi.fn(() => ({
      elementHandles: () =>
        Promise.resolve([{ ownerFrame: () => Promise.resolve(main), dispose: () => Promise.resolve() }]),
    }));
    const page = {
      url: () => 'about:blank',
      mainFrame: () => main,
      frames: () => [main, { parentFrame: () => main }],
      on: () => undefined,
      off: () => undefined,
      locator: checked,
      ariaSnapshot: () => {
        if (cancelled) attempt.abort(new Error('A child frame changed during capture.'));
        return Promise.resolve('- textbox "City" [ref=e1]: Lisbon');
      },
    } as unknown as Page;
    expect(await takeRedactedAiSnapshotText(page, 1000)).toContain('Lisbon');
    checked.mockClear();
    cancelled = true;
    const fieldWatch = new FieldWatchHandover();
    await expect(takeRedactedAiSnapshotText(page, 1000, { signal: attempt.signal, fieldWatch })).rejects.toThrow(
      'A child frame changed during capture.',
    );
    await fieldWatch.release();
    expect(checked).not.toHaveBeenCalled();
  });

  it('completes a cancelled capture whose watch covers every frame of the page', async () => {
    const attempt = new AbortController();
    let cancelled = false;
    const page = singleFramePage({
      url: () => 'about:blank',
      ariaSnapshot: () => {
        if (cancelled) attempt.abort(new Error('A child frame changed during capture.'));
        return Promise.resolve('- textbox "City" [ref=e1]: Lisbon');
      },
      locator: () => ({ locator: () => ({ count: () => Promise.resolve(1) }) }),
    });
    expect(await takeRedactedAiSnapshotText(page, 1000)).toContain('Lisbon');
    cancelled = true;
    const fieldWatch = new FieldWatchHandover();
    expect(await takeRedactedAiSnapshotText(page, 1000, { signal: attempt.signal, fieldWatch })).toContain('Lisbon');
    await fieldWatch.release();
  });

  it('guards the next capture from its start once a cancelled one has printed a field value', async () => {
    guarded.mockClear();
    const attempt = new AbortController();
    const sample = vi.fn(() => {
      attempt.abort(new Error('A child frame changed during capture.'));
      return Promise.resolve('- textbox "City" [ref=e1]: Lisbon');
    });
    const page = singleFramePage({
      url: () => 'about:blank',
      ariaSnapshot: sample,
      locator: () => ({ locator: () => ({ count: () => Promise.resolve(1) }) }),
    });
    await expect(takeRedactedAiSnapshotText(page, 1000, { signal: attempt.signal })).rejects.toThrow(
      'A child frame changed during capture.',
    );
    expect(guarded).not.toHaveBeenCalled();
    expect(await takeRedactedAiSnapshotText(page, 1000)).toContain('Lisbon');
    expect(sample).toHaveBeenCalledTimes(2);
    expect(guarded).toHaveBeenCalledTimes(1);
  });

  it('keeps only a field positively identified as ordinary', async () => {
    const page = pageAnswering((selector) => Promise.resolve(selector === 'aria-ref=e4' ? 1 : 0));
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe(
      '- textbox "Password" [ref=e2]: [redacted]\n- textbox "City" [ref=e4]: Lisbon',
    );
  });

  it('masks a field that was present a moment ago and is gone when it is classified', async () => {
    const page = pageAnswering(() => Promise.resolve(0), 1);
    expect(await takeRedactedAiSnapshotText(page, 1000)).toBe(
      '- textbox "Password" [ref=e2]: [redacted]\n- textbox "City" [ref=e4]: [redacted]',
    );
  });

  it.each([
    ['resolves to no element', (): Promise<number> => Promise.resolve(0), []],
    [
      'fails',
      (): Promise<number> => Promise.reject(new Error('Execution context was destroyed\nCall log: aria-ref=e2')),
      ['[browserclaw] masked a field value that could not be checked (Execution context was destroyed)'],
    ],
    [
      'does not answer in time',
      (): Promise<number> => new Promise<number>(() => undefined),
      ['[browserclaw] masked a field value that could not be checked (Sensitive field check timed out)'],
    ],
  ])('masks every value when the check %s, and says why once', async (_name, count, warnings) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await takeRedactedAiSnapshotText(pageAnswering(count), 50)).toBe(
      '- textbox "Password" [ref=e2]: [redacted]\n- textbox "City" [ref=e4]: [redacted]',
    );
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual(warnings);
    warn.mockRestore();
  });
});

describe('redactSensitiveAXNodeValues', () => {
  const tree = (): AXNode[] => [
    { nodeId: '1', childIds: ['2', '4', '6'], role: { value: 'RootWebArea' }, name: { value: 'Checkout' } },
    {
      nodeId: '2',
      childIds: ['3'],
      backendDOMNodeId: 20,
      role: { value: 'textbox' },
      name: { value: 'Code' },
      value: { value: '246810' },
    },
    { nodeId: '3', role: { value: 'StaticText' }, name: { value: '246810' } },
    {
      nodeId: '4',
      childIds: ['5'],
      backendDOMNodeId: 40,
      role: { value: 'textbox' },
      name: { value: 'City' },
      value: { value: 'Lisbon' },
    },
    { nodeId: '5', role: { value: 'StaticText' }, name: { value: 'Lisbon' } },
    {
      nodeId: '6',
      backendDOMNodeId: 60,
      role: { value: 'spinbutton' },
      name: { value: 'CVC' },
      value: { value: '737' },
    },
  ];
  const session = (describe: (backendNodeId: number) => Promise<unknown>) =>
    ({
      send: vi.fn((_method: string, params: { backendNodeId: number }) => describe(params.backendNodeId)),
    }) as unknown as CDPSession;

  it('masks a sensitive field with its text descendants, and a field that cannot be described', async () => {
    const nodes = tree();
    await redactSensitiveAXNodeValues(
      session((backendNodeId) => {
        if (backendNodeId === 60) return Promise.reject(new Error('node is gone'));
        return Promise.resolve({
          node: {
            nodeName: 'INPUT',
            attributes: ['type', 'text', 'AutoComplete', backendNodeId === 20 ? 'one-time-code' : 'address-level2'],
          },
        });
      }),
      nodes,
    );
    expect(nodes.map((node) => [node.name?.value, node.value?.value])).toEqual([
      ['Checkout', undefined],
      ['Code', '[redacted]'],
      ['[redacted]', undefined],
      ['City', 'Lisbon'],
      ['Lisbon', undefined],
      ['CVC', '[redacted]'],
    ]);
  });

  it('masks what a sensitive field with no value of its own prints beneath it', async () => {
    const select = (id: number, option: string, role = 'combobox'): AXNode[] => [
      { nodeId: String(id), childIds: [String(id + 1)], backendDOMNodeId: id, role: { value: role } },
      { nodeId: String(id + 1), childIds: [String(id + 2)], role: { value: 'MenuListPopup' } },
      { nodeId: String(id + 2), role: { value: 'option' }, name: { value: option } },
    ];
    const nodes: AXNode[] = [
      ...select(20, 'Visa 4242'),
      ...select(40, 'Monthly'),
      { nodeId: '60', childIds: ['61'], backendDOMNodeId: 60, role: { value: 'textbox' }, name: { value: 'Empty' } },
      { nodeId: '61', role: { value: 'generic' } },
      ...select(80, 'Saved 1111', 'listbox'),
    ];
    const described: number[] = [];
    await redactSensitiveAXNodeValues(
      session((backendNodeId) => {
        described.push(backendNodeId);
        return Promise.resolve({
          node: { nodeName: 'SELECT', attributes: backendNodeId === 40 ? [] : ['autocomplete', 'cc-number'] },
        });
      }),
      nodes,
    );
    expect(nodes.flatMap((node) => node.name?.value ?? [])).toEqual(['[redacted]', 'Monthly', 'Empty', '[redacted]']);
    expect(described.sort()).toEqual([20, 40, 80]);
  });

  it("masks the descriptions beneath a sensitive field and keeps the field's own", async () => {
    const select = (id: number, option: Partial<AXNode>): AXNode[] => [
      {
        nodeId: String(id),
        childIds: [String(id + 1)],
        backendDOMNodeId: id,
        role: { value: 'combobox' },
        description: { value: 'Hint' },
      },
      { nodeId: String(id + 1), role: { value: 'option' }, ...option },
    ];
    const nodes: AXNode[] = [
      ...select(20, { name: { value: 'Visa 4242' }, description: { value: 'Visa 4242' } }),
      ...select(40, { description: { value: 'Saved 1111' } }),
      ...select(60, { name: { value: 'Monthly' }, description: { value: 'Billed monthly' } }),
    ];
    await redactSensitiveAXNodeValues(
      session((backendNodeId) =>
        Promise.resolve({
          node: { nodeName: 'SELECT', attributes: backendNodeId === 60 ? [] : ['autocomplete', 'cc-number'] },
        }),
      ),
      nodes,
    );
    expect(nodes.map((node) => node.description?.value)).toEqual([
      'Hint',
      '[redacted]',
      'Hint',
      '[redacted]',
      'Hint',
      'Billed monthly',
    ]);
  });

  it('masks the name of every node above a sensitive field that repeats what the field prints', async () => {
    const nodes: AXNode[] = [
      { nodeId: '1', childIds: ['2', '6'], role: { value: 'RootWebArea' }, name: { value: 'Checkout' } },
      { nodeId: '2', childIds: ['3'], role: { value: 'row' }, name: { value: 'Card 4111  1111' } },
      {
        nodeId: '3',
        childIds: ['4'],
        role: { value: 'cell' },
        name: { value: 'Card 4111 1111' },
        description: { value: 'Saved 4111 1111' },
      },
      {
        nodeId: '4',
        childIds: ['5'],
        backendDOMNodeId: 40,
        role: { value: 'textbox' },
        name: { value: 'Card' },
        value: { value: ' 4111 1111' },
      },
      { nodeId: '5', role: { value: 'StaticText' }, name: { value: '4111 1111' } },
      { nodeId: '6', childIds: ['7'], role: { value: 'cell' }, name: { value: 'City Lisbon' } },
      {
        nodeId: '7',
        backendDOMNodeId: 70,
        role: { value: 'textbox' },
        name: { value: 'City' },
        value: { value: 'Lisbon' },
      },
    ];
    await redactSensitiveAXNodeValues(
      session((backendNodeId) =>
        Promise.resolve({
          node: { nodeName: 'INPUT', attributes: backendNodeId === 40 ? ['autocomplete', 'cc-number'] : [] },
        }),
      ),
      nodes,
    );
    expect(nodes.map((node) => [node.name?.value, node.value?.value, node.description?.value])).toEqual([
      ['Checkout', undefined, undefined],
      ['[redacted]', undefined, undefined],
      ['[redacted]', undefined, '[redacted]'],
      ['Card', '[redacted]', undefined],
      ['[redacted]', undefined, undefined],
      ['City Lisbon', undefined, undefined],
      ['City', 'Lisbon', undefined],
    ]);
  });

  it('control: leaves ordinary described fields untouched', async () => {
    const nodes = tree();
    await redactSensitiveAXNodeValues(
      session(() => Promise.resolve({ node: { nodeName: 'INPUT', attributes: ['type', 'text'] } })),
      nodes,
    );
    expect(nodes).toEqual(tree());
  });
});

describe('redactAXNodesInsideSensitiveField', () => {
  const captured = (): AXNode[] => [
    { nodeId: '3', childIds: ['4'], backendDOMNodeId: 30, role: { value: 'paragraph' } },
    { nodeId: '4', role: { value: 'StaticText' }, name: { value: '246810' } },
  ];
  const above = (root: AXNode): AXNode[] => [
    root,
    {
      nodeId: '2',
      backendDOMNodeId: 20,
      role: { value: 'textbox' },
      name: { value: 'Code' },
      value: { value: '246810' },
    },
    { nodeId: '1', backendDOMNodeId: 10, role: { value: 'RootWebArea' }, name: { value: 'Checkout' } },
  ];
  const session = (chain: AXNode[], describe: () => Promise<unknown>) =>
    ({
      send: vi.fn((method: string) =>
        method === 'Accessibility.getAXNodeAndAncestors' ? Promise.resolve({ nodes: chain }) : describe(),
      ),
    }) as unknown as CDPSession;
  const field = (autocomplete: string) => () =>
    Promise.resolve({ node: { nodeName: 'DIV', attributes: ['autocomplete', autocomplete] } });

  it.each([
    ['is sensitive', field('one-time-code')],
    ['cannot be described', () => Promise.reject(new Error('node is gone'))],
  ])('masks everything captured below a field that %s', async (_name, describe) => {
    const nodes = captured();
    await redactAXNodesInsideSensitiveField(session(above(nodes[0]), describe), nodes, 30);
    expect(nodes.map((node) => node.name?.value)).toEqual([undefined, '[redacted]']);
  });

  it.each(['combobox', 'listbox'])(
    'masks a capture below a sensitive %s that has no value of its own',
    async (role) => {
      const option: AXNode = {
        nodeId: '3',
        backendDOMNodeId: 30,
        role: { value: 'option' },
        name: { value: 'Visa 4242' },
        description: { value: 'Visa 4242' },
      };
      const chain: AXNode[] = [option, { nodeId: '2', backendDOMNodeId: 20, role: { value: role } }];
      await redactAXNodesInsideSensitiveField(session(chain, field('cc-number')), [option], 30);
      expect([option.name?.value, option.description?.value]).toEqual(['[redacted]', '[redacted]']);
    },
  );

  it('control: leaves a capture below an ordinary field untouched', async () => {
    const nodes = captured();
    await redactAXNodesInsideSensitiveField(session(above(nodes[0]), field('off')), nodes, 30);
    expect(nodes).toEqual(captured());
  });

  it('control: does not treat the captured root as a field above itself', async () => {
    const root: AXNode = {
      nodeId: '2',
      backendDOMNodeId: 20,
      role: { value: 'textbox' },
      name: { value: 'Code' },
      value: { value: '246810' },
    };
    const describe = vi.fn(field('one-time-code'));
    await redactAXNodesInsideSensitiveField(session([root, above(root)[2]], describe), [root], 20);
    expect(describe).not.toHaveBeenCalled();
    expect(root.name?.value).toBe('Code');
  });
});
