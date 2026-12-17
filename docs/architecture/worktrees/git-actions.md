---
type: Reference
title: Git actions
description: The state behind the Changes button's badge and the Changes panel's line (what counts as not pushed, where a push goes, a fork PR's push and pull), the Done move's unpushed-commit count, Commit, Push, Pull from pull request and Create pull request run by Kangentic, whole-file stage, unstage and discard, which failures go to the agent and which to a toast, and how the Automation agent drafts a message.
tags: [git, worktrees, commit, push, pull-requests]
sources:
  - resource: src/shared/git/git-work-state.ts
  - resource: src/main/git/work-state.ts
  - resource: src/main/git/branch-adds-nothing.ts
  - resource: src/main/git/local-only-commits.ts
  - resource: src/main/git-actions/
  - resource: src/main/ipc/handlers/git-actions.ts
  - resource: src/main/shared/temp-text-file.ts
  - resource: src/renderer/hooks/useGitWorkState.ts
  - resource: src/renderer/components/IconBadge.tsx
  - resource: src/renderer/components/dialogs/git/
  - resource: src/renderer/components/dialogs/task-detail/changes/ChangesNextStep.tsx
---
# Git actions

A task window and a Command Terminal show what their checkout needs next, and can do it: commit,
push, create a pull request. Kangentic runs git itself. An agent is involved only to draft a message
and to fix a step that failed.

## Work state

`readGitWorkDetail` (`src/main/git/work-state.ts`) reads one checkout: `git status --porcelain=v2
--branch`, two counts and the remotes. It never fetches. `src/shared/git/git-work-state.ts` turns the
state into decisions, so the badge, the tooltip, the line and the menus cannot disagree:
`gitWorkBadge` (a PR problem, then uncommitted files, then commits not pushed, then a green check
for an open PR whose checks passed and that is ready to merge), `gitNextStep` (commit, pull the
pull request's newer commits, publish, push, create a pull request, or nothing) and
`availableGitActions`. The badge shows one fact at a time, and the button's tooltip lists them all:
"Pull request ready" is its row for the green check. A PR whose checks are still running gets no
badge.

**The status listing is read whole.** `runGitWithTimeout` keeps 1,000,000 characters of a child's
output unless the caller raises `maxOutputChars`, and a listing cut there parses as a shorter one.
The status read raises it, so the uncommitted count matches the files the Changes panel lists: a
folder of 150,000 untracked files once counted as 32,367. That cap is this computer's. A project on
an SSH host reads the listing through the host, which sends it whole and rejects a run that printed
more than 64 MiB (`MAX_OUTPUT_BYTES` in `src/main/remote/host-git.ts`), so a cut listing is never
parsed there either.

**Not pushed is commits on no remote-tracking branch** (`rev-list --count HEAD --not --remotes`), not
`@{upstream}..HEAD`. A task branch is cut from `origin/<base>` and tracks it, and an agent often
pushes it under another name (`git push origin HEAD:<branch>`), so the upstream count would never
clear after a push. A merged PR reads as pushed, since a squash or a rebase merge with a deleted
branch leaves its commits on no remote. With no remote, no commit yet, or a PR stored as merged,
nothing is counted.

**The linked PR's head counts as pushed.** A push to a contributor's fork goes by URL and moves no
remote-tracking ref, so `--remotes` alone counted that work as local and offered Publish branch to
origin (#1397). The count adds each of the task's two head shas the checkout holds as a further
`--not`: `pr_head_sha`, the head the host last reported, and `pr_head_local_sha`, the last head
that was in this checkout. The second keeps work made on an older head counted as pushed after the
contributor pushes again. Each sha is checked with `rev-parse --verify --quiet <sha>^{commit}`
first, so a host's short sha (Bitbucket Cloud sends 12 characters) resolves to the full one and a
sha the checkout lacks is left out rather than failing the count.

**A branch that adds nothing to its base has nothing to push.** A squash-merged branch keeps its
commits on no remote, and a merge of the base back into it adds more, so the count never clears.
When a checkout that is not on its base branch has commits not pushed or ahead of the base, `branchAddsNothing`
(`src/main/git/branch-adds-nothing.ts`) asks whether its content is already in the base, without a
fetch: HEAD's tree equals the base's tree or the fork point's tree (the base merged back in), or
`git merge-tree --write-tree <base> HEAD` gives the base's own tree (a squash merge with nothing
merged back). A conflict, a missing base or a git older than 2.38 answers no, so a doubtful branch
keeps its actions. The full check is four git calls, about 330 ms on Windows for a diverged branch
in this repository, so the answer is kept per pair of base and tip commits, and a repeat read costs
the one `rev-parse` that names them. The tip is HEAD, except when a Done move judges a branch whose
worktree is gone (below). A conflict or an old git is kept as "adds something" too. The
answer is `addsNothingToBase`. The counts stay as git reports them, and
`pushableCommitCount` reads 0 for such a branch, so the not-pushed badge, its tooltip row, the
line, Push, Publish branch and Create pull request all go away together. Uncommitted files still
show and still offer Commit, and a commit with real content brings the rest back. The panel header
reads the same check through `git:branchSummary` (`addsNothing`) and draws the behind count alone.

**A Done move asks the same check before it warns of unpushed commits.** With auto-cleanup on, the
move counts commits that exist only on the local branch (`countLocalOnlyCommits` in
`src/main/git/local-only-commits.ts`). With the worktree gone it counts the task branch's own ref
(`refs/heads/<name>`) against the task's base, not the HEAD of the project folder. It keeps the branch either way. A commit on a remote, or one `git cherry` finds in the base
by patch-id, does not count. That still leaves a squash merge, since its patch-id matches none of
the branch's commits. A PR the task already stores as merged clears them with no further git call and no network. Otherwise
`branchAddsNothing` runs next, and a branch that adds nothing reads 0 with no network and no linked
PR. Its base is the one the worktree recorded at creation (`kangentic.baseBranch`, else `main`), not
`taskGitBase`. A checkout on that base branch skips the check, since with no `origin/<base>` it
would compare HEAD with itself. A review card, a PR opened outside Kangentic and a contributor's
branch fetched locally all complete with no warning. A fresh lookup of the linked PR is the last
fallback, for a squash the base has since rewritten. The check is all or nothing: a branch with
one commit past its squash still counts every commit `git cherry` left. The move passes the task's
two PR head shas too (`prHeadShas` on `git:checkPendingChanges`), and the count excludes them as the
work state does, so a fork PR's pushed work is not called unpushed.

**The base** is `taskGitBase`: the base the user chose, else the branch the worktree was cut from
(`resolved_base_branch`), else the project's default. Main and every surface that shows the state
ask it.

**A push goes to** the branch's upstream when that is neither the base nor the branch the worktree
was cut from, else the remote branch of `pushed_branch`, else the remote branch of its own name.
Those two candidates skip a name that is the base or the cut-from branch. A checkout on its base
branch is the exception to both: it pushes to its upstream even when that is the base, and its
candidates may name the base. With none of them, the push is the first and the action reads
Publish branch.

**A fork PR's branch goes to the fork, never to origin.** When the linked PR is open or a draft
and its head is in another repository (`pr_head_repository`), the push target is the PR's head
branch in that repository, under the name it has there. A remote that already names the fork (the
fork owner's own clone) keeps the remote path. Otherwise `pullRequestHeadLocation`
(`src/main/pr/pr-registry.ts`) asks the connector that owns origin to build the fork's URL in
origin's own protocol and host (`headRepositoryUrl`), and the work state carries it as `pushUrl`
with the fork's path as `pushRepository`. Push's tooltip says where it goes ("To
contributor/repo, contrib"). Publish branch is never offered for such a branch, and neither is
Create pull request, since it already has one. With no way to reach the fork, nothing is offered.
A fork the host no longer names (a deleted one) is stored as `UNNAMED_FORK_REPOSITORY`, which no
URL reaches, so a first link to it offers nothing either.
When the author turned off edits by maintainers and the viewer cannot push there
(`pr_maintainer_can_push` false), Push stays on screen, disabled, and its tooltip says who does not
allow it. That covers a push to the fork's URL; one through a remote the checkout has for the fork
is never disabled ahead of time. A host that does not say (Bitbucket, Azure DevOps, and GitHub when the viewer's permission
on the fork is unknown) offers Push, and a refusal is a failed push like any other.

**The PR has newer commits** (`pullRequestAhead`) when it comes from a fork Kangentic can reach and
its head sha is not in the checkout: the contributor pushed since. The line reads "Pull request has newer commits" with a Pull button, and
the window menu has Pull from pull request under Pull from main.

`useGitWorkState` shares one read per folder between every window that shows it, with at least 3
seconds between reads. It reads again when the diff watcher fires for that folder, when the agent's
turn ends, when the window gains focus, and at once after its own actions, whose read drops the
answer of one already running. A window that is hidden,
minimized or retained subscribes to nothing. A project on a host arms no watch, since a host's is a
2 second poll.

## Actions

The five channels (`git:commit`, `git:push`, `git:pullPullRequest`, `git:createPullRequest`,
`git:draftText`) take a
`GitActionTarget`: a task id or a Command Terminal's slot. Main resolves the folder, so the renderer
never sends a path. `assertTargetReady` refuses a task that is done or not started, a detached HEAD, a
worktree on another branch than its task's, and a folder where any agent is mid-turn, by
`isTurnSettled` with held work accepted.

- **Commit** takes what is staged, or every change when nothing is. Hooks always run. When Kangentic
  staged everything and the commit failed, it unstages it again, so the next Commit takes what the
  agent fixes rather than the versions the hook refused. It uses `restore --staged`, which keeps a
  merge in progress, and `rm --cached` only before the first commit. Commit is refused while files have conflicts, because `git add -A` would mark
  them resolved.
- **Push** names both sides (`HEAD:refs/heads/<branch>`), so `push.default` cannot change where it
  lands. It never forces. `-u` is passed only on the first push, which moves the branch's upstream from
  `origin/<base>` to its own. A push to a fork by URL passes no `-u` and adds no remote, so the
  checkout's remotes and upstream are left as they were. After a push to a fork lands, by URL or
  through a remote that names it, the task records HEAD as `pr_head_local_sha` under its task lock
  and refreshes the PR link, which reads the new head. That push never records `pushed_branch`. A
  push to the project's own remote records the branch as `pushed_branch`, unless it is the task's
  own branch, its base or the branch it was cut from, or the task is in To Do.
- **Pull from pull request** fetches the fork's branch from the remote that names the fork, else by
  URL (`fetch --no-tags`), and merges the
  head sha the host reported with `--ff-only`, never `FETCH_HEAD`, so a second fetch cannot change
  what lands. It then records that sha as `pr_head_local_sha`. It runs under the task lock and the
  project's git lock, and refuses with nothing new to pull, with uncommitted changes, and while any
  agent runs in the folder, idle or not, since a fast-forward rewrites the files under it. That last
  check runs again right before the merge. The button and menu item are off while the task's agent
  runs ("Available when the agent stops"). A fetch that fails is a toast. A branch that moved on
  both sides cannot fast-forward, and git's refusal goes to the agent as a failed pull.
- **Create pull request** pushes when needed, links an open pull request of the branch rather than
  making a second, and otherwise calls the [PR connector](../../integrations/pull-requests/connector-model.md).
  After a failed create it looks once more, since a create that timed out may have landed. A branch
  that pushes to another remote than the primary one is offered none, because that is where the
  connector creates it. A project on an SSH host is offered none either: the create is not built
  for a host yet, and the action refuses it there. Linking a PR, its checks and its logs do run for
  a host ([SSH remote](../../platforms/ssh-remote.md)).
- **A host that would refuse the create keeps it on screen, off.** `createPullRequestBlocked` on the
  work state is the owning connector's `createBlockedReason`: no sign-in for the server, one the
  host last answered 401 for, or a read-only one (a sign-in GitLab granted without `api`, such as
  `read_api`). GitLab and Bitbucket implement it. The Changes panel's next step and the Create pull
  request menu item stay visible but disabled, and their tooltip names the fix: "Connect Bitbucket in
  Backlog > Import Tasks", or "GitLab sign-in is read-only" over "Reconnect it in Backlog > Import Tasks". Main refuses
  the create with the same English text if one is sent anyway. A sign-in whose scopes are unknown is
  not blocked, and a 403 at create shows GitLab's text plus where to reconnect in the failure toast.

## Staging

`git:stageFiles`, `git:fileSnapshot` and `git:discardFile` (`src/main/git-actions/stage-files.ts`)
take the same target, and back the Changes panel's Staged Changes and Changes groups. They skip
`assertTargetReady`'s mid-turn refusal: staging moves only the index, so it works while the agent
runs. `assertTargetUsable` keeps the rest of that check (a missing folder, a detached HEAD, another
branch), and a commit or push running in the folder refuses them.

- **Stage** is `add -A` and **unstage** is `restore --staged`, or `rm -r --cached` before the first
  commit. Named paths go through `--literal-pathspecs`, so `app/[id]/page.tsx` is that file and not a
  glob, and a path outside the checkout is refused before git runs. All is `:/`.
- **Discard** is checked twice. The confirm takes the file's `hash-object` id when it opens, and the
  discard reads it again and refuses when it differs, so an edit the agent made while the user read
  the confirm is never thrown away. A tracked file is `restore --worktree`, which puts back its
  staged version. An untracked file is `clean -f` on that one path.

One change per folder runs at a time, in click order. Each run gets 30 seconds, and git's first
line of output is the refusal the toast shows.

No task lock and no project git lock is held across a step: a hook can run for minutes, and both
would hold every move and worktree meanwhile. `withDirectoryAction` allows one action per folder, and
git's own index lock covers the rest. The task row is written under its task lock, after.

A run gets 10 minutes and `GIT_TERMINAL_PROMPT=0`, since stdin is closed. A credential helper's own
sign-in dialog can still appear, because the run follows a click. `LANGUAGE=en` keeps git's own
messages in the words the classifier reads, and leaves a hook the user's locale and encoding.

A dialog stays open on the checkout it was opened on. A push that changes what is read, or a window
that is parked under it, does not close it or lose what the user wrote.

## Failures

`classifyGitRun` (`src/main/git-actions/failure.ts`) decides who a failure is for.

| For | What | Where it goes |
|-----|------|---------------|
| The agent | A hook that refused, a rejected push, a pull from a pull request that cannot fast-forward, a pull request the platform refused | A message to the task's running agent, a held message for its next one, or the Command Terminal's own agent |
| The user | No network, not signed in, a timeout, no name or email set, another git process holding the index, no remote, a missing `gh` or `az`, a GitLab sign-in that cannot create, nothing to commit | An error toast. The dialog stays open with what was written |

A commit that failed is the agent's unless git could not run, since a commit never reaches the
network and a hook's output can say anything. The message to the agent names the step, carries the
user's commit message or the pull request's title and body (a title cut at 1,000 characters, the rest at 12,000), and ends
with the tail of git's output, cut to what a held message may be. It asks the agent to fix the cause and finish the step with the
same words, never skipping hooks and never force pushing. A paste that did not reach the agent goes
on hold.

## Drafts

`draftGitText` writes a commit message or a pull request description on the
[Automation agent](../automations/automation-agent.md), through the same headless answer path as a
Condition. The agent runs with no tools in the shared answer home, so the diff travels in the
prompt, which is at most 40,000 characters, with the task's title and description, ten recent commit
subjects for style, and the start of up to ten new files. Only a regular file is quoted: a link can
point outside the checkout. A draft is kept per folder and prompt, so
reopening a dialog spends nothing. The sparkle asks again. Each call is recorded as the `git_draft`
background job. With no Automation agent the sparkle is not drawn, and a commit message starts as
the task's title.
