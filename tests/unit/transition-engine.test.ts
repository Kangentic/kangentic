/**
 * Unit tests for TransitionEngine raw/sanitized description split.
 *
 * History: prior to this fix, both `task_xml` and the `{{description}}`
 * template var received the sanitized (newline-stripped) description. This
 * meant multi-line markdown in task descriptions was collapsed to a single
 * line before the XML envelope was built, which garbled structured content
 * like acceptance criteria and bullet lists.
 *
 * The fix (this branch):
 *   - `task_xml`        uses raw `task.description` (multi-line preserved)
 *   - `{{description}}` uses `sanitizeForPty(task.description)` (newlines stripped)
 *
 * These tests pin that contract by inspecting:
 *   1. `executeAction` (spawn_agent case) via `executeTransition`
 *   2. `resumeSuspendedSession`
 *
 * Strategy: mock everything the engine touches except the logic under test
 * (buildTaskXml + sanitizeForPty). We capture the `prompt` field written
 * to the session repo and the command built by the adapter mock to verify
 * what was interpolated.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setAccountService, type AccountService } from '../../src/main/accounts/account-service';
import { TransitionEngine } from '../../src/main/transition-engine/transition-engine';
import { RESUME_PROMPT_COMMAND_LINE_CAP } from '../../src/main/transition-engine/resume-prompt-delivery';
import { GAP_PROMPT, MULTI_BYTE_PROMPT, SHIM_SHELL, SHIM_SHELLS, shimCommandOf, shimRefusalOf, writeBatchShim } from './helpers/batch-shim-fixture';
import { batchShimGiveUpDetailOf } from '../../src/main/agent/shared/npm-shim-target';
import { buildTaskXml } from '../../src/main/agent/shared/prompt-xml';
import { sanitizeForPty } from '../../src/main/shared/paths';
import { migrateResumeCwdIfRenamed } from '../../src/main/transition-engine/resume-cwd-migration';
import { ClaudeStatusParser } from '../../src/main/agent/adapters/claude/status-parser';
import { proveClaudeConversationGone } from '../../src/main/agent/adapters/claude/conversation-gone';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { ConversationExpiredNotice } from '../../src/shared/types';
import { OpenCodeCommandBuilder, type OpenCodeCommandOptions } from '../../src/main/agent/adapters/opencode';
import { CodexCommandBuilder, type CodexCommandOptions } from '../../src/main/agent/adapters/codex';
import { AgentCliNotFoundError, agentCliNotFoundMessage } from '../../src/main/agent/shared/agent-cli-not-found';
import { AgentDetector } from '../../src/main/agent/shared/agent-detector';
import type { AgentExecutionServer, AgentProjectExecution, AgentLaunchOptionInfo, SessionIdCreation, SessionStartReport, SessionUsage } from '../../src/shared/types';
import { claudeSessionStartLine } from './helpers/claude-session-start';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import { setHostAccessLookup, type HostAccess } from '../../src/main/remote/host-transfer';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { HostCommandRequest, HostCommandResult } from '../../src/main/remote/protocol/messages';

// ---------------------------------------------------------------------------
// Minimal mock factories
// ---------------------------------------------------------------------------

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-abc-1',
    title: 'Fix login flow',
    description: 'Step 1: check OAuth.\n\nStep 2: refresh token.',
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_url: null,
    pr_number: null,
    agent: null,
    ...overrides,
  };
}

function makeAction(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    type: 'spawn_agent',
    config_json: JSON.stringify({
      promptTemplate: '{{task_xml}}{{attachments}}',
    }),
    ...overrides,
  };
}

function makeSessionRepo() {
  const insertedRecords: unknown[] = [];
  return {
    getLatestForTask: vi.fn(() => null),
    getLatestForTaskByTypeAndIsolation: vi.fn(() => null),
    insert: vi.fn((record: unknown) => { insertedRecords.push(record); }),
    update: vi.fn(),
    updateAppliedSettings: vi.fn(),
    // Needed by retireRecord() which fires in the resume path when
    // intent.retireRecordId is non-null (existing tests never reach it
    // because they always produce a fresh spawn with retireRecordId=null).
    compareAndUpdateStatus: vi.fn(() => true),
    // Persist target for reconcileResumeAgentSessionId's swap (only reached
    // when mockAdapter.runtime.statusFile is set - the reconcile describe
    // below). Every other test's mockAdapter has no runtime, so the reconcile
    // returns before ever calling this.
    updateAgentSessionId: vi.fn(),
    // The conversation lineage assessResumeConversation walks on a resume:
    // every record sharing the resumed agent_session_id, newest first. Empty
    // here, so the guard falls back to the retiring record alone and finds no
    // report, which is its "unknown, resume as before" path.
    listForTaskNewestFirst: vi.fn(() => []),
    insertedRecords,
  };
}

interface StoredWorktreeFields {
  worktree_path: string;
  branch_name: string;
  worktree_folder: string;
}

function makeTaskRepo() {
  // Models the one thing executeCreateWorktree depends on beyond a bare spy: a
  // write followed by a read-back. The engine refreshes the in-memory task from
  // getById after recordWorktree, because executeTransition hands the SAME task
  // object to every later action in the chain.
  const storedTasks = new Map<string, StoredWorktreeFields>();
  return {
    update: vi.fn(),
    recordWorktree: vi.fn(
      (taskId: string, worktreePath: string, branchName: string, worktreeFolder: string) => {
        storedTasks.set(taskId, {
          worktree_path: worktreePath,
          branch_name: branchName,
          worktree_folder: worktreeFolder,
        });
      },
    ),
    getById: vi.fn((taskId: string) => storedTasks.get(taskId)),
    // No legacy folder to recover: these tasks were never created under the old
    // `<slug>-<shortId>` scheme, so they take their display_id.
    recoverLegacyWorktreeFolder: vi.fn(() => null),
    setWorktreeSkipReason: vi.fn(),
  };
}

function makeAttachmentRepo() {
  return {
    getPathsForTask: vi.fn(() => []),
  };
}

/**
 * Capture the command string built by the adapter so we can inspect the
 * quoted prompt that would be passed to the shell.
 */
function makeSessionManager() {
  const spawnedSessions: Array<{ command: string; prompt?: string }> = [];
  return {
    spawn: vi.fn(async (options: { command: string }) => {
      spawnedSessions.push({ command: options.command });
      return { id: 'pty-session-1', status: 'running' };
    }),
    getShell: vi.fn(async () => 'bash'),
    markIdleAuthoritative: vi.fn(),
    spawnedSessions,
  };
}

/**
 * The PTY-refactor commit (4721400) added `TerminalSubmit` as the 2nd
 * constructor argument. The spawn / resume paths exercised by these tests
 * never hit `submitKeystrokes`, so a no-op stub is sufficient.
 */
function makeTerminalSubmit() {
  return {
    submitKeystrokes: vi.fn(),
  };
}

/**
 * Stub adapter that:
 * - Claims to be found
 * - buildCommand returns its prompt option unchanged (for inspection)
 * - No filesystem side effects
 */
const mockAdapter = {
  name: 'claude',
  displayName: 'Claude',
  sessionType: 'claude_agent',
  supportsCallerSessionId: true,
  defaultPermission: 'default',
  // Undefined by default, matching every adapter but Codex (see
  // AgentAdapter.launchOptions). The launch-option wiring describe below
  // sets this per-test and restores it to undefined afterward so later
  // describe blocks in this file are unaffected.
  launchOptions: undefined as readonly AgentLaunchOptionInfo[] | undefined,
  // Undefined by default, as on an adapter whose CLI does not run from WSL; the
  // WSL describe at the end of the file sets it and resets it.
  supportsWslCli: undefined as boolean | undefined,
  // Undefined by default, as on an adapter whose CLI states its mode on every
  // resume; the kept-mode describe sets it and resets it.
  restoresPermissionModeOnResume: undefined as boolean | undefined,
  detect: vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' })),
  ensureTrust: vi.fn(async () => {}),
  buildCommand: vi.fn((options: { prompt?: string }) => {
    // Return a string that embeds the prompt so we can inspect it from outside
    return `claude ${options.prompt ?? ''}`;
  }),
  buildEnv: undefined,
  getExitSequence: vi.fn(() => ['\x03']),
  removeHooks: vi.fn(),
  // Undefined by default (matching every existing test in this file, none of
  // which spawn through the resume-time reconcile branch's swap path): the
  // "TransitionEngine - resume-time agent-session-id reconcile wiring"
  // describe below is the only one that sets this, and resets it to
  // undefined in its afterEach so it never leaks into other describes.
  runtime: undefined as {
    statusFile?: {
      parseStatus: (raw: string) => SessionUsage | null;
      parseSessionStart?: (hookContext: string) => SessionStartReport | null;
    };
  } | undefined,
  // Undefined by default, as on every adapter that has no background session of
  // its own to stop. The reconcile describe's background-session test sets a
  // spy and resets it in afterEach.
  stopBackgroundSession: undefined as AgentAdapter['stopBackgroundSession'],
  locateSessionHistoryFile: vi.fn(async (_agentSessionId: string, _cwd: string): Promise<string | null> => null),
  // Undefined by default, so no resume is ever proven expired; the
  // expired-conversation describe below sets Claude's real proof and resets it.
  proveConversationGone: undefined as AgentAdapter['proveConversationGone'],
  // Claude's: a resume carries its prompt on the command line. The
  // resume-prompt-delivery describe below sets 'typed' and resets it.
  resumePromptDelivery: 'command-line' as AgentAdapter['resumePromptDelivery'],
  // Undefined (a fresh launch carries its prompt); the freshPromptDelivery
  // describe sets 'typed' and resets it.
  freshPromptDelivery: undefined as AgentAdapter['freshPromptDelivery'],
};

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    getOrThrow: vi.fn(() => mockAdapter),
    list: vi.fn(() => ['claude']),
  },
}));

// Mocked so executeSpawnAgent's unconditional migrateResumeCwdIfRenamed call
// does not touch the real filesystem. Existing tests never reach the migration
// body (canResume is always false there); this mock makes it transparent.
vi.mock('../../src/main/transition-engine/resume-cwd-migration', () => ({
  migrateResumeCwdIfRenamed: vi.fn(async () => {}),
}));

// Pass-through by default so every describe in this file runs the engine
// unchanged (their stub adapter detects '/usr/bin/claude' under 'bash', which
// the real helper leaves alone on any OS anyway); the shim-launch wiring
// describe at the end of the file swaps in a result per test.
const resolveShimLaunchMock = vi.hoisted(() =>
  vi.fn(async (input: { agentPath: string; shell: string | undefined; prompt: string | undefined }) => ({
    agentPath: input.agentPath,
    prompt: input.prompt,
    strategy: 'unchanged' as const,
  })),
);

vi.mock('../../src/main/agent/shared/shim-launch', () => ({
  resolveShimLaunch: resolveShimLaunchMock,
}));

// Only the replaced-CLI retry describe runs a real AgentDetector; its version
// probe is doubled so no real binary runs. Every other describe stubs `detect`.
const execVersionMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: execVersionMock,
}));

// The real target resolution, run as on Windows with a distro's facts already
// read, so the WSL describe at the end of the file runs on any OS without
// calling wsl.exe. The stub adapter declares no WSL support, so every other
// describe resolves no target, as before.
const WSL_DISTRO_FACTS = vi.hoisted(() => ({
  distro: 'Ubuntu',
  homeLinux: '/home/dev',
  homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
  uncRoot: '\\\\wsl.localhost\\Ubuntu',
  interactivePath: '/home/dev/.local/bin:/usr/bin',
  env: {},
  networkingMode: 'nat' as const,
}));

vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return {
    ...original,
    resolveCliTarget: (cliPath: string | null | undefined, adapterSupportsWsl: boolean) =>
      original.resolveCliTarget(cliPath, adapterSupportsWsl, { platform: 'win32', resolveFacts: async () => WSL_DISTRO_FACTS }),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  // The source under test uses `import fs from 'node:fs'` (default import).
  // Without an explicit `default` field, Vitest's factory leaves the default
  // export pointing at the real module, so `fs.mkdirSync` runs unmocked and
  // creates real directories under cwd. This was silent on Windows (where
  // `/some/project` resolves under the current drive and is writable) but
  // failed with EACCES on Linux CI.
  const mocked = {
    ...original,
    mkdirSync: vi.fn(),
    // Allow other fs calls to pass through for tmp operations
  };
  return { ...mocked, default: mocked };
});

// Mock WorktreeManager so the create_worktree action path can be exercised
// without touching git. withLock just runs the job inline; ensureWorktree is a
// shared spy whose third (options) argument carries the signal + onProgress we
// assert the action path threads through.
const worktreeManagerMock = vi.hoisted(() => ({
  ensureWorktree: vi.fn(),
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    constructor(_projectPath: string) {}
    async withLock<T>(job: () => Promise<T> | T): Promise<T> {
      return job();
    }
    ensureWorktree = worktreeManagerMock.ensureWorktree;
  },
}));

// ---------------------------------------------------------------------------
// Engine factory
// ---------------------------------------------------------------------------

