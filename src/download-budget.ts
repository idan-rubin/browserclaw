import type { Download } from 'playwright-core';

import type { LaunchOptions } from './types.js';

type Limits = Pick<LaunchOptions, 'maxDownloadBytes' | 'maxTotalDownloadBytes'>;

export class DownloadLimitError extends Error {}

export function createDownloadBudget({
  maxDownloadBytes = 100 * 1024 ** 2,
  maxTotalDownloadBytes = 512 * 1024 ** 2,
}: Limits = {}) {
  for (const [key, limit] of Object.entries({ maxDownloadBytes, maxTotalDownloadBytes })) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(key + ' must be a non-negative safe integer');
  }
  let total = 0;
  return () => {
    let charged = 0;
    return (bytes: number) => {
      if (bytes <= charged) return;
      if (!Number.isSafeInteger(bytes) || bytes > maxDownloadBytes)
        throw new DownloadLimitError('Download exceeds maxDownloadBytes');
      if (bytes - charged > maxTotalDownloadBytes - total)
        throw new DownloadLimitError('Downloads exceed maxTotalDownloadBytes');
      total += bytes - charged;
      charged = bytes;
    };
  };
}

export type DownloadBudget = ReturnType<typeof createDownloadBudget>;

const claimed = new WeakSet();

export function claimDownload(download: Download): void {
  claimed.add(download);
}

export function discardUnclaimedDownload(download: Download): void {
  // The page and context receive the same event during one dispatch.
  queueMicrotask(() => {
    if (!claimed.has(download)) discardDownload(download);
  });
}

export function discardDownload(download: Download): void {
  void download
    .cancel()
    .catch((error: unknown) => {
      console.warn('[browserclaw] could not cancel unclaimed download', error);
    })
    .then(() => download.delete())
    .catch((error: unknown) => {
      console.warn('[browserclaw] could not remove unclaimed download', error);
    });
}

export class DownloadProgress {
  private bytes = 0;
  private readonly listeners = new Set<(bytes: number) => void>();

  report(bytes: number): void {
    this.bytes = Math.max(bytes, this.bytes);
    for (const listener of this.listeners) listener(this.bytes);
  }

  subscribe(listener: (bytes: number) => void): () => void {
    this.listeners.add(listener);
    listener(this.bytes);
    return () => this.listeners.delete(listener);
  }
}
