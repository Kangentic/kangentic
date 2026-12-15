import { isActive } from '../activity-engine/activity-state';
import { isLiveSessionStatus } from './session-liveness';
import type { ActivityState, SessionStatus, ShellPaneOwner } from '../types';

/**
 * Who owns a live session, in one place.
 *
 * A task's agent runs under its task. A transient session runs under no task:
 * a Command Terminal (Ctrl+Shift+P), a workflow's own agent, or a shell pane
 * (#1302), a plain shell beside a task's or a Command Terminal's agent. The
 * last two are spawned transient so they inherit everything a Command Terminal
 * is already kept out of (the `sessions` table, whose `task_id` is a foreign key
 * to tasks, turn-end automations, desktop notifications, activity intervals,
 * idle toasts, the bottom panel's tabs). What a Command Terminal has that they
 * must NOT (a window slot, the title-bar count and tone, the Monitor's terminal
 * rows) is decided by `isCommandTerminalSession`, never by `transient` alone.
 */
export interface SessionOwnerFields {
  transient?: boolean;
  /** Set only on a workflow agent's session: the workflow it plans. */
  workflowId?: string | null;
  /** Set only on a shell pane's session: the task or Command Terminal it belongs to. */
  shellFor?: ShellPaneOwner | null;
  /**
   * Set only on a Design agent's session (#1370): the task whose Artifacts view it designs
   * for. It runs in the background with no terminal shown, under a made-up `taskId` of its own
   * so the task's spawns never drain it, and is tagged with this task so the task's reap ends
   * what it started.
   */
  designAgentFor?: string | null;
}

/** The Artifacts view's Design agent: hidden, transient, owned by a task it is not the agent of. */
export function isDesignAgentSession(session: SessionOwnerFields): boolean {
  return !!session.designAgentFor;
}

/**
 * Whether this session is a Design agent at work. Its task reads as working meanwhile (#1457):
 * the board's mark, the app badge and the idle notices all ask this one question.
 */
export function isWorkingDesignAgent(
  session: SessionOwnerFields & { status: SessionStatus },
  activity: ActivityState | undefined,
): boolean {
  return isDesignAgentSession(session) && session.status === 'running' && isActive(activity);
}

/**
 * Whether an agent finished its turn and waits on the owner. What a Design agent at work holds back
 * is told once this is true again: a prompt is not it, because a prompt is never held.
 */
export function waitsAfterItsTurn(session: { status: SessionStatus } | undefined, activity: ActivityState | undefined): boolean {
  return session?.status === 'running' && activity === 'idle';
}

/** A workflow's own agent (the Workflows view's agent pane). */
export function isWorkflowAgentSession(session: SessionOwnerFields): boolean {
  return !!session.workflowId;
}

/** A shell pane: a plain shell with no agent, owned by a task or a Command Terminal. */
export function isShellPaneSession(session: SessionOwnerFields): boolean {
  return !!session.shellFor;
}

/**
 * Whether a session runs outside the agent slot cap. A shell pane runs no agent. A Design agent
 * runs beside its task's agent, and as many run as the owner opens Artifacts views for: it never
 * waits in the queue and holds no slot another agent waits on.
 */
export function takesNoAgentSlot(session: SessionOwnerFields): boolean {
  return isShellPaneSession(session) || isDesignAgentSession(session);
}

/** A Command Terminal: transient, and neither a workflow's agent, a shell pane nor a Design agent. */
export function isCommandTerminalSession(session: SessionOwnerFields): boolean {
  return !!session.transient && !session.workflowId && !session.shellFor && !session.designAgentFor;
}

/** Whether a shell pane belongs to this owner. */
export function shellPaneOwnerMatches(left: ShellPaneOwner, right: ShellPaneOwner): boolean {
  if (left.kind === 'task') return right.kind === 'task' && right.taskId === left.taskId;
  return right.kind === 'command-terminal' && right.slot === left.slot;
}

interface ShellPaneSessionFields extends SessionOwnerFields {
  projectId: string;
  status: SessionStatus;
}

/**
 * The live shell of an owner in a project. Main asks it of its registry and the
 * renderer of its replica, so both agree on whether the owner has a shell.
 */
export function findLiveShellPaneSession<Row extends ShellPaneSessionFields>(
  sessions: readonly Row[],
  projectId: string,
  owner: ShellPaneOwner,
): Row | undefined {
  return sessions.find((session) =>
    !!session.shellFor
    && session.projectId === projectId
    && shellPaneOwnerMatches(session.shellFor, owner)
    && isLiveSessionStatus(session.status));
}

interface CommandTerminalSlotFields extends SessionOwnerFields {
  projectId: string;
  commandTerminalSlot?: string | null;
  status: SessionStatus;
}

/**
 * The live (running or queued) Command Terminal in a project's slot. Main asks
 * it of its registry and the renderer of its replica, so the two agree on
 * whether a slot is live.
 */
export function findLiveCommandTerminalSession<Row extends CommandTerminalSlotFields>(
  sessions: readonly Row[],
  projectId: string,
  slot: string,
): Row | undefined {
  return sessions.find((session) =>
    isCommandTerminalSession(session)
    && session.projectId === projectId
    && session.commandTerminalSlot === slot
    && isLiveSessionStatus(session.status));
}
