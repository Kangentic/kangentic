/**
 * The agent the Artifacts view's messages go to, and what it is doing. The view's agent bar and the
 * header's Artifacts button both read it here, so the two cannot disagree (#1509).
 */
import { useEffect, useState } from 'react';
import { isActive } from '../../../shared/activity-engine/activity-state';
import { designAgentChoice } from '../../../shared/artifacts/design-agent-choice';
import type { ActivityState, Session } from '../../../shared/types';
import { useConfigStore } from '../../stores/config-store';
import { localArtifactsKey, useLocalArtifactsStore, type ArtifactBuilding } from '../../stores/local-artifacts-store';
import { useSessionStore } from '../../stores/session-store';
import { selectDesignAgentSession } from '../../stores/session-store/design-agent-session';
import { findSessionForTask } from '../../stores/session-store/session-index';
import { agentWaitKind } from '../board/agent-wait';

/** How long a message the agent was handed counts as work before the agent reports any. */
const TAKING_UP_MS = 5_000;

/**
 * The running agent the view's messages go to: the Design agent when Settings names one, else
 * the task's own. A Design agent still running after the setting was cleared keeps its bar.
 */
export function selectArtifactAgentSession(
  sessions: readonly Session[], projectId: string, taskId: string, designAgent: string | null,
): Session | null {
  const designSession = selectDesignAgentSession(sessions, projectId, taskId);
  if (designSession || designAgent !== null) return designSession;
  const own = findSessionForTask(sessions, taskId);
  return own && own.status === 'running' && own.projectId === projectId ? own : null;
}

/**
 * A message from the view is on its way to this agent: it is still starting, or it has the
 * message and has not reported the turn yet. It sits at its input box the whole time, which
 * on its own reads as a wait on the person who just sent it something.
 */
function useMessageOnItsWay(projectId: string | null, taskId: string, sessionId: string | null): boolean {
  const taskKey = projectId === null ? null : localArtifactsKey(projectId, taskId);
  const sending = useLocalArtifactsStore((state) => taskKey !== null && Object.keys(state.sends).some((key) => key.startsWith(`${taskKey}:`)));
  const delivered = useLocalArtifactsStore((state) => (taskKey === null ? null : state.building[taskKey] ?? null));
  const [settled, setSettled] = useState<ArtifactBuilding | null>(null);
  useEffect(() => {
    if (!delivered) return;
    const timer = window.setTimeout(() => setSettled(delivered), Math.max(0, delivered.startedAt + TAKING_UP_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [delivered]);
  if (sessionId === null) return false;
  return sending || (delivered !== null && delivered !== settled && delivered.sessionId === sessionId);
}

export interface ArtifactAgentSession {
  session: Session | null;
  activity: ActivityState | undefined;
  /** A message from the view is on its way to it. */
  messageOnItsWay: boolean;
  /** It stopped at something only a person can answer: a question, an approval, or a start that met a sign-in. */
  waitsOnPerson: boolean;
}

/** The agent's running session and its state. Which agent takes a note at all is `view/artifact-agent.ts`. */
export function useArtifactAgentSession(projectId: string | null, taskId: string, designAgent: string | null): ArtifactAgentSession {
  const session = useSessionStore((state) => (
    projectId === null ? null : selectArtifactAgentSession(state.sessions, projectId, taskId, designAgent)
  ));
  const activity = useSessionStore((state) => (session ? state.sessionActivity[session.id] : undefined));
  // A Design agent whose setting was cleared keeps its bar, but the next message is the task agent's.
  const takesMessages = session !== null && Boolean(session.designAgentFor) === (designAgent !== null);
  const messageOnItsWay = useMessageOnItsWay(projectId, taskId, takesMessages ? session.id : null);
  // Whether a wait is open is the state's to say; the reason only names its kind.
  const waitsOnPerson = session !== null && (agentWaitKind(activity, undefined) !== null || session.startStalled === true);
  return { session, activity, messageOnItsWay, waitsOnPerson };
}

export type DesignerState = 'working' | 'waiting';

/**
 * What the Artifacts button's badge says, or null with no Designer running. A Designer nobody has
 * messaged yet waits like any other. The task's own agent never shows here: the two agents never
 * share a control (#1457).
 */
export function designerStateOf({ session, activity, messageOnItsWay, waitsOnPerson }: ArtifactAgentSession): DesignerState | null {
  if (!session?.designAgentFor) return null;
  // A message on its way sits behind the question, so the wait is still the person's.
  if (waitsOnPerson) return 'waiting';
  if (messageOnItsWay) return 'working';
  if (session.status !== 'running') return null;
  return isActive(activity) ? 'working' : 'waiting';
}

/** The task's Designer, for the Artifacts button: working, waiting, or null with none running. */
export function useDesignerState(projectId: string | null, taskId: string): DesignerState | null {
  const designAgent = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  return designerStateOf(useArtifactAgentSession(projectId, taskId, designAgent));
}
