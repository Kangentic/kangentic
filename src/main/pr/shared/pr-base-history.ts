import { isShaContainedInRef } from '../../git/worktree-head';

/**
 * Drop every candidate whose OWN base branch already contains the commit we
 * resolved from. A host's commit-to-PR lookup (GitHub's `commits/<sha>/pulls`,
 * GitLab's `commits/<sha>/merge_requests`) returns every PR whose source branch
 * contains the commit, which includes a sibling PR that merely branched off the
 * same base tip: its head contains the commit only as inherited base history,
 * never as its own work. That is the mislink: a task whose worktree has no
 * commits of its own sits on the base tip and magnets onto whichever open
 * sibling shares it.
 *
 * The question is asked against the CANDIDATE's known base rather than the
 * task's often-unknown one (a worktree cut from a non-default branch never
 * records a base, which is what made the linker's commits-ahead-of-base guard
 * unsound). The base rides along on the host's payload, so there is no extra
 * API call.
 *
 * Two candidates are deliberately kept:
 *
 * - **Merged.** A merged PR's own commits ARE in its base afterwards, so
 *   containment cannot tell "this task's work, now merged" from "inherited base
 *   history", and rejecting would clear a correct link. Each connector covers
 *   the merged shape with its own merge-product filter. Every other state has at
 *   least one commit between base and head, so containment there proves the
 *   commit is not that PR's work.
 * - **Undetermined** (`null`: the base ref was never fetched locally). The
 *   `branchHint` rule in `disambiguatePRCandidates` decides, so an unfetched ref
 *   costs a mislink guard rather than an existing badge.
 *
 *   KNOWN GAP, not a settled trade-off: because this filter runs before
 *   disambiguation, dropping a proven-contained sibling can leave a
 *   kept-undetermined candidate as the LONE survivor, which then slips past the
 *   hint rule's ambiguity guard (it only returns null when MORE than one
 *   non-matching candidate remains). See docs/integrations/pull-requests/github.md.
 *
 * The probes are memoized per base ref and awaited sequentially on purpose: this
 * runs inside the connector's queue slot, so the cost is throughput, not a
 * deadlock. The git read queue caps EXECUTION at 2 whatever we do here, so a
 * `Promise.all` could not defeat that cap; what it would do is submit every probe
 * at once and deepen that shared queue, delaying the other USER-priority readers
 * on it such as the Done-move confirm probe.
 */
export async function dropCandidatesSharingBaseHistory<Candidate>(
  repoCwd: string,
  commitSha: string,
  items: readonly Candidate[],
  read: { isMerged: (candidate: Candidate) => boolean; baseRefOf: (candidate: Candidate) => string | undefined },
): Promise<Candidate[]> {
  const containmentByBaseRef = new Map<string, Promise<boolean | null>>();
  const survivors: Candidate[] = [];
  for (const item of items) {
    const baseRef = read.baseRefOf(item);
    if (read.isMerged(item) || !baseRef) {
      survivors.push(item);
      continue;
    }
    let containment = containmentByBaseRef.get(baseRef);
    if (!containment) {
      containment = isShaContainedInRef(repoCwd, baseRef, commitSha);
      containmentByBaseRef.set(baseRef, containment);
    }
    if ((await containment) !== true) survivors.push(item);
  }
  return survivors;
}
