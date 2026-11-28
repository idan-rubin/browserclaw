import { defineConfig } from 'tsup';

import { buildAgentDocs } from './src/agent-docs/build.js';

export default defineConfig({
  entry: { index: 'src/index.ts', cli: 'src/cli.ts' },
  format: ['esm', 'cjs'],
  dts: { entry: { index: 'src/index.ts' } },
  clean: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  outDir: 'dist',
  noExternal: ['ipaddr.js'],
  onSuccess: async () => {
    buildAgentDocs({ root: process.cwd(), outDir: 'dist' });
  },
});
