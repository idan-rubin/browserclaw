import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type VerifyClientCallbackAsync } from 'ws';

import { cdpMessageText } from './cdp-network.js';

/** Minimal real CDP transport for connection lifecycle tests; no browser process. */
export async function startConnectionCdpServer(
  opts: {
    httpBasePath?: string;
    listGate?: Promise<void>;
    onList?: () => void;
    contextlessTarget?: boolean | { sessionId?: string };
    targetSocket?: 'page' | 'browser';
    attachGate?: Promise<void>;
    onAttach?: () => void;
    browserCommandLine?: string;
    bufferedData?: string;
    gpuDevices?: { subSysId?: number }[];
    userAgent?: string;
    filePathStyle?: string;
    /** A null URL models Chrome's approval mode, which disables HTTP discovery. */
    advertisedBrowserUrl?: string | null;
    versionRedirect?: string;
    browserSocketRedirect?: string;
    browserAttachGate?: Promise<void>;
    onBrowserAttach?: () => void;
    onBrowserInfo?: () => void;
    rootBrowserInfoGate?: Promise<void>;
    disconnectOnBrowserInfo?: boolean;
    handshakeStatuses?: readonly number[];
    /** Hold every WebSocket upgrade this long, as a browser that starts on connect does. */
    handshakeDelayMs?: number;
    commandFailures?: readonly { method: string; message: string; sessionOnly?: boolean }[];
    /** Never answer the announced page target's session, or the browser's auto-attach command. */
    unresponsive?: 'page-target' | 'browser';
    port?: number;
    /** Advertise the listed target's socket on another port. */
    listSocketPort?: number;
    /** Advertise the listed target's socket with these URL credentials. */
    listSocketUserinfo?: string;
  } = {},
) {
  const frames: Record<string, unknown>[] = [];
  const authSeen: string[] = [];
  const httpPaths: string[] = [];
  let connections = 0;
  let handshakes = 0;
  let browserSessions = 0;
  let browserSocketPort: number | undefined;
  let requiredSocketAuthorization: string | undefined;
  const commandFailures = [...(opts.commandFailures ?? [])];
  const server = createServer((req, res) => {
    authSeen.push(req.headers.authorization ?? '');
    const port = (server.address() as AddressInfo).port;
    res.setHeader('content-type', 'application/json');
    httpPaths.push(req.url ?? '');
    if (opts.advertisedBrowserUrl === null) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (opts.versionRedirect !== undefined && req.url === `${opts.httpBasePath ?? ''}/json/version`) {
      res.writeHead(302, { Location: opts.versionRedirect });
      res.end();
      return;
    }
    if (req.url === `${opts.httpBasePath ?? ''}/json/list`) {
      opts.onList?.();
      void Promise.resolve(opts.listGate).then(() => {
        res.end(
          JSON.stringify([
            {
              id: 'T1',
              webSocketDebuggerUrl: `ws://${opts.listSocketUserinfo === undefined ? '' : `${opts.listSocketUserinfo}@`}127.0.0.1:${String(opts.listSocketPort ?? port)}/devtools/${opts.targetSocket ?? 'page'}/T1`,
            },
          ]),
        );
      });
      return;
    }
    res.end(
      JSON.stringify({
        'File-Path-Style': opts.filePathStyle,
        webSocketDebuggerUrl:
          opts.advertisedBrowserUrl ?? `ws://127.0.0.1:${String(browserSocketPort ?? port)}/devtools/browser/fake`,
      }),
    );
  });
  const verifyClient: VerifyClientCallbackAsync = (info, done) => {
    const status = opts.handshakeStatuses?.[handshakes];
    handshakes += 1;
    if (opts.browserSocketRedirect !== undefined && info.req.url === '/devtools/browser/fake') {
      done(false, 302, 'Found', { Location: opts.browserSocketRedirect });
      return;
    }
    const refused =
      requiredSocketAuthorization !== undefined && info.req.headers.authorization !== requiredSocketAuthorization;
    const answer = (): void => {
      if (refused) done(false, 401);
      else done(true);
    };
    if (status !== undefined && status !== 101) done(false, status);
    else if (opts.handshakeDelayMs === undefined) answer();
    else setTimeout(answer, opts.handshakeDelayMs);
  };
  const sockets = new WebSocketServer({ server, verifyClient });
  sockets.on('connection', (socket, request) => {
    authSeen.push(request.headers.authorization ?? '');
    connections += 1;
    socket.on('message', (raw) => {
      const message = JSON.parse(cdpMessageText(raw)) as Record<string, unknown>;
      frames.push(message);
      if (
        commandFailures[0]?.method === message.method &&
        (commandFailures[0].sessionOnly !== true || typeof message.sessionId === 'string')
      ) {
        const failure = commandFailures.shift();
        socket.send(
          JSON.stringify({
            id: message.id,
            sessionId: message.sessionId,
            error: { code: -32000, message: failure?.message },
          }),
        );
        return;
      }
      if (opts.unresponsive === 'page-target' && message.sessionId === 'hung-session') return;
      if (message.method === 'Target.setAutoAttach' && typeof message.sessionId !== 'string') {
        if (opts.unresponsive === 'browser') return;
        if (opts.unresponsive === 'page-target')
          socket.send(
            JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: 'hung-session',
                waitingForDebugger: false,
                targetInfo: {
                  type: 'page',
                  targetId: 'HUNG-TARGET',
                  browserContextId: 'default-context',
                  title: '',
                  url: 'about:blank',
                  attached: true,
                  canAccessOpener: false,
                },
              },
            }),
          );
      }
      if (message.method === 'Target.attachToTarget') {
        opts.onAttach?.();
        void Promise.resolve(opts.attachGate).then(() => {
          socket.send(JSON.stringify({ id: message.id, result: { sessionId: 'termination-session' } }));
        });
        return;
      }
      if (message.method === 'Target.attachToBrowserTarget' && opts.browserAttachGate !== undefined) {
        const sessionId = `metadata-session-${String(++browserSessions)}`;
        opts.onBrowserAttach?.();
        void opts.browserAttachGate.then(() => {
          socket.send(JSON.stringify({ id: message.id, result: { sessionId } }));
        });
        return;
      }
      if (message.method === 'SystemInfo.getInfo') {
        opts.onBrowserInfo?.();
        if (opts.disconnectOnBrowserInfo === true) {
          socket.terminate();
          return;
        }
      }
      if (
        opts.contextlessTarget !== undefined &&
        opts.contextlessTarget !== false &&
        message.method === 'Target.setAutoAttach'
      ) {
        socket.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              ...(opts.contextlessTarget === true ? { sessionId: 'contextless' } : opts.contextlessTarget),
              targetInfo: { type: 'page', targetId: 'transient' },
            },
          }),
        );
      }
      const result =
        message.method === 'Browser.getVersion'
          ? {
              product: 'Chrome/150.0.0.0',
              userAgent: opts.userAgent ?? 'HeadlessChrome/150.0.0.0',
              revision: 'test',
              protocolVersion: '1.3',
            }
          : message.method === 'SystemInfo.getInfo'
            ? { commandLine: opts.browserCommandLine ?? '/test/chrome', gpu: { devices: opts.gpuDevices } }
            : message.method === 'Target.attachToBrowserTarget'
              ? { sessionId: `metadata-session-${String(++browserSessions)}` }
              : message.method === 'Target.getTargetInfo'
                ? { targetInfo: { targetId: 'T1', type: 'page', title: 'Test', url: 'https://example.com/' } }
                : message.method === 'Network.streamResourceContent'
                  ? { bufferedData: opts.bufferedData }
                  : {};
      const reply = JSON.stringify({ id: message.id, sessionId: message.sessionId, result });
      if (message.method === 'SystemInfo.getInfo' && message.sessionId === undefined && opts.rootBrowserInfoGate) {
        void opts.rootBrowserInfoGate.then(() => {
          socket.send(reply);
        });
      } else socket.send(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    httpUrl: `http://127.0.0.1:${String(port)}`,
    frames,
    authSeen,
    httpPaths,
    queueCommandFailure(failure: { method: string; message: string; sessionOnly?: boolean }) {
      commandFailures.push(failure);
    },
    /** From now on, advertise the browser socket on another port. */
    advertiseBrowserSocketOn(otherPort: number) {
      browserSocketPort = otherPort;
    },
    /** From now on, refuse WebSocket upgrades that carry any other Authorization value. */
    requireSocketAuthorization(value: string) {
      requiredSocketAuthorization = value;
    },
    dropConnections() {
      for (const socket of sockets.clients) socket.terminate();
    },
    get connections() {
      return connections;
    },
    get handshakes() {
      return handshakes;
    },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => {
        sockets.close(() => {
          resolve();
        });
      });
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
