---
type: Reference
title: Session tables
description: Schema and invariants for sessions (status, suspended_by, PTY grid, tool_breakdown), usage_history per-leg cost deltas, transcript chunks, handoffs, session_messages_sent, session_typed_messages, design_guide_deliveries, design_agent_usage, the conversation_turn_usage and turn_spawn_links token ledger, session_activity_intervals, and command_terminal_history.
tags: [database, schema, sessions, usage]
sources:
  - resource: src/main/db/migrations/project-schema.ts
    title: session, usage and ledger tables
  - resource: src/main/db/repositories/sent-session-message-repository.ts
  - resource: src/main/db/repositories/session-typed-message-repository.ts
  - resource: src/main/db/repositories/design-guide-delivery-repository.ts
  - resource: src/main/artifacts/design-guide-delivery.ts
  - resource: src/main/db/repositories/design-agent-usage-repository.ts
  - resource: src/main/artifacts/design-agent-usage.ts
    title: when the design guide goes to an agent
  - resource: src/main/held-messages/held-messages.ts
    title: held messages, the log's held rows
  - resource: src/main/retrieval/conversation/conversation-usage-store.ts
  - resource: src/main/activity-engine/activity-interval-store.ts
  - resource: src/main/pty/buffer/transcript-writer.ts
  - resource: src/main/db/repositories/command-terminal-history-repository.ts
  - resource: src/main/db/repositories/remote-command-terminal-repository.ts
  - resource: src/main/ipc/helpers/command-terminal-history.ts
  - resource: src/main/ipc/handlers/session-transcript-path.ts
    title: the writers of sessions.transcript_path
---
# Session tables

## remote_command_terminals table

