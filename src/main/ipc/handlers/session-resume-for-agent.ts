/**
 * An agent's resume of a paused task at the owner's request
 * (`kangentic_resume_task`): the Resume button's own path, `resumeTaskSession`,
 * with the caller's message in the resume's opening message.
 *
 * The message is held first and the resume claims it, with every other message
 * held for the task, into its opening (`claimHeldMessages`). So the log reads
 * `delivered_from_hold` and nothing goes twice. It never rides `resumePrompt`,
 * which would leave no record of who sent it.
 *
 * Only on the owner's request (`isOwnersCall`): a Command Terminal, a client
 * outside Kangentic, or a turn the owner started. Another agent acting on its
 * own is refused, so no agent wakes a task the owner paused.
 *
 * Every refusal is decided before anything is held, so a refused call leaves no
 * stray copy behind. Two refusals are this path's own, not the Resume button's:
 * a paused workflow and a workflow recovery. A person may bring back one task
 * of a paused workflow by hand; an agent may not.
 *
 * A remote project's task resumes on its host, as `resumeTaskSession` does for
 * the desktop's Resume. Nothing here reads a path.
 */
import { getProjectRepos } from '../helpers/project-repos';
import { notifySpawnBlocked } from '../helpers/task-git';
import { isHeldByWorkflow } from '../helpers/idle-pause-lift';
import { isUnderWorkflowRecovery } from '../../workflows/workflow-recovery-state';
import { isOwnersCall } from '../../automations/turn-end/owners-call';
import { isResumeInFlight } from './session-resume-controllers';
import { resumeTaskSession } from './session-resume';
import { isTaskPaused, resumeBlockReasonForTask, type ResumeBlockReason } from '../../../shared/sessions/session-resume-eligibility';
import { handOverHeldMessages, type HoldOutcome } from '../../held-messages/held-messages';
import { isShuttingDown } from '../../shutdown-state';
import type { IpcContext } from '../ipc-context';

export interface ResumeTaskForAgentInput {
  projectId: string;
  taskId: string;
  /** The calling session, from the MCP URL. Absent for a client outside Kangentic. */
  callerSessionId?: string;
  /**
   * Holds the caller's message for the task, called once every refusal has
   * passed and before the resume starts. Absent when the call carries none.
   */
  holdMessage?: () => HoldOutcome;
}

/** Why the resume was refused, for the answer to word. */
export type ResumeForAgentRefusal =
  | { reason: 'not_owner' }
  | { reason: 'column'; column: ResumeBlockReason }
  | { reason: 'not_paused' }
  | { reason: 'workflow_paused' }
  | { reason: 'workflow_recovery' }
  | { reason: 'hold_refused'; error: string };

export type ResumeTaskForAgentOutcome =
  | { kind: 'refused'; displayId: number; refusal: ResumeForAgentRefusal }
  /** A running agent that takes input: deliver to it directly. Nothing was held. */
  | { kind: 'live'; displayId: number; sessionId: string }
  /** The agent is back, with the held messages in its opening message. */
  | { kind: 'resumed'; displayId: number; held: boolean }
  /** The column is at its limit: the resume, or a start already waiting, is queued. */
  | { kind: 'queued'; displayId: number; held: boolean }
  /** A resume was already under way. The held message rides it. */
  | { kind: 'in_flight'; displayId: number; held: boolean }
  /** A Pause, a move or a newer resume took the task over. The message stays held. */
  | { kind: 'superseded'; displayId: number; held: boolean }
  /** The resume failed. The message stays held. */
  | { kind: 'failed'; displayId: number; held: boolean; error: string };

