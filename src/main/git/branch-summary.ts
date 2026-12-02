import { gitAt } from './git-client';
import { readWorktreeHeadUnqueued } from './worktree-head';
import { RemoteGitUnavailableError } from './remote-git';
import { branchAddsNothing } from './branch-adds-nothing';
import type { GitBranchSummaryInput, GitBranchSummaryResult } from '../../shared/types';

/**
 * Compute the Changes panel header context for a worktree (or project): the live
 * HEAD branch, ahead/behind counts vs the base branch, whether the commits
 * ahead add anything (`branchAddsNothing`), and the tip commit.
 *
 * Deliberately local and cheap (no remote fetch, no `gh` lookup): it runs on
 * every panel open, fs.watch fire, and manual refresh, so it must not pay the
 * cost of the Done-dialog probe ({@link probePendingChanges}). This function
 * NEVER fetches; a caller that wants `behind` measured against the actual
 * remote passes `refreshRemote` to the IPC handler, which runs the throttled
 * fetchAllRemotesIfStale OUTSIDE this function before calling it (the Changes
 * panel does this once per mount, never on fs.watch refires). Ahead/behind use
 * `rev-list --left-right --count <base>...HEAD`, whose output is "<behind>
 * <ahead>" (commits only in the base on the left, commits only in HEAD on the
 * right). The base ref prefers `origin/<base>` (the local ref may be stale) and
 * falls back to the local `<base>`.
 *
 * Fails SAFE: any git error yields an all-empty summary so the header simply
 * omits the context rather than surfacing an error. The one exception is a
 * project on an SSH host whose git could not be asked (#913): that REJECTS,
 * and the panel keeps the header it already had. An empty answer for a down
 * link would read as "no branch" ("Detached HEAD") and "nothing ahead".
 */
export async function getBranchSummary(input: GitBranchSummaryInput): Promise<GitBranchSummaryResult> {
  const workingDirectory = input.worktreePath ?? input.projectPath;
  const emptySummary: GitBranchSummaryResult = { currentBranch: null, ahead: 0, behind: 0, addsNothing: false, lastCommit: null };

  try {
    const git = gitAt(workingDirectory);
    // Unqueued: this interactive panel refresh stays off the global read cap
    // (a queued read would wait behind a BACKGROUND churn capture's slot).
    const { branch: currentBranch } = await readWorktreeHeadUnqueued(workingDirectory, { rethrowUnavailable: true });

    let ahead = 0;
    let behind = 0;
    for (const baseRef of [`origin/${input.baseBranch}`, input.baseBranch]) {
      try {
        const revListOutput = (await git.raw(['rev-list', '--left-right', '--count', `${baseRef}...HEAD`])).trim();
        const [behindCount, aheadCount] = revListOutput.split(/\s+/);
        behind = Number.parseInt(behindCount, 10) || 0;
        ahead = Number.parseInt(aheadCount, 10) || 0;
        break;
      } catch (error) {
        if (error instanceof RemoteGitUnavailableError) throw error;
        // Base ref does not exist (e.g. repo uses 'master', or no remote) - try the next.
        continue;
      }
    }

    // Tip commit. The unit separator (%x1f) cannot appear in a commit message,
    // so it splits the fields without colliding with subject content.
    let lastCommit: GitBranchSummaryResult['lastCommit'] = null;
    try {
      const logOutput = (await git.raw(['log', '-1', '--format=%h%x1f%s%x1f%cI'])).trim();
      if (logOutput) {
        const [hash, subject, timestamp] = logOutput.split('\x1f');
        if (hash) {
          lastCommit = { hash, subject: subject ?? '', timestamp: timestamp ?? '' };
        }
      }
    } catch (error) {
      if (error instanceof RemoteGitUnavailableError) throw error;
      // Unborn branch (no commits yet) - leave lastCommit null.
    }

    // Asked only when there are commits ahead: the header draws no up count for
    // a branch whose content is already in the base.
    const addsNothing = ahead > 0
      ? await branchAddsNothing(async (args) => {
        try {
          return await git.raw([...args]);
        } catch (error) { // report-ok: a refused ref or a conflicting merge is an answer here, and a down host is rethrown
          if (error instanceof RemoteGitUnavailableError) throw error;
          return null;
        }
      }, input.baseBranch)
      : false;

    return { currentBranch, ahead, behind, addsNothing, lastCommit };
  } catch (error) {
    if (error instanceof RemoteGitUnavailableError) throw error;
    return emptySummary;
  }
}
