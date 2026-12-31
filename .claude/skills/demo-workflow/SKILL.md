---
name: demo-workflow
description: From a Command Terminal, build and start the board workflow that ships a web demo change between app releases - the cards it waits for, a refresh card that shoots, shows and publishes the scenes, and a kangentic.com card that syncs the site. Use when the owner asks to refresh, fix or roll back the live demo or its posters without an app release.
allowed-tools: Read, Grep, Bash(git:*), Bash(gh:*), Bash(node:*), AskUserQuestion, mcp__kangentic__kangentic_find_task, mcp__kangentic__kangentic_list_workflows, mcp__kangentic__kangentic_save_workflow, mcp__kangentic__kangentic_get_workflow, mcp__kangentic__kangentic_start_workflow
argument-hint: "[#N ...] | rollback [rN]"
---

# Demo workflow

Ships a change to the web demo, its posters and the README images as soon as it is ready, under the app version already released. One board workflow covers this repo and kangentic.com. It is the demo's `/release-workflow`.

**Arguments:** $ARGUMENTS

"Workflow" here always means a board workflow (`docs/user-guide/workflows.md`).

## What it builds

A board workflow named `Demo <version> r<N>`, made in this project, holding:

- **The cards it waits for**, taken in where they are with `existingTask`.
- **The refresh card** on this board. Route: Executing only, in its own worktree. It runs `/refresh-demo`: it shoots and gates the change, shows the owner every still that differs, waits for their yes, publishes, and checks what is live. It ends on `Findings: applied`, which moves it to Done.
- **The site card** on kangentic.com. Route: Executing through Deploy. It runs that repo's `/sync-demo <version>-r<N>`.

Each card blocks the refresh card, and the refresh card blocks the site card, so the site never syncs to a demo that is not live. The owner's one yes, in the refresh card, covers both.

**Joining changes a card**, as `/release-workflow` says: the workflow drives it to Done, and an automations pause on it is lifted.

## Where this runs

A Command Terminal at the project root, on whatever branch is checked out. It reads git, GitHub and the board and writes nothing in the repository. Do not fork it: Step 3 may ask one question. The owner types it, or asks an agent to run it.

## Step 0 - Arguments

Split `$ARGUMENTS` on spaces. Either `#N` or `N`, any number of cards on this board, or `rollback` with an optional `rN`. Anything else stops with: `Usage: /demo-workflow [#N ...] | rollback [rN]`.

## Step 1 - One release or refresh at a time

Call `kangentic_list_workflows`. If an unfinished workflow (not started, running or paused) has a title that starts with `Release ` or `Demo `, stop and name it. A release replaces the live demo and moves the version a refresh is cut from.

## Step 2 - The name

1. `git fetch origin --prune --tags`
2. `node scripts/demo-refresh.mjs next`. It prints what is live, the newest release, the next revision, and where a rollback goes.
3. `gh api "repos/Kangentic/kangentic.com/git/trees/main?recursive=1" --jq '.tree[].path | select(test("sync-demo"))'` must print the command's file. When it prints nothing, stop: the site would keep looking for posters by app version, and every changed figure on it would jump.

Stop when the live version is not the newest release: the last release's own demo never went out, and repairing that comes first (`/release` Step 7, "When the demo did not ship"). Stop when the live revision has no tag, and name the tag it needs.

For a refresh, `<version>-r<N>` is the next revision. For a rollback it is the `rN` given, or the one the script names. With neither, stop: there is nothing earlier to go back to.

## Step 3 - The cards

Skip this step for a rollback.

**Cards named.** Read each with `kangentic_find_task`. An unfinished one joins the workflow. One already in Done cannot join, so only its number goes in the refresh card's brief. Stop on a number with no card. If an unfinished card shows `automations paused`, ask once whether to take it in, saying that joining lifts its pause.

**No cards named.** List what is on `main` and not in the released demo: `git log --format="%h %s" v<version>..origin/main -- demo tests/captures tests/demo tests/ui/mock-electron-api.js scripts/build-demo.js "scripts/lib/demo-*"`. Leave out a commit that touches only the deploy scripts (`scripts/lib/demo-refresh.mjs`), and a commit that `demo/<version>` already carries (its hash is on a `cherry picked from commit` line in `git log v<version>..origin/demo/<version>`, a branch that does not exist before the first refresh). With none left, say the live demo already has every demo change on `main`, and stop. Otherwise ask once, as a numbered list with your recommendation, which to ship. Recommend against one whose commit also changes `src/`: it may show an app nobody has installed yet. The answer's commits go in the brief as hashes.

## Step 4 - Save the plan

Call `kangentic_save_workflow` with no `workflow`:

