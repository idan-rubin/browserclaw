import type * as ChildProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { failPendingOnDisconnect } from './cdp-session.js';
import { connectOverPinnedCdp } from './cdp-transport.js';
import { startConnectionCdpServer } from './connection-cdp.test-support.js';
import { connectBrowser, disconnectBrowser } from './connection.js';
import { isLocalWsl2Browser, windowsDownloadPath } from './wsl-downloads.js';

const convert = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcess>()),
  execFile: (
    file: string,
    args: [string, string],
    opts: { timeout: number; killSignal: string },
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    expect(file).toBe('wslpath');
    expect(args[0]).toBe('-w');
    expect(opts).toMatchObject({ timeout: 1000, killSignal: 'SIGKILL' });
    void convert(args[1]).then(
      (out) => {
        callback(null, out);
      },
      (error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), '');
      },
    );
  },
}));

function wsl2(): void {
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  vi.spyOn(os, 'release').mockReturnValue('6.6.87.2-microsoft-standard-WSL2');
  vi.spyOn(os, 'version').mockReturnValue('#1 SMP');
}

const socketPath = '/devtools/browser/fake';
const linuxPath = '/mnt/c/Q A/downloads';
const windowsPath = 'C:\\Q A\\downloads';
const windowsChrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0.0.0';

afterEach(() => {
  vi.restoreAllMocks();
  convert.mockReset();
});

describe('WSL2 download paths', () => {
  it('recognizes only local, direct browser endpoints on WSL2', () => {
    wsl2();
    const socket = 'ws://[::1]:9222' + socketPath;
    expect(isLocalWsl2Browser('http://localhost:9222', socket)).toBe(true);
    expect(isLocalWsl2Browser(socket, socket)).toBe(true);
    expect(isLocalWsl2Browser('http://localhost:9222/team/cdp', socket)).toBe(false);
    expect(isLocalWsl2Browser('http://remote.example:9222', socket)).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://remote.example:9222' + socketPath)).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://localhost:9222/cdp')).toBe(false);
    vi.spyOn(os, 'release').mockReturnValue('4.4.0-19041-Microsoft');
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
    vi.spyOn(os, 'version').mockReturnValue('Microsoft-standard');
    expect(isLocalWsl2Browser(socket, socket)).toBe(true);
    vi.spyOn(os, 'version').mockImplementationOnce(() => {
      throw new Error('kernel version unavailable');
    });
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
  });

  it('keeps the original on a failed or empty conversion and preserves spaces', async () => {
    convert
      .mockImplementationOnce(() => {
        throw new Error('process execution unavailable');
      })
      .mockRejectedValueOnce(new Error('wslpath unavailable'))
      .mockResolvedValueOnce('\n')
      .mockResolvedValueOnce(windowsPath + '\r\n');
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(linuxPath);
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(linuxPath);
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(linuxPath);
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(windowsPath);
  });

  it.each([
    { label: 'local Windows Chrome', userAgent: windowsChrome, basePath: '', expected: windowsPath },
    {
      label: 'local Windows Chrome through a root WebSocket URL',
      userAgent: windowsChrome,
      basePath: '',
      ws: true,
      expected: windowsPath,
    },
    {
      label: 'Windows Chrome behind a socket redirect',
      userAgent: windowsChrome,
      basePath: '',
      redirect: '/gateway/socket',
      expected: linuxPath,
    },
    { label: 'local Linux Chrome', userAgent: 'HeadlessChrome/150.0.0.0', basePath: '', expected: linuxPath },
    { label: 'Windows Chrome behind a gateway', userAgent: windowsChrome, basePath: '/team/cdp', expected: linuxPath },
  ])(
    'sends the download path through discovery for $label',
    async ({ userAgent, basePath, ws, redirect, expected }) => {
      wsl2();
      convert.mockResolvedValue(windowsPath + '\n');
      const cdp = await startConnectionCdpServer({
        userAgent,
        httpBasePath: basePath,
        browserSocketRedirect: redirect,
      });
      try {
        const endpoint = ws === true ? cdp.httpUrl.replace('http:', 'ws:') : cdp.httpUrl;
        const { browser } = await connectBrowser(endpoint + basePath);
        // Playwright sets the default context's download directory during connect, before any user command.
        const startup = cdp.frames.filter((frame) => frame.method === 'Browser.setDownloadBehavior');
        expect(startup).toHaveLength(1);
        const settings = startup[0]?.params as { downloadPath?: string } | undefined;
        const startupTranslated = expected === windowsPath && process.platform !== 'win32';
        const localArtifacts = startupTranslated ? convert.mock.calls[0]?.[0] : settings?.downloadPath;
        expect(localArtifacts).toMatch(/[/\\]playwright-artifacts-[^/\\]+$/u);
        expect(typeof localArtifacts === 'string' && existsSync(localArtifacts)).toBe(true);
        expect(settings).toMatchObject({
          behavior: 'allowAndName',
          downloadPath: startupTranslated ? windowsPath : localArtifacts,
          eventsEnabled: true,
        });
        expect(convert).toHaveBeenCalledTimes(startupTranslated ? 1 : 0);
        const session = await browser.newBrowserCDPSession();
        convert.mockClear();
        await session.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: linuxPath,
          eventsEnabled: true,
        });
        const command = cdp.frames.filter((frame) => frame.method === 'Browser.setDownloadBehavior').at(-1);
        expect(command?.params).toEqual({ behavior: 'allow', eventsEnabled: true, downloadPath: expected });
        expect(convert).toHaveBeenCalledTimes(expected === windowsPath ? 1 : 0);
      } finally {
        await disconnectBrowser();
        await cdp.close();
      }
    },
  );

  it.each([false, true])('preserves queued command order and honors disconnect=%s', async (disconnect) => {
    wsl2();
    convert.mockResolvedValue(windowsPath + '\n');
    const cdp = await startConnectionCdpServer({ userAgent: windowsChrome });
    try {
      const browser = await connectOverPinnedCdp(
        { url: cdp.httpUrl.replace('http:', 'ws:') + socketPath },
        { timeoutMs: 3000 },
      );
      try {
        const session = failPendingOnDisconnect(await browser.newBrowserCDPSession(), browser);
        let finish!: (out: string) => void;
        const pending = new Promise<string>((resolve) => {
          finish = resolve;
        });
        convert.mockClear().mockReturnValueOnce(pending);
        const before = cdp.frames.length;
        const writes = Promise.allSettled([
          session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: linuxPath }),
          session.send('Browser.setDownloadBehavior', { behavior: 'default' }),
        ]);
        await vi.waitFor(() => {
          expect(convert).toHaveBeenCalledWith(linuxPath);
        });
        expect(cdp.frames.slice(before).filter((frame) => frame.method === 'Browser.setDownloadBehavior')).toHaveLength(
          0,
        );
        if (disconnect) {
          cdp.dropConnections();
          await writes;
        }
        finish(windowsPath + '\n');
        const results = await writes;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const commands = cdp.frames.slice(before).filter((frame) => frame.method === 'Browser.setDownloadBehavior');
        if (disconnect) {
          expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
          expect(commands).toHaveLength(0);
        } else {
          expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
          expect(commands.map((command) => command.params)).toEqual([
            { behavior: 'allow', downloadPath: windowsPath },
            { behavior: 'default' },
          ]);
        }
      } finally {
        await browser.close();
      }
    } finally {
      await cdp.close();
    }
  });
});
