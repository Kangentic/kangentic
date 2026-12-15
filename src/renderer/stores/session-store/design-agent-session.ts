import type { ActivityReason, ActivityState, Session } from '../../../shared/types';
import { isActive } from '../../../shared/activity-engine/activity-state';
import { isLiveSessionStatus } from '../../../shared/sessions/session-liveness';
import { isWorkingDesignAgent, waitsAfterItsTurn } from '../../../shared/sessions/session-owner';
import { findSessionForTask } from './session-index';
import type { SessionStore } from './types';

/** The task's running Design agent, or null. */
export function selectDesignAgentSession(sessions: readonly Session[], projectId: string, taskId: string): Session | null {
  return sessions.find((session) => (
    session.designAgentFor === taskId && session.projectId === projectId && isLiveSessionStatus(session.status)
  )) ?? null;
}

type ActivityMaps = Pick<SessionStore, 'sessions' | 'sessionActivity'>;

/**
 * Each task's running Design agent, kept per `sessions` array. Every board card asks on every
 * store write, and few boards run one, so a scan per card would cost cards times sessions.
 */
// hmr-safe: derived from the array it is keyed on.
const designAgentsBySessions = new WeakMap<readonly Session[], ReadonlyMap<string, Session>>();

function runningDesignAgents(sessions: readonly Session[]): ReadonlyMap<string, Session> {
  const known = designAgentsBySessions.get(sessions);
  if (known) return known;
  const byTaskId = new Map<string, Session>();
  for (const session of sessions) {
    if (session.designAgentFor && session.status === 'running') byTaskId.set(session.designAgentFor, session);
  }
  designAgentsBySessions.set(sessions, byTaskId);
  return byTaskId;
}

/** The session id of the task's Design agent while it works, or null. */
export function workingDesignAgentId(state: ActivityMaps, taskId: string): string | null {
  const designAgent = runningDesignAgents(state.sessions).get(taskId);
  if (!designAgent) return null;
  return isWorkingDesignAgent(designAgent, state.sessionActivity[designAgent.id]) ? designAgent.id : null;
}

/**
 * The session whose activity a task's marks and counts show (#1457): its own, or its Design
 * agent's once its own agent ended its turn and the Design agent still works. A permission
 * prompt shows whoever else works, because it blocks the task's agent.
 */
export function shownActivitySessionId(state: ActivityMaps, taskId: string, sessionId: string): string;
export function shownActivitySessionId(state: ActivityMaps, taskId: string, sessionId: string | undefined): string | undefined;
export function shownActivitySessionId(state: ActivityMaps, taskId: string, sessionId: string | undefined): string | undefined {
  const own = sessionId ? state.sessionActivity[sessionId] : undefined;
  // activity-state-ok: granular, a finished turn gives way to the Design agent and a prompt does not.
  if (own === 'permission' || isActive(own)) return sessionId;
  return workingDesignAgentId(state, taskId) ?? sessionId;
}

/** The session an in-app idle toast is about, and the state it is in. */
export interface IdleToastSubject {
  session: Session;
  state: ActivityState;
  reason: ActivityReason | undefined;
}

/**
 * Whom a session's activity change makes an idle toast for. A task's agent that ended its turn
 * waits while the Design agent works, so it raises none then, and the Design agent stopping
 * raises it instead. Main holds the desktop half the same way (`DesignAgentHold`).
 */
export function idleToastSubject(
  state: ActivityMaps & Pick<SessionStore, 'sessionActivityReason'>,
  sessionId: string,
  activity: ActivityState,
  reason: ActivityReason | undefined,
): IdleToastSubject | null {
  const session = state.sessions.find((candidate) => candidate.id === sessionId);
  if (!session) return null;
  if (!session.designAgentFor) {
    // activity-state-ok: granular, a prompt toasts whoever else works.
    const held = activity === 'idle' && workingDesignAgentId(state, session.taskId) !== null;
    return held ? null : { session, state: activity, reason };
  }
  // It pushes as it starts a turn and while it works too, and those end no wait.
  if (isActive(activity) || workingDesignAgentId(state, session.designAgentFor) !== null) return null;
  const own = findSessionForTask(state.sessions, session.designAgentFor);
  const ownActivity = own ? state.sessionActivity[own.id] : undefined;
  // A prompt raised its own toast when it opened.
  if (!own || !ownActivity || !waitsAfterItsTurn(own, ownActivity)) return null;
  return { session: own, state: ownActivity, reason: state.sessionActivityReason[own.id] };
}
