import { raceWithAbort } from '../abort.js';
import { documentReader } from '../cdp-network-log.js';
import { newPageCdpSession } from '../cdp-session.js';
import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import { NavigationRaceError } from '../errors.js';
import { getPageState } from '../page-utils.js';
import { assertBrowserNavigationResultAllowed, withBrowserNavigationPolicy } from '../security.js';
import { withSnapshotFrameGuard } from '../snapshot/capture-guard.js';
import type { CaptureOptions } from '../snapshot/capture-policy.js';

function identity(frame?: { url?: string; unreachableUrl?: string; urlFragment?: string; loaderId?: string }) {
  const loader = frame?.loaderId?.trim() ?? '';
  const committed = frame?.url?.trim() ?? '';
  const unreachable = frame?.unreachableUrl?.trim() ?? '';
  const url =
    unreachable !== ''
      ? unreachable
      : committed !== '' && committed !== ':'
        ? committed + (frame?.urlFragment ?? '')
        : '';
  if (!url || !loader || !URL.canParse(url))
    throw new Error('Could not identify the current browser document. Retry the read.');
  return { loader, url };
}

export async function withPageDocumentRead<T>(
  opts: Omit<CaptureOptions<T>, 'frame'> & { abortOnNavigation?: boolean },
): Promise<T> {
  return withSnapshotFrameGuard({
    ...opts,
    frame: opts.page.mainFrame(),
    timeoutMs: opts.timeoutMs ?? (opts.signal ? undefined : 30000),
    run: async (assertCurrent, signal) => {
      const reader = documentReader(getPageState(opts.page));
      const session = reader ? undefined : await newPageCdpSession(opts.page);
      const current = async () => {
        assertCurrent();
        if (reader) return identity(await reader.current(signal));
        if (!session) throw new Error('Document session unavailable.');
        return identity((await raceWithAbort(session.send('Page.getFrameTree'), signal)).frameTree.frame);
      };
      try {
        const frame = reader?.committed;
        const before =
          frame?.url !== undefined &&
          frame.unreachableUrl === undefined &&
          frame.url + (frame.urlFragment ?? '') === opts.page.url()
            ? identity(frame)
            : await current();
        await assertBrowserNavigationResultAllowed({
          url: before.url,
          signal,
          ...withBrowserNavigationPolicy(opts.ssrfPolicy, {
            browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
          }),
        });
        assertCurrent();
        if (reader?.changed() === true) throw new NavigationRaceError({ fromUrl: before.url, toUrl: opts.page.url() });
        const result = await raceWithAbort(opts.run(assertCurrent, signal), signal);
        const after = await current();
        if (reader?.changed() === true || before.loader !== after.loader || before.url !== after.url)
          throw new NavigationRaceError({ fromUrl: before.url, toUrl: after.url });
        return result;
      } finally {
        await session?.detach().catch((error: unknown) => {
          console.warn('[browserclaw] document session detach failed', error);
        });
      }
    },
  });
}
