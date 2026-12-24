/**
 * The way back to the task's own agent (#1489 D1): the first button in the view's top-right pill.
 * It wears the task agent's activity mark, whose shape and motion follow the agent, always in muted
 * grey, so only the title bar gives this agent a color. A click puts the view away, as the title bar's
 * Artifacts button and its shortcut do, so the three cannot differ.
 *
 * It reads the task's own session only, never the Designer's: the two agents never share a
 * control (#1457), and `useTaskProgress` mixes the Designer's activity in.
 */
import { useLingui } from '@lingui/react/macro';
import { isActive, requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import { useSessionStore } from '../../../stores/session-store';
import { findSessionForTask } from '../../../stores/session-store/session-index';
import { ActivityMark } from '../../ActivityMark';
import { Tooltip } from '../../Tooltip';
import { agentActivityMark } from '../../board/agent-wait';

/** What the task's agent is doing, as the button's `data-agent-state` names it. */
type AgentState = 'stopped' | 'working' | 'needs-you' | 'idle';

export function AgentBackButton({ taskId, onShowAgent }: { taskId: string; onShowAgent: () => void }) {
  const { t } = useLingui();
  const session = useSessionStore((state) => findSessionForTask(state.sessions, taskId) ?? null);
  const running = session?.status === 'running';
  const activity = useSessionStore((state) => (running && session ? state.sessionActivity[session.id] : undefined));
  const activityReason = useSessionStore((state) => (running && session ? state.sessionActivityReason[session.id] : undefined));
  const agentState: AgentState = !running ? 'stopped' : isActive(activity) ? 'working' : requiresUserInteraction(activity) ? 'needs-you' : 'idle';
  const stateLabels: Record<AgentState, string> = {
    stopped: t`Not running`,
    working: t`Working`,
    'needs-you': t`Needs you`,
    idle: t`Idle`,
  };
  return (
    <Tooltip label={stateLabels[agentState]} keys="taskDetail.toggleArtifacts">
      <button
        type="button"
        onClick={onShowAgent}
        className="flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs text-fg-tertiary transition-colors hover:bg-surface-hover/50 hover:text-fg"
        data-testid="artifacts-view-agent"
        data-agent-state={agentState}
      >
        <ActivityMark
          mark={agentActivityMark(activity, activityReason)}
          size={16}
          className="text-fg-muted"
          data-testid="artifacts-view-agent-mark"
        />
        {t({ message: 'Agent', context: 'the task agent button in the Artifacts view' })}
      </button>
    </Tooltip>
  );
}
