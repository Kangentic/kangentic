# Contributing to Kangentic

Thank you for your interest in contributing to Kangentic! This guide covers everything you need to know to get started.

## Ideas, questions and bugs

Discussions are for discussing. Issues are concrete work: each one is a single feature or bug that someone can pick up.

Please write issues, discussions and pull requests in English, so everyone can follow them. Machine translation is fine, and you can add the original text below it.

- Feature requests start in [Discussions > Ideas](https://github.com/Kangentic/kangentic/discussions/categories/ideas). A post with several ideas is fine there. When we take an idea on, we open one issue for it and link it back to the discussion. A proposal for a feature, design, or architecture change starts here too, before any code (see [Propose before you build](#propose-before-you-build)).
- Questions go in [Discussions > Q&A](https://github.com/Kangentic/kangentic/discussions/categories/q-a).
- Bugs go in [Issues](https://github.com/Kangentic/kangentic/issues/new/choose), one bug per issue, through the Bug Report form.

## Contributor License Agreement (CLA)

**All contributors must sign a CLA before their first pull request can be merged.**

When you open your first PR, the CLA Assistant bot will post a comment asking you to sign. You sign by adding a comment to the PR. It takes about 30 seconds and only needs to be done once.

### Why we require a CLA

Kangentic is dual-licensed. The public open-source version uses the [AGPLv3 license](LICENSE), and we also offer commercial licenses for organizations that need proprietary modifications. The CLA ensures we can continue offering both licensing options as the project grows.

**What the CLA says (in plain language):**

- You grant VORPAHL LLC a perpetual, worldwide, non-exclusive, royalty-free license to use, modify, sublicense, and distribute your contribution under any license
- You retain full copyright to your contribution. You can use it however you want
- You confirm you have the right to make this grant (i.e., you wrote the code yourself or have permission)
- If your contribution includes third-party code, you must identify it and its license in the PR description

The CLA is modeled after the [Apache Individual Contributor License Agreement](https://www.apache.org/licenses/icla.pdf), which is widely used and well-understood in the open-source community. The full text is in [CLA.md](CLA.md).

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 22.14+ or 24+ (building from source; CI's test workflows run on the latest Node 24, the line Electron 45 bundles)
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and on PATH
- Git 2.26+

Every native module ships prebuilt binaries for Windows and macOS. On Linux, node-pty compiles on
install, so you need `build-essential` and `python3`; a macOS package build needs the Xcode Command
Line Tools. See [docs/contributing/developer-guide.md](docs/contributing/developer-guide.md) for the full setup.

### Setup

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

### Where the conventions live

The authoritative conventions for this codebase are [AGENTS.md](AGENTS.md) and the focused rule files
in [.claude/rules/](.claude/rules/). Each rule names how it is enforced (a CI test, an ESLint rule,
or code review). The sections below distill the human-relevant subset so you do not have to read all
of them before your first PR, but those files are the source of truth if anything here is ambiguous.

### Working with a coding agent

Claude Code and Cursor read the same instructions. Both load `AGENTS.md` (Claude Code through the
import in `CLAUDE.md`), and both load the skills in `.claude/skills/`. Cursor cannot use
`.claude/rules/` or `.claude/agents/` as written, so `npm run cursor:rules` writes a copy of each
rule to `.cursor/rules/` and of each subagent to `.cursor/agents/`. `npm install` and `npm start` run
it too, so the copies stay current without a manual step. They are gitignored: edit the file in
`.claude/`, never the copy. In Cursor, the skills load through Cursor Settings, Agents, Third-Party
Imports, "Include Third-Party Plugins, Skills, and Other Configs", which is on by default. If you
install with scripts turned off, run `npm run cursor:rules` yourself. How it fits together, and what
to check when Cursor does not load something:
[docs/contributing/agent-instructions.md](docs/contributing/agent-instructions.md).

### Project Structure

```
src/
  main/           # Electron main process
  preload/        # Context bridge (preload.ts)
  renderer/       # React UI (React 19, Zustand, Tailwind CSS 4)
  shared/         # Types and IPC channel constants
tests/
  unit/           # Vitest unit tests (fast, pure logic)
  ui/             # Headless Playwright tests (no Electron)
  e2e/            # Real Electron tests (opens windows)
docs/             # Docs as concepts by topic; start at docs/index.md
```

## Making Changes

### Branch Naming

Use descriptive branch names:
- `fix/session-resume-crash`
- `feature/multi-agent-support`
- `docs/update-architecture`

### Conventions

These are the conventions that most often need a maintainer follow-up when missed. Each notes how it
is enforced. The full set lives in [.claude/rules/](.claude/rules/).

- **Text formatting.** No em-dashes (U+2014) and no `--` used as punctuation in anything you author
  (code, comments, tests, docs, commit messages). Use a single dash for inline separators or
  restructure with a period. Em-dashes render as garbled characters on Windows consoles.
  (Enforced by a CI unit test plus review.)
- **TypeScript style.** Strict mode, no `any` types (use proper types from `src/shared/types.ts`,
  `unknown` with type guards, or generics), and full descriptive names (`currentIndex` not `curIdx`,
  `session` not `sess`). (Enforced by ESLint `no-explicit-any` and `tsc`; names by review.)
- **UI conventions.** Use the shared primitives (`Select`, not a raw `<select>`; `CountBadge`;
  `ConfirmDialog`) and Lucide React icons (no inline SVGs). Respect the font floor (default
  `text-xs`, never below `text-[11px]`). Avoid hover-only controls. Use theme-adaptive semantic
  tokens, not hardcoded colors, so the UI re-colors across all themes. Prefer visual subtraction
  over addition. Add `data-testid` attributes for test selectors. (Enforced by review.)
- **Cross-platform parity.** Code and tests must behave identically on Windows, macOS, and Linux.
  No hardcoded OS paths (use `path.join` and runtime-derived directories), pass `{ force: true }` to
  `fs.rmSync`/`fs.rm` (Windows file locking), have tests write only under `os.tmpdir()`, and avoid
  pixel-exact or bare-timeout assertions. (Enforced by a CI unit test, the Linux CI run, and review.)
- **No personal info.** The repo is public. Never hardcode usernames, emails, or home-directory
  paths; use generic placeholders like `C:\Users\dev` in tests and examples. (Enforced by review.)
- **Reuse before reimplement (DRY).** Search for an existing utility before adding a new one, and
  extract duplicated logic into a shared module instead of copying it. (Enforced by review.)
- **Bounded IPC payloads.** Cap large captured buffers (for example child-process stdout/stderr)
  before they cross IPC. Do not let an Error carry tens of megabytes; use a sensible per-stream cap.
  (Enforced by review.)
- **Docs stay in sync.** When you change an anchor source file (union types, IPC channels, DB
  migrations, adapter capabilities, or settings), update the matching docs under `docs/`.
  (Enforced by an automated doc-anchor check when the PR is opened and merged.)

### Testing

Tests run in three tiers. See [docs/contributing/developer-guide.md](docs/contributing/developer-guide.md) for the full
description of each tier and the headless mock.

- **Unit** (`tests/unit/`, Vitest, sub-second, pure logic): `npm run test:unit`
- **UI** (`tests/ui/`, headless Playwright, no Electron): `npx playwright test --project=ui`
- **E2E** (`tests/e2e/`, real Electron, opens windows): `npm run build` then
  `npx playwright test --project=electron`

Stay scoped to what you changed while iterating (run only the tests you added or touched). Before you
open a PR, the quick local pass is:

```bash
npm run lint
npm run typecheck
npm run test:unit
npx playwright test --project=ui
```

CI is the authoritative full gate (see "What to expect" below), so you do not need to run every tier
locally, especially the E2E tier.

### Commit Messages

Commit messages must follow [Conventional Commits](https://www.conventionalcommits.org/): a
`commit-msg` git hook runs commitlint with `@commitlint/config-conventional` and rejects messages
that do not conform. The same hook also refuses a message identical to the previous commit's,
unless the commit is an amend, a merge, or a cherry-pick being finished. The format is:

```
type(scope): subject
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`,
`revert`. Keep the subject short and in the imperative mood.

The scope is optional and is not checked by the hook. When you use one, prefer a scope already in use
over a new spelling of one (`agent` not `agents`, `session` not `sessions`, `db` not `database`).
These are the ones in most active use:

`agent` `session` `pty` `terminal` `command-terminal` `board` `backlog` `ui` `renderer` `ipc` `db`
`git` `worktree` `browser` `mcp` `activity` `mobile-bridge` `protocol` `settings` `changes` `pr`
`ci` `test` `e2e` `deps` `release`

The list is illustrative, not exhaustive. A new subsystem gets a new scope. Examples:

- `fix(session): resume when worktree branch is deleted`
- `feat(board): add keyboard shortcut for moving tasks between columns`
- `docs: clarify the E2E test setup`

## Propose before you build

Bug fixes and maintenance go straight to a PR. A new feature, or a change to Kangentic's design (what
people see) or architecture (how it works underneath), starts as a proposal, even a small one, so we
agree on its shape before anyone writes the code.

### What needs a proposal

A UI or UX change that:

- adds a control, panel, dialog, menu, settings tab, or title-bar item
- moves, removes, or renames something people already use
- changes how the board, a task window, or the Command Terminal lays out or behaves

Or any change that:

- adds a feature, a setting, or a concept people have to learn, or changes a default
- adds a subsystem, or changes how an existing one works (sessions, worktrees, column automations,
  the activity engine)
- changes what Kangentic stores (a database migration, a `kangentic.json` field) or what agents are
  given (an MCP tool, a hook)
- adds a runtime dependency or a background process

If you are not sure, ask in Ideas. A short question there costs less than a rewrite.

No proposal is needed for bug fixes, maintenance, docs, tests, copy fixes, spacing and alignment,
translations, or bringing code or a screen in line with the conventions above. For a
visual fix, include a before and after screenshot in the PR.

### What a proposal holds

Post it in [Discussions > Ideas](https://github.com/Kangentic/kangentic/discussions/categories/ideas),
or on the feature's issue if it has one. It needs two things:

- **The problem.** What someone is trying to do and where Kangentic falls short today.
- **The shape of the change.** For a UI or UX change, draw it on the real screen it lands on: an
  annotated screenshot, a mockup, a short clip, or a link to a design canvas. Any tool is fine.
  `npm start`, or the web demo (`npm run build:demo`, then `npm run demo:serve` and open
  `/demo/stage.html`), gives you a real screen to draw on. For anything else, describe how it works: which parts of Kangentic it touches,
  what changes for someone using it, and what it stores, migrates, or adds.

More detail helps if you have it, and can be worked out in the thread if you do not. For UI, that is
the empty and error states, the narrow window (the app's floor is 964x600), and the exact copy. For
anything else, it is the alternatives you considered.

A UI or UX change is judged against the UI conventions above and the rule files behind them:
[ui-conventions.md](.claude/rules/ui-conventions.md),
[settings-card-design.md](.claude/rules/settings-card-design.md),
[toast-shape.md](.claude/rules/toast-shape.md), and [one-tooltip.md](.claude/rules/one-tooltip.md).

A maintainer answers with a go-ahead, changes to the shape, or a reason it does not fit. The go-ahead
in that thread is the sign-off. Link it from your PR, and build to the shape that was agreed.

Maintainers hold their own work to the same bar. On our board, a feature or architecture change gets
a plan, and a UI change a design canvas, and each is signed off before any code is written.

### PRs that skip the proposal

These are still welcome. Sometimes working code is the clearest way to show an idea. Review then
starts with the shape rather than the code, and the outcome can be:

- a request to reshape it before the code is reviewed
- a maintainer reworking it on your branch
- the idea folded into a maintainer's own change, with credit to you
- a decline, when it does not fit where the product is going

None of these is a judgment of your code. A shape that changes in review usually means rewriting much
of the code behind it, and a proposal is the cheaper place to find that out.

## Pull Requests

1. Fork the repo and create a branch from `main`. For a feature, design, or architecture change,
   agree on its shape first (see [Propose before you build](#propose-before-you-build))
2. Make your changes and add or update tests for them
3. Run the quick local pass above (`lint`, `typecheck`, unit, UI)
4. Sign the CLA when prompted on your first PR
5. Open the PR once the change is ready for review. Work in progress stays on your branch until
   then, not in a draft PR. The template prompts you for What / Why / How / Tests and a short
   checklist
6. Put `Fixes #<n>` in the description for the issue it resolves, so the merge closes it

### What to expect

- Your PR must be green on all of the CI checks before it can merge: **Lint, Typecheck, Build**,
  **Unit tests (Vitest)**, **UI tests (Playwright)**, **E2E tests (Electron)**, and **cla**. Lint,
  typecheck and the build run as three steps of one check, each reporting its own pass or fail, so
  one failing step does not hide the others. The lint step runs with `--max-warnings 0`, so any
  warning fails it.
- If a check fails, push a fix and CI re-runs automatically. Contributors cannot re-run checks
  directly (that requires write access), so to re-trigger a run for a failure unrelated to your
  change (for example a flaky test), push a new commit (an empty `git commit --allow-empty` is fine)
  or close and reopen the PR. You can also ask a maintainer to re-run it.
- A maintainer may push follow-up commits to your branch for polish or hardening before merging.
  This is normal and not a reflection on your work; it is how we keep the bar consistent. A change
  that skipped the proposal can need more than polish (see
  [Propose before you build](#propose-before-you-build)).
- Small, focused PRs are easier to review and merge faster.

### Approvals and merging

A maintainer reviews your PR and, once it is approved and green, **merges it**. Contributors do not
need write access to the repository and are not expected to merge their own PRs; opening the PR from
your fork is all that is required from you.

An approval means the PR is accepted. The maintainer handles the final merge, and may push small
follow-up commits or wait to batch it into a release first. If anything was applied to your branch,
the approval is a good moment to skim it. If you want to hold the merge (more changes are coming, or
you want a different squash), just say so in the PR thread.

Repeat contributors may be given the Triage role, which lets you assign issues (see Finding Work).
Merging stays with the maintainer.

### How maintainers land your PR

You do not need to run any of this; it is just so the flow is not a mystery. Maintainers drive a PR
to green and merge it through an internal Kanban board: a Testing column runs `/pull-request` (which
pushes the branch and drives the CI checks to green, auto-fixing and de-flaking along the way), and a
Merge column runs `/merge-pull-request` (which merges the green PR). The internal board mechanics,
git worktrees, and agent skills are documented in [AGENTS.md](AGENTS.md) and are not something a
contributor is expected to set up.

### Agent-specific contributions

Kangentic supports fourteen agent CLIs, and we do not hold a subscription to all of them. Anything
that needs a live, authenticated CLI is measured where we can and recorded honestly where we
cannot, so the gaps are written down rather than hidden. If you use one of these agents daily, you
are better placed than we are to close them.

The clearest example is auto_command delivery. Kangentic confirms that an injected command actually
became a user turn, and an agent only earns the last-resort recovery (restarting the session) once
two things have been proven for it. The per-agent status, what each one is still missing, and a
step-by-step recipe are in
[docs/architecture/automations/command-injection-support-matrix.md](docs/architecture/automations/command-injection-support-matrix.md#per-adapter-support-matrix). Partial results
are welcome: measuring an agent and reporting the numbers is a useful PR on its own.

Bug reports for this area are most useful with the agent name, the task's `auto_command_state`, and
whether the session was local or remote.

## Finding Work

Anyone can work on an open issue that has no assignee. An assignee means someone already has it.

- Comment on the issue to say you are taking it, and a maintainer assigns it to you. GitHub only
  lets a maintainer assign someone who has commented on the issue or has access to the repository,
  so if you go straight to a PR, leave a short comment on the issue too.
- Contributors with the Triage role can assign an unassigned issue to themselves. A maintainer
  gives that role to regular contributors.
- Issues labeled **good first issue** are a good place to start.
- For a feature, design, or architecture change, agree on its shape first: comment on its issue, or
  start a discussion in [Ideas](https://github.com/Kangentic/kangentic/discussions/categories/ideas)
  if there is no issue yet (see [Propose before you build](#propose-before-you-build)).
- Put `Fixes #<n>` in your PR description, so merging the PR closes the issue.
- If an assigned issue goes quiet, a maintainer may reassign it.

If you work on this repo from Kangentic's own board, starting a task does the assigning for you.
When a task leaves To Do, the column's "Assign issue" automation runs
`scripts/assign-started-issue.mjs` on its linked issue, using your GitHub CLI sign-in. Triage or Write
assigns you when nobody holds the issue, Maintain or Admin assigns you in place of whoever does, and
with no role it changes nothing. It never stops the move.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Report unacceptable behavior to
support@kangentic.com.

## Questions?

Ask in [Discussions > Q&A](https://github.com/Kangentic/kangentic/discussions/categories/q-a) or comment on the relevant issue.
