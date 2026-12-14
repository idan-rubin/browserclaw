import type { CDPSession, Dialog, Page } from 'playwright-core';

import { newPageCdpSession } from '../cdp-session.js';
import { bumpDialogArmId, ensurePageState, markDialogHandled } from '../page-utils.js';
import { createActionDeadline, raceDeadline } from '../ref-resolver.js';
import type { DialogOptions } from '../types.js';

const DIALOG_SOURCE_PAIR_MS = 1000;
const dialogArms = new WeakMap<Page, { cancel: () => void }>();

interface DialogDocument {
  frameId: string;
  loaderId: string;
  origin: string;
}

interface DialogFrame {
  id: string;
  loaderId: string;
  securityOrigin?: string;
  url: string;
  parentId?: string;
}

interface DialogOpening {
  frameId: string;
  url: string;
  type: string;
  message: string;
}

interface PendingDialog {
  dialog: Dialog;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingOpening {
  opening: DialogOpening;
  timer: ReturnType<typeof setTimeout>;
}

function urlOrigin(value: string): string | undefined {
  return URL.canParse(value) ? new URL(value).origin : undefined;
}

function identifyDocument(frame: DialogFrame): DialogDocument {
  const frameId = frame.id.trim();
  const loaderId = frame.loaderId.trim();
  const origin = urlOrigin(frame.securityOrigin ?? '') ?? urlOrigin(frame.url);
  if (frameId === '' || loaderId === '' || origin === undefined)
    throw new Error('armDialog: could not identify the current browser document.');
  return { frameId, loaderId, origin };
}

async function readDialogDocument(session: CDPSession): Promise<DialogDocument> {
  const { frameTree } = await session.send('Page.getFrameTree');
  return identifyDocument(frameTree.frame);
}

function sameDocument(left: DialogDocument, right: DialogDocument): boolean {
  return left.frameId === right.frameId && left.loaderId === right.loaderId && left.origin === right.origin;
}

function trackDialogDocument(session: CDPSession, page: Page, onInvalidated: () => void) {
  let armed: DialogDocument | undefined;
  let current: DialogDocument | undefined;
  let valid = true;
  const detachedDuringSetup = new Set<string>();
  const invalidate = () => {
    if (!valid) return;
    valid = false;
    onInvalidated();
  };
  const onFrameNavigated = ({ frame }: { frame: DialogFrame }) => {
    if (frame.parentId !== undefined && frame.id !== armed?.frameId) return;
    try {
      current = identifyDocument(frame);
    } catch (error) {
      warnDialogFailure('could not identify a document change', error);
      invalidate();
      return;
    }
    if (armed !== undefined && !sameDocument(armed, current)) invalidate();
  };
  const onFrameDetached = ({ frameId }: { frameId: string }) => {
    if (armed === undefined) detachedDuringSetup.add(frameId);
    else if (frameId === armed.frameId) invalidate();
  };
  session.on('Page.frameNavigated', onFrameNavigated);
  session.on('Page.frameDetached', onFrameDetached);
  session.once('close', invalidate);
  page.once('close', invalidate);
  return {
    bind: (baseline: DialogDocument) => {
      if (
        !valid ||
        detachedDuringSetup.has(baseline.frameId) ||
        (current !== undefined && !sameDocument(baseline, current))
      )
        throw new Error('armDialog: the browser document changed during setup.');
      armed = baseline;
      current = baseline;
      detachedDuringSetup.clear();
    },
    matches: (document: DialogDocument) => valid && current !== undefined && sameDocument(document, current),
    stop: () => {
      valid = false;
      detachedDuringSetup.clear();
      session.off('Page.frameNavigated', onFrameNavigated);
      session.off('Page.frameDetached', onFrameDetached);
      session.off('close', invalidate);
      page.off('close', invalidate);
    },
  };
}

function sourceMatches(
  armed: DialogDocument,
  opening: DialogOpening,
  dialog: Dialog,
  opts: Pick<DialogOptions, 'expectedMessage' | 'expectedType' | 'promptText'>,
): boolean {
  const expectedType = opts.expectedType ?? (opts.promptText === undefined ? undefined : 'prompt');
  return (
    opening.frameId === armed.frameId &&
    urlOrigin(opening.url) === armed.origin &&
    opening.type === dialog.type() &&
    opening.message === dialog.message() &&
    (expectedType === undefined || opening.type === expectedType) &&
    (opts.expectedMessage === undefined || opening.message === opts.expectedMessage)
  );
}

function warnDialogFailure(action: string, error: unknown): void {
  console.warn(`[browserclaw] armDialog ${action}: ${error instanceof Error ? error.message : String(error)}`);
}

async function dismissDialog(dialog: Dialog): Promise<void> {
  markDialogHandled(dialog, 'dismissed');
  try {
    await dialog.dismiss();
  } catch (error) {
    warnDialogFailure('could not dismiss an unauthorized dialog', error);
  }
}

async function detachDialogSession(session: CDPSession): Promise<void> {
  await session.detach().catch((error: unknown) => {
    warnDialogFailure('could not detach its source session', error);
  });
}

export async function armPageDialog(
  page: Page,
  opts: Pick<DialogOptions, 'accept' | 'expectedMessage' | 'expectedType' | 'promptText' | 'timeoutMs'>,
): Promise<void> {
  if (opts.promptText !== undefined && opts.expectedType !== undefined && opts.expectedType !== 'prompt')
    throw new Error('armDialog: promptText requires expectedType "prompt".');

  const deadline = createActionDeadline(opts.timeoutMs ?? 120000);
  const controller = new AbortController();
  const request = {
    cancel: () => {
      controller.abort(new Error('armDialog: superseded by another arm.'));
    },
  };
  dialogArms.get(page)?.cancel();
  dialogArms.set(page, request);
  const state = ensurePageState(page);
  let acquired: CDPSession | undefined;
  let identity: ReturnType<typeof trackDialogDocument> | undefined;
  let endArm = () => {
    controller.abort(new Error('armDialog: the browser document is no longer available.'));
  };
  let armed: DialogDocument;
  try {
    acquired = await raceDeadline(newPageCdpSession(page), deadline, {
      signal: controller.signal,
      onLate: (session) => {
        void detachDialogSession(session);
      },
    });
    identity = trackDialogDocument(acquired, page, () => {
      endArm();
    });
    await raceDeadline(acquired.send('Page.enable'), deadline, { signal: controller.signal });
    armed = await raceDeadline(readDialogDocument(acquired), deadline, { signal: controller.signal });
    identity.bind(armed);
    controller.signal.throwIfAborted();
  } catch (error) {
    if (dialogArms.get(page) === request) dialogArms.delete(page);
    identity?.stop();
    if (acquired) void detachDialogSession(acquired);
    throw error;
  }

  const session = acquired;
  const trackedDocument = identity;
  state.armIdDialog = bumpDialogArmId(state);
  const armId = state.armIdDialog;
  const dialogs: PendingDialog[] = [];
  const openings: PendingOpening[] = [];
  let active = true;
  let draining = false;

  const isCurrent = () => active && state.armIdDialog === armId;
  const dismissUnpairedOpening = (pending: PendingOpening) => {
    if (!isCurrent()) return;
    const index = openings.indexOf(pending);
    if (index < 0) return;
    openings.splice(index, 1);
    void session.send('Page.handleJavaScriptDialog', { accept: false }).catch((error: unknown) => {
      warnDialogFailure('could not dismiss an unattributed dialog', error);
    });
  };
  const dismissUnpairedDialog = (pending: PendingDialog) => {
    if (!isCurrent()) return;
    const index = dialogs.indexOf(pending);
    if (index < 0) return;
    dialogs.splice(index, 1);
    void dismissDialog(pending.dialog);
  };
  const resetArm = () => {
    if (!active) return;
    active = false;
    controller.abort(new Error('armDialog: the arm has ended.'));
    if (dialogArms.get(page) === request) dialogArms.delete(page);
    clearTimeout(lifetimeTimer);
    page.off('dialog', onDialog);
    session.off('Page.javascriptDialogOpening', onOpening);
    trackedDocument.stop();
    if (state.armIdDialog === armId) state.armIdDialog = 0;
    const unpairedOpenings = openings.splice(0);
    for (const pending of unpairedOpenings) clearTimeout(pending.timer);
    if (unpairedOpenings.length > 0)
      void session.send('Page.handleJavaScriptDialog', { accept: false }).catch((error: unknown) => {
        warnDialogFailure('could not dismiss an unattributed dialog', error);
      });
    for (const pending of dialogs.splice(0)) {
      clearTimeout(pending.timer);
      void dismissDialog(pending.dialog);
    }
    void detachDialogSession(session);
  };
  const drain = async () => {
    if (draining || !isCurrent()) return;
    draining = true;
    try {
      while (isCurrent() && dialogs.length > 0 && openings.length > 0) {
        const pendingDialog = dialogs.shift();
        const pendingOpening = openings.shift();
        if (!pendingDialog || !pendingOpening) break;
        clearTimeout(pendingDialog.timer);
        clearTimeout(pendingOpening.timer);
        // Chromium flushes document events before dialogs; renderer queries can stall while a dialog is open.
        if (
          !isCurrent() ||
          !trackedDocument.matches(armed) ||
          !sourceMatches(armed, pendingOpening.opening, pendingDialog.dialog, opts)
        ) {
          await dismissDialog(pendingDialog.dialog);
          continue;
        }
        markDialogHandled(pendingDialog.dialog, opts.accept ? 'accepted' : 'dismissed');
        try {
          if (opts.accept) await pendingDialog.dialog.accept(opts.promptText);
          else await pendingDialog.dialog.dismiss();
        } catch (error) {
          warnDialogFailure('could not handle the authorized dialog', error);
        } finally {
          resetArm();
        }
      }
    } finally {
      draining = false;
      if (isCurrent() && dialogs.length > 0 && openings.length > 0) void drain();
    }
  };
  const onDialog = (dialog: Dialog) => {
    if (!isCurrent()) {
      resetArm();
      return;
    }
    const pending = { dialog, timer: undefined as unknown as ReturnType<typeof setTimeout> };
    pending.timer = setTimeout(() => {
      dismissUnpairedDialog(pending);
    }, DIALOG_SOURCE_PAIR_MS);
    pending.timer.unref();
    dialogs.push(pending);
    void drain();
  };
  const onOpening = (opening: DialogOpening) => {
    if (!isCurrent()) {
      resetArm();
      return;
    }
    const pending = { opening, timer: undefined as unknown as ReturnType<typeof setTimeout> };
    pending.timer = setTimeout(() => {
      dismissUnpairedOpening(pending);
    }, DIALOG_SOURCE_PAIR_MS);
    pending.timer.unref();
    openings.push(pending);
    void drain();
  };
  endArm = resetArm;
  request.cancel = resetArm;
  page.on('dialog', onDialog);
  session.on('Page.javascriptDialogOpening', onOpening);
  const lifetimeTimer = setTimeout(resetArm, deadline.remaining());
  lifetimeTimer.unref();
}
