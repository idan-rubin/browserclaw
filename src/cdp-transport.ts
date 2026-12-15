import { chromium, type Browser, type ConnectOverCDPTransport } from 'playwright-core';

import { createPopupFence } from './actions/popup-fence.js';
import { createHistoryRestore, type FrameTree } from './cdp-history.js';
import { checkCdpMessage } from './cdp-limits.js';
import { cdpNetworkLogs, createCdpNetworkLog, type ReadFrameTree } from './cdp-network-log.js';
import { cdpMessageBuffer, closeCdpSocket, openPinnedCdpSocket, type CdpEndpoint } from './cdp-network.js';
import { connectLocalChromePipe } from './chrome-pipe-proxy.js';
import { DownloadProgress } from './download-budget.js';
import { UnresponsiveCdpTargetError } from './errors.js';
import { dispatchObservation, type Observation } from './observation-source.js';
import { RESPONSE_BODY_MAX_BYTES } from './response-body.js';
import { withBrowserArtifacts } from './trace-budget.js';
import { isLocalWsl2Browser, windowsDownloadPath } from './wsl-downloads.js';

const MAX_DIAGNOSTIC_TARGETS = 3;
const MAX_DIAGNOSTIC_TARGET_ID_CHARS = 128;

// Playwright stores refs with the previous frame sequence on isolated DOM wrappers.
const RESET_RESTORED_REFS = `(() => {
  const roots = [document];
  for (const root of roots) {
    for (const element of root.querySelectorAll('*')) {
      if (Object.hasOwn(element, '_ariaRef')) delete element._ariaRef;
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
})()`;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function reportsWindowsOnlyGpuSubsystemId(systemInfo: unknown): boolean {
  const devices = record(record(systemInfo)?.gpu)?.devices;
  return Array.isArray(devices) && devices.some((device: unknown) => typeof record(device)?.subSysId === 'number');
}

function isConnectTimeout(error: unknown): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes('timeout') || message.includes('timed out');
}

function withResponseBodyBufferLimit(message: object): object {
  const command = record(message);
  if (command?.method !== 'Network.enable') return message;
  const params = record(command.params);
  const configured = params?.maxResourceBufferSize;
  const maxResourceBufferSize =
    typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? Math.min(configured, RESPONSE_BODY_MAX_BYTES)
      : RESPONSE_BODY_MAX_BYTES;
  return { ...command, params: { ...params, maxResourceBufferSize } };
}

