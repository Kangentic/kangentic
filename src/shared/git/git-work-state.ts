/**
 * A checkout's git work state: what is uncommitted, what is on no remote, and
 * where a push would go. The Changes button's badge, its tip, the Changes
 * panel's next-step line and the window menu all decide from the pure functions
 * here, so they can never disagree about the same checkout.
 */

import type { PRCreateBlock, Task } from '../types';

/**
 * The branch a task's work is measured against: the base the user chose, else the
 * one its worktree was cut from, else the project's default. Main and every
 * renderer surface ask this, so a badge and the action beside it count alike.
 */
export function taskGitBase(task: Pick<Task, 'base_branch' | 'resolved_base_branch'>, defaultBase: string): string {
  return task.base_branch || task.resolved_base_branch || defaultBase;
}

/**
 * The linked PR's head as the work state reads it: commits it reaches are
 * pushed, and a fork PR's head repository and branch are where a push goes.
 */
export interface GitWorkPrHead {
  /** The PR's head commit as the host reports it (`tasks.pr_head_sha`). */
  sha: string | null;
  /** The last PR head that was in the checkout (`tasks.pr_head_local_sha`). */
  localSha: string | null;
  branch: string | null;
  /** The fork's path on the host, or null when the PR's head is in the base repository. */
  repository: string | null;
  /** False when the fork's author turned off edits by maintainers and the viewer cannot push; null when the host does not say. */
  maintainerCanPush: boolean | null;
}

/**
 * The PR head columns of a task with no head read yet. Every writer of a new
 * `pr_url` writes these with it, so a head never outlives the PR it was read for.
 */
export const NO_PR_HEAD = {
  pr_head_sha: null,
  pr_head_branch: null,
  pr_head_repository: null,
  pr_maintainer_can_push: null,
  pr_head_local_sha: null,
} as const satisfies Pick<Task, 'pr_head_sha' | 'pr_head_branch' | 'pr_head_repository' | 'pr_maintainer_can_push' | 'pr_head_local_sha'>;

/**
 * The work state's view of a task's linked PR, or null when it has none worth
 * reading: a merged or closed PR's head says nothing about where work goes now.
 */
export function taskPrHead(task: Pick<Task, 'pr_state' | 'pr_head_sha' | 'pr_head_local_sha' | 'pr_head_branch' | 'pr_head_repository' | 'pr_maintainer_can_push'>): GitWorkPrHead | null {
  if (task.pr_state === 'merged' || task.pr_state === 'closed') return null;
  if (!task.pr_head_sha && !task.pr_head_local_sha && !task.pr_head_repository) return null;
  return {
    sha: task.pr_head_sha,
    localSha: task.pr_head_local_sha,
    branch: task.pr_head_branch,
    repository: task.pr_head_repository,
    maintainerCanPush: task.pr_maintainer_can_push,
  };
}

export interface GitWorkStateInput {
  worktreePath?: string;
  projectPath: string;
  baseBranch: string;
  /** The branch the worktree was cut from, which it tracks even after its task's base changed. */
  cutFromBranch?: string | null;
  /** The branch the work was pushed to when that differs from the local name (`tasks.pushed_branch`). */
  pushedBranch?: string | null;
  /** The linked PR is merged: its commits can sit on no remote branch once the branch is deleted. */
  prMerged?: boolean;
  /** The linked PR's head (`taskPrHead`). */
  prHead?: GitWorkPrHead | null;
}

