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

it.each(['.githooks/', 'absolute'])('installs the pre-push hook when hooksPath is %s', (setting) => {
  const configured = setting === 'absolute' ? join(repo, '.githooks') : setting;
  git('config', 'core.hooksPath', configured);
  prepare();
  expect(readFileSync(join(repo, '.githooks', 'pre-push'), 'utf8')).toBe(readFileSync(source, 'utf8'));
  expect(git('config', '--get', 'core.hooksPath')).toBe(configured);
});

it('preserves an existing custom hook directory', () => {
  const custom = join(repo, 'custom');
  mkdirSync(custom);
  writeFileSync(join(custom, 'pre-push'), 'custom hook');
  git('config', 'core.hooksPath', custom);
  prepare();
  expect(git('config', '--get', 'core.hooksPath')).toBe(custom);
  expect(readFileSync(join(custom, 'pre-push'), 'utf8')).toBe('custom hook');
  expect(existsSync(join(repo, '.githooks', 'pre-push'))).toBe(false);
});
