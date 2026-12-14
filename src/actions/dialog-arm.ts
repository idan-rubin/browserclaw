import type { CDPSession, Dialog, ElementHandle, Page } from 'playwright-core';

import { newPageCdpSession } from '../cdp-session.js';
import { StaleRefError } from '../errors.js';
import { bumpDialogArmId, ensurePageState, markDialogHandled } from '../page-utils.js';
import {
  type ActionDeadline,
  createActionDeadline,
  parseRoleRef,
  raceDeadline,
  refRegistryFor,
  resolveRefLocator,
} from '../ref-resolver.js';
import type { DialogOptions } from '../types.js';

import { frameDocument, type LoadedDocument } from './frame-origin.js';

const DIALOG_SOURCE_PAIR_MS = 1000;
const dialogArms = new WeakMap<Page, { cancel: () => void }>();

interface DialogDocument {
  frameId: string;
  loaderId: string;
  origin: string;
  inheritedUrl?: string;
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

async function releaseFrameRef(handle: ElementHandle): Promise<void> {
  await handle.dispose().catch((error: unknown) => {
    warnDialogFailure('could not release the frame ref', error);
  });
}

async function resolveDialogFrame(
  page: Page,
  ref: string,
  deadline: ActionDeadline,
  signal: AbortSignal,
): Promise<LoadedDocument> {
  const id = parseRoleRef(ref);
  if (id === null) throw new Error('armDialog: frameRef must be an eN ref from a snapshot.');
  const { locator, info } = await resolveRefLocator(page, id, { deadline, signal });
  const registry = refRegistryFor(page);
  const entry = registry.entry(id);
  if (entry?.active !== true) throw registry.staleError(id);
  const doc = registry.document(entry.frame, entry.epoch);
  if (!doc) throw new StaleRefError(id, undefined, 'document-replaced');
  const handle = await raceDeadline(locator.elementHandle({ timeout: deadline.remaining() }), deadline, {
    signal,
    onLate: (late) => {
      void releaseFrameRef(late);
    },
  });
  try {
    const frame =
      info?.role === 'iframe' ? await raceDeadline(handle.contentFrame(), deadline, { signal }) : entry.frame;
    if (!frame || frame === page.mainFrame()) throw new Error('armDialog: frameRef must identify an iframe.');
    const loaded = await raceDeadline(frameDocument(frame, deadline.remaining()), deadline, { signal });
    if (!loaded || frame.isDetached()) throw new StaleRefError(id, undefined, 'frame-detached');
    const current = await raceDeadline(
      handle.evaluate(
        (node, captured) => node.isConnected && node.ownerDocument === captured && captured === document,
        doc,
      ),
      deadline,
      { signal },
    );
    if (!current) throw new StaleRefError(id, undefined, 'document-replaced');
    return loaded;
  } finally {
    await releaseFrameRef(handle);
  }
}

async function readDialogDocument(session: CDPSession, selected?: LoadedDocument): Promise<DialogDocument> {
  const { frameTree } = await session.send('Page.getFrameTree');
  if (!selected) return identifyDocument(frameTree.frame);
  const nodes = [...(frameTree.childFrames ?? [])];
  for (const node of nodes) {
    if (node.frame.id === selected.frameId && node.frame.loaderId === selected.id) {
      const document = identifyDocument(node.frame);
      // Chromium reports no URL origin for inline documents. The isolated world supplies their inherited origin.
      if (node.frame.url === 'about:srcdoc' || node.frame.url === 'about:blank') {
        if (selected.origin === 'null' || (document.origin !== 'null' && document.origin !== selected.origin)) break;
        return { ...document, origin: selected.origin, inheritedUrl: node.frame.url };
      }
      if (document.origin === selected.origin) return document;
      break;
    }
    nodes.push(...(node.childFrames ?? []));
  }
  throw new Error('armDialog: could not verify the selected frame document.');
}

function sameDocument(left: DialogDocument, right: DialogDocument): boolean {
  return left.frameId === right.frameId && left.loaderId === right.loaderId && left.origin === right.origin;
}

function trackDialogDocument(session: CDPSession, page: Page, onInvalidated: () => void, frameId?: string) {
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
    if (frame.parentId !== undefined && frame.id !== (armed?.frameId ?? frameId)) return;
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

function dialogMismatch(
  armed: DialogDocument,
  opening: DialogOpening,
  dialog: Dialog,
  opts: Pick<DialogOptions, 'expectedMessage' | 'expectedType' | 'promptText'>,
): string | undefined {
  if (opening.frameId !== armed.frameId)
    return 'from a different frame. To handle an iframe dialog, set frameRef to the snapshot ref of the iframe or a control inside it.';
  const sameOrigin =
    armed.inheritedUrl === undefined ? urlOrigin(opening.url) === armed.origin : opening.url === armed.inheritedUrl;
  if (!sameOrigin) return 'whose origin did not match the armed document.';
  if (opening.type !== dialog.type() || opening.message !== dialog.message())
    return 'whose browser events did not agree.';
  const expectedType = opts.expectedType ?? (opts.promptText === undefined ? undefined : 'prompt');
  if (expectedType !== undefined && opening.type !== expectedType) return 'that did not match expectedType.';
  if (opts.expectedMessage !== undefined && opening.message !== opts.expectedMessage)
    return 'that did not match expectedMessage.';
  return undefined;
}

function warnDialogFailure(action: string, error: unknown): void {
  console.warn(`[browserclaw] armDialog ${action}: ${error instanceof Error ? error.message : String(error)}`);
}

async function dismissDialog(dialog: Dialog, mismatch?: string): Promise<void> {
  markDialogHandled(dialog, 'dismissed');
  try {
    await dialog.dismiss();
  } catch {
    console.warn(`[browserclaw] armDialog could not dismiss a dialog ${mismatch ?? 'without a verified source.'}`);
    return;
  }
  if (mismatch !== undefined) console.warn(`[browserclaw] armDialog dismissed a dialog ${mismatch}`);
}

async function detachDialogSession(session: CDPSession): Promise<void> {
  await session.detach().catch((error: unknown) => {
    warnDialogFailure('could not detach its source session', error);
  });
}

export async function armPageDialog(page: Page, opts: DialogOptions): Promise<void> {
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
    const selected =
      opts.frameRef === undefined
        ? undefined
        : await resolveDialogFrame(page, opts.frameRef, deadline, controller.signal);
    acquired = await raceDeadline(newPageCdpSession(page), deadline, {
      signal: controller.signal,
      onLate: (session) => {
        void detachDialogSession(session);
      },
    });
    identity = trackDialogDocument(
      acquired,
      page,
      () => {
        endArm();
      },
      selected?.frameId,
    );
    await raceDeadline(acquired.send('Page.enable'), deadline, { signal: controller.signal });
    armed = await raceDeadline(readDialogDocument(acquired, selected), deadline, { signal: controller.signal });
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
        const mismatch =
          isCurrent() && trackedDocument.matches(armed)
            ? dialogMismatch(armed, pendingOpening.opening, pendingDialog.dialog, opts)
            : 'from a document that is no longer armed.';
        if (mismatch !== undefined) {
          await dismissDialog(pendingDialog.dialog, mismatch);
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
