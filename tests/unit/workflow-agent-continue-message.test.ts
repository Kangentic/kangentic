/**
 * The first message of a new conversation for a workflow that already has a
 * plan (`buildWorkflowAgentContinueMessage`), sent when its agent's earlier
 * conversation cannot be resumed, or when another session saved the plan and no
 * agent of the workflow has seen it. A save replaces the whole plan, so an agent
 * that planned from the brief again would save over every task the user had
 * shaped; this message hands it the saved plan to build on instead.
 *
 * The workflow service is mocked (the builder loads it lazily, and vitest's
 * mock covers that import); the plan's text is the real `formatWorkflow`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Workflow } from '../../src/shared/types';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false } }));

const harness = vi.hoisted(() => ({
  view: null as unknown,
  readFails: false,
  /** What the failed read throws. By default a plain failure of the read itself. */
  readFailure: null as Error | null,
  /** Boards by project id, for a test that needs a board's columns. */
  boards: new Map<string, unknown>(),
}));

vi.mock('../../src/main/workflows/workflow-service', () => ({
  readWorkflow: () => {
    if (harness.readFails) throw harness.readFailure ?? new Error('database closing');
    return harness.view;
  },
}));
// No board unless a test registers one in `boards`.
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (projectId: string) => {
    const database = harness.boards.get(projectId);
    if (!database) throw new Error('no board in this test');
    return database;
  },
  getExistingProjectDb: (projectId: string) => harness.boards.get(projectId) ?? null,
}));

const { buildWorkflowAgentContinueMessage, buildWorkflowAgentFirstMessage } = await import('../../src/main/workflows/workflow-agent-prompt');
const { INLINE_PROMPT_BUDGET, commandLineLength } = await import('../../src/main/agent/shared/prompt-budget');
const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
import { openTestDatabase } from './helpers/test-database';

const workflow = { id: 'wf-1', title: 'Usage budgets', state: 'draft', revision: 3, brief: null, source_task_id: null } as unknown as Workflow;
const context = { projectRepo: { getById: () => undefined } } as unknown as IpcContext;

function plannedTask(title: string) {
  return {
    key: title.toLowerCase().replace(/\s+/g, '-'),
    title,
    column: 'To Do',
    otherProject: null,
    route: ['Planning', 'Executing'],
    wait: [],
    boardWait: [],
    planWait: [],
    waitsFor: [],
    place: 'planned',
    runSettings: {
      base_branch: null, use_worktree: null, run_mode: null, agent_override: null,
      model_override: null, effort_override: null, permission_mode: null,
    },
    profileName: null,
  };
}

beforeEach(() => {
  harness.readFails = false;
  harness.readFailure = null;
  harness.boards.clear();
  harness.view = { workflow, tasks: [plannedTask('Token table'), plannedTask('Budget alerts')], hiddenBoards: [] };
});