/** Public Playwright transport API: our validated DNS pin owns the actual socket. */
export async function connectOverPinnedCdp(
  endpoint: CdpEndpoint,
  opts: { timeoutMs: number; headers?: Record<string, string>; configuredUrl?: string },
): Promise<Browser> {
  const deadline = Date.now() + Math.max(1, opts.timeoutMs);
  let redirected = endpoint.discoveryRedirected === true;
  const local =
    !redirected && Object.keys(opts.headers ?? {}).length === 0
      ? await connectLocalChromePipe(opts.configuredUrl, endpoint.url)
      : undefined;
  const socket = local
    ? undefined
    : await openPinnedCdpSocket(endpoint, {
        ...opts,
        playwrightDefaults: true,
        onRedirect: () => {
          redirected = true;
        },
      });
  const directWsl =
    socket !== undefined &&
    !redirected &&
    isLocalWsl2Browser(opts.configuredUrl ?? endpoint.url, endpoint.advertisedUrl ?? endpoint.url, socket.url);
  let windowsBrowser = directWsl && endpoint.filePathStyle === 'windows';
  let queuedSend: Promise<void> | undefined;
  let onMessage: ConnectOverCDPTransport['onmessage'];
  let onClose: ConnectOverCDPTransport['onclose'];
  const downloads = new Map<string, DownloadProgress>();
  const pending: { message: object; source?: Observation; afterDispatch?: () => void }[] = [];
  let closeReason: string | undefined;
  let closeNotified = false;
  let nextInternalId = -10_000;
  const internalReplies = new Map<number, (message: Record<string, unknown>) => void>();
  const attachedPageTargets = new Map<string, string>();
  const pendingSessionCommands = new Map<number, { sessionId: string; sentAt: number }>();
  const heldResumes = new Map<string, Promise<void>>();
  let initializing = true;
  const rejectInternalReplies = (): void => {
    const replies = [...internalReplies.values()];
    internalReplies.clear();
    for (const reply of replies) reply({ error: { message: 'CDP transport closed' } });
  };
  const close = (reason = 'CDP socket closed'): void => {
    if (closeReason !== undefined) return;
    closeReason = reason;
    pending.length = 0;
    downloads.clear();
    heldResumes.clear();
    rejectInternalReplies();
    popupFence.close();
    networkLog.clear();
    if (socket) closeCdpSocket(socket);
    else local?.close();
  };
  const notifyClose = (reason: string): void => {
    setImmediate(() => {
      closeReason ??= reason;
      downloads.clear();
      heldResumes.clear();
      rejectInternalReplies();
      popupFence.close();
      networkLog.clear();
      if (closeNotified || !onClose) return;
      closeNotified = true;
      onClose(closeReason);
    });
  };
  const scheduleMessage = (message: object, source?: Observation, afterDispatch?: () => void): void => {
    setImmediate(() => {
      if (closeReason !== undefined) return;
      if (!onMessage) {
        pending.push({ message, source, afterDispatch });
        return;
      }
      try {
        const dispatch = onMessage as (message: object) => unknown;
        void Promise.resolve(dispatchObservation(source, () => dispatch(message))).catch((error: unknown) => {
          close(error instanceof Error ? error.message : String(error));
        });
      } catch (error) {
        close(error instanceof Error ? error.message : String(error));
      }
      afterDispatch?.();
    });
  };
  const deliver = (message: Record<string, unknown>): void => {
    let source = networkLog.receive(message);
    if (message.method === 'Browser.downloadWillBegin' || message.method === 'Browser.downloadProgress') {
      const params = record(message.params);
      if (params && typeof params.guid === 'string') {
        if (message.method === 'Browser.downloadWillBegin') {
          const download = new DownloadProgress();
          downloads.set(params.guid, download);
          source = { kind: 'download', source: undefined, download };
        } else {
          if (typeof params.receivedBytes === 'number') downloads.get(params.guid)?.report(params.receivedBytes);
          if (params.state !== 'inProgress') downloads.delete(params.guid);
        }
      }
    }
    const detachedTarget =
      message.method === 'Target.detachedFromTarget' && typeof message.sessionId !== 'string'
        ? record(message.params)?.targetId
        : undefined;
    scheduleMessage(
      message,
      source,
      typeof detachedTarget === 'string'
        ? () => {
            popupFence.delivered(detachedTarget);
          }
        : undefined,
    );
  };
  const socketCommands = new Map<number, { method: string; sessionId?: string }>();
  const write = (message: object): void => {
    const command = record(message);
    const id = command?.id;
    const sessionId = command?.sessionId;
    try {
      if (socket && typeof id === 'number' && typeof command?.method === 'string') {
        if (socketCommands.size >= 10_000) throw new Error('Too many pending CDP commands');
        socketCommands.set(id, {
          method: command.method,
          sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        });
      }
      if (initializing && typeof id === 'number' && id > 0 && typeof sessionId === 'string' && sessionId !== '')
        pendingSessionCommands.set(id, { sessionId, sentAt: Date.now() });
      if (local) local.send(message);
      else socket?.send(JSON.stringify(message));
    } catch (error) {
      if (typeof id === 'number') {
        pendingSessionCommands.delete(id);
        socketCommands.delete(id);
      }
      close();
      throw error;
    }
  };
  const forward = (message: object): void => {
    const command = record(message);
    const params =
      windowsBrowser && command?.method === 'Browser.setDownloadBehavior' ? record(command.params) : undefined;
    const path = params?.downloadPath;
    const translate =
      typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\0');
    if (!translate && queuedSend === undefined) {
      write(message);
      return;
    }
    const isClosed = (): boolean =>
      closeReason !== undefined || (socket !== undefined && socket.readyState !== socket.OPEN);
    const next = (queuedSend ?? Promise.resolve())
      .then(async () => {
        if (isClosed()) return;
        const translated = translate ? await windowsDownloadPath(path) : undefined;
        if (!isClosed())
          write(translated === undefined ? message : { ...message, params: { ...params, downloadPath: translated } });
      })
      .catch((error: unknown) => {
        close(error instanceof Error ? error.message : String(error));
      });
    queuedSend = next;
    void next.then(() => {
      if (queuedSend === next) queuedSend = undefined;
    });
  };
  const transport: ConnectOverCDPTransport = {
    send(message) {
      if (closeReason !== undefined) throw new Error('CDP transport closed');
      const command = record(message);
      if (command?.method === 'Page.addScriptToEvaluateOnNewDocument')
        restore.registerWorld(command.sessionId, record(command.params)?.worldName);
      const hold =
        command?.method === 'Runtime.runIfWaitingForDebugger' && typeof command.sessionId === 'string'
          ? heldResumes.get(command.sessionId)
          : undefined;
      if (!hold) {
        forward(withResponseBodyBufferLimit(message));
        return;
      }
      void hold.then(() => {
        if (closeReason !== undefined) return;
        try {
          forward(withResponseBodyBufferLimit(message));
        } catch (error) {
          console.warn(
            `[browserclaw] could not release a tab the page opened: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    },
    close,
    get onmessage() {
      return onMessage;
    },
    set onmessage(handler) {
      onMessage = handler;
      if (handler)
        for (const { message, source, afterDispatch } of pending.splice(0))
          scheduleMessage(message, source, afterDispatch);
    },
    get onclose() {
      return onClose;
    },
    set onclose(handler) {
      onClose = handler;
      if (handler && closeReason !== undefined) notifyClose(closeReason);
    },
  };
  const sendInternal = (
    method: string,
    params?: object,
    sessionId?: string,
    onReply?: (message: Record<string, unknown>) => void,
  ): number => {
    const id = nextInternalId--;
    if (onReply) internalReplies.set(id, onReply);
    write({ id, method, ...(sessionId !== undefined ? { sessionId } : {}), params });
    return id;
  };
  const popupFence = createPopupFence({
    send: (method, params, sessionId) =>
      new Promise((resolve, reject) => {
        if (closeReason !== undefined) {
          reject(new Error('CDP transport closed'));
          return;
        }
        try {
          sendInternal(method, params, sessionId, (reply) => {
            const error = record(reply.error);
            if (error) reject(new Error(`${method}: ${typeof error.message === 'string' ? error.message : 'failed'}`));
            else resolve(record(reply.result) ?? {});
          });
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }),
  });
  const readTree: ReadFrameTree = (sessionId, receive) => {
    if (closeReason !== undefined) throw new Error('CDP transport closed');
    const id = sendInternal('Page.getFrameTree', {}, sessionId, (reply) => {
      clearTimeout(timer);
      receive(record(reply.result)?.frameTree as FrameTree | undefined);
    });
    const cancel = (): void => {
      clearTimeout(timer);
      if (internalReplies.delete(id)) receive(undefined);
    };
    const timer = setTimeout(cancel, 5000);
    timer.unref();
    return cancel;
  };
  const networkLog = createCdpNetworkLog(
    readTree,
    (method, params, sessionId, signal) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (closeReason !== undefined || signal?.aborted === true) {
          reject(new Error('CDP response stream is unavailable'));
          return;
        }
        let id: number | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          if (id !== undefined) internalReplies.delete(id);
        };
        const cancel = (): void => {
          cleanup();
          reject(new Error('CDP response stream cancelled'));
        };
        try {
          id = sendInternal(method, params, sessionId, (reply) => {
            cleanup();
            const error = record(reply.error);
            if (error) reject(new Error(typeof error.message === 'string' ? error.message : `${method} failed`));
            else resolve(record(reply.result) ?? {});
          });
          timer = setTimeout(() => {
            cleanup();
            reject(new Error(`${method} timed out`));
          }, 5000);
          timer.unref();
          signal?.addEventListener('abort', cancel, { once: true });
        } catch (error) {
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }),
  );
  const restore = createHistoryRestore({
    emit: deliver,
    readTree,
    resetRefs(sessionId, uniqueContextId) {
      sendInternal(
        'Runtime.evaluate',
        {
          uniqueContextId,
          expression: RESET_RESTORED_REFS,
        },
        sessionId,
      );
    },
  });
  const receive = (message: Record<string, unknown>): void => {
    if (closeReason !== undefined) return;
    try {
      if (typeof message.id === 'number' && message.id <= -10_000) {
        const reply = internalReplies.get(message.id);
        internalReplies.delete(message.id);
        reply?.(message);
        return;
      }
      if (typeof message.id === 'number') pendingSessionCommands.delete(message.id);
      if (initializing && message.method === 'Target.attachedToTarget') {
        const params = record(message.params);
        const target = record(params?.targetInfo);
        if (
          typeof params?.sessionId === 'string' &&
          params.sessionId !== '' &&
          typeof target?.targetId === 'string' &&
          target.targetId !== '' &&
          target.targetId.length <= MAX_DIAGNOSTIC_TARGET_ID_CHARS &&
          target.type === 'page'
        )
          attachedPageTargets.set(params.sessionId, target.targetId);
      } else if (initializing && message.method === 'Target.detachedFromTarget') {
        const detached = record(message.params)?.sessionId;
        if (typeof detached === 'string' && detached !== '') {
          attachedPageTargets.delete(detached);
          for (const [id, command] of pendingSessionCommands)
            if (command.sessionId === detached) pendingSessionCommands.delete(id);
        }
      }
      if (popupFence.receive(message)) return;
      const root = typeof message.sessionId !== 'string' || message.sessionId === '';
      if (message.method === 'Target.attachedToTarget' && root) {
        const params = record(message.params);
        const target = record(params?.targetInfo);
        const sessionId = params?.sessionId;
        if (
          target?.type !== 'browser' &&
          (typeof target?.browserContextId !== 'string' || target.browserContextId === '')
        ) {
          if (typeof sessionId === 'string' && sessionId !== '') {
            sendInternal('Runtime.runIfWaitingForDebugger', undefined, sessionId, () => {
              sendInternal('Target.detachFromTarget', { sessionId });
            });
          }
          return;
        }
      }
      if (message.method === 'Target.attachedToTarget' && root) {
        const params = record(message.params);
        const sessionId = params?.sessionId;
        const hold =
          params && typeof sessionId === 'string' && sessionId !== '' ? popupFence.attach(params) : undefined;
        if (hold && typeof sessionId === 'string') {
          heldResumes.set(sessionId, hold);
          void hold.then(() => {
            if (heldResumes.get(sessionId) === hold) heldResumes.delete(sessionId);
          });
        }
      }
      restore.receive(message);
      deliver(message);
    } catch {
      console.warn('[browserclaw] Could not process CDP transport message.');
      close();
    }
  };
  const disconnected = (): void => {
    notifyClose('CDP socket closed');
  };
  if (local) {
    local.onmessage = receive;
    local.onclose = disconnected;
  }
  socket?.on('message', (raw) => {
    if (closeReason !== undefined) return;
    try {
      const data = cdpMessageBuffer(raw);
      const failure = checkCdpMessage(data, socketCommands);
      if (failure === null) return;
      const message = failure ?? record(JSON.parse(data.toString('utf8')) as unknown);
      if (typeof message?.id === 'number') socketCommands.delete(message.id);
      if (!message) throw new Error('Invalid CDP message');
      receive(message);
    } catch {
      console.warn('[browserclaw] Invalid CDP WebSocket message.');
      close();
    }
  });
  socket?.on('close', disconnected);
  socket?.on('error', (error) => {
    notifyClose(error.message);
  });
  try {
    if (directWsl && endpoint.filePathStyle === undefined) {
      windowsBrowser = await new Promise<boolean>((resolve) => {
        const id = sendInternal('SystemInfo.getInfo', undefined, undefined, (reply) => {
          clearTimeout(timer);
          resolve(reportsWindowsOnlyGpuSubsystemId(reply.result));
        });
        const timer = setTimeout(
          () => {
            internalReplies.delete(id);
            resolve(false);
          },
          Math.max(1, Math.min(1000, Math.floor((deadline - Date.now()) / 2))),
        );
      });
    }
    const browser = await withBrowserArtifacts((artifactsDir) =>
      chromium.connectOverCDP(transport, { artifactsDir, timeout: Math.max(1, deadline - Date.now()) }),
    );
    cdpNetworkLogs.set(browser, networkLog);
    popupFence.bind(browser);
    initializing = false;
    attachedPageTargets.clear();
    pendingSessionCommands.clear();
    return browser;
  } catch (error) {
    close();
    if (isConnectTimeout(error)) {
      // The handshake shares this deadline, so a target is blamed only for a command it held for half the attempt.
      const heldSince = Date.now() - Math.max(1, opts.timeoutMs) / 2;
      const unresponsive = [
        ...new Set(
          [...pendingSessionCommands.values()]
            .filter((command) => command.sentAt <= heldSince)
            .flatMap((command) => attachedPageTargets.get(command.sessionId) ?? []),
        ),
      ].slice(0, MAX_DIAGNOSTIC_TARGETS);
      if (unresponsive.length > 0) throw new UnresponsiveCdpTargetError(unresponsive);
    }
    throw error;
  }
}
