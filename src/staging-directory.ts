import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import posix from 'node:path/posix';

function isOwnedDirectory(stat: fs.Stats, uid: number, privateRoot: boolean): boolean {
  // The private root already prevents other users from traversing its children.
  return stat.isDirectory() && stat.uid === uid && (!privateRoot || (stat.mode & 0o077) === 0);
}

function ensureOwnedDirectory(directory: string, uid: number, privateRoot: boolean): boolean {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return isOwnedDirectory(fs.lstatSync(directory), uid, privateRoot);
}

function assertTrustedTempParent(parent: string, uid: number): void {
  for (let current = parent; ; current = posix.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (
      !stat.isDirectory() ||
      (stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
    )
      throw new Error('BrowserClaw staging needs a trusted temporary directory.');
    if (current === posix.dirname(current)) return;
  }
}

function stagingUid(): number {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error('BrowserClaw could not determine the owner for its staging directory.');
  return uid;
}

function prepareStagingRoot(tempParent: string, uid: number): string {
  const parent = fs.realpathSync(tempParent);
  assertTrustedTempParent(parent, uid);
  const preferred = posix.join(parent, `browserclaw-${String(uid)}`);
  const prepare = (root: string): boolean =>
    ensureOwnedDirectory(root, uid, true) &&
    ['uploads', 'downloads'].every((kind) => {
      const child = fs.lstatSync(posix.join(root, kind), { throwIfNoEntry: false });
      return !child || isOwnedDirectory(child, uid, false);
    });
  if (prepare(preferred)) return preferred;
  // Leave pre-existing unsafe trees untouched.
  const fallback = fs.mkdtempSync(`${preferred}-`);
  if (!prepare(fallback)) throw new Error('BrowserClaw could not establish a private staging directory.');
  return fallback;
}

// A path below the null device cannot be created accidentally by callers staging files themselves.
const UNAVAILABLE_STAGING_ROOT = posix.join(devNull, 'browserclaw');

export function resolveBrowserStagingRoot(parents = [tmpdir(), '/tmp']): string {
  if (process.platform === 'win32') return path.join(parents[0], 'browserclaw');
  let failure: unknown;
  for (const parent of new Set(parents)) {
    try {
      return prepareStagingRoot(parent, stagingUid());
    } catch (error) {
      failure = error;
    }
  }
  console.warn(
    `[browserclaw] No private temporary directory is available for file staging (${failure instanceof Error ? failure.name : 'error'}).`,
  );
  return UNAVAILABLE_STAGING_ROOT;
}

export function ensureBrowserStagingDirectory(root: string, kind: 'uploads' | 'downloads'): void {
  if (process.platform === 'win32') {
    if (kind === 'downloads') fs.mkdirSync(path.join(root, kind), { recursive: true });
    return;
  }
  if (root === UNAVAILABLE_STAGING_ROOT)
    throw new Error('No private temporary directory is available for file staging.');
  const uid = stagingUid();
  assertTrustedTempParent(posix.dirname(root), uid);
  if (!ensureOwnedDirectory(root, uid, true) || !ensureOwnedDirectory(posix.join(root, kind), uid, false))
    throw new Error('BrowserClaw staging directory is no longer safe.');
}
