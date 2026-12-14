/**
 * The one place each @kangentic/protocol wire mirror meets its desktop
 * source shape. Every handler that previously smuggled an app-internal
 * object to the phone via `as unknown as JsonValue` now routes through an
 * explicit mapper here, so a desktop-type change that would break the wire
 * contract surfaces as a compile error in THIS file instead of a silent
 * phone-side parse failure.
 *
 * `toWireJson` is the single envelope-boundary cast: a typed wire payload
 * still needs a JsonValue cast to ride CapabilityResponseMessage.payload
 * (interfaces have no implicit index signature), but by the time it runs,
 * the payload's SHAPE has already been checked against the wire type.
 */
import {
  BOARD_TASK_ARTIFACTS_WIRE_MAX,
  BOARD_TASK_ARTIFACT_URL_WIRE_MAX_LENGTH,
  BOARD_TASK_ISSUE_LINKS_WIRE_MAX,
  BOARD_TASK_ISSUE_LINK_URL_WIRE_MAX_LENGTH,
  type ActivityReasonWire,
  type BacklogItemWire,
  type BoardColumnWire,
  type BoardTaskArtifactWire,
  type BoardTaskIssueLinkWire,
  type BoardTaskQueuePlaceWire,
  type BoardTaskWire,
  type BoardTaskWorkflowWire,
  type JsonValue,
  type PausedByWire,
  type PullRequestChecksWire,
  type ReadStreamSessionStatusWire,
  type SessionEventWire,
  type SessionSummaryWire,
  type SessionUsageWire,
  type TerminalDimensionsWire,
  type TranscriptBlockWire,
  type TranscriptEntryWire,
} from '@kangentic/protocol';
import { isJsonValue } from '@kangentic/protocol';
import { NEVER_AUTO_SPAWN_ROLES } from '../../../shared/types';
import { stripAnsiControlCodes } from '../../../shared/terminal/ansi-strip';
import { artifactDisplayName } from '../../../shared/artifacts/task-artifacts';
import type { QueuePlace } from '../../../shared/sessions/queue-place';
import type {
  ActivityReason,
  BacklogTask,
  PRChecks,
  SessionEvent,
  SessionStatus,
  SessionSummary,
  SessionUsage,
  StartBlockedReason,
  SuspendedBy,
  Swimlane,
  Task,
  TaskArtifact,
  TaskIssueLink,
  TranscriptBlock,
  TranscriptEntry,
} from '../../../shared/types';

/** Envelope-boundary cast for an already-shape-checked wire payload. */
export function toWireJson(payload: unknown): JsonValue {
  return payload as JsonValue;
}

/**
 * A pull request's checks -> the wire mirror, field by field, so a field added
 * to the desktop's shape reaches no phone by accident. `hasLog` stays home: a
 * check's log is for the agent only.
 */
export function toPullRequestChecksWire(listed: PRChecks): PullRequestChecksWire {
  return {
    checks: listed.checks.map(({ id, name, group, url, status }) => ({ id, name, group, url, status })),
    checksPageUrl: listed.checksPageUrl,
    ...(listed.signInRequired ? { signInRequired: { host: listed.signInRequired.host } } : {}),
  };
}

/**
 * SessionManager.getDimensions -> the wire mirror. Undefined (field omitted,
 * not null) when the session has no knowable grid, so a pre-0.4.0 phone's
 * parser never sees the key at all.
 */
export function toTerminalDimensionsWire(dims: { cols: number; rows: number } | null): TerminalDimensionsWire | undefined {
  return dims ? { cols: dims.cols, rows: dims.rows } : undefined;
}

/**
 * SessionStatus -> the wire mirror. The unions are identical today, so
 * this is an identity function whose value is the compile error it raises
 * here (not a silent phone-side parse failure) if either side ever drifts.
 */
export function toReadStreamSessionStatusWire(status: SessionStatus): ReadStreamSessionStatusWire {
  return status;
}

/**
 * JSON-sanitizes a value the wire type declares as JsonValue but the
 * desktop holds as `unknown` (tool_use inputs). Non-JSON values (functions,
 * cycles, undefined) degrade to null rather than poisoning the frame.
 */
function asJsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  if (isJsonValue(value)) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    // report-ok: a tool input that will not serialize (a cycle, a BigInt), which
    // a transcript parsed from JSON cannot hold. It reaches the phone as null, a
    // tool card with no input. This mapper runs in the retrieval worker, through
    // transcript-sync, whose bundle must stay free of analytics and Sentry
    // (retrieval-out-of-process.md), so it cannot import a reporter.
    return null;
  }
}

/**
 * A tool_use input above this serialized size ships as a truncated preview
 * marker instead. Transcript text/content spans are already clamped at
 * parse time (transcript-cache MAX_SPAN_CHARS), but tool inputs are
 * deliberately un-clamped there for the desktop viewer - the phone does
 * not need a megabyte Write-file payload inside a prompt card. This clamp
 * plus `clampBlocks` below (which bounds an assistant entry's total block
 * count/size, not just one block's size) together are what let the
 * transcript-sync chunker guarantee its frames stay under the wire cap.
 */
const MAX_TOOL_INPUT_CHARS = 32 * 1024;
const TOOL_INPUT_PREVIEW_CHARS = 2 * 1024;

function clampToolInput(input: JsonValue): JsonValue {
  const serialized = JSON.stringify(input);
  if (serialized.length <= MAX_TOOL_INPUT_CHARS) return input;
  return {
    truncated: true,
    originalChars: serialized.length,
    preview: serialized.slice(0, TOOL_INPUT_PREVIEW_CHARS),
  };
}

/**
 * `clampToolInput` bounds a single tool_use input's serialized size, but not
 * how many blocks one assistant entry can carry - an entry with enough
 * blocks (hundreds of small tool_use calls in one turn) can still exceed the
 * wire cap even though every individual block is within budget, and
 * transcript-sync's `chunkUpserts` only splits BETWEEN upserts, never within
 * one entry. Clamp the mapped block list's total serialized size the same
 * way `clampToolInput` clamps a single value, staying comfortably under
 * transcript-sync's DELTA_CHUNK_BUDGET_CHARS (192 KiB) so a clamped entry
 * still fits inside one chunk rather than becoming an oversized singleton.
 * A truncation marker replaces the remainder so the phone can tell the
 * entry was cut, rather than silently receiving a partial one.
 */
export const MAX_ENTRY_BLOCKS_CHARS = 128 * 1024;

function clampBlocks(blocks: TranscriptBlockWire[]): TranscriptBlockWire[] {
  let totalChars = 0;
  const kept: TranscriptBlockWire[] = [];
  for (const block of blocks) {
    const size = JSON.stringify(block).length;
    if (totalChars + size > MAX_ENTRY_BLOCKS_CHARS) {
      kept.push({
        type: 'text',
        text: `[${blocks.length - kept.length} more block(s) omitted: this entry exceeded the per-entry size budget]`,
      });
      return kept;
    }
    totalChars += size;
    kept.push(block);
  }
  return kept;
}

function toTranscriptBlockWire(block: TranscriptBlock): TranscriptBlockWire {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'thinking':
      return { type: 'thinking', text: block.text };
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: clampToolInput(asJsonValue(block.input)) };
  }
}

/**
 * `tsPrecision` is not carried: the wire has no field for it, and adding one
 * is a protocol release. The phone gets `ts` as stamped, which for a
 * minute-precision entry is the start of that minute.
 */
export function toTranscriptEntryWire(entry: TranscriptEntry): TranscriptEntryWire {
  switch (entry.kind) {
    case 'user':
      return { kind: 'user', uuid: entry.uuid, ts: entry.ts, text: entry.text };
    case 'assistant':
      return {
        kind: 'assistant',
        uuid: entry.uuid,
        ts: entry.ts,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        ...(entry.agentName !== undefined ? { agentName: entry.agentName } : {}),
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
        blocks: clampBlocks(entry.blocks.map(toTranscriptBlockWire)),
      };
    case 'tool_result':
      return {
        kind: 'tool_result',
        uuid: entry.uuid,
        ts: entry.ts,
        toolUseId: entry.toolUseId,
        content: entry.content,
        ...(entry.isError !== undefined ? { isError: entry.isError } : {}),
      };
    case 'system':
      return {
        kind: 'system',
        uuid: entry.uuid,
        ts: entry.ts,
        // 'truncated' is desktop-only and is mapped onto the wire's
        // 'session_boundary' rather than widening TranscriptSystemSubtypeWire.
        // Adding a wire member would make every already-shipped mobile build
        // receive a subtype it cannot render, and would drag a protocol release
        // into an unrelated fix. 'session_boundary' is the right stand-in
        // because it is the other subtype whose `text` is a ready-to-display
        // sentence, so the phone renders the omission notice verbatim and
        // correctly, with no schema change on either side.
        subtype: entry.subtype === 'truncated' ? 'session_boundary' : entry.subtype,
        text: entry.text,
      };
  }
}

