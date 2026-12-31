/**
 * Concrete per-verb request/response payload shapes. `CapabilityRequestMessage.payload`
 * and `CapabilityResponseMessage.payload` stay `JsonValue` on the envelope
 * (messages.ts) - these interfaces narrow that generic value at the handler
 * boundary, and the `parse*RequestPayload` guards below are the runtime
 * checks a handler runs against an untrusted phone-originated request before
 * trusting any field.
 *
 * Fields that mirror an app-internal shape the protocol package cannot
 * import (git diff results, board rows, an MCP tool's result) stay
 * `JsonValue`, same rationale as messages.ts/events/event.ts: this package
 * is a dependency-light leaf shared by desktop and phone, so it does not
 * know the desktop app's internal types. Only the fixed envelope fields
 * (ids, actions, booleans) are concretely typed and runtime-validated here.
 */
import { isCapabilityVerb, type CapabilityVerb } from '../capabilities/verbs';
import type { JsonValue } from './messages';
import { isJsonValue, isRecord } from './json-value';
import { base64UrlDecode } from './base64url';
import { isPushCategory, type PushCategory } from '../crypto/push-envelope';
import {
  isActivityStateWire,
  parseActivityReasonWire,
  parseBacklogItemWire,
  parseBoardColumnWire,
  parseBoardTaskWire,
  parseCommandTerminalWire,
  parseDiffFileContentWire,
  parseDiffFileListWire,
  parseSessionSummaryWire,
  parseSessionUsageWire,
  parseTerminalDimensionsWire,
  parseTranscriptEntriesWire,
  type ActivityReasonWire,
  type ActivityStateWire,
  type BacklogItemWire,
  type BoardColumnWire,
  type BoardTaskWire,
  type CommandTerminalWire,
  type DiffFileContentWire,
  type DiffFileListWire,
  type SessionSummaryWire,
  type SessionUsageWire,
  type TerminalDimensionsWire,
  type TranscriptEntryWire,
} from '../events/payloads';

// === read-stream ===

export interface ReadStreamRequestPayload {
  sessionId: string;
  /**
   * 'transcript-window' is a one-shot windowed-history read: the newest
   * `limit` transcript entries strictly before `beforeIndex` (or the tail
   * when `beforeIndex` is omitted). The desktop may return fewer entries
   * than `limit` to keep the response frame small - page again from the
   * returned `startIndex`. Live updates after 'subscribe' arrive as
   * incremental TranscriptEvent deltas, never full transcripts.
   */
  action: 'subscribe' | 'unsubscribe' | 'transcript-window';
  /** transcript-window only: fetch entries strictly before this absolute index. Omit for the newest window. */
  beforeIndex?: number;
  /** transcript-window only: maximum entries wanted (the desktop may cap this and may return fewer). */
  limit?: number;
  /**
   * subscribe only: whether this subscription wants live PTY bytes.
   *
   * A phone watching its session list needs activity, permission and
   * transcript pushes, but NOT the terminal - it discards those bytes on
   * arrival. Measured on a live board, that discard cost roughly 13MB an hour
   * of relay traffic and mobile data for a feed showing no terminal at all.
   *
   * Omitted means true, so an older phone keeps the previous behaviour and an
   * older desktop that ignores the field simply keeps sending (wasteful, not
   * broken). Set false for a list-only subscription and re-subscribe with it
   * true when a terminal actually opens.
   */
  terminal?: boolean;
}

/**
 * Mirrors the desktop's SessionStatus. 'suspended' is a registered-but-
 * parked session (resumable placeholder); 'exited' can appear when a
 * snapshot races the session's teardown.
 */
export type ReadStreamSessionStatusWire = 'running' | 'queued' | 'suspended' | 'exited';

const READ_STREAM_SESSION_STATUSES: readonly string[] = ['running', 'queued', 'suspended', 'exited'];

/** True for a value that is one of the four session lifecycle statuses. */
export function isReadStreamSessionStatusWire(value: unknown): value is ReadStreamSessionStatusWire {
  return typeof value === 'string' && READ_STREAM_SESSION_STATUSES.includes(value);
}

/** Initial snapshot returned on subscribe; live updates arrive as TerminalEvent/ActivityEvent/TranscriptEvent. */
export interface ReadStreamResponsePayload {
  scrollback: string;
  activity: { state: ActivityStateWire | null; reason: ActivityReasonWire | null };
  usage: SessionUsageWire | null;
  /** The live outstanding permission-prompt id (see answer-permission-prompt), or null when none is pending. */
  awaitedPromptId: string | null;
  /**
   * The awaited prompt's numbered option labels, parsed by the desktop from
   * the pending dialog's PTY frame, in keystroke order: options[0] is the
   * row answered with "1\r", options[1] with "2\r", and so on. Absent from
   * pre-0.6.0 desktops; absent or null means unknown (no numbered dialog
   * could be parsed), and the phone falls back to its blind
   * approve/deny keystrokes. Only meaningful while awaitedPromptId is set.
   */
  awaitedPromptOptions?: string[] | null;
  /**
   * The PTY grid the scrollback bytes are laid out for. Absent from
   * pre-0.4.0 desktops; the phone then falls back to inferring a width
   * from the scrollback content.
   */
  ptyDimensions?: TerminalDimensionsWire;
  /**
   * The session's lifecycle status at snapshot time. Absent from
   * pre-0.5.0 desktops; the phone then assumes 'running'. Later changes for
   * the same session id arrive as the `status` activity payload.
   */
  sessionStatus?: ReadStreamSessionStatusWire;
  /**
   * True when the desktop spawned this session as a resume of an earlier
   * conversation. The desktop card then reads "Resuming agent..." where it
   * would read "Starting agent...", for as long as a running session has no
   * model name yet. Fixed for the life of a session id. Absent from pre-0.16.0
   * desktops; read absent as false.
   */
  resuming?: boolean;
  /**
   * The streamed session's copy of `BoardTaskWire.resumable`: true when this
   * session is paused (`suspended`) and the desktop's own task view would
   * offer Resume for it. Gate a Resume control on the BOARD ROW's field, not
   * this one: a desktop pause clears the task's `session_id`, so a phone holds
   * no stream on a paused session once its board refreshes. This copy keeps a
   * session screen that is open during the suspend current until then, and it
   * carries the same promise: `start-session` resumes rather than starts.
   *
   * Recomputed on each lifecycle edge of this session, and a `status` push
   * carries it even when it is the only value that changed. A move to Done or
   * an archive of a paused task is no edge of its row, so this copy can stay
   * true after the board row's turns false. Absent from pre-0.16.0 desktops,
   * which a client reads as "offer no Resume".
   */
  resumable?: boolean;
  /**
   * True when this desktop answers `start-session` with `trigger: 'open'`
   * (protocol 0.28.0): it resumes a task the idle timeout paused because the
   * person opened it, and does nothing else. The copy on the board snapshot
   * (`ReadBoardSnapshotResponsePayload.resumeOnOpenOffered`) says the same;
   * this one is here because a push tap opens the session view, which reads
   * this stream before any board read. Absent from older desktops, which drop
   * the trigger and take the Resume button's path, so a phone sends nothing.
   */
  resumeOnOpenOffered?: boolean;
}

/** Phone-side narrowing of a read-stream subscribe response. Throws on a malformed required field. */
export function parseReadStreamResponsePayload(payload: JsonValue): ReadStreamResponsePayload {
  if (!isRecord(payload)) throw new Error('read-stream response must be an object');
  if (typeof payload.scrollback !== 'string') throw new Error('read-stream response is missing "scrollback"');
  if (!isRecord(payload.activity)) throw new Error('read-stream response is missing "activity"');
  const state = payload.activity.state;
  const reason = payload.activity.reason === null ? null : parseActivityReasonWire(payload.activity.reason);
  if (state !== null && !isActivityStateWire(state)) throw new Error('read-stream response has an invalid activity "state"');
  if (payload.activity.reason !== null && reason === null) throw new Error('read-stream response has an invalid activity "reason"');
  if (payload.awaitedPromptId !== null && typeof payload.awaitedPromptId !== 'string') {
    throw new Error('read-stream response has an invalid "awaitedPromptId"');
  }
  const response: ReadStreamResponsePayload = {
    scrollback: payload.scrollback,
    activity: { state: state ?? null, reason: reason ?? null },
    usage: payload.usage === null || payload.usage === undefined ? null : parseSessionUsageWire(payload.usage as JsonValue),
    awaitedPromptId: payload.awaitedPromptId ?? null,
  };
  if (payload.awaitedPromptOptions !== undefined) {
    if (payload.awaitedPromptOptions === null) {
      response.awaitedPromptOptions = null;
    } else if (Array.isArray(payload.awaitedPromptOptions) && payload.awaitedPromptOptions.every((option) => typeof option === 'string')) {
      response.awaitedPromptOptions = payload.awaitedPromptOptions;
    } else {
      throw new Error('read-stream response has an invalid "awaitedPromptOptions"');
    }
  }
  if (payload.ptyDimensions !== undefined) {
    response.ptyDimensions = parseTerminalDimensionsWire(payload.ptyDimensions as JsonValue);
  }
  if (payload.sessionStatus !== undefined) {
    if (!isReadStreamSessionStatusWire(payload.sessionStatus)) {
      throw new Error('read-stream response has an invalid "sessionStatus"');
    }
    response.sessionStatus = payload.sessionStatus;
  }
  if (payload.resuming !== undefined) {
    if (typeof payload.resuming !== 'boolean') throw new Error('read-stream response has an invalid "resuming"');
    response.resuming = payload.resuming;
  }
  if (payload.resumable !== undefined) {
    if (typeof payload.resumable !== 'boolean') throw new Error('read-stream response has an invalid "resumable"');
    response.resumable = payload.resumable;
  }
  if (payload.resumeOnOpenOffered !== undefined) {
    if (typeof payload.resumeOnOpenOffered !== 'boolean') throw new Error('read-stream response has an invalid "resumeOnOpenOffered"');
    response.resumeOnOpenOffered = payload.resumeOnOpenOffered;
  }
  return response;
}

/**
 * A contiguous slice of the transcript, returned by the read-stream
 * 'transcript-window' action. `startIndex` is the absolute index of
 * `entries[0]`; `startIndex > 0` means more history exists above.
 */
export interface TranscriptWindowResponsePayload {
  revision: number;
  totalEntries: number;
  startIndex: number;
  entries: TranscriptEntryWire[];
}

