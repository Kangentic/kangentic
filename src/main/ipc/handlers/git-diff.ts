import fs from 'node:fs';
import { ipcMain } from 'electron';
import { onReported } from '../../analytics/ipc-handler-report';
import { PROJECT_FOLDER_MISSING_MESSAGE, isFolderGoneCode, isFolderGoneError } from '../../git/worktree-errors';
import { gitAt } from '../../git/git-client';
import { isNotARepositoryError } from '../../git/git-command-error';
import { remoteGitRunnerFor } from '../../git/remote-git';
import { IPC } from '../../../shared/ipc-channels';
import { DiffService } from '../../git/diff-service';
import { remoteWorktreeBackendForWorktree, worktreeOwnerOf, type WorktreeOwner } from '../../git/remote-worktree';
import { DiffSubscriptionRegistry } from '../../git/diff-subscription-registry';
import { HOST_SHA_SHAPE, readWorktreeHead, readWorktreeHeadUnqueued } from '../../git/worktree-head';
import { getBranchSummary } from '../../git/branch-summary';
import { readGitWorkState } from '../../git/work-state';
import { getCommitGraph } from '../../git/commit-graph';
import { getFileHistory } from '../../git/file-history';
import { getBlame } from '../../git/blame';
import { fetchAllRemotesIfStale } from '../../git/fetch-throttle';
import { countLocalOnlyCommits, type LocalBranch } from '../../git/local-only-commits';
import { commitsMissingFromRemotes } from '../../git/remote-presence';
import { resolveTaskChanges, TASK_CHANGES_MAX_COMMITS } from '../../git/task-changes';
import { commitWebLinks, pullRequestSignInsMissing } from '../../pr/pr-registry';
import { retrievalClient } from '../../retrieval/retrieval-client';
import { getProjectRepos, resolveProjectContext } from '../helpers/project-repos';
import { handlerStepReporter } from '../helpers/handler-step-report';
import type { GitBlameInput, GitBranchSummaryInput, GitCommitGraphCommit, GitCommitGraphInput, GitDiffFilesInput, GitFileContentInput, GitFileHistoryInput, GitFileImageInput, GitPendingChangesInput, GitPendingChangesResult, GitTaskChangesInput, GitTaskChangesResult, GitWorktreeHeadInput, GitWorktreeHeadResult, PRState } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import { broadcast } from '../../pop-out/window-broadcast';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { GitWorkState, GitWorkStateInput } from '../../../shared/git/git-work-state';

/** A task stores two PR head commits (`pr_head_sha`, `pr_head_local_sha`); each costs a `rev-parse`. */
const PENDING_CHANGES_HEAD_SHAS_MAX = 2;

/** The renderer's PR head shas, kept only when each is a sha a host could name. */
function pendingChangesHeadShas(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((sha): sha is string => typeof sha === 'string' && HOST_SHA_SHAPE.test(sha))
    .slice(0, PENDING_CHANGES_HEAD_SHAS_MAX);
}

/** What a git read says when the task's worktree folder is gone and the project's is not. */
export const WORKTREE_FOLDER_MISSING_MESSAGE = 'The task\'s worktree folder is missing.';

/** What a git read says when the project folder it read is there but holds no repository. */
export const PROJECT_NOT_A_REPOSITORY_MESSAGE = 'The project folder is not a git repository.';

/** What a git read says when the task's worktree folder is there but holds no repository. */
export const WORKTREE_NOT_A_REPOSITORY_MESSAGE = 'The task\'s worktree folder is not a git repository.';

/** The folders a git read was handed, which `refusalForUnusableFolder` names. */
interface ReadFolders {
  projectPath: string;
  worktreePath?: string | null;
}

