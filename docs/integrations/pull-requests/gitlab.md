---
type: Reference
title: GitLab connector
description: How the GitLab merge request connector reuses Import's sign-in over REST instead of glab, owns gitlab.com and connected self-managed remotes, resolves by branch, number, commit and URL with client-side ownership checks, folds detailed_merge_status and the head pipeline into readiness, lists jobs and bridges, creates merge requests, and turns a missing or read-only sign-in into the Backlog > Import Tasks fix.
tags: [gitlab, merge-requests, pull-requests, rest]
sources:
  - resource: src/main/pr/adapters/gitlab/gitlab-connector.ts
  - resource: src/main/pr/adapters/gitlab/gitlab-remote.ts
  - resource: src/main/boards/adapters/gitlab/client.ts
  - resource: src/main/boards/adapters/gitlab/credential-store.ts
  - resource: src/main/boards/adapters/gitlab/credential-scopes.ts
---
# GitLab connector

`src/main/pr/adapters/gitlab/gitlab-connector.ts`

`gitLabMRConnector` links tasks to GitLab merge requests on gitlab.com and on self-managed GitLab. It
talks to GitLab's REST API through the board's `GitLabClient` (`boards/adapters/gitlab/client.ts`)
with the sign-in the user made in Backlog > Import Tasks. It never runs `glab`. One connection per
server serves the issue import and the merge requests alike, and the board view has no connect
control of its own.

A merge request is a pull request everywhere outside this file. The generic layer says "pull
request", the chip shows `#<iid>`, and the toast and menu copy is the same on every host.

## Sign-in and scope

Every GitLab connection asks for the `api` scope, by token and by browser sign-in. `read_api`, which
the import alone needed, cannot create a merge request. A connection records the scopes GitLab
granted on the saved credential (`GitLabCredential.scopes`):

- A token reads them from `GET /personal_access_tokens/self` (GitLab 15.5 and later).
- A browser sign-in reads them from the token response's `scope`, and a renewal carries them on.
- A credential saved before scopes were recorded is asked once, the first time the connector reads
  it (`withKnownScopes` in `credential-scopes.ts`): `personal_access_tokens/self` for a token,
  `GET /oauth/token/info` for a browser sign-in. The answer is saved onto the sign-in stored at that
  moment, and only while it still holds the secret that was asked about, so a renewal during the
  read is never overwritten. A server that cannot describe its tokens answers 403 or 404, and is
  asked once per run. A refused or unanswered read is asked again after 5 minutes
  (`SCOPES_RETRY_AFTER_MS`), and calls that overlap share one request.

`isReadOnlyGitLabCredential` is true only when the scopes are known and lack `api`. Unknown scopes
never block anything, because the create's own 403 still names the fix (below).

The credentials are cached in memory (`cachedGitLabCredentials`), and a save clears the cache. Main
warms it at boot (`warmGitLabCredentialCache` in `src/main/index.ts`). The work-state read runs
often, so it must not decrypt the credential file every time. A load that finishes after a save adds
its hosts to the connected set instead of replacing it, so the saved host never drops out.

## Ownership

`gitlab-remote.ts` parses https (keeping its port), `ssh://` (dropping the ssh port) and scp-style
remotes, keeps the whole nested `group/sub/project` path, strips `.git`, and maps
`altssh.gitlab.com` to gitlab.com. A remote is GitLab's when its host name contains `gitlab`, or when
its host is a server with a saved sign-in (`connectedGitLabHosts`). `matchesRemote` stays synchronous
because that set comes from the warm cache.

So a self-managed server whose host name does not say GitLab is unowned until the user connects it.
It offers no Create pull request, and dispatch throws "no owner", which degrades and never clears a
link. Before the cache is warm the same is briefly true of a connected server.

On a remote that is not GitLab's, every resolver returns `null` instead of throwing, as the Azure
connector does, so registering this connector never degrades another host's repositories.

## Errors

