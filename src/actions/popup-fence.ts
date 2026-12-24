import { EventEmitter } from 'node:events';

import type { Browser } from 'playwright-core';

import {
  NAVIGATION_AUTHORITY_TIMEOUT_MS,
  createOpenedTabStanding,
  createTabFence,
  decideOpenedDocument,
  isRetiredFetchInterceptionError,
  popupFenceRegistries,
  type FenceSession,
  type PausedRequest,
  type PopupFenceRegistry,
  type PopupOpener,
  type TabFence,
} from './navigation-fence.js';

type CdpMessage = Record<string, unknown>;

export interface PopupFenceLink {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<CdpMessage>;
}

export const popupFenceTestHooks = { armDelayMs: 0, failArm: false };

const DISPOSITION_TTL_MS = 1000;
const TAB_CLOSE_TIMEOUT_MS = 2000;
const DOCUMENT_REQUESTS = { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] };

interface PendingDisposition {
  opener: PopupOpener;
  url: string;
  frameId: string | undefined;
  at: number;
  reporters: Set<string>;
  target?: OpenedTarget;
  ambiguous: boolean;
  sawDocument: boolean;
}

interface OpenedTarget {
  targetId: string;
  sessionId: string | undefined;
  entry?: PendingDisposition;
  opener?: PopupOpener;
  standing?: ReturnType<typeof createOpenedTabStanding>;
  arming?: Promise<boolean>;
  fence?: TabFence;
  release: () => void;
}

interface HiddenSession extends FenceSession {
  receive: (message: CdpMessage) => void;
  close: () => void;
  isClosed: () => boolean;
}

