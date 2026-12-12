import type { Page } from 'playwright-core';

/**
 * The backend node ids of a page's password fields, by the document that holds them, so a document its
 * frame shows again, as after going back, finds its fields.
 * Held on this side only, so no page script can reach it; an id does not keep its node alive.
 */
export type PasswordFieldMemory = Map<string, { frame: string; loaderId: string; ids: Set<number> }>;

const HISTORY_LIMIT = 32;

const memoryByPage = new WeakMap<Page, PasswordFieldMemory>();

const documentKey = (frame: string, loaderId: string): string => `${frame} ${loaderId}`;

export function passwordFieldMemory(page: Page): PasswordFieldMemory {
  let memory = memoryByPage.get(page);
  if (!memory) {
    memory = new Map();
    memoryByPage.set(page, memory);
  }
  return memory;
}

export function remembersPasswordFields(page: Page): boolean {
  return (memoryByPage.get(page)?.size ?? 0) > 0;
}

export function rememberedPasswordFields(memory: PasswordFieldMemory, frame: string, loaderId: string): number[] {
  const document = documentKey(frame, loaderId);
  const entry = memory.get(document);
  if (!entry) return [];
  // A document in use moves to the end, so the one dropped at the limit is the one shown longest ago.
  memory.delete(document);
  memory.set(document, entry);
  return [...entry.ids];
}

export function rememberPasswordField(memory: PasswordFieldMemory, frame: string, loaderId: string, id: number): void {
  const document = documentKey(frame, loaderId);
  const ids = memory.get(document)?.ids;
  if (ids) {
    ids.add(id);
    return;
  }
  memory.set(document, { frame, loaderId, ids: new Set([id]) });
}

export function trimPasswordHistory(
  memory: PasswordFieldMemory,
  documents: ReadonlyMap<string, string>,
  page: Page,
): void {
  if (memory.size <= HISTORY_LIMIT) return;
  const complete = documents.size === page.frames().length;
  const inactive: string[] = [];
  // A partial renderer tree cannot tell us whether an unseen frame is still active.
  for (const [key, entry] of memory) {
    const current = documents.get(entry.frame);
    if (current === undefined ? complete : current !== entry.loaderId) inactive.push(key);
  }
  for (let i = 0; i < inactive.length - HISTORY_LIMIT; i++) memory.delete(inactive[i]);
}

export function forgetPasswordField(memory: PasswordFieldMemory, frame: string, loaderId: string, id: number): void {
  const document = documentKey(frame, loaderId);
  const ids = memory.get(document)?.ids;
  if (ids?.delete(id) === true && ids.size === 0) memory.delete(document);
}