/** Phone-side narrowing of a transcript-window response. Throws on a malformed required field. */
export function parseTranscriptWindowResponsePayload(payload: JsonValue): TranscriptWindowResponsePayload {
  if (!isRecord(payload)) throw new Error('transcript-window response must be an object');
  const { revision, totalEntries, startIndex } = payload;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    throw new Error('transcript-window response has an invalid "revision"');
  }
  if (typeof totalEntries !== 'number' || !Number.isInteger(totalEntries) || totalEntries < 0) {
    throw new Error('transcript-window response has an invalid "totalEntries"');
  }
  if (typeof startIndex !== 'number' || !Number.isInteger(startIndex) || startIndex < 0) {
    throw new Error('transcript-window response has an invalid "startIndex"');
  }
  return {
    revision,
    totalEntries,
    startIndex,
    entries: parseTranscriptEntriesWire(payload.entries as JsonValue),
  };
}

function parseReadStreamRequestPayload(payload: JsonValue): ReadStreamRequestPayload {
  if (!isRecord(payload)) throw new Error('read-stream payload must be an object');
  if (typeof payload.sessionId !== 'string') throw new Error('read-stream payload missing "sessionId"');
  if (payload.action !== 'subscribe' && payload.action !== 'unsubscribe' && payload.action !== 'transcript-window') {
    throw new Error('read-stream payload has an invalid "action"');
  }
  const request: ReadStreamRequestPayload = { sessionId: payload.sessionId, action: payload.action };
  if (payload.beforeIndex !== undefined) {
    if (typeof payload.beforeIndex !== 'number' || !Number.isInteger(payload.beforeIndex) || payload.beforeIndex < 0) {
      throw new Error('read-stream payload has an invalid "beforeIndex"');
    }
    request.beforeIndex = payload.beforeIndex;
  }
  if (payload.limit !== undefined) {
    if (typeof payload.limit !== 'number' || !Number.isInteger(payload.limit) || payload.limit < 1) {
      throw new Error('read-stream payload has an invalid "limit"');
    }
    request.limit = payload.limit;
  }
  if (payload.terminal !== undefined) {
    if (typeof payload.terminal !== 'boolean') throw new Error('read-stream payload has an invalid "terminal"');
    request.terminal = payload.terminal;
  }
  return request;
}

// === read-board ===

/**
 * Which projection of a board the phone wants.
 *
 * - 'sessions': columns, per-column task counts, and only the non-archived
 *   tasks that carry a `session_id`. This is what an agent feed renders: it
 *   watches every project at once but only ever draws the handful of tasks
 *   with a live agent on them. From 0.16.0 it also keeps a task with a
 *   `spawn_progress` label in flight (a first start, or a respawn that has
 *   nulled `session_id`) and a `resumable` paused task (a desktop pause
 *   nulls `session_id` too), so the feed can draw "Paused" with a Resume.
 *   A paused task that offers no Resume (in Done, say) stays out even though
 *   its row reads `paused: true` from 0.17.0 (see `BoardTaskWire.paused`).
 * - 'full': every non-archived task, for the one project whose board the user
 *   actually has open.
 *
 * Neither carries the backlog. Sending the field at all is the signal that
 * this phone tolerates a response without one; a phone that omits it gets the
 * pre-0.9.0 payload unchanged.
 */
export type ReadBoardView = 'full' | 'sessions';

export interface ReadBoardRequestPayload {
  projectId?: string;
  /**
   * Defaults to 'subscribe' when omitted. 'unsubscribe' only has an effect
   * when projectId is set - the no-projectId project list is a one-shot read
   * with no live feed to tear down.
   *
   * 'archived' (protocol 0.10.0) is a one-shot page of the project's COMPLETED
   * tasks, which no other projection carries: both 'full' and 'sessions' are
   * built from the desktop's non-archived task list. It is deliberately not a
   * field on the snapshot, because a board subscription re-snapshots on every
   * board change - archived tasks would then repeat down the wire forever,
   * which is the exact bloat the 0.9.0 projections removed. Completed work
   * changes rarely and is read on demand.
   */
  action?: 'subscribe' | 'unsubscribe' | 'archived';
  /** 'archived' only: page size, newest-archived first. The desktop clamps it. */
  limit?: number;
  /** 'archived' only: how many newest to skip, for paging. Defaults to 0. */
  offset?: number;
  /**
   * subscribe only: the projection wanted (protocol 0.9.0). Omitted means the
   * legacy full board WITH the backlog.
   *
   * Measured on a 15-project desktop, the full boards were 63 kB compressed
   * of a ~96 kB cold start, of which 23 kB was a backlog no phone has ever
   * rendered and another 30 kB was tasks with no session on them. Worse, a
   * board subscription re-snapshots on every board change, so that payload
   * repeats for as long as the phone is connected. The 'sessions' projection
   * is 12 kB for the same 15 projects.
   *
   * A pre-0.9.0 desktop ignores the field and returns a full board with no
   * `view` echo, which is exactly how a 0.9.0 phone detects that it must not
   * treat the snapshot as filtered.
   */
  view?: ReadBoardView;
}

/**
 * A desktop project group ("KANGENTIC", "TROY WEB"), for a phone rendering
 * its project list with the same structure the desktop sidebar shows
 * (protocol 0.11.0).
 */
export interface ReadBoardProjectGroup {
  id: string;
  name: string;
  /** Display order among groups. */
  position: number;
}

export interface ReadBoardProjectSummary {
  id: string;
  name: string;
  /**
   * The group this project belongs to, or null/absent for an ungrouped one
   * (protocol 0.11.0). Absent from an older desktop, which is indistinguishable
   * from ungrouped and renders the same flat list as before.
   */
  groupId?: string | null;
  /** Display order within the group, mirroring the desktop's own ordering (protocol 0.11.0). */
  position?: number;
  /**
   * Accent color for this project ("#rrggbb"). Today the desktop derives
   * it deterministically from the project id; a user-set project color
   * can later override it through this same field. Absent from pre-0.5.0
   * desktops.
   */
  color?: string;
}

/** Returned when the request omits projectId - the phone's project-bootstrap listing. */
export interface ReadBoardProjectListResponsePayload {
  projects: ReadBoardProjectSummary[];
  /**
   * The desktop's project groups, in display order (protocol 0.11.0). Absent
   * from an older desktop; a phone that gets none renders one flat list, which
   * is exactly the pre-0.11.0 behaviour.
   */
  groups?: ReadBoardProjectGroup[];
  /**
   * Whether this desktop holds a push registration for the requesting device
   * (protocol 0.30.0). False means it holds none, for example after it set
   * aside a corrupt registrations file, so a phone that wants notifications
   * calls `register-push` again even if it registered earlier in this app
   * process. Absent from an older desktop, from one that could not read its
   * registrations, and for a device without the `register-push` grant: treat
   * as registered.
   */
  pushRegistered?: boolean;
}

/** One board of a project that has several: a name and its own columns. */
export interface ReadBoardProjectBoard {
  id: string;
  name: string;
  columns: BoardColumnWire[];
}

/** Returned when the request carries a projectId - a snapshot of that project's board. */
export interface ReadBoardSnapshotResponsePayload {
  projectId: string;
  /**
   * The columns of the project's first board. A project with several boards
   * sends each one's columns in `boards`, and a phone that does not read that
   * field shows the first board alone.
   */
  columns: BoardColumnWire[];
  /**
   * Every board of the project, in the order the desktop lists them, the first
   * one included. Absent when the project has one board, and from a desktop
   * that has no boards to tell apart: `columns` is then the whole board.
   *
   * Column ids are unique across boards, so a task's board is the one whose
   * columns hold its `swimlane_id`. Two boards may have columns of the same
   * name.
   */
  boards?: ReadBoardProjectBoard[];
  /**
   * The project's tasks on every board, so a task may sit in a column that
   * `columns` does not list. A phone reads a task missing from a 'full'
   * snapshot as closed, so none is left out for being on another board.
   * Non-archived tasks; filtered when `view` is 'sessions' (see ReadBoardView for which tasks it keeps). */
  tasks: BoardTaskWire[];
  /** Absent whenever the request carried a `view` (protocol 0.9.0) - no phone has ever rendered it. */
  backlog?: BacklogItemWire[];
  /** The project's accent color ("#rrggbb"); same semantics as ReadBoardProjectSummary.color. Absent from pre-0.5.0 desktops. */
  projectColor?: string;
  /**
   * The desktop's Layout "Ticket Numbers" setting: whether task cards
   * display their #N number. Absent from pre-0.6.0 desktops (treat as
   * true, the desktop default).
   */
  showTicketNumbers?: boolean;
  /**
   * The desktop's Settings > Task > Cards "Priority" switch (protocol 0.29.0):
   * whether cards draw the task's priority meter. Off hides it on board cards,
   * the Done list, workflow canvas cards and Agent Monitor cards; the task
   * window and the Backlog list keep it. Absent from an older desktop: treat
   * as true, the desktop default.
   *
   * The desktop's settings raise no board event, so a change reaches the phone
   * with the next snapshot it reads, as `showTicketNumbers` does.
   */
  showTaskPriority?: boolean;
  /**
   * The desktop's Settings > Task > Cards "Labels" switch (protocol 0.29.0):
   * whether cards draw the task's label row. Off hides it on the same cards
   * `showTaskPriority` names, and the task window and the Backlog list keep
   * the labels. Absent from an older desktop: treat as true. A change reaches
   * the phone with the next snapshot, as `showTaskPriority`'s does.
   */
  showTaskLabels?: boolean;
  /**
   * The desktop's Settings > Task > Cards "Artifacts", "Issues" and "Pull
   * requests" switches: whether cards draw the task's artifact links, its
   * linked tracker issues, and its pull request. Each hides only its own pill
   * on the cards `showTaskPriority` names; the task window keeps them all.
   * Absent from an older desktop: treat as true. A change reaches the phone
   * with the next snapshot, as `showTaskPriority`'s does.
   */
  showTaskArtifacts?: boolean;
  showTaskIssues?: boolean;
  showTaskPullRequests?: boolean;
  /**
   * The projection actually applied, echoed back. Absent from a pre-0.9.0
   * desktop, which always sends a full board - so treat an absent `view` as
   * 'full', never as "filtered, unknown how".
   */
  view?: ReadBoardView;
  /**
   * Non-archived task count per column id, sent with a 'sessions' view because
   * `tasks` is filtered and a count taken from it would be wrong. Appending a
   * card to a column needs the real length.
   */
  taskCountsByColumnId?: Record<string, number>;
  /**
   * The project's live Command Terminals, ordered by slot (protocol 0.20.0).
   * Carried by every snapshot view, because the Agents feed lists them beside
   * every project's task agents. Absent from an older desktop, which has no way
   * to report them. A `command-terminals-changed` board event says to re-read it.
   */
  commandTerminals?: CommandTerminalWire[];
  /**
   * True when this desktop serves the `command-terminal` verb AND the device
   * holds it (protocol 0.20.0). The phone keeps no grant list, so it shows its
   * Terminals button on this flag, the way `BoardTaskWire.pausable` gates Pause.
   * Absent from an older desktop: treat that as false.
   */
  commandTerminalsOffered?: boolean;
  /**
   * True when this desktop serves the `command-terminal` verb's `list-earlier`
   * and `resume` actions AND the device holds the verb (protocol 0.24.0). The
   * phone offers its Earlier list on this flag. Absent from an older desktop:
   * treat that as false and send neither action, which that desktop would
   * refuse as malformed.
   */
  earlierConversationsOffered?: boolean;
  /**
   * True when this desktop answers `start-session` with `trigger: 'open'` and
   * the device holds `start-session` (protocol 0.28.0). See
   * `StartSessionRequestPayload.trigger`. Absent from an older desktop, which
   * drops the trigger and takes the Resume button's path: send nothing there.
   */
  resumeOnOpenOffered?: boolean;
  /**
   * True when this desktop serves the `upload-attachment` verb AND the device
   * holds it (protocol 0.32.0): the phone shows its paperclip, and sends
   * `uploadIds` on `send-user-message` and the board tools, only on this flag.
   * Absent from an older desktop: treat that as false.
   */
  attachmentsOffered?: boolean;
  /**
   * True when this desktop answers `read-diff` with `pull-request-checks` and
   * `send-user-message` with `pull-request-problems` (protocol 0.34.0). It says
   * what the desktop serves, whatever this device holds: read
   * `grantedCapabilities` for that. Absent from an older desktop, which refuses
   * both: draw nothing.
   */
  pullRequestChecksOffered?: boolean;
  /**
   * Every verb this device holds right now (protocol 0.33.0). The desktop's
   * owner can narrow a phone to View only or a Custom set, so the phone hides
   * each control whose verb is missing instead of offering a tap the desktop
   * refuses. A `grant-changed` board event says to re-read it. A verb this
   * phone does not know is dropped on parse. Absent from an older desktop,
   * which grants every verb: keep the `*Offered` flags as the guide there.
   */
  grantedCapabilities?: CapabilityVerb[];
  /**
   * The project's priority scale, lowest first (protocol 0.28.0). A task's or
   * backlog item's `priority` is an index into it. The entry at index 0 draws
   * nothing on a card, whatever it is named: position decides, not the label.
   * An index past the end draws `P<n>` in gray (#6b7280). Labels are the
   * stored text, untranslated.
   *
   * The desktop's settings raise no board event, so a change to the scale
   * reaches the phone with the next snapshot it reads. Absent from an older
   * desktop: draw the raw index, as before.
   */
  priorities?: PriorityLevelWire[];
}

