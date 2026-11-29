#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = '.githooks';
const packageRoot = fileURLToPath(new URL('..', import.meta.url));

function git(args: string[]): string | undefined {
  const result = spawnSync('git', args, { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function hasRealHooks(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => !name.endsWith('.sample') && !name.startsWith('.'));
}

try {
  const topLevel = process.env.CI ? undefined : git(['rev-parse', '--show-toplevel']);
  if (topLevel !== undefined && realpathSync(topLevel) === realpathSync(packageRoot)) {
    const configured = git(['config', '--type=path', '--get', 'core.hooksPath']);
    const commonDir = resolve(packageRoot, git(['rev-parse', '--git-common-dir']) ?? '.git');
    const effective =
      configured === undefined ? join(commonDir, 'hooks') : resolve(packageRoot, configured);
    if (configured !== HOOKS && hasRealHooks(effective)) {
      console.warn(`[browserclaw] Keeping existing Git hooks in ${effective}.`);
    } else {
      const hook = join(packageRoot, HOOKS, 'pre-push');
      copyFileSync(hook + '.ts', hook);
      chmodSync(hook, 0o755);
      if (configured !== HOOKS && git(['config', '--local', 'core.hooksPath', HOOKS]) === undefined)
        throw new Error(`git config core.hooksPath ${HOOKS} failed`);
    }
  }
} catch (err) {
  console.warn(`[browserclaw] Skipped installing git hooks: ${err instanceof Error ? err.message : String(err)}`);
}
