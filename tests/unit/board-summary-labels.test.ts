/**
 * Unit tests for the label-vocabulary block kangentic_board_summary reports.
 *
 * The gap this closes: an agent about to label a task had no way to ask what
 * labels the board already uses, so it invented a fresh one and fragmented the
 * vocabulary over time. board_summary already loaded every label-bearing
 * source, so the answer cost no new query and no new tool.
 *
 * Two layers are covered: the pure tally/format pair (exhaustively), and one
 * handler-level test proving all three sources are actually wired in - a tally
 * that is correct but fed only active tasks would pass every pure test and
 * still report a vocabulary that barely exists on a mature board.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted repository mocks - registered before the import under test so no
// better-sqlite3 binary is needed. Mirrors mcp-create-task-labels.test.ts.
// ---------------------------------------------------------------------------

const mockTaskList = vi.fn();
const mockTaskListArchived = vi.fn();
const mockSwimlaneList = vi.fn();
const mockBacklogList = vi.fn();
const mockSessionListAllSummaries = vi.fn();

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = mockTaskList;
    listArchived = mockTaskListArchived;
    countArchived = () => mockTaskListArchived().length;
  },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { listHome = () => this.listAll(); listAll = mockSwimlaneList; },
}));
vi.mock('../../src/main/db/repositories/backlog-repository', () => ({
  BacklogRepository: class { list = mockBacklogList; },
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class { listAllSummaries = mockSessionListAllSummaries; },
}));

import {
  handleBoardSummary,
  formatLabelVocabulary,
} from '../../src/main/agent/commands/analytics-commands';
import { tallyLabelUsage } from '../../src/shared/board/label-usage';
import type { CommandContext } from '../../src/main/agent/commands/types';

// ---------------------------------------------------------------------------
// tallyLabelUsage
// ---------------------------------------------------------------------------

describe('tallyLabelUsage', () => {
  it('counts label uses, not items', async () => {
    const { counts } = tallyLabelUsage([['a', 'b'], ['a'], ['a', 'c']]);
    expect(counts.get('a')).toBe(3);
    expect(counts.get('b')).toBe(1);
    expect(counts.get('c')).toBe(1);
  });

  it('counts labelled ITEMS separately, so a multi-label item counts once', async () => {
    // The two figures measure different things and the summary prints both;
    // conflating them makes the numbers fail to reconcile for a reader.
    const { counts, labelledItems } = tallyLabelUsage([['a', 'b', 'c'], ['a']]);
    expect(labelledItems).toBe(2);
    expect([...counts.values()].reduce((sum, count) => sum + count, 0)).toBe(4);
  });

  it('ignores items with no labels, and null/undefined lists', async () => {
    const { counts, labelledItems } = tallyLabelUsage([[], null, undefined, ['a']]);
    expect(labelledItems).toBe(1);
    expect(counts.size).toBe(1);
  });

  it('returns an empty tally for no items at all', async () => {
    const { counts, labelledItems } = tallyLabelUsage([]);
    expect(counts.size).toBe(0);
    expect(labelledItems).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// formatLabelVocabulary
// ---------------------------------------------------------------------------

describe('formatLabelVocabulary', () => {
  it('says so explicitly when there are no labels', async () => {
    // "none yet" rather than an omitted block: the agent must be able to tell
    // an empty vocabulary from a missing feature.
    expect(formatLabelVocabulary(new Map(), 0)).toEqual(['Labels in use: none yet.']);
  });

  it('orders by count descending', async () => {
    const text = formatLabelVocabulary(new Map([['rare', 1], ['common', 9], ['mid', 4]]), 14).join('\n');
    expect(text.indexOf('common')).toBeLessThan(text.indexOf('mid'));
    expect(text.indexOf('mid')).toBeLessThan(text.indexOf('rare'));
  });

  it('breaks count ties alphabetically so output is stable across calls', async () => {
    const text = formatLabelVocabulary(new Map([['zebra', 2], ['alpha', 2]]), 4).join('\n');
    expect(text.indexOf('alpha')).toBeLessThan(text.indexOf('zebra'));
  });

  it('reports the distinct count and the labelled-item count', async () => {
    const [header] = formatLabelVocabulary(new Map([['a', 3], ['b', 1]]), 3);
    expect(header).toBe('Labels in use (2 distinct, 3 labelled items):');
  });

  it('singularizes a single labelled item', async () => {
    const [header] = formatLabelVocabulary(new Map([['a', 1]]), 1);
    expect(header).toContain('1 labelled item)');
  });

  it('renders each label with its count', async () => {
    expect(formatLabelVocabulary(new Map([['terminal', 41]]), 41).join('\n')).toContain('terminal (41)');
  });

  it('caps the list and reports how many were omitted', async () => {
    const counts = new Map<string, number>();
    for (let index = 0; index < 45; index++) counts.set(`label-${index}`, 45 - index);
    const lines = formatLabelVocabulary(counts, 45);
    expect(lines.join('\n')).toContain('... and 15 more');
    // The 30 kept are the most-used ones, not an arbitrary slice.
    expect(lines.join('\n')).toContain('label-0 (45)');
    expect(lines.join('\n')).not.toContain('label-44');
  });

  it('adds no "and N more" line when everything fits', async () => {
    expect(formatLabelVocabulary(new Map([['a', 1]]), 1).join('\n')).not.toContain('more');
  });

  it('wraps a wide vocabulary instead of emitting one enormous line', async () => {
    const counts = new Map<string, number>();
    for (let index = 0; index < 20; index++) counts.set(`a-fairly-long-label-${index}`, 1);
    const lines = formatLabelVocabulary(counts, 20);
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(110);
  });
});

// ---------------------------------------------------------------------------
// handleBoardSummary wiring
// ---------------------------------------------------------------------------

function makeContext(): CommandContext {
  return { getProjectDb: vi.fn(() => ({}) as never) } as unknown as CommandContext;
}

describe('handleBoardSummary - label vocabulary wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSwimlaneList.mockReturnValue([{ id: 'lane-1', name: 'To Do', role: 'todo', is_archived: 0 }]);
    mockSessionListAllSummaries.mockReturnValue({});
  });

  it('counts labels across active tasks, archived tasks, AND backlog items', async () => {
    // The load-bearing case: on a mature board most of the vocabulary lives in
    // Done, so an active-only tally would under-report it badly.
    mockTaskList.mockReturnValue([{ id: 't1', session_id: null, labels: ['mcp', 'ui'] }]);
    mockTaskListArchived.mockReturnValue([{ id: 't2', labels: ['mcp'] }, { id: 't3', labels: ['mcp'] }]);
    mockBacklogList.mockReturnValue([{ id: 'b1', labels: ['ui'] }]);

    const result = await handleBoardSummary({}, makeContext());

    expect(result.success).toBe(true);
    expect(result.message).toContain('Labels in use (2 distinct, 4 labelled items):');
    expect(result.message).toContain('mcp (3)');
    expect(result.message).toContain('ui (2)');
  });

  it('reports the empty vocabulary rather than omitting the block', async () => {
    mockTaskList.mockReturnValue([{ id: 't1', session_id: null, labels: [] }]);
    mockTaskListArchived.mockReturnValue([]);
    mockBacklogList.mockReturnValue([]);

    const result = await handleBoardSummary({}, makeContext());

    expect(result.message).toContain('Labels in use: none yet.');
  });

  it('exposes the tally as structured data, ordered like the message', async () => {
    mockTaskList.mockReturnValue([{ id: 't1', session_id: null, labels: ['ui'] }]);
    mockTaskListArchived.mockReturnValue([{ id: 't2', labels: ['mcp'] }, { id: 't3', labels: ['mcp'] }]);
    mockBacklogList.mockReturnValue([]);

    const result = await handleBoardSummary({}, makeContext());

    expect((result.data as { labels: Array<{ name: string; count: number; color: string | null }> }).labels).toEqual([
      { name: 'mcp', count: 2, color: null },
      { name: 'ui', count: 1, color: null },
    ]);
  });

  it('prints each label color, the palette, and the project priority scale', async () => {
    // An agent had no way to see which labels were colored or what colors to
    // pick, so every label it made was grey; and it was told a fixed 0-4 scale
    // the user can rename and extend.
    mockTaskList.mockReturnValue([{ id: 't1', session_id: null, labels: ['regression', 'ui'] }]);
    mockTaskListArchived.mockReturnValue([]);
    mockBacklogList.mockReturnValue([]);
    const context = {
      ...makeContext(),
      getBacklogDisplayConfig: () => ({
        priorities: [{ label: 'None', color: '#6b7280' }, { label: 'P1', color: '#ef4444' }],
        labelColors: { regression: '#f97316' },
      }),
    } as unknown as CommandContext;

    const result = await handleBoardSummary({}, context);

    expect(result.message).toContain('regression #f97316 (1)');
    expect(result.message).toContain('ui (1)');
    expect(result.message).toMatch(/Label palette \(pick one to color a label\): #6b7280 gray, #ef4444 red,/);
    expect(result.message).toContain('Priorities: 0 None, 1 P1');
    const data = result.data as { labels: Array<{ name: string; color: string | null }>; priorities: Array<{ index: number; name: string }> };
    expect(data.labels.find((entry) => entry.name === 'regression')?.color).toBe('#f97316');
    expect(data.priorities).toEqual([{ index: 0, name: 'None' }, { index: 1, name: 'P1' }]);
  });

  it('still reports the pre-existing column and task counts', async () => {
    // Guard against the label block displacing what the summary already said.
    mockTaskList.mockReturnValue([{ id: 't1', session_id: 's1', labels: ['mcp'] }]);
    mockTaskListArchived.mockReturnValue([]);
    mockBacklogList.mockReturnValue([]);

    const result = await handleBoardSummary({}, makeContext());

    expect(result.message).toContain('To Do: 1 task(s) (1 active session)');
    expect(result.message).toContain('Active tasks: 1');
    expect(result.message).toContain('Active sessions: 1');
  });
});

// ---------------------------------------------------------------------------
// handleBoardSummary - agent slots
//
// #1409: an agent told the owner the cap was 8 (the docs' default) when it was
// 20, because nothing it could call reported the live cap.
// ---------------------------------------------------------------------------

describe('handleBoardSummary - agent slots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSwimlaneList.mockReturnValue([{ id: 'lane-1', name: 'To Do', role: 'todo', is_archived: 0 }]);
    mockTaskList.mockReset();
    mockTaskList.mockReturnValue([]);
    mockTaskListArchived.mockReturnValue([]);
    mockBacklogList.mockReturnValue([]);
    mockSessionListAllSummaries.mockReturnValue({});
  });

  it('prints the live cap with what runs and waits, and labels the data as this computer\'s', async () => {
    const context = { ...makeContext(), readAgentSlots: () => ({ running: 3, queued: 2, cap: 20 }) } as unknown as CommandContext;

    const result = await handleBoardSummary({}, context);

    expect(result.message).toContain(
      'Agent slots (this computer, all projects): 3 of 20 running, 2 queued. Set by Max concurrent sessions (default 8).',
    );
    expect((result.data as { agentSlots: unknown }).agentSlots).toEqual({ running: 3, queued: 2, cap: 20, location: 'local' });
  });

  it('says no limit when the Agent queue switch is off, and still counts what waits on a column', async () => {
    const context = { ...makeContext(), readAgentSlots: () => ({ running: 12, queued: 2, cap: null }) } as unknown as CommandContext;

    const result = await handleBoardSummary({}, context);

    expect(result.message).toContain('Agent slots (this computer, all projects): 12 running, 2 queued, no limit.');
    expect((result.data as { agentSlots: { cap: number | null } }).agentSlots.cap).toBeNull();
  });

  it('leaves the line and the field out when the context cannot read the slots', async () => {
    const result = await handleBoardSummary({}, makeContext());

    expect(result.message).not.toContain('Agent slots');
    expect(result.data).not.toHaveProperty('agentSlots');
  });
});

// ---------------------------------------------------------------------------
// handleBoardSummary - the done lane's presentation
//
// listBoardColumns (not listActiveSwimlanes) is what makes the done lane show
// up in this summary at all: it is persisted `is_archived = 1` by
// construction, so an active-only filter drops it silently. Once it is
// included, it gets a different line and a different columnData shape than
// every other lane, because it holds no live tasks by construction - see the
// isDoneLane branch in handleBoardSummary.
//
// This describe block has its own beforeEach: the "label vocabulary wiring"
// block above scopes its beforeEach to its own describe, so
// mockSessionListAllSummaries / mockBacklogList / mockTaskListArchived are
// never armed for a sibling block.
// ---------------------------------------------------------------------------

describe('handleBoardSummary - done lane presentation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSessionListAllSummaries.mockReturnValue({});
    mockBacklogList.mockReturnValue([]);
  });

  it('lists the done lane at all, prints its own "N completed" line, and carries completedCount only on its own columnData entry', async () => {
    mockSwimlaneList.mockReturnValue([
      { id: 'lane-todo', name: 'To Do', role: 'todo', is_archived: 0 },
      { id: 'lane-done', name: 'Done', role: 'done', is_archived: 1 },
    ]);
    // clearAllMocks does not touch a prior mockImplementation, and this file's
    // shared beforeEach never re-arms mockTaskList itself (each test in the
    // sibling block sets it directly) - reset first so this test does not
    // depend on execution order.
    mockTaskList.mockReset();
    mockTaskList.mockImplementation((swimlaneId: string) =>
      swimlaneId === 'lane-todo' ? [{ id: 't1', session_id: null, labels: [] }] : [],
    );
    mockTaskListArchived.mockReturnValue([{ id: 't2', labels: [] }, { id: 't3', labels: [] }]);

    const result = await handleBoardSummary({}, makeContext());

    expect(result.success).toBe(true);

    // Part 1: the done lane appears in the summary at all. A revert to
    // listActiveSwimlanes filters it out of allSwimlanes entirely (it is
    // persisted is_archived = 1), so this line would vanish along with it -
    // this is the regression tests/unit/column-archived-filter-single-source.test.ts
    // cannot see, since it is a static scan for hand-rolled `!is_archived`
    // filters, not for which resolver function got called.
    expect(result.message).toContain('Done: 2 completed');
    // Part 2: it does NOT get the normal "N task(s)" treatment a lane with
    // zero live tasks would otherwise print.
    expect(result.message).not.toContain('Done: 0 task(s)');

    // Part 3: completedCount is set only on the done lane's columnData entry.
    const columns = (result.data as {
      columns: Array<{ name: string; role: string | null; taskCount: number; completedCount?: number }>;
    }).columns;
    const doneColumn = columns.find((column) => column.name === 'Done');
    const todoColumn = columns.find((column) => column.name === 'To Do');
    expect(doneColumn).toBeDefined();
    expect(doneColumn?.completedCount).toBe(2);
    expect(todoColumn).toBeDefined();
    expect(todoColumn && 'completedCount' in todoColumn).toBe(false);
  });
});
