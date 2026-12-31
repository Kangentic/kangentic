---
name: refresh-demo
description: Publish a web demo change (a scene, its sample data, its posters) between app releases, or roll the demo back. Shoots and gates it first, shows the owner every still that changed, and publishes only after their yes. Runs in the refresh card that /demo-workflow makes. NOT for an app release (use /release).
allowed-tools: Read, Glob, Grep, Edit, Write, Bash(git:*), Bash(gh:*), Bash(npm:*), Bash(npx:*), Bash(node:*), PowerShell, Skill, mcp__kangentic__kangentic_find_task, mcp__kangentic__kangentic_artifact_save, mcp__kangentic__kangentic_browser_open_pane, mcp__kangentic__kangentic_browser_navigate, mcp__kangentic__kangentic_browser_screenshot, mcp__kangentic__kangentic_browser_list_panes, mcp__kangentic__kangentic_browser_close_pane, TaskStop
argument-hint: "#N ... | <commit> ... | rollback [rN]"
---

# Refresh the web demo

Ships demo changes that are already on `main` to https://kangentic.github.io/kangentic/, with new posters and README images, under the app version that is already released.

**Arguments:** $ARGUMENTS

- `#N`: a board card whose commits to ship. Any number.
- `<commit>`: a commit on `main` to ship, for a change with no card. Any number.
- `rollback` or `rollback rN`: put an earlier demo of this version back. Go to "Rollback" and skip the numbered steps.

`demo/README.md`, "Shipping a demo change between releases", has the names and the reasons.

## How this runs

- It commits, pushes and publishes, so it runs in the main conversation, in the card's own worktree and on the card's own branch. Never fork it.
- `<version>` is the newest release and `N` is the next revision. `node scripts/demo-refresh.mjs next` prints both, what is live, and where a rollback would go. Run `git fetch origin --prune --tags` before it.
- **Demo branches are never checked out here.** `demo/<version>` is cut from a release tag, so its tree may not have this skill, `scripts/demo-refresh.mjs` or `demo:compare`. Cherry-picks happen in a throwaway checkout, "The scratch checkout" below. Everything else runs from this worktree with refs as arguments.
- Never push with `--force`, and never move `demo/<version>` anywhere but forward.
- A run on GitHub takes about 40 minutes. Wait on it as "Waiting on a run" says. Never end a turn to wait.

### The scratch checkout

```
git worktree add --detach .kangentic/demo-refresh <start>
git -C .kangentic/demo-refresh cherry-pick -x <commit> ...
git -C .kangentic/demo-refresh push origin HEAD:refs/heads/<branch>
git worktree remove .kangentic/demo-refresh
```

`-x` is not optional. It writes the line that says which commit on `main` each one came from, and the publish refuses a commit without it. A conflict in a file the demo does not build from (`docs/`, `.claude/`) takes the branch's own copy: `git -C .kangentic/demo-refresh checkout HEAD -- <file>`, or `git -C .kangentic/demo-refresh rm <file>` when the branch has no such file. The audit row a review commit adds conflicts this way. Resolve any other in that folder, `git add` the files, and run `git -C .kangentic/demo-refresh -c core.editor=true cherry-pick --continue`, which keeps the line. When the resolution is a guess about what a scene should show, stop on `Needs owner:`. Remove the checkout before the next step, whichever way it went. After a pick you gave up on, run `git -C .kangentic/demo-refresh cherry-pick --abort` first, since git refuses to remove a checkout with changes in it.

### Waiting on a run

Dispatch it:

```
gh workflow run deploy-demo.yml --repo Kangentic/kangentic --ref main -f ref=<ref> -f publish=<true|false>
```

It prints the new run's URL, and `<runId>` is the number at its end. When it prints none, ask for the list and take the run whose `createdAt` is after your dispatch, asking again until there is one:

```
gh run list --repo Kangentic/kangentic --workflow deploy-demo.yml --limit 5 --json databaseId,displayTitle,status,createdAt
```

Never take a run by its title alone. Every preview of one candidate has the same title, and right after a dispatch the newest one listed can be the round before, already green. The owner would then be shown the old pictures.

Then repeat this PowerShell call, timeout 600000, until it prints `run: completed`:

