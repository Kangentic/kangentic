import type { AutomationRunStatus, ColumnAutomation, Swimlane, Task } from '../../shared/types';
import { columnsOnSameBoard } from '../../shared/board/columns-on-board';
import { doneColumn, nextOnRoute } from '../../shared/workflows/workflow-route';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { resolveProjectDefaultBaseBranch } from '../ipc/helpers/default-base-branch';
import { conditionCheckDeps } from '../ipc/helpers/agent-spawn';
import { handleTaskMove } from '../ipc/handlers/task-move';
import type { IpcContext } from '../ipc/ipc-context';
import type { TurnEndedPayload } from '../pty/session-manager';
import { isTurnSettled } from '../pty/turn-settled';
import type { OpenBackgroundShell } from '../activity-engine/open-work-ledger';
import type { RunConditionAnswer } from '../db/repositories/automation-run-repository';
import { checkAutomationConditions, type ConditionCheckCall } from '../automations/condition-check/condition-check';
import type { ConditionPromptInput, ConditionPromptRow } from '../automations/condition-check/condition-prompt';
import { routeOf } from '../automations/move-target';
import { frequencyLimitReason, hasCondition, rowMatchesTaskFilter } from '../automations/row-guards';
import {
  columnExitRows,
  describeStepRoute,
  stepExitVerdict,
  workflowBlockerConditions,
  workflowStepCondition,
  type StepExitConditionHold,
  type StepExitRow,
  type WorkflowBlocker,
} from './workflow-step-condition';
import { waitsAt } from './workflow-wait';
import { workflowOfTask } from './workflow-home';
import { workflowEngineReporter } from './workflow-report';
import { needsOwnerQuestion } from './workflow-needs-owner';
import { noChangesReason } from './workflow-no-changes';
import { finalMatchLine } from '../../shared/automations/final-line-match';
import { readWorktreeWork } from '../git/worktree-head';

/**
 * A workflow task's own step, at a turn end, after the column's turn-end rows.
 *
 * The column's work is judged by what the agent's turn ended with, never by the
 * column's name, so any board works: the Automation agent answers one built-in
 * condition ("this step's work is done, and the agent is not waiting on the
 * user"), the same check a row's Condition gets. Done moves the task to the next
 * column on its route, through the one move path with origin `'workflow'`. Not
 * done moves nothing: the task stays, idle, which is the board's own Needs you.
 *
 * - It reads where the task is NOW: a row, the agent or a person that already
 *   moved it leaves nothing to do, so a step never moves a task twice.
 * - It runs after every turn end until the task moves (not once per visit, as a
 *   row does): the user can keep talking to the agent, and the turn that
 *   finishes the work is the one that counts.
 * - With no Automation agent set up there is no one to judge, and the column is
 *   a human gate: a person drags the card on (the lock lets that drag through).
 *   It says so in the run log once a visit.
 * - A reply that ends on the `Needs owner:` line waits on the owner, with no
 *   check to pay for (`needsOwnerQuestion`). Whether a stall needs the owner
 *   is the agent's own call (owner's decision, 2026-10-31), and this line is
 *   the only way a workflow task stops and notifies the owner: a change from
 *   the plan, something the owner must weigh in on, or a decision to make.
 * - A reply that ends on the `No changes needed:` line goes straight to Done,
 *   past the rest of the route, with no check to pay for, once the branch shows
 *   it is true: no commits ahead of the base and a clean worktree
 *   (`noChangesBlocker`). It moves through `moveOn`, so a held background command
 *   holds it, and a branch that has changes moves nothing and the nudge says why.
 *   The turn-end runner reads the line before the rows (owner's decision,
 *   2026-11-05).
 * - Not done, with work of the agent's own still open by the hook events (a
 *   background shell it holds, a subagent past its turn end), is still
 *   working. It comes from `SessionManager.getOpenWork`, never from the
 *   reply's wording: one gate read as still running at 04:47 and as not done
 *   at 07:33, with nothing changed but the sentence.
 * - Done, with a background shell the activity engine still holds, holds the
 *   move (`move-held`, `heldMoveReason`): a move would leave a hung command
 *   running with no agent. Recovery holds it, and the agent's next turn end
 *   with no shell open runs it without a second check (`releaseHeldMove`).
 * - Anything else not done is a stall the caller nudges. A second ask names
 *   what the reply says it is stuck on (`workflowBlockerConditions`), so the
 *   nudge can aim at it. The first ask is never changed by it: it is the
 *   measured one, and only its yes moves the task.
 * - The answer goes to the run log either way (`recordWorkflowStep`), and so
 *   does a check that could not run, which judged nothing and is tried again.
 * - It returns its verdict, so the caller can recover the task when it does not
 *   move on (`workflow-recovery.ts`).
 * - The check is told the route, and at the route's last column it asks only
 *   whether the agent still needs the user (`workflow-step-condition.ts`).
 * - A column whose only exit rows send a task back is a person's gate: the step
 *   never moves a task out of one (owner's decision, 2026-11-05). The check asks
 *   whether the agent finished what it can do alone, and a yes stops the card
 *   with one notice and no nudge. A person moves it on (`workflow-lock.ts`). A
 *   no is a real stall, and gets its nudge.
 * - A column's own exit rows (turn-end Move to column rows behind a Text match)
 *   outrank the check's yes (`stepExitVerdict`). A reply whose final line no
 *   forward row matches, or that only a send-back row matches, is not done, and
 *   goes on to the second ask like any other. Task 916 left Code Review on "No
 *   changes to review.", which neither row matched, and the check moved it on.
 *   This holds where no row ran: a resume's catch-up, recovery, a spent row.
 * - A forward row's Agent evaluation outranks the check's yes too. A row whose
 *   Text match matched and whose Condition answered no on this turn end's pass
 *   skipped, so the step does not move the task in its place: it reads the
 *   reply as not done and nudges, on the pass's own answer
 *   (`rowConditionAnswers`), with no second call. Where the pass did not ask
 *   (a resume's catch-up, recovery), the row is no exit while the runner would
 *   still ask it at the next turn end, which the nudge brings. A row that can
 *   no longer run this visit (its Frequency spent) leaves the step standing in
 *   for it. A held move's release judges neither again: it was judged, or its
 *   row's Condition passed, when the move was held (`conditionHoldResolver`).
 * - It judges the turn its payload names, and acts only while that turn is
 *   still the session's latest (`isLatestTurn`), checked before the check and
 *   again after it. A turn the user began meanwhile can fail or be interrupted
 *   back to idle without a turn end, so idle alone would move the task on the
 *   old turn's answer. A newer turn writes nothing, and the step says so
 *   (`'newer-turn'`), so the runner can judge the reply again if that newer
 *   work ends with no turn end and no reply of its own (`abandoned-turns.ts`).
 */
