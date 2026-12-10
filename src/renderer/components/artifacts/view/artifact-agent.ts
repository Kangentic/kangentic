/**
 * Which agent takes the Artifacts view's notes (#1370 [48], [49]). The Design
 * agent when Settings > Artifacts names one, else the task's own agent, whether
 * it runs, waits its turn or is paused: a note to a paused agent is held for it.
 * With neither, nothing can take a note, so the view offers the setting instead.
 */
import { designAgentChoice } from '../../../../shared/artifacts/design-agent-choice';
import type { SessionStatus, Task } from '../../../../shared/types';
import { useConfigStore } from '../../../stores/config-store';
import { useProjectStore } from '../../../stores/project-store';
import { useSessionStore } from '../../../stores/session-store';
import { findSessionForTask } from '../../../stores/session-store/session-index';

export interface ArtifactAgent {
  /** Whether some agent can take a note. */
  available: boolean;
  /** The agent the notes go to, or null when it is not known by name. */
  agent: string | null;
  designAgent: string | null;
  taskAgent: string | null;
}

export interface ArtifactAgentInput {
  designAgent: string | null;
  taskAgent: string | null;
  /** The task's own session, or null when it has none. */
  sessionStatus: SessionStatus | null;
  /** The task's agent is starting and has no session yet. */
  spawning: boolean;
  /** Whether this window has read the session list. Until then a missing session says nothing. */
  hydrated: boolean;
}

export function resolveArtifactAgent({ designAgent, taskAgent, sessionStatus, spawning, hydrated }: ArtifactAgentInput): ArtifactAgent {
  const taskAgentAvailable = !hydrated
    || spawning
    || sessionStatus === 'running'
    || sessionStatus === 'queued'
    || sessionStatus === 'suspended';
  return {
    available: designAgent !== null || taskAgentAvailable,
    agent: designAgent ?? taskAgent,
    designAgent,
    taskAgent,
  };
}

export function useArtifactAgent(projectId: string, task: Task): ArtifactAgent {
  const designAgent = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  const defaultAgent = useProjectStore((state) => state.projects.find((project) => project.id === projectId)?.default_agent ?? null);
  const sessionStatus = useSessionStore((state) => findSessionForTask(state.sessions, task.id)?.status ?? null);
  const spawning = useSessionStore((state) => state.spawnProgress[task.id] !== undefined);
  const hydrated = useSessionStore((state) => state.sessionsHydrated);
  return resolveArtifactAgent({ designAgent, taskAgent: task.agent ?? defaultAgent, sessionStatus, spawning, hydrated });
}
