import type { IpcContext } from '../ipc/ipc-context';
import type { InjectionReport } from '../transition-engine/terminal-submit-scheduler';
import type { CommandVerifier } from '../pty/terminal-submit';
import type { Session } from '../../shared/types';
import type { TurnEndedPayload } from '../pty/session-manager';
import { MOVE_MESSAGE_MAX_CHARS } from '../agent/commands/move-message-limit';
import { getProjectDb } from '../db/database';
import { createChokepointReporter } from '../analytics/handled-report';
import { withOneGuide } from '../artifacts/design-guide-block';
import { SentSessionMessageRepository, type HeldSessionMessage } from '../db/repositories/sent-session-message-repository';
import { interpolateTaskTemplate } from '../agent/shared';
import { promptTemplateVarsForTask } from '../board-prompts/prompt-template';
import { SessionRepository } from '../db/repositories/session-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import {
  deliverAgentMessageInBackground,
  isSlashCommand,
  pasteAgentMessageInBackground,
} from '../automations/turn-end/agent-message-delivery';
import { isExpiredRecapSession } from '../automations/turn-end/recap-turns';

/**
 * Held messages (GitHub #452): a message for a task whose agent is not running
 * is held against the TASK and goes to the next agent that starts or resumes
 * there, in its opening message, after the column's own message.
 *
 * Producers, all through `holdTaskMessage`: `kangentic_send_session_message`
 * to a task with no live agent, a Move to column message into a column that
 * runs none, the phone's chat (the mobile bridge's `send-user-message`) to a
 * task session that is not writable, a paused one above all, or whose agent has
 * not shown it started (as do a saved prompt, a Changes comment and a pull
 * request's problems, through `taskSendTarget`), a setup script that failed in
 * the background, a project's Stop script saying what it stopped
 * (`src/main/stop-script/parked-stop.ts`), an exit row's message on a move
 * that restarts the agent, held once its session is suspended so the resume
 * carries it (`src/main/ipc/helpers/exit-message-carry.ts`), and the note
 * about another agent's edit to the task's description or attachments, for an
 * agent that is not running (`task-edit-note-delivery.ts`).
 *
 * Storage: the sent-messages log (`session_messages_sent`). The `held` row is
 * the hold itself, keyed on the task with no session yet, and its status moves
 * on once: `delivered_from_hold`, `cleared`, or `failed`. Every one of those
 * writes is a compare-and-swap on `status = 'held'`.
 *
 * Delivery: `spawnAgent` and `resumeTaskSession` claim the held messages as
 * they start an agent and fold them into its opening message
 * (`composeOpeningMessage`). Every other start (startup recovery, the legacy
 * Start agent row, a queued session's promotion) and a message held while a
 * start was already under way go out through `flushHeldIfLive`, pasted once
 * the agent's first turn settles. A recovery that replays a queued resume's
 * owed column message settles the held rows that message already carries
 * (`rideHeldCarriedByReplay`), so they are not pasted after it. The resume a
 * task's opening makes claims none and waits for the agent to end a turn
 * (`deferHeldUntilTurnEnd`), so opening a task never spends a turn on them,
 * unless a person sends a message to it meanwhile (`sentToSession`). A turn
 * end held by background shells counts. The agent's Stop landed and it sits at
 * its prompt. A drain can be hours and many turns away.
 *
 * Clearing: a move to Done or To Do (`clearHeldMessages`, in the move's commit
 * block), and a delete, Backlog demote or move to another project, which take
 * the task's log rows with the task (`TaskRepository.delete`).
 */

/**
 * Who hears that a paste of held messages went into an agent's input (its Enter
 * went in), with the held rows it carried. The Artifacts view's answer tracker
 * reads it: notes held for an agent still starting reach the agent here, not when
 * they were sent (#1482).
 */
type HeldPasteEnteredListener = (sessionId: string, rowIds: readonly string[]) => void;
const heldPasteEnteredListeners = new Set<HeldPasteEnteredListener>();

export function onHeldPasteEntered(listener: HeldPasteEnteredListener): () => void {
  heldPasteEnteredListeners.add(listener);
  return () => heldPasteEnteredListeners.delete(listener);
}