/** One level of a project's priority scale (protocol 0.28.0). */
export interface PriorityLevelWire {
  label: string;
  /** "#rrggbb". A malformed color reads as gray (#6b7280). */
  color: string;
}

/** The gray a priority level without a usable color, or past the scale's end, draws in. */
export const PRIORITY_FALLBACK_COLOR = '#6b7280';

/**
 * Narrows a priority scale. Never drops an entry, since a task's priority is
 * an index and a dropped entry would shift every level above it: a malformed
 * one reads as `P<index>` in gray.
 */
function parsePriorityScale(value: unknown): PriorityLevelWire[] {
  if (!Array.isArray(value)) throw new Error('read-board response has a non-array "priorities"');
  return value.map((entry, index): PriorityLevelWire => {
    const label = isRecord(entry) && typeof entry.label === 'string' ? entry.label : `P${index}`;
    const color = isRecord(entry) && typeof entry.color === 'string' && ACCENT_COLOR_PATTERN.test(entry.color)
      ? entry.color
      : PRIORITY_FALLBACK_COLOR;
    return { label, color };
  });
}

/**
 * Returned for `action: 'archived'` - one page of a project's completed tasks
 * (protocol 0.10.0).
 *
 * These never appear in a board snapshot: the desktop builds those from its
 * non-archived task list, so a phone that only ever subscribed has no way to
 * know a completed task exists at all.
 */
export interface ReadBoardArchivedResponsePayload {
  projectId: string;
  /** Newest-archived first. At most the requested `limit`. */
  archivedTasks: BoardTaskWire[];
  /**
   * Total archived tasks in the project, NOT the length of the page above.
   * Drives the column count and tells the phone whether another page exists.
   */
  archivedTotalCount: number;
  /**
   * Lifetime cost/duration/churn per task id, for the tasks on THIS page that
   * have recorded metrics. Sparse on purpose: a task archived without ever
   * running an agent has nothing to summarize and is simply absent, which is
   * not an error.
   */
  summariesByTaskId: Record<string, SessionSummaryWire>;
}

export type ReadBoardResponsePayload =
  | ReadBoardProjectListResponsePayload
  | ReadBoardSnapshotResponsePayload
  | ReadBoardArchivedResponsePayload;

const ACCENT_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

function parseAccentColor(value: unknown, context: string): string {
  if (typeof value !== 'string' || !ACCENT_COLOR_PATTERN.test(value)) {
    throw new Error(`${context} has an invalid accent color (expected "#rrggbb")`);
  }
  return value;
}

/** Phone-side narrowing of a read-board response (project list, board snapshot, or archived page). Throws on a malformed required field. */
export function parseReadBoardResponsePayload(payload: JsonValue): ReadBoardResponsePayload {
  if (!isRecord(payload)) throw new Error('read-board response must be an object');

  // Discriminated before the snapshot branch: an archived page also carries a
  // projectId, but no `columns`, so testing it later would fail the snapshot's
  // required-field checks first and report a confusing "missing columns".
  if (Array.isArray(payload.archivedTasks)) {
    if (typeof payload.projectId !== 'string') throw new Error('read-board archived response is missing "projectId"');
    if (typeof payload.archivedTotalCount !== 'number') {
      throw new Error('read-board archived response is missing "archivedTotalCount"');
    }
    return {
      projectId: payload.projectId,
      archivedTasks: payload.archivedTasks.map((task) => parseBoardTaskWire(task as JsonValue)),
      archivedTotalCount: payload.archivedTotalCount,
      summariesByTaskId: parseSummariesByTaskId(payload.summariesByTaskId),
    };
  }

  if (Array.isArray(payload.projects)) {
    const projects = payload.projects.map((project, index): ReadBoardProjectSummary => {
      if (!isRecord(project) || typeof project.id !== 'string' || typeof project.name !== 'string') {
        throw new Error(`read-board project ${index} is malformed`);
      }
      return {
        id: project.id,
        name: project.name,
        ...(project.color !== undefined ? { color: parseAccentColor(project.color, `read-board project ${index}`) } : {}),
        ...(typeof project.groupId === 'string' ? { groupId: project.groupId } : {}),
        ...(typeof project.position === 'number' ? { position: project.position } : {}),
      };
    });
    // A malformed group is dropped rather than failing the whole listing: the
    // projects are what the phone cannot work without, and grouping degrades
    // to the flat list it rendered before 0.11.0.
    const groups = Array.isArray(payload.groups)
      ? payload.groups.flatMap((group): ReadBoardProjectGroup[] =>
          isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string' && typeof group.position === 'number'
            ? [{ id: group.id, name: group.name, position: group.position }]
            : [],
        )
      : undefined;
    // Dropped like a malformed group rather than failing the listing: it is
    // a hint, and absent reads as registered, the behaviour before 0.30.0.
    return {
      projects,
      ...(groups !== undefined ? { groups } : {}),
      ...(typeof payload.pushRegistered === 'boolean' ? { pushRegistered: payload.pushRegistered } : {}),
    };
  }

  if (typeof payload.projectId !== 'string') throw new Error('read-board response is missing "projectId"');
  if (!Array.isArray(payload.columns)) throw new Error('read-board response is missing "columns"');
  if (!Array.isArray(payload.tasks)) throw new Error('read-board response is missing "tasks"');
  // 0.9.0+ responses omit the backlog entirely; only a present-but-wrong value is an error.
  if (payload.backlog !== undefined && !Array.isArray(payload.backlog)) {
    throw new Error('read-board response has a non-array "backlog"');
  }
  if (payload.showTicketNumbers !== undefined && typeof payload.showTicketNumbers !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTicketNumbers"');
  }
  if (payload.showTaskPriority !== undefined && typeof payload.showTaskPriority !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTaskPriority"');
  }
  if (payload.showTaskArtifacts !== undefined && typeof payload.showTaskArtifacts !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTaskArtifacts"');
  }
  if (payload.showTaskIssues !== undefined && typeof payload.showTaskIssues !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTaskIssues"');
  }
  if (payload.showTaskPullRequests !== undefined && typeof payload.showTaskPullRequests !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTaskPullRequests"');
  }
  if (payload.showTaskLabels !== undefined && typeof payload.showTaskLabels !== 'boolean') {
    throw new Error('read-board response has a non-boolean "showTaskLabels"');
  }
  if (payload.view !== undefined && payload.view !== 'full' && payload.view !== 'sessions') {
    throw new Error('read-board response has an invalid "view"');
  }
  if (payload.commandTerminals !== undefined && !Array.isArray(payload.commandTerminals)) {
    throw new Error('read-board response has a non-array "commandTerminals"');
  }
  if (payload.commandTerminalsOffered !== undefined && typeof payload.commandTerminalsOffered !== 'boolean') {
    throw new Error('read-board response has a non-boolean "commandTerminalsOffered"');
  }
  if (payload.earlierConversationsOffered !== undefined && typeof payload.earlierConversationsOffered !== 'boolean') {
    throw new Error('read-board response has a non-boolean "earlierConversationsOffered"');
  }
  if (payload.resumeOnOpenOffered !== undefined && typeof payload.resumeOnOpenOffered !== 'boolean') {
    throw new Error('read-board response has a non-boolean "resumeOnOpenOffered"');
  }
  if (payload.attachmentsOffered !== undefined && typeof payload.attachmentsOffered !== 'boolean') {
    throw new Error('read-board response has a non-boolean "attachmentsOffered"');
  }
  if (payload.pullRequestChecksOffered !== undefined && typeof payload.pullRequestChecksOffered !== 'boolean') {
    throw new Error('read-board response has a non-boolean "pullRequestChecksOffered"');
  }
  if (
    payload.grantedCapabilities !== undefined &&
    (!Array.isArray(payload.grantedCapabilities) || !payload.grantedCapabilities.every((verb) => typeof verb === 'string'))
  ) {
    throw new Error('read-board response has an invalid "grantedCapabilities"');
  }
  const grantedCapabilities = Array.isArray(payload.grantedCapabilities)
    ? payload.grantedCapabilities.filter((verb): verb is CapabilityVerb => typeof verb === 'string' && isCapabilityVerb(verb))
    : undefined;
  const priorities = payload.priorities !== undefined ? parsePriorityScale(payload.priorities) : undefined;
  return {
    projectId: payload.projectId,
    columns: payload.columns.map((column) => parseBoardColumnWire(column as JsonValue)),
    ...(payload.boards !== undefined ? { boards: parseProjectBoards(payload.boards) } : {}),
    tasks: payload.tasks.map((task) => parseBoardTaskWire(task as JsonValue)),
    ...(payload.backlog !== undefined
      ? { backlog: payload.backlog.map((item) => parseBacklogItemWire(item as JsonValue)) }
      : {}),
    ...(payload.projectColor !== undefined ? { projectColor: parseAccentColor(payload.projectColor, 'read-board snapshot') } : {}),
    ...(payload.showTicketNumbers !== undefined ? { showTicketNumbers: payload.showTicketNumbers } : {}),
    ...(payload.showTaskPriority !== undefined ? { showTaskPriority: payload.showTaskPriority } : {}),
    ...(payload.showTaskLabels !== undefined ? { showTaskLabels: payload.showTaskLabels } : {}),
    ...(payload.showTaskArtifacts !== undefined ? { showTaskArtifacts: payload.showTaskArtifacts } : {}),
    ...(payload.showTaskIssues !== undefined ? { showTaskIssues: payload.showTaskIssues } : {}),
    ...(payload.showTaskPullRequests !== undefined ? { showTaskPullRequests: payload.showTaskPullRequests } : {}),
    ...(payload.view !== undefined ? { view: payload.view } : {}),
    ...(payload.taskCountsByColumnId !== undefined
      ? { taskCountsByColumnId: parseTaskCountsByColumnId(payload.taskCountsByColumnId) }
      : {}),
    ...(payload.commandTerminals !== undefined
      ? { commandTerminals: payload.commandTerminals.map((terminal) => parseCommandTerminalWire(terminal as JsonValue)) }
      : {}),
    ...(payload.commandTerminalsOffered !== undefined ? { commandTerminalsOffered: payload.commandTerminalsOffered } : {}),
    ...(payload.earlierConversationsOffered !== undefined ? { earlierConversationsOffered: payload.earlierConversationsOffered } : {}),
    ...(payload.resumeOnOpenOffered !== undefined ? { resumeOnOpenOffered: payload.resumeOnOpenOffered } : {}),
    ...(payload.attachmentsOffered !== undefined ? { attachmentsOffered: payload.attachmentsOffered } : {}),
    ...(payload.pullRequestChecksOffered !== undefined ? { pullRequestChecksOffered: payload.pullRequestChecksOffered } : {}),
    ...(grantedCapabilities !== undefined ? { grantedCapabilities } : {}),
    ...(priorities !== undefined ? { priorities } : {}),
  };
}

