import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { generateApiReference } from './api-reference.js';
import { renderGuide } from './guide.js';

export function buildAgentDocs(opts: { root: string; outDir: string }): void {
  const { version } = JSON.parse(readFileSync(path.join(opts.root, 'package.json'), 'utf8')) as { version: string };
  const outDir = path.resolve(opts.root, opts.outDir);
  mkdirSync(outDir, { recursive: true });
  const body = readFileSync(path.join(opts.root, 'docs/agent-guide.md'), 'utf8');
  writeFileSync(path.join(outDir, 'guide.md'), renderGuide(body, version));
  writeFileSync(path.join(outDir, 'api.json'), JSON.stringify(generateApiReference(opts.root)));
}
