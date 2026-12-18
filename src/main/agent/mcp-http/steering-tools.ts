import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { withProject, PROJECT_SELECTOR_DESCRIPTION, type McpToolResult } from './handler-helpers';
import { MUTATING_ANNOTATIONS, READ_ONLY_ANNOTATIONS } from './annotations';
import type Database from 'better-sqlite3';
import { resolveTask } from '../commands/task-resolver';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { SentSessionMessageRepository } from '../../db/repositories/sent-session-message-repository';
import type { RequestResolver } from './project-resolver';
import type { SessionSendCoordinator, SessionSendDeliverWhen, SessionSendOutcome, SentMessageRecord, SentMessageStatus } from './session-send';
import type { HoldOutcome, HoldTaskMessageInput } from '../../held-messages/held-messages';
import type {
  ResumeForAgentRefusal, ResumeTaskForAgentInput, ResumeTaskForAgentOutcome,
} from '../../ipc/handlers/session-resume-for-agent';
import type { Task } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { DesignAgentGateway } from '../../artifacts/design-agent-send';
import {
  DESIGN_SEND_REFUSALS, SEND_FOR_EVALUATION_PARAMETER, designSendReply, sendAgentParameter, sendDescriptionLead, sendTaskIdParameter, type DesignRole,
} from '../../artifacts/design-roles';
import { resolveCallerTaskId } from './caller-task';
import { mcpToolReporter } from './tool-reporting';
import type { TurnWaitEngine } from './turn-wait';

/**
 * Steering tools: the write side of the session surface.
 *
 * Everything else under `mcp-http/` either reads a session or mutates the
 * board. These tools act on a RUNNING agent, so they live in their own file
 * rather than in `session-tools.ts`: they need main-process singletons
 * (SessionManager, TerminalSubmit) that `CommandContext` deliberately does not
 * carry, and they take those at registration time the way `browser-tools.ts`
 * does. `session-tools.ts` stays a pure `commandHandlers` consumer.
 */

/** The `SessionManager` lookups the tool layer needs to resolve a target and a caller. */
export interface SteeringSessionLookup {
  /** `cwd` is the session's worktree directory, which the browser tools use to
   *  derive an isolated lane's cookie-jar partition. */
  findLiveSessionByTaskId(taskId: string): { id: string; cwd: string } | undefined;
  getSessionTaskId(sessionId: string): string | undefined;
  /** A Command Terminal's slot, so its synthetic task id is never read as a task. */
  getCommandTerminalSlot?(sessionId: string): string | undefined;
  /** The name a project's live Command Terminal in a slot shows (the browser family's `list_panes`). */
  getCommandTerminalName?(projectId: string, slot: string): string | undefined;
  /** A Design agent's task (#1370), so its made-up task id is never read as a task. */
  getDesignAgentFor?(sessionId: string): string | undefined;
  getSessionProjectId(sessionId: string): string | undefined;
  /** Whether the session has a PTY to deliver into: running, not suspended, exited or still queued. */
  isWritable(sessionId: string): boolean;
}

/** `holdTaskMessage` (src/main/held-messages), bound to main's IPC context. */
export type HeldMessageHolder = (input: HoldTaskMessageInput) => HoldOutcome;

/** `resumeTaskForAgent` (src/main/ipc/handlers/session-resume-for-agent.ts), bound to main's IPC context. */
export type TaskResumer = (input: ResumeTaskForAgentInput) => Promise<ResumeTaskForAgentOutcome>;

export interface SteeringToolDependencies {
  coordinator: SessionSendCoordinator;
  sessions: SteeringSessionLookup;
  /** Holds a message for a task whose agent is not running. */
  holdTaskMessage: HeldMessageHolder;
  /** Resumes a paused task at the owner's request, for `kangentic_resume_task`. Absent only in tests. */
  resumeTask?: TaskResumer;
  /** Reaches a task's Design agent, for a send with `agent: "design"` (#1449). Absent only in tests. */
  designAgent?: DesignAgentGateway;
  /** Who is calling, which decides how the send describes itself (`design-roles.ts`). Unset reads as no Design agent set. */
  designRole?: DesignRole;
  /**
   * The authenticated caller's session id, parsed from the MCP URL path
   * (`/mcp/<projectId>/<sessionId>`). Undefined for a human-driven client or
   * any consumer of the legacy two-segment URL. Never required.
   */
  callerSessionId?: string;
  /** The activity engine's reads, for `kangentic_wait_for_turn` (#1497). Absent only in tests. */
  engine?: TurnWaitEngine;
}

