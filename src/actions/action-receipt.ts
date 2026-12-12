import type { Page } from 'playwright-core';

import {
  discardUnpairedPopupsSince,
  hasUnpairedPopupSince,
  popupMarkForState,
  popupsForState,
  type PopupMark,
} from '../cdp-network-log.js';
import { filterObservations, type ObservationPolicy } from '../observation-policy.js';
import { dialogsSince, getPageState } from '../page-utils.js';
import type { ActionReceipt } from '../types.js';

import { watchUnarmedFileChooser } from './file-chooser-watch.js';

const POPUP_PAIRING_CAP_MS = 250;
const POPUP_PAIRING_POLL_MS = 5;

export interface ActionReceiptRecorder {
  /** Read what the browser reported since the recorder started; waits up to 250 ms for a popup's tab to attach. */
  finish: () => Promise<ActionReceipt>;
  /** Stop watching without building a receipt. Safe to call after finish. */
  stop: () => void;
}

// Adapted from ego lite (MIT): src/page-model.ts
/** Start recording popups, dialogs and (optionally) unarmed file choosers for one action on `page`. */
export function recordActionReceipt(
  page: Page,
  opts: ObservationPolicy & { fileChooser?: string },
): ActionReceiptRecorder {
  // Every page an action resolves already has its state; without one there is nothing recorded to read.
  const state = getPageState(page);
  const popupMark: PopupMark | undefined = state ? popupMarkForState(state) : undefined;
  const dialogSeq = state?.dialogSeq ?? 0;
  const chooser =
    state && opts.fileChooser !== undefined ? watchUnarmedFileChooser(page, state, opts.fileChooser) : undefined;
  return {
    finish: async () => {
      if (!state || !popupMark) return {};
      const deadline = Date.now() + POPUP_PAIRING_CAP_MS;
      while (hasUnpairedPopupSince(state, popupMark) && Date.now() < deadline && !page.isClosed())
        await new Promise((resolve) => setTimeout(resolve, POPUP_PAIRING_POLL_MS));
      discardUnpairedPopupsSince(state, popupMark);
      const fileChoosers = chooser?.stop() ?? [];
      const popups = popupsForState(state, popupMark);
      const recorded = dialogsSince(state, dialogSeq);
      const dialogs = recorded.length
        ? (await filterObservations(recorded, opts)).map(({ type, message, handled, by }) => ({
            type,
            message,
            handled,
            by,
          }))
        : [];
      return {
        ...(popups.length > 0 ? { popups } : {}),
        ...(dialogs.length > 0 ? { dialogs } : {}),
        ...(fileChoosers.length > 0 ? { fileChoosers } : {}),
      };
    },
    stop: () => {
      chooser?.stop();
      if (state && popupMark) discardUnpairedPopupsSince(state, popupMark);
    },
  };
}

/** True when the receipt carries anything. */
export function isNonEmptyReceipt(receipt: ActionReceipt | undefined): receipt is ActionReceipt {
  return (
    receipt !== undefined &&
    (receipt.popups !== undefined || receipt.dialogs !== undefined || receipt.fileChoosers !== undefined)
  );
}
