---
type: Reference
title: Bitbucket connector
description: How the Bitbucket pull request connector reuses Import's sign-in over REST on Bitbucket Cloud and Data Center, owns bitbucket.org and connected Data Center remotes, resolves by branch, number, commit and URL with client-side ownership checks, folds mergeability checks or the merge test with build statuses into readiness, reads Pipelines step logs, creates pull requests, and turns a missing or refused sign-in into the Backlog > Import Tasks fix.
tags: [bitbucket, pull-requests, rest, data-center]
sources:
  - resource: src/main/pr/adapters/bitbucket/bitbucket-connector.ts
  - resource: src/main/pr/adapters/bitbucket/bitbucket-remote.ts
  - resource: src/main/boards/adapters/bitbucket/client.ts
  - resource: src/main/boards/adapters/bitbucket/credential-store.ts
  - resource: src/main/boards/adapters/bitbucket/fresh-credential.ts
---
# Bitbucket connector

`src/main/pr/adapters/bitbucket/bitbucket-connector.ts`

`bitbucketPRConnector` links tasks to pull requests on Bitbucket Cloud (bitbucket.org) and on
Bitbucket Data Center. It talks REST through the board's `BitbucketClient`
(`boards/adapters/bitbucket/client.ts`) with the sign-in the user made in Backlog > Import Tasks.
Bitbucket has no official CLI, so there is nothing else to run. One connection per server serves
the pull request import and the links alike, and the board view has no connect control of its own.

Cloud and Data Center are two APIs with one name. The client knows which one it holds
(`client.flavor`), each read asks for that one's fields, and both fold into one internal
`PullRequestView` before anything generic sees them.

## Sign-in

A Cloud connection is an Atlassian API token sent with the account's email (`api-token`), or a
browser sign-in (`oauth`) through kangentic.com's callback and refresh routes, which hold the
OAuth client's secret. A Data Center connection is an HTTP access token (`http-token`). `freshBitbucketCredential` renews a browser sign-in's access
token before it lapses. An API token or HTTP access token never renews.

The credentials are cached in memory (`cachedBitbucketCredentials`), and a save clears the cache,
so the work-state read never decrypts the credential file on its own.

## Ownership

`bitbucket-remote.ts` parses https, `ssh://` and scp-style remotes:

- **Cloud.** `bitbucket.org/<workspace>/<repo>`, with `altssh.bitbucket.org` mapped to bitbucket.org.
- **Data Center over https.** `[/context]/scm/<project>/<repo>.git`. The scheme, port and context
  path make the web base.
- **Data Center over ssh.** `<project>/<repo>` on the ssh port, which says nothing about the web
  address, so the base comes from the saved sign-in for that host, else `https://<host>`.

A project key is upper case, and a personal repository's is `~<user>` in lower case. A remote is
Bitbucket's when its host is bitbucket.org, when its host name contains `bitbucket`, or when its host
is a server with a saved sign-in (`connectedBitbucketSites`). A Data Center server whose name does not
say Bitbucket is unowned until the user connects it. On a remote that is not Bitbucket's, every
resolver returns `null` instead of throwing.

## Errors