describe('buildWorkflowAgentContinueMessage', () => {
  it('sends the first message, then the saved plan and what to do with it', async () => {
    const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed');

    expect(message).not.toBeNull();
    expect(message!.startsWith('FIRST MESSAGE')).toBe(true);
    expect(message).toContain('<saved_plan>');
    expect(message).toContain('Token table');
    expect(message).toContain('Budget alerts');
    expect(message).toContain('keep every task you are not changing');
  });

  it('is null when nothing is saved yet, so the caller sends the plain first message', async () => {
    harness.view = { workflow, tasks: [], hiddenBoards: [] };
    expect(await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed')).toBeNull();
  });

  // A plan that could not be read is not "nothing saved". Null here sent the agent a
  // new workflow's first message: it planned from the brief again, and its save
  // replaced every task the user had shaped.
  it('tells the agent to read the plan itself when it cannot be read, and never answers that none is saved', async () => {
    harness.readFails = true;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed');

    expect(message!.startsWith('FIRST MESSAGE')).toBe(true);
    expect(message).not.toContain('<saved_plan>');
    expect(message).toContain('Read it first with kangentic_get_workflow');
    expect(message).toContain('save nothing until you have');
  });

  it('is null when the workflow is gone, which leaves no plan to protect', async () => {
    harness.readFails = true;
    harness.readFailure = Object.assign(new Error('Workflow wf-1 not found'), { name: 'WorkflowRequestError' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed')).toBeNull();
  });

  // The message rides the command line (8,191 characters under a cmd.exe
  // shell); a long plan would leave the recovering start unable to start.
  it('points the agent at its saved plan instead of sending a long one', async () => {
    const longTitle = 'A task whose title runs on for a while to make the plan long'.repeat(2);
    harness.view = { workflow, tasks: Array.from({ length: 40 }, (_unused, index) => plannedTask(`${longTitle} ${index}`)), hiddenBoards: [] };

    const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed');

    expect(message).not.toContain('<saved_plan>');
    expect(message).toContain('kangentic_get_workflow');
    expect(message!.length).toBeLessThan(1_000);
  });

  // A plan no agent of the workflow has seen (saved from a Command Terminal or
  // an outside CLI, or planned by hand while the agent could not start), opened
  // in the view: the agent is told the plan came from outside its conversation,
  // and never that a conversation was lost, since none was.
  describe('the reason it gives', () => {
    it('says a plan no agent has seen was saved outside this conversation, inline', async () => {
      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'saved-elsewhere');

      expect(message).toContain('<saved_plan>');
      expect(message).toContain('This workflow already has the plan in <saved_plan>, saved outside this conversation.');
      expect(message).toContain('keep every task you are not changing');
      expect(message).not.toContain('could not be resumed');
    });

    it('says the same when the plan is too long to send and the agent reads it itself', async () => {
      const longTitle = 'A task whose title runs on for a while to make the plan long'.repeat(2);
      harness.view = { workflow, tasks: Array.from({ length: 40 }, (_unused, index) => plannedTask(`${longTitle} ${index}`)), hiddenBoards: [] };

      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'saved-elsewhere');

      expect(message).not.toContain('<saved_plan>');
      expect(message).toContain('This workflow already has a saved plan, saved outside this conversation. Read it first with kangentic_get_workflow.');
      expect(message).not.toContain('could not be resumed');
    });

    it('is null when nothing is saved yet, whichever reason it is given', async () => {
      harness.view = { workflow, tasks: [], hiddenBoards: [] };

      expect(await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'saved-elsewhere')).toBeNull();
    });

    it('says a lost conversation could not be resumed', async () => {
      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'FIRST MESSAGE', 'not-resumed');

      expect(message).toContain('from an earlier conversation that could not be resumed.');
      expect(message).not.toContain('saved outside this conversation');
    });
  });

  // The inline budget (INLINE_PROMPT_BUDGET, agent/shared/prompt-budget.ts) counts the
  // whole message as the command line carries it: the first message, the saved
  // plan, and the lines around the plan. A board with many columns or a long
  // custom template fills much of that line before the plan is added, so a short
  // plan can still push the whole message past it. The template here has no
  // variables and no whitespace, so the first message is exactly the template.
  describe('inline budget (the whole message, as the command line carries it)', () => {
    const INLINE_BUDGET = 7_000;
    /** cmd.exe's command line limit; the message is only part of the command. */
    const COMMAND_LINE_LIMIT = 8_191;

    /** How much the inline message adds to its first message, for the file's two-task plan. */
    async function measureInlineWrapperLength(): Promise<number> {
      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, 'x', 'not-resumed');
      expect(message).toContain('<saved_plan>');
      return message!.length - 'x'.length;
    }

    it('points the agent at its saved plan when a long template and a short plan together pass the budget', async () => {
      const wrapperLength = await measureInlineWrapperLength();
      const template = 'x'.repeat(INLINE_BUDGET - wrapperLength + 1);
      // Neither part is over the budget alone, so only counting both can send
      // this to the pointer. Red: a check on the plan by itself keeps it inline.
      expect(template.length).toBeLessThan(INLINE_BUDGET);
      expect(wrapperLength).toBeLessThan(INLINE_BUDGET);

      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, template, 'not-resumed');

      expect(message!.startsWith(template)).toBe(true);
      expect(message).not.toContain('<saved_plan>');
      expect(message).toContain('kangentic_get_workflow');
      expect(message!.length).toBeLessThan(COMMAND_LINE_LIMIT);
    });

    it('still sends the plan inline when the whole message exactly fills the budget', async () => {
      const wrapperLength = await measureInlineWrapperLength();
      const template = 'x'.repeat(INLINE_BUDGET - wrapperLength);

      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, template, 'not-resumed');

      expect(message!.length).toBe(INLINE_BUDGET);
      expect(message!.startsWith(template)).toBe(true);
      expect(message).toContain('<saved_plan>');
      expect(message).toContain('Token table');
      expect(message).not.toContain('kangentic_get_workflow');
    });

    // A cmd host writes each `%` as `"^%"` (escapePercentForCmd), four
    // characters, so the raw length undercounts what the command line holds.
    it('measures by command line length, so a message full of % goes to the pointer', async () => {
      const wrapperLength = await measureInlineWrapperLength();
      // Small enough that the pointer form fits, large enough that the inline
      // form does not once each `%` counts four.
      const percentCount = Math.floor((INLINE_BUDGET - wrapperLength) / 4) + 1;
      const template = '%'.repeat(percentCount);
      // Red: by raw length the inline form fits with room to spare.
      expect(template.length + wrapperLength).toBeLessThan(INLINE_BUDGET);
      expect(commandLineLength(template) + wrapperLength).toBeGreaterThan(INLINE_BUDGET);

      const message = await buildWorkflowAgentContinueMessage(context, 'home', workflow, template, 'not-resumed');

      expect(message!.startsWith(template)).toBe(true);
      expect(message).not.toContain('<saved_plan>');
      expect(message).toContain('kangentic_get_workflow');
      expect(commandLineLength(message!)).toBeLessThanOrEqual(INLINE_BUDGET);
    });
  });

  // #1375: another board's columns can fill the first message by themselves. The
  // sentence the continue message appends after it takes command-line room too,
  // so the first message is rendered with that room held back.
  describe('with a task planned on a second board', () => {
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'site', name: 'kangentic.com', path: '/projects/site' },
    ];
    const boardContext = {
      projectRepo: {
        list: () => projects,
        listHidden: () => [],
        getById: (projectId: string) => projects.find((project) => project.id === projectId),
      },
      boardConfigManager: { getDefaultBaseBranchForPath: () => 'main' },
    } as unknown as IpcContext;
    const draftWorkflow = {
      ...workflow,
      agent_read_project_ids: [],
      draft: { tasks: [{ key: 'routes', title: 'OAuth routes', project_id: 'site' }], links: [] },
    } as unknown as Workflow;
    const POINTER = 'read them with kangentic_list_columns, passing project "kangentic.com"';

    function registerSiteBoard(): void {
      const siteDatabase = openTestDatabase();
      siteDatabase.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(siteDatabase);
      harness.boards.set('site', siteDatabase);
    }

    /**
     * The first message is `filler`, a line break, then `{{columns}}`. Sized so that, with the
     * other board inlined, it plus the closing sentence is one past the budget, while pointing
     * at the other board leaves room. Only holding the closing sentence's room back can then fit it.
     */
    async function overBudgetOnlyWithBoardInlined(): Promise<{ template: string; closingLength: number }> {
      const bareTemplate = 'x\n{{columns}}';
      const bareFirst = buildWorkflowAgentFirstMessage(boardContext, 'home', draftWorkflow, bareTemplate);
      expect(bareFirst).toContain('Columns on "kangentic.com", for tasks on that board:');
      const bareContinue = await buildWorkflowAgentContinueMessage(boardContext, 'home', draftWorkflow, bareTemplate, 'not-resumed');
      expect(bareContinue!.startsWith(bareFirst)).toBe(true);
      const closingLength = commandLineLength(bareContinue!.slice(bareFirst.length));
      const fillerLength = INLINE_PROMPT_BUDGET - closingLength + 1 - commandLineLength(bareFirst);
      expect(fillerLength).toBeGreaterThan(0);
      // The bare template already starts with one "x", so the filler adds the rest.
      return { template: `${'x'.repeat(fillerLength)}${bareTemplate}`, closingLength };
    }

    it('keeps room for the closing sentence when the plan cannot be read', async () => {
      registerSiteBoard();
      harness.readFails = true;
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { template, closingLength } = await overBudgetOnlyWithBoardInlined();
      // Precondition: inlined, the message and its closing sentence pass the budget by one.
      expect(commandLineLength(buildWorkflowAgentFirstMessage(boardContext, 'home', draftWorkflow, template)) + closingLength).toBe(INLINE_PROMPT_BUDGET + 1);

      const message = await buildWorkflowAgentContinueMessage(boardContext, 'home', draftWorkflow, template, 'not-resumed');

      expect(message).toContain(POINTER);
      expect(message).toContain('Read it first with kangentic_get_workflow');
      expect(commandLineLength(message!)).toBeLessThanOrEqual(INLINE_PROMPT_BUDGET);
    });

    it('keeps room for the closing sentence when the saved plan is too long to send', async () => {
      registerSiteBoard();
      const longTitle = 'A task whose title runs on for a while to make the plan long'.repeat(2);
      harness.view = { workflow, tasks: Array.from({ length: 40 }, (_unused, index) => plannedTask(`${longTitle} ${index}`)), hiddenBoards: [] };
      const { template, closingLength } = await overBudgetOnlyWithBoardInlined();
      expect(commandLineLength(buildWorkflowAgentFirstMessage(boardContext, 'home', draftWorkflow, template)) + closingLength).toBe(INLINE_PROMPT_BUDGET + 1);

      const message = await buildWorkflowAgentContinueMessage(boardContext, 'home', draftWorkflow, template, 'not-resumed');

      expect(message).not.toContain('<saved_plan>');
      expect(message).toContain(POINTER);
      expect(commandLineLength(message!)).toBeLessThanOrEqual(INLINE_PROMPT_BUDGET);
    });
  });
});
