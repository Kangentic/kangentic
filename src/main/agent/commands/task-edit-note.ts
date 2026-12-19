/**
 * The note a task's agent gets when another session changes its task (#1501), and the line the
 * editor's answer ends on.
 *
 * A running agent planned from the description it read at its start, and a resume never sends the
 * description again (`resolveSpawnIntent` passes a resume only its `resumePrompt`). So an edit by a
 * Command Terminal or another task's agent reaches the task's own agent as this note, after its
 * turn or held for its next start (`src/main/held-messages/task-edit-note-delivery.ts`).
 *
 * The note goes in as written, with no sender line: an attribution prefix made a receiving agent
 * read a message as an injection and refuse it (`held-messages.ts`). Agent text, English (`i18n.md`).
 */

import { MOVE_MESSAGE_MAX_CHARS } from './move-message-limit';
import { sliceKeepingPairs } from '../shared/slice-keeping-pairs';
import { NEVER_AUTO_SPAWN_ROLES, type SwimlaneRole, type Task } from '../../../shared/types';

/**
 * Whether the task has an agent, as the task reads print it and the edit note is routed:
 * - `running`: a live agent that takes input.
 * - `starting`: a live session whose agent has not shown it started.
 * - `queued`: a session waiting for a free slot in its column.
 * - `suspended`: no live agent, and a conversation a later start resumes.
 * - `none`: no agent has run, or none can (To Do, Done).
 */
export type TaskAgentState = 'running' | 'starting' | 'queued' | 'suspended' | 'none';

/**
 * Whether an agent can run for a task in a column with this role: never in To
 * Do or Done, and never for an archived task. The task reads print no state
 * where it cannot, and the delivery routes nothing there.
 */
export function agentCanRun(task: Pick<Task, 'archived_at'>, role: SwimlaneRole | null): boolean {
  // Truthiness, not `=== null`: a row read before the column existed, or a test's partial task, has none.
  return !task.archived_at && (role === null || !NEVER_AUTO_SPAWN_ROLES.has(role));
}

/** What an update changed in the task's description. */
export interface DescriptionChange {
  /** The whole description was replaced (`description`). */
  replaced: boolean;
  /** Each edit's replacement text, in order (`descriptionEdits`). */
  editedSpans: readonly string[];
  /** The appended text (`appendDescription`), or null. */
  appended: string | null;
}

export interface TaskEditNoteInput {
  displayId: number;
  /** Null when the update left the description alone. */
  description: DescriptionChange | null;
  attachmentsAdded: number;
  /** Who made the edit: `task #12's agent`, or null when it was not a task's agent. */
  editorTaskDisplayId: number | null;
}

/** Left free under the hold cap beyond the parts measured. */
const NOTE_SLACK_CHARS = 200;
/** Below this much room a quote is not worth starting. */
const MIN_QUOTE_CHARS = 80;
const CUT_MARK = '[cut]';
/** The blank line that joins the note's parts. */
const PART_SEPARATOR = '\n\n';
type QuoteTag = 'edited_to' | 'appended' | 'owner_note';

function block(tag: QuoteTag, text: string): string {
  return `<${tag}>\n${text}\n</${tag}>`;
}

/** What `block` adds around a quote: the two tags and their two line breaks. */
function blockOverhead(tag: QuoteTag): number {
  return tag.length * 2 + '<>\n\n</>'.length;
}

/**
 * Another session's text with the note's own quote tags defused, so a quote
 * that holds `</appended>` cannot close early and have what follows read as
 * the note's own words.
 */
function defuseQuoteTags(text: string): string {
  return text.replace(/<(\/?)(edited_to|appended|owner_note)\b/gi, '&lt;$1$2');
}

export interface DesignSaveNoteInput {
  version: number;
  artifactName: string;
  /** The column the task is in now. */
  column: string;
  /** The owner's notes the new version took, in order. Empty when it took none. */
  ownerNotes: readonly string[];
}

/**
 * The note a task's agent gets when its Design agent saves a new version after the task left the
 * column it drew in (#1495), as a sign-off moves it on: the agent already planned from the design
 * it read, so a late change reaches it. Quotes the notes behind the version while they fit under
 * the hold cap.
 */
export function buildDesignSaveNote(input: DesignSaveNoteInput): string {
  const head = `The Design agent saved v${input.version} of "${input.artifactName}" while this task is in ${input.column}.`;
  const closing = 'Read it with kangentic_artifact_read before you go on.';
  const notes = input.ownerNotes.map((text) => text.trim()).filter((text) => text !== '');
  const note = notes.join('\n\n');
  if (note === '') return [head, closing].join(PART_SEPARATOR);
  const lead = notes.length === 1 ? 'The owner\'s note behind it:' : 'The owner\'s notes behind it:';
  const room = MOVE_MESSAGE_MAX_CHARS - NOTE_SLACK_CHARS - head.length - closing.length - lead.length - blockOverhead('owner_note') - PART_SEPARATOR.length * 2 - 1;
  const defused = defuseQuoteTags(note);
  if (room < MIN_QUOTE_CHARS) return [head, closing].join(PART_SEPARATOR);
  const shown = defused.length <= room ? defused : `${sliceKeepingPairs(defused, room - CUT_MARK.length - 1).trimEnd()}\n${CUT_MARK}`;
  return [head, `${lead}\n${block('owner_note', shown)}`, closing].join(PART_SEPARATOR);
}