/** Narrows the boards of a project that has several. Strict, as the top-level `columns` are. */
function parseProjectBoards(value: unknown): ReadBoardProjectBoard[] {
  if (!Array.isArray(value)) throw new Error('read-board response has a non-array "boards"');
  return value.map((board, index): ReadBoardProjectBoard => {
    if (!isRecord(board) || typeof board.id !== 'string' || typeof board.name !== 'string' || !Array.isArray(board.columns)) {
      throw new Error(`read-board board ${index} is malformed`);
    }
    return { id: board.id, name: board.name, columns: board.columns.map((column) => parseBoardColumnWire(column as JsonValue)) };
  });
}

/** Narrows the 'sessions' view's per-column task counts; a malformed entry is dropped rather than failing the whole snapshot. */
function parseTaskCountsByColumnId(value: unknown): Record<string, number> {
  if (!isRecord(value)) throw new Error('read-board response has a non-object "taskCountsByColumnId"');
  const counts: Record<string, number> = {};
  for (const [columnId, count] of Object.entries(value)) {
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0) counts[columnId] = count;
  }
  return counts;
}

/**
 * Narrows the archived page's per-task summaries. A malformed entry is
 * dropped, matching parseTaskCountsByColumnId: the map is already sparse by
 * design (a task that never ran an agent has no summary), so one bad entry
 * costs that task its stat strip rather than costing the whole page.
 */
function parseSummariesByTaskId(value: unknown): Record<string, SessionSummaryWire> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('read-board archived response has a non-object "summariesByTaskId"');
  const summaries: Record<string, SessionSummaryWire> = {};
  for (const [taskId, summary] of Object.entries(value)) {
    try {
      summaries[taskId] = parseSessionSummaryWire(summary as JsonValue);
    } catch {
      // Dropped deliberately; see the doc comment above.
    }
  }
  return summaries;
}

function parseReadBoardRequestPayload(payload: JsonValue): ReadBoardRequestPayload {
  if (!isRecord(payload)) throw new Error('read-board payload must be an object');
  if (payload.projectId !== undefined && typeof payload.projectId !== 'string') {
    throw new Error('read-board payload has a non-string "projectId"');
  }
  if (
    payload.action !== undefined
    && payload.action !== 'subscribe'
    && payload.action !== 'unsubscribe'
    && payload.action !== 'archived'
  ) {
    throw new Error('read-board payload has an invalid "action"');
  }
  if (payload.view !== undefined && payload.view !== 'full' && payload.view !== 'sessions') {
    throw new Error('read-board payload has an invalid "view"');
  }
  // Rejected rather than clamped: a negative or fractional page bound is a
  // caller bug, and silently repairing it here would hide it behind results
  // that look plausible. The desktop still caps `limit` from above.
  if (payload.limit !== undefined && (typeof payload.limit !== 'number' || !Number.isInteger(payload.limit) || payload.limit < 1)) {
    throw new Error('read-board payload has an invalid "limit"');
  }
  if (payload.offset !== undefined && (typeof payload.offset !== 'number' || !Number.isInteger(payload.offset) || payload.offset < 0)) {
    throw new Error('read-board payload has an invalid "offset"');
  }
  return {
    projectId: payload.projectId,
    action: payload.action,
    view: payload.view,
    limit: payload.limit,
    offset: payload.offset,
  };
}

// === read-diff ===

/** Mirrors DiffService's GitDiffScope in the desktop app; kept as a literal union here rather than an import, since the protocol package does not depend on the app. */
export type ReadDiffScope = 'working' | 'staged' | 'branch';

export interface ReadDiffRequestPayload {
  /**
   * The task whose worktree (or, for a task with none, whose base) to diff.
   * Optional from protocol 0.20.0: with no `taskId` the desktop diffs the
   * PROJECT FOLDER against the project's default base branch, exactly as a
   * Command Terminal window's Changes panel does, and its live pings arrive
   * as a `DiffEvent` carrying `projectId` instead of `taskId`.
   */
  taskId?: string;
  projectId: string;
  filePath?: string;
  scope?: ReadDiffScope;
  /**
   * Defaults to 'subscribe' when omitted. Only the file-list watch (no filePath)
   * has a live feed to tear down; a single-file content fetch is always one-shot.
   *
   * 'pull-request-checks' (protocol 0.34.0) is a one-shot read of the checks on
   * the task's pull request, and leaves the diff watch alone. It requires
   * `taskId` and is answered with a `PullRequestChecksResponsePayload`, never a
   * diff. Send it only to a desktop whose snapshot carries
   * `pullRequestChecksOffered`: an older one refuses it.
   */
  action?: 'subscribe' | 'unsubscribe' | 'pull-request-checks';
}

/** The desktop's GitDiffFilesResult mirror (no filePath) or GitFileContentResult mirror (filePath set). */
export type ReadDiffResponsePayload = DiffFileListWire | DiffFileContentWire;

/** Phone-side narrowing of a read-diff response, discriminated by the presence of "files". Throws on a malformed required field. */
export function parseReadDiffResponsePayload(payload: JsonValue): ReadDiffResponsePayload {
  if (!isRecord(payload)) throw new Error('read-diff response must be an object');
  return 'files' in payload ? parseDiffFileListWire(payload) : parseDiffFileContentWire(payload);
}

/**
 * How long the desktop answers `pull-request-checks` from its last read of the
 * pull request's host. A read inside this window costs the host nothing.
 */
export const PULL_REQUEST_CHECKS_SHARED_READ_MS = 10_000;

/** How often a phone showing the checks reads them again while one is pending, the desktop's own pace. */
export const PULL_REQUEST_CHECKS_POLL_MS = 30_000;

/**
 * The request timeout to pass with `pull-request-checks`, in place of a phone's
 * usual 10 s. The desktop asks some hosts twice, and waits up to 30 s for each.
 */
export const PULL_REQUEST_CHECKS_TIMEOUT_MS = 60_000;

export const PULL_REQUEST_CHECK_STATUSES = ['passed', 'failed', 'pending', 'skipped'] as const;

export type PullRequestCheckStatusWire = (typeof PULL_REQUEST_CHECK_STATUSES)[number];

/** One check on a pull request. Its log never reaches a phone. */
export interface PullRequestCheckWire {
  id: string;
  name: string;
  /** The workflow or app the check belongs to, or null when the host names none. */
  group: string | null;
  /** The check's own page. Empty when the host gives none: draw the row with no link. */
  url: string;
  status: PullRequestCheckStatusWire;
}

export interface PullRequestChecksWire {
  checks: PullRequestCheckWire[];
  /** The page that lists them all, or null when the host has none. */
  checksPageUrl: string | null;
  /**
   * Set when the desktop holds no sign-in for the pull request's host, so it
   * could read no checks. `host` is the server's name as people read it.
   */
  signInRequired?: { host: string };
}

/** The answer to `read-diff` with `action: 'pull-request-checks'` (protocol 0.34.0). */
export interface PullRequestChecksResponsePayload {
  /** Null when the task has no pull request, or its host lists no checks. */
  pullRequestChecks: PullRequestChecksWire | null;
}

function parsePullRequestCheckWire(value: JsonValue, index: number): PullRequestCheckWire {
  const malformed = (): Error => new Error(`pull-request-checks response check ${index} is malformed`);
  if (!isRecord(value)) throw malformed();
  const { id, name, group, url } = value;
  const status = PULL_REQUEST_CHECK_STATUSES.find((candidate) => candidate === value.status);
  if (typeof id !== 'string' || typeof name !== 'string' || typeof url !== 'string' || status === undefined) throw malformed();
  if (group !== null && typeof group !== 'string') throw malformed();
  return { id, name, group, url, status };
}

