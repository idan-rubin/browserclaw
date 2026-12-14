import { EventEmitter } from 'node:events';

import type { CDPSession, Dialog, Frame, Page } from 'playwright-core';
import { afterEach, expect, it, vi } from 'vitest';

import { refRegistryFor } from '../ref-resolver.js';

import { armPageDialog } from './dialog-arm.js';
import { frameDocument } from './frame-origin.js';

vi.mock('./frame-origin.js', () => ({ frameDocument: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const original = {
  id: 'main-frame',
  loaderId: 'trusted-document',
  securityOrigin: 'https://app.example',
  url: 'https://app.example/form',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function fixture() {
  let frame = { ...original };
  const sessionEvents = new EventEmitter();
  const send = vi.fn((method: string) => {
    if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame } });
    return Promise.resolve({});
  });
  const detach = vi.fn().mockResolvedValue(undefined);
  const session = Object.assign(sessionEvents, { send, detach }) as unknown as CDPSession;
  const newCDPSession = vi.fn().mockResolvedValue(session);
  const pageEvents = new EventEmitter();
  const page = Object.assign(pageEvents, {
    context: () => ({ newCDPSession }),
  }) as unknown as Page;
  const setFrame = (next: typeof frame) => {
    frame = next;
  };
  return { detach, newCDPSession, page, pageEvents, send, session, sessionEvents, setFrame };
}

function fakeDialog(type: string, message: string) {
  const accept = vi.fn().mockResolvedValue(undefined);
  const dismiss = vi.fn().mockResolvedValue(undefined);
  const dialog = {
    accept,
    defaultValue: () => '',
    dismiss,
    message: () => message,
    type: () => type,
  } as unknown as Dialog;
  return { accept, dialog, dismiss };
}

function open(
  control: ReturnType<typeof fixture>,
  dialog: Dialog,
  source: { frameId?: string; message?: string; type?: string; url?: string } = {},
) {
  control.sessionEvents.emit('Page.javascriptDialogOpening', {
    frameId: source.frameId ?? original.id,
    message: source.message ?? dialog.message(),
    type: source.type ?? dialog.type(),
    url: source.url ?? original.url,
  });
  control.pageEvents.emit('dialog', dialog);
}

async function frameFixture() {
  const control = fixture();
  const child = { ...original, parentId: original.id, id: 'selected', loaderId: 'child-document' };
  const handle = { evaluate: vi.fn().mockResolvedValue(true), dispose: vi.fn().mockResolvedValue(undefined) };
  const frame = {
    isDetached: () => false,
    evaluateHandle: () => Promise.resolve({}),
    locator: () => ({ count: () => Promise.resolve(1), elementHandle: () => Promise.resolve(handle) }),
  } as unknown as Frame;
  Object.assign(control.page, { mainFrame: () => ({}) });
  const registry = refRegistryFor(control.page);
  const { epoch } = await registry.documentEpoch(frame, (work) => work);
  const capture = registry.beginCapture({ complete: true, namespace: 'e' });
  const frameRef = capture.register({
    kind: 'aria',
    frame,
    epoch,
    identity: 'ask',
    info: { role: 'button', name: 'Ask' },
    pwRef: 'f1e1',
  });
  capture.commit();
  vi.mocked(frameDocument).mockResolvedValueOnce({
    frameId: child.id,
    id: child.loaderId,
    origin: child.securityOrigin,
  });
  const respondWith = (selected: typeof child) => {
    control.send.mockImplementation((method) =>
      Promise.resolve(
        method === 'Page.getFrameTree' ? { frameTree: { frame: original, childFrames: [{ frame: selected }] } } : {},
      ),
    );
  };
  respondWith(child);
  return { ...control, child, frameRef, handle, respondWith };
}

it.each([{ id: 'sibling' }, { loaderId: 'later' }, { securityOrigin: 'https://other.example' }])(
  'rejects an iframe whose document no longer matches the ref at setup (%j)',
  async (change) => {
    const control = await frameFixture();
    control.respondWith({ ...control.child, ...change });
    await expect(armPageDialog(control.page, { accept: true, frameRef: control.frameRef })).rejects.toThrow(
      'could not verify the selected frame document',
    );
    expect(control.handle.dispose).toHaveBeenCalledOnce();
    expect(control.detach).toHaveBeenCalledOnce();
  },
);

it('rejects a frame navigation while the initial frame tree reply is pending', async () => {
  const control = await frameFixture();
  control.send.mockImplementationOnce(() => {
    control.sessionEvents.emit('Page.frameNavigated', { frame: { ...control.child, loaderId: 'later' } });
    return Promise.resolve({});
  });
  await expect(armPageDialog(control.page, { accept: true, frameRef: control.frameRef })).rejects.toThrow(
    'document changed during setup',
  );
  expect(control.detach).toHaveBeenCalledOnce();
});

it('preserves dialog message and origin checks in the selected frame', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const control = await frameFixture();
  await armPageDialog(control.page, {
    accept: true,
    frameRef: control.frameRef,
    expectedMessage: 'Name?',
    promptText: 'answer',
  });
  const wrongOrigin = fakeDialog('prompt', 'Name?');
  const wrongMessage = fakeDialog('prompt', 'Other?');
  const intended = fakeDialog('prompt', 'Name?');
  open(control, wrongOrigin.dialog, { frameId: control.child.id, url: 'https://other.example/form' });
  open(control, wrongMessage.dialog, { frameId: control.child.id });
  open(control, intended.dialog, { frameId: control.child.id });
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('answer');
  });
  expect(wrongOrigin.dismiss).toHaveBeenCalledOnce();
  expect(wrongMessage.dismiss).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenNthCalledWith(1, expect.stringContaining('origin'));
  expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('expectedMessage'));
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Name\?|Other\?|other\.example|answer/);
});

