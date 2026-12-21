import type { Frame, Locator, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';
import type { RoleRefInfo, SnapshotOptions } from '../types.js';

import { markNativeRefs, withNativeSnapshotRoot } from './native-markers.js';
import { buildNativeRoleSnapshot, readScopedAXNodes, type NativeRoleSnapshot } from './native-tree.js';
import {
  scrubAXMetadata,
  redactAXNodesInsideSensitiveField,
  redactSensitiveAXNodeValues,
} from './sensitive-field-values.js';
import { withStableFieldSensitivity } from './sensitivity-guard.js';

/** Keep root resolution, AX capture, and marker binding on one owned native session. */
export async function captureNativeRoleSnapshot(opts: {
  page: Page;
  sensitiveValues: Set<string>;
  frame?: Frame;
  locator: Locator;
  selectorFrame?: Frame;
  remaining: () => number;
  assertCurrent: () => void;
  options?: Pick<SnapshotOptions, 'interactive' | 'compact' | 'maxDepth'>;
  assignRef: (backendNodeId: number, info: RoleRefInfo) => string;
  /** Markers of earlier captures in this document that must survive the clear. */
  keep: () => { ref: string; backendDOMNodeId: number }[];
  /** Earlier refs whose element could not take its marker again. */
  onLost: (refs: string[]) => void;
}): Promise<NativeRoleSnapshot> {
  const root = await opts.locator.elementHandle({ timeout: opts.remaining() });
  let captureOwnsRoot = false;
  try {
    if (opts.selectorFrame && (await root.ownerFrame()) !== opts.selectorFrame)
      throw new Error('Snapshot selector crossed a frame boundary. Select the frame explicitly.');
    return await withPlaywrightPageCdpSession(
      opts.page,
      async (session) => {
        opts.assertCurrent();
        captureOwnsRoot = true;
        try {
          return await withNativeSnapshotRoot({
            root,
            session,
            assertCurrent: opts.assertCurrent,
            run: async (rootBackendNodeId) => {
              await session.send('Accessibility.enable');
              const nodes = await withStableFieldSensitivity(
                session,
                opts.remaining(),
                async () => {
                  const nodes = await readScopedAXNodes(session, rootBackendNodeId);
                  await redactSensitiveAXNodeValues(session, nodes);
                  await redactAXNodesInsideSensitiveField(session, nodes, rootBackendNodeId);
                  return nodes;
                },
                opts.page,
                opts.sensitiveValues,
              );
              scrubAXMetadata(nodes, opts.sensitiveValues);
              opts.assertCurrent();
              const captured = buildNativeRoleSnapshot(nodes, rootBackendNodeId, opts.options, opts.assignRef);
              const keep = opts.keep();
              const marked = await markNativeRefs({
                session,
                rootBackendNodeId,
                refs: captured.backendRefs,
                keep,
                assertCurrent: opts.assertCurrent,
              });
              if (captured.backendRefs.some(({ ref }) => !marked.has(ref)))
                throw new Error('Snapshot controls changed before refs were bound; retry.');
              const lost = keep.filter(({ ref }) => !marked.has(ref)).map(({ ref }) => ref);
              if (lost.length > 0) opts.onLost(lost);
              return captured;
            },
          });
        } finally {
          root.dispose().catch(() => undefined);
        }
      },
      opts.remaining(),
      opts.frame,
    );
  } finally {
    // A timed-out CDP callback still needs the handle to remove its marker.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Ownership changes in the async callback.
    if (!captureOwnsRoot) root.dispose().catch(() => undefined);
  }
}