export function toTranscriptEntriesWire(entries: TranscriptEntry[]): TranscriptEntryWire[] {
  return entries.map(toTranscriptEntryWire);
}

export function toActivityReasonWire(reason: ActivityReason): ActivityReasonWire {
  switch (reason.kind) {
    case 'background-shell':
      return { kind: 'background-shell', count: reason.count, ids: [...reason.ids] };
    // Built field by field, so the wire carries exactly the fields it defines
    // (TypeScript runs no excess-property check on a non-literal return), and
    // a reason whose agent did not say what it waits for carries no `waitKind`.
    case 'permission':
      return { kind: 'permission', since: reason.since, ...(reason.waitKind ? { waitKind: reason.waitKind } : {}) };
    // `inOwnCall` is a desktop fact the protocol does not define. `stopped` is
    // carried from 0.28.0, and only when set.
    case 'idle':
      return { kind: 'idle', since: reason.since, ...(reason.stopped ? { stopped: true as const } : {}) };
    default:
      return reason;
  }
}

export function toSessionUsageWire(usage: SessionUsage): SessionUsageWire {
  return {
    contextWindow: {
      usedPercentage: usage.contextWindow.usedPercentage,
      usedTokens: usage.contextWindow.usedTokens,
      cacheTokens: usage.contextWindow.cacheTokens,
      totalInputTokens: usage.contextWindow.totalInputTokens,
      totalOutputTokens: usage.contextWindow.totalOutputTokens,
      contextWindowSize: usage.contextWindow.contextWindowSize,
    },
    cost: {
      totalCostUsd: usage.cost.totalCostUsd,
      totalDurationMs: usage.cost.totalDurationMs,
    },
    ...(usage.toolCallCount !== undefined ? { toolCallCount: usage.toolCallCount } : {}),
    model: {
      id: usage.model.id,
      displayName: usage.model.displayName,
      ...(usage.model.effort !== undefined ? { effort: usage.model.effort } : {}),
    },
  };
}

/**
 * Lifetime session summary for a COMPLETED task. Drops the desktop's
 * `toolBreakdown` (the renderer's per-tool table has no phone counterpart)
 * and keeps everything the phone's summary actually renders.
 */
export function toSessionSummaryWire(summary: SessionSummary): SessionSummaryWire {
  return {
    sessionId: summary.sessionId,
    totalCostUsd: summary.totalCostUsd,
    totalInputTokens: summary.totalInputTokens,
    totalOutputTokens: summary.totalOutputTokens,
    modelDisplayName: summary.modelDisplayName,
    durationMs: summary.durationMs,
    toolCallCount: summary.toolCallCount,
    compactionCount: summary.compactionCount,
    linesAdded: summary.linesAdded,
    linesRemoved: summary.linesRemoved,
    filesChanged: summary.filesChanged,
    taskCreatedAt: summary.taskCreatedAt,
    startedAt: summary.startedAt,
    exitedAt: summary.exitedAt,
    exitCode: summary.exitCode,
  };
}

export function toSessionEventWire(event: SessionEvent): SessionEventWire {
  return {
    ts: event.ts,
    type: event.type,
    ...(event.tool !== undefined ? { tool: event.tool } : {}),
    ...(event.toolId !== undefined ? { toolId: event.toolId } : {}),
    ...(event.detail !== undefined ? { detail: event.detail } : {}),
  };
}