function record(value: unknown): CdpMessage | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as CdpMessage) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function stripHash(url: string): string {
  return url.split('#', 1)[0] ?? url;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type PopupFence = ReturnType<typeof createPopupFence>;

export function createPopupFence(link: PopupFenceLink) {
  const openers = new Map<string, PopupOpener>();
  const births = new Map<string, TabFence>();
  const sessionTargets = new Map<string, string>();
  const frameOwners = new Map<string, string>();
  const hidden = new Map<string, HiddenSession>();
  let pending: PendingDisposition[] = [];
  const opened = new Map<string, OpenedTarget>();
  const chains = new Map<string, OpenedTarget>();
  const closing = new Set<string>();
  const closeWaiters = new Map<string, Set<() => void>>();
  const quarantined = new Set<string>();
  let browserSession: Promise<string> | undefined;
  let browserSessionId: string | undefined;
  let netEnabled = false;
  let netRefused = false;
  let netSync: Promise<void> = Promise.resolve();
  let netRecheck: ReturnType<typeof setTimeout> | undefined;
  let warnedEndpoint = false;
  let closed = false;

  const ensureBrowserSession = (): Promise<string> => {
    if (browserSession) return browserSession;
    const attempt = link.send('Target.attachToBrowserTarget').then((reply) => {
      const sessionId = text(reply.sessionId);
      if (sessionId === undefined) throw new Error('Target.attachToBrowserTarget: no session');
      browserSessionId = sessionId;
      return sessionId;
    });
    browserSession = attempt;
    attempt.catch(() => {
      if (browserSession === attempt) browserSession = undefined;
    });
    return attempt;
  };

  const settled = (target: OpenedTarget): void => {
    target.opener?.tabSettled(target);
    target.entry?.opener.tabSettled(target.entry);
  };

  const prune = (now: number): void => {
    pending = pending.filter((entry) => {
      if (now - entry.at < DISPOSITION_TTL_MS) return true;
      if (!entry.target) entry.opener.tabSettled(entry);
      return false;
    });
  };

  const netWanted = (): boolean => {
    clearTimeout(netRecheck);
    const now = Date.now();
    prune(now);
    if (openers.size > 0 || [...opened.values()].some((target) => target.fence === undefined)) return true;
    const waiting = pending.filter((entry) => entry.target === undefined);
    if (waiting.length === 0) return false;
    const newest = Math.max(...waiting.map((entry) => entry.at));
    netRecheck = setTimeout(
      () => {
        void syncNet();
      },
      Math.max(1, newest + DISPOSITION_TTL_MS - now),
    );
    netRecheck.unref();
    return true;
  };

  const syncNet = (): Promise<void> => {
    netSync = netSync.then(async () => {
      if (closed) return;
      const wanted = netWanted();
      if (wanted === netEnabled) return;
      await ensureBrowserSession()
        .then((sessionId) =>
          link.send(wanted ? 'Fetch.enable' : 'Fetch.disable', wanted ? DOCUMENT_REQUESTS : {}, sessionId),
        )
        .then(
          () => {
            netEnabled = wanted;
            if (wanted) netRefused = false;
          },
          (error: unknown) => {
            if (closed) return;
            if (wanted) netRefused = true;
            if (warnedEndpoint) return;
            warnedEndpoint = true;
            console.warn(`[browserclaw] cannot fence tabs pages open on this endpoint (${describe(error)})`);
          },
        );
    });
    return netSync;
  };

  const registry: PopupFenceRegistry = {
    send: (method, params) => link.send(method, params, browserSessionId),
    register: (targetId, opener) => {
      openers.set(targetId, opener);
      return syncNet();
    },
    unregister: (targetId, opener) => {
      if (openers.get(targetId) !== opener) return;
      openers.delete(targetId);
      if (births.get(targetId)?.opener === opener) births.delete(targetId);
      void syncNet();
    },
    hasBirthFences: () => births.size > 0,
    takeBirthFence: (targetId) => {
      const fence = births.get(targetId);
      births.delete(targetId);
      return fence;
    },
  };

  const untilGone = (targetId: string): Promise<void> =>
    new Promise((resolve) => {
      const waiters = closeWaiters.get(targetId) ?? new Set<() => void>();
      closeWaiters.set(targetId, waiters);
      const timer = setTimeout(() => {
        done();
      }, TAB_CLOSE_TIMEOUT_MS);
      const done = (): void => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      waiters.add(done);
    });

  const sendClose = async (targetId: string): Promise<void> => {
    try {
      await link.send('Target.closeTarget', { targetId });
    } catch (error) {
      if (!closed) console.warn(`[browserclaw] could not close a tab the page opened: ${describe(error)}`);
    }
  };

  const closeTab = (targetId: string): Promise<void> => {
    const gone = untilGone(targetId);
    if (!closing.has(targetId)) {
      closing.add(targetId);
      void sendClose(targetId);
    }
    return gone;
  };

  const createHiddenSession = (sessionId: string): HiddenSession => {
    const events = new EventEmitter();
    let sessionClosed = false;
    return {
      send: (method, params) =>
        sessionClosed ? Promise.reject(new Error('Browserclaw session closed')) : link.send(method, params, sessionId),
      on: (event, listener) => {
        events.on(event, listener);
      },
      off: (event, listener) => {
        events.off(event, listener);
      },
      detach: async () => {
        if (sessionClosed || browserSessionId === undefined) return;
        await link.send('Target.detachFromTarget', { sessionId }, browserSessionId);
      },
      receive: (message) => {
        const method = text(message.method);
        if (method !== undefined) events.emit(method, message.params);
      },
      close: () => {
        if (sessionClosed) return;
        sessionClosed = true;
        events.emit('close');
      },
      isClosed: () => sessionClosed,
    };
  };

  const hiddenSession = (sessionId: string): HiddenSession => {
    const existing = hidden.get(sessionId);
    if (existing) return existing;
    const session = createHiddenSession(sessionId);
    hidden.set(sessionId, session);
    return session;
  };

  const armBirthFence = async (target: OpenedTarget, opener: PopupOpener): Promise<void> => {
    const { targetId } = target;
    if (popupFenceTestHooks.armDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, popupFenceTestHooks.armDelayMs));
    if (popupFenceTestHooks.failArm) throw new Error('arming failed (test hook)');
    const reply = await link.send('Target.attachToTarget', { targetId, flatten: true }, await ensureBrowserSession());
    const sessionId = text(reply.sessionId);
    if (sessionId === undefined) throw new Error('Target.attachToTarget: no session');
    const session = hiddenSession(sessionId);
    if (closing.has(targetId) || opened.get(targetId) !== target) {
      await session.detach();
      return;
    }
    const fence = createTabFence(
      {
        isClosed: session.isClosed,
        onClose: (listener) => {
          session.on('close', listener);
          return () => {
            session.off('close', listener);
          };
        },
      },
      session,
      {
        birth: {
          targetId,
          opener,
          closeTab: () => closeTab(targetId),
          onSettled: () => {
            settled(target);
          },
        },
        registry,
      },
    );
    await fence.ready;
    target.fence = fence;
    if (!session.isClosed() && !closing.has(targetId) && opened.get(targetId) === target) births.set(targetId, fence);
  };

  // Closing a tab that still waits for its debugger stalls input to its opener.
  const refuse = async (target: OpenedTarget): Promise<void> => {
    const { targetId, sessionId } = target;
    if (closing.has(targetId)) return;
    closing.add(targetId);
    births.delete(targetId);
    if (sessionId !== undefined) {
      quarantined.add(sessionId);
      try {
        await link.send('Fetch.enable', DOCUMENT_REQUESTS, sessionId);
        await link.send('Runtime.runIfWaitingForDebugger', undefined, sessionId);
      } catch (error) {
        if (!closed)
          console.warn(`[browserclaw] could not stop a tab the page opened before closing it: ${describe(error)}`);
      }
    }
    target.release();
    await sendClose(targetId);
  };

  const arm = async (target: OpenedTarget, opener: PopupOpener): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        armBirthFence(target, opener),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('timed out'));
          }, NAVIGATION_AUTHORITY_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch (error) {
      if (closed || closing.has(target.targetId) || opened.get(target.targetId) !== target) return false;
      console.warn(`[browserclaw] closed a tab the page opened because it could not be fenced: ${describe(error)}`);
      await refuse(target);
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const attribute = (target: OpenedTarget, opener: PopupOpener): void => {
    target.opener = opener;
    opener.tabOpening(target.entry ?? target);
    target.standing = createOpenedTabStanding(opener);
    const arming = arm(target, opener);
    target.arming = arming;
    void arming.then(() => {
      target.release();
      void syncNet();
    });
  };

  const track = (targetId: string, sessionId: string | undefined): OpenedTarget & { held: Promise<void> } => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target = { targetId, sessionId, release, held };
    opened.set(targetId, target);
    return target;
  };

  const settleNet = async (method: string, params: Record<string, unknown>): Promise<void> => {
    try {
      await link.send(method, params, browserSessionId);
    } catch (error) {
      if (!isRetiredFetchInterceptionError(error)) throw error;
    }
  };

  const continueNet = (requestId: string): void => {
    settleNet('Fetch.continueRequest', { requestId }).catch((error: unknown) => {
      if (!closed) console.warn(`[browserclaw] could not continue a document request: ${describe(error)}`);
    });
  };

  const stopNet = (requestId: string): void => {
    settleNet('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch((error: unknown) => {
      if (!closed) console.warn(`[browserclaw] could not stop a document request: ${describe(error)}`);
    });
  };

  // A modifier-click tab can commit a document the network never sees (service worker, blob:) before its fence arms.
  const decideUnplaced = (requestId: string, params: CdpMessage, frameId: string | undefined): void => {
    const ownerId = frameId === undefined ? undefined : frameOwners.get(frameId);
    const owner = ownerId === undefined ? undefined : opened.get(ownerId);
    const candidates = ownerId === undefined ? [...opened.values()] : owner ? [owner] : [];
    if (candidates.some((target) => target.entry?.ambiguous === true)) {
      stopNet(requestId);
      return;
    }
    const guards = candidates
      .filter((target) => target.entry !== undefined && target.fence === undefined && !closing.has(target.targetId))
      .flatMap((target) => (target.standing ? [target.standing] : []));
    if (guards.length === 0) {
      continueNet(requestId);
      return;
    }
    const request = record(params.request);
    const document = {
      url: text(request?.url) ?? '',
      headers: (record(request?.headers) ?? {}) as Record<string, string>,
      pageRequested: false,
    };
    void Promise.all(guards.map((standing) => standing.denial(document)))
      .then((refusals) => {
        if (refusals.some((refusal) => refusal !== undefined)) stopNet(requestId);
        else continueNet(requestId);
      })
      .catch((error: unknown) => {
        console.warn(`[browserclaw] stopped a document request the tab fence could not decide: ${describe(error)}`);
        stopNet(requestId);
      });
  };

  const decideNetDocument = (
    target: OpenedTarget,
    opener: PopupOpener,
    requestId: string,
    params: CdpMessage,
  ): Promise<void> => {
    const request = record(params.request);
    const stop = async (): Promise<void> => {
      await settleNet('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
      await closeTab(target.targetId);
    };
    return decideOpenedDocument(
      opener,
      {
        url: text(request?.url) ?? '',
        headers: (record(request?.headers) ?? {}) as Record<string, string>,
        frameId: target.targetId,
        mainFrameId: target.targetId,
        pageRequested: false,
        closesTab: true,
      },
      target.standing ?? createOpenedTabStanding(opener),
      {
        continue: async () => {
          if ((await target.arming) === true && !closing.has(target.targetId))
            await settleNet('Fetch.continueRequest', { requestId });
          else await settleNet('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
        },
        stop,
      },
    );
  };

  const onNetPaused = (params: CdpMessage): void => {
    const requestId = text(params.requestId);
    if (requestId === undefined) return;
    try {
      const frameId = text(params.frameId);
      const redirected = text(params.redirectedRequestId);
      let target = redirected !== undefined ? chains.get(redirected) : undefined;
      if (redirected !== undefined) chains.delete(redirected);
      if (!target && frameId !== undefined) {
        const known = opened.get(frameId);
        if (known?.fence?.committed() !== true) target = known;
        if (target?.entry) target.entry.sawDocument = true;
      }
      if (!target) {
        if (frameId !== undefined && params.resourceType === 'Document') {
          const event = params as unknown as PausedRequest;
          const ownerId = frameOwners.get(frameId);
          if (ownerId !== undefined) {
            if (openers.get(ownerId)?.interceptChild(event) === true) return;
          } else {
            for (const opener of openers.values()) if (opener.interceptChild(event)) return;
          }
          if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
            stopNet(requestId);
            return;
          }
        }
        decideUnplaced(requestId, params, frameId);
        return;
      }
      if (!target.opener || target.entry?.ambiguous === true) {
        stopNet(requestId);
        return;
      }
      chains.set(requestId, target);
      void decideNetDocument(target, target.opener, requestId, params);
    } catch (error) {
      console.warn(`[browserclaw] stopped a document request the tab fence could not place: ${describe(error)}`);
      stopNet(requestId);
    }
  };

  const onBrowserEvent = (message: CdpMessage): void => {
    const params = record(message.params);
    if (!params) return;
    if (message.method === 'Fetch.requestPaused') {
      onNetPaused(params);
      return;
    }
    const sessionId = text(params.sessionId);
    if (sessionId === undefined) return;
    if (message.method === 'Target.attachedToTarget') hiddenSession(sessionId);
    else if (message.method === 'Target.detachedFromTarget') {
      hidden.get(sessionId)?.close();
      hidden.delete(sessionId);
    }
  };

  const observe = (message: CdpMessage, sessionId: string | undefined): void => {
    const params = record(message.params);
    if (!params) return;
    if (message.method === 'Target.attachedToTarget') {
      const child = text(params.sessionId);
      const info = record(params.targetInfo);
      const targetId = text(info?.targetId);
      if (child === undefined || targetId === undefined) return;
      const parent = sessionId !== undefined ? sessionTargets.get(sessionId) : undefined;
      if (info?.type === 'page') {
        sessionTargets.set(child, targetId);
        frameOwners.set(targetId, targetId);
      } else if (parent !== undefined) {
        sessionTargets.set(child, parent);
        if (info?.type === 'iframe') frameOwners.set(targetId, parent);
      }
      return;
    }
    if (message.method === 'Target.detachedFromTarget') {
      const child = text(params.sessionId);
      if (child !== undefined) {
        sessionTargets.delete(child);
        quarantined.delete(child);
      }
      return;
    }
    if (sessionId === undefined) return;
    const openerId = sessionTargets.get(sessionId);
    if (openerId === undefined) return;
    if (message.method === 'Page.frameAttached' || message.method === 'Page.frameNavigated') {
      const frameId = text(params.frameId) ?? text(record(params.frame)?.id);
      if (frameId !== undefined) frameOwners.set(frameId, openerId);
      return;
    }
    if (message.method === 'Page.frameDetached') {
      const frameId = text(params.frameId);
      if (frameId !== undefined && params.reason !== 'swap' && frameOwners.get(frameId) === openerId)
        frameOwners.delete(frameId);
      return;
    }
    if (message.method !== 'Page.frameRequestedNavigation') return;
    if (params.disposition !== 'newTab' && params.disposition !== 'newWindow') return;
    const opener = openers.get(openerId);
    const url = text(params.url);
    if (!opener || url === undefined) return;
    const now = Date.now();
    prune(now);
    const target = stripHash(url);
    const frameId = text(params.frameId);
    // Every session with Page enabled reports the same event; one session reporting a URL twice means two tabs.
    const copy = pending.find(
      (entry) =>
        entry.opener === opener && entry.url === target && entry.frameId === frameId && !entry.reporters.has(sessionId),
    );
    if (copy) {
      copy.reporters.add(sessionId);
      return;
    }
    const entry: PendingDisposition = {
      opener,
      url: target,
      frameId,
      at: now,
      reporters: new Set([sessionId]),
      ambiguous: false,
      sawDocument: false,
    };
    for (const other of pending) {
      if (
        (!other.ambiguous && other.opener === opener) ||
        other.sawDocument ||
        other.target?.fence?.committed() === true
      )
        continue;
      if (other.target && opened.get(other.target.targetId) !== other.target) continue;
      if (other.target && closing.has(other.target.targetId)) continue;
      entry.ambiguous = other.ambiguous = true;
      if (other.target) void refuse(other.target);
    }
    pending.push(entry);
    opener.tabOpening(entry);
  };

  const claim = (params: CdpMessage): Promise<void> | undefined => {
    const info = record(params.targetInfo);
    const targetId = text(info?.targetId);
    if (closed || params.waitingForDebugger !== true || info?.type !== 'page' || targetId === undefined)
      return undefined;
    const sessionId = text(params.sessionId);
    const openerId = text(info.openerId);
    if (openerId !== undefined) {
      const opener = openers.get(openerId);
      if (!opener) return undefined;
      const target = track(targetId, sessionId);
      attribute(target, opener);
      return target.held;
    }
    if (info.url !== '') return undefined;
    prune(Date.now());
    const entry = pending.find((candidate) => candidate.target === undefined);
    if (!entry) return undefined;
    const target = track(targetId, sessionId);
    target.entry = entry;
    entry.target = target;
    if (entry.ambiguous) {
      console.warn('[browserclaw] closed a tab because multiple pages could have opened it');
      void refuse(target);
    } else if (netRefused) {
      console.warn('[browserclaw] closed a tab the page opened because this endpoint cannot fence it');
      void refuse(target);
    } else attribute(target, entry.opener);
    return target.held;
  };

  return {
    receive(message: CdpMessage): boolean {
      const sessionId = text(message.sessionId);
      try {
        observe(message, sessionId);
      } catch (error) {
        console.warn(`[browserclaw] tab fence could not read a CDP event: ${describe(error)}`);
      }
      if (sessionId === undefined) {
        if (message.method !== 'Target.attachedToTarget' && message.method !== 'Target.detachedFromTarget')
          return false;
        const child = text(record(message.params)?.sessionId);
        return child !== undefined && child === browserSessionId;
      }
      if (sessionId === browserSessionId) {
        onBrowserEvent(message);
        return true;
      }
      if (quarantined.has(sessionId) && message.method === 'Fetch.requestPaused') {
        const requestId = text(record(message.params)?.requestId);
        if (requestId !== undefined)
          link.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId).catch((error: unknown) => {
            if (!closed && quarantined.has(sessionId) && !isRetiredFetchInterceptionError(error))
              console.warn(`[browserclaw] could not stop a document request: ${describe(error)}`);
          });
        return true;
      }
      const session = hidden.get(sessionId);
      if (!session) return false;
      try {
        session.receive(message);
      } catch (error) {
        console.warn(`[browserclaw] tab fence could not handle a CDP event: ${describe(error)}`);
      }
      return true;
    },
    attach(params: CdpMessage): Promise<void> | undefined {
      try {
        return claim(params);
      } catch (error) {
        const targetId = text(record(params.targetInfo)?.targetId);
        console.warn(`[browserclaw] closed a tab the page opened because it could not be fenced: ${describe(error)}`);
        if (targetId === undefined) return undefined;
        closing.add(targetId);
        return sendClose(targetId);
      }
    },
    delivered(targetId: string): void {
      setImmediate(() => {
        for (const done of closeWaiters.get(targetId) ?? []) done();
        closeWaiters.delete(targetId);
        closing.delete(targetId);
        const target = opened.get(targetId);
        if (target) {
          target.release();
          settled(target);
        }
        opened.delete(targetId);
        for (const [frameId, owner] of frameOwners) if (owner === targetId) frameOwners.delete(frameId);
        for (const [requestId, target] of chains) if (target.targetId === targetId) chains.delete(requestId);
        void syncNet();
      });
    },
    bind(browser: Browser): void {
      popupFenceRegistries.set(browser, registry);
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearTimeout(netRecheck);
      quarantined.clear();
      for (const session of hidden.values()) session.close();
      hidden.clear();
      for (const waiters of closeWaiters.values()) for (const done of waiters) done();
      closeWaiters.clear();
      for (const target of opened.values()) target.release();
      pending = [];
      frameOwners.clear();
      opened.clear();
      chains.clear();
      births.clear();
      openers.clear();
    },
  };
}