function heldPasteEntered(sessionId: string, rowIds: readonly string[]): void {
  for (const listener of heldPasteEnteredListeners) {
    try {
      listener(sessionId, rowIds);
    } catch (error) {
      // A listener's failure must not fail the paste, whose Enter already went in.
      heldMessagesReporter.report(error, { tags: { stage: 'held_paste_entered_listener' } });
    }
  }
}

/** What a hold answers its producer. */
export type HoldOutcome =
  | { status: 'held'; displayId: number; rowId: string }
  | { status: 'refused'; error: string };

export interface HoldTaskMessageInput {
  projectId: string;
  taskId: string;
  /**
   * The message, delivered as written with nothing prepended, as a sent message
   * is. Riding a resume command line under PowerShell or cmd.exe, its `"`
   * become `'`, as in every prompt the command builders quote there.
   */
  message: string;
  /** Who sent it. All null for a human with no Kangentic session of their own. */
  callerSessionId?: string | null;
  callerTaskId?: string | null;
  callerProjectId?: string | null;
  /**
   * The producer's own last check, run once the task can hold the message and
   * just before the row is written, so a refusal above never spends what it
   * takes (a rate-limit slot). A string refuses the hold with that error.
   */
  admit?: () => string | null;
  /**
   * The message is a saved prompt, whose task template variables resolve when
   * an agent gets it rather than now (#1403). Only `send-board-prompt.ts` sets
   * it, so a person's own `{{` text always arrives as written.
   */
  template?: boolean;
  /**
   * The session a person sent this to, when it is queued or its agent has not
   * shown it started. That session gets the message once it can take it, even
   * one that holds its task's messages back (`deferHeldUntilTurnEnd`, an
   * expired conversation's recap), and older held messages go with it: the
   * person asked for a turn now. Never set for a message nobody is waiting on.
   */
  sentToSession?: string;
}

/**
 * Hold a message for the task's next agent: the MCP tool's and a Move to
 * column message's path when no agent runs on the task.
 *
 * Refused for a missing task, for a task in Done (archived included), and for
 * a message longer than a Move to column message may be: the move into Done
 * clears what is held, and the move out of it is a recovery move that sends no
 * messages, so anything held there would arrive stale or never. Every write
 * here is synchronous, so it takes no task lock.
 */
export function holdTaskMessage(context: IpcContext, input: HoldTaskMessageInput): HoldOutcome {
  const db = getProjectDb(input.projectId);
  const task = new TaskRepository(db).getById(input.taskId);
  if (!task) {
    return { status: 'refused', error: `No task found for "${input.taskId}".` };
  }
  const lane = new SwimlaneRepository(db).getById(task.swimlane_id);
  if (task.archived_at !== null || lane?.role === 'done') {
    return {
      status: 'refused',
      error: `Task #${task.display_id} is in Done, where no agent runs, so nothing is held for it. Move it out of Done first.`,
    };
  }
  // A held message is stored and replayed into an opening message, so it gets
  // the cap a Move to column message has.
  if (input.message.length > MOVE_MESSAGE_MAX_CHARS) {
    return {
      status: 'refused',
      error: `The message is ${input.message.length} characters; a held message can be at most ${MOVE_MESSAGE_MAX_CHARS}.`,
    };
  }
  const admitRefusal = input.admit?.() ?? null;
  if (admitRefusal !== null) return { status: 'refused', error: admitRefusal };
  const row = new SentSessionMessageRepository(db).insertHeld({
    taskId: task.id,
    message: input.message,
    template: input.template === true,
    caller_session_id: input.callerSessionId ?? null,
    caller_task_id: input.callerTaskId ?? null,
    caller_project_id: input.callerProjectId ?? null,
  });
  console.log(`[held-messages] Held a message for task ${task.id.slice(0, 8)} (#${task.display_id})`);
  handOverHeldMessages(context, { projectId: input.projectId, taskId: task.id, sentToSession: input.sentToSession });
  return { status: 'held', displayId: task.display_id, rowId: row.id };
}

/**
 * Hand a task's held messages to its agent when one is live: an agent that went
 * live while a hold was being decided would never start again to collect it.
 * `sentToSession` is the hold's own (`HoldTaskMessageInput`). A sender that
 * finds the same message already held calls this instead of holding a second copy.
 */
