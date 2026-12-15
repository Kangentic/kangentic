import type Database from 'better-sqlite3';
import { getOpenProjectDb } from '../../db/database';
import { SessionTypedMessageRepository, typedMessageKey } from '../../db/repositories/session-typed-message-repository';
import { isCommandTerminalSession, isDesignAgentSession, type SessionOwnerFields } from '../../../shared/sessions/session-owner';
import type { UserMessageRead } from '../../../shared/automations/final-line-match';
import type { TurnUserMessages } from '../../agent/shared/agent-reply';

/**
 * The record of what Kangentic itself typed into a session, and the read of
 * the user's messages in a turn that leaves those out (#1078).
 *
 * The agent's transcript cannot tell Kangentic's text from a person's, so a
 * Text match on the user's message drops every transcript message whose text
 * Kangentic recorded typing. This must never fail open: a column message that
 * names the sign-off phrase (the Design contract does) would otherwise move the
 * card at the first turn end. So a session whose record could not be written
 * is marked, and its reads answer "unreadable" for the rest of the run.
 *
 * A Command Terminal has no `sessions` row to record under, so its record is
 * kept in memory. Only a running-work approval reads it
 * (`src/main/running-work-approval/`), and that question is asked again after a
 * restart anyway.
 *
 * A Design agent has no row either, runs no automations and approves nothing, so
 * nothing reads what was typed into it. It is marked unreadable and nothing is
 * written or logged.
 */

/** Where a session lives, as the recorder needs it. */
export interface TypedMessageSessionLookup {
  getSession(sessionId: string): ({ projectId: string; taskId: string } & SessionOwnerFields) | undefined;
}

/**
 * Sessions whose record is incomplete: a write failed, or a task session had
 * no database to write to. In memory, because the failure is this run's; a
 * restart starts each session's record afresh from the database it does have.
 */
const unreliableSessions = new Set<string>(); // hmr-safe: main process, no HMR

/** What Kangentic typed into each Command Terminal, by session (`typedMessageKey`). */
const commandTerminalTypedKeys = new Map<string, Set<string>>(); // hmr-safe: main process, no HMR

/** Told what Kangentic gives a task's session, and which typed text of it never went in. */
export interface KangenticTextObserver {
  /** A text is about to go in, typed or on the agent's command line. */
  given(projectId: string, sessionId: string, text: string): void;
  /** A typed text `given` was told of never went in (`recordKangenticTypedFailed`). */
  notDelivered(projectId: string, sessionId: string, text: string): void;
}

let textObserver: KangenticTextObserver | null = null; // hmr-safe: main process, no HMR

/**
 * Watch what Kangentic gives task sessions (#1448). Every text Kangentic gives a
 * task's session, not a Command Terminal's, passes `recordKangenticTypedInProject`,
 * so the design guide's delivery record learns here that a column's message
 * carried the guide (`design-guide-delivery.ts`). One observer, set once per run.
 */
export function onKangenticText(observer: KangenticTextObserver | null): void {
  textObserver = observer;
}

/**
 * A typed text `recordKangenticTyped` recorded never went in: its paste threw, or
 * its burst failed. The ledger keeps its own record, since text that may have gone
 * in must still read as Kangentic's. Only the observer hears of it. Never throws.
 */
export function recordKangenticTypedFailed(lookup: TypedMessageSessionLookup, sessionId: string, text: string): void {
  if (textObserver === null || typedMessageKey(text) === null) return;
  const session = lookup.getSession(sessionId);
  if (!session || isCommandTerminalSession(session) || !session.taskId) return;
  try {
    textObserver.notDelivered(session.projectId, sessionId, text);
  } catch {
    // report-ok: the one observer reports its own failures (registerDesignGuideDelivery, stage guide_take_back); a throw past it leaves one record the next compaction or edit replaces
  }
}

/**
 * Record one text Kangentic typed into a session. Called by `TerminalSubmit`
 * before the text is written, so a turn that ends fast still finds it. Never
 * throws: a failure marks the session unreliable instead.
 */
export function recordKangenticTyped(lookup: TypedMessageSessionLookup, sessionId: string, text: string): void {
  const key = typedMessageKey(text);
  if (key === null) return;
  const session = lookup.getSession(sessionId);
  // An unknown session leaves its text unaccounted for: fail closed.
  if (!session) {
    unreliableSessions.add(sessionId);
    return;
  }
  if (isCommandTerminalSession(session)) {
    const keys = commandTerminalTypedKeys.get(sessionId) ?? new Set<string>();
    commandTerminalTypedKeys.set(sessionId, keys.add(key));
    return;
  }
  // A session with no task runs no automations.
  if (!session.taskId) return;
  if (isDesignAgentSession(session)) {
    noteGivenText(session.projectId, sessionId, text);
    unreliableSessions.add(sessionId);
    return;
  }
  recordKangenticTypedInProject(session.projectId, sessionId, text);
}

