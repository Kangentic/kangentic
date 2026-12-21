import type { TranscriptEntry } from '../../../shared/types';

/**
 * The agent's reply at the end of its last turn: what `{{agentReply}}` resolves
 * to. The same final answer `kangentic_get_transcript` returns for
 * `view: "result"` (`filterTranscriptView`), with two differences that make it
 * safe to hand to another agent:
 *
 * - **It never walks back past the turn.** `view: "result"` returns the last
 *   assistant text anywhere, so a turn that ended on a tool call would hand on
 *   the previous turn's reply. This stops at the last real prompt: a user
 *   message, or a slash command. A `<task-notification>` is not one: it is a
 *   background job's completion restarting the agent, and the reply the user
 *   is waiting on can sit before it.
 * - **It keeps the whole message.** Claude writes each content block of one
 *   message on its own transcript line, so a message with two text blocks
 *   parses as two assistant entries in a row. The final run of assistant
 *   entries is joined, text blocks only, with its line breaks.
 *
 * Null when the turn said nothing a reader could hand on.
 */
export interface AgentReply {
  text: string;
  /** The last entry of the reply, for a caller that wants to tell replies apart. */
  uuid: string;
  ts: number;
}

/** Whether a user-side text is a background job's completion notice, never a person's message. */
export function isTaskNotificationText(text: string): boolean {
  return text.trimStart().startsWith('<task-notification>');
}

/** A user entry that starts a turn of the user's, as opposed to a background job's. */
function isRealPrompt(entry: TranscriptEntry): boolean {
  if (entry.kind === 'user') return !isTaskNotificationText(entry.text);
  if (entry.kind === 'system') return entry.subtype === 'command' || entry.subtype === 'session_boundary';
  return false;
}

