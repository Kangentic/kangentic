/**
 * `boardWaitReader` / `readBoardWaits` (#1333): a Board Wait is a column whose
 * turn-end rows make it a person's gate, read live from the rows over real,
 * migrated SQLite. The reader reads each column's rows once across many calls,
 * and a board that cannot be read reports and shows no Board Wait.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({
  dbs: new Map<string, unknown>(),
  throwFor: new Set<string>(),
  reports: [] as Array<{ error: unknown; options: unknown }>,
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false } }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => {
    if (harness.throwFor.has(projectId)) throw new Error(`Cannot open ${projectId}`);
    return harness.dbs.get(projectId) ?? null;
  },
  getProjectDb: (projectId: string) => harness.dbs.get(projectId),
}));
vi.mock('../../src/main/workflows/workflow-report', () => ({
  workflowEngineReporter: { report: (error: unknown, options: unknown) => { harness.reports.push({ error, options }); } },
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const { boardWaitReader, readBoardWaits } = await import('../../src/main/workflows/workflow-wait');
const { routeCandidates } = await import('../../src/shared/workflows/workflow-route');

import { openTestDatabase } from './helpers/test-database';

describe('Board Waits', () => {
  let db: Database.Database;

  beforeEach(() => {
    harness.dbs.clear();
    harness.throwFor.clear();
    harness.reports.length = 0;
    db = openTestDatabase();
    db.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(db);
    harness.dbs.set('home', db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function lanes() {
    return new SwimlaneRepository(db).listAll();
  }

  function laneId(name: string): string {
    const found = lanes().find((candidate) => candidate.name === name);
    if (!found) throw new Error(`No column ${name}`);
    return found.id;
  }

  /** Code Review's only turn-end row sends a card back: a person's gate. */
  function makeCodeReviewAGate(): void {
    new AutomationRepository(db).replaceForColumn(laneId('Code Review'), [{
      name: 'Back',
      type: 'move_to_column',
      trigger: 'turn_end',
      enabled: true,
      config: { targetColumn: 'Executing' },
      final_line: 'Verdict: Blocked',
    }]);
  }

  it('reads a column whose only turn-end row sends a card back as a Board Wait, and nothing else', () => {
    makeCodeReviewAGate();

    const waits = readBoardWaits('home', lanes(), null);

    expect([...waits]).toEqual([laneId('Code Review')]);
  });

  it('finds no Board Wait on a board with no turn-end rows', () => {
    expect(readBoardWaits('home', lanes(), null).size).toBe(0);
  });

  describe('boardWaitReader', () => {
    it('reads each column\'s turn-end rows once across many calls, and answers the same each time', () => {
      makeCodeReviewAGate();
      const boardLanes = lanes();
      const getForTrigger = vi.spyOn(AutomationRepository.prototype, 'getForTrigger');
      const read = boardWaitReader();

      const first = read('home', boardLanes, null);
      const callsAfterFirst = getForTrigger.mock.calls.length;
      const second = read('home', boardLanes, null);
      const third = read('home', boardLanes, null);

      expect([...first]).toEqual([laneId('Code Review')]);
      expect([...second]).toEqual([...first]);
      expect([...third]).toEqual([...first]);
      // One read per column a route can use, then none for the later calls.
      expect(callsAfterFirst).toBe(routeCandidates(boardLanes).length);
      expect(getForTrigger.mock.calls.length).toBe(callsAfterFirst);
      const columnsRead = getForTrigger.mock.calls.map(([swimlaneId, trigger]) => `${swimlaneId}:${trigger}`);
      expect(new Set(columnsRead).size).toBe(columnsRead.length);
      expect(getForTrigger.mock.calls.every(([, trigger]) => trigger === 'turn_end')).toBe(true);
    });

    it('reads fresh for each reader, so a new view build sees a changed row', () => {
      const boardLanes = lanes();
      expect(boardWaitReader()('home', boardLanes, null).size).toBe(0);

      makeCodeReviewAGate();

      expect(boardWaitReader()('home', boardLanes, null).has(laneId('Code Review'))).toBe(true);
    });

    it('reports a board whose database cannot be read, and shows no Board Wait', () => {
      harness.throwFor.add('broken');
      const read = boardWaitReader();

      const waits = read('broken', lanes(), null);

      expect(waits.size).toBe(0);
      expect(harness.reports).toHaveLength(1);
      expect((harness.reports[0].options as { tags: Record<string, string> }).tags).toEqual({ stage: 'board_waits_read' });
    });

    it('shows no Board Wait, and reports nothing, for a project with no open database', () => {
      const waits = boardWaitReader()('not-open', lanes(), null);

      expect(waits.size).toBe(0);
      expect(harness.reports).toHaveLength(0);
    });
  });
});
