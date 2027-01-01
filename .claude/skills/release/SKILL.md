---
name: release
description: Version bump, changelog, tag, push release, and mark the Sentry issues it fixes
allowed-tools: Read, Glob, Grep, Edit, Write, Bash(git:*), Bash(gh:*), Bash(npm:*), Bash(npx:*), Bash(node:*), Bash(curl:*), PowerShell, Agent
argument-hint: [patch|minor|major]
---

# Release

Release pipeline: version bump, changelog generation, git tag, and push to trigger the release workflow.

**Usage:** `/release [patch|minor|major]`

- `/release` -- derives the bump type from commit history and applies it, stopping only for a major
- `/release patch` -- bump 0.1.0 to 0.1.1
- `/release minor` -- bump 0.1.0 to 0.2.0
- `/release major` -- bump 0.1.0 to 1.0.0

**Release type (optional):** $ARGUMENTS

This command does NOT use `/merge-back`. The release flow is fundamentally different: no rebase, creates tags, and pushes to main directly.

## Where this runs

Every step operates on the MAIN checkout, even though the board usually hands the release task its
own worktree. Git is the easy half: pass `git -C <main> ...` everywhere. The cwd-sensitive commands
are the trap, because a bare `cd` is reset by the harness between tool calls. Run each of
`node scripts/verify-node-modules.js`, `npm ci`, `npm run typecheck`, `npx playwright test`,
`npm version`, `node scripts/release-changelog.mjs`, `node scripts/demo-refresh.mjs` and
`node scripts/sweep-orphan-workflow-runs.mjs`
as one PowerShell call shaped
`Push-Location <main>; <command>`. `npm ci` is the one
that does damage rather than nothing: run it bare and it wipes the WORKTREE's `node_modules` while
the verifier in main still reports stale. Every Read, Glob, Grep, Edit, and Write path is a
main-checkout absolute path, and each `doc-auditor` agent is given the main-checkout root so it does
not audit a worktree copy of the repo.

When every PowerShell call fails before it runs ("The system cannot find the path specified."), a
Store update has replaced the PowerShell the tool points at, and it stays broken for the session.
Go on through Bash: `git`, `gh`, `npm` and `node` run there directly once its cwd is main, and
anything written in PowerShell goes in a scratchpad `.ps1` run as `pwsh -NoProfile -File <path>`
with `timeout: 600000`. v0.72.0 lost the tool mid-run and finished that way.

The version bump is where getting this wrong is silent. An `npm version` that runs in the worktree
bumps the worktree's `package.json`, stages nothing in main, and ships a `vX.Y.Z` tag on the
PREVIOUS version. That is why Step 2 reads all three files back.

## Step 0 -- Determine Bump Type

1. **Find the previous tag:** Run `git describe --tags --abbrev=0 --match "v*"`. Note whether this
   succeeds or fails (no tags = first release).

   **`--match "v*"` is load-bearing, not decoration.** `@kangentic/protocol` ships on its own
   cadence from this same branch, so a `protocol-v*` tag is often the most recent reachable one.
   Without the filter this returns that protocol tag, and both this step and Step 3 then read a
   range that starts in the middle of the desktop release. Releasing v0.41.0 hit exactly this:
   the bare command returned `protocol-v0.14.0`, and three protocol releases had landed inside
   the real v0.40.0..v0.41.0 range. Nothing about the truncated output looks wrong, which is the
   whole problem. The changelog comes out short but plausible, and the bump derivation reads the
   same truncated range, so a minor can silently derive as a patch.
