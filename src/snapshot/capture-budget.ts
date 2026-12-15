import { AsyncLocalStorage } from 'node:async_hooks';

import type { RoleRefs } from '../types.js';

import type { DomEnrichedElement } from './dom-enrichment.js';
import type { AXNode } from './native-tree.js';

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_NODES = 200_000;
const active = new AsyncLocalStorage<{ bytes: number; nodes: number }>();

export function withinSnapshotBudget<T>(run: () => Promise<T>): Promise<T> {
  return active.run({ bytes: 24 * 1024 * 1024, nodes: 500_000 }, run);
}

export function chargeSnapshot(bytes: number, nodes: number): void {
  const budget = active.getStore();
  if (bytes > MAX_TEXT_BYTES || nodes > MAX_NODES || (budget && (bytes > budget.bytes || nodes > budget.nodes)))
    throw new Error('Snapshot exceeds the capture size limit.');
  if (budget) {
    budget.bytes -= bytes;
    budget.nodes -= nodes;
  }
}

export function checkSnapshotText(text: string): void {
  const bytes = Buffer.byteLength(text);
  let lines = 1;
  if (bytes <= MAX_TEXT_BYTES) {
    for (let i = text.indexOf('\n'); i !== -1 && lines <= MAX_NODES; i = text.indexOf('\n', i + 1)) lines++;
  }
  chargeSnapshot(bytes, lines);
}

export function checkSnapshotNodes(nodes: AXNode[]): void {
  if (nodes.length > MAX_NODES) throw new Error('Snapshot exceeds the capture node limit.');
  let bytes = 0;
  for (const node of nodes) {
    for (const field of [node.name, node.description, node.value, node.role]) {
      if (typeof field?.value === 'string') bytes += Buffer.byteLength(field.value);
    }
  }
  chargeSnapshot(bytes, nodes.length);
}

export function checkSnapshotRefs(refs: RoleRefs): void {
  let bytes = 0;
  let count = 0;
  for (const key in refs) {
    const ref = refs[key];
    bytes +=
      Buffer.byteLength(key) +
      Buffer.byteLength(ref.role) +
      Buffer.byteLength(ref.name ?? '') +
      Buffer.byteLength(ref.selector ?? '') +
      Buffer.byteLength(ref.loc ?? '');
    count++;
  }
  chargeSnapshot(bytes, count);
}

export function checkEnrichment(elements: DomEnrichedElement[]): void {
  let bytes = 0;
  for (const el of elements) {
    bytes +=
      Buffer.byteLength(el.ref) +
      Buffer.byteLength(el.tagName) +
      Buffer.byteLength(el.id) +
      Buffer.byteLength(el.explicitRole ?? '') +
      Buffer.byteLength(el.inputType ?? '') +
      Buffer.byteLength(el.autocomplete ?? '');
    for (const attr of el.dataAttrs) bytes += Buffer.byteLength(attr.name) + Buffer.byteLength(attr.value);
  }
  chargeSnapshot(bytes, elements.length);
}

export function checkSnapshotValues(values: string[]): void {
  chargeSnapshot(
    values.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0),
    values.length,
  );
}
