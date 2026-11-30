import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureBrowserStagingDirectory, resolveBrowserStagingRoot } from './staging-directory.js';

describe.skipIf(process.platform === 'win32')('private Unix browser staging', () => {
  let parent: string;
  beforeEach(() => {
    parent = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'bc-staging-test-')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('preserves staged files across resolutions and recognizes an OS temp alias', () => {
    const alias = join(parent, 'alias');
    const physical = join(parent, 'temp');
    fs.mkdirSync(physical, { mode: 0o700 });
    fs.symlinkSync(physical, alias);
    const root = resolveBrowserStagingRoot([alias]);
    const upload = join(root, 'uploads', 'fixture.txt');
    fs.mkdirSync(join(root, 'uploads'), { recursive: true });
    fs.writeFileSync(upload, 'fixture');
    expect(resolveBrowserStagingRoot([physical])).toBe(root);
    ensureBrowserStagingDirectory(root, 'uploads');
    expect(fs.readFileSync(upload, 'utf8')).toBe('fixture');
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
  });

  it('reuses a README-staged upload created under umask 002', () => {
    const root = resolveBrowserStagingRoot([parent]);
    const uploads = join(root, 'uploads');
    execFileSync(process.execPath, ['--input-type=module', '-', uploads], {
      input: `
        import { mkdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        process.umask(0o002);
        const uploads = process.argv[2];
        mkdirSync(uploads, { recursive: true });
        writeFileSync(join(uploads, 'report.txt'), 'staged');
      `,
    });
    expect(fs.statSync(uploads).mode & 0o777).toBe(0o775);
    ensureBrowserStagingDirectory(root, 'uploads');
    expect(resolveBrowserStagingRoot([parent])).toBe(root);
    expect(fs.readdirSync(parent)).toHaveLength(1);
    expect(fs.readFileSync(join(uploads, 'report.txt'), 'utf8')).toBe('staged');
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
  });

  it.each(['foreign owner', 'shared mode', 'linked root', 'linked uploads'] as const)(
    'uses a fresh private directory for a pre-existing %s',
    (kind) => {
      const uid = process.geteuid?.() ?? -1;
      const preferred = join(parent, `browserclaw-${String(uid)}`);
      const other = join(parent, 'existing');
      fs.mkdirSync(other);
      if (kind === 'linked root') fs.symlinkSync(other, preferred);
      else fs.mkdirSync(preferred, { mode: 0o700 });
      if (kind === 'linked uploads') fs.symlinkSync(other, join(preferred, 'uploads'));
      if (kind === 'shared mode') fs.chmodSync(preferred, 0o777);
      if (kind === 'foreign owner') {
        const stat = fs.lstatSync;
        vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
          const result = stat(...args);
          if (result && args[0] === preferred) Object.defineProperty(result, 'uid', { value: uid + 1 });
          return result;
        });
      }
      const selected = resolveBrowserStagingRoot([parent]);
      expect(selected).not.toBe(preferred);
      expect(fs.statSync(selected).mode & 0o777).toBe(0o700);
      ensureBrowserStagingDirectory(selected, 'uploads');
      expect(fs.readdirSync(join(selected, 'uploads'))).toEqual([]);
      expect(fs.readdirSync(other)).toEqual([]);
    },
  );

  it('rejects replaced managed directories before use', () => {
    const root = resolveBrowserStagingRoot([parent]);
    for (const kind of ['uploads', 'downloads'] as const) {
      const directory = join(root, kind);
      ensureBrowserStagingDirectory(root, kind);
      fs.rmdirSync(directory);
      fs.symlinkSync(parent, directory);
      expect(() => {
        ensureBrowserStagingDirectory(root, kind);
      }).toThrow('no longer safe');
    }
  });

  it('selects another trusted parent when the default is unavailable', () => {
    expect(resolveBrowserStagingRoot([join(parent, 'missing'), parent])).toBe(resolveBrowserStagingRoot([parent]));
  });

  it('rejects a writable non-sticky temporary parent', () => {
    fs.chmodSync(parent, 0o777);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unavailable = resolveBrowserStagingRoot([parent]);
    expect(unavailable).toBe(join(devNull, 'browserclaw'));
    expect(() => {
      ensureBrowserStagingDirectory(unavailable, 'uploads');
    }).toThrow('No private temporary directory');
    expect(warn).toHaveBeenCalledOnce();
  });
});
