import type { AutomationTrigger, Swimlane, Task } from '../../shared/types';

/**
 * The folder the engine runs a task's agent and its scripts in: the task's
 * worktree, else the project checkout, else this process's folder.
 */
export function agentCwdFor(task: Pick<Task, 'worktree_path'>, projectPath: string | null | undefined): string {
  return task.worktree_path || projectPath || process.cwd();
}

/**
 * The task as a column's automation group sees it. Done's On task enter runs
 * after the move set the worktree aside, so its rows run as a task with none:
 * a script runs in the project checkout and `{{worktreePath}}` is empty
 * (#1388). The row is not trusted for that, because a removal that failed
 * leaves `worktree_path` naming a half-deleted folder. Every other group sees
 * the task as it is.
 */
export function automationTaskView(task: Task, column: Pick<Swimlane, 'role'>, trigger: AutomationTrigger): Task {
  if (column.role === 'done' && trigger === 'enter' && task.worktree_path !== null) {
    return { ...task, worktree_path: null };
  }
  return task;
}
