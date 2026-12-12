import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { BrowserClaw } from './browser.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);

async function closeBrowserFromOutside(cdpUrl: string): Promise<void> {
  const version = (await (await fetch(`${cdpUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  await new Promise((resolve) => socket.once('close', resolve));
}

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
    rmSync(userDataDir, { recursive: true, force: true });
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

  it('keeps its endpoint file when a second launch on the same profile fails', async () => {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const written = readFileSync(portFile, 'utf8');
    await expect(
      BrowserClaw.launch({ headless: true, userDataDir, noSandbox: process.platform === 'linux', executablePath }),
    ).rejects.toThrow('Failed to start Chrome CDP');
    expect(readFileSync(portFile, 'utf8')).toBe(written);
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
      await closeBrowserFromOutside(launched.url);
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