function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/**
 * What the sending agent is told when its message is held.
 * docs/integrations/mcp-server/session-tools.md quotes it, so change both together.
 */
export function heldMessageReply(displayId: number): string {
  return `Held for task #${displayId}: no agent is running on it. It goes out when an agent starts or resumes there, `
    + 'and is cleared if the task moves to Done, To Do or Backlog, or is archived or deleted. '
    + 'Opening the task resumes a paused agent without sending it. '
    + `If the owner wants it delivered now, call kangentic_resume_task for task #${displayId}: it resumes the paused agent with this message in its opening message.`;
}

/**
 * What the caller of `kangentic_resume_task` is told, for every outcome but a
 * live agent's, which is the send's own answer.
 * docs/integrations/mcp-server/session-tools.md quotes these, so change both together.
 */
export function resumeTaskReply(outcome: Exclude<ResumeTaskForAgentOutcome, { kind: 'live' }>): string {
  const task = `task #${outcome.displayId}`;
  const yourMessage = (where: string): string => ('held' in outcome && outcome.held ? ` Your message ${where}.` : '');
  switch (outcome.kind) {
    case 'resumed':
      return `Resumed ${task}'s agent. `
        + (outcome.held ? 'Your message, and any other held for the task, is in its opening message. ' : 'Any message held for the task is in its opening message. ')
        + 'kangentic_get_session_messages_sent shows each one as delivered_from_hold once it lands.';
    case 'queued':
      return `The column of ${task} is at its agent limit, so its agent's start is queued and runs when a slot frees.`
        + yourMessage('is held and goes in that start\'s opening message');
    case 'in_flight':
      return `${task[0].toUpperCase()}${task.slice(1)}'s agent is already starting or resuming.`
        + yourMessage('is held and goes in its opening message, or to the agent once it is up and idle if that opening was already sent');
    case 'superseded':
      return `The resume of ${task} was cancelled: a Pause, a move or another resume took over.`
        + yourMessage('is still held for its next agent');
    case 'failed':
      return `The agent of ${task} did not resume: ${outcome.error}`
        + yourMessage('is still held for its next agent');
    case 'refused':
      return resumeRefusalReply(outcome.displayId, outcome.refusal);
  }
}

function resumeRefusalReply(displayId: number, refusal: ResumeForAgentRefusal): string {
  switch (refusal.reason) {
    case 'not_owner':
      return `Refused: only the owner resumes a paused task. Make this call from a Command Terminal, or in a turn the owner started by asking for it. Nothing was held. To leave a message for task #${displayId}'s next agent, use kangentic_send_session_message.`;
    case 'column':
      switch (refusal.column) {
        case 'todo':
          return `Refused: task #${displayId} is in To Do, where no agent runs. Move it to a column that starts an agent with kangentic_move_task. Nothing was held.`;
        case 'done':
          return `Refused: task #${displayId} is in Done. Move it out of Done with kangentic_move_task to work on it again. Nothing was held.`;
        case 'archived':
          return `Refused: task #${displayId} is archived. Restore it to the board to work on it again. Nothing was held.`;
      }
      break;
    case 'not_paused':
      return `Refused: task #${displayId} has no paused agent to resume. Its agent never started, or it ended. Starting one is a move: kangentic_move_task into a column that starts an agent. Nothing was held; kangentic_send_session_message holds a message for that agent.`;
    case 'workflow_paused':
      return `Refused: task #${displayId} is in a paused workflow, which holds its agent. Resume the workflow with kangentic_resume_workflow first. Nothing was held.`;
    case 'workflow_recovery':
      return `Refused: a workflow recovery is about to start task #${displayId}'s agent, and it owns that start. Nothing was held; kangentic_send_session_message holds a message that rides it.`;
    case 'hold_refused':
      return refusal.error;
  }
  return `Refused: task #${displayId} cannot be resumed.`;
}