/**
 * The error a git read rethrows. Two failures that the user's folder causes
 * become a refusal with a sentence, so the Changes view shows it beside Retry
 * instead of git's or simple-git's text, and the IPC wrap does not report them
 * as defects.
 *
 * - A folder git says is not a repository (`isNotARepositoryError`; Sentry
 *   DESKTOP-6V and DESKTOP-6W). The sentence names the folder the read ran in:
 *   the task's worktree when it had one, else the project. It is decided from
 *   git's own refusal, so a project on an SSH host refuses on its host's answer
 *   and nothing here is checked.
 * - `gitAt`'s missing-folder error, refused with a sentence that names which
 *   folder is gone (Sentry DESKTOP-6E). The project folder is checked first: a
 *   worktree under a project that is gone is gone with it, and the project is
 *   the folder to bring back. Only absence refuses (`isFolderGoneError`, the
 *   same test a start uses). A folder git could not read for another reason
 *   (EACCES) comes back as it was and still reports, as does a project on an
 *   SSH host, whose folder here is a stand-in that proves nothing. The check is
 *   an async stat, since a drive that is not connected can hold a synchronous
 *   one on main's thread.
 *
 * Every other error comes back as it was and reports. Neither is a global
 * expected class, which would hide a wrong path elsewhere.
 */
export async function refusalForUnusableFolder(error: unknown, folders: ReadFolders): Promise<unknown> {
  if (isNotARepositoryError(error)) {
    // refusal-wrap-ok: classified as git's own not-a-repository refusal by isNotARepositoryError.
    return new RefusalError(folders.worktreePath ? WORKTREE_NOT_A_REPOSITORY_MESSAGE : PROJECT_NOT_A_REPOSITORY_MESSAGE, { cause: error });
  }
  if (!isFolderGoneError(error)) return error;
  if (remoteGitRunnerFor(folders.projectPath) !== null) return error;
  const projectFolder = await fs.promises.stat(folders.projectPath).then(
    (stats) => (stats.isDirectory() ? 'present' : 'gone'),
    // report-ok: the stat's code is the answer asked for. Absence names the project folder,
    // and any other code hands the original error back below, so it still reports.
    (statError: NodeJS.ErrnoException) => (isFolderGoneCode(statError.code) ? 'gone' : 'unreadable'),
  );
  if (projectFolder === 'unreadable') return error;
  if (projectFolder === 'present' && !folders.worktreePath) return error;
  // refusal-wrap-ok: classified as gitAt's missing-folder error for an absent folder just above.
  return new RefusalError(projectFolder === 'gone' ? PROJECT_FOLDER_MISSING_MESSAGE : WORKTREE_FOLDER_MISSING_MESSAGE, { cause: error });
}

/** Run a git read, rethrowing its failure through `refusalForUnusableFolder`. */
async function withUnusableFolderRefusal<Result>(folders: ReadFolders, read: () => Promise<Result>): Promise<Result> {
  try {
    return await read();
  } catch (error) {
    throw await refusalForUnusableFolder(error, folders);
  }
}

/**
 * Policy inputs for what the move puts at risk. `autoCleanup` decides whether
 * commits on no remote count; `prNumber` / `prState` let the count detect a squash-merge.
 */
export interface ProbeOptions {
  autoCleanup?: boolean;
  prNumber?: number | null;
  prState?: PRState | null;
  prUrl?: string | null;
  /** The linked PR's head commits (`pr_head_sha`, `pr_head_local_sha`): pushed work a fork holds. */
  prHeadShas?: readonly string[] | null;
  /** Nobody is at the desk to answer a credential prompt (a phone's move): the fetch fails instead of asking. */
  nonInteractive?: boolean;
  /**
   * The task whose worktree is probed. On an SSH host another installation's task can hold the folder, and
   * that task's files are not at risk from this move (#1194). Left out, every file there counts.
   */
  owner?: WorktreeOwner | null;
}

/**
 * Probe a worktree (or project) directory for work that a move to To Do or Done
 * puts at risk: uncommitted files (lost when the worktree is removed) and
 * commits that exist on no remote. Also reports the live HEAD branch so the dialog can
 * name the branch the work actually lives on rather than a stale stored slug.
 *
 * The commit count is gated on the repo having at least one remote: with no
 * remotes, `rev-list --not --remotes` matches nothing and would count the
 * entire history, scaring the user with a number that is not at-risk work.
 * When a remote exists we first refresh remote-tracking refs
 * (fetchAllRemotesIfStale) so the count reflects current remote state rather
 * than stale local refs, which previously made already-pushed commits look
 * local-only.
 *
 * The count reports only commits that exist nowhere else:
 * `countLocalOnlyCommits` excludes anything recoverable (pushed, merged by
 * content, or in a merged PR). With `autoCleanup` false it is not taken at all.
 * A Done move keeps the branch either way. A move to To Do can delete it.
 *
 * On any git failure it returns a safe default (`hasPendingChanges: true`) so
 * a corrupted or missing worktree still routes through the confirm dialog.
 */
