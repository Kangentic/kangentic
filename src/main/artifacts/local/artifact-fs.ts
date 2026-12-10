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

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ARTIFACTS_FOLDER } from '../../../shared/local-artifacts';
import type { ValueLocation } from '../../../shared/types';
import { deleteTreeWithoutFollowingLinks, retryTransient } from '../../git/removed-worktrees';

export interface ArtifactDirEntry {
  name: string;
  isDirectory: boolean;
}

export interface ArtifactFs {
  location: ValueLocation;
  /** `<project>/.kangentic/artifacts` on the machine the files live on. */
  root: string;
  join(...parts: string[]): string;
  /** A file's bytes, or null when it is not there. Refuses a file past `maxBytes`. */
  readFile(filePath: string, maxBytes: number): Promise<Buffer | null>;
  /** Write a file whole, making its folders. A reader never sees half of it. */
  writeFile(filePath: string, bytes: Buffer): Promise<void>;
  /** A folder's entries, or null when it is not there. */
  listDir(folderPath: string): Promise<ArtifactDirEntry[] | null>;
  /** Bytes under a folder, links not followed. 0 when it is not there. */
  treeBytes(folderPath: string): Promise<number>;
  /** Rename a folder within `root`. The target must not exist. */
  renameFolder(fromPath: string, toPath: string): Promise<void>;
  /** Remove a folder and everything in it, links removed as links. A missing folder is fine. */
  removeTree(folderPath: string): Promise<void>;
}

/** A name for a staging folder no other save picks. */
export function stagingName(base: string): string {
  return `.${base}.staging-${randomBytes(5).toString('hex')}`;
}

/** `work` over every item, at most `limit` at once, results in the items' order. The first failure rejects. */
export async function mapInBatches<Item, Result>(items: readonly Item[], limit: number, work: (item: Item) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = new Array(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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

/** The store's files on this computer. */
export function localArtifactFs(projectPath: string): ArtifactFs {
  const root = path.join(projectPath, '.kangentic', ARTIFACTS_FOLDER);

  const guard = (target: string): void => {
    if (!isInsideRoot(root, target)) throw new Error(`Refused a path outside the artifacts folder: ${path.basename(target)}`);
  };

  const treeBytes = async (folderPath: string): Promise<number> => {
    let entries: import('node:fs').Dirent[];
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

  return {
    location: 'local',
    root,
    join: (...parts) => path.join(...parts),
    async readFile(filePath, maxBytes) {
      guard(filePath);
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.lstat(filePath);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      if (!stat.isFile()) return null;
      // lstat sees only the last name. A link in a folder above it (a person can make
      // one in here) would lead out of the artifacts folder, so the real path is checked too.
      const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(filePath)]);
      if (!isInsideRoot(realRoot, realFile)) return null;
      if (stat.size > maxBytes) throw new Error(`${path.basename(filePath)} is ${stat.size} bytes, over the ${maxBytes}-byte limit.`);
      return fs.readFile(filePath);
    },
    async writeFile(filePath, bytes) {
      guard(filePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const staging = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.writeFile(staging, bytes);
        // Windows refuses a rename for a moment while antivirus or the indexer holds the new file.
        await retryTransient(() => fs.rename(staging, filePath));
      } catch (error) {
        await fs.rm(staging, { force: true }).catch(() => undefined); // report-ok: the write's own error is thrown next, and a stray .tmp is cleared with its folder
        throw error;
      }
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
      await fs.mkdir(path.dirname(toPath), { recursive: true });
      await retryTransient(() => fs.rename(fromPath, toPath));
    },
    async removeTree(folderPath) {
      guard(folderPath);
      // `fs.rm({ recursive })` gives no promise about junctions on Windows, and a person can
      // make one in here. This walk removes a link as a link and never enters it.
      await deleteTreeWithoutFollowingLinks(folderPath, { beforeBatch: async () => true, onRemoved: () => undefined });
    },
  };
}
