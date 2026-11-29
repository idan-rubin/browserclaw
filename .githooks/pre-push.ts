#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

for (const check of ['format:check', 'lint']) {
  const result = spawnSync('npm', ['run', '--silent', check], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}
