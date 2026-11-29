/**
 * The account notice a session move hands the replacement spawn (task #1248) rides
 * `SpawnOverrides.sessionStartContext` into the engine, which copies it onto
 * `CommandOptions.sessionStartContext`, the field `adapter.buildCommand` reads.
 *
 * Without this hop the notice never reaches the agent, and the optional string compiles
 * either way, so the test is the guard.
 *
 * Red-green: dropping the `sessionStartContext` spread in `executeSpawnAgent`'s commandOptions
 * fails the first case; spreading it unconditionally fails the second (the key must be absent,
 * not `undefined`).
 *
 * The harness is the one in transition-engine-expired-recap.test.ts, trimmed to one spawn.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TransitionEngine } from '../../src/main/transition-engine/transition-engine';

function makeSessionRepo() {
  return {
    getLatestForTask: vi.fn(() => null),
    getLatestForTaskByTypeAndIsolation: vi.fn(() => null),
    insert: vi.fn(),
    update: vi.fn(),
    updateAppliedSettings: vi.fn(),
    compareAndUpdateStatus: vi.fn(() => true),
    updateAgentSessionId: vi.fn(),
    listForTaskNewestFirst: vi.fn(() => []),
  };
}

function makeTaskRepo() {
  return {
    update: vi.fn(),
    recordWorktree: vi.fn(),
    getById: vi.fn(() => undefined),
    recoverLegacyWorktreeFolder: vi.fn(() => null),
    setWorktreeSkipReason: vi.fn(),
  };
}

const mockAdapter = {
  name: 'claude',
  displayName: 'Claude',
  sessionType: 'claude_agent',
  supportsCallerSessionId: true,
  defaultPermission: 'default',
  launchOptions: undefined,
  detect: vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' })),
  ensureTrust: vi.fn(async () => {}),
  buildCommand: vi.fn((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`),
  buildEnv: undefined,
  getExitSequence: vi.fn(() => ['\x03']),
  removeHooks: vi.fn(),
  runtime: undefined,
  locateSessionHistoryFile: vi.fn(async (): Promise<string | null> => null),
  resumePromptDelivery: 'command-line',
  freshPromptDelivery: undefined,
};

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    getOrThrow: vi.fn(() => mockAdapter),
    list: vi.fn(() => ['claude']),
  },
}));

vi.mock('../../src/main/transition-engine/resume-cwd-migration', () => ({
  migrateResumeCwdIfRenamed: vi.fn(async () => {}),
}));

vi.mock('../../src/main/agent/shared/shim-launch', () => ({
  resolveShimLaunch: vi.fn(async (input: { agentPath: string; prompt: string | undefined }) => ({
    agentPath: input.agentPath,
    prompt: input.prompt,
    strategy: 'unchanged' as const,
  })),
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const mocked = { ...original, mkdirSync: vi.fn() };
  return { ...mocked, default: mocked };
});

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    constructor(_projectPath: string) {}
    async withLock<T>(job: () => Promise<T> | T): Promise<T> {
      return job();
    }
    ensureWorktree = vi.fn();
  },
}));

type EngineArgs = ConstructorParameters<typeof TransitionEngine>;
type SpawnTask = Parameters<TransitionEngine['resumeSuspendedSession']>[0];

const NOTICE = 'This session moved to the account Work. Carry on as before.';

describe('TransitionEngine: spawnOverrides.sessionStartContext reaches buildCommand', () => {
  let projectPath: string;
  let capturedOptions: Record<string, unknown> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    capturedOptions = undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedOptions = options as Record<string, unknown>;
      return `claude ${options.prompt ?? ''}`;
    });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-te-start-context-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  async function spawnWith(spawnOverrides: Record<string, unknown> | undefined): Promise<void> {
    const sessionManager = {
      spawn: vi.fn(async (options: { id: string }) => ({ id: options.id, status: 'running' })),
      getShell: vi.fn(async () => 'bash'),
      markIdleAuthoritative: vi.fn(),
    };
    const getConfig = vi.fn(() => ({
      permissionMode: 'default',
      projectPath,
      projectId: 'proj-1',
      projectName: 'Mock project',
      gitConfig: { worktreesEnabled: false, defaultBaseBranch: 'main', autoCleanup: false, copyFiles: [] },
      mcpServerEnabled: false,
      mcpServerUrl: undefined,
      mcpServerToken: undefined,
      defaultAgent: 'claude',
      cliPathOverrides: {},
      executionServers: {},
      execution: {},
      launchOptions: {},
    }));
    const engine = new TransitionEngine(
      sessionManager as unknown as EngineArgs[0],
      { submitKeystrokes: vi.fn() } as unknown as EngineArgs[1],
      makeTaskRepo() as unknown as EngineArgs[2],
      getConfig as unknown as EngineArgs[3],
      makeSessionRepo() as unknown as EngineArgs[4],
      { getPathsForTask: vi.fn(() => []) } as unknown as EngineArgs[5],
      undefined,
      undefined,
      undefined,
    );
    const task = {
      id: 'task-abc-1', title: 'Fix login flow', description: 'Check OAuth.',
      session_id: null, worktree_path: null, branch_name: null, pr_url: null, pr_number: null, agent: null,
    };
    await engine.resumeSuspendedSession(
      task as unknown as SpawnTask, null, false, undefined, undefined, 'claude', undefined,
      spawnOverrides as never,
    );
    expect(mockAdapter.buildCommand).toHaveBeenCalledTimes(1);
  }

  it('hands the notice to buildCommand as CommandOptions.sessionStartContext', async () => {
    await spawnWith({ sessionStartContext: NOTICE });

    expect(capturedOptions?.sessionStartContext).toBe(NOTICE);
  });

  it('leaves the key off the options when no notice was given', async () => {
    await spawnWith({});

    expect(capturedOptions).toBeDefined();
    expect('sessionStartContext' in (capturedOptions ?? {})).toBe(false);
  });
});