export interface GitWorkState {
  /** Live HEAD branch, or null on a detached HEAD. */
  branch: string | null;
  /** The checkout is on its base branch, where there is no pull request to create. */
  onBaseBranch: boolean;
  /** Every changed file: staged, unstaged, untracked and conflicted. */
  uncommittedFileCount: number;
  /** Files with something staged. When any is, a commit takes only those. */
  stagedFileCount: number;
  /** Files with unresolved conflicts. A commit would mark them resolved. */
  conflictedFileCount: number;
  /** Commits on no remote-tracking branch, under any name, and not reached by the linked PR's head. */
  unpushedCommitCount: number;
  /** Commits on HEAD and not on the base branch. */
  aheadOfBaseCount: number;
  /**
   * HEAD's content is already in the base: a squash-merged branch, or one with
   * the base merged back in. Its commits stay counted above, but there is
   * nothing to push or to open a pull request for (`pushableCommitCount`).
   */
  addsNothingToBase: boolean;
  /** The repository has a remote to push to. */
  hasRemote: boolean;
  /** The remote branch a push updates, or null when the branch was never published. */
  pushTarget: string | null;
  /**
   * The fork a push goes to (`owner/repo`), when the linked PR's head is in a
   * fork this checkout has no remote for. Such a branch is never published to
   * origin: with no way to reach the fork, `pushTarget` is null and nothing is
   * offered.
   */
  pushRepository: string | null;
  /** The fork's owner, when its author turned off edits by maintainers and the viewer cannot push there. */
  pushBlockedBy: string | null;
  /** The fork PR's head commit is not in the checkout: its author pushed since, and Pull brings it here. */
  pullRequestAhead: boolean;
  /** The repository's host can have a pull request created for it. */
  canCreatePullRequest: boolean;
  /**
   * Why Create pull request is off although the host creates them: no sign-in
   * for the server, or a read-only one. Create stays offered, disabled with this
   * reason in its tooltip, so the user learns where to connect.
   */
  createPullRequestBlocked: PRCreateBlock | null;
}

/**
 * The English line main refuses a blocked create with. The renderer shows its
 * own translated words for the same block (`useGitActions`).
 */
export function createPullRequestBlockedText(block: PRCreateBlock): string {
  return block.kind === 'sign-in-missing'
    ? `Connect ${block.provider} in Backlog > Import Tasks`
    : `${block.provider} sign-in is read-only. Reconnect it in Backlog > Import Tasks`;
}

/**
 * Commits worth pushing: none on a branch whose content is already in its base,
 * since pushing them, or a pull request for them, would carry no change.
 */
export function pushableCommitCount(state: Pick<GitWorkState, 'unpushedCommitCount' | 'addsNothingToBase'>): number {
  return state.addsNothingToBase ? 0 : state.unpushedCommitCount;
}

/**
 * What the Changes button's badge marks, most important first. Only the two
 * ends of a PR draw one: problems an agent can fix, and a PR ready to merge.
 */
export type GitWorkBadge = 'pr-problems' | 'uncommitted' | 'unpushed' | 'pr-ready';

/**
 * The one badge the Changes button shows, or null for none. `prReady` is an
 * open PR whose merge readiness is `ready`: it shows only when there is nothing
 * left to commit or push, since local work is what changes next.
 */
export function gitWorkBadge(input: { prFixCount: number; prReady?: boolean; state: GitWorkState | null }): GitWorkBadge | null {
  if (input.prFixCount > 0) return 'pr-problems';
  if (input.state && input.state.uncommittedFileCount > 0) return 'uncommitted';
  if (input.state && pushableCommitCount(input.state) > 0) return 'unpushed';
  return input.prReady ? 'pr-ready' : null;
}

/** Which git actions apply to a checkout right now, whatever the agent is doing. */
export interface GitActionsAvailable {
  commit: boolean;
  /** A push of commits that are on no remote. `publish` is the first push of the branch. */
  push: 'push' | 'publish' | null;
  /** Bring a fork PR's newer head into the checkout (`GitWorkState.pullRequestAhead`). */
  pullPullRequest: boolean;
  createPullRequest: boolean;
}

const NO_ACTIONS: GitActionsAvailable = { commit: false, push: null, pullPullRequest: false, createPullRequest: false };

/** Push, Publish branch, or nothing. A fork PR's branch is never published to origin. */
function pushAction(state: GitWorkState): GitActionsAvailable['push'] {
  if (pushableCommitCount(state) === 0) return null;
  if (state.pushRepository) return state.pushTarget ? 'push' : null;
  if (!state.hasRemote) return null;
  return state.pushTarget === null ? 'publish' : 'push';
}