function textOf(entry: TranscriptEntry): string {
  if (entry.kind !== 'assistant') return '';
  return entry.blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

/**
 * The user's messages in one turn, oldest first: every user entry that starts
 * a turn of theirs (`isRealPrompt`, so a background job's
 * `<task-notification>` is not one), plus the messages they typed while the
 * agent was mid-turn when the agent records those apart (`queued`), merged by
 * time. A tool result is never a message. `entries` must be the turn's own
 * (a read from its `TranscriptAnchor`); this does not cut an earlier turn off.
 *
 * Kangentic's own typed text is still in here: the transcript cannot tell it
 * from a person's. The caller drops it (`typed-message-ledger.ts`).
 *
 * `skipsOpening` is for a read from the start of a conversation Kangentic
 * opened with a prompt (`TranscriptAnchor.opensConversation`). That opening is
 * never counted. The skip takes the first user or slash-command entry. If a
 * reader parses the opening as a command, the command takes the skip, so the
 * owner's next message still counts. A `session_boundary` is a reader's
 * marker, never an opening, and passes the skip on. Queued messages are never
 * skipped.
 *
 * The agent's record of a stop (an entry with `interrupt`, the person's Esc)
 * is not a message: it is counted apart, as `interruptedAfter`, the number of
 * messages before the last stop. It never takes the opening's skip.
 */
export function turnUserMessages(
  entries: ReadonlyArray<TranscriptEntry>,
  queued: ReadonlyArray<{ text: string; ts: number }> = [],
  options: { skipsOpening?: boolean } = {},
): TurnUserMessages {
  const messages: Array<{ text: string; ts: number; order: number }> = [];
  let lastStop: number | null = null;
  let openingPending = options.skipsOpening === true;
  for (const entry of entries) {
    if (entry.kind === 'user' && entry.interrupt === true) {
      lastStop = lastStop === null ? entry.ts : Math.max(lastStop, entry.ts);
      continue;
    }
    if (!isRealPrompt(entry)) continue;
    const isSessionBoundary = entry.kind === 'system' && entry.subtype === 'session_boundary';
    if (openingPending && !isSessionBoundary) {
      openingPending = false;
      continue;
    }
    if (entry.kind !== 'user') continue;
    messages.push({ text: entry.text, ts: entry.ts, order: messages.length });
  }
  for (const message of queued) {
    // An adapter's reader filters these too; checked here so no adapter can let one through.
    if (isTaskNotificationText(message.text)) continue;
    messages.push({ text: message.text, ts: message.ts, order: messages.length });
  }
  // Stable: two messages stamped in the same millisecond keep their read order.
  messages.sort((left, right) => (left.ts - right.ts) || (left.order - right.order));
  const texts = messages.map((message) => message.text);
  if (lastStop === null) return { messages: texts };
  // A message stamped in the stop's own millisecond reads as before it: Claude
  // writes the stop after the message it took back.
  const stopTs = lastStop;
  return { messages: texts, interruptedAfter: messages.filter((message) => message.ts <= stopTs).length };
}

/**
 * The user's messages in one turn (`turnUserMessages`), and how many of them
 * came before the person last stopped the turn, when they did.
 */
export interface TurnUserMessages {
  messages: string[];
  interruptedAfter?: number;
}

/**
 * The user's messages in the newest turn of a conversation, oldest first: the
 * last prompt (`isRealPrompt`, so a background job's notice starts no turn of
 * theirs), and what they typed while the agent worked on it. Empty when that
 * prompt was a slash command. Null when `entries` hold no prompt.
 *
 * For a session nothing marks a turn's start for: a Command Terminal has no
 * `TranscriptAnchor`. Kangentic's own typed text is still in here, as in
 * `turnUserMessages`.
 */
export function latestTurnMessages(
  entries: ReadonlyArray<TranscriptEntry>,
  queued: ReadonlyArray<{ text: string; ts: number }>,
): string[] | null {
  const promptIndex = entries.findLastIndex((entry) => isRealPrompt(entry) && !(entry.kind === 'user' && entry.interrupt === true));
  if (promptIndex < 0) return null;
  const startedAt = entries[promptIndex].ts;
  return turnUserMessages(entries.slice(promptIndex), queued.filter((message) => message.ts >= startedAt)).messages;
}

/**
 * One thing the person did after a marker: a message they sent, an answer they
 * gave in a question box, or a stop (Esc). `shown` is what the agent wrote to
 * them since the reply before it, so a reader can tell what they were answering.
 * It is empty for an answer in a box of several questions: the text above the
 * box could be about any of them, so only its own question says what it answers.
 */
export type OwnerReply =
  | { kind: 'message'; text: string; shown: string }
  | { kind: 'answer'; text: string; question: string; shown: string }
  | { kind: 'interrupt'; shown: string };

/**
 * What the person said after the agent was handed `marker`, oldest first, for
 * an approval Kangentic reads out of the conversation
 * (`src/main/running-work-approval/`). Null when no tool result holds the
 * marker.
 *
 * The FIRST tool result holding it counts. Only Kangentic's reply to the
 * agent's own call puts it there first, so an agent that prints the marker again
 * moves nothing, and a position in the file holds across clock drift and a copy
 * from a host, where a time would not.
 *
 * An answer counts only from a question box the agent opened after the marker
 * (`asksUser`). Messages typed mid-turn (`queued`) are placed by time among the
 * entries after the marker. Kangentic's own typed text is still in here, as in
 * `turnUserMessages`: the caller drops it.
 */
export function ownerRepliesAfter(
  entries: ReadonlyArray<TranscriptEntry>,
  queued: ReadonlyArray<{ text: string; ts: number }>,
  marker: string,
): OwnerReply[] | null {
  const markerIndex = entries.findIndex((entry) => entry.kind === 'tool_result' && entry.content.includes(marker));
  if (markerIndex < 0) return null;
  const pending = queued
    .filter((message) => message.ts >= entries[markerIndex].ts && !isTaskNotificationText(message.text))
    .sort((left, right) => left.ts - right.ts);

  const replies: OwnerReply[] = [];
  let shown: string[] = [];
  const push = (reply: OwnerReply): void => {
    replies.push(reply);
    shown = [];
  };
  const pushQueuedBefore = (ts: number): void => {
    while (pending.length > 0 && pending[0].ts < ts) {
      const message = pending.shift();
      if (message) push({ kind: 'message', text: message.text, shown: shown.join('\n\n') });
    }
  };

  const questionCalls = new Set<string>();
  for (const entry of entries.slice(markerIndex + 1)) {
    pushQueuedBefore(entry.ts);
    if (entry.kind === 'assistant') {
      const text = textOf(entry);
      if (text.trim()) shown.push(text);
      for (const block of entry.blocks) {
        if (block.type === 'tool_use' && block.asksUser) questionCalls.add(block.id);
      }
    } else if (entry.kind === 'tool_result') {
      if (!entry.answers || !questionCalls.has(entry.toolUseId)) continue;
      const shownAbove = entry.answers.length === 1 ? shown.join('\n\n') : '';
      for (const { question, answer } of entry.answers) {
        push({ kind: 'answer', text: answer, question, shown: shownAbove });
      }
    } else if (entry.kind === 'user') {
      if (entry.interrupt === true) push({ kind: 'interrupt', shown: shown.join('\n\n') });
      else if (!isTaskNotificationText(entry.text)) push({ kind: 'message', text: entry.text, shown: shown.join('\n\n') });
    }
  }
  pushQueuedBefore(Number.POSITIVE_INFINITY);
  return replies;
}

export function finalAgentReply(entries: ReadonlyArray<TranscriptEntry>): AgentReply | null {
  // The newest assistant entry with text, after the last real prompt.
  let lastIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (isRealPrompt(entry)) break;
    if (entry.kind === 'assistant' && textOf(entry).trim()) {
      lastIndex = index;
      break;
    }
  }
  if (lastIndex < 0) return null;

  // The run of assistant entries it ends: the other blocks of the same message.
  // A tool result, a user line, or a system line ends the run.
  let firstIndex = lastIndex;
  while (firstIndex > 0 && entries[firstIndex - 1].kind === 'assistant') firstIndex -= 1;
  const text = entries
    .slice(firstIndex, lastIndex + 1)
    .map(textOf)
    .filter((part) => part.trim().length > 0)
    .join('\n\n')
    .trim();
  if (!text) return null;
  const last = entries[lastIndex];
  return { text, uuid: last.uuid, ts: last.ts };
}
