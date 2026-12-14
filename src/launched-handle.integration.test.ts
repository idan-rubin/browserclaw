import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { launchScratchBrowser } from './actions/real-browser.test-support.js';
import { BrowserClaw } from './browser.js';
import * as cdpNetwork from './cdp-network.js';
import * as gateway from './chrome-pipe-proxy.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);

describe.skipIf(executablePath === undefined)('a launched handle (real Chromium)', () => {
  let userDataDir: string;
  let launched: BrowserClaw;

  beforeEach(async () => {
    userDataDir = mkdtempSync(path.join(tmpdir(), 'browserclaw-launched-'));
    launched = await BrowserClaw.launch({
      headless: true,
      userDataDir,
      noSandbox: process.platform === 'linux',
      executablePath,
    });
  }, 30_000);
  afterEach(async () => {
    await launched.stop().catch((err: unknown) => {
      console.warn(`[browserclaw] cleanup stop failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('keeps the original output roots when a caller reuses the options array', async () => {
    const roots: string[] = [];
    const connected = await BrowserClaw.connect(launched.url, { allowedOutputRoots: roots });
    try {
      const page = await connected.currentPage();
      roots.push(userDataDir);
      await expect(page.traceStop(path.join(userDataDir, 'trace.zip'))).rejects.toThrow('outside allowed directories');
    } finally {
      await connected.stop();
    }
  });

  it('takes a port outside the well-known debugging range', async () => {
    expect([9222, 9223, 9224, 9225, 9226, 9229]).not.toContain(Number(new URL(launched.url).port));
    expect(await launched.tabs()).not.toHaveLength(0);
  });

  it('rejects discovery that knows the gateway port but not its capability', async () => {
    const origin = new URL(launched.url).origin;
    expect((await fetch(`${origin}/json/version`)).status).toBe(404);
    expect((await fetch(`${launched.url}/json/version`)).status).toBe(200);
  });

  it('keeps the first browser usable when a second launch on the same profile fails', async () => {
    await expect(
      BrowserClaw.launch({ headless: true, userDataDir, noSandbox: process.platform === 'linux', executablePath }),
    ).rejects.toThrow('Failed to start Chrome CDP');
    expect(await launched.tabs()).not.toHaveLength(0);
  }, 60_000);

  it('ends when its browser exits and leaves the freed port alone', async () => {
    const port = Number(new URL(launched.url).port);
    let requests = 0;
    const standIn = createServer((_req, res) => {
      requests += 1;
      res.writeHead(404).end();
    });
    try {
      const owned = launched as unknown as { chrome: { proc: { kill: (signal: string) => boolean } } };
      owned.chrome.proc.kill('SIGKILL');
      const outcome = (): Promise<string> =>
        launched.tabs().then(
          () => 'listed',
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        );
      await expect
        .poll(outcome, { timeout: 20_000, interval: 250 })
        .toBe('The browser this handle launched has exited.');

      await new Promise<void>((resolve, reject) => {
        standIn.once('error', reject);
        standIn.listen(port, '127.0.0.1', resolve);
      });
      expect(await outcome()).toBe('The browser this handle launched has exited.');
      expect(requests).toBe(0);
    } finally {
      if (standIn.listening) await new Promise((resolve) => standIn.close(resolve));
    }
  }, 60_000);
});

it.skipIf(executablePath === undefined)(
  'delivers a local snapshot through the gateway without a WebSocket round trip',
  async () => {
    const connect = vi.spyOn(gateway, 'connectLocalChromePipe');
    const openSocket = vi.spyOn(cdpNetwork, 'openPinnedCdpSocket');
    const { browser, stop } = await launchScratchBrowser();
    try {
      const page = await browser.currentPage();
      await page.evaluate(
        `() => { document.body.innerHTML = '<button>Run</button>' + '<iframe srcdoc="Offer"></iframe>'.repeat(40); }`,
      );
      expect(await page.evaluate('() => frames.length')).toBe(40);
      expect((await page.snapshot()).snapshot).toContain('Run');
      expect(connect.mock.calls.some(([url]) => url === browser.url)).toBe(true);
      expect(openSocket.mock.calls.some(([, options]) => options.playwrightDefaults === true)).toBe(false);
    } finally {
      connect.mockRestore();
      openSocket.mockRestore();
      await stop();
    }
  },
  30_000,
);