it('delivers prompt text to the armed top-level document', async () => {
  const control = fixture();
  const prompt = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    expectedMessage: 'Your name?',
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  open(control, prompt.dialog);
  await vi.waitFor(() => {
    expect(prompt.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
  expect(prompt.dismiss).not.toHaveBeenCalled();
  expect(control.detach).toHaveBeenCalledOnce();
});

it('dismisses an iframe prompt and preserves the arm for the intended prompt', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const control = fixture();
  const hostile = fakeDialog('prompt', 'Your name?');
  const intended = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    expectedMessage: 'Your name?',
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  open(control, hostile.dialog, {
    frameId: 'hostile-frame',
    url: 'https://attacker.example/collect',
  });
  await vi.waitFor(() => {
    expect(hostile.dismiss).toHaveBeenCalledOnce();
  });
  expect(hostile.accept).not.toHaveBeenCalled();
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^\[browserclaw\] armDialog dismissed .*frameRef/),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Your name|private answer|attacker\.example|hostile-frame/);
});

it('keeps an intentional dismissal quiet', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const control = fixture();
  const expected = fakeDialog('confirm', 'Continue?');
  await armPageDialog(control.page, { accept: false, expectedType: 'confirm' });
  open(control, expected.dialog);
  await vi.waitFor(() => {
    expect(control.detach).toHaveBeenCalledOnce();
  });
  expect(expected.dismiss).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
});

it('warns only once and omits payloads when a mismatched dialog cannot be dismissed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const control = fixture();
  const unexpected = fakeDialog('alert', 'Private message');
  unexpected.dismiss.mockRejectedValueOnce(new Error('Private message'));
  await armPageDialog(control.page, { accept: true, expectedType: 'confirm' });
  open(control, unexpected.dialog);
  await vi.waitFor(() => {
    expect(warn).toHaveBeenCalledOnce();
  });
  control.pageEvents.emit('close');
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not dismiss'));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('Private message');
});

it('answers an intended dialog without querying its paused renderer again', async () => {
  const control = fixture();
  const intended = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  const sentBeforeDialog = control.send.mock.calls.length;
  control.send.mockImplementation(() => new Promise<never>(() => undefined));
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
  expect(intended.dismiss).not.toHaveBeenCalled();
  expect(control.send).toHaveBeenCalledTimes(sentBeforeDialog);
  expect(control.send.mock.calls.filter(([method]) => method === 'Page.getFrameTree')).toHaveLength(1);
});

it('observes document changes before enabling the Page domain', async () => {
  const control = fixture();
  control.send.mockImplementationOnce((method) => {
    expect(method).toBe('Page.enable');
    control.sessionEvents.emit('Page.frameNavigated', {
      frame: { ...original, loaderId: 'replacement-document' },
    });
    return Promise.resolve({});
  });
  await expect(armPageDialog(control.page, { accept: true, timeoutMs: 30000 })).rejects.toThrow(
    'document changed during setup',
  );
  expect(control.detach).toHaveBeenCalledOnce();
  expect(control.sessionEvents.listenerCount('Page.frameNavigated')).toBe(0);
  expect(control.sessionEvents.listenerCount('Page.frameDetached')).toBe(0);
});