export function handOverHeldMessages(context: IpcContext, input: Pick<HoldTaskMessageInput, 'projectId' | 'taskId' | 'sentToSession'>): void {
  if (input.sentToSession !== undefined) wokenByPerson.add(input.sentToSession);
  flushHeldIfLive(context, input.projectId, input.taskId);
}

/**
 * Several held messages as ONE message: oldest first, numbered, a blank line
 * between. A single one goes as written, with no number. No heading and no
 * sender line: a message goes in verbatim, because an attribution prefix made
 * the receiving agent read it as an injection and refuse it. Notes from the
 * Artifacts view share one copy of the design guide each was held with.
 */
export function formatHeldMessages(messages: readonly string[]): string {
  if (messages.length === 1) return messages[0];
  return withOneGuide(messages).map((message, index) => `${index + 1}. ${message}`).join('\n\n');
}

export interface OpeningMessage {
  /** What the agent is opened with, or undefined when there is nothing to send. */
  prompt: string | undefined;
  /**
   * True when the held messages could not join the opening message and go out
   * on their own after its turn: the lead is a slash command, and text after
   * one becomes the command's arguments in some CLIs.
   */
  heldAfterTurn: boolean;
}

/**
 * The opening message of an agent that starts or resumes: the lead (the
 * column's message, the task's own command, or a plan continuation, already
 * interpolated), then the held messages after a blank line. With no lead the
 * held messages are the whole opening message. Held text is never
 * interpolated here: what was sent arrives as written, except a held saved
 * prompt, whose variables `claimHeldMessages` already resolved.
 */
export function composeOpeningMessage(lead: string | undefined, heldText: string | undefined): OpeningMessage {
  const hasLead = lead !== undefined && lead.trim() !== '';
  if (heldText === undefined || heldText === '') return { prompt: hasLead ? lead : undefined, heldAfterTurn: false };
  if (!hasLead) return { prompt: heldText, heldAfterTurn: false };
  if (isSlashCommand(lead)) return { prompt: lead, heldAfterTurn: true };
  return { prompt: `${lead}\n\n${heldText}`, heldAfterTurn: false };
}

/**
 * A task's held messages, reserved for one delivery. Settles exactly once:
 * `commit` when the agent got them, `fail` when their delivery began and did
 * not finish, `release` when nothing of them reached the agent (they go back to
 * held, for the next start). Whoever claims must settle, in a `finally` for
 * any path that hands the claim to nothing.
 */
export interface HeldClaim {
  readonly projectId: string;
  readonly taskId: string;
  readonly ids: readonly string[];
  /** The held messages as one message (`formatHeldMessages`). */
  readonly text: string;
  commit(sessionId: string): void;
  fail(reason: string): void;
  /** `flush`: hand them to the task's agent now if one is live (a newer start may have missed them). */
  release(options?: { flush?: boolean }): void;
  isSettled(): boolean;
}

/**
 * Row ids each task has claimed for a delivery in flight. In memory only: a
 * restart forgets a claim, and its rows, still `held`, go to the next start
 * rather than being lost.
 */
const claimedRowIds = new Map<string, Set<string>>();

/** Command-line rides waiting for their session to run, by session id. */
const pendingRides = new Map<string, HeldClaim>();

/** Rides on a running session whose agent has not shown it started, by session id. */
const launchRides = new Map<string, HeldClaim>();

/** Sessions holding their task's messages until the agent ends a turn. */
const deferredToTurnEnd = new Set<string>();

/** Sessions a person sent a message to before their agent started, so what is held goes to them (`sentToSession`). */
const wokenByPerson = new Set<string>();

/**
 * Whether a held message is on its way to this session's agent: claimed for a delivery in flight, riding its
 * launch, or waiting for its turn to end. Something that stops the agent on its own (`program-update.ts`)
 * waits while this is true, or the message lands in an agent that is exiting.
 */
export function hasHeldDeliveryPending(sessionId: string, taskId: string | null): boolean {
  if (pendingRides.has(sessionId) || launchRides.has(sessionId) || deferredToTurnEnd.has(sessionId)) return true;
  return taskId !== null && (claimedRowIds.get(taskId)?.size ?? 0) > 0;
}

/**
 * Whether a delivery already took this held row and has not settled it: an opening message or a
 * paste is carrying it. The row still reads `held` until then.
 */
