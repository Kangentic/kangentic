import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { BoardColumnConfig, PlanApproval, Swimlane } from '../../../shared/types';
import { readFirstMessageConfig, type FirstMessageConditionProblem } from '../../../shared/automations/first-message';
import { BOARD_FILTER_SHAPE, type PriorityLevelName } from '../../../shared/automations/automation-filter';
import type { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { COLUMN_FIELD_DEFAULTS } from './column-field-defaults';

/** The column settings whose value in the file needs more than a default. */
export interface ColumnRules {
  isTodo: boolean;
  isDone: boolean;
  planApproval: PlanApproval;
  maxAgents: number | null;
  firstMessage: Pick<Swimlane, 'first_message_enabled' | 'first_message' | 'first_message_filter' | 'first_message_condition'>;
  /** Why the first message's Condition could not be read, or null. */
  firstMessageProblem: FirstMessageConditionProblem | null;
}

/** Read those settings from a file's column. `existing` is the column here, when there is one. */
export function readColumnRules(
  columnConfig: BoardColumnConfig,
  priorityLevels: readonly PriorityLevelName[],
  existing?: Swimlane,
): ColumnRules {
  const isTodo = columnConfig.role === 'todo';
  const isDone = columnConfig.role === 'done';
  // Not `?? existing` like its siblings: build omits the default, so a
  // teammate turning Automatic off removes the key, and keeping the old
  // value would leave plans approving on every other machine. An absent
  // key is Manual.
  const planApproval: PlanApproval = !isTodo && !isDone && columnConfig.planApproval === 'automatic' ? 'automatic' : 'manual';
  // An absent key is no limit, not "keep what is here": no limit is what
  // build-config omits, so a teammate turning the limit off must reach this
  // machine. A bad value in a hand-edited file reads as no limit too.
  const maxAgents = !isTodo && !isDone && typeof columnConfig.maxAgents === 'number' && columnConfig.maxAgents >= 1
    ? Math.floor(columnConfig.maxAgents)
    : null;
  // An absent key is the default, not "keep what is here", for the reason
  // above: the export omits the default. To Do and Done start no agent.
  // A Condition this build cannot read keeps the column's current one, as
  // an unreadable row guard keeps the column's rows, and the write-back
  // refuses the file (`fileHoldsUnreadableAutomations`). A column with no
  // current one has its message off, or every task would get it.
  const read = isTodo || isDone ? null : readFirstMessageConfig(columnConfig.automations, priorityLevels);
  const firstMessage = read === null
    ? { first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null }
    : read.conditionProblem === null
      ? read.fields
      : {
        first_message_enabled: read.fields.first_message_enabled && (existing?.first_message_enabled ?? false),
        first_message: read.fields.first_message,
        first_message_filter: existing?.first_message_filter ?? null,
        first_message_condition: existing?.first_message_condition ?? null,
      };
  return { isTodo, isDone, planApproval, maxAgents, firstMessage, firstMessageProblem: read?.conditionProblem ?? null };
}

/**
 * Add a column with a file's values, and the defaults for every key it leaves
 * out. Its automations and `planExitTarget` are the caller's, because both can
 * name a column that is not there yet.
 */
export function createColumnFromConfig(
  swimlanes: SwimlaneRepository,
  boardId: string,
  columnConfig: BoardColumnConfig,
  position: number,
  rules: ColumnRules,
): Swimlane {
  const { isTodo, isDone } = rules;
  return swimlanes.create({
    id: columnConfig.id,
    board_id: boardId,
    name: columnConfig.name,
    description: columnConfig.description ?? COLUMN_FIELD_DEFAULTS.description,
    role: columnConfig.role,
    color: columnConfig.color ?? COLUMN_FIELD_DEFAULTS.color,
    icon: columnConfig.icon ?? COLUMN_FIELD_DEFAULTS.icon,
    is_archived: isDone ? true : (isTodo ? false : (columnConfig.archived ?? COLUMN_FIELD_DEFAULTS.archived)),
    is_ghost: false,
    permission_mode: (isTodo || isDone) ? null : (columnConfig.permissionMode ?? COLUMN_FIELD_DEFAULTS.permissionMode),
    auto_spawn: (isTodo || isDone) ? false : (columnConfig.autoSpawn ?? COLUMN_FIELD_DEFAULTS.autoSpawn),
    auto_command: null,
    auto_command_mode: 'immediate',
    agent_override: (isTodo || isDone) ? null : (columnConfig.agentOverride ?? COLUMN_FIELD_DEFAULTS.agentOverride),
    model_override: (isTodo || isDone) ? null : (columnConfig.modelOverride ?? COLUMN_FIELD_DEFAULTS.modelOverride),
    effort_override: (isTodo || isDone) ? null : (columnConfig.effortOverride ?? COLUMN_FIELD_DEFAULTS.effortOverride),
    handoff_context: columnConfig.handoffContext ?? COLUMN_FIELD_DEFAULTS.handoffContext,
    session_target: (isTodo || isDone) ? 'main' : (columnConfig.sessionTarget ?? COLUMN_FIELD_DEFAULTS.sessionTarget),
    session_spawn_strategy: (isTodo || isDone) ? 'create_or_resume' : (columnConfig.sessionSpawnStrategy ?? COLUMN_FIELD_DEFAULTS.sessionSpawnStrategy),
    plan_approval: rules.planApproval,
    max_agents: rules.maxAgents,
    ...rules.firstMessage,
    position,
  });
}

/** Why a column's first message kept the Condition it has. */
export function firstMessageConditionWarning(columnName: string, problem: FirstMessageConditionProblem): MessageDescriptor {
  switch (problem.kind) {
    case 'filter-shape': {
      const shape = BOARD_FILTER_SHAPE;
      return msg`In "${{ columnName }}", its first message has a filter that is not ${{ shape }}. Kept the column's current first message Condition.`;
    }
    case 'unknown-priorities': {
      const priorities = problem.priorities.map((priority) => `"${priority}"`).join(', ');
      return msg`In "${{ columnName }}", its first message has a filter priority ${{ priorities }} that is not one of this project's priority levels. Kept the column's current first message Condition.`;
    }
    case 'condition-not-text':
      return msg`In "${{ columnName }}", its first message has a condition that is not text. Kept the column's current first message Condition.`;
  }
}