/** Tell the observer of a text a session is about to get. */
function noteGivenText(projectId: string, sessionId: string, text: string): void {
  try {
    textObserver?.given(projectId, sessionId, text);
  } catch {
    // report-ok: the one observer reports its own failures (registerDesignGuideDelivery, stage guide_note); a throw past it costs one more copy of the guide, never the record
  }
}

/**
 * Record a text Kangentic gave a session some way other than typing it: the
 * prompt a spawn or a resume put on the agent's command line. A resumed
 * session starts idle, so its first turn has an anchor, and the prompt it was
 * resumed with is in that turn's transcript as a user message. Called once the
 * session's record row exists. Never throws.
 */
export function recordKangenticTypedInProject(projectId: string, sessionId: string, text: string): void {
  if (typedMessageKey(text) === null) return;
  noteGivenText(projectId, sessionId, text);
  try {
    const db = getOpenProjectDb(projectId);
    if (!db) {
      unreliableSessions.add(sessionId);
      console.warn(`[typed-message-ledger] no open database for session ${sessionId.slice(0, 8)}; its user messages will not be read`);
      return;
    }
    if (!new SessionTypedMessageRepository(db).record(sessionId, text)) {
      unreliableSessions.add(sessionId);
      console.warn(`[typed-message-ledger] session ${sessionId.slice(0, 8)} has no record row; its user messages will not be read`);
    }
  } catch (error) {
    unreliableSessions.add(sessionId);
    console.warn(`[typed-message-ledger] could not record typed text for session ${sessionId.slice(0, 8)}:`, error);
  }
}

/** Whether a message holds words that Kangentic did not type. */
function isOwnersMessage(message: string, typedKeys: ReadonlySet<string>): boolean {
  const key = typedMessageKey(message);
  return key !== null && !typedKeys.has(key);
}

/**
 * A check for whether a session's user message is the owner's own, or null when
 * what Kangentic typed into the session is not all recorded, so nothing in it
 * can be taken for theirs: a write that failed, or a task session with no
 * database or no row. Throws when the record cannot be read.
 */
export function ownersMessageCheck(
  session: SessionOwnerFields & { id: string },
  projectDb: Database.Database | null,
): ((message: string) => boolean) | null {
  if (unreliableSessions.has(session.id)) return null;
  const typedKeys = isCommandTerminalSession(session)
    ? commandTerminalTypedKeys.get(session.id) ?? new Set<string>()
    : projectDb && new SessionTypedMessageRepository(projectDb).keysForSessions([session.id]);
  return typedKeys && ((message) => isOwnersMessage(message, typedKeys));
}

/**
 * The messages a person sent among a turn's user messages, oldest first,
 * leaving out every text Kangentic recorded typing into the session and every
 * message with no words.
 *
 * `userMessages` is null when the transcript read failed or the agent has no
 * reader: unreadable. A session whose record is incomplete is unreadable too.
 * Fails closed on any error.
 *
 * `earlierRecordIds` are the records a read reaching back across a recovery
 * resume spans (`carried-owner-turn.ts`): what Kangentic typed under any of
 * them is left out too, and one whose row is gone or whose record is
 * incomplete makes the read unreadable.
 *
 * The owner's last stop (`interruptedAfter`) is placed again among the
 * messages that are kept, so it still sits after the ones it came after.
 */
export function personMessagesInTurn(
  projectDb: Database.Database | null,
  sessionId: string,
  userMessages: TurnUserMessages | null,
  earlierRecordIds: readonly string[] = [],
): UserMessageRead {
  if (userMessages === null || projectDb === null) return { readable: false };
  const recordIds = [...earlierRecordIds, sessionId];
  if (recordIds.some((recordId) => unreliableSessions.has(recordId))) return { readable: false };
  try {
    const repository = new SessionTypedMessageRepository(projectDb);
    const typedKeys = earlierRecordIds.length === 0 ? repository.keysForSession(sessionId) : repository.keysForSessions(recordIds);
    if (typedKeys === null) return { readable: false };
    const isOwners = (message: string): boolean => isOwnersMessage(message, typedKeys);
    const messages = userMessages.messages.filter(isOwners);
    const stopIndex = userMessages.interruptedAfter;
    if (stopIndex === undefined) return { readable: true, messages };
    return { readable: true, messages, interruptedAfter: userMessages.messages.slice(0, stopIndex).filter(isOwners).length };
  } catch (error) {
    console.warn(`[typed-message-ledger] could not read the typed record for session ${sessionId.slice(0, 8)}:`, error);
    return { readable: false };
  }
}

/**
 * Forget a removed session's unreliable mark, and a Command Terminal's record.
 * A removed session never ends another turn, so nothing reads either again;
 * dropping them keeps both to the sessions still running.
 */
export function forgetTypedMessageSession(sessionId: string): void {
  unreliableSessions.delete(sessionId);
  commandTerminalTypedKeys.delete(sessionId);
}

/** Test seam: forget which sessions were marked unreliable, and every Command Terminal's record. */
export function resetTypedMessageLedgerForTest(): void {
  unreliableSessions.clear();
  commandTerminalTypedKeys.clear();
  textObserver = null;
}
