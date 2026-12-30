import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { englishText } from '../i18n/english';

/**
 * What a workflow guard says, in one place. Main refuses with these sentences
 * (over IPC and MCP), and the Workflows view and task detail's workflow panel
 * put the same words on the control they disable, so a disabled control's
 * tooltip and the refusal its action would get can never drift apart.
 *
 * `label` names the task the way the reader sees it: "#414" once it exists,
 * its title in quotes before Start (a planned task has no number yet).
 *
 * Two forms of one wording. `WORKFLOW_REFUSAL_MESSAGES` holds the messages,
 * which the renderer shows in the session language (`translateText`).
 * `WORKFLOW_REFUSALS` is the same sentence in English: what main throws, what
 * an agent reads over MCP, what crosses to the phone, and what the renderer
 * matches a thrown refusal against. Main and the renderer only agree on a
 * refusal while both read it in English.
 */
export const WORKFLOW_REFUSAL_MESSAGES = {
  /** A move to another board that has no column for one of the task's Asked Waits. */
  waitNotOnBoard: (label: string, columnName: string) =>
    withValues(msg({ message: '{label} waits in {columnName}, and that board has no {columnName} column. Remove the wait first.' }), { label, columnName }),
  /** A link onto a task that has left To Do. */
  cannotWait: (label: string) => withValues(msg({ message: '{label} has started. Only a task in To Do can wait for another.' }), { label }),
  /** Add blocker on a task whose every other task is done, already blocks it, or waits on it. */
  noBlockerCandidates: msg`No task it can wait for.`,
  /** A link from a task already in Done. */
  blockerDone: (label: string) => withValues(msg({ message: '{label} is done. Waiting for it changes nothing.' }), { label }),
  /** A card outside the workflow, in Done or archived, that a link or a plan would take in. */
  cannotJoinDone: (label: string) => withValues(msg({ message: '{label} is done. Only a task not yet in Done can join a workflow.' }), { label }),
  /** A card a link or a plan would take in that is already in a workflow. */
  inAnotherWorkflow: (label: string) => withValues(msg({ message: '{label} is already in a workflow.' }), { label }),
  selfLink: msg`A task cannot wait for itself.`,
  alreadyWaits: (blockedLabel: string, blockerLabel: string) =>
    withValues(msg({ message: '{blockedLabel} already waits for {blockerLabel}.' }), { blockedLabel, blockerLabel }),
  loop: msg`That link closes a loop. A workflow's links cannot go in a circle.`,
  /** Removing a link whose waiting task has started, or whose blocker is done. */
  unlinkChangesNothing: (label: string, fact: 'is done' | 'has started') => (fact === 'is done'
    ? withValues(msg({ message: '{label} is done. Removing the link changes nothing.' }), { label })
    : withValues(msg({ message: '{label} has started. Removing the link changes nothing.' }), { label })),
  /** Removing a task in Done from its workflow. */
  doneStays: (label: string) => withValues(msg({ message: '{label} is done and stays with its workflow.' }), { label }),
  routeEmpty: msg`A task visits at least one column.`,
  /** A route step at or before the column the task is in (finished, current, or skipped on the way). */
  stepReached: (label: string, columnName: string) =>
    withValues(msg({ message: '{label} has reached {columnName}. Only the columns after it can change.' }), { label, columnName }),
  /** A Wait on a column whose own automations make it a person's gate: always on (a Board Wait). */
  boardWait: (columnName: string) => withValues(msg({ message: 'Only a person moves a card out of {columnName}.' }), { columnName }),
  /** A Wait on a column the task's route skips. */
  waitSkipped: (columnName: string) => withValues(msg({ message: 'Turn on Run for {columnName} to wait there.' }), { columnName }),
  /** A column named in both a task's skip and wait lists. */
  waitInSkip: (columnName: string) =>
    withValues(msg({ message: '{columnName} is in skip, so it cannot also be in wait. Take it out of one list.' }), { columnName }),
  /** A Wait on the board's To Do or Done column. */
  waitEnds: (firstName: string, doneName: string) =>
    withValues(msg({ message: 'Only a column between {firstName} and {doneName} can be in wait.' }), { firstName, doneName }),
  /** A Wait on a column outside the task's route. */
  waitOffRoute: (columnName: string, label: string, routeFirst: string, routeLast: string) =>
    withValues(msg({ message: "{columnName} is not on {label}'s route, which runs {routeFirst} to {routeLast}." }), { columnName, label, routeFirst, routeLast }),
  /** A plan approval change on a task past its last plan column. */
  planPassed: (label: string, columnName: string) =>
    withValues(msg({ message: '{label} has passed {columnName}. Its plan approval can no longer change.' }), { label, columnName }),
  /** A plan approval change on a task in Done. */
  planDone: (label: string) => withValues(msg({ message: '{label} is done. Its plan approval can no longer change.' }), { label }),
  /** A plan step's Wait on a task that has moved past that step (#1352). */
  planStepPassed: (columnName: string) =>
    withValues(msg({ message: 'It has passed {columnName}, so it can no longer change.' }), { columnName }),
  /** A later plan step's Wait, which shows the plan approval an earlier plan step sets (#1352). */
  planStepFollows: (columnName: string) =>
    withValues(msg({ message: 'Follows {columnName}. A task has one plan approval.' }), { columnName }),
  /** A wait list naming a plan-mode column, with planApproval "automatic" in the same call (#1352). */
  waitPlanStepAutomatic: (columnName: string) =>
    withValues(msg({ message: '{columnName} runs in plan mode, so a Wait there is manual plan approval. Pass planApproval "manual", or take {columnName} out of wait.' }), { columnName }),
  /** A plan approval value outside the two, from an IPC, MCP or mobile caller. */
  planApprovalValue: msg`planApproval must be "automatic", "manual", or null.`,
  /** kangentic_save_workflow's removed workflow-level planApproval. */
  planApprovalPerTask: msg`planApproval is set per task now. Put planApproval on each task entry.`,
  /** A plan approval change, over MCP, on a task in no workflow. */
  notInWorkflow: (label: string) =>
    withValues(msg({ message: "{label} is not in a workflow. Its column's Plan approval decides; change that with kangentic_update_column." }), { label }),
  /** While the workflow agent's turn runs, whatever would change its plan waits. */
  agentWorking: msg`Available when the workflow agent finishes`,
  /** A move of a running workflow's task that only the workflow may make. */
  locked: (label: string, workflowTitle: string) =>
    withValues(msg({ message: '{label} is locked while {workflowTitle} runs.' }), { label, workflowTitle }),
  /**
   * An agent's move into To Do, which ends the task's session and deletes its
   * worktree. The paused workflow's send-back tool makes that move and keeps
   * the task's links.
   */
  toDoNeedsRemove: (label: string, workflowTitle: string) =>
    withValues(msg({ message: '{label} is in {workflowTitle}. To send it back to To Do and keep its links, pause the workflow and call kangentic_send_workflow_task_to_todo.' }), { label, workflowTitle }),
  /**
   * Any move a person makes that a running workflow refuses: a card its agent
   * is working, or a move into To Do. The phone reads it too.
   */
  pauseToMove: msg`Pause the workflow to move tasks.`,
  /**
   * A paused workflow's task moved by another task's agent, or by the workflow
   * itself (a step move or a start that raced the Pause). A person may still
   * move it by hand.
   */
  pausedForAgents: (label: string, workflowTitle: string) =>
    withValues(msg({ message: '{label} is in {workflowTitle}, which is paused. Resume it to move its tasks.' }), { label, workflowTitle }),
  /** Resuming a workflow with tasks on a project whose SSH host was removed. */
  hiddenBoard: (workflowTitle: string, boards: string) =>
    withValues(msg({ message: "{workflowTitle} has tasks on {boards}, whose SSH host was removed. Add the host again to resume it." }), { workflowTitle, boards }),
  /**
   * Pausing a workflow task's own automations. An agent reaches for this switch
   * to make a task wait, so the sentence says what to use instead.
   */
  noTaskHold: (label: string, workflowTitle: string) =>
    withValues(msg({ message: '{label} is in {workflowTitle}, so its automations cannot be paused. To review its plan, set planApproval to manual. To wait on something outside, end a turn on the "Needs owner:" line. If it must never start on its own, leave it out of the workflow. To stop work, pause the workflow.' }), { label, workflowTitle }),
  /** Sending a workflow task to the backlog or the archive. */
  removeFirst: (label: string, workflowTitle: string) =>
    withValues(msg({ message: 'Remove {label} from {workflowTitle} first.' }), { label, workflowTitle }),
  /**
   * A workflow its home does not hold: deleted, or its home project is. A task
   * detail's workflow panel reads this sentence in a failed read to tell a
   * workflow that is gone from one that could not be read this time.
   */
  notFound: (workflowSelector: string) =>
    withValues(msg({ message: 'No workflow "{workflowSelector}" in this project.' }), { workflowSelector }),
} as const;

