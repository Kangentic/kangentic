---
type: Reference
title: Hermes Agent
description: Nous Research's Hermes Agent CLI, exact session resume, terminal activity and turn ends, read-only conversation history, Kangentic's own Hermes profile and MCP tools, and how a close stops a gateway turn.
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

## Kangentic's Hermes profile

Hermes v1.0.0 runs every session's turns in one shared gateway per profile. Which variables reach a
session's tool commands, which MCP servers it has and which plugins run are settings of the
profile, not of one launch. So Kangentic keeps a profile of its own, named `kangentic`, and never
edits the user's default profile.

Before the first Hermes start, Kangentic runs `hermes profile create kangentic --clone --no-alias`.
The clone copies the user's default profile with its config, keys, skills and plugins.
`--no-alias` stops Hermes from installing a `kangentic` command that would shadow Kangentic's own.
Kangentic then sets three things in the copy with `hermes config set` and `hermes plugins enable`:

- `terminal.client_env_passthrough` lists `KANGENTIC_TASK_ID` and `KANGENTIC_MCP_CALLER`. Each
  session's tool commands then carry their own task's ID, not the ID of whichever session started
  the gateway.
- `mcp_servers.kangentic` points at Kangentic's MCP server. Its URL and token read
  `${KANGENTIC_MCP_URL}` and `${KANGENTIC_MCP_TOKEN}`, which Kangentic writes to the profile's
  `.env` at each start. Every other line of that file stays as it was.
- The `kangentic` plugin adds the session's caller to each call to Kangentic's tools. The gateway
  holds one MCP connection for every session, so the URL cannot say which task called. Kangentic's
  server reads the caller from the call, at `/mcp/caller-in-arguments`, and removes it before the
  tool runs. The plugin overwrites any caller the model wrote. As with a caller in the URL, this
  keeps an honest agent on its own task and is not proof against a dishonest one.

A fresh session starts with `--profile kangentic`. A resume keeps the profile its conversation
started in, so a conversation from before the copy existed resumes without Kangentic's tools.
Changes to the default profile after the copy, such as a new provider key, do not reach the copy.
Edit it with `hermes -p kangentic`. If Kangentic cannot set the profile up, Hermes starts in the
active profile without Kangentic's tools, and the next start tries again.

Never run `hermes -p kangentic gateway stop`. It parks the profile, and later launches time out
until `hermes -p kangentic gateway start` runs.

## Stopping a turn

The gateway keeps a turn running after its terminal closes. So Kangentic types Esc, Ctrl+C, Ctrl+C
before every close, whatever the session's age, and closes the terminal 1.5 seconds later. The
first Ctrl+C interrupts the turn and the second exits Hermes. A To Do move, a delete, a Done move
and a quit each go through this. The gateway itself works in the Hermes install folder, outside
every task's folders, so Kangentic's task cleanup never stops it. A process a tool command left
running carries its task's ID, so the cleanup stops it with the task's other leftovers.

## Platform support

| Platform | Status |
|---|---|
| macOS | Hermes Agent v0.23.6 was exercised in a disposable profile. The classic CLI accepted an opening prompt, preserved a multiline query file, reported status and a signed session ID, and resumed that exact conversation. Hermes refused a conflicting model flag on resume. |
| Linux | Hermes Agent v1.0.0 passed the eight checks below on x64 under Xvfb, with a local OpenAI-compatible stand-in model. The two commands of check 7 were gone 63 ms after the To Do move and the delete. v0.23.6 passed the first four. |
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
5. Start two tasks at once, each running a command that prints `KANGENTIC_TASK_ID`. Each prints
   its own task's ID.
6. In both tasks, ask Hermes to call `kangentic_get_current_task`. Each gets its own task.
7. Start a command that sleeps for a minute and then writes a file, and move the task to To Do.
   Do the same in another task and delete it. Neither file appears and no sleep is left running.
8. Restart Kangentic, start a task and call a Kangentic tool. The call reaches the new server.
