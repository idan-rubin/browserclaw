import { execFile } from 'node:child_process';
import os from 'node:os';

import { isLoopbackHost, isWebSocketUrl } from './chrome-launcher.js';

const chromeSocket = /^\/devtools\/browser(?:\/[^/]+)?$/u;
const windowsAbsolutePath = /^(?:[a-z]:\\|\\\\)/iu;

export function isLocalWsl2Browser(
  configuredUrl: string,
  advertisedUrl: string,
  connectedUrl = advertisedUrl,
): boolean {
  if (os.platform() !== 'linux') return false;
  try {
    if (!/wsl2|microsoft-standard/iu.test(os.release() + ' ' + os.version())) return false;
  } catch (error) {
    console.warn(
      `[browserclaw] could not read the kernel version to detect WSL2: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  const configured = new URL(configuredUrl);
  if (
    !isLoopbackHost(configured.hostname) ||
    (configured.pathname !== '/' && !(isWebSocketUrl(configuredUrl) && chromeSocket.test(configured.pathname)))
  )
    return false;
  const socketProtocol = configured.protocol.replace(/^http/u, 'ws');
  return [advertisedUrl, connectedUrl].every((url) => {
    const socket = new URL(url);
    return (
      socket.protocol === socketProtocol &&
      socket.port === configured.port &&
      isLoopbackHost(socket.hostname) &&
      chromeSocket.test(socket.pathname)
    );
  });
}

function wslpath(path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile('wslpath', ['-w', path], { timeout: 1000, killSignal: 'SIGKILL', encoding: 'utf8' }, (error, stdout) => {
      if (error !== null) {
        reject(new Error(error.message, { cause: error }));
        return;
      }
      const translated = stdout.replace(/\r?\n$/u, '');
      if (windowsAbsolutePath.test(translated)) resolve(translated);
      else reject(new Error(`wslpath printed ${JSON.stringify(translated)}`));
    });
  });
}

export async function windowsDownloadPath(path: string): Promise<string> {
  try {
    return await wslpath(path);
  } catch (error) {
    console.warn(
      `[browserclaw] could not translate the download directory for Windows Chrome, so downloads may fail: ${error instanceof Error ? error.message : String(error)}`,
    );
    return path;
  }
}
