#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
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
    const tracked = join(packageRoot, HOOKS);
    const custom = configured === undefined ? undefined : resolve(packageRoot, configured);
    const usesTracked = custom !== undefined && existsSync(custom) && realpathSync(custom) === realpathSync(tracked);
    if (custom !== undefined && !usesTracked) {
      console.warn(`[browserclaw] Keeping existing Git hooks in ${custom}.`);
    } else {
      const hooks = join(resolve(packageRoot, git(['rev-parse', '--git-common-dir']) ?? '.git'), 'hooks');
      const source = join(tracked, 'pre-push.ts');
      const hook = join(hooks, 'pre-push');
      if (existsSync(hook) && !readFileSync(hook).equals(readFileSync(source))) {
        console.warn(`[browserclaw] Keeping the existing pre-push hook in ${hooks}.`);
      } else {
        mkdirSync(hooks, { recursive: true });
        copyFileSync(source, hook);
        chmodSync(hook, 0o755);
      }
      // Git runs every file in core.hooksPath, so it must not stay on a tracked directory.
      if (usesTracked && git(['config', '--local', '--unset', 'core.hooksPath']) === undefined)
        throw new Error('git config --unset core.hooksPath failed');
    }
  }
} catch (err) {
  console.warn(`[browserclaw] Skipped installing git hooks: ${err instanceof Error ? err.message : String(err)}`);
}
