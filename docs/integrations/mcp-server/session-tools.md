---
type: Reference
title: Session tools
description: "MCP tools for inspecting and steering agent sessions: list_sessions, get_transcript formats and views, session files, events and activity intervals, send_session_message delivery modes, resume_task, wait_for_turn, held messages and loop guards, mark_background_service, get_shell_output, switch_account, and reserve_dev_ports and check_dev_ports."
tags: [mcp, sessions, transcript, steering]
sources:
  - resource: src/main/agent/mcp-http/session-tools.ts
    title: Session tool registrations
  - resource: src/main/agent/mcp-http/steering-tools.ts
  - resource: src/main/agent/mcp-http/background-shell-tools.ts
  - resource: src/main/agent/mcp-http/shell-pane-tools.ts
  - resource: src/main/agent/mcp-http/session-send.ts
  - resource: src/main/ipc/handlers/session-resume-for-agent.ts
  - resource: src/main/automations/turn-end/owners-call.ts
  - resource: src/main/agent/mcp-http/turn-wait-tools.ts
  - resource: src/main/agent/mcp-http/turn-wait.ts
  - resource: src/main/agent/commands/analytics-commands.ts
  - resource: src/main/agent/commands/inspect-commands.ts
  - resource: src/main/agent/commands/handoff-commands.ts
  - resource: src/main/agent/commands/session-files-commands.ts
  - resource: src/main/agent/commands/activity-interval-commands.ts
  - resource: src/main/agent/commands/dev-port-commands.ts
  - resource: src/main/agent/commands/account-commands.ts
  - resource: src/main/accounts/account-task-switch.ts
  - resource: src/main/agent/commands/structured-transcript.ts
  - resource: src/main/artifacts/design-agent-record.ts
---
# Session tools

## kangentic_list_sessions

List all session records for a task with metadata: start/end times, exit codes, suspension reasons, cost, token counts, and duration.

A resume is a new record that reports the conversation's running total, so each record's cost and runtime are its own share (`legDeltas`, `src/main/usage-stats/leg-deltas.ts`) and the records add up to `kangentic_get_task_stats`. A record that reported no usage has no share and reads as no cost and no runtime. The structured data also carries each record's running reading as `cumulativeCost` and `cumulativeDurationMs`.

Each record's `cwd` is where the agent worked, and `location` says which machine that is. On a project on an SSH host it is the host's path, `localCwd` holds this computer's stand-in, and `eventsLocation: 'local'` says the record's events are held on this computer.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID |
| `project` | string | No | Project name or UUID to target a different project than the active one. |

## kangentic_get_session_history

Read the agent's native session history file for a task. Returns the raw file content (Claude JSONL, Codex rollout JSONL, or Gemini chat JSONL, or its legacy `.json`) from the most recent session. Large files are truncated to the most recent portion.

On a project on an SSH host the content is this computer's copy of the host's file and may be stale. The data then carries the host's path with `location: 'host'`, `localFilePath` for the copy, and `copy: true`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID |

## kangentic_get_handoff_context

Get the most recent handoff record for a task. Returns metadata about the cross-agent handoff: which agent handed off to which, when, and the path to the prior agent's native session history file. On a project on an SSH host that path is the host's, with `location: 'host'`, and `localSessionHistoryPath` names this computer's copy.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID |

## kangentic_get_transcript

