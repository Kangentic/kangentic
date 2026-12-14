import type { IpcContext } from '../ipc-context';
import type { Task } from '../../../shared/types';
import type { SessionRepository } from '../../db/repositories/session-repository';
import type { TaskRepository } from '../../db/repositories/task-repository';
import type { CommandVerifier, InjectionReport } from '../../transition-engine/terminal-submit-scheduler';
import { owedMessagesOf, type OwedMessage } from '../../transition-engine/owed-messages';
import { deliverAgentMessageInBackground } from '../../automations/turn-end/agent-message-delivery';
import { revisingSentRun } from '../../automations/sent-message-runs';
import { reportAutoCommandOutcome } from './auto-command-outcome';
import { getProjectRepos } from './project-repos';

/**
 * Keep `messages` on a queued session's record, after any it already owes in
 * that column, so a pause, a quit or a crash before its agent starts does not
 * lose them (`owed-messages.ts`). True when the record owes them now; a session
 * that is running owes nothing, since the messages are being typed at it.
 */
export function oweMessagesWhileQueued(
  context: IpcContext,
  sessionRepo: Pick<SessionRepository, 'findByAnyId' | 'markMessagesOwed'>,
  input: { sessionId: string; swimlaneId: string; messages: ReadonlyArray<OwedMessage> },
): boolean {
  if (input.messages.length === 0) return false;
  if (context.sessionManager.getSession(input.sessionId)?.status !== 'queued') return false;
  const alreadyOwed = owedMessagesOf(sessionRepo.findByAnyId(input.sessionId), { swimlane_id: input.swimlaneId });
  return sessionRepo.markMessagesOwed(input.sessionId, input.swimlaneId, [...alreadyOwed, ...input.messages]);
}

/**
 * Whether a message's delivery ended with the message still owed: a pause took
 * its session out of the queue before any of it was typed, and the record keeps
 * it for the task's next start. Nothing was lost, so nothing is reported.
 *
 * A pause writes the record suspended before the delivery ends. A record in any
 * other state has no Resume to send the message, so that ending is real.
 */
export function isStillOwed(
  sessionRepo: Pick<SessionRepository, 'findByAnyId'>,
  report: InjectionReport,
  task: Pick<Task, 'swimlane_id'> | undefined,
): boolean {
  if (!task || report.textReachedAgent !== false) return false;
  const record = sessionRepo.findByAnyId(report.sessionId);
  return record?.status === 'suspended' && owedMessagesOf(record, task).length > 0;
}

/** Wrap a delivery's outcome handler so it hears nothing while the record still owes the message (`isStillOwed`). */
export function unlessStillOwed(
  sessionRepo: Pick<SessionRepository, 'findByAnyId'>,
  tasks: Pick<TaskRepository, 'getById'>,
  taskId: string,
  onOutcome: (report: InjectionReport) => void,
): (report: InjectionReport) => void {
  return (report) => {
    if (!isStillOwed(sessionRepo, report, tasks.getById(taskId))) onOutcome(report);
  };
}

/**
 * Send the messages a queued start owed, at the session that took its place.
 * They go after its opening, as they would have the first time.
 *
 * One at a time: a message for a fresh agent replaces the one still waiting to
 * be typed, so each is sent once the one before it has ended. A message that
 * ended with nothing typed means the task left or its agent is gone, so the
 * rest end the same way rather than wait on that agent in turn.
 */
export function deliverOwedMessages(
  context: IpcContext,
  sessionRepo: Pick<SessionRepository, 'findByAnyId'>,
  input: {
    projectId: string;
    taskId: string;
    sessionId: string;
    messages: ReadonlyArray<OwedMessage>;
    verifier: CommandVerifier | null;
  },
): void {
  if (input.messages.length === 0) return;
  const { tasks } = getProjectRepos(context, input.projectId);
  const task = tasks.getById(input.taskId);
  if (!task) return;
  const reportOutcome = (owed: OwedMessage, outcome: InjectionReport): void => {
    const reportToRow = revisingSentRun(
      () => getProjectRepos(context, input.projectId).automationRuns,
      owed.runId,
      (report) => reportAutoCommandOutcome(context, tasks, task, report, input.projectId),
    );
    unlessStillOwed(sessionRepo, tasks, input.taskId, reportToRow)(outcome);
  };
  const sendFrom = (index: number): void => {
    const owed = input.messages[index];
    if (!owed) return;
    deliverAgentMessageInBackground(context, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      message: owed.message,
      mode: owed.mode,
      verifier: input.verifier,
      freshlySpawned: index === 0,
      onOutcome: (report) => {
        reportOutcome(owed, report);
        if (report.outcome !== 'cancelled' && report.textReachedAgent !== false) {
          sendFrom(index + 1);
          return;
        }
        for (const unsent of input.messages.slice(index + 1)) {
          reportOutcome(unsent, {
            ...report,
            commands: [unsent.message],
            unconfirmedCommands: [unsent.message],
            discardedDraft: null,
            interruptedTurn: false,
            textReachedAgent: false,
          });
        }
      },
    });
  };
  sendFrom(0);
}
