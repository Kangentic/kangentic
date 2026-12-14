/**
 * PR URL parsing shared by the renderer and the main process.
 *
 * Lives in `src/shared/` rather than inside a PR connector because both sides
 * need it and the renderer cannot import `src/main/pr/pr-registry` - that would
 * drag `p-queue`, `which`, and `node:child_process` into the renderer bundle.
 * Routing a pure regex through IPC would mean a whole 7-layer endpoint
 * (.claude/rules/ipc-7-layer-parity.md) for a string operation.
 */

/**
 * The pull-request number a hosting-provider PR URL names, or null when it
 * carries none.
 *
 * Covers GitHub (`/pull/<n>`), Azure DevOps (`/_git/<repo>/pullrequest/<n>`),
 * GitLab (`/-/merge_requests/<n>`, or the older `/merge_requests/<n>` that
 * GitLab still opens) and Bitbucket Cloud and Data Center
 * (`/pull-requests/<n>`). Keeping every shape here is what lets a pasted PR URL
 * land a `pr_number`; without it the linker's Tier 1 could never anchor that
 * link and `pr_url` / `pr_number` would disagree.
 *
 * Deliberately does NOT match `git push`'s `/pull/new/<branch>` output,
 * GitLab's `/-/merge_requests/new` page, or Bitbucket's
 * `/pull-requests/new?source=<branch>` link, which name no PR: the digits must
 * follow the segment immediately.
 */
export function prNumberFromUrl(prUrl: string): number | null {
  const match = PR_NUMBER.exec(prUrl);
  return match ? Number.parseInt(match[2], 10) : null;
}

const PR_NUMBER = /^(.*?\/(?:pull(?:request|-requests)?|(?:-\/)?merge_requests)\/(\d+))/;

/**
 * A pull request URL cut after its number, so a link pasted from the PR's
 * files tab or a comment (`/files`, `?query`, `#fragment`) is stored as the PR
 * itself. The URL as given when it names no PR number.
 */
export function pullRequestUrlWithoutSuffix(prUrl: string): string {
  return PR_NUMBER.exec(prUrl)?.[1] ?? prUrl;
}