Each row owns one running Command Terminal on an SSH host. The project database identifies the
project. The row records the Kangentic session UUID, host, process tag, slot, agent, both checkout
paths, and the available conversation and terminal settings. The session UUID identifies the PTY
even before the CLI reports its conversation ID. Launch saves the row before asking the host to
start a PTY. The row survives desktop quit and is cleared when the terminal ends, when the host
confirms that its PTY is gone, or when the app can never take it back (see
[Restored after a restart](../architecture/sessions/transient-sessions.md#restored-after-a-restart)). Opening prompt text is omitted from this table.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| session_id | TEXT | PRIMARY KEY, NOT NULL | |
| host_id | TEXT | NOT NULL | |
| task_tag | TEXT | NOT NULL | |
| slot | TEXT | NOT NULL, UNIQUE | |
| cwd | TEXT | NOT NULL | |
| host_cwd | TEXT | NOT NULL | |
| agent_name | TEXT | NOT NULL | |
| agent_session_id | TEXT | | NULL |
| branch | TEXT | | NULL |
| permission_mode | TEXT | | NULL |
| used | INTEGER | NOT NULL | |
| cols | INTEGER | | NULL |
| rows | INTEGER | | NULL |

## sessions table

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | TEXT | PRIMARY KEY | |
| task_id | TEXT | NOT NULL, FK->tasks | |
| session_type | TEXT | NOT NULL | |
| agent_session_id | TEXT | | NULL |
| isolated_swimlane_id | TEXT | | NULL |
| command | TEXT | NOT NULL | |
| cwd | TEXT | NOT NULL | |
| permission_mode | TEXT | | NULL |
| prompt | TEXT | | NULL |
| status | TEXT | NOT NULL | 'running' |
| exit_code | INTEGER | | NULL |
| started_at | TEXT | NOT NULL | |
| suspended_at | TEXT | | NULL |
| exited_at | TEXT | | NULL |
| suspended_by | TEXT | | NULL |
| total_cost_usd | REAL | | NULL |
| total_input_tokens | INTEGER | | NULL |
| total_output_tokens | INTEGER | | NULL |
| model_id | TEXT | | NULL |
| model_display_name | TEXT | | NULL |
| used_percentage | REAL | | NULL |
| applied_model | TEXT | | NULL |
| applied_effort | TEXT | | NULL |
| total_duration_ms | INTEGER | | NULL |
| tool_call_count | INTEGER | | NULL |
| lines_added | INTEGER | | NULL |
| lines_removed | INTEGER | | NULL |
| files_changed | INTEGER | | NULL |
| tool_breakdown | TEXT | | NULL |
| compaction_count | INTEGER | NOT NULL | 0 |
| last_pty_cols | INTEGER | | NULL |
| last_pty_rows | INTEGER | | NULL |
| result_tokens_read_at | TEXT | | NULL |
| transcript_path | TEXT | | NULL |
| cli_target | TEXT | | NULL |
| start_head_sha | TEXT | | NULL |
| launch_failed_at | TEXT | | NULL |
| start_blocked_reason | TEXT | | NULL |
| account_id | TEXT | | NULL |
| open_turn | TEXT | | NULL |
| carried_owner_turn | TEXT | | NULL |
| agent_never_ran_at | TEXT | | NULL |
| conversation_missing_at | TEXT | | NULL |
| prompt_owed_swimlane_id | TEXT | | NULL |
| owed_messages | TEXT | | NULL |
| queued_at | TEXT | | NULL |

`open_turn` and `carried_owner_turn` keep the owner's message alive across a restart that cuts a turn off before its Stop (`src/main/automations/turn-end/carried-owner-turn.ts`, kangentic-mobile #160). `open_turn` is JSON `StoredTurnPosition` (`agentSessionId`, `byteOffset`, `startedAt` as UTC ISO, and `opensConversation: true` on a fresh spawn's first turn read from byte 0, kangentic.com #173): where the session's open turn began in its transcript. The flag with any other offset reads as none, and a flag that is not literal `true` is ignored. The turn-end runner writes it from the session manager's `'turn-anchor'` event when a turn starts or its anchor moves, and clears it when the turn end takes the anchor. A quit, kill or exit leaves it set. `carried_owner_turn` is JSON `CarriedOwnerTurn` (the same fields plus `recordIds`, the earlier records the read spans, oldest first). A recovery resume writes it on the record it starts (`SessionRepository.carryOpenTurn`): the old record's own `carried_owner_turn` when it still holds one, else its `open_turn`. A carried turn from another conversation than the `open_turn` gives way to the `open_turn`, so a second restart in a fresh start's first turn still carries that turn. It clears both on the old record once the new record holds the carry; a new record with no row leaves the old one as it was. The session's first turn-end pass takes it (`takeCarriedOwnerTurn`), and reads the owner's messages from there when its own turn holds none. Positions only, never the owner's words. A value that does not parse reads as none. NULL on every row from before the columns (migration 114).

`transcript_path` is the transcript file the agent reported. Its status line writes it whenever it changes, and its SessionStart hook fills it when the row has none. A new row for a conversation that already has one inherits the newest reported path of the same `agent_session_id` at insert (`SessionRepository.insert`), because a resumed Claude conversation keeps writing the file it started in. A path the row's own agent had already reported when the row is written comes ahead of the inherited one.

Valid session_type values: `claude_agent`, `codex_agent`, `gemini_agent`, `qwen_agent`, `aider_agent`, `cursor_agent`, `copilot_agent`, `warp_agent`, `kimi_agent`, `opencode_agent`, `droid_agent`, `ollama_agent`, `grok_agent`, `antigravity_agent`, `goose_agent`, `kilo_agent`, `run_script`.

Valid status values: `running`, `queued`, `suspended`, `exited`, `orphaned`.

Valid suspended_by values: `user` (an explicit pause: the desktop Pause button or a paired phone's `pause-session`), `auto` (the idle timeout paused an agent that was waiting on the user), `low_memory` (a low-memory pause an earlier version made; nothing writes it now), `system` (shutdown, task move, or a column/Board Profile edit turning `auto_spawn` off via `reconcileAutoSpawnChange`), or `NULL` (legacy records, treated as `system`). `user`, `auto` and `low_memory` are held pauses (`isHeldPause`, `src/main/transition-engine/held-pause.ts`): neither a restart nor an auto-spawn column starts the task again until the user resumes it, or for `auto`, opens the task or moves it into a column that starts agents (`isLiftableIdlePause`). `low_memory` stays valid so rows an earlier version wrote read correctly, and such a task waits for a person to resume it. The one exception is a task in a running workflow, which that version brought back by itself: startup recovery resumes it like a quit's suspend, so an upgrade does not stall its workflow (`isRunningWorkflowMemoryPause`, `resume-suspended.ts`). No migration touches those rows. The low-memory pause wrote `auto` before task #952, so a record from then reads as an idle-timeout pause and stays paused for the user. The column is TEXT with no CHECK constraint, so neither `auto` nor `low_memory` needed a migration.

`used_percentage` is the occupancy the card's bar last showed, captured with the other metrics. An agent a host kept running writes nothing until it next acts, so a take-back seeds the bar from this rather than 0%. NULL when occupancy was never known. Distinct from `total_input_tokens`: some CLIs paint a percent and no token count.

`total_cost_usd` and `total_duration_ms` are the agent's RUNNING totals for the whole conversation, and a `--resume` is a new row, so a task's rows must never be summed flat (the same trap the `usage_history` section below describes). Every summary read (`getSummaryForTask`, `listAllSummaries`, and `BOARD_TASK_FACTS_SQL` in `src/main/retrieval/board-task-facts.ts`) takes one value per conversation (`COALESCE(agent_session_id, id)`), its `MAX`, and adds the conversations: on one dogfooding task, $47.58 where the flat sum read $75.46. Tokens come from each conversation's latest costed row that reported tokens: a row with a cost and no tokens is no reading, so it never zeroes the conversation. A task with no token reading at all reads 0 in the summary and null in the board facts. Tool calls and compactions are per-run counters and sum. Churn reads every row of the task, costed or not. A run's own share (the completed task view's Runs table, `kangentic_list_sessions`) is `legDeltas` in `src/main/usage-stats/leg-deltas.ts`, which skips a row with no reading as a baseline, so an empty row between two legs cannot book the next leg's whole running total.

`isolated_swimlane_id`: NULL = the task's main session; a swimlane id = the separate, context-isolated session belonging to that `isolated`-strategy column. Lets one task hold multiple independently-resumable sessions (see [Isolated Sessions](../architecture/sessions/spawn-flow.md#isolated-sessions-per-column-session-model)).

Valid permission_mode values: `default`, `plan`, `acceptEdits`, `dontAsk`, `bypassPermissions`, `auto` (see `PermissionMode` type in `src/shared/types.ts`).

`tool_breakdown` is JSON-encoded `PerToolStat[]` (see `src/shared/types.ts`). One entry per distinct tool name with `callCount`, `totalDurationMs`, `interruptedCount`, optional `costUsd` / `inputTokens` / `outputTokens` when the adapter emits per-tool telemetry on `tool_end` events, and an optional `resultTokens` estimate (the size of the tool's results in the main conversation, from the agent's transcript; not billed tokens). `totalDurationMs` pairs each end with its own start by `toolId`, falling back to FIFO by tool name only for events without one. It is run time only: a call that paused for the user's answer or approval is counted but its time is left out, and the optional `waitedCount` says how many such calls the row has. A permission prompt (an `idle` event with `detail: permission`) is credited to the most recently started call still running in the current turn, the same call the activity engine records as `permissionAwaitedToolId`. Nothing marks the moment the user answers, so a waited call's time cannot be split into waiting and running. Rows saved before that pairing are corrected once from their event logs (see [`schema_meta`](board-tables.md#schema_meta-table)), `waitedCount` included. NULL on records captured before the column existed and on records whose session produced no tool events. Written by `captureSessionMetrics` from `UsageAccumulator` (`src/main/activity-engine/usage-accumulator.ts`), which pairs `tool_start` / `tool_end` timestamps in a per-session aggregator and is tracked independently of the bounded event cache so totals are not truncated for long sessions. A second, fire-and-forget writer, `SessionRepository.updateTranscriptToolCounts` (invoked via `refineTranscriptToolCounts` in `session-metrics.ts`, mirroring the [token refinement](../integrations/agents/session-history.md#claude)), backfills `tool_call_count` / `tool_breakdown` from the agent's own transcript when the live `UsageAccumulator` count is NULL or 0 (e.g. a parked/suspended session whose `tool_start` / `tool_end` hook events never reached the accumulator) - it never overwrites a nonzero live count, since the live count carries real durations and an interrupted tally the transcript-derived breakdown cannot. Over a nonzero live count it merges only the transcript's per-tool `resultTokens` onto the live entries, matched by tool name. For Claude both read only the calls made since the session's own start, because its transcript holds every `--resume` of the conversation while a record covers one run. Grok and Antigravity cannot scope their transcript reads, so their empty-count backfill counts the whole transcript and runs only for a conversation's first run (see below), and they supply no `resultTokens`. The run-end backfill also closes its window at the moment the run ended, so a resume that follows at once cannot add the next run's calls to this record.

Each record's `tool_call_count` and `tool_breakdown` hold its own run only, and nothing writes a total back. Every resume is a new record, so the two readers that want a total merge at read time with `mergeToolBreakdowns` (`src/main/usage-stats/tool-call-totals.ts`), which sums each tool's fields by name. The context bar's tool-call count and popover cover the session's track: the records of the same `task_id` and `isolated_swimlane_id`, any agent, the live record excluded by id and replaced by the live accumulator (`SessionRepository.getEarlierRunToolTotals`). The completed task view's Total covers every record its own `tool_call_count` sums, and each run in its Runs table shows its record's own rows. A run that ended at app quit has no `resultTokens`, because the run-end backfill never runs on the synchronous quit path. When a later run of the track spawns, `fillEarlierRunResultTokens` (`session-metrics.ts`) reads each such record's estimates from its own transcript window, from its `started_at` to the next run's start, and writes only `resultTokens`. It reads only agents that declare `scopesTranscriptReadsByTime`, and looks for the transcript under the record's own `cwd`, then under later runs' cwds of the same conversation, since resuming in a renamed worktree moves the history. A read that answered but left the record nothing to keep stamps `result_tokens_read_at` (UTC ISO), so that transcript is not parsed again on every launch; a transcript found under no cwd is looked for once per launch; a read that failed is tried again once 10 seconds have passed (`FAILED_FILL_RETRY_MS`), since the popover reads on every tool call. The spawn queues its fill behind other background transcript reads. The popover's read shares a fill that is reading or done, but a queued fill that has not started is overtaken: the popover reads that window at once, and the queued fill stands down when its turn comes. The run-end count backfill has the same scoping limit: for an agent without the flag it reads only a conversation's first run, because its whole-transcript count would include the earlier runs (`SessionRepository.hasEarlierRecordOfConversation`). Rows written before that rule may still carry such an inflated count.

`transcript_path`: the transcript path the agent reported for the session. It has two writers (`ipc/handlers/session-transcript-path.ts`) and one insert-time source, and each carries a path the agent reported, never one derived here:

- **The status line** (`persistTranscriptPath`, `SessionRepository.setTranscriptPath`), from the session manager's `usage` event whenever the path changes, never per status tick. It is the authority and overwrites.
- **The SessionStart hook** (`persistHookTranscriptPath`, `SessionRepository.fillTranscriptPath`), from the session manager's `'transcript-path'` event. It writes only a row whose path is NULL. Nothing makes the status line run before a session ends, and rows of never-turned sessions reached a restart with no path (Sentry DESKTOP-2M), so this is what such a row keeps. Only the hook of the session's own conversation counts, and never one from an SSH host.
- **The insert** (`SessionRepository.insert`) takes the path its agent had already reported when the caller passes one, which only a record written after its agent started has (an early agent adopted once its worktree's setup script ends, `TransitionEngine.commitSessionRecord`). Otherwise it inherits as described above.

The resume check (`assessResumeConversationWithEvidence`, see `docs/architecture/sessions/resume.md`) reads it to prove a conversation's file is gone after a quit or a removal deleted the session's own folder: a deleted conversation with turns is `expired`, and a missing file on a row with no turns is `never-started`. NULL when the agent never reported one; there is no backfill, since the check reads a surviving session folder as its fallback.

`cli_target`: where the session's agent CLI ran when it was not this machine, as JSON (`StoredCliTarget`), for a CLI installed in a WSL distro and configured by its `\\wsl.localhost\...` path: the distro, its home as Linux and share paths (`homeLinux`, `homeUnc`), the share root (`uncRoot`), the agent home overrides its shell sets (`env`, only the `WSL_ENV_KEYS` names such as `CODEX_HOME`, never the rest of the distro's environment), and the CLI's own path as the distro sees it (`linuxCliPath`, an absolute Linux path or nothing), for a reader that asks the CLI itself after the session (OpenCode, whose distro database a share cannot read safely; `targetOfPlace`). Written once at insert by the spawn paths (`serializeCliTarget`, `src/main/agent/shared/cli-target.ts`) and read back with `parseStoredCliTarget`, which reads anything it does not recognize as this machine. That distro holds the session's transcripts and leftover processes after it ends, and every reader finds them from this column with no call into the distro (`placeOfRecord`): the Conversation viewer, the index and archive in the retrieval worker, the MCP transcript tools, the resume check, and the metrics backfill. Reading a stopped distro's share starts the distro, so the readers nobody asked for (the index and archive walks, the Command Terminal's Earlier list) skip a row whose distro is stopped (`mayReadPlaceUnattended`) and read it on a later pass. NULL for this machine, which every row before the column is.

`last_pty_cols` / `last_pty_rows`: the PTY grid the session last had, its spawn grid and then every applied resize except a phone's (a phone-held grid is the size guard's to give back). Written by `SessionRepository.updatePtyGrid` from the session manager's `pty-resize` event (`ipc/handlers/session-grid-persistence.ts`), at each change rather than at suspend, so an OS kill keeps it too and the synchronous quit path writes nothing. Read back as `SpawnSessionInput.restoredGrid` when the session is resumed with no in-memory predecessor to take a grid from: startup recovery after a desktop restart, a pty host crash, or a Resume or move after a restart (through the spawn intent of the record it retires). A grid under 20 rows is not restored. NULL = never recorded.

`launch_failed_at`: when a FRESH launch was found never to have started, UTC ISO, written by `SessionRepository.markLaunchFailed` under the task lock as its pause lands. The agent wrote no conversation, so the resume check reads the record as `never-started` when it has no turns, and a Resume replays the lineage's `prompt`, read from its oldest record, with no template over it ([A failed fresh launch keeps its prompt](../architecture/sessions/agent-absence-sweep.md)). NULL on every other record. A resume whose CLI named a missing conversation, with no turns in its lineage, is marked too (`markResumeMiss`, once its pause lands), except on an SSH host, where it answers `host_retry` and its retry asks the host, and so is a fresh launch refused at promotion (`agent-start-refused`).

`agent_never_ran_at`: when the fresh launch that minted this record's `agent_session_id` ended, or waits queued, with its CLI never run, or ended with its agent never seen and no transcript of it found, UTC ISO (Sentry DESKTOP-2M). The resume check reads a lineage whose minting record carries it, and has no turns, as `never-started` and owes its prompt. `SessionRepository.markAgentNeverRan` writes it only when the caller says the launch minted the id (`SpawnSessionInput.mintedAgentSessionId`) and the row agrees, holding an id no other row of its task holds, so a resume is never marked. Four writers: the session manager's `'launch-ended-before-agent-ran'`, when a launch ends with no sign its agent started and either no output at all or, for an adapter that reports its start, no typed line run (`SessionManager.agentNeverRan`); its `'launch-ended-agent-unseen'`, for a launch whose typed line ran and whose agent never showed, once the adapter finds no transcript of it; the quit's `markSessionsSuspended`, by the first of those tests; and the insert of a spawn that queued or whose terminal failed to start, on both spawn chokepoints. A queued record's promotion takes it off (`promoteRecord`). On a `queued` record it is also what tells a fresh start from a resume: `settleQueuedRecord` reads it off the row (`queuedRecordKind`), keeps a marked record `suspended` with its prompt through a quit or a pause, and exits it on a move. Unlike `launch_failed_at` it is no failure: it blocks no idle-pause lift and leaves held messages alone. NULL on every row from before the column (migration 115).

`conversation_missing_at`: when this RESUME's CLI said its conversation does not exist, for a conversation that had turns and whose every recorded transcript path failed with ENOENT, UTC ISO (Sentry DESKTOP-7D). `markResumeMiss` writes it (`SessionRepository.markConversationMissing`) once the pause lands. The resume check reads a lineage with turns whose retiring record carries it, under the same `agent_session_id`, as `expired` while those paths are still missing, so the next start is fresh with a recap instead of the same `--resume`. Not `launch_failed_at`, which replays the lineage's prompt: this conversation already answered it. Never written for a record on an SSH host. NULL on every other record and on every row from before the column (migration 132).

`prompt_owed_swimlane_id`: the column a queued RESUME was written for, while its command has not run (#1235). A task that arrives in a column at its agent limit suspends its agent and queues a resume whose command carries the column's message, and that message lives nowhere else, since the record's `prompt` is the opening as launched. `TransitionEngine.commitSessionRecord` writes it (`SessionRepository.markPromptOwed`) when it writes a resume `queued` with a prompt on its command line, and startup recovery writes it again on a replay that queues. The promotion takes it off (`promoteRecord`), because the command then runs. A quit, a Pause or a move that settles the record suspended keeps it, and so does a crash that leaves it orphaned. While the task is still in that column (`owedQueuedPromptOf`), startup recovery resumes the conversation on the record's `prompt`, or keeps the record for Resume when its resume command cannot carry it, and the Resume button opens on it. Opening the task declines rather than resume quietly. A task in another column owes nothing. NULL on every other record and on every row from before the column (migration 116).

`owed_messages`: the column messages a QUEUED start is still to type at its agent, as JSON, `{ "swimlaneId", "messages": [{ "message", "mode", "runId"? }] }`. A column's slash command on a task's first start cannot follow the task's prompt on the command line, so it is typed once the agent is up, and until then this is the only copy that outlives the process. `SessionRepository.markMessagesOwed` writes it only on a `queued` row, and the promotion takes it off (`clearQueuedMarks`). A quit, a Pause and a crash keep it. While the task is still in that column (`owedMessagesOf`), Resume and startup recovery type the messages at the new session. Opening the task declines. NULL on every other record and on every row from before the column (migration 125).

`queued_at`: when a start that still waits for its turn was queued (UTC ISO). `SessionRepository.insert` writes it on a row it inserts `queued`, and the promotion takes it off (`clearQueuedMarks`). A quit, a Pause and a crash keep it, since each overwrites the `status` that said the start was waiting. Startup recovery reads it to start a limited column's running agents ahead of the tasks that only waited. NULL on every other record and on every row from before the column (migration 126).

`start_blocked_reason`: why this record's start never reached an agent (`StartBlockedReason`): `never-started`, `folder-missing`, `worktree-missing`, `worktree-taken` (on an SSH host the folder is not provably the task's, found by startup recovery, which sets it on the placeholder and never writes it here), `spawn-failed`, `prompt-too-long`, `shim-unreadable` (a `.cmd` shim a PowerShell or Git Bash line had to step around for an operator cmd would act on, and could not read) or `host-terminal-live` (an SSH host refused the start because the task's earlier terminal was still alive there, and settling it did not clear it). Written by `SessionRepository.setStartBlockedReason` when a start fails for good, and read by startup recovery onto the suspended placeholder, so a card still says why after a restart. The registry row carries the same value as `Session.startBlockedReason`, which the card and Agent Monitor footers read: a warning-toned label in place of "Paused", with the reason in the hover tip. Each start is a new record, so a later start clears it. TEXT with no CHECK constraint. NULL for every session that started.

`account_id`: the agent account the session ran on, an `agent_accounts.id` in the global database (see [Storage model](storage-model.md#agent_accounts-table) and [Agent accounts](../integrations/accounts.md)). Written at insert from the account the spawn resolved, which names the home the session started in: a login replaced in that home later re-points the live session in memory, never this column. Task cleanup reads it to stop the agent's background session under that account's home (`task-cleanup.ts`). No foreign key, since the row lives in another database. NULL means the agent's own login, which every row from before the column is.

`start_head_sha`: the worktree HEAD an isolated column's session started on, read just before its spawn (`TransitionEngineServices.readStartHead`) and written at insert. When the task's main conversation resumes after such sessions, its return recap lists the first-parent commits since the earliest of them that recorded one (`SessionRepository.listIsolatedSince`, see [Resume](../architecture/sessions/resume.md#a-return-to-the-main-conversation-opens-on-a-recap)). Startup recovery copies it onto the record it writes for the same pass. NULL for a main session, when HEAD could not be read, and for rows from before migration 97; a recap then lists what a later session's anchor shows, or no commits.

Indexes: `idx_sessions_task_started` on (task_id, started_at DESC), `idx_sessions_task_type_isolation_started` on (task_id, session_type, isolated_swimlane_id, started_at DESC) (the resume-decision hot path for per-column isolated sessions), `idx_sessions_status` on (status), `idx_sessions_agent_session_id` on (agent_session_id).

## usage_history table

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | TEXT | PRIMARY KEY | |
| session_record_id | TEXT | NOT NULL UNIQUE | |
| recorded_at | TEXT | NOT NULL | |
| session_started_at | TEXT | NOT NULL | |
| session_type | TEXT | | NULL |
| conversation_id | TEXT | | NULL |
| cumulative_cost_usd | REAL | | NULL |
| cumulative_duration_ms | INTEGER | | NULL |
| total_cost_usd | REAL | NOT NULL | |
| total_input_tokens | INTEGER | NOT NULL | 0 |
| total_output_tokens | INTEGER | NOT NULL | 0 |
| total_duration_ms | INTEGER | | NULL |
| tool_call_count | INTEGER | NOT NULL | 0 |
| model_id | TEXT | | NULL |
| model_display_name | TEXT | | NULL |
| lines_added | INTEGER | NOT NULL | 0 |
| lines_removed | INTEGER | NOT NULL | 0 |
| files_changed | INTEGER | NOT NULL | 0 |
| compaction_count | INTEGER | NOT NULL | 0 |
| agent | TEXT | | NULL |
| effort | TEXT | | NULL |

Indexes: `idx_usage_history_session_started_at` on (session_started_at), `idx_usage_history_recorded_at` on (recorded_at), `idx_usage_history_conversation` on (conversation_id, session_started_at) for the per-leg baseline lookup.

Append-only ledger of finalized session usage. Decoupled from `sessions` and `tasks`: rows have no foreign keys, so they survive task deletion, bulk-archive cleanup, and revert-to-backlog. The usage dashboard's period totals (Live/Today/Week/Month/All Time), cost-per-day series, and by-model / by-agent / by-effort breakdowns read from this table via `USAGE_GET_DASHBOARD_STATS` (and the `kangentic_get_usage_stats` MCP tool) so cost totals reflect every session ever finalized on the project, not just the ones whose source task still exists.

**Cost and duration are PER-LEG DELTAS; `cumulative_*` are the raw readings and must never be summed.** The agent reports `total_cost_usd` and `total_duration_ms` as running totals for the whole CONVERSATION, and a `--resume` is a new `sessions` row and therefore a new row here, so a flat `SUM` counted the running total once per leg. Measured on the dogfooding install: $113,948 against $50,580, and one lineage carried the identical $22.16 across about 20 consecutive rows with 0 tool calls each. `conversation_id` is the session's `agent_session_id`, which tracks CLI forks (both the resume-time reconcile and the stale-ID recovery persist the agent-reported id), so a `/clear` starts a new lineage whose first leg counts in full. A NULL `conversation_id` (a row whose `sessions` row was deleted) is its own lineage and keeps its reading.

The other summed columns were audited against the same ledger and are safe: `tool_call_count` and `compaction_count` are per-leg counters, the three git-churn columns are already held to one non-zero row per task by `setTaskGitStats`, and the token columns are per-capture snapshots (they sum without double-counting, but the sum is not a token count). The per-column evidence is on the `UsageHistoryRepository` class docblock; re-run that audit before adding a summed column.

`costKnownCount` is the one read that deliberately does NOT use the summable column: it counts rows whose `cumulative_cost_usd` is above zero, because a resume leg that did no work has a real reading and a zero delta, and 539 of 2,434 rows on the dogfooding install are exactly that. Counting the delta would let a window of only such legs claim no agent reported any cost.

`LINEAGE_DELTA_SET_SQL` in `usage-history-repository.ts` is the single definition of a delta, used by both the backfill migration and `recordSessionUsage`. The write path recomputes this leg AND every later leg of the lineage rather than deriving one delta, which is what keeps `SUM(total_cost_usd) == MAX(cumulative_cost_usd)` per lineage true even when the shutdown sweep re-captures an older leg after its successors already stored deltas. This mirrors the `setTaskGitStats` canonical-record invariant for branch-cumulative git churn, applied to a conversation lineage instead of a task lineage.

**The token columns are NOT a token count.** They hold the status line's `context_window` totals, which Claude Code 2.1.132+ reports as CURRENT CONTEXT OCCUPANCY, so summing them across sessions yields the sum of each session's last context size. The dashboard's token figures read `conversation_turn_usage` instead; these columns survive for the live-overlay baseline (`sumSessionsRepresented`) and the footer parity the snapshot semantics were chosen for.

`agent` records which agent (claude, codex, gemini, ...) ran the session, stamped generically from the session manager's recorded agent name at capture time; a one-shot migration backfills it from surviving `sessions` -> `tasks.agent` joins, and rows whose task was already deleted stay NULL (rendered as "(unknown)").

`effort` records the session's last-applied `--effort` value, stamped at capture time from `sessions.applied_effort` (the spawn/resume ground truth); a one-shot migration backfills it from surviving session rows. NULL means agent default (no flag) - a real bucket rendered as "(default)", not missing data. A session that switches effort mid-run attributes all of its usage to the final value (the same snapshot semantics as `model_id`).

`session_record_id` is the `sessions.id` of the row this entry mirrors. A workflow agent and a Design agent have no `sessions` row, so their rows hold the PTY session id instead; a Design agent's also has a [`design_agent_usage`](#design_agent_usage-table) row under the same id. The UNIQUE constraint plus an `ON CONFLICT(session_record_id) DO UPDATE` clause in `recordSessionUsage` makes capture idempotent: re-capturing the same record at suspend AND again at app shutdown updates the existing row instead of producing duplicates. Git stat columns (`lines_added`, `lines_removed`, `files_changed`) are intentionally excluded from the UPSERT's `DO UPDATE SET` clause because they are owned by `setTaskGitStats`, which runs separately after `captureGitChurn` finishes its `git diff` against the base branch (fired on every session finalization, not just move-to-Done).

`session_started_at` is used for period bucketing (`WHERE session_started_at >= ?`) so "Today" means "session started today", not "metrics flushed today" - the difference matters for sessions that finalize across midnight. Written by `captureSessionMetrics` whenever `usage` is defined (i.e. metrics were actually captured). Cost = 0 with non-zero tokens is the Claude subscription-user case (Plus/Max) and IS recorded; the gate is `if (usage)`, not `cost > 0`. The migration backfills existing `sessions` rows with `total_cost_usd IS NOT NULL` so installs upgrading to this version do not lose their lifetime totals.

TypeScript types: `UsageDashboardStats` / `UsageKpis` (the composite read shape) in `src/shared/types.ts`. Repository: `UsageHistoryRepository` in `src/main/db/repositories/usage-history-repository.ts`; the aggregation itself lives in `src/main/usage-stats/` (`usageStatsService` + pure bucketing math), shared by the IPC handler and the MCP tool.

## session_transcript_chunks table

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| session_id | TEXT | NOT NULL, PRIMARY KEY (session_id, seq) | |
| seq | INTEGER | NOT NULL | |
| chars | INTEGER | NOT NULL | |
| bytes | INTEGER | NOT NULL | |
| created_at | TEXT | NOT NULL | |
| text | TEXT | NOT NULL | |

A session's raw terminal transcript as ordered pieces, one row per flush. The `TranscriptWriter` in `src/main/pty/buffer/transcript-writer.ts` strips ANSI escape sequences from PTY output and flushes every 30 seconds, early once a session's pending buffer exceeds 64KB, each flush one INSERT of the next `seq`. The pty host's transcript worker runs the INSERT ([Output streaming](../architecture/sessions/output-streaming.md#transcript-capture)), so the last piece lands shortly after the session's exit. Each session writes to its own project's database, read from the session registry on its first output, so a background project's live session no longer writes into the focused project's database. `text` is the last column, so the size and count reads behind a tail never touch its overflow pages. Transcripts are kept whole and never trimmed, and outlive their session row: agent CLIs clean up their own session files, so this is Kangentic's durable copy of what the terminal showed. Raw `kangentic_get_transcript` by session id still reaches one whose session row is gone. A live flush never takes a `seq` below 0, which is where a legacy conversion writes. Command Terminal sessions keep no transcript.

## session_transcripts table (legacy)

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| session_id | TEXT | PRIMARY KEY | |
| transcript | TEXT | NOT NULL | '' |
| size_bytes | INTEGER | NOT NULL | 0 |
| created_at | TEXT | NOT NULL | |
| updated_at | TEXT | NOT NULL | |

The old store, one growing value per session, rewritten whole on every flush (127 to 164 ms for a 19 MB transcript). Nothing writes it now. The retrieval worker converts its rows into pieces at each project open (`transcripts.convertLegacy`), one session at a time in 64 KB pieces with negative `seq` (ahead of anything written since), deleting each legacy row once its pieces are in. That delete frees the row's whole overflow chain in one transaction and cannot be split (emptying the value first frees the same chain): 14 ms for a 19 MB row in the preview, 8 ms at 5 MB, 3 ms at 1 MB. It is the one worker write allowed past the 5 ms target, once per large row per install. Progress per session is kept in `memory_meta` (`transcript_legacy:<projectId>:<sessionId>`), so a conversion cut short resumes without writing a piece twice. A row whose session is in another project's database (misfiled while one writer followed the focused project) moves to that project; one whose session is in no project stays where it is. Until converted, a row reads as the oldest part of its session's transcript, and the pieces its conversion has written so far are left out of every read, so no text is read twice: they are the ones below seq 0 stamped with the row's own `created_at` or `updated_at`. Its delete trigger on `sessions` is dropped, so a legacy row too outlives its session.

## handoffs table

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | TEXT | PRIMARY KEY | |
| task_id | TEXT | NOT NULL, FK->tasks ON DELETE CASCADE | |
| from_session_id | TEXT | FK->sessions ON DELETE SET NULL | |
| to_session_id | TEXT | FK->sessions ON DELETE SET NULL | |
| from_agent | TEXT | NOT NULL | |
| to_agent | TEXT | NOT NULL | |
| trigger | TEXT | NOT NULL | |
| created_at | TEXT | NOT NULL | |
| session_history_path | TEXT | | |

Index: `idx_handoffs_task_id` on (task_id).

Handoffs pass session context through `session_history_path`, a pointer to the source agent's native session history file. A database created before [migration 95](migrations.md) also had `packet_json`, the context packet handoffs carried before that. It stayed `NOT NULL` after the repository stopped writing it, so every handoff insert failed until migration 95 dropped it.

TypeScript type: `HandoffRecord` in `src/shared/types.ts`. Repository: `HandoffRepository` in `src/main/db/repositories/handoff-repository.ts`.

## session_messages_sent table

Provenance for messages sent into a session via `kangentic_send_session_message` (see [Session tools](../integrations/mcp-server/session-tools.md#kangentic_send_session_message)) - by another agent, or by a human steering that session directly. The delivered message carries no in-band marker, so these rows are the only record that a turn arrived through the tool rather than being typed at the keyboard. It also holds the messages held for a task whose agent is not running ([Held messages](../architecture/sessions/held-messages.md)): the row is the hold itself.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | TEXT | PRIMARY KEY | |
| session_id | TEXT | FK->sessions ON DELETE CASCADE | |
| task_id | TEXT | NOT NULL, FK->tasks ON DELETE CASCADE | |
| caller_session_id | TEXT | | NULL |
| caller_task_id | TEXT | | NULL |
| caller_project_id | TEXT | | NULL |
| message | TEXT | NOT NULL | |
| status | TEXT | NOT NULL | |
| error | TEXT | | NULL |
| created_at | TEXT | NOT NULL | |
| template | INTEGER | NOT NULL | 0 |
| agent | TEXT | NOT NULL | 'task' |

`agent` says which of the task's agents the message was for: `task`, its own agent, or `design`, its Design agent (`SentSessionMessageAgent`). A Design agent's session is transient and has no `sessions` row, so a `design` row always has a NULL `session_id` and is keyed on the task. `agent` is what tells it from a held message, which is the only other row with no session: `listHeldForTask` reads `status = 'held'`, and a `design` row is never `held`, so the task's next agent is never handed a design brief.

`template` is 1 on a held saved prompt only. Its `message` is stored as written, and its task template variables are filled in when the hold is claimed. Every other row is 0 and is delivered exactly as written, so a person's own `{{` text is never rewritten.

Indexes: `idx_session_messages_sent_session_id` on (session_id), `idx_session_messages_sent_task_status` on (task_id, status).

`session_id` is the session that RECEIVED the message, and `task_id` is the task it was for. `status` is one of `delivered`, `queued` (both produced a turn), `refused` (a guard rejected it), `failed` (delivery threw; whether a turn landed is unknown), or, for a message held for a task with no running agent, `held`, `delivered_from_hold` (a turn, with the session that got it) and `cleared` - so a row exists for every attempt, not just the successes. `error` carries the refusal or failure detail and is NULL on success.

A held message is one row whose status moves on once. It reads `held` with a NULL `session_id` while it waits: the task may have no session at all, and a To Do move deletes the task's sessions, which would cascade a session-keyed row away. It then becomes `delivered_from_hold` with the session that got it, `cleared` when the task moved to Done or To Do first, or `failed` when its delivery began and did not finish. Every one of those writes is a compare-and-swap on `status = 'held'`, so a clear that ran first is never undone by a delivery that settles later. A deleted task, a Backlog demote and a move to another project take every row of the task with them (`TaskRepository.delete` deletes them, and `task_id` cascades).

The three `caller_*` columns are deliberately NOT foreign keys: a cross-project steer originates in a different project's database, so those ids are unresolvable locally. They are NULL for a human-driven caller with no Kangentic session.

`message` is stored as the caller supplied it, which is how a consumer correlates it to the transcript turn it produced. The delivered text is byte-identical for ordinary prose; the paste path additionally collapses CR/CRLF to LF and strips C0 control characters, so a message carrying those differs from the stored row by exactly that normalization. Reconstructing "which turns arrived this way" means filtering to `delivered` / `queued` / `delivered_from_hold`. A held message reaches its agent inside an opening message, after the column's own and numbered when there are several, so its turn holds more than the stored text.

TypeScript type: `SentSessionMessage` in `src/shared/types.ts`. Repository: `SentSessionMessageRepository` in `src/main/db/repositories/sent-session-message-repository.ts`.

## session_typed_messages table

What Kangentic itself typed into a session, so a Text match on the user's message never reads it as the user's (#1078; see [Condition and Frequency](../architecture/automations/triggers.md#condition-and-frequency)). The agent's transcript cannot tell a column message Kangentic pasted from a person's words, so a turn-end read of the user's messages drops every transcript message whose text is recorded here. Claude stores a paste wrapped as `<pasted_content id="...">`, so its adapter removes that wrapper from user entries and queued-input attachments first (`adapters/claude/pasted-content.ts`, #1138), and the text matches the hash it recorded. Only a hash is kept, never the text.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | TEXT | PRIMARY KEY | |
| session_id | TEXT | NOT NULL, FK->sessions ON DELETE CASCADE | |
| text_hash | TEXT | NOT NULL | |
| created_at | TEXT | NOT NULL | |

Index: `idx_session_typed_messages_session` on (session_id, created_at).

`text_hash` is a SHA-256 of the whole text after `normalizeForMatch`, with no length cap, so a line break turned into a space on delivery, a Windows shim's flattened prompt, or a changed case still matches, and a long forwarded reply still matches. `TerminalSubmit` records each Kangentic-origin text before it types it, and a spawn or resume records the prompt it put on the command line once the session row exists (`recordKangenticTypedInProject`). On a fresh spawn that prompt is the whole opening, the column's first message, a blank line and any column message that followed it, so one hash covers them all. A message handed back instead is recorded when it is typed. A text sent with origin `person` (the phone, dictation, a Browser pane Send) is not recorded. A session keeps its newest 50 rows (`TYPED_MESSAGES_KEPT_PER_SESSION`), which is more than one turn types. A write that fails, or one for a session with no row or no open project database, marks the session unreliable for the rest of the run, and its user messages then read as unreadable. A Command Terminal has no row, so its hashes are kept in memory until its session goes. A Design agent session runs no automations, so its typed texts are not stored. It is marked unreliable, so nothing reads it as the owner's word, and the design guide still sees each text. Rows go with their session through the cascade.

Repository: `SessionTypedMessageRepository` in `src/main/db/repositories/session-typed-message-repository.ts`; the read and the unreliable mark are in `src/main/automations/turn-end/typed-message-ledger.ts`.

## design_guide_deliveries table

Which agent conversations have the design guide, the Settings > Artifacts text every agent gets with its first artifact message (#1370), or sooner in a column message that holds `{{design_guide}}` (#1448). Each copy stays in the conversation's history for good, so the guide goes once per conversation, and a restart that carries a conversation on must not paste it again. The row is keyed by the agent's own conversation id, not a session, because a resumed conversation runs in a new session row. Only a hash is kept, never the text.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| conversation_id | TEXT | PRIMARY KEY | |
| guide_hash | TEXT | NOT NULL | |
| sent_at | TEXT | NOT NULL | |

`guide_hash` is a SHA-256 of the trimmed guide as sent. A message carries the guide when the conversation has no row. A guide that changed since is not sent again (#1510): the conversation keeps the one it has. Nothing reads the hash since then. It is still written, because 0.73.x compares it on the same database. A compaction deletes the row (the `Compact` event), since it summarizes the message the guide was in, and so the next message carries the guide again. A text that carried the guide and never went in (`TerminalSubmit` reports it through `recordKangenticTypedFailed`) deletes the row the same way. Only an agent that reports its compactions (`AgentAdapter.reportsCompaction`) keeps a row past the session, so any other agent gets the guide again in each new session. A session whose agent has not reported a conversation id yet is tracked in memory and gets its row once the id arrives. Each insert prunes rows older than 30 days (`GUIDE_DELIVERY_KEPT_MS`). A row that cannot be read sends the guide. A guide that reached the session another way is recorded too: every text Kangentic gives a task's session passes `recordKangenticTypedInProject`, and `noteGuideGiven` writes the row for a `<design_guide>` block it finds there, which covers a column message and a held message's first delivery.

Repository: `DesignGuideDeliveryRepository` in `src/main/db/repositories/design-guide-delivery-repository.ts`; the decision is in `src/main/artifacts/design-guide-delivery.ts`.

## design_agent_usage table

What each Design agent session spent (#1449), one row per session. A task's Design agent is a session with no `sessions` row, so the task's own session readers never see its cost. One measured canvas run spent $10.04 of its $11.16 there. Since #1453 the same capture also writes a `usage_history` row for the session (keyed on the PTY session id, with the conversation as its lineage, as the workflow agent's are), so the Usage page counts it like any session. This table is what tells a Design agent's spend apart: the task summary's `totalCostUsd` includes its per-conversation cost, carried apart as `designAgentCostUsd`, the task report's Agents rows read it through `listForTask`, and the Usage page's Designers card joins it to `usage_history` (`listDesignAgentGroups`).

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| session_id | TEXT | PRIMARY KEY | |
| task_id | TEXT | NOT NULL | |
| conversation_id | TEXT | | NULL |
| agent | TEXT | | NULL |
| model_id | TEXT | | NULL |
| model_display_name | TEXT | | NULL |
| effort | TEXT | | NULL |
| session_started_at | TEXT | NOT NULL | |
| recorded_at | TEXT | NOT NULL | |
| cumulative_cost_usd | REAL | NOT NULL | |
| cumulative_duration_ms | INTEGER | | NULL |
| context_input_tokens | INTEGER | NOT NULL | |
| context_output_tokens | INTEGER | NOT NULL | |
| tool_call_count | INTEGER | NOT NULL | |
| compaction_count | INTEGER | NOT NULL | |

Index: `idx_design_agent_usage_task` on (task_id, session_started_at).

`session_id` is the PTY session id, and `task_id` is the task the agent draws for (`Session.designAgentFor`), with no foreign key: spend outlives a deleted task, as `usage_history`'s does. `conversation_id` is the agent's own conversation id, which a resumed Design agent shares with the session before it.

`cumulative_cost_usd` and `cumulative_duration_ms` are the CLI's running readings for the whole conversation, stored as reported. A resumed session starts from where the last one ended, so a sum of the column counts a conversation once per session. A reader takes the highest reading per conversation, or the difference from the session before it, which is what `usage_history` stores. The two token columns are the context window at the last capture, not tokens consumed, as in `usage_history`. `tool_call_count` and `compaction_count` are this session's own, so those two do sum. `effort` is the status line's level, else the one the session was started with (the Settings choice, else the adapter's `designEffort`). NULL is the CLI's own level.

`captureDesignAgentUsage` (`src/main/artifacts/design-agent-usage.ts`) upserts the row at three points: the 45 s metrics snapshot, the synchronous quit path, and each Design agent end, before the session leaves the session manager and its readings with it. A session whose agent reported no usage writes no row. Each capture then records the session in `usage_history` through `recordSessionUsage`, skipped when the agent has reported no conversation id yet, by the same no-lineage rule as the workflow agent. Rows captured before #1453 reach `usage_history` through the backfill migration. The Design agent's turns are indexed into `conversation_turn_usage` with no task id (`index.offTaskAgentTurns`), so the Usage page has their tokens while the task's own ledger stays the task agent's.

Repository: `DesignAgentUsageRepository` in `src/main/db/repositories/design-agent-usage-repository.ts`.

## conversation_turn_usage table

Durable per-turn token-usage ledger. One row per assistant turn that reported usage, written by `ConversationIndexer` from the parsed transcript at index time so it persists after the agent prunes its native JSONL (unlike the in-transcript `usage` field, which is re-derived on each parse). Counts are kept as raw components so cost analysis can weight fresh input against the cheaper cache reads. Read via `ConversationUsageStore` (`getForTask` / `getForSession` / `getForTurns`, plus `getGroupedUsageSince`, the UTC-bucketed project-wide read behind the usage dashboard's burn-rate and token-trend charts and the Tokens view's by-model bars - 5-minute buckets for the Live period, 15-minute otherwise; each row carries a SQL-computed `allocatedCostUsd` (per-turn shares of each owning session's `usage_history` cost), windowed by the same `session_started_at` bounds the dashboard's other reads use). `getGroupedUsageSince` returns one row per bucket and turn model, so its payload is O(active bucket and model pairs) rather than O(sessions x buckets). The by-model bars fold from those same rows, so they sum to the token series with no second scan. All four are main-thread only (`subagent_id IS NULL`); `getSubagentTotalsByType` and `getTaskFanOuts` read the subagent rows. A seventh, `getEarliestTurnMs`, is filtered by NEITHER session nor subagent (`SELECT MIN(ts) ... WHERE ts IS NOT NULL`): it answers how far back per-turn capture reaches at all, which the dashboard and `kangentic_get_usage_stats` surface as `earliestTurnMs` so a range starting before that can say its token coverage is shorter than its cost coverage. See "Main-thread and subagent rows" below. Of the main-thread four, only `getGroupedUsageSince` has a production caller today (the dashboard); `getForTask` / `getForSession` / `getForTurns` are the read API a conversation view would use and are currently exercised by tests only. `getTaskConversationUsage` is the completed task view's read behind its Agents card and `kangentic_get_task_report`'s `agents`: one row per conversation of the task, grouped by `agent_session_id` and never by `session_id`, because a resume re-points a turn's session while the conversation id stays. It has no `subagent_id` filter, so a subagent's turns count in the conversation that spawned them.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| turn_uuid | TEXT | PRIMARY KEY | |
| agent_session_id | TEXT | | NULL |
| session_id | TEXT | | NULL |
| task_id | TEXT | | NULL |
| model | TEXT | | NULL |
| ts | INTEGER | | NULL |
| input_tokens | INTEGER | NOT NULL | 0 |
| output_tokens | INTEGER | NOT NULL | 0 |
| cache_creation_input_tokens | INTEGER | NOT NULL | 0 |
| cache_read_input_tokens | INTEGER | NOT NULL | 0 |
| recorded_at | TEXT | NOT NULL | |
| subagent_id | TEXT | | NULL |
| agent_type | TEXT | | NULL |
| spawn_depth | INTEGER | | NULL |
| parent_tool_use_id | TEXT | | NULL |

Keyed by `turn_uuid` because a `--resume` replays its parent's turns verbatim under the same uuid; the PK dedups a replayed turn back onto one row so per-task / per-project totals never double-count a shared turn. That PK is the second of two guards, not the only one: an agent reports one API message's tokens on several transcript LINES, each with its own uuid, so the adapter attributes that usage to one line per `message.id` before any row is produced (see `parseTranscriptWindow` in [Optional adapter properties](../integrations/agents/optional-properties.md)). Two lines of one message would otherwise reach this table under two different keys, which the PK cannot collapse. Indices: `idx_turn_usage_task` (task_id), `idx_turn_usage_session` (session_id), `idx_turn_usage_ts` (ts), `idx_turn_usage_agent_type` (agent_type, ts), and `idx_turn_usage_main_session` (session_id, ts, input_tokens, output_tokens) partial on `subagent_id IS NULL`, which covers the two per-session main-thread rollups the dashboard runs on every load. Deliberately has NO `sessions` DELETE cascade, and the record sweep that purges a deleted session's `memory_chunks` leaves it alone: it is a durable ledger, not a rebuildable index, so token history outlives the session rows it describes.

### Main-thread and subagent rows

`subagent_id` is the discriminator. It is NULL for a main-thread (driver) turn and set for a turn a Task-tool subagent ran, along with `agent_type` (`review-finder`, `test-builder`, `Explore`, ...), `spawn_depth`, and `parent_tool_use_id` (the tool-use id of the call that spawned it). Every row written before subagent capture existed is a main-thread turn, so NULL is also the right historical value. Gemini's subagent rows are depth 1 with `agent_type`, `parent_tool_use_id` and spawn links all NULL, because Gemini records neither the subagent's type nor the call that started it.

`parent_tool_use_id` is NOT a key of this table, and it does not always point at a main-thread row. It names a tool call, which `turn_spawn_links` maps to the turn that emitted it: a main-thread turn at depth 1, another subagent's turn deeper. Resolving a nested subagent to the fan-out that ultimately caused it therefore takes a walk, not a join, which is what `getTaskFanOuts` does.

Every driver-facing reader spells `subagent_id IS NULL`: `getForTask`, `getForSession`, `getForTurns`, and `getGroupedUsageSince`. In `getGroupedUsageSince` the clause appears in BOTH the outer aggregate and the `session_tokens` CTE, because that CTE is the denominator of the per-turn cost allocation: filtering only the outer query leaves every token count correct while silently redistributing a session's cost into the subagents' time buckets. The CTE also stays grouped by session alone while the outer query groups by bucket and model, so a session that switches model splits its cost by each model's share of the session's tokens. Two readers want the other set (`subagent_id IS NOT NULL`), and neither reports cost, because `usage_history.total_cost_usd` already covers the whole session tree and pricing these tokens again would double count. `getSubagentTotalsByType` groups by `agent_type` and carries the depth aggregates (`nestedTurnCount`, `nestedSubagentCount`, `maxSpawnDepth`, all computed from `spawn_depth` with no join, so they work on every historical row). `getTaskFanOuts` groups one task's subagent turns by the DRIVER TURN that started each fan-out, which the per-type rollup cannot express: a `/code-review` task spawns the same `review-finder` type from several different turns.

Subagents whose parent does not resolve are returned by `getTaskFanOuts` under a null driver rather than dropped. Links only exist for sessions indexed since `turn_spawn_links` shipped, so on an older task that bucket is everything; omitting it would make the fan-out rows disagree with the per-type totals over the same task.

### turn_spawn_links table

The other half of `parent_tool_use_id`. One row per subagent-spawning tool call, mapping that call's id to the turn that emitted it.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| tool_use_id | TEXT | PRIMARY KEY | |
| turn_uuid | TEXT | NOT NULL | |
| recorded_at | TEXT | NOT NULL | |

Index: `idx_turn_spawn_links_turn` (turn_uuid), which serves the reverse direction (given a driver turn, which spawns did it make); the forward direction rides the primary key. No `sessions` DELETE cascade, for the same reason the ledger it serves has none.

Deliberately minimal: `turn_uuid` joins straight back to `conversation_turn_usage`, which already carries `session_id` / `task_id` / `ts`, so denormalizing them here would only create a second copy to keep in sync. Rows are written by whichever parser saw the emitting turn - the main transcript for a depth-1 spawn, the subagent transcript for a deeper one - which is what lets a nested subagent resolve to the subagent that spawned it rather than only to a depth number.

Which tool counts as a spawn is the adapter's `subagentSpawnToolName` (Claude: `Task`; OpenCode: a list, `task` and `subagent`), not a literal in the retrieval layer. Filtering on it is what keeps the table small: a session emits thousands of tool-use ids and only the spawning ones are ever referenced.

Links are collected INDEPENDENTLY of the usage fold in both parsers. Each drops turns before they reach the ledger (the main path skips an entry with no `usage`; the subagent path skips a message group whose four counts are all zero), and a link lost to either filter is lost for good, because a re-walk drops it identically and that subtree becomes permanently unattributable. Tokens are recoverable; this is not.

Subagent rows are written by `ConversationIndexer.indexSubagentUsage` from an adapter's `parseSubagentUsage`. Claude's reads `~/.claude/projects/<slug>/<agentSessionId>/subagents/agent-<id>.jsonl` plus its `.meta.json` sidecar. Gemini's reads `~/.gemini/tmp/<project>/chats/<agentSessionId>/<subagent id>.jsonl`, which carries no subagent type or spawning call, so its rows have a null `agent_type` and parent tool-use id. That walk has its own `memory_index_state` row (doc id `<agentSessionId>#subagents`) because a running subagent moves no byte of the main transcript, and it runs on session finalize and the project-open sweep only, never on the live turn-boundary re-index. A `turn_uuid` there is `sub:<subagentId>:<message.id>` - stable across re-walks and disjoint from the main path's JSONL record uuids. Usage is folded field-wise max per `message.id`, not first-record-wins: subagent transcripts re-emit a message as its output grows, and taking the first record undercounts output by about 30%.

Module: `src/main/retrieval/` (store `RetrievalStore`, usage ledger `ConversationUsageStore`, indexer `ConversationIndexer`, service `retrievalService`, query `searchConversationMemory`); the Knowledge Graph's projection lives in `src/main/retrieval/graph/` (`projection-math.ts`, `neighbor-edges.ts`, `coverage-aggregate.ts`, `cluster-labels.ts`, `projection-engine.ts`, `graph-service.ts`). Ask's prompt is built by `related-work.ts` (the related set, rolled up per task from deep semantic and keyword pools), `answer-tasks.ts` (the complete task table), and `answer-prompt.ts` (the rules, and the `SELECTED:` line parsed back out of the reply). The task table's columns are declared once in `src/shared/retrieval/knowledge-graph-task-fields.ts` and generate the prompt header, its glossary, and its summary.

## session_activity_intervals table

Durable activity-disposition ledger. One row per continuous span a session spent in one `ActivityDisposition` bucket - `'idle'` (needing the user, covering both the `idle` and `permission` activity states) or `'active'` (the agent working on its own, the `thinking` state); see `dispositionOf` in `src/shared/activity-engine/activity-state.ts`. Written the moment the activity engine commits a disposition-changing transition, so it survives the engine's own in-memory state (wiped on `deleteSession`/dispose) and is faithful where `events.jsonl` is not (that file logs raw hook events, not committed transitions, and is not reliably retained). Symmetric by design: both dispositions are recorded directly, so "active time" and "idle time" are each a straight SUM rather than an inverse requiring session-boundary reconciliation.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| id | INTEGER | PRIMARY KEY AUTOINCREMENT | |
| session_id | TEXT | NOT NULL | |
| task_id | TEXT | | NULL |
| disposition | TEXT | NOT NULL | |
| state | TEXT | NOT NULL | |
| previous_state | TEXT | NOT NULL | |
| enter_trigger | TEXT | NOT NULL | |
| started_ms | INTEGER | NOT NULL | |
| started_at | TEXT | NOT NULL | |
| ended_ms | INTEGER | | NULL |
| ended_at | TEXT | | NULL |
| duration_ms | INTEGER | | NULL |
| exit_trigger | TEXT | | NULL |
| recorded_at | TEXT | NOT NULL | |
| reason_kind | TEXT | | NULL |
| agent | TEXT | NOT NULL | `'task'` |

`agent` is which of the task's agents the row is: `task` for its own agent, `design` for its Design agent (#1497). A Design agent runs as a transient session under a made-up task id and has no `sessions` row, so its rows carry the real task's id in `task_id` and `agent` tells them apart. `getForTask` reads one agent at a time, the task's own by default, and `getActivityTotals` reads only `task` rows, so a Design agent's time stays out of the Usage page and the task report. A Command Terminal and a workflow's own agent write no rows. Rows from before the column read as `task`. With no `sessions` row to read an end from, a Design agent interval a quit or a crash left open is closed by `closeIntervalsLeftOpen` at its own start, with `app-crash`.

`reason_kind` is what kept the session in the state: the activity reason's kind when the interval opened (`tool`, `subagent`, `background-shell`, `turn-active`, `idle`, `permission`), NULL on rows written before the column. A thinking span is also split where its reason crosses into or out of `background-shell` (`exit_trigger` / `enter_trigger` `reason:background-shell` and `reason:turn-work`), so the time an ended turn's hung command held a session is a row of its own. Splitting on every kind change would write a row per tool call. A session seeded `thinking` at its spawn (its prompt rode the command line) opens an `active` interval with `enter_trigger` `seed`, once, even when the seed is emitted again; before, that whole first turn went unrecorded (one run's review sessions recorded 38 of 709 minutes).

One row per INTERVAL, not per transition: a `permission` to `idle` crossing stays inside the same `'idle'`-disposition interval, so nothing closes and reopens. `enter_trigger` / `exit_trigger` carry the engine's own `TransitionTrigger` labels, so a consumer can tell a hook-authoritative park (`event:idle`) from a watchdog guess (`timer:stale-thinking`), and a genuine human reply (`event:prompt`) from the agent resuming itself (`event:prompt:pty-activity`). `started_at` / `ended_at` are TEXT UTC ISO 8601 mirrors of `started_ms` / `ended_ms`, written by the store from the same value so the two representations cannot drift; `ended_at` is NULL exactly when `ended_ms` is (the interval is still open). Indices: `idx_activity_intervals_task` (task_id), `idx_activity_intervals_session` (session_id), `idx_activity_intervals_started` (started_ms), `idx_activity_intervals_open` (session_id, ended_ms - resolves the one open interval per session without holding row ids across a restart). Deliberately has NO `sessions` DELETE cascade, for the same reason as `conversation_turn_usage`: it is a durable ledger, so an interval outlives the session row that produced it. Both ordinary ends close the open interval: the PTY's `exit`, and `session-removed` for a direct `SessionManager.remove()`, which deletes the registry row synchronously and so lands before that exit can resolve a project (see [Suspend and cleanup](../architecture/sessions/suspend-and-cleanup.md)). A quit or a crash can leave the interval it was in open. The first recovery pass of a project in a launch closes those rows before it starts any session (`ActivityIntervalStore.closeIntervalsLeftOpen`, called from `resumeSuspendedSessions`; a scoped pty-host-loss pass does not sweep). Each closes at its session's own end: its suspend or exit time, with `exit_trigger` `app-quit`, or, with neither recorded, at the interval's start, with `app-crash`, so the sweep adds no time the session may not have spent. A session the registry already runs or queues in this launch keeps its open row. Before task #952 such rows stayed open for good, and read as agents still waiting hours after their sessions ended. Consumers still filter `ended_ms IS NOT NULL`.

Module: `src/main/activity-engine/` (store `ActivityIntervalStore`, recorder `ActivityIntervalRecorder`). Read directly via the `kangentic_get_activity_intervals` MCP tool (see [Session tools](../integrations/mcp-server/session-tools.md#kangentic_get_activity_intervals)) or `kangentic_query_db`, and indirectly by two readers. The usage dashboard's `getActivityTotals` sums this ledger's closed active and idle rows behind `usage:getDashboardStats`, backing the `activeMs` / `waitingMs` / `activeSessionsCovered` KPIs and the per-project Avg Active and Avg Waiting columns; a session with a closed row of either kind is covered. The completed task view reads a task's rows (`getForTask`) for its Active and Waiting split, where an approval is an idle row whose `state` opened as `permission`. See [Activity engine](../architecture/activity/activity-engine.md#durable-activity-interval-history), which owns this ledger.

## command_terminal_history table

The conversations a project's Command Terminals held, so the Command Terminal panel's Earlier list (and a resume) can offer one back after its terminal ended. A Command Terminal has no `sessions` row, whose `task_id` is a foreign key to tasks, and its registry row goes when it ends, so it keeps this record instead. One row per agent conversation.

| Column | Type | Constraints | Default |
|--------|------|-------------|---------|
| agent_session_id | TEXT | PRIMARY KEY | |
| agent_name | TEXT | NOT NULL | |
| label | TEXT | | NULL |
| first_prompt | TEXT | | NULL |
| cwd | TEXT | NOT NULL | |
| started_at | TEXT | NOT NULL | |
| touched_at | TEXT | | NULL |
| ended_at | TEXT | | NULL |
| updated_at | TEXT | NOT NULL | |
| cli_target | TEXT | | NULL |
| named_by_user | INTEGER | NOT NULL | 0 |
| slot | TEXT | | NULL |
| task_tag | TEXT | | NULL |
| last_pty_cols | INTEGER | | NULL |
| last_pty_rows | INTEGER | | NULL |
| model | TEXT | | NULL |
| effort | TEXT | | NULL |

Written in main by `CommandTerminalHistory` (`src/main/ipc/helpers/command-terminal-history.ts`) from `SessionManager`'s events, for every terminal, one a phone started included:
- A row is written when the agent reports its session id. A `/clear` or `/resume` inside a terminal reports a new id, which stamps the previous row's `ended_at` and writes a new one.
- `touched_at` is set once someone used the terminal (`Session.hasUserInput`). Only touched rows are listed, and an untouched row is deleted when it ends, so a terminal nobody used leaves nothing behind.
- `label` follows the terminal's name: each change of it is written, a rename or a clear back to null included, and a push that leaves the name as it was writes nothing, so a conversation `/resume`d into a renamed terminal keeps its own name. A rename made before the agent reports its id is held and written once the row exists.
- `named_by_user` is 1 once a user chose or cleared the name, on the live terminal or on its Earlier row (`CommandTerminalHistory.rename`), and no later write takes it off. A resume hands it back as a user's name, so the namer stays off even for a row that holds no name.
- `first_prompt` takes the conversation's first prompt on one line (capped at 200 characters), first write wins, so a resume keeps the original. The Earlier row and the phone's list show it when `label` is null, which is every row while no Automation agent is set and nobody renamed the terminal. The activity engine's synthetic prompt marker is skipped.
- `ended_at` is stamped when the terminal ends.
- `cli_target` is the terminal's CLI target, as the `sessions` column holds it, taking the newest on each write. The Earlier list asks the agent for the transcript where it is, so a conversation a WSL distro holds is not dropped as purged. NULL for this machine.
- `slot` and `task_tag` are the terminal's slot and its `KANGENTIC_TASK_ID`, written with the row, so a `/clear` or `/resume` row carries them. A restored terminal takes that slot, and keeps that tag so its Stop still reaches what it left running. A write with a value replaces them, as a terminal restored into another slot does.
- `last_pty_cols` and `last_pty_rows` are the grid the terminal last had on the desktop, written from the `pty-resize` event as the `sessions` columns are (`persistPtyGrid`), never a phone's. A restored terminal spawns at it, so an agent with the panel closed composes at the grid it had.
- `model` and `effort` are what the context bar's pickers set (`SESSION_INJECT_SETTINGS`), which every resume starts on. An agent that reports its model has the last word: Claude asks before it switches a conversation, so a picked model is written once the agent's own status shows that model, and a declined switch writes nothing, even when a later `/model` moves the status elsewhere. A `/model` typed into the agent is not seen. NULL starts on the project's default.
- A resumed conversation can report its id before anything seeds these, so a write with no value keeps the row's.

Rows are written as the id is captured rather than at the end because a quit removes no row (`killAll` never calls `remove()`). A used row with no `ended_at` is what the next launch restores from ([Transient sessions](../architecture/sessions/transient-sessions.md#restored-after-a-restart)), and a crash or an OS kill leaves the same state. A row the restore leaves (the setting off, or past the cap) is listed once no live terminal holds it, and the list stamps its `ended_at` from `updated_at`. An id that a `sessions` or `workflows` row owns is never recorded: a `/resume` into a task's or a workflow's conversation belongs to its card. The list drops a row whose agent can no longer find the transcript (`locateSessionHistoryFile`), since it can never be resumed, and that is what bounds the table: 30 days for Claude Code. A 50-row prune used to cap it, and the rows it deleted are gone for good. The conversation's text is indexed for the Earlier search as its own `command_terminal` corpus, keyed by `agent_session_id` ([`memory_chunks`](knowledge-graph-tables.md#memory_chunks-table)). All timestamps are UTC ISO 8601. No indexes.