```powershell
$deadline = (Get-Date).AddMinutes(9); do { $view = gh run view <runId> --repo Kangentic/kangentic --json status,conclusion,jobs | ConvertFrom-Json; if ($view.status -eq 'completed') { break }; Start-Sleep -Seconds 30 } while ((Get-Date) -lt $deadline); "run: $($view.status) $($view.conclusion)"; $view.jobs | ForEach-Object { "$($_.name): $($_.status) $($_.conclusion)" }
```

A preview passed when the `assemble` job succeeded; its `deploy` is skipped on purpose. A publish went live when the `deploy` job succeeded.

When a job failed, read its log before anything else (`gh run view <runId> --repo Kangentic/kangentic --job <jobId> --log-failed`):

- **No runner took it, or a service outside the repo dropped the connection.** The job has no steps, or its error names the service. `gh run rerun <runId> --repo Kangentic/kangentic --failed`, and wait on the same id.
- **`dispatch-ref` refused the ref.** Its `::error::` line says why and what to do. Do that, or stop on `Needs owner:`.
- **A gate leg found a frame that differs from its poster or a scene that never reported ready, or a smoke test failed.** That is a real fault in what would ship, even when the retry passed. `gh run download <runId> --repo Kangentic/kangentic -n poster-gate-<os>-<shard> -D <new folder>` gets the frames. Fix it as step 6 says. When it is a known kind of difference, the entry in `GATE_KNOWN_DIFFERENCES` is the fix (`demo/README.md`, "The poster gate").

## 1. Find the commits

For each `#N`, read the card with `kangentic_find_task`. It must be in Done with its work on `main`. If it is not, stop on `Needs owner:`.

- **With a PR:** `gh pr view <number> --repo Kangentic/kangentic --json mergeCommit,commits`. PRs here are rebase merges, so its commits on `main` end at `mergeCommit` under new hashes. List `git log -<count> --reverse --format="%H %s" <mergeCommit>` and take only the ones whose subjects are the PR's. The merge drops an empty commit, so the count can reach back into someone else's change.
- **With no PR:** list `git log --reverse --format="%H %s" v<version>..origin/main -- demo tests/captures tests/demo tests/ui/mock-electron-api.js scripts/build-demo.js "scripts/lib/demo-*"` and match by subject. Name any match you are not sure of in step 5's question.

Then keep only the commits that change the demo. Read each one's files with `git show --stat --format="%h %s" <commit>` and drop:

- one with no files. A cherry-pick stops on it;
- one that touches only docs, `.claude/`, workflows or the deploy scripts (`scripts/lib/demo-refresh.mjs`), such as `/code-review`'s audit row.

Name the dropped ones in the summary. Leave out a commit that is already on `origin/demo/<version>`: its `cherry picked from commit` line is in `git log v<version>..origin/demo/<version>`. Before the first refresh there is no such branch, so there is nothing to leave out. Keep the rest in the order they have on `main`. This is the list every later step cherry-picks. If nothing is left, stop on `Needs owner:` and say these changes are already live.

## 2. Make the candidate

In the scratch checkout, start from `origin/demo/<version>`, or from `v<version>` when that branch does not exist, cherry-pick the commits, and push to `demo-candidate/<version>`. If an earlier run left that branch behind, delete it first (`git push origin --delete demo-candidate/<version>`).

Then `git fetch origin` and `node scripts/demo-refresh.mjs paths v<version> origin/demo-candidate/<version>`. It lists every file that would differ from the released app and marks the ones that are not the demo's own with `OTHER`. Those go in step 5's question, each with what it does and whether you recommend shipping it. A change under `src/` shows visitors an app nobody has installed yet, so recommend against it unless it changes nothing they can see.

## 3. Shoot and gate it

Dispatch with `ref=demo-candidate/<version>` and `publish=false`, and wait. This runs before the owner is asked, so a yes is never followed by a red gate they did not know about.

## 4. Compare it with what is live

```
gh run download <runId> --repo Kangentic/kangentic -n demo-poster-zip -D .kangentic/demo-compare/<runId>
node demo/compare-posters.mjs --candidate .kangentic/demo-compare/<runId>/demo-posters-<version>.zip --out .kangentic/demo-compare/page --first <scene,scene>
```

`--first` takes the scenes the change is about. It is run with `node` because PowerShell can drop the bare `--` that `npm run` needs. Both sets were shot on Linux, so every still it lists differs from the live one, scenes nobody meant to change included. Look at the images of each one yourself. When only a clock or a counter moved, say so in the question. The last group, scenes every shoot draws a little differently, is worth a glance and no more. A named scene it reports as no different means the change did not take: find out why before asking anyone.