function makeEngine(options: {
  sessionManager?: ReturnType<typeof makeSessionManager>;
  sessionRepo?: ReturnType<typeof makeSessionRepo>;
  action?: ReturnType<typeof makeAction>;
  /** Global + per-project remote-execution config, keyed by agent name. Defaults
   * to empty maps (local execution for every agent), matching every existing
   * caller of makeEngine. */
  executionServers?: Record<string, AgentExecutionServer>;
  execution?: Record<string, AgentProjectExecution>;
  /** Global, agent-keyed boolean launch-option toggles. Defaults to an empty
   * map (no stored overrides), matching every existing caller of makeEngine. */
  launchOptions?: Record<string, Record<string, boolean>>;
  /** Override the default no-op terminalSubmit stub (e.g. send_command tests
   * need submitKeystrokes to return a real Promise so its internal `.catch`
   * doesn't throw). */
  terminalSubmit?: ReturnType<typeof makeTerminalSubmit>;
  /** Project-scoped MCP server URL (mirrors TransitionEngineConfig.mcpServerUrl).
   * Defaults to undefined, matching every existing caller of makeEngine. */
  mcpServerUrl?: string;
  /** appConfig.projectPath override. Defaults to the fake '/some/project' path
   * every existing caller relies on. The reconcile-wiring describe below
   * overrides this to a real mkdtemp dir so reconcileResumeAgentSessionId's
   * unmocked fs.readFileSync can read a real status.json. */
  projectPath?: string;
  /** What the task's attachment repository holds (local paths). Defaults to none. */
  attachmentPaths?: string[];
  /** The engine's injected services (the expired-conversation describe passes a notice sink). */
  services?: ConstructorParameters<typeof TransitionEngine>[8];
}) {
  const sessionManager = options.sessionManager ?? makeSessionManager();
  const sessionRepo = options.sessionRepo ?? makeSessionRepo();
  const action = options.action ?? makeAction();
  const taskRepo = makeTaskRepo();
  const attachmentRepo = makeAttachmentRepo();
  if (options.attachmentPaths) attachmentRepo.getPathsForTask.mockImplementation(() => options.attachmentPaths as never[]);

  const getConfig = vi.fn(() => ({
    permissionMode: 'default',
    projectPath: options.projectPath ?? '/some/project',
    projectId: 'proj-1',
    projectName: 'Mock project',
    gitConfig: {
      worktreesEnabled: false,
      defaultBaseBranch: 'main',
      autoCleanup: false,
      copyFiles: [],
    },
    mcpServerEnabled: false,
    mcpServerUrl: options.mcpServerUrl,
    mcpServerToken: undefined,
    defaultAgent: 'claude',
    cliPathOverrides: {},
    executionServers: options.executionServers ?? {},
    execution: options.execution ?? {},
    launchOptions: options.launchOptions ?? {},
  }));

  const terminalSubmit = options.terminalSubmit ?? makeTerminalSubmit();
  type EngineArgs = ConstructorParameters<typeof TransitionEngine>;
  const engine = new TransitionEngine(
    sessionManager as unknown as EngineArgs[0],
    terminalSubmit as unknown as EngineArgs[1],
    taskRepo as unknown as EngineArgs[2],
    getConfig as unknown as EngineArgs[3],
    sessionRepo as unknown as EngineArgs[4],
    attachmentRepo as unknown as EngineArgs[5],
    undefined,
    undefined,
    options.services,
  );

  /**
   * Drive the spawn the way the legacy `spawn_agent` automation does.
   *
   * These tests exercise `executeSpawnAgent`, which used to be reachable only
   * through a transitions lookup. That lookup is gone (automations belong to a
   * column now), so they call the chokepoint the legacy adapter calls instead.
   * The behavior under test is unchanged; only the way in is.
   */
  const runSpawn = (
    task: unknown,
    permissionOverride?: Parameters<typeof engine.runLegacySpawnAgent>[2],
    signal?: AbortSignal,
    agentOverride?: string,
  ): ReturnType<typeof engine.runLegacySpawnAgent> => engine.runLegacySpawnAgent(
    JSON.parse(action.config_json) as Parameters<typeof engine.runLegacySpawnAgent>[0],
    task as Parameters<typeof engine.runLegacySpawnAgent>[1],
    permissionOverride,
    signal,
    agentOverride,
  );

  return { engine, runSpawn, sessionManager, sessionRepo, taskRepo, terminalSubmit };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TransitionEngine - raw/sanitized description split', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset buildCommand to default implementation
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  it('executeAction (spawn_agent): hands the builder the task id as taskProcessTag', async () => {
    const task = makeTask();
    let capturedTag: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string; taskProcessTag?: string }) => {
      capturedTag = options.taskProcessTag;
      return `claude ${options.prompt ?? ''}`;
    });

    const { runSpawn } = makeEngine({});
    await runSpawn(task);

    expect(capturedTag).toBe(task.id);
  });

  // A folder-shared adapter holds the file it writes under `ptySessionId`, the
  // id the session layer releases with, so the builder and the spawn must agree.
  it('executeAction (spawn_agent): hands the builder the same ptySessionId the spawn uses', async () => {
    const task = makeTask();
    let capturedSessionId: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string; ptySessionId?: string }) => {
      capturedSessionId = options.ptySessionId;
      return `claude ${options.prompt ?? ''}`;
    });

    const { runSpawn, sessionManager } = makeEngine({});
    await runSpawn(task);

    expect(capturedSessionId).toBeDefined();
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ id: capturedSessionId }));
    expect(mockAdapter.removeHooks).not.toHaveBeenCalled();
  });

  // An abort between the build and the spawn leaves a built command no session
  // will release, so the engine releases its hold.
  //
  // Red-green: drop the catch's releaseCommandHold in transition-engine.ts and
  // removeHooks is never called.
  it('executeAction (spawn_agent): an abort after the build releases the command\'s hold', async () => {
    const task = makeTask();
    let capturedSessionId: string | undefined;
    let capturedCwd: string | undefined;
    const controller = new AbortController();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string; ptySessionId?: string; cwd: string }) => {
      capturedSessionId = options.ptySessionId;
      capturedCwd = options.cwd;
      // The abort lands between the build and the spawn.
      controller.abort();
      return `claude ${options.prompt ?? ''}`;
    });

    const { runSpawn, sessionManager } = makeEngine({});
    await expect(runSpawn(task, undefined, controller.signal)).rejects.toThrow();

    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(mockAdapter.removeHooks).toHaveBeenCalledWith(capturedCwd, capturedSessionId);
  });

  // A buildEnv failure is the other thing that can stop a built command short
  // of spawn(), so it releases the hold the build took too.
  //
  // Red-green: take buildEnv out of the try (or drop the catch's
  // releaseCommandHold) in transition-engine.ts and removeHooks is never called.
  it('executeAction (spawn_agent): a buildEnv failure releases the command\'s hold and never spawns', async () => {
    const task = makeTask();
    let capturedSessionId: string | undefined;
    let capturedCwd: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string; ptySessionId?: string; cwd: string }) => {
      capturedSessionId = options.ptySessionId;
      capturedCwd = options.cwd;
      return `claude ${options.prompt ?? ''}`;
    });
    const adapterWithEnv = mockAdapter as unknown as { buildEnv?: () => Record<string, string> | null };
    const envFailure = new Error('buildEnv failed');
    adapterWithEnv.buildEnv = vi.fn(() => {
      throw envFailure;
    });

    try {
      const { runSpawn, sessionManager } = makeEngine({});
      await expect(runSpawn(task)).rejects.toBe(envFailure);

      expect(capturedSessionId).toBeDefined();
      expect(sessionManager.spawn).not.toHaveBeenCalled();
      expect(mockAdapter.removeHooks).toHaveBeenCalledTimes(1);
      expect(mockAdapter.removeHooks).toHaveBeenCalledWith(capturedCwd, capturedSessionId);
    } finally {
      // Back to the file-wide default (no buildEnv), so no later test sees it.
      adapterWithEnv.buildEnv = undefined;
    }
  });

  // From the spawn() call on, the session layer owns the hold: it releases a
  // spawn that never ran, and keeps it for a PTY that started (so the folder's
  // file is never stripped under a running agent). The engine releasing too
  // would strip it under exactly that agent.
  //
  // Red-green: move sessionManager.spawn back inside the try that releases and
  // removeHooks is called with the spawn's own id.
  it('executeAction (spawn_agent): a sessionManager.spawn rejection does not release the hold from the engine', async () => {
    const task = makeTask();
    const spawnFailure = new Error('pty host unreachable');
    const { runSpawn, sessionManager } = makeEngine({});
    sessionManager.spawn.mockRejectedValueOnce(spawnFailure);

    await expect(runSpawn(task)).rejects.toBe(spawnFailure);

    // Precondition: the build ran and the engine did reach the spawn, so the
    // assertion below is about the spawn's failure and not an earlier return.
    expect(mockAdapter.buildCommand).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(mockAdapter.removeHooks).not.toHaveBeenCalled();
  });

  it('executeAction (spawn_agent): hands the queue the same launch to rebuild with other settings', async () => {
    const builds: Array<{ model?: string; effort?: string; prompt?: string; ptySessionId?: string }> = [];
    mockAdapter.buildCommand.mockImplementation((options: { model?: string; effort?: string; prompt?: string; ptySessionId?: string }) => {
      builds.push(options);
      return `mock --model ${options.model ?? 'none'}`;
    });
    const { runSpawn, sessionManager } = makeEngine({});

    await runSpawn(makeTask());

    const [input] = sessionManager.spawn.mock.calls[0] as unknown as [{
      rebuildCommand: (settings: { model: string | null; effort: string | null }) => string;
    }];
    expect(input.rebuildCommand({ model: 'sonnet', effort: 'high' })).toBe('mock --model sonnet');
    expect(input.rebuildCommand({ model: null, effort: null })).toBe('mock --model none');
    // Only the settings move: the prompt and the session stay the spawn's own.
    expect(builds[1].prompt).toBe(builds[0].prompt);
    expect(builds[1].ptySessionId).toBe(builds[0].ptySessionId);
    expect(builds[1].effort).toBe('high');
    // A null effort reaches the builder as undefined (its "no flag" value), never as null.
    expect(builds[2].effort).toBeUndefined();
    expect(builds[2].model).toBeUndefined();
  });

  it('executeAction (spawn_agent): task_xml contains raw multi-line description', async () => {
    const rawDescription = 'Step 1: check OAuth.\n\nStep 2: refresh token.';
    const task = makeTask({ description: rawDescription });

    let capturedPrompt: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedPrompt = options.prompt;
      return `claude ${options.prompt ?? ''}`;
    });

    const { runSpawn } = makeEngine({});
    await runSpawn(task);

    expect(capturedPrompt).toBeDefined();
    // The raw newlines must survive into the XML envelope
    expect(capturedPrompt).toContain('Step 1: check OAuth.\n\nStep 2: refresh token.');
    // Verify the full XML shape
    const expectedXml = buildTaskXml({ title: 'Fix login flow', description: rawDescription });
    expect(capturedPrompt).toContain(expectedXml);
  });

  it('executeAction (spawn_agent): {{description}} template var uses sanitized (newline-stripped) text', async () => {
    const rawDescription = 'Step 1: check OAuth.\n\nStep 2: refresh token.';
    const task = makeTask({ description: rawDescription });
    const sanitized = sanitizeForPty(rawDescription);

    let capturedPrompt: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedPrompt = options.prompt;
      return `claude ${options.prompt ?? ''}`;
    });

    // Use a custom action that uses the legacy {{description}} template var
    const legacyAction = makeAction({
      config_json: JSON.stringify({
        promptTemplate: '{{title}}{{description}}',
      }),
    });

    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionManager, sessionRepo, action: legacyAction });
    await runSpawn(task);

    expect(capturedPrompt).toBeDefined();
    // The sanitized var should not contain raw newlines
    expect(capturedPrompt).not.toContain('\n');
    // But should still contain the text content
    expect(capturedPrompt).toContain('Fix login flow');
    // sanitized description is prefixed with ': ' when non-empty
    expect(capturedPrompt).toContain(`: ${sanitized}`);
  });

  it('resumeSuspendedSession: task_xml contains raw multi-line description', async () => {
    const rawDescription = 'Acceptance criteria:\n- Must handle 404\n- Must retry 3x';
    const task = makeTask({ description: rawDescription });

    let capturedPrompt: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedPrompt = options.prompt;
      return `claude ${options.prompt ?? ''}`;
    });

    const { engine } = makeEngine({});
    await engine.resumeSuspendedSession(task as Parameters<typeof engine.resumeSuspendedSession>[0]);

    expect(capturedPrompt).toBeDefined();
    // Raw newlines preserved in the XML body
    expect(capturedPrompt).toContain('Acceptance criteria:\n- Must handle 404\n- Must retry 3x');
    const expectedXml = buildTaskXml({ title: 'Fix login flow', description: rawDescription });
    expect(capturedPrompt).toContain(expectedXml);
  });

  it('resumeSuspendedSession: empty description omits <description> entirely', async () => {
    const task = makeTask({ description: '' });

    let capturedPrompt: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedPrompt = options.prompt;
      return `claude ${options.prompt ?? ''}`;
    });

    const { engine } = makeEngine({});
    await engine.resumeSuspendedSession(task as Parameters<typeof engine.resumeSuspendedSession>[0]);

    expect(capturedPrompt).toBeDefined();
    // buildTaskXml omits <description> entirely when empty - no self-closing tag
    expect(capturedPrompt).not.toContain('<description');
    expect(capturedPrompt).toContain('<title>Fix login flow</title>');
  });

  it('resumeSuspendedSession: whitespace-only description omits <description> entirely', async () => {
    const task = makeTask({ description: '   \n\t  ' });

    let capturedPrompt: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      capturedPrompt = options.prompt;
      return `claude ${options.prompt ?? ''}`;
    });

    const { engine } = makeEngine({});
    await engine.resumeSuspendedSession(task as Parameters<typeof engine.resumeSuspendedSession>[0]);

    expect(capturedPrompt).toBeDefined();
    expect(capturedPrompt).not.toContain('<description');
  });

  it('session repo receives the raw-description prompt', async () => {
    const rawDescription = 'Line one.\n\nLine two.';
    const task = makeTask({ description: rawDescription });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task);

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { prompt?: string };
    expect(inserted.prompt).toBeDefined();
    // The prompt stored in the DB should contain the XML with raw newlines
    expect(inserted.prompt).toContain(rawDescription);
  });

  it('executeTransition (spawn_agent) calls updateAppliedSettings with the resolved spawn overrides', async () => {
    // Gap 4: after every spawn, the session record must have applied_model /
    // applied_effort written so prepareInjectionPlan can diff against the true
    // running value on a subsequent column move. When no spawnOverrides are
    // provided, the call uses null (agent default / no --model / --effort flag).
    const task = makeTask();
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task);

    // The session must have been inserted first, then the applied settings written.
    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    expect(sessionRepo.updateAppliedSettings).toHaveBeenCalledTimes(1);
    expect(sessionRepo.updateAppliedSettings).toHaveBeenCalledWith(
      expect.any(String), // ptySessionId (a UUID generated inside executeSpawnAgent)
      { model: null, effort: null },
    );
    // The session ID written to updateAppliedSettings must match the inserted record.
    const insertedId = (sessionRepo.insert.mock.calls[0][0] as { id: string }).id;
    const [appliedSessionId] = sessionRepo.updateAppliedSettings.mock.calls[0] as [string, unknown];
    expect(appliedSessionId).toBe(insertedId);
  });

  // Sentry DESKTOP-2M: a fresh launch that minted its id names no conversation
  // until its CLI runs. A quit or a crash can end one that is still queued, or
  // whose terminal failed to start, and a resume of its id would find nothing.
  it.each([
    { status: 'queued', marked: true },
    { status: 'exited', marked: true },
    { status: 'running', marked: false },
  ])('hands spawn the minted id, and marks a $status record as not run yet: $marked', async ({ status, marked }) => {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockImplementation(async (options: { command: string }) => {
      sessionManager.spawnedSessions.push({ command: options.command });
      return { id: 'pty-session-1', status };
    });
    const sessionRepo = Object.assign(makeSessionRepo(), { markAgentNeverRan: vi.fn(() => true) });

    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });
    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ mintedAgentSessionId: true, resuming: false }));
    const insertedId = (sessionRepo.insert.mock.calls[0][0] as { id: string }).id;
    if (marked) expect(sessionRepo.markAgentNeverRan).toHaveBeenCalledWith(insertedId);
    else expect(sessionRepo.markAgentNeverRan).not.toHaveBeenCalled();
  });

  // kangentic.com #173: the seeded first turn is announced inside the spawn, before the record
  // exists, so its open turn finds no row. Announced again after the insert, a restart in the
  // first turn still carries it.
  it('announces the new session\'s open turn again once its record is written', async () => {
    const sessionManager = Object.assign(makeSessionManager(), { reannounceOpenTurn: vi.fn() });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });
    await runSpawn(makeTask());

    const insertedId = (sessionRepo.insert.mock.calls[0][0] as { id: string }).id;
    expect(sessionManager.reannounceOpenTurn).toHaveBeenCalledWith(insertedId);
    expect(sessionRepo.insert.mock.invocationCallOrder[0]).toBeLessThan(sessionManager.reannounceOpenTurn.mock.invocationCallOrder[0]);
  });
});

describe('TransitionEngine - permission_mode resolution precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  it('task.permission_mode wins over a differing NON-plan permissionOverride (swimlane) argument', async () => {
    // Resolution order in executeSpawnAgent is task -> swimlane override ->
    // global default, EXCEPT a swimlane forcing 'plan' (see next test).
    // 'acceptEdits' here is an ordinary column default, not a safety lock,
    // so the task-level pin still wins.
    const task = makeTask({ permission_mode: 'plan' });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task, 'acceptEdits');

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string };
    expect(inserted.permission_mode).toBe('plan');
  });

  it('a swimlane forcing plan mode ALWAYS wins, regardless of a differing task.permission_mode', async () => {
    // Plan mode is a genuine safety guarantee (never let a task's
    // Auto-Classifier/Accept-Edits pin bypass a deliberate read-only phase),
    // so it wins even over an explicit, differing task-level pin.
    const task = makeTask({ permission_mode: 'auto' });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task, 'plan');

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string };
    expect(inserted.permission_mode).toBe('plan');
  });

  it('falls through to permissionOverride when the task has no permission_mode pin', async () => {
    const task = makeTask({ permission_mode: null });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task, 'acceptEdits');

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string };
    expect(inserted.permission_mode).toBe('acceptEdits');
  });

  it('falls through to task.permission_mode when the swimlane has no permission_mode set', async () => {
    // The column left permission_mode null (no permissionOverride argument),
    // so the task's own pin is still a valid fallback tier.
    const task = makeTask({ permission_mode: 'auto' });
    const sessionRepo = makeSessionRepo();

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task, null);

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string };
    expect(inserted.permission_mode).toBe('auto');
  });
});

describe('TransitionEngine - migrateResumeCwdIfRenamed wiring', () => {
  // Each test in this describe needs a clean mock slate. The describe above also
  // calls vi.clearAllMocks() in its beforeEach, but that only covers tests inside
  // that describe. Without clearing here, migrateResumeCwdIfRenamed call counts
  // from describe 1's spawn_agent tests would leak into these assertions.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  it('calls migrateResumeCwdIfRenamed with oldCwd=intent.resumeFromCwd and newCwd=resolved cwd on a resume spawn', async () => {
    // Arrange: a session record whose cwd differs from the task's current worktree
    // path, simulating a post-rename resume scenario.
    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: 'session-record-1',
      agent_session_id: 'agent-sess-uuid',
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: '/old/worktree/path',
    });

    // task.worktree_path becomes `cwd` inside executeSpawnAgent via:
    //   const cwd = task.worktree_path || appConfig.projectPath || process.cwd();
    const task = makeTask({ worktree_path: '/new/worktree/path' });

    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(task);

    // The migration must be called exactly once, threaded with:
    //   oldCwd = intent.resumeFromCwd = match.cwd  (the session's original worktree cwd)
    //   newCwd = cwd = task.worktree_path           (the renamed worktree the agent is spawned into)
    //   canResume = true                            (resume-eligible record found)
    //   agentSessionId = match.agent_session_id     (forwarded from the intent)
    //
    // Red: deleting the migrateResumeCwdIfRenamed call block from executeSpawnAgent
    //      causes this to fail (called 0 times instead of 1).
    // Red: swapping oldCwd/newCwd causes the objectContaining check to fail.
    expect(migrateResumeCwdIfRenamed).toHaveBeenCalledOnce();
    expect(migrateResumeCwdIfRenamed).toHaveBeenCalledWith(
      expect.objectContaining({
        oldCwd: '/old/worktree/path',
        newCwd: '/new/worktree/path',
        canResume: true,
        agentSessionId: 'agent-sess-uuid',
      }),
    );
  });
});

describe('TransitionEngine - the conversation a resume hands the account service (task #1070)', () => {
  // Red: dropping the 4th argument of resolveSpawnAccount in resolveLaunch fails the resume case;
  // handing it on a fresh start (dropping the canResume/agentSessionId guard) fails the fresh case.
  const resolveForSpawn = vi.fn(async () => null);

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
    setAccountService({ resolveForSpawn } as unknown as AccountService);
  });
  afterEach(() => {
    setAccountService(null);
  });

  it('passes the resumed conversation and its working directory on a resume', async () => {
    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: 'session-record-1',
      agent_session_id: 'agent-sess-uuid',
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: '/new/worktree/path',
    });
    const { runSpawn } = makeEngine({ sessionRepo });
    await runSpawn(makeTask({ worktree_path: '/new/worktree/path' }));

    expect(resolveForSpawn).toHaveBeenCalledTimes(1);
    expect((resolveForSpawn.mock.calls[0] as unknown[])[3]).toEqual({ agentSessionId: 'agent-sess-uuid', cwd: '/new/worktree/path' });
  });

  it('passes no conversation on a fresh start', async () => {
    const { runSpawn } = makeEngine({});
    await runSpawn(makeTask({ worktree_path: '/new/worktree/path' }));

    expect(resolveForSpawn).toHaveBeenCalledTimes(1);
    expect((resolveForSpawn.mock.calls[0] as unknown[])[3]).toBeUndefined();
  });
});

describe('TransitionEngine - the account a spawn hands the session manager', () => {
  // The launch report's account_kind tag reads the kind off the session row (Sentry
  // DESKTOP-2J, a folder account whose bypass launches stopped at a warning).
  // Red: dropping `accountKind` from executeSpawnAgent's spawn call fails this.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });
  afterEach(() => {
    setAccountService(null);
  });

  it('names the resolved account and its kind on the spawn', async () => {
    setAccountService({
      resolveForSpawn: vi.fn(async () => ({ id: 'account-2', agent: 'claude', kind: 'folder', env: {} })),
    } as unknown as AccountService);

    const { runSpawn, sessionManager } = makeEngine({});
    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'account-2', accountKind: 'folder' }));
  });
});

describe('TransitionEngine - recorded grid on a resume (executeSpawnAgent chokepoint)', () => {
  // A Resume or a move after a desktop restart has no in-memory predecessor
  // with a grid, so the spawn takes the one recorded on the record it retires.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  function resumableRecord(grid: { last_pty_cols: number | null; last_pty_rows: number | null }) {
    return {
      id: 'session-record-grid',
      agent_session_id: 'agent-sess-uuid',
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: '/some/project',
      ...grid,
    };
  }

  it('hands the retired record grid to the spawn', async () => {
    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue(resumableRecord({ last_pty_cols: 210, last_pty_rows: 48 }));

    const { runSpawn, sessionManager } = makeEngine({ sessionRepo });
    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ restoredGrid: { cols: 210, rows: 48 } }),
    );
  });

  it('passes no grid when the retired record has none', async () => {
    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue(resumableRecord({ last_pty_cols: null, last_pty_rows: null }));

    const { runSpawn, sessionManager } = makeEngine({ sessionRepo });
    await runSpawn(makeTask());

    expect(sessionManager.spawn.mock.calls[0][0]).not.toHaveProperty('restoredGrid');
  });
});

