import { TaskRepository } from '../../db/repositories/task-repository';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { boardWaitColumnIds } from '../../workflows/workflow-wait';
import { listBoardColumns } from './column-resolver';
import { columnTasksInOrder } from './column-task-order';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import type { TaskAgentState } from './task-edit-note';
import { NEVER_AUTO_SPAWN_ROLES } from '../../../shared/types';

export const handleListColumns: CommandHandler = (
  _params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const allSwimlanes = listBoardColumns(db);

  // The done lane's live count is structurally always zero - moving a task
  // there archives it off the board - so reporting only `taskCount` would make
  // the column read as dead. Count the archive instead, once, rather than per
  // lane. See `TaskRepository.countArchived()` for why a project-wide count is
  // a safe stand-in for the done lane's own.
  const hasDoneLane = allSwimlanes.some((swimlane) => swimlane.role === 'done');
  const completedCount = hasDoneLane ? taskRepo.countArchived() : 0;
  // A person's gate by its own turn-end rows, read as a workflow step reads it
  // (`boardWaitColumnIds`), so any agent sees it from the survey, not only the
  // workflow agent's prompt.
  const automations = new AutomationRepository(db);
  const personGates = boardWaitColumnIds(allSwimlanes, (laneId) => automations.getForTrigger(laneId, 'turn_end'), null);

  const columns = allSwimlanes.map((swimlane) => {
    // One line, since the tool prints it on an indented line of its own. The
    // field is a textarea, so a description can hold line breaks.
    const description = swimlane.description?.replace(/\s+/g, ' ').trim();
    return {
      name: swimlane.name,
      role: swimlane.role,
      // Live cards on the board, for every lane including Done.
      taskCount: taskRepo.list(swimlane.id).length,
      ...(swimlane.role === 'done' ? { completedCount } : {}),
      // Sparse on purpose, like completedCount: only the columns that run their
      // own conversation carry it, so the common board prints unchanged. This is
      // what lets an agent see which columns are isolated from the board survey
      // it already makes, instead of a get_column_detail call per column.
      ...(swimlane.session_target === 'isolated' ? { sessionTarget: 'isolated' as const } : {}),
      // What the column is for, so an agent that plans a workflow task over MCP
      // routes by purpose from the survey it already makes. Sparse, as above.
      ...(description ? { description } : {}),
      // Whether a plan-mode column stops each plan for a person, so an agent can
      // audit a board for that from the survey alone. Only plan-mode columns
      // carry it: on any other mode the stored value decides nothing
      // (`resolvePlanApprovalDecision`). Sparse, as above.
      ...(swimlane.permission_mode === 'plan' ? { planApproval: swimlane.plan_approval } : {}),
      // Only a person moves a card out of it. Sparse, as above.
      ...(personGates.has(swimlane.id) ? { personGate: true as const } : {}),
    };
  });

  return { success: true, data: columns };
};

/** One task as kangentic_list_tasks gets it. */
export interface ListedTask {
  id: string;
  displayId: number;
  title: string;
  description: string;
  column: string;
  position: number;
  labels: string[];
  /** Absent for a task in To Do or Done, where no agent runs, and when the context cannot read it (a hand-built test context). */
  agentState?: TaskAgentState;
}

export const handleListTasks: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const columnName = params.column as string | null;

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  // Done is resolvable here because kangentic_list_columns advertises it. A
  // narrower list would answer `Column "Done" not found` for a name this tool's
  // own sibling just printed. It has no live tasks to return (moving a task
  // there archives it); completed tasks are kangentic_search_tasks' job.
  const allSwimlanes = listBoardColumns(db);

  let targetSwimlanes = allSwimlanes;
  if (columnName) {
    const matched = allSwimlanes.find(
      (swimlane) => swimlane.name.toLowerCase() === columnName.toLowerCase(),
    );
    if (!matched) {
      const available = allSwimlanes.map((swimlane) => swimlane.name).join(', ');
      return {
        success: false,
        error: `Column "${columnName}" not found. Available columns: ${available}`,
      };
    }
    targetSwimlanes = [matched];
  }

  const tasks: ListedTask[] = [];
  for (const swimlane of targetSwimlanes) {
    // The loop index IS the task's zero-based slot in its column, as the board
    // draws it. Report that ordinal rather than the raw
    // `tasks.position` value: the two diverge once archiving has gapped the
    // column, and the ordinal is what the placement tools
    // (kangentic_move_task's `position`, kangentic_reorder_tasks) consume.
    const swimlaneTasks = columnTasksInOrder(context, taskRepo, swimlane);
    const readAgentState = swimlane.role !== null && NEVER_AUTO_SPAWN_ROLES.has(swimlane.role) ? undefined : context.readTaskAgentState;
    swimlaneTasks.forEach((task, slot) => {
      tasks.push({
        id: task.id,
        displayId: task.display_id,
        title: task.title,
        description: task.description,
        column: swimlane.name,
        position: slot,
        labels: task.labels,
        // Whether the task has an agent (#1501), so a caller sees whose plan it would change.
        ...(readAgentState ? { agentState: readAgentState(task) } : {}),
      });
    });
  }

  return { success: true, data: tasks };
};