export function isHeldRowClaimed(taskId: string, rowId: string): boolean {
  return claimedRowIds.get(taskId)?.has(rowId) ?? false;
}

/** How long the flush waits after a session first runs, for a recap mark to land. */
const HELD_FLUSH_SETTLE_MS = 1_000;

/** A held message that could not be read (never delivered) or recorded (left reserved for this run). */
const heldMessagesReporter = createChokepointReporter('held_messages');

/**
 * The held rows' text as the agent gets it. A saved prompt's task variables
 * resolve now, against the task as it is when its agent starts; every other
 * row is sent as written.
 */
function heldTexts(context: IpcContext, projectId: string, taskId: string, rows: readonly HeldSessionMessage[]): string[] {
  if (!rows.some((row) => row.template)) return rows.map((row) => row.message);
  try {
    const task = new TaskRepository(getProjectDb(projectId)).getById(taskId);
    if (!task) return rows.map((row) => row.message);
    const vars = promptTemplateVarsForTask(context, projectId, task);
    return rows.map((row) => (row.template ? interpolateTaskTemplate(row.message, vars) : row.message));
  } catch (error) {
    // The prompt still goes out, its variables as written, rather than holding up the start.
    console.error(`[held-messages] Could not resolve a held prompt's variables for task ${taskId.slice(0, 8)}:`, error);
    heldMessagesReporter.report(error, { tags: { stage: 'template' } });
    return rows.map((row) => row.message);
  }
}

/**
 * Claim the task's held messages that no other delivery holds. Null when there
 * are none. The claim reads the database once; the rows stay `held` until it
 * settles.
 */
export function claimHeldMessages(context: IpcContext, projectId: string, taskId: string): HeldClaim | null {
  let rows;
  try {
    rows = new SentSessionMessageRepository(getProjectDb(projectId)).listHeldForTask(taskId);
  } catch (error) {
    console.error(`[held-messages] Could not read the held messages of task ${taskId.slice(0, 8)}:`, error);
    // The messages are silently not delivered, so this one reports.
    heldMessagesReporter.report(error, { tags: { stage: 'read' } });
    return null;
  }
  const inFlight = claimedRowIds.get(taskId) ?? new Set<string>();
  const claimable = rows.filter((row) => !inFlight.has(row.id));
  if (claimable.length === 0) return null;
  const ids = claimable.map((row) => row.id);
  for (const id of ids) inFlight.add(id);
  claimedRowIds.set(taskId, inFlight);

  let settled = false;
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    return true;
  };
  const unreserve = (): void => {
    const current = claimedRowIds.get(taskId);
    if (!current) return;
    for (const id of ids) current.delete(id);
    if (current.size === 0) claimedRowIds.delete(taskId);
  };
  // A write that fails leaves its rows `held`. They stay reserved, so this
  // process does not deliver them a second time; a restart forgets that.
  const writeThenUnreserve = (label: string, apply: (repository: SentSessionMessageRepository) => number): void => {
    try {
      const changed = apply(new SentSessionMessageRepository(getProjectDb(projectId)));
      console.log(`[held-messages] ${label}: ${changed} of ${ids.length} for task ${taskId.slice(0, 8)}`);
    } catch (error) {
      console.error(`[held-messages] Could not record ${label} for task ${taskId.slice(0, 8)}:`, error);
      heldMessagesReporter.report(error, { tags: { stage: 'write' } });
      return;
    }
    unreserve();
  };

  return {
    projectId,
    taskId,
    ids,
    text: formatHeldMessages(heldTexts(context, projectId, taskId, claimable)),
    commit(sessionId: string): void {
      if (!settle()) return;
      writeThenUnreserve('Delivered held messages', (repository) => repository.markDeliveredFromHold(ids, sessionId));
    },
    fail(reason: string): void {
      if (!settle()) return;
      writeThenUnreserve('Held messages failed', (repository) => repository.markHeldFailed(ids, reason));
    },
    release(options?: { flush?: boolean }): void {
      if (!settle()) return;
      unreserve();
      if (options?.flush) flushHeldIfLive(context, projectId, taskId);
    },
    isSettled: () => settled,
  };
}