describe('TransitionEngine - a resume in the same column keeps the session permission mode', () => {
  // #1056: a plan column paused four times resumed in plan mode four times,
  // after the user had switched the session out of it.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
    mockAdapter.restoresPermissionModeOnResume = true;
  });
  afterEach(() => {
    mockAdapter.restoresPermissionModeOnResume = undefined;
  });

  function pausedInPlan() {
    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: 'session-record-plan',
      agent_session_id: 'agent-sess-uuid',
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: '/some/project',
      permission_mode: 'plan',
    });
    return sessionRepo;
  }

  function builtWith(): { keepSessionPermissionMode?: boolean; permissionMode?: string } {
    return mockAdapter.buildCommand.mock.calls[0][0] as { keepSessionPermissionMode?: boolean; permissionMode?: string };
  }

  it('a Resume leaves the mode to the CLI and still records the column mode', async () => {
    const sessionRepo = pausedInPlan();
    const { engine } = makeEngine({ sessionRepo });
    await engine.resumeSuspendedSession(makeTask() as never, 'plan', true, undefined, undefined, undefined, undefined, { keepSessionMode: true });

    expect(builtWith().keepSessionPermissionMode).toBe(true);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string };
    expect(inserted.permission_mode).toBe('plan');
  });

  it('a move into the column states the column mode', async () => {
    const { engine } = makeEngine({ sessionRepo: pausedInPlan() });
    await engine.resumeSuspendedSession(makeTask() as never, 'plan', true);

    expect(builtWith().keepSessionPermissionMode).toBe(false);
    expect(builtWith().permissionMode).toBe('plan');
  });

  it('a column whose mode changed since the pause states the new mode', async () => {
    const { engine } = makeEngine({ sessionRepo: pausedInPlan() });
    await engine.resumeSuspendedSession(makeTask() as never, 'acceptEdits', true, undefined, undefined, undefined, undefined, { keepSessionMode: true });

    expect(builtWith().keepSessionPermissionMode).toBe(false);
    expect(builtWith().permissionMode).toBe('acceptEdits');
  });

  it('an agent whose CLI does not restore the mode states the column mode', async () => {
    mockAdapter.restoresPermissionModeOnResume = undefined;
    const { engine } = makeEngine({ sessionRepo: pausedInPlan() });
    await engine.resumeSuspendedSession(makeTask() as never, 'plan', true, undefined, undefined, undefined, undefined, { keepSessionMode: true });

    expect(builtWith().keepSessionPermissionMode).toBe(false);
  });
});

describe('TransitionEngine - a queued resume records the column message it still owes', () => {
  // A task that arrives at a full column queues its resume with the column's
  // message on the command line. A quit or a Pause before the promotion lost
  // that message; the row now names the lane that owes it
  // (`sessions.prompt_owed_swimlane_id`). Without the stamp a user's recovery
  // resumes the conversation with no `/merge-pull-request`.
  const OWING_LANE = 'lane-merge';
  const COLUMN_MESSAGE = '/merge-pull-request';

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  function suspendedRepo() {
    const sessionRepo = Object.assign(makeSessionRepo(), { markPromptOwed: vi.fn() });
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: 'session-record-suspended',
      agent_session_id: 'agent-sess-uuid',
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: '/some/project',
    } as never);
    return sessionRepo;
  }

  function managerSpawning(status: 'queued' | 'running') {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockImplementation(async (options: { command: string }) => {
      sessionManager.spawnedSessions.push({ command: options.command });
      return { id: 'pty-session-1', status };
    });
    return sessionManager;
  }

  it('stamps the new record with the task lane when the resume is queued with a message', async () => {
    const sessionRepo = suspendedRepo();
    const { engine } = makeEngine({ sessionRepo, sessionManager: managerSpawning('queued') });

    await engine.resumeSuspendedSession(makeTask({ swimlane_id: OWING_LANE }) as never, undefined, true, COLUMN_MESSAGE);

    const insertedId = (sessionRepo.insert.mock.calls[0][0] as { id: string }).id;
    expect(sessionRepo.markPromptOwed).toHaveBeenCalledWith(insertedId, OWING_LANE);
  });

  it('does not stamp a resume that started running, whose command already delivered the message', async () => {
    const sessionRepo = suspendedRepo();
    const { engine } = makeEngine({ sessionRepo, sessionManager: managerSpawning('running') });

    await engine.resumeSuspendedSession(makeTask({ swimlane_id: OWING_LANE }) as never, undefined, true, COLUMN_MESSAGE);

    expect(sessionRepo.markPromptOwed).not.toHaveBeenCalled();
  });

  it('does not stamp a queued fresh spawn, which a crash leaves for the never-ran path instead', async () => {
    const sessionRepo = Object.assign(makeSessionRepo(), { markPromptOwed: vi.fn(), markAgentNeverRan: vi.fn(() => true) });
    const { runSpawn } = makeEngine({ sessionRepo, sessionManager: managerSpawning('queued') });

    await runSpawn(makeTask({ swimlane_id: OWING_LANE }));

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    expect(sessionRepo.markPromptOwed).not.toHaveBeenCalled();
  });

  // An adapter whose resume prompt is typed keeps the message off the command
  // line, so the queued command carries nothing a quit could lose.
  it('does not stamp a queued resume whose prompt was kept off the command line', async () => {
    const sessionRepo = suspendedRepo();
    const { engine } = makeEngine({ sessionRepo, sessionManager: managerSpawning('queued') });
    mockAdapter.resumePromptDelivery = 'typed';
    try {
      const outcome = await engine.resumeSuspendedSession(makeTask({ swimlane_id: OWING_LANE }) as never, undefined, true, COLUMN_MESSAGE);

      // The message is handed back to be typed, so it did not ride the command.
      expect(outcome.unsentPrompt).toBe(COLUMN_MESSAGE);
    } finally {
      mockAdapter.resumePromptDelivery = 'command-line';
    }

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    expect(sessionRepo.markPromptOwed).not.toHaveBeenCalled();
  });

  it('does not stamp a queued resume that carries no message, since nothing is owed', async () => {
    const sessionRepo = suspendedRepo();
    const { engine } = makeEngine({ sessionRepo, sessionManager: managerSpawning('queued') });

    await engine.resumeSuspendedSession(makeTask({ swimlane_id: OWING_LANE }) as never, undefined, true);

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    expect((sessionRepo.insert.mock.calls[0][0] as { prompt?: string | null }).prompt ?? null).toBeNull();
    expect(sessionRepo.markPromptOwed).not.toHaveBeenCalled();
  });
});

describe('TransitionEngine - the spawn carries the start path (executeSpawnAgent chokepoint)', () => {
  // mayRetryLaunch reads the session row's startPath ('retry') as its only guard
  // against retrying a retry, so the override must reach sessionManager.spawn.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  it('hands spawn() the start path a caller named in the spawn overrides', async () => {
    const { engine, sessionManager } = makeEngine({});

    await engine.resumeSuspendedSession(makeTask() as never, undefined, undefined, undefined, undefined, undefined, undefined, { startPath: 'retry' });

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ startPath: 'retry' }));
  });

  it('starts a fresh spawn with no named path as a board start', async () => {
    const { runSpawn, sessionManager } = makeEngine({});

    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ startPath: 'board' }));
  });
});

// Sentry DESKTOP-3Q: Claude Code's native installer replaced itself while the app
// ran, and the start typed the path boot detection had cached. The retry
// (`resumeTaskSession` with `startPath: 'retry'`) read the same cache and failed
// the same way. A real detector sits behind the stub adapter here, so the cache
// under test is the one every spawn reads.
describe('TransitionEngine - a retry detects the CLI again once it changed on disk (DESKTOP-3Q)', () => {
  let root: string;
  let cliPath: string;
  let movedPath: string;

  function useRealDetector(): void {
    const detector = new AgentDetector({
      binaryName: 'kangentic-replaced-cli-test',
      fallbackPaths: [cliPath, movedPath],
      parseVersion: (raw) => raw.trim() || null,
    }, { programWaitMs: 20, programPollMs: 5 });
    mockAdapter.detect.mockImplementation(() => detector.detect(null) as ReturnType<typeof mockAdapter.detect>);
  }

  function retry(engine: TransitionEngine): Promise<unknown> {
    return engine.resumeSuspendedSession(makeTask() as never, undefined, undefined, undefined, undefined, undefined, undefined, { startPath: 'retry' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'transition-engine-replaced-cli-'));
    cliPath = path.join(root, 'claude');
    movedPath = path.join(root, 'moved-claude');
    fs.writeFileSync(cliPath, 'claude 2.1.334', { mode: 0o755 });
    execVersionMock.mockResolvedValue({ stdout: '2.1.334', stderr: '' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    useRealDetector();
  });

  afterEach(() => {
    mockAdapter.detect.mockImplementation(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
    vi.mocked(console.warn).mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts the retry with the version on disk now, not the one the first start detected', async () => {
    const { engine, runSpawn, sessionManager } = makeEngine({});
    await runSpawn(makeTask());
    expect(sessionManager.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ agentCliVersion: '2.1.334' }));

    fs.writeFileSync(cliPath, 'claude 2.1.336, written by the update');
    execVersionMock.mockResolvedValue({ stdout: '2.1.336', stderr: '' });
    await retry(engine);

    expect(sessionManager.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ startPath: 'retry', agentCliVersion: '2.1.336' }));
    expect(execVersionMock).toHaveBeenCalledTimes(2);
  });

  it('types the path the CLI lives at now when the one detected first is gone', async () => {
    const { engine, runSpawn } = makeEngine({});
    await runSpawn(makeTask());
    expect(resolveShimLaunchMock).toHaveBeenLastCalledWith(expect.objectContaining({ agentPath: cliPath }));

    fs.rmSync(cliPath, { force: true });
    fs.writeFileSync(movedPath, 'claude 2.1.336', { mode: 0o755 });
    await retry(engine);

    expect(resolveShimLaunchMock).toHaveBeenLastCalledWith(expect.objectContaining({ agentPath: movedPath }));
  });

  it('fails the retry as not found, rather than typing a dead path, when the CLI is gone everywhere', async () => {
    const { engine, runSpawn, sessionManager } = makeEngine({});
    await runSpawn(makeTask());
    const spawnsBefore = sessionManager.spawn.mock.calls.length;

    fs.rmSync(cliPath, { force: true });

    await expect(retry(engine)).rejects.toThrow(AgentCliNotFoundError);
    expect(sessionManager.spawn.mock.calls.length).toBe(spawnsBefore);
  });
});

describe('TransitionEngine - the spawn carries the permission mode its record gets', () => {
  // The spawn analytics event fires inside spawn(), before this record is
  // inserted, so it reads the mode off the session. The two must agree.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  it('hands spawn() the same resolved mode it writes to the record', async () => {
    const sessionRepo = makeSessionRepo();
    const { runSpawn, sessionManager } = makeEngine({ sessionRepo });
    await runSpawn(makeTask());

    const spawned = sessionManager.spawn.mock.calls[0][0] as unknown as { permissionMode?: string | null };
    const inserted = sessionRepo.insert.mock.calls[0][0] as { permission_mode?: string | null };
    expect(spawned.permissionMode).toBeTruthy();
    expect(spawned.permissionMode).toBe(inserted.permission_mode);
  });
});

describe('TransitionEngine - resume-time agent-session-id reconcile wiring (executeSpawnAgent chokepoint)', () => {
  // Coverage hole (issue #481 review): executeSpawnAgent's resume branch
  // computes `agentSessionId` by awaiting `reconcileResumeAgentSessionId`
  // (resume-id-reconcile.ts), not by using `intent.agentSessionId` directly.
  // The helper's own logic is fully unit-tested in resume-id-reconcile.test.ts;
  // what was untested is the WIRING at THIS call site - that the reconciled id
  // (not the stale DB-stored id) is what actually reaches the built command,
  // sessionManager.spawn, and the inserted session record.
  //
  // Unlike every other describe in this file, mockAdapter needs a real
  // `runtime.statusFile` + a `locateSessionHistoryFile` that resolves so the
  // reconcile takes its swap branch. Both are reset to their file-level
  // defaults in afterEach so they never leak into other describes.
  //
  // This describe also uses a REAL mkdtemp projectPath (via the makeEngine
  // `projectPath` override) instead of the file's usual fake '/some/project':
  // the file's node:fs mock stubs mkdirSync only and passes readFileSync
  // through to the real filesystem, so reconcileResumeAgentSessionId's
  // `fs.readFileSync(statusOutputPath)` needs a real file to read.
  const RECORD_ID = 'session-record-reconcile-1';
  const STORED_ID = 'stored-agent-session-id-aaaa';
  const FORKED_ID = 'forked-agent-session-id-bbbb';

  let projectPath: string;

  /** Writes a real status.json for the retiring record. Uses fs.promises.mkdir
   * (unmocked in this file's node:fs factory) rather than the file-mocked
   * fs.mkdirSync, which is a no-op here. */
  async function writeStatusFile(reportedSessionId: string): Promise<void> {
    const sessionDir = path.join(projectPath, '.kangentic', 'sessions', RECORD_ID);
    await fs.promises.mkdir(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify({ session_id: reportedSessionId }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-te-reconcile-'));
    mockAdapter.runtime = {
      statusFile: {
        parseStatus: (raw: string): SessionUsage | null => {
          try {
            const parsed = JSON.parse(raw) as { session_id?: string };
            return { sessionId: parsed.session_id } as SessionUsage;
          } catch {
            return null;
          }
        },
      },
    };
    mockAdapter.locateSessionHistoryFile.mockResolvedValue('/found/transcript.jsonl');
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
    mockAdapter.runtime = undefined;
    mockAdapter.stopBackgroundSession = undefined;
    mockAdapter.locateSessionHistoryFile.mockReset();
    mockAdapter.locateSessionHistoryFile.mockImplementation(async () => null);
  });

  it('resumes the id reported by the retiring record status.json, not the stale DB-stored id', async () => {
    await writeStatusFile(FORKED_ID);

    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: STORED_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: path.join(projectPath, 'worktree'),
    });

    let capturedSessionId: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { sessionId?: string; prompt?: string }) => {
      capturedSessionId = options.sessionId;
      return `claude ${options.prompt ?? ''}`;
    });

    // worktree_path is a DIFFERENT real directory than projectPath (deliberately
    // - see the comment above expect(capturedSessionId) below): the local
    // `cwd` variable at this call site (task.worktree_path || appConfig.projectPath
    // || process.cwd()) resolves to this worktree dir, which never gets a
    // status.json written under it. Only `appConfig.projectPath` (our mkdtemp
    // root) does, via writeStatusFile above.
    const worktreeDir = path.join(projectPath, 'a-different-worktree');
    const task = makeTask({ worktree_path: worktreeDir });
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo, projectPath });

    await runSpawn(task);

    // Red: deleting the `await reconcileResumeAgentSessionId({...})` call in
    // executeSpawnAgent (falling back to `intent.agentSessionId` directly)
    // makes every one of these STORED_ID instead of FORKED_ID.
    //
    // Red (narrower): changing the call site's `projectPath: appConfig.projectPath
    // || cwd` to `projectPath: cwd` also makes this STORED_ID - the reconcile
    // would then look for status.json under `worktreeDir` (no file there,
    // since worktree_path deliberately differs from projectPath above) instead
    // of under `appConfig.projectPath` where writeStatusFile actually wrote it,
    // hit the missing-file path, and silently keep the stale stored id.
    expect(capturedSessionId).toBe(FORKED_ID);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    const spawnOptions = sessionManager.spawn.mock.calls[0][0] as unknown as { agentSessionId?: string };
    expect(spawnOptions.agentSessionId).toBe(FORKED_ID);

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = sessionRepo.insert.mock.calls[0][0] as { agent_session_id?: string };
    expect(inserted.agent_session_id).toBe(FORKED_ID);

    // The swap is persisted so a LATER resume agrees.
    expect(sessionRepo.updateAgentSessionId).toHaveBeenCalledWith(RECORD_ID, FORKED_ID);

    // The locate probe uses `intent.resumeFromCwd` (the RETIRING record's own
    // cwd, i.e. `match.cwd` above), never the new spawn's `cwd` (worktreeDir),
    // on this machine (no CLI target).
    expect(mockAdapter.locateSessionHistoryFile).toHaveBeenCalledWith(FORKED_ID, path.join(projectPath, 'worktree'), null, null);

    // The reconcile must run BEFORE migrateResumeCwdIfRenamed (see the
    // "Runs BEFORE migrateResumeCwdIfRenamed below so the cwd migration keys
    // on the id actually being resumed" comment in executeSpawnAgent): the
    // migration call must already see the reconciled id, not the stale one.
    // Red: moving the reconcile assignment to AFTER the migrateResumeCwdIfRenamed
    // call (without deleting it) leaves capturedSessionId/spawn/insert all
    // correct but this assertion fails, since migrateResumeCwdIfRenamed would
    // still have been called with the stale STORED_ID.
    expect(migrateResumeCwdIfRenamed).toHaveBeenCalledWith(
      expect.objectContaining({ agentSessionId: FORKED_ID }),
    );
  });

  it('keeps the stale DB-stored id when the reported id has no locatable transcript', async () => {
    // Sibling of the swap test above: proves the wiring does not swap
    // unconditionally, only when the reconcile's own positive check passes.
    await writeStatusFile(FORKED_ID);
    mockAdapter.locateSessionHistoryFile.mockResolvedValue(null);

    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: STORED_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: path.join(projectPath, 'worktree'),
    });

    let capturedSessionId: string | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { sessionId?: string; prompt?: string }) => {
      capturedSessionId = options.sessionId;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask({ worktree_path: null });
    const { runSpawn } = makeEngine({ sessionRepo, projectPath });

    await runSpawn(task);

    expect(capturedSessionId).toBe(STORED_ID);
    expect(sessionRepo.updateAgentSessionId).not.toHaveBeenCalled();
  });

  it('hands the background-session stop the CLI path this spawn detected, for a conversation the record saw move into one', async () => {
    // The record's events file holds a background-session SessionStart (source
    // `fork`) naming the stored id: the conversation moved into the CLI's own
    // background session, which outlives the task's PTY. Written with
    // fs.promises.mkdir for the same reason as writeStatusFile above.
    const sessionDir = path.join(projectPath, '.kangentic', 'sessions', RECORD_ID);
    await fs.promises.mkdir(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), `${claudeSessionStartLine(STORED_ID, 'fork', 1)}\n`);

    mockAdapter.runtime = {
      statusFile: {
        parseStatus: ClaudeStatusParser.parseStatus,
        parseSessionStart: ClaudeStatusParser.parseSessionStart,
      },
    };
    const stopBackgroundSession = vi.fn(async (_options: { agentSessionId: string; cliPath: string }) => true);
    mockAdapter.stopBackgroundSession = stopBackgroundSession;

    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: STORED_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: path.join(projectPath, 'worktree'),
    });
    const { runSpawn } = makeEngine({ sessionRepo, projectPath });

    await runSpawn(makeTask({ worktree_path: null }));

    // Red: deleting `cliPath: detection.path` from executeSpawnAgent's
    // reconcileResumeAgentSessionId call makes the reconcile skip the stop
    // (`if (cliPath)`), so the resume starts a second process on the
    // conversation and this spy is never called. '/usr/bin/claude' is the path
    // the file-level mockAdapter's `detect` reports.
    expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    expect(stopBackgroundSession).toHaveBeenCalledWith({ agentSessionId: STORED_ID, cliPath: '/usr/bin/claude' });
  });
});

