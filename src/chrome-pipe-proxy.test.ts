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

function fixture() {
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
      emit({ id: command.id, result, ...(command.sessionId !== undefined ? { sessionId: command.sessionId } : {}) });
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

  it('closes and releases a pipe whose aggregate command queue stops draining', async () => {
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
  });

  it('closes a gateway before a paused client can exceed its aggregate output queue', async () => {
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
});
