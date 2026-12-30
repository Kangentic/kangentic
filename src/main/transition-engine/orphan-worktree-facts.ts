/**
 * What the orphan sweep asks about a worktree folder no row names: whose it is, by the mark or the `.git`
 * in it or by git's own list, and, once a sweep is refused, the counts its report carries (Sentry
 * DESKTOP-89: 10 orphans of 10 folders, and nothing to say whether the rows, the names or the folders were
 * wrong).
 *
 * A count is a number, or `unknown` when git could not say. No folder name, task id or path leaves
 * this computer.
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Task } from '../../shared/types';
import { runGitWithTimeout } from '../git/git-spawn';
import { remoteGitRunnerFor } from '../git/remote-git';
import { isKangenticWorktreeFolder, worktreesRootFor } from '../git/task-worktree-folder';
import { worktreeFolderFromPath } from '../git/worktree-folder';
import { parseWorktreePorcelain } from '../git/worktree-porcelain';
import { readTaskMark } from '../git/worktree-task-mark';

const WORKTREE_LIST_TIMEOUT_MS = 10_000;

/** The worktrees folder as it reads inside a path git prints, which has forward slashes on every system. */
const WORKTREES_IN_PATH = '/.kangentic/worktrees/';

type OrphanCount = number | 'unknown';

export interface OrphanWorktreeFacts {
  /** Whether the folder's mark keeps it out of this sweep: it names a task no row here has, or cannot be read. */
  keepsForMark(dirPath: string, name: string): Promise<boolean>;
  /**
   * Whether somebody else made the folder and it is or holds a checkout, as `git worktree add ../name`
   * leaves one (#1396). Runs git for a name Kangentic does not make when the folder has no `.git` of its
   * own, once for the whole sweep.
   */
  keepsForeignWorktree(dirPath: string, name: string): Promise<boolean>;
  /** The counts for a refused sweep's report. Runs git when no folder asked for the list before. */
  refusalCounts(orphanNames: readonly string[]): Promise<Record<string, OrphanCount>>;
  /** Folders kept so far, for their mark or as somebody else's worktree. */
  keptCount(): number;
}

export function createOrphanWorktreeFacts(
  projectPath: string,
  tasks: readonly Pick<Task, 'id' | 'worktree_path' | 'worktree_folder'>[],
): OrphanWorktreeFacts {
  const taskIds = new Set(tasks.map((task) => task.id));
  const markedHere = new Set<string>();
  let keptElsewhere = 0;
  let keptUnreadable = 0;
  let keptForeign = 0;
  let listing: Promise<WorktreeListing | null> | undefined;
  const gitListing = (): Promise<WorktreeListing | null> => listing ??= listWorktrees(projectPath);

  /** Why a folder with a name Kangentic does not make stays, or null when nothing says it holds a checkout. */
  async function reasonToKeep(dirPath: string, name: string): Promise<string | null> {
    // A project on a host has only a stand-in here, which holds no `.git` whatever the host's folder is.
    const isStandIn = remoteGitRunnerFor(projectPath) !== null;
    // Asked before git's list, which leaves out another repository's checkout and a worktree that was pruned.
    if (!isStandIn && !await hasNoGitEntry(dirPath)) return 'it has a .git, and Kangentic does not use that name';
    const listed = await gitListing();
    if (!listed) return isStandIn ? 'git could not say whether it is a worktree, and Kangentic does not use that name' : null;
    if (isStandIn && await listed.isWorktree(name)) return 'git lists it as a worktree, and Kangentic did not make it';
    return await listed.holdsWorktree(name) ? 'it holds a git worktree Kangentic did not make' : null;
  }

  return {
    async keepsForMark(dirPath, name) {
      let mark: string | null;
      try {
        mark = await readTaskMark(dirPath);
      } catch (error) { // report-ok: a mark that cannot be read keeps the folder, and the next open asks again.
        keptUnreadable++;
        console.warn(`[RESOURCE_CLEANUP] Kept worktree directory ${name}: its task mark could not be read:`
          + ` ${error instanceof Error ? error.message : String(error)}`);
        return true;
      }
      if (mark === null) return false;
      if (taskIds.has(mark)) {
        markedHere.add(name);
        return false;
      }
      keptElsewhere++;
      console.log(`[RESOURCE_CLEANUP] Kept worktree directory ${name}: it is marked with a task this database does not have`);
      return true;
    },

    async keepsForeignWorktree(dirPath, name) {
      // Git lists Kangentic's own leftovers too, so the name decides first.
      if (isKangenticWorktreeFolder(name)) return false;
      const reason = await reasonToKeep(dirPath, name);
      if (reason === null) return false;
      keptForeign++;
      console.log(`[RESOURCE_CLEANUP] Kept worktree directory ${name}: ${reason}`);
      return true;
    },

    async refusalCounts(orphanNames) {
      const pathRows = tasks.filter((task) => task.worktree_path);
      const recordedFolders = new Set(tasks.map((task) => task.worktree_folder));
      const numbered = orphanNames.filter((name) => /^\d+$/.test(name)).length;
      const listed = await gitListing();
      return {
        rows_with_path: pathRows.length,
        rows_unnamed: pathRows.filter((task) => worktreeFolderFromPath(task.worktree_path) === null).length,
        orphans_in_worktree_folder: orphanNames.filter((name) => recordedFolders.has(name)).length,
        orphans_numbered: numbered,
        orphans_named: orphanNames.length - numbered,
        orphans_listed_by_git: listed ? (await Promise.all(orphanNames.map(listed.isWorktree))).filter(Boolean).length : 'unknown',
        orphans_marked: orphanNames.filter((name) => markedHere.has(name)).length,
        kept_marked_elsewhere: keptElsewhere,
        kept_mark_unreadable: keptUnreadable,
        kept_foreign: keptForeign,
      };
    },

    keptCount: () => keptElsewhere + keptUnreadable + keptForeign,
  };
}