- `title`: `Demo <version> r<N>`, or `Demo <version> back to r<N>` for a rollback.
- `brief`: `/demo-workflow ` followed by `$ARGUMENTS`
- `tasks`:
  - Each unfinished card: `{ key: "card-<N>", title: "<its title>", existingTask: "<N>" }`. Nothing else.
  - The refresh card: `{ key: "refresh", title: <the workflow's title>, description: <the refresh brief below>, routeStart: "Executing", routeLast: "Executing", useWorktree: true }`.
  - The site card: `{ key: "site", project: "kangentic.com", title: <the workflow's title>, description: <the site brief below>, routeStart: "Executing" }`. Leave `routeLast` out so the route runs through Deploy.
- `links`: `{ blocker: "card-<N>", blocked: "refresh" }` for each card, and `{ blocker: "refresh", blocked: "site" }`.

Fill the briefs from the sections below: paste the text without the `> ` quote markers, and replace `<command>`, `<title>`, `<revision check>` and `<version>-r<N>`. `<command>` is `/refresh-demo` followed by every card number, joined and finished alike, or by the commit hashes, or by `rollback r<N>`. `<revision check>` is one of these:

- For a refresh: "Before anything else, run `node scripts/demo-refresh.mjs next`. If its `next refresh:` line is not `<version> r<N>`, stop and ask, because the kangentic.com card behind this one was told `<version>-r<N>`."
- For a rollback: "Before anything else, check that the tag `demo-v<version>-r<N>` exists and that `node scripts/demo-refresh.mjs next` still names <version> as the newest release. If not, stop and ask. Its `next refresh:` line is a higher number, and that is right for a rollback."

## Step 5 - Check, then start

Call `kangentic_get_workflow` with the id the save returned, and use that id from then on. Check that each card reads `In <its column> (#N, taken in at Start)`, that the refresh card's route is Executing alone, that the site card is on `kangentic.com` with a route from Executing to Deploy, and that the links are the ones above. Fix anything that differs and save again with the `revision` it reported. Then call `kangentic_start_workflow`. Asking for this command is the request to start it.

If Start refuses because a card reached Done since the save, take it out of `tasks`, keep its number in the brief, save and start again.

## Step 6 - Report

Keep it short: the workflow's name and what will ship; the cards it waits for, each with its column; the two new cards by number; and that the refresh card will stop with a `Needs owner:` notice to show the changed scenes, old beside new and playing live, about an hour after it starts. Nothing is published before that answer. A rollback does not stop to ask.

## The refresh brief

The refresh card's description, filled in:

> Ship a web demo change without an app release. This card is the refresh card of the board workflow "<title>". It starts once every card the workflow waits for is in Done, so their work is on main.
>
> Run `<command>` in this worktree and carry it through its last step. <revision check>
>
> This card is in Executing, and Executing's turn-end rows read every turn end, even one that only waits on a background command. A turn that ends before the demo is live gets a message asking you to apply findings and end on "Findings: applied", and that line moves this card to Done with nothing published. So:
>
> - Never end a turn to wait for anything. Each run on GitHub takes about 40 minutes. Wait in calls of under 10 minutes, as /refresh-demo's "Waiting on a run" says.
> - If a message asks you to apply findings while a run is going, the refresh is not done. Carry on from where you were.
> - Any failure or stop, and the question that shows the owner the changed scenes, ends the turn with a last line that starts "Needs owner:". Kangentic sends the owner a notice with it.
> - Publish nothing before the owner's yes to that question. A rollback is the exception: asking for it was the yes.
> - Fix what the run turns up in this card, never as a new board task. What it cannot fix goes in the summary.
>
> End with a short summary (the revision, what changed, the run and the tag) and, only once /refresh-demo has checked the live demo, as the last line, exactly:
>
> `Findings: applied`
>
> This card's route ends at Executing, so that line moves it to Done, and the kangentic.com card starts.

## The site brief

The site card's description, filled in:

> Sync kangentic.com to the web demo's revision <version>-r<N>. This card is the kangentic.com card of the board workflow "<title>" on the kangentic board. It starts once the refresh card reaches Done, which that card does only after it has checked the live demo.
>
> Run `/sync-demo <version>-r<N>` and follow it to its outcome line.

## Why it is built this way

- **The owner is asked after the gate, not before.** A preview run shoots and gates the change without deploying. Asking first would mean a yes followed by a red gate, and then a second question about different pictures.
- **The refresh card has its own worktree**, unlike the release card. It may have to fix a scene, and the main checkout is what the team runs the app from.
- **One lock with `/release-workflow`.** Both replace the same Pages site and both read the newest tag.
- **The site card is told the revision.** After a rollback the live number is lower than the site's, so `/sync-demo` cannot work it out from "newer than mine".
