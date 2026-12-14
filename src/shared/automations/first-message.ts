/**
 * A column's first message: the built-in "Send first message" row every agent
 * column shows first under On task enter. It is what a task's FIRST agent in
 * the column opens on, and replaces the fixed task template that used to be
 * the only opening. Stored on the column (`swimlanes.first_message_enabled`,
 * `swimlanes.first_message`) and in kangentic.json as
 * `automations.firstMessage`. Its rules for when it is sent are the template's:
 * a task created or promoted into the column, or moved in from To Do.
 */
import { DEFAULT_SPAWN_PROMPT_TEMPLATE } from '../templates/task-template-vars';
import { normalizeTaskFilter, taskFilterFromBoard, taskFilterToBoard, type PriorityLevelName } from './automation-filter';
import type { AutomationTaskFilter, BoardFirstMessageConfig, Swimlane } from '../types';

/** What an untouched column sends: the task, its workflow block, its attachments. */
export const DEFAULT_FIRST_MESSAGE = DEFAULT_SPAWN_PROMPT_TEMPLATE;

/** The column fields the first message reads: on or off, the message, and its Condition. */
export type FirstMessageFields = Pick<Swimlane, 'first_message_enabled' | 'first_message' | 'first_message_filter' | 'first_message_condition'>;

/** The row's Condition (#1303): Task lines checked in code, and an Agent evaluation. */
export interface FirstMessageGuard {
  filter: AutomationTaskFilter | null;
  condition: string | null;
}

/** An Evaluation as stored: trimmed text, null for none. */
export function normalizeFirstMessageCondition(condition: unknown): string | null {
  if (typeof condition !== 'string') return null;
  const trimmed = condition.trim();
  return trimmed === '' ? null : trimmed;
}

/** The row's Condition, or null when it has none: the row then sends to every task. */
export function firstMessageGuardFor(lane: Partial<FirstMessageFields> | null | undefined): FirstMessageGuard | null {
  const filter = normalizeTaskFilter(lane?.first_message_filter);
  const condition = normalizeFirstMessageCondition(lane?.first_message_condition);
  return filter === null && condition === null ? null : { filter, condition };
}

/**
 * A first message as stored: null for the default. A blank message, a value
 * that is not a string, and the default spelled out are all the default, so a
 * column holds a message only when it was reworded.
 */
export function normalizeFirstMessage(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  if (message.trim() === '' || message.trim() === DEFAULT_FIRST_MESSAGE) return null;
  return message;
}

/**
 * The opening template a task's first agent in this column gets, or undefined
 * when the column's first message is off. A lane read before the fields
 * existed counts as on with the default.
 */
export function firstMessageTemplateFor(lane: Partial<FirstMessageFields> | null | undefined): string | undefined {
  if (lane?.first_message_enabled === false) return undefined;
  return normalizeFirstMessage(lane?.first_message) ?? DEFAULT_FIRST_MESSAGE;
}

/** Whether the column's first message differs from the default (the row's Reset shows). */
export function isFirstMessageReworded(message: string | null | undefined): boolean {
  return normalizeFirstMessage(message) !== null;
}

/**
 * The column's first message as kangentic.json holds it: only what differs
 * from the default, or undefined for none. To Do and Done start no agent, so
 * they never carry one. The Condition's level indices are written as the
 * project's level names, as a row's are.
 */
export function serializeFirstMessage(
  lane: Pick<Swimlane, 'role'> & FirstMessageFields,
  priorityLevels: readonly PriorityLevelName[],
): BoardFirstMessageConfig | undefined {
  if (lane.role === 'todo' || lane.role === 'done') return undefined;
  const config: BoardFirstMessageConfig = {};
  if (lane.first_message_enabled === false) config.enabled = false;
  const message = normalizeFirstMessage(lane.first_message);
  if (message !== null) config.message = message;
  const filter = taskFilterToBoard(lane.first_message_filter, priorityLevels);
  if (filter !== null) config.filter = filter;
  const condition = normalizeFirstMessageCondition(lane.first_message_condition);
  if (condition !== null) config.condition = condition;
  return Object.keys(config).length > 0 ? config : undefined;
}

/** Why a first message's Condition could not be read. The apply words it for the board. */
export type FirstMessageConditionProblem =
  | { kind: 'filter-shape' }
  | { kind: 'unknown-priorities'; priorities: string[] }
  | { kind: 'condition-not-text' };

/** What reading a column's `automations.firstMessage` gave. */
export interface FirstMessageConfigRead {
  fields: FirstMessageFields;
  /**
   * Why the row's Condition could not be read, or null. The caller keeps the
   * column's current Condition then: dropping it would send the row to tasks
   * it was written to skip.
   */
  conditionProblem: FirstMessageConditionProblem | null;
}

/**
 * Read a column's `automations.firstMessage` from kangentic.json, by hand or
 * not. Anything but `enabled: false` is on, and a message that is not a
 * non-blank string, or is the default spelled out, is the default. An absent
 * key is the default, since the export omits it there. A `filter` is read as a
 * row's is, and a `condition` that is not a string is unreadable.
 */
export function readFirstMessageConfig(automations: unknown, priorityLevels: readonly PriorityLevelName[]): FirstMessageConfigRead {
  const container = typeof automations === 'object' && automations !== null && !Array.isArray(automations)
    ? (automations as Record<string, unknown>).firstMessage
    : undefined;
  const config = typeof container === 'object' && container !== null && !Array.isArray(container)
    ? (container as Record<string, unknown>)
    : {};
  let conditionProblem: FirstMessageConditionProblem | null = null;
  const filterRead = taskFilterFromBoard(config.filter, priorityLevels);
  if (filterRead.malformed) {
    conditionProblem = { kind: 'filter-shape' };
  } else if (filterRead.unknownPriorities.length > 0) {
    conditionProblem = { kind: 'unknown-priorities', priorities: filterRead.unknownPriorities };
  } else if (config.condition !== undefined && typeof config.condition !== 'string') {
    conditionProblem = { kind: 'condition-not-text' };
  }
  return {
    fields: {
      first_message_enabled: config.enabled !== false,
      first_message: normalizeFirstMessage(config.message),
      first_message_filter: filterRead.filter,
      first_message_condition: normalizeFirstMessageCondition(config.condition),
    },
    conditionProblem,
  };
}

