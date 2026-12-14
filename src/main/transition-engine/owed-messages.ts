import type { AutoCommandMode, SessionRecord } from '../../shared/types';

/**
 * A column message a start typed at an agent that was still queued, so it has
 * not been sent (`SessionRecord.owed_messages`). A slash command cannot follow
 * the task's prompt on the command line, so it is typed once the agent is up,
 * and until then nothing but this holds it.
 *
 * `owedQueuedPromptOf` is the other half: a message that rides the queued
 * command is the record's own `prompt`.
 */
export interface OwedMessage {
  message: string;
  mode: AutoCommandMode;
  /** The run log row that sent it, so a replay that fails can revise that row. */
  runId?: string;
}

/** What `SessionRecord.owed_messages` holds, as JSON. */
interface StoredOwedMessages {
  swimlaneId: string;
  messages: OwedMessage[];
}

function isOwedMessage(value: unknown): value is OwedMessage {
  if (typeof value !== 'object' || value === null) return false;
  const { message, mode, runId } = value as Record<string, unknown>;
  return typeof message === 'string' && message.trim() !== ''
    && (mode === 'immediate' || mode === 'deferred')
    && (runId === undefined || typeof runId === 'string');
}

function parseOwedMessages(raw: string | null | undefined): StoredOwedMessages | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // report-ok: a column only the session repository writes; a value that does not parse owes nothing.
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { swimlaneId, messages } = parsed as Record<string, unknown>;
  if (typeof swimlaneId !== 'string' || !Array.isArray(messages)) return null;
  return { swimlaneId, messages: messages.filter(isOwedMessage) };
}

/**
 * The messages a record still owes its agent, in the order they were sent,
 * while the task is still in the column that sent them. None for a task that
 * moved on: the messages were for the column it left.
 */
export function owedMessagesOf(
  record: Partial<Pick<SessionRecord, 'owed_messages'>> | null | undefined,
  task: { swimlane_id: string },
): OwedMessage[] {
  const stored = parseOwedMessages(record?.owed_messages);
  return stored !== null && stored.swimlaneId === task.swimlane_id ? stored.messages : [];
}

/** The stored form of `messages`, owed in column `swimlaneId`. */
export function serializeOwedMessages(swimlaneId: string, messages: ReadonlyArray<OwedMessage>): string {
  const stored: StoredOwedMessages = { swimlaneId, messages: [...messages] };
  return JSON.stringify(stored);
}
