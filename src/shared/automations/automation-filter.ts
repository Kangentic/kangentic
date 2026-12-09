import type { AutomationTaskFilter, BoardAutomationFilter, BoardFilterList, TaskFilterList } from '../types';

/**
 * A row's Condition Task lines (#872): the task's priority and labels, checked
 * in code with no agent call. The runner, the Evaluation pre-check, the
 * repository, the `kangentic.json` reader and writer, the MCP tools, the
 * Edit automation dialog and the column's first message all go through this
 * module, so a row matches the same tasks wherever it is asked.
 *
 * Each kind holds two lists (#1303): `with`, the values a task must have one
 * of, and `without`, the values it must have none of. A bare list, the only
 * form before, reads as `with`.
 */

/** The fields of a task a filter reads. */
export interface FilterableTaskFacts {
  priority: number;
  labels: readonly string[] | null | undefined;
}

/** One kind as a caller may hand it in: a bare list (With) or the two lists. */
export type TaskFilterListInput = readonly unknown[] | Partial<Record<TaskFilterMode, readonly unknown[] | null>> | null | undefined;

/** A filter as a caller may hand it in, before normalizing. */
export interface TaskFilterInput {
  priorities?: TaskFilterListInput;
  labels?: TaskFilterListInput;
}

/** The two modes of a kind, in the order the Condition offers them. */
export const TASK_FILTER_MODES = ['with', 'without'] as const;
export type TaskFilterMode = (typeof TASK_FILTER_MODES)[number];

function splitModes(value: TaskFilterListInput): { with: readonly unknown[]; without: readonly unknown[] } {
  if (Array.isArray(value)) return { with: value, without: [] };
  if (!value || typeof value !== 'object') return { with: [], without: [] };
  const record = value as Partial<Record<TaskFilterMode, unknown>>;
  return {
    with: Array.isArray(record.with) ? record.with : [],
    without: Array.isArray(record.without) ? record.without : [],
  };
}

function normalizeLevels(values: readonly unknown[]): number[] {
  const levels: number[] = [];
  for (const level of values) {
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 0 || levels.includes(level)) continue;
    levels.push(level);
  }
  return levels.sort((first, second) => first - second);
}

function normalizeLabels(values: readonly unknown[]): string[] {
  const labels: string[] = [];
  for (const label of values) {
    if (typeof label !== 'string') continue;
    const trimmed = label.trim();
    if (trimmed === '' || labels.includes(trimmed)) continue;
    labels.push(trimmed);
  }
  return labels;
}

/** An empty kind. */
export function emptyFilterList<Value>(): TaskFilterList<Value> {
  return { with: [], without: [] };
}

/**
 * A filter as stored: whole, non-negative levels and trimmed labels, each list
 * deduped and in order, and a filter with every list empty null, so "no Task
 * lines" has one shape. A value listed in both modes is kept as given: that
 * row matches no task, which is the user's to see and fix.
 */
export function normalizeTaskFilter(filter: TaskFilterInput | AutomationTaskFilter | null | undefined): AutomationTaskFilter | null {
  if (!filter) return null;
  const priorityModes = splitModes(filter.priorities);
  const labelModes = splitModes(filter.labels);
  const normalized: AutomationTaskFilter = {
    priorities: { with: normalizeLevels(priorityModes.with), without: normalizeLevels(priorityModes.without) },
    labels: { with: normalizeLabels(labelModes.with), without: normalizeLabels(labelModes.without) },
  };
  return filterHasLines(normalized) ? normalized : null;
}

function filterHasLines(filter: AutomationTaskFilter): boolean {
  return filter.priorities.with.length > 0 || filter.priorities.without.length > 0
    || filter.labels.with.length > 0 || filter.labels.without.length > 0;
}

/** Whether a row has Task lines to check. */
export function hasTaskFilter(row: { filter?: AutomationTaskFilter | null }): row is { filter: AutomationTaskFilter } {
  return normalizeTaskFilter(row.filter) !== null;
}