## 5. Ask

Save the page with `kangentic_artifact_save` (`path` is the absolute path of `.kangentic/demo-compare/page`, name `Demo <version> r<N>`; on a later round pass the `artifactId`). Then run `/preview-demo <scenes>` with the changed scenes, serving the preview run's own build. Stills cannot show a scene's motion. Then end the turn. Say, briefly:

- what changes, scene by scene, and that the page is in this card's Artifacts view;
- the address of each changed scene playing live, from `/preview-demo`;
- any scene that changed and was not expected to, with the cause;
- any `OTHER` file from step 2, with your recommendation;
- what the gate said.

The last line is one question that names everything a yes does:

`Needs owner: publish these scenes as demo <version> r<N>? A yes lands <n fix commits | nothing new> on main, replaces the live demo, its posters and the README images, and starts the kangentic.com sync.`

A yes covers all of that, and only what the page shows. Anything that changes a still afterwards needs a new page and a new yes.

## 6. When a scene is wrong

Fix it on this card's branch, never on the demo branch. Check it here first: `npm run build:demo`, then shoot only that scene with `CAPTURE_SCENES` (`demo/README.md`, "The poster set"), look at it, and run the scoped tests for the files you changed. Commit it with `/commit`.

Add the commit to the candidate in the scratch checkout, starting from `origin/demo-candidate/<version>`, so the push stays a fast-forward. To drop a commit instead, delete the candidate and build it again from step 2. Then repeat from step 3.

## 7. After the yes

Stop the preview first, as `/preview-demo` says, unless the owner is still looking at it.

1. **Land the fixes**, if step 6 made any. `node scripts/demo-refresh.mjs paths origin/main HEAD` must list no `OTHER` file the owner did not approve. Run the scoped tests, then `/merge-back`. If it stops short, stop on `Needs owner:`. Find the landed commits in `git log origin/main`: the rebase gave them new hashes.
2. **Build the real branch.** `git fetch origin`. In the scratch checkout, start from `origin/demo/<version>`, or `v<version>` for the first refresh, and cherry-pick the same changes in the same order, each from its commit on `main`.
3. **Check it is what the owner approved**, before the push: `git -C .kangentic/demo-refresh diff --stat origin/demo-candidate/<version>` must print nothing. If it prints anything, stop on `Needs owner:` and say what differs.
4. **Push** to `demo/<version>`. A rejected push means someone else moved it: stop on `Needs owner:`.

## 8. Publish and check

1. Dispatch with `ref=demo/<version>` and `publish=true`, and wait.
2. `node scripts/demo-refresh.mjs live <version>-r<N>`, with a 600000 timeout. GitHub's cache can serve the old demo for 10 minutes, so run it a second time before calling it a failure.
3. Tag the commit that was built, the tip of `origin/demo/<version>`: `git tag -a demo-v<version>-r<N> <sha> -m "Web demo <version> r<N>"`, then `git push origin demo-v<version>-r<N>`. The next refresh and any rollback refuse to run until a live revision has its tag, so never skip it.
4. `git push origin --delete demo-candidate/<version>`.

Then check that this worktree is on its own branch with a clean tree, and go to "The last line".

If the publish failed, the previous demo is still live and nothing is half done. Say so, and stop on `Needs owner:` unless "Waiting on a run" gives the fix.

## Rollback

The command is the owner's yes, so ask nothing.

1. `git fetch origin --prune --tags`, then `node scripts/demo-refresh.mjs next`. The target is `rN` when one was given, or the line `rollback goes to:`. With neither, stop on `Needs owner:`.
2. Dispatch `ref=refs/tags/demo-v<version>-r<N>`, `publish=true` and `-f rollback=true`, and wait. The gate is skipped: that demo passed it before it was tagged.
3. `node scripts/demo-refresh.mjs live <version>-r<N>`, with a 600000 timeout, a second time before calling it a failure. No new tag: the old one names it.
4. Say in the summary that the change that was rolled back is still on `main` and on `demo/<version>`. It has to be fixed or reverted on `main` before the next refresh or release, or it ships again.

## The last line

End with a short summary: the revision, what changed, the run, the tag, and anything left over. Then, only once `live` has passed and the tag is pushed (or the rollback checked), exactly:

`Findings: applied`

That line moves the card to Done and starts the kangentic.com card. Every stop before it ends on a line that starts `Needs owner:`.