/**
 * Settle a claim from the report of the delivery that carried it. Confirmed
 * or unconfirmed (typed, and not proven) commits. A delivery that ended before
 * writing anything (`textReachedAgent: false`: superseded, the session gone,
 * the agent never ready) puts the messages back on hold, so pausing a task in
 * its first turn does not lose them. Anything else began typing and failed.
 */
export function settleClaimFromReport(claim: HeldClaim, report: InjectionReport, options: { flushOnRelease: boolean }): void {
  if (report.outcome === 'confirmed' || report.outcome === 'unconfirmed') {
    claim.commit(report.sessionId);
  } else if (report.textReachedAgent === false) {
    claim.release({ flush: options.flushOnRelease });
  } else {
    claim.fail(report.reason ?? 'The delivery did not finish.');
  }
}

/**
 * The claim rode a session's command line: it commits when that session first
 * runs, not when the spawn returns. A queued session (the concurrency cap) has
 * its command built now and run later, and a move before its promotion means
 * it never runs. A session already running commits once its agent shows it
 * started (`commitOnceAgentStarts`); one already gone releases.
 */
export function commitWhenSessionRuns(context: IpcContext, claim: HeldClaim, sessionId: string): void {
  const session = context.sessionManager.getSession(sessionId);
  if (session?.status === 'running') {
    commitOnceAgentStarts(context, claim, sessionId);
  } else if (session?.status === 'queued') {
    // One ride per queued session. An earlier one would otherwise be dropped
    // unsettled, its rows reserved until a restart.
    pendingRides.get(sessionId)?.release({ flush: false });
    pendingRides.set(sessionId, claim);
  } else {
    claim.release({ flush: true });
  }
}

/**
 * A running PTY is only a shell. For an adapter that reports its start, the
 * messages count as delivered once its agent shows it started, since a launch
 * that never ran took nothing in. An adapter with no start signal cannot say, so
 * they commit now.
 */
function commitOnceAgentStarts(context: IpcContext, claim: HeldClaim, sessionId: string): void {
  if (!context.sessionManager.agentStartPending(sessionId)) {
    claim.commit(sessionId);
    return;
  }
  launchRides.get(sessionId)?.release({ flush: false });
  launchRides.set(sessionId, claim);
}

/**
 * A session ended with messages riding its launch. Evidence that came with no
 * event of its own still commits. A fresh launch marked failed replays its record's
 * prompt, which holds them, so holding them too would send them twice. Anything
 * else put nothing to the agent: a failed resume replays no prompt, and a launch
 * a person stopped left a conversation that does not hold them. A resume that found
 * no conversation is marked too, but only after its pause (`markResumeMiss`), so its
 * ride has settled here unmarked and gone back on hold. What it replays is the fresh
 * launch's prompt, not its own.
 */
function settleLaunchRide(context: IpcContext, sessionId: string): void {
  const ride = launchRides.get(sessionId);
  if (!ride) return;
  launchRides.delete(sessionId);
  if (!context.sessionManager.agentStartPending(sessionId) || failedLaunchReplaysItsPrompt(ride)) {
    ride.commit(sessionId);
  } else {
    ride.release({ flush: true });
  }
}

function failedLaunchReplaysItsPrompt(ride: HeldClaim): boolean {
  try {
    const latest = new SessionRepository(getProjectDb(ride.projectId)).getLatestForTask(ride.taskId);
    return Boolean(latest?.launch_failed_at);
  } catch (error) {
    console.error(`[held-messages] Could not read the launch of task ${ride.taskId.slice(0, 8)}:`, error);
    return false;
  }
}

/**
 * Startup recovery resumed a queued resume on the column message it still owed
 * (`owedQueuedPromptOf`), word for word as its queued command carried it. Held
 * messages that rode that command are in it too, but their rows are still
 * `held`: the ride lived in memory and a quit forgot it. Claimed here, the ones
 * the prompt holds ride the new session as they rode the old one and commit
 * when it runs, so the first-running flush does not paste them a second time.
 * A message held since makes the texts differ, and then they all stay held and
 * go out on their own, as `resumeTaskSession` does for an owed prompt.
 *
 * Called inside the task lock right after the spawn, before the flush's beat.
 */
