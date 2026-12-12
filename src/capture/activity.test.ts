import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { createCdpNetworkLog } from '../cdp-network-log.js';
import { ensurePageState } from '../connection.js';
import { observe } from '../observation-source.js';
import { ensurePageState as observePage } from '../page-utils.js';
import type { PageState } from '../types.js';

import { getNetworkRequestsViaPlaywright } from './activity.js';

vi.mock('../connection.js', () => ({ getPageForTargetId: vi.fn(), ensurePageState: vi.fn() }));

describe('network request filter', () => {
  it('filters by a suffix beyond 2048 characters and returns the complete request URL', async () => {
    const page = new EventEmitter();
    const url = `https://example.test/?signature=${'x'.repeat(2100)}&token=tail`;
    const state = observePage(page as unknown as Page);
    const log = createCdpNetworkLog();
    log.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'page', targetInfo: { type: 'page', targetId: 'tab' } },
    });
    log.receive({
      method: 'Page.frameNavigated',
      sessionId: 'page',
      params: { frame: { id: 'tab', loaderId: 'doc', url: 'https://1.1.1.1' } },
    });
    log.receive({
      method: 'Network.requestWillBeSent',
      sessionId: 'page',
      params: { requestId: '1', frameId: 'tab', loaderId: 'doc', request: { method: 'GET', url }, type: 'XHR' },
    });
    log.bind('tab', state);
    vi.mocked(ensurePageState).mockReturnValue(state);
    const { requests } = await getNetworkRequestsViaPlaywright({ cdpUrl: 'local', filter: 'token=tail' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(url);
  });
  it('matches resource types as well as URLs without changing the result shape', async () => {
    const requests = [
      { id: 'r1', timestamp: '', method: 'GET', url: 'https://example.com/data', resourceType: 'xhr' },
      { id: 'r2', timestamp: '', method: 'GET', url: 'https://example.com/xhr-doc', resourceType: 'document' },
      { id: 'r3', timestamp: '', method: 'GET', url: 'https://example.com/other', resourceType: 'image' },
    ];
    for (const row of requests) observe(row, ['https://1.1.1.1']);
    vi.mocked(ensurePageState).mockReturnValue({ requests } as PageState);
    expect(await getNetworkRequestsViaPlaywright({ cdpUrl: 'http://localhost:9222', filter: 'xhr' })).toEqual({
      requests: requests.slice(0, 2),
    });
    expect(await getNetworkRequestsViaPlaywright({ cdpUrl: 'http://localhost:9222' })).toEqual({ requests });
  });
});

it('keeps a blocked redirect in the document source and omits requests with no known loader', async () => {
  const log = createCdpNetworkLog();
  log.receive({
    method: 'Target.attachedToTarget',
    params: { sessionId: 's', targetInfo: { type: 'page', targetId: 'tab' } },
  });
  const send = (params: Record<string, unknown>) =>
    log.receive({ method: 'Network.requestWillBeSent', sessionId: 's', params });
  const doc = { requestId: 'd', frameId: 'tab', loaderId: 'd', type: 'Document' };
  send({ ...doc, request: { url: 'http://127.0.0.1', method: 'GET' } });
  send({ ...doc, request: { url: 'https://1.1.1.1', method: 'GET' }, redirectResponse: { status: 302 } });
  for (const loaderId of ['d', 'unknown'])
    send({
      requestId: loaderId + '-fetch',
      loaderId,
      type: 'Fetch',
      request: { url: 'https://1.1.1.1/data', method: 'GET' },
    });
  const state = observePage(new EventEmitter() as unknown as Page);
  log.bind('tab', state);
  vi.mocked(ensurePageState).mockReturnValue(state);
  const cdpUrl = 'local';
  expect((await getNetworkRequestsViaPlaywright({ cdpUrl })).requests).toEqual([]);
  expect(
    (await getNetworkRequestsViaPlaywright({ cdpUrl, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } })).requests,
  ).toHaveLength(3);
});
