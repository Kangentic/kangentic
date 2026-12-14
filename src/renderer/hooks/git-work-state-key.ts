import type { GitWorkStateRequest } from './useGitWorkState';

/** The checkout a work-state read runs in: the task's worktree, else the project folder. */
export function gitWorkStateFolderOf(request: GitWorkStateRequest): string {
  return request.worktreePath ?? request.projectPath;
}

/**
 * The cache key of a work-state read. Every input the answer depends on is in it, the linked PR's
 * head included, so a head the linker moves starts a fresh read instead of showing the old one.
 */
export function gitWorkStateKeyOf(request: GitWorkStateRequest): string {
  const prHead = request.prHead;
  return [
    gitWorkStateFolderOf(request), request.baseBranch, request.cutFromBranch ?? '', request.pushedBranch ?? '', request.prMerged ? 'merged' : '',
    prHead?.sha ?? '', prHead?.localSha ?? '', prHead?.branch ?? '', prHead?.repository ?? '', String(prHead?.maintainerCanPush ?? ''),
  ].join('\u0000');
}
