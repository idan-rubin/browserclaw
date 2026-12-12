import type { Page } from 'playwright-core';

/**
 * The backend node ids of a page's password fields, by the document that holds them, so a document its
 * frame shows again, as after going back, finds its fields.
 * Held on this side only, so no page script can reach it; an id does not keep its node alive.
 */
export type PasswordFieldMemory = Map<string, Set<number>>;

const DOCUMENTS_KEPT = 32;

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
  const ids = memory.get(document);
  if (!ids) return [];
  // A document in use moves to the end, so the one dropped at the limit is the one shown longest ago.
  memory.delete(document);
  memory.set(document, ids);
  return [...ids];
}

export function rememberPasswordField(memory: PasswordFieldMemory, frame: string, loaderId: string, id: number): void {
  const document = documentKey(frame, loaderId);
  const ids = memory.get(document);
  if (ids) {
    ids.add(id);
    return;
  }
  memory.set(document, new Set([id]));
  if (memory.size <= DOCUMENTS_KEPT) return;
  const oldest = memory.keys().next();
  if (oldest.done !== true) memory.delete(oldest.value);
}

export function forgetPasswordField(memory: PasswordFieldMemory, frame: string, loaderId: string, id: number): void {
  const document = documentKey(frame, loaderId);
  const ids = memory.get(document);
  if (ids?.delete(id) === true && ids.size === 0) memory.delete(document);
}