/** Phone-side narrowing of a `pull-request-checks` answer. Throws on a malformed required field. */
export function parsePullRequestChecksResponsePayload(payload: JsonValue): PullRequestChecksResponsePayload {
  if (!isRecord(payload)) throw new Error('pull-request-checks response must be an object');
  const listed = payload.pullRequestChecks;
  if (listed === null) return { pullRequestChecks: null };
  if (!isRecord(listed) || !Array.isArray(listed.checks)) throw new Error('pull-request-checks response is missing "checks"');
  if (listed.checksPageUrl !== null && typeof listed.checksPageUrl !== 'string') {
    throw new Error('pull-request-checks response has an invalid "checksPageUrl"');
  }
  const signInHost = isRecord(listed.signInRequired) ? listed.signInRequired.host : undefined;
  if (listed.signInRequired !== undefined && typeof signInHost !== 'string') {
    throw new Error('pull-request-checks response has an invalid "signInRequired"');
  }
  return {
    pullRequestChecks: {
      checks: listed.checks.map((check, index) => parsePullRequestCheckWire(check as JsonValue, index)),
      checksPageUrl: listed.checksPageUrl,
      ...(typeof signInHost === 'string' ? { signInRequired: { host: signInHost } } : {}),
    },
  };
}

function parseReadDiffRequestPayload(payload: JsonValue): ReadDiffRequestPayload {
  if (!isRecord(payload)) throw new Error('read-diff payload must be an object');
  if (payload.taskId !== undefined && typeof payload.taskId !== 'string') throw new Error('read-diff payload has a non-string "taskId"');
  if (typeof payload.projectId !== 'string') throw new Error('read-diff payload missing "projectId"');
  if (payload.filePath !== undefined && typeof payload.filePath !== 'string') {
    throw new Error('read-diff payload has a non-string "filePath"');
  }
  if (payload.scope !== undefined && payload.scope !== 'working' && payload.scope !== 'staged' && payload.scope !== 'branch') {
    throw new Error('read-diff payload has an invalid "scope"');
  }
  if (
    payload.action !== undefined
    && payload.action !== 'subscribe'
    && payload.action !== 'unsubscribe'
    && payload.action !== 'pull-request-checks'
  ) {
    throw new Error('read-diff payload has an invalid "action"');
  }
  if (payload.action === 'pull-request-checks' && !payload.taskId) {
    throw new Error('read-diff pull-request-checks payload missing "taskId"');
  }
  return {
    ...(payload.taskId !== undefined ? { taskId: payload.taskId } : {}),
    projectId: payload.projectId,
    filePath: payload.filePath,
    scope: payload.scope,
    action: payload.action,
  };
}

// === send-user-message ===

export interface SendUserMessageRequestPayload {
  /**
   * The session to send to. For a running task it is `BoardTaskWire.session_id`;
   * for a paused task, which has none, it is `BoardTaskWire.paused_session_id`
   * (from 0.27.0).
   */
  sessionId: string;
  /** May be empty when `uploadIds` is not: the uploads are then submitted alone. */
  text: string;
  /**
   * Finished `upload-attachment` uploads (protocol 0.32.0) to paste into the
   * session's input before `text` is submitted, each the way a desktop drop
   * pastes a file, in order. Every id must be this device's, in the session's
   * project. A session with no live terminal, where the message would be held,
   * refuses them with `upload-needs-live-session`: the phone dims its paperclip
   * there. Send only to a desktop whose snapshot carries `attachmentsOffered`.
   */
  uploadIds?: string[];
  /** Never set on a message. It is what tells one from a `SendPullRequestProblemsRequestPayload`. */
  action?: undefined;
}

/**
 * Sends a pull request's problems, its failed checks and any conflict with the
 * base branch, to the task's agent (protocol 0.34.0). The phone names only the
 * project and the task. The desktop lists the checks again and writes the
 * message itself, so any message field here is refused.
 *
 * Send it only to a desktop whose snapshot carries `pullRequestChecksOffered`.
 */
export interface SendPullRequestProblemsRequestPayload {
  action: 'pull-request-problems';
  taskId: string;
  projectId: string;
}

/**
 * The request timeout to pass with `pull-request-problems`. The desktop lists
 * the checks, reads each failed one's log, then waits for the agent to take the
 * message, which a slow host can stretch past a minute. A second send joins the
 * first only while that one is still on its way. One sent after it finished,
 * its answer lost or late, types the message again.
 */
export const PULL_REQUEST_PROBLEMS_TIMEOUT_MS = 150_000;

export interface SendPullRequestProblemsResponsePayload {
  /** `held` when no agent is running: the task's next agent starts with the message. */
  outcome: 'sent' | 'held';
  /** The failed checks, plus one when the pull request conflicts with its base branch. */
  count: number;
}

/** Phone-side narrowing of a `pull-request-problems` answer. Throws on a malformed required field. */
export function parseSendPullRequestProblemsResponsePayload(payload: JsonValue): SendPullRequestProblemsResponsePayload {
  if (!isRecord(payload)) throw new Error('pull-request-problems response must be an object');
  if (payload.outcome !== 'sent' && payload.outcome !== 'held') throw new Error('pull-request-problems response has an invalid "outcome"');
  if (typeof payload.count !== 'number') throw new Error('pull-request-problems response is missing "count"');
  return { outcome: payload.outcome, count: payload.count };
}

/** What a message carries, and a `pull-request-problems` send may not. */
const MESSAGE_FIELDS = ['sessionId', 'text', 'uploadIds'] as const;

function parseSendPullRequestProblemsRequestPayload(payload: Record<string, unknown>): SendPullRequestProblemsRequestPayload {
  if (payload.action !== 'pull-request-problems') throw new Error('send-user-message payload has an invalid "action"');
  const unexpectedField = MESSAGE_FIELDS.find((field) => payload[field] !== undefined);
  if (unexpectedField) throw new Error(`send-user-message pull-request-problems payload must not carry "${unexpectedField}"`);
  if (typeof payload.taskId !== 'string' || !payload.taskId) throw new Error('send-user-message pull-request-problems payload missing "taskId"');
  if (typeof payload.projectId !== 'string' || !payload.projectId) throw new Error('send-user-message pull-request-problems payload missing "projectId"');
  return { action: 'pull-request-problems', taskId: payload.taskId, projectId: payload.projectId };
}

export interface SendUserMessageResponsePayload {
  /**
   * True when the desktop accepted the message. Since protocol 0.26.0 that
   * covers a session with no running agent (a paused task): the desktop holds
   * the message for the task's next agent and answers true. A message that
   * cannot be held (a task in Done, one too long to hold) is refused as before.
   */
  delivered: boolean;
}

function parseSendUserMessageRequestPayload(payload: JsonValue): SendUserMessageRequestPayload | SendPullRequestProblemsRequestPayload {
  if (!isRecord(payload)) throw new Error('send-user-message payload must be an object');
  if (payload.action !== undefined) return parseSendPullRequestProblemsRequestPayload(payload);
  if (typeof payload.sessionId !== 'string') throw new Error('send-user-message payload missing "sessionId"');
  if (typeof payload.text !== 'string') throw new Error('send-user-message payload missing "text"');
  if (payload.uploadIds === undefined) return { sessionId: payload.sessionId, text: payload.text };
  const uploadIds = parseUploadIds(payload.uploadIds, 'send-user-message');
  return { sessionId: payload.sessionId, text: payload.text, uploadIds };
}

// === move-task ===

export interface MoveTaskRequestPayload {
  taskId: string;
  targetSwimlaneId: string;
  targetPosition: number;
  projectId: string;
  /**
   * True once the person agreed to lose what an `unsaved-work` refusal named.
   * Send it only then, never on a first try. An older desktop drops the key and
   * moves without checking, as it always has.
   */
  confirmUnsavedWork?: boolean;
}

export interface MoveTaskResponsePayload {
  ok: boolean;
}

/**
 * The `payload` of a `move-task` refused with `unsaved-work`. Both counts zero
 * means the desktop could not check, so say there may be unsaved work.
 */
export interface UnsavedWorkRefusalPayload {
  uncommittedFileCount: number;
  unpushedCommitCount: number;
}

/**
 * Phone-side guard for an `unsaved-work` refusal's payload. Throws on a missing
 * or malformed one; a phone then says there may be unsaved work, as for both
 * counts zero.
 */
export function parseUnsavedWorkRefusalPayload(payload: JsonValue | undefined): UnsavedWorkRefusalPayload {
  if (!isRecord(payload)) throw new Error('unsaved-work refusal payload must be an object');
  if (typeof payload.uncommittedFileCount !== 'number') throw new Error('unsaved-work refusal payload missing "uncommittedFileCount"');
  if (typeof payload.unpushedCommitCount !== 'number') throw new Error('unsaved-work refusal payload missing "unpushedCommitCount"');
  return { uncommittedFileCount: payload.uncommittedFileCount, unpushedCommitCount: payload.unpushedCommitCount };
}

function parseMoveTaskRequestPayload(payload: JsonValue): MoveTaskRequestPayload {
  if (!isRecord(payload)) throw new Error('move-task payload must be an object');
  if (typeof payload.taskId !== 'string') throw new Error('move-task payload missing "taskId"');
  if (typeof payload.targetSwimlaneId !== 'string') throw new Error('move-task payload missing "targetSwimlaneId"');
  if (typeof payload.targetPosition !== 'number') throw new Error('move-task payload missing "targetPosition"');
  if (typeof payload.projectId !== 'string') throw new Error('move-task payload missing "projectId"');
  if (payload.confirmUnsavedWork !== undefined && typeof payload.confirmUnsavedWork !== 'boolean') {
    throw new Error('move-task payload has a non-boolean "confirmUnsavedWork"');
  }
  return {
    taskId: payload.taskId,
    targetSwimlaneId: payload.targetSwimlaneId,
    targetPosition: payload.targetPosition,
    projectId: payload.projectId,
    ...(payload.confirmUnsavedWork !== undefined ? { confirmUnsavedWork: payload.confirmUnsavedWork } : {}),
  };
}

// === start-session ===

/**
 * Keyed by task, not by session: the state this verb exists for is a task
 * whose session has ENDED, so there is no live session id to name. The
 * desktop spawns or resumes in the task's current column with that column's
 * settings; a live session is an idempotent no-op.
 */
