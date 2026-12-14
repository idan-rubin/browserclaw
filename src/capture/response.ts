import type { Request, Response } from 'playwright-core';

import { raceWithAbort } from '../abort.js';
import { browserEgress } from '../browser-egress.js';
import { streamResponseBodyForState } from '../cdp-network-log.js';
import { isCdpUrlProxyRouted } from '../chrome-launcher.js';
import { getPageForTargetId, ensurePageState, normalizeTimeoutMs } from '../connection.js';
import { currentResponseIdentity, currentSource } from '../observation-source.js';
import {
  assertBrowserNavigationAllowed,
  assertBrowserServerAddressAllowed,
  withBrowserNavigationPolicy,
} from '../security.js';
import type { RequestResult, ResponseBodyResult, SsrfPolicy } from '../types.js';

import { matchUrlPattern } from './url-pattern.js';

interface CaptureOptions {
  cdpUrl: string;
  targetId?: string;
  url: string;
  timeoutMs?: number;
  maxChars?: number;
  ssrfPolicy?: SsrfPolicy;
}

function networkUrl(url: string): string | undefined {
  const target = url.startsWith('blob:') ? url.slice('blob:'.length) : url;
  return target.startsWith('http://') || target.startsWith('https://') ? target : undefined;
}

async function assertResponseAllowed(response: Response, opts: CaptureOptions, signal: AbortSignal): Promise<void> {
  const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
  });
  for (let request: Request | null = response.request(); request; request = request.redirectedFrom()) {
    const url = networkUrl(request.url());
    if (url !== undefined) await assertBrowserNavigationAllowed({ url, ...policy, signal });
  }
  const url = networkUrl(response.url());
  if (url === undefined) return;
  const server = await raceWithAbort(response.serverAddr(), signal);
  if (server?.ipAddress === '127.0.0.1' && server.port === browserEgress(opts.cdpUrl)?.port) return;
  if (server) assertBrowserServerAddressAllowed({ url, address: server.ipAddress, ssrfPolicy: opts.ssrfPolicy });
}

async function captureResponse<T>(
  opts: CaptureOptions & { method?: string; signal?: AbortSignal },
  consume: (response: Response, readBody: () => Promise<{ body: string; truncated: boolean }>) => Promise<T>,
): Promise<T> {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  opts.signal?.throwIfAborted();
  const state = ensurePageState(page);

  const timeout = normalizeTimeoutMs(opts.timeoutMs, 30000, 120000);
  const pattern = opts.url.trim();
  if (!pattern) throw new Error('url is required');
  const method = opts.method?.toUpperCase();
  const bodyCapture = streamResponseBodyForState(state, {
    maxChars: opts.maxChars,
    matches: (request) => matchUrlPattern(pattern, request.url) && (method === undefined || request.method === method),
  });
  if (!bodyCapture) throw new Error('Response body streaming is unavailable for this browser connection.');
  const stop = new AbortController();
  let source: readonly string[] | undefined;
  let matched: Request | undefined;
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const onCompleted = (request: Request) => {
    if (request === matched) finish();
  };
  const timer = setTimeout(() => {
    stop.abort(
      new Error(
        `${matched ? 'Response body' : 'Response'} timed out after ${String(timeout)}ms for url pattern "${pattern}".`,
      ),
    );
  }, timeout);
  const onClose = () => {
    stop.abort(new Error('Page closed before response body was available.'));
  };
  const onAbort = () => {
    const reason: unknown = opts.signal?.reason;
    stop.abort(reason instanceof Error ? reason : new Error('Response request aborted.', { cause: reason }));
  };
  page.on('close', onClose);
  page.on('requestfinished', onCompleted);
  page.on('requestfailed', onCompleted);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await raceWithAbort(
      page.waitForResponse(
        (item) => {
          if (!matchUrlPattern(pattern, item.url()) || (method !== undefined && item.request().method() !== method))
            return false;
          if (!bodyCapture.matchesResponse(currentResponseIdentity())) return false;
          if (!matched) {
            matched = item.request();
            source = currentSource('response');
          }
          return true;
        },
        { timeout, signal: stop.signal },
      ),
      stop.signal,
    );
    await assertResponseAllowed(response, opts, stop.signal);
    if (!source || source.length === 0)
      throw new Error("Could not identify the response's producing document. Retry the request.");
    const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
      browserProxyMode: isCdpUrlProxyRouted(opts.cdpUrl) ? 'explicit-browser-proxy' : undefined,
    });
    await Promise.all(source.map((url) => assertBrowserNavigationAllowed({ url, ...policy, signal: stop.signal })));
    await raceWithAbort(completed, stop.signal);
    stop.signal.throwIfAborted();
    const readBody = async () => await bodyCapture.result;
    return await raceWithAbort(consume(response, readBody), stop.signal);
  } finally {
    bodyCapture.cancel();
    clearTimeout(timer);
    page.off('close', onClose);
    page.off('requestfinished', onCompleted);
    page.off('requestfailed', onCompleted);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export async function responseBodyViaPlaywright(
  opts: CaptureOptions & { signal?: AbortSignal },
): Promise<ResponseBodyResult> {
  return await captureResponse(opts, async (response, readBody) => {
    try {
      const { body, truncated } = await readBody();
      return { url: response.url(), status: response.status(), headers: { ...response.headers() }, body, truncated };
    } catch (err) {
      throw new Error(
        `Failed to read response body for "${opts.url.trim()}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  });
}

export async function waitForRequestViaPlaywright(opts: CaptureOptions & { method?: string }): Promise<RequestResult> {
  return await captureResponse(opts, async (response, readBody) => {
    const request = response.request();
    let responseBody: string | undefined;
    let truncated = false;
    try {
      ({ body: responseBody, truncated } = await readBody());
    } catch (err) {
      console.warn('[browserclaw] response body unavailable:', err instanceof Error ? err.message : String(err));
    }
    return {
      url: response.url(),
      method: request.method(),
      postData: request.postData() ?? undefined,
      status: response.status(),
      ok: response.ok(),
      responseBody,
      truncated,
    };
  });
}