/** Git's own list of this repository's worktrees, asked by the name of a folder in the worktrees folder. */
interface WorktreeListing {
  isWorktree(name: string): Promise<boolean>;
  /** Whether a worktree sits further down in the folder, as `git worktree add ../fix/login` puts one in `fix`. */
  holdsWorktree(name: string): Promise<boolean>;
}

/** The worktrees git lists for this project's repository, or null when git could not say. */
async function listWorktrees(projectPath: string): Promise<WorktreeListing | null> {
  let listed: string[];
  try {
    const { stdout } = await runGitWithTimeout(projectPath, ['worktree', 'list', '--porcelain'], { timeoutMs: WORKTREE_LIST_TIMEOUT_MS });
    listed = parseWorktreePorcelain(stdout).map((worktree) => worktree.path);
  } catch { // report-ok: a host's stand-in is then kept, a folder here was already found to have no `.git`, and a refusal's report says `unknown`.
    return null;
  }
  // A host prints its own paths, and the folders here are its stand-ins, so only the end of a path can match.
  if (remoteGitRunnerFor(projectPath)) {
    return {
      isWorktree: async (name) => listed.some((worktree) => worktree.endsWith(`${WORKTREES_IN_PATH}${name}`)),
      holdsWorktree: async (name) => listed.some((worktree) => worktree.includes(`${WORKTREES_IN_PATH}${name}/`)),
    };
  }
  // Links resolved on both sides: git prints a real path, and a project can be opened through a link.
  const worktreesRoot = worktreesRootFor(projectPath);
  const listedPaths = (await Promise.all(listed.map(async (worktree) =>
    await realPathOrNull(worktree) ?? await movedPathOrNull(worktree, worktreesRoot),
  ))).filter((worktree): worktree is string => worktree !== null);
  const realPathOf = (name: string): Promise<string | null> => realPathOrNull(path.join(worktreesRoot, name));
  return {
    isWorktree: async (name) => {
      const folder = await realPathOf(name);
      return folder !== null && listedPaths.includes(folder);
    },
    holdsWorktree: async (name) => {
      const folder = await realPathOf(name);
      return folder !== null && listedPaths.some((worktree) => worktree.startsWith(folder + path.sep));
    },
  };
}

/**
 * Where a worktree git lists at a path that is gone sits in this project's worktrees folder, or null when it
 * is not there either. Git keeps the old path of a worktree whose project folder moved, and a relocation
 * repairs only the tasks' own worktrees. One made in a container is listed at the container's path.
 */
async function movedPathOrNull(worktree: string, worktreesRoot: string): Promise<string | null> {
  const rootStart = worktree.lastIndexOf(WORKTREES_IN_PATH);
  if (rootStart === -1) return null;
  return realPathOrNull(path.join(worktreesRoot, worktree.slice(rootStart + WORKTREES_IN_PATH.length)));
}

/** True only when the folder is known to hold no `.git`, so it cannot be a worktree anyone can use. */
async function hasNoGitEntry(dirPath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dirPath, '.git'));
    return false;
  } catch (error) { // report-ok: a missing `.git` is the answer, and any other failure keeps the folder.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * The path with its links resolved, or null when nothing is there. A path that cannot be resolved for any
 * other reason stands as written, because reading it as missing would let the sweep move a folder that holds
 * a worktree git does list.
 */
async function realPathOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.realpath(filePath);
  } catch (error) { // report-ok: git lists a worktree whose folder is gone until it is pruned, and any other path still compares as written.
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : path.resolve(filePath);
  }
}