export const WORKFLOW_STEP_CHECK_ID = 'workflow-step';
/** The step's answer when a move held for background work goes ahead. */
export const HELD_MOVE_RELEASED_REASON = 'The step was judged done when its move was held, and the background work that held it has ended.';
/** The second ask's rows, one per blocker it can name (`workflowBlockerConditions`). */
const WORKFLOW_BLOCKER_ROW_ID_PREFIX = 'workflow-step-blocker:';

/**
 * What a step check made of a finished turn.
 * - `done`: judged done, and moved on (or with nowhere left to go, or already
 *   moved elsewhere).
 * - `move-failed`: judged done, but the move threw.
 * - `working`: not done, and work the agent started is still open by its hook
 *   events (a background shell it holds, a background subagent).
 * - `stopped`: not done, with nothing of its own running: the agent is nudged,
 *   at what `blockers` names when the reply named something.
 * - `waiting`: the reply ends on the `Needs owner:` line, or the agent finished
 *   what it can do alone in a column only a person moves a task on from: only
 *   the owner can settle it.
 * - `check-failed`: the check could not run this time.
 * - `human-gate`: no Automation agent can judge it, so a person moves the card.
 * - `move-held`: judged done, but background work the agent left is still
 *   open, so the move waits for the agent's next turn end with none open
 *   (`heldMoveReason`). A move suspends the agent and kills nothing.
 */
export type WorkflowStepVerdict = 'done' | 'move-failed' | 'working' | 'stopped' | 'waiting' | 'check-failed' | 'human-gate' | 'move-held';

export interface WorkflowStepResult {
  verdict: WorkflowStepVerdict;
  /** The check's reason, which a nudge or a notice repeats. */
  reason: string | null;
  /** The turn the verdict judged (`TurnEndedPayload.workSerial`). */
  workSerial: number;
  /** A human gate's or a person's gate's first word this visit, which is when it gets its notice. */
  firstThisVisit?: boolean;
  /** On `stopped`: what the reply says the agent is stuck on, for the nudge to aim at. */
  blockers?: WorkflowBlocker[];
  /** On `move-held`: the column the held move goes to. */
  heldMoveTo?: string;
  /** On `move-held`: a no-change line's move, whose branch is checked again at the release. */
  heldNoChanges?: boolean;
  /** On `working`: the reply's final line as a Text match reads it (`finalMatchLine`), or null for none. */
  finalLine?: string | null;
}