export interface StartSessionRequestPayload {
  taskId: string;
  projectId: string;
  /**
   * What prompted the request (protocol 0.28.0). Omitted: a person asked for
   * the start (the Start or Resume button), and the desktop starts the column
   * or resumes the paused session.
   *
   * `'open'`: the person opened the task (a push tap, a card tap), and the
   * desktop does what opening it there does: it resumes a task the idle timeout
   * paused, and only when that sends the agent nothing. A person's own Pause,
   * a paused workflow, a column the task entered while paused, a launch that
   * still owes its prompt and a conversation that would start fresh all stay
   * paused, answered `not-eligible`. Never an error for those: opening is not a
   * request the person can fail.
   *
   * Send it once per open gesture, never on a reconnect or a re-render, and only
   * when the snapshot's `resumeOnOpenOffered` (or the stream's) is true. An
   * older desktop drops the key and would take the Resume button's path, which
   * can deliver a column's message: a paid turn nobody asked for.
   */
  trigger?: 'open';
}

/**
 * What the desktop did with an accepted start. `starting`: the worktree and
 * PTY work run behind this response and the successor's arrival reaches the
 * phone as a board / stream event, the same way a column move's does. `live`:
 * the task already had a running session, nothing was spawned, and NO event
 * is coming, so a phone that tapped Start from a stale screen must refresh
 * its board and stream itself rather than wait.
 *
 * `not-eligible` (protocol 0.28.0) answers only `trigger: 'open'`: nothing was
 * done, so keep the Resume button. A `starting` open can still end with the
 * task paused: the desktop decides whether a resume would go fresh only after
 * its git phase, and then leaves it paused. That reaches the phone as a
 * `task-updated` board event whose row still reads `paused` and `resumable`,
 * not as a successor session.
 */
export type StartSessionOutcome = 'starting' | 'live' | 'not-eligible';

/**
 * `ok` means the desktop handled the request, not that a successor is up: the
 * desktop answers before the worktree and PTY work so the response fits the
 * phone's per-verb budget. A plain start is handled when it is ACCEPTED (the
 * task exists, is in a column that may run an agent, and either has no live
 * session or already has one). An open is always handled, and answers
 * `not-eligible` when it did nothing. `outcome` says which of the three this
 * was.
 */
export interface StartSessionResponsePayload {
  ok: boolean;
  outcome: StartSessionOutcome;
}

function parseStartSessionRequestPayload(payload: JsonValue): StartSessionRequestPayload {
  if (!isRecord(payload)) throw new Error('start-session payload must be an object');
  if (typeof payload.taskId !== 'string') throw new Error('start-session payload missing "taskId"');
  if (typeof payload.projectId !== 'string') throw new Error('start-session payload missing "projectId"');
  const request: StartSessionRequestPayload = {
    taskId: payload.taskId,
    projectId: payload.projectId,
  };
  // An unknown trigger is refused rather than dropped: dropped, it would read
  // as a plain start, the paid path the trigger exists to keep a phone off.
  if (payload.trigger !== undefined) {
    if (payload.trigger !== 'open') throw new Error('start-session payload has an invalid "trigger"');
    request.trigger = payload.trigger;
  }
  return request;
}

/** Phone-side guard: narrows a decoded start-session response before the phone acts on it. */
export function parseStartSessionResponsePayload(payload: JsonValue): StartSessionResponsePayload {
  if (!isRecord(payload)) throw new Error('start-session response must be an object');
  if (typeof payload.ok !== 'boolean') throw new Error('start-session response missing "ok"');
  if (payload.outcome !== 'starting' && payload.outcome !== 'live' && payload.outcome !== 'not-eligible') {
    throw new Error('start-session response has an invalid "outcome"');
  }
  return { ok: payload.ok, outcome: payload.outcome };
}

// === pause-session ===

/**
 * Keyed by task, like `start-session`: the desktop resolves the task's live
 * session itself (a pause clears the task's `session_id`, and a stale phone
 * view may name a session that already ended). It suspends that session the
 * way the desktop's Pause button does, in the column the task is already in.
 */
export interface PauseSessionRequestPayload {
  taskId: string;
  projectId: string;
}

/**
 * `ok` means the pause was ACCEPTED: the task had a live session, and the
 * desktop has recorded it as paused by the user. The agent's own shutdown runs
 * behind this response, because it can outlast the phone's per-verb budget,
 * and its end reaches the phone as the board event that carries
 * `paused: true`. A task with no live session is refused (`ok: false` on the
 * capability response), so there is no idempotent shape to report here.
 */
export interface PauseSessionResponsePayload {
  ok: boolean;
}

function parsePauseSessionRequestPayload(payload: JsonValue): PauseSessionRequestPayload {
  if (!isRecord(payload)) throw new Error('pause-session payload must be an object');
  if (typeof payload.taskId !== 'string') throw new Error('pause-session payload missing "taskId"');
  if (typeof payload.projectId !== 'string') throw new Error('pause-session payload missing "projectId"');
  return {
    taskId: payload.taskId,
    projectId: payload.projectId,
  };
}

// === command-terminal ===

/**
 * Start or stop a Command Terminal (protocol 0.20.0), or list and resume the
 * conversations of ones that ended (protocol 0.24.0). See `command-terminal`
 * in capabilities/verbs.ts for what one is.
 *
 * `start` names only the project. The desktop picks the slot, runs the
 * project's default agent with its default model and effort, and starts on the
 * project's default branch the same way its own New terminal does; there is no
 * branch, model or effort parameter, and the parser below drops any such key.
 * `stop` names the terminal's session and is refused for any other session.
 *
 * `list-earlier` reads the project's ended Command Terminal conversations that
 * can still be resumed: the desktop panel's Earlier list. `resume` starts a
 * terminal on one of them, named by the `agentSessionId` the list gave, the way
 * `start` starts a fresh one. Send either only to a desktop whose snapshot
 * carries `earlierConversationsOffered: true`: an older desktop does not know
 * the action and refuses the request as malformed.
 */
export type CommandTerminalRequestPayload =
  | { action: 'start'; projectId: string }
  | { action: 'resume'; projectId: string; agentSessionId: string }
  | { action: 'list-earlier'; projectId: string }
  | { action: 'stop'; sessionId: string };

/**
 * A `start` is answered once the desktop has the session, before the agent has
 * drawn anything, so the phone opens the terminal's screen at once and its
 * stream shows the agent arriving. `slot` is the terminal's number in its
 * project (1 to 4) and `name` its label, "Command Terminal N" until the
 * desktop names it from its first prompt.
 *
 * Refusals carry a `code` on the capability response: `command-terminal-limit`,
 * `unknown-project`, `agent-unavailable` or `command-terminal-start-failed`.
 *
 * A `resume` is answered with this payload too, `name` being the conversation's
 * own. It can also be refused with `conversation-gone` (drop the row: it can
 * no longer be resumed) or `conversation-open` (a live terminal already holds
 * that conversation, or another resume is starting it).
 */
export interface CommandTerminalStartResponsePayload {
  ok: true;
  sessionId: string;
  slot: number;
  name: string;
}

/** One ended conversation in a `list-earlier` answer. */
export interface CommandTerminalEarlierConversationWire {
  /** What a `resume` names. */
  agentSessionId: string;
  /**
   * What the row reads as: the terminal's name when it ended, else the
   * conversation's first prompt on one line, or null when it has neither.
   */
  name: string | null;
  /** UTC ISO 8601 time the conversation ended. */
  endedAt: string;
}

/**
 * A `list-earlier` answer: newest first, only conversations that can still be
 * resumed, and none a live terminal holds. Refused with `unknown-project`.
 */
export interface CommandTerminalEarlierResponsePayload {
  ok: true;
  projectId: string;
  conversations: CommandTerminalEarlierConversationWire[];
}

/**
 * A `stop` is answered once the desktop has ended the terminal. Refusals carry
 * `unknown-session` (it already ended, so treat it as stopped) or
 * `not-command-terminal`.
 */
export interface CommandTerminalStopResponsePayload {
  ok: true;
}

export type CommandTerminalResponsePayload =
  | CommandTerminalStartResponsePayload
  | CommandTerminalStopResponsePayload
  | CommandTerminalEarlierResponsePayload;

function parseCommandTerminalRequestPayload(payload: JsonValue): CommandTerminalRequestPayload {
  if (!isRecord(payload)) throw new Error('command-terminal payload must be an object');
  if (payload.action === 'start') {
    if (typeof payload.projectId !== 'string') throw new Error('command-terminal start payload missing "projectId"');
    return { action: 'start', projectId: payload.projectId };
  }
  if (payload.action === 'resume') {
    if (typeof payload.projectId !== 'string') throw new Error('command-terminal resume payload missing "projectId"');
    if (typeof payload.agentSessionId !== 'string' || payload.agentSessionId === '') {
      throw new Error('command-terminal resume payload missing "agentSessionId"');
    }
    return { action: 'resume', projectId: payload.projectId, agentSessionId: payload.agentSessionId };
  }
  if (payload.action === 'list-earlier') {
    if (typeof payload.projectId !== 'string') throw new Error('command-terminal list-earlier payload missing "projectId"');
    return { action: 'list-earlier', projectId: payload.projectId };
  }
  if (payload.action === 'stop') {
    if (typeof payload.sessionId !== 'string') throw new Error('command-terminal stop payload missing "sessionId"');
    return { action: 'stop', sessionId: payload.sessionId };
  }
  throw new Error('command-terminal payload has an invalid "action"');
}

/** Phone-side guard: narrows a decoded `command-terminal` start response before the phone opens the terminal. */
export function parseCommandTerminalStartResponsePayload(payload: JsonValue): CommandTerminalStartResponsePayload {
  if (!isRecord(payload)) throw new Error('command-terminal start response must be an object');
  if (payload.ok !== true) throw new Error('command-terminal start response missing "ok"');
  if (typeof payload.sessionId !== 'string') throw new Error('command-terminal start response missing "sessionId"');
  if (typeof payload.slot !== 'number' || !Number.isInteger(payload.slot) || payload.slot < 1) {
    throw new Error('command-terminal start response has an invalid "slot"');
  }
  if (typeof payload.name !== 'string') throw new Error('command-terminal start response missing "name"');
  return { ok: true, sessionId: payload.sessionId, slot: payload.slot, name: payload.name };
}

/**
 * Phone-side guard: narrows a decoded `command-terminal` list-earlier answer.
 * A malformed conversation is dropped on its own rather than failing the
 * list: the rest can still be resumed.
 */
