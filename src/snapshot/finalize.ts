import type { RoleRefs, SnapshotResult, SnapshotStats } from '../types.js';

import { checkSnapshotRefs, checkSnapshotText } from './capture-budget.js';
import { getRoleSnapshotStats, parseSnapshotLine } from './ref-map.js';

const TRUNCATION_MARKER = '[...TRUNCATED - page too large]';

function normalizeSnapshotBudget(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : Infinity;
}

/** Budget the complete, enriched output and publish only refs on complete visible lines. */
export function finalizeSnapshot(
  snapshot: string,
  refs: RoleRefs,
  maxChars?: number,
  limit?: number,
): SnapshotResult & { stats: SnapshotStats } {
  checkSnapshotText(snapshot);
  checkSnapshotRefs(refs);
  const chars = normalizeSnapshotBudget(maxChars);
  const nodes = normalizeSnapshotBudget(limit);
  const lines = snapshot.split('\n');
  let nodeCount = 0;
  const firstOmitted =
    nodes < lines.length ? lines.findIndex((line) => parseSnapshotLine(line) !== null && ++nodeCount > nodes) : -1;
  const truncated = firstOmitted >= 0 || snapshot.length > chars;
  let visibleLines = lines;
  if (truncated) {
    const marker = chars >= TRUNCATION_MARKER.length ? TRUNCATION_MARKER : '…';
    visibleLines = [];
    let length = 0;
    for (const line of lines) {
      if (visibleLines.length === firstOmitted) break;
      const added = line.length + (visibleLines.length ? 1 : 0);
      if (length + added + 2 + marker.length > chars) break;
      visibleLines.push(line);
      length += added;
    }
    snapshot = visibleLines.length ? `${visibleLines.join('\n')}\n\n${marker}` : marker;
  }
  const visibleRefs = new Set(visibleLines.map((line) => parseSnapshotLine(line)?.ref).filter(Boolean));
  const filtered = Object.fromEntries(Object.entries(refs).filter(([ref]) => visibleRefs.has(ref)));
  return {
    snapshot,
    refs: filtered,
    stats: getRoleSnapshotStats(snapshot, filtered),
    ...(truncated ? { truncated: true } : {}),
  };
}
