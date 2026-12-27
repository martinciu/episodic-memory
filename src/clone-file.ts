import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/** Runs a program and throws when it fails. */
export type CloneRunner = (file: string, args: string[]) => void;

/** Both are for tests. */
export interface CloneOptions {
  platform?: NodeJS.Platform;
  run?: CloneRunner;
}

const defaultRunner: CloneRunner = (file, args) => {
  execFileSync(file, args, { stdio: 'ignore' });
};

/**
 * Copy `src` to `dest` as a copy-on-write clone where the filesystem supports it, so that the
 * copy takes no extra disk space until one side changes. Otherwise it's a plain copy. Replaces
 * an existing `dest`.
 *
 * On macOS this runs `/bin/cp -c`, because Node's `COPYFILE_FICLONE` doesn't clone on APFS and
 * `COPYFILE_FICLONE_FORCE` throws ENOSYS (measured on Node 26). On a volume that can't clone,
 * or from one volume to another, `cp -c` makes a full copy itself and still exits 0. So a
 * success here doesn't mean that the file is a clone: ask canCloneIn() when that matters. The
 * `catch` covers `cp` failing outright.
 *
 * Elsewhere `COPYFILE_FICLONE` clones on Linux filesystems that can (btrfs, XFS) and makes a
 * plain copy on the others, without starting a process.
 */
export function cloneOrCopyFile(
  src: string,
  dest: string,
  { platform = process.platform, run = defaultRunner }: CloneOptions = {}
): void {
  if (platform === 'darwin') {
    try {
      run('/bin/cp', ['-c', src, dest]);
      return;
    } catch {
      // Fall through to the plain copy.
    }
  }
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE);
}

/** Old enough that no full copy can get it as its own time. */
const PROBE_TIME = new Date('2001-01-01T00:00:00Z');

/**
 * Whether files in this folder can be cloned with `cp -c`, found out by trying it on a small
 * file. The exit code of `cp -c` doesn't tell (see cloneOrCopyFile()), but the mtime does: a
 * clone keeps the one of its source, a full copy gets the current time.
 *
 * Always false off macOS. Throws when the folder can't be written to: that says nothing about
 * cloning.
 */
export function canCloneIn(
  dir: string,
  { platform = process.platform, run = defaultRunner }: CloneOptions = {}
): boolean {
  if (platform !== 'darwin') return false;

  const probe = path.join(dir, `.clone-probe.${process.pid}`);
  const copy = `${probe}.copy`;
  try {
    fs.writeFileSync(probe, 'probe');
    fs.utimesSync(probe, PROBE_TIME, PROBE_TIME);
    try {
      run('/bin/cp', ['-c', probe, copy]);
    } catch {
      return false;
    }
    return fs.statSync(copy).mtimeMs === fs.statSync(probe).mtimeMs;
  } finally {
    fs.rmSync(probe, { force: true });
    fs.rmSync(copy, { force: true });
  }
}
