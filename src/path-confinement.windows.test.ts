import type * as FsPromises from 'node:fs/promises';
import { lstat, realpath, rm } from 'node:fs/promises';
import type * as Path from 'node:path';
import { win32 } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof Path>();
  return { ...actual, ...actual.win32, default: actual.win32 };
});
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FsPromises>()),
  lstat: vi.fn(),
  realpath: vi.fn(),
  rm: vi.fn(),
}));

vi.mock('./output-publish.js', () => ({
  publishOutput: vi.fn((_target: string, _root: string, write: (path: string) => Promise<void>) => write('temporary')),
}));

import { pathForWindowsFilesystem } from './file-safety.js';
import { publishOutput } from './output-publish.js';
import {
  assertSafeOutputPath,
  resolveConfinedOutputRoot,
  resolveExistingPathsWithinRoot,
  resolvePathWithinRoot,
  resolveStrictExistingPathsWithinRoot,
  resolveWritablePathWithinRoot,
  writeViaSiblingTempPath,
} from './security.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
if (originalPlatform === undefined) throw new Error('process.platform descriptor missing');

beforeEach(() => {
  vi.mocked(rm).mockResolvedValue(undefined);
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  vi.mocked(realpath).mockImplementation(((value: string) => {
    if (value === '\\\\?\\C:\\') throw new Error('Node root separator dispatch bug');
    return Promise.resolve(value);
  }) as typeof realpath);
  vi.mocked(lstat).mockImplementation(((value: string) => {
    if (value === '\\\\?\\C:\\') throw new Error('Node root separator dispatch bug');
    return Promise.resolve({
      isDirectory: () => value === 'C:\\',
      isFile: () => value !== 'C:\\',
      isSymbolicLink: () => false,
      nlink: 1,
    });
  }) as typeof lstat);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.clearAllMocks();
});