describe('TransitionEngine - remote execution wiring (executeSpawnAgent chokepoint)', () => {
  // Coverage hole: resolveExecutionTarget is called at this chokepoint
  // (transition-engine.ts) and threaded into commandOptions.executionTarget, but
  // no prior test spawned through it with a remote-configured agent. Deleting
  // that wiring (either the resolveExecutionTarget call or the executionTarget
  // property on commandOptions) would silently fall back to a local spawn while
  // every other test here kept passing, because they all leave
  // executionServers/execution empty.
  //
  // mockAdapter.buildCommand is swapped for the REAL OpenCodeCommandBuilder so
  // the assertion exercises production attach-command logic, not a hand-rolled
  // stub of "did executionTarget arrive". The agent name in this describe is
  // still 'claude' (mockAdapter.name, appConfig.defaultAgent) - that identity is
  // irrelevant to resolveExecutionTarget, which is agent-name-parameterized, not
  // OpenCode-specific.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('threads resolveExecutionTarget into commandOptions.executionTarget, producing an attach command with the server URL', async () => {
    const openCodeCommandBuilder = new OpenCodeCommandBuilder();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) =>
      openCodeCommandBuilder.buildOpenCodeCommand(options as unknown as OpenCodeCommandOptions),
    );

    const task = makeTask();
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({
      sessionManager,
      executionServers: {
        claude: { url: 'http://10.0.0.9:5100', auth: { kind: 'none' } },
      },
      execution: {
        claude: { mode: 'remote', workingDirectory: '/srv/remote-project' },
      },
    });

    await runSpawn(task);

    expect(sessionManager.spawnedSessions).toHaveLength(1);
    const command = sessionManager.spawnedSessions[0].command;
    // Red: commenting out `executionTarget,` in executeSpawnAgent's
    // commandOptions (transition-engine.ts) makes buildOpenCodeCommand take the
    // local branch instead, and this command would be the plain binary path
    // with no 'attach' token and no server URL.
    expect(command).toContain('attach');
    expect(command).toContain('http://10.0.0.9:5100');
  });

  it('does not thread an executionTarget when the agent is not configured for remote mode', async () => {
    // Plain capture stub, not the real OpenCodeCommandBuilder: this test only
    // needs to see what commandOptions carried, not exercise the real
    // attach-vs-local branch (which would otherwise hit buildHooks's real
    // filesystem side effect against the hardcoded /some/project cwd).
    let capturedExecutionTarget: unknown;
    mockAdapter.buildCommand.mockImplementation((options: { executionTarget?: unknown; prompt?: string }) => {
      capturedExecutionTarget = options.executionTarget;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask();
    // executionServers/execution both default to {} (local execution).
    const { runSpawn } = makeEngine({});

    await runSpawn(task);

    expect(capturedExecutionTarget).toBeUndefined();
  });
});

describe('TransitionEngine - launch-option wiring (executeSpawnAgent chokepoint)', () => {
  // Coverage hole: resolveLaunchOptions is called at this chokepoint
  // (transition-engine.ts) and threaded into commandOptions.launchOptions, but
  // no prior test spawned through it with an adapter that declares launch
  // options. Deleting that wiring (either the resolveLaunchOptions call or the
  // launchOptions property on commandOptions) would silently drop the toggle
  // while every other test here kept passing, because they all use
  // mockAdapter with launchOptions left undefined (no adapter but Codex
  // declares any).
  //
  // mockAdapter.buildCommand is swapped for the REAL CodexCommandBuilder so
  // the assertion exercises production --disable-apps flag logic, not a
  // hand-rolled stub of "did launchOptions arrive". mockAdapter.launchOptions
  // is set to Codex's real declared option per-test and restored to
  // undefined afterward so it does not leak into other describe blocks in
  // this file.
  const codexLaunchOptions: readonly AgentLaunchOptionInfo[] = [{
    id: 'disableApps',
    label: 'Disable ChatGPT Apps',
    description: "Skips the optional ChatGPT Apps connector.",
    default: false,
  }];

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  afterEach(() => {
    mockAdapter.launchOptions = undefined;
  });

  it('threads resolveLaunchOptions into commandOptions.launchOptions, producing a --disable apps flag', async () => {
    mockAdapter.launchOptions = codexLaunchOptions;
    const codexCommandBuilder = new CodexCommandBuilder();
    mockAdapter.buildCommand.mockImplementation((options: { agentPath: string; prompt?: string }) => {
      const { agentPath, ...rest } = options;
      return codexCommandBuilder.buildCodexCommand({ codexPath: agentPath, ...rest } as CodexCommandOptions);
    });

    const task = makeTask();
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({
      sessionManager,
      launchOptions: {
        claude: { disableApps: true },
      },
    });

    await runSpawn(task);

    expect(sessionManager.spawnedSessions).toHaveLength(1);
    const command = sessionManager.spawnedSessions[0].command;
    // Red: commenting out `const launchOptions = resolveLaunchOptions(...)` or
    // the `launchOptions,` key on executeSpawnAgent's commandOptions
    // (transition-engine.ts) makes buildCodexCommand never see the flag, so
    // this command would omit `--disable apps` entirely.
    expect(command).toContain('--disable apps');
  });

  it('does not thread a launchOptions value when the adapter declares no launch options', async () => {
    // mockAdapter.launchOptions stays undefined (default, mirrors every
    // adapter but Codex), even though a stored override IS configured -
    // resolveLaunchOptions must key off the ADAPTER's declared options, not
    // the presence of stored config.
    let capturedLaunchOptions: unknown;
    mockAdapter.buildCommand.mockImplementation((options: { launchOptions?: unknown; prompt?: string }) => {
      capturedLaunchOptions = options.launchOptions;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask();
    const { runSpawn } = makeEngine({
      launchOptions: {
        claude: { disableApps: true },
      },
    });

    await runSpawn(task);

    expect(capturedLaunchOptions).toBeUndefined();
  });
});

describe('TransitionEngine - MCP caller-session URL stamping (executeSpawnAgent chokepoint)', () => {
  // Coverage hole: executeSpawnAgent wraps mcpServerUrl in
  // `appendCallerSession(appConfig.mcpServerUrl, ptySessionId)` so the MCP
  // server can identify which session is calling (see caller-url.ts). Every
  // existing test in this file leaves mcpServerUrl undefined (the makeEngine
  // default), so appendCallerSession(undefined, id) returns undefined either
  // way and a regression to `appConfig.mcpServerUrl` (dropping the
  // appendCallerSession wrapper) would fail nothing above. ptySessionId is a
  // real crypto.randomUUID() generated inside executeSpawnAgent (this file
  // does not mock node:crypto), so it is read back from the inserted session
  // record rather than predicted.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  it('stamps the spawned ptySessionId as the third URL segment when mcpServerUrl is configured', async () => {
    let capturedOptions: { mcpServerUrl?: string } | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { mcpServerUrl?: string; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionRepo, mcpServerUrl: 'http://127.0.0.1:1234/mcp/proj-1' });

    await runSpawn(task);

    expect(sessionRepo.insert).toHaveBeenCalledTimes(1);
    const insertedId = (sessionRepo.insert.mock.calls[0][0] as { id: string }).id;
    expect(insertedId).toBeTruthy();
    // Red: reverting executeSpawnAgent's
    // `mcpServerUrl: appendCallerSession(appConfig.mcpServerUrl, ptySessionId)`
    // back to `appConfig.mcpServerUrl` makes this
    // 'http://127.0.0.1:1234/mcp/proj-1' - no session segment.
    expect(capturedOptions?.mcpServerUrl).toBe(`http://127.0.0.1:1234/mcp/proj-1/${insertedId}`);
  });

  it('leaves mcpServerUrl undefined when the project has no configured MCP server URL', async () => {
    let capturedOptions: { mcpServerUrl?: string } | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { mcpServerUrl?: string; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask();
    const { runSpawn } = makeEngine({});

    await runSpawn(task);

    expect(capturedOptions?.mcpServerUrl).toBeUndefined();
  });
});

describe('TransitionEngine - resume downgraded to fresh when the conversation was never persisted (executeSpawnAgent chokepoint)', () => {
  // Coverage hole (review): executeSpawnAgent's downgrade path RE-RESOLVES the
  // spawn intent (`resolveSpawnIntent({ ...spawnIntentOptions, forceFresh: true })`)
  // when assessResumeConversation answers `never-started` for a resumable
  // match, rather than flipping a `canResume` boolean on the
  // already-resolved resume intent. resolveSpawnIntent's own forceFresh
  // contract is unit-pinned in spawn-intent.test.ts; what is untested here is
  // the WIRING - that a real resumable record whose status.json proves a
  // zero-turn conversation actually produces a built command carrying the
  // interpolated promptTemplate, not the resume branch's resumePrompt
  // (undefined for an ordinary task spawn). A boolean-flip regression leaves
  // `intent` unchanged (still resume-mode, prompt = resumePrompt = undefined),
  // so the downgraded spawn would boot with no task prompt at all - exactly
  // the zero-turn conversation the guard exists to prevent.
  //
  // Uses a REAL mkdtemp projectPath (like the reconcile-wiring describe above)
  // because assessResumeConversation reads a real status.json from disk; this
  // file's node:fs mock stubs mkdirSync only, so fs.promises.mkdir +
  // fs.writeFileSync below reach the real filesystem.
  const RECORD_ID = 'poisoned-record-1';
  const AGENT_SESSION_ID = 'agent-uuid-poisoned';

  let projectPath: string;

  /** The exact reported state a session that ended before its first turn
   * leaves behind: a named transcript_path that was never written, and zero
   * cost/token usage. Mirrors resume-conversation-guard.test.ts's identical
   * fixture, which pins that this shape makes assessResumeConversation
   * resolve `never-started`. Takes the record id so the lineage-walk test below can
   * write it under an OLDER record than the one being retired. */
  async function writeEmptyStatusFile(recordId: string): Promise<void> {
    const sessionDir = path.join(projectPath, '.kangentic', 'sessions', recordId);
    await fs.promises.mkdir(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify({
      session_id: AGENT_SESSION_ID,
      transcript_path: path.join(projectPath, 'history', `${AGENT_SESSION_ID}.jsonl`),
      model: { id: 'claude-haiku-4-5-20251001', display_name: 'Haiku 4.5' },
      cost: { total_cost_usd: 0, total_duration_ms: 1388, total_api_duration_ms: 0 },
      context_window: {
        total_input_tokens: 0,
        total_output_tokens: 0,
        context_window_size: 200000,
        current_usage: null,
        used_percentage: null,
      },
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-te-downgrade-'));
    mockAdapter.runtime = { statusFile: { parseStatus: ClaudeStatusParser.parseStatus } };
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
    mockAdapter.runtime = undefined;
  });

  it('spawns fresh with the interpolated prompt, not resumePrompt, when the resumable record never persisted a conversation', async () => {
    await writeEmptyStatusFile(RECORD_ID);

    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: AGENT_SESSION_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: projectPath,
    });

    let capturedOptions: { resume?: boolean; sessionId?: string; prompt?: string } | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; sessionId?: string; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });

    // worktree_path: null so `cwd` (task.worktree_path || appConfig.projectPath
    // || process.cwd()) resolves to the same mkdtemp root writeEmptyStatusFile
    // wrote under, matching makeTask's own default.
    const task = makeTask({ worktree_path: null });
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo, projectPath });

    await runSpawn(task);

    // Red: reverting executeSpawnAgent's
    // `intent = resolveSpawnIntent({ ...spawnIntentOptions, forceFresh: true })`
    // to a `canResume = false` boolean flip on the STALE resume intent (intent
    // left unchanged) makes this undefined (intent.prompt = resumePrompt,
    // never passed to this spawn) instead of the interpolated task_xml prompt.
    expect(capturedOptions?.resume).toBe(false);
    expect(capturedOptions?.prompt).toContain('Fix login flow');

    expect(sessionManager.spawnedSessions).toHaveLength(1);

    // The poisoned record is still retired even though the spawn goes fresh
    // (forceFresh's retireRecordId carries the same match.id forward). The
    // stamping CAS covers the not-yet-exited statuses; an already-exited row
    // is confirmed by a second, stamp-free CAS (see retireRecord).
    expect(sessionRepo.compareAndUpdateStatus).toHaveBeenCalledWith(
      RECORD_ID,
      ['suspended', 'orphaned'],
      'exited',
      expect.objectContaining({ exited_at: expect.any(String) }),
    );

    expect(sessionRepo.insertedRecords).toHaveLength(1);
    const inserted = sessionRepo.insertedRecords[0] as { agent_session_id?: string | null; prompt?: string | null };
    // Fresh spawns generate their own PTY session id (Claude
    // supportsCallerSessionId), never the stale DB-stored AGENT_SESSION_ID.
    expect(inserted.agent_session_id).not.toBe(AGENT_SESSION_ID);
    expect(inserted.prompt).toContain('Fix login flow');
  });

  it('walks the conversation lineage: finds the downgrade proof on an OLDER record when the retiring record wrote no status file', async () => {
    // A failed resume is self-perpetuating (see resume-conversation-guard.ts's
    // "heals an already-poisoned lineage" case): the CLI dies before its
    // status line runs, so the RETIRING record has no status.json, and the
    // proof of emptiness can only be found on an older record of the same
    // conversation. `conversationRecordIds` in executeSpawnAgent spreads
    // `listForTaskNewestFirst(...)` (filtered to the resumed agent_session_id)
    // onto `intent.retireRecordId` for exactly this reason.
    const OLDER_RECORD_ID = 'poisoned-record-older';
    await writeEmptyStatusFile(OLDER_RECORD_ID);
    // The retiring (latest) record's session dir exists but holds no
    // status.json - exactly what a failed resume leaves behind.
    await fs.promises.mkdir(path.join(projectPath, '.kangentic', 'sessions', RECORD_ID), { recursive: true });

    const sessionRepo = makeSessionRepo();
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: AGENT_SESSION_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: projectPath,
    });
    // Newest first, including a record from an UNRELATED conversation (a
    // different agent_session_id) that must be filtered out, not walked.
    sessionRepo.listForTaskNewestFirst.mockReturnValue([
      { id: RECORD_ID, agent_session_id: AGENT_SESSION_ID },
      { id: OLDER_RECORD_ID, agent_session_id: AGENT_SESSION_ID },
      { id: 'unrelated-record', agent_session_id: 'a-different-conversation-id' },
    ]);

    let capturedOptions: { resume?: boolean; prompt?: string } | undefined;
    mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });

    const task = makeTask({ worktree_path: null });
    const { runSpawn } = makeEngine({ sessionRepo, projectPath });

    await runSpawn(task);

    // Red: dropping the `...listForTaskNewestFirst(...).filter(...).map(...)`
    // spread (passing only `[intent.retireRecordId]`) leaves RECORD_ID as the
    // only candidate. It has no status.json, so the guard finds no evidence
    // and returns false (unknown -> resume as before), making this true
    // instead - the task would stay stuck resuming a dead conversation
    // forever.
    expect(capturedOptions?.resume).toBe(false);
    expect(capturedOptions?.prompt).toContain('Fix login flow');
  });

  describe('the message the downgraded resume carried (unsentPrompt)', () => {
    // `runSpawn` above carries no resumePrompt, so it cannot tell whether the
    // downgrade left a carried message out. These call the resume entry point
    // with one, the way a column move with a Send message row does.
    function resumableMainSessionRepo() {
      const sessionRepo = makeSessionRepo();
      sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
        id: RECORD_ID,
        agent_session_id: AGENT_SESSION_ID,
        session_type: 'claude_agent',
        status: 'suspended',
        cwd: projectPath,
      });
      return sessionRepo;
    }

    it('reports the message unsent when the downgrade spawns fresh with the template: the prompt is the task, not the message', async () => {
      await writeEmptyStatusFile(RECORD_ID);
      let capturedOptions: { resume?: boolean; prompt?: string } | undefined;
      mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
        capturedOptions = options;
        return `claude ${options.prompt ?? ''}`;
      });
      const { engine } = makeEngine({ sessionRepo: resumableMainSessionRepo(), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, '/code-review', undefined, 'claude',
      );

      // Not recap-only: a conversation that never started has nothing to recap,
      // so the downgrade is a plain fresh spawn and the message is still owed.
      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: '/code-review' });
      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toContain('Fix login flow');
      expect(capturedOptions?.prompt).not.toContain('/code-review');
    });

    // #1138: the caller lets a message that is not a slash command follow the
    // template, so the downgraded spawn's first turn has it.
    it('puts a message that may follow the template after it, and reports nothing unsent', async () => {
      await writeEmptyStatusFile(RECORD_ID);
      let capturedOptions: { resume?: boolean; prompt?: string } | undefined;
      mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
        capturedOptions = options;
        return `claude ${options.prompt ?? ''}`;
      });
      const { engine } = makeEngine({ sessionRepo: resumableMainSessionRepo(), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, 'Review the diff', undefined, 'claude', undefined, { carriedMessageJoinsTemplate: true },
      );

      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: null });
      expect(capturedOptions?.prompt).toContain('Fix login flow');
      expect(capturedOptions?.prompt?.endsWith('\n\nReview the diff')).toBe(true);
    });

    it('reports nothing unsent when the spawn has no template: the message is the fresh prompt', async () => {
      await writeEmptyStatusFile(RECORD_ID);
      let capturedOptions: { resume?: boolean; prompt?: string } | undefined;
      mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
        capturedOptions = options;
        return `claude ${options.prompt ?? ''}`;
      });
      const { engine } = makeEngine({ sessionRepo: resumableMainSessionRepo(), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, '/code-review', undefined, 'claude',
      );

      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: null });
      expect(capturedOptions?.prompt).toBe('/code-review');
    });
  });

  describe('a conversation the session row alone proves never ran (Sentry DESKTOP-2M)', () => {
    // A quit deleted the session folder, so the agent's own report is gone and
    // only the transcript path the row kept is left. The check answers
    // `never-started` with `promptOwed`. The Resume button then opens on the
    // prompt the lineage still owes, which is where the failed launch's heal
    // ended before the check could decide without the dead launch. A move does
    // not: it keeps the prompt its column resolves.
    const FIRST_LAUNCH_ID = 'never-ran-first-launch';
    const OWED_PROMPT = 'Fix the login redirect';
    type AdapterWithProof = { proveConversationGone?: (...args: unknown[]) => Promise<boolean> };
    let capturedOptions: { resume?: boolean; prompt?: string } | undefined;

    /** The paused resume and the fresh launch before it, neither with a turn. `firstLaunchPrompt` is what that launch carried. */
    function neverRanLineageRepo(firstLaunchPrompt: string | null) {
      const sessionRepo = makeSessionRepo();
      const paused = {
        id: RECORD_ID,
        agent_session_id: AGENT_SESSION_ID,
        session_type: 'claude_agent',
        status: 'suspended',
        cwd: projectPath,
        transcript_path: path.join(projectPath, 'history', `${AGENT_SESSION_ID}.jsonl`),
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cost_usd: 0,
        prompt: null,
      };
      const firstLaunch = { ...paused, id: FIRST_LAUNCH_ID, status: 'exited', prompt: firstLaunchPrompt };
      sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue(paused as never);
      sessionRepo.listForTaskNewestFirst.mockReturnValue([paused, firstLaunch] as never);
      return sessionRepo;
    }

    beforeEach(() => {
      capturedOptions = undefined;
      mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
        capturedOptions = options;
        return `claude ${options.prompt ?? ''}`;
      });
      // The adapter's proof that the conversation is on no disk it could be on.
      (mockAdapter as AdapterWithProof).proveConversationGone = vi.fn(async () => true);
    });

    afterEach(() => {
      delete (mockAdapter as AdapterWithProof).proveConversationGone;
    });

    it('opens on the prompt the lineage owes when the Resume button asks, with no template and nothing left to type', async () => {
      const owedPromptOpening = vi.fn((owedPrompt: string | null) => owedPrompt ?? undefined);
      const sessionRepo = neverRanLineageRepo(OWED_PROMPT);
      const { engine } = makeEngine({ sessionRepo, projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, undefined, undefined, 'claude', undefined, { owedPromptOpening },
      );

      // Red before the fix: the engine re-resolved the task template here.
      expect(owedPromptOpening).toHaveBeenCalledTimes(1);
      expect(owedPromptOpening).toHaveBeenCalledWith(OWED_PROMPT);
      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: null });
      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toBe(OWED_PROMPT);
      // The new record owes the same prompt, should this launch fail too.
      expect((sessionRepo.insertedRecords[0] as { prompt?: string | null }).prompt).toBe(OWED_PROMPT);
    });

    it('opens on what the caller composed and hands nothing back, when the Resume carried a message of its own', async () => {
      // The caller's opening already holds the carried message. Handed back as
      // unsent too, it would be typed a second time.
      const owedPromptOpening = vi.fn(() => '/plan');
      const { engine } = makeEngine({ sessionRepo: neverRanLineageRepo(OWED_PROMPT), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, '/plan', undefined, 'claude', undefined, { owedPromptOpening },
      );

      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: null });
      expect(capturedOptions?.prompt).toBe('/plan');
    });

    it('starts with no prompt, not the task template, when the lineage owes none', async () => {
      // A launch that carried nothing (a recovery move out of Done) is owed
      // nothing. The template would spend a turn that launch never asked for.
      const owedPromptOpening = vi.fn((owedPrompt: string | null) => owedPrompt ?? undefined);
      const { engine } = makeEngine({ sessionRepo: neverRanLineageRepo(null), projectPath });

      await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, undefined, undefined, 'claude', undefined, { owedPromptOpening },
      );

      expect(owedPromptOpening).toHaveBeenCalledWith(null);
      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toBeUndefined();
    });

    it('keeps the task template for a move, which asks for no owed prompt', async () => {
      const { engine } = makeEngine({ sessionRepo: neverRanLineageRepo(OWED_PROMPT), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, '/code-review', undefined, 'claude',
      );

      expect(outcome).toEqual({ startOver: 'never-started', recapOnly: false, unsentPrompt: '/code-review' });
      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toContain('Fix login flow');
      expect(capturedOptions?.prompt).not.toContain(OWED_PROMPT);
    });

    it('never asks when the agent\'s own report decided it: the session folder is still there', async () => {
      // Not the row-proof case, so not `promptOwed`: the agent booted and
      // reported, and this start keeps the template as it always has.
      await writeEmptyStatusFile(RECORD_ID);
      const owedPromptOpening = vi.fn((owedPrompt: string | null) => owedPrompt ?? undefined);
      const { engine } = makeEngine({ sessionRepo: neverRanLineageRepo(OWED_PROMPT), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, undefined, undefined, 'claude', undefined, { owedPromptOpening },
      );

      expect(outcome.startOver).toBe('never-started');
      expect(owedPromptOpening).not.toHaveBeenCalled();
      expect(capturedOptions?.prompt).toContain('Fix login flow');
    });

    it('never asks when the conversation resumes: the adapter could not prove it gone', async () => {
      (mockAdapter as AdapterWithProof).proveConversationGone = vi.fn(async () => false);
      const owedPromptOpening = vi.fn((owedPrompt: string | null) => owedPrompt ?? undefined);
      const { engine } = makeEngine({ sessionRepo: neverRanLineageRepo(OWED_PROMPT), projectPath });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, undefined, undefined, 'claude', undefined, { owedPromptOpening },
      );

      expect(outcome.startOver).toBeNull();
      expect(owedPromptOpening).not.toHaveBeenCalled();
      expect(capturedOptions?.resume).toBe(true);
    });
  });
});

