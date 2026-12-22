/**
 * Whose a worktree folder is, by the mark in it (#1194). The host script (`OWNER_FUNCTIONS`,
 * remote-worktrees.ts) writes each worktree's task id into its git admin folder, because two
 * installations can share a folder and number their tasks alike. A worktree made on this computer
 * carries no mark, so an unmarked folder says nothing about whose it is.
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Task } from '../../shared/types';
import { gitDirPointerIn } from '../shared/git-file-pointer';
import { numberTakenFolderFor, taskWorktreePathFor } from './task-worktree-folder';

/** The file in a worktree's git admin folder that holds its task's id. */
export const TASK_MARK_FILE = 'kangentic-task';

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

/**
 * Whether a git directory is written the way the other operating system writes one, as when WSL and
 * Windows share a folder. This one would resolve it to a path that is not there, and read no mark.
 */
function isOtherSystemsPath(gitDirectory: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return /^\/(?!\/)/.test(gitDirectory);
  return /^[A-Za-z]:[\\/]/.test(gitDirectory);
}

/** A worktree's git admin folder: the one its `.git` file names, or `.git` itself in a whole clone. */
async function gitAdminFolderOf(worktreePath: string, platform: NodeJS.Platform): Promise<string | null> {
  const dotGit = path.join(worktreePath, '.git');
  let contents: string | null;
  try {
    contents = await readTextIfPresent(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') return dotGit;
    throw error;
  }
  const gitDirectory = gitDirPointerIn(contents ?? '');
  if (gitDirectory === null) return null;
  if (isOtherSystemsPath(gitDirectory, platform)) {
    throw new Error('its .git file names a folder in another operating system\'s form');
  }
  return path.resolve(worktreePath, gitDirectory);
}

/**
 * The task id a worktree is marked with, or null when it is not marked. Throws when the mark may be
 * there and could not be read, which says nothing about whose the folder is. Plain file reads: the
 * orphan sweep asks this at every project open that finds an unnamed folder, so it starts no git.
 */
export async function readTaskMark(worktreePath: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const adminFolder = await gitAdminFolderOf(worktreePath, platform);
  if (!adminFolder) return null;
  return (await readTextIfPresent(path.join(adminFolder, TASK_MARK_FILE)))?.trim() || null;
}

/**
 * Whether a folder must be left alone when this task's worktree is made or cleared: its mark names
 * another task, or is there and cannot be read. Never throws.
 */
export async function isMarkedForAnotherTask(worktreePath: string, taskId: string): Promise<boolean> {
  try {
    const mark = await readTaskMark(worktreePath);
    return mark !== null && mark !== taskId;
  } catch (error) { // report-ok: a mark that cannot be read leaves the folder as it is, the safe answer.
    console.warn(`[WORKTREE] Left ${path.basename(worktreePath)} alone: its task mark could not be read:`
      + ` ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}

/**
 * Pin a task that never had a worktree to `<n>-<id8>` when another installation's worktree sits at
 * `<n>`, as the host script does for a remote project. Without it the creation takes that worktree for
 * a stale leftover of its own and deletes it. Mutates `task`, and the creation records the folder.
 */
export async function avoidFolderOfAnotherTask(
  task: Pick<Task, 'id' | 'display_id' | 'worktree_path'> & Partial<Pick<Task, 'worktree_folder'>>,
  projectPath: string,
): Promise<void> {
  if (task.worktree_folder || task.worktree_path) return;
  if (!await isMarkedForAnotherTask(taskWorktreePathFor(task, projectPath), task.id)) return;
  task.worktree_folder = numberTakenFolderFor(task);
  console.log(`[WORKTREE] Task ${task.id.slice(0, 8)} takes ${task.worktree_folder}: ${task.display_id} is not its own`);
}
