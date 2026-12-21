/**
 * How `WorktreeManager` reaches a worktree on an SSH host (#913). A remote project's repository is on the
 * host, so its git runs there and the worktree is made there. `WorktreeManager` asks the resolver below
 * for a backend when it is built for a project, and delegates the operations that cannot run on this
 * computer's disk to it. Every caller that builds a `WorktreeManager` therefore works for a remote
 * project without knowing it is one, and a local project never meets this module's backend.
 *
 * The resolver is registered at startup (`remote-hosting.ts`) rather than imported, so this git module
 * keeps its dependency direction: it does not reach into the SSH feature.
 */

import { RefusalError } from '../../shared/error-reporting/refusal';
import type { EnsureWorktreeResult } from './worktree-manager';

/**
 * The task a worktree on a host has to belong to before anything counts, reuses or removes it (#1194). Two
 * installations with their own boards can share one folder on a host, and both have a task 5. `branch` is
 * the branch on the task's row. It decides only for a worktree made before worktrees were marked.
 */
export interface WorktreeOwner {
  id: string;
  branch: string | null;
}

export function worktreeOwnerOf(task: { id: string; branch_name?: string | null }): WorktreeOwner {
  return { id: task.id, branch: task.branch_name ?? null };
}

/** `not-ours` is a settled answer: the folder is another task's or cannot be proved to be this one's. */
export type RemoteWorktreeRemoval = 'removed' | 'not-ours' | 'failed';

/** `gone` is the host's own answer that no worktree is there, never a host that could not be asked. */
export type RemoteWorktreeOwnership = 'ours' | 'not-ours' | 'gone';

/** A start refused because the task's worktree folder on the host is not provably the task's. */
export class WorktreeNotOursError extends RefusalError {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeNotOursError';
  }
}

/** Looks one level into `cause`, because `wrapWorktreeSetupError` wraps what a creation threw. */
export function isWorktreeNotOurs(error: unknown): boolean {
  if (error instanceof WorktreeNotOursError) return true;
  return error instanceof Error && error.cause instanceof WorktreeNotOursError;
}

/** What `WorktreeManager.ensureWorktree` reads of a task. */
export interface RemoteWorktreeTask {
  id: string;
  title: string;
  display_id: number;
  worktree_path: string | null;
  worktree_folder?: string | null;
  branch_name?: string | null;
  base_branch?: string | null;
  use_worktree?: number | null;
}

export interface RemoteWorktreeBackend {
  /**
   * Make a task's worktree on the host, or say why none is made, or that it already has one. Rejects with
   * `WorktreeNotOursError` when the folder the task has always used is not the task's on the host.
   */
  ensureWorktree(
    task: RemoteWorktreeTask,
    gitConfig: { worktreesEnabled: boolean; defaultBaseBranch: string },
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal },
  ): Promise<EnsureWorktreeResult>;
  /**
   * Remove a task's worktree from the host and this computer's stand-in for it. `failed` when the host
   * could not be asked or git refused: the caller leaves the task's worktree path set and tries again
   * later. `not-ours` leaves the host's folder alone and removes only the stand-in: nothing to retry.
   */
  removeWorktree(worktreePath: string, owner: WorktreeOwner): Promise<RemoteWorktreeRemoval>;
  /**
   * Whose the worktree at a task's path is, as the host says. Marks one that is the task's and carries no
   * mark yet. Rejects when the host cannot answer or git cannot read the folder.
   */
  worktreeOwnership(worktreePath: string, owner: WorktreeOwner): Promise<RemoteWorktreeOwnership>;
  /**
   * What a worktree holds that a removal would destroy: its uncommitted files, as the host's git counts
   * them, and the branch it is on. Rejects when the host cannot answer, so a caller can take the safe
   * default (assume there are changes) instead of reading silence as a clean tree. A worktree that is not
   * `owner`'s counts as no files, since no removal for that task touches it. With no owner every file counts.
   */
  pendingChanges(worktreePath: string, owner: WorktreeOwner | null): Promise<{ uncommittedFileCount: number; currentBranch: string | null }>;
}

/** The backend for a project's folder on this computer, or null when the project is not on a host. */
export type RemoteWorktreeResolver = (projectPath: string) => RemoteWorktreeBackend | null;

let resolver: RemoteWorktreeResolver | null = null;

export function setRemoteWorktreeResolver(next: RemoteWorktreeResolver | null): void {
  resolver = next;
}

export function remoteWorktreeBackendFor(projectPath: string): RemoteWorktreeBackend | null {
  return resolver ? resolver(projectPath) : null;
}

/**
 * The backend for a task worktree's stand-in folder, `<project>/.kangentic/worktrees/<n>`, found from the
 * folder alone (a probe is handed only that), or null when the folder is not a remote project's. The project
 * is whatever lies before the marker, and only a folder exactly one below the marker counts.
 */
export function remoteWorktreeBackendForWorktree(worktreePath: string): RemoteWorktreeBackend | null {
  const normalized = worktreePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const marker = '/.kangentic/worktrees/';
  const index = normalized.lastIndexOf(marker);
  if (index <= 0) return null;
  const folder = normalized.slice(index + marker.length);
  if (folder === '' || folder.includes('/')) return null;
  // The project's path as the project list holds it: the platform's own separators.
  const projectPath = process.platform === 'win32' ? worktreePath.slice(0, index).replace(/\//g, '\\') : worktreePath.slice(0, index);
  return remoteWorktreeBackendFor(projectPath);
}
