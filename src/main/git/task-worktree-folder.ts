import path from 'node:path';
import { slugify, computeAutoBranchName, hasAutoBranchShape } from '../../shared/utils/slugify';
import { worktreeFolderFromPath } from './worktree-folder';
import type { TaskRepository } from '../db/repositories/task-repository';
import type { Task } from '../../shared/types';

/** The directory every one of a project's worktrees lives directly inside. */
export function worktreesRootFor(projectPath: string): string {
  return path.join(projectPath, '.kangentic', 'worktrees');
}

/**
 * The folder a task's worktree is created in: the folder it has always used,
 * else the one its stored path names (belt and braces for a row the migration
 * missed), else `String(display_id)` for its first creation. See
 * `WorktreeManager.createWorktree` for why this must never change once chosen.
 */
export function taskWorktreeFolderFor(
  task: Pick<Task, 'display_id'> & Partial<Pick<Task, 'worktree_path' | 'worktree_folder'>>,
): string {
  return task.worktree_folder ?? worktreeFolderFromPath(task.worktree_path) ?? String(task.display_id);
}

/** The path `createWorktree` creates a task's worktree at (`taskWorktreeFolderFor`). */
export function taskWorktreePathFor(
  task: Pick<Task, 'display_id'> & Partial<Pick<Task, 'worktree_path' | 'worktree_folder'>>,
  projectPath: string,
): string {
  return path.join(worktreesRootFor(projectPath), taskWorktreeFolderFor(task));
}

/**
 * The folder a first creation takes when another installation's task has the plain number. It holds the task's
 * id, so it is no other task's, and `worktree-task-lookup.ts` reads the id back out of it.
 */
export function numberTakenFolderFor(task: Pick<Task, 'id' | 'display_id'>): string {
  return `${task.display_id}-${task.id.slice(0, 8)}`;
}

/**
 * Whether a folder's name is one Kangentic gives a task's worktree: `<n>`, `<n>-<id8>`
 * (`numberTakenFolderFor`), or `<slug>-<id8>` from before folders were numbers (`legacyAutoBranchNameFor`),
 * where a custom branch's name kept its capitals. The orphan sweep leaves any other worktree alone, so a new
 * shape joins here. A spare's name is `isSpareWorktreeFolder`'s, which the sweep asks first.
 *
 * The slug shape wants a letter in its id (`hasAutoBranchShape`), or a person's `spike-20261230` would read
 * as Kangentic's. The 2% of ids that are all digits read as a person's.
 */
export function isKangenticWorktreeFolder(folderName: string): boolean {
  if (/^\d+(-[0-9a-f]{8})?$/.test(folderName)) return true;
  return /^[A-Za-z0-9-]+$/.test(folderName) && hasAutoBranchShape(folderName);
}

/**
 * Make sure a task knows which directory name its worktree uses, recovering it
 * from session history when the task predates the numeric scheme and has
 * already been through Done (which nulls `worktree_path`). Mutates `task` in
 * place so the subsequent `ensureWorktree` call sees the recovered name.
 *
 * A no-op for any task that already knows its folder, and for genuinely new
 * tasks, which take `String(display_id)` at creation.
 *
 * Call this at every worktree-creation entry point. Skipping it would relocate a
 * legacy task's worktree on its way out of Done, orphaning the agent transcript
 * keyed to the old cwd.
 */
export function prepareWorktreeFolder(
  task: Task,
  tasks: TaskRepository,
  projectPath: string,
): void {
  if (task.worktree_folder || task.worktree_path) return;
  const recovered = tasks.recoverLegacyWorktreeFolder(task.id, worktreesRootFor(projectPath));
  if (recovered) task.worktree_folder = recovered;
}

/** A task whose worktree location must be guessed rather than read. */
type WorktreeCandidateTask = Pick<Task, 'id' | 'title' | 'display_id'>
  & Partial<Pick<Task, 'worktree_path' | 'worktree_folder'>>;

/**
 * The auto-generated branch name for a task, as `createWorktree` composes it.
 * A branch from before the base branch was dropped from the name may also carry
 * it as a folder; cleanup cannot know that base, so it does not try.
 *
 * Kept deliberately separate from the folder name. They used to be the same
 * string, so cleanup could derive one from the other; now that folders are
 * numeric, doing so would try to delete a branch called "460". "Legacy" names
 * that older use: `candidateWorktreePathsFor` still probes this string as the
 * folder a task created before numeric folders may sit in.
 */
export function legacyAutoBranchNameFor(task: Pick<Task, 'id' | 'title'>): string {
  return computeAutoBranchName(slugify(task.title) || 'task', task.id.slice(0, 8));
}

/**
 * Every directory a task's worktree could plausibly occupy, most authoritative
 * first, for the best-effort cleanup passes that run when `worktree_path` cannot
 * be trusted (a creation that failed before the DB write, or a Backlog reset
 * that already cleared the row).
 *
 * Probing a set rather than recomputing one name is what makes cleanup correct
 * across the scheme change: a task may sit in a legacy title-derived directory,
 * in its pinned `worktree_folder`, in the numeric directory a fresh creation would
 * choose, or in the one it takes when that number is another installation's. The row
 * names the last one only once its creation is recorded.
 */
export function candidateWorktreePathsFor(
  task: WorktreeCandidateTask,
  projectPath: string,
): string[] {
  const worktreesRoot = worktreesRootFor(projectPath);
  const folderNames: string[] = [];
  if (task.worktree_folder) folderNames.push(task.worktree_folder);
  if (Number.isInteger(task.display_id) && task.display_id > 0) {
    folderNames.push(String(task.display_id), numberTakenFolderFor(task));
  }
  folderNames.push(legacyAutoBranchNameFor(task));

  const candidates = new Set<string>();
  if (task.worktree_path) candidates.add(task.worktree_path);
  for (const folderName of folderNames) candidates.add(path.join(worktreesRoot, folderName));
  return [...candidates];
}
