/**
 * React context that hands the task-detail surface everything it needs to know
 * about the PROJECT its task belongs to, so the surface itself never reads
 * ambient `currentProject` / `useBoardStore` state.
 *
 * Why this exists: the task detail is a task-scoped surface, and
 * `.claude/rules/pop-out-surface-registry.md` already states the rule -
 * "task-scoped surfaces resolve their own data from `params` ({ taskId,
 * projectId }), never from ambient currentProject/currentTask state". It read
 * ambient state anyway, which is fine while the only host is the board (whose
 * task is always the current project's) and wrong the moment a second host wants
 * to show a task from a DIFFERENT project. The Agent Monitor is that second host.
 *
 * The shape deliberately mirrors `window-manager/context.tsx`, which solved the
 * same problem one level up: the window engine is mounted more than once, and
 * every shared component reads its instance from context instead of importing a
 * module singleton, so the layers never cross-talk. Same idea, different axis.
 *
 * Two implementations are expected:
 *   - the BOARD host, backed by the live board / config / project stores, so the
 *     board's behaviour is byte-for-byte what it was before this context existed;
 *   - the MONITOR host, backed by a per-project bundle fetched for the row's
 *     project, whose mutations go straight to the project-stamped IPC (the board
 *     store holds a different project, so its optimistic update would be wrong)
 *     and then bring the main window's board up to date.
 *
 * Enforcement: `tests/unit/task-detail-host-decoupling.test.ts` fails if any file
 * under `task-detail/` or `TaskDetailWindow.tsx` re-imports the project or board
 * store, so a future edit cannot silently re-couple the surface.
 */

import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type {
  AgentProjectExecution,

  ShortcutConfig,
  Swimlane,
  Task,
  TaskMoveInput,
  TaskUnarchiveInput,
  TaskUpdateInput,
} from '../../../../shared/types';
import type { MoveBoard } from '../../../utils/move-targets';
import type { MoveTaskResult } from '../../../stores/board-store/task-slice';

/** The per-project config values the task-detail surface actually reads. */
export interface TaskDetailHostConfig {
  /** Label -> color map for TaskPills. */
  labelColors: Record<string, string>;
  /** Fallback base branch when the task pins none. */
  defaultBaseBranch: string;
  /** Whether this project creates worktrees at all. */
  worktreesEnabled: boolean;
  /**
   * Per-agent execution mode for this project. The branch hint reads it to
   * say a remote agent gets no local worktree, mirroring the spawn-time skip
   * in `ensureTaskWorktree`.
   */
  agentExecution: Record<string, AgentProjectExecution>;
  /** Whether the embedded Browser pane is offered. */
  browserEnabled: boolean;
}

export interface TaskDetailHostValue {
  /** The project the hosted task belongs to. NOT necessarily the open board's. */
  projectId: string;
  /** Absolute path of that project, for shortcut cwd and @-mention search. */
  projectPath: string;
  /** That project's default agent, for the ContextBar's capability lookup. */
  defaultAgent: string | null;

  swimlanes: Swimlane[];
  /** The project's boards, in order, for a Move to list. Empty until they load. */
  boards: readonly MoveBoard[];
  shortcuts: (ShortcutConfig & { source: 'team' | 'local' })[];
  config: TaskDetailHostConfig;

  updateTask: (input: TaskUpdateInput) => Promise<Task>;
  deleteTask: (id: string) => Promise<void>;
  moveTask: (input: TaskMoveInput, skipConfirmation?: boolean) => Promise<MoveTaskResult>;
  unarchiveTask: (input: TaskUnarchiveInput) => Promise<MoveTaskResult>;
  /** Send the task to its project's backlog (the backlog demote). */
  sendToBacklog: (taskId: string) => Promise<void>;
  archiveTask: (id: string) => void;
  updateAttachmentCount: (taskId: string, delta: number) => void;
  /** Re-read this host's own data after a write that bypassed it. */
  refresh: () => Promise<void>;

  /**
   * True when `moveTask` opened a confirmation instead of moving, so a caller
   * knows not to close the window or toast success. Only the board host can
   * raise one (it owns the confirm dialog); other hosts return false.
   */
  isMoveConfirmPending: () => boolean;

  /**
   * True while another surface is stacked above this host and owns the keyboard,
   * so the window's Escape and shortcuts must stand down. A single Escape meant
   * for that surface must not also close the window underneath (or raise its
   * discard confirm).
   *
   * Which surfaces those are is the HOST's knowledge, not the window's: the board
   * layer can have the Board Manager over it, a monitor layer cannot. Asking the
   * host one question keeps the window from enumerating every host's chrome.
   */
  shortcutsSuppressed: boolean;

  /**
   * Whether a "View conversation" here can show the user a conversation. The
   * viewer opens through the board's signal onto the board's window layer, for
   * the open board's project. The board host can; the monitor's cannot, since
   * the board layer sits under the monitor overlay (and a pop-out monitor has
   * none) and the window would read the open board's project, not the task's.
   * So every opener in the task detail hides there rather than doing nothing.
   */
  canOpenConversation: boolean;

  /**
   * Open the Column Manager on one column, or null where it cannot open from here.
   * It mounts on the board layer for the open board's project, the same limit as
   * `canOpenConversation`, so the monitor's host keeps a queued task's reason and
   * drops its link.
   */
  openColumnManager: ((swimlaneId: string) => void) | null;

  /**
   * A hook returning the title the host's board has now for a task, or undefined
   * when this host has no live copy of it. The agent queue lists tasks from a
   * snapshot main sends only when the line changes, and a rename does not change
   * the line, so a row reads the live title first. The board host subscribes to
   * its task's title; the monitor's bundle holds one task and answers undefined.
   */
  useLiveTaskTitle: (taskId: string) => string | undefined;
}

const TaskDetailHostContext = createContext<TaskDetailHostValue | null>(null);

export function TaskDetailHostProvider(
  { value, children }: { value: TaskDetailHostValue; children: ReactNode },
) {
  return (
    <TaskDetailHostContext.Provider value={value}>{children}</TaskDetailHostContext.Provider>
  );
}

/**
 * The hosting project's context. Throws rather than falling back to the current
 * project: a silent fallback is exactly the bug this context exists to prevent
 * (a monitor-hosted task quietly writing to whichever board happens to be open).
 */
export function useTaskDetailHost(): TaskDetailHostValue {
  const value = useContext(TaskDetailHostContext);
  if (!value) {
    throw new Error('useTaskDetailHost must be used within a TaskDetailHostProvider');
  }
  return value;
}