/** The base branch a task's agent compares against, as the nudge and the blocker row name it. */
export function taskBaseBranch(task: Pick<Task, 'resolved_base_branch' | 'base_branch'>): string {
  return task.resolved_base_branch ?? task.base_branch ?? 'the base branch';
}

/**
 * A command on one line, cut to `maxChars` with a closing ellipsis when longer.
 * Cut by code point, so a cut never splits a character in two: a lone half of
 * one, typed into a terminal, arrives as a replacement character.
 */
export function shortCommand(command: string, maxChars: number): string {
  const flat = command.replace(/\s+/g, ' ').trim();
  const characters = Array.from(flat);
  return characters.length > maxChars ? `${characters.slice(0, maxChars).join('')}...` : flat;
}

/** How many background commands the held-move reason names one by one. */
const HELD_MOVE_SHELLS_NAMED = 3;
/** How much of a command the run log quotes. */
const RUN_LOG_COMMAND_CHARS = 80;

/**
 * Work the agent left running that it will come back to, by its hook events:
 * a held background shell, or a subagent still running past its turn end.
 * A one-line description for the run log, or null when there is none.
 */
function openBackgroundWork(context: IpcContext, sessionId: string): string | null {
  const openWork = context.sessionManager.getOpenWork(sessionId);
  const shell = openWork.backgroundShells[0];
  if (shell) {
    const command = shell.command ? `: ${shortCommand(shell.command, 120)}` : '';
    return `a background command is still running${command}`;
  }
  const subagent = openWork.backgroundSubagents[0];
  if (subagent) return `a background ${subagent.type ?? 'subagent'} is still running`;
  return null;
}

/**
 * Why a running workflow task's move waits, or null when it can go: a
 * background command the agent left is still open by its hook events. A move
 * suspends the agent and kills nothing (`task-process-tag.md`), and the Stop
 * script does not run on one, so a hung command (a `python -` waiting on
 * stdin) would run on with no agent until the task's Done reap. So the move
 * waits, and recovery asks the agent at once to stop the command or mark it a
 * service (owner's decision, 2026-11-02). One line for the run log.
 *
 * Only shells the activity engine still holds count, never one the open-work
 * ledger alone keeps (the engine drained it on a guess). Such a shell may be
 * dead with its end lost, and a move held on it would never run: it stays on
 * the working wait's bounded path instead.
 */
export function heldMoveReason(context: IpcContext, sessionId: string): string | null {
  const shells = heldBackgroundShells(context, sessionId);
  if (shells.length === 0) return null;
  const named = shells.slice(0, HELD_MOVE_SHELLS_NAMED).map((shell) => {
    const command = shell.command ? ` (${shortCommand(shell.command, RUN_LOG_COMMAND_CHARS)})` : '';
    return `${shell.id}${command}`;
  }).join(', ');
  const more = shells.length > HELD_MOVE_SHELLS_NAMED ? ` and ${shells.length - HELD_MOVE_SHELLS_NAMED} more` : '';
  const [noun, verb] = shells.length === 1 ? ['command', 'ends'] : ['commands', 'end'];
  return `Held: the move waits until the agent's background ${noun} ${named}${more} ${verb}. The task moves on at the agent's next turn end with none left running.`;
}

/**
 * The background shells the engine still holds the session for, with the
 * command and start the ledger recorded for each (a shell the ledger never
 * saw start reads with no command, from now).
 */
export function heldBackgroundShells(context: IpcContext, sessionId: string): OpenBackgroundShell[] {
  const heldIds = context.sessionManager.getHeldBackgroundShellIds(sessionId);
  if (heldIds.length === 0) return [];
  const recorded = new Map(context.sessionManager.getOpenWork(sessionId).backgroundShells.map((shell) => [shell.id, shell]));
  return heldIds.map((shellId) => recorded.get(shellId) ?? { id: shellId, command: null, since: Date.now() });
}

/**
 * Why a `No changes needed:` line does not hold for this task's branch, as a
 * sentence the nudge repeats to the agent, or null when it does. A task with no
 * worktree has nothing to compare, so the agent's word stands. A branch that
 * cannot be read moves nothing: the line ends the task, and "cannot tell" is
 * not "nothing there". `readWorktreeWork` runs through the git client, off main.
 */
