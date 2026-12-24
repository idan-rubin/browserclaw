import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type * as Fs from 'node:fs';
import { lstat, mkdtemp, opendir, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { hasWindowsPathAlias } from './file-safety.js';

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

function sameStagingEntry(current: Fs.BigIntStats, expected: Fs.BigIntStats): boolean {
  return current.dev !== 0n && current.ino !== 0n && current.dev === expected.dev && current.ino === expected.ino;
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// Some Windows runtimes follow junctions during recursive rm.
async function removeWindowsStaging(
  path: string,
  initial: Fs.BigIntStats,
  checkParent?: () => Promise<void>,
): Promise<void> {
  const check = async (): Promise<void> => {
    await checkParent?.();
    const current = await lstat(path, { bigint: true });
    if (
      !sameStagingEntry(current, initial) ||
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      (await realpath(path)) !== path
    ) {
      throw new Error('Output staging directory changed during cleanup.');
    }
  };
  await check();
  const directory = await opendir(path);
  for await (const entry of directory) {
    await check();
    const child = join(path, entry.name);
    if (hasWindowsPathAlias(child)) throw new Error('Unsafe staging entry.');
    try {
      const file = await lstat(child, { bigint: true });
      if (file.isDirectory() && !file.isSymbolicLink()) await removeWindowsStaging(child, file, check);
      else {
        await check();
        const current = await lstat(child, { bigint: true });
        if (!sameStagingEntry(current, file)) throw new Error('Output staging entry changed during cleanup.');
        await unlink(child);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  await check();
  await rmdir(path);
}

async function prepareStaging(root: string) {
  const windows = process.platform === 'win32';
  const dir = await mkdtemp(join(windows ? await realpath(tmpdir()) : root, 'output-'));
  const identity = windows ? await lstat(dir, { bigint: true }) : undefined;
  return {
    source: join(dir, 'content.part'),
    async cleanup() {
      if (!identity) return rm(dir, { recursive: true, force: true });
      try {
        const current = await lstat(dir, { bigint: true });
        if (!sameStagingEntry(current, identity)) return;
        await removeWindowsStaging(dir, identity);
      } catch (error) {
        if (!missing(error)) throw error;
      }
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
  let staging: Awaited<ReturnType<typeof prepareStaging>> | undefined;
  try {
    const directory = await lstat(parent, { bigint: true });
    if (!directory.isDirectory() || (await realpath(parent)) !== parent) throw new Error(changed);
    staging = await prepareStaging(root);
    const { source } = staging;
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
    await Promise.all([handle.close(), staging?.cleanup()]);
  }
}