it.each(['navigation', 'detachment', 'session close'] as const)(
  'rejects a baseline snapshot superseded by %s while its reply is pending',
  async (change) => {
    const control = fixture();
    const requested = deferred<undefined>();
    const response = deferred<{ frameTree: { frame: typeof original } }>();
    control.send.mockImplementation((method) => {
      if (method === 'Page.getFrameTree') {
        requested.resolve(undefined);
        return response.promise;
      }
      return Promise.resolve({});
    });
    const arming = armPageDialog(control.page, { accept: true, promptText: 'private answer', timeoutMs: 30000 });
    const rejected = expect(arming).rejects.toThrow(/document (changed during setup|is no longer available)/);
    await requested.promise;
    if (change === 'navigation')
      control.sessionEvents.emit('Page.frameNavigated', {
        frame: { ...original, loaderId: 'replacement-document' },
      });
    else if (change === 'detachment')
      control.sessionEvents.emit('Page.frameDetached', { frameId: original.id, reason: 'remove' });
    else control.sessionEvents.emit('close');
    response.resolve({ frameTree: { frame: { ...original } } });
    await rejected;
    const replacement = fakeDialog('prompt', 'Your name?');
    open(control, replacement.dialog);
    expect(replacement.accept).not.toHaveBeenCalled();
    expect(replacement.dismiss).toHaveBeenCalledOnce();
    expect(control.detach).toHaveBeenCalledOnce();
    expect(control.sessionEvents.listenerCount('Page.frameNavigated')).toBe(0);
    expect(control.sessionEvents.listenerCount('Page.frameDetached')).toBe(0);
    expect(control.sessionEvents.listenerCount('close')).toBe(0);
  },
);

it('reconciles a matching document event with the initial snapshot', async () => {
  const control = fixture();
  const current = { ...original, loaderId: 'current-document' };
  control.send.mockImplementationOnce(() => {
    control.sessionEvents.emit('Page.frameNavigated', { frame: current });
    control.setFrame(current);
    return Promise.resolve({});
  });
  await armPageDialog(control.page, { accept: true, promptText: 'private answer', timeoutMs: 30000 });
  const intended = fakeDialog('prompt', 'Your name?');
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
});

it.each([
  { name: 'loader', frame: { ...original, loaderId: 'replacement-document' } },
  { name: 'frame ID', frame: { ...original, id: 'replacement-frame' } },
  { name: 'origin', frame: { ...original, securityOrigin: 'https://other.example' } },
])('cancels the arm when the top-level $name changes', async ({ frame }) => {
  const control = fixture();
  const replacement = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  control.sessionEvents.emit('Page.frameNavigated', { frame });
  control.pageEvents.emit('dialog', replacement.dialog);
  await vi.waitFor(() => {
    expect(replacement.dismiss).toHaveBeenCalledOnce();
  });
  expect(replacement.accept).not.toHaveBeenCalled();
  expect(control.detach).toHaveBeenCalledOnce();
});

it.each(['protocol', 'dialog'] as const)(
  'cancels navigation between source events when %s arrives first',
  async (first) => {
    const control = fixture();
    const replacement = fakeDialog('prompt', 'Your name?');
    await armPageDialog(control.page, { accept: true, promptText: 'private answer', timeoutMs: 30000 });
    const emitSource = () =>
      control.sessionEvents.emit('Page.javascriptDialogOpening', {
        frameId: original.id,
        message: replacement.dialog.message(),
        type: replacement.dialog.type(),
        url: original.url,
      });
    const emitDialog = () => control.pageEvents.emit('dialog', replacement.dialog);
    (first === 'protocol' ? emitSource : emitDialog)();
    control.sessionEvents.emit('Page.frameNavigated', {
      frame: { ...original, loaderId: 'replacement-document' },
    });
    (first === 'protocol' ? emitDialog : emitSource)();
    await vi.waitFor(() => {
      expect(replacement.dismiss).toHaveBeenCalledOnce();
    });
    expect(replacement.accept).not.toHaveBeenCalled();
    expect(control.detach).toHaveBeenCalledOnce();
  },
);

it('keeps the top-level arm when an unrelated iframe navigates and detaches', async () => {
  const control = fixture();
  const intended = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, { accept: true, promptText: 'private answer', timeoutMs: 30000 });
  control.sessionEvents.emit('Page.frameNavigated', {
    frame: { ...original, id: 'child-frame', parentId: original.id, loaderId: 'child-document' },
  });
  control.sessionEvents.emit('Page.frameDetached', { frameId: 'child-frame', reason: 'remove' });
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
});