describe('TransitionEngine - a resume prompt that does not ride the command line (unsentPrompt)', () => {
  // Codex, Copilot, Grok, OpenCode and Cursor once dropped the prompt from a
  // resume command while the engine reported it sent, so the caller skipped
  // its typed fallback and the column's message never arrived. The engine now
  // decides whether a resume prompt rides, keeps one that does not off the
  // command line, and names it in `unsentPrompt` for the caller to type.
  const RECORD_ID = 'resumable-record-1';
  const AGENT_SESSION_ID = 'agent-uuid-resumable';
  let projectPath: string;
  let capturedOptions: { resume?: boolean; prompt?: string } | undefined;

  function resumableRepo() {
    const sessionRepo = makeSessionRepo();
    // No status.json is written, so the never-started guard finds no evidence
    // and the record resumes as before.
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue({
      id: RECORD_ID,
      agent_session_id: AGENT_SESSION_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: projectPath,
    });
    return sessionRepo;
  }

  let sessionManager: ReturnType<typeof makeSessionManager>;

  async function resumeWith(resumePrompt: string | undefined, handoffPromptPrefix?: string) {
    sessionManager = makeSessionManager();
    const { engine } = makeEngine({ sessionManager, sessionRepo: resumableRepo(), projectPath });
    return engine.resumeSuspendedSession(
      makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
      null, true, resumePrompt, undefined, 'claude', handoffPromptPrefix,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedOptions = undefined;
    mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-te-resume-prompt-'));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
    mockAdapter.resumePromptDelivery = 'command-line';
    resolveShimLaunchMock.mockImplementation(async (input) => ({
      agentPath: input.agentPath,
      prompt: input.prompt,
      strategy: 'unchanged' as const,
    }));
  });

  it('carries the prompt on the command line when the adapter\'s resume takes one', async () => {
    const outcome = await resumeWith('/code-review');

    expect(capturedOptions?.resume).toBe(true);
    expect(capturedOptions?.prompt).toBe('/code-review');
    expect(outcome).toEqual({ startOver: null, recapOnly: false, unsentPrompt: null });
    // The prompt starts a real turn, so the session is not asserted idle.
    expect(sessionManager.markIdleAuthoritative).not.toHaveBeenCalled();
    // A resume's id names an earlier launch's conversation: an end before this
    // CLI runs must never mark it as never run (Sentry DESKTOP-2M).
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ resuming: true, mintedAgentSessionId: false }));
  });

  it('asserts idle on a resume whose prompt it kept off, so the typed delivery is not held back', async () => {
    mockAdapter.resumePromptDelivery = 'typed';

    await resumeWith('Review the diff');

    expect(sessionManager.markIdleAuthoritative).toHaveBeenCalledWith('pty-session-1');
  });

  it('reports the prompt unsent, and keeps it off the command line, when the adapter types it instead', async () => {
    mockAdapter.resumePromptDelivery = 'typed';

    const outcome = await resumeWith('Address the review findings, then push a fix.');

    // Red before the fix: the builder was handed the prompt and the outcome
    // said nothing was owed, so the message was lost on these CLIs.
    expect(capturedOptions?.resume).toBe(true);
    expect(capturedOptions?.prompt).toBeUndefined();
    expect(outcome.unsentPrompt).toBe('Address the review findings, then push a fix.');
  });

  it('names the handoff pointer unsent too, ahead of the carried message', async () => {
    mockAdapter.resumePromptDelivery = 'typed';

    const outcome = await resumeWith('Review the diff', 'The previous agent\'s history is at /mock/history.jsonl');

    expect(capturedOptions?.prompt).toBeUndefined();
    expect(outcome.unsentPrompt).toBe('The previous agent\'s history is at /mock/history.jsonl\n\nReview the diff');
  });

  it('keeps a multi-line prompt off a launch that would flatten it, so its lines arrive whole', async () => {
    resolveShimLaunchMock.mockImplementation(async (input) => ({
      agentPath: input.agentPath,
      prompt: input.prompt?.replace(/\n+/g, ' '),
      strategy: 'flattened-prompt' as const,
    }));

    const outcome = await resumeWith('Address the review findings.\n\n1. Lower the cap.\n\n2. Rethrow the last error.');

    expect(capturedOptions?.prompt).toBeUndefined();
    expect(outcome.unsentPrompt).toBe('Address the review findings.\n\n1. Lower the cap.\n\n2. Rethrow the last error.');
  });

  it('still carries a one-line prompt on a flattening launch, which loses nothing', async () => {
    resolveShimLaunchMock.mockImplementation(async (input) => ({
      agentPath: input.agentPath,
      prompt: input.prompt,
      strategy: 'flattened-prompt' as const,
    }));

    const outcome = await resumeWith('/code-review');

    expect(capturedOptions?.prompt).toBe('/code-review');
    expect(outcome.unsentPrompt).toBeNull();
  });

  it('keeps a prompt over the command-line cap off the command line', async () => {
    const longPrompt = 'x'.repeat(RESUME_PROMPT_COMMAND_LINE_CAP + 1);

    const outcome = await resumeWith(longPrompt);

    expect(capturedOptions?.prompt).toBeUndefined();
    expect(outcome.unsentPrompt).toBe(longPrompt);
  });

  it('reports nothing unsent for a resume with no prompt at all', async () => {
    mockAdapter.resumePromptDelivery = 'typed';

    const outcome = await resumeWith(undefined);

    expect(capturedOptions?.prompt).toBeUndefined();
    expect(outcome.unsentPrompt).toBeNull();
  });

  describe('a fresh spawn on an adapter whose CLI takes no starting prompt (freshPromptDelivery)', () => {
    // Kimi Code 2.x opens its interactive session with no prompt: a positional
    // argument fails, and `-p` runs one prompt and exits. A fresh spawn's prompt
    // is the opening, so it comes back as `typedOpening`, which the caller sends
    // first. `unsentPrompt` would not do: the board caller reads that as a
    // column message left unsent, and a task template in it was never typed.
    async function freshSpawnWith(prompt: string | undefined, skipPromptTemplate = true) {
      sessionManager = makeSessionManager();
      // No session record, so the spawn is fresh.
      const { engine } = makeEngine({ sessionManager, sessionRepo: makeSessionRepo(), projectPath });
      return engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, skipPromptTemplate, prompt, undefined, 'claude',
      );
    }

    afterEach(() => {
      mockAdapter.freshPromptDelivery = undefined;
    });

    it('carries the fresh prompt on the command line by default', async () => {
      const outcome = await freshSpawnWith('Fix the login flow');

      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toBe('Fix the login flow');
      expect(outcome.unsentPrompt).toBeNull();
      expect(outcome.typedOpening ?? null).toBeNull();
      expect(sessionManager.markIdleAuthoritative).not.toHaveBeenCalled();
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: 'command_line' }));
    });

    it('keeps the fresh prompt off, hands it back as the opening and opens idle when the adapter types it', async () => {
      mockAdapter.freshPromptDelivery = 'typed';

      const outcome = await freshSpawnWith('Fix the login flow');

      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toBeUndefined();
      expect(outcome.typedOpening).toBe('Fix the login flow');
      expect(outcome.unsentPrompt).toBeNull();
      expect(sessionManager.markIdleAuthoritative).toHaveBeenCalledWith('pty-session-1');
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: 'typed' }));
    });

    it('hands back the task template as the opening, and a message it left out as unsent', async () => {
      mockAdapter.freshPromptDelivery = 'typed';

      const outcome = await freshSpawnWith('/code-review', false);

      expect(capturedOptions?.prompt).toBeUndefined();
      expect(outcome.typedOpening).toContain('Fix login flow');
      expect(outcome.unsentPrompt).toBe('/code-review');
    });

    it('hands back nothing for a typed fresh spawn with no prompt', async () => {
      mockAdapter.freshPromptDelivery = 'typed';

      const outcome = await freshSpawnWith(undefined);

      expect(capturedOptions?.prompt).toBeUndefined();
      expect(outcome.unsentPrompt).toBeNull();
      expect(outcome.typedOpening ?? null).toBeNull();
      expect(sessionManager.markIdleAuthoritative).not.toHaveBeenCalled();
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: 'none' }));
    });

    it('still keeps a typed adapter\'s resume prompt on the resume path', async () => {
      mockAdapter.freshPromptDelivery = 'typed';
      mockAdapter.resumePromptDelivery = 'typed';

      const outcome = await resumeWith('Review the diff');

      expect(capturedOptions?.resume).toBe(true);
      expect(outcome.unsentPrompt).toBe('Review the diff');
      expect(outcome.typedOpening ?? null).toBeNull();
    });

    describe('a fresh prompt too long for its command line on Windows', () => {
      const TOO_LONG = 'x'.repeat(40_000);
      const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', hostPlatform);
        delete (mockAdapter as { firstPromptMayBeTyped?: unknown }).firstPromptMayBeTyped;
        mockAdapter.detect.mockResolvedValue({ found: true, path: '/usr/bin/claude', version: '1.0.0' });
      });

      const typesItsFirstPrompt = (): void => {
        (mockAdapter as { firstPromptMayBeTyped?: () => boolean }).firstPromptMayBeTyped = () => true;
      };

      it('is typed in by an agent whose input box can be told from a boot screen', async () => {
        typesItsFirstPrompt();

        const outcome = await freshSpawnWith(TOO_LONG);

        expect(capturedOptions?.prompt).toBeUndefined();
        expect(outcome.typedOpening).toBe(TOO_LONG);
        expect(sessionManager.markIdleAuthoritative).toHaveBeenCalledWith('pty-session-1');
      });

      it('rides the command line while it fits', async () => {
        typesItsFirstPrompt();

        const outcome = await freshSpawnWith('x'.repeat(20_000));

        expect(capturedOptions?.prompt).toHaveLength(20_000);
        expect(outcome.typedOpening ?? null).toBeNull();
      });

      // Left on the command, so the spawn refuses it: a paste's Enter could
      // answer this agent's boot screen.
      it('stays on the command for any other agent', async () => {
        const outcome = await freshSpawnWith(TOO_LONG);

        expect(capturedOptions?.prompt).toBe(TOO_LONG);
        expect(outcome.typedOpening ?? null).toBeNull();
      });

      // A slash command runs only as keystrokes, far too slow at this length.
      it('stays on the command for a slash command', async () => {
        typesItsFirstPrompt();
        const slashCommand = `/upgrade-deps ${TOO_LONG}`;

        const outcome = await freshSpawnWith(slashCommand);

        expect(capturedOptions?.prompt).toBe(slashCommand);
        expect(outcome.typedOpening ?? null).toBeNull();
      });

      // Print mode has no input box to type into, so a long prompt stays on the
      // command for the spawn to refuse, even for an agent that could type it.
      it('stays on the command in print mode, with nothing handed back to type', async () => {
        typesItsFirstPrompt();
        const printTask = makeTask({ worktree_path: null, description: TOO_LONG });
        const action = makeAction({ config_json: JSON.stringify({ promptTemplate: '{{task_xml}}', nonInteractive: true }) });
        sessionManager = makeSessionManager();
        const { runSpawn } = makeEngine({ sessionManager, sessionRepo: makeSessionRepo(), projectPath, action });

        const outcome = await runSpawn(printTask);

        expect(String(capturedOptions?.prompt).length).toBeGreaterThan(TOO_LONG.length);
        expect(capturedOptions?.prompt).toContain(TOO_LONG);
        expect(outcome.typedOpening ?? null).toBeNull();
        expect(sessionManager.markIdleAuthoritative).not.toHaveBeenCalled();
      });

      // A `.cmd` shim crosses at 8,191 characters, not 32,766, so a prompt that
      // rides a native program is typed in through a shim.
      it('is typed in at 9,000 characters through a `.cmd` shim, which a native program would carry whole', async () => {
        typesItsFirstPrompt();
        const NINE_THOUSAND = 'x'.repeat(9_000);

        mockAdapter.detect.mockResolvedValue({ found: true, path: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', version: '1.0.0' });
        const throughShim = await freshSpawnWith(NINE_THOUSAND);
        expect(capturedOptions?.prompt).toBeUndefined();
        expect(throughShim.typedOpening).toBe(NINE_THOUSAND);

        mockAdapter.detect.mockResolvedValue({ found: true, path: 'C:\\Users\\dev\\AppData\\Local\\Programs\\claude.exe', version: '1.0.0' });
        const throughNative = await freshSpawnWith(NINE_THOUSAND);
        expect(capturedOptions?.prompt).toBe(NINE_THOUSAND);
        expect(throughNative.typedOpening ?? null).toBeNull();
      });
    });
  });

  /**
   * Sentry DESKTOP-3Y on 0.74.0 (#992). Whether a prompt rides was decided on the
   * prompt alone, in characters, and whether the launch is refused on the whole
   * line, in bytes. A prompt between the two was refused at a `.cmd` shim the
   * reader could not get past, where it could have been typed in.
   */
  describe.each(SHIM_SHELLS)('a prompt whose whole line is past the budget of a .cmd shim, under %s', (shell) => {
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    let shimPath: string;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
      mockAdapter.buildCommand.mockImplementation((options: { agentPath?: string; resume?: boolean; prompt?: string; shell?: string }) => {
        capturedOptions = { ...options };
        return shimCommandOf({ agentPath: options.agentPath ?? '', prompt: options.prompt, shell: options.shell });
      });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', hostPlatform);
      delete (mockAdapter as { firstPromptMayBeTyped?: unknown }).firstPromptMayBeTyped;
      mockAdapter.detect.mockResolvedValue({ found: true, path: '/usr/bin/claude', version: '1.0.0' });
    });

    function useShim(kind: 'unreadable' | 'readable'): void {
      shimPath = writeBatchShim(projectPath, kind);
      mockAdapter.detect.mockResolvedValue({ found: true, path: shimPath, version: '1.0.0' });
    }

    /** Claude's answer: its fullscreen renderer may be typed into, its classic one may not. */
    function useRenderer(renderer: 'fullscreen' | 'classic'): void {
      (mockAdapter as { firstPromptMayBeTyped?: () => boolean }).firstPromptMayBeTyped = () => renderer === 'fullscreen';
    }

    async function spawnWith(prompt: string, options: { resuming?: boolean; followsTemplate?: boolean } = {}) {
      sessionManager = makeSessionManager();
      sessionManager.getShell.mockResolvedValue(shell);
      const sessionRepo = options.resuming ? resumableRepo() : makeSessionRepo();
      const { engine } = makeEngine({ sessionManager, sessionRepo, projectPath });
      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, options.followsTemplate !== true, prompt, undefined, 'claude', undefined,
        options.followsTemplate ? { carriedMessageJoinsTemplate: true } : undefined,
      );
      const spawnInput = sessionManager.spawn.mock.calls.at(-1)![0] as {
        command: string; openingPrompt: string; rebuildCommand: (settings: { model: string | null; effort: string | null }) => string;
      };
      return { outcome, spawnInput, insertedPrompt: (sessionRepo.insertedRecords.at(-1) as { prompt?: string | null } | undefined)?.prompt };
    }

    it('gives up on the fixture for its conditional variable, not because it cannot be read', () => {
      useShim('unreadable');
      expect(batchShimGiveUpDetailOf(shimPath)).toMatchObject({ gaveUp: 'target_ps1', ps1: 'own_variable', variable: 'conditional' });
      useShim('readable');
      expect(batchShimGiveUpDetailOf(shimPath)).toBeNull();
    });

    it.each([
      ['an ASCII prompt between the two checks', GAP_PROMPT],
      ['a multi-byte prompt well under the character check', MULTI_BYTE_PROMPT],
      // Under cmd itself the `%` is escaped on the typed line, so that prompt rides.
      ...(shell === SHIM_SHELL ? [['a short prompt holding a percent, which cmd would expand', 'Raise coverage to 50% first']] : []),
    ])('types in %s, on the fullscreen renderer', async (_label, prompt) => {
      useShim('unreadable');
      useRenderer('fullscreen');

      const { outcome, spawnInput, insertedPrompt } = await spawnWith(prompt);

      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(spawnInput.command).toBe(shimCommandOf({ agentPath: shimPath, shell }));
      expect(spawnInput.openingPrompt).toBe('typed');
      expect(outcome.typedOpening).toBe(prompt);
      expect(outcome.unsentPrompt).toBeNull();
      expect(insertedPrompt).toBe(prompt);
      expect(sessionManager.markIdleAuthoritative).toHaveBeenCalledWith('pty-session-1');
      // A queued session's settings change rebuilds the command, which must not put it back.
      expect(spawnInput.rebuildCommand({ model: 'haiku', effort: null })).toBe(spawnInput.command);
    });

    it('starts a multi-byte prompt through the shim on the classic renderer, whose line is short in characters', async () => {
      useShim('unreadable');
      useRenderer('classic');

      const { outcome, spawnInput } = await spawnWith(MULTI_BYTE_PROMPT);

      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(capturedOptions?.prompt).toBe(MULTI_BYTE_PROMPT);
      expect(spawnInput.openingPrompt).toBe('command_line');
      expect(outcome.typedOpening ?? null).toBeNull();
    });

    // The classic renderer's box cannot be told from a boot screen, and this shim's
    // text cannot show how much of cmd's limit the `.ps1` behind it uses up.
    it('still refuses an ASCII prompt between the two checks on the classic renderer', async () => {
      useShim('unreadable');
      useRenderer('classic');

      const { spawnInput } = await spawnWith(GAP_PROMPT);

      expect(capturedOptions?.prompt).toBe(GAP_PROMPT);
      expect(shimRefusalOf(spawnInput.command, shell)?.reason).toBe('prompt-too-long');
    });

    it.each([
      ['a prompt under the budget', 'unreadable', `Fix the login flow. ${'a'.repeat(3_000)}`],
      ['a long prompt behind a shim that can be read past', 'readable', GAP_PROMPT],
      ['a multi-byte prompt behind a shim that can be read past', 'readable', MULTI_BYTE_PROMPT],
    ] as const)('leaves %s on the line', async (_label, kind, prompt) => {
      useShim(kind);
      useRenderer('fullscreen');

      const { outcome, spawnInput } = await spawnWith(prompt);

      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(capturedOptions?.prompt).toBe(prompt);
      expect(mockAdapter.buildCommand).toHaveBeenCalledTimes(1);
      expect(spawnInput.openingPrompt).toBe('command_line');
      expect(outcome.typedOpening ?? null).toBeNull();
    });

    // A resume's prompt is typed on either renderer.
    it('hands back a resume prompt to type, on the classic renderer too', async () => {
      useShim('unreadable');
      useRenderer('classic');

      const { outcome, spawnInput } = await spawnWith(GAP_PROMPT, { resuming: true });

      expect(capturedOptions?.resume).toBe(true);
      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(outcome.unsentPrompt).toBe(GAP_PROMPT);
      expect(outcome.typedOpening ?? null).toBeNull();
    });

    // Print mode has no input box to type into, so the line is left for the spawn to judge.
    it('keeps a fresh print-mode prompt on the line', async () => {
      useShim('unreadable');
      useRenderer('fullscreen');
      const action = makeAction({ config_json: JSON.stringify({ promptTemplate: GAP_PROMPT, nonInteractive: true }) });
      sessionManager = makeSessionManager();
      sessionManager.getShell.mockResolvedValue(shell);
      const { runSpawn } = makeEngine({ sessionManager, sessionRepo: makeSessionRepo(), projectPath, action });

      const outcome = await runSpawn(makeTask({ worktree_path: null }));

      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toBe(GAP_PROMPT);
      expect(outcome.typedOpening ?? null).toBeNull();
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: 'command_line' }));
      expect(sessionManager.markIdleAuthoritative).not.toHaveBeenCalled();
    });

    // The follow-up comes off only a line the spawn would refuse.
    it('keeps a joined follow-up on a line that runs, on the classic renderer', async () => {
      useShim('unreadable');
      useRenderer('classic');

      const { outcome, spawnInput } = await spawnWith(MULTI_BYTE_PROMPT, { followsTemplate: true });

      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(capturedOptions?.prompt).toContain('Fix login flow');
      expect(capturedOptions?.prompt?.endsWith(`\n\n${MULTI_BYTE_PROMPT}`)).toBe(true);
      expect(spawnInput.command).toContain(MULTI_BYTE_PROMPT);
      expect(outcome.unsentPrompt).toBeNull();
      expect(mockAdapter.buildCommand).toHaveBeenCalledTimes(1);
    });

    // Only keystrokes run a slash command, too slowly for one this long, so it is
    // never typed in. Its line is judged as the classic renderer's is.
    it.each([
      ['refuses a long ASCII slash command', `/plan ${GAP_PROMPT}`, 'prompt-too-long'],
      ['starts a multi-byte slash command, whose line is short in characters', `/plan ${MULTI_BYTE_PROMPT}`, undefined],
    ])('%s on the fullscreen renderer', async (_label, slashCommand, refusedFor) => {
      useShim('unreadable');
      useRenderer('fullscreen');

      const { outcome, spawnInput } = await spawnWith(slashCommand);

      expect(capturedOptions?.prompt).toBe(slashCommand);
      expect(shimRefusalOf(spawnInput.command, shell)?.reason).toBe(refusedFor);
      expect(outcome.typedOpening ?? null).toBeNull();
    });

    it('starts on the template alone when only the message after it is too long, on the classic renderer', async () => {
      useShim('unreadable');
      useRenderer('classic');
      const message = `Design phase. ${'a'.repeat(5_500)}`;

      const { outcome, spawnInput, insertedPrompt } = await spawnWith(message, { followsTemplate: true });

      expect(shimRefusalOf(spawnInput.command, shell)).toBeNull();
      expect(capturedOptions?.prompt).toContain('Fix login flow');
      expect(capturedOptions?.prompt).not.toContain(message);
      expect(outcome.unsentPrompt).toBe(message);
      expect(insertedPrompt).toContain('Fix login flow');
      expect(insertedPrompt).not.toContain(message);
    });

    it('types the template and the message after it as one opening, on the fullscreen renderer', async () => {
      useShim('unreadable');
      useRenderer('fullscreen');
      const message = `Design phase. ${'a'.repeat(5_500)}`;

      const { outcome } = await spawnWith(message, { followsTemplate: true });

      expect(outcome.typedOpening).toContain('Fix login flow');
      expect(outcome.typedOpening?.endsWith(`\n\n${message}`)).toBe(true);
      expect(outcome.unsentPrompt).toBeNull();
    });
  });

  /**
   * #1138: a column message the caller lets follow the template
   * (`carriedMessageJoinsTemplate`) goes in a fresh spawn's opening, after the
   * task template. Sent after the spawn, a Design column's contract waited out
   * the agent's whole 26-minute first turn.
   */
  describe('a carried message that follows the task template', () => {
    const MESSAGE = 'Design phase. Draw the canvas and end each turn with the sign-off line.';
    let sessionRepo: ReturnType<typeof makeSessionRepo>;

    async function freshSpawnFollowedBy(message: string, joins: boolean) {
      sessionManager = makeSessionManager();
      sessionRepo = makeSessionRepo();
      const { engine } = makeEngine({ sessionManager, sessionRepo, projectPath });
      return engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, message, undefined, 'claude', undefined,
        joins ? { carriedMessageJoinsTemplate: true } : undefined,
      );
    }

    function insertedPrompt(): unknown {
      return (sessionRepo.insertedRecords.at(-1) as { prompt?: unknown } | undefined)?.prompt;
    }

    it('puts the message after the task template on the command line, and reports nothing unsent', async () => {
      const outcome = await freshSpawnFollowedBy(MESSAGE, true);

      expect(capturedOptions?.resume).toBe(false);
      expect(capturedOptions?.prompt).toContain('<title>Fix login flow</title>');
      expect(capturedOptions?.prompt?.endsWith(`</task>\n\n${MESSAGE}`)).toBe(true);
      expect(outcome).toEqual({ startOver: null, recapOnly: false, unsentPrompt: null });
      // The record holds the whole opening, which the typed-message ledger records as Kangentic's.
      expect(insertedPrompt()).toBe(capturedOptions?.prompt);
    });

    it('leaves it out, and hands it back unsent, when the caller did not let it follow', async () => {
      const outcome = await freshSpawnFollowedBy(MESSAGE, false);

      expect(capturedOptions?.prompt).not.toContain(MESSAGE);
      expect(outcome.unsentPrompt).toBe(MESSAGE);
    });

    describe('an opening the message would push past its command line on Windows', () => {
      const LONG_MESSAGE = 'y'.repeat(40_000);
      const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', hostPlatform);
        delete (mockAdapter as { firstPromptMayBeTyped?: unknown }).firstPromptMayBeTyped;
      });

      // Left on the line, the spawn would refuse a launch that starts without it.
      it('starts on the template alone and hands the message back for an agent that cannot type it', async () => {
        const outcome = await freshSpawnFollowedBy(LONG_MESSAGE, true);

        expect(capturedOptions?.prompt).toContain('Fix login flow');
        expect(capturedOptions?.prompt).not.toContain(LONG_MESSAGE);
        expect(outcome.unsentPrompt).toBe(LONG_MESSAGE);
        expect(outcome.typedOpening ?? null).toBeNull();
        expect(insertedPrompt()).not.toContain(LONG_MESSAGE);
      });

      it('types the whole opening into an agent whose input box can be told from a boot screen', async () => {
        (mockAdapter as { firstPromptMayBeTyped?: () => boolean }).firstPromptMayBeTyped = () => true;

        const outcome = await freshSpawnFollowedBy(LONG_MESSAGE, true);

        expect(capturedOptions?.prompt).toBeUndefined();
        expect(outcome.typedOpening).toContain('Fix login flow');
        expect(outcome.typedOpening?.endsWith(`\n\n${LONG_MESSAGE}`)).toBe(true);
        expect(outcome.unsentPrompt).toBeNull();
      });
    });
  });
});

