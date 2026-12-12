import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

const source = new URL('../.githooks/pre-push.ts', import.meta.url);
const installer = readFileSync(new URL('../scripts/install-git-hooks.ts', import.meta.url));
const env = { ...process.env, CI: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull };
let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();

function prepare() {
  execFileSync(process.execPath, ['--input-type=module'], {
    cwd: repo,
    input: installer,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'browserclaw-git-hooks-'));
  git('init', '--quiet');
  mkdirSync(join(repo, '.githooks'));
  copyFileSync(source, join(repo, '.githooks', 'pre-push.ts'));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const installed = () => join(repo, '.git', 'hooks', 'pre-push');
const hooksPath = () => git('config', '--default', '', '--get', 'core.hooksPath');

it('installs the pre-push hook into .git/hooks and leaves hooksPath unset', () => {
  prepare();
  expect(readFileSync(installed(), 'utf8')).toBe(readFileSync(source, 'utf8'));
  expect(hooksPath()).toBe('');
  expect(existsSync(join(repo, '.githooks', 'pre-push'))).toBe(false);
  prepare();
  expect(readFileSync(installed(), 'utf8')).toBe(readFileSync(source, 'utf8'));
});

it.each(['.githooks/', 'absolute'])('moves off the tracked hook directory when hooksPath is %s', (setting) => {
  git('config', 'core.hooksPath', setting === 'absolute' ? join(repo, '.githooks') : setting);
  prepare();
  expect(readFileSync(installed(), 'utf8')).toBe(readFileSync(source, 'utf8'));
  expect(hooksPath()).toBe('');
});

it('preserves an existing custom hook directory', () => {
  const custom = join(repo, 'custom');
  mkdirSync(custom);
  writeFileSync(join(custom, 'pre-push'), 'custom hook');
  git('config', 'core.hooksPath', custom);
  prepare();
  expect(hooksPath()).toBe(custom);
  expect(readFileSync(join(custom, 'pre-push'), 'utf8')).toBe('custom hook');
  expect(existsSync(installed())).toBe(false);
});

it('preserves an existing pre-push hook in .git/hooks', () => {
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(installed(), 'custom hook');
  prepare();
  expect(readFileSync(installed(), 'utf8')).toBe('custom hook');
});
