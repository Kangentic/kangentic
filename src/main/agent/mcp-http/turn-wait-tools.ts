import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { withProject, PROJECT_SELECTOR_DESCRIPTION, type McpToolResult } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';
import { resolveTask } from '../commands/task-resolver';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SentSessionMessageRepository } from '../../db/repositories/sent-session-message-repository';
import { resolveCallerTaskId } from './caller-task';
import type { SteeringToolDependencies } from './steering-tools';
import {
  TURN_WAIT_DEFAULT_TIMEOUT_MS,
  TURN_WAIT_MAX_TIMEOUT_MS,
  clampTurnWaitTimeout,
  waitForTurnEnd,
  type TurnWaitEngine,
  type TurnWaitResult,
  type TurnWaitTarget,
} from './turn-wait';

/**
 * `kangentic_wait_for_turn` (#1497): wait for a task's agent, or its Design
 * agent, to finish its turn, and say how it ended. One call replaces a loop
 * that polls saves or transcripts, and it reads main's activity engine, which
 * runs on the hooks a remote host relays too, so it holds on an SSH project.
 *
 * It needs the live session manager and the send coordinator, which
 * `CommandContext` does not carry, so it registers with the steering tools'
 * dependencies. It reads and changes nothing.
 */

export interface TurnWaitToolDependencies extends SteeringToolDependencies {
  engine: TurnWaitEngine;
}

function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text' as const, text }] };
}

const SECONDS = TURN_WAIT_MAX_TIMEOUT_MS / 1000;

/** One sentence on how the wait ended, then the reading as JSON. */
export function describeTurnWait(who: string, result: TurnWaitResult): string {
  const endedAt = result.turnEndedAt === null ? null : new Date(result.turnEndedAt).toISOString();
  let lead: string;
  switch (result.outcome) {
    case 'idle':
      lead = `${who} finished its turn${endedAt ? ` at ${endedAt}` : ''} and is idle.`;
      break;
    case 'permission':
      lead = `${who} is waiting on a question or a permission prompt for the owner.`;
      break;
    case 'exited':
      lead = `${who} exited.`;
      break;
    case 'not_running':
      lead = `${who} is not running, and no start or message is on its way to it.`;
      break;
    case 'timeout':
      lead = result.aborted
        ? `The wait for ${who} was cancelled.`
        : `${who} has not finished a turn yet${result.turnStarted ? ' (one is in progress)' : ' (no turn has started since the reference time)'}. Call again to keep waiting.`;
      break;
  }
  const reading = {
    outcome: result.outcome,
    state: result.state,
    sessionId: result.sessionId,
    turnEndedAt: endedAt,
    turnStarted: result.turnStarted,
    pendingSends: result.pendingSends,
    waitedMs: result.waitedMs,
  };
  return `${lead}\n${JSON.stringify(reading, null, 2)}`;
}