describe('TransitionEngine - a resume whose conversation the agent deleted starts fresh from a recap (executeSpawnAgent chokepoint)', () => {
  // Claude Code deletes transcripts older than `cleanupPeriodDays`. A resume of
  // one printed "No conversation found" and left a bare shell. Now the check
  // proves the file gone before the spawn, and the same spawn starts fresh.
  // Uses a REAL mkdtemp root: the check reads a real status.json, and Claude's
  // proof stats and lists a real projects folder (this file mocks only
  // fs.mkdirSync, so fs.promises reaches the disk).
  const RECORD_ID = 'expired-record-1';
  const AGENT_SESSION_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
  const LAST_ACTIVE_AT = '2026-08-16T14:00:00.000Z';

  let projectPath: string;
  let projectsRoot: string;
  let capturedOptions: { resume?: boolean; sessionId?: string; prompt?: string } | undefined;

  async function writeStatusWithTurns(): Promise<void> {
    const sessionDir = path.join(projectPath, '.kangentic', 'sessions', RECORD_ID);
    await fs.promises.mkdir(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify({
      session_id: AGENT_SESSION_ID,
      transcript_path: path.join(projectsRoot, '-gone-project', `${AGENT_SESSION_ID}.jsonl`),
      model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
      cost: { total_cost_usd: 1.25, total_duration_ms: 90000, total_api_duration_ms: 60000 },
      context_window: {
        total_input_tokens: 52000,
        total_output_tokens: 3100,
        context_window_size: 200000,
        current_usage: { input_tokens: 52000, output_tokens: 3100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        used_percentage: 27,
      },
    }));
  }

  function resumableRepo(isolatedSwimlaneId: string | null = null) {
    const sessionRepo = makeSessionRepo();
    const record = {
      id: RECORD_ID,
      agent_session_id: AGENT_SESSION_ID,
      session_type: 'claude_agent',
      status: 'suspended',
      cwd: projectPath,
      isolated_swimlane_id: isolatedSwimlaneId,
      started_at: '2026-08-16T13:00:00.000Z',
      suspended_at: LAST_ACTIVE_AT,
      exited_at: null,
    };
    sessionRepo.getLatestForTaskByTypeAndIsolation.mockReturnValue(record as never);
    sessionRepo.listForTaskNewestFirst.mockReturnValue([record] as never);
    return sessionRepo;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    capturedOptions = undefined;
    mockAdapter.buildCommand.mockImplementation((options: { resume?: boolean; sessionId?: string; prompt?: string }) => {
      capturedOptions = options;
      return `claude ${options.prompt ?? ''}`;
    });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-te-expired-'));
    projectsRoot = path.join(projectPath, 'claude-projects');
    await fs.promises.mkdir(projectsRoot, { recursive: true });
    mockAdapter.runtime = { statusFile: { parseStatus: ClaudeStatusParser.parseStatus } };
    mockAdapter.proveConversationGone = proveClaudeConversationGone;
    await writeStatusWithTurns();
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
    mockAdapter.runtime = undefined;
    mockAdapter.proveConversationGone = undefined;
  });

  it('main session: the recap is the whole prompt, the carried message is dropped, and the notice fires once the session exists', async () => {
    const sessionRepo = resumableRepo();
    const notices: ConversationExpiredNotice[] = [];
    const { engine, sessionManager } = makeEngine({
      sessionRepo, projectPath, services: { onConversationExpired: (notice) => notices.push(notice) },
    });
    const task = makeTask({ worktree_path: null });

    const outcome = await engine.resumeSuspendedSession(
      task as Parameters<typeof engine.resumeSuspendedSession>[0], null, false, '/code-review', undefined, 'claude',
    );

    // recapOnly: the recap IS the prompt and the message is withheld on purpose,
    // so it is not "unsent" in the sense `unsentPrompt` reports.
    expect(outcome).toEqual({ startOver: 'expired', recapOnly: true, unsentPrompt: null });
    expect(capturedOptions?.resume).toBe(false);
    expect(capturedOptions?.sessionId).not.toBe(AGENT_SESSION_ID);
    expect(capturedOptions?.prompt).toContain('no longer has it');
    expect(capturedOptions?.prompt).toContain('Fix login flow');
    expect(capturedOptions?.prompt).toContain('then wait');
    expect(capturedOptions?.prompt).not.toContain('/code-review');
    expect(sessionManager.spawnedSessions).toHaveLength(1);
    // The old record is retired and kept, never deleted.
    expect(sessionRepo.compareAndUpdateStatus).toHaveBeenCalledWith(
      RECORD_ID, ['suspended', 'orphaned'], 'exited', expect.objectContaining({ exited_at: expect.any(String) }),
    );
    const inserted = sessionRepo.insertedRecords[0] as { prompt?: string | null };
    expect(inserted.prompt).toContain('no longer has it');
    expect(notices).toEqual([{
      projectId: 'proj-1',
      taskId: 'task-abc-1',
      taskTitle: 'Fix login flow',
      lastActiveAt: LAST_ACTIVE_AT,
    }]);
  });

  it('main session with no task template: the carried command still never becomes the prompt', async () => {
    // A fresh intent with no template falls back to `resumePrompt` as its
    // prompt (spawn-intent.ts). The recap replaces it outright.
    const { engine } = makeEngine({ sessionRepo: resumableRepo(), projectPath });
    const task = makeTask({ worktree_path: null });

    await engine.resumeSuspendedSession(
      task as Parameters<typeof engine.resumeSuspendedSession>[0], null, true, '/code-review', undefined, 'claude',
    );

    expect(capturedOptions?.prompt).toContain('no longer has it');
    expect(capturedOptions?.prompt).not.toContain('/code-review');
  });

  it('isolated track: a normal fresh pass, with the recap as context and the column message kept', async () => {
    const notices: ConversationExpiredNotice[] = [];
    const { engine } = makeEngine({
      sessionRepo: resumableRepo('lane-review'), projectPath, services: { onConversationExpired: (notice) => notices.push(notice) },
    });
    const task = makeTask({ worktree_path: null });

    const outcome = await engine.resumeSuspendedSession(
      task as Parameters<typeof engine.resumeSuspendedSession>[0], null, true, '/code-review', undefined, 'claude',
      undefined, { isolatedSwimlaneId: 'lane-review' },
    );

    // skipPromptTemplate is true, so the message IS the fresh prompt (it is the
    // last thing in it): nothing was left out for the caller to deliver.
    expect(outcome).toEqual({ startOver: 'expired', recapOnly: false, unsentPrompt: null });
    expect(capturedOptions?.resume).toBe(false);
    expect(capturedOptions?.prompt).toContain('for context');
    expect(capturedOptions?.prompt).not.toContain('then wait');
    expect(capturedOptions?.prompt?.endsWith('/code-review')).toBe(true);
    expect(notices).toHaveLength(1);
  });

  it('sends no notice when the spawn itself fails', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValueOnce(new Error('pty host down'));
    const notices: ConversationExpiredNotice[] = [];
    const { engine } = makeEngine({
      sessionManager, sessionRepo: resumableRepo(), projectPath, services: { onConversationExpired: (notice) => notices.push(notice) },
    });
    const task = makeTask({ worktree_path: null });

    await expect(engine.resumeSuspendedSession(
      task as Parameters<typeof engine.resumeSuspendedSession>[0], null, false, undefined, undefined, 'claude',
    )).rejects.toThrow('pty host down');
    expect(notices).toEqual([]);
  });

  it('resumes as before when another project folder still holds the file', async () => {
    const elsewhere = path.join(projectsRoot, '-renamed-project', `${AGENT_SESSION_ID}.jsonl`);
    await fs.promises.mkdir(path.dirname(elsewhere), { recursive: true });
    fs.writeFileSync(elsewhere, '{"type":"user"}\n');
    const notices: ConversationExpiredNotice[] = [];
    const { engine } = makeEngine({
      sessionRepo: resumableRepo(), projectPath, services: { onConversationExpired: (notice) => notices.push(notice) },
    });
    const task = makeTask({ worktree_path: null });

    const outcome = await engine.resumeSuspendedSession(
      task as Parameters<typeof engine.resumeSuspendedSession>[0], null, false, '/code-review', undefined, 'claude',
    );

    // A resume that went ahead carries the message as its own prompt.
    expect(outcome).toEqual({ startOver: null, recapOnly: false, unsentPrompt: null });
    expect(capturedOptions?.resume).toBe(true);
    expect(capturedOptions?.sessionId).toBe(AGENT_SESSION_ID);
    expect(capturedOptions?.prompt).toBe('/code-review');
    expect(notices).toEqual([]);
  });
});

