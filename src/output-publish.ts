import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type * as Fs from 'node:fs';
import { lstat, mkdtemp, opendir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

interface Publication {
  parent: string;
  source: string;
  leaf: string;
  temporary: string;
  dev: string;
  ino: string;
}

type Result = 'saved' | 'changed' | 'invalid' | 'failed';
const changed = 'Unsafe output path: parent changed during publication.';

// Synchronous requests keep cwd pinned to one verified directory until the rename finishes.
function serve(fs: typeof Fs): void {
  const home = process.cwd();
  function publish({ parent, source, leaf, temporary, dev, ino }: Publication): Result {
    process.chdir(parent);
    const directory = fs.statSync('.', { bigint: true });
    if (String(directory.dev) !== dev || String(directory.ino) !== ino) return 'changed';
    const file = fs.lstatSync(source, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n) return 'invalid';
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    try {
      const staged = fs.lstatSync(temporary, { bigint: true });
      if (!staged.isFile() || staged.nlink !== 1n || staged.size !== file.size)
        throw new Error('Output file changed during publication.');
      fs.renameSync(temporary, leaf);
      return 'saved';
    } catch (error) {
      fs.unlinkSync(temporary);
      throw error;
    }
  }
  process.on('message', (job: Publication) => {
    let result: Result;
    try {
      result = publish(job);
    } catch {
      result = 'failed';
    } finally {
      process.chdir(home);
    }
    process.send?.({ id: job.temporary, result });
  });
}

let publisher: ReturnType<typeof startPublisher> | undefined;

let handles = 0;

export function retainOutputPublisher(signal: AbortSignal, prewarm: boolean): void {
  if (signal.aborted) return;
  handles++;
  signal.addEventListener(
    'abort',
    () => {
      handles--;
      if (!handles) publisher?.closeIfIdle();
    },
    { once: true },
  );
  if (prewarm) publisher ??= startPublisher();
}

export function prepareOutputPublisher(): void {
  if (handles) publisher ??= startPublisher();
}

function startPublisher() {
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', `(${serve.toString()})(require('node:fs'))`], {
    cwd: tmpdir(),
    env: {},
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const pending = new Map<string, (status: Result) => void>();
  child.channel?.unref();
  const send = (job: Publication) =>
    new Promise<Result>((resolve) => {
      child.channel?.ref();
      pending.set(job.temporary, resolve);
      child.send(job, (error) => {
        if (error) stop();
      });
    });
  function stop(): void {
    if (publisher?.send === send) publisher = undefined;
    for (const finish of pending.values()) finish('failed');
    pending.clear();
    if (child.connected) child.disconnect();
  }
  child.on('message', ({ id, result }: { id: string; result: Result }) => {
    pending.get(id)?.(result);
    pending.delete(id);
    if (pending.size === 0) {
      child.channel?.unref();
      if (!handles) stop();
    }
  });
  child.once('error', stop);
  child.once('disconnect', stop);
  child.unref();
  return {
    send,
    closeIfIdle() {
      if (!pending.size) stop();
    },
  };
}

export async function publishOutput(
  target: string,
  root: string,
  write: (path: string) => Promise<void>,
): Promise<void> {
  const parent = dirname(target);
  const handle = await opendir(parent);
  let staging: string | undefined;
  try {
    const directory = await lstat(parent, { bigint: true });
    if (!directory.isDirectory() || (await realpath(parent)) !== parent) throw new Error(changed);
    staging = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : root, 'output-'));
    const source = join(staging, 'content.part');
    await write(source);
    if ((await realpath(parent)) !== parent) throw new Error(changed);
    const { send } = (publisher ??= startPublisher());
    const result = await send({
      parent,
      source,
      leaf: basename(target),
      dev: String(directory.dev),
      ino: String(directory.ino),
      temporary: `.browserclaw-output-${randomUUID()}.part`,
    });
    if (result === 'changed') throw new Error(changed);
    if (result === 'invalid') throw new Error('Unsafe temporary output file.');
    if (result !== 'saved') throw new Error('Could not publish output.');
  } finally {
    await Promise.all([
      handle.close(),
      staging === undefined ? undefined : rm(staging, { recursive: true, force: true }),
    ]);
  }
}
