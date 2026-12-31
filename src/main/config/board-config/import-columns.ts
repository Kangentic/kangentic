import type { BoardColumnConfig } from '../../../shared/types';
import { englishText } from '../../../shared/i18n/english';
import { getProjectDb } from '../../db/database';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { planColumnAutomations } from './apply-automations';
import { createColumnFromConfig, readColumnRules } from './column-from-config';
import { CURRENT_VERSION } from './config-helpers';
import { boardPriorityLevels } from './priority-levels';

/**
 * Fill a new, empty board with columns written the way `kangentic.json` writes
 * them (#1075). Every column has its own new id, To Do is first and Done is
 * last: the caller made the list, so this checks none of it, unlike the apply.
 *
 * Returns what could not be carried over, in English for an agent's reply. A
 * copy into another project can name a priority level that project lacks.
 */
export function importBoardColumns(projectId: string, boardId: string, columns: readonly BoardColumnConfig[]): string[] {
  const db = getProjectDb(projectId);
  const swimlanes = new SwimlaneRepository(db);
  const automations = new AutomationRepository(db);
  const priorityLevels = boardPriorityLevels(projectId);
  const warnings: string[] = [];

  const columnIds: string[] = [];
  const idByName = new Map<string, string>();
  columns.forEach((column, position) => {
    const rules = readColumnRules(column, priorityLevels);
    if (rules.firstMessageProblem) {
      warnings.push(`The first message of "${column.name}" is off on the copy, because this project cannot read its Condition.`);
    }
    const { id } = createColumnFromConfig(swimlanes, boardId, column, position, rules);
    columnIds.push(id);
    if (!idByName.has(column.name)) idByName.set(column.name, id);
  });

  columns.forEach((column, index) => {
    const columnId = columnIds[index];
    const plan = planColumnAutomations(column, { formatVersion: CURRENT_VERSION, priorityLevels, translate: englishText });
    warnings.push(...plan.warnings);
    // A guard this project cannot read. Without its guard a row would run for
    // every task, so the column starts with none of its rows.
    if (plan.keepExisting) warnings.push(`The automations of "${column.name}" were not copied.`);
    else if (plan.rows.length > 0) automations.replaceForColumn(columnId, plan.rows);

    const targetId = column.planExitTarget ? idByName.get(column.planExitTarget) : undefined;
    if (targetId) swimlanes.update({ id: columnId, plan_exit_target_id: targetId });
  });
  return warnings;
}
