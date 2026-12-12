import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const workflows = path.join(root, '.github', 'workflows');

function commands(): string[] {
  const steps = readdirSync(workflows)
    .filter((file) => file.endsWith('.yml'))
    .flatMap((file) => readFileSync(path.join(workflows, file), 'utf8').split('\n'))
    .filter((line) => /^\s*-?\s*run:/.test(line));
  return [...Object.values(manifest.scripts), ...steps];
}

it('runs build and release tools only from the locked dependencies', () => {
  const locked = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));
  const tools = commands().flatMap((command) =>
    [...command.matchAll(/\bnpx\s+((?:-\S+\s+)*)(@?[\w./-]+)/g)].map((match) => match[2]),
  );

  expect(tools).not.toHaveLength(0);
  expect(tools.filter((tool) => !locked.has(tool))).toEqual([]);
});
