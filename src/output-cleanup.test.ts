import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { publishOutput } from './output-publish.js';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
if (!platform) throw new Error('Missing platform descriptor');

let root: string;
const cleanup = new Set<string>();
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'output-cleanup-')));
  cleanup.add(root);
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  for (const dir of cleanup) await rm(dir, { force: true, recursive: true });
  cleanup.clear();
  vi.clearAllMocks();
});

it('leaves a replacement staging directory alone', async () => {
  let replacement = '';
  await expect(
    publishOutput(join(root, 'target'), root, async (path) => {
      const stage = dirname(path);
      cleanup.add(stage);
      cleanup.add(stage + '-original');
      await rename(stage, stage + '-original');
      await mkdir(stage);
      await writeFile(path, 'replacement');
      replacement = path;
      throw new Error('producer stopped');
    }),
  ).rejects.toThrow('producer stopped');
  expect(await readFile(replacement, 'utf8')).toBe('replacement');
});

it('cleans real staged files without delegating junction traversal to recursive rm', async () => {
  const sentinel = join(root, 'outside');
  await writeFile(sentinel, 'kept');
  let stage = '';
  await expect(
    publishOutput(join(root, 'target'), root, async (path) => {
      stage = dirname(path);
      cleanup.add(stage);
      await writeFile(path, 'partial');
      await mkdir(join(stage, 'sub'));
      await symlink(root, join(stage, 'sub', 'link'), 'junction');
      throw new Error('producer stopped');
    }),
  ).rejects.toThrow('producer stopped');
  expect(rm).not.toHaveBeenCalled();
  await expect(realpath(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(sentinel, 'utf8')).toBe('kept');
});
