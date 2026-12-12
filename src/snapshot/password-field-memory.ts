import type { Page } from 'playwright-core';

interface DocumentFields {
  loaderId: string;
  ids: Set<number>;
}

/**
 * The backend node ids of a page's password fields, by frame, for the document each frame shows.
 * Held on this side only, so no page script can reach it; an id does not keep its node alive.
 */
export type PasswordFieldMemory = Map<string, DocumentFields>;

const memoryByPage = new WeakMap<Page, PasswordFieldMemory>();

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
  const fields = memory.get(frame);
  if (fields?.loaderId === loaderId) return [...fields.ids];
  memory.delete(frame);
  return [];
}

export function rememberPasswordField(memory: PasswordFieldMemory, frame: string, loaderId: string, id: number): void {
  const fields = memory.get(frame);
  if (fields?.loaderId === loaderId) fields.ids.add(id);
  else memory.set(frame, { loaderId, ids: new Set([id]) });
}

export function forgetPasswordField(memory: PasswordFieldMemory, frame: string, id: number): void {
  const fields = memory.get(frame);
  if (fields?.ids.delete(id) === true && fields.ids.size === 0) memory.delete(frame);
}
