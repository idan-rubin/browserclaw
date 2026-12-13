import { EventEmitter } from 'node:events';

import type { CDPSession, Dialog, Page } from 'playwright-core';
import { afterEach, expect, it, vi } from 'vitest';

import { armPageDialog } from './dialog-arm.js';

afterEach(() => vi.useRealTimers());

const original = {
  id: 'main-frame',
  loaderId: 'trusted-document',
  securityOrigin: 'https://app.example',
  url: 'https://app.example/form',
};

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
});

it('rejects a replacement document even when its navigation event is delayed', async () => {
  const control = fixture();
  const replacement = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  control.setFrame({ ...original, loaderId: 'replacement-document' });
  open(control, replacement.dialog);
  await vi.waitFor(() => {
    expect(replacement.dismiss).toHaveBeenCalledOnce();
  });
  expect(replacement.accept).not.toHaveBeenCalled();
  control.pageEvents.emit('close');
});

it('cancels the arm when the top-level document navigates', async () => {
  const control = fixture();
  const replacement = fakeDialog('prompt', 'Your name?');
  await armPageDialog(control.page, {
    accept: true,
    promptText: 'private answer',
    timeoutMs: 30000,
  });
  control.sessionEvents.emit('Page.frameNavigated', {
    frame: { ...original, loaderId: 'replacement-document' },
  });
  control.pageEvents.emit('dialog', replacement.dialog);
  await vi.waitFor(() => {
    expect(replacement.dismiss).toHaveBeenCalledOnce();
  });
  expect(replacement.accept).not.toHaveBeenCalled();
  expect(control.detach).toHaveBeenCalledOnce();
});

it('requires prompt type and an expected message before sending prompt text', async () => {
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