export function parseCommandTerminalEarlierResponsePayload(payload: JsonValue): CommandTerminalEarlierResponsePayload {
  if (!isRecord(payload)) throw new Error('command-terminal list-earlier response must be an object');
  if (payload.ok !== true) throw new Error('command-terminal list-earlier response missing "ok"');
  if (typeof payload.projectId !== 'string') throw new Error('command-terminal list-earlier response missing "projectId"');
  if (!Array.isArray(payload.conversations)) throw new Error('command-terminal list-earlier response missing "conversations"');
  const conversations = payload.conversations.flatMap((entry): CommandTerminalEarlierConversationWire[] => {
    if (!isRecord(entry) || typeof entry.agentSessionId !== 'string' || entry.agentSessionId === '') return [];
    if (entry.name !== null && typeof entry.name !== 'string') return [];
    if (typeof entry.endedAt !== 'string') return [];
    return [{ agentSessionId: entry.agentSessionId, name: entry.name, endedAt: entry.endedAt }];
  });
  return { ok: true, projectId: payload.projectId, conversations };
}

// === upload-attachment ===

/** The most an upload may hold: the desktop's own limit for a task attachment. */
export const UPLOAD_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The most bytes one `piece` may carry. As base64url that is about 342 KiB of
 * JSON, far under the 1 MiB frame, and small enough to arrive inside a phone's
 * request timeout on a slow uplink. `begin` answers the size the desktop wants
 * (`pieceBytes`), which is never larger than this.
 */
export const UPLOAD_PIECE_MAX_BYTES = 256 * 1024;

/** The most upload ids one request may name. */
export const UPLOAD_IDS_PER_REQUEST_MAX = 10;

/**
 * Send a file to the desktop in pieces (protocol 0.32.0). See
 * `upload-attachment` in capabilities/verbs.ts for what the verb is.
 *
 * - `begin` names the project, the file's name, its type and its size, and is
 *   answered with an `uploadId` and the piece size to send. The desktop decides
 *   the stored type from the name's extension; `mediaType` is only a hint.
 * - `piece` sends `data` (base64url, no padding) starting at `offset`, which
 *   must equal the bytes the desktop holds. Sending the last piece again is a
 *   no-op, so a piece whose answer was lost can be retried.
 * - `status` says how many bytes arrived and whether `finish` ran, so a phone
 *   resumes from there after a reconnect.
 * - `finish` closes the upload once every byte arrived.
 * - `discard` drops an upload the phone no longer needs.
 * - `paste` pastes finished uploads into a live session's input as a desktop
 *   drop does, with no Enter.
 *
 * Every upload is bound to the device that began it and its project. An id
 * that is gone, expired, or another device's is refused with `unknown-upload`.
 */
export type UploadAttachmentRequestPayload =
  | { action: 'begin'; projectId: string; filename: string; mediaType: string; sizeBytes: number }
  | { action: 'piece'; uploadId: string; offset: number; data: string }
  | { action: 'status'; uploadId: string }
  | { action: 'finish'; uploadId: string }
  | { action: 'discard'; uploadId: string }
  | { action: 'paste'; sessionId: string; uploadIds: string[] };

/** Refused with `unknown-project`, `attachment-too-large` or `upload-limit`. */
export interface UploadAttachmentBeginResponsePayload {
  uploadId: string;
  /** The piece size to send, at most `UPLOAD_PIECE_MAX_BYTES`. */
  pieceBytes: number;
}

/** Refused with `upload-out-of-order`, `attachment-too-large` or `unknown-upload`. */
export interface UploadAttachmentPieceResponsePayload {
  receivedBytes: number;
}

/** Refused with `unknown-upload`. */
export interface UploadAttachmentStatusResponsePayload {
  receivedBytes: number;
  finished: boolean;
}

/** Refused with `upload-incomplete` or `unknown-upload`. `mediaType` is the desktop's, from the name. */
export interface UploadAttachmentFinishResponsePayload {
  uploadId: string;
  sizeBytes: number;
  mediaType: string;
}

/** False for an id the desktop does not hold for this device, which is already gone. */
export interface UploadAttachmentDiscardResponsePayload {
  discarded: boolean;
}

/**
 * Refused with `unknown-session`, the not-accepting refusal `send-user-message`
 * gives, `unknown-upload`, `upload-incomplete` or `upload-not-on-host`. Also
 * refused, with no code and nothing written, while the agent has a prompt or
 * dialog open (it turned bracketed paste off); a `send-user-message` that
 * carries `uploadIds` is refused the same way. Try again once it closes.
 */
export interface UploadAttachmentPasteResponsePayload {
  pasted: boolean;
}

export type UploadAttachmentResponsePayload =
  | UploadAttachmentBeginResponsePayload
  | UploadAttachmentPieceResponsePayload
  | UploadAttachmentStatusResponsePayload
  | UploadAttachmentFinishResponsePayload
  | UploadAttachmentDiscardResponsePayload
  | UploadAttachmentPasteResponsePayload;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} missing`);
  return value;
}

function parseUploadIds(value: unknown, verb: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${verb} payload has an empty or malformed "uploadIds"`);
  if (value.length > UPLOAD_IDS_PER_REQUEST_MAX) throw new Error(`${verb} payload names more than ${UPLOAD_IDS_PER_REQUEST_MAX} "uploadIds"`);
  if (!value.every((entry) => typeof entry === 'string' && entry !== '')) throw new Error(`${verb} payload has a malformed "uploadIds"`);
  return [...(value as string[])];
}

function parseUploadAttachmentRequestPayload(payload: JsonValue): UploadAttachmentRequestPayload {
  if (!isRecord(payload)) throw new Error('upload-attachment payload must be an object');
  const action = payload.action;
  if (action === 'begin') {
    const projectId = requireNonEmptyString(payload.projectId, 'upload-attachment begin "projectId"');
    const filename = requireNonEmptyString(payload.filename, 'upload-attachment begin "filename"');
    if (typeof payload.mediaType !== 'string') throw new Error('upload-attachment begin "mediaType" missing');
    if (!isNonNegativeInteger(payload.sizeBytes)) throw new Error('upload-attachment begin has an invalid "sizeBytes"');
    return { action, projectId, filename, mediaType: payload.mediaType, sizeBytes: payload.sizeBytes };
  }
  if (action === 'piece') {
    const uploadId = requireNonEmptyString(payload.uploadId, 'upload-attachment piece "uploadId"');
    if (!isNonNegativeInteger(payload.offset)) throw new Error('upload-attachment piece has an invalid "offset"');
    const data = requireNonEmptyString(payload.data, 'upload-attachment piece "data"');
    return { action, uploadId, offset: payload.offset, data };
  }
  if (action === 'status' || action === 'finish' || action === 'discard') {
    const uploadId = requireNonEmptyString(payload.uploadId, `upload-attachment ${action} "uploadId"`);
    return { action, uploadId };
  }
  if (action === 'paste') {
    const sessionId = requireNonEmptyString(payload.sessionId, 'upload-attachment paste "sessionId"');
    return { action, sessionId, uploadIds: parseUploadIds(payload.uploadIds, 'upload-attachment paste') };
  }
  throw new Error('upload-attachment payload has an invalid "action"');
}

/** Phone-side guard: narrows a decoded `upload-attachment` begin response. */
export function parseUploadAttachmentBeginResponsePayload(payload: JsonValue): UploadAttachmentBeginResponsePayload {
  if (!isRecord(payload)) throw new Error('upload-attachment begin response must be an object');
  const uploadId = requireNonEmptyString(payload.uploadId, 'upload-attachment begin response "uploadId"');
  if (!isNonNegativeInteger(payload.pieceBytes) || payload.pieceBytes === 0) throw new Error('upload-attachment begin response has an invalid "pieceBytes"');
  return { uploadId, pieceBytes: Math.min(payload.pieceBytes, UPLOAD_PIECE_MAX_BYTES) };
}

/** Phone-side guard: narrows a decoded `upload-attachment` piece response. */
export function parseUploadAttachmentPieceResponsePayload(payload: JsonValue): UploadAttachmentPieceResponsePayload {
  if (!isRecord(payload) || !isNonNegativeInteger(payload.receivedBytes)) throw new Error('upload-attachment piece response has an invalid "receivedBytes"');
  return { receivedBytes: payload.receivedBytes };
}

/** Phone-side guard: narrows a decoded `upload-attachment` status response. */
export function parseUploadAttachmentStatusResponsePayload(payload: JsonValue): UploadAttachmentStatusResponsePayload {
  if (!isRecord(payload) || !isNonNegativeInteger(payload.receivedBytes)) throw new Error('upload-attachment status response has an invalid "receivedBytes"');
  if (typeof payload.finished !== 'boolean') throw new Error('upload-attachment status response missing "finished"');
  return { receivedBytes: payload.receivedBytes, finished: payload.finished };
}

/** Phone-side guard: narrows a decoded `upload-attachment` finish response. */
export function parseUploadAttachmentFinishResponsePayload(payload: JsonValue): UploadAttachmentFinishResponsePayload {
  if (!isRecord(payload)) throw new Error('upload-attachment finish response must be an object');
  const uploadId = requireNonEmptyString(payload.uploadId, 'upload-attachment finish response "uploadId"');
  if (!isNonNegativeInteger(payload.sizeBytes)) throw new Error('upload-attachment finish response has an invalid "sizeBytes"');
  if (typeof payload.mediaType !== 'string') throw new Error('upload-attachment finish response missing "mediaType"');
  return { uploadId, sizeBytes: payload.sizeBytes, mediaType: payload.mediaType };
}

/** Phone-side guard: narrows a decoded pause-session response before the phone acts on it. */
export function parsePauseSessionResponsePayload(payload: JsonValue): PauseSessionResponsePayload {
  if (!isRecord(payload)) throw new Error('pause-session response must be an object');
  if (typeof payload.ok !== 'boolean') throw new Error('pause-session response missing "ok"');
  return { ok: payload.ok };
}

// === answer-permission-prompt ===

export interface AnswerPermissionPromptRequestPayload {
  sessionId: string;
  /** The prompt id the phone believes is outstanding - the handler rejects a stale/replayed answer whose id no longer matches the live awaited prompt. */
  promptId: string;
  keystrokes: string;
}

export interface AnswerPermissionPromptResponsePayload {
  answered: boolean;
}

function parseAnswerPermissionPromptRequestPayload(payload: JsonValue): AnswerPermissionPromptRequestPayload {
  if (!isRecord(payload)) throw new Error('answer-permission-prompt payload must be an object');
  if (typeof payload.sessionId !== 'string') throw new Error('answer-permission-prompt payload missing "sessionId"');
  if (typeof payload.promptId !== 'string') throw new Error('answer-permission-prompt payload missing "promptId"');
  if (typeof payload.keystrokes !== 'string') throw new Error('answer-permission-prompt payload missing "keystrokes"');
  return { sessionId: payload.sessionId, promptId: payload.promptId, keystrokes: payload.keystrokes };
}