export function rideHeldCarriedByReplay(
  context: IpcContext,
  replay: { projectId: string; taskId: string; sessionId: string; prompt: string },
): void {
  const claim = claimHeldMessages(context, replay.projectId, replay.taskId);
  if (!claim) return;
  if (replay.prompt.includes(claim.text)) {
    console.log(`[held-messages] ${claim.ids.length} held message(s) of task ${replay.taskId.slice(0, 8)} ride its owed column message`);
    commitWhenSessionRuns(context, claim, replay.sessionId);
    return;
  }
  claim.release({ flush: false });
}

/**
 * A column's message typed after the spawn, for a launch that never showed its
 * agent ran. It goes to the next agent as a held message, or a retry that
 * succeeds would start with the column's message missing. A task moved on since
 * keeps nothing: the message was for a column it left.
 */
export function holdUndeliveredOpening(
  context: IpcContext,
  input: { projectId: string | null | undefined; taskId: string; message: string; report: InjectionReport; taskStayed: boolean },
): void {
  const projectId = input.projectId ?? context.currentProjectId;
  if (!projectId || !input.taskStayed || input.report.textReachedAgent !== false) return;
  if (!context.sessionManager.agentStartPending(input.report.sessionId)) return;
  const outcome = holdTaskMessage(context, { projectId, taskId: input.taskId, message: input.message });
  if (outcome.status === 'refused') console.warn(`[held-messages] A failed launch's opening was not held: ${outcome.error}`);
}

/**
 * Paste the held messages as their own message once the agent's current turn
 * ends: after a slash command, whose arguments they would otherwise become.
 * The paste waits until the scheduler holds nothing for the task, so it lands
 * after the command's own keystrokes, not among them.
 */
export function pasteHeldAfterTurn(context: IpcContext, claim: HeldClaim, sessionId: string): void {
  pasteAgentMessageInBackground(context, {
    taskId: claim.taskId,
    sessionId,
    message: claim.text,
    onOutcome: (report) => settleClaimFromReport(claim, report, { flushOnRelease: true }),
    onEntered: () => heldPasteEntered(sessionId, claim.ids),
    source: 'held-message',
  });
}

/**
 * After a start that was given an opening message, send what did not ride its
 * command line and settle the held claim that was part of it.
 *
 * - `unsentPrompt` (the engine's `SpawnOutcome.unsentPrompt`) is typed in once
 *   the agent is ready, as one delivery. When the held messages were in the
 *   prompt, they are in it, and they settle from its report.
 * - Otherwise held messages that were in the prompt rode the command line, and
 *   commit once the session runs.
 * - Held messages that waited out a slash command are pasted after its turn.
 */
export function deliverOpeningRemainder(
  context: IpcContext,
  input: {
    taskId: string;
    sessionId: string;
    unsentPrompt: string | null;
    held: HeldClaim | null;
    /** Held messages were part of the prompt the spawn was given. */
    heldInPrompt: boolean;
    /** Held messages wait for the lead's turn (`OpeningMessage.heldAfterTurn`). */
    heldAfterTurn: boolean;
    verifier: CommandVerifier | null;
    /** Where else a typed delivery's report goes (the column message's outcome record). */
    onReport?: (report: InjectionReport) => void;
  },
): void {
  const { held } = input;
  if (input.unsentPrompt !== null && input.unsentPrompt.trim() !== '') {
    const carried = held !== null && input.heldInPrompt ? held : null;
    deliverAgentMessageInBackground(context, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      message: input.unsentPrompt,
      mode: 'immediate',
      verifier: input.verifier,
      freshlySpawned: true,
      onOutcome: (report) => {
        input.onReport?.(report);
        if (carried) settleClaimFromReport(carried, report, { flushOnRelease: true });
      },
    });
  } else if (held !== null && input.heldInPrompt) {
    commitWhenSessionRuns(context, held, input.sessionId);
  }
  if (held !== null && input.heldAfterTurn) pasteHeldAfterTurn(context, held, input.sessionId);
  // A claim none of the above took goes back on hold rather than staying
  // reserved with nothing to settle it.
  if (held !== null && !input.heldInPrompt && !input.heldAfterTurn) held.release({ flush: true });
}

/**
 * Clear every message held for a task: its move to Done or To Do (a reset), or
 * its unarchive into To Do. In-flight claims are dropped with them; a delivery
 * that settles later finds its rows `cleared` and leaves them so.
 */
