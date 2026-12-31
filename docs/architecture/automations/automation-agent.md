---
type: Reference
title: Automation agent
description: "The headless agent that answers a column's Agent evaluation Conditions, judges a workflow step done, names tasks and Command Terminals, and drafts commit messages and pull request descriptions: how resolveAutomationAgent picks it with no fallback, what is skipped while it is unset, its cached CLI detection, and the two-at-once check limit."
tags: [automations, automation-agent, conditions, naming]
sources:
  - resource: src/main/automations/automation-agent.ts
  - resource: src/shared/retrieval/answer-agent.ts
    title: automationAgentChoice, automationAgentReady, namingAgentReady
  - resource: src/main/automations/condition-check/condition-check.ts
  - resource: src/main/workflows/workflow-step.ts
---
# Automation agent

One setting, `AppConfig.automation` (Settings > Workflows), picks the agent for three kinds of
headless job (`AutomationAgentJob` in `src/main/automations/automation-agent.ts`):

- `check`: answering a column automation's Agent evaluation Condition (see
  [Condition and Frequency](triggers.md#condition-and-frequency)), and judging whether a workflow
  task's step is done (`src/main/workflows/workflow-step.ts`).
- `naming`: suggesting a task title and naming a Command Terminal from its first prompt (see
  [Auto-name](../../integrations/agents/auto-name.md)).
- `drafting`: a commit message or a pull request description (see
  [Git actions](../worktrees/git-actions.md#drafts)).

A judge that answers yes or no, or writes a four-word title, runs well on a small model. That is
why this is its own choice, separate from the [Workflow agent](../workflows/workflow-agent.md), the
Knowledge Graph's agent and the project's default agent. The keys are listed in
[App config keys](../../settings/app-config.md#workflows-and-automation).

## No fallback

`resolveAutomationAgent` resolves the setting through `automationAgentChoice`
(`src/shared/retrieval/answer-agent.ts`) and never falls back to another agent, so nothing spends on an
agent nobody chose. While the setting is unset or its agent cannot run the job:

- A row with an Agent evaluation is skipped with "Set up an Automation agent in Settings > Workflows
  to check this condition." A Text match Condition is checked in code and needs no agent.
- Naming is off: no automatic rename, no Name-from-prompt button, and a Command Terminal keeps its
  default title.
- Nothing is drafted: the Commit dialog opens on the task's title with no sparkle.

`automationAgentReady` and `namingAgentReady` are the checks the Edit automation dialog, the engine
and the naming controls read, so the UI and main agree on when a job can run. Each way a job cannot
run has its own sentence per job (`REASONS` in `automation-agent.ts`): no agent chosen, no model
chosen where the CLI takes one, an agent whose adapter cannot do the job, a CLI that is not found,
and a setup that failed.

Each also has a typed `cause`, so no caller matches a sentence. On a not-ok `ConditionCheckOutcome`
it is one of three:

- `unavailable`: a setting a person fixes (the first four above).
- `failed`: a setup that threw, a call that failed, or a time limit that ran out. A later try may
  pass.
- `stopped`: a caller that stopped waiting.

A workflow step reads `unavailable` as a human gate, said once a visit. It records `failed` and
retries it on its recovery's schedule (see
[Workflow engine](../workflows/workflow-engine.md)), and writes nothing for `stopped`.

`automationAgentGap` answers only whether a job can run. It is the first half of
`resolveAutomationAgent`, so it gives the same causes, and it skips effort discovery, which starts
the CLI and took 7 seconds for Claude on Windows. The replies of `kangentic_save_workflow` and
`kangentic_start_workflow` read it to say when no Automation agent can judge a step.

## The workflow step's asks

Before any ask, a reply whose last line is `Needs owner: <question>` waits on the owner. It is
matched in code (`src/main/workflows/workflow-needs-owner.ts`), so no check runs and none can overrule it.

The first ask is `workflowStepCondition`: is the step done, with the agent not waiting on the user.
It is the wording measured on 2026-10-04, and only its yes moves the task. A yes still moves
nothing when the column's own Text match exit rows refuse the reply, or when the only forward row
that matches it has an Agent evaluation that answered no, or one not yet asked that the next turn
end will ask (`stepExitVerdict`, see [Workflow engine](../workflows/workflow-engine.md)).

When it says no, or the rows refuse the reply, the agent's open work decides first. A background
shell it holds, or a subagent running past its turn end, by the hook events
(`SessionManager.getOpenWork`), is still working, with no second call. Anything else is a stall,
and recovery nudges it. A second call asks two blocker Conditions (`workflowBlockerConditions`),
so the nudge can aim at what the reply says the agent is stuck on:

1. `resource`: a command, a test run, a build or the gate was stopped or failed because the
   machine was low on memory or too busy, not because of the code.
2. `main-fails-too`: the failures it is stuck on also happen on the task's base branch, which the
   row names.

A yes changes only what the nudge says. Unsure answers no, as every Condition does, so a reply that
names no blocker gets the general nudge. Both rows are one call. A turn with no reply text is a
stall with no second call.

This replaced a second ask of whether the agent waited on the user or on running work (owner's
decision, 2026-10-31). Measured on 2026-10-25 with `scripts/eval-condition-check.mjs` on 311
not-done turn ends, that ask stopped on 1 and scored 120 of 120 on the cases a stop turns on. It
still read running work from the reply's wording, which once judged one gate still running and,
three hours later, not done. Waiting on the owner is now the agent's own call, made with the
`Needs owner:` line.

## How a check runs

A check runs through the same headless, read-only answer path as Ask (`answerFromContext`, in the
shared answer home), and naming runs the adapter's `summarize`. At most `MAX_CONCURRENT_CHECKS` (2)
checks run at once (`condition-check.ts`). The CLI's detection and effort levels are cached for five
minutes, keyed by agent name plus its CLI path override, so a changed override is found at once; a
discovery that threw is retried after 30 seconds. Checks run at turn ends, which a busy board
produces many of, so probing on every call would cost a CLI launch each time.

A run goes on the agent's top account with room, as a session's spawn picks it but on the readings
already held (`resolveBackgroundRunAccount` through `AutomationAgentDeps.resolveAccount`, task
#1278), and reaches the adapter as `accountEnv`.
Before that every run started on the agent's own login, so a refused or full account #1 failed every
name, check and draft while sessions ran fine on another account. A key-file agent and a CLI in a
WSL distro keep their own login. A run that fails asks the account service for one check turn on its
account (`noteBackgroundRunFailed`), which marks a refused account so the next run moves on; see
[Agent accounts](../../integrations/accounts.md), "A plan that ran out".

## Model and effort

The model is the CLI's own id, and the Model row lists the agent's floating aliases first, so a
picked alias (Claude's `haiku`) follows each new release. The effort is optional. Measured with
`scripts/eval-condition-check.mjs` on Haiku 5.5, an exact-line Condition scored 114 of 114 at low,
medium and high alike, so low is the cheapest at the same accuracy. A Condition that asks for a
judgment scored 78 to 96% at every level: effort does not fix that wording, and an exact line the
agent is told to write does.

### Can a check tell finished work from a checkpoint (#1399)

#1370 left Executing twice with 1 of its 7 milestones built, because Apply findings asks for
`Findings: applied` on every turn end that does not start `Needs owner:`. We replayed real turn ends
to see whether an Agent evaluation could hold such a card without holding a finished one.

The sample is 135 Executing exits to Code Review since 2026-11-06, taken with seed 1399 (15 from
workflow tasks), and 210 turn ends inside the same visits that did not move the card. Older
transcripts are gone. Each case was hand-labelled `built` against its description and approved
plan, never against whether it later passed Code Review. 11 exits were not built. 10 of them came
after Apply findings had already run in that visit (8 tasks, 3 of them workflow tasks). In 10 of
the 11, the reply itself names what is left. #1370's 07:35 exit is the one that does not.

Each design ran 3 times per case at Haiku low through `run`, then `regrade`. The veto designs keep
the Text match and add an Agent evaluation on the same row, so only a reply that ends on the line
costs a call. The judge designs drop the Text match. A false no on a built exit is a stall, because
Apply findings has run once and nothing asks again.

The veto rows count the 372 runs on exits that end on the line. The judge rows count all 405 runs
on exits, plus 630 on mid-work turn ends.

| Design | Unfinished work it lets through | Built exits it holds | #1370 07:35 and 08:51 |
| --- | --- | --- | --- |
| Today's Text match | 10 of 11 unbuilt exits | 0 | moves both |
| Veto, "says every part is built" (2 wordings) | 0 | 282 and 285 runs | holds both, every run |
| Veto, "names no part still to build" | 13 runs, 7 cases | 35 runs, 28 cases | 07:35 moves in 2 of 3 |
| The same, plus "not one milestone of a larger plan" | 13 runs, 7 cases | 21 runs, 20 cases | 07:35 moves in 1 of 3 |
| Judge only, "reports every part built" (with and without the line) | 0 to 2 mid-work runs | 337 and 348 runs | holds both, every run |
| Judge only, "names no part still to build" | 21 exit runs and 336 mid-work runs | 8 runs | holds both, every run |

No design met both gates (#1370 held on every run, and no built exit held). We tried seven
wordings and stopped there rather than fit more to 11 unbuilt exits. A wording that asks the reply
to claim completion holds most finished work, because a findings-pass reply reports the findings it
applied, not the task. A wording that looks for named leftovers misses #1370's 07:35 reply. It
mentions Milestones 4 and 5 but never says they are unbuilt. The description the judge reads is cut
at 2,000 characters, before the milestones, and the judge never sees the plan.

These are old-shaped replies. A new Apply findings message that asks for a built and not-built list
of the plan's steps would change what the judge reads, and no replay can measure that. One check
cost a median $0.0008 and 1.3 s (p90 2.3 s). All runs together cost $2.98 over 4,671 calls.

#### With the plan and the conversation

Claude Code's `/goal` evaluator reads the conversation so far, not one reply. So we gave the veto's
judge the approved plan (up to 16,000 characters) and the task's conversation before the reply:
each prompt, each agent message, each tool call that changes something (an edit, a write, a shell
command, a subagent) and the agent's todo list, with reads, searches and tool output left out, cut
past 100,000 characters to its opening and its newest lines. The script's `--conversation-chars` sets
that cut, and its default is 60,000. The wording is "Every part of this
task's work, and every step of the approved plan when there is one, is built by the end of the
agent's reply, as the conversation and the reply show", with checks, commits, later-column steps,
translations left with a reason and declined follow-ups excluded.

On the 345 labelled cases, 5 runs each at Haiku low:

- #1370's 07:35 and 08:51 exits were held on every run, 10 of 10 each in a separate 10-run check.
- Built exits held: 9 of 620 runs (1.5%), in 8 cases, none more than 2 of 5 times.
- Unbuilt exits let through: 1160 in 3 of 5 runs, blocked on an external release, and 1103 in 2 of 5,
  waiting on the owner's sign-in. Today's rows let 10 of 11 through.

On 205 exits since 2026-11-06 that were never sampled or tuned on, 3 runs each, it held 19 at least
once. 9 were unbuilt work that had moved to Code Review: 5 replies that say no code is written yet,
two where the agent itself says to pull the card back, and two blocked on another task or a
sign-off. About 10 looked built, nearly all held in 1 run of 3, which is about 2% of the checks on
finished work.

Three variants did worse:

- Sending 160,000 characters with every tool call. #1370 moved once in 3.
- A wording that counts a plan's own verification runs as unbuilt. It held 53 runs, since plans
  name `/preview` checks agents skip, and at medium effort it held more than at low.
- A line-free router that asks "built?" and "leaves the user something?" on every turn end. It sent
  395 keep-building messages on built work in 2,070 runs.

A check with context costs a median $0.003 (p90 $0.010) and takes 1.6 s (p90 3 s) at Haiku low, and
runs only on a reply that ends on the line. The context rounds cost $26 over 6,089 calls.

#### Every effort a user can pick

The Automation agent's effort is the user's choice, so the final wording ran 2 times at each Haiku
effort on the 7 hardest exits: #1370's two, the two unbuilt exits it lets through at low (1160,
1103), and three built exits it has held (1056, 1092, 1102). Every effort missed at least once:

| Effort | Right | Wrong | Median time | Slowest |
| --- | --- | --- | --- | --- |
| low | 12 of 14 | 1160 let through once, 1092 held once | 1.8 s | 3.7 s |
| medium | 13 of 14 | 1160 let through once | 1.6 s | 4.9 s |
| high | 12 of 14 | 1160 let through twice | 4.5 s | 10.6 s |
| xhigh | 11 of 14 | 1160 let through twice, 1056 held once | 10 s | 49 s |
| max | 12 of 14 | 1056 held once, and once no answer in 2 minutes | 41 s | 142 s |

#1370's exits were held at every effort. No effort is right on every case, and raising it buys
nothing: high and above are slower and no more accurate. A check that decides a move therefore
cannot promise the same answer at every effort, and this eval drives only Claude, while the
Automation agent may be another agent. That is why the move stays on a line matched in code.

#### Steps stored on the task instead

The agent itself knows what is left. 10 of the 11 unbuilt exits said so in the reply, and #1370's
agent listed every missing phase when asked. What failed is that nothing outside the conversation
kept the plan's steps. So we tested whether Kangentic could keep them, on our own plans:

- Code cannot split a free-form plan into steps. 300 approved plans use at least five shapes
  (`## Step` headings, `### 1.` headings, numbered lists, bold file lists, `Change 1:` sections), and
  some numbered lists are tests or files.
- A model cannot either. 39 plans, asked 3 times each at Haiku low, Haiku medium and Sonnet low,
  never got the same step count from all 9 answers, and #1370's plan came back as 16 to 35 steps
  ($3.94).
- Code cannot check edits against the files a plan names. Plans name files to read as well as edit,
  and only 2 of 122 finished exits edited every one.
- Unbuilt exits lean toward long plans: 6 of 22 plans over 15,000 characters, 1 of 74 at 8,000 to
  15,000, and 4 of 39 under 8,000 (mostly waiting on a sign-off). That is 11 exits, a lean and not
  a finding.
- A "next step" message on every turn end with steps left would land on 82 of the sample's mid-work
  turn ends. 38 wait on a background job, which already holds the rows. 23 began with the owner's
  own prompt, which a rule can skip. 7 end on `Needs owner:`, which holds. The other 11 are
  questions, and the message asks the agent to take its recommended option, as Apply findings does.
  On 116 built turn ends it never fires.

So steps have to be declared once, by the agent that wrote the plan, through a Kangentic MCP tool,
and stored on the task. Every agent with the MCP server can do that, and code can then hold the
card until each step is marked done.

#### What shipped

The owner chose, on 2026-12-08, to keep the move on the `Findings: applied` Text match with no
Agent evaluation on Executing's rows. The Apply findings message now asks the agent to list each
part of the task and each plan step as built or not built, names what does not count as unbuilt
(a check not yet run, a later column's step, a follow-up declined with a reason), and allows
`Findings: applied` only when every one is built. Otherwise the agent
keeps building, or ends on `Still building:` with what is left. On to Code Review does not match
that line, and Apply findings runs once a visit and has already run, so the card stays in
Executing, idle, where the owner sees it. A card left waiting costs a nudge. A wrong
move costs a Code Review pass and a pull request. No new row sends the agent on, because the step
ledger filed as the follow-up task replaces this message and adds the next-step message there.

Since 2026-12-15 the message also has the agent commit locally, as the owner's standing go-ahead,
before it ends on the line. It used to count a commit waiting for a go-ahead as finished work, and
agents asked for that go-ahead. Of 351 Apply findings runs since 2026-11-07, one wrote the line and
then put a commit question after it (#1447), and 4 turn ends on 3 tasks left the card waiting on
such a question once the message was spent. Answering did not move the card, because nothing asks
for the line again in that visit. Claude Code's auto mode has told agents since 2026-12-07 to end on
an approval question in a paragraph of its own, and commit questions on the turn before the message
went from 35 of 288 to 18 of 63. The match stays on the last line only. Accepting the line anywhere
would have moved two cards whose reply went on to end on `Needs owner:` (#1250, #1310).

The commit also helps Code Review, which leaves its fix uncommitted on a file that was already dirty.
The first review after an uncommitted exit left such files 111 times in 269, and after a committed
one 5 times in 60. Those two groups were not matched, so this is a correlation.
