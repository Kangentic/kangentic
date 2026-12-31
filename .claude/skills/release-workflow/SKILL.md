---
name: release-workflow
description: From a Command Terminal, build and start the board workflow for a desktop release - the cards in flight, a release task that runs /release once they are in Done, and a kangentic.com task that syncs the site once the release is live. Use when the owner asks for a release, including one after named cards land - run it then, naming those cards, so the workflow waits for them
allowed-tools: Read, Grep, Bash(git:*), AskUserQuestion, mcp__kangentic__kangentic_board_summary, mcp__kangentic__kangentic_list_tasks, mcp__kangentic__kangentic_find_task, mcp__kangentic__kangentic_list_workflows, mcp__kangentic__kangentic_save_workflow, mcp__kangentic__kangentic_get_workflow, mcp__kangentic__kangentic_start_workflow
argument-hint: "[patch|minor|major|X.Y.Z] [#N ...]"
---

# Release workflow

Queues a desktop release behind the work in flight and the kangentic.com sync behind the release, as one board workflow. The engine does the waiting, so no agent holds a watch and no card is started by hand.

**Arguments:** $ARGUMENTS

"Workflow" here always means a board workflow (`docs/user-guide/workflows.md`). `/release` and `docs/releases/deployment.md` also say "release workflow" for `release.yml`, which the release task's `/release` runs on its own.

## What it builds

A board workflow named `Release X.Y.Z`, made in this project, holding:

- **The cards it waits for**, taken in where they are with `existingTask`.
- **The release task** on this board, titled `Release X.Y.Z`. Route: Executing only, in the project folder (`useWorktree: false`). It runs `/release`, fixes what the run turns up instead of filing tasks (doc fixes in the release commit, release-process fixes through `/merge-back` after Step 8), and ends on `Findings: applied`. Executing's "On to Code Review" row reads that line, and since Code Review is off the route the move goes to the route's next column, Done.
- **The site task** on kangentic.com, titled `Release X.Y.Z`. Route: Executing through Deploy, skipping Design and Planning. It runs that repo's `/sync-release X.Y.Z`, which gates on the release being live, then Code Review, Merge and Deploy take it to Done.

Every card blocks the release task, and the release task blocks the site task. The release card reaches Done only after `/release` Step 7 has checked the published release, so the site task never starts on a release that is still building.