describe('Windows namespace root filesystem dispatch (platform-mocked)', () => {
  it('rejects Unicode-folded foreign UNC hosts in lexical and filesystem validators', async () => {
    const rootDir = '\\\\khost\\share\\root';
    const requestedPath = '\\\\Khost\\share\\root\\file.txt';
    // Node folds these distinct hosts together: lexical relative containment alone is insufficient.
    expect(win32.relative(rootDir, requestedPath)).toBe('file.txt');
    expect(resolvePathWithinRoot({ rootDir, requestedPath, scopeLabel: 'test' }).ok).toBe(false);
    expect((await resolveWritablePathWithinRoot({ rootDir, requestedPath, scopeLabel: 'test' })).ok).toBe(false);
    for (const resolvePaths of [resolveExistingPathsWithinRoot, resolveStrictExistingPathsWithinRoot]) {
      expect((await resolvePaths({ rootDir, requestedPaths: [requestedPath], scopeLabel: 'test' })).ok).toBe(false);
    }
    expect(lstat).not.toHaveBeenCalled();
    expect(vi.mocked(realpath).mock.calls.every(([value]) => value === rootDir)).toBe(true);
  });

  it.each([
    '\\\\other\\share\\file.txt',
    '\\\\Khost\\share\\root\\file.txt',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\file.txt',
  ])('rejects foreign output %s before probing its parent', async (targetPath) => {
    const rootDir = '\\\\khost\\share\\root';
    const writeTemp = vi.fn();
    await expect(writeViaSiblingTempPath({ rootDir, targetPath, writeTemp })).rejects.toThrow(
      'outside the allowed root',
    );
    expect(realpath).toHaveBeenCalledExactlyOnceWith(rootDir);
    expect(lstat).not.toHaveBeenCalled();
    expect(writeTemp).not.toHaveBeenCalled();
    expect(publishOutput).not.toHaveBeenCalled();
  });

  it('keeps writes and lexical paths on the trusted UNC share available (control)', async () => {
    const rootDir = '\\\\khost\\share\\root';
    const targetPath = `${rootDir}\\file.txt`;
    expect(resolvePathWithinRoot({ rootDir, requestedPath: targetPath, scopeLabel: 'test' })).toEqual({
      ok: true,
      path: targetPath,
    });
    const writeTemp = vi.fn().mockResolvedValue(undefined);
    await writeViaSiblingTempPath({ rootDir, targetPath, writeTemp });
    expect(writeTemp).toHaveBeenCalledOnce();
    expect(publishOutput).toHaveBeenCalledWith(targetPath, expect.any(String), writeTemp);
  });

  it('keeps canonical spelling of a trusted root alias available to the writer (control)', async () => {
    const rootDir = 'C:\\alias';
    const canonical = '\\\\khost\\share\\root';
    vi.mocked(realpath).mockImplementation(((value: string) =>
      Promise.resolve(value === rootDir ? canonical : value)) as typeof realpath);
    const writeTemp = vi.fn().mockResolvedValue(undefined);
    await writeViaSiblingTempPath({ rootDir, targetPath: `${canonical}\\file.txt`, writeTemp });
    expect(writeTemp).toHaveBeenCalledOnce();
  });

  it('rejects a distinct case-sensitive sibling root before staging or publication', async () => {
    const rootDir = 'C:\\Root';
    const targetPath = 'C:\\root\\file.txt';
    // Non-vacuousness: Windows lexical containment accepts this static sibling.
    expect(win32.relative(rootDir, targetPath)).toBe('file.txt');
    expect(win32.resolve(rootDir, win32.relative(rootDir, targetPath))).not.toBe(targetPath);
    const writeTemp = vi.fn();
    await expect(writeViaSiblingTempPath({ rootDir, targetPath, writeTemp })).rejects.toThrow(
      'outside the allowed root',
    );
    expect(realpath).toHaveBeenCalledWith(rootDir);
    expect(realpath).toHaveBeenCalledWith('C:\\root');
    expect(writeTemp).not.toHaveBeenCalled();
    expect(publishOutput).not.toHaveBeenCalled();
  });

  it('accepts case-insensitive aliases when canonical resolution identifies the trusted root', async () => {
    vi.mocked(realpath).mockImplementation(((value: string) =>
      Promise.resolve(value === 'C:\\root' ? 'C:\\Root' : value)) as typeof realpath);
    const writeTemp = vi.fn().mockResolvedValue(undefined);
    await writeViaSiblingTempPath({ rootDir: 'C:\\Root', targetPath: 'C:\\root\\file.txt', writeTemp });
    expect(writeTemp).toHaveBeenCalledOnce();
    expect(publishOutput).toHaveBeenCalledWith('C:\\Root\\file.txt', expect.any(String), writeTemp);
  });

  it.each([
    { rootDir: 'C:\\root', targetPath: 'C:\\root\\file:stream' },
    { rootDir: 'C:root', targetPath: 'C:\\root\\file.txt' },
    { rootDir: '\\\\?\\C:', targetPath: 'C:\\file.txt' },
  ])('rejects sibling-write aliases before filesystem work: %j', async (paths) => {
    const writeTemp = vi.fn();
    await expect(writeViaSiblingTempPath({ ...paths, writeTemp })).rejects.toThrow('namespace alias');
    expect(writeTemp).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(publishOutput).not.toHaveBeenCalled();
  });

  it.each(['C:\\', '\\\\?\\C:\\'])('publishes an ordinary sibling write below admitted root %s', async (rootDir) => {
    const writeTemp = vi.fn().mockResolvedValue(undefined);
    await writeViaSiblingTempPath({ rootDir, targetPath: 'C:\\file.txt', writeTemp });
    expect(writeTemp).toHaveBeenCalledOnce();
    expect(publishOutput).toHaveBeenCalledWith('C:\\file.txt', expect.any(String), writeTemp);
    expect(realpath).toHaveBeenCalledWith('C:\\');
    expect(realpath).not.toHaveBeenCalledWith('\\\\?\\C:\\');
  });

  it('rejects an alias returned by canonical root resolution', async () => {
    vi.mocked(realpath).mockResolvedValueOnce('C:\\root:stream');
    const writeTemp = vi.fn();
    await expect(
      writeViaSiblingTempPath({ rootDir: 'C:\\root', targetPath: 'C:\\root\\file.txt', writeTemp }),
    ).rejects.toThrow('namespace alias');
    expect(writeTemp).not.toHaveBeenCalled();
    expect(publishOutput).not.toHaveBeenCalled();
  });
  it('adapts admitted namespace roots without changing ordinary or child paths', () => {
    expect(pathForWindowsFilesystem('\\\\?\\C:\\')).toBe('C:\\');
    expect(pathForWindowsFilesystem('\\\\.\\C:\\')).toBe('C:\\');
    expect(pathForWindowsFilesystem('C:\\')).toBe('C:\\');
    expect(pathForWindowsFilesystem('\\\\?\\C:\\file.txt')).toBe('\\\\?\\C:\\file.txt');
    expect(pathForWindowsFilesystem('\\\\?\\C:')).toBe('\\\\?\\C:');
  });

  it('uses the adapted root in realpath/lstat for each confined filesystem API', async () => {
    const rootDir = '\\\\?\\C:\\';
    expect((await resolveWritablePathWithinRoot({ rootDir, requestedPath: 'file.txt', scopeLabel: 'test' })).ok).toBe(
      true,
    );
    for (const resolve of [resolveExistingPathsWithinRoot, resolveStrictExistingPathsWithinRoot]) {
      expect((await resolve({ rootDir, requestedPaths: ['file.txt'], scopeLabel: 'test' })).ok).toBe(true);
    }
    expect(realpath).toHaveBeenCalledWith('C:\\');
    expect(lstat).toHaveBeenCalledWith('C:\\');
    expect(realpath).not.toHaveBeenCalledWith(rootDir);
    expect(lstat).not.toHaveBeenCalledWith(rootDir);
  });

  it('rejects a bare namespace drive before any filesystem operation', async () => {
    const rootDir = '\\\\?\\C:';
    expect((await resolveWritablePathWithinRoot({ rootDir, requestedPath: 'file.txt', scopeLabel: 'test' })).ok).toBe(
      false,
    );
    for (const resolve of [resolveExistingPathsWithinRoot, resolveStrictExistingPathsWithinRoot]) {
      expect((await resolve({ rootDir, requestedPaths: ['file.txt'], scopeLabel: 'test' })).ok).toBe(false);
    }
    expect(lstat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
  });
});

describe('assertSafeOutputPath with allowedRoots (platform-mocked)', () => {
  const allowedRoot = 'C:\\agent\\out';
  const shareRoot = '\\\\203.0.113.7\\share\\out';

  beforeEach(() => {
    vi.mocked(lstat).mockImplementation(((value: string) => {
      if (value === allowedRoot || value === shareRoot || value === `${allowedRoot}\\inner`) {
        return Promise.resolve({ isDirectory: () => true, isSymbolicLink: () => false });
      }
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }) as typeof lstat);
  });

  it.each([
    '\\\\203.0.113.5\\share\\invoice.pdf',
    '//203.0.113.5/share/invoice.pdf',
    '\\\\?\\UNC\\203.0.113.5\\share\\invoice.pdf',
    '\\\\203.0.113.7\\other\\invoice.pdf',
    '\\\\.\\pipe\\invoice.pdf',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\invoice.pdf',
  ])('rejects foreign output %s before probing it', async (path) => {
    await expect(assertSafeOutputPath(path, [allowedRoot, shareRoot])).rejects.toThrow('outside allowed directories');
    const probed = [...vi.mocked(realpath).mock.calls, ...vi.mocked(lstat).mock.calls].map(([value]) => value);
    expect(probed.length).toBeGreaterThan(0);
    expect(probed.every((value) => value === allowedRoot || value === shareRoot)).toBe(true);
  });

  it('keeps outputs below a local allowed root available (control)', async () => {
    await expect(assertSafeOutputPath(`${allowedRoot}\\invoice.pdf`, [allowedRoot])).resolves.toBe(allowedRoot);
    expect(realpath).toHaveBeenCalledWith(allowedRoot);
  });

  it('keeps outputs on an allowed UNC share available (control)', async () => {
    await expect(assertSafeOutputPath(`${shareRoot}\\invoice.pdf`, [shareRoot])).resolves.toBe(shareRoot);
  });

  it('keeps outputs on the share an allowed root resolves to available (control)', async () => {
    vi.mocked(realpath).mockImplementation(((value: string) =>
      Promise.resolve(value === allowedRoot ? shareRoot : value)) as typeof realpath);
    await expect(assertSafeOutputPath(`${shareRoot}\\invoice.pdf`, [allowedRoot])).resolves.toBe(shareRoot);
  });

  it('rejects a local output outside every allowed root before probing it', async () => {
    await expect(assertSafeOutputPath('C:\\elsewhere\\invoice.pdf', [allowedRoot])).rejects.toThrow(
      'outside allowed directories',
    );
    const probed = [...vi.mocked(realpath).mock.calls, ...vi.mocked(lstat).mock.calls].map(([value]) => value);
    expect(probed.length).toBeGreaterThan(0);
    expect(probed.every((value) => value === allowedRoot)).toBe(true);
  });

  it('rejects a local output with no allowed roots before probing it', async () => {
    await expect(assertSafeOutputPath('C:\\elsewhere\\invoice.pdf', [])).rejects.toThrow('outside allowed directories');
    expect(realpath).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });

  it.each([
    '\\\\203.0.113.5\\share\\out',
    '\\\\203.0.113.5@SSL\\DavWWWRoot\\out',
    '\\\\?\\UNC\\203.0.113.5\\share\\out',
    '\\\\.\\pipe\\out',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\out',
  ])('rejects per-call root %s without probing it', async (root) => {
    await expect(
      resolveConfinedOutputRoot(`${allowedRoot}\\invoice.pdf`, {
        outputRoots: [allowedRoot],
        allowedOutputRoots: [root],
      }),
    ).rejects.toThrow('outside allowed directories');
    const probed = [...vi.mocked(realpath).mock.calls, ...vi.mocked(lstat).mock.calls].map(([value]) => value);
    expect(probed).not.toContain(win32.resolve(root));
  });

  it('probes only a matching local per-call root when invalid roots are also supplied', async () => {
    const innerRoot = `${allowedRoot}\\inner`;
    const rejectedRoots = [
      '\\\\203.0.113.5\\share\\out',
      '\\\\203.0.113.6@SSL\\DavWWWRoot\\out',
      '\\\\.\\pipe\\out',
      'C:\\unrelated',
    ];
    await expect(
      resolveConfinedOutputRoot(`${innerRoot}\\invoice.pdf`, {
        outputRoots: [allowedRoot],
        allowedOutputRoots: [...rejectedRoots, innerRoot],
      }),
    ).resolves.toBe(allowedRoot);
    const probed = [...vi.mocked(realpath).mock.calls, ...vi.mocked(lstat).mock.calls].map(([value]) => value);
    for (const root of rejectedRoots) expect(probed).not.toContain(win32.resolve(root));
    expect(lstat).toHaveBeenCalledWith(innerRoot);
  });

  it('keeps per-call narrowing on the configured UNC share available (control)', async () => {
    const innerRoot = `${shareRoot}\\inner`;
    vi.mocked(lstat).mockImplementation(((value: string) => {
      if (value === shareRoot || value === innerRoot) {
        return Promise.resolve({ isDirectory: () => true, isSymbolicLink: () => false });
      }
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }) as typeof lstat);
    await expect(
      resolveConfinedOutputRoot(`${innerRoot}\\invoice.pdf`, {
        outputRoots: [shareRoot],
        allowedOutputRoots: [innerRoot],
      }),
    ).resolves.toBe(shareRoot);
  });

  it.each([
    [allowedRoot, shareRoot],
    [shareRoot, allowedRoot],
  ])('accepts equivalent configured and canonical spellings for %s narrowed by %s', async (targetRoot, narrowRoot) => {
    vi.mocked(lstat).mockImplementation(((value: string) => {
      if ([allowedRoot, shareRoot, `${allowedRoot}\\inner`, `${shareRoot}\\inner`].includes(value)) {
        return Promise.resolve({ isDirectory: () => true, isSymbolicLink: () => false });
      }
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }) as typeof lstat);
    vi.mocked(realpath).mockImplementation(((value: string) =>
      Promise.resolve(
        value.startsWith(allowedRoot) ? `${shareRoot}${value.slice(allowedRoot.length)}` : value,
      )) as typeof realpath);
    await expect(
      resolveConfinedOutputRoot(`${targetRoot}\\inner\\invoice.pdf`, {
        outputRoots: [allowedRoot],
        allowedOutputRoots: [`${narrowRoot}\\inner`],
      }),
    ).resolves.toBe(shareRoot);
  });
});
