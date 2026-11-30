import type * as ChildProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserClaw } from './browser.js';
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
const linuxChrome = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0.0.0';
const windowsGpu = [{ subSysId: 0 }];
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
    expect(isLocalWsl2Browser('http://localhost:9222/devtools/browser', socket)).toBe(false);
    expect(isLocalWsl2Browser('http://remote.example:9222', socket)).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://remote.example:9222' + socketPath)).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://localhost:9222/cdp')).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://localhost:9222/devtools/browser-gateway')).toBe(false);
    expect(isLocalWsl2Browser(socket, 'ws://localhost:9222/devtools/browser/id/relay')).toBe(false);
    vi.spyOn(os, 'release').mockReturnValue('4.4.0-19041-Microsoft');
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
    vi.spyOn(os, 'version').mockReturnValue('Microsoft-standard');
    expect(isLocalWsl2Browser(socket, socket)).toBe(true);
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
  });

  it('warns and reports no WSL2 browser when the kernel version cannot be read', () => {
    wsl2();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(os, 'version').mockImplementation(() => {
      throw new Error('kernel version unavailable');
    });
    const socket = 'ws://localhost:9222' + socketPath;
    expect(isLocalWsl2Browser(socket, socket)).toBe(false);
    expect(warn.mock.calls).toEqual([
      ['[browserclaw] could not read the kernel version to detect WSL2: kernel version unavailable'],
    ]);
  });

  it('requires the same effective port and TLS at discovery and connection', () => {
    wsl2();
    const local = 'http://localhost:9222';
    const socket = 'ws://127.0.0.1:9222' + socketPath;
    const otherPort = 'ws://127.0.0.1:9223' + socketPath;
    const tlsSocket = 'wss://127.0.0.1:9222' + socketPath;
    expect(isLocalWsl2Browser(local, otherPort)).toBe(false);
    expect(isLocalWsl2Browser(local, socket, otherPort)).toBe(false);
    expect(isLocalWsl2Browser(local, tlsSocket)).toBe(false);
    expect(isLocalWsl2Browser('https://localhost:9222', tlsSocket, socket)).toBe(false);
    expect(isLocalWsl2Browser('https://localhost:443', 'wss://[::1]' + socketPath)).toBe(true);
    expect(isLocalWsl2Browser('ws://localhost', 'ws://127.0.0.1:80' + socketPath)).toBe(true);
  });

  it('returns the Windows path that wslpath prints, spaces included', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    convert.mockResolvedValueOnce(windowsPath + '\r\n');
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(windowsPath);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'wslpath cannot be started',
      run: () => {
        throw new Error('process execution unavailable');
      },
      reason: 'process execution unavailable',
    },
    {
      label: 'wslpath fails',
      run: () => Promise.reject(new Error('wslpath unavailable')),
      reason: 'wslpath unavailable',
    },
    { label: 'wslpath prints no Windows path', run: () => Promise.resolve('\n'), reason: 'wslpath printed ""' },
  ])('keeps the WSL path and warns when $label', async ({ run, reason }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    convert.mockImplementationOnce(run);
    await expect(windowsDownloadPath(linuxPath)).resolves.toBe(linuxPath);
    expect(warn.mock.calls).toEqual([
      [`[browserclaw] could not translate the download directory for Windows Chrome, so downloads may fail: ${reason}`],
    ]);
  });

  it.each([
    {
      label: 'Windows path style with a Linux user agent',
      opts: { filePathStyle: 'windows', userAgent: linuxChrome },
      expected: windowsPath,
    },
    {
      label: 'POSIX path style with a Windows user agent',
      opts: { filePathStyle: 'posix', userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'root WebSocket URL with Windows path style',
      ws: 'root',
      opts: { filePathStyle: 'windows' },
      expected: windowsPath,
    },
    {
      label: 'discovery redirected to a gateway advertising a canonical browser socket',
      opts: { versionRedirect: '/gateway/version', filePathStyle: 'windows', userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'WebSocket upgrade redirected to another canonical browser socket',
      opts: { browserSocketRedirect: '/devtools/browser/other', filePathStyle: 'windows', userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'raw WebSocket redirected to a canonical socket with Windows GPU metadata',
      ws: 'direct',
      opts: { browserSocketRedirect: '/devtools/browser/other', gpuDevices: windowsGpu, userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'WebSocket upgrade redirected to a gateway socket',
      opts: { browserSocketRedirect: '/gateway/socket', filePathStyle: 'windows', userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'gateway discovery with Windows path style',
      opts: { httpBasePath: '/team/cdp', filePathStyle: 'windows', userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'raw browser socket with Windows GPU metadata and a Linux user agent',
      ws: 'direct',
      opts: { gpuDevices: windowsGpu, userAgent: linuxChrome },
      expected: windowsPath,
    },
    {
      label: 'raw browser socket with Linux GPU metadata and a Windows user agent',
      ws: 'direct',
      opts: { gpuDevices: [{}], userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'raw browser socket without platform metadata',
      ws: 'direct',
      opts: { userAgent: windowsChrome },
      expected: linuxPath,
    },
    {
      label: 'raw browser socket with unsupported SystemInfo',
      ws: 'direct',
      opts: {
        userAgent: windowsChrome,
        commandFailures: [{ method: 'SystemInfo.getInfo', message: 'Method not found' }],
      },
      expected: linuxPath,
    },
    {
      label: 'older discovery response with only Windows GPU metadata',
      opts: { gpuDevices: windowsGpu, userAgent: linuxChrome },
      expected: windowsPath,
    },
    {
      label: 'unsupported path style with Windows GPU metadata',
      opts: { filePathStyle: 'unknown', gpuDevices: windowsGpu, userAgent: linuxChrome },
      expected: windowsPath,
    },
  ])('sends the expected startup and session download paths for $label', async ({ opts, ws, expected }) => {
    wsl2();
    convert.mockResolvedValue(windowsPath + '\n');
    const cdp = await startConnectionCdpServer(opts);
    try {
      const endpoint = ws === undefined ? cdp.httpUrl : cdp.httpUrl.replace('http:', 'ws:');
      const { browser } = await connectBrowser(endpoint + (ws === 'direct' ? socketPath : (opts.httpBasePath ?? '')));
      if (ws === 'direct') expect(cdp.httpPaths).not.toContain('/json/version');
      if (opts.versionRedirect !== undefined) expect(cdp.httpPaths).toContain(opts.versionRedirect);
      if (opts.browserSocketRedirect !== undefined) expect(cdp.handshakes).toBe(2);
      const startup = cdp.frames.filter((frame) => frame.method === 'Browser.setDownloadBehavior');
      expect(startup).toHaveLength(1);
      if (opts.versionRedirect !== undefined || opts.browserSocketRedirect !== undefined) {
        const beforeStartup = cdp.frames.slice(0, cdp.frames.indexOf(startup[0]));
        expect(beforeStartup.some((frame) => frame.method === 'SystemInfo.getInfo')).toBe(false);
      }
      const settings = startup[0]?.params as { downloadPath?: string } | undefined;
      const startupTranslated = expected === windowsPath && process.platform !== 'win32';
      expect(convert).toHaveBeenCalledTimes(startupTranslated ? 1 : 0);
      const localArtifacts = startupTranslated ? convert.mock.calls[0]?.[0] : settings?.downloadPath;
      expect(localArtifacts).toMatch(/[/\\]playwright-artifacts-[^/\\]+$/u);
      expect(typeof localArtifacts === 'string' && existsSync(localArtifacts)).toBe(true);
      expect(settings).toEqual({
        behavior: 'allowAndName',
        downloadPath: startupTranslated ? windowsPath : localArtifacts,
        eventsEnabled: true,
      });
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
  });

  it.each([
    {
      label: 'a gateway that omits the port in its advertised browser URL',
      opts: { advertisedBrowserUrl: 'ws://127.0.0.1' + socketPath, filePathStyle: 'windows' },
      bareSocket: false,
      expectWindows: false,
    },
    {
      label: 'the bare browser WebSocket used by Chrome approval mode',
      opts: { advertisedBrowserUrl: null },
      bareSocket: true,
      expectWindows: true,
    },
    {
      label: 'a gateway that rejects the discovered socket and accepts the configured browser socket',
      opts: { advertisedBrowserUrl: 'ws://127.0.0.1' + socketPath, handshakeStatuses: [404, 101] },
      bareSocket: true,
      expectWindows: false,
    },
  ])(
    'uses the expected startup download path through BrowserClaw.connect for $label',
    async ({ opts, bareSocket, expectWindows }) => {
      wsl2();
      convert.mockResolvedValue(windowsPath + '\n');
      const cdp = await startConnectionCdpServer({ ...opts, gpuDevices: windowsGpu });
      let browser: BrowserClaw | undefined;
      try {
        browser = await BrowserClaw.connect(
          bareSocket ? cdp.httpUrl.replace('http:', 'ws:') + '/devtools/browser' : cdp.httpUrl,
        );
        const probed = cdp.frames.some(
          (frame) => frame.method === 'SystemInfo.getInfo' && frame.sessionId === undefined,
        );
        expect(probed).toBe(expectWindows);
        const startup = cdp.frames.find((frame) => frame.method === 'Browser.setDownloadBehavior');
        const translated = expectWindows && process.platform !== 'win32';
        expect(startup?.params).toHaveProperty('behavior', 'allowAndName');
        expect(startup?.params).toHaveProperty(
          'downloadPath',
          translated ? windowsPath : expect.stringMatching(/[/\\]playwright-artifacts-[^/\\]+$/u),
        );
        expect(convert).toHaveBeenCalledTimes(translated ? 1 : 0);
      } finally {
        await browser?.stop();
        await cdp.close();
      }
    },
  );

  it('keeps the original path when Windows GPU metadata arrives after startup', async () => {
    wsl2();
    convert.mockResolvedValue(windowsPath + '\n');
    let release!: () => void;
    const rootBrowserInfoGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cdp = await startConnectionCdpServer({
      rootBrowserInfoGate,
      gpuDevices: windowsGpu,
      userAgent: windowsChrome,
    });
    try {
      const { browser } = await connectBrowser(cdp.httpUrl.replace('http:', 'ws:') + socketPath);
      expect(cdp.frames.some((frame) => frame.method === 'SystemInfo.getInfo' && frame.sessionId === undefined)).toBe(
        true,
      );
      const startup = cdp.frames.find((frame) => frame.method === 'Browser.setDownloadBehavior');
      const settings = startup?.params as { behavior?: string; downloadPath?: string } | undefined;
      expect(settings?.behavior).toBe('allowAndName');
      expect(settings?.downloadPath).toMatch(/[/\\]playwright-artifacts-[^/\\]+$/u);
      release();
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: linuxPath });
      const commands = cdp.frames.filter((frame) => frame.method === 'Browser.setDownloadBehavior');
      expect(commands).toHaveLength(2);
      expect(commands[1]?.params).toEqual({ behavior: 'allow', downloadPath: linuxPath });
      expect(convert).not.toHaveBeenCalled();
    } finally {
      release();
      await disconnectBrowser();
      await cdp.close();
    }
  }, 10_000);

  it.each([false, true])('preserves queued command order and honors disconnect=%s', async (disconnect) => {
    wsl2();
    convert.mockResolvedValue(windowsPath + '\n');
    const cdp = await startConnectionCdpServer({ gpuDevices: windowsGpu });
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
