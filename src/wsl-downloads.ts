import { execFile } from 'node:child_process';
import os from 'node:os';

import { isLoopbackHost } from './chrome-launcher.js';

const chromeSocket = /^\/devtools\/browser\/[^/]+$/u;

export function isLocalWsl2Browser(
  configuredUrl: string,
  advertisedUrl: string,
  connectedUrl = advertisedUrl,
): boolean {
  if (os.platform() !== 'linux') return false;
  try {
    if (!/wsl2|microsoft-standard/iu.test(os.release() + ' ' + os.version())) return false;
  } catch {
    return false;
  }
  const configured = new URL(configuredUrl);
  if (!isLoopbackHost(configured.hostname) || (configured.pathname !== '/' && !chromeSocket.test(configured.pathname)))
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

export function windowsDownloadPath(path: string): Promise<string> {
  return new Promise<string>((resolve) => {
    execFile('wslpath', ['-w', path], { timeout: 1000, killSignal: 'SIGKILL', encoding: 'utf8' }, (error, stdout) => {
      const translated = stdout.replace(/\r?\n$/u, '');
      resolve(error === null && /^(?:[a-z]:\\|\\\\)/iu.test(translated) ? translated : path);
    });
  }).catch(() => path);
}
