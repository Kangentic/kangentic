import { describe, it, expect } from 'vitest';
import {
  hasTaskFilter,
  matchesTaskFilter,
  normalizeTaskFilter,
  priorityLevelIndex,
  remapTaskFilterPriorities,
  boardFilterUsesModes,
  taskFilterReadProblem,
  taskFilterFromBoard,
  taskFilterFromJson,
  taskFilterToBoard,
  taskFilterToJson,
} from '../../src/shared/automations/automation-filter';
import { DEFAULT_PRIORITY_CONFIG, type AutomationTaskFilter } from '../../src/shared/types';

const LEVELS = DEFAULT_PRIORITY_CONFIG;

/** A stored filter: With lists as given, Without lists as given or empty. */
function filterOf(priorities: number[], labels: string[], withoutPriorities: number[] = [], withoutLabels: string[] = []): AutomationTaskFilter {
  return { priorities: { with: priorities, without: withoutPriorities }, labels: { with: labels, without: withoutLabels } };
}

describe('matchesTaskFilter', () => {
  it('matches every task when a row has no Task lines', () => {
    expect(matchesTaskFilter(null, { priority: 0, labels: null })).toBe(true);
    expect(matchesTaskFilter(undefined, { priority: 4, labels: ['bug'] })).toBe(true);
    expect(matchesTaskFilter({ priorities: [], labels: [] }, { priority: 2, labels: [] })).toBe(true);
  });

  it('checks the priority only when priorities are listed', () => {
    const filter = { priorities: [3, 4], labels: [] };
    expect(matchesTaskFilter(filter, { priority: 4, labels: null })).toBe(true);
    expect(matchesTaskFilter(filter, { priority: 2, labels: ['bug'] })).toBe(false);
  });

  it('matches a task carrying any one of the listed labels', () => {
    const filter = { priorities: [], labels: ['bug', 'ui'] };
    expect(matchesTaskFilter(filter, { priority: 0, labels: ['ui', 'other'] })).toBe(true);
    expect(matchesTaskFilter(filter, { priority: 0, labels: ['other'] })).toBe(false);
  });

  it('needs both lists to hold when both are set', () => {
    const filter = { priorities: [3], labels: ['bug'] };
    expect(matchesTaskFilter(filter, { priority: 3, labels: ['bug'] })).toBe(true);
    expect(matchesTaskFilter(filter, { priority: 3, labels: ['ui'] })).toBe(false);
    expect(matchesTaskFilter(filter, { priority: 1, labels: ['bug'] })).toBe(false);
  });

  it('fails a label filter for a task with null or missing labels', () => {
    const filter = { priorities: [], labels: ['bug'] };
    expect(matchesTaskFilter(filter, { priority: 0, labels: null })).toBe(false);
    expect(matchesTaskFilter(filter, { priority: 0, labels: undefined })).toBe(false);
  });
});

describe('normalizeTaskFilter', () => {
  it('dedupes, sorts priorities, trims labels, and keeps label order', () => {
    expect(normalizeTaskFilter({ priorities: [3, 1, 3], labels: [' ui ', 'bug', 'ui'] }))
      .toEqual(filterOf([1, 3], ['ui', 'bug']));
  });

  it('reads no usable entry as null', () => {
    expect(normalizeTaskFilter(null)).toBeNull();
    expect(normalizeTaskFilter({ priorities: [], labels: ['  ', ''] })).toBeNull();
    expect(hasTaskFilter({ filter: { priorities: [], labels: [] } })).toBe(false);
    expect(hasTaskFilter({ filter: { priorities: [0], labels: [] } })).toBe(true);
  });

  it('drops a level that is negative, fractional or not a number', () => {
    expect(normalizeTaskFilter({ priorities: [-1, 1.5, Number.NaN, 2], labels: [] })).toEqual(filterOf([2], []));
    expect(normalizeTaskFilter({ priorities: [-1], labels: [] })).toBeNull();
  });
});

