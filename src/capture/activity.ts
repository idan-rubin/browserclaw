import { clearNetworkRequests } from '../cdp-network-log.js';
import { getPageForTargetId, ensurePageState } from '../connection.js';
import { filterObservations } from '../observation-policy.js';
import type { ConsoleMessage, PageError, NetworkRequest, SsrfPolicy } from '../types.js';

function consolePriority(level: string): number {
  switch (level) {
    case 'error':
      return 3;
    case 'warning':
    case 'warn':
      return 2;
    case 'info':
    case 'log':
      return 1;
    case 'debug':
      return 0;
    default:
      return 1;
  }
}

export async function getConsoleMessagesViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  level?: string;
  clear?: boolean;
  ssrfPolicy?: SsrfPolicy;
}): Promise<ConsoleMessage[]> {
  const state = ensurePageState(await getPageForTargetId(opts));
  const messages =
    opts.level !== undefined && opts.level !== ''
      ? state.console.filter((msg) => consolePriority(msg.type) >= consolePriority(opts.level ?? ''))
      : [...state.console];
  if (opts.clear === true) state.console = [];
  return filterObservations(messages, opts);
}

export async function getPageErrorsViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  clear?: boolean;
  ssrfPolicy?: SsrfPolicy;
}): Promise<{ errors: PageError[] }> {
  const state = ensurePageState(await getPageForTargetId(opts));
  const errors = [...state.errors];
  if (opts.clear === true) state.errors = [];
  return { errors: await filterObservations(errors, opts) };
}

export async function getNetworkRequestsViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  filter?: string;
  clear?: boolean;
  ssrfPolicy?: SsrfPolicy;
}): Promise<{ requests: NetworkRequest[] }> {
  const state = ensurePageState(await getPageForTargetId(opts));
  const raw = [...state.requests];
  const filter = typeof opts.filter === 'string' ? opts.filter.trim() : '';
  const requests = filter ? raw.filter((r) => r.url.includes(filter) || r.resourceType.includes(filter)) : raw;
  if (opts.clear === true) clearNetworkRequests(state);
  return { requests: await filterObservations(requests, opts) };
}
