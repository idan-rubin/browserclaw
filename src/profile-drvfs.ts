import fs from 'node:fs';
import path from 'node:path';

function isDrvfsParent(fd: number): boolean {
  if (fs.statfsSync('/proc/self/fd', { bigint: true }).type !== 0x9fa0n) return false;
  if (fs.statfsSync(`/proc/self/fd/${String(fd)}`, { bigint: true }).type !== 0x01021997n) return false;
  const ids = [...fs.readFileSync(`/proc/self/fdinfo/${String(fd)}`, 'utf8').matchAll(/^mnt_id:\s*(\d+)\s*$/gm)];
  if (ids.length !== 1) return false;
  const entries = fs
    .readFileSync('/proc/self/mountinfo', 'utf8')
    .split('\n')
    .filter((line) => line.split(' ')[0] === ids[0][1]);
  if (entries.length !== 1) return false;
  const parts = entries[0].split(' - ');
  if (parts.length !== 2 || parts[0].split(' ').length < 6) return false;
  const fields = parts[1].split(' ');
  return (
    fields.length === 3 &&
    fields[0] === '9p' &&
    fields[2].split(',').some((option) => option === 'aname=drvfs' || option.startsWith('aname=drvfs;'))
  );
}

export interface DrvfsProfileParent {
  fd: number;
  assertCurrent: () => void;
}

export function retainDrvfsProfileParent(directory: string): DrvfsProfileParent | undefined {
  if (process.platform !== 'linux') return undefined;
  let fd: number | undefined;
  try {
    if (fs.statfsSync(directory, { bigint: true }).type !== 0x01021997n) return undefined;
    let end = directory.length;
    while (end > 1 && directory[end - 1] === '/') end--;
    const entry = directory.slice(0, end);
    const identity = fs.lstatSync(entry, { bigint: true });
    if (!identity.isDirectory() || identity.isSymbolicLink()) return undefined;
    const canonical = fs.realpathSync.native(entry);
    const retained = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    fd = retained;
    const assertIdentity = (observed: fs.BigIntStats): void => {
      if (
        !observed.isDirectory() ||
        observed.isSymbolicLink() ||
        observed.dev !== identity.dev ||
        observed.ino !== identity.ino
      )
        throw new Error('Chrome profile directory changed during publication');
    };
    const assertCurrent = (): void => {
      assertIdentity(fs.fstatSync(retained, { bigint: true }));
      assertIdentity(fs.lstatSync(entry, { bigint: true }));
      if (fs.realpathSync.native(entry) !== canonical || !isDrvfsParent(retained))
        throw new Error('Chrome profile directory changed during publication');
    };
    assertCurrent();
    return { fd: retained, assertCurrent };
  } catch {
    console.warn('[browserclaw] Chrome profile mount could not be verified for DrvFS recovery');
  }
  if (fd !== undefined) fs.closeSync(fd);
  return undefined;
}

export function reopenDrvfsProfile(
  parent: DrvfsProfileParent,
  filePath: string,
  expected: fs.BigIntStats,
  payload: Buffer,
): number {
  const entry = `/proc/self/fd/${String(parent.fd)}/${path.basename(filePath)}`;
  const assertPublished = (actual: fs.BigIntStats): void => {
    if (
      !actual.isFile() ||
      actual.nlink !== 1n ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      actual.mode !== expected.mode ||
      actual.uid !== expected.uid ||
      actual.gid !== expected.gid ||
      actual.size !== expected.size ||
      actual.size !== BigInt(payload.length)
    )
      throw new Error('Chrome profile JSON publication changed');
  };
  for (let attempt = 0; ; attempt++) {
    parent.assertCurrent();
    let fd: number;
    try {
      fd = fs.openSync(entry, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 4) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      continue;
    }
    try {
      assertPublished(fs.fstatSync(fd, { bigint: true }));
      const content = Buffer.alloc(payload.length);
      let offset = 0;
      while (offset < content.length) {
        const bytes = fs.readSync(fd, content, offset, content.length - offset, offset);
        if (!bytes) break;
        offset += bytes;
      }
      if (offset !== content.length || !content.equals(payload))
        throw new Error('Chrome profile JSON publication content changed');
      assertPublished(fs.fstatSync(fd, { bigint: true }));
      assertPublished(fs.lstatSync(entry, { bigint: true }));
      parent.assertCurrent();
      return fd;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
}