describe('stored JSON', () => {
  it('round-trips and reads an unusable blob as none', () => {
    const json = taskFilterToJson({ priorities: [2], labels: ['bug'] });
    expect(json).toBe(JSON.stringify(filterOf([2], ['bug'])));
    expect(taskFilterFromJson(json)).toEqual(filterOf([2], ['bug']));
    expect(taskFilterToJson(null)).toBeNull();
    expect(taskFilterFromJson(null)).toBeNull();
    expect(taskFilterFromJson('not json')).toBeNull();
    expect(taskFilterFromJson('[1]')).toBeNull();
  });
});

describe('taskFilterFromBoard', () => {
  it('reads level names without regard to case or padding', () => {
    const result = taskFilterFromBoard({ priorities: ['urgent', ' High '], labels: ['bug'] }, LEVELS);
    expect(result).toEqual({ filter: filterOf([3, 4], ['bug']), unknownPriorities: [], malformed: false });
    expect(priorityLevelIndex('MEDIUM', LEVELS)).toBe(2);
    expect(priorityLevelIndex('  ', LEVELS)).toBeNull();
  });

  it('reports a name no level has, and keeps the names it knows', () => {
    const result = taskFilterFromBoard({ priorities: ['Low', 'Critical'] }, LEVELS);
    expect(result.unknownPriorities).toEqual(['Critical']);
    expect(result.malformed).toBe(false);
    expect(result.filter).toEqual(filterOf([1], []));
  });

  it('reads absent as no filter', () => {
    expect(taskFilterFromBoard(undefined, LEVELS)).toEqual({ filter: null, unknownPriorities: [], malformed: false });
    expect(taskFilterFromBoard(null, LEVELS)).toEqual({ filter: null, unknownPriorities: [], malformed: false });
  });

  it('flags a shape that is not { priorities?, labels? } of strings', () => {
    for (const value of ['High', 5, ['High'], { priorities: ['High'], extra: 1 }, { priorities: 'High' }, { labels: [1] }, { priorities: [2] }]) {
      expect(taskFilterFromBoard(value, LEVELS).malformed, JSON.stringify(value)).toBe(true);
    }
  });
});

describe('taskFilterToBoard', () => {
  it('writes level names and labels', () => {
    expect(taskFilterToBoard({ priorities: [4, 3], labels: ['bug'] }, LEVELS)).toEqual({ priorities: ['High', 'Urgent'], labels: ['bug'] });
    expect(taskFilterToBoard({ priorities: [], labels: ['bug'] }, LEVELS)).toEqual({ labels: ['bug'] });
  });

  it('leaves out a level the list lacks, and is null when nothing is left', () => {
    expect(taskFilterToBoard({ priorities: [1, 9], labels: [] }, LEVELS)).toEqual({ priorities: ['Low'] });
    expect(taskFilterToBoard({ priorities: [9], labels: [] }, LEVELS)).toBeNull();
    expect(taskFilterToBoard(null, LEVELS)).toBeNull();
  });
});

describe('remapTaskFilterPriorities', () => {
  it('maps a deleted level to 0 as the Priorities editor does, and merges duplicates', () => {
    // Level 2 deleted: 0,1 stay, 2 -> 0, 3 -> 2, 4 -> 3.
    const mapping = { 0: 0, 1: 1, 2: 0, 3: 2, 4: 3 };
    expect(remapTaskFilterPriorities({ priorities: [0, 2, 4], labels: ['bug'] }, mapping))
      .toEqual(filterOf([0, 3], ['bug']));
  });

  it('follows a reorder, keeps a level the mapping does not name, and passes null through', () => {
    expect(remapTaskFilterPriorities({ priorities: [1, 2], labels: [] }, { 1: 2, 2: 1 })).toEqual(filterOf([1, 2], []));
    expect(remapTaskFilterPriorities({ priorities: [1], labels: [] }, { 1: 3 })).toEqual(filterOf([3], []));
    expect(remapTaskFilterPriorities({ priorities: [4], labels: [] }, { 1: 3 })).toEqual(filterOf([4], []));
    expect(remapTaskFilterPriorities(null, { 1: 3 })).toBeNull();
  });

  it('remaps the Without list too, so a row keeps skipping the tasks it skipped (#1303)', () => {
    expect(remapTaskFilterPriorities(filterOf([], [], [2, 4]), { 2: 1, 4: 3 })).toEqual(filterOf([], [], [1, 3]));
  });
});

