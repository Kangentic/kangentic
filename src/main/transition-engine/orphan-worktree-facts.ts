/**
 * What the orphan sweep asks about a worktree folder no row names: whose it is, by the mark in it,
 * and, once a sweep is refused, the counts its report carries (Sentry DESKTOP-89: 10 orphans of 10
 * folders, and nothing to say whether the rows, the names or the folders were wrong).
 *
 * Every count is a number. No folder name, task id or path leaves this computer.
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Task } from '../../shared/types';
import { runGitWithTimeout } from '../git/git-spawn';
import { remoteGitRunnerFor } from '../git/remote-git';
import { worktreeFolderFromPath } from '../git/worktree-folder';

/** The file in a worktree's git admin folder that holds its task's id (`OWNER_FUNCTIONS`, remote-worktrees.ts). */
const TASK_MARK_FILE = 'kangentic-task';
const WORKTREE_LIST_TIMEOUT_MS = 10_000;

/** The file's text, or null when there is none. Any other failure throws. */
async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** A worktree's git admin folder: the one its `.git` file names, or `.git` itself in a whole clone. */
async function gitAdminFolderOf(worktreePath: string): Promise<string | null> {
  const dotGit = path.join(worktreePath, '.git');
  let contents: string | null;
  try {
    contents = await readTextIfPresent(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') return dotGit;
    throw error;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents ?? '');
  return match ? path.resolve(worktreePath, match[1]) : null;
}

/**
 * The task id a worktree is marked with, or null when it is not marked. Throws when the mark may be
 * there and could not be read, which says nothing about whose the folder is. Plain file reads: the
 * sweep asks this at every project open that finds an unnamed folder, so it starts no git.
 */
export async function readTaskMark(worktreePath: string): Promise<string | null> {
  const adminFolder = await gitAdminFolderOf(worktreePath);
  if (!adminFolder) return null;
  return (await readTextIfPresent(path.join(adminFolder, TASK_MARK_FILE)))?.trim() || null;
}

type OrphanCount = number | 'unknown';

export interface OrphanWorktreeFacts {
  /** Whether the folder's mark keeps it out of this sweep: it names a task no row here has, or cannot be read. */
  keepsForMark(dirPath: string, name: string): Promise<boolean>;
  /** The counts for a refused sweep's report. Runs one git, so only a refusal asks. */
  refusalCounts(orphanNames: readonly string[]): Promise<Record<string, OrphanCount>>;
  /** Folders kept so far for their mark, unreadable ones included. */
  keptForMarkCount(): number;
}

export function createOrphanWorktreeFacts(
  projectPath: string,
  tasks: readonly Pick<Task, 'id' | 'worktree_path' | 'worktree_folder'>[],
): OrphanWorktreeFacts {
  const taskIds = new Set(tasks.map((task) => task.id));
  const markedHere = new Set<string>();
  let keptElsewhere = 0;
  let keptUnreadable = 0;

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

    async refusalCounts(orphanNames) {
      const pathRows = tasks.filter((task) => task.worktree_path);
      const recordedFolders = new Set(tasks.map((task) => task.worktree_folder));
      const numbered = orphanNames.filter((name) => /^\d+$/.test(name)).length;
      return {
        rows_with_path: pathRows.length,
        rows_unnamed: pathRows.filter((task) => worktreeFolderFromPath(task.worktree_path) === null).length,
        orphans_in_worktree_folder: orphanNames.filter((name) => recordedFolders.has(name)).length,
        orphans_numbered: numbered,
        orphans_named: orphanNames.length - numbered,
        orphans_listed_by_git: await countListedByGit(projectPath, orphanNames),
        orphans_marked: orphanNames.filter((name) => markedHere.has(name)).length,
        kept_marked_elsewhere: keptElsewhere,
        kept_mark_unreadable: keptUnreadable,
      };
    },

    keptForMarkCount: () => keptElsewhere + keptUnreadable,
  };
}

/** How many of the folders git lists as worktrees of this project's repository. */
async function countListedByGit(projectPath: string, orphanNames: readonly string[]): Promise<OrphanCount> {
  try {
    const { stdout } = await runGitWithTimeout(projectPath, ['worktree', 'list', '--porcelain'], { timeoutMs: WORKTREE_LIST_TIMEOUT_MS });
    const listed = [...stdout.matchAll(/^worktree (.+?)\r?$/gm)].map((match) => match[1]);
    // A host prints its own paths, and the folders here are its stand-ins, so only the end of a path can match.
    if (remoteGitRunnerFor(projectPath)) {
      return orphanNames.filter((name) => listed.some((worktree) => worktree.endsWith(`/.kangentic/worktrees/${name}`))).length;
    }
    // Links resolved on both sides: git prints a real path, and a project can be opened through a link.
    const listedPaths = new Set(await Promise.all(listed.map(realPathOrNull)));
    const orphanPaths = await Promise.all(
      orphanNames.map((name) => realPathOrNull(path.join(projectPath, '.kangentic', 'worktrees', name))),
    );
    return orphanPaths.filter((orphanPath) => orphanPath !== null && listedPaths.has(orphanPath)).length;
  } catch { // report-ok: the refusal's report goes out with this count as `unknown`.
    return 'unknown';
  }
}

async function realPathOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.realpath(filePath);
  } catch { // report-ok: git lists a worktree whose folder is gone until it is pruned, and that one matches nothing.
    return null;
  }
}
