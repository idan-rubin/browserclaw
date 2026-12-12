import { newPageCdpSession } from '../cdp-session.js';
import { getPageForTargetId, ensurePageState, normalizeTimeoutMs } from '../connection.js';
import type { SsrfPolicy } from '../types.js';

import { withAllowedVisualCapture } from './visual-policy.js';

const PDF_TIMEOUT_MS = 30000;
const PDF_MAX_BYTES = 64 * 1024 * 1024;
const PDF_CHUNK_BYTES = 1024 * 1024;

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
    run: async (_assertCurrent, signal) => {
      const session = await newPageCdpSession(page);
      try {
        const { stream } = await session.send('Page.printToPDF', {
          transferMode: 'ReturnAsStream',
          printBackground: true,
          generateTaggedPDF: false,
          marginTop: 0,
          marginBottom: 0,
          marginLeft: 0,
          marginRight: 0,
        });
        if (stream === undefined) throw new Error('The browser returned no PDF stream.');
        try {
          const chunks: Buffer[] = [];
          let bytes = 0;
          for (let eof = false; !eof; ) {
            signal.throwIfAborted();
            const part = await session.send('IO.read', { handle: stream, size: PDF_CHUNK_BYTES });
            const chunk = Buffer.from(part.data, part.base64Encoded === true ? 'base64' : 'utf8');
            bytes += chunk.byteLength;
            if (bytes > maxBytes)
              throw new Error(`PDF is over the ${String(maxBytes)} byte limit. Pass a larger maxBytes to accept it.`);
            chunks.push(chunk);
            eof = part.eof;
          }
          return { buffer: Buffer.concat(chunks) };
        } finally {
          await session.send('IO.close', { handle: stream }).catch((err: unknown) => {
            console.warn(`[browserclaw] could not close the PDF stream (${err instanceof Error ? err.name : 'error'})`);
          });
        }
      } finally {
        await session.detach().catch((err: unknown) => {
          console.warn(`[browserclaw] could not detach the PDF session (${err instanceof Error ? err.name : 'error'})`);
        });
      }
    },
  });
}
