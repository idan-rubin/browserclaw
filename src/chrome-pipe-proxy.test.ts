import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { startChromePipeProxy, type ChromePipeProxy } from './chrome-pipe-proxy.js';

interface Command {
  id: number;
  method: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

function fixture(respond?: (command: Command) => Record<string, unknown> | null | undefined) {
  const input = new PassThrough();
  const output = new PassThrough();
  const commands: Command[] = [];
  let session = 0;
  let buffered = '';
  const emit = (message: object) => output.write(`${JSON.stringify(message)}\0`);
  input.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    for (let end = buffered.indexOf('\0'); end !== -1; end = buffered.indexOf('\0')) {
      const command = JSON.parse(buffered.slice(0, end)) as Command;
      buffered = buffered.slice(end + 1);
      commands.push(command);
      const result =
        command.method === 'Target.attachToBrowserTarget' || command.method === 'Target.attachToTarget'
          ? { sessionId: `session-${String(++session)}` }
          : command.method === 'Target.getTargets'
            ? { targetInfos: [{ targetId: 'page-1', type: 'page', title: 'Fixture', url: 'about:blank' }] }
            : { method: command.method };
      const response = respond?.(command);
      if (response === null) continue;
      emit({
        id: command.id,
        ...(response ?? { result }),
        ...(command.sessionId !== undefined ? { sessionId: command.sessionId } : {}),
      });
    }
  });
  return { input, output, commands, emit };
}

function call(socket: WebSocket, id: number, method: string, params?: object, sessionId?: string) {
  const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Fixture response timed out'));
    }, 1500);
    const onMessage = (data: Buffer) => {
      const message = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (message.id !== id) return;
      cleanup();
      resolve(message);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
    };
    socket.on('message', onMessage);
  });
  socket.send(JSON.stringify({ id, method, params, sessionId }));
  return reply;
}

