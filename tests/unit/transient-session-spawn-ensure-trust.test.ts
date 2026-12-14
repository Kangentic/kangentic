/**
 * Unit test for the SESSION_SPAWN_TRANSIENT handler's pre-spawn ensureTrust
 * call (src/main/ipc/handlers/transient-sessions.ts).
 *
 * The Command Terminal is the likeliest maximized pane, so per
 * .claude/rules/spawn-entry-point-parity.md it is exactly where Claude's
 * fullscreen diff panel would otherwise reopen if the pre-spawn
 * `ensureTrust` (which also closes the diff panel - see
 * src/main/agent/adapters/claude/diff-panel.ts) is skipped or races
 * `buildCommand`.
 *
 * The only existing guard for this line is a STATIC TEXT SCAN in
 * spawn-entry-point-parity.test.ts: it merely proves that a non-comment
 * `ensureTrust(` line appears earlier in the file than `buildCommand(`. That
 * scan stays GREEN for real regressions the scan cannot see:
 *   - the `await` is dropped (fire-and-forget), letting buildCommand / spawn
 *     race the global-config write,
 *   - the call moves into a branch that never executes at handler-call time,
 *   - the wrong argument (e.g. a worktree path instead of projectRoot) is
 *     passed.
 *
 * This test drives the REAL handler function and pins the runtime contract:
 * ensureTrust is called exactly once, with the project root, and its promise
 * RESOLVES before buildCommand runs (caught via a deferred promise - a
 * dropped `await` would let buildCommand fire while ensureTrust is still
 * pending).
 *
 * Mocking pattern follows tests/unit/session-inject-settings-handler.test.ts
 * (same file under test, same capturedHandlers + mocked IpcContext shape).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
}));

// The handler calls fs.mkdirSync to create the session's status/events
// directory. Mocked to avoid a real filesystem write for a path built from
// this test's fake project root.
vi.mock('node:fs', () => ({
  default: {
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
  },
}));

vi.mock('uuid', () => ({ v4: vi.fn(() => 'mock-transient-task-id') }));

const gitRevparseMock = vi.fn(async () => 'main\n');
const gitStatusMock = vi.fn(async () => ({ files: [] }));
const gitCheckoutMock = vi.fn(async () => undefined);
const gitMergeMock = vi.fn(async () => undefined);
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    revparse: gitRevparseMock,
    status: gitStatusMock,
    checkout: gitCheckoutMock,
    merge: gitMergeMock,
  })),
}));

vi.mock('../../src/main/git/fetch-throttle', () => ({
  fetchIfStale: vi.fn(async () => 'origin/main'),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('../../src/main/analytics/usage', () => ({
  trackFeatureUsed: vi.fn(),
}));

vi.mock('../../src/shared/git/git-utils', () => ({
  resolveProjectRoot: vi.fn((projectPath: string) => projectPath),
}));

const mockAgentRegistryGetOrThrow = vi.fn();
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    getOrThrow: (name: string) => mockAgentRegistryGetOrThrow(name),
  },
}));

vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  remoteCommandTerminalSlots: () => new Set(),
  recordRemoteCommandTerminal: () => () => {},
  settleFailedRemoteCommandTerminal: async () => {},
}));

vi.mock('../../src/main/transition-engine/turn-completion', () => ({
  waitForTurnCompletion: async () => 'completed',
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import { registerTransientSessionHandlers } from '../../src/main/ipc/handlers/transient-sessions';
import { IPC } from '../../src/shared/ipc-channels';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';
import type { SpawnTransientSessionInput } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PROJECT_ROOT = 'C:/Users/dev/proj';
const PROMPT = 'Look at "ship" and \'test\'.\nThen review 中文 and $HOME.';

interface MockContext {
  currentProjectId: string | null;
  projectRepo: { getById: ReturnType<typeof vi.fn> };
  configManager: { getEffectiveConfig: ReturnType<typeof vi.fn>; loadProjectOverrides: ReturnType<typeof vi.fn> };
  boardConfigManager: { getDefaultBaseBranchForPath: ReturnType<typeof vi.fn>; getPromptEntriesForPath: ReturnType<typeof vi.fn> };
  mcpServerHandle: null;
  sessionManager: {
    spawn: ReturnType<typeof vi.fn>;
    getShell: ReturnType<typeof vi.fn>;
    getSession: ReturnType<typeof vi.fn>;
    listSessions: ReturnType<typeof vi.fn>;
    awaitAgentReady: ReturnType<typeof vi.fn>;
    awaitInputReady: ReturnType<typeof vi.fn>;
    bracketedPasteMode: ReturnType<typeof vi.fn>;
  };
  terminalSubmit: { submitContent: ReturnType<typeof vi.fn> };
}

function createMockContext(): MockContext {
  return {
    currentProjectId: 'proj-1',
    projectRepo: {
      getById: vi.fn(() => ({
        id: 'proj-1',
        path: PROJECT_ROOT,
        default_agent: 'claude',
        default_model: null,
        default_effort: null,
      })),
    },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        agent: { cliPaths: {}, permissionMode: 'default' },
        git: { worktreesEnabled: false, defaultBaseBranch: 'main' },
        mcpServer: { enabled: false },
      })),
      loadProjectOverrides: vi.fn(() => null),
    },
    // The checkout target resolves the board-shared default first
    // (resolveProjectDefaultBaseBranch); none here, so config's 'main' wins.
    boardConfigManager: {
      getDefaultBaseBranchForPath: vi.fn(() => undefined),
      getPromptEntriesForPath: vi.fn(() => ({ team: [{ id: 'example', name: 'Example', message: PROMPT }], local: [] })),
    },
    mcpServerHandle: null,
    sessionManager: {
      spawn: vi.fn(async () => ({ id: 'session-1' })),
      getSession: vi.fn(() => ({ id: 'session-1', status: 'running' })),
      // The handler reads the PTY shell for quoting and shim resolution
      // (see transient-session-spawn-shim-launch.test.ts for that wiring).
      getShell: vi.fn(async () => 'bash'),
      // No live terminals: the slot allocation (startCommandTerminal) reads it.
      listSessions: vi.fn(() => []),
      awaitAgentReady: vi.fn(async () => true),
      awaitInputReady: vi.fn(async () => true),
      bracketedPasteMode: vi.fn(() => true),
    },
    terminalSubmit: { submitContent: vi.fn(async () => {}) },
  };
}

/** A promise plus its resolver, exposed so the test controls exactly when it settles. */
function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function callSpawnHandler(context: MockContext, input: SpawnTransientSessionInput): Promise<unknown> {
  const handler = capturedHandlers.get(IPC.SESSION_SPAWN_TRANSIENT);
  if (!handler) throw new Error(`Handler for ${IPC.SESSION_SPAWN_TRANSIENT} was not registered`);
  return handler(null, input);
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('SESSION_SPAWN_TRANSIENT handler: ensureTrust runs before buildCommand', () => {
  let context: MockContext;
  let ensureTrustDeferred: ReturnType<typeof createDeferred<void>>;
  let ensureTrustMock: ReturnType<typeof vi.fn>;
  let buildCommandMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    setRemoteLaunchResolver(null);
    gitRevparseMock.mockResolvedValue('main\n');
    gitCheckoutMock.mockResolvedValue(undefined);
    gitMergeMock.mockResolvedValue(undefined);

    ensureTrustDeferred = createDeferred<void>();
    ensureTrustMock = vi.fn(() => ensureTrustDeferred.promise);
    buildCommandMock = vi.fn(() => 'claude');

    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: '/mock/claude', version: '1.0.0' })),
      ensureTrust: ensureTrustMock,
      buildCommand: buildCommandMock,
    });

    context = createMockContext();
    registerTransientSessionHandlers(context as never);
  });

  it('calls ensureTrust(projectRoot) exactly once and does not call buildCommand until it resolves', async () => {
    const resultPromise = callSpawnHandler(context, {
      projectId: 'proj-1',
      slot: 'slot-1',
    });

    // Let the handler run every await that precedes ensureTrust (CLI detect,
    // fetchIfStale, the revparse/checkout/merge sequence) without pinning a
    // specific microtask count, which would be brittle. A generous timeout
    // guards against event-loop starvation under a loaded machine (this repo
    // has a documented flake class from worker contention).
    await vi.waitFor(
      () => {
        expect(ensureTrustMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 5000 },
    );

    // Load-bearing assertion: while ensureTrust's promise is still pending,
    // buildCommand must NOT have run. A dropped `await` on ensureTrust would
    // let buildCommand fire immediately here instead of waiting.
    expect(buildCommandMock).not.toHaveBeenCalled();

    ensureTrustDeferred.resolve();
    await resultPromise;

    expect(ensureTrustMock).toHaveBeenCalledTimes(1);
    // The project root, and no CLI target: this CLI runs on this machine.
    expect(ensureTrustMock).toHaveBeenCalledWith(PROJECT_ROOT, null);
    expect(buildCommandMock).toHaveBeenCalledTimes(1);
    expect(context.sessionManager.spawn).toHaveBeenCalledTimes(1);
  });

  it('asks the agent to report its prompt text, which the namer names the terminal from', async () => {
    const resultPromise = callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });
    await vi.waitFor(() => expect(ensureTrustMock).toHaveBeenCalledTimes(1), { timeout: 5000 });
    ensureTrustDeferred.resolve();
    await resultPromise;
    expect(buildCommandMock).toHaveBeenCalledWith(expect.objectContaining({ capturePromptText: true }));
  });

  it('snapshots a saved prompt for the named project before launching and starts a used slot', async () => {
    const resultPromise = callSpawnHandler(context, { projectId: 'proj-1', boardPromptId: 'example' });
    expect(context.boardConfigManager.getPromptEntriesForPath).toHaveBeenCalledWith(PROJECT_ROOT);
    context.boardConfigManager.getPromptEntriesForPath.mockReturnValue({ team: [], local: [] });
    ensureTrustDeferred.resolve();
    await resultPromise;

    expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: PROMPT }));
    expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      openingPrompt: 'command_line',
      projectId: 'proj-1',
      hasUserInput: true,
    }));
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('refuses a deleted prompt before launching and gives the slot back', async () => {
    await expect(callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1', boardPromptId: 'deleted' }))
      .rejects.toThrow('That prompt is no longer saved in this project.');
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();

    ensureTrustDeferred.resolve();
    await expect(callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1', boardPromptId: 'example' })).resolves.toMatchObject({ slot: 'slot-1' });
  });

  it('types a fresh prompt once and keeps delivery failures out of diagnostics', async () => {
    mockAgentRegistryGetOrThrow.mockReturnValue({
      ...mockAgentRegistryGetOrThrow(),
      freshPromptDelivery: 'typed',
    });
    context.terminalSubmit.submitContent.mockRejectedValue(new Error(PROMPT));
    ensureTrustDeferred.resolve();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(callSpawnHandler(context, { projectId: 'proj-1', boardPromptId: 'example' }))
        .resolves.toMatchObject({ session: { id: 'session-1' }, promptDeliveryError: true });
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: undefined }));
      expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openingPrompt: 'typed' }));
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith('session-1', PROMPT, expect.objectContaining({ retryEnter: false }));
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('the opening prompt could not be confirmed'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(JSON.stringify(PROMPT).slice(1, -1));
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps a typed prompt away from a terminal whose input is not ready for a paste', async () => {
    mockAgentRegistryGetOrThrow.mockReturnValue({
      ...mockAgentRegistryGetOrThrow(),
      freshPromptDelivery: 'typed',
    });
    context.sessionManager.bracketedPasteMode.mockReturnValue(false);
    ensureTrustDeferred.resolve();
    await expect(callSpawnHandler(context, { projectId: 'proj-1', boardPromptId: 'example' }))
      .resolves.toMatchObject({ promptDeliveryError: true });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('uses the registered SSH project path and never detects the local CLI for a remote launch', async () => {
    const detect = mockAgentRegistryGetOrThrow().detect;
    const remote = { hostId: 'host-1', cwd: '/project/real', shellName: 'bash' };
    context.projectRepo.getById.mockReturnValue({
      path: PROJECT_ROOT,
      default_agent: 'claude',
      remote: { hostId: remote.hostId, path: remote.cwd },
    });
    const input = { projectId: 'proj-1', boardPromptId: 'example' };
    await expect(callSpawnHandler(context, input)).rejects.toThrow('The project host is not available.');
    expect(detect).not.toHaveBeenCalled();
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();

    const place = {
      kind: 'ssh' as const,
      hostId: remote.hostId,
      shellName: remote.shellName,
      linuxCliPath: 'claude',
      home: '/home/dev',
      localHome: '/mirror',
      roots: [{ local: PROJECT_ROOT, host: remote.cwd }],
    };
    const resolve = vi.fn(async () => ({ remote, place }));
    setRemoteLaunchResolver({ resolve, resolveShell: async () => null });
    try {
      ensureTrustDeferred.resolve();
      await callSpawnHandler(context, input);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectPath: PROJECT_ROOT, cwd: PROJECT_ROOT }));
      expect(detect).not.toHaveBeenCalled();
      expect(ensureTrustMock).toHaveBeenCalledExactlyOnceWith(PROJECT_ROOT, place);
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: PROJECT_ROOT, prompt: PROMPT }));
      expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: PROJECT_ROOT, remote }));
    } finally {
      setRemoteLaunchResolver(null);
    }
  });
});
