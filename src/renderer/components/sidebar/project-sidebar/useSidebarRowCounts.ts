import { useShallow } from 'zustand/react/shallow';
import type { Project, ProjectBoardSummary, ProjectPausedTask } from '../../../../shared/types';
import { useConfigStore } from '../../../stores/config-store';
import { useProjectStore } from '../../../stores/project-store';
import { useSessionStore } from '../../../stores/session-store';
import { selectCommandTerminalSummary } from '../../../stores/session-store/transient-session-slice';
import type { SidebarRowCountsProps } from './SidebarRowCounts';
import { countRunningAgents } from './sidebar-counts';

/** What a project's and a board's row count, shared with the preview a drag of the row draws. */

/** One stable empty list, so a project with no paused cards never re-renders its row. */
const NO_PAUSED_TASKS: readonly ProjectPausedTask[] = Object.freeze([]);
const NO_BOARDS: ProjectBoardSummary[] = [];

export interface ProjectBoardsShown {
  boards: ProjectBoardSummary[];
  hasSeveralBoards: boolean;
  isFolded: boolean;
  /** Its boards have rows of their own under it. */
  showsBoards: boolean;
}

export function useProjectBoardsShown(projectId: string): ProjectBoardsShown {
  const boards = useProjectStore((store) => store.boardsByProject[projectId]?.boards ?? NO_BOARDS);
  const isFolded = useConfigStore((store) => store.globalConfig.foldedProjects?.includes(projectId) ?? false);
  const hasSeveralBoards = boards.length > 1;
  return { boards, hasSeveralBoards, isFolded, showsBoards: hasSeveralBoards && !isFolded };
}

/**
 * With its boards in view, their rows carry their own counts and the project's
 * keeps only the Command Terminals, which are the project's.
 */
export function useProjectRowCounts(
  project: Project,
  showsBoards: boolean,
  onOpenCommandTerminals: (projectId: string) => void,
): SidebarRowCountsProps {
  // One subscription for every count, so the row re-renders only when its OWN values change,
  // not on every activity transition of another project.
  const { thinkingCount, idleCount, terminalCount, terminalTone } = useSessionStore(
    useShallow((store) => {
      const terminals = selectCommandTerminalSummary(store.sessions, store.sessionActivity, project.id);
      return {
        ...countRunningAgents(store, (session) => session.projectId === project.id),
        terminalCount: terminals.count,
        terminalTone: terminals.tone,
      };
    }),
  );
  // Main builds every project's paused cards (the renderer has no task rows for a board that
  // is not open). The store keeps a project's array while its cards stay the same.
  const pausedTasks = useProjectStore((store) => store.pausedTasksByProject[project.id] ?? NO_PAUSED_TASKS);
  return {
    idleCount: showsBoards ? 0 : idleCount,
    thinkingCount: showsBoards ? 0 : thinkingCount,
    terminals: {
      projectId: project.id,
      ownerName: project.name,
      count: terminalCount,
      tone: terminalTone,
      onOpen: onOpenCommandTerminals,
    },
    pausedTasks: showsBoards ? NO_PAUSED_TASKS : pausedTasks,
  };
}

/** A board counts its own agents and paused cards. Command Terminals are the project's. */
export function useBoardRowCounts(projectId: string, boardId: string): SidebarRowCountsProps {
  const boardIdByTaskId = useProjectStore((store) => store.boardsByProject[projectId]?.boardIdByTaskId);
  const { idleCount, thinkingCount } = useSessionStore(useShallow((store) => (
    countRunningAgents(store, (session) => (
      session.projectId === projectId && boardIdByTaskId?.[session.taskId] === boardId
    ))
  )));
  const pausedTasks = useProjectStore(useShallow((store) => (
    (store.pausedTasksByProject[projectId] ?? []).filter((task) => task.boardId === boardId)
  )));
  return { idleCount, thinkingCount, terminals: null, pausedTasks };
}