export async function probePendingChanges(checkPath: string, opts?: ProbeOptions): Promise<GitPendingChangesResult> {
  // Default to true (conservative): for a caller that omits it, only-local commits
  // are surfaced rather than hidden.
  const autoCleanup = opts?.autoCleanup ?? true;
  // A worktree on an SSH host: the host's git counts what a removal would destroy. The branch is always
  // kept there, so nothing is at risk but the uncommitted files. A host that cannot answer is the safe
  // default below (assume there are changes), never a clean tree.
  const hostBackend = remoteWorktreeBackendForWorktree(checkPath);
  if (hostBackend) {
    try {
      const { uncommittedFileCount, currentBranch } = await hostBackend.pendingChanges(checkPath, opts?.owner ?? null);
      return { hasPendingChanges: uncommittedFileCount > 0, uncommittedFileCount, unpushedCommitCount: 0, currentBranch };
    } catch {
      // report-ok: a host that cannot answer reads as changes present, so the move asks the
      // user before it removes anything.
      return { hasPendingChanges: true, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
    }
  }
  // Dev-only step timing. The probe gates a Done drop's completion (the card has
  // landed, the archive waits on this), and it measured 640 to 1150ms on the
  // dogfooding instance in the 2026-09-16 drag audit; this line says which step.
  const stepStartedAt = __KANGENTIC_DEV__ ? performance.now() : 0;
  const stepTimings: string[] = [];
  const noteStep = (label: string): void => {
    if (!__KANGENTIC_DEV__) return;
    stepTimings.push(`${label} ${Math.round(performance.now() - stepStartedAt)}ms`);
  };
  // A folder of a project on an SSH host that is not a host worktree. Its status is not asked of the host
  // yet, so the answer is the safe default, as it has been: this probe never runs this computer's git in
  // the stand-in, and never reads a host it did not ask as clean.
  if (remoteGitRunnerFor(checkPath)) {
    return { hasPendingChanges: true, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
  }
  try {
    // The git client, so each start runs in the pty host and never on this
    // thread: a Done drop waits on this probe with the card already landed.
    const git = gitAt(checkPath);
    const status = await git.status();
    noteStep('status');

    const uncommittedFileCount = status.files.length;
    const { branch: currentBranch, sha: headSha } = await readWorktreeHead(checkPath);
    noteStep('head');

    let unpushedCommitCount = 0;
    // True when the count failed on a HEAD that names a commit: nothing then says how many
    // commits exist only here, so the answer must not read as none.
    let localOnlyCountUnknown = false;
    // `git remote` prints one name a line, and nothing for a repo with none.
    const remoteNames = (await git.raw(['remote'])).split(/\r?\n/).filter((line) => line.trim().length > 0);
    noteStep('remotes');
    // With autoCleanup off the caller does not ask about commits, so the count is 0
    // and the (potentially expensive: a remote fetch, git cherry, and a `gh` PR
    // lookup) work below is skipped entirely rather than computed and discarded.
    // The count is also gated on having a remote: with none, `rev-list --not
    // --remotes` matches nothing and would count all of history.
    if (remoteNames.length > 0 && autoCleanup) {
      // Refresh remote-tracking refs first: stale local refs make rev-list
      // report already-pushed commits as local-only. Never rejects; on failure
      // the count falls back to existing (possibly stale) refs, the pre-fix
      // behavior. Kept outside the inner try so a hypothetical throw lands in
      // the outer catch (safe default) rather than yielding a false 0 count.
      await fetchAllRemotesIfStale(checkPath, opts?.nonInteractive ? { nonInteractive: true } : undefined);
      noteStep('fetch');
      try {
        unpushedCommitCount = await countLocalOnlyCommits(checkPath, {
          prNumber: opts?.prNumber, prState: opts?.prState, prUrl: opts?.prUrl, prHeadShas: opts?.prHeadShas,
        });
      } catch (error) {
        // An unborn branch has no commit to count and none to lose, so zero is right. Any
        // other failure used to read as zero too, and a move then went past local-only
        // commits with no confirm. It now answers
        // "there may be changes", which the confirm dialog shows when both counts are zero.
        if (headSha !== null) {
          localOnlyCountUnknown = true;
          handlerStepReporter.report(error, { tags: { area: 'git_diff', step: 'local_only_count' } });
        }
      }
      noteStep('local-only');
    }

    const hasPendingChanges = uncommittedFileCount > 0 || unpushedCommitCount > 0 || localOnlyCountUnknown;
    if (__KANGENTIC_DEV__) {
      console.debug(`[probe] checkPendingChanges cumulative: ${stepTimings.join(', ')}`);
    }
    return { hasPendingChanges, uncommittedFileCount, unpushedCommitCount, currentBranch };
  } catch {
    // report-ok: git cannot read a worktree that is missing or corrupted. The answer assumes
    // changes exist, the safe default, so the move asks the user before it removes anything.
    return { hasPendingChanges: true, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
  }
}

/**
 * Probe a branch no worktree holds, for a move to To Do. The task's folder is
 * already gone, but its branch is not safe there: the next open of the project
 * deletes the branch of every task in To Do that did not arrive by a restore
 * (`cleanBacklogTaskResources`), whatever Auto-cleanup says. So its commits are
 * counted as a worktree's are. A branch already deleted has none to lose.
 *
 * Like the probe above, it answers `hasPendingChanges: true` with zero counts
 * when git cannot say.
 */
export async function probeKeptBranch(projectPath: string, branch: LocalBranch, opts?: Omit<ProbeOptions, 'autoCleanup'>): Promise<GitPendingChangesResult> {
  const nothingToLose: GitPendingChangesResult = { hasPendingChanges: false, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
  // That cleanup runs this computer's git, so it never reaches a branch on an SSH host.
  if (remoteGitRunnerFor(projectPath)) return nothingToLose;
  try {
    const git = gitAt(projectPath);
    const branchRef = `refs/heads/${branch.name}`;
    // Prints the branch, and any branch under it, or nothing when it is gone.
    const refs = (await git.raw(['for-each-ref', '--format=%(refname)', branchRef])).split(/\r?\n/);
    if (!refs.includes(branchRef)) return nothingToLose;
    // With no remote the count would be all of history, as in the probe above.
    if ((await git.raw(['remote'])).trim() === '') return nothingToLose;
    await fetchAllRemotesIfStale(projectPath, opts?.nonInteractive ? { nonInteractive: true } : undefined);
    const unpushedCommitCount = await countLocalOnlyCommits(projectPath, {
      prNumber: opts?.prNumber, prState: opts?.prState, prUrl: opts?.prUrl, prHeadShas: opts?.prHeadShas,
    }, branch);
    return { ...nothingToLose, hasPendingChanges: unpushedCommitCount > 0, unpushedCommitCount };
  } catch {
    // report-ok: git could not read the project folder or the branch. The answer assumes
    // commits exist, the safe default, so the move asks before the branch can go.
    return { ...nothingToLose, hasPendingChanges: true };
  }
}

/**
 * Stamp each commit with its web page, when the connector that owns the repo's
 * primary remote can build one and the commit is on a remote. Lives in the
 * handler so `src/main/git` stays free of `src/main/pr`. Never throws: no
 * owning connector, unreadable remotes, or a failed push check all leave the
 * graph without links rather than failing the pane.
 */
export async function withCommitWebLinks<T extends { commits: GitCommitGraphCommit[] }>(
  repoCwd: string,
  graph: T,
): Promise<T & { webProviderName: string | null }> {
  if (graph.commits.length === 0) return { ...graph, webProviderName: null };
  const links = await commitWebLinks(repoCwd);
  if (!links) return { ...graph, webProviderName: null };
  const missing = await commitsMissingFromRemotes(repoCwd, graph.commits.map((commit) => commit.hash));
  const commits = graph.commits.map((commit) => ({
    ...commit,
    webUrl: missing === null || missing.has(commit.hash) ? null : links.url(commit.hash),
  }));
  return { ...graph, commits, webProviderName: links.providerName };
}

/** How long the read waits on the index for the task's linked commits. */
const LINKED_COMMITS_WAIT_MS = 8_000;

/**
 * The commits the index links to a task, or `'off'` with indexing off, or
 * `'unavailable'` when the worker failed or did not answer in time.
 */
async function readLinkedCommits(context: IpcContext, projectId: string, taskId: string): Promise<string[] | 'off' | 'unavailable'> {
  let indexingOn = true;
  try {
    indexingOn = context.configManager.load().knowledgeGraph?.indexingEnabled !== false;
  } catch {
    // report-ok: an unreadable config reads as the default, which is on. ConfigManager.load
    // degrades an unreadable file to defaults itself.
  }
  if (!indexingOn) return 'off';
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'unavailable'>((resolve) => {
    waitTimer = setTimeout(() => resolve('unavailable'), LINKED_COMMITS_WAIT_MS);
  });
  // One past the cap: the index lists newest first, so the resolver keeps the
  // newest it can show and still sees that there were more.
  const reading = retrievalClient
    .call('task.knowledge', { projectId, taskIds: [taskId], limits: { commits: TASK_CHANGES_MAX_COMMITS + 1, files: 0 } })
    .then((knowledge) => (knowledge.get(taskId)?.commits ?? []).map((commit) => commit.sha))
    .catch((error: unknown): 'unavailable' => {
      // The Changes view shows only the commits git alone finds, or asks the user to
      // retry. The retrieval client reports a defect or a SQLite failure itself and the
      // reporter skips a worker that is down, so this adds a plain error a handler threw.
      handlerStepReporter.report(error, { tags: { area: 'git_diff', step: 'linked_commits_read' } });
      console.warn('[git:taskChanges] linked commits read failed:', error instanceof Error ? error.message : error);
      return 'unavailable';
    });
  try {
    return await Promise.race([reading, waited]);
  } finally {
    clearTimeout(waitTimer);
  }
}

/**
 * `git:taskChanges`: a completed task's commits, files and range, from git
 * alone (see `resolveTaskChanges`), with each commit's web link. Reads the
 * project's repository, never a worktree, so it works after Done removed it.
 *
 * Throws, so the view shows its retry, when the task or its project cannot be
 * found, when the diff of a found range fails, and when the index could not be
 * read and git alone found nothing: a worker that is restarting must not read
 * as a task with no commits.
 *
 * `commitWebLinks: false` skips the web-link lookup (two git calls) for a
 * caller that does not show the commits, such as `get_task_report`; each
 * commit then has no `webUrl` and `webProviderName` is null.
 */
export async function readTaskChanges(
  context: IpcContext,
  input: GitTaskChangesInput,
  options: { commitWebLinks?: boolean } = {},
): Promise<GitTaskChangesResult> {
  const { projectId, projectPath } = resolveProjectContext(context, input.projectId);
  if (!projectId || !projectPath) throw new RefusalError('The task\'s project is not open');
  const tasks = getProjectRepos(context, projectId).tasks;
  const task = tasks.getById(input.taskId);
  if (!task) throw new RefusalError('The task could not be found');

  const defaultBaseBranch = context.configManager.getEffectiveConfig(projectPath).git.defaultBaseBranch || 'main';
  const baseBranch = task.resolved_base_branch || task.base_branch || defaultBaseBranch;
  const linked = await readLinkedCommits(context, projectId, task.id);

  const resolution = await withUnusableFolderRefusal({ projectPath }, () => resolveTaskChanges({
    repoPath: projectPath,
    baseBranch,
    branchName: task.branch_name,
    headSha: task.head_sha,
    forkPointSha: tasks.getForkPointSha(task.id),
    linkedCommitShas: linked === 'off' ? null : linked === 'unavailable' ? [] : linked,
  }));
  if (linked === 'unavailable' && resolution.emptyReason !== null) {
    throw new RefusalError('The Knowledge Graph index is restarting, so the task\'s commits could not be read');
  }

  const linkedResult = options.commitWebLinks === false
    ? { commits: resolution.commits, webProviderName: null }
    : await withCommitWebLinks(projectPath, { commits: resolution.commits });
  return {
    ...resolution,
    commits: linkedResult.commits,
    branchName: task.branch_name,
    baseBranch,
    projectPath,
    webProviderName: linkedResult.webProviderName,
  };
}

/**
 * The owner of a worktree on a host, read from the task's row, or null for a folder on this computer. Null
 * too when no row is found: the branch then cannot be known, and a count of every file only asks the user.
 */
function hostWorktreeOwner(context: IpcContext, input: GitPendingChangesInput): WorktreeOwner | null {
  if (!input.taskId || !context.currentProjectId || !remoteWorktreeBackendForWorktree(input.checkPath)) return null;
  const task = getProjectRepos(context, context.currentProjectId).tasks.getById(input.taskId);
  return task ? worktreeOwnerOf(task) : null;
}

export function registerGitDiffHandlers(context: IpcContext): void {
  // DiffWatcher lives on the context (not module-local) so project relocation
  // can release the worktree fs.watch handles inside a folder before moving it.
  const watcher = context.diffWatcher;

  // Cache DiffService instances per directory so the merge-base cache persists
  // across getDiffFiles and getFileContent calls, avoiding redundant git
  // merge-base subprocess spawns on every file click. These hold no file
  // handles (git is spawned per call), so stale post-relocation entries keyed
  // by the old path are harmless and left in place.
  const serviceCache = new Map<string, DiffService>();

  function getOrCreateService(gitDirectory: string): DiffService {
    const existing = serviceCache.get(gitDirectory);
    if (existing) return existing;
    const service = new DiffService(gitDirectory);
    serviceCache.set(gitDirectory, service);
    return service;
  }

  // Each read refuses a folder that is gone, or is not a repository, in words (`refusalForUnusableFolder`).
  ipcMain.handle(IPC.GIT_DIFF_FILES, async (_, input: GitDiffFilesInput) => {
    const service = getOrCreateService(input.worktreePath ?? input.projectPath);
    return withUnusableFolderRefusal(input, () => service.getDiffFiles(input));
  });

  ipcMain.handle(IPC.GIT_FILE_CONTENT, async (_, input: GitFileContentInput) => {
    const service = getOrCreateService(input.worktreePath ?? input.projectPath);
    return withUnusableFolderRefusal(input, () => service.getFileContent(input));
  });

  ipcMain.handle(IPC.GIT_FILE_IMAGE, async (_, input: GitFileImageInput) => {
    const service = getOrCreateService(input.worktreePath ?? input.projectPath);
    return withUnusableFolderRefusal(input, () => service.getImageContent(input));
  });

  // Per-sender refcounting so N windows watching one path (the in-app Changes
  // panel, the detached Changes window, per-file diff windows) each hold their
  // own subscription: one window unsubscribing (or being destroyed) never tears
  // down the others' live updates, and only the path's LAST subscriber leaving
  // closes the fs.watch handles and drops the merge-base cache.
  const subscriptionRegistry = new DiffSubscriptionRegistry(
    (worktreePath) =>
      watcher.subscribe(worktreePath, () => {
        // broadcast() already guards a destroyed main window internally, matching the
        // CONFIG_SET site's guard-free call.
        // Named, so a listener can skip another folder's change (useGitWorkState does).
        broadcast(context.mainWindow, IPC.GIT_DIFF_CHANGED, worktreePath);
      }),
    (worktreePath) => serviceCache.delete(worktreePath),
  );
  const trackedSenderIds = new Set<number>();

  onReported(ipcMain, IPC.GIT_DIFF_SUBSCRIBE, (event, worktreePath: string) => {
    const senderId = event.sender.id;
    if (!trackedSenderIds.has(senderId)) {
      trackedSenderIds.add(senderId);
      // A destroyed renderer (closed pop-out window, crash) never sends its
      // unsubscribes; release everything it still holds.
      event.sender.once('destroyed', () => {
        trackedSenderIds.delete(senderId);
        subscriptionRegistry.releaseSender(senderId);
      });
      // A reload / navigation also never sends unsubscribes (the page is torn
      // down without React cleanup) while the webContents - and its sender id -
      // survive, so the old page's refs would stack forever and keep the
      // fs.watch armed. Release them when the next main-frame navigation
      // commits; the new page's own subscribes only arrive after the commit,
      // so they are never swept.
      event.sender.on('did-navigate', () => {
        subscriptionRegistry.releaseSender(senderId);
      });
    }
    subscriptionRegistry.subscribe(senderId, worktreePath);
  });

  ipcMain.handle(IPC.GIT_CHECK_PENDING_CHANGES, (_, input: GitPendingChangesInput): Promise<GitPendingChangesResult> => {
    return probePendingChanges(input.checkPath, {
      autoCleanup: input.autoCleanup,
      prNumber: input.prNumber,
      prState: input.prState,
      prUrl: input.prUrl,
      prHeadShas: pendingChangesHeadShas(input.prHeadShas),
      owner: hostWorktreeOwner(context, input),
    });
  });

  // Warms the same throttle cache the probe above reads, so a probe that follows
  // within the 30s window either skips the fetch outright or joins the one already
  // in flight and pays only its remainder. Non-interactive because a drag is not a
  // moment for a credential prompt; a failure leaves the cache unset and the probe
  // fetches for itself as before. Measured in the 2026-09-16 drag audit: the probe
  // ran 640 to 1150ms on the dogfooding instance and the fetch was its dominant
  // step, while the FlyingCard flight it gates is 500ms.
  //
  // Gated on the SAME per-project switch the background scheduler reads
  // (`git.autoFetch`). A drag is a user gesture, but it is not a request to reach
  // the network, and a card dragged between two working columns never goes near
  // the Done probe at all. A user who turned background fetching off therefore
  // sees no new fetches; their Done drop still fetches inside the probe exactly as
  // it does today, so the setting costs them the speed-up and nothing else.
  ipcMain.handle(IPC.GIT_PREFETCH_REMOTES, async (_, checkPath: unknown): Promise<void> => {
    if (typeof checkPath !== 'string' || checkPath.length === 0) return;
    const autoFetch = context.configManager
      .getEffectiveConfig(context.currentProjectPath ?? undefined)
      .git.autoFetch;
    if (autoFetch !== true) return;
    await fetchAllRemotesIfStale(checkPath, { nonInteractive: true });
  });

  ipcMain.handle(IPC.GIT_BRANCH_SUMMARY, async (_, input: GitBranchSummaryInput) => {
    // The fetch lives HERE, not in getBranchSummary, so that function keeps
    // its local-and-cheap contract for the fs.watch-driven refires.
    if (input.refreshRemote) {
      await fetchAllRemotesIfStale(input.worktreePath ?? input.projectPath);
    }
    return getBranchSummary(input);
  });

  // Unqueued, like the branch summary: an interactive refresh. Never fetches.
  ipcMain.handle(IPC.GIT_WORK_STATE, (_, input: GitWorkStateInput): Promise<GitWorkState | null> => {
    return readGitWorkState(input);
  });

  // A read of saved sign-ins for the PR pills' tips: which links' hosts are not connected.
  ipcMain.handle(IPC.GIT_PR_SIGN_INS_MISSING, (_, prUrls: unknown): Promise<Record<string, string>> => {
    if (!Array.isArray(prUrls)) return Promise.resolve({});
    const links = prUrls.filter((prUrl): prUrl is string => typeof prUrl === 'string' && prUrl.length > 0).slice(0, 500);
    return pullRequestSignInsMissing(links);
  });

  // The Command Terminal's branch pill re-derives from this on reattach and on
  // every watcher fire. Unqueued for the same reason as the branch summary: an
  // interactive refresh must not wait behind the global read cap. Never fetches.
  ipcMain.handle(IPC.GIT_WORKTREE_HEAD, (_, input: GitWorktreeHeadInput): Promise<GitWorktreeHeadResult> => {
    return readWorktreeHeadUnqueued(input.path);
  });

  ipcMain.handle(IPC.GIT_COMMIT_GRAPH, async (_, input: GitCommitGraphInput) => {
    const graph = await getCommitGraph(input);
    return withCommitWebLinks(input.worktreePath ?? input.projectPath, graph);
  });

  ipcMain.handle(IPC.GIT_TASK_CHANGES, (_, input: GitTaskChangesInput): Promise<GitTaskChangesResult> => {
    return readTaskChanges(context, input);
  });

  ipcMain.handle(IPC.GIT_FILE_HISTORY, (_, input: GitFileHistoryInput) => {
    return getFileHistory(input);
  });

  ipcMain.handle(IPC.GIT_BLAME, (_, input: GitBlameInput) => {
    return getBlame(input);
  });

  onReported(ipcMain, IPC.GIT_DIFF_UNSUBSCRIBE, (event, worktreePath: string) => {
    subscriptionRegistry.unsubscribe(event.sender.id, worktreePath);
  });
}