**Joining changes a card.** A card taken in becomes a full workflow task (#1211): it is locked while it moves (only the workflow, its column automations and its own agent move it), its automations pause is lifted, the step check drives it along its route to Done, the workflow's Pause pauses it, and it cannot pause its automations or go to the Backlog until someone removes it from the workflow (`kangentic_remove_from_workflow`). A card in Done, archived, or already in another workflow cannot join. A card in To Do can, and the workflow then starts it.

## Where this runs

A Command Terminal at the project root, on whatever branch is checked out. It reads git and the board and writes nothing in the repository. Do not fork it: Step 2 may ask the owner one question.

The owner types it, or asks an agent to run it. When the owner asks for a release once some cards land ("watch #N and #M, then run /release-workflow"), run it right away with those cards named. The workflow waits for them, so no agent holds a watch and the release starts while the owner is away. A bump or a card list the owner gave in the conversation that asked for the run counts as named here, so Step 2 and Step 3 do not ask it again.

## Step 0 - Arguments

Split `$ARGUMENTS` on spaces.

- **A bump:** `patch`, `minor`, `major`, or a version written `X.Y.Z` or `vX.Y.Z`. At most one.
- **Cards:** `#N` or `N`, any number, on this board.

Anything else, or two bumps, stops with: `Usage: /release-workflow [patch|minor|major|X.Y.Z] [#N ...]`.

## Step 1 - One release or demo refresh at a time

Call `kangentic_list_workflows`. If an unfinished workflow (not started, running or paused) has a title that starts with `Release ` or `Demo `, stop and name it. Two releases would race for the same tag. A demo refresh (`/demo-workflow`) publishes to the same site and is cut from the newest release, which this would move under it.

## Step 2 - The cards it waits for

**Cards named.** Read each with `kangentic_find_task` (`displayId`). Stop on a number with no card, or a card in Done. These are the cards, with no question, except: if any of them shows `automations paused`, ask once (Step 2's one question) whether to take it in anyway, saying that joining lifts its pause and the workflow will drive it to Done.

**No cards named.** Call `kangentic_board_summary` and read its `Columns:` lines. For each column between To Do and Done that holds a task, call `kangentic_list_tasks` with that `column`. Those cards are the candidates. Listing the whole board would print every To Do card's description, and To Do often holds dozens; a To Do card can still be named. Read each candidate with `kangentic_find_task` for its `automations paused` flag and its branch.

Before asking, run Step 3 for main and for each candidate's branch, so the question can name the version. Then ask once:

- Name the predicted version and its reason in the question (`Release 0.64.0, minor: 4 feat commits on main since v0.63.0`). For a candidate whose branch would change it, say what waiting for it makes the version.
- With one candidate, use `AskUserQuestion` with two options, `Release now` and `Wait for #N`, since the tool needs at least two. The question names the card, its column and, for a paused card, `automations paused: joining lifts it`.
- With two to four, use `AskUserQuestion` with `multiSelect`, one option per card labeled `#N <title>`, and its description naming its column and, for a paused card, `automations paused: joining lifts it`.
- With more, ask in plain text: a numbered list of the same lines, then "Which should the release wait for? Reply with the numbers." Wait for the answer.
- Recommend every card without paused automations and none with them. With one candidate that means `Wait for #N`, or `Release now` when it is paused. A paused card is often one the owner is holding on purpose (#1040 sat in Executing, paused, waiting on an outside PR) and should not hold a release or be driven past its own gate.
- Say once, in the question, that each card picked joins the workflow where it is and is driven to Done by it.

With no candidates, ask nothing: the release task waits for nothing and starts at once.

A card already in another workflow cannot join. `kangentic_save_workflow` refuses it with a sentence naming it (`#1208 is already in a workflow.`). Relay that and ask whether to go on without it.

## Step 3 - The version

The title names a version, so predict it the way `/release` Step 0 will derive it, from what will be on main when the release task starts. With no cards named, Step 2 runs this before its question, for main and for each candidate's branch. Settle the version on the cards picked.

1. `git fetch origin main`
2. `git describe --tags --abbrev=0 --match "v*" origin/main` gives the previous tag, `vP` below. The `--match "v*"` is load-bearing: `/release` Step 0 says why (a `protocol-v*` tag is often the nearest).
3. `git log vP..origin/main --format=%s --no-decorate` lists what main already holds.
4. For each card with a branch (the `branch:` in its `find_task` line), `git log origin/main..<branch> --format=%s --no-decorate` lists what it will add. Rebase merges keep these subjects. A card with no branch yet adds nothing you can read, so say so in the report.
5. Apply `/release` Step 0's rule (`.claude/skills/release/SKILL.md`, Step 0 point 3) to all of them: a `!` after the type or `BREAKING CHANGE` is major, any `feat` is minor, anything else is patch.

Then settle it:

- **The owner named a bump:** it wins. A version `X.Y.Z` must be exactly one step from `vP` (its next patch, minor or major). Map it to that keyword. Anything else stops with `X.Y.Z is not one step from vP.`
- **The owner named nothing and the subjects say major:** stop and name the commits. `/release` stops there too. The owner runs this again with `major` or a smaller bump.
- **Otherwise** the derived bump stands, and the release task runs bare `/release`, so its Step 0 derives the bump again from what actually landed. The title is a prediction, and the release brief renames the cards and the workflow if it was wrong.

`X.Y.Z` below is `vP` with that bump applied. The release command is `/release <keyword>` when the owner named a bump, and `/release` when not.

## Step 4 - Save the plan

Call `kangentic_save_workflow` with no `workflow`:

- `title`: `Release X.Y.Z`
- `brief`: `/release-workflow ` followed by `$ARGUMENTS`
- `tasks`:
  - Each card: `{ key: "card-<N>", title: "<its title>", existingTask: "<N>" }`. Nothing else. A taken-in card keeps its own settings, so run settings are refused, and its route has to include the column it is in, which the default route does.
  - The release task: `{ key: "release", title: "Release X.Y.Z", description: <the release brief below>, routeStart: "Executing", routeLast: "Executing", useWorktree: false }`.
  - The site task: `{ key: "site", project: "kangentic.com", title: "Release X.Y.Z", description: <the site brief below>, routeStart: "Executing" }`. Leave `routeLast` out so the route runs through Deploy.
- `links`: `{ blocker: "card-<N>", blocked: "release" }` for each card, and `{ blocker: "release", blocked: "site" }`.

Fill the briefs from the two sections below: paste the text without the `> ` quote markers, and replace `X.Y.Z` and `<release command>`. Leave `<runId>`, `<version>` and `<this folder>` as written, because the release agent fills those in. Each brief is far under the 27,500-character limit.

## Step 5 - Check, then start

Call `kangentic_get_workflow` with the id `kangentic_save_workflow` returned, and use that id for every later save and for the start. A title two workflows share is refused, and a finished release can already hold this one (0.74.0's did). Check it against the plan:

- each card reads `In <its column> (#N, taken in at Start)`, on the board's default route. A card already past the plan column still lists that column's plan approval, and it never goes back there, so that line is no reason to stop;
- the release task's route is Executing alone, and the site task is on `kangentic.com` with a route from Executing to Deploy;
- the links are the ones above;
- no task's plan waits for the owner (neither new task's route has a plan column).

Fix anything that differs and save again, passing the `revision` it reported. Then call `kangentic_start_workflow`. The owner typing this command, or asking an agent to run it, is the request to start it.

Start checks every card again. If one has moved to Done since the save, or left To Do while planned to wait, its refusal says so. Drop that card, save again with the new revision, and start.

## Step 6 - Report

Keep it short:

- the workflow's name, and the version: the owner's, or the prediction with its reason (`minor: 2 feat commits on main, 1 on #1208's branch, since v0.63.0`), and any card whose branch could not be read;
- the cards it waits for, each with its column, and one line on what joining changed for them;
- the two new tasks by number, from `kangentic_get_workflow` after the start (the site task as `kangentic.com #N`);
- when `git diff --stat vP..origin/main -- package-lock.json` prints a line, or a card's branch changes that file, one line asking the owner to close the dev server, run `npm ci` in main and start it again once the last such change is on main and before the release task starts. `/release` pre-flight 5 stops while the running app holds a stale `node_modules`, and it cannot refresh it itself. v0.74.0's range upgraded Electron, and its release card stopped there;
- what comes next: the release task starts when the last card reaches Done, any stop arrives as a `Needs owner:` notice, and the Workflows page shows where it is.

## The release brief

The release task's description, filled in:

> Release the desktop app as vX.Y.Z. This card is the release task of the board workflow "Release X.Y.Z". It starts once every card the workflow waits for is in Done, so their work is on main.
>
> Run `<release command>` in this folder, the main checkout, and carry it through Step 8. Its Step 0 settles the version. This card's title is a prediction.
>
> This card is in Executing, and Executing's turn-end rows read every turn end, even one that only waits on a background command or a subagent. A turn that ends before the release is verified gets a message asking you to apply findings and end on "Findings: applied", and that line moves this card to Done with the release unfinished. So end no turn until the last step. A background command or a subagent is fine while the turn stays open. Ending the turn to wait for one is not:
>
> - Never end a turn to wait for anything. Keep every tool call under the tool's 10-minute cap (timeout 600000).
> - Step 1's UI suite takes 16 to 21 minutes as three shards, past the cap. Run the PowerShell block in /release Step 1.2 as one call with run_in_background. Put `Set-Location <this folder>;` in front of it and of the wait below, since the shell may start elsewhere.
>   Then wait in calls like this one, repeating until the log's last line starts with `exit`. The lines above it carry each shard's summary:
>   `$deadline = (Get-Date).AddMinutes(9); do { Start-Sleep -Seconds 30; $last = [string](Get-Content .kangentic/release-X.Y.Z-ui-suite.log -Tail 1 -ErrorAction SilentlyContinue) } while ($last -notmatch '^exit ' -and (Get-Date) -lt $deadline); Get-Content .kangentic/release-X.Y.Z-ui-suite.log -Tail 45 -ErrorAction SilentlyContinue`
>   Keep the `[string]`: without it the loop ends at once while the log does not exist. On a failure, read its `error-context.md` under `test-results/shard-<n>/` before any re-run, as Step 1.2 says.
> - A call the tool moved to the background, and Step 1.5's doc-auditor subagents once you have nothing else to do, are waited on with the suite's log wait above, never with a turn end. The tool refuses a bare `Start-Sleep`, and one chained before a read, so only a loop that checks a condition waits. A subagent's report reaches you while that loop runs: the tool moves the loop to the background to deliver it, and since the loop only reads the log, the next wait call may start beside it.
> - Wherever /release waits on pre-flight step 8's CI run, or on a nightly's rerun because no runner took a leg, wait in PowerShell calls like this one instead of `gh run watch`, repeating until it prints `completed`:
>   `$deadline = (Get-Date).AddMinutes(9); do { $run = gh run view <runId> --repo Kangentic/kangentic --json status,conclusion | ConvertFrom-Json; if ($run.status -eq 'completed') { break }; Start-Sleep -Seconds 30 } while ((Get-Date) -lt $deadline); "$($run.status) $($run.conclusion)"`
> - In Step 7, wait for the four release.yml jobs the kangentic.com card's gate reads, not the whole run: `publish-release` (the published release), `publish-npm`, `deploy-demo / deploy` (the live demo) and `attach-posters` (the poster zip on the release). The demo is shot and gated before it deploys, so those last two finish about 40 minutes after the release is published. Repeat this call until it shows all four completed, or the run completed:
>   `$deadline = (Get-Date).AddMinutes(9); do { $view = gh run view <runId> --repo Kangentic/kangentic --json status,conclusion,jobs | ConvertFrom-Json; $done = @($view.jobs | Where-Object { ($_.name -in @('publish-release', 'publish-npm', 'deploy-demo / deploy', 'attach-posters')) -and ($_.status -eq 'completed') }); if ($view.status -eq 'completed' -or $done.Count -eq 4) { break }; Start-Sleep -Seconds 30 } while ((Get-Date) -lt $deadline); "run: $($view.status) $($view.conclusion)"; $view.jobs | Where-Object { $_.name -match '^(release |publish-release|publish-npm|deploy-demo|attach-posters)' } | ForEach-Object { "$($_.name): $($_.status) $($_.conclusion)" }`
>   The run's own status reads `queued` while one build leg still waits for a runner, even with the others building, so read the leg lines it prints, not that word.
>   When all four succeeded, verify the end state as Step 7 says. When `deploy-demo / deploy` was skipped, an earlier `deploy-demo /` job failed (`dispatch-ref`, `shoot`, `smoke`, `gate` or `assemble`): read which one. The app release stands and the previous demo is still live. Follow Step 7's "When the demo did not ship". If it needs a fix, run Step 8, then end on "Needs owner:" naming the scene and the fix you propose, and carry the repair through once the owner answers. The repair ships as revision 1 from a run of its own, so this run's jobs stay as they are. It is done when `node scripts/demo-refresh.mjs live X.Y.Z-r1` exits 0, the tag `demo-vX.Y.Z-r1` is pushed and the release has its 21 assets, and that counts as all four succeeding. If another of the four did not succeed, do what Step 7 says for it, run Step 8 only if the end-state check passed, and end on "Needs owner:" naming the job. Never end on "Findings: applied" while one of the four is missing and not repaired that way: the kangentic.com card would start on a release its gate cannot pass.
> - If every PowerShell call fails before it runs ("The system cannot find the path specified."), a Store update has replaced the PowerShell the tool points at. Write each wait above to a `.ps1` file in the scratchpad and run it through Bash as `pwsh -NoProfile -File <path>` with timeout 600000.
> - If a message asks you to apply findings anyway, the release is not done. Carry on from where you were.
>
> Wherever /release says to stop, to report and stop, or to go on only on the owner's word, end the turn with a last line that starts "Needs owner:" and says what you need. Kangentic sends the owner a notice with it.
>
> Once Step 2 has read the new version back, if it is not X.Y.Z, rename all three to "Release <version>", in this order. First call kangentic_get_workflow (workflow "Release X.Y.Z") once, and note the workflow's id and its kangentic.com task. If it finds nothing, the workflow was already renamed, so look it up as "Release <version>". If it is refused because two workflows share the title, call kangentic_list_workflows and take the id of the running one, and use that id from then on: a finished release can hold the same name. Rename this card. Rename that task with kangentic_update_task (project "kangentic.com"), and with descriptionEdits change every X.Y.Z in its description to the new version: `vX.Y.Z`, the workflow's name and `/sync-release X.Y.Z`. Last, rename the workflow with kangentic_rename_workflow, passing the id you noted. That kangentic.com card starts the moment this one reaches Done, so do this before the end.
>
> Fix what the run turns up in this card, as /code-review does. Never file a board task for it, and never delete or move a task already filed.
>
> - Apply everything Step 1.5 found, its prose observations included (its point 2 says how). Those doc fixes ride the release commit.
> - Keep a list, as you go, of whatever would make the next release run smoother: a line of /release or of /release-workflow (`.claude/skills/release-workflow/SKILL.md`, which holds this brief) that the run proved wrong, such as a stale number, a command that failed as written or a wait that did not hold the turn; a step you had to work around; a fault in a script the release runs. Write none of it before Step 8, so the release commit carries only the release. After Step 8, make those edits. Run, scoped, each tests/unit file that reads a file you changed (Grep tests/unit for its path, and for a skill also for `'skills', '<name>'`), plus `tests/unit/writing-style-characters.test.ts`. Then land them on main with `/merge-back`. The owner accepts release-process fixes unreviewed. If `/merge-back` stops short, say where in the summary and leave the edits in place.
> - What this card cannot fix goes in the summary with its evidence. That covers a Step 1 failure you recorded as environmental, a red nightly the pre-flight reported, a marker Step 8 reported as predating its fix (Step 8 never rewrites one), and any fix to product code or a test, which needs a PR this card does not make. The one exception is the demo repair the owner agreed to in Step 7: land that fix here with `/merge-back`, unless it changes `src/`.
>
> End with a short summary (version, tag, the end-state check, Step 8's line, what the run fixed and the commit `/merge-back` landed, and what it left with the reason) and, as the last line, exactly:
>
> `Findings: applied`
>
> This card's route ends at Executing, so that line moves it to Done, and the kangentic.com card starts.

## The site brief

The site task's description, filled in:

> Sync kangentic.com for the desktop release vX.Y.Z. This card is the kangentic.com task of the board workflow "Release X.Y.Z" on the kangentic board. It starts once the desktop release card reaches Done, which that card does only after /release has verified the published release.
>
> Run `/sync-release X.Y.Z` and follow it to its outcome line.

## Why it is built this way

- **No early turn end.** For a running workflow's task, a turn that ends while background work is still open runs the column's Text-match rows at once (`src/main/automations/turn-end/turn-end-runner.ts`, "A running workflow's turn is judged at its Stop"). Executing's "Apply findings" row matches any line but `Needs owner:` and has no Frequency limit, and a workflow task cannot pause its automations. So the brief keeps the whole release in one turn instead.
- **The UI suite runs in the background on purpose.** Claude Code moves a call that passes its 10-minute cap to the background instead of ending it. v0.64.0 ran the suite in thirds one after another in the foreground, and two of them (10.0 and 11.5 minutes) were moved; the turn held only because each finished while the agent had other work. So the brief starts the suite in the background with a sentinel line and holds the turn with bounded polls of its log. The three shards v0.74.0 ran at once cut it from about 40 minutes to 16 (21 on v0.75.0), and `ui-shard-plan.mjs` splits by measured time, so the split does not go stale as the suite grows.
- **Step 7 stops at the jobs the site reads.** kangentic.com's `scripts/release-gate.mjs` reads the published release, its poster zip, npm and the deployed demo's `scenes.json`, never the run. The poster gate used to run after all of them and hold nothing, and every release from v0.73.0 to v0.76.0 shipped a demo whose gate was red. It now runs before the deploy, so a red one leaves the previous demo up and the site card waiting. `tests/unit/release-workflow-gates.test.ts` fails when a job this brief waits for leaves release.yml.
- **Executing only.** A release has nothing to review, test or merge after it: `/release` pushes the release commit and tag to main itself. Ending the route at Executing turns the column's own forward line into Done, with no column or automation change.
- **The project folder.** `/release` operates on the main checkout wherever it runs. A worktree only adds the trap its "Where this runs" section describes.
- **Fixes ship in the release card.** As in `/code-review`, a finding ships in the card that found it. v0.65.0's card filed task 1232 with four one-line doc fixes the release commit could have carried, and a filed task waits until someone picks it up. Doc fixes ride the release commit. A fix to the release process itself (a wrong line in `/release` or this brief, a release script) waits until after Step 8, so the release commit stays the release, and then lands through `/merge-back`. The owner accepts those unreviewed. That way each release leaves the next one a process that matches what actually happened. A product or test fix needs a PR, so the card reports it.
- **An agent may run it.** The skill first shipped as one only the owner could type. On 2026-11-30 the owner asked an agent to run it once two cards landed. The cards landed overnight, the agent could not start it, and the release waited until morning for the owner to type the line. Named cards already make the workflow do the waiting, so the agent runs it at once on the owner's request.
- **`Release X.Y.Z` on both boards.** The site card's title matches the earlier kangentic.com release cards, and its brief stays the one line `/sync-release` was written to take.
- **A wrong prediction renames the workflow too, last and by id.** On 2026-12-17 "Release 0.74.0" was settled as a patch, 0.73.1. The agent renamed both cards, but no tool could rename a started workflow, so it kept the old name. `kangentic_rename_workflow` renames one in any state. The brief looks the workflow up by its old name first, since that lookup is how it finds the kangentic.com task, and renames it by the id it noted. A step run again after the rename finds the workflow under its new name.