describe('TransitionEngine - where an isolated pass began (executeSpawnAgent chokepoint)', () => {
  // Task #952. An isolated column's pass records the HEAD of the checkout it
  // starts in (`SessionRecord.start_head_sha`), read through the injected
  // `readStartHead` BEFORE the spawn because the agent may commit within its
  // first seconds. A main session records none, and a read that fails never
  // fails the spawn.
  //
  // Red-green: calling readStartHead for a main session fails the first
  // main-session test; dropping its try/catch fails the throw test.
  const START_HEAD = '0123456789abcdef0123456789abcdef01234567';

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  type SpawnedArguments = { cwd: string };

  describe('start_head_sha', () => {
    it('reads the HEAD of the checkout an isolated pass starts in, before the spawn, and records it', async () => {
      const readStartHead = vi.fn(async (_cwd: string) => START_HEAD);
      const { engine, sessionManager, sessionRepo } = makeEngine({ services: { readStartHead } });

      await engine.resumeSuspendedSession(
        makeTask() as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, '/code-review', undefined, 'claude', undefined, { isolatedSwimlaneId: 'lane-review' },
      );

      const spawned = sessionManager.spawn.mock.calls[0][0] as unknown as SpawnedArguments;
      expect(readStartHead).toHaveBeenCalledTimes(1);
      expect(readStartHead).toHaveBeenCalledWith(spawned.cwd);
      // Before the spawn: the agent may commit within its first seconds.
      expect(readStartHead.mock.invocationCallOrder[0]).toBeLessThan(sessionManager.spawn.mock.invocationCallOrder[0]);
      expect(sessionRepo.insert).toHaveBeenCalledWith(expect.objectContaining({
        isolated_swimlane_id: 'lane-review',
        start_head_sha: START_HEAD,
      }));
    });

    it('reads nothing for the main session, and records no start HEAD', async () => {
      const readStartHead = vi.fn(async (_cwd: string) => START_HEAD);
      const { engine, sessionRepo } = makeEngine({ services: { readStartHead } });

      await engine.resumeSuspendedSession(
        makeTask() as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, '/code-review', undefined, 'claude',
      );

      expect(readStartHead).not.toHaveBeenCalled();
      expect(sessionRepo.insert).toHaveBeenCalledWith(expect.objectContaining({
        isolated_swimlane_id: null,
        start_head_sha: null,
      }));
    });

    it('records no start HEAD, and still spawns, when the read throws', async () => {
      const readStartHead = vi.fn(async (_cwd: string): Promise<string | null> => { throw new Error('not a git checkout'); });
      const { engine, sessionManager, sessionRepo } = makeEngine({ services: { readStartHead } });

      await engine.resumeSuspendedSession(
        makeTask() as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, '/code-review', undefined, 'claude', undefined, { isolatedSwimlaneId: 'lane-review' },
      );

      expect(readStartHead).toHaveBeenCalledTimes(1);
      expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
      expect(sessionRepo.insert).toHaveBeenCalledWith(expect.objectContaining({
        isolated_swimlane_id: 'lane-review',
        start_head_sha: null,
      }));
    });

    it('records no start HEAD when the checkout has none to report', async () => {
      const readStartHead = vi.fn(async (_cwd: string): Promise<string | null> => null);
      const { engine, sessionRepo } = makeEngine({ services: { readStartHead } });

      await engine.resumeSuspendedSession(
        makeTask() as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, '/code-review', undefined, 'claude', undefined, { isolatedSwimlaneId: 'lane-review' },
      );

      expect(sessionRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ start_head_sha: null }));
    });
  });
});

describe('TransitionEngine - the agent an in-place restart runs (#821)', () => {
  // A Resume and a settings restart pass no agent of their own, only the
  // overrides `resolveSpawnOverrides` built for the column's agent. The engine
  // fell back to the project default (Claude) and launched it with a Codex
  // column's model: `claude --model gpt-5.6-sol`.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs the agent the overrides were resolved for, not the project default', async () => {
    const { engine } = makeEngine({});

    await engine.resumeSuspendedSession(
      makeTask() as never, undefined, true, undefined, undefined, undefined, undefined,
      { agent: 'codex', model: 'gpt-5.6-sol', effort: 'light', isolatedSwimlaneId: 'lane-review' },
    );

    expect(agentRegistry.getOrThrow).toHaveBeenCalledWith('codex');
    expect(agentRegistry.getOrThrow).not.toHaveBeenCalledWith('claude');
  });

  it('keeps an explicit agentOverride ahead of the overrides', async () => {
    const { engine } = makeEngine({});

    await engine.resumeSuspendedSession(
      makeTask() as never, undefined, true, undefined, undefined, 'gemini', undefined,
      { agent: 'codex' },
    );

    expect(agentRegistry.getOrThrow).toHaveBeenCalledWith('gemini');
  });

  it('falls back to the project default when neither names an agent', async () => {
    const { engine } = makeEngine({});

    await engine.resumeSuspendedSession(makeTask() as never, undefined, true);

    expect(agentRegistry.getOrThrow).toHaveBeenCalledWith('claude');
  });
});

describe('TransitionEngine - executeSpawnAgent throws a typed error when the agent CLI is missing (DESKTOP-5)', () => {
  // Coverage hole (audit): executeSpawnAgent's detect-failure branch changed
  // from a plain `Error` to `AgentCliNotFoundError` so reportHandledError
  // (which keys its Sentry exclusion off `instanceof UserConfigurationError`)
  // stops treating a missing CLI as a reportable defect. Nothing in this file
  // exercised the detect-failure branch at all (mockAdapter.detect is
  // `found: true` everywhere else), and spawn-agent-lock-overrides.test.ts
  // covers only the ipc/helpers/agent-spawn.ts catch site with the ENGINE
  // mocked out - never this real throw. The type is what matters, not the
  // wording (see the sibling transient-session pin), so this asserts
  // `instanceof AgentCliNotFoundError`, not just a matching message.
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.detect.mockImplementation(async () => ({ found: false, path: null, version: null }));
  });

  afterEach(() => {
    // mockAdapter is shared module state; every other describe in this file
    // assumes `found: true`. Restore it so this block cannot leak forward.
    mockAdapter.detect.mockImplementation(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
  });

  it('executeAction (spawn_agent): rejects with AgentCliNotFoundError and never spawns', async () => {
    const task = makeTask();
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager });

    await expect(
      runSpawn(task),
    ).rejects.toThrow(AgentCliNotFoundError);

    // Detection gates the spawn rather than running alongside it.
    expect(sessionManager.spawnedSessions).toHaveLength(0);
  });

  it('rejects with the abort, not "CLI not found", when the start is aborted while detection finds nothing', async () => {
    const controller = new AbortController();
    mockAdapter.detect.mockImplementation(async () => {
      controller.abort();
      return { found: false, path: null, version: null };
    });
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager });

    const failure = await runSpawn(makeTask(), undefined, controller.signal).then(() => null, (error: unknown) => error);

    expect(failure).toMatchObject({ name: 'AbortError' });
    expect(failure).not.toBeInstanceOf(AgentCliNotFoundError);
    expect(mockAdapter.ensureTrust).not.toHaveBeenCalled();
    expect(sessionManager.spawnedSessions).toHaveLength(0);
  });

  it('writes no trust entry when the start is aborted while detection runs and still finds the CLI', async () => {
    const controller = new AbortController();
    mockAdapter.detect.mockImplementation(async () => {
      controller.abort();
      return { found: true, path: '/usr/bin/claude', version: '1.0.0' };
    });
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager });

    const failure = await runSpawn(makeTask(), undefined, controller.signal).then(() => null, (error: unknown) => error);

    expect(failure).toMatchObject({ name: 'AbortError' });
    expect(mockAdapter.ensureTrust).not.toHaveBeenCalled();
    expect(sessionManager.spawnedSessions).toHaveLength(0);
  });

  it('carries the shared, non-doubled "CLI not found" message', async () => {
    const task = makeTask();
    const { runSpawn } = makeEngine({});

    await expect(
      runSpawn(task),
    ).rejects.toThrow(agentCliNotFoundMessage(mockAdapter.displayName));
  });
});

describe('TransitionEngine - Windows .cmd shim launch resolution wiring (executeSpawnAgent chokepoint)', () => {
  // resolveShimLaunch (src/main/agent/shared/shim-launch.ts) must run at this
  // chokepoint after ensureTrust, receive the detected path, the PTY shell,
  // and the interpolated prompt, and its result (BOTH fields) must be what
  // buildCommand sees. A chokepoint that took only agentPath from it and kept
  // the intent's prompt would still truncate through a .cmd on the flatten
  // fallback (#353). The session row, on the other hand, keeps the ORIGINAL
  // prompt: flattening is a delivery detail, not what the user wrote.
  const CMD_HEAD = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.CMD';
  const PS1_SIBLING = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.ps1';
  const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.detect.mockImplementation(async () => ({ found: true, path: CMD_HEAD, version: '1.0.0' }));
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => {
      return `claude ${options.prompt ?? ''}`;
    });
  });

  afterEach(() => {
    // mockAdapter is shared module state; restore the path every other
    // describe in this file assumes.
    mockAdapter.detect.mockImplementation(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
  });

  it('hands the detected path, the session shell, and the interpolated prompt to resolveShimLaunch, after ensureTrust and before buildCommand', async () => {
    const task = makeTask();
    const sessionManager = makeSessionManager();
    sessionManager.getShell.mockResolvedValue(PWSH);
    const { runSpawn } = makeEngine({ sessionManager });

    await runSpawn(task);

    expect(resolveShimLaunchMock).toHaveBeenCalledTimes(1);
    expect(resolveShimLaunchMock).toHaveBeenCalledWith({
      agentPath: CMD_HEAD,
      shell: PWSH,
      prompt: expect.stringContaining('<task>'),
    });
    const ensureTrustOrder = mockAdapter.ensureTrust.mock.invocationCallOrder[0];
    const resolveOrder = resolveShimLaunchMock.mock.invocationCallOrder[0];
    const buildOrder = mockAdapter.buildCommand.mock.invocationCallOrder[0];
    expect(ensureTrustOrder).toBeLessThan(resolveOrder);
    expect(resolveOrder).toBeLessThan(buildOrder);
  });

  it('builds the command from the resolved head AND the resolved prompt, while the session row keeps the original prompt', async () => {
    resolveShimLaunchMock.mockResolvedValueOnce({
      agentPath: PS1_SIBLING,
      prompt: 'RESOLVED-PROMPT',
      strategy: 'flattened-prompt',
    });
    const task = makeTask();
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    await runSpawn(task);

    // Red: a chokepoint keeping `agentPath: detection.path` or `prompt` (the
    // intent's) instead of the helper's fields fails one of these.
    expect(mockAdapter.buildCommand).toHaveBeenCalledWith(
      expect.objectContaining({ agentPath: PS1_SIBLING, prompt: 'RESOLVED-PROMPT' }),
    );
    expect(sessionRepo.insertedRecords).toHaveLength(1);
    const inserted = sessionRepo.insertedRecords[0] as { prompt: string | null };
    expect(inserted.prompt).toContain('<task>');
    expect(inserted.prompt).not.toBe('RESOLVED-PROMPT');
  });

  it('spawns the PTY with the resolved head as agentCliPath, so the launch report names the path that ran', async () => {
    resolveShimLaunchMock.mockResolvedValueOnce({
      agentPath: PS1_SIBLING,
      prompt: undefined,
      strategy: 'ps1-sibling',
    });
    const sessionManager = makeSessionManager();
    const { runSpawn } = makeEngine({ sessionManager });

    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentCliPath: PS1_SIBLING }));
  });

  it('produces a real Codex command whose head is the .ps1 sibling', async () => {
    const task = makeTask();
    resolveShimLaunchMock.mockResolvedValueOnce({
      agentPath: PS1_SIBLING,
      prompt: buildTaskXml({ title: task.title, description: task.description }),
      strategy: 'ps1-sibling',
    });
    const codexCommandBuilder = new CodexCommandBuilder();
    mockAdapter.buildCommand.mockImplementation((options: { agentPath: string; prompt?: string }) => {
      const { agentPath, ...rest } = options;
      return codexCommandBuilder.buildCodexCommand({ codexPath: agentPath, ...rest } as CodexCommandOptions);
    });
    const sessionManager = makeSessionManager();
    sessionManager.getShell.mockResolvedValue(PWSH);
    const { runSpawn } = makeEngine({ sessionManager });

    await runSpawn(task);

    expect(sessionManager.spawnedSessions).toHaveLength(1);
    const command = sessionManager.spawnedSessions[0].command;
    expect(command.startsWith(`"${PS1_SIBLING}"`)).toBe(true);
    expect(command).not.toContain('codex.CMD');
    // The multi-line prompt still rides the PowerShell backtick-n contract.
    expect(command).toContain('`n');
  });
});

describe('TransitionEngine - a CLI installed in a WSL distro', () => {
  // A CLI configured by its \\wsl.localhost path is resolved to a target once
  // per spawn. The command is built for, and the PTY runs in, that distro's
  // shell, and the row records the distro for the readers and the reap.
  //
  // Red-green: building with `getShell()` alone fails the first case's shell
  // assertions; dropping `cliTarget` from the command options, the spawn input
  // or the row fails the matching assertion; resolving a target for an adapter
  // that does not declare WSL support fails the second case.
  const WSL_CLI_PATH = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude';

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter.detect.mockResolvedValue({ found: true, path: WSL_CLI_PATH, version: '2.1.311' });
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
  });

  afterEach(() => {
    mockAdapter.supportsWslCli = undefined;
    mockAdapter.detect.mockResolvedValue({ found: true, path: '/usr/bin/claude', version: '1.0.0' });
  });

  it('builds and spawns in the distro shell, hands the builder the target, and records the distro', async () => {
    mockAdapter.supportsWslCli = true;
    const { runSpawn, sessionManager, sessionRepo } = makeEngine({});

    await runSpawn(makeTask());

    expect(sessionManager.getShell).not.toHaveBeenCalled();
    expect(resolveShimLaunchMock).toHaveBeenCalledWith(expect.objectContaining({ shell: 'wsl -d Ubuntu' }));
    expect(mockAdapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({
      shell: 'wsl -d Ubuntu',
      cliTarget: { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/claude', facts: WSL_DISTRO_FACTS },
    }));
    // The spawn and the row keep the homes a reader needs after the session, and the CLI's path.
    const stored = {
      kind: 'wsl',
      distro: 'Ubuntu',
      homeLinux: '/home/dev',
      homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
      uncRoot: '\\\\wsl.localhost\\Ubuntu',
      env: {},
      linuxCliPath: '/home/dev/.local/bin/claude',
    };
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      shell: 'wsl -d Ubuntu',
      cliTarget: stored,
    }));
    expect(JSON.parse(sessionRepo.insertedRecords[0].cli_target ?? 'null')).toEqual(stored);
  });

  it('keeps the configured shell and no target for an adapter that does not run from WSL', async () => {
    const { runSpawn, sessionManager, sessionRepo } = makeEngine({});

    await runSpawn(makeTask());

    expect(mockAdapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ shell: 'bash', cliTarget: null }));
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ shell: 'bash', cliTarget: null }));
    expect(sessionRepo.insertedRecords[0]).toEqual(expect.objectContaining({ cli_target: null }));
  });
});

