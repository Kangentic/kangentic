import type { IpcContext } from '../ipc/ipc-context';

/** Where a message a person sends to a task's agent goes now. */
export type TaskSendTarget =
  | { kind: 'paste'; sessionId: string }
  | {
      kind: 'hold';
      /** The live session to hold it for (`HoldTaskMessageInput.sentToSession`). Undefined when the task has none. */
      sessionId: string | undefined;
      /**
       * What the person is told once it is held. `sent`: the session's shell runs and its agent is on its way, so it
       * gets the message in a moment. `held`: the message waits for the task's next agent, or for a queued one.
       */
      outcome: 'sent' | 'held';
    };

/** What a send that cannot be held answers while the agent is still starting. Nothing was sent. */
export const AGENT_STARTING_REFUSAL = 'The agent is still starting. Try again in a moment.';

/**
 * Whether a person's message is pasted into the task's agent or held
 * (`holdTaskMessage`). A shell takes input seconds before the agent in it does,
 * so a message for an agent that has not shown it started is held for that
 * session: pasted, it would be lost (DESKTOP-7P). An adapter with no start
 * signal never reads as pending, and is pasted into once its shell takes input.
 *
 * Asks for liveness, not `task.session_id`: a paused agent's id can outlive its
 * PTY. An agent that starts between this and the hold still gets the message:
 * `holdTaskMessage` hands what it held to a live agent.
 */
export function taskSendTarget(context: IpcContext, taskId: string): TaskSendTarget {
  const { sessionManager } = context;
  const sessionId = sessionManager.findLiveSessionByTaskId(taskId)?.id;
  if (sessionId === undefined || !sessionManager.isWritable(sessionId)) return { kind: 'hold', sessionId, outcome: 'held' };
  if (sessionManager.agentStartPending(sessionId)) return { kind: 'hold', sessionId, outcome: 'sent' };
  return { kind: 'paste', sessionId };
}
