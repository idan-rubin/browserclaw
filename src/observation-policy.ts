import { isCdpUrlProxyRouted } from './chrome-launcher.js';
import { sourceOf } from './observation-source.js';
import { assertBrowserNavigationAllowed, withBrowserNavigationPolicy } from './security.js';
import type { SsrfPolicy } from './types.js';

export interface ObservationPolicy {
  cdpUrl: string;
  ssrfPolicy?: SsrfPolicy;
  signal?: AbortSignal;
}

export async function filterObservations<T extends object>(rows: T[], opts: ObservationPolicy): Promise<T[]> {
  const origins = new Set(rows.flatMap((row) => sourceOf(row) ?? []));
  const allowed = new Set<string>();
  const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
  });
  await Promise.all(
    [...origins].map(async (url) => {
      try {
        await assertBrowserNavigationAllowed({ url, ...policy, signal: opts.signal });
        allowed.add(url);
      } catch {
        opts.signal?.throwIfAborted();
      }
    }),
  );
  opts.signal?.throwIfAborted();
  return rows.filter((row) => {
    const source = sourceOf(row);
    return source !== undefined && source.length > 0 && source.every((url) => allowed.has(url));
  });
}