describe('TransitionEngine - the id of a fresh agent session', () => {
  // A fresh spawn asks resolveFreshAgentSessionId (agent/shared/fresh-agent-session-id.ts,
  // unit-tested on its own) for the conversation id. A CLI that cannot take an
  // id Kangentic chose but can create an empty chat (Cursor's session screen)
  // is asked to create one first, and the launch opens it. This describe pins
  // the CALL SITE in executeSpawnAgent: which arguments it hands the helper,
  // and where the answer lands (the builder, the spawn, the session row).
  //
  // Red-green:
  // - Reverting the id to `adapter.supportsCallerSessionId ? randomUUID() : null`
  //   fails the first case (no chat is created, the id stays null), the
  //   nonInteractive case and the abort case.
  // - Dropping `nonInteractive: config.nonInteractive` from the helper call
  //   fails the nonInteractive case.
  // - Dropping `signal` from the helper call leaves the abort case waiting on
  //   the never-settling chat, which its bounded race reports as a failure.
  // - Dropping `signal?.throwIfAborted()` after the helper call fails the abort
  //   case at its buildCommand assertion (the later abort check still rejects,
  //   but only after the command was built).
  // - Skipping the helper's reportsLaunchSessionId gate (calling
  //   `adapter.createSessionId` directly) fails the print-launch cases.
  const CLI_PATH = '/opt/chat-cli/bin/chat-cli';
  const TASK_WORKTREE = '/some/project/.kangentic/worktrees/fix-login';

  const createSessionId = vi.fn(async (_cliPath: string, _workingDirectory: string): Promise<SessionIdCreation> => ({ agentSessionId: 'chat-created', outcome: 'ok' }));
  const reportsLaunchSessionId = vi.fn((_options: { permissionMode: string; nonInteractive?: boolean; prompt: string | undefined }): boolean => false);
  // mockAdapter is shared module state typed by its literal, which declares
  // neither optional method, so the cases set and clear them through this view.
  const chatCapableAdapter = mockAdapter as unknown as {
    supportsCallerSessionId: boolean;
    createSessionId?: typeof createSessionId;
    reportsLaunchSessionId?: typeof reportsLaunchSessionId;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    createSessionId.mockImplementation(async () => ({ agentSessionId: 'chat-created', outcome: 'ok' }));
    reportsLaunchSessionId.mockImplementation(() => false);
    mockAdapter.detect.mockResolvedValue({ found: true, path: CLI_PATH, version: '1.0.0' });
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
    // A CLI that does not accept an id Kangentic chose, but can create a chat.
    chatCapableAdapter.supportsCallerSessionId = false;
    chatCapableAdapter.createSessionId = createSessionId;
    chatCapableAdapter.reportsLaunchSessionId = reportsLaunchSessionId;
  });

  afterEach(() => {
    // Back to the stub every other describe in this file assumes.
    chatCapableAdapter.supportsCallerSessionId = true;
    delete chatCapableAdapter.createSessionId;
    delete chatCapableAdapter.reportsLaunchSessionId;
    mockAdapter.detect.mockResolvedValue({ found: true, path: '/usr/bin/claude', version: '1.0.0' });
  });

  function buildCommandOptions(): { sessionId?: string; resume?: boolean; prompt?: string } {
    return mockAdapter.buildCommand.mock.calls[0][0] as { sessionId?: string; resume?: boolean; prompt?: string };
  }

  it('creates a chat in the task\'s directory with the detected CLI, then opens it fresh and records it as the agent session id', async () => {
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    await runSpawn(makeTask({ worktree_path: TASK_WORKTREE }));

    expect(createSessionId).toHaveBeenCalledTimes(1);
    expect(createSessionId).toHaveBeenCalledWith(CLI_PATH, TASK_WORKTREE);
    expect(mockAdapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'chat-created', resume: false }));
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'chat-created', resuming: false, sessionIdCreation: 'ok' }));
    expect(sessionRepo.insertedRecords).toHaveLength(1);
    expect(sessionRepo.insertedRecords[0]).toEqual(expect.objectContaining({ agent_session_id: 'chat-created' }));
    // The chat exists before the command that opens it is built.
    expect(createSessionId.mock.invocationCallOrder[0]).toBeLessThan(mockAdapter.buildCommand.mock.invocationCallOrder[0]);
  });

  it('creates no chat when the launch reports its own id, and starts with no agent session id', async () => {
    reportsLaunchSessionId.mockImplementation(() => true);
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    await runSpawn(makeTask());

    expect(reportsLaunchSessionId).toHaveBeenCalledTimes(1);
    expect(createSessionId).not.toHaveBeenCalled();
    expect(buildCommandOptions().sessionId).toBeUndefined();
    expect(buildCommandOptions().resume).toBe(false);
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: null, sessionIdCreation: 'not_asked' }));
    expect(sessionRepo.insertedRecords[0]).toEqual(expect.objectContaining({ agent_session_id: null }));
  });

  it('starts with no agent session id when the chat could not be created', async () => {
    createSessionId.mockImplementation(async () => ({ agentSessionId: null, outcome: 'failed' }));
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    await runSpawn(makeTask());

    expect(createSessionId).toHaveBeenCalledTimes(1);
    expect(buildCommandOptions().sessionId).toBeUndefined();
    // The miss reaches the session-id report as its fixed word.
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: null, sessionIdCreation: 'failed' }));
    expect(sessionRepo.insertedRecords[0]).toEqual(expect.objectContaining({ agent_session_id: null }));
  });

  // The print launch (config.nonInteractive) prints its conversation id, so it
  // must not wait on a second, unused chat. The stub answers the way Cursor's
  // adapter does: true for a print launch, false for the session screen.
  it.each([
    { nonInteractive: true, chatCreated: false },
    { nonInteractive: false, chatCreated: true },
  ])('hands config.nonInteractive=$nonInteractive and the resolved permission mode to reportsLaunchSessionId (chat created: $chatCreated)', async ({ nonInteractive, chatCreated }) => {
    reportsLaunchSessionId.mockImplementation((options) => options.nonInteractive === true);
    const action = makeAction({ config_json: JSON.stringify({ promptTemplate: '{{task_xml}}', nonInteractive }) });
    const { runSpawn } = makeEngine({ action });

    await runSpawn(makeTask(), 'acceptEdits');

    expect(reportsLaunchSessionId).toHaveBeenCalledTimes(1);
    expect(reportsLaunchSessionId).toHaveBeenCalledWith({ permissionMode: 'acceptEdits', nonInteractive, prompt: buildCommandOptions().prompt });
    expect(createSessionId).toHaveBeenCalledTimes(chatCreated ? 1 : 0);
    expect(buildCommandOptions().sessionId).toBe(chatCreated ? 'chat-created' : undefined);
  });

  // What the launch is judged on is what its command carries (Sentry
  // DESKTOP-45), so every step that shapes the prompt runs before the question:
  // a handoff pointer alone is a prompt, and one typed in later is not.
  describe('the prompt reportsLaunchSessionId is asked about is the one the command carries', () => {
    afterEach(() => {
      mockAdapter.freshPromptDelivery = undefined;
    });

    async function freshStart(options: { prompt?: string; handoff?: string }): Promise<{ asked: string | undefined; carried: string | undefined }> {
      const { engine } = makeEngine({});
      await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, true, options.prompt, undefined, 'claude', options.handoff,
      );
      expect(reportsLaunchSessionId).toHaveBeenCalledTimes(1);
      return { asked: reportsLaunchSessionId.mock.calls[0][0].prompt, carried: buildCommandOptions().prompt };
    }

    it('is none for a start with no prompt, whose created chat the command opens', async () => {
      expect(await freshStart({})).toEqual({ asked: undefined, carried: undefined });
      expect(buildCommandOptions().sessionId).toBe('chat-created');
    });

    it('is the handoff pointer when that is all there is', async () => {
      const { asked, carried } = await freshStart({ handoff: 'Read the prior session first.' });
      expect(asked).toBe('Read the prior session first.');
      expect(carried).toBe(asked);
    });

    it('is the whole opening, handoff included', async () => {
      const { asked, carried } = await freshStart({ prompt: 'Review the diff', handoff: 'Read the prior session first.' });
      expect(asked).toBe('Read the prior session first.\n\nReview the diff');
      expect(carried).toBe(asked);
    });

    it('is none when the prompt is typed in after launch', async () => {
      mockAdapter.freshPromptDelivery = 'typed';
      expect(await freshStart({ prompt: 'Review the diff' })).toEqual({ asked: undefined, carried: undefined });
    });
  });

  it('hands a CLI that accepts a chosen id a fresh UUID and never asks it to create a chat', async () => {
    chatCapableAdapter.supportsCallerSessionId = true;
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    await runSpawn(makeTask());

    expect(createSessionId).not.toHaveBeenCalled();
    expect(reportsLaunchSessionId).not.toHaveBeenCalled();
    const chosenId = buildCommandOptions().sessionId;
    expect(chosenId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(buildCommandOptions().resume).toBe(false);
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: chosenId }));
    expect(sessionRepo.insertedRecords[0]).toEqual(expect.objectContaining({ agent_session_id: chosenId }));
  });

  // Creating a chat runs the CLI inside the task lock (Cursor's create-chat
  // waits up to 20 s on its server), so a move that aborts the spawn must not
  // wait it out. The chat below never settles: only the abort can end the wait.
  it('stops at once when the move aborts the spawn during the chat creation, before the command is built or a session started', async () => {
    const controller = new AbortController();
    let signalChatRequested!: () => void;
    const chatRequested = new Promise<void>((resolve) => { signalChatRequested = resolve; });
    createSessionId.mockImplementation(() => {
      signalChatRequested();
      return new Promise<SessionIdCreation>(() => {});
    });
    const sessionManager = makeSessionManager();
    const sessionRepo = makeSessionRepo();
    const { runSpawn } = makeEngine({ sessionManager, sessionRepo });

    // Both waits are bounded, so a spawn that never asks for the chat, or one
    // that ignores the signal, fails here instead of hanging on a chat that
    // never settles.
    const boundedWait = async <Value>(pending: Promise<Value>, timeoutResult: string): Promise<Value | string> => {
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pending,
          new Promise<string>((resolve) => { giveUp = setTimeout(() => resolve(timeoutResult), 1500); }),
        ]);
      } finally {
        clearTimeout(giveUp);
      }
    };

    const outcome = runSpawn(makeTask(), undefined, controller.signal).then(
      () => 'spawn resolved',
      (error: unknown) => error,
    );
    expect(await boundedWait(chatRequested, 'no chat was requested')).not.toBe('no chat was requested');
    controller.abort();
    const settled = await boundedWait(outcome, 'still waiting on the chat');

    expect(settled).not.toBe('still waiting on the chat');
    expect(settled).not.toBe('spawn resolved');
    expect((settled as { name?: unknown }).name).toBe('AbortError');
    expect(mockAdapter.buildCommand).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(sessionRepo.insert).not.toHaveBeenCalled();
    // The per-session directory is created after the check, so it is never made.
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  // A remote spawn that stops after the adapter made its server conversation must
  // drop it (`abandonFreshSession`), since the first turn may already run there.
  //
  // Red-green: removing `abandonFreshSession()` from the prepareLaunch catch or from
  // the `sessionManager.spawn` catch in executeSpawnAgent fails the matching case
  // below. Dropping the `executionTarget` or `mintedAgentSessionId` guard fails the
  // local-spawn case or lets a resume abandon its own conversation.
  describe('a spawn that stops after the adapter made a server conversation abandons it', () => {
    const abandonFreshSession = vi.fn((_sessionId: string, _target: unknown): void => {});
    const abandoningAdapter = mockAdapter as unknown as { abandonFreshSession?: typeof abandonFreshSession };
    const remoteServers = { claude: { url: 'http://10.0.0.9:5100', auth: { kind: 'none' as const } } };
    const remoteExecution = { claude: { mode: 'remote' as const, workingDirectory: '/srv/remote-project' } };

    beforeEach(() => {
      abandonFreshSession.mockClear();
      createSessionId.mockImplementation(async () => ({ agentSessionId: 'ses_x', outcome: 'ok' }));
      abandoningAdapter.abandonFreshSession = abandonFreshSession;
    });

    afterEach(() => {
      delete abandoningAdapter.abandonFreshSession;
    });

    it('abandons it when the command cannot be built', async () => {
      mockAdapter.buildCommand.mockImplementation(() => { throw new Error('cannot build'); });
      const { runSpawn } = makeEngine({ executionServers: remoteServers, execution: remoteExecution });

      await expect(runSpawn(makeTask())).rejects.toThrow('cannot build');

      expect(abandonFreshSession).toHaveBeenCalledTimes(1);
      expect(abandonFreshSession).toHaveBeenCalledWith('ses_x', expect.objectContaining({ url: 'http://10.0.0.9:5100' }));
    });

    it('abandons it when the session manager rejects the spawn', async () => {
      const sessionManager = makeSessionManager();
      sessionManager.spawn.mockImplementation(async () => { throw new Error('pty refused'); });
      const { runSpawn } = makeEngine({ sessionManager, executionServers: remoteServers, execution: remoteExecution });

      await expect(runSpawn(makeTask())).rejects.toThrow('pty refused');

      expect(abandonFreshSession).toHaveBeenCalledWith('ses_x', expect.objectContaining({ url: 'http://10.0.0.9:5100' }));
    });

    it('abandons nothing when the spawn succeeds, or when it runs on this computer', async () => {
      const remote = makeEngine({ executionServers: remoteServers, execution: remoteExecution });
      await remote.runSpawn(makeTask());
      expect(abandonFreshSession).not.toHaveBeenCalled();

      const sessionManager = makeSessionManager();
      sessionManager.spawn.mockImplementation(async () => { throw new Error('pty refused'); });
      const local = makeEngine({ sessionManager });
      await expect(local.runSpawn(makeTask())).rejects.toThrow('pty refused');
      expect(abandonFreshSession).not.toHaveBeenCalled();
    });
  });
});

// A remote task's attachments are copied to the host before its agent starts (spawnAgentWithPull's
// `if (remoteLaunch) withAttachmentsOnHost`). tests/unit/remote-prompt-paths.test.ts runs the copy itself; only this
// drives the engine, so deleting that call leaves every other test green.
describe('TransitionEngine - a remote spawn copies the task\'s attachments to the host first', () => {
  const HOST_PROJECT = '/home/dev/proj';
  let scratch: string;
  let shell: string;
  let attachment: string;
  let hostAttachment: string;
  let hostHolds: Map<string, Buffer>;
  let order: string[];
  let linkDown: boolean;
  let hostAsked: number;

  function answer(stdout: string): HostCommandResult {
    return { code: 0, stdout, stderr: '', timedOut: false };
  }

  async function fakeHost(request: HostCommandRequest): Promise<HostCommandResult> {
    hostAsked += 1;
    if (linkDown) throw new Error('the link is down');
    const [, script, , ...args] = request.args;
    if (script.includes('position=0')) {
      return answer(args.map((hostPath, index) => `KG:size:${index + 1}:${hostHolds.get(hostPath)?.length ?? '-'}`).join('\n'));
    }
    const [hostPath, , step] = args;
    if (step === 'first') {
      hostHolds.set(hostPath, Buffer.from(request.stdin ?? '', 'base64'));
      order.push('host-write');
    }
    return answer('KG:ok\n');
  }

  const hostAccess: HostAccess = { hostId: 'host-1', runCommand: fakeHost, pathPresence: vi.fn(), removeFiles: vi.fn(), listeningPorts: vi.fn() };

  function recordSpawnOrder() {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockImplementation(async (options: { command: string }) => {
      order.push('spawn');
      sessionManager.spawnedSessions.push({ command: options.command });
      return { id: 'pty-session-1', status: 'running' };
    });
    return sessionManager;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockAdapter.buildCommand.mockImplementation((options: { prompt?: string }) => `claude ${options.prompt ?? ''}`);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-remote-attachments-'));
    shell = path.join(scratch, 'shell');
    const attachmentDirectory = path.join(shell, '.kangentic', 'tasks', 'task-abc-1', 'attachments');
    // node:fs is mocked above (mkdirSync is a spy), so the real folder is made through the promise API.
    await fs.promises.mkdir(attachmentDirectory, { recursive: true });
    attachment = path.join(attachmentDirectory, 'shot.png');
    fs.writeFileSync(attachment, Buffer.from([1, 2, 3, 0, 255]));
    hostAttachment = `${HOST_PROJECT}/.kangentic/tasks/task-abc-1/attachments/shot.png`;
    hostHolds = new Map();
    order = [];
    linkDown = false;
    hostAsked = 0;
    setRemoteProjectLookup((projectPath) => (projectPath === shell ? { hostId: 'host-1', path: HOST_PROJECT } : null));
    setHostAccessLookup(() => hostAccess);
    setRemoteLaunchResolver({
      resolve: async ({ projectPath }) => (projectPath === shell
        ? {
            place: { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: path.join(scratch, 'mirror'), roots: [{ local: shell, host: HOST_PROJECT }], linuxCliPath: 'claude' },
            remote: { hostId: 'host-1', cwd: HOST_PROJECT, shellName: 'bash' },
          }
        : null),
    });
  });

  afterEach(() => {
    setRemoteProjectLookup(null);
    setHostAccessLookup(null);
    setRemoteLaunchResolver(null);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  // Without it an agent on the host is told a path that does not exist there and cannot read a screenshot the user attached.
  it('puts the bytes on the host before the agent starts, and the prompt names the host path', async () => {
    const sessionManager = recordSpawnOrder();
    const { runSpawn } = makeEngine({ sessionManager, projectPath: shell, attachmentPaths: [attachment] });

    await runSpawn(makeTask());

    expect(hostHolds.get(hostAttachment)).toEqual(Buffer.from([1, 2, 3, 0, 255]));
    expect(order).toEqual(['host-write', 'spawn']);
    expect(sessionManager.spawnedSessions[0].command).toContain(hostAttachment);
  });

  // Without it the agent is handed a path that names nothing, or the task never starts over a screenshot.
  it('starts the agent anyway when the copy fails, and the prompt says so instead of naming the path', async () => {
    linkDown = true;
    const sessionManager = recordSpawnOrder();
    const { runSpawn } = makeEngine({ sessionManager, projectPath: shell, attachmentPaths: [attachment] });

    await runSpawn(makeTask());

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    const prompt = sessionManager.spawnedSessions[0].command;
    expect(prompt).toContain('(Not copied to this host, so not readable here: shot.png.');
    expect(prompt).not.toContain(hostAttachment);
  });

  // Without it every local spawn would pay a round trip to a host it does not have, or throw for want of one.
  it('asks no host for a project on this computer', async () => {
    setHostAccessLookup(() => { throw new Error('a host was asked'); });
    const local = path.join(scratch, 'local-project');
    const localAttachment = path.join(local, 'shot.png');
    await fs.promises.mkdir(local, { recursive: true });
    fs.writeFileSync(localAttachment, 'x');
    const sessionManager = recordSpawnOrder();
    const { runSpawn } = makeEngine({ sessionManager, projectPath: local, attachmentPaths: [localAttachment] });

    await runSpawn(makeTask());

    expect(hostAsked).toBe(0);
    expect(sessionManager.spawnedSessions[0].command).toContain(localAttachment);
  });

  // #1138: a host is always Linux, whatever this computer is. An opening past
  // Windows' command line but within Linux's argument limit stays joined on a
  // host. Judged by this computer's platform, the join would be dropped and the
  // column message sent late (the Design contract waiting out a whole first turn).
  describe('a column message that follows the template, on a Windows computer', () => {
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const PAST_WINDOWS_WITHIN_LINUX = 'z'.repeat(40_000);

    afterEach(() => {
      Object.defineProperty(process, 'platform', hostPlatform);
    });

    it('keeps the message joined to the opening on an SSH host, with nothing handed back unsent', async () => {
      Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
      const sessionManager = recordSpawnOrder();
      const sessionRepo = makeSessionRepo();
      const { engine } = makeEngine({ sessionManager, sessionRepo, projectPath: shell });

      const outcome = await engine.resumeSuspendedSession(
        makeTask({ worktree_path: null }) as Parameters<typeof engine.resumeSuspendedSession>[0],
        null, false, PAST_WINDOWS_WITHIN_LINUX, undefined, 'claude', undefined,
        { carriedMessageJoinsTemplate: true },
      );

      expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
      expect(sessionManager.spawnedSessions[0].command).toContain('Fix login flow');
      expect(sessionManager.spawnedSessions[0].command).toContain(PAST_WINDOWS_WITHIN_LINUX);
      expect(outcome?.unsentPrompt ?? null).toBeNull();
      expect((sessionRepo.insertedRecords.at(-1) as { prompt?: string } | undefined)?.prompt).toContain(PAST_WINDOWS_WITHIN_LINUX);
    });
  });
});
