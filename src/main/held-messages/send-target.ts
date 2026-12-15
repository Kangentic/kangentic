import type { IpcContext } from '../ipc/ipc-context';

/** Where a message a person sends to a task's agent goes now. */
export type TaskSendTarget =
  | { kind: 'paste'; sessionId: string }
  | {
      kind: 'hold';
      /** The live session to hold it for (`HoldTaskMessageInput.sentToSession`). Undefined when the task has none. */
      sessionId: string | undefined;
      /** The session's shell runs and its agent is on its way, so it gets the message in a moment. */
      starting: boolean;
    };

/**
 * Whether a person's message is pasted into the task's agent or held
 * (`holdTaskMessage`). A shell takes input seconds before the agent in it does,
 * so a message for an agent that has not shown it started is held for that
 * session: pasted, it would be lost (DESKTOP-7P). An adapter with no start
 * signal never reads as pending, and is pasted into once its shell takes input.
 *
 * Asks for liveness, not `task.session_id`: a paused agent's id can outlive its
 * PTY. Call it in the same synchronous stretch as the hold, so the agent cannot
 * start in between.
 */
export function taskSendTarget(context: IpcContext, taskId: string): TaskSendTarget {
  const { sessionManager } = context;
  const sessionId = sessionManager.findLiveSessionByTaskId(taskId)?.id;
  if (sessionId === undefined || !sessionManager.isWritable(sessionId)) return { kind: 'hold', sessionId, starting: false };
  if (sessionManager.agentStartPending(sessionId)) return { kind: 'hold', sessionId, starting: true };
  return { kind: 'paste', sessionId };
}