export async function noChangesBlocker(context: IpcContext, projectPath: string | null, task: Task): Promise<string | null> {
  if (!task.worktree_path) return null;
  const baseBranch = task.resolved_base_branch || task.base_branch
    || (projectPath ? resolveProjectDefaultBaseBranch(context, projectPath) : 'main');
  const work = await readWorktreeWork(task.worktree_path, baseBranch);
  if (work === null || work.commitsNotOnBase === null) {
    return `your "No changes needed" line moved nothing, because this branch could not be read against ${baseBranch}`;
  }
  const facts: string[] = [];
  if (work.commitsNotOnBase > 0) facts.push(`${work.commitsNotOnBase} ${work.commitsNotOnBase === 1 ? 'commit' : 'commits'} that ${baseBranch} does not have`);
  if (work.uncommittedFiles > 0) facts.push(`${work.uncommittedFiles} uncommitted ${work.uncommittedFiles === 1 ? 'file' : 'files'}`);
  if (facts.length === 0) return null;
  return `your "No changes needed" line moved nothing, because this branch has ${facts.join(' and ')}. Remove what is not needed and end on that line again, or finish the step`;
}

/** The run log's line for a yes that stops the card, which is how a visit's first one is told from the rest. */
const STOPPED_FOR_A_PERSON_DETAIL = 'Finished what it can do alone. Only a person moves this card on.';

/** The step's answer when a no-change line's held move goes ahead with no line in the reply. */
const HELD_NO_CHANGES_RELEASED_REASON = 'The agent said no change was needed when its move was held, and the background work that held it has ended.';

/**
 * Does this task's turn end get a workflow step check? Cheap: one row read.
 */
export function workflowStepApplies(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): boolean {
  if (!task.workflow_id) return false;
  try {
    return workflowOfTask(task, projectId)?.state === 'running';
  } catch (error) {
    // A home that cannot be read answers no: the turn end gets no step check, recovery
    // forgets the task, and the workflow stops on it with no stall notice.
    workflowEngineReporter.report(error, { tags: { stage: 'step_applies_read' } });
    return false;
  }
}

/** The column's exit rows for this task, read now (`columnExitRows`). */
function exitRowsForTask(
  repos: ReturnType<typeof getProjectRepos>,
  columns: readonly Swimlane[],
  column: Swimlane,
  task: Task,
  conditionHoldOf?: (row: ColumnAutomation) => StepExitConditionHold | undefined,
): StepExitRow[] {
  return columnExitRows(repos.automations.getForTrigger(column.id, 'turn_end'), columns, column, routeOf(task), conditionHoldOf);
}

/** A row's Condition answer, as the turn-end pass got it: the part the step reads. */
export type RowConditionAnswer = Pick<RunConditionAnswer, 'met' | 'reason'>;

/**
 * What a forward row's Agent evaluation makes of this turn end, for the step
 * (`StepExitRow.conditionHold`). A row with no Condition, or whose Condition
 * answered yes on this pass, holds nothing.
 *
 * - Answered no on this pass: held, with the answer. The row skipped, so the
 *   step must not move the task in its place, and it asks nothing again.
 * - Not asked on this pass (a resume's catch-up, recovery, a check that could
 *   not run, a row added since), while the runner would still ask it at this
 *   task's next turn end in this column: held. The step nudges, and the turn
 *   that answers runs the row, which asks its Condition itself.
 * - Not asked, and the runner never will this visit (its Frequency is spent, it
 *   already ran, or its Task lines leave this task out): not held. The step
 *   stands in for a row that can no longer move the task, as it always has, or
 *   the card could never leave the column.
 *
 * These three are the runner's own gates on a pending row (`pending` in
 * `turn-end-runner.ts`), and a gate added there belongs here too, or the step
 * holds on a row the runner never asks. Its `canColumnRun` gate is applied
 * before this, since `columnExitRows` leaves out a row the column cannot run.
 * Its other two never leave a forward exit row out: a Move to column row is
 * always registered, and a workflow task cannot switch its automations off.
 */
