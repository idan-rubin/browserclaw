import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex, Readable, Writable } from 'node:stream';

import WebSocket, { type RawData, WebSocketServer } from 'ws';

import { MAX_CDP_MESSAGE_BYTES, checkCdpMessage } from './cdp-limits.js';

// Remote uploads can send nearly 50 MiB of files as one base64 command.
const MAX_CDP_COMMAND_BYTES = 256 * 1024 * 1024;
const MAX_PENDING_COMMANDS = 10_000;

export interface LocalChromePipe {
  send(command: object): void;
  close(): void;
  onmessage?: (message: Record<string, unknown>) => void;
  onclose?: () => void;
}

type Client = WebSocket | LocalChromePipe;

const localPipes = new Map<string, { webSocketUrl: string; connect: () => Promise<LocalChromePipe> }>();

export function connectLocalChromePipe(
  configuredUrl: string | undefined,
  webSocketUrl: string,
): Promise<LocalChromePipe> | undefined {
  const pipe = configuredUrl === undefined ? undefined : localPipes.get(configuredUrl);
  return pipe?.webSocketUrl === webSocketUrl ? pipe.connect() : undefined;
}

export interface ChromePipeProxy {
  cdpPort: number;
  cdpUrl: string;
  probe(timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
}

function rawDataBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function pathMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function rejectUpgrade(socket: Duplex): void {
  socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

type TargetInfo = Record<string, unknown> & { targetId: string };

function targetInfo(value: unknown): TargetInfo | undefined {
  return typeof value === 'object' && value !== null && 'targetId' in value && typeof value.targetId === 'string'
    ? (value as TargetInfo)
    : undefined;
}

export async function startChromePipeProxy(
  chromeInput: Writable,
  chromeOutput: Readable,
  requestedPort: number,
  maxQueuedBytes = MAX_CDP_COMMAND_BYTES,
  maxPendingCommands = MAX_PENDING_COMMANDS,
): Promise<ChromePipeProxy> {
  if (!Number.isSafeInteger(maxQueuedBytes) || maxQueuedBytes < 1 || maxQueuedBytes > MAX_CDP_COMMAND_BYTES)
    throw new RangeError('Invalid CDP gateway queue limit.');
  if (!Number.isSafeInteger(maxPendingCommands) || maxPendingCommands < 1 || maxPendingCommands > MAX_PENDING_COMMANDS)
    throw new RangeError('Invalid CDP gateway command limit.');
  const token = randomBytes(32).toString('hex');
  const rootPath = `/${token}`;
  const versionPath = `${rootPath}/json/version`;
  const socketPath = `${rootPath}/devtools/browser/browserclaw`;
  let cdpUrl = '';
  let webSocketUrl = '';
  const buffered: Buffer[] = [];
  let bufferedBytes = 0;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let nextProbeId = -1;
  let nextForwardedId = 1_000_000_000;
  let chromeBackpressured = false;
  const maxReplyBytes = Math.min(maxQueuedBytes, MAX_CDP_MESSAGE_BYTES);
  let queuedClientBytes = 0;
  const internalCommands = new Map<number, (message?: Record<string, unknown>) => void>();
  const clients = new Set<Client>();
  const sockets = new Map<WebSocket, Duplex>();
  const clientRoots = new Map<Client, string>();
  const sessionOwners = new Map<string, Client>();
  const sessionTargets = new Map<string, string>();
  const targetParents = new Map<string, string>();
  const targetActivity = new Map<string, number>();
  const selectedTabs = new Map<string, boolean>();
  let activitySequence = 0;
  const pendingCommands = new Map<
    number,
    {
      client: Client;
      id: number;
      method?: string;
      requestedSessionId?: string;
      requestedTargetId?: string;
      relatedPageId?: string | null;
      createsForegroundTarget?: boolean;
      requestedAt: number;
      sessionId?: string;
    }
  >();

  const noteActivity = (targetId: string | undefined): void => {
    if (targetId === undefined) return;
    targetActivity.set(targetId, ++activitySequence);
    // Don't count an explicit activation again when the next tab query observes it.
    const parent = targetParents.get(targetId);
    if (parent !== undefined) selectedTabs.set(parent, true);
  };
  const forgetSession = (sessionId: string): void => {
    sessionOwners.delete(sessionId);
    sessionTargets.delete(sessionId);
    for (const [id, pending] of pendingCommands) if (pending.sessionId === sessionId) pendingCommands.delete(id);
  };

  const closeForError = (reason: string): void => {
    if (closed) return;
    console.warn(`[browserclaw] Closing CDP gateway: ${reason}.`);
    void close();
  };
  const closeForLimit = (limit: string): void => {
    closeForError(`${limit} limit exceeded`);
  };

  const rememberTarget = (info: TargetInfo): void => {
    if (info.type === 'page' && typeof info.parentId === 'string') targetParents.set(info.targetId, info.parentId);
  };
  const observeTargets = (value: unknown, requestedAt: number): TargetInfo[] => {
    const infos = (Array.isArray(value) ? value : []).flatMap((value: unknown) => {
      const info = targetInfo(value);
      return info ? [info] : [];
    });
    const active: string[] = [];
    const changed: string[] = [];
    const unknown: string[] = [];
    for (const info of infos) {
      rememberTarget(info);
      const embedderData = info.embedderData;
      if (
        activitySequence > requestedAt ||
        info.type !== 'tab' ||
        typeof embedderData !== 'object' ||
        embedderData === null ||
        !('tabActive' in embedderData) ||
        typeof embedderData.tabActive !== 'boolean'
      )
        continue;
      if (embedderData.tabActive) {
        active.push(info.targetId);
        const previous = selectedTabs.get(info.targetId);
        if (previous === false) changed.push(info.targetId);
        else if (previous === undefined) unknown.push(info.targetId);
      }
      selectedTabs.set(info.targetId, embedderData.tabActive);
    }
    if (changed.length === 1) noteActivity(changed[0]);
    else if (changed.length === 0 && active.length === 1 && unknown.length === 1) noteActivity(unknown[0]);
    return infos;
  };
  const forgetTarget = (targetId: string): void => {
    targetActivity.delete(targetId);
    selectedTabs.delete(targetId);
    targetParents.delete(targetId);
    for (const [childId, parentId] of targetParents) {
      if (parentId !== targetId) continue;
      targetParents.delete(childId);
      targetActivity.delete(childId);
    }
    for (const [sessionId, attachedTarget] of sessionTargets)
      if (attachedTarget === targetId) sessionTargets.delete(sessionId);
  };
  const recentTargets = (value: unknown, requestedAt: number): TargetInfo[] => {
    const infos = observeTargets(value, requestedAt);
    const liveTargets = new Set(infos.flatMap((info) => [info.targetId, targetParents.get(info.targetId) ?? '']));
    for (const [targetId, rank] of targetActivity)
      if (!liveTargets.has(targetId) && rank <= requestedAt) forgetTarget(targetId);
    for (const targetId of targetParents.keys()) if (!liveTargets.has(targetId)) targetParents.delete(targetId);
    for (const targetId of selectedTabs.keys()) if (!liveTargets.has(targetId)) selectedTabs.delete(targetId);
    const rank = (info: TargetInfo): number =>
      Math.max(targetActivity.get(info.targetId) ?? 0, targetActivity.get(targetParents.get(info.targetId) ?? '') ?? 0);
    return infos.sort((a, b) => rank(b) - rank(a));
  };

  let flushScheduled = false;
  const flushChrome = (): void => {
    flushScheduled = false;
    if (closed) return;
    try {
      chromeInput.uncork();
    } catch {
      closeForError('Chrome pipe write failed');
    }
  };
  const writeToChrome = (message: string, batch = false): boolean => {
    if (closed) return false;
    if (chromeInput.destroyed || !chromeInput.writable) {
      closeForError('Chrome input stream is unavailable');
      return false;
    }
    const data = Buffer.from(message + '\0');
    if (data.length > maxQueuedBytes - chromeInput.writableLength) {
      closeForLimit('Chrome input queue');
      return false;
    }
    try {
      if (batch && !flushScheduled) {
        chromeInput.cork();
        flushScheduled = true;
        queueMicrotask(flushChrome);
      }
      if (!chromeInput.write(data)) {
        chromeBackpressured = true;
        for (const client of sockets.keys()) client.pause();
      }
      return true;
    } catch {
      closeForError('Chrome pipe write failed');
      return false;
    }
  };

  const pipeCommand = (method: string, params: Record<string, unknown>, timeoutMs = 2000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (internalCommands.size + pendingCommands.size >= maxPendingCommands) {
        closeForLimit('pending command');
        reject(new Error('CDP gateway command limit reached.'));
        return;
      }
      const id = nextProbeId--;
      const timer = setTimeout(
        () => {
          finish();
        },
        Math.max(1, timeoutMs),
      );
      const finish = (message?: Record<string, unknown>): void => {
        if (!internalCommands.delete(id)) return;
        clearTimeout(timer);
        if (!message || message.error !== undefined) reject(new Error('Chrome CDP pipe command failed.'));
        else resolve((message.result ?? {}) as Record<string, unknown>);
      };
      internalCommands.set(id, finish);
      if (!writeToChrome(JSON.stringify({ id, method, params }))) finish();
    });

  const detachRoot = (sessionId: string): void => {
    if (closed) return;
    void pipeCommand('Target.detachFromTarget', { sessionId }).catch((error: unknown) => {
      if (!closed) console.warn('[browserclaw] Could not detach CDP gateway client:', error);
    });
  };

  const webSocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_CDP_COMMAND_BYTES,
  });
  const server = http.createServer((request, response) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      response.writeHead(404, { Connection: 'close', 'Content-Length': '0' }).end();
      return;
    }
    const isVersion = pathMatches(pathname, versionPath) || pathMatches(pathname, `${versionPath}/`);
    const isList = pathMatches(pathname, `${rootPath}/json/list`) || pathMatches(pathname, `${rootPath}/json`);
    if (request.method !== 'GET' || (!isVersion && !isList)) {
      response.writeHead(404, { Connection: 'close', 'Content-Length': '0' }).end();
      return;
    }
    void (async () => {
      const requestedAt = activitySequence;
      const payload = isVersion
        ? { Browser: 'Chrome', 'Protocol-Version': '1.3', webSocketDebuggerUrl: webSocketUrl }
        : await pipeCommand('Target.getTargets', {}).then(({ targetInfos }) =>
            recentTargets(targetInfos, requestedAt).map((info) => ({
              ...info,
              id: info.targetId,
              webSocketDebuggerUrl: webSocketUrl,
            })),
          );
      if (response.destroyed) return;
      const body = JSON.stringify(payload);
      response
        .writeHead(200, {
          'Cache-Control': 'no-store',
          Connection: 'close',
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(body)),
        })
        .end(body);
    })().catch((error: unknown) => {
      if (!closed) console.warn('[browserclaw] CDP gateway discovery failed:', error);
      if (!response.destroyed) response.writeHead(503, { Connection: 'close', 'Content-Length': '0' }).end();
    });
  });

  const attach = (client: Client): Promise<string> => {
    clients.add(client);
    return pipeCommand('Target.attachToBrowserTarget', {}).then((result) => {
      if (typeof result.sessionId !== 'string' || result.sessionId === '')
        throw new Error('Chrome did not attach a CDP gateway browser session.');
      if (!clients.has(client)) {
        detachRoot(result.sessionId);
        throw new Error('CDP gateway client closed during attachment.');
      }
      clientRoots.set(client, result.sessionId);
      sessionOwners.set(result.sessionId, client);
      return result.sessionId;
    });
  };

  const disconnect = (client: Client): void => {
    clients.delete(client);
    const rootSessionId = clientRoots.get(client);
    clientRoots.delete(client);
    for (const [id, pending] of pendingCommands) if (pending.client === client) pendingCommands.delete(id);
    for (const [sessionId, owner] of sessionOwners) {
      if (owner !== client) continue;
      sessionOwners.delete(sessionId);
      sessionTargets.delete(sessionId);
    }
    if (rootSessionId !== undefined) detachRoot(rootSessionId);
  };

  const forward = (client: Client, rootSessionId: string, command: Record<string, unknown>): void => {
    if (typeof command.id !== 'number' || !Number.isSafeInteger(command.id) || typeof command.method !== 'string') {
      client.close(1007, 'CDP command is missing an id');
      return;
    }
    const id = command.id;

    if (!clients.has(client)) return;
    const sessionId = typeof command.sessionId === 'string' ? command.sessionId : undefined;
    if (sessionId !== undefined && sessionOwners.get(sessionId) !== client) {
      sendToClient(client, { id, sessionId, error: { code: -32001, message: 'Unknown CDP session.' } });
      return;
    }
    if (internalCommands.size + pendingCommands.size >= maxPendingCommands) {
      closeForLimit('pending command');
      return;
    }
    const params =
      typeof command.params === 'object' && command.params !== null
        ? (command.params as Record<string, unknown>)
        : undefined;
    const requestedSessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    if (
      command.method === 'Target.detachFromTarget' &&
      requestedSessionId !== undefined &&
      sessionOwners.get(requestedSessionId) !== client
    ) {
      sendToClient(client, {
        id,
        ...(sessionId !== undefined ? { sessionId } : {}),
        error: { code: -32001, message: 'Unknown CDP session.' },
      });
      return;
    }
    const forwardedId = nextForwardedId++;
    pendingCommands.set(forwardedId, {
      client,
      id,
      sessionId,
      method: command.method,
      requestedSessionId,
      requestedTargetId: typeof params?.targetId === 'string' ? params.targetId : undefined,
      createsForegroundTarget:
        command.method === 'Target.createTarget' && params?.background !== true && params?.hidden !== true,
      requestedAt: activitySequence,
    });

    if (!writeToChrome(JSON.stringify({ ...command, id: forwardedId, sessionId: sessionId ?? rootSessionId }), true)) {
      pendingCommands.delete(forwardedId);
      client.close(1011, 'CDP pipe unavailable');
    }
  };

  const connectLocal = async (): Promise<LocalChromePipe> => {
    let root: string;
    const client: LocalChromePipe = {
      send(command) {
        if (!clients.has(client)) throw new Error('CDP pipe closed');
        forward(client, root, command as Record<string, unknown>);
      },
      close() {
        if (!clients.has(client)) return;
        disconnect(client);
        client.onclose?.();
      },
    };
    try {
      root = await attach(client);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  };

  server.on('upgrade', (request, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      rejectUpgrade(socket);
      return;
    }
    if (!pathMatches(pathname, socketPath)) {
      rejectUpgrade(socket);
      return;
    }
    webSocketServer.handleUpgrade(request, socket, head, (client) => {
      sockets.set(client, socket);
      if (chromeBackpressured) client.pause();
      const ready = attach(client);
      void ready.catch(() => {
        client.close(1011, 'CDP pipe unavailable');
      });
      client.on('message', (data, isBinary) => {
        if (isBinary) {
          client.close(1003, 'CDP messages must be text');
          return;
        }
        let command: Record<string, unknown>;
        const message = rawDataBuffer(data);
        if (message.length > maxQueuedBytes - queuedClientBytes) {
          closeForLimit('client input queue');
          return;
        }
        try {
          const parsed: unknown = JSON.parse(message.toString('utf8'));
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
            throw new Error('invalid command');
          command = parsed as Record<string, unknown>;
        } catch {
          client.close(1007, 'Invalid CDP message');
          return;
        }

        queuedClientBytes += message.length;
        void ready
          .then((rootSessionId) => {
            forward(client, rootSessionId, command);
          })
          .catch(() => {
            client.close(1011, 'CDP pipe unavailable');
          })
          .finally(() => {
            queuedClientBytes -= message.length;
          });
      });
      client.once('close', () => {
        sockets.delete(client);
        disconnect(client);
      });
      client.once('error', () => {
        if (!closed) console.warn('[browserclaw] CDP gateway client socket failed.');
        client.terminate();
      });
    });
  });

  const sendToClient = (client: Client, message: Record<string, unknown>, original?: string): void => {
    if (!(client instanceof WebSocket)) {
      client.onmessage?.(message);
      return;
    }
    if (client.readyState !== WebSocket.OPEN) return;
    const data = original ?? JSON.stringify(message);
    let queuedBytes = 0;
    for (const connected of sockets.keys()) queuedBytes += connected.bufferedAmount;
    if (Buffer.byteLength(data) > maxReplyBytes - queuedBytes) {
      closeForLimit('client output queue');
      return;
    }
    const sendFailed = (): void => {
      if (!closed) console.warn('[browserclaw] Could not send CDP gateway message to client.');
      client.terminate();
    };
    try {
      client.send(data, (error) => {
        if (error) sendFailed();
      });
    } catch {
      sendFailed();
    }
  };

  const dispatchPipeMessage = (message: Buffer): void => {
    let text: string | undefined;
    let parsed: Record<string, unknown>;
    try {
      const failure = checkCdpMessage(message, pendingCommands);
      if (failure === null) return;
      if (!failure) text = message.toString('utf8');
      const value: unknown = text === undefined ? failure : JSON.parse(text);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid message');
      parsed = value as Record<string, unknown>;
      if (typeof parsed.id === 'number' && internalCommands.has(parsed.id)) {
        internalCommands.get(parsed.id)?.(parsed);
        return;
      }
    } catch {
      console.warn('[browserclaw] Invalid CDP message from Chrome. Closing gateway clients.');
      for (const client of clients) client.close(1007, 'Invalid CDP message');
      return;
    }
    if (typeof parsed.id === 'number') {
      const pending = pendingCommands.get(parsed.id);
      pendingCommands.delete(parsed.id);
      if (!pending) return;
      const result =
        typeof parsed.result === 'object' && parsed.result !== null
          ? (parsed.result as Record<string, unknown>)
          : undefined;
      if (
        (pending.method === 'Target.attachToTarget' || pending.method === 'Target.attachToBrowserTarget') &&
        typeof result?.sessionId === 'string'
      ) {
        sessionOwners.set(result.sessionId, pending.client);
        if (pending.requestedTargetId !== undefined) sessionTargets.set(result.sessionId, pending.requestedTargetId);
      }
      if (
        parsed.error === undefined &&
        pending.method === 'Target.detachFromTarget' &&
        pending.requestedSessionId !== undefined
      ) {
        forgetSession(pending.requestedSessionId);
      }
      if (parsed.error === undefined) {
        if (pending.method === 'Target.activateTarget') noteActivity(pending.requestedTargetId);
        else if (pending.method === 'Page.bringToFront' && pending.sessionId !== undefined)
          noteActivity(sessionTargets.get(pending.sessionId));
        else if (pending.createsForegroundTarget === true && typeof result?.targetId === 'string')
          noteActivity(result.targetId);
        else if (pending.method === 'Target.getTargets') observeTargets(result?.targetInfos, pending.requestedAt);
        else if (
          pending.method === 'Target.autoAttachRelated' &&
          pending.requestedTargetId !== undefined &&
          typeof pending.relatedPageId === 'string'
        )
          targetParents.set(pending.relatedPageId, pending.requestedTargetId);
        else if (pending.method === 'Target.getTargetInfo') {
          const info = targetInfo(result?.targetInfo);
          if (info) rememberTarget(info);
        } else if (
          pending.method === 'Target.closeTarget' &&
          result?.success === true &&
          pending.requestedTargetId !== undefined
        )
          forgetTarget(pending.requestedTargetId);
      }
      parsed.id = pending.id;
      if (pending.sessionId === undefined) delete parsed.sessionId;
      else parsed.sessionId = pending.sessionId;
      sendToClient(pending.client, parsed);
      return;
    }
    const params =
      typeof parsed.params === 'object' && parsed.params !== null
        ? (parsed.params as Record<string, unknown>)
        : undefined;
    if (parsed.method === 'Target.targetDestroyed' && typeof params?.targetId === 'string')
      forgetTarget(params.targetId);
    const info = targetInfo(params?.targetInfo);
    if (info) rememberTarget(info);
    const owner = typeof parsed.sessionId === 'string' ? sessionOwners.get(parsed.sessionId) : undefined;
    if (!owner) return;
    if (parsed.method === 'Target.attachedToTarget' && typeof params?.sessionId === 'string') {
      sessionOwners.set(params.sessionId, owner);
      if (info) sessionTargets.set(params.sessionId, info.targetId);
      // Chromium reports the selected tab's page during autoAttachRelated, often without parentId.
      if (info?.type === 'page' && info.parentId === undefined && (info.subtype === undefined || info.subtype === '')) {
        const related = [...pendingCommands.values()].filter(
          (pending) =>
            pending.client === owner &&
            pending.method === 'Target.autoAttachRelated' &&
            pending.requestedTargetId !== undefined &&
            selectedTabs.has(pending.requestedTargetId) &&
            (pending.sessionId ?? clientRoots.get(owner)) === parsed.sessionId,
        );
        for (const pending of related)
          pending.relatedPageId = related.length === 1 && pending.relatedPageId === undefined ? info.targetId : null;
      }
    }
    if (parsed.method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
      forgetSession(params.sessionId);
    }
    if (parsed.sessionId === clientRoots.get(owner)) {
      delete parsed.sessionId;
      sendToClient(owner, parsed);
    } else sendToClient(owner, parsed, text);
  };

  const readPipe = (incoming: Buffer): void => {
    let start = 0;
    while (start < incoming.length) {
      const delimiter = incoming.indexOf(0, start);
      const part = incoming.subarray(start, delimiter < 0 ? incoming.length : delimiter);
      bufferedBytes += part.length;
      if (bufferedBytes > maxReplyBytes) {
        closeForLimit('Chrome output message size');
        return;
      }
      if (part.length > 0) buffered.push(part);
      if (delimiter < 0) return;
      const message = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered, bufferedBytes);
      buffered.length = 0;
      bufferedBytes = 0;
      if (message.length > 0) dispatchPipeMessage(message);
      if (closed) return;
      start = delimiter + 1;
    }
  };
  const onPipeData = (chunk: Buffer | string): void => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const first = sockets.size === 0 ? -1 : incoming.indexOf(0);
    if (first < 0 || first === incoming.length - 1) {
      readPipe(incoming);
      return;
    }
    for (const stream of sockets.values()) stream.cork();
    try {
      readPipe(incoming);
    } finally {
      for (const stream of sockets.values()) stream.uncork();
    }
  };
  chromeOutput.on('data', onPipeData);
  const onChromeDrain = (): void => {
    chromeBackpressured = false;
    for (const client of sockets.keys()) client.resume();
  };
  chromeInput.on('drain', onChromeDrain);

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    localPipes.delete(cdpUrl);
    closePromise = new Promise<void>((resolve) => {
      chromeOutput.off('data', onPipeData);
      chromeInput.off('drain', onChromeDrain);
      chromeInput.destroy();
      chromeOutput.destroy();
      buffered.length = 0;
      bufferedBytes = 0;
      for (const settle of internalCommands.values()) settle();
      pendingCommands.clear();
      sessionOwners.clear();
      sessionTargets.clear();
      targetParents.clear();
      targetActivity.clear();
      selectedTabs.clear();
      clientRoots.clear();
      for (const client of clients) {
        if (client instanceof WebSocket) client.terminate();
        else client.close();
      }
      sockets.clear();
      clients.clear();
      webSocketServer.close();
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
    return closePromise;
  };

  chromeInput.once('error', () => {
    closeForError('Chrome input stream failed');
  });
  chromeOutput.once('error', () => {
    closeForError('Chrome output stream failed');
  });
  chromeOutput.once('close', () => {
    void close();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort, '127.0.0.1');
    });
  } catch (error) {
    await close();
    throw error;
  }

  const cdpPort = (server.address() as AddressInfo).port;
  cdpUrl = `http://127.0.0.1:${String(cdpPort)}${rootPath}`;
  webSocketUrl = `ws://127.0.0.1:${String(cdpPort)}${socketPath}`;

  localPipes.set(cdpUrl, { webSocketUrl, connect: connectLocal });
  return {
    cdpPort,
    cdpUrl,
    async probe(timeoutMs) {
      if (closed) return false;
      try {
        await pipeCommand('Browser.getVersion', {}, timeoutMs);
        return true;
      } catch {
        return false;
      }
    },
    close,
  };
}