/** A detached HEAD offers nothing: there is no branch to commit to or push. */
export function availableGitActions(input: { state: GitWorkState | null; hasPullRequest: boolean }): GitActionsAvailable {
  const { state } = input;
  if (!state || state.branch === null) return NO_ACTIONS;
  return {
    commit: state.uncommittedFileCount > 0,
    push: pushAction(state),
    pullPullRequest: state.pullRequestAhead,
    // Gated on content too: no pull request for a branch whose content is already in the base, whatever its commit count.
    createPullRequest: state.canCreatePullRequest
      && !input.hasPullRequest
      && !state.onBaseBranch
      && !state.addsNothingToBase
      && state.aheadOfBaseCount > 0,
  };
}

/**
 * The Changes panel line's next step: one at a time, in the order the work
 * happens. A fork PR's newer head comes in before a push, which it would
 * otherwise reject.
 */
export type GitNextStep = 'commit' | 'pull-pull-request' | 'publish' | 'push' | 'create-pull-request';

export function gitNextStep(input: { state: GitWorkState | null; hasPullRequest: boolean }): GitNextStep | null {
  const available = availableGitActions(input);
  if (available.commit) return 'commit';
  if (available.pullPullRequest) return 'pull-pull-request';
  if (available.push) return available.push;
  if (available.createPullRequest) return 'create-pull-request';
  return null;
}

/** How many files a commit takes: the staged ones when any are staged, else every change. */
export function commitFileCount(state: GitWorkState): number {
  return state.stagedFileCount > 0 ? state.stagedFileCount : state.uncommittedFileCount;
}

/** The checkout a git action runs in. Main resolves the folder; the renderer never names one. */
export type GitActionTarget =
  | { kind: 'task'; taskId: string }
  | { kind: 'terminal'; slot: string };

export interface GitCommitInput {
  message: string;
  pushAfter: boolean;
}

export interface GitCreatePullRequestInput {
  title: string;
  body: string;
  baseBranch: string;
  draft: boolean;
}

/**
 * Stage (`staged: true`) or unstage whole files. `'all'` is every change, the
 * Changes panel's Stage all and Unstage all. Paths are repo-relative.
 */
export interface GitStageFilesInput {
  paths: string[] | 'all';
  staged: boolean;
}

/** A file as it was when the Discard confirm opened: git's object id for it, or null when absent. */
export interface GitFileSnapshot {
  path: string;
  objectId: string | null;
}

/** Discard one file's unstaged changes, refused when it changed since `expectedObjectId` was read. */
export interface GitDiscardFileInput {
  path: string;
  expectedObjectId: string | null;
}

export type GitDraftKind = 'commit-message' | 'pull-request-description';

export interface GitDraftInput {
  kind: GitDraftKind;
  /** Ignore a draft already written for the same changes and write a new one. */
  force?: boolean;
  /** The branch a pull request goes into, for its description's diff. */
  baseBranch?: string;
}

/** `text` is the draft, or what stands in for one when no agent could write it. */
export interface GitDraftResult {
  text: string;
  drafted: boolean;
}

/**
 * How a git action ended. A failure an agent can fix goes to the agent by
 * itself: `sent-to-agent`, or `held` for the task's next one. `failed` is one
 * no agent can fix, with git's own line for the toast.
 */
export type GitActionResult =
  | { outcome: 'done'; pullRequest?: { number: number; url: string } }
  | { outcome: 'sent-to-agent' }
  | { outcome: 'held' }
  | { outcome: 'failed'; step: GitActionStep; message: string };

/**
 * `pull` is Pull from pull request. A fetch that failed is the user's; a
 * branch and a PR head that both moved on go to the agent, since joining them
 * is a merge or a rebase, never a fast-forward.
 */
export type GitActionStep = 'commit' | 'push' | 'pull' | 'create-pull-request';