/**
 * Whether a task matches a row's Task lines. Per kind, With holds when the
 * task has one of its values and Without when it has none of them, each list
 * checked only when it has entries, and every kind must hold. No Task lines
 * matches every task. With is the board toolbar Filter's any-of rule
 * (`board-task-filter.ts`).
 */
export function matchesTaskFilter(filter: AutomationTaskFilter | null | undefined, task: FilterableTaskFacts): boolean {
  const normalized = normalizeTaskFilter(filter);
  if (normalized === null) return true;
  const { priorities, labels } = normalized;
  if (priorities.with.length > 0 && !priorities.with.includes(task.priority)) return false;
  if (priorities.without.includes(task.priority)) return false;
  const taskLabels = task.labels ?? [];
  if (labels.with.length > 0 && !labels.with.some((label) => taskLabels.includes(label))) return false;
  if (labels.without.some((label) => taskLabels.includes(label))) return false;
  return true;
}

/** The stored JSON for a filter, always the two-list form, or null for none. */
export function taskFilterToJson(filter: AutomationTaskFilter | null | undefined): string | null {
  const normalized = normalizeTaskFilter(filter);
  return normalized === null ? null : JSON.stringify(normalized);
}

/**
 * A stored filter read back. A kind may be a bare list (what builds before
 * #1303 stored, read as With) or the two-list form. Anything that is not a
 * filter object reads as none.
 */
export function taskFilterFromJson(json: string | null | undefined): AutomationTaskFilter | null {
  if (typeof json !== 'string' || json.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return normalizeTaskFilter({
      priorities: record.priorities as TaskFilterListInput,
      labels: record.labels as TaskFilterListInput,
    });
  } catch {
    // report-ok: a malformed blob reads as no Task lines, as a malformed config blob reads as empty
    return null;
  }
}

/** A priority level's name as the file and MCP write it. */
export interface PriorityLevelName {
  label: string;
}

function levelNames(levels: readonly number[], priorityLevels: readonly PriorityLevelName[]): string[] {
  return levels.flatMap((level) => {
    const name = priorityLevels[level]?.label;
    return typeof name === 'string' && name.trim() !== '' ? [name] : [];
  });
}

/** A kind as the file writes it: the bare list while it has no Without list. */
function boardList(withValues: string[], withoutValues: string[]): BoardFilterList | undefined {
  if (withoutValues.length === 0) return withValues.length > 0 ? [...withValues] : undefined;
  const list: { with?: string[]; without?: string[] } = {};
  if (withValues.length > 0) list.with = [...withValues];
  list.without = [...withoutValues];
  return list;
}

/**
 * A filter in the shape `kangentic.json` and the MCP tools write: level names
 * from the project's priority list. A level the list no longer has is left
 * out, since no name can say it. A kind with no Without list is the bare list,
 * so a board that uses no Without keeps the bytes it had.
 */
export function taskFilterToBoard(
  filter: AutomationTaskFilter | null | undefined,
  priorityLevels: readonly PriorityLevelName[],
): BoardAutomationFilter | null {
  const normalized = normalizeTaskFilter(filter);
  if (normalized === null) return null;
  const board: BoardAutomationFilter = {};
  const priorities = boardList(
    levelNames(normalized.priorities.with, priorityLevels),
    levelNames(normalized.priorities.without, priorityLevels),
  );
  if (priorities !== undefined) board.priorities = priorities;
  const labels = boardList(normalized.labels.with, normalized.labels.without);
  if (labels !== undefined) board.labels = labels;
  return board.priorities || board.labels ? board : null;
}

/** Whether a written filter uses the two-list form anywhere, which only format 4 reads. */
export function boardFilterUsesModes(filter: BoardAutomationFilter | null | undefined): boolean {
  if (!filter) return false;
  return (filter.priorities !== undefined && !Array.isArray(filter.priorities))
    || (filter.labels !== undefined && !Array.isArray(filter.labels));
}

/** What reading a written filter gave: the stored filter, and the level names no level has. */
export interface BoardFilterReadResult {
  filter: AutomationTaskFilter | null;
  unknownPriorities: string[];
  /**
   * Set when the value is not `{ priorities?, labels? }` with each kind a list
   * of strings or `{ with?: [...], without?: [...] }`.
   */
  malformed: boolean;
}

