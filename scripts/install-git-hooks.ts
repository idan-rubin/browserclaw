#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HOOKS = '.githooks';
const packageRoot = process.cwd();

function git(args = ['rev-parse', '--show-toplevel']) {
  const result = spawnSync('git', args, { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

try {
  const topLevel = process.env.CI ? undefined : git();
  if (topLevel !== undefined && realpathSync(topLevel) === realpathSync(packageRoot)) {
    const configured = git(['config', '--type=path', '--get', 'core.hooksPath']);
    const commonDir = resolve(packageRoot, git(['rev-parse', '--git-common-dir']) ?? '.git');
    const effective = configured === undefined ? join(commonDir, 'hooks') : resolve(packageRoot, configured);
    const usesRepoHooks = existsSync(effective) && realpathSync(effective) === realpathSync(join(packageRoot, HOOKS));
    if (
      !usesRepoHooks &&
      existsSync(effective) &&
      readdirSync(effective).some((name) => !name.endsWith('.sample') && !name.startsWith('.'))
    ) {
      console.warn(`[browserclaw] Keeping existing Git hooks in ${effective}.`);
    } else {
      const hook = join(packageRoot, HOOKS, 'pre-push');
      copyFileSync(hook + '.ts', hook);
      chmodSync(hook, 0o755);
      if (!usesRepoHooks && git(['config', '--local', 'core.hooksPath', HOOKS]) === undefined)
        throw new Error(`git config core.hooksPath ${HOOKS} failed`);
    }
  }
} catch (err) {
  console.warn(`[browserclaw] Skipped installing git hooks: ${err instanceof Error ? err.message : String(err)}`);
}
