import { TaskRepository } from '../../db/repositories/task-repository';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { boardWaitColumnIds } from '../../workflows/workflow-wait';
import { boardsToRead, columnsByBoard } from './board-resolver';
import { listBoardColumns } from './column-resolver';
import { columnTasksInOrder } from './column-task-order';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import { agentCanRun, type TaskAgentState } from './task-edit-note';

export const handleListColumns: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const read = boardsToRead(db, context, params.board);
  if ('error' in read) return { success: false, error: read.error };
  const allSwimlanes = listBoardColumns(db);

  // The done lane's live count is structurally always zero - moving a task
  // there archives it off the board - so reporting only `taskCount` would make
  // the column read as dead. Count the board's archive instead. See
  // `TaskRepository.countArchived()` for why that is a safe stand-in for the
  // done lane's own.
  // A person's gate by its own turn-end rows, read as a workflow step reads it
  // (`boardWaitColumnIds`), so any agent sees it from the survey, not only the
  // workflow agent's prompt.
  const automations = new AutomationRepository(db);
  // Per board, since a row that moves a card names a column of its own board.
  const boards = columnsByBoard(read, allSwimlanes);
  const personGates = new Set(boards.flatMap(({ columns }) => (
    [...boardWaitColumnIds(columns, (laneId) => automations.getForTrigger(laneId, 'turn_end'), null)]
  )));

  const columns = boards.flatMap(({ columns: boardColumns }) => boardColumns).map((swimlane) => {
    // One line, since the tool prints it on an indented line of its own. The
    // field is a textarea, so a description can hold line breaks.
    const description = swimlane.description?.replace(/\s+/g, ' ').trim();
    const board = read.boardName(swimlane.id);
    return {
      name: swimlane.name,
      // Only when the answer covers several boards, whose columns can share names.
      ...(board !== undefined ? { board } : {}),
      role: swimlane.role,
      // Live cards on the board, for every lane including Done.
      taskCount: taskRepo.list(swimlane.id).length,
      ...(swimlane.role === 'done' ? { completedCount: taskRepo.countArchived(read.several ? swimlane.board_id : undefined) } : {}),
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
  /** The column's board, when the listing covers several. */
  board?: string;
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
  const read = boardsToRead(db, context, params.board);
  if ('error' in read) return { success: false, error: read.error };
  const allSwimlanes = listBoardColumns(db).filter((swimlane) => read.covers(swimlane.id));

  let targetSwimlanes = allSwimlanes;
  if (columnName) {
    // Each board can have a column of this name.
    targetSwimlanes = allSwimlanes.filter((swimlane) => swimlane.name.toLowerCase() === columnName.toLowerCase());
    if (targetSwimlanes.length === 0) {
      const available = allSwimlanes.map((swimlane) => read.columnLabel(swimlane.id, swimlane.name)).join(', ');
      return {
        success: false,
        error: `Column "${columnName}" not found. Available columns: ${available}`,
      };
    }
  }

  const tasks: ListedTask[] = [];
  for (const swimlane of targetSwimlanes) {
    // The loop index IS the task's zero-based slot in its column, as the board
    // draws it. Report that ordinal rather than the raw
    // `tasks.position` value: the two diverge once archiving has gapped the
    // column, and the ordinal is what the placement tools
    // (kangentic_move_task's `position`, kangentic_reorder_tasks) consume.
    const swimlaneTasks = columnTasksInOrder(context, taskRepo, swimlane);
    const board = read.boardName(swimlane.id);
    swimlaneTasks.forEach((task, slot) => {
      const agentState = agentCanRun(task, swimlane.role) ? context.readTaskAgentState?.(task, swimlane.role) : undefined;
      tasks.push({
        id: task.id,
        displayId: task.display_id,
        title: task.title,
        description: task.description,
        column: swimlane.name,
        ...(board !== undefined ? { board } : {}),
        position: slot,
        labels: task.labels,
        // Whether the task has an agent (#1501), so a caller sees whose plan it would change.
        ...(agentState !== undefined ? { agentState } : {}),
      });
    });
  }

  return { success: true, data: tasks };
};