describe('authenticated Chrome pipe proxy', () => {
  let proxy: ChromePipeProxy | undefined;

  afterEach(async () => {
    await proxy?.close();
    vi.restoreAllMocks();
  });

  async function connect() {
    if (!proxy) throw new Error('Fixture proxy is not ready');
    const response = await fetch(`${proxy.cdpUrl}/json/version`);
    const version = (await response.json()) as { webSocketDebuggerUrl: string };
    const socket = new WebSocket(version.webSocketDebuggerUrl);
    await once(socket, 'open');
    return socket;
  }

  async function recentTargetIds(): Promise<string[]> {
    if (!proxy) throw new Error('Fixture proxy is not ready');
    const response = await fetch(`${proxy.cdpUrl}/json/list`);
    const targets = (await response.json()) as { id: string }[];
    return targets.map((target) => target.id);
  }

  it('requires the capability for discovery and WebSocket access', async () => {
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const origin = new URL(proxy.cdpUrl).origin;
    expect((await fetch(`${origin}/json/version`)).status).toBe(404);
    expect((await fetch(`${origin}/json/list`)).status).toBe(404);
    expect((await fetch(`${proxy.cdpUrl}/json/version`)).status).toBe(200);
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/devtools/browser/browserclaw`);
    const rejected = new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (request, response) => {
        resolve(response.statusCode ?? 0);
        request.destroy();
        response.destroy();
      });
      socket.once('error', reject);
    });
    expect(await rejected).toBe(404);
    expect(pipe.commands).toHaveLength(0);
  });

  it('probes Chrome through the inherited pipe', async () => {
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    await expect(proxy.probe(500)).resolves.toBe(true);
  });

  it('warns and closes the gateway when a Chrome pipe write throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    vi.spyOn(pipe.input, 'write').mockImplementationOnce(() => {
      throw new Error('private command');
    });
    await expect(proxy.probe(500)).resolves.toBe(false);
    expect(pipe.output.destroyed).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith('[browserclaw] Closing CDP gateway: Chrome pipe write failed.');
  });

  it.each(['input', 'output'] as const)('warns once when the Chrome %s stream fails', async (stream) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    pipe[stream].emit('error', new Error('private stream data'));
    await expect(proxy.probe(500)).resolves.toBe(false);
    expect(pipe.input.destroyed).toBe(true);
    expect(pipe.output.destroyed).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[browserclaw] Closing CDP gateway: Chrome ${stream} stream failed.`);
  });

  it.each(['throw', 'callback'])('warns and disconnects the affected client on a send %s error', async (kind) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    await call(client, 1, 'Browser.getVersion');
    const sessionId = pipe.commands.find((command) => command.method === 'Browser.getVersion')?.sessionId;
    const closed = once(client, 'close');
    vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce((_data, callback: unknown) => {
      const error = new Error('private client data');
      if (kind === 'throw') throw error;
      const done = callback as (error: Error) => void;
      queueMicrotask(() => {
        done(error);
      });
    });
    pipe.emit({ sessionId, method: 'Page.loadEventFired', params: { timestamp: 1 } });
    await closed;
    await expect(proxy.probe(500)).resolves.toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith('[browserclaw] Could not send CDP gateway message to client.');
  });

  it('warns without logging malformed Chrome output and closes connected clients', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    const closed = once(client, 'close');
    pipe.output.write('private malformed message\0');
    await expect(closed).resolves.toMatchObject([1007, Buffer.from('Invalid CDP message')]);
    await expect(proxy.probe(500)).resolves.toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[browserclaw] Invalid CDP message from Chrome. Closing gateway clients.',
    );
  });

  it('closes and releases a pipe whose aggregate command queue stops draining', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const writes: Buffer[] = [];
    const input = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer) {
        writes.push(chunk);
      },
    });
    const output = new PassThrough();
    const gateway = await startChromePipeProxy(input, output, 0, 512);
    proxy = gateway;
    const probes = Array.from({ length: 12 }, () => gateway.probe(500));
    await expect(Promise.all(probes)).resolves.toEqual(Array.from({ length: 12 }, () => false));
    expect(writes).toHaveLength(1);
    expect(input.destroyed).toBe(true);
    expect(output.destroyed).toBe(true);
    expect(input.writableLength).toBeLessThanOrEqual(512);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[browserclaw] Closing CDP gateway: Chrome input queue limit exceeded.',
    );
  });

  it('closes a gateway before a paused client can exceed its aggregate output queue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0, 512);
    const client = await connect();
    await call(client, 1, 'Browser.getVersion');
    const root = pipe.commands.find((command) => command.method === 'Browser.getVersion')?.sessionId;
    if (root === undefined) throw new Error('Fixture client session is missing');
    client.pause();
    vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get').mockReturnValue(500);
    const closed = once(client, 'close');
    pipe.emit({ sessionId: root, method: 'Target.targetCreated', params: { targetInfo: { targetId: 'page-2' } } });
    client.resume();
    await closed;
    await expect(proxy.probe(500)).resolves.toBe(false);
    expect(pipe.input.destroyed).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[browserclaw] Closing CDP gateway: client output queue limit exceeded.',
    );
  });

  it('identifies an oversized client queue without logging its contents', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0, 512);
    const client = await connect();
    const closed = once(client, 'close');
    client.send(JSON.stringify({ id: 1, method: 'Example', params: { text: 'x'.repeat(512) } }));
    await closed;
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[browserclaw] Closing CDP gateway: client input queue limit exceeded.',
    );
  });

  it.each(['client', 'probe'])('warns when a %s exceeds the pending command limit', async (source) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pipe = fixture((command) => (command.method === 'Page.enable' ? null : undefined));
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0, 512, 1);
    const client = await connect();
    client.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
    await vi.waitFor(() => {
      expect(pipe.commands.at(-1)?.method).toBe('Page.enable');
    });
    const closed = once(client, 'close');
    if (source === 'probe') await expect(proxy.probe(500)).resolves.toBe(false);
    else client.send(JSON.stringify({ id: 2, method: 'Browser.getVersion' }));
    await closed;
    expect(warn).toHaveBeenCalledExactlyOnceWith('[browserclaw] Closing CDP gateway: pending command limit exceeded.');
  });

  it.each(['event', 'reply'])('releases unanswered commands on a session detach %s', async (source) => {
    const pipe = fixture((command) => (command.method === 'Runtime.evaluate' ? null : undefined));
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0, 1024, 2);
    const client = await connect();
    const attached = await call(client, 1, 'Target.attachToTarget', { targetId: 'page-1', flatten: true });
    const { sessionId } = attached.result as { sessionId: string };
    client.send(JSON.stringify({ id: 2, sessionId, method: 'Runtime.evaluate' }));
    await vi.waitFor(() => {
      expect(pipe.commands.at(-1)?.method).toBe('Runtime.evaluate');
    });
    if (source === 'reply') await call(client, 3, 'Target.detachFromTarget', { sessionId });
    else {
      const root = pipe.commands.find((command) => command.method === 'Target.attachToTarget')?.sessionId;
      pipe.emit({ sessionId: root, method: 'Target.detachedFromTarget', params: { sessionId } });
    }
    client.send(JSON.stringify({ id: 4, method: 'Runtime.evaluate' }));
    await expect(call(client, 5, 'Browser.getVersion')).resolves.toMatchObject({ id: 5 });
    client.terminate();
  });

  it('keeps command and auto-attach sessions independent for concurrent clients', async () => {
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const clients = await Promise.all([connect(), connect()]);
    const replies = await Promise.all(
      clients.map((client) => call(client, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true })),
    );
    expect(replies).toEqual([
      { id: 1, result: { method: 'Target.setAutoAttach' } },
      { id: 1, result: { method: 'Target.setAutoAttach' } },
    ]);
    const roots = pipe.commands
      .filter((command) => command.method === 'Target.setAutoAttach')
      .map((command) => command.sessionId);
    expect(roots.every((root) => typeof root === 'string')).toBe(true);
    expect(new Set(roots).size).toBe(2);
    const events = clients.map(() => [] as Record<string, unknown>[]);
    clients.forEach((client, index) =>
      client.on('message', (data: Buffer) =>
        events[index].push(JSON.parse(data.toString('utf8')) as Record<string, unknown>),
      ),
    );
    roots.forEach((root, index) => {
      pipe.emit({
        sessionId: root,
        method: 'Target.attachedToTarget',
        params: {
          sessionId: `child-${String(index)}`,
          targetInfo: { type: 'page', targetId: `page-${String(index)}` },
        },
      });
      pipe.emit({ sessionId: `child-${String(index)}`, method: 'Page.loadEventFired', params: { timestamp: index } });
    });
    await vi.waitFor(() => {
      expect(events.map((items) => items.length)).toEqual([2, 2]);
    });
    expect(events[0][0].sessionId).toBeUndefined();
    expect(events[0][1].sessionId).toBe('child-0');
    expect(events[1][1].sessionId).toBe('child-1');
    const before = pipe.commands.length;
    await expect(call(clients[1], 2, 'Runtime.enable', {}, 'child-0')).resolves.toMatchObject({
      error: { message: 'Unknown CDP session.' },
    });
    expect(pipe.commands.length).toBe(before);
    for (const client of clients) client.terminate();
  });

  it('forwards child events from a split pipe batch in order without rewriting their payloads', async () => {
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    const attached = await call(client, 1, 'Target.attachToTarget', { targetId: 'page-1', flatten: true });
    const { sessionId } = attached.result as { sessionId: string };
    const received: string[] = [];
    client.on('message', (data: Buffer) => received.push(data.toString('utf8')));
    const messages = [1, 2, 3].map((index) =>
      JSON.stringify({ method: 'Page.loadEventFired', sessionId, params: { index, label: '🧭' } }, null, 2),
    );
    const batch = Buffer.from(messages.join('\0') + '\0');
    const split = batch.indexOf('🧭') + 1;
    pipe.output.write(batch.subarray(0, split));
    pipe.output.write(batch.subarray(split));
    await expect.poll(() => received).toEqual(messages);
    client.terminate();
  });

  it('provides capability-protected target discovery and an independent recovery session', async () => {
    const pipe = fixture();
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const primary = await connect();
    await call(primary, 1, 'Target.setAutoAttach', { autoAttach: true, flatten: true });
    const response = await fetch(`${proxy.cdpUrl}/json/list`);
    const targets = (await response.json()) as { id: string; webSocketDebuggerUrl: string }[];
    expect(targets[0].id).toBe('page-1');
    const recovery = new WebSocket(targets[0].webSocketDebuggerUrl);
    await once(recovery, 'open');
    const attached = await call(recovery, 1, 'Target.attachToTarget', { targetId: targets[0].id, flatten: true });
    const sessionId = (attached.result as { sessionId: string }).sessionId;
    await expect(call(recovery, 2, 'Runtime.terminateExecution', {}, sessionId)).resolves.toMatchObject({
      id: 2,
      sessionId,
      result: { method: 'Runtime.terminateExecution' },
    });
    await call(recovery, 3, 'Target.detachFromTarget', { sessionId });
    await expect(call(primary, 2, 'Browser.getVersion')).resolves.toMatchObject({
      result: { method: 'Browser.getVersion' },
    });
    primary.terminate();
    recovery.terminate();
  });

  it('remembers successful activity across clients without treating emulated focus as activation', async () => {
    const targets = ['page-1', 'page-2', 'page-3'].map((targetId) => ({ targetId, type: 'page' }));
    let rejectActivation = false;
    const pipe = fixture((command) => {
      if (command.method === 'Target.getTargets') return { result: { targetInfos: targets } };
      if (command.method === 'Target.activateTarget' && rejectActivation)
        return { error: { code: -32000, message: 'Activation failed' } };
      return undefined;
    });
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const primary = await connect();
    const other = await connect();
    await call(primary, 1, 'Target.activateTarget', { targetId: 'page-2' });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1', 'page-3']);
    await call(other, 1, 'Target.activateTarget', { targetId: 'page-3' });
    await expect(recentTargetIds()).resolves.toEqual(['page-3', 'page-2', 'page-1']);
    const attached = await call(other, 2, 'Target.attachToTarget', { targetId: 'page-1', flatten: true });
    const sessionId = (attached.result as { sessionId: string }).sessionId;
    await call(other, 3, 'Page.bringToFront', {}, sessionId);
    await expect(recentTargetIds()).resolves.toEqual(['page-1', 'page-3', 'page-2']);

    rejectActivation = true;
    await expect(call(primary, 2, 'Target.activateTarget', { targetId: 'page-2' })).resolves.toHaveProperty('error');
    const rootSessionId = pipe.commands.find((command) => command.method === 'Target.activateTarget')?.sessionId;
    pipe.emit({
      sessionId: rootSessionId,
      method: 'Target.attachedToTarget',
      params: { sessionId: 'automatic-page-2', targetInfo: targets[1] },
    });
    await call(primary, 3, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 'automatic-page-2');
    await expect(recentTargetIds()).resolves.toEqual(['page-1', 'page-3', 'page-2']);
    await call(primary, 4, 'Page.bringToFront', {}, 'automatic-page-2');
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1', 'page-3']);
    primary.terminate();
    await once(primary, 'close');
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1', 'page-3']);
    other.terminate();
  });

  it('ranks foreground target creation while leaving background and hidden targets in place', async () => {
    let targets = ['page-1', 'page-2'].map((targetId) => ({ targetId, type: 'page' }));
    let nextTarget = 2;
    const pipe = fixture((command) => {
      if (command.method === 'Target.getTargets') return { result: { targetInfos: targets } };
      if (command.method === 'Target.createTarget') {
        const targetId = `page-${String(++nextTarget)}`;
        targets.push({ targetId, type: 'page' });
        return { result: { targetId } };
      }
      if (command.method === 'Target.closeTarget') {
        targets = targets.filter((target) => target.targetId !== command.params?.targetId);
        return { result: { success: true } };
      }
      return undefined;
    });
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    await call(client, 1, 'Target.activateTarget', { targetId: 'page-2' });
    await call(client, 2, 'Target.createTarget', { url: 'about:blank', background: true });
    await call(client, 3, 'Target.createTarget', { url: 'about:blank', hidden: true });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1', 'page-3', 'page-4']);
    await call(client, 4, 'Target.createTarget', { url: 'about:blank' });
    await expect(recentTargetIds()).resolves.toEqual(['page-5', 'page-2', 'page-1', 'page-3', 'page-4']);
    await call(client, 5, 'Target.closeTarget', { targetId: 'page-5' });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1', 'page-3', 'page-4']);
    client.terminate();
  });

  it('learns observed tab selection changes without reordering repeated multi-window snapshots', async () => {
    const pages = ['1', '2'].map((id) => ({ targetId: `page-${id}`, parentId: `tab-${id}`, type: 'page' }));
    let tabs = ['1', '2'].map((id) => ({ targetId: `tab-${id}`, type: 'tab', embedderData: { tabActive: true } }));
    const pipe = fixture((command) =>
      command.method === 'Target.getTargets'
        ? { result: { targetInfos: command.params?.filter === undefined ? pages : tabs } }
        : undefined,
    );
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    await call(client, 1, 'Target.activateTarget', { targetId: 'page-2' });
    await call(client, 2, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1']);
    await call(client, 3, 'Target.activateTarget', { targetId: 'page-1' });
    await call(client, 4, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await expect(recentTargetIds()).resolves.toEqual(['page-1', 'page-2']);

    tabs = tabs.map((tab) => ({ ...tab, embedderData: { tabActive: tab.targetId === 'tab-1' } }));
    await call(client, 5, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    tabs = tabs.map((tab) => ({ ...tab, embedderData: { tabActive: tab.targetId === 'tab-2' } }));
    await call(client, 6, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1']);
    await call(client, 7, 'Target.activateTarget', { targetId: 'page-1' });
    await call(client, 8, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await expect(recentTargetIds()).resolves.toEqual(['page-1', 'page-2']);
    client.terminate();
  });

  it('uses uniquely observed selection and discards activity for targets absent from discovery', async () => {
    let pages = ['1', '2'].map((id) => ({ targetId: `page-${id}`, parentId: `tab-${id}`, type: 'page' }));
    const tabs = ['1', '2'].map((id) => ({
      targetId: `tab-${id}`,
      type: 'tab',
      embedderData: { tabActive: id === '2' },
    }));
    const pipe = fixture((command) =>
      command.method === 'Target.getTargets'
        ? { result: { targetInfos: command.params?.filter === undefined ? pages : tabs } }
        : undefined,
    );
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    await call(client, 1, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1']);
    const restored = [...pages];
    pages = pages.filter((page) => page.targetId !== 'page-2');
    await expect(recentTargetIds()).resolves.toEqual(['page-1']);
    pages = restored;
    await expect(recentTargetIds()).resolves.toEqual(['page-1', 'page-2']);
    client.terminate();
  });

  it('keeps newer explicit activity when an older selection query replies late', async () => {
    const pages = ['1', '2'].map((id) => ({ targetId: `page-${id}`, parentId: `tab-${id}`, type: 'page' }));
    let pendingSelection: Command | undefined;
    const pipe = fixture((command) => {
      if (command.method !== 'Target.getTargets') return undefined;
      if (command.params?.filter === undefined) return { result: { targetInfos: pages } };
      pendingSelection = command;
      return null;
    });
    proxy = await startChromePipeProxy(pipe.input, pipe.output, 0);
    const client = await connect();
    const queried = call(client, 1, 'Target.getTargets', { filter: [{ type: 'tab' }] });
    await vi.waitFor(() => {
      expect(pendingSelection).toBeDefined();
    });
    await call(client, 2, 'Target.activateTarget', { targetId: 'page-2' });
    pipe.emit({
      id: pendingSelection?.id,
      sessionId: pendingSelection?.sessionId,
      result: {
        targetInfos: ['1', '2'].map((id) => ({
          targetId: `tab-${id}`,
          type: 'tab',
          embedderData: { tabActive: id === '1' },
        })),
      },
    });
    await queried;
    await expect(recentTargetIds()).resolves.toEqual(['page-2', 'page-1']);
    client.terminate();
  });
});
