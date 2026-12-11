import { getPageForTargetId, ensurePageState, normalizeTimeoutMs } from '../connection.js';
import type { SsrfPolicy } from '../types.js';

import { withAllowedVisualCapture } from './visual-policy.js';

const PDF_TIMEOUT_MS = 30000;
const PDF_MAX_BYTES = 64 * 1024 * 1024;

export async function pdfViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  timeoutMs?: number;
  maxBytes?: number;
  ssrfPolicy?: SsrfPolicy;
}): Promise<{ buffer: Buffer }> {
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes)
      ? Math.max(1, Math.floor(opts.maxBytes))
      : PDF_MAX_BYTES;
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  ensurePageState(page);

  return await withAllowedVisualCapture({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
    timeoutMs: normalizeTimeoutMs(opts.timeoutMs, PDF_TIMEOUT_MS),
    page,
    run: async () => {
      const buffer = await page.pdf({ printBackground: true });
      if (buffer.byteLength > maxBytes)
        throw new Error(
          `PDF is ${String(buffer.byteLength)} bytes, over the ${String(maxBytes)} byte limit. Pass a larger maxBytes to accept it.`,
        );
      return { buffer };
    },
  });
}