export async function resumeTaskForAgent(
  context: IpcContext,
  input: ResumeTaskForAgentInput,
): Promise<ResumeTaskForAgentOutcome> {
  const { projectId, taskId } = input;
  const { tasks, swimlanes } = getProjectRepos(context, projectId);
  const readTask = () => {
    const found = tasks.getById(taskId);
    if (!found) throw new Error(`No task ${taskId} in project ${projectId}`);
    return found;
  };
  const displayId = readTask().display_id;
  const refused = (refusal: ResumeForAgentRefusal): ResumeTaskForAgentOutcome => ({ kind: 'refused', displayId, refusal });

  if (!(await isOwnersCall(context.sessionManager, input.callerSessionId))) return refused({ reason: 'not_owner' });

  // Read again after the owner read, which can take two seconds.
  const task = readTask();
  const sessionManager = context.sessionManager;
  const liveSession = sessionManager.findLiveSessionByTaskId(task.id);
  if (liveSession && sessionManager.isWritable(liveSession.id)) {
    return { kind: 'live', displayId, sessionId: liveSession.id };
  }

  const column = resumeBlockReasonForTask({ task, laneRole: swimlanes.getById(task.swimlane_id)?.role });
  if (column) return refused({ reason: 'column', column });
  if (isHeldByWorkflow(task, projectId)) return refused({ reason: 'workflow_paused' });
  if (isUnderWorkflowRecovery(task.id)) return refused({ reason: 'workflow_recovery' });
  // A live row that takes no input yet is a start waiting for a slot (queued)
  // or one still coming up: the message rides it, as it does an in-flight resume.
  const waiting = liveSession?.status === 'queued';
  const inFlight = isStartComingUp(task.id, liveSession, false);
  if (!waiting && !inFlight && !isTaskPaused(sessionManager.listSessions(), task.id)) return refused({ reason: 'not_paused' });

  let held = false;
  if (input.holdMessage) {
    const hold = input.holdMessage();
    if (hold.status === 'refused') return refused({ reason: 'hold_refused', error: hold.error });
    held = true;
  }

  if (waiting) return { kind: 'queued', displayId, held };
  // Never abort a resume already under way: a person's Resume click, a phone's,
  // a workflow's, an open's. Its opening claims the held message when it builds
  // it. A message held after that is handed to the agent once the start
  // settles, as the owner's own send: an open's resume keeps held messages back
  // until a turn ends, and an agent resumed with nothing to do ends none.
  if (inFlight) {
    if (held) handOverWhenStartSettles(context, projectId, task.id);
    return { kind: 'in_flight', displayId, held };
  }

  try {
    const session = await resumeTaskSession(context, task.id, {
      projectId,
      startPath: 'agent',
      // The owner asked from a terminal and may be watching the board, not the
      // agent's answer: a failed start shows there as it does for a phone's.
      onFailed: (step, error, failedTask) => notifySpawnBlocked(context, failedTask, step, error, projectId, 'agent'),
    });
    if (!session) return { kind: 'superseded', displayId, held };
    if (session.status === 'queued') return { kind: 'queued', displayId, held };
    return { kind: 'resumed', displayId, held };
  } catch (error) {
    // report-ok: resumeTaskSession reports a failed worktree or agent start
    // itself (reportPreflightFailure) and runs onFailed. A refusal is an answer.
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'failed', displayId, held, error: message };
  }
}

/**
 * Whether the task's agent is still coming up: a resume in flight, or a live
 * row that is neither waiting for a slot nor taking input yet.
 */
function isStartComingUp(taskId: string, liveSession: { status: string } | undefined, writable: boolean): boolean {
  return isResumeInFlight(taskId) || (liveSession !== undefined && liveSession.status !== 'queued' && !writable);
}

/** How often, and for how long, a hold made during a start waits for it to settle. */
export const START_SETTLE_POLL_MS = 500;
export const START_SETTLE_WAIT_MS = 10 * 60 * 1000;

/**
 * Tasks with a hand-over waiting on their start. One wait per task: the
 * hand-over passes every message held for the task, so a later hold made
 * during the same start rides the wait already running.
 */
const tasksAwaitingStart = new Set<string>();

/**
 * Wait for the task's start in flight to settle, then hand its held messages
 * to the agent it brought up, marked as sent to that session so a hold an
 * open's resume set (`deferHeldUntilTurnEnd`) does not keep them back. The
 * paste waits for the agent's turn to settle, as every held hand-over does.
 *
 * Gives up quietly when the start ends with no agent that takes input (paused,
 * removed, still queued), or when the app is quitting: the message stays held
 * for the next start, which claims it. Bounded, since a worktree setup can run
 * for minutes but not forever.
 */
function handOverWhenStartSettles(context: IpcContext, projectId: string, taskId: string): void {
  if (tasksAwaitingStart.has(taskId)) return;
  tasksAwaitingStart.add(taskId);
  const deadline = Date.now() + START_SETTLE_WAIT_MS;
  const check = (): void => {
    try {
      if (!isShuttingDown()) {
        const session = context.sessionManager.findLiveSessionByTaskId(taskId);
        const writable = session !== undefined && context.sessionManager.isWritable(session.id);
        if (isStartComingUp(taskId, session, writable) && Date.now() < deadline) {
          setTimeout(check, START_SETTLE_POLL_MS);
          return;
        }
        if (session && writable) handOverHeldMessages(context, { projectId, taskId, sentToSession: session.id });
      }
    } catch (error) {
      // report-ok: the hand-over never throws (flushHeldIfLive logs its own
      // failure), so this is a closed project database; the message stays held
      // for the task's next start, which claims it.
      console.warn(`[resume-for-agent] Could not hand over held messages for task ${taskId.slice(0, 8)}:`, error);
    }
    tasksAwaitingStart.delete(taskId);
  };
  setTimeout(check, START_SETTLE_POLL_MS);
}
