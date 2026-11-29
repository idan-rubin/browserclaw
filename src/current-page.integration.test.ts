import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserClaw, type CrawlPage } from './browser.js';

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (candidate) => candidate !== '' && existsSync(candidate),
);

const PAGES = new Map([
  ['/one', '<!doctype html><title>one</title><h1>One</h1>'],
  ['/two', '<!doctype html><title>two</title><h1>Two</h1>'],
  ['/three', '<!doctype html><title>three</title><h1>Three</h1>'],
]);

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe.skipIf(executablePath === undefined)('currentPage returns the tab in front (real Chromium)', () => {
  let server: Server;
  let origin: string;
  let browser: BrowserClaw;
  let one: CrawlPage;
  let two: CrawlPage;
  let three: CrawlPage;
  let profile: string;

  const titleInFront = async (handle: BrowserClaw = browser): Promise<string> =>
    await (await handle.currentPage()).title();

  // What Chrome does when the person at the browser clicks a tab.
  const bringToFrontOutsideThisHandle = async (page: CrawlPage): Promise<void> => {
    const response = await fetch(`${browser.url}/json/activate/${page.id}`);
    expect(response.ok).toBe(true);
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const body = PAGES.get(req.url ?? '');
      res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html' });
      res.end(body ?? '');
    });
    origin = `http://localhost:${String(await listen(server))}`;
    profile = mkdtempSync(path.join(tmpdir(), 'browserclaw-current-page-'));
    browser = await BrowserClaw.launch({
      url: `${origin}/one`,
      headless: true,
      userDataDir: profile,
      cdpPort: await freePort(),
      noSandbox: process.platform === 'linux',
      executablePath,
      ssrfPolicy: { allowedHostnames: ['localhost'] },
    });
    one = await browser.currentPage();
    two = await browser.open(`${origin}/two`);
    three = await browser.open(`${origin}/three`);
  }, 60_000);

  afterAll(async () => {
    await browser.stop();
    rmSync(profile, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('returns the tab opened last', async () => {
    expect(await titleInFront()).toBe('three');
  }, 30_000);

  it('follows a tab this handle brings to the front', async () => {
    await browser.focus(one.id);
    expect(await titleInFront()).toBe('one');
    await browser.focus(two.id);
    expect(await titleInFront()).toBe('two');
  }, 30_000);

  it('follows a tab brought to the front outside this handle', async () => {
    await bringToFrontOutsideThisHandle(three);
    expect(await titleInFront()).toBe('three');
    await bringToFrontOutsideThisHandle(one);
    expect(await titleInFront()).toBe('one');
  }, 30_000);

  it('gives a handle that attaches later the tab already in front', async () => {
    await bringToFrontOutsideThisHandle(two);
    const attached = await BrowserClaw.connect(browser.url, {
      ssrfPolicy: { allowedHostnames: ['localhost', '127.0.0.1'] },
    });
    try {
      expect(await titleInFront(attached)).toBe('two');
    } finally {
      await attached.stop();
    }
  }, 30_000);

  it('skips a blank tab in front while another tab exists', async () => {
    await browser.focus(three.id);
    const blank = await browser.open('about:blank');
    try {
      expect(await titleInFront()).toBe('three');
    } finally {
      await browser.close(blank.id);
    }
  }, 30_000);
});
