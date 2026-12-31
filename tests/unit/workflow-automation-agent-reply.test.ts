/**
 * What `kangentic_save_workflow` and `kangentic_start_workflow` say when no
 * Automation agent can judge a step.
 *
 * With none, the step check leaves each card for a person, and an agent that
 * was asked to run a workflow has no other way to learn that. What a user loses
 * if these go: a workflow that stops at its first column with nobody told why,
 * or a warning on every save once the agent is set up.
 *
 * Both handlers run on real, migrated SQLite with two projects, and the real
 * `automationAgentGap` decides. Only what it reads (the config and the
 * agents) is a double, keyed by project path, since CLI paths are per project.
 *
 * Tier: Unit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({
  dbs: new Map<string, unknown>(),
  runtime: null as unknown,
  automation: {} as { agent?: string | null; model?: string | null },
  /** The CLI path each project sets, by project path. */
  cliPathOf: new Map<string | null, string>(),
  detect: vi.fn(),
  discoverCapabilities: vi.fn(async () => ({ effortLevels: ['low'] })),
  trackFeatureUsed: vi.fn(),
}));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const projectDatabase = harness.dbs.get(projectId);
    if (!projectDatabase) throw new Error(`No database for ${projectId}`);
    return projectDatabase;
  },
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/analytics/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/usage')>()),
  trackFeatureUsed: harness.trackFeatureUsed,
}));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));
vi.mock('../../src/main/ipc/helpers/automation-agent-deps', () => ({
  automationAgentDeps: (_context: unknown, projectPath: string | null = null) => ({
    loadConfig: () => ({
      automation: harness.automation,
      agent: { cliPaths: { checker: harness.cliPathOf.get(projectPath) ?? null } },
    }),
    listAgents: async () => [{
      name: 'checker',
      adapter: {
        displayName: 'Checker',
        answerCapabilities: { model: true, effort: true },
        answerFromContext: vi.fn(),
        detect: harness.detect,
        discoverCapabilities: harness.discoverCapabilities,
      },
    }],
  }),
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { handleSaveWorkflow, handleStartWorkflow } = await import('../../src/main/agent/commands/workflow-commands');
const { resetAutomationAgentCacheForTests } = await import('../../src/main/automations/automation-agent');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext, CommandResponse } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

// Written out, not imported: this is the wording the owner signed off.
const SENTENCE = 'No Automation agent is ready to judge steps, so cards may wait for the user to drag them on. '
  + 'Set one up in Settings > Workflows > Automation agent.';

describe('the Automation agent sentence in the save and start replies', () => {
  let commandContext: CommandContext;

  beforeEach(() => {
    harness.dbs.clear();
    harness.cliPathOf.clear();
    harness.automation = { agent: 'checker', model: 'any-model' };
    harness.detect.mockReset();
    harness.detect.mockImplementation(async (override: string | null) => ({ found: true, path: override ?? 'checker' }));
    harness.discoverCapabilities.mockClear();
    harness.trackFeatureUsed.mockClear();
    resetAutomationAgentCacheForTests();
    for (const projectId of ['home', 'mobile']) {
      const projectDatabase = openTestDatabase();
      projectDatabase.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(projectDatabase);
      harness.dbs.set(projectId, projectDatabase);
    }
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'mobile', name: 'kangentic-mobile', path: '/projects/mobile' },
    ];
    harness.runtime = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      boardConfigManager: { getBoardProfiles: () => [] },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      sessionManager: { listSessions: () => [] },
    } as unknown as IpcContext;
    commandContext = { projectId: 'home', getProjectDb: () => harness.dbs.get('home') } as unknown as CommandContext;
  });

  afterEach(() => {
    for (const projectDatabase of harness.dbs.values()) (projectDatabase as Database.Database).close();
    harness.dbs.clear();
    harness.runtime = null;
  });

  const onBothBoards = [
    { key: 'api', title: 'Budgets API' },
    { key: 'phone', title: 'Budgets on the phone', project: 'kangentic-mobile' },
  ];

  async function saveAndStart(tasks: Array<Record<string, unknown>>): Promise<{ save: CommandResponse; start: CommandResponse }> {
    const save = await handleSaveWorkflow({ tasks }, commandContext);
    expect(save.success, save.error).toBe(true);
    const start = await handleStartWorkflow({ workflow: (save.data as { id: string }).id }, commandContext);
    expect(start.success, start.error).toBe(true);
    return { save, start };
  }

  it.each([
    ['no agent is chosen', () => { harness.automation = {}; }],
    ['the agent has no model', () => { harness.automation = { agent: 'checker' }; }],
    ['its CLI is not found', () => { harness.detect.mockResolvedValue({ found: false, path: null }); }],
  ])('says so and names the setting when %s, and Start still goes ahead', async (_label, breakSetup) => {
    breakSetup();

    const { save, start } = await saveAndStart([{ key: 'api', title: 'Budgets API' }]);

    // After what the replies already say about plans and waits, with the save's closing line last.
    expect(save.message).toContain(`kangentic_get_workflow says why. ${SENTENCE} The user starts the workflow when they are ready.`);
    expect(start.message?.endsWith(` ${SENTENCE}`)).toBe(true);
  });

  it('says so once when the CLI is missing in only one of the projects the tasks are in', async () => {
    harness.cliPathOf.set('/projects/mobile', '/missing/checker');
    harness.detect.mockImplementation(async (override: string | null) => (
      override === '/missing/checker' ? { found: false, path: null } : { found: true, path: 'checker' }));

    const { save, start } = await saveAndStart(onBothBoards);

    for (const reply of [save, start]) expect(reply.message?.split(SENTENCE)).toHaveLength(2);
  });

  it.each([
    ['an Automation agent is ready', () => undefined],
    // The step retries a setup that failed, so the card is not left for a person.
    ['the lookup throws', () => { harness.detect.mockRejectedValue(new Error('spawn failed')); }],
  ])('says nothing about it when %s', async (_label, arrange) => {
    arrange();

    const { save, start } = await saveAndStart(onBothBoards);

    // The lookup really ran, so the silence is its answer.
    expect(harness.detect).toHaveBeenCalled();
    // Discovery starts the CLI, which takes seconds; a reply never waits for it.
    expect(harness.discoverCapabilities).not.toHaveBeenCalled();
    for (const reply of [save, start]) expect(reply.message).not.toContain('Automation agent');
  });

  it('counts a workflow an agent starts, and not one it only saves', async () => {
    await handleSaveWorkflow({ tasks: onBothBoards }, commandContext);
    expect(harness.trackFeatureUsed).not.toHaveBeenCalled();

    await saveAndStart(onBothBoards);

    expect(harness.trackFeatureUsed.mock.calls).toEqual([['workflow']]);
  });
});