/**
 * Whether moving a task into this column would spawn a successor agent
 * session, per `BoardColumnWire.spawns_session`. Derived from the same
 * `NEVER_AUTO_SPAWN_ROLES` gate `task-move.ts` Priority 1/2 and
 * `auto-spawn-reconcile.ts` already enforce - a role in that set never
 * spawns, whatever `auto_spawn` says.
 *
 * The role half is exact, because `applyProfileToLane` passes a lane's role
 * through untouched and Priority 1/2 read it before anything else. The
 * `auto_spawn` half is the column's BASE value only: Priority 2.5 gates on
 * the profile-folded lane, and `resolveColumnStrategy` lets a task's Board
 * Profile set `autoSpawn` either way for this column. A column-shaped wire
 * field cannot see a per-task profile, so the wire type documents this half
 * as intent rather than a promise in both directions.
 *
 * Returns a real boolean, never `undefined`: `swimlane.auto_spawn` is a
 * required field, but a malformed row must still resolve to a defined
 * answer, or the wire's `nullableBoolean` reader would silently read it back
 * as "unknown desktop" instead of "does not spawn".
 */
export function columnSpawnsSession(swimlane: Swimlane): boolean {
  if (swimlane.role !== null && NEVER_AUTO_SPAWN_ROLES.has(swimlane.role)) return false;
  return swimlane.auto_spawn === true;
}

export function toBoardColumnWire(swimlane: Swimlane): BoardColumnWire {
  return {
    id: swimlane.id,
    name: swimlane.name,
    description: swimlane.description,
    role: swimlane.role,
    position: swimlane.position,
    color: swimlane.color,
    icon: swimlane.icon,
    is_archived: swimlane.is_archived,
    is_ghost: swimlane.is_ghost,
    spawns_session: columnSpawnsSession(swimlane),
  };
}

/** Longest spawn-progress label a phone receives, in characters (code points). */
export const SPAWN_PROGRESS_LABEL_WIRE_MAX_LENGTH = 120;

/**
 * Characters that change how a label renders without showing anything: the
 * bidi embeddings, overrides and isolates (U+202A-U+202E, U+2066-U+2069), the
 * left-to-right, right-to-left and Arabic letter marks (U+200E, U+200F,
 * U+061C), the zero-width space (U+200B), the word joiner and the invisible
 * math operators (U+2060-U+2064), the soft hyphen (U+00AD) and the byte order
 * mark (U+FEFF). A bidi override can make one string read as another. The
 * zero-width joiner and non-joiner stay: emoji sequences and several scripts
 * need them.
 */
const INVISIBLE_FORMAT_CHARACTERS = /[\u{00AD}\u{061C}\u{200B}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}]/gu;

/**
 * The tag characters (U+E0000-U+E007F). They render as nothing and can spell
 * out a whole hidden string. The one place they show is a subdivision flag:
 * the black flag (U+1F3F4), a code in tag letters, then the cancel tag
 * (U+E007F). The first group matches only the three flags that render
 * (England "gbeng", Scotland "gbsct", Wales "gbwls"), so the replacement keeps
 * those. Keeping any flag-shaped run instead would let hidden text through
 * wrapped in a black flag and a cancel tag.
 */
