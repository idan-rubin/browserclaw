import type { Frame, JSHandle } from 'playwright-core';

import { PASSWORD_FIELD_MARKER_ATTRIBUTE, PASSWORD_FIELD_SELECTOR } from './field-descriptor.js';

const KNOWN_PASSWORD_FIELD_SELECTOR = `${PASSWORD_FIELD_SELECTOR}, input[${PASSWORD_FIELD_MARKER_ATTRIBUTE}]`;

// Held from this side, outside the page's DOM, so a page that drops the mark from a field does not unmask it.
const fieldsByFrame = new WeakMap<Frame, JSHandle<Set<Element>>>();

export function remembersPasswordFields(frame: Frame): boolean {
  return fieldsByFrame.has(frame);
}

async function markFrame(frame: Frame): Promise<void> {
  const fields = fieldsByFrame.get(frame) ?? (await frame.evaluateHandle(() => new Set<Element>()));
  fieldsByFrame.set(frame, fields);
  try {
    await frame.locator(KNOWN_PASSWORD_FIELD_SELECTOR).evaluateAll(
      (found, { fields, marker }) => {
        for (const field of found) fields.add(field);
        for (const field of fields) if (!field.hasAttribute(marker)) field.setAttribute(marker, '');
      },
      { fields, marker: PASSWORD_FIELD_MARKER_ATTRIBUTE },
    );
  } catch (error) {
    // The fields belong to a document the frame no longer shows.
    fieldsByFrame.delete(frame);
    await fields.dispose().catch(() => undefined);
    throw error;
  }
}

/** Mark every password field of the frames, and every field that was one at an earlier call. */
export async function markPasswordFields(frames: Frame[], timeoutMs: number): Promise<void> {
  if (frames.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(frames.map(markFrame)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