2. **Collect commits since last tag:** Run `git log <previousTag>..HEAD --oneline --no-decorate` (or `git log --oneline --no-decorate` if no previous tag).
3. **Analyze conventional commit prefixes to derive a bump type:**
   - Any commit with `!` after the type (e.g., `feat!:`, `fix!:`) or containing `BREAKING CHANGE` in the subject -- suggest **major**
   - Any `feat:` commit -- suggest **minor**
   - Only `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, `style:`, `perf:`, `ci:`, `build:` -- suggest **patch**
   - If no conventional prefixes found, fall back to keyword analysis (same as legacy): "Add"/"Implement"/"Create" = minor, "Fix" = patch, otherwise patch
4. **If `$ARGUMENTS` is `patch`, `minor`, or `major`:** use it directly and skip the derivation in point 3.
5. **First-release check:** If no previous tags exist and `$ARGUMENTS` is empty, read the current version from `package.json`, report "No previous releases found, releasing the current version as v{version}", and skip the version bump in Step 2 (tag the current version as-is). Do not ask. This branch is unreachable on Kangentic, which has released since v0.1.0; it exists for a fresh fork.
6. **Otherwise (no explicit argument): apply the derived bump and keep going.** Do not ask. Report
   what it derived and why, then proceed:
   ```
   Bump: minor (0.1.0 -> 0.2.0)
   Reason: 3 feat: commits, no breaking changes, since v0.1.0
   Commits: feat: add dark mode, feat: add notifications, fix: resolve crash
   ```
   The derivation in point 3 is deterministic, and the operator can force the answer any time by
   passing `/release patch|minor|major`, so a confirmation gate here only re-asks a question the
   commit log already answered. The gate also has a worse record than the rule. v0.40.0 was first
   tagged as a minor over a range carrying no `feat:` commits, where the rule alone would have said
   patch. Unwinding that took a tag deletion, a remote tag deletion, a draft release deletion, and
   a retarget to v0.39.1.

   **The one exception is major.** If the range contains a `!` commit or a `BREAKING CHANGE`
   subject, stop and report the specific commits rather than tagging it. A major is rare, it is the
   one bump a human almost always wants to weigh in on, and on a 0.x line it is the jump to 1.0.0.

## Pre-flight Checks

1. **Verify branch:** Run `git rev-parse --abbrev-ref HEAD`. Must be `main`. If not, stop with an error: "Release must run from the main branch."
2. **Verify clean tree:** Run `git status --porcelain`. Must be empty. If not, stop with an error: "Working tree must be clean before releasing. Commit or stash changes first."
3. **Fetch latest:** Run `git fetch origin main`
4. **Verify up-to-date:** Run `git diff HEAD origin/main --stat`. Must be empty. If it is not,
   run `git log origin/main..HEAD --oneline --no-decorate`. When that is empty, local main is only
   behind, so `git merge --ff-only origin/main` brings it level and the release goes on; pre-flight
   step 8 then reads CI for the new HEAD. When it lists commits, stop with: "Local main has commits
   origin/main does not. Push or drop them first." v0.67.0's card found main one
   `protocol-v0.32.0` commit behind, and the fast-forward was all it needed.
5. **Verify dependencies:** Run `node scripts/verify-node-modules.js`. It compares
   `node_modules/.package-lock.json` against `package-lock.json` and prints which way it went.
   Act on its exit code with no judgment call and no prompt to the user:
   - **Exit 0:** the tree already matches the lockfile. Nothing to install. Continue.
   - **Exit 1 or 2:** the tree is stale or was never installed. First look for Electron running
     out of this checkout: `Get-CimInstance Win32_Process -Filter "Name='electron.exe'"` and
     match each `ExecutablePath` against `<main>\node_modules\` (on macOS and Linux, `ps -eo
     pid,command` for the same path). When one is, do not run `npm ci`: on Windows it deletes files
     before it reaches the locked binary, and leaves the running app, often the one hosting this
     session, with a half-empty `node_modules`. Stop with: "node_modules in main does not match the
     lockfile and the running dev server holds it. Close the dev server, run `npm ci` in main,
     restart, and resume the release." v0.67.0 stopped here: its range upgraded Electron, and the
     release card ran inside the dev server. When none is, run `npm ci`, then re-run the verifier.
     If `npm ci` fails with EBUSY, stop with: "A file in node_modules is locked by a running
     process. Close the Kangentic dev server (`npm start`) and retry."

   Do not run `npm ci` unconditionally. It deletes `node_modules`, and the team dogfoods
   Kangentic from `npm start`, so on most releases the live dev server is running Electron out of
   the directory `npm ci` is about to remove. That made the step either fail with EBUSY or break
   the dev server, and turned a gate into a question the operator had to answer mid-release. The
   verifier answers the same question in milliseconds and writes nothing.
6. **Verify the Sentry symbol-upload secret:** Run `gh secret list --repo Kangentic/kangentic`.
   `KANGENTIC_SENTRY_TOKEN` must be listed. If it is not, stop with: "KANGENTIC_SENTRY_TOKEN is
   not set on the repo, so this release would ship with no sourcemaps and no native debug files.
   Add it as a repository secret, then re-run."

   This checks the GITHUB secret on purpose, not a local environment variable. Release builds run
   only on the CI matrix, so a local `KANGENTIC_SENTRY_TOKEN` says nothing about what the runners
   will see. The release workflow makes the same check in its `preflight-symbols` job, but on the
   normal tag-push path the tag already exists by the time that job runs. This step is the only
   one that can stop the tag from being created at all.

   In the same list, look for `KANGENTIC_HOMEBREW_TAP_DEPLOY_KEY`. If it is missing, that does NOT
   stop the release: a channel must not be able to hold one back. Tell the user `bump-homebrew`
   will go red after publishing, and carry on.
7. **Verify the target version is unused.** A number freed by a cancelled run reads exactly like a
   fresh one, one of the four surfaces cannot be undone, and one of them CI will not catch for you.
   Check all four against the version Step 0 settled on:
   - `git tag --list "vX.Y.Z"` (local tag)
   - `git ls-remote --tags origin "refs/tags/vX.Y.Z"` (remote tag)
   - `gh release list --repo Kangentic/kangentic --limit 100` (a surviving release, draft or published)
   - `npm view kangentic versions --json` (npm)

   A hit on any of the first three stops the release until that leftover is deleted. `--limit 100`
   is not decoration: the default page of 30 no longer covers this repo's history, so a leftover
   for an older number can fall off it.

   A hit on npm is terminal for that number. A published npm version can never be republished, so
   the release takes the next free one, which means Step 2 runs the explicit
   `npm version <the next free version> --no-git-tag-version` rather than a bump keyword, which
   would recompute the taken number from `package.json` and land on it again.

   A leftover DRAFT is the surface CI will not catch. `create-draft-release` treats an existing
   draft for the tag as a resumable one, logs "A draft release already exists for $tag; reusing
   it", and exits 0, so all five platform builds then upload into whatever a cancelled run left
   behind. It fast-fails only on a release that is already PUBLISHED and incomplete, which is the
   state Step 7 describes. So this check, not the workflow, is what stands between a stale draft
   and a published release built on top of it.

   Reach for this whenever the target version already appears in `git log`. v0.40.0 was tagged,
   cancelled before any platform job uploaded, and torn down; v0.39.1's commit message recorded the
   number as free, and v0.40.0 later shipped normally on it. That declaration lived in a commit
   message and was not self-verifying, so these four checks are what make a reuse safe.

   Then sweep the leftover workflow runs: `node scripts/sweep-orphan-workflow-runs.mjs --repo
   Kangentic/kangentic`, through PowerShell in main like the other `node scripts/...` calls. It
   deletes the runs of every workflow whose file is no longer on main, which is what keeps a retired
   probe workflow listed in the Actions sidebar. It skips a `dynamic/` path (Dependabot), and any
   workflow with a run on a branch that still exists, on an open pull request's head (a fork's
   included), or not yet completed. Put its lines in the pre-flight report: each workflow it deleted
   runs for, each one it skipped and why, and the summary line. A non-zero exit prints a `FAILED:`
   line that names what failed, such as the `gh` call. Report it and go on. The sweep is
   housekeeping, and a leftover run cannot harm the release. See
   `.claude/rules/scratch-probes.md`.
8. **Verify CI is green on the commit being released.** Run
   `gh run list --repo Kangentic/kangentic --workflow=ci.yml --commit <HEAD sha> --json headSha,status,conclusion`
   and compare `headSha` against `git rev-parse HEAD`. The `--json` fields are the point: the
   default table prints no SHA, so without them the step cannot check the half that matters. Ask by
   commit, not with `--branch main --limit 1`: on v0.75.1 that form still gave a five-day-old run
   about 90 seconds after a push, while HEAD's own run existed. Give the full SHA: a short one returns `[]`
   and no error.

   Require `conclusion: success` AND `headSha` equal to HEAD. On `failure`, stop: the code does
   not pass its own gate. If `status` is not `completed`, wait for it. If the list is still empty
   a few minutes after the push, the push never triggered CI and there is nothing here to trust, so
   say that rather than reading another commit's run as a pass.

   This is the authoritative gate, and it is strictly broader than Step 1's local run. CI covers
   lint, typecheck, build, 3 unit shards, 11 UI shards, 3 Linux Electron E2E shards, and the 2 web
   demo shards for this exact tree. On a merged PR's push the run's `Tree already tested` job passes it
   without running them again, because the PR's head passed all of them on the same tree
   (`scripts/tested-tree.mjs`); read that job's log if you want to see which head. Step 1 runs
   typecheck and the UI tier, and nothing else: a lint error, a unit regression, a broken build, or
   an E2E failure would all sail past it. One `gh` call covers every one of those in about a second.

   Then check the two package legs a pull request no longer runs: `gh run list --repo
   Kangentic/kangentic --workflow=package-smoke.yml --event schedule --limit 1 --json
   headSha,conclusion,createdAt`. Require `conclusion: success` and a `createdAt` within the last 48
   hours. A newer main than that run's `headSha` is fine, since it runs nightly. On any other
   conclusion, an older run, or an empty list, stop: Linux arm64 or Intel macOS may not package, the
   nightly itself may have stopped running, and the release matrix would find out after the tag
   exists. `gh workflow run package-smoke.yml --ref main` gets a fresh answer, but it reports under
   `--event workflow_dispatch`, so read that run instead.

   A leg GitHub cancelled because no runner took it says nothing about packaging. Its job has no
   steps, and its check run's annotation reads "The job was not acquired by Runner of type hosted".
   `gh run rerun <runId> --repo Kangentic/kangentic --failed` runs just that leg again under the same
   run, so the `--event schedule` read above sees it once it completes. v0.66.0's `macos-latest`
   leg was cancelled this way while the other four passed, and its rerun passed. A rerun can be
   cancelled the same way: rerun it again. v0.68.0's took three reruns to find a runner, and v0.75.0's
   took four, the cancelled ones after about 15 minutes in the queue. Read the job's step count before each
   rerun: a cancelled leg with steps is a real failure. Steps 1 to 4 may go on while the leg waits, since
   nothing in them leaves this machine. Step 5's tag waits for the green run.

   Then check the daily sign-in and distribution checks, which a pull request runs only when it
   changes a value one of them reads: `gh run list --repo Kangentic/kangentic --workflow=integrations.yml --event schedule
   --limit 1 --json conclusion,createdAt`. Require `conclusion: success` and a `createdAt` within
   the last 48 hours. On a `failure`, stop and read that run's summary, which has a table per job.
   In the sign-in table, a `fail` row names the Trello key, the Atlassian, Linear or GitLab client,
   or the kangentic.com page that stopped answering. That sign-in is broken in every installed
   version, so tell the owner which one before any tag. In the distribution table, a `fail` row in
   the `release` or `npm` area means the published release or its npm launcher is broken for
   updates or installs, which this release may repair or may repeat, and a row in the `site` or
   `domain` area is not about the release. Tell the owner which rows are red, and go on only on
   the owner's word. On an older run or an empty list, stop too, because the schedule itself may
   have stopped running. `gh workflow run integrations.yml --ref main` gets a fresh answer, under
   `--event workflow_dispatch`. The sign-in probes are in `docs/integrations/boards.md`, "Daily
   sign-in check", and the distribution probes in `docs/releases/scheduled-checks.md`.

   Then check the credentials the release signs with: `gh run list --repo Kangentic/kangentic
   --workflow=signing-credentials.yml --event schedule --limit 1 --json headSha,conclusion,createdAt`.
   Require `conclusion: success` and a `createdAt` within the last 48 hours. That nightly signs a
   throwaway file with Azure Trusted Signing, asks Apple for the notarization history, reads the
   Developer ID certificate's end date, and checks the Sentry token. On any other conclusion, an
   older run, or an empty list, stop: a credential is dead or about to end, or the nightly has
   stopped running, and the release matrix would find out after the tag exists. The failed job's
   `::error::` line names the credential and what to replace. After the fix, `gh workflow run
   signing-credentials.yml --ref main` gets a fresh answer under `--event workflow_dispatch`.
   `release.yml`'s own preflight jobs only prove each secret is non-empty, so this read is the
   one that knows whether a secret still works.

   A job GitHub cancelled because no runner took it says nothing about a credential, as with the
   package legs above: no steps, the same "not acquired" annotation, and `gh run rerun <runId>
   --repo Kangentic/kangentic --failed` answers it under the same run. v0.67.0's Apple
   notarization job was cancelled this way on a macOS arm64 capacity notice, and its rerun passed.
   v0.72.0's was too.

   While that run is green, look for a credential nothing uses any more: `gh secret list --repo
   Kangentic/kangentic --json name --jq ".[].name"`. The Windows leg signs in to Azure through a
   federated credential, so no workflow reads `AZURE_CLIENT_SECRET`. If the list still names it,
   say so in the pre-flight report and go on: the client secret behind it still signs as Kangentic
   for anyone who holds it, until the owner deletes it on the app registration (Entra, App
   registrations, Kangentic CI Signing, Certificates & secrets) and removes the repository secret
   (`gh secret delete AZURE_CLIENT_SECRET --repo Kangentic/kangentic`). Never delete either one from
   inside `/release`.

   Last, read the agent CLI nightly and report it without stopping: `gh run list --repo
   Kangentic/kangentic --workflow=agent-clis.yml --event schedule --limit 1 --json
   conclusion,createdAt,url`. It runs seven real agent CLIs at their newest versions through a
   conversation and a resume. A red run means a vendor's release changed what an adapter reads, or
   a vendor's installer was down that night. A tag makes neither worse, so name the run's
   conclusion and its URL in the pre-flight report and go on. Its step summary names the CLI and
   the version. v0.75.0's was red because Kimi's installer answered 504.

   A green conclusion already rules out a flaky test. CI runs the UI, E2E and web demo tiers with
   `retries: 1` and `--fail-on-flaky-tests`, so a test that passes only on its retry fails its
   shard and the run's conclusion is `failure` (`tests/unit/ci-workflow-hygiene.test.ts` pins the
   flag in `ci.yml`). Before the flag, a flake hid inside a passing check and this step scanned the
   whole 7 MB run log for `flaky`; v0.48.0's scan found one that had already reached main.

   A run that failed on a flake (its shard's summary lists the test under `flaky`) is a blocker
   under the never-leave-a-flake rule: fix it, rewrite it deterministically, or remove it with a
   justification. Do not ask whether to release around it.

   **The fix lands through its own PR, never as a merge from inside this release.**
   1. Make the fix, commit it on a branch of its own, and open the PR. `/pull-request` drives its
      checks green.
   2. Stop the release and report the PR. Merging it is the Merge column's job
      (`/merge-pull-request`) or the user's. Never `gh pr merge --admin` from inside `/release`:
      v0.48.0 did, the auto mode classifier stopped the next tool call as a merge without review,
      and the user had to step in mid-release anyway.
   3. Resume `/release` once the PR is on main. Fast-forward main and start again at pre-flight
      step 1: the new HEAD needs its own green CI run, and the range Step 3 reads has grown.

9. **Verify no demo change would be lost.** The web demo can ship between releases from `demo/<version>`
   (`demo/README.md`, "Shipping a demo change between releases"). This release replaces it with
   main's, so main must hold everything that is live. Run `git fetch origin --tags`, then:
   - `node scripts/demo-refresh.mjs unlanded`. Exit 1 lists commits on that branch that are not on
     main. Stop with: "These demo changes are live or ready and are not on main. Land them first."
   - `node scripts/demo-refresh.mjs next`. When the live revision is lower than the newest
     `demo-v<version>-r<N>` tag, a demo change was rolled back, and it is still on main unless
     someone fixed or reverted it. Read `git log <live tag>..<newest tag>` for what it was, and stop
     when main still has it as it was: this release would publish it again.

Report the current version (from package.json), the bump type, and what the new version will be before proceeding.

## Step 1 -- Validate

Spawn Step 1.5's six `doc-auditor` agents before starting these, so the audit runs alongside them. Read
Step 1.5 now for why, and for what may and may not be applied while Step 1 is still running.

Pre-flight step 8 has already confirmed the authoritative gate. This step is a second, local
look that exists because CI's sharding and this machine's load schedule different races: the
v0.41.0 run surfaced a real latent flake here that all 11 green UI shards had never hit.

Run these checks sequentially.

1. Run `npm run typecheck`. If it fails, report type errors and stop.
2. Run the whole UI tier as three shards at once. One run takes about forty minutes (v0.73.0: 3,901
   tests in 38). At three workers each on 32 logical processors, v0.74.0's three shards ran 3,944 in
   16, and v0.75.0's ran 4,011 in 21. v0.75.1's took 28, 21 and 23 while another build held the CPU
   near 100%, and the first of those runs had 11 failures, so look at the CPU load before starting
   and expect more triage when it is high. v0.76.0's ran 4,036 in 20, from 12% CPU at the start, and v0.77.0's
   4,045 in 21, from 34%. No smaller machine has been measured: if shards time out there, run
   `npx playwright test --project=ui` as one. Either way it passes the 10-minute cap on one tool
   call, so start it in the background with its output in a file. A pipe into another stage, such as
   `Select-Object -Last 40`, keeps that file empty until the run ends.

   First run `node scripts/ui-shard-plan.mjs --verify 3`, which fails unless the three lists hold
   every UI test. Then start this one PowerShell call from main, with `X.Y.Z` filled in:

   ```powershell
   $log = '.kangentic/release-X.Y.Z-ui'; Set-Content "$log-suite.log" 'running'
   $jobs = foreach ($n in 1..3) {
     node scripts/ui-shard-plan.mjs "$n/3" | Set-Content "$log-shard-$n.txt"
     Start-Job -ArgumentList $n, $PWD.Path, $log -ScriptBlock {
       param($n, $main, $log)
       Set-Location $main; Start-Sleep -Seconds (15 * ($n - 1))
       $env:PLAYWRIGHT_VITE_PORT = [string](5200 + 2 * $n)
       npx playwright test --project=ui --reporter=line "--test-list=$log-shard-$n.txt" "--output=test-results/shard-$n" *> "$log-shard-$n.log"
       $LASTEXITCODE
     }
   }
   $codes = @($jobs | Wait-Job | Receive-Job)
   1..3 | ForEach-Object { "== shard $_"; Get-Content "$log-shard-$_.log" -Tail 12 } | Add-Content "$log-suite.log"
   $bad = @($codes | Where-Object { $_ -ne 0 })
   "exit $(if ($codes.Count -ne 3) { 'missing-shard' } elseif ($bad.Count) { $bad[0] } else { 0 })" | Add-Content "$log-suite.log"
   ```

   Each shard needs its own Vite port and its own `--output` folder, since Playwright clears that
   folder when it starts. The suite log exists from the first line because a wait loop that reads a
   missing file ends at once: PowerShell gives back nothing, and `-notmatch` on nothing is false.

**Triaging a Step 1.2 failure.** A failure is either the machine's or yours, and the two want
opposite responses. Sort it before reacting.

**Read the failure's `error-context.md` and screenshot under `test-results/shard-<n>/` FIRST.**
Playwright clears its output folder at the start of every run, and a scoped re-run with no
`--output` clears all of `test-results/`, which deletes the one piece of evidence that could show a
real regression. Give the re-run `--output=test-results/rerun`.

A failure is the machine's (environmental) only when ALL FOUR hold:

1. **It carries no assertion.** Its `error-context.md`, if it wrote one, has no Expected/Received
   block. An interrupted `expect` prints one, so a timeout inside an assertion does not qualify.
2. **The code it stopped in is untouched in this release's commit range.** Judge the code it
   stopped in, not the spec file: v0.48.0's failure stopped in `launchPage`, which the release had
   not changed, inside a spec the release had.
3. **It passes on a scoped re-run** (`npx playwright test <spec> --project=ui
   --output=test-results/rerun`).
4. **Pre-flight step 8's CI run is green on this commit.** CI fails on a flaky test, so that green
   also says no test needed its retry.

When all four hold, record it in the Step 7 report as an environmental failure, naming the four
checks, and keep going. When any one fails, it is yours: a test defect or a real regression, and
either way it blocks. Diagnose it, fix it, and re-run. The never-leave-a-flake rule applies in
full: fix, rewrite deterministically, or remove with a justification, and the fix lands through its
own PR as pre-flight step 8 describes. Never ask whether to release around it.

Shapes that have met all four here, under three workers beside the live dev server. These are
examples, not the rule:

- `worker process exited unexpectedly (code=3221226505)`, which is `0xC0000409`. Chromium died of
  resource exhaustion (v0.32.1), and again on one test each in v0.70.0, v0.71.0
  (`edit-automation-condition-list.spec.ts`), v0.72.0 (`label-input.spec.ts`) and v0.73.1
  (`display-language.spec.ts`). v0.75.0 had two (`command-terminal-rename.spec.ts` and
  `model-picker-aliases.spec.ts`). None since v0.71.0 wrote an `error-context.md`, and each of the
  six passed when its file ran alone. v0.75.1's first two runs had nine more on a machine at full
  load, and all nine passed on a scoped re-run. v0.76.0 had four in one run that started
  at 12% CPU, and all four passed the same way, so a quiet start does not rule this shape out. v0.77.0
  had two (`command-terminal.spec.ts` and `combobox-escape-layering.spec.ts`), and both passed too.
- A run whose log holds only the two `npm notice` lines and then `exit -1073740791`, the same
  `0xC0000409` before any test started (v0.70.0). It ran nothing, so it is not a result: start the
  same background command again, unchanged.
- `"beforeAll" hook timeout of 15000ms exceeded` inside `launchPage()` (v0.42.0).
- `Test timeout of 15000ms exceeded while running "afterEach" hook` on `browser.close()`, after the
  test's own checks had passed (v0.75.1, `notifications-tab.spec.ts`).
- A bare `Test timeout of 15000ms exceeded` with no Expected/Received block (v0.43.0, v0.75.0). It
  names no line, so check 2 has to be inferred: an interrupted `expect` or page call prints itself,
  which leaves the browser's launch or close. Check that the range left the launch helpers alone, and
  repeat the one test under load (`-g "<title>" --repeat-each=20 --workers=6`, 27 seconds on
  v0.75.0). Say in the report that the place was inferred.
- `page.goto: Navigation ... is interrupted by another navigation to` the same URL, inside
  `launchPage` (v0.48.0) and on three gotos in a row in a `beforeAll` (v0.50.0). `navigateToVite`
  in `tests/ui/vite-navigation-retry.ts` now adopts the navigation that took the goto's place
  instead of racing it, and logs a `[gotoVite]` line naming what navigated the page. Before you call a repeat
  environmental, read that line and the run's `[WebServer]` lines: Vite's stdout is piped now, so a
  reload or re-optimization shows there.

When the first tests of a shard time out with blank screenshots, look for the `[warm-ui-dev-server]`
line in that shard's log. `tests/ui/warm-ui-dev-server.ts` loads the app once before any test, so the
first tests no longer pay for Vite compiling the whole app. Before it existed, v0.75.1 lost three
`activity-marks` tests that way in two runs. A line saying the app did not load, or no line, means
the shard started cold again: fix the warm-up, not the specs.

Re-running the full suite a third time to chase a clean local exit is not diligence. It is a
long coin flip that cannot tell you anything the four checks above have not already answered.

## Step 1.5 -- Documentation Audit

Full anchor point verification before release. The audit is read-only; this step always applies
what it finds. There is no skip and no confirmation prompt here.

Spawn the six agents when Step 1 STARTS, not when it finishes. The audit reads source and docs, so it
does not depend on the test results. Waiting for Step 1 first puts the whole audit behind the UI suite,
on every release, for nothing.

Spawn early, apply late. Hold the findings until Step 1 has PASSED, then work through the numbered
steps below. Applying them while Step 1 is still running means a Step 1 failure stops the release
with doc edits already written into main, which the next attempt's clean-tree check then trips on
for a reason that has nothing to do with the real blocker. If Step 1 fails, discard the findings
unapplied.

1. Spawn six `doc-auditor` agents in parallel, in one message. Give each the main-checkout root,
   the one slice it checks, and the files the range changed in its slice (`git diff --name-only
   <previousTag>..HEAD -- <its paths>`). The auditor has no Bash, so it cannot scope to the range
   itself. The slices split the rows of the "Anchor Points" tables in
   `.claude/skills/sync-docs/SKILL.md` and the entries of that skill's Step 2 source list:
   - **Types, IPC channels and database (migrations, table schemas, repositories).** The Type
     System rows not named in the other two slices (the permission, run-mode, automation, session,
     swimlane and knowledge-graph unions and interfaces), the IPC Anchors (channels and group
     counts), the Database Anchors (table schemas, seed data, migration list), the Handoff DB
     columns row, and the Pop-out surfaces row. Its Step 2 entries are `src/shared/types.ts`,
     `src/shared/ipc-channels.ts`, `src/shared/automations/automation-manifest.ts`, `src/main/ipc/handlers/**`,
     and every entry under `src/main/db/` (the migrations glob and `handoff-repository.ts`).
   - **Settings and config (AppConfig, DEFAULT_CONFIG, settings registry, settings tabs, board
     config, template vars).** `AppConfig` / `DEFAULT_CONFIG`, `ThemeMode`, `BoardConfig`,
     `BoardColumnConfig`, the Settings tabs and Settings registry rows, both Template Anchors
     rows, the Step 2 entries for those rows' source files, and
     `src/main/config/config-manager.ts`.
   - **Engine sources (prose drift).** The transition-engine, pty, git and activity-engine Step 2
     entries, and the range's files under `src/main/remote/`, `src/main/utility-process/` and
     `src/main/diagnostics/`.
   - **Platform sources (prose drift).** The retrieval, index-summary and analytics Step 2 entries,
     the range's files under `src/main/platform/` and the `src/main/updater*.ts` files,
     `electron-builder.yml`, `build/afterPack.js` and `package.json`, and later any table row or
     Step 2 entry added after this list.
   - **Adapter tables (agent adapters, event types).** Every Agent Adapter Anchors row except
     Handoff DB columns, `AdapterRuntimeStrategy`, `EventType`, `EventTypeActivity` and
     `ActivityDetectionStrategy`, and the Step 2 entries under `src/main/agent/adapters/` and
     `src/main/agent/handoff/`.
   - **Integrations (board providers, PR connectors, MCP manifest, automation adapters).** Every
     Integration Anchors row, and every other Step 2 entry under `src/main/agent/`
     (`mcp-http-server.ts`, `event-bridge.js`, `mcp-http/**`, `commands/**`, `shared/**`).

   v0.66.0 ran three slices. The adapters slice checked 4 groups before its budget ran out and named
   15 more on its `Not checked:` line, and the settings slice named about a dozen. Follow-ups split
   along the lines above finished their groups. v0.67.0 ran five, and its engine and platform slice
   compared no anchor group at all; the two follow-ups it split into finished theirs, so that slice
   is two now.

   An auditor's gap is a claim, not a fix. Read the line it names before writing anything: on
   v0.67.0 five of its findings were already right in the doc (the `suspended_by` values, an
   `optional-properties.md` file location, the `app-config.md` defaults, the CUDA strip, and the
   broken-ref note in `pr-linking.md`). On v0.68.0 three were: the `suspended_by` values again
   (`session-tables.md`, "Valid suspended_by values"), Aider's `--restore-chat-history`, which
   `aider-adapter.ts` pushes on a resume, and Aider and Goose in `handoff.md`'s TUI list, which both
   ship a `transcript-cleanup.ts`. On v0.69.0 two were: the five `remote*` rows "extra" in
   `optional-properties.md`, whose opening paragraph already says `AgentParser` declares them, and
   the `probeAuth` row "duplicate", which already points to the methods table. On v0.73.1 the
   integrations slice named 19 `commands/` files "missing" from `how-it-works.md`'s components
   table, whose Command Handlers row already names each handler by its domain. On v0.74.0 four were:
   the `agent` column entry in `migrations.md`, the agent state `kangentic_list_tasks` prints, the
   ownership check in crash recovery, and the `held.total` wording. On v0.75.0 five were: the
   swimlane `projectId` (`board-channels.md`), three rows of `optional-properties.md`, the unread
   `.cmd` shim's exception (`shells-and-paths.md`), the cleanup that leaves another task's marked
   folder alone (`worktree-lifecycle.md`), and the Privacy tab's line on accounts that could not run a
   start (`settings-panel.md`). On v0.76.0 three were: the Privacy line on a stalled Design agent
   (`docs/user-guide/settings.md`), the ended session ids an adapter keeps (`adapter-types.md`), and
   the `reorder` contract (`docs/database/repositories.md`). On v0.77.0 five were: the two `build/`
   gates that name `index.js`, the janitor path in `developer-guide.md`, `designGuideBlock` in
   `artifact-tools.md`, `--notes` in `design-guide-rules.md`, and the note on `discard`. Say which in the
   Step 7 report.

   A report that names anchors it did not check is not a pass, whether it ran out, skipped them, or
   left groups "not verified". The auditor lists them on its Summary's `Not checked:` line. A
   report with no Summary block counts as its whole slice unchecked. Spawn one more `doc-auditor`
   for just those anchors as soon as the report returns, and check by hand in the main loop, with
   `.claude/skills/sync-docs/references/verification-procedures.md`, whatever it also leaves
   unchecked. Both are read-only, so they may run while Step 1 does; only item 2 waits. On v0.62.0
   one auditor with scope "all" stopped after about 13 of roughly 30 anchor groups, and only a
   hand check of the changed anchors covered the rest. On v0.68.0 the follow-ups ran out too. Give a
   follow-up at most four sources. Before spawning a follow-up or starting the hand check, drop each
   source the range left alone: `git diff --stat <previousTag>..HEAD -- <sources>` coming back empty
   means the previous release's audit of them still stands. On v0.69.0 the six slices still ran out
   (the types slice compared two groups), and dropping the unchanged sources first left six
   follow-ups of at most four sources, all of which finished. v0.71.0 took eight follow-ups after
   its six slices, so plan on them rather than treating one as a surprise. v0.72.0 needed as many. What
   let its follow-ups finish was the range's diff: the auditor has no Bash to read one, so write one
   with `git -C <main> diff --output=<scratchpad file> <previousTag>..HEAD -- <sources>` and give it
   the path. Do that for the six slices too, before spawning them: v0.73.0 did, and needed six
   follow-ups. Better, cut the slices to the range before the first spawn. v0.75.0 gave eleven
   auditors one diff each, of 4 to 31 files (types and IPC, handlers and database, settings,
   transition engine, pty, git and remote, platform, adapters, accounts and MCP, browser, artifacts),
   and all eleven finished in one round with no follow-up. What their reports left open was a list
   short enough to check by hand. v0.75.1's range of 24 commits took seven, cut the same way, and
   one round. Its SSH auditor called three things undocumented that `ssh-remote.md` describes without
   naming their constants, so tell each auditor to read the concept and not only search it for names.
   v0.76.0's 83 commits took twelve and two follow-ups. After cutting the slices, list the range's
   source files that no slice holds and give each one a slice: that list had five files on v0.76.0.
   v0.77.0's 40 commits took eight, of 7 to 27 files each, and one round of 2.5 to 4 minutes.

   Keep one list of the anchors still unchecked after the follow-ups, and empty it before Step 4:
   check each by hand or name it in the Step 7 report as not checked. v0.73.0 reached its commit with
   six left on that list, and one was a real gap (`ssh-remote.md` on how a host file is read).
   v0.74.0 nearly did the same: read every report's `Not checked:` line before Step 4, the first six
   slices' included.
2. **Apply every gap the reports and your own check name - unconditionally.** For each gap:
   add missing items, remove extras, fix stale references. Do not ask the user; do not offer a skip.

   A gap is a missing, extra, or stale item in something the docs enumerate. An observation the
   auditor itself labels as prose completeness rather than an anchor gap resolves here too, after
   you check it against the source. Either fix it (write the line it names, or make the two places
   that disagree say the same thing), or leave the doc as it is when the source shows it was right,
   and say why in the Step 7 report. Never file it as a task. v0.65.0 did, and board task 1232
   then held four one-line doc fixes this commit could have carried. Keep each fix to what the observation
   names. The release commit absorbs a large doc pass happily, but it is not the place to start
   writing sections the auditor never claimed were missing.
3. **Document every undocumented `feat:` commit** since the previous tag: scan for features not
   covered in `docs/` and write the missing coverage. Unconditional - do not ask.

   Points 2 and 3 are separate mandates and the auditor's prose-versus-anchor label governs point
   2 only. A feature can be fully enumerated somewhere in `docs/` (so point 2 correctly reports no
   gap) and still be undocumented where a user would look, which is point 3's job. v0.41.0's PR
   merge-readiness pill was exactly this: the PR integration doc (now the
   `docs/integrations/pull-requests/` concepts) enumerated all six readiness values and both
   settings that drive them, while the user guide (now `docs/user-guide/`) never said the pill exists or where it
   renders, so a user could read the setting that flips a PR to `ready` and not know what changed
   on screen. Point 3 covers that; point 2 does not.

   Keep the write proportional. Point 3 asks for the missing coverage of a shipped feature, not a
   docs pass: name the thing where a user would look for it and link to the page that already
   enumerates the detail.
4. **Check `@kangentic/protocol` changelog parity.** Desktop releases are frequent and protocol
   releases are not, so this is the check most likely to catch a protocol release that bypassed
   `/release-protocol`. It is a read-and-fix check, not a protocol release: never bump, tag, or
   publish the protocol package from here.
   - List the tags: `git tag --list "protocol-v*"`.
   - Grep the entry headers: `Grep` for `^## \[protocol-v` in `packages/protocol/CHANGELOG.md`.
   - Every tag must have a matching entry. Backfill any that do not, reconstructing each from
     `git log <previousTag>..<thatTag> --oneline --no-decorate -- packages/protocol/src` and the
     commit messages, and stage `packages/protocol/CHANGELOG.md` with the other doc files.
   - A version bumped but never tagged is NOT a gap. See
     `.claude/rules/protocol-release-parity.md` for why the tag is the line.
5. Run the tests that read the edited docs: `git grep -l "<doc file name>" -- tests/unit` for each,
   plus `okf-docs-conformance`, `docs-path-citations` and `writing-style-characters`. Do not match on
   `docs/` alone: on v0.74.0 that picked 166 files, and at full worker count four tests failed that
   passed with `--maxWorkers=50%`. Write the run's whole output to a file. On v0.76.0 two tests in
   `error-reporting-remote-behavior.test.ts` failed once at 50% and passed on every later run, and
   only the tail of the failing run had been kept, so its cause could not be read.
6. Stage the changed doc files (e.g. `git add docs/<changed-doc>.md`). They ride into the
   release commit in Step 4.
7. Report what was fixed: list the changed doc files. A large doc pass folded into the
   version-bump commit is expected and desired - do not treat it as scope creep.

## Step 1.6 - Refresh translated READMEs

Runs after Step 1.5 has applied its edits, since the audit may change README.md. Each
`i18n/README.<locale>.md` is a machine translation stamped with the README.md blob it came from, and
feature commits edit README.md without touching them. This step brings every stale one up to date.
It never skips.

1. Run `Push-Location <main>; node scripts/i18n/translate-readme.mjs --stale`. On Windows, an npm
   install of Claude Code puts only `claude.cmd` on PATH, so when the script says it cannot start
   the Claude CLI, re-run with `--cli <path to the claude executable>`.
2. **Exit 0:** it prints one line saying which translations it refreshed, restamped, or found
   current. Keep that line for Step 7.
3. **Any other exit:** stop the release and report the problems it printed per locale. The script
   writes nothing unless every stale translation passes its checks, so the tree is as it was and a
   retry's clean-tree check passes. Never release around it.
4. Run `Push-Location <main>; npx vitest run tests/unit/readme-translations.test.ts`. A failure
   stops the release the same way.
5. Stage them: `git -C <main> add README.md i18n`. They ride into the release commit in
   Step 4.

`docs/contributing/translations.md` explains the stamp and why no gate fails on a stale
translation between releases.

## Step 2 -- Version Bump

**Skip this step entirely if this is a first release** (no previous tags, so Step 0's first-release check elected to tag the current version as-is).

Run: `npm version <patch|minor|major> --no-git-tag-version`

This updates both `package.json` and `package-lock.json` without creating a git commit or tag (we do that manually in later steps).

Also bump the launcher package to the same version:

Run: `npm version <new-version> --no-git-tag-version -w packages/launcher`

(Use the exact new version number, e.g., `npm version 0.2.0 --no-git-tag-version -w packages/launcher`)

Read the new version from `package.json` and `packages/launcher/package.json` to confirm both match.

**Do not bump `packages/protocol`.** `@kangentic/protocol`'s version is deliberately decoupled
from Kangentic's own -- it ships on its own cadence via the separate `/release-protocol` skill
and `publish-protocol.yml` workflow, not this one. See that skill for details.

## Step 3 -- Generate Changelog

Run `scripts/release-changelog.mjs` in main, with the tag Step 0 captured and the new version:

`Push-Location <main>; node scripts/release-changelog.mjs <previousTag> <X.Y.Z> --write`

- **`<previousTag>` is Step 0's value.** Step 0 already applied `--match "v*"`, which is what keeps
  a `protocol-v*` tag from starting the range in the middle of the desktop release. Never run a
  fresh `git describe` for it.
- **What it writes.** It reads `<previousTag>..HEAD` from the checkout it lives in, sorts each
  commit by its conventional prefix (Breaking Changes for a `!` or `BREAKING CHANGE`, then
  Features, Fixes and Other, with a keyword fallback for a subject that has no prefix), strips the
  prefix, and inserts the entry after the `<!-- releases -->` marker in CHANGELOG.md's existing
  shape.
- **What it leaves out.** `/code-review` bookkeeping: a commit whose only change is
  `docs/audits/code-review-fanout-audit.md`, and a single-parent commit that changes nothing, which is
  how a pass's Refuted and Decisions ledger rides. They were 22 of v0.48.0's 136 commits and tell
  a reader nothing about the release. It also drops a trailing `(#N)` from a subject: on our rebase
  merges that is a board task number, which must never reach the public changelog (v0.71.0 printed
  two before the script did this). It drops a trailing "for task N" for the same reason (v0.72.0
  printed two).
- **What it prints.** The entry, then one line with the count per section and how many commits it
  skipped, zero included, then each skipped commit's hash and subject, then a `names a board task` line for each entry that
  still has a task number in its text, a bare `#N` included. Take that number out of CHANGELOG.md by
  hand, saying what it stood for from the commit's body: it is the one edit to a written entry. Read the skipped list: a wrong skip
  removes a line from a public changelog, and the list is the only place it shows. Keep the summary
  line and the list for Step 7.
- **Exit 2 means nothing was written.** The causes are a missing marker, an entry already there for
  the version, an empty range, and a bad argument. Fix the cause and re-run it. Never type the
  entry by hand.

Leave off `--write` for a dry run that prints the same output and writes nothing.
`tests/unit/release-changelog.test.ts` pins the sorting, the skip and the insertion. A fresh fork
with no tag passes its root commit (`git rev-list --max-parents=0 HEAD`) as `<previousTag>`. The
range starts after that commit, so the entry leaves it out; say so in the Step 7 report.

## Step 3.5 -- Generate Release Notes

Generate a concise, user-friendly summary for the GitHub Release draft body. This is separate from the CHANGELOG -- the CHANGELOG is the full technical log, while release notes are a brief summary for end users.

1. **Use the entry Step 3 printed**, but rewrite its lines in plain language:
   - Strip conventional commit prefixes (`feat:`, `fix:`, etc.)
   - Remove commit hashes
   - Rewrite terse commit subjects into clear, user-friendly descriptions
   - Merge related commits into single bullet points where appropriate (e.g., three commits that all improve the same feature become one bullet)
   Then collect the notes authors wrote themselves. Run
   `git log <previousTag>..HEAD --grep="^Release-Note:" --format="----%n%h %s%n%b"` (no tag: drop the
   range), and take every body line that starts with `Release-Note:`, plus any lines that follow it
   up to the next blank line. The `----` and `<hash> <subject>` lines only say which commit a note
   came from. Each note is a user-facing sentence for a change its subject undersells, such as
   something that switches off for some users.
   Put each in its section with its meaning kept, and fold it into the bullet for the same change
   rather than listing the change twice. The line is the only way such a note reaches this file,
   since the entry Step 3 printed is built from subjects only.

   Read the bodies, never `%(trailers:key=Release-Note)`. Git parses trailers from the last
   paragraph only, and an author who puts the note above a blank line and the `Co-Authored-By`
   line has written a paragraph git does not read as a trailer. v0.60.0's one note (`9098fbab`,
   the Windows signature timestamp) had that shape, and the trailer query returned nothing.
   **Fixes from error reports.** A commit whose body names a Sentry shortId (`DESKTOP-`) is a fix
   for a failure users hit. When it also carries a `Release-Note:` line, that line is the symptom
   in the words the user saw ("Restart to update did nothing on Linux computers without a graphical
   password prompt"), and it becomes an ordinary Fixes entry worded from it. Never write the
   shortId into the notes: nobody outside the team can open it. A `DESKTOP-` commit with no
   `Release-Note:` line only improved diagnostics (a tag, a breadcrumb, a count) and goes in Other
   with the rest of the under-the-hood work. There is no separate section for these fixes: they
   are fixes.
2. **Group into the changelog's sections, in the changelog's order.** The app's Updates page
   renders these notes in exactly these sections, with a count each, so the headings are fixed
   (`src/renderer/components/updates/release-notes-sections.ts` reads them):
   - `## Breaking changes`: only if applicable.
   - `## Features`: features and enhancements.
   - `## Fixes`: fixes a user would notice.
   - `## Other`: everything else, in user words: reliability, diagnostics and error reports,
     docs, tests, release tooling. Fold related commits into a few lines a user can read ("Error
     reports from a crashed Browser pane say what the page was doing"); never paste commit
     subjects.
   - Omit any section that has no entries.
   - Close every `<!--` comment. A line that opens one with no `-->` after it hides the rest of
     the notes, on the Updates page and on GitHub.
3. **Link what shipped each entry.** Every entry ends with the number of what shipped it, as
   a Markdown link: `([#123](https://github.com/Kangentic/kangentic/issues/123))` for an issue,
   `.../pull/123` for a pull request. The number is the closing issue when the PR closed one (a
   fix from error reports whose issue the /sentry sweep opened), otherwise the PR itself. The
   closing issue goes only on the entry it describes. Another change that rode the same PR links
   the PR: v0.67.0's PR #1019 closed #1017, an SSH fix, and also carried an unrelated Changes view
   fix, which links #1019. An
   entry folded from several PRs lists each: `([#120](...), [#124](...))`. The Updates page renders
   the notes as Markdown and links nothing on its own, so write the link; the GitHub Release
   page shows the same text.
   - Our merges are rebase merges, so a commit subject carries no `(#N)`. Find each commit's PR,
     one Bash call per commit:
     `gh api repos/Kangentic/kangentic/commits/<sha>/pulls --jq ".[0].number"`
     then its closing issue:
     `gh pr view <number> --repo Kangentic/kangentic --json closingIssuesReferences --jq ".closingIssuesReferences[0].number"`
     A range of thirty or more commits can loop in one PowerShell call instead. Put each `--jq` in
     single quotes there: PowerShell drops the inner double quotes of a query written as above,
     and `gh` then refuses it with "accepts at most 1 arg(s)".
   - A commit with no PR (a `/merge-back` direct push) links the commit itself, by its 7-character
     short SHA: `([a1b2c3d](https://github.com/Kangentic/kangentic/commit/<full sha>))`. An entry
     with both a PR and a direct-push part lists the PR first, then the commit. Link the commit
     that made the change, not a review, test or docs follow-up.
   - Take the number only from these two answers, never from a board task: a board task number
     looks the same and must never appear in anything public.
   - A lookup that fails is reported, never silently dropped (`.claude/rules/release-gates-fail-loudly.md`):
     list the entries left without a number in the release report, with the error.
4. **Write the release notes** to `RELEASE_NOTES.md` at the repo root using the Write tool:

```markdown
## Features
- Dark mode support ([#118](https://github.com/Kangentic/kangentic/pull/118))
- Desktop notifications for background tasks ([#121](https://github.com/Kangentic/kangentic/pull/121))

## Fixes
- Restart to update did nothing on Linux computers without a graphical password prompt. ([#998](https://github.com/Kangentic/kangentic/issues/998))
- Fixed crash when opening an empty board ([#124](https://github.com/Kangentic/kangentic/pull/124))
- Fixed the release notes link on the Updates page ([a1b2c3d](https://github.com/Kangentic/kangentic/commit/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678))

## Other
- Error reports from the updater say which install step failed. ([#130](https://github.com/Kangentic/kangentic/pull/130))
```

5. **Check the file against the notes before Step 4.** Run point 1's `Release-Note:` log again and find
   each note's meaning in the file, one by one. A commit can carry a note for a second change, and
   the tag freezes the file. v0.73.0's first draft had dropped one whole note and half of another.
6. This file is committed in Step 4 and used by CI to populate the draft GitHub Release body automatically.

## Step 4 -- Commit

1. Stage the changed files: `git add package.json package-lock.json packages/launcher/package.json CHANGELOG.md RELEASE_NOTES.md`
   (If this is a first release with no version bump, only stage `CHANGELOG.md RELEASE_NOTES.md`)
2. Write the commit message using the **Write tool** to `.kangentic/COMMIT_MSG.tmp` (a
   main-checkout path). The post-commit hook deletes it after each commit, so Write it fresh:
   ```
   chore(release): vX.Y.Z
   ```
   Add the session's attribution lines below the subject if the harness asks for them.
3. Commit: `git commit -F .kangentic/COMMIT_MSG.tmp`

## Step 5 -- Tag

Run: `git tag -a vX.Y.Z -m "Release vX.Y.Z"`

## Step 6 -- Push

Run these sequentially:

1. `git push origin main` -- push the release commit
2. `git push origin vX.Y.Z` -- push the tag (triggers `release.yml` workflow)

**If either push fails**, report the error and stop. Do not force-push.

## Step 7 -- Report

Summarize the release:

- Version: vX.Y.Z
- Tag: vX.Y.Z
- Commits included: N, and the review-record commits Step 3 left out (its summary line and the
  list under it)
- Changelog entry: show the generated entry
- Translated READMEs: Step 1.6's outcome line
- **Release notes:** Read `RELEASE_NOTES.md` and display the contents. Tell the user: "These release notes will be applied to the draft GitHub Release automatically by CI."
- GitHub Actions: link to `https://github.com/Kangentic/kangentic/actions`. The tag push triggers the Release workflow, which creates ONE draft Release, builds all five targets into it (Windows x64, macOS arm64 and x64, Linux x64 and arm64), rebuilds the macOS update feed for both arches, verifies the asset manifest, and then publishes it automatically.

**Watch the run before opening anything.** Get the run id with `gh run list --repo
Kangentic/kangentic --workflow=release.yml --limit 1 --json databaseId,headBranch`, and check that
`headBranch` is the new tag: right after the push the newest run listed can still be the previous
release's, so ask again until it is not. Then wait on it with `gh run watch <runId>
--repo Kangentic/kangentic --exit-status` (run it in the background; it takes about an hour and a
quarter, longer when a macOS leg waits for a runner). The release is published and on npm after
30 to 45 minutes. The rest is `deploy-demo`, which shoots the poster set, smoke-tests the demo and
compares every poster to its live frame on Windows, macOS and Linux. Only when all of that passes
does it deploy the demo, its posters and the README's board images together. `attach-posters` then
puts the poster zip on the release. While other jobs of the run still go, `gh run view --log-failed`
refuses with "logs will be available when it is complete". A finished job's log is there already:
write `gh api --allow-escape-sequences repos/Kangentic/kangentic/actions/jobs/<jobId>/logs` to a
file in PowerShell and search it. Without that flag `gh` refuses a log with color codes in it and
the file is empty.

**Then** verify the end state rather than trusting the exit code, and only after that give the
user the link `https://github.com/Kangentic/kangentic/releases`. Never open it with `start`: a
release card runs while the owner works, and a browser window taking the foreground interrupts
them.

- `gh api repos/Kangentic/kangentic/releases/tags/vX.Y.Z --jq '{draft, asset_count: (.assets | length)}'` must report `draft: false` and 21 assets: the 20 build assets `scripts/release-assets.js` lists (18 from the desktop builds, 2 host program archives from `build-host`), plus `demo-posters-X.Y.Z.zip` from the `attach-posters` job, which runs after the demo is live. 20 means the demo did not ship ("When the demo did not ship" below) or that job failed; read its log.
- `npm view kangentic version` must report the new version.
- `gh api repos/Kangentic/homebrew-tap/contents/Casks/kangentic.rb --jq .content` decodes (base64) to a cask at the new version.
- `node scripts/demo-refresh.mjs live X.Y.Z-r0` must exit 0. Run it with a 600000 timeout: it waits up to 9 minutes, and GitHub's cache can hold the old demo for 10, so run it a second time before calling it a failure.

**Then tag the demo and clear the old branch.** The release's own demo is revision 0:
`git tag -a demo-vX.Y.Z-r0 "vX.Y.Z^{commit}" -m "Web demo X.Y.Z r0"` and
`git push origin demo-vX.Y.Z-r0`. A later `/demo-workflow rollback` goes back to this tag, so it is
made only after the live check. Then list `git ls-remote --heads origin "refs/heads/demo/*"
"refs/heads/demo-candidate/*"`. For a `demo/<older version>`, delete it with `git push origin --delete
demo/<older version>` when its tip carries a `demo-v` tag (`git tag --points-at
origin/demo/<older version>`), which keeps every commit reachable. Report one whose tip has no tag, and
leave it. Delete a `demo-candidate/<older version>` too: it only ever holds copies.

A red `bump-homebrew` does not mean a failed release: the release is live and stands. Fix the cause, then repeat only that job with `gh run rerun <runId> --repo Kangentic/kangentic --job <jobId>`. That is safe because the job is idempotent, and it does not contradict the "Not `--failed`" warning below, which covers a draft that failed to publish.

### When the demo did not ship

A failed `dispatch-ref`, `shoot`, `smoke`, `gate` or `assemble` job under `deploy-demo` skips its
`deploy`, and `attach-posters` with it. Read which `deploy-demo /` job failed first. The app release
is live and stands. The previous demo, its posters and the README images are still up together, so
nothing is broken for a visitor. But kangentic.com's `/sync-release` waits for this version's demo and
poster zip, so repair it before that starts.

1. **No runner, or an outside service that dropped the connection.** The job has no steps, or its error
   names the service. Once the run has ended, `gh run rerun <runId> --repo Kangentic/kangentic
   --failed` runs it and the skipped jobs again. Wait on the same run id.
2. **A frame differs from its poster.** The gate's log names the scene, scale and OS on the line
   `differs from its poster`, and `gh run download <runId> --repo Kangentic/kangentic -n
   poster-gate-<os>-<shard> -D <new folder>`, for example `poster-gate-windows-latest-1`, gets the
   frames. Open the `.diff.png` before you say what it means. A scene that fails only at 1.25x and
   1.5x, on its retry too, with a different wrap and nothing else, is a `fractional-wraps` known
   difference. Its fix is an entry in `GATE_KNOWN_DIFFERENCES`
   (`tests/captures/helpers/poster-gate.ts`) and in the list in `demo/README.md`, "The poster gate".
   Anything else is a scene or a mask to correct.
3. **A scene never reported ready.** The gate's log says so and quotes the frame's error card, and the
   uploaded frame ends in `.not-ready.png`. A retry that passed does not clear it: the scene can fail
   the same way for a visitor. Find the race and fix it. On v0.77.0 `artifacts-canvas` did this once, on
   macOS at 1.5x. Its boards post their height from inside sandboxed frames, and Chromium renders no frame
   for one out of view, so a board that loads before its first layout can stay silent. Sixty repeats on
   Windows all passed. What showed it was the built demo with one board's box held back after its load
   (`page.route` over the board files), which is faster than hoping for the timing.
4. **A smoke test or the shoot itself failed.** Fix what its log names.
5. **`dispatch-ref`, `assemble` or `deploy` failed.** Its `::error::` line says why and what to
   do. A `deploy` that says another demo is live now is right to stop, and a re-run stops there again.

A fix for 2, 3 or 4 is a commit, and the release tag cannot take one, so it ships as revision 1. Stop and
tell the user the scene, the cause and the fix, and go on when they agree:

1. Land the fix on main. A clean push goes through `/merge-back`. Anything under `src/` takes its own PR,
   so the question to the owner names its merge too.
2. Build `demo/X.Y.Z` from `vX.Y.Z` in a throwaway checkout, with the landed commit cherry-picked by
   `-x`, and push it. The commands are in `.claude/skills/refresh-demo/SKILL.md`, "The scratch
   checkout".
3. Publish it, check it and tag it as that skill's step 8 says: `ref=demo/X.Y.Z`, `publish=true`,
   `live X.Y.Z-r1`, tag `demo-vX.Y.Z-r1`. There is no r0 tag, because r0 was never live.
4. Put a copy of the poster set on the release. kangentic.com reads the deployed set that `scenes.json`
   names, and its release gate checks for this asset: `gh run download <runId> --repo
   Kangentic/kangentic -n demo-poster-zip -D <new folder>`, then `gh release upload vX.Y.Z
   <new folder>/demo-posters-X.Y.Z.zip --repo Kangentic/kangentic`.

The release then has its 21 assets.

Opening the releases page while the builds are still running is what caused the v0.39.0 failure
below, so the order here is the guard, not a preference: it puts a draft and a Publish button in
front of a human for the ten minutes when clicking it does the most damage.

**Never publish the draft by hand.** Publishing is automatic once
`scripts/verify-release-assets.js` confirms the tag resolves to exactly one release carrying all
20 expected build assets, with a `latest-mac.yml` that lists both macOS zips. So a release still sitting as a draft after the workflow finishes means that
gate FAILED, and the draft is presumed incomplete. Clicking Publish in the GitHub UI bypasses the
only check that stands between a partial release and every user's auto-updater, which is exactly
how v0.35.0 shipped macOS-less. Read the `publish-release` job log, fix the cause, and re-run the
workflow instead. The same job's first steps also leave the release a draft when they fail.
`scripts/merge-mac-update-feeds.js` rebuilds the one `latest-mac.yml` both arches update from,
hashing both arches' zip and dmg on the release; publishing past it leaves one arch's Macs with no
update, or moves Apple silicon onto the Intel build. `scripts/patch-mac-update-info.js` writes `minimumSystemVersion` into
that feed; publishing past it would auto-update Macs below the macOS floor into a build that will
not open.

Publishing it EARLY, while the builds are still running, is the worse half and is how v0.39.0
first shipped empty. electron-builder uploads only into a draft: handed a published release it
skips every artifact with `existing type not compatible with publishing type` and the builds
still exit 0, leaving a published release carrying nothing. `create-draft-release` now fails the
run in seconds when it finds that state, but the recovery is still manual: `gh release delete
vX.Y.Z --yes` (the tag survives), then a FULL re-run with `gh run rerun <runId>`. Not
`--failed`, which re-runs only the failed job and leaves the other platforms' assets unbuilt.

A build leg no runner took is the opposite case, and `--failed` is its fix. The leg has no steps,
its annotation reads "The job was not acquired by Runner of type hosted", the run ends `failure`,
and `publish-release`, `publish-npm`, `deploy-demo` and `attach-posters` are skipped, so the release
stays an unpublished draft holding the other legs' assets. `gh run rerun <runId> --repo
Kangentic/kangentic --failed` builds that leg into the same draft and runs the skipped jobs after
it. Wait on the same run id again. v0.68.0's `macos-latest` leg was cancelled this way with 16
assets in the draft, and its rerun published all 21.

A leg that failed because a service outside the repo dropped the connection takes the same
`--failed`. Read the leg's log first: the error must name the service, and the steps before it must
have passed. On v0.73.0 `macos-26-intel` failed in "Build and publish" with `Failed to notarize via
notarytool` and `HTTPClientError.connectTimeout`, Apple's upload bucket not answering, while
`macos-latest` got no runner. One rerun passed both. GitHub reruns nothing until the whole run has
ended, so wait for the other legs first.

A leg can also hang on a runner that stopped answering. When one is still going long after the
others, read its steps (`gh run view <runId> --repo Kangentic/kangentic --json jobs`). `npm ci` takes
one to two minutes on `macos-26-intel`. On v0.76.0 it sat there for 36, and the leg's own limit is 90.
Once every other leg has finished and the release is still a draft, end the run with `gh run cancel
<runId> --repo Kangentic/kangentic`. That runner ignored the cancel for over seven minutes, and
`gh api -X POST repos/Kangentic/kangentic/actions/runs/<runId>/force-cancel` ended it. Then
`--failed` as above: the leg got a new runner at once and the run published all 21 assets. Never
cancel while another leg is uploading or after `publish-release` has started.

## Step 8 -- Mark the Sentry issues this release fixes

Runs only after Step 7's end-state verification. The Sentry release `Kangentic@X.Y.Z` is created by
the bundler plugin during the CI build, so it does not exist before then and nothing here can be
done earlier.

The marker must name the release that CARRIES the fix. Naming the release an issue was last seen on
reopens it on exactly the builds that legitimately lack the fix. Read
`.claude/skills/sentry/SKILL.md` and follow its "Auth" and "Resolution markers" sections for the
token, the request bodies, and the traps; do not re-derive them here.

1. **Derive the candidates:** Run
   `git log <previousTag>..vX.Y.Z --grep="DESKTOP-" --format=%H%n%B`, where `<previousTag>` is the
   value Step 0 captured and `vX.Y.Z` is the tag Step 5 created. Do NOT re-derive `<previousTag>`
   here. Step 5 has already tagged this release, so a fresh `git describe --tags --abbrev=0
   --match "v*"` now returns the NEW tag and the range comes back empty. That is the one silent
   failure this step has, and an empty range reads exactly like a clean run. Collect every shortId
   the commit subjects and bodies name. A list may carry the prefix on its first id only
   ("DESKTOP-3Q, 67, 6B, 4Q, 89" on v0.75.0), so read the bare ids after it too.
2. **Sort the candidates mechanically, then act without asking.** The scan produces candidates, not
   answers, because a commit body cites shortIds it does not fix. Read each candidate's issue
   payload first, both its `status` and its newest `set_resolved_in_release` activity entry: a
   commit body on its own cannot tell you whether an issue is already resolved somewhere else. Then
   sort into exactly three buckets and do not deliberate past this:
   - **Currently `unresolved`, and a commit in this range states that it fixes the issue.** Mark it.
   - **Currently `unresolved`, but the commit names it only as context or prior art.** Skip it and
     say so in the report. Getting this one wrong is self-correcting, because a later event on a
     newer release reopens the issue.
   - **Already `resolved`, whatever the commit says.** Never write to it. Report its current
     marker, and say so explicitly when that marker names a release that predates the fix, because
     that is the one case a human has to act on and nothing else in this step surfaces it.

   That third rule is what replaces the old confirmation prompt, and it is strictly safer than the
   prompt was. The failure this step exists to prevent is re-marking an already-resolved issue to
   the version being shipped, which reopens it on exactly the builds that legitimately carry the
   fix: `b653463d` names DESKTOP-C, whose fix shipped in v0.39.0. Every instance of that bug is a
   write to an issue that was already resolved, so refusing those writes removes the bug outright
   rather than asking a human to catch it.

   The cost is that a wrong marker written by the GitHub integration, which resolves an issue
   without being asked when a merged PR names a shortId, gets reported rather than corrected.
   Correcting one takes two ordered writes rather than one, per the sentry skill's "Four things
   bite" item 1. That makes it a deliberate act and the one part of this step genuinely worth a
   human, so it does not belong on the unattended path.
3. **Mark each issue in the first bucket** against `Kangentic@<the version just shipped>`.
4. **Verify, then say which way it went.** Read each issue's newest `set_resolved_in_release`
   activity entry back, because `statusDetails` alone cannot confirm a write landed. Then report
   the outcome in one line, including the empty ones: "no Sentry shortIds in this range", or "403
   on the resolve PUT, these issues are unmarked: ...". Per
   `.claude/rules/release-gates-fail-loudly.md`, a step that guarantees something says which way
   it went.

**This step never fails the release.** It runs after the release is already published, so its only
failure mode is a report. Do not stop the flow, do not retry in a loop, and do not roll anything
back.

## Allowed Tools

Use `Read`, `Glob`, `Grep`, `Bash` (for `git`, `gh`, `npm`, `npx`, and `curl` commands), `Write` (for the commit message temp file and `RELEASE_NOTES.md`), and `Edit` (for the Step 1.5 doc fixes). Step 3's changelog script runs through `PowerShell` in main, like the other cwd-sensitive commands "Where this runs" lists.

`gh` carries the entire GitHub half of the release: the symbol-secret check and the leftover-release
check in pre-flight, and every Step 7 call that watches the run and verifies what was published.
The pre-flight run sweep (`node scripts/sweep-orphan-workflow-runs.mjs`) runs through `PowerShell`
in main, and its own `gh` calls, the run deletes included, go through the user's `gh` login.
Without `Bash(gh:*)` the release can still tag and push, which is the worst possible failure shape,
because it ships the build and then cannot confirm what it shipped.

Step 8 uses two of those grants: `PowerShell`, for the sentry skill's Windows request pattern,
which chains with `;` and so cannot go through `Bash` under `.claude/rules/bash-single-command.md`;
and `Bash(curl:*)` for its macOS and Linux form. Without those grants Step 8 cannot make a single
Sentry request. It reaches the sentry skill's instructions with `Read`, which is already granted,
rather than by invoking the skill.

**CRITICAL: No chained commands.** Every Bash call must contain exactly ONE command. Never use `&&`, `||`, `|`, or `;`. Use `git -C <path>` for git commands in another directory -- never `cd <path> && git ...`.
