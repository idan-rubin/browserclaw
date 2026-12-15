import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type * as Fs from 'node:fs';
import { lstat, mkdtemp, opendir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// The child holds the directory as its cwd so publication never resolves a mutable parent again.
function publish(fs: typeof Fs): void {
  const [, source, leaf, dev, ino, temporary] = process.argv;
  const directory = fs.statSync('.', { bigint: true });
  if (String(directory.dev) !== dev || String(directory.ino) !== ino) process.exit(2);
  const file = fs.lstatSync(source, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n) process.exit(3);
  fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
  try {
    const staged = fs.lstatSync(temporary, { bigint: true });
    if (!staged.isFile() || staged.nlink !== 1n || staged.size !== file.size)
      throw new Error('Output file changed during publication.');
    fs.renameSync(temporary, leaf);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

export async function publishOutput(
  target: string,
  root: string,
  write: (path: string) => Promise<void>,
): Promise<void> {
  const parent = dirname(target);
  const changed = 'Unsafe output path: parent changed during publication.';
  const handle = await opendir(parent);
  let staging: string | undefined;
  try {
    const directory = await lstat(parent, { bigint: true });
    if (!directory.isDirectory() || (await realpath(parent)) !== parent) throw new Error(changed);
    staging = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : root, 'output-'));
    const source = join(staging, 'content.part');
    await write(source);
    if ((await realpath(parent)) !== parent) throw new Error(changed);
    await run(
      process.execPath,
      [
        '--input-type=commonjs',
        '-e',
        `(${publish.toString()})(require('node:fs'))`,
        '--',
        source,
        basename(target),
        String(directory.dev),
        String(directory.ino),
        `.browserclaw-output-${randomUUID()}.part`,
      ],
      { cwd: parent, env: {}, windowsHide: true },
    ).catch((error: unknown) => {
      const code = (error as { code?: unknown }).code;
      if (code === 2) throw new Error(changed);
      if (code === 3) throw new Error('Unsafe temporary output file.');
      throw new Error('Could not publish output.', { cause: error });
    });
  } finally {
    await Promise.all([
      handle.close(),
      staging === undefined ? undefined : rm(staging, { recursive: true, force: true }),
    ]);
  }
}