function conditionHoldResolver(
  repos: ReturnType<typeof getProjectRepos>,
  task: Task,
  column: Swimlane,
  answers: ReadonlyMap<string, RowConditionAnswer> | undefined,
): (row: ColumnAutomation) => StepExitConditionHold | undefined {
  // Read once, on the first row that needs it. A task with no recorded visit
  // reads null, so a flag marks the read rather than `??=`.
  let visitStartedAt: string | null = null;
  let visitRead = false;
  return (row) => {
    if (!hasCondition(row)) return undefined;
    const answer = answers?.get(row.id);
    if (answer) return answer.met ? undefined : { kind: 'not-met', rowName: row.name, reason: answer.reason };
    if (!rowMatchesTaskFilter(row, task)) return undefined;
    if (frequencyLimitReason(row, repos.automationRuns, task.id) !== null) return undefined;
    if (!visitRead) {
      visitStartedAt = repos.taskMoves.visitStartedAt(task.id, column.id);
      visitRead = true;
    }
    if (repos.automationRuns.hasRunSince(row.id, task.id, visitStartedAt)) return undefined;
    return { kind: 'unasked', rowName: row.name };
  };
}

export async function runWorkflowStep(
  context: IpcContext,
  input: {
    payload: TurnEndedPayload;
    columnId: string;
    signal: AbortSignal;
    /** The agent's final reply: what the turn-end rows already read, or read now. */
    readAgentReply: () => Promise<string | null>;
    /**
     * Judge a turn whose end was reported held: only background work it left
     * keeps the session thinking (`SessionManager.isTurnHeldByBackgroundWork`).
     */
    acceptHeld?: boolean;
    /**
     * The step's move was held at an earlier turn end of this visit, judged
     * done then. Move now, with no check: the reply is the agent's answer to
     * the nudge about its background work, which need not repeat its exit line.
     * Only a `Needs owner:` line in it still stops the move. A no-change line's
     * move (`'no-changes'`) checks the branch again: the agent may have committed.
     */
    releaseHeldMove?: 'step' | 'no-changes';
    /**
     * The column's row Condition answers the turn-end pass got for this turn,
     * keyed by automation id. A forward row whose Text match the reply matches
     * and whose Condition answered no here is no exit (`conditionHoldResolver`).
     * Absent on a pass that ran no rows: a resume's catch-up, recovery.
     */
    rowConditionAnswers?: ReadonlyMap<string, RowConditionAnswer>;
  },
): Promise<WorkflowStepResult | 'newer-turn' | undefined> {
  const { payload } = input;
  const current = (): { task: Task; column: Swimlane } | null => {
    const repos = getProjectRepos(context, payload.projectId);
    const task = repos.tasks.getById(payload.taskId);
    if (!task || task.archived_at || !task.workflow_id) return null;
    if (task.session_id !== payload.sessionId || task.swimlane_id !== input.columnId) return null;
    const column = repos.swimlanes.getById(task.swimlane_id);
    return column ? { task, column } : null;
  };

  /**
   * Where the turn this step judges stands: still the session's latest and
   * over (idle, or held by background work for a held pass), still the latest
   * but not over, or overtaken by newer work.
   */
  const turnState = (): 'settled' | 'busy' | 'newer-turn' => {
    if (!context.sessionManager.isLatestTurn(payload.sessionId, payload.workSerial)) return 'newer-turn';
    // The step judges a finished turn, never a running one or a permission
    // prompt. A held turn end is finished: its agent's Stop landed.
    return isTurnSettled(context.sessionManager, payload.sessionId, { acceptHeld: input.acceptHeld }) ? 'settled' : 'busy';
  };

  const subject = current();
  if (!subject || !workflowStepApplies(subject.task, payload.projectId)) return;
  const before = turnState();
  if (before === 'newer-turn') return before;
  if (before === 'busy') return;

  const agentReply = await input.readAgentReply();
  if (input.signal.aborted) return;
  const { task, column } = subject;
  const repos = getProjectRepos(context, payload.projectId);
  const route = describeStepRoute(columnsOnSameBoard(repos.swimlanes.listAll(), column.id), task, column.id);
  const projectPath = context.projectRepo.getById(payload.projectId)?.path ?? null;
  const deps = conditionCheckDeps(context, projectPath);
  const call: ConditionCheckCall = { projectId: payload.projectId, taskId: task.id, swimlaneId: column.id, job: 'workflow_step' };
  const ask = (rows: ConditionPromptRow[]): ConditionPromptInput => ({
    task: { title: task.title, description: task.description, labels: task.labels, prUrl: task.pr_url, prState: task.pr_state, prMergeReadiness: task.pr_merge_readiness },
    column: column.name,
    trigger: 'turn_end',
    move: null,
    agentReply,
    rows,
  });
  const result = (verdict: WorkflowStepVerdict, reason: string | null, extra: Pick<WorkflowStepResult, 'firstThisVisit' | 'blockers' | 'heldMoveTo' | 'heldNoChanges' | 'finalLine'> = {}): WorkflowStepResult => (
    { verdict, reason, workSerial: payload.workSerial, ...extra }
  );
  const record = (row: {
    met: boolean | null;
    reason: string | null;
    detail: string;
    backgroundCallId?: string | null;
    unjudgedStatus?: Extract<AutomationRunStatus, 'failed' | 'skipped'>;
  }): void => {
    try {
      repos.automationRuns.recordWorkflowStep({ taskId: task.id, swimlaneId: column.id, workflowId: task.workflow_id!, ...row });
    } catch (error) {
      // The row marks this reply as judged and latches the once-a-visit notices: without
      // it the same reply is judged and paid for again, and a notice repeats.
      workflowEngineReporter.report(error, { tags: { stage: 'step_record' } });
      console.warn('[WORKFLOW] Could not record the step check:', error);
    }
  };

  /**
   * After a check, which takes a while: act only if the turn it judged is
   * still the latest, the task is still in the column and the workflow still
   * running. A Pause pressed meanwhile stops the move.
   */
  const settled = (): { task: Task } | 'newer-turn' | null => {
    const after = current();
    if (!after || after.column.id !== column.id) return null;
    if (!workflowStepApplies(after.task, payload.projectId)) return null;
    const afterCheck = turnState();
    if (afterCheck === 'newer-turn') return afterCheck;
    if (afterCheck === 'busy') return null;
    return { task: after.task };
  };

  // The agent's own word that only the owner can settle it: the one wait that
  // stops a workflow task and notifies the owner. Read in code, so it costs no
  // check and no check can overrule it.
  const ownerQuestion = needsOwnerQuestion(agentReply);
  if (ownerQuestion !== null) {
    // The reply read can take a while: a turn the user started meanwhile, a
    // move or a Pause owns what happens next, as after a check.
    const afterRead = settled();
    if (afterRead === null) return;
    if (afterRead === 'newer-turn') return afterRead;
    const waitingReason = ownerQuestion || 'the agent needs the owner to decide something.';
    record({ met: false, reason: null, detail: `Waiting on you: ${waitingReason}` });
    return result('waiting', waitingReason);
  }

  // The agent's word that the task needs no change, read in code as the owner
  // line is. It stands only if the branch agrees, and no check can overrule it.
  const noChangesWhy = noChangesReason(agentReply)
    ?? (input.releaseHeldMove === 'no-changes' ? HELD_NO_CHANGES_RELEASED_REASON : null);
  if (noChangesWhy !== null) {
    const blocker = await noChangesBlocker(context, projectPath, task);
    if (input.signal.aborted) return;
    const afterBranchRead = settled();
    if (afterBranchRead === null) return;
    if (afterBranchRead === 'newer-turn') return afterBranchRead;
    if (blocker !== null) {
      record({ met: false, reason: blocker, detail: `Not done yet: ${blocker}` });
      return result('stopped', blocker, { blockers: [] });
    }
    return moveOn({ met: true, reason: noChangesWhy }, null, afterBranchRead.task, columnsOnSameBoard(repos.swimlanes.listAll(), column.id), { noChanges: true });
  }

  if (input.releaseHeldMove) {
    const afterRead = settled();
    if (afterRead === null) return;
    if (afterRead === 'newer-turn') return afterRead;
    return moveOn({ met: true, reason: HELD_MOVE_RELEASED_REASON }, null, afterRead.task, columnsOnSameBoard(repos.swimlanes.listAll(), column.id));
  }

  // Read before the check, whose question it decides. The answer below reads
  // the rows again, so a column added or renamed during the check counts. A
  // person's gate by its rows and the task's own Wait ask the same question.
  const waits = waitsAt(task, column, exitRowsForTask(repos, columnsOnSameBoard(repos.swimlanes.listAll(), column.id), column, task));
  const outcome = await checkAutomationConditions(
    deps,
    ask([{ automationId: WORKFLOW_STEP_CHECK_ID, name: 'Step done', condition: workflowStepCondition(column, route, { waits }) }]),
    { signal: input.signal },
    call,
  );
  if (input.signal.aborted) return;
  const after = settled();
  if (after === null) return;
  if (after === 'newer-turn') return after;

  if (!outcome.ok) {
    // The task moved on, and the move owns what happens next.
    if (outcome.cause === 'stopped') return;
    const detail = `The step check could not run: ${outcome.reason}`;
    if (outcome.cause === 'unavailable') {
      // No Automation agent: a human gate. Said once a visit, not at every
      // turn end of a long chat.
      const visitStartedAt = repos.taskMoves.visitStartedAt(task.id, column.id);
      const firstThisVisit = !repos.automationRuns.hasWorkflowStepDetailSince(task.id, column.id, visitStartedAt, detail);
      if (firstThisVisit) record({ met: null, reason: outcome.reason, detail, unjudgedStatus: 'skipped' });
      return result('human-gate', outcome.reason, { firstThisVisit });
    }
    record({ met: null, reason: outcome.reason, detail, backgroundCallId: outcome.callId ?? null, unjudgedStatus: 'failed' });
    return result('check-failed', outcome.reason);
  }

  const checked = outcome.answers.get(WORKFLOW_STEP_CHECK_ID) ?? { met: false, reason: 'No answer.' };
  // Read after the check, so a column added or renamed during it counts, and
  // only on a yes: a no never moves the task. The exit rows and the move share it.
  const columns = checked.met ? columnsOnSameBoard(repos.swimlanes.listAll(), column.id) : [];
  // The column's own exit rows outrank the check's yes: a reply none of them
  // moves forward is not done, whatever the check made of it. Nor is one only
  // a forward row its Agent evaluation holds matches (`conditionHoldResolver`).
  // The Wait is asked again too (`waitsAt`, the wording's own predicate): one
  // the user set during the check counts.
  const exitRows = checked.met
    ? exitRowsForTask(repos, columns, column, after.task, conditionHoldResolver(repos, after.task, column, input.rowConditionAnswers))
    : [];
  const exits = checked.met
    ? stepExitVerdict(column, exitRows, agentReply, { waits: waitsAt(after.task, column, exitRows) })
    : null;
  const answer = exits && !exits.accepted ? { ...checked, met: false, reason: exits.reason } : checked;
  // The call that gave this answer: a retry's, when the first reply skipped it.
  const answerCallId = answer.callId ?? outcome.callId;
  if (!answer.met) return judgeWhyNotDone();
  if (exits?.accepted && exits.stopsHere) return stopForAPerson();
  return moveOn(answer, answerCallId ?? null, after.task, columns);

  /**
   * Done: move the task to the next column on its route, or straight to Done
   * for a no-change line, unless background work holds the move.
   */
  async function moveOn(
    answer: { met: boolean; reason: string | null },
    answerCallId: string | null,
    afterTask: Task,
    columns: Swimlane[],
    options: { noChanges?: boolean } = {},
  ): Promise<WorkflowStepResult | 'newer-turn' | undefined> {
    const noChanges = options.noChanges === true;
    const next = noChanges ? doneColumn(columns) : nextOnRoute(columns, afterTask, column.id);
    if (!next) {
      record({ met: true, reason: answer.reason, detail: 'Done, with nowhere left to go on this board.', backgroundCallId: answerCallId });
      return result('done', answer.reason);
    }
    const held = heldMoveReason(context, payload.sessionId);
    if (held) {
      record({ met: true, reason: answer.reason, detail: `Step done. ${held}`, backgroundCallId: answerCallId });
      return result('move-held', answer.reason, { heldMoveTo: next.name, ...(noChanges ? { heldNoChanges: true } : {}) });
    }
    // Recorded once the move has an outcome, so the log never says a task moved
    // when the move was refused. Either way the row marks this reply as judged.
    try {
      await handleTaskMove(
        context,
        { taskId: task.id, targetSwimlaneId: next.id },
        'workflow',
        payload.projectId,
        projectPath,
        // The step runs inside the turn-end group, which its own move must not stop.
        { moveReason: 'Step done', fromTurnEndGroup: true },
      );
    } catch (error) {
      // Paused while the move waited for the task lock, which then refused the
      // workflow's own move: the Pause working, as `settled` reads one pressed
      // during the check. Nothing is recorded, so the reply is judged again
      // after Resume.
      if (!workflowStepApplies(task, payload.projectId)) return;
      // A done step whose move fails leaves the task in its column: recovery retries
      // the move on its schedule, and a failure that repeats ends in a stall.
      workflowEngineReporter.report(error, { tags: { stage: 'step_move' } });
      const message = error instanceof Error ? error.message : String(error);
      record({ met: true, reason: answer.reason, detail: `Step done, but the move to ${next.name} failed: ${message}`, backgroundCallId: answerCallId });
      // Logged here, not thrown: the caller retries the move on recovery's schedule.
      console.error(`[WORKFLOW] Task ${task.id.slice(0, 8)}'s step was done, but its move to ${next.name} failed:`, error);
      return result('move-failed', `the move to ${next.name} failed: ${message}`);
    }
    // A move a newer one superseded returns without moving the task.
    if (repos.tasks.getById(task.id)?.swimlane_id !== next.id) {
      record({ met: true, reason: answer.reason, detail: `Step done, but the task was moved elsewhere before it reached ${next.name}.`, backgroundCallId: answerCallId });
      return result('done', answer.reason);
    }
    const movedDetail = noChanges
      ? 'The agent said no change was needed, and the branch agrees, so the task moved to Done.'
      : next.role === 'done' ? 'Step done. The route is finished, so the task moved to Done.' : `Step done. Moved on to ${next.name}.`;
    record({ met: true, reason: answer.reason, detail: movedDetail, backgroundCallId: answerCallId });
    return result('done', answer.reason);
  }

  /**
   * The agent has finished what it can do alone in a column only a person moves
   * a task on from. The wait on the owner, told once a visit: a person can keep
   * talking to the agent here, and each turn is judged again.
   */
  function stopForAPerson(): WorkflowStepResult {
    const visitStartedAt = repos.taskMoves.visitStartedAt(task.id, column.id);
    const firstThisVisit = !repos.automationRuns.hasWorkflowStepDetailSince(task.id, column.id, visitStartedAt, STOPPED_FOR_A_PERSON_DETAIL);
    record({ met: true, reason: answer.reason, detail: STOPPED_FOR_A_PERSON_DETAIL, backgroundCallId: answerCallId ?? null });
    return result('waiting', `the agent has finished what it can do in ${column.name}, so move the card on when it is ready.`, { firstThisVisit });
  }

  /**
   * Not done. Work of the agent's own still open by its hook events is still
   * working, with no second call. Anything else is a stall the caller nudges,
   * and a second ask names what the reply says it is stuck on, so the nudge can
   * aim at it. A turn that wrote no reply named nothing (a failed turn, a crash
   * mid-tool), so it is a plain stall, with no second call either.
   */
  async function judgeWhyNotDone(): Promise<WorkflowStepResult | 'newer-turn' | undefined> {
    const notDone = answer.reason ?? 'the agent is not finished.';
    const stillRunning = openBackgroundWork(context, payload.sessionId);
    if (stillRunning) {
      record({ met: false, reason: answer.reason, detail: `Not done yet, still working: ${stillRunning}.`, backgroundCallId: answerCallId });
      // The line it was judged on, so a wake that only repeats it pays for no second check.
      return result('working', answer.reason, { finalLine: finalMatchLine(agentReply) });
    }
    if (!agentReply?.trim()) {
      record({ met: false, reason: answer.reason, detail: `Not done yet: ${notDone}`, backgroundCallId: answerCallId });
      return result('stopped', answer.reason, { blockers: [] });
    }
    const blockerRows = workflowBlockerConditions(column, taskBaseBranch(task));
    const why = await checkAutomationConditions(deps, ask(blockerRows.map((row) => ({
      automationId: `${WORKFLOW_BLOCKER_ROW_ID_PREFIX}${row.blocker}`,
      name: `Blocker: ${row.blocker}`,
      condition: row.condition,
    }))), { signal: input.signal }, call);
    if (input.signal.aborted) return;
    const afterWhy = settled();
    if (afterWhy === null) return;
    if (afterWhy === 'newer-turn') return afterWhy;
    // A blocker check that could not run still leaves a stall to nudge: the
    // general nudge, rather than no nudge at all.
    const blockers = why.ok
      ? blockerRows.filter((row) => why.answers.get(`${WORKFLOW_BLOCKER_ROW_ID_PREFIX}${row.blocker}`)?.met).map((row) => row.blocker)
      : [];
    if (!why.ok && why.cause === 'stopped') return;
    const named = blockers.length > 0 ? ` Stuck on: ${blockers.join(', ')}.` : '';
    record({ met: false, reason: answer.reason, detail: `Not done yet: ${notDone}${named}`, backgroundCallId: answerCallId });
    return result('stopped', answer.reason, { blockers });
  }
}
