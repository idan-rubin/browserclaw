import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const workflow = path.resolve(import.meta.dirname, '..', '.github', 'workflows', 'publish.yml');

it('publishes a release from GitHub with a provenance statement', () => {
  const text = existsSync(workflow) ? readFileSync(workflow, 'utf8') : '';
  expect(text).toMatch(/^ {2}release:\n {4}types: \[published\]$/m);
  expect(text).toMatch(/^ {6}id-token: write$/m);
  expect(text).toMatch(/^ {6}- run: npm publish --provenance --access public$/m);
});
