/**
 * The BOARD's implementation of `TaskDetailHostValue`, backed by the live board /
 * config / project stores.
 *
 * This is the identity host: every field resolves to exactly what the task-detail
 * surface used to read ambiently, so extracting the context changed no board
 * behaviour. It is the reference implementation a second host (the Agent
 * Monitor, whose task belongs to a project other than the open board's) is
 * written against.
 *
 * Mounted by `WindowLayer`, which wraps the board's task-detail windows.
 */

import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useBoardStore } from '../../../stores/board-store';
import { useBacklogStore } from '../../../stores/backlog-store';
import { useConfigStore } from '../../../stores/config-store';
import { useProjectStore } from '../../../stores/project-store';
import { useSessionStore } from '../../../stores/session-store';
import { useAppPageShowing } from '../../../hooks/useCrossProjectPage';
import { TaskDetailHostProvider } from './task-detail-host';
import type { TaskDetailHostValue } from './task-detail-host';
import { moveBoardsOf } from '../../../utils/move-targets';

/** The open board's live title for a task, subscribed so a rename redraws the row. */
function useBoardTaskTitle(taskId: string): string | undefined {
  return useBoardStore((state) => state.tasks.find((candidate) => candidate.id === taskId)?.title);
}

export function BoardTaskDetailHost({ children }: { children: ReactNode }) {
  const projectId = useProjectStore((state) => state.currentProject?.id ?? '');
  const projectPath = useProjectStore((state) => state.currentProject?.path ?? '');
  const defaultAgent = useProjectStore((state) => state.currentProject?.default_agent ?? null);

  const swimlanes = useBoardStore((state) => state.swimlanes);
  const boards = useProjectStore((state) => moveBoardsOf(state.boardsByProject, state.currentProject?.id));
  const shortcuts = useBoardStore((state) => state.shortcuts);
  const updateTask = useBoardStore((state) => state.updateTask);
  const deleteTask = useBoardStore((state) => state.deleteTask);
  const moveTask = useBoardStore((state) => state.moveTask);
  const unarchiveTask = useBoardStore((state) => state.unarchiveTask);
  const archiveTask = useBoardStore((state) => state.archiveTask);
  const updateAttachmentCount = useBoardStore((state) => state.updateAttachmentCount);
  const loadBoard = useBoardStore((state) => state.loadBoard);

  // Surfaces that stack ABOVE the board's windows and take the keyboard. The
  // edit form's Advanced section can open the first two from inside a window, so
  // a single Escape meant for one must not also close the window underneath. The
  // Command Terminal panel binds Mod+Shift+M and Mod+Shift+W itself, so while it
  // is up the focused window under it must not act on them too. A page (Updates,
  // Usage, News) covers the windows and takes Escape to close itself.
  const boardManagerOpen = useBoardStore((state) => state.boardManagerOpen);
  const settingsOpen = useConfigStore((state) => state.settingsOpen);
  const commandTerminalOpen = useSessionStore((state) => state.commandBarVisible);
  const pageShowing = useAppPageShowing();

  const labelColors = useConfigStore((state) => state.config.backlog?.labelColors);
  const defaultBaseBranch = useConfigStore((state) => state.config.git.defaultBaseBranch);
  const worktreesEnabled = useConfigStore((state) => state.config.git.worktreesEnabled);
  const agentExecution = useConfigStore((state) => state.config.agent.execution);
  const browserEnabled = useConfigStore((state) => state.config.browser?.enabled);

  // Memoized so `TaskPills`' own React.memo is not defeated by a fresh object
  // identity every render (the trap TaskCard documents).
  const config = useMemo(() => ({
    labelColors: labelColors ?? {},
    defaultBaseBranch,
    worktreesEnabled,
    agentExecution: agentExecution ?? {},
    browserEnabled: browserEnabled !== false,
  }), [labelColors, defaultBaseBranch, worktreesEnabled, agentExecution, browserEnabled]);

  const value = useMemo<TaskDetailHostValue>(() => ({
    projectId,
    projectPath,
    defaultAgent,
    swimlanes,
    boards,
    shortcuts,
    config,
    updateTask,
    deleteTask,
    // The board store's own moveTask already forwards an interaction-time
    // projectId (see .claude/rules/project-scoped-ipc.md); pass this host's,
    // which for the board IS the current project.
    moveTask: (input, skipConfirmation) => moveTask(input, skipConfirmation, projectId || null),
    unarchiveTask,
    // The backlog store reloads the board itself once the demote lands.
    sendToBacklog: async (taskId) => {
      await useBacklogStore.getState().demoteTask({ taskId }, projectId || null);
    },
    archiveTask,
    updateAttachmentCount,
    refresh: loadBoard,
    isMoveConfirmPending: () => useBoardStore.getState().pendingMoveConfirm !== null,
    shortcutsSuppressed: boardManagerOpen || settingsOpen || commandTerminalOpen || pageShowing,
    canOpenConversation: true,
    openColumnManager: (swimlaneId: string) => useBoardStore.getState().openBoardManager(swimlaneId),
    useLiveTaskTitle: useBoardTaskTitle,
  }), [
    projectId, projectPath, defaultAgent, swimlanes, boards, shortcuts, config,
    updateTask, deleteTask, moveTask, unarchiveTask, archiveTask, updateAttachmentCount, loadBoard,
    boardManagerOpen, settingsOpen, commandTerminalOpen, pageShowing,
  ]);

  return <TaskDetailHostProvider value={value}>{children}</TaskDetailHostProvider>;
}
