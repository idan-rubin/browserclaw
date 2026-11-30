import { getPageForTargetId, ensurePageState } from '../connection.js';
import type { SsrfPolicy } from '../types.js';

import { withAllowedVisualCapture } from './visual-policy.js';

export async function pdfViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ssrfPolicy?: SsrfPolicy;
}): Promise<{ buffer: Buffer }> {
  const page = await getPageForTargetId({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
  });
  ensurePageState(page);

  return await withAllowedVisualCapture({
    ...opts,
    page,
    run: async () => ({ buffer: await page.pdf({ printBackground: true }) }),
  });
}