export function clearHeldMessages(projectId: string, taskId: string): void {
  claimedRowIds.delete(taskId);
  try {
    const cleared = new SentSessionMessageRepository(getProjectDb(projectId)).markClearedForTask(taskId);
    if (cleared > 0) console.log(`[held-messages] Cleared ${cleared} held message(s) for task ${taskId.slice(0, 8)}`);
  } catch (error) {
    console.error(`[held-messages] Could not clear the held messages of task ${taskId.slice(0, 8)}:`, error);
  }
}

/**
 * Hand a task's unclaimed held messages to its agent when one is live, as one
 * message pasted once the agent's turn has settled and the scheduler holds
 * nothing for the task, so it never lands inside the opening message's own
 * keystrokes (a second keystroke burst for a fresh session would cancel the
 * first). Does nothing for a session that opened on an expired conversation's
 * recap: the messages wait for the next start, as the column's do. Nor for one
 * a task's opening resumed, until its agent ends a turn (`deferHeldUntilTurnEnd`).
 * Neither applies once a person sent a message to the session (`sentToSession`).
 *
 * `acceptHeld` lets the paste land on a turn held only by the background work
 * its agent left (`SessionManager.isTurnHeldByBackgroundWork`). Only the release
 * at a held turn end passes it; every other flush waits for idle.
 *
 * A release from this delivery never flushes again, so a paste that keeps
 * failing cannot loop. It never throws: its callers are a hold that already
 * wrote its row and the `finally` blocks of the starts, where a throw would
 * replace the start's own error. What it cannot hand over stays held.
 */
export function flushHeldIfLive(
  context: IpcContext,
  projectId: string,
  taskId: string,
  options: { acceptHeld?: boolean } = {},
): void {
  let taken: HeldClaim | null = null;
  try {
    const session = context.sessionManager.findLiveSessionByTaskId(taskId);
    if (!session || session.transient || !context.sessionManager.isWritable(session.id)) return;
    const holdsMessagesBack = isExpiredRecapSession(session.id) || deferredToTurnEnd.has(session.id);
    if (holdsMessagesBack && !wokenByPerson.has(session.id)) return;
    const claim = claimHeldMessages(context, projectId, taskId);
    if (!claim) return;
    // Spent on this hand-over: a message held later, that nobody sent here, waits as before.
    wokenByPerson.delete(session.id);
    taken = claim;
    console.log(`[held-messages] Handing ${claim.ids.length} held message(s) to the live agent of task ${taskId.slice(0, 8)}`);
    pasteAgentMessageInBackground(context, {
      taskId,
      sessionId: session.id,
      message: claim.text,
      onOutcome: (report) => settleClaimFromReport(claim, report, { flushOnRelease: false }),
      onEntered: () => heldPasteEntered(session.id, claim.ids),
      acceptHeld: options.acceptHeld,
      source: 'held-message',
    });
  } catch (error) {
    // A claim the paste never took goes back on hold (a no-op if it settled).
    taken?.release({ flush: false });
    console.error(`[held-messages] Flush failed for task ${taskId.slice(0, 8)}:`, error);
  }
}

/**
 * Keep held messages off this session until its agent ends a turn. Opening a
 * task resumes its agent with nothing to do, and `flushHeldIfLive` would spend a
 * paid turn on messages the user never asked to send now. The mark clears at the
 * agent's next turn end, `'turn-ended'` or a turn end held by background shells
 * (`'turn-ended-held'`), and the messages go then. If no turn comes they stay
 * held for the next start. In memory only: a restart loses the mark and
 * nothing else, since the session is gone with it.
 */
export function deferHeldUntilTurnEnd(sessionId: string): void {
  deferredToTurnEnd.add(sessionId);
}

/**
 * Deliver held messages to agents that start outside `spawnAgent` and
 * `resumeTaskSession`, and commit the command-line rides of queued sessions.
 * Keyed on a task session's first `running` status, which a direct spawn, a
 * queued session's promotion and startup recovery all emit. The flush waits a
 * beat so a recap mark, set just after the spawn returns, has landed.
 *
 * A ride on a queued session goes back on hold when the session leaves the
 * queue without running: removed, exited, or suspended (a pause while queued
 * emits neither `exit` nor `session-removed`, only its status). A ride on a
 * running session waits for the agent's start the same way (`settleLaunchRide`).
 *
 * Returns the unsubscribe, which puts back every ride still waiting.
 */
