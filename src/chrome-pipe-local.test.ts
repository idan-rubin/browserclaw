import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { connectLocalChromePipe, startChromePipeProxy, type ChromePipeProxy } from './chrome-pipe-proxy.js';

interface Command {
  id: number;
  method: string;
  params?: { sessionId?: string };
  sessionId?: string;
}

let proxy: ChromePipeProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  vi.restoreAllMocks();
});

async function fixture(maxQueuedBytes?: number) {
  const output = new PassThrough();
  const commands: Command[] = [];
  const batches: number[] = [];
  const emit = (message: object) => output.write(`${JSON.stringify(message)}\0`);
  const receive = (chunk: Buffer) => {
    for (const frame of chunk.toString('utf8').split('\0')) {
      if (frame === '') continue;
      const command = JSON.parse(frame) as Command;
      commands.push(command);
      if (command.method === 'Target.attachToBrowserTarget')
        emit({ id: command.id, result: { sessionId: `root-${String(commands.length)}` } });
      else if (command.method === 'Target.detachFromTarget') emit({ id: command.id, result: {} });
    }
  };
  const input = new Writable({
    write(chunk: Buffer, _encoding, done) {
      receive(chunk);
      done();
    },
    writev(chunks, done) {
      batches.push(chunks.length);
      for (const { chunk } of chunks) receive(chunk as Buffer);
      done();
    },
  });
  const gateway = await startChromePipeProxy(input, output, 0, maxQueuedBytes);
  proxy = gateway;
  const response = await fetch(`${gateway.cdpUrl}/json/version`);
  const { webSocketDebuggerUrl: url } = (await response.json()) as { webSocketDebuggerUrl: string };
  const connect = async () => {
    const local = await connectLocalChromePipe(gateway.cdpUrl, url);
    if (!local) throw new Error('Local gateway was not found');
    return local;
  };
  return { gateway, url, connect, commands, batches, emit };
}

it('accepts a base64 upload command larger than the incoming response limit', async () => {
  const { connect, commands, emit } = await fixture();
  const local = await connect();
  const messages: object[] = [];
  local.onmessage = (message) => messages.push(message);
  local.send({
    id: 1,
    method: 'Runtime.callFunctionOn',
    params: { arguments: [{ value: 'A'.repeat(40 * 1024 * 1024) }] },
  });
  await vi.waitFor(() => {
    expect(commands.at(-1)?.method).toBe('Runtime.callFunctionOn');
  });
  emit({ id: commands.at(-1)?.id, result: {} });
  expect(messages).toEqual([{ id: 1, result: {} }]);
});

it('rejects oversized accessibility replies before dispatch and keeps the session usable', async () => {
  const { connect, commands, emit } = await fixture();
  const local = await connect();
  const messages: object[] = [];
  local.onmessage = (message) => messages.push(message);
  local.send({ id: 1, method: 'Accessibility.getFullAXTree' });
  await vi.waitFor(() => {
    expect(commands.at(-1)?.method).toBe('Accessibility.getFullAXTree');
  });
  emit({ id: commands.at(-1)?.id, result: { nodes: [{ name: 'x'.repeat(8 * 1024 * 1024) }] } });
  expect(messages[0]).toMatchObject({ id: 1, error: { code: -32000 } });
  local.send({ id: 2, method: 'Page.getFrameTree' });
  await vi.waitFor(() => {
    expect(commands.at(-1)?.method).toBe('Page.getFrameTree');
  });
  emit({ id: commands.at(-1)?.id, result: {} });
  expect(messages[1]).toMatchObject({ id: 2, result: {} });
});

it('uses only an exact pair of local discovery and socket URLs while the gateway is open', async () => {
  const { gateway, url, commands, connect } = await fixture();
  expect(connectLocalChromePipe(undefined, url)).toBeUndefined();
  expect(connectLocalChromePipe(new URL(gateway.cdpUrl).origin, url)).toBeUndefined();
  expect(connectLocalChromePipe(gateway.cdpUrl, `${url}?extra=1`)).toBeUndefined();
  expect(commands).toHaveLength(0);
  const local = await connect();
  const closed = vi.fn();
  local.onclose = closed;
  await gateway.close();
  await expect.poll(() => closed.mock.calls.length).toBe(1);
  expect(connectLocalChromePipe(gateway.cdpUrl, url)).toBeUndefined();
});

it('routes overlapping local and WebSocket IDs independently and detaches only the closed client', async () => {
  const { connect, url, commands, emit } = await fixture();
  const local = await connect();
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const localMessages: object[] = [];
  const remoteMessages: object[] = [];
  local.onmessage = (message) => localMessages.push(message);
  socket.on('message', (data: Buffer) => remoteMessages.push(JSON.parse(data.toString()) as object));
  local.send({ id: 1, method: 'Browser.getVersion' });
  socket.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
  await expect.poll(() => commands.filter((command) => command.sessionId !== undefined)).toHaveLength(2);
  const localCommand = commands.find((command) => command.method === 'Browser.getVersion');
  const remoteCommand = commands.find((command) => command.method === 'Target.getTargets');
  if (!localCommand || !remoteCommand) throw new Error('Missing forwarded command');
  expect(localCommand.id).not.toBe(remoteCommand.id);
  expect(localCommand.sessionId).not.toBe(remoteCommand.sessionId);
  emit({ id: remoteCommand.id, sessionId: remoteCommand.sessionId, result: { targetInfos: [] } });
  emit({ id: localCommand.id, sessionId: localCommand.sessionId, result: { product: 'Chrome' } });
  await expect.poll(() => localMessages).toEqual([{ id: 1, result: { product: 'Chrome' } }]);
  await expect.poll(() => remoteMessages).toEqual([{ id: 1, result: { targetInfos: [] } }]);
  local.close();
  await expect
    .poll(() => commands.at(-1))
    .toMatchObject({
      method: 'Target.detachFromTarget',
      params: { sessionId: localCommand.sessionId },
    });
  emit({ sessionId: remoteCommand.sessionId, method: 'Target.targetCreated', params: {} });
  await expect.poll(() => remoteMessages.at(-1)).toEqual({ method: 'Target.targetCreated', params: {} });
  socket.terminate();
});

it('batches same-turn local commands into a single writev in send order', async () => {
  const { connect, batches, commands } = await fixture();
  const local = await connect();
  const methods = ['Browser.getVersion', 'Target.getTargets', 'Target.getTargetInfo'];
  methods.forEach((method, id) => {
    local.send({ id, method });
  });
  await expect.poll(() => batches).toEqual([3]);
  expect(commands.slice(1).map((command) => command.method)).toEqual(methods);
  local.close();
});

it('counts all buffered local commands against the Chrome input limit before flushing', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { connect, batches, commands } = await fixture(320);
  const local = await connect();
  const closed = vi.fn();
  local.onclose = closed;
  const params = { expression: 'x'.repeat(160) };
  local.send({ id: 1, method: 'Runtime.evaluate', params });
  local.send({ id: 2, method: 'Runtime.evaluate', params });
  await expect.poll(() => closed.mock.calls.length).toBe(1);
  expect(batches).toEqual([]);
  expect(commands.map((command) => command.method)).toEqual(['Target.attachToBrowserTarget']);
  expect(warn).toHaveBeenCalledExactlyOnceWith('[browserclaw] Closing CDP gateway: Chrome input queue limit exceeded.');
});