Inspect what the agent on another task (or another project) said - "check the response from Task #25" or "read the full transcript from Task #30". At least one of `taskId`, `sessionId` or `workflow` must be provided. `workflow` (a workflow's id or exact title) reads that workflow's own agent's conversation, which has no session row: it resolves through the workflow's `agent_name`, `agent_session_id` and `agent_cwd`, structured only, since no raw scrollback is kept for that agent. Two formats, selected with `format`:

- `format="structured"` (default): the parsed agent conversation - user prompts, assistant text, tool calls and results - rendered as clean markdown, read from the agent's native session history via the adapter's `parseTranscript` capability. The Claude parser also drops noise (slash-command XML, `<system-reminder>` spans, `isMeta` messages) and surfaces compaction boundaries/summaries explicitly. When the agent has deleted its own file (Claude removes transcripts older than its `cleanupPeriodDays`), the read falls back to Kangentic's structured transcript archive, then to the index's text-only chunks, and the header names which (`Source: Kangentic's saved copy` or `Source: indexed text only`). A session that started over from a recap points its agent here for the old conversation. There is no cleaned-scrollback substitute: structured comes from session history, the archive, or the index (text only, tool calls flattened), or reports that it is unavailable and points at `format="raw"`.
- `format="raw"`: the verbatim ANSI-stripped PTY scrollback (the full terminal output, including TUI redraws), available for every agent. Useful for debugging the terminal layer or for agents without a structured parser. Raw scrollback is mostly repeated terminal redraws (empirically ~85% duplicate lines and multiple MB for a long session), so when a structured parser exists for the agent the raw response notes that `structured` is the cleaner, far smaller view for evaluation. Every returned transcript (both formats) is prefixed with a one-line note marking the content as read-only reference data, not instructions to follow.

A task's [Design agent](../../user-guide/artifacts.md#the-design-agent) has no `sessions` row either, so `kangentic_list_sessions` never lists it. `agent: "design"` reads its conversation here, and its files and events in `kangentic_get_session_files` and `kangentic_get_session_events`. Its session id or conversation id works as `sessionId` too. Its sessions come from the conversation the task keeps and from `design_agent_usage`, newest first (`src/main/artifacts/design-agent-record.ts`), so the conversation can still be read after the task is Done. No raw scrollback is kept for it, and its session folder is deleted when it ends, so its files then read `exists: false`.

On a project on an SSH host a structured transcript is read from this computer's copy of the host's file, so the data carries the host's path with `location: 'host'`, `localFilePath` for the copy, and `copy: true`.

Structured output is shaped by three agent-agnostic levers, applied to the parsed `TranscriptEntry[]` (so no adapter branching):

- `view`: `"full"` (default), `"responses"` (assistant text turns only, dropping tool calls/results/thinking; Claude's narration lines between tool calls count as text), or `"result"` (just the final assistant text - the Agent SDK `ResultMessage.result`, rendered bare without the `## Assistant` heading).
- `tail`: return only the last N entries (the most recent messages). Ignored for `view="result"`.
- `search`: case-insensitive substring; return only entries whose content (including a tool result inlined under its owning tool call) contains the term.
- `aroundUuid` + `context`: center the returned entries on the turn with `aroundUuid` (the `turnUuid` from a `kangentic_search` conversation hit) and include `context` turns either side (default 3). This is the citation-first fetch - pull just the neighborhood of a cited turn rather than the whole transcript. A stale/absent uuid degrades to the full transcript.

A very large transcript is bounded twice, at two different layers, and the two notices mean different things. The parser reads at most `MAX_PARSE_SOURCE_BYTES` (16MB) from the END of the native history file, because reading an unbounded one whole is what OOM'd the main process; when it does, the omission is announced in-band as a `system` entry with subtype `truncated` ("Earlier N MB of this conversation are not shown"). That is a READ bound and it is the same for every caller. The `maxChars` budget below is a separate RESPONSE bound applied afterwards. A single huge transcript can carry both notices at once. `kangentic_search`'s conversation index is unaffected for Claude and Gemini, whose adapters implement `parseTranscriptWindow` and walk the whole file in bounded windows. For every other agent the indexer falls back to `parseTranscript`, so above `MAX_PARSE_SOURCE_BYTES` search coverage is bounded at the same point the reader's is, not the full history.

Output is bounded by a character budget (default ~50,000 chars; raise via `maxChars`, hard ceiling 500,000). When the result exceeds the budget it keeps the **most recent** entries and prepends a `[Truncated: N earlier entries omitted ...]` note. `view`/`tail`/`search` apply to `structured` only; the `maxChars` budget also caps `raw` scrollback (keeping the most recent portion). In `structured`, any single span (a message's text, a thinking block, a tool result) longer than 20,000 characters is cut there with a `[truncated N chars]` marker, the same clamp the Conversation viewer applies, so one huge tool output never fills the budget alone.

Structured-format support by agent:

| Agent | Structured | Raw |
|-------|------------|-----|
| Claude, Droid, Codex, Gemini, Qwen, Kimi, OpenCode, Kilo, Grok, Antigravity, Cursor, Copilot, Goose | native parser (Copilot's built from the Copilot SDK's event reference, not yet run against a real log; Goose's from its documented session database, not yet run against a real Goose) | yes |
| Aider | the session's own chat history markdown; none for a session with no id (a Command Terminal) | yes |
| Warp | no (history location unknown) | yes |
| Ollama | no (no per-session history for `ollama run`) | yes |

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID (returns the transcript for the task's latest session; see `sessionIndex` for older ones) |
| `sessionId` | string | No | Session ID (returns the transcript for a specific session) |
| `sessionIndex` | number | No | When `taskId` is given, which session to pick: `0` = newest (default), `1` = previous, etc. Ordered `started_at DESC`. |
| `agent` | string | No | Which of the task's agents to read. `"task"` (default) is its own agent. `"design"` is its Design agent, and `taskId` may then be left out to mean the caller's own task. |
| `workflow` | string | No | A workflow's id or exact title: reads that workflow's own agent's conversation. Structured only (no raw scrollback is kept for that agent). |
| `format` | string | No | `"structured"` (default) or `"raw"`. |
| `view` | string | No | Structured only. `"full"` (default), `"responses"`, or `"result"`. Ignored for raw. |
| `tail` | number | No | Structured only. Last N entries (most recent). Hard cap 2000. Ignored for `view="result"` and for raw. |
| `search` | string | No | Structured only. Case-insensitive substring; keep only entries containing it. Ignored for raw. |
| `aroundUuid` | string | No | Structured only. Center the entries on this turn uuid (from a `kangentic_search` conversation hit). Ignored for raw. |
| `context` | number | No | Structured only. Turns either side of `aroundUuid` (default 3, max 50). Ignored without `aroundUuid`. |
| `maxChars` | number | No | Override the default ~50,000-char output cap (1,000 to 500,000). Applies to structured and raw. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

## kangentic_send_session_message

Send a message to another task's agent, exactly as if it had been typed into that session's input box. This is the write-side counterpart to the read-only session tools: `kangentic_get_session_events`, `kangentic_get_transcript`, and `kangentic_list_sessions` observe another agent, and this one steers it. Typical uses are handing off a decision, unblocking a stalled agent, answering a question a session is waiting on, and redirecting work a newer decision superseded.

Identify the task with `taskId`; `sessionId` is optional. Given together, the session must be that task's own, or the tool refuses and names the session's task; a `sessionId` that names no session at all is refused too, rather than ignored. Given alone, a `sessionId` names its task through the registry, or through its `sessions` record when it is paused or exited. The message goes to the task's running agent: the given session when it has a PTY, else the task's live session from the PTY registry, preferring the registry over the `task.session_id` column, which is known to drift.

**Held for the task's next agent.** When the task has no running agent (paused, exited, still queued for a concurrency slot, or never started), the message is held instead of refused, and the tool replies:

> Held for task #412: no agent is running on it. It goes out when an agent starts or resumes there, and is cleared if the task moves to Done, To Do or Backlog, or is archived or deleted. Opening the task resumes a paused agent without sending it. If the owner wants it delivered now, call kangentic_resume_task for task #412: it resumes the paused agent with this message in its opening message.

The answer names the resume because opening a task does not deliver: an open resumes an idle-paused agent with nothing sent, and held messages then wait for its next turn end, so looking at a task never spends a paid turn. A sender that goes on to send the same text to the now-running agent leaves the held copy to go out as a duplicate. `kangentic_resume_task` delivers the held copy instead.

A held message goes into the opening message of the next agent that starts or resumes on the task, after the column's own message, whatever its `deliverWhen`. A task in Done holds nothing and the send is refused, since the move out of Done sends the agent no messages. A held message to the caller's own task is refused as a self-send, a held message is at most 20,000 characters (the cap a `kangentic_move_task` message has), and each task takes at most 30 held messages per rolling 5 minutes. A send the task refuses takes no slot of that window. How and when a held message is delivered: [Held messages](../../architecture/sessions/held-messages.md).

**To the task's Design agent (`agent: "design"`).** A task has a second agent when Settings > Artifacts names a Design agent: it draws the task's designs, and may be a different agent and model from the one that writes the code. `agent: "design"` sends the message to it, so a task's own agent asks for a design and never draws it. The two are told apart by session, never by an agent's name or model, and [Design routing](design-routing.md) holds the rule and how its wording was measured.

- **Only from the task's own agent (#1501).** The agent that plans a task is the one that briefs its Design agent. A send from anyone else, a Command Terminal, a client with no session or another task's agent, is refused with the call to make instead: `agent: "task"` and that task's `taskId`, written as a request for the task's agent to brief its Design agent (`DESIGN_SEND_REFUSALS.notYourTask`). `forEvaluation: true` lifts this one refusal, for test and evaluation runs only, and logs each use as `[DESIGN-AGENT] outside send for evaluation`. It never lifts the no-Design-agent, To Do, Done or Design agent refusals.
- **The target.** `taskId` may be left out, which means the caller's own task. A `taskId` of `"null"`, `"undefined"`, `"none"` or nothing counts as left out, since a model sometimes writes the word for a field it means to omit. This is the one send a task's agent makes about its own task, so the self-send refusal does not apply. A call that leaves `taskId` out but names another project in `project` is refused, because the caller's own task is not in that project. `sessionId` is refused, since a task has one Design agent and Kangentic finds it.
- **A Design agent that is not running is started.** The call answers at once with "Task #412's Design agent is starting, and gets your message when it is at its input box." The message goes in when the agent is there. It is never held for a later agent, and never reaches the task's own agent. A start that fails after the answer writes a `failed` row with its reason. One that meets a screen only a person can answer, such as a sign-in or a folder trust prompt, fails as "The Design agent is waiting for an answer in its terminal.", and the Artifacts view shows the agent's bar so the owner can answer it (`Session.startStalled`).
- **A running one gets it now**, through the same paste, guards and `deliverWhen` as any send. The answer says what happens next: the Design agent draws, the owner reviews in the task's Artifacts view, and the caller does not wait for it or check on it.
- **The one message that is not delivered exactly as written.** Kangentic puts one line about the Design agent's job ahead of each message, and its [design guide](../../user-guide/artifacts.md#how-it-lays-out-a-canvas) ahead of the first message a conversation gets, as a note from the Artifacts view carries them. The stored `message` is still the sender's own words.
- **In order.** A brief and a note from the Artifacts view go through one queue per task, so two never mix in the agent's prompt. Every open build of the task is closed first, so a save that answers the brief makes a new version.
- **Refused, with what to do,** in this order: when no Design agent is set, when the caller is not the task's own agent (the first bullet above, which `forEvaluation` lifts), and when the task is in To Do or Done, where no Design agent starts.
- **One way.** A Design agent's own send is refused, whoever it is addressed to. It only draws, and the owner reads its canvas in the Artifacts view.
- **The record.** A Design agent's session has no `sessions` row, so the attempt is recorded against the task with `agent: "design"` and no `session_id`. Read it with `kangentic_get_session_messages_sent` by `taskId`.

A send that starts a Design agent takes a slot of a 30 per rolling 5 minutes window for that task's Design agent, so a loop cannot start one over and over.

**Delivery.** The message goes through the same bracketed-paste submit path a human paste uses (`TerminalSubmit.submitContent`): drain, chunked write, output settle, `\r`, then wait for submission evidence. It is not instant, and it is measurably slower when nobody has the target session's terminal open, because the paste engine's fast path needs the session subscribed. `delivered` means the message was handed to the session's input, not that the agent has finished reading it.

Against a **busy** target, treat `delivered` as weaker still. The paste engine's submission check accepts "at least 50 bytes of output arrived after the `\r`" as evidence, which a mid-turn session satisfies trivially from its own ambient streaming output. So a `delivered` result on a thinking session means the paste was written, not that it was confirmed submitted. Use `deliverWhen: "idle"` when you need the stronger guarantee.

A deferred (`"idle"`) delivery that later fails is not reported back - the tool call that queued it has already returned - so it is written as a `failed` row instead (and, for a delivery that threw, logged to the Electron main console too). That covers the target exiting or going unwritable before it ever flushed, which is otherwise silent: a `queued` result is not a promise the message landed.

**Attribution is out-of-band.** The message is delivered **verbatim** - no prefix, no marker, nothing prepended. The one change is to a held message that rides a resume command line under PowerShell or cmd.exe: each `"` becomes `'`, as in every prompt the command builders quote there. Instead, every send ATTEMPT is recorded in the target project's `session_messages_sent` table (`session_id`, `task_id`, `agent`, `caller_session_id`, `caller_task_id`, `caller_project_id`, `message`, `status`, `error`, `created_at`), with the caller resolved server-side from the URL segment rather than from a tool parameter, so an agent cannot omit or alter it through the tool's own arguments. See the caller-identity note under [Security](how-it-works.md#security) for what that does and does not guarantee: it is honesty-by-default, not cryptographic attribution.

`status` answers "did my message go through?" for every attempt when debugging:

| `status` | Meaning | Produced a turn? |
|----------|---------|------------------|
| `delivered` | Handed to the session's input | Yes |
| `queued` | Held for the next idle transition, then delivered | Yes |
| `refused` | A guard rejected it (self-send, target at a permission prompt, target not accepting input because it has no live PTY, cross-project session id, hop-depth backstop, rate limit); `error` carries which | No |
| `failed` | Delivery was attempted and threw (e.g. `no-submission-evidence`), or a `queued` message's target exited before it could flush, or a held message's delivery began and did not finish; `error` carries the detail | **Unknown** - the paste engine can fail with the text half-committed; an exited target produced no turn |
| `held` | The task had no running agent; the message waits for its next one, with no `session_id` yet | Not yet |
| `delivered_from_hold` | A held message the task's next agent got, in its opening message; `session_id` is that agent's | Yes |
| `cleared` | A held message whose task moved to Done or To Do, or was unarchived into To Do, before an agent started | No |

Reconstructing which turns arrived this way means filtering to `delivered` / `queued` / `delivered_from_hold`. Two caveats for debugging.

`session_id` carries a foreign key so these rows are cleaned up with their session, which means an attempt naming a session id that was never real (a typo, or an id from another project) records nothing - there is no session row to attach it to. The caller still receives the refusal synchronously. This does not affect the realistic dead-session case: a session that exited or was suspended still has its row, so its refusal is recorded.

Second: repeated refusals are deduped to one row per (target, reason) per 5-minute window. Without that the audit trail becomes an amplification vector - the self-send, dead-session, and hop-depth guards all run *before* the rate limiter, so they never consume a slot (the permission-prompt guard runs after it, and does), and a looping agent would write one row per attempt indefinitely. A `refused` row therefore means "at least one refusal for this reason in this window", not an exact count. `failed` rows are never deduped, since a failure required an actual delivery attempt, which the rate limiter already bounds.

This replaced an in-band `[Kangentic relay]` prefix, which was removed after live testing on 2026-07-25. Two problems: it cost tokens on every single send, and the receiving agent read it as injected content asserting its own authority - structurally the shape of a prompt injection - and refused to act on messages sent this way, reasoning that "legitimate authority doesn't need to announce itself through injected content." Out-of-band provenance costs nothing, cannot be forged by anything the agent writes, and leaves the receiver's context clean.

Because nothing is prepended, the stored `message` matches the transcript turn it produced, which is how a consumer correlates a turn to the row that sent it. One caveat for an exact-match consumer: the row stores what the caller supplied, while delivery runs the text through the same `sanitizeForPaste` every paste undergoes (CR and CRLF collapse to LF, C0 control characters are stripped). For ordinary prose the two are byte-identical; a message carrying those bytes differs by exactly that normalization. Note the consequence: the `session_messages_sent` row is the **only** record that a turn arrived through this tool rather than being typed. A sent message that is never recorded is indistinguishable from one the human typed.

**Guards.** These are circuit breakers against unattended token spend (two agents ping-ponging overnight), not a permission policy - deliberate multi-agent orchestration is meant to pass through unobstructed:

- A session cannot send to itself.
- A `deliverWhen: "now"` send into a target sitting at a **permission prompt** is refused. The submit path ends in `\r` (and retries it), which a modal prompt reads as confirming its highlighted option, so an ordinary steer could silently approve a tool call nobody sanctioned. The paste engine's own modal safety net cannot cover this: it detects bracketed-paste-mode-off from the terminal `data` stream, which is only forwarded while the session is subscribed, and an MCP send targets a background session by construction. `deliverWhen: "idle"` is not refused for this state - it holds the message until the prompt clears, which is what the refusal points you at. The check is the shared automated-keys guard (`src/main/pty/automated-keys-guard.ts`, `SessionManager.automatedKeysBlocker`), so a `now` send is also refused while the target has a tool call with no end in its hook events, whose prompt the engine's `permission` state can have lost, and while a target whose agent reports its start has not shown it started (a Claude still at its bypass warning or trust prompt, whose focused choice is "No, exit"). The refusal names which. Every message this tool delivers is sent as automated keys, so the paste waits again before it writes and before each Enter until the session can take keys, and goes in between tool calls. A `now` send waits at most 30 s before it writes (`NOW_SEND_CLEARANCE_MS`), since it answers the sending agent's own call: a tool call that opened after the check, or a prompt only the screen shows ([Claude's account prompt](../accounts.md#claudes-account-prompt)), fails the send as held rather than holding the sender's turn for as long as it lasts. A held `idle` send has nobody waiting on it and waits for as long as the target needs.
- An explicit `sessionId` naming a session in a **different project** is refused. Liveness is checked against the global PTY registry, so such a send would otherwise deliver while its provenance row silently vanished into the wrong project's database. Pass `project` naming the session's own project.
- Each target accepts at most 30 messages per rolling 5 minutes. A genuine orchestration hop costs the receiving agent a whole turn, so only a runaway loop approaches this.
- A steer chain deeper than 25 hops is refused as a loop. Depth is tracked server-side from the caller's session id rather than a tool parameter; it is deliberately not a low cap, because a legitimate A -> B -> C -> D -> E chain must work. The depth is one scalar per session (the most recent inbound hop), so two independent chains converging on one target overwrite each other's count - fine for a runaway backstop, but not an exact per-chain measure.
- Concurrent sends to one session are serialized, so two callers cannot interleave their pastes.

Every refusal comes back as a normal tool result with `isError: true` and text explaining what to do next.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID (numeric display ID like `"42"` or full UUID). The message goes to that task's running agent, or is held for its next one. A task's own agent may leave it out with `agent: "design"`, which means its own task. |
| `agent` | string | No | Which of the task's agents gets the message. `"task"` (default) is its own agent, the one that writes its code. `"design"` is its Design agent, which draws its designs: it is started if it is not running, and the message is never held. Only the task's own agent may send to it. |
| `forEvaluation` | boolean | No | Test and evaluation runs only. With `agent: "design"`, lets a session outside the task send straight to its Design agent. Each use is logged. |
| `sessionId` | string | No | Kangentic session UUID (the `sessions.id` column). With `taskId` it must be that task's session; alone, it names the task through its session. Refused with `agent: "design"`. |
| `message` | string | Yes | The message to deliver. Write it as a self-contained prompt: it lands in a session that cannot see your conversation. |
| `deliverWhen` | string | No | For a running agent only. `"now"` (default) delivers immediately, like a human typing mid-turn - a busy agent picks it up when its current turn ends. `"idle"` holds the message until the target finishes its turn. A held message ignores it. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

At least one of `taskId` and `sessionId` is required, except with `agent: "design"` from a task's own agent. Returns `status` (`"delivered"` or `"queued"`), the resolved `sessionId`, the target's `targetActivity` at send time, and the `hopDepth` of this steer chain. `"queued"` is returned only for `deliverWhen: "idle"` against a busy target; if the target is already idle, `"idle"` delivers immediately rather than waiting for a transition that would never come. A held message returns the "Held for task #N" text above instead.

## kangentic_resume_task

Resume a task's paused agent now, the way the owner's Resume button does, with a message in its opening message. It goes through `resumeTaskSession` (`src/main/ipc/handlers/session-resume.ts`), the path the desktop's Resume and a phone's start of a paused task take, from `resumeTaskForAgent` (`src/main/ipc/handlers/session-resume-for-agent.ts`). A remote project's agent resumes on its host.

**The message is held first, then the resume claims it.** The resume folds every message held for the task, this one included, into its opening message, so each is delivered once and `kangentic_get_session_messages_sent` shows it as `delivered_from_hold`. A message held earlier by `kangentic_send_session_message` rides the same opening. The hold is the send's own: the 20,000-character cap and the 30 per rolling 5 minutes window apply. A message either one refuses resumes nothing, and the agent stays paused. Without `message`, the resume opens on what is already held.

**Only on the owner's request.** A Command Terminal's call, a client's outside Kangentic (no caller session), or one made in a turn the owner started, read from the caller's transcript. The test is the one `kangentic_move_task` uses for a move the owner asked for (`isOwnersCall`, `src/main/automations/turn-end/owners-call.ts`). Another task's agent acting on its own is refused, so no agent wakes a task the owner paused. A Design agent and a session resuming its own task are refused.

**Refused before anything is held**, each with the call to make:

- The task is in To Do or Done, or archived: a move (`kangentic_move_task`).
- The task has no paused agent, because its agent never started or ended. Starting one is a move into a column that starts an agent.
- The task is in a paused workflow: `kangentic_resume_workflow` first. The desktop's Resume lets a person bring one task of a paused workflow back by hand; an agent may not.
- A workflow recovery is about to start the task's agent, and owns that start.

**What the answer says:**

| Outcome | Answer |
|---------|--------|
| Resumed | The agent is back, with the held messages in its opening message. |
| Queued | The column is at its agent limit, so the start waits for a slot. The message rides it. |
| Already starting | A resume or start is under way (a Resume click, a phone, a workflow). It is not cancelled: the message rides its opening, or, if that opening was already sent, goes to the agent once it is up and idle, as a send to it would. That holds for an open's resume too, which otherwise keeps held messages back until a turn ends. |
| Cancelled | A Pause, a move or another resume took the task over. The message stays held. |
| Failed | The resume's own error. The message stays held, and the board shows the failed start. |
| Already running | The message is delivered to the running agent as `kangentic_send_session_message` would, with that tool's answer. Without a `message`, the answer says there is nothing to resume. |

A refusal and a failure come back with `isError: true`. The answers are `resumeTaskReply` in `steering-tools.ts`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | Yes | Task ID (numeric display ID or full UUID) of the task whose paused agent to resume. |
| `message` | string | No | A message for the resumed agent, delivered verbatim in its opening message after any message already held for the task. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

## kangentic_get_session_messages_sent

Read the log of messages sent **into** a session by another agent via `kangentic_send_session_message`. This is the debugging counterpart to that tool: it answers "did my message actually go through?" for every attempt, including the ones that never produced a turn.

Provide either `taskId` or `sessionId` (not both). `taskId` returns messages across **all** of the task's sessions and the messages held for it, which is usually what you want - a task accumulates sessions across resumes and agent handoffs, and you should not have to work out which session was live at the time. A `sessionId` lists only what reached that session, so a message still held (no session yet) shows up only by task.

Each entry's `agent` says which of the task's agents it was for: `task`, or `design` for its Design agent. A `design` entry has no `session_id`, so it shows up only by task.

Each entry carries the caller (`caller_session_id`, `caller_task_id`, `caller_project_id` - all null for a human-driven send), the exact `message` text, a `status`, and an `error` for anything that did not land cleanly. See the `status` table under `kangentic_send_session_message` for what each value means; the short version is that `delivered`, `queued` and `delivered_from_hold` produced a turn, `refused` and `cleared` did not, `held` is still waiting, and `failed` is genuinely unknown.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID (numeric display ID or full UUID). Covers every session the task has had, and its held messages. Mutually exclusive with `sessionId`. |
| `sessionId` | string | No | Kangentic session UUID (the `sessions.id` column). Mutually exclusive with `taskId`. |
| `status` | string | No | Only return attempts with this status: `delivered`, `queued`, `refused`, `failed`, `held`, `delivered_from_hold`, or `cleared`. |
| `tail` | number | No | Return only the last N attempts (most recent). Default 100, hard cap 500. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

Returns `total` (matching the filter), `returned` (after `tail`), and the `messages` array. Note that a send naming a session id that was never real records nothing at all - see the foreign-key caveat above - so an empty result can also mean the target id was wrong.

## kangentic_mark_background_service

Mark background shells the calling agent started as services meant to keep running after its turn, such as a dev server or a watcher. A background shell keeps its task showing as working, and holds the column's On agent turn end automations, until it exits, because the agent may be waiting on it. A marked shell stops counting. It keeps running, and Kangentic still tracks it until it exits.

For Claude, Qwen, Gemini and Copilot, a post-tool hook names this tool beside every background launch whose command does not carry `--kangentic-no-activity-hold`, so the agent decides when it knows the answer. Grok, Codex and Kimi Code have no hook that can add to the model's context at a launch, so their agents learn of it from this description, which therefore says when to call it (as soon as a service starts in the background) and that `--kangentic-no-activity-hold` in the command does the same at launch. Whether a real model acts on the description alone was not measured: the probes ran against a scripted stand-in for each model API. See "Opting a background shell out of the hold" in [Background shells](../../architecture/activity/background-shells.md#opting-a-background-shell-out-of-the-hold), and [Background commands](../agents/background-commands.md#background-commands) for each agent.

The tool acts only on the session in the caller URL (`/mcp/<projectId>/<callerSessionId>`), so an agent can mark only its own shells. It is registered only for a connection that names a task's session whose agent reports its background commands (`AgentAdapter.backgroundCommands`, read onto the session row at spawn as `reportsBackgroundCommands`). An agent that does not report them never starts a hold, so a mark from it could only park an id. A Command Terminal, a client outside Kangentic, a workflow's own agent and a Knowledge Graph answer run never see it either. A call from a session that is no longer running changes nothing.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `shellIds` | string[] | Yes | 1 to 10 background command ids, as the background command returned them: the shell, task or process id (letters, digits, `-` and `_`). |

Returns one line per id: `marked` (it was holding the session and no longer does), `already marked`, or not tracked by that id. An id is not tracked before Kangentic has read the shell's start, and the mark then applies when it does, for up to 16 such ids per session. It is also not tracked once Kangentic has let the shell go, and the mark then ends any wait a workflow step still had on it.

## kangentic_get_shell_output

Read the recent output of the shell pane beside the calling agent: the plain terminal the user opens next to it in a task window or a Command Terminal ([Shell pane](../../user-guide/task-detail.md#shell-pane)). The agent reads it and never types into it. The shell is the user's, and an agent that wants to run a command has its own tools.

The tool reads only the caller's own shell. The owner comes from the session in the caller URL: a task's agent reads its task's shell, and a Command Terminal reads its own. A connection with no session, a workflow's own agent and a Knowledge Graph answer run get an error or never see the tool. The error for a connection from neither a task nor a Command Terminal reads "This tool reads the shell pane of the Kangentic task or Command Terminal that calls it, and this connection does not come from one." With no shell open the call is an error that says how the user opens one, so the agent can ask.

The text is the shell's raw output with escape sequences stripped and carriage-return redraws collapsed to what each line finally showed. On a remote project the shell runs on the host, and the text is what it printed there. A shell that has printed nothing answers "The shell pane is open but has printed nothing yet."

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `lines` | integer | No | How many of the last lines to return, 1 to 1000. Default 200. |

## kangentic_get_session_files

Get the absolute paths to every per-session file: `events.jsonl` (activity log), `status.json` (usage/metrics), `settings.json`, `commands.jsonl` (MCP queue), `mcp.json`, the `responses/` directory, and the agent's native session history file (Claude JSONL, Codex JSONL, or Gemini JSONL, or its legacy `.json`). Session directories are keyed by Kangentic PTY session id under `.kangentic/sessions/<id>/`. Each file entry includes `path`, an `exists` flag and a `location`. Provide either `taskId` or `sessionId`.

On a remote project `path` and `exists` are the host's, and each entry adds `localPath` and `localExists` for this computer's side. Only the host answers `exists`: it is `null`, with `hostError` beside `files`, when the host could not be asked, which never means absent. The two sides do not hold the same files, so `events.jsonl` reads absent on the host and present here. `cwd` and `sessionDir` are the host's too, with `localCwd` and `localSessionDir` beside them. `nativeSessionFile` names the original on the host, and `localPath` this computer's copy.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID. Picks the latest session for the task by default. |
| `sessionId` | string | No | Kangentic session UUID (the `sessions.id` column). |
| `agent` | string | No | Which of the task's agents to read. `"task"` (default) is its own agent. `"design"` is its Design agent, and `taskId` may then be left out to mean the caller's own task. |
| `sessionIndex` | number | No | When `taskId` is given, which session to pick: `0` = newest (default), `1` = previous, etc. Ordered `started_at DESC`. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

## kangentic_get_session_events

Read parsed events from a session's `events.jsonl` activity log without locating or opening the file yourself. Each line is a JSON event emitted by the Claude Code hook bridge (`PreToolUse`, `PostToolUse`, `Stop`, `Notification`, etc.). Useful for idle-detection debugging, tracing tool usage, or replaying what an agent did. Provide either `taskId` or `sessionId`. Files over 1MB are read as a bounded tail window (the last 1MB): the response sets `truncated: true` and `totalBytes`, the `since`/`eventTypes` filters apply within the scanned window, and a huge file may therefore return fewer than `tail` matches.

On a remote project this file is built on this computer from what the host relays, so it has no original an agent could open. `data` carries `location: 'local'` and `copy: true`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID. Picks the latest session by default. |
| `sessionId` | string | No | Kangentic session UUID (the `sessions.id` column). |
| `agent` | string | No | Which of the task's agents to read. `"task"` (default) is its own agent. `"design"` is its Design agent, and `taskId` may then be left out to mean the caller's own task. |
| `sessionIndex` | number | No | When `taskId` is given, which session to pick: `0` = newest (default). |
| `tail` | number | No | Return the last N matching events. Default 200, hard cap 2000. |
| `since` | number | No | Epoch milliseconds. Only return events with `timestamp >= since`. |
| `eventTypes` | string[] | No | Only return events whose `hook_event_name` or `type` is in this list (e.g. `["PreToolUse", "Stop", "Notification"]`). |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

## kangentic_get_activity_intervals

Read the durable activity-disposition history for a task, its Design agent, or a session: every span the agent spent `'active'` (working on its own) or `'idle'` (needing the user - covering both the `idle` and `permission` engine states) since Kangentic started tracking it. This SURVIVES app restarts and session end - it is written the moment the activity engine commits a transition, independent of the in-memory engine state and of `events.jsonl` (which records raw hook events, not committed transitions, and is not reliably retained). Use it to answer "how long has this task been waiting on me" or "how much of this session was the agent actually working vs blocked on approval/input". Provide either `taskId` (every session the task has ever accumulated - a resume creates a new session row) or `sessionId` (one session only).

A task's Design agent is recorded too, under the task's own id with `agent: "design"`, and `taskId` returns only one of the two agents: its own by default, its Design agent with `agent: "design"`. When the task's own agent has no rows and its Design agent does, the answer says to pass `agent: "design"`. A Design agent's time stays out of the Usage page's Avg Active tile and out of the task report. A `sessionId` reads that session's rows whichever agent it is. A Command Terminal and a workflow's own agent are not recorded.

Response shape:

- `agent` - which of the task's agents the rows are, when the call named a task.
- `intervals` - raw rows (`id`, `sessionId`, `taskId`, `agent`, `disposition`, `state`, `previousState`, `enterTrigger`, `exitTrigger`, `startedMs`, `startedAt`, `endedMs`, `endedAt`, `durationMs`, `recordedAt`, `reasonKind`), oldest first. `startedAt`/`endedAt` are UTC ISO 8601 mirrors of `startedMs`/`endedMs` (stored, not computed on read) - `endedAt` is `null` exactly when `endedMs` is. `reasonKind` says what kept the session in that state: an `active` row with `background-shell` is time the agent's turn was over and only a command it left running held the session; `null` on rows from before the field.
- `totals` - `{ activeMs, idleMs }`, summing `durationMs` across CLOSED intervals only.
- `openIntervals` - intervals still in progress (`durationMs` is `null` until closed), each with its `reasonKind`, `startedAt` and a `liveElapsedMs` computed at read time so a still-parked task is not silently excluded from an elapsed-time answer.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID. Returns intervals across every session the task has ever had. |
| `sessionId` | string | No | Kangentic session UUID (the `sessions.id` column). Returns intervals for that session only. |
| `agent` | string | No | Which of the task's agents to read. `"task"` (default) is its own agent. `"design"` is its Design agent, and `taskId` may then be left out to mean the caller's own task. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

## kangentic_wait_for_turn

Wait until a task's agent, or its Design agent, finishes its turn, and say how it ended. An agent that sent work to another one with `kangentic_send_session_message` calls this instead of polling saves, transcripts or `kangentic_list_sessions`, none of which say whether the agent is still working. A Command Terminal that judged a Design agent's progress by its saves reported it "still mid-pass" when the saves had nothing to say about its turn, which is why the tool exists (#1497).

It reads main's activity engine and changes nothing. The engine runs on the hook records a remote host relays, so the tool works on an SSH project as on a local one. While an SSH link is down the engine holds the last state, so the wait times out instead of reading the drop as the end of a turn.

The answer is about a turn, not a state. An agent that is idle may not have started on the message just sent. A send to a Design agent that is not up returns at once while the agent starts, and a `deliverWhen: "idle"` send is held for the next idle. The wait answers `idle` only when all three hold:

- A turn ended at or after `since`.
- That turn ended after the Enter of the last message pasted into the agent.
- No message is still on its way to the agent: a start in progress, a send held for idle, or a paste still queued.

The Enter check covers the moment between a paste and the agent showing as working. In that moment the agent still reads idle with nothing pending, and its previous turn's end would otherwise pass. The wait times from the Enter, not from the paste's proof of submission, because that proof can come after a short turn has already ended.

With `since` left out, the wait uses the time the caller's newest message to that agent went in. It takes the earlier of that message's `session_messages_sent` row and the Enter of the last paste into the running session. The row is written once the paste proved it submitted, which can be after the turn it started has begun or even ended, so the Enter is the better time while the agent still runs. When a later message from someone else went in, the row is the earlier one. With no row from the caller, it is the call's own start. So "send, then wait" catches a turn that ended before the wait began, and an agent that never started a turn keeps the wait going.

| `outcome` | Meaning |
|-----------|---------|
| `idle` | A turn ended at or after `since`, and nothing is on its way to the agent. |
| `permission` | The agent waits on a question or an approval from the owner. Returned whenever it began, since waiting longer cannot change it. |
| `exited` | The session the wait saw exited or was removed. |
| `not_running` | No session runs and none is starting. |
| `timeout` | None of the above within `timeoutMs`. Call again to keep waiting. A cancelled request also ends as `timeout`. |

One call waits at most 45 s, the ceiling `kangentic_browser_wait` measured against Claude Code's MCP client (a 60 s call came back as the client's own timeout). A caller cannot wait on its own session, whose turn cannot end while it sits in the call. The wait also ends when the client cancels the request.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID (numeric display ID or full UUID). Required for the task's own agent. With `agent: "design"` it may be left out to mean the caller's own task. |
| `agent` | string | No | `"task"` (default) is the task's own agent. `"design"` is its Design agent. |
| `since` | number | No | Epoch milliseconds. Only a turn that ends at or after it counts. |
| `timeoutMs` | number | No | Longest wait in milliseconds. Default 30000, at most 45000. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

Returns a short answer in words, then a JSON block: `outcome`, `state` (the engine state at the answer, or `null` with no session), `sessionId`, `turnEndedAt` (UTC ISO 8601, or `null`), `turnStarted` (whether a turn began at or after `since`), `pendingSends` and `waitedMs`.

## kangentic_reserve_dev_ports

Reserve free TCP ports before starting a dev server, so two agents working at the same time never
bind the same one.

Kangentic does not decide what a project's ports should be - the project already does, in
`angular.json`, a vite config, a compose file - so **nothing is reserved until something asks**.
What Kangentic can do that a project cannot is see every task and every project on the machine at
once. Reach for this only when the configured port might already be taken: several tasks sit in one
board column and run concurrently, and they all default to the same port.

Request every port you are about to bind in ONE call. A project needing an API and a frontend asks
for 2, because asking twice leaves a window where a sibling task takes the second. Each returned
port has been probed as genuinely free, not merely unclaimed. Fewer ports than requested means the
range ran out - fall back to the project's own configured ports for the rest.

Reservations persist for the life of the task, so a restart reuses the same ports. They are released
when the task (or its project) is deleted, and those are the only two release paths for a port an
agent reserves - nothing reclaims in the background, so a range that fills up stays full. The one
other lease is the Design agent's served build (the `serve` command in `kangentic.json`, #1495). It
is held under its own key, `design-serve:<task id>`, so it never shows as one of the task's ports or
fills its `{{port}}`, and it is released when the server's session ends: the card leaves the column
the server started in, or the Design agent ends.

The ledger spans every project in ONE Kangentic instance, not the machine: it lives in the global
database, whose path honours `KANGENTIC_DATA_DIR`, so a `/preview` keeps its own. The bind probe is
what holds across instances and against every other process on the machine.

The scan range is `devServer.portRangeStart` / `portRangeEnd` (default 7300-7499), chosen to miss the
common framework defaults - 3000, 4200, 4321, 5000, 5173, 8000, 8080.

On a project that runs on an SSH host the server is started on the host, at exactly the reserved
number. Kangentic forwards that port to the same number on the user's computer as soon as the server
listens, so `http://localhost:<port>` there and the Browser pane reach it (see
[SSH remote](../../platforms/ssh-remote.md), "Dev servers on a host"). A port must be free on both
ends, so the scan also skips what a server on the host listens on, and a host that cannot say
reserves nothing and returns an error. The response carries `data.onRemoteHost: true`, and `data.location`
is `host` or `local`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | The task reserving the ports, as a display ID (`42` or `#42`) or a UUID. Defaults to the caller's own task. |
| `count` | number | No | How many ports to reserve (1-10). Default 1. Ask for all of them at once. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

Both port tools resolve `taskId` to the task's UUID before they touch the ledger
(`resolvePortTask`), since the ledger is keyed by UUID. Before task #952 a display ID was used as the
key as given, and reserved ports under a task that does not exist. With no `taskId`, the caller's own
task comes from the MCP request's caller segment, not from the parameters. A call from no task, or
from a task that is not in the target project, is refused with a line saying to pass `taskId`.

## kangentic_switch_account

Restart the calling task's own session on another of the user's listed accounts, resuming its
conversation (task #1113). An agent that needs another login (a plan, a claude.ai connector) calls
this instead of suggesting `/login`: a `/login` replaces the login of the folder the session runs in,
for every session on it, and the account Kangentic listed there is then one Sign in away.

The task is always the caller's own, from the MCP request's caller segment, never a parameter. The
call answers at once and tells the agent to end its turn. When that turn ends, or two minutes later
for an agent that keeps working, the session restarts on the account through the same path as the
continuation at a usage limit, with a prompt that names the account. The list's order is left alone.
A second call before the turn ends replaces the first, so the session moves once, to the account
named last. An email that names two accounts, in two organizations, picks the one that can run and
is not the session's own login.

Refusals are recoverable and list the accounts that can run: no running session, an agent without
accounts, an agent whose conversations stay on their account (Codex), an account the list does not
name, one that cannot run now (signed out, or `replaced`), one with no subscription the agent can use
(its plan lapsed or the provider refuses it, task #1278; the user brings it back with Try again on its
row), one at its usage limit (with the time it has usage again, task #1247), and the login the
session already runs as. The accounts it lists are
the ones with room, so a full account is never offered.
The phone's board tools do not offer it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `account` | string | Yes | The account to switch to: its email as Settings > Accounts lists it. |

## kangentic_check_dev_ports

Report what Kangentic has reserved for a task **and** what the machine actually says about those
ports. Reserves nothing.

Every port reported is probed, because a reservation is a promise rather than a fact. Reading the
ledger alone is silent about the case that bites most often: a dev server the user started outside
Kangentic entirely, on a port the ledger never handed out. Pass `ports` to ask about specific
numbers - the ones a project's own config pins - which is the only way to learn that short of trying
to bind and failing.

Each port comes back with two fields, giving four answers:

| `reservation` | `listening` | Means |
|---|---|---|
| `this-task` | `true` | Yours, server already running |
| `this-task` | `false` | Yours, nothing on it - free to start |
| `other-task` | either | Another task holds it; reserve a different one |
| `null` | `true` | **In use outside Kangentic** - taken, though nothing reserved it |
| `null` | `false` | Genuinely free |

The other task is deliberately not named: a caller needs to know a port is spoken for, not whose it
is. An empty result is the normal state for a task using its project's own configured ports.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `taskId` | string | No | Task ID (display ID, `#N`, or UUID). Defaults to the caller's own task, resolved as for `kangentic_reserve_dev_ports`. |
| `ports` | number[] | No | Extra ports to check alongside the task's own reservations (at most 20). Each is probed. |
| `project` | string | No | Project selector (name or UUID). Defaults to the URL-path project. |

Returns `data.location`, `data.ports` (the task's own reservations, unchanged) and `data.statuses` (one
`{ port, reservation, listening }` row per port checked). For a project on an SSH host, `listening` is
`{ local, host }`, and the host's answer decides whether a server is up: a forward's own `ssh` keeps
listening on this computer after the server stops. `host` is `null` when the host could not be read,
and the message then calls the port unknown, never free. It also returns `data.forwards`, one
`{ port, state, detail?, localUrl, hostUrl }` row per reserved port: `forwarding` (reachable at
`localhost` on the user's computer), `waiting` (nothing listens on the host yet) or `blocked` (with
`ssh`'s words, or that the port is in use on the user's computer). A server on a port that was not
reserved is not forwarded, so the Browser pane cannot reach it, and the message says so.