export function registerHeldMessageFlush(context: IpcContext): () => void {
  const seenRunning = new Set<string>();
  const releaseRide = (sessionId: string, flush: boolean): void => {
    const ride = pendingRides.get(sessionId);
    if (!ride) return;
    pendingRides.delete(sessionId);
    // The command that carried them never ran.
    ride.release({ flush });
  };
  const onSessionChanged = (sessionId: string, session: Session): void => {
    if (session.status !== 'running') {
      if (session.status !== 'queued') {
        deferredToTurnEnd.delete(sessionId);
        wokenByPerson.delete(sessionId);
        releaseRide(sessionId, true);
        settleLaunchRide(context, sessionId);
      }
      return;
    }
    if (seenRunning.has(sessionId)) return;
    seenRunning.add(sessionId);
    const ride = pendingRides.get(sessionId);
    if (ride) {
      pendingRides.delete(sessionId);
      commitOnceAgentStarts(context, ride, sessionId);
    }
    if (session.transient || !session.taskId || !session.projectId) return;
    const { taskId, projectId } = session;
    setTimeout(() => flushHeldIfLive(context, projectId, taskId), HELD_FLUSH_SETTLE_MS);
  };
  const onSessionGone = (sessionId: string): void => {
    seenRunning.delete(sessionId);
    deferredToTurnEnd.delete(sessionId);
    wokenByPerson.delete(sessionId);
    releaseRide(sessionId, true);
    settleLaunchRide(context, sessionId);
  };
  const onAgentRan = (sessionId: string): void => {
    const ride = launchRides.get(sessionId);
    if (!ride) return;
    launchRides.delete(sessionId);
    ride.commit(sessionId);
  };
  // The agent's own Stop, never an activity edge. A resumed agent can read as
  // active with no turn: Claude reloads its context with no hook, which the
  // status heartbeat takes for generation, and a watchdog then idles it. An agent
  // that reports no Stop keeps the messages held for its next start.
  const onTurnEnded = ({ sessionId, taskId, projectId }: TurnEndedPayload): void => {
    if (deferredToTurnEnd.delete(sessionId)) flushHeldIfLive(context, projectId, taskId);
  };
  // A Stop with background shells still running: the turn is over and the agent
  // sits at its prompt and takes input (`SessionManager.isTurnHeldByBackgroundWork`).
  // Waiting for the drain held a week-old note through a whole session and
  // pasted it into the user's reply slot. The paste accepts the held turn, and
  // only while it is still the turn that ended. The drain's own turn end then
  // finds no mark.
  const onTurnEndedHeld = ({ sessionId, taskId, projectId }: TurnEndedPayload): void => {
    if (deferredToTurnEnd.delete(sessionId)) flushHeldIfLive(context, projectId, taskId, { acceptHeld: true });
  };
  context.sessionManager.on('agent-ran', onAgentRan);
  context.sessionManager.on('turn-ended', onTurnEnded);
  context.sessionManager.on('turn-ended-held', onTurnEndedHeld);
  context.sessionManager.on('session-changed', onSessionChanged);
  context.sessionManager.on('session-removed', onSessionGone);
  context.sessionManager.on('exit', onSessionGone);
  return () => {
    context.sessionManager.off('agent-ran', onAgentRan);
    context.sessionManager.off('turn-ended', onTurnEnded);
    context.sessionManager.off('turn-ended-held', onTurnEndedHeld);
    context.sessionManager.off('session-changed', onSessionChanged);
    context.sessionManager.off('session-removed', onSessionGone);
    context.sessionManager.off('exit', onSessionGone);
    for (const sessionId of [...pendingRides.keys()]) releaseRide(sessionId, false);
    for (const [sessionId, ride] of [...launchRides]) {
      launchRides.delete(sessionId);
      ride.release({ flush: false });
    }
  };
}

/** Test-only: forget every claim and pending ride. */
export function resetHeldMessagesForTests(): void {
  claimedRowIds.clear();
  pendingRides.clear();
  launchRides.clear();
  deferredToTurnEnd.clear();
  wokenByPerson.clear();
}