it('requires prompt type and an expected message before sending prompt text', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const control = fixture();
  const wrong = fakeDialog('confirm', 'Continue?');
  const intended = fakeDialog('prompt', 'Recovery code');
  await armPageDialog(control.page, {
    accept: true,
    expectedMessage: 'Recovery code',
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  open(control, wrong.dialog);
  await vi.waitFor(() => {
    expect(wrong.dismiss).toHaveBeenCalledOnce();
  });
  expect(wrong.accept).not.toHaveBeenCalled();
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('private answer');
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('expectedType'));
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Recovery code|Continue\?|private answer/);
});

it('bounds session setup and releases a session that arrives after the deadline', async () => {
  vi.useFakeTimers();
  const control = fixture();
  let provide!: (session: CDPSession) => void;
  control.newCDPSession.mockReturnValueOnce(
    new Promise<CDPSession>((resolve) => {
      provide = resolve;
    }),
  );
  const arming = armPageDialog(control.page, { accept: true, timeoutMs: 20 });
  const rejected = expect(arming).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(25);
  await rejected;
  provide(control.session);
  await vi.advanceTimersByTimeAsync(0);
  expect(control.detach).toHaveBeenCalledOnce();
  expect(control.sessionEvents.listenerCount('Page.javascriptDialogOpening')).toBe(0);
});

it('removes early identity listeners when Page.enable times out', async () => {
  vi.useFakeTimers();
  const control = fixture();
  const requested = deferred<undefined>();
  control.send.mockImplementationOnce(() => {
    requested.resolve(undefined);
    return new Promise<never>(() => undefined);
  });
  const arming = armPageDialog(control.page, { accept: true, timeoutMs: 20 });
  const rejected = expect(arming).rejects.toThrow();
  await requested.promise;
  expect(control.sessionEvents.listenerCount('Page.frameNavigated')).toBe(1);
  const closeListenersDuringSetup = control.pageEvents.listenerCount('close');
  await vi.advanceTimersByTimeAsync(25);
  await rejected;
  expect(control.detach).toHaveBeenCalledOnce();
  expect(control.sessionEvents.listenerCount('Page.frameNavigated')).toBe(0);
  expect(control.sessionEvents.listenerCount('Page.frameDetached')).toBe(0);
  expect(control.sessionEvents.listenerCount('close')).toBe(0);
  expect(control.pageEvents.listenerCount('close')).toBe(closeListenersDuringSetup - 1);
});

it('retires an earlier arm and its unmatched event timers before replacing it', async () => {
  vi.useFakeTimers();
  const control = fixture();
  await armPageDialog(control.page, { accept: true, promptText: 'old answer', timeoutMs: 30000 });
  control.sessionEvents.emit('Page.javascriptDialogOpening', {
    frameId: original.id,
    url: original.url,
    type: 'prompt',
    message: 'Old prompt',
  });
  await armPageDialog(control.page, { accept: true, promptText: 'new answer', timeoutMs: 30000 });
  expect(control.detach).toHaveBeenCalledOnce();
  expect(control.sessionEvents.listenerCount('Page.javascriptDialogOpening')).toBe(1);
  const calls = control.send.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1001);
  expect(control.send.mock.calls).toHaveLength(calls);
  const intended = fakeDialog('prompt', 'New prompt');
  open(control, intended.dialog);
  await vi.advanceTimersByTimeAsync(0);
  expect(intended.accept).toHaveBeenCalledExactlyOnceWith('new answer');
  expect(intended.dismiss).not.toHaveBeenCalled();
});

it('does not let late setup replace a newer arm', async () => {
  const control = fixture();
  const obsolete = fixture();
  let provide!: (session: CDPSession) => void;
  control.newCDPSession.mockReturnValueOnce(
    new Promise<CDPSession>((resolve) => {
      provide = resolve;
    }),
  );
  const first = armPageDialog(control.page, { accept: true, promptText: 'old answer', timeoutMs: 30000 });
  const rejected = expect(first).rejects.toThrow('superseded');
  await armPageDialog(control.page, { accept: true, promptText: 'new answer', timeoutMs: 30000 });
  await rejected;
  provide(obsolete.session);
  const intended = fakeDialog('prompt', 'New prompt');
  open(control, intended.dialog);
  await vi.waitFor(() => {
    expect(intended.accept).toHaveBeenCalledExactlyOnceWith('new answer');
    expect(obsolete.detach).toHaveBeenCalledOnce();
  });
});