export function registerSteeringTools(
  server: McpServer,
  resolver: RequestResolver,
  dependencies: SteeringToolDependencies,
): void {
  const { coordinator, sessions, holdTaskMessage, resumeTask, callerSessionId, designAgent } = dependencies;
  const designRole: DesignRole = dependencies.designRole ?? 'unset';

  /**
   * Persist the provenance of a sent message into the TARGET project's
   * database, resolved server-side from the authenticated URL segment so a
   * caller cannot supply, omit, or forge it.
   *
   * This is the only record that a turn arrived through the tool rather than being typed: the
   * delivered text carries no in-band marker. Caller ids are stored raw (not
   * resolved to a display id) because a cross-project caller is not resolvable
   * in this database, and a raw id keeps the row honest either way.
   */
  function makeSentMessageRecorder(targetContext: { getProjectDb: () => Database.Database }) {
    return (delivery: SentMessageRecord): void => {
      // Through the caller resolver: a Command Terminal's registry task id is
      // synthetic, and recording it would name a task that does not exist.
      const callerTaskId = resolveCallerTaskId({ callerSessionId: delivery.callerSessionId, sessions }) ?? null;
      const callerProjectId = delivery.callerSessionId
        ? sessions.getSessionProjectId(delivery.callerSessionId) ?? null
        : null;
      new SentSessionMessageRepository(targetContext.getProjectDb()).insert({
        session_id: delivery.targetSessionId,
        caller_session_id: delivery.callerSessionId ?? null,
        caller_task_id: callerTaskId,
        caller_project_id: callerProjectId,
        message: delivery.message,
        status: delivery.status,
        error: delivery.error ?? null,
      });
    };
  }

  /**
   * A taskId that names no task. A model sometimes writes the word where it means to leave the
   * field out: a live Haiku run sent `taskId: "null"` for its own task and was refused (#1449).
   */
  function namesNoTask(taskId: string | undefined): boolean {
    return taskId === undefined || ['', 'null', 'undefined', 'none'].includes(taskId.trim().toLowerCase());
  }

  /**
   * A message for a task's Design agent (#1449): the task's own agent asks for a design, and
   * the Design agent draws it. It goes one way. A running agent gets it now and the answer says
   * so; one that is not running is started, and the answer comes back at once while the message
   * waits for its input box. It is never held for a later agent.
   *
   * Only the task's own agent may send it (#1501): messages flow down, so a Command Terminal or
   * another task's agent asks the task's agent, which plans the task and briefs its Design agent.
   * `forEvaluation` lets an outside session through for a test or an evaluation run, and each such
   * send is logged so a misuse can be counted. It lifts that one refusal and no other. Owner notes
   * from the Artifacts view never come through here (`artifact-delivery.ts`).
   */
  async function sendToDesignAgent(
    context: { getProjectDb: () => Database.Database },
    project: { projectId: string },
    input: { taskId: string | undefined; message: string; deliverWhen: SessionSendDeliverWhen; forEvaluation: boolean },
  ): Promise<McpToolResult> {
    const callerTaskId = resolveCallerTaskId({ callerSessionId, sessions }) ?? null;
    const ownTask = namesNoTask(input.taskId);
    // The caller's own task lives in its own project, so another project's send names its task.
    const callerProjectId = callerSessionId ? sessions.getSessionProjectId(callerSessionId) ?? null : null;
    if (ownTask && callerTaskId && callerProjectId !== null && callerProjectId !== project.projectId) return errorResult(DESIGN_SEND_REFUSALS.otherProject);
    // With no taskId it is the caller's own task: the one send a task's agent makes about itself.
    const reference = ownTask ? callerTaskId : input.taskId;
    if (!reference) return errorResult(DESIGN_SEND_REFUSALS.noTask);
    const task = resolveTask(new TaskRepository(context.getProjectDb()), reference);
    if (!task) {
      return errorResult(
        `No task found for "${reference}". Use kangentic_list_tasks or kangentic_find_task to get a valid task ID`
        + `${callerTaskId ? ', or leave taskId out to mean your own task' : ''}.`,
      );
    }
    if (!designAgent || !designAgent.isSet(project.projectId)) return errorResult(DESIGN_SEND_REFUSALS.noneSet);
    // Ahead of To Do and Done: a sender outside the task never sends here, wherever the task is.
    const outsideTask = task.id !== callerTaskId;
    if (outsideTask && !input.forEvaluation) return errorResult(DESIGN_SEND_REFUSALS.notYourTask(task.display_id));
    const liftedForEvaluation = outsideTask && input.forEvaluation;
    const refusal = designAgent.refusal(project.projectId, task.id);
    if (refusal) return errorResult(refusal);
    // Counted when a design run is measured: a session outside the task briefed its Design agent.
    if (liftedForEvaluation) {
      console.log(`[DESIGN-AGENT] outside send for evaluation (task #${task.display_id}, session ${(callerSessionId ?? 'none').slice(0, 8)})`);
    }

    // The row keeps the sender's own words. A Design agent's session has no `sessions` row,
    // so the row is keyed on the task (`insertForDesignAgent`).
    const record = (status: SentMessageStatus, error?: string): void => {
      try {
        new SentSessionMessageRepository(context.getProjectDb()).insertForDesignAgent({
          taskId: task.id,
          message: input.message,
          status,
          error: error ?? null,
          caller_session_id: callerSessionId ?? null,
          caller_task_id: callerTaskId,
          caller_project_id: callerProjectId,
        });
      } catch (caught) {
        // The message is not undone for a log row that could not be written.
        mcpToolReporter.report(caught, { tags: { tool: 'kangentic_send_session_message', stage: 'design_record' } });
      }
    };

    const deliver = (): Promise<SessionSendOutcome> => designAgent.deliver(
      { projectId: project.projectId, taskId: task.id, message: input.message },
      (delivery) => coordinator.send({
        targetSessionId: delivery.sessionId,
        message: delivery.text,
        callerSessionId,
        deliverWhen: input.deliverWhen,
        recordSentMessage: (sent) => {
          if (sent.status === 'delivered' || sent.status === 'queued') delivery.landed();
          record(sent.status, sent.error);
        },
      }),
    );

    if (designAgent.isUp(task.id)) {
      let outcome: SessionSendOutcome;
      try {
        outcome = await deliver();
      } catch (error) {
        // A refusal is the Design agent's own reason: it is at a question, or its task moved on.
        if (!(error instanceof RefusalError)) throw error;
        return errorResult(`Task #${task.display_id}'s Design agent did not take the message. ${error.message}`);
      }
      if ('error' in outcome) return errorResult(outcome.error);
      return {
        content: [{ type: 'text' as const, text: designSendReply(task.display_id, outcome.status === 'queued' ? 'after_turn' : 'delivered') }],
      };
    }

    // A loop of sends to an agent that never comes up would start it over and over.
    if (!coordinator.reserveHoldSlot(`design:${task.id}`)) {
      return errorResult(
        `Rate limit: task #${task.display_id}'s Design agent has already been sent a burst of messages in the last few minutes. This ceiling exists to stop runaway send loops; wait for the window to roll off before sending again.`,
      );
    }
    void deliver().then(
      (outcome) => {
        // The coordinator wrote the row for its own refusal or failure.
        if ('error' in outcome) console.warn(`[DESIGN-AGENT] a message for task #${task.display_id} did not go in: ${outcome.error}`);
      },
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[DESIGN-AGENT] a message for task #${task.display_id} did not go in: ${reason}`);
        // The sender has its answer already, so the row is the one place this reaches it.
        record('failed', reason);
        if (!(error instanceof RefusalError)) {
          mcpToolReporter.report(error, { tags: { tool: 'kangentic_send_session_message', stage: 'design_start' } });
        }
      },
    );
    return { content: [{ type: 'text' as const, text: designSendReply(task.display_id, 'starting') }] };
  }

  /**
   * Deliver to a task's running agent. An explicit sessionId is not proof of
   * ownership: the coordinator's liveness check reads the GLOBAL PTY registry,
   * so a session belonging to another project would deliver successfully while
   * its provenance row silently vanished (the recorder writes into THIS
   * project's database, where no matching sessions row exists, and the
   * repository skips the insert). An unrecorded send is indistinguishable from
   * a human-typed turn, so fail closed instead.
   */
  async function deliverToLiveSession(
    context: { getProjectDb: () => Database.Database },
    resolved: { projectId: string; projectName: string },
    targetSessionId: string,
    message: string,
    deliverWhen: SessionSendDeliverWhen,
  ): Promise<McpToolResult> {
    const targetProjectId = sessions.getSessionProjectId(targetSessionId);
    if (targetProjectId && targetProjectId !== resolved.projectId) {
      return errorResult(
        `Session ${targetSessionId} belongs to a different project than "${resolved.projectName}". ` +
          'Pass `project` naming the session\'s own project so the send is recorded against it.',
      );
    }

    const outcome = await coordinator.send({
      targetSessionId,
      message,
      callerSessionId,
      deliverWhen,
      recordSentMessage: makeSentMessageRecorder(context),
    });

    if ('error' in outcome) {
      return errorResult(outcome.error);
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(outcome, null, 2) }],
    };
  }

  const sendLead = sendDescriptionLead(designRole);

  // --- kangentic_send_session_message ---
  server.registerTool(
    'kangentic_send_session_message',
    {
      description:
        (sendLead === '' ? '' : `${sendLead} `)
        + 'Send a message to another task\'s agent, exactly as if it had been typed into that session\'s input box. This is how one agent steers another: hand off a decision, unblock a stalled agent, answer a question a session is waiting on, or redirect work a newer decision superseded. Pair it with kangentic_get_session_events (watch for `idle` / `idle_hint`) and kangentic_get_transcript to see what the other agent is doing before and after you send. Identify the task with taskId; sessionId is optional. When the task has no running agent (paused, exited, still queued, or never started), the message is HELD for the task instead: it goes out in the opening message of the next agent that starts or resumes there, and is cleared if the task moves to Done, To Do or Backlog, or is archived or deleted. A task in Done holds nothing. Opening a task resumes a paused agent without sending what is held; when the owner wants a message at a paused agent now, kangentic_resume_task resumes it with the message in its opening message. The message is delivered VERBATIM - nothing is prepended, so the receiving agent sees exactly what you wrote and cannot tell it came from another agent. The one change: a held message that rides a resume command line under PowerShell or cmd.exe has each double quote turned into a single quote. Say who you are and why you are writing if that matters; provenance is recorded out-of-band in session_messages_sent, readable via kangentic_get_session_messages_sent. Delivery is not instant: it goes through the same bracketed-paste submit path a human paste uses, and takes longer when nobody has that session\'s terminal open. Pass `project` to steer a session in a different project.',
      inputSchema: z.object({
        taskId: z
          .string()
          .optional()
          .describe(sendTaskIdParameter(designRole)),
        agent: z
          .enum(['task', 'design'])
          .optional()
          .describe(sendAgentParameter(designRole)),
        sessionId: z
          .string()
          .optional()
          .describe('Optional Kangentic session UUID (sessions.id) from kangentic_list_sessions. With taskId it must be that task\'s session. Alone, it names the task through its session.'),
        message: z
          .string()
          .min(1)
          .describe('The message to deliver. Write it as a prompt addressed to the receiving agent, with enough context to act on alone - it lands in a session that cannot see your conversation.'),
        deliverWhen: z
          .enum(['now', 'idle'])
          .optional()
          .describe('For a running agent only. "now" (default) delivers immediately, like a human typing mid-turn: a busy agent picks it up when its current turn ends. "idle" holds the message until the target finishes its turn, then delivers - use it when the message would be misread mid-task. Returns "queued" instead of "delivered" when it holds. A message held for a task with no running agent goes into the next agent\'s opening message either way.'),
        forEvaluation: z
          .boolean()
          .optional()
          .describe(SEND_FOR_EVALUATION_PARAMETER),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, agent, sessionId, message, deliverWhen, forEvaluation, project }) => {
      // A Design agent only draws. It steers nobody, its own task's agent included, so the two
      // roles talk one way: the task's agent to the Design agent.
      if (callerSessionId && sessions.getDesignAgentFor?.(callerSessionId)) {
        return errorResult(DESIGN_SEND_REFUSALS.fromDesignAgent);
      }
      if (agent === 'design') {
        if (sessionId) return errorResult(DESIGN_SEND_REFUSALS.takesNoSession);
        return withProject(resolver, project, (context, resolved) => sendToDesignAgent(context, resolved, {
          taskId,
          message,
          deliverWhen: deliverWhen ?? 'now',
          forEvaluation: forEvaluation === true,
        }));
      }

      if (!taskId && !sessionId) {
        return errorResult('Provide taskId to identify the task to send to (sessionId is optional).');
      }

      return withProject(resolver, project, async (context, resolved) => {
        const taskRepository = new TaskRepository(context.getProjectDb());
        let task: Task | undefined;
        if (taskId) {
          task = resolveTask(taskRepository, taskId);
          if (!task) {
            return errorResult(`No task found for "${taskId}". Use kangentic_list_tasks or kangentic_find_task to get a valid task ID.`);
          }
        }

        // A session id names a task too: the live registry's, else its record
        // here (a paused or exited session). Given with a taskId, it must be
        // that task's own, or the send would go to a stranger.
        if (sessionId) {
          const sessionTaskId = sessions.getSessionTaskId(sessionId)
            ?? new SessionRepository(context.getProjectDb()).findByAnyId(sessionId)?.task_id;
          if (task && sessionTaskId !== undefined && sessionTaskId !== task.id) {
            const owner = taskRepository.getById(sessionTaskId);
            return errorResult(
              `Session ${sessionId} belongs to ${owner ? `task #${owner.display_id}` : 'a different task'}, not task #${task.display_id}. Pass that task's own session, or taskId alone.`,
            );
          }
          // An id that names no session at all is not the task's either. Going
          // on by taskId alone would report success for a session never used.
          if (task && sessionTaskId === undefined && !sessions.isWritable(sessionId)) {
            return errorResult(
              `Session ${sessionId} is not a session of task #${task.display_id} in "${resolved.projectName}". Pass taskId alone, or a session id from kangentic_list_sessions.`,
            );
          }
          if (!task && sessionTaskId !== undefined) task = taskRepository.getById(sessionTaskId);
        }

        // The agent to deliver to now: the given session when it is writable,
        // else the task's live one. Prefer the registry over task.session_id,
        // which is known to drift (reconcileTaskSessionRef exists to heal it),
        // and take the drift-prone column only when the registry does not say
        // its session now belongs to a different task: liveness alone is not
        // ownership, and a stale pointer would steer a stranger. Checked in the
        // same synchronous stretch as the coordinator's own check below, so the
        // two cannot disagree.
        let targetSessionId: string | undefined;
        if (sessionId && sessions.isWritable(sessionId)) {
          targetSessionId = sessionId;
        } else if (task) {
          const liveSession = sessions.findLiveSessionByTaskId(task.id);
          const fallbackSessionId = task.session_id ?? undefined;
          if (liveSession && sessions.isWritable(liveSession.id)) {
            targetSessionId = liveSession.id;
          } else if (
            fallbackSessionId
            && sessions.isWritable(fallbackSessionId)
            && (sessions.getSessionTaskId(fallbackSessionId) ?? task.id) === task.id
          ) {
            targetSessionId = fallbackSessionId;
          }
        }

        if (!targetSessionId) {
          // No agent is running on the task: hold the message for its next one.
          if (!task) {
            return errorResult(
              `Session ${sessionId} is not running and no task in "${resolved.projectName}" owns it, so there is nothing to hold the message for. Pass taskId, or use kangentic_list_sessions.`,
            );
          }
          const callerTaskId = resolveCallerTaskId({ callerSessionId, sessions });
          if (callerTaskId === task.id) {
            return errorResult(
              'Refused: a session cannot send a message to its own task. To continue your own work, just keep going - this tool is for steering a DIFFERENT task.',
            );
          }
          const heldTask = task;
          const held = holdTaskMessage({
            projectId: resolved.projectId,
            taskId: heldTask.id,
            message,
            callerSessionId: callerSessionId ?? null,
            callerTaskId: callerTaskId ?? null,
            callerProjectId: callerSessionId ? sessions.getSessionProjectId(callerSessionId) ?? null : null,
            // Taken only once the task can hold it, so sends a task refuses
            // (one in Done) never use up its window.
            admit: () => (coordinator.reserveHoldSlot(heldTask.id)
              ? null
              : `Rate limit: task #${heldTask.display_id} has already had a burst of messages held for it in the last few minutes. This ceiling exists to stop runaway send loops; wait for the window to roll off before sending again.`),
          });
          if (held.status === 'refused') return errorResult(held.error);
          return { content: [{ type: 'text' as const, text: heldMessageReply(held.displayId) }] };
        }

        return deliverToLiveSession(context, resolved, targetSessionId, message, deliverWhen ?? 'now');
      });
    },
  );

  // --- kangentic_resume_task ---
  server.registerTool(
    'kangentic_resume_task',
    {
      description:
        'Resume a task\'s PAUSED agent now, the way the owner\'s Resume button does, with your message in its opening message. Use it when the owner asks you to wake a paused task or to get a message to a paused agent now: kangentic_send_session_message only holds a message for a paused agent, and opening the task resumes the agent without sending what is held. Every message already held for the task rides the same opening message, once, and kangentic_get_session_messages_sent then shows each as delivered_from_hold. The owner\'s call only: from a Command Terminal, a client outside Kangentic, or a turn the owner started. Another task\'s agent acting on its own is refused. Refused for a task in To Do or Done, archived, in a paused workflow, or with no paused agent (one that never started or ended: starting one is a kangentic_move_task). A column at its agent limit queues the start and the answer says so. When the task\'s agent is already running, the message is delivered to it as kangentic_send_session_message would. A remote project\'s agent resumes on its host. Nothing is held when the call is refused.',
      inputSchema: z.object({
        taskId: z
          .string()
          .describe('Task ID (numeric display ID like "42" or full UUID) of the task whose paused agent to resume.'),
        message: z
          .string()
          .min(1)
          .optional()
          .describe('Optional message for the resumed agent, delivered VERBATIM in its opening message, after any message already held for the task. Write it as a prompt addressed to that agent, with enough context to act on alone.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, message, project }) => {
      if (callerSessionId && sessions.getDesignAgentFor?.(callerSessionId)) {
        return errorResult('Refused: a Design agent only draws. It resumes no task.');
      }
      if (!resumeTask) return errorResult('Resuming a task is not available yet: Kangentic is still starting. Try again in a moment.');
      return withProject(resolver, project, async (context, resolved) => {
        const task = resolveTask(new TaskRepository(context.getProjectDb()), taskId);
        if (!task) {
          return errorResult(`No task found for "${taskId}". Use kangentic_list_tasks or kangentic_find_task to get a valid task ID.`);
        }
        const callerTaskId = resolveCallerTaskId({ callerSessionId, sessions });
        if (callerTaskId === task.id) {
          return errorResult('Refused: a session cannot resume its own task. Your agent is the one running there; just keep going.');
        }
        const outcome = await resumeTask({
          projectId: resolved.projectId,
          taskId: task.id,
          callerSessionId,
          ...(message ? {
            holdMessage: () => holdTaskMessage({
              projectId: resolved.projectId,
              taskId: task.id,
              message,
              callerSessionId: callerSessionId ?? null,
              callerTaskId: callerTaskId ?? null,
              callerProjectId: callerSessionId ? sessions.getSessionProjectId(callerSessionId) ?? null : null,
              admit: () => (coordinator.reserveHoldSlot(task.id)
                ? null
                : `Rate limit: task #${task.display_id} has already had a burst of messages held for it in the last few minutes. This ceiling exists to stop runaway send loops; wait for the window to roll off before sending again.`),
            }),
          } : {}),
        });
        if (outcome.kind === 'live') {
          if (!message) {
            return { content: [{ type: 'text' as const, text: `Task #${task.display_id}'s agent is already running. Nothing to resume.` }] };
          }
          return deliverToLiveSession(context, resolved, outcome.sessionId, message, 'now');
        }
        const text = resumeTaskReply(outcome);
        return outcome.kind === 'refused' || outcome.kind === 'failed'
          ? errorResult(text)
          : { content: [{ type: 'text' as const, text }] };
      });
    },
  );

  // --- kangentic_get_session_messages_sent ---
  server.registerTool(
    'kangentic_get_session_messages_sent',
    {
      description:
        'Read the log of messages sent INTO a session by another agent via kangentic_send_session_message. This is the debugging counterpart to that tool: it answers "did my message actually go through?" for every attempt, including the ones that never produced a turn. Each entry records the caller, the exact message text, and a status: "delivered" and "queued" produced a turn in the target\'s transcript; "refused" means a guard rejected it (the `error` field says which - self-send, a target sitting at a permission prompt, a session in another project, the hop-depth backstop, or the rate limit); "failed" means delivery was attempted and threw, or a queued message\'s target exited before it flushed, so whether a turn landed is genuinely unknown. A message sent while the task had no running agent reads "held" (no session yet) until its next agent got it ("delivered_from_hold", with that session) or the task moved to Done, To Do or Backlog first ("cleared"). Each entry\'s `agent` says which of the task\'s agents it was for: "task", or "design" for its Design agent, whose entries carry no session, so read them by taskId. Provide either taskId (covers every session the task has had and its held messages, which is usually what you want) or sessionId. Pass `project` to inspect a different project.',
      inputSchema: z.object({
        taskId: z
          .string()
          .optional()
          .describe('Task ID (numeric display ID like "42" or full UUID). Returns messages across ALL of the task\'s sessions, so a resumed or handed-off task still reports its full history.'),
        sessionId: z
          .string()
          .optional()
          .describe('Kangentic session UUID (sessions.id), to scope to one session. Mutually exclusive with taskId.'),
        status: z
          .enum(['delivered', 'queued', 'refused', 'failed', 'held', 'delivered_from_hold', 'cleared'])
          .optional()
          .describe('Only return attempts with this status. Use "failed" or "refused" to see just the ones that did not land cleanly, or "held" for the messages still waiting for the task\'s next agent.'),
        tail: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Return only the last N attempts (most recent). Default 100.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, sessionId, status, tail, project }) => {
      if (!taskId && !sessionId) {
        return errorResult('Provide either taskId or sessionId to identify whose messages to read.');
      }
      if (taskId && sessionId) {
        return errorResult('Provide taskId or sessionId, not both.');
      }

      return withProject(resolver, project, async (context) => {
        const repository = new SentSessionMessageRepository(context.getProjectDb());
        let messages;

        if (sessionId) {
          messages = repository.listForSession(sessionId);
        } else if (taskId) {
          const task = resolveTask(new TaskRepository(context.getProjectDb()), taskId);
          if (!task) {
            return errorResult(`No task found for "${taskId}". Use kangentic_list_tasks or kangentic_find_task to get a valid task ID.`);
          }
          messages = repository.listForTask(task.id);
        } else {
          return errorResult('Could not resolve a target.');
        }

        const filtered = status ? messages.filter((sent) => sent.status === status) : messages;
        const limit = tail ?? 100;
        const window = filtered.slice(-limit);

        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({
              total: filtered.length,
              returned: window.length,
              messages: window,
            }, null, 2),
          }],
        };
      });
    },
  );
}
