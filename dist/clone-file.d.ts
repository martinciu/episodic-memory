/** Runs a program and throws when it fails. */
export type CloneRunner = (file: string, args: string[]) => void;
/** Both are for tests. */
export interface CloneOptions {
    platform?: NodeJS.Platform;
    run?: CloneRunner;
}
/**
 * Copy `src` to `dest` as a copy-on-write clone where the filesystem supports it, so that only
 * the parts that change later take disk space of their own. Otherwise it's a plain copy.
 * Replaces an existing `dest`. The copy is never locked, even when `src` is.
 *
 * On macOS this runs `/bin/cp -c`, because Node's `COPYFILE_FICLONE` doesn't clone on APFS and
 * `COPYFILE_FICLONE_FORCE` throws ENOSYS (measured on Node 26). On a volume that can't clone,
 * or from one volume to another, `cp -c` makes a full copy itself and still exits 0. So a
 * success here doesn't mean that the file is a clone. When that matters, compare the mtimes: a
 * clone keeps the one of its source, a full copy gets the current time. The `catch` covers `cp`
 * failing outright.
 *
 * Elsewhere `COPYFILE_FICLONE` clones on Linux filesystems that can (btrfs, XFS) and makes a
 * plain copy on the others, without starting a process.
 */
export declare function cloneOrCopyFile(src: string, dest: string, { platform, run }?: CloneOptions): void;
/**
 * Whether files in this folder can be cloned with `cp -c`, found out by trying it on a small
 * file. The exit code of `cp -c` doesn't tell, but the mtime does (see cloneOrCopyFile()).
 * Says nothing about a subfolder that is a link to another volume.
 *
 * Always false off macOS, and when `cp` fails for any reason. Throws when the folder can't be
 * written to: that says nothing about cloning.
 */
export declare function canCloneIn(dir: string, { platform, run }?: CloneOptions): boolean;
