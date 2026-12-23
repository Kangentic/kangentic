/**
 * The file operations the local artifact store needs (#1370), over this
 * computer's disk or a remote project's host. The store's logic is written once
 * against this interface, so a save, a list and a delete behave the same on
 * both machines ([[ssh-remote]]: only the host proves a path absent, and a
 * failed ask is an error, never "absent").
 *
 * Every path is absolute in the machine's own form: `path.join` here, POSIX on
 * a host. Callers build paths through `join`, never by hand.
 */

import fs, { type FileHandle } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ARTIFACTS_FOLDER } from '../../../shared/artifacts/local-artifacts';
import type { ValueLocation } from '../../../shared/types';
import { deleteTreeWithoutFollowingLinks, retryTransient } from '../../git/removed-worktrees';

export interface ArtifactDirEntry {
  name: string;
  isDirectory: boolean;
}

/**
 * A file a save copies from where it already is, never loaded whole: a dropped
 * video, or a file too large to draw that is kept beside its card. `place` is the
 * machine `path` names, so a host store can copy a file already on the host in place.
 */
export interface ArtifactCopySource {
  place: ValueLocation;
  path: string;
  size: number;
  /** Ends the copy; a copy to a host stops between pieces and throws the signal's reason. */
  stop?: AbortSignal;
  /** Bytes across so far, after each piece a copy sends to a host. A copy on one machine reports none. */
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

/** A file opened for reads of any span, so a large one is served a piece at a time. */
export interface ArtifactReadHandle {
  size: number;
  /** When it was last written, or null where that is not known (a host). */
  modifiedMs: number | null;
  /** Up to `length` bytes from `start`. Shorter only at the end of the file. */
  read(start: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** A file under a folder, by its path in it with `/` between names. `hash` is its SHA-256, or null when it was not worked out. */
export interface ArtifactFileHash {
  path: string;
  size: number;
  hash: string | null;
}

export interface ArtifactFs {
  location: ValueLocation;
  /** `<project>/.kangentic/<folder>` on the machine the files live on: `artifacts`, or `drawings` for a cleanup. */
  root: string;
  join(...parts: string[]): string;
  /** A file's bytes, or null when it is not there. Refuses a file past `maxBytes`. */
  readFile(filePath: string, maxBytes: number): Promise<Buffer | null>;
  /** A file opened for ranged reads, or null when it is not there. */
  openRead(filePath: string): Promise<ArtifactReadHandle | null>;
  /** Write a file whole, making its folders. A reader never sees half of it. */
  writeFile(filePath: string, bytes: Buffer): Promise<void>;
  /**
   * Copy a file in without holding it in memory, making its folders. A reader never
   * sees half of it. Returns the bytes written. A source on a machine this store
   * cannot reach is refused.
   */
  copyIn(filePath: string, source: ArtifactCopySource): Promise<number>;
  /** A folder's entries, or null when it is not there. */
  listDir(folderPath: string): Promise<ArtifactDirEntry[] | null>;
  /** Bytes under a folder, links not followed. 0 when it is not there. */
  treeBytes(folderPath: string): Promise<number>;
  /**
   * Every plain file under a folder with its hash, in one ask, or null when the folder is not there.
   * Only a host has it, where reading each file to hash it here would cross the link.
   */
  hashTree?(folderPath: string): Promise<ArtifactFileHash[] | null>;
  /** Rename a folder within `root`. The target must not exist. */
  renameFolder(fromPath: string, toPath: string): Promise<void>;
  /** Remove a folder and everything in it, links removed as links. A missing folder is fine. */
  removeTree(folderPath: string): Promise<void>;
}

/**
 * A name for a staging folder no other save picks. It carries when the copy began,
 * so a sweep can tell a quit's leftover from a copy another app still runs on the
 * same folder (a second computer on one host, a dev build beside a packaged one).
 */
export function stagingName(base: string, nowMs = Date.now()): string {
  return `.${base}.staging-${nowMs.toString(16)}-${randomBytes(5).toString('hex')}`;
}

const STAGING_FOLDER = /^\..*\.staging-([0-9a-f]+)-[0-9a-f]+$/;

/** How long a staging folder no save here holds waits before a sweep takes it: longer than any copy runs. */
export const ABANDONED_STAGING_MS = 24 * 60 * 60 * 1000;

/**
 * Whether `name` is a staging folder old enough that no app can still be filling it.
 * A sweep only knows the copies its own app runs, so a younger one is left alone.
 */
export function isAbandonedStaging(name: string, nowMs = Date.now()): boolean {
  const match = STAGING_FOLDER.exec(name);
  if (!match) return false;
  return nowMs - parseInt(match[1], 16) > ABANDONED_STAGING_MS;
}

/**
 * `work` over every item, at most `limit` at once, results in the items' order. The first
 * failure rejects, once the work already started has ended and with no more of it started:
 * a caller that then removes what the work was writing races none of it.
 */
export async function mapInBatches<Item, Result>(items: readonly Item[], limit: number, work: (item: Item) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = new Array(items.length);
  let nextIndex = 0;
  let failure: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    while (failure === null && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await work(items[index]);
      } catch (error) { // report-ok: kept, and thrown below once every worker has stopped
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== null) throw (failure as { error: unknown }).error;
  return results;
}

/**
 * Whether `candidate` is under `root`, for the machine's own path form. `root`
 * itself is not inside it. A name that only starts with two dots (`..notes`) is.
 */
export function isInsideRoot(root: string, candidate: string, pathApi: typeof path.posix | typeof path.win32 = path): boolean {
  const relative = pathApi.relative(root, candidate);
  if (relative === '' || pathApi.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The store's files on this computer. `folder` is the `.kangentic` folder they are in. */
export function localArtifactFs(projectPath: string, folder: string = ARTIFACTS_FOLDER): ArtifactFs {
  const root = path.join(projectPath, '.kangentic', folder);

  const guard = (target: string): void => {
    if (!isInsideRoot(root, target)) throw new Error(`Refused a path outside the ${folder} folder: ${path.basename(target)}`);
  };

  /**
   * The path check sees only names. A link in a folder above the target (a person
   * can make one in here) would lead a write, a rename or a delete out of the
   * store's folder, so the nearest folder of the target that exists must also be
   * the root or inside it once links are resolved. Nothing to escape through while
   * the root is not there yet.
   */
  const guardRealParent = async (target: string): Promise<void> => {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(root);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    let nearest = path.dirname(target);
    for (;;) {
      let realNearest: string;
      try {
        realNearest = await fs.realpath(nearest);
      } catch (error) {
        if (!isMissing(error)) throw error;
        const parent = path.dirname(nearest);
        if (parent === nearest) break;
        nearest = parent;
        continue;
      }
      if (path.relative(realRoot, realNearest) === '' || isInsideRoot(realRoot, realNearest)) return;
      break;
    }
    throw new Error(`Refused a path that leads out of the ${folder} folder: ${path.basename(target)}`);
  };

  const treeBytes = async (folderPath: string): Promise<number> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(folderPath, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    const sizes = await Promise.all(entries.map(async (entry) => {
      const entryPath = path.join(folderPath, entry.name);
      if (entry.isDirectory()) return treeBytes(entryPath);
      return entry.isFile() ? (await fs.lstat(entryPath)).size : 0;
    }));
    return sizes.reduce((total, size) => total + size, 0);
  };

  /**
   * A plain file inside the artifacts folder, or null. lstat sees only the last
   * name. A link in a folder above it (a person can make one in here) would lead
   * out of the artifacts folder, so the real path is checked too.
   */
  const plainFileInside = async (filePath: string): Promise<Stats | null> => {
    guard(filePath);
    let stat: Stats;
    try {
      stat = await fs.lstat(filePath);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (!stat.isFile()) return null;
    let realRoot: string;
    let realFile: string;
    try {
      [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(filePath)]);
    } catch (error) {
      // Removed between the lstat and here, as a delete running beside the read does.
      if (isMissing(error)) return null;
      throw error;
    }
    return isInsideRoot(realRoot, realFile) ? stat : null;
  };

  /** Write through a `.tmp` beside the target, then rename it in, so a reader never sees half a file. */
  const writeThroughStaging = async (filePath: string, write: (staging: string) => Promise<void>): Promise<void> => {
    guard(filePath);
    await guardRealParent(filePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const staging = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await write(staging);
      // Windows refuses a rename for a moment while antivirus or the indexer holds the new file.
      await retryTransient(() => fs.rename(staging, filePath));
    } catch (error) {
      await fs.rm(staging, { force: true }).catch(() => undefined); // report-ok: the write's own error is thrown next, and a stray .tmp is cleared with its folder
      throw error;
    }
  };

  return {
    location: 'local',
    root,
    join: (...parts) => path.join(...parts),
    async readFile(filePath, maxBytes) {
      const stat = await plainFileInside(filePath);
      if (!stat) return null;
      if (stat.size > maxBytes) throw new Error(`${path.basename(filePath)} is ${stat.size} bytes, over the ${maxBytes}-byte limit.`);
      try {
        return await fs.readFile(filePath);
      } catch (error) {
        // Removed since the checks above, as a delete running beside a list of the task does.
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async openRead(filePath) {
      if (!(await plainFileInside(filePath))) return null;
      let handle: FileHandle;
      try {
        handle = await fs.open(filePath, 'r');
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      // The size and time of what was opened: a rename over the path after this does not change them.
      const opened = await handle.stat();
      return {
        size: opened.size,
        modifiedMs: opened.mtimeMs,
        async read(start, length) {
          const span = Math.max(0, Math.min(length, opened.size - start));
          const buffer = Buffer.allocUnsafe(span);
          let filled = 0;
          while (filled < span) {
            const { bytesRead } = await handle.read(buffer, filled, span - filled, start + filled);
            if (bytesRead === 0) break;
            filled += bytesRead;
          }
          return filled === span ? buffer : buffer.subarray(0, filled);
        },
        close: () => handle.close(),
      };
    },
    async writeFile(filePath, bytes) {
      await writeThroughStaging(filePath, (staging) => fs.writeFile(staging, bytes));
    },
    async copyIn(filePath, source) {
      if (source.place !== 'local') throw new Error('A file on a host cannot be copied into a project on this computer.');
      // The system's copy cannot be stopped partway, so a stop is read only before it starts.
      source.stop?.throwIfAborted();
      let written = 0;
      await writeThroughStaging(filePath, async (staging) => {
        // The system's own copy: no bytes pass through this process, and a file system
        // that clones (APFS, ReFS, Btrfs) does it at once.
        await fs.copyFile(source.path, staging);
        written = (await fs.lstat(staging)).size;
      });
      return written;
    },
    async listDir(folderPath) {
      guard(folderPath);
      try {
        const entries = await fs.readdir(folderPath, { withFileTypes: true });
        return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    treeBytes: async (folderPath) => {
      guard(folderPath);
      return treeBytes(folderPath);
    },
    async renameFolder(fromPath, toPath) {
      guard(fromPath);
      guard(toPath);
      await guardRealParent(fromPath);
      await guardRealParent(toPath);
      await fs.mkdir(path.dirname(toPath), { recursive: true });
      await retryTransient(() => fs.rename(fromPath, toPath));
    },
    async removeTree(folderPath) {
      guard(folderPath);
      await guardRealParent(folderPath);
      // `fs.rm({ recursive })` gives no promise about junctions on Windows, and a person can
      // make one in here. This walk removes a link as a link and never enters it.
      await deleteTreeWithoutFollowingLinks(folderPath, { beforeBatch: async () => true, onRemoved: () => undefined });
    },
  };
}
