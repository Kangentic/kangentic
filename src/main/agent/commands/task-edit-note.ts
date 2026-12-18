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

/**
 * Whether the task has an agent, as the task reads print it and the edit note is routed:
 * - `running`: a live agent that takes input.
 * - `starting`: a live session whose agent has not shown it started.
 * - `queued`: a session waiting for a free slot in its column.
 * - `suspended`: no live agent, and a conversation a later start resumes.
 * - `none`: no agent has run, or none can (To Do, Done).
 */
export type TaskAgentState = 'running' | 'starting' | 'queued' | 'suspended' | 'none';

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

function block(tag: string, text: string): string {
  return `<${tag}>\n${text}\n</${tag}>`;
}

/** The note, quoting what changed while it fits under the hold cap. */
export function buildTaskEditNote(input: TaskEditNoteInput): string {
  const editor = input.editorTaskDisplayId !== null ? `task #${input.editorTaskDisplayId}'s agent` : 'another session';
  const lead = `Task #${input.displayId}'s description was changed while you work on it, by ${editor}.`;
  const closing = input.description !== null
    ? 'Re-read your task with kangentic_get_current_task before you go on, and work from what it says now.'
    : 'Read them with kangentic_get_current_task before you go on.';
  const attachments = input.attachmentsAdded > 0
    ? `It attached ${input.attachmentsAdded === 1 ? 'a file' : `${input.attachmentsAdded} files`} to the task.`
    : '';
  const head = input.description === null
    ? `Task #${input.displayId} got new attachments while you work on it, from ${editor}.`
    : lead;

  const fixed = [head, attachments, closing].filter((part) => part !== '').join('\n\n');
  let room = MOVE_MESSAGE_MAX_CHARS - NOTE_SLACK_CHARS - fixed.length;
  const middle: string[] = [];
  const change = input.description;
  if (change?.replaced) {
    middle.push('The whole description was replaced.');
  } else if (change) {
    const quotes: Array<{ tag: string; text: string }> = [
      ...change.editedSpans.map((span) => ({ tag: 'edited_to', text: span })),
      ...(change.appended !== null && change.appended !== '' ? [{ tag: 'appended', text: change.appended }] : []),
    ];
    const edits = change.editedSpans.length;
    const sentence = [
      edits > 0 ? `It edited ${edits === 1 ? 'one place' : `${edits} places`}` : '',
      change.appended ? `${edits > 0 ? 'and appended text' : 'It appended text'}` : '',
    ].filter(Boolean).join(' ');
    // An edit list that changed nothing still reached here: say what changed without a quote.
    middle.push(sentence === '' ? 'Its edit wrote nothing new.' : `${sentence}. What it wrote:`);
    room -= middle[0].length + 2;
    let unquoted = 0;
    for (const quote of quotes) {
      const overhead = quote.tag.length * 2 + 8;
      if (room - overhead < MIN_QUOTE_CHARS) {
        unquoted += 1;
        continue;
      }
      const fits = quote.text.length <= room - overhead;
      const shown = fits ? quote.text : `${sliceKeepingPairs(quote.text, room - overhead - CUT_MARK.length - 1).trimEnd()}\n${CUT_MARK}`;
      const quoted = block(quote.tag, shown);
      middle.push(quoted);
      room -= quoted.length + 2;
    }
    if (unquoted > 0) middle.push(`${unquoted === 1 ? 'One more change is' : `${unquoted} more changes are`} not quoted here.`);
  }
  return [head, ...middle, attachments, closing].filter((part) => part !== '').join('\n\n');
}

/** The line kangentic_update_task's answer ends on when the edit reached, or will reach, the task's agent. */
export function editNoteReply(state: TaskAgentState, column: string): string | null {
  if (state === 'none') return null;
  if (state === 'running') {
    return `The task is in ${column} with its agent running, so that agent gets a note about this change when its turn ends. Do not send it one yourself.`;
  }
  if (state === 'suspended') {
    return `The task is in ${column} with its agent paused, so a note about this change is held for that agent's next start. Do not send it one yourself.`;
  }
  return `The task is in ${column} with its agent ${state}, so that agent gets a note about this change once it has started. Do not send it one yourself.`;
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