// === interactive-terminal ===

/**
 * Three actions ride the one interactive-terminal grant: a device trusted
 * to type raw bytes into the PTY is equally trusted to resize it, so
 * resize adds no new capability surface.
 *
 * - write (the default when `action` is omitted, which is what every
 *   pre-0.4.0 phone sends): raw bytes into the PTY.
 * - resize: set the PTY grid so the TUI redraws phone-shaped. The desktop
 *   remembers its own last dimensions and restores them when the phone
 *   releases (explicitly, or implicitly on disconnect/revoke).
 * - release-size: give the grid back to the desktop now.
 */
export type InteractiveTerminalRequestPayload =
  | { sessionId: string; action?: 'write'; data: string }
  | { sessionId: string; action: 'resize'; dimensions: TerminalDimensionsWire }
  | { sessionId: string; action: 'release-size' };

export type InteractiveTerminalResponsePayload =
  | { written: boolean }
  | { resized: boolean; colsChanged: boolean }
  | { released: boolean };

function parseInteractiveTerminalRequestPayload(payload: JsonValue): InteractiveTerminalRequestPayload {
  if (!isRecord(payload)) throw new Error('interactive-terminal payload must be an object');
  if (typeof payload.sessionId !== 'string') throw new Error('interactive-terminal payload missing "sessionId"');
  if (payload.action === undefined || payload.action === 'write') {
    if (typeof payload.data !== 'string') throw new Error('interactive-terminal payload missing "data"');
    return { sessionId: payload.sessionId, action: 'write', data: payload.data };
  }
  if (payload.action === 'resize') {
    return {
      sessionId: payload.sessionId,
      action: 'resize',
      dimensions: parseTerminalDimensionsWire(payload.dimensions as JsonValue),
    };
  }
  if (payload.action === 'release-size') {
    return { sessionId: payload.sessionId, action: 'release-size' };
  }
  throw new Error('interactive-terminal payload has an invalid "action"');
}

// === board-tool-read / board-tool-write ===
// Despite the shape ("tool" + "params"), this is NOT the MCP protocol - no
// agent, LLM, or JSON-RPC round-trip is involved. `tool` names an entry in
// the desktop's internal task/board/backlog CRUD registry
// (src/main/agent/commands/index.ts's commandHandlers), the same registry
// the actual MCP server also happens to dispatch into. The bridge calls it
// directly, the same way read-board/move-task call their own repositories/
// handleTaskMove directly - this is reuse of that registry, not a second
// MCP surface.

/**
 * `params` are the tool's own. From protocol 0.32.0 the desktop refuses
 * `attachments` (files named by a desktop path) from a phone on
 * `create_task`, `update_task`, `create_backlog_task` and
 * `update_backlog_item`, and those four take `uploadIds` instead: finished
 * `upload-attachment` uploads of this device, in the tool's project, stored
 * as the task's attachments. A refused id carries `unknown-upload` or
 * `upload-incomplete`.
 */
export interface BoardToolRequestPayload {
  tool: string;
  params: JsonValue;
}

export interface BoardToolResponsePayload {
  result: JsonValue;
}

function parseBoardToolRequestPayload(payload: JsonValue): BoardToolRequestPayload {
  if (!isRecord(payload)) throw new Error('board-tool payload must be an object');
  if (typeof payload.tool !== 'string') throw new Error('board-tool payload missing "tool"');
  if (payload.params === undefined || !isJsonValue(payload.params)) throw new Error('board-tool payload missing a JSON "params"');
  return { tool: payload.tool, params: payload.params };
}

// === register-push ===

/** The device push key is an XChaCha20-Poly1305 key: exactly 32 bytes, base64url on the wire. */
const PUSH_KEY_LENGTH = 32;

/**
 * Registers (or unregisters) this device for E2E-encrypted push
 * notifications. 'register' carries the device's Expo push token plus a
 * device-generated 32-byte push key (base64url) the desktop seals every
 * notification envelope with (see crypto/push-envelope.ts); 'unregister'
 * carries neither. The desktop keys the registration by the requesting
 * device's roster identity, never by anything in this payload.
 *
 * `categories`, when present, is the device's push preferences: the desktop
 * filters outgoing notifications to this set before sending, so preference
 * enforcement never depends on the receiving device (the iOS Notification
 * Service Extension stays preference-free). Absent means every category (the
 * default, and what an older device that predates this field implicitly
 * requests); an explicit empty array means none.
 *
 * `acceptsClears: true` opts the device into sealed clears (see
 * crypto/push-clear.ts): standalone clear messages under `data.clear`, and
 * `clears` piggybacked on its notification envelopes. The desktop sends
 * either only to a registration that set it, because an older Android app
 * shows the generic placeholder for any message it cannot open, which would
 * turn a clear into a new notification.
 */
export interface RegisterPushRequestPayload {
  action: 'register' | 'unregister';
  expoPushToken?: string;
  pushKeyBase64?: string;
  platform?: 'android' | 'ios';
  categories?: PushCategory[];
  acceptsClears?: boolean;
}

export interface RegisterPushResponsePayload {
  registered: boolean;
}

export function parseRegisterPushRequestPayload(payload: JsonValue): RegisterPushRequestPayload {
  if (!isRecord(payload)) throw new Error('register-push payload must be an object');
  if (payload.action !== 'register' && payload.action !== 'unregister') {
    throw new Error('register-push payload has an invalid "action"');
  }
  const request: RegisterPushRequestPayload = { action: payload.action };
  if (payload.expoPushToken !== undefined) {
    if (typeof payload.expoPushToken !== 'string') throw new Error('register-push payload has a non-string "expoPushToken"');
    request.expoPushToken = payload.expoPushToken;
  }
  if (payload.pushKeyBase64 !== undefined) {
    if (typeof payload.pushKeyBase64 !== 'string') throw new Error('register-push payload has a non-string "pushKeyBase64"');
    let decodedKey: Uint8Array;
    try {
      decodedKey = base64UrlDecode(payload.pushKeyBase64);
    } catch {
      throw new Error('register-push payload has a malformed "pushKeyBase64"');
    }
    if (decodedKey.length !== PUSH_KEY_LENGTH) {
      throw new Error(`register-push payload "pushKeyBase64" must decode to ${PUSH_KEY_LENGTH} bytes`);
    }
    request.pushKeyBase64 = payload.pushKeyBase64;
  }
  if (payload.platform !== undefined) {
    if (payload.platform !== 'android' && payload.platform !== 'ios') {
      throw new Error('register-push payload has an invalid "platform"');
    }
    request.platform = payload.platform;
  }
  if (payload.categories !== undefined) {
    if (!Array.isArray(payload.categories) || !payload.categories.every((entry) => typeof entry === 'string')) {
      throw new Error('register-push payload has a malformed "categories"');
    }
    // An unrecognized category (e.g. from a newer device) is dropped, not
    // rejected: registration must not fail outright over a category this
    // desktop does not yet know.
    request.categories = payload.categories.filter(isPushCategory);
  }
  if (payload.acceptsClears !== undefined) {
    if (typeof payload.acceptsClears !== 'boolean') throw new Error('register-push payload has a non-boolean "acceptsClears"');
    request.acceptsClears = payload.acceptsClears;
  }
  if (request.action === 'register') {
    if (request.expoPushToken === undefined) throw new Error('register-push register payload missing "expoPushToken"');
    if (request.pushKeyBase64 === undefined) throw new Error('register-push register payload missing "pushKeyBase64"');
  }
  return request;
}

// === dispatch map + entry point ===

export interface CapabilityRequestPayloadMap {
  'read-stream': ReadStreamRequestPayload;
  'read-board': ReadBoardRequestPayload;
  'read-diff': ReadDiffRequestPayload;
  'send-user-message': SendUserMessageRequestPayload | SendPullRequestProblemsRequestPayload;
  'move-task': MoveTaskRequestPayload;
  'answer-permission-prompt': AnswerPermissionPromptRequestPayload;
  'interactive-terminal': InteractiveTerminalRequestPayload;
  'board-tool-read': BoardToolRequestPayload;
  'board-tool-write': BoardToolRequestPayload;
  'register-push': RegisterPushRequestPayload;
  'start-session': StartSessionRequestPayload;
  'pause-session': PauseSessionRequestPayload;
  'command-terminal': CommandTerminalRequestPayload;
  'upload-attachment': UploadAttachmentRequestPayload;
}

export interface CapabilityResponsePayloadMap {
  'read-stream': ReadStreamResponsePayload | TranscriptWindowResponsePayload;
  'read-board': ReadBoardResponsePayload;
  'read-diff': ReadDiffResponsePayload | PullRequestChecksResponsePayload;
  'send-user-message': SendUserMessageResponsePayload | SendPullRequestProblemsResponsePayload;
  'move-task': MoveTaskResponsePayload;
  'answer-permission-prompt': AnswerPermissionPromptResponsePayload;
  'interactive-terminal': InteractiveTerminalResponsePayload;
  'board-tool-read': BoardToolResponsePayload;
  'board-tool-write': BoardToolResponsePayload;
  'register-push': RegisterPushResponsePayload;
  'start-session': StartSessionResponsePayload;
  'pause-session': PauseSessionResponsePayload;
  'command-terminal': CommandTerminalResponsePayload;
  'upload-attachment': UploadAttachmentResponsePayload;
}

/**
 * Validates and narrows a decoded capability-request's generic JsonValue
 * payload into its verb-specific shape. This is the runtime trust boundary:
 * every field the phone supplies is checked before a handler reads it.
 */
export function parseCapabilityRequestPayload<Verb extends CapabilityVerb>(
  verb: Verb,
  payload: JsonValue,
): CapabilityRequestPayloadMap[Verb] {
  switch (verb) {
    case 'read-stream':
      return parseReadStreamRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'read-board':
      return parseReadBoardRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'read-diff':
      return parseReadDiffRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'send-user-message':
      return parseSendUserMessageRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'move-task':
      return parseMoveTaskRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'answer-permission-prompt':
      return parseAnswerPermissionPromptRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'interactive-terminal':
      return parseInteractiveTerminalRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'board-tool-read':
    case 'board-tool-write':
      return parseBoardToolRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'register-push':
      return parseRegisterPushRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'start-session':
      return parseStartSessionRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'pause-session':
      return parsePauseSessionRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'command-terminal':
      return parseCommandTerminalRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    case 'upload-attachment':
      return parseUploadAttachmentRequestPayload(payload) as CapabilityRequestPayloadMap[Verb];
    default: {
      const exhaustiveCheck: never = verb;
      throw new Error(`Unknown capability verb: ${String(exhaustiveCheck)}`);
    }
  }
}