The connector maps each GitLab answer to one of the shared errors
([connector model](connector-model.md#error-types)):

| GitLab's answer | Error |
| --- | --- |
| No saved sign-in for the server, or a 401 | `PRSignInRequiredError`, "Connect `<host>` in Backlog > Import Tasks." |
| A 403 (scope or role), or a 404 on the project itself | `PRResolverUnavailableError`, GitLab's own message plus "Reconnect GitLab in Backlog > Import Tasks." |
| A 408, 429 or 5xx after the client's backoff, a network error, a 2xx that is not JSON | `PRResolverTransientError` |
| Any other error status, such as a 400, a 422 or a 404 on a pipeline's job list | `PRResolverUnavailableError` with GitLab's message |

GitLab answers 404 for a private project the sign-in cannot see, so a 404 on a merge request, a
commit's merge request list or a job trace is a clean miss only after the project read succeeded.
That read is remembered for `PROJECT_SEEN_TTL_MS` (5 minutes) per server and path, and calls for the
same server and path share one read. A defect in the connector's own code goes to
`reportUnclassifiedDefect` with `provider: 'gitlab'` and is thrown as transient, so it never unlinks
a PR the task has.

## Resolution

Every call names the project by its URL-encoded full path, so no project id is looked up. Calls run
through a queue of `GITLAB_CONCURRENCY` (3).

- **State.** `opened` is `open`, or `draft` when `draft` is set. `merged` is `merged`. `closed` and
  `locked` are `closed`.
- **By branch.** `merge_requests?source_branch=&state=all&per_page=100`, drop candidates from forks
  (`source_project_id` differs from `target_project_id`), then the shared `disambiguatePRCandidates`.
  The chosen merge request is then read whole, in the same queue slot, for its `head_pipeline`, which
  the list does not carry.
- **By number.** One `GET merge_requests/:iid`.
- **By commit.** `repository/commits/:sha/merge_requests`. GitLab lists every merge request whose
  commits include the sha, so `verifiesCommitOwnership` is earned here:
  - a candidate whose `merge_commit_sha` or `squash_commit_sha` is the commit is dropped, since the
    task's tip is then the merge's product, not its work;
  - a merged candidate whose `sha` is the commit (a fast-forward merge) is kept only when its
    `source_branch` is the task's branch hint, and carries no readiness;
  - the shared `dropCandidatesSharingBaseHistory` drops a sibling that only shares base history;
  - then `disambiguatePRCandidates`.
- **By URL.** The merge request the URL names, read in the project and on the server in the URL, with
  that server's saved sign-in. The linker uses it for a merge request in
  [another repository](pr-linking.md#a-pull-request-in-another-repository).
- **The head.** `head.sha` is the merge request's `sha` and the branch its `source_branch`. When
  `source_project_id` differs from `target_project_id` it is a fork's, and one
  `GET projects/:source_project_id` names the fork by `path_with_namespace`, kept per project id so a
  refresh does not ask again. A source project that answers 404 or 403, or names no path, gives the head the
  repository `UNNAMED_FORK_REPOSITORY`, never null, so the fork is not read as the project's own
  branch and offered for publishing. `maintainerCanPush` is true when `allow_collaboration` is set or the
  project's `permissions` give the viewer Developer or above (project or group access), false when
  collaboration is off and the viewer has less, and null otherwise. `headRepositoryUrl` swaps
  origin's whole project path, subgroups included. Known gap: an https remote to a server under a
  path prefix loses the prefix, so its URL for the fork is wrong.

## Merge readiness

`foldGitLabMergeReadiness` reads `detailed_merge_status`, `has_conflicts` and
`head_pipeline.status`, first match wins:

1. `has_conflicts` or `conflict`: `conflicting`.
2. A `failed` or `canceled` pipeline: `failing`, unless the merge request is a draft, which is
   `blocked`, or not open, which is `unknown`.
3. While GitLab waits on CI (`ci_still_running`, `ci_must_pass`) or on a person, a running
   pipeline is `running` and a pending or created one is `queued`. No pipeline yet under a CI
   status is `queued` too.
4. `mergeable`: `ready`. On a project that does not require pipelines to succeed, GitLab says
   `mergeable` while the pipeline still runs, so the chip reads `ready` until a job fails. GitHub
   does the same for a non-required check (`UNSTABLE`).
5. The approval, discussion, draft, rebase, blocked, policy and lock statuses: `blocked`.
6. Anything else, including `checking` and `unchecked`: `unknown`.

A payload with neither `detailed_merge_status` nor `head_pipeline` gives no verdict. That is the
commit tier's list. `bypassCountsAsReady` does not apply.

## Checks and logs

`listChecks` takes the merge request's `head_pipeline.id` and pages its `jobs` and `bridges`:

| Job status | Check status |
| --- | --- |
| `success` | passed |
| `failed` | failed, or skipped when `allow_failure` is set |
| `canceled` | failed |
| `skipped`, `manual` | skipped |
| anything else | pending |

A check's group is its stage. Jobs have logs and bridges do not. `checksPageUrl` is the merge
request's `/pipelines` page. `fetchCheckLog` reads `jobs/:id/trace` and cuts it with `tailRawLog`. A
check id that is not a positive integer returns null with no request.
`stripGitLabLogLine` drops the prefix a timestamping runner (every gitlab.com runner) puts on each
line, `<timestamp> <stream><O|E><space|+>`. It then drops a trailing `\r`, so a CRLF line keeps its
text, drops the `section_start:` and `section_end:` markers, and keeps only the text after the last
`\r`, so a progress line shows its final value.

## Creating a merge request

`createPullRequest` posts to `merge_requests` through `GitLabClient.send`, which never retries,
because a create that timed out may have happened. A draft gets a `Draft: ` title prefix. A 400,
409 or 422 becomes `PRCreateError` with GitLab's message for the agent, and a 409's list of messages
is joined whole. A 403 is `PRResolverUnavailableError`, one line: GitLab's `error_description` plus
"Reconnect GitLab in Backlog > Import Tasks.", because `git-actions.ts` keeps only the first line of
the message.

`createBlockedReason` decides the Create button before any click: `sign-in-missing` with no saved
sign-in for the remote's server or one GitLab last refused (below), `sign-in-read-only` when `isReadOnlyGitLabCredential`, and null
otherwise, including when the remote is not GitLab's or the scopes are still unknown. With unknown
scopes it starts the scope read in the background, and the next git state read picks up the answer.
The button stays on screen, off, with the reason in its tooltip
([Git actions](../../architecture/worktrees/git-actions.md#actions)).

`signInMissingFor` gives a PR pill's tip its "Connect GitLab in Backlog > Import Tasks" line for a
merge request on a server with no saved sign-in. A token GitLab has since revoked is still saved,
so the connector also remembers, in memory, each sign-in GitLab last answered 401 for, keyed by its
site and `savedAt`. Both `signInMissingFor` and `createBlockedReason` treat that sign-in as missing.
A new save writes a new `savedAt`, which clears the mark. A later answer to the same sign-in clears
it too, unless that answer is a 408, a 429 or a 5xx, which say nothing about the sign-in. So the
pill, the Create button and the Changes panel agree.

## Detection

`extract` matches `https://<host>/<path>/-/merge_requests/<iid>` over any depth of groups and takes
the last one in a 4096-byte tail. `matchesCommand` matches `glab mr create|view|merge|update` and a
shell call that posts to `/api/v4/projects/.../merge_requests`, so an agent that opens a merge
request through either way is picked up. `commitWebUrl` is `<origin>/<path>/-/commit/<sha>`.