const TAG_CHARACTERS = /(\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

/** Drops every tag character except those inside one of the three flags TAG_CHARACTERS keeps. */
function stripTagCharacters(text: string): string {
  return text.replace(TAG_CHARACTERS, (_tagMatch: string, flagSequence: string | undefined) => flagSequence ?? '');
}

/**
 * Tabs and line breaks: CR, LF, the vertical tab, the form feed, the C1 next
 * line (U+0085) and the Unicode line and paragraph separators (U+2028,
 * U+2029). Replaced before the escape strip, which deletes the vertical tab,
 * the form feed and the next line outright and would join the words on
 * either side.
 */
const LABEL_LINE_BREAKS = /[\t\n\v\f\r\u{0085}\u{2028}\u{2029}]+/gu;

/**
 * A spawn-progress label as it may leave the desktop. Most labels are the
 * desktop's own phase text, but createProgressCallback passes an unknown phase
 * through verbatim, and the automation runner uses that to show `Running
 * "<automation name>"...`. That name comes from the column's config, which a
 * team shares in a committed `kangentic.json`, so it is text another person
 * wrote. Escape sequences, control characters, invisible format characters
 * and tag characters outside the three subdivision flags are stripped, tabs
 * and line breaks become spaces, and the result is capped
 * at SPAWN_PROGRESS_LABEL_WIRE_MAX_LENGTH with a trailing "...". A label with
 * nothing left to show is null, which the phone reads as no spawn in flight.
 */
export function toSpawnProgressLabelWire(label: string | null): string | null {
  if (label === null) return null;
  const spaced = label.replace(LABEL_LINE_BREAKS, ' ');
  const visible = stripTagCharacters(stripAnsiControlCodes(spaced).replace(INVISIBLE_FORMAT_CHARACTERS, ''));
  const cleaned = visible.replace(/ {2,}/g, ' ').trim();
  if (cleaned === '') return null;
  const characters = Array.from(cleaned);
  if (characters.length <= SPAWN_PROGRESS_LABEL_WIRE_MAX_LENGTH) return cleaned;
  // The cut can land inside a kept flag; stripping again drops the tag
  // characters it leaves behind and keeps the black flag.
  const head = stripTagCharacters(characters.slice(0, SPAWN_PROGRESS_LABEL_WIRE_MAX_LENGTH - 3).join(''));
  return `${head.trimEnd()}...`;
}

/**
 * `spawnProgressLabel` is the task's in-flight label from
 * getInFlightSpawnProgress(), or null; it goes through
 * toSpawnProgressLabelWire here, so a caller that filters on the mapped row
 * sees what the phone gets. Required rather than optional so every call site
 * decides, and so a bare `.map(toBoardTaskWire)` (which would pass the array
 * index here) fails to compile.
 *
 * `sessionFacts` holds `pausedSessionId`, the registry id of the task's paused
 * session when it has one and no live one (`taskSessionStatesOf`), else null;
 * `pausedBy`, that paused row's `suspendedBy` (`toPausedByWire`);
 * `resumable`, `isResumeOffered` for that same answer; `pausable`,
 * `isPauseOffered` for the task's live session; `queuePlace`, the queued
 * session's place in line (`toQueuePlaceWire`); and `startBlockedReason`, why
 * the task's paused or ended session never reached an agent. The caller
 * resolves them because they need the session registry, the queue and the
 * column; see `BoardTaskWire.paused_session_id`, `BoardTaskWire.paused_by`,
 * `BoardTaskWire.resumable`, `BoardTaskWire.pausable`,
 * `BoardTaskWire.queue_place` and `BoardTaskWire.start_blocked_reason`.
 * `paused` and `paused_by` are derived from the id here, so the three fields
 * can never disagree. One object rather than positional values, so a call
 * site cannot swap them.
 *
 * `artifacts` is read off the task itself (`toTaskArtifactsWire`), and so is
 * `issue_links` (`toTaskIssueLinksWire`).
 *
 * `workflow` is read per board, not per task (`workflowWireFacts`), since a
 * card's lock and what it waits for come from its whole workflow; a task
 * outside one, or a caller that has not read them, sends null.
 *
 * `automations_disabled` is always a real boolean, for the reason
 * `columnSpawnsSession` gives. A Task assembled without the column must not
 * reach the phone as an absent key, which it reads as an older desktop.
 */
export function toBoardTaskWire(
  task: Task,
  spawnProgressLabel: string | null,
  sessionFacts: BoardTaskSessionFacts,
  workflow: BoardTaskWorkflowWire | null = null,
): BoardTaskWire {
  return {
    id: task.id,
    display_id: task.display_id,
    title: task.title,
    description: task.description,
    swimlane_id: task.swimlane_id,
    position: task.position,
    agent: task.agent,
    session_id: task.session_id,
    worktree_path: task.worktree_path,
    branch_name: task.branch_name,
    pr_number: task.pr_number,
    pr_url: task.pr_url,
    pr_state: task.pr_state,
    pr_merge_readiness: task.pr_merge_readiness,
    base_branch: task.base_branch,
    labels: task.labels,
    priority: task.priority,
    attachment_count: task.attachment_count,
    archived_at: task.archived_at,
    created_at: task.created_at,
    updated_at: task.updated_at,
    spawn_progress: toSpawnProgressLabelWire(spawnProgressLabel),
    resumable: sessionFacts.resumable,
    paused: sessionFacts.pausedSessionId !== null,
    paused_session_id: sessionFacts.pausedSessionId,
    paused_by: sessionFacts.pausedSessionId === null ? null : toPausedByWire(sessionFacts.pausedBy),
    pausable: sessionFacts.pausable,
    automations_disabled: task.automations_disabled === true,
    workflow,
    queue_place: sessionFacts.queuePlace,
    artifacts: toTaskArtifactsWire(task.artifacts),
    issue_links: toTaskIssueLinksWire(task.issue_links),
    start_blocked_reason: sessionFacts.startBlockedReason,
  };
}

/** What `toBoardTaskWire` needs from the session registry and the queue, resolved by the caller. */
export interface BoardTaskSessionFacts {
  pausedSessionId: string | null;
  pausedBy: SuspendedBy | null;
  resumable: boolean;
  pausable: boolean;
  queuePlace: BoardTaskQueuePlaceWire | null;
  startBlockedReason: StartBlockedReason | null;
}

/**
 * Who paused a paused row, in the words the desktop draws for it
 * (`PendingFooter`, `TaskDetailBody`'s Resume line). The idle timeout's pause
 * is `idle`; the user's own, and the legacy low-memory pause that holds the
 * same way, are `held`; a pause the desktop made on its own is `system`, as
 * is a suspended row that names nobody (a move or quit suspends naming no
 * one, and the card reads that the same as `'system'`).
 */
export function toPausedByWire(suspendedBy: SuspendedBy | null): PausedByWire {
  switch (suspendedBy) {
    case 'auto':
      return 'idle';
    case 'user':
    case 'low_memory':
      return 'held';
    case 'system':
    case null:
      return 'system';
  }
}

/**
 * A queued session's place, as the desktop card reads it (`useQueuedStatus`).
 * `globalMaxAgents` is the desktop's Max concurrent sessions, the limit a
 * `global` place waits under; a `column` place carries its column's own.
 */
export function toQueuePlaceWire(place: QueuePlace | null, globalMaxAgents: number | null): BoardTaskQueuePlaceWire | null {
  if (!place) return null;
  if (place.kind === 'column') {
    return { kind: 'column', position: place.position, total: place.total, column_name: place.line.columnName, max_agents: place.line.maxAgents };
  }
  return { kind: 'global', position: place.position, total: place.total, column_name: null, max_agents: globalMaxAgents };
}

/**
 * A task's links as the desktop chips name them (`artifactDisplayName`, which
 * translates nothing). Capped so a board of linked tasks stays inside one
 * frame: a link too long to send is left out whole rather than cut, since a
 * cut link opens the wrong page, and the list stops at the cap.
 */
export function toTaskArtifactsWire(artifacts: readonly TaskArtifact[] | undefined): BoardTaskArtifactWire[] {
  const wire: BoardTaskArtifactWire[] = [];
  for (const artifact of artifacts ?? []) {
    if (wire.length >= BOARD_TASK_ARTIFACTS_WIRE_MAX) break;
    if (artifact.url.length > BOARD_TASK_ARTIFACT_URL_WIRE_MAX_LENGTH) continue;
    wire.push({ url: artifact.url, name: artifactDisplayName(artifact) });
  }
  return wire;
}

/**
 * A task's issue links as the desktop card draws them (`IssueChip`), in the
 * order linked: its pill shows the first. A pull request in another repository
 * is stored as an issue link and goes out with them. Filtered as
 * `toTaskArtifactsWire` filters: a link too long to send is left out whole, and
 * the list stops at the cap. The tracker's own id and the repository stay
 * behind, since the card and its menu draw neither.
 */
export function toTaskIssueLinksWire(links: readonly TaskIssueLink[] | undefined): BoardTaskIssueLinkWire[] {
  const wire: BoardTaskIssueLinkWire[] = [];
  for (const link of links ?? []) {
    if (wire.length >= BOARD_TASK_ISSUE_LINKS_WIRE_MAX) break;
    if (link.url.length > BOARD_TASK_ISSUE_LINK_URL_WIRE_MAX_LENGTH) continue;
    wire.push({ url: link.url, tracker: link.tracker, display_id: link.display_id, title: link.title });
  }
  return wire;
}

export function toBacklogItemWire(item: BacklogTask): BacklogItemWire {
  return {
    id: item.id,
    title: item.title,
    description: item.description,
    priority: item.priority,
    labels: item.labels,
    position: item.position,
    item_type: item.item_type,
    external_url: item.external_url,
    attachment_count: item.attachment_count,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}