type RefusalMessages = typeof WORKFLOW_REFUSAL_MESSAGES;
type EnglishRefusal<Entry> = Entry extends (...args: infer Args) => MessageDescriptor ? (...args: Args) => string : string;
type EnglishRefusals = { readonly [Key in keyof RefusalMessages]: EnglishRefusal<RefusalMessages[Key]> };

/**
 * Each refusal in English. A plain refusal is a getter, so it resolves when it
 * is read rather than when this module loads: the English catalog is not loaded
 * yet then, and a production renderer's descriptor carries only its id.
 */
export const WORKFLOW_REFUSALS: EnglishRefusals = englishRefusals(WORKFLOW_REFUSAL_MESSAGES);

function englishRefusals(messages: RefusalMessages): EnglishRefusals {
  const english: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(messages)) {
    if (typeof entry === 'function') {
      // Every builder takes strings: labels, titles and the one 'is done' | 'has started' fact.
      const build = entry as (...values: string[]) => MessageDescriptor;
      english[key] = (...args: string[]) => englishText(build(...args));
    } else {
      Object.defineProperty(english, key, { enumerable: true, get: () => englishText(entry) });
    }
  }
  return english as EnglishRefusals;
}

/** A message with the values its placeholders read. The object form of `msg` takes none of its own. */
function withValues(descriptor: MessageDescriptor, values: Record<string, string>): MessageDescriptor {
  return { ...descriptor, values };
}

/** How a task is named in a refusal: its number once it exists, its title before Start. */
export function workflowTaskLabel(displayId: number | null | undefined, title: string): string {
  return displayId ? `#${displayId}` : `"${title}"`;
}