describe('With and Without (#1303)', () => {
  it('matches a task that has none of a Without list, and fails one that has any', () => {
    const notBugOrFeature = filterOf([], [], [], ['bug', 'feature']);
    expect(matchesTaskFilter(notBugOrFeature, { priority: 0, labels: ['docs'] })).toBe(true);
    expect(matchesTaskFilter(notBugOrFeature, { priority: 0, labels: null })).toBe(true);
    expect(matchesTaskFilter(notBugOrFeature, { priority: 0, labels: ['docs', 'feature'] })).toBe(false);
    expect(matchesTaskFilter(filterOf([], [], [4]), { priority: 4, labels: [] })).toBe(false);
    expect(matchesTaskFilter(filterOf([], [], [4]), { priority: 3, labels: [] })).toBe(true);
  });

  it('needs both lists of a kind to hold when both are set', () => {
    const bugNotUi = filterOf([], ['bug'], [], ['ui']);
    expect(matchesTaskFilter(bugNotUi, { priority: 0, labels: ['bug'] })).toBe(true);
    expect(matchesTaskFilter(bugNotUi, { priority: 0, labels: ['bug', 'ui'] })).toBe(false);
    expect(matchesTaskFilter(bugNotUi, { priority: 0, labels: ['docs'] })).toBe(false);
  });

  it('reads a stored bare list as With, so a row an older build saved matches the same tasks', () => {
    expect(taskFilterFromJson('{"priorities":[3],"labels":["bug"]}')).toEqual(filterOf([3], ['bug']));
    expect(taskFilterFromJson('{"labels":{"without":["bug"]}}')).toEqual(filterOf([], [], [], ['bug']));
  });

  it('writes a kind with no Without list as the bare list, and the object form otherwise', () => {
    expect(taskFilterToBoard(filterOf([4], ['bug']), LEVELS)).toEqual({ priorities: ['Urgent'], labels: ['bug'] });
    expect(taskFilterToBoard(filterOf([], ['bug'], [], ['ui']), LEVELS)).toEqual({ labels: { with: ['bug'], without: ['ui'] } });
    expect(taskFilterToBoard(filterOf([], [], [1]), LEVELS)).toEqual({ priorities: { without: ['Low'] } });
    expect(boardFilterUsesModes({ priorities: ['Urgent'], labels: ['bug'] })).toBe(false);
    expect(boardFilterUsesModes({ labels: { without: ['bug'] } })).toBe(true);
  });

  it('reads both written forms, and flags an object kind with a key other than with or without', () => {
    expect(taskFilterFromBoard({ priorities: { with: ['High'], without: ['low'] }, labels: { without: ['bug'] } }, LEVELS))
      .toEqual({ filter: filterOf([3], [], [1], ['bug']), unknownPriorities: [], malformed: false });
    expect(taskFilterFromBoard({ priorities: { without: ['Critical'] } }, LEVELS).unknownPriorities).toEqual(['Critical']);
    for (const value of [{ labels: { only: ['bug'] } }, { labels: { without: 'bug' } }, { labels: { with: [1] } }]) {
      expect(taskFilterFromBoard(value, LEVELS).malformed, JSON.stringify(value)).toBe(true);
    }
  });

  it('names the field and the fix in the sentence an MCP refusal carries', () => {
    expect(taskFilterReadProblem(taskFilterFromBoard({ labels: 'bug' }, LEVELS), LEVELS, 'firstMessageFilter'))
      .toMatch(/^firstMessageFilter must be .*"without"/);
    expect(taskFilterReadProblem(taskFilterFromBoard({ priorities: ['Critical'] }, LEVELS), LEVELS, 'filter'))
      .toBe('filter.priorities has "Critical", which is not one of this project\'s priority levels (None, Low, Medium, High, Urgent).');
    expect(taskFilterReadProblem(taskFilterFromBoard({ labels: ['bug'] }, LEVELS), LEVELS, 'filter')).toBeNull();
  });
});
