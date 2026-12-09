---
type: Reference
title: Hermes Agent
description: Nous Research's Hermes Agent CLI, exact session resume, terminal activity and turn ends, read-only conversation history, and the limits of its gateway-backed sessions.
tags: [agents, adapter, hermes]
sources:
  - resource: src/main/agent/adapters/hermes/
  - resource: src/main/agent/shared/program-status-parser.ts
  - resource: src/shared/terminal/terminal-background.ts
---
# Hermes Agent

Install [Hermes Agent](https://hermes-agent.nousresearch.com/docs), run `hermes setup`, and choose
Hermes Agent in Kangentic's agent picker. Kangentic launches the classic terminal interface with
`hermes chat --cli` in the task's worktree or the Command Terminal's project directory.

## Launch and resume

The Model field accepts a provider's model ID and passes it as `--model` on a fresh start. Kangentic reads
available reasoning effort levels from the installed CLI's `chat --help`. Default uses the profile's
approval settings. Bypass passes Hermes's `--yolo` flag for a fresh session. All other Kangentic
modes, including Plan, use Hermes Default.

The first time Hermes starts without an opening prompt, such as on a resume or in a Command
Terminal, it may ask its one-time shared metrics question. Answer it once in that terminal and
Hermes shows its prompt.

Hermes picks light or dark colors from **Settings > Terminal** when it starts. Kangentic passes
the configured background as `HERMES_TUI_BACKGROUND` so Hermes skips the OSC 11 query, whose late
reply can end up in the first prompt. Hermes accepts three- or six-digit hex colors. Kangentic uses
the default `#0c0c0c` for any other color value. A background change applies at the next Hermes
launch. Explicit `HERMES_LIGHT` and `HERMES_TUI_THEME` settings still take precedence.

A resume uses the full ID that Hermes reported in a signed OSC 7577 sequence. The short ID in the
banner is for display. Hermes Agent v0.23.6 reported a canonical `local-` ID followed by 64 hex
digits. Hermes keeps the original launch policy on resume, so Kangentic omits the model, effort and
permission flags. A column move or picker change of model or effort therefore does not restart a
running Hermes session. It takes hold at the task's next fresh session.

Kangentic checks the signed profile, stored conversation, worktree and saved bypass setting before
resuming. If the requested bypass setting differs or the saved setting
cannot be verified, Kangentic stops before launching Hermes. The saved conversation stays
available. Restore its original setting to resume, or start a new conversation to change it.
An unreadable Hermes database blocks resume with a separate message. Try again, check for a
Kangentic update, or start a new conversation.

## Activity and history

The classic CLI writes OSC 7501 status updates to the terminal. Kangentic uses them for working
and wait states. A completed turn requires a working state followed by a done state, a fresh
reply and a completed receipt in the same conversation's database. A cleared
or interrupted turn does not advance a card. Keep Hermes's program status and program resume
displays enabled for turn-end automation and ID capture.

If Kangentic cannot read the saved conversation to confirm a turn end, it records the due
turn-end automations as skipped in the card's automation history, once per visit to the column.
The card stays in its column. Other turn-end listeners receive only confirmed turn ends.

Status updates stop once Hermes signs a different conversation ID in the same terminal. `/new` does
this, and context compression may. The card then stops advancing on turn ends until the task starts
a new session.

Kangentic reads the active conversation from the Hermes profile's SQLite `state.db` in read-only
mode. It reads rows belonging to the captured conversation ID and the current compression chain.
The database is shared by every session in the profile and is never handed to another agent as a
transcript file. A receiving agent with Kangentic MCP access can request the scoped transcript.

Hermes runs tool commands through its gateway. Closing the terminal viewer is distinct from
interrupting the turn. Kangentic sends interrupt keys before closing a session. A background
process started by the Hermes gateway can outlive the task terminal.

## Gateway and platform limits

Hermes reads its own profile, hooks and MCP configuration. Kangentic uses the active profile and
leaves its files alone. A live routing probe started two simultaneous Hermes sessions in different
working directories. Both used the same MCP process and resolved to the same directory. Kangentic
therefore leaves its own MCP tools disabled for Hermes. Hermes's own configured MCP tools continue
to work.

| Platform | Status |
|---|---|
| macOS | Hermes Agent v0.23.6 was exercised in a disposable profile. The classic CLI accepted an opening prompt, preserved a multiline query file, reported status and a signed session ID, and resumed that exact conversation. Hermes refused a conflicting model flag on resume. |
| Linux | Hermes Agent v0.23.6 passed the four checks below on x64 under Xvfb, with a local OpenAI-compatible stand-in model. |
| Native Windows | Local adapter available. Real CLI integration awaiting platform verification. |
| WSL, SSH | These launch targets are unsupported for Hermes. |

Hermes's modern TUI, Kangentic account switching, auto-naming, automated prompt submission
verification and headless answer runs are outside this adapter's supported features. Start a new
Kangentic session to work in a new Hermes conversation. Switching with `/new` in the open terminal
does not update the task's stored session ID.

## Check with the real CLI

Run these checks when the adapter or Hermes changes. Install and authenticate Hermes, choose
Hermes Agent as a scratch project's default agent, and record the CLI version and platform.

1. Start a worktree task with an opening prompt asking for a distinctive marker. Verify the prompt
   arrives once, the working state appears, and the task captures the full session ID.
2. Add a turn-end move that matches the exact marker. Complete a turn and verify the card moves
   once. Interrupt another turn while it is working and check the card stays put.
3. Suspend and resume the task, then ask for the earlier marker. Check the same session ID and
   working directory. Start a second task and verify that it captures a different ID.
4. Start a Command Terminal, send a prompt, stop the terminal, then resume it from Earlier
   conversations. Verify it keeps its own conversation and directory.
