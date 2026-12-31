/**
 * `{{columns}}` on real, migrated SQLite: one line per column a task can visit,
 * with how many of the last finished tasks went through it once any has
 * finished. The counts come from `task_moves`, which every move writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false } }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const db = harness.dbs.get(projectId);
    if (!db) throw new Error(`No database for ${projectId}`);
    return db;
  },
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { BoardRepository } = await import('../../src/main/db/repositories/board-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const { buildWorkflowAgentFirstMessage, describeColumnsForPlanning } = await import('../../src/main/workflows/workflow-agent-prompt');
const { INLINE_PROMPT_BUDGET, commandLineLength } = await import('../../src/main/agent/shared/prompt-budget');
const { PERSON_GATE_LINE } = await import('../../src/main/workflows/workflow-wait');
const { workflowEngineReporter } = await import('../../src/main/workflows/workflow-report');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Workflow, WorkflowDraftTask } from '../../src/shared/types';

describe('{{columns}}', () => {
  let db: Database.Database;

  beforeEach(() => {
    harness.dbs.clear();
    db = openTestDatabase();
    db.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(db);
    harness.dbs.set('home', db);
  });

  function lane(name: string): string {
    const found = new SwimlaneRepository(db).listAll().find((candidate) => candidate.name === name || candidate.role === name);
    if (!found) throw new Error(`No column ${name}`);
    return found.id;
  }

  it('names each column a task can visit, and no counts before any task has finished', () => {
    const lines = describeColumnsForPlanning('home').split('\n');
    expect(lines[0]).toMatch(/^1\. Planning: An agent in plan mode, whose plan the user approves unless a task sets its own planApproval\. Wait: /);
    expect(lines.some((line) => line.includes('finished tasks'))).toBe(false);
  });

  it('says when Kangentic approves a plan column\'s plans', () => {
    new SwimlaneRepository(db).update({ id: lane('Planning'), plan_approval: 'automatic' });
    const lines = describeColumnsForPlanning('home').split('\n');
    expect(lines[0]).toMatch(/^1\. Planning: An agent in plan mode, whose plan Kangentic approves unless a task sets its own planApproval\. Wait: /);
  });

  it('counts how many of the last finished tasks went through each column', () => {
    const tasks = new TaskRepository(db);
    for (const title of ['One', 'Two']) {
      const task = tasks.create({ title, description: '', swimlane_id: lane('todo') });
      tasks.move({ taskId: task.id, targetSwimlaneId: lane('Executing'), targetPosition: 0 }, { origin: 'workflow' });
      tasks.move({ taskId: task.id, targetSwimlaneId: lane('done'), targetPosition: 0 }, { origin: 'workflow' });
    }
    // Done is the archive lane (`is_archived`), which the counts must still find.
    const lines = describeColumnsForPlanning('home').split('\n');
    expect(lines.find((line) => line.startsWith('2. Executing'))).toContain('2 of the last 2 finished tasks went through it.');
    expect(lines.find((line) => line.startsWith('1. Planning'))).toContain('0 of the last 2 finished tasks went through it.');
  });

  /**
   * A column whose only exit rows send a task back is a person's gate: the
   * workflow step never moves a card out of it. The planner has to know that,
   * or it puts a sign-off column on a route and the run stops there unplanned.
   */
  describe("a person's gate", () => {
    function setTurnEndRows(
      columnName: string,
      rows: Array<{ name: string; finalLine: string; targetColumn: string; enabled?: boolean; trigger?: 'turn_end' | 'exit' }>,
    ): void {
      new AutomationRepository(db).replaceForColumn(lane(columnName), rows.map((row) => ({
        name: row.name,
        type: 'move_to_column',
        trigger: row.trigger ?? 'turn_end',
        enabled: row.enabled ?? true,
        config: { targetColumn: row.targetColumn },
        final_line: row.finalLine,
      })));
    }

    function lineOf(columnName: string): string {
      const line = describeColumnsForPlanning('home').split('\n').find((candidate) => candidate.includes(`. ${columnName}: `));
      if (!line) throw new Error(`No line for ${columnName}`);
      return line;
    }

    it('says only a person moves a card out of a column whose rows only send it back', () => {
      setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' }]);
      expect(lineOf('Code Review')).toMatch(/^3\. Code Review: An agent\. Only a person moves a card out of it\. /);
    });

    it('says nothing of the kind once a row moves the card forward', () => {
      setTurnEndRows('Code Review', [
        { name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' },
        { name: 'On', finalLine: 'Verdict: Ready', targetColumn: 'Testing' },
      ]);
      expect(lineOf('Code Review')).not.toContain(PERSON_GATE_LINE);
    });

    it('says nothing of the kind on a column with no exit rows', () => {
      expect(describeColumnsForPlanning('home')).not.toContain(PERSON_GATE_LINE);
    });

    // #1333: the line the planning prompt's Wait rule reads, in its three shapes.
    describe('its Wait clause', () => {
      it('is on at a person\'s gate', () => {
        setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' }]);
        expect(lineOf('Code Review')).toContain('Wait: on.');
      });

      it('names the row that decides when a card leaves a column with a forward row', () => {
        setTurnEndRows('Code Review', [
          { name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' },
          { name: 'On to Testing', finalLine: 'Verdict: Ready', targetColumn: 'Testing' },
        ]);
        expect(lineOf('Code Review')).toContain('Wait: off unless the user asks. Its On to Testing automation decides when a card leaves.');
      });

      // #1352: a plan step's Wait is the task's plan approval.
      it('says a plan-mode column\'s Wait is its plan approval, the same as planApproval "manual"', () => {
        expect(lineOf('Planning')).toContain('Wait: its plan approval. In wait, it means the user approves the plan, the same as planApproval "manual".');
        expect(lineOf('Code Review')).not.toContain('its plan approval');
      });

      it('says "Wait: on." for a plan-mode column that is also a person\'s gate', () => {
        new SwimlaneRepository(db).update({ id: lane('Code Review'), permission_mode: 'plan' });
        setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' }]);
        expect(lineOf('Code Review')).toContain('Wait: on.');
        expect(lineOf('Code Review')).not.toContain('its plan approval');
      });

      it('says no automation moves a card out of a column with no rows', () => {
        expect(lineOf('Code Review')).toContain('Wait: off unless the user asks. No automation moves a card out of it.');
      });

      it('is left off every line when the board\'s automation rows cannot be read', () => {
        setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' }]);
        const readSpy = vi.spyOn(AutomationRepository.prototype, 'listForColumn').mockImplementation(() => {
          throw new Error('automation read failed');
        });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const lines = describeColumnsForPlanning('home').split('\n');
          // Every column is still listed, with no clause that would claim what the rows say.
          expect(lines.length).toBeGreaterThan(1);
          expect(lines.some((line) => line.includes('Wait:'))).toBe(false);
          expect(lines.some((line) => line.includes(PERSON_GATE_LINE))).toBe(false);
        } finally {
          readSpy.mockRestore();
          warnSpy.mockRestore();
        }
      });
    });

    it('ignores a disabled forward row, so an enabled send-back row still makes a gate', () => {
      setTurnEndRows('Code Review', [
        { name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' },
        { name: 'On', finalLine: 'Verdict: Ready', targetColumn: 'Testing', enabled: false },
      ]);
      expect(lineOf('Code Review')).toContain(PERSON_GATE_LINE);
    });

    it('is not a gate when its only send-back row is disabled', () => {
      setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing', enabled: false }]);
      expect(lineOf('Code Review')).not.toContain(PERSON_GATE_LINE);
    });

    it('is not a gate from a send-back row on the exit trigger', () => {
      setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing', trigger: 'exit' }]);
      expect(lineOf('Code Review')).not.toContain(PERSON_GATE_LINE);
    });

    it('prints a description with line breaks as one line, adding no line to the output', () => {
      new SwimlaneRepository(db).update({ id: lane('Code Review'), description: 'Reviews the branch.\r\nFixes what it verifies.' });
      const lines = describeColumnsForPlanning('home').split('\n');
      const routeColumnCount = new SwimlaneRepository(db).listAll()
        .filter((candidate) => !candidate.is_ghost && !candidate.is_archived && candidate.role !== 'todo' && candidate.role !== 'done').length;
      expect(lineOf('Code Review')).toContain('Its purpose: Reviews the branch. Fixes what it verifies.');
      expect(lines).toHaveLength(routeColumnCount);
    });

    it('prints the column\'s purpose beside it', () => {
      new SwimlaneRepository(db).update({ id: lane('Code Review'), description: 'Reviews the branch.' });
      setTurnEndRows('Code Review', [{ name: 'Back', finalLine: 'Verdict: Blocked', targetColumn: 'Executing' }]);
      expect(lineOf('Code Review')).toContain(`${PERSON_GATE_LINE} Its purpose: Reviews the branch.`);
    });
  });

  // #1375: a task on another project's board routes through that board's
  // columns. The planner was shown only the home board's, so it routed such a
  // task with none of that board's purposes.
  describe('every board the workflow plans on', () => {
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'site', name: 'kangentic.com', path: '/projects/site' },
      { id: 'gone', name: 'removed-board', path: '/projects/gone' },
    ];
    const context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardConfigManager: { getDefaultBaseBranchForPath: () => 'main' },
    } as unknown as IpcContext;
    const SITE_PURPOSE = 'For work whose result a visitor looks at.';

    /** `{{columns}}` as the first message fills it, from a template that is nothing else. */
    function columnsOf(workflow: Workflow, reservedChars?: number): string {
      return buildWorkflowAgentFirstMessage(context, 'home', workflow, '{{columns}}', reservedChars);
    }

    function addSiteBoard(): void {
      const siteDb = openTestDatabase();
      siteDb.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(siteDb);
      harness.dbs.set('site', siteDb);
      const lanes = new SwimlaneRepository(siteDb);
      const design = lanes.listAll().find((candidate) => candidate.name === 'Code Review')!;
      lanes.update({ id: design.id, name: 'Design', description: SITE_PURPOSE });
    }

    function workflowWith(overrides: Partial<Workflow>): Workflow {
      return { ...new WorkflowRepository(db).create({ title: 'Sign-in' }), ...overrides };
    }

    function plannedOn(projectId: string): WorkflowDraftTask {
      return { key: 'routes', title: 'OAuth routes', project_id: projectId } as WorkflowDraftTask;
    }

    it('describes the home board, then a planned task\'s other board under its name, with its purposes', () => {
      addSiteBoard();
      const workflow = workflowWith({ draft: { tasks: [plannedOn('site')], links: [] } });

      const text = columnsOf(workflow);

      expect(text.startsWith(describeColumnsForPlanning('home'))).toBe(true);
      const [, siteSection] = text.split('Columns on "kangentic.com", for tasks on that board:\n');
      expect(siteSection).toBeDefined();
      expect(siteSection.split('\n').find((line) => line.includes('. Design: '))).toContain(`Its purpose: ${SITE_PURPOSE}`);
    });

    it('describes a board the agent was granted before any task is on it', () => {
      addSiteBoard();
      const workflow = workflowWith({ agent_read_project_ids: ['site'] });

      expect(columnsOf(workflow)).toContain('Columns on "kangentic.com", for tasks on that board:');
    });

    // Start drops the plan, so a started workflow's other boards come from the tasks created on them.
    it('describes a board a started workflow\'s task is on, with no plan left to name it', () => {
      addSiteBoard();
      const workflow = workflowWith({ draft: null });
      const siteDb = harness.dbs.get('site') as Database.Database;
      new TaskRepository(siteDb).create({
        title: 'OAuth routes',
        description: '',
        swimlane_id: new SwimlaneRepository(siteDb).listAll().find((candidate) => candidate.role === 'todo')!.id,
        workflow: {
          workflow_id: workflow.id,
          workflow_project_id: 'home',
          route_start_swimlane_id: null,
          route_last_swimlane_id: null,
          skipped_swimlane_ids: [],
          wait_swimlane_ids: [],
          canvas_x: null,
          canvas_y: null,
          plan_approval: null,
        },
      });

      expect(columnsOf(workflow)).toContain('Columns on "kangentic.com", for tasks on that board:');
    });

    it('describes the home board alone when no other board is in the plan, and leaves out a board with no database', () => {
      expect(columnsOf(workflowWith({}))).toBe(describeColumnsForPlanning('home'));

      const workflow = workflowWith({ draft: { tasks: [plannedOn('gone')], links: [] } });
      expect(columnsOf(workflow)).toBe(describeColumnsForPlanning('home'));
      // The read never creates a database for it.
      expect(harness.dbs.has('gone')).toBe(false);
    });

    it('leaves out a planned task\'s board whose project is no longer registered, though its database opens', () => {
      const ghostDb = openTestDatabase();
      ghostDb.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(ghostDb);
      harness.dbs.set('ghost', ghostDb);
      const workflow = workflowWith({ draft: { tasks: [plannedOn('ghost')], links: [] } });

      const text = columnsOf(workflow);

      expect(text).toBe(describeColumnsForPlanning('home'));
      expect(text).not.toContain('Columns on');
    });

    it('describes the home board alone and reports other_boards_read when the boards the workflow is on cannot be read', () => {
      addSiteBoard();
      const workflow = workflowWith({ draft: { tasks: [plannedOn('site')], links: [] } });
      const unreadable = {
        ...context,
        projectRepo: {
          ...context.projectRepo,
          list: () => {
            throw new Error('project list failed');
          },
        },
      } as unknown as IpcContext;
      const reportSpy = vi.spyOn(workflowEngineReporter, 'report').mockImplementation(() => undefined);
      try {
        const text = buildWorkflowAgentFirstMessage(unreadable, 'home', workflow, '{{columns}}');

        expect(text).toBe(describeColumnsForPlanning('home'));
        expect(reportSpy).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'other_boards_read' } });
      } finally {
        reportSpy.mockRestore();
      }
    });

    // The first message rides the command line (cmd.exe's 8,191 characters), and
    // another board's columns can fill it by themselves. Past the budget, the
    // other board is pointed at, so the agent can still start. The continue
    // message appends a sentence after it, which `reservedChars` holds room for.
    it('points at another board instead of inlining it when the first message would pass the budget', () => {
      addSiteBoard();
      const workflow = workflowWith({ draft: { tasks: [plannedOn('site')], links: [] } });
      const inlineColumns = columnsOf(workflow);
      expect(inlineColumns).toContain(SITE_PURPOSE);
      // Measured as the command line carries it, so a `%` in a seeded column would not throw the fit off.
      const exactFit = 'x'.repeat(INLINE_PROMPT_BUDGET - commandLineLength(inlineColumns) - 1);
      const build = (filler: string, reservedChars?: number): string =>
        buildWorkflowAgentFirstMessage(context, 'home', workflow, `${filler}\n{{columns}}`, reservedChars);

      // Exactly the budget: the other board stays inline.
      expect(commandLineLength(build(exactFit))).toBe(INLINE_PROMPT_BUDGET);
      expect(build(exactFit)).toContain(SITE_PURPOSE);

      // One past it, or one character held back for what a caller appends: pointed at.
      for (const message of [build(`${exactFit}x`), build(exactFit, 1)]) {
        expect(message).not.toContain(SITE_PURPOSE);
        expect(message).toContain('read them with kangentic_list_columns, passing project "kangentic.com"');
        expect(commandLineLength(message)).toBeLessThanOrEqual(INLINE_PROMPT_BUDGET);
      }
    });

    it('points at the home project\'s other boards too, and keeps its home board\'s columns', () => {
      const bugfix = new BoardRepository(db).create({ name: 'Bugfix' });
      new SwimlaneRepository(db).create({ board_id: bugfix.id, name: 'Repairing' });

      expect(columnsOf(workflowWith({}))).toContain('Repairing');

      const text = columnsOf(workflowWith({}), INLINE_PROMPT_BUDGET);
      expect(text).toContain('Executing: ');
      expect(text).not.toContain('Repairing');
      expect(text).toContain('Board "Bugfix": read its columns with kangentic_list_columns, passing board "Bugfix".');
    });

    it('points at kangentic_list_columns instead of inlining another board when asked to save room', () => {
      addSiteBoard();
      const workflow = workflowWith({ draft: { tasks: [plannedOn('site')], links: [] } });

      // Every character held back, so the other board cannot be inlined.
      const text = columnsOf(workflow, INLINE_PROMPT_BUDGET);

      expect(text.startsWith(describeColumnsForPlanning('home'))).toBe(true);
      expect(text).toContain('Columns on "kangentic.com": read them with kangentic_list_columns, passing project "kangentic.com".');
      expect(text).not.toContain(SITE_PURPOSE);
    });
  });
});
