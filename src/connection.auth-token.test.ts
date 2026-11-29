import { afterEach, describe, expect, it, vi } from 'vitest';

import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import {
  closePlaywrightBrowserConnection,
  connectBrowser,
  disconnectBrowser,
  hasCachedPlaywrightBrowserConnection,
  tryTerminateExecutionViaCdp,
} from './connection.js';

const BEARER = 'Bearer tok3n';

describe('CDP bearer token after the first connect', () => {
  afterEach(async () => {
    await disconnectBrowser();
  });

  it('re-dials with the token the connection was given', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      const { browser } = await connectBrowser(cdp.httpUrl, 'tok3n');
      await browser.close();
      await vi.waitFor(() => {
        expect(hasCachedPlaywrightBrowserConnection(cdp.httpUrl)).toBe(false);
      });

      expect((await connectBrowser(cdp.httpUrl)).browser.isConnected()).toBe(true);

      expect(cdp.connections).toBe(2);
      expect(cdp.authSeen.every((auth) => auth === BEARER)).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('authenticates the tab listing and the raw socket used to stop a stuck script', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER, BEARER]);
    } finally {
      await cdp.close();
    }
  });

  it('does not send the token to a socket the endpoint advertises on another port', async () => {
    const elsewhere = await startConnectionCdpServer();
    const cdp = await startConnectionCdpServer({ listSocketPort: Number(new URL(elsewhere.httpUrl).port) });
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await tryTerminateExecutionViaCdp(cdp.httpUrl, 'T1');

      expect(cdp.authSeen.slice(seen)).toEqual([BEARER]);
      expect(elsewhere.authSeen).toEqual(['']);
    } finally {
      await cdp.close();
      await elsewhere.close();
    }
  });

  it('does not send the token to another endpoint on the same host and port', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      const seen = cdp.authSeen.length;

      await connectBrowser(`${cdp.httpUrl.replace('http:', 'ws:')}/devtools/browser/other`);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });

  it('forgets the token when the connection is closed', async () => {
    const cdp = await startConnectionCdpServer();
    try {
      await connectBrowser(cdp.httpUrl, 'tok3n');
      await closePlaywrightBrowserConnection({ cdpUrl: cdp.httpUrl });
      const seen = cdp.authSeen.length;

      await connectBrowser(cdp.httpUrl);

      const later = cdp.authSeen.slice(seen);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((auth) => auth === '')).toBe(true);
    } finally {
      await cdp.close();
    }
  });
});