const MALFORMED_FILTER: BoardFilterReadResult = { filter: null, unknownPriorities: [], malformed: true };

/** The shape a written filter has, for a kangentic.json warning about one that does not have it. */
export const BOARD_FILTER_SHAPE = '{ "priorities": [...], "labels": [...] }, each a list or { "with": [...], "without": [...] }';

/**
 * Why a filter an agent passed could not be read, as one English sentence for
 * an MCP error, or null when it reads. `field` names the parameter.
 */
export function taskFilterReadProblem(read: BoardFilterReadResult, priorityLevels: readonly PriorityLevelName[], field: string): string | null {
  if (read.malformed) {
    return `${field} must be { "priorities": ..., "labels": ... } (either may be left out), each a list (the task has any of them) `
      + `or { "with": [...], "without": [...] } (without: it has none of them), or null for every task.`;
  }
  if (read.unknownPriorities.length > 0) {
    const levelNames = priorityLevels.map((level) => level.label).join(', ');
    return `${field}.priorities has ${read.unknownPriorities.map((levelName) => JSON.stringify(levelName)).join(', ')}, `
      + `which is not one of this project's priority levels (${levelNames}).`;
  }
  return null;
}

/** A written kind's two lists, or null when it is not one. */
function readBoardList(value: unknown): { with: string[]; without: string[] } | null {
  if (value === undefined) return { with: [], without: [] };
  if (isStringList(value)) return { with: value, without: [] };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'with' && key !== 'without')) return null;
  const withValues = record.with ?? [];
  const withoutValues = record.without ?? [];
  if (!isStringList(withValues) || !isStringList(withoutValues)) return null;
  return { with: withValues, without: withoutValues };
}

/**
 * Read a filter as `kangentic.json` and the MCP tools write it. Level names
 * match the project's priority list without regard to case or padding. A name
 * no level has is reported, never dropped quietly: a row that lost a level
 * would run for tasks it was written to skip.
 */
export function taskFilterFromBoard(
  value: unknown,
  priorityLevels: readonly PriorityLevelName[],
): BoardFilterReadResult {
  if (value === undefined || value === null) return { filter: null, unknownPriorities: [], malformed: false };
  if (typeof value !== 'object' || Array.isArray(value)) return MALFORMED_FILTER;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'priorities' && key !== 'labels')) return MALFORMED_FILTER;
  const priorityNames = readBoardList(record.priorities);
  const labels = readBoardList(record.labels);
  if (priorityNames === null || labels === null) return MALFORMED_FILTER;
  const unknownPriorities: string[] = [];
  const toLevels = (names: string[]): number[] => names.flatMap((name) => {
    const level = priorityLevelIndex(name, priorityLevels);
    if (level === null) {
      unknownPriorities.push(name);
      return [];
    }
    return [level];
  });
  const priorities = { with: toLevels(priorityNames.with), without: toLevels(priorityNames.without) };
  return { filter: normalizeTaskFilter({ priorities, labels }), unknownPriorities, malformed: false };
}

/** A level's index by name, or null. */
export function priorityLevelIndex(name: string, priorityLevels: readonly PriorityLevelName[]): number | null {
  const key = name.trim().toLowerCase();
  if (key === '') return null;
  const index = priorityLevels.findIndex((level) => level.label.trim().toLowerCase() === key);
  return index === -1 ? null : index;
}

/**
 * A filter after the project's priority levels were deleted or reordered:
 * the same mapping `BACKLOG_REMAP_PRIORITIES` applies to the tasks.
 */
export function remapTaskFilterPriorities(
  filter: AutomationTaskFilter | null,
  mapping: Readonly<Record<number, number>>,
): AutomationTaskFilter | null {
  const normalized = normalizeTaskFilter(filter);
  if (normalized === null) return null;
  const remap = (levels: number[]): number[] => levels.map((level) => mapping[level] ?? level);
  return normalizeTaskFilter({
    priorities: { with: remap(normalized.priorities.with), without: remap(normalized.priorities.without) },
    labels: normalized.labels,
  });
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}