The connector maps each Bitbucket answer to one of the shared errors
([connector model](connector-model.md#error-types)):

| Bitbucket's answer | Error |
| --- | --- |
| No saved sign-in for the server, or a 401 | `PRSignInRequiredError`, "Connect `<host>` in Backlog > Import Tasks." |
| A 403, or a 404 on the repository itself | `PRResolverUnavailableError`, Bitbucket's own message plus "Reconnect Bitbucket in Backlog > Import Tasks." |
| A 408, 429 or 5xx after the client's backoff, a network error, a 2xx that is not JSON, Cloud's 202 while it indexes commits | `PRResolverTransientError` |
| Any other error status | `PRResolverUnavailableError` with the client's error line |

Bitbucket answers 404 for a private repository the sign-in cannot see, so a 404 on a pull request
is a clean miss only after the repository read succeeded. That read is remembered for
`REPOSITORY_SEEN_TTL_MS` (5 minutes) per server and repository. A defect in the connector's own
code goes to `reportUnclassifiedDefect` with `provider: 'bitbucket'` and is thrown as transient, so
it never unlinks a PR the task has.

## Resolution

Calls run through a queue of `BITBUCKET_CONCURRENCY` (3).

- **State.** `OPEN` is `open`, or `draft` when `draft` is set. `MERGED` is `merged`. `DECLINED` and
  `SUPERSEDED` are `closed`.
- **By branch.** Cloud: `pullrequests?q=source.branch.name="<branch>"` over every state, newest
  first. Data Center: `pull-requests?at=refs/heads/<branch>&direction=OUTGOING&state=ALL`. Both drop
  fork sources through the shared `disambiguatePRCandidates`, and the chosen pull request's verdict
  is read in the same queue slot.
- **By number.** One read of the pull request.
- **By URL.** For a task whose pull request is in another repository
  ([PR linking](pr-linking.md#a-pull-request-in-another-repository)).
  `parseBitbucketPullRequestUrl` reads Cloud's `/<workspace>/<repo>/pull-requests/<id>` and Data
  Center's `[/context]/projects/<KEY>/repos/<repo>/pull-requests/<id>` or `/users/<slug>/repos/...`,
  and the sign-in is the one for the URL's server. A URL and a remote key one repository as
  `host/owner/repo`, lowercased, without the port or the context path, which an ssh remote does not
  name.
- **By commit.** Cloud: `commit/<sha>/pullrequests`. Data Center: `commits/<sha>/pull-requests`. Both
  list every pull request whose commits include the sha, so `verifiesCommitOwnership` is earned
  here: a candidate whose merge commit is the sha is dropped, a merged one whose head is the sha
  (a fast-forward) is kept only for the task on its branch, then the shared
  `dropCandidatesSharingBaseHistory` and `disambiguatePRCandidates`. Cloud cuts the hashes it embeds
  to 12 characters, so a prefix of 7 or more counts as the same commit.
- **The head.** `head.sha` and the branch are the pull request's source commit and branch (Cloud's
  sha is 12 characters, which git resolves). A fork's pull request names the fork: Cloud by the
  source repository's `full_name`, Data Center by the `fromRef` repository's project key and slug
  (`~user/repo` for a personal fork). One whose source repository the answer does not name (a deleted
  fork) has the repository `UNNAMED_FORK_REPOSITORY`, never null. Bitbucket does not say whether the viewer may push to a fork, so `maintainerCanPush` is
  always null. `headRepositoryUrl` swaps the last two path segments of origin's URL, which keeps
  Data Center's `/scm/` path and ssh port.

## Merge readiness

Cloud (`foldCloudMergeReadiness`) reads `mergeability/checks` and the pull request's `statuses`,
newest per key. A check stops the merge when it has not passed and does not say `blocking: false`.
A stopping check whose status is `UNKNOWN` is one Bitbucket could not evaluate (its published schema
says a Git evaluation that timed out "doesn't imply the pull request is conflict-free"), so it
decides nothing. First match wins:

1. A stopping `git_mergeability_check` Bitbucket evaluated: `conflicting`.
2. A `FAILED` or `STOPPED` build: `failing`, unless the pull request is a draft.
3. Checks Bitbucket could not compute (a 500): `unknown`.
4. Nothing stopping: `ready`, or `blocked` for a draft.
5. Only `UNKNOWN` checks stopping: `unknown`.
6. Something stopping while a build is `INPROGRESS`: `running`.
7. A stopping `merge_queue_check`, or a stopping branch restriction before any build reported:
   `queued`.
8. Anything else stopping (approvals, tasks, permission): `blocked`.

Data Center (`foldDataCenterMergeReadiness`) reads the merge test (`pull-requests/<id>/merge`) and
the source commit's build counts (`/rest/build-status/1.0/commits/stats/<sha>`): a conflict is
`conflicting`, a failed or cancelled build `failing` (not on a draft), no merge test (a 409) `unknown`, a merge
Bitbucket would take `ready` (`blocked` for a draft), a build in progress `running`, and anything
else `blocked`. The vetoes are never parsed, since their text is a merge check's own words.

## Checks and logs

Cloud's checks are the pull request's statuses, newest per key. A status whose link is a Pipelines
result in this repository (`/<workspace>/<repo>/pipelines/results/<n>`, or the older
`/addon/pipelines/home#!/results/<n>`) has a log. A fork's or another repository's pipeline does not,
since its build number names a different run. The log read is the last failed, errored or stopped
step's. Data Center's are the source commit's build statuses,
which have none, because the logs live on the CI server.

| State | Check status |
| --- | --- |
| `SUCCESSFUL` | passed |
| `FAILED`, `STOPPED`, `CANCELLED` | failed |
| anything else | pending |

`fetchCheckLog` (Cloud only) reads the pipeline by build number, takes the last failed step (else
the last step), and cuts its `/log` with `tailRawLog`.

## Creating a pull request

`createPullRequest` posts through `BitbucketClient.send`, which never retries. Cloud sends
`source`, `destination` and `draft`. Data Center sends `fromRef` and `toRef` as `refs/heads/...` on
the repository, and `draft`. A 400, 409 or 422 becomes `PRCreateError` with Bitbucket's message for
the agent.

`createBlockedReason` decides the Create button before any click: `sign-in-missing` with no saved
sign-in for the remote's server, or one Bitbucket last refused (below), and null otherwise.
Kangentic asks for write access to pull requests on every sign-in, so there is no read-only case.

## No sign-in

`signInMissingFor` gives a PR pill's tip its "Connect Bitbucket in Backlog > Import Tasks" line for
a pull request on a server with no saved sign-in. A token Bitbucket has since revoked is still
saved, so the connector also remembers, in memory, each sign-in Bitbucket last answered 401 for,
keyed by its site and `savedAt`. Both `signInMissingFor` and `createBlockedReason` treat that
sign-in as missing. A new save writes a new `savedAt`, which clears the mark. A later answer to the
same sign-in clears it too, unless that answer is a 408, a 429 or a 5xx, which say nothing about the
sign-in. So the pill, the Create button and the Changes panel agree. The renderer asks again for a
pill's link as its tip starts to open, since a refusal changes no task.

## Detection

`extract` matches `https://<host>[/context]/<path>/pull-requests/<id>`, Cloud's and Data Center's
paths alike, and takes the last one in a 4096-byte tail. `pull-requests/new` never matches.
`matchesCommand` matches a shell call to Cloud's `/2.0/repositories/.../pullrequests` or Data
Center's `/rest/api/<1.0 or latest>/<projects or users>/.../pull-requests`. `commitWebUrl` is the repository's web page
plus `/commits/<sha>`.
