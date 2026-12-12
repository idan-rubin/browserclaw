import { describe, expect, it } from 'vitest';

import { BrowserClaw } from './browser.js';
import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import { connectBrowser, disconnectBrowser, getStealthEnabledForCdpUrl } from './connection.js';
import { startFakeCdpServer } from './fake-cdp.test-support.js';
import { BrowserCdpEndpointBlockedError } from './security.js';

describe('CDP discovery authority with explicit private-host trust', () => {
  it('rejects changed-port discovery before dialing despite the private-network opt-in', async () => {
    const target = await startConnectionCdpServer();
    const discovery = await startFakeCdpServer({
      versionWsUrl: () => `${target.httpUrl.replace('http:', 'ws:')}/devtools/browser/fake`,
    });
    try {
      await expect(
        connectBrowser(discovery.httpUrl, undefined, {
          dangerouslyAllowPrivateNetwork: true,
          allowedHostnames: ['127.0.0.1'],
        }),
      ).rejects.toBeInstanceOf(BrowserCdpEndpointBlockedError);
      expect(discovery.authSeen.length).toBeGreaterThan(0);
      expect(target.handshakes).toBe(0);
      expect(target.connections).toBe(0);
    } finally {
      await disconnectBrowser();
      await discovery.close();
      await target.close();
    }
  });

  it('allows a changed port for an opted-in handle and denies reuse by a default-policy handle', async () => {
    const target = await startConnectionCdpServer();
    const discovery = await startFakeCdpServer({
      versionWsUrl: () => `${target.httpUrl.replace('http:', 'ws:')}/devtools/browser/fake`,
    });
    try {
      const connected = await BrowserClaw.connect(discovery.httpUrl, {
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
      });
      await expect(BrowserClaw.connect(discovery.httpUrl, { stealth: true })).rejects.toBeInstanceOf(
        BrowserCdpEndpointBlockedError,
      );
      expect(getStealthEnabledForCdpUrl(discovery.httpUrl)).toBe(false);
      await connected.tabs();
      expect(target.handshakes).toBe(1);
      expect(target.connections).toBe(1);
      await connected.stop();
    } finally {
      await disconnectBrowser();
      await discovery.close();
      await target.close();
    }
  });
});
