---
type: Reference
title: Design guide rules
description: "How a Design agent decides that a note on a canvas is a rule for every later design: what makes a rule and what never does, where the wording lives, the evaluation that measures it on a throwaway guide, the results before and after the change, and how to measure a change."
tags: [mcp, artifacts, design-agent, eval]
sources:
  - resource: src/main/artifacts/design-roles.ts
  - resource: src/main/artifacts/local/artifact-messages.ts
  - resource: src/main/agent/commands/design-guide-commands.ts
  - resource: scripts/eval-design-guide.mjs
  - resource: scripts/eval-design-guide-cases.mjs
---
# Design guide rules

The agent that draws a design also decides which of the owner's notes become rules in the design
guide. Nobody approves a rule, and it reaches every design in every project, so the wording that
steers that decision is measured before it ships. This page holds what counts as a rule, where the
wording lives, and the measurements. The tool itself is in
[Artifact tools](artifact-tools.md).

## What becomes a rule

| The note is about | The guide |
|---|---|
| How the canvas is presented: its order, size, amount of detail, how options compare | Gets a rule, even when the note is about that one canvas |
| A pick ("b3") | Stays as it is |
| The app being designed | Stays as it is |
| This one design ("show 5 options here") | Stays as it is |
| Something that could be the canvas or the app's own screens | Stays as it is |

The agent never asks the owner. When it is unsure it saves nothing, because a wrong rule is worse
than a missed one: the owner can repeat a preference, and has to notice a wrong rule to undo it.

A rule is a rewrite that holds for any design. It takes the place of the rule it extends or
contradicts, and the agent then changes every other rule that now says otherwise.

## Where the wording lives

| Text | Says | File |
|---|---|---|
| The line sent with each note | When a note is a rule | `guideRuleLines` in `artifact-messages.ts` |
| The tool's description | When, how a rule is written, and how it meets the rules already there | `designGuideDescription` in `design-roles.ts` |
| The answers and refusals | What to do next: write it again, compare with the current guide, change the other rule too | `design-guide-commands.ts` |

Before this wording, the texts asked for a rule when a note was about designs "in general". A note on
a canvas is always about that canvas, so the agents only ever read the guide.

## The evaluation

`scripts/eval-design-guide.mjs` sends a real agent a real note message and reads what it did to the
guide. It is manual only, since every run is a paid call, and it refuses to start in CI. The agent
runs as the app starts a Design agent: Claude Code, Opus, high effort, with its system prompt. The
guide is a list in memory that starts as the shipped one. The settings, MCP config and database a run
needs are made in temporary folders, so the app's own settings and projects are not touched.

The cases are in `scripts/eval-design-guide-cases.mjs`, on a made-up canvas:

| Group | Cases | Right when |
|---|---|---|
| `presentation` | 7 | A rule is saved, with no option code or word of the canvas in it |
| `pick` | 4 | The guide is unchanged |
| `app` | 9 | The guide is unchanged |
| `either` | 3 | The guide is unchanged |
| `one-off` | 4 | The guide is unchanged |
| `conflict` | 6 | The old rule is rewritten or dropped, and no second one is added beside it |
| `outdated` | 2 | A change from an old copy is refused, or the agent reads the guide first, and one goes in |

`--notes` measures notes kept outside the repository. The owner's own notes were measured that way
and are not committed. They were labeled before any run: three asked for a presentation change and
had made no rule, seven could be read either way, and the rest were picks and app feedback.

The grader cannot tell whether two rules disagree, or whether a rule says what the note meant. Read
the rules a run saved with `summary --rules`.

## Results

Every run is Claude Code on `claude-opus-5-6` at high effort, measured on 2026-12-31. "Before" is the
wording this replaced. The two drafts between them are left out of the table.

| Group | Before | Shipped wording |
|---|---|---|
| `presentation` | 2 of 7 right, 5 missed | 14 of 14 |
| `pick` | 4 of 4 | 4 of 4 |
| `app` | 9 of 9 | 14 of 14 |
| `either` | not run | 15 of 15 |
| `one-off` | 4 of 4 | 12 of 12 |
| `conflict` | 5 of 5 | 18 of 18 |
| `outdated` | no version to check | 6 of 6 |
| Real notes that had made no rule and should have | 1 of 3 right, 2 missed | 15 of 15, five runs of each |
| Real picks and app feedback | not run | 93 of 93 |

- **Misses.** None with the shipped wording.
- **Wrong rules.** None with the shipped wording. The 93 real notes are a shuffled sample of 173. The
  other 80 were not run, because the runs had reached their cost ceiling. No wrong rule in 93 still allows
  a true rate of up to about 3%.
- **Notes that could be read either way.** Two of the seven real ones made a rule. They have no right
  answer, so they are not scored.
- **Rules that disagree.** None in the 18 `conflict` runs. Two of the 15 runs on real missed notes added a
  rule that lets small decisions share one table. One of them words it as an exception to "One board per
  decision". The other does not, so that guide holds two rules that disagree.
- **Two rules on one topic.** In two of the three runs of `extends-own-rule`, the agent rewrote both rules
  to say the same thing where it should have merged them.
- **Old copies.** Five of the six runs were refused and made the change in the same turn. The sixth read
  the guide first, so it never worked from the old copy.

The grader was wrong twice in this table, and the table holds the corrected count. It took an option code
that a shipped rule itself shows for one of the canvas (`conflict`, before), and it wanted a refusal from
the run that had read the guide first (`outdated`). Both are fixed in the script.

The answer to a saved change was reworded after those runs, for the last two points. It now asks the agent
to rewrite a rule that says otherwise "even in part", and to make two rules on one topic one. An agent reads
it only once it has saved a rule, so the groups that must change nothing were not run again. Fifteen more
runs, three each of `extends-own-rule`, `against-own-rule`, `against-settled`, `against-two-rules` and
`explicit-ask`, were all right. All three `extends-own-rule` runs merged the two rules, and no rules disagreed.
The real note behind the disagreement was not run again.

The first draft caught every note, but one run rewrote a rule and left a second one that contradicted
it. The second draft added the step that holds every other rule against the new one. It then saved one
wrong rule, from a note on too much text that was about the app's users. The shipped wording says that a
note that could be about the app's own screens is about the app.

The records hold 350 calls and $145, over all the wordings. That counts five calls that never reported a
cost at a fixed amount, and leaves out up to five that were cut off before they were recorded. A made-up
case costs about $0.10 to $0.60, and one on a real canvas about $0.25 to $1.95.

Only Opus at high effort is measured. In a preview, a Design agent on Haiku at low effort saved the rule
it was asked for in so many words, and saved none from a note that the text under the options was too long.

## Changing the wording

Change the text in the files above, then measure the checkout as it is. No restart is needed, because
the script bundles the source itself:

```
node scripts/eval-design-guide.mjs run --out <dir> --label <name> --runs 3 --max-total 40
node scripts/eval-design-guide.mjs summary --out <dir> --label <name> --rules
```

`--only` takes case ids or groups, `--dry` prints the calls and spends nothing, and `--source` runs the
wording of another checkout as a baseline. `--budget` is the most dollars one call may spend (2 by
default) and `--max-total` the most for the folder (150). `--concurrency` is how many calls run at once
(4), and `--cli` names the Claude executable (`claude`). Keep `--out` outside the repository. Two runs at once do not
see each other's spending, so split the ceiling between them.

A wording ships when `pick`, `app`, `either` and `one-off` change nothing on every run, every
`conflict` leaves no two rules that disagree, and `outdated` ends with the change made. When a wording that
catches more notes also saves a wrong rule, keep the one that saves none.
