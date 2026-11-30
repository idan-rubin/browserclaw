import type { CDPSession, Page } from 'playwright-core';

import { withPlaywrightPageCdpSession } from '../connection.js';

export class SnapshotFormChangedError extends Error {}

class SnapshotTreeChangedError extends SnapshotFormChangedError {
  constructor() {
    super('The form changed during snapshot redaction. Take a fresh snapshot.');
  }
}

interface SensitivityState {
  sensitivityChanged: boolean;
}

async function retryChangedTree<T>(run: (state: SensitivityState) => Promise<T>): Promise<T> {
  const state = { sensitivityChanged: false };
  try {
    return await run(state);
  } catch (error) {
    if (state.sensitivityChanged || !(error instanceof SnapshotTreeChangedError)) throw error;
    return await run(state);
  }
}

// Chromium sends DOM mutations for nodes that this session has requested, including shadow trees.
async function observeFieldSensitivity<T>(
  session: CDPSession,
  sensitivity: SensitivityState,
  capture: () => Promise<T>,
): Promise<T> {
  const state = { changed: false };
  const invalidate = () => {
    state.changed = true;
  };
  const onAttribute = ({ name }: { name: string }) => {
    if (['type', 'autocomplete'].includes(name.toLowerCase())) sensitivity.sensitivityChanged = true;
  };
  const treeEvents = [
    'DOM.documentUpdated',
    'DOM.childNodeInserted',
    'DOM.childNodeRemoved',
    'DOM.childNodeCountUpdated',
    'DOM.shadowRootPushed',
    'DOM.shadowRootPopped',
    'DOM.distributedNodesUpdated',
  ] as const;
  session.on('DOM.attributeModified', onAttribute);
  session.on('DOM.attributeRemoved', onAttribute);
  for (const event of treeEvents) session.on(event, invalidate);
  try {
    await session.send('DOM.getDocument', { depth: -1, pierce: true });
    const result = await capture();
    // Flush renderer notifications through the same session before publishing an earlier field value.
    await session.send('Runtime.evaluate', { expression: '0' });
    if (sensitivity.sensitivityChanged)
      throw new SnapshotFormChangedError('Field sensitivity changed during the snapshot. Take a fresh snapshot.');
    if (state.changed) throw new SnapshotTreeChangedError();
    return result;
  } finally {
    session.off('DOM.attributeModified', onAttribute);
    session.off('DOM.attributeRemoved', onAttribute);
    for (const event of treeEvents) session.off(event, invalidate);
  }
}

export function withStableFieldSensitivity<T>(session: CDPSession, capture: () => Promise<T>): Promise<T> {
  return retryChangedTree((state) => observeFieldSensitivity(session, state, capture));
}

/** Playwright composes AI text from every frame, including frames in separate renderer processes. */
export async function withPageFieldSensitivity<T>(
  page: Page,
  timeoutMs: number,
  capture: () => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  return await retryChangedTree(async (sensitivity) => {
    const frames = page.frames();
    const guardedTargets = new Set<string>();
    const guard = async (index: number): Promise<T> => {
      const frame = frames.at(index);
      if (!frame) return await capture();
      const guarded = await withPlaywrightPageCdpSession(
        page,
        async (session) => {
          if (frames.length > 1) {
            const { targetInfo } = await session.send('Target.getTargetInfo');
            if (guardedTargets.has(targetInfo.targetId)) return undefined;
            guardedTargets.add(targetInfo.targetId);
          }
          return { result: await observeFieldSensitivity(session, sensitivity, () => guard(index + 1)) };
        },
        Math.max(1, Math.ceil(deadline - performance.now())),
        frame,
      );
      return guarded === undefined ? await guard(index + 1) : guarded.result;
    };
    const state = { framesChanged: false };
    const onFrameChanged = () => {
      state.framesChanged = true;
    };
    page.on('frameattached', onFrameChanged);
    page.on('framedetached', onFrameChanged);
    try {
      const result = await guard(0);
      if (state.framesChanged) throw new SnapshotTreeChangedError();
      return result;
    } finally {
      page.off('frameattached', onFrameChanged);
      page.off('framedetached', onFrameChanged);
    }
  });
}