export function registerTurnWaitTools(
  server: McpServer,
  resolver: RequestResolver,
  dependencies: TurnWaitToolDependencies,
): void {
  const { coordinator, sessions, designAgent, callerSessionId, engine } = dependencies;

  server.registerTool(
    'kangentic_wait_for_turn',
    {
      description: `Wait until a task's agent, or its Design agent (agent: "design"), finishes its turn, and say how: "idle" (the turn ended), "permission" (it waits on a question or an approval from the owner), "exited", "not_running", or "timeout". Use it after kangentic_send_session_message instead of polling saves, transcripts or kangentic_list_sessions, which do not say whether the agent is still working. Only a turn that ends at or after \`since\` counts, so an agent that is idle because it has not started on your message keeps you waiting. Unset, \`since\` is when your newest message to that agent went in, or the call's own start. A message still on its way to the agent (its start, a held "idle" send, a paste) keeps the wait going. Waits at most ${SECONDS} s per call: call it again to keep waiting. Works on SSH projects. You cannot wait on your own turn.`,
      inputSchema: z.object({
        taskId: z.string().optional().describe('Task ID (numeric display ID like "42" or full UUID). With agent "design", leave it out to mean your own task.'),
        agent: z.enum(['task', 'design']).optional().describe('Which of the task\'s agents to wait on. "task" (default) is its own agent. "design" is its Design agent, which draws its designs.'),
        since: z.number().int().optional().describe('Epoch milliseconds. Only a turn that ends at or after this counts. Defaults to when your newest message to that agent went in, else the call\'s start.'),
        timeoutMs: z.number().int().positive().max(TURN_WAIT_MAX_TIMEOUT_MS).optional().describe(`Longest wait in ms (default ${TURN_WAIT_DEFAULT_TIMEOUT_MS}, at most ${TURN_WAIT_MAX_TIMEOUT_MS}).`),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, agent, since, timeoutMs, project }, extra) => withProject(resolver, project, async (context, resolved) => {
      const wantsDesign = agent === 'design';
      const callerTaskId = resolveCallerTaskId({ callerSessionId, sessions }) ?? null;
      const reference = taskId ?? (wantsDesign ? callerTaskId : null);
      if (!reference) {
        return errorResult(wantsDesign
          ? 'Name the task whose Design agent to wait on with taskId.'
          : 'Name the task whose agent to wait on with taskId.');
      }
      const task = resolveTask(new TaskRepository(context.getProjectDb()), reference);
      if (!task) return errorResult(`No task found for "${reference}". Use kangentic_list_tasks or kangentic_find_task to get a valid task ID.`);
      const who = `Task #${task.display_id}'s ${wantsDesign ? 'Design agent' : 'agent'}`;
      const designGateway = wantsDesign ? designAgent : undefined;
      if (wantsDesign && !designGateway) return errorResult(`${who} cannot be read here.`);

      // Messages to either agent go through the coordinator, so its two reads are shared.
      const sendReads: Pick<TurnWaitTarget, 'pendingSends' | 'lastEnteredAt'> = {
        pendingSends: (sessionId) => coordinator.pendingFor(sessionId),
        lastEnteredAt: (sessionId) => coordinator.lastEnteredAt(sessionId),
      };
      const target: TurnWaitTarget = designGateway
        ? {
          ...sendReads,
          currentSession: () => designGateway.liveSession(task.id),
          arriving: () => designGateway.arriving(resolved.projectId, task.id),
        }
        : {
          ...sendReads,
          currentSession: () => sessions.findLiveSessionByTaskId(task.id)?.id ?? null,
          arriving: () => false,
        };

      // Its turn cannot end while it sits in this call.
      const targetNow = target.currentSession();
      if (callerSessionId && targetNow === callerSessionId) {
        return errorResult('Refused: you cannot wait on your own turn, which cannot end while you wait. Wait on another agent.');
      }

      let referenceSince = since ?? null;
      if (referenceSince === null) {
        const messages = new SentSessionMessageRepository(context.getProjectDb());
        const landedAt = wantsDesign
          ? messages.newestLandedAt({ agent: 'design', taskId: task.id }, callerSessionId ?? null)
          : targetNow ? messages.newestLandedAt({ agent: 'task', sessionId: targetNow }, callerSessionId ?? null) : null;
        // The row is written once the paste proved it submitted, after the turn
        // it started may be under way or even over. The coordinator's Enter stamp
        // comes before that turn. Pastes into a session run one at a time and the
        // row follows its own Enter, so the stamp is never earlier than this
        // caller's Enter, and the earlier of the two is that Enter, or the row when
        // a later message went in after it.
        const enteredAt = targetNow ? coordinator.lastEnteredAt(targetNow) : null;
        referenceSince = landedAt === null ? Date.now() : Math.min(landedAt, enteredAt ?? landedAt);
      }

      const result = await waitForTurnEnd(engine, target, {
        since: referenceSince,
        timeoutMs: clampTurnWaitTimeout(timeoutMs),
        signal: extra.signal,
      });
      return textResult(describeTurnWait(who, result));
    }),
  );
}