/** The sentence ahead of the quotes, or null when the edit wrote nothing. */
function changeSentence(change: DescriptionChange): string | null {
  const edits = change.editedSpans.length;
  const appended = change.appended !== null && change.appended !== '';
  if (edits === 0 && !appended) return null;
  const edited = edits === 0 ? '' : `It edited ${edits === 1 ? 'one place' : `${edits} places`}`;
  if (!appended) return edited;
  return edited === '' ? 'It appended text' : `${edited} and appended text`;
}

/** The note, quoting what changed while it fits under the hold cap. */
export function buildTaskEditNote(input: TaskEditNoteInput): string {
  const editor = input.editorTaskDisplayId !== null ? `task #${input.editorTaskDisplayId}'s agent` : 'another session';
  const head = input.description === null
    ? `Task #${input.displayId} got new attachments while you work on it, from ${editor}.`
    : `Task #${input.displayId}'s description was changed while you work on it, by ${editor}.`;
  const closing = input.description !== null
    ? 'Re-read your task with kangentic_get_current_task before you go on, and work from what it says now.'
    : 'Read them with kangentic_get_current_task before you go on.';
  const attachments = input.attachmentsAdded > 0
    ? `It attached ${input.attachmentsAdded === 1 ? 'a file' : `${input.attachmentsAdded} files`} to the task.`
    : '';

  const fixed = [head, attachments, closing].filter((part) => part !== '').join(PART_SEPARATOR);
  let room = MOVE_MESSAGE_MAX_CHARS - NOTE_SLACK_CHARS - fixed.length;
  const middle: string[] = [];
  const change = input.description;
  if (change?.replaced) {
    middle.push('The whole description was replaced.');
  } else if (change) {
    const quotes: Array<{ tag: QuoteTag; text: string }> = [
      ...change.editedSpans.map((span) => ({ tag: 'edited_to' as const, text: defuseQuoteTags(span) })),
      ...(change.appended !== null && change.appended !== '' ? [{ tag: 'appended' as const, text: defuseQuoteTags(change.appended) }] : []),
    ];
    const sentence = changeSentence(change);
    // An edit list that changed nothing still reached here: say what changed without a quote.
    const lead = sentence === null ? 'Its edit wrote nothing new.' : `${sentence}. What it wrote:`;
    middle.push(lead);
    room -= lead.length + PART_SEPARATOR.length;
    let unquoted = 0;
    for (const quote of quotes) {
      const quoteRoom = room - blockOverhead(quote.tag);
      if (quoteRoom < MIN_QUOTE_CHARS) {
        unquoted += 1;
        continue;
      }
      const shown = quote.text.length <= quoteRoom
        ? quote.text
        : `${sliceKeepingPairs(quote.text, quoteRoom - CUT_MARK.length - 1).trimEnd()}\n${CUT_MARK}`;
      const quoted = block(quote.tag, shown);
      middle.push(quoted);
      room -= quoted.length + PART_SEPARATOR.length;
    }
    if (unquoted > 0) middle.push(`${unquoted === 1 ? 'One more change is' : `${unquoted} more changes are`} not quoted here.`);
  }
  return [head, ...middle, attachments, closing].filter((part) => part !== '').join(PART_SEPARATOR);
}

/** The line kangentic_update_task's answer ends on when the edit reached, or will reach, the task's agent. */
export function editNoteReply(state: TaskAgentState, column: string): string | null {
  const route: Record<Exclude<TaskAgentState, 'none'>, string> = {
    running: 'running, so that agent gets a note about this change when its turn ends',
    suspended: 'paused, so a note about this change is held for that agent\'s next start',
    starting: 'starting, so that agent gets a note about this change once it has started',
    queued: 'queued, so that agent gets a note about this change once it has started',
  };
  if (state === 'none') return null;
  return `The task is in ${column} with its agent ${route[state]}. Do not send it one yourself.`;
}

/** The line kangentic_update_task's answer ends on when the note could not be sent. The edit itself was written. */
export function editNoteFailedReply(displayId: number): string {
  return `Kangentic could not tell task #${displayId}'s agent about this change. Send it a note yourself with kangentic_send_session_message and taskId "${displayId}", asking it to re-read its task with kangentic_get_current_task.`;
}

/**
 * The agent's state beside a task's column in the task reads, or null to print
 * nothing. A reader passes no state for a task in To Do or Done, where no agent
 * runs, so `no agent` there would say nothing.
 */
export function agentStateLabel(state: TaskAgentState | undefined): string | null {
  if (state === undefined) return null;
  if (state === 'none') return 'no agent';
  return `agent ${state === 'suspended' ? 'paused' : state}`;
}

/** A task's column as the task reads print it, with its agent's state beside it when the read knows it: `Design, agent running`. */
export function columnWithAgentState(column: string, state: TaskAgentState | undefined): string {
  const agent = agentStateLabel(state);
  return agent ? `${column}, ${agent}` : column;
}
