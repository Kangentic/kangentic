/**
 * Wiring test: the SESSION_SPAWN_TRANSIENT handler
 * (src/main/ipc/handlers/transient-sessions.ts) resolves the shim launch for
 * the PTY shell before building the Command Terminal's command.
 *
 * On Windows an npm-installed CLI resolves to its `.cmd` shim, which a
 * PowerShell or Git Bash host launches through cmd.exe (#353). The Command
 * Terminal carries no prompt, so nothing is truncated here, but its head must
 * match what task spawns use: resolveShimLaunch
 * (src/main/agent/shared/shim-launch.ts) swaps in the sibling shim the host
 * can run, and the handler now also passes that shell to the builder so
 * quoting matches the shell the PTY types into.
 *
 * Mocking pattern follows transient-session-spawn-ensure-trust.test.ts (same
 * handler, same capturedHandlers + mocked IpcContext shape), with the helper
 * mocked at its leaf path and a pass-through default.
 *
 * Red-green: building from `detection.path` instead of `launch.agentPath`
 * fails the swap test; dropping `shell` from commandOptions fails the shell
 * test; moving the resolve call above ensureTrust fails the ordering test.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const CMD_HEAD = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.CMD';
const PS1_SIBLING = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.ps1';
const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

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

// The real target resolution, run as on Windows with a distro's facts already
// read, so the WSL case runs on any OS without calling wsl.exe. Every other
// case's adapter declares no WSL support, so it resolves no target.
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

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    revparse: vi.fn(async () => 'main\n'),
    status: vi.fn(async () => ({ files: [] })),
    checkout: vi.fn(async () => undefined),
    merge: vi.fn(async () => undefined),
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

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import { registerTransientSessionHandlers } from '../../src/main/ipc/handlers/transient-sessions';
import { IPC } from '../../src/shared/ipc-channels';
import type { SpawnTransientSessionInput } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PROJECT_ROOT = 'C:/Users/dev/proj';

interface MockContext {
  currentProjectId: string | null;
  projectRepo: { getById: ReturnType<typeof vi.fn> };
  configManager: { getEffectiveConfig: ReturnType<typeof vi.fn> };
  boardConfigManager: { getDefaultBaseBranchForPath: ReturnType<typeof vi.fn> };
  mcpServerHandle: null;
  sessionManager: { spawn: ReturnType<typeof vi.fn>; getShell: ReturnType<typeof vi.fn>; listSessions: ReturnType<typeof vi.fn> };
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
    },
    // The checkout target resolves the board-shared default first
    // (resolveProjectDefaultBaseBranch); none here, so config's 'main' wins.
    boardConfigManager: { getDefaultBaseBranchForPath: vi.fn(() => undefined) },
    mcpServerHandle: null,
    sessionManager: {
      spawn: vi.fn(async () => ({ id: 'session-1' })),
      getShell: vi.fn(async () => PWSH),
      // No live terminals: the slot allocation (startCommandTerminal) reads it.
      listSessions: vi.fn(() => []),
    },
  };
}

async function callSpawnHandler(context: MockContext, input: SpawnTransientSessionInput): Promise<unknown> {
  const handler = capturedHandlers.get(IPC.SESSION_SPAWN_TRANSIENT);
  if (!handler) throw new Error(`Handler for ${IPC.SESSION_SPAWN_TRANSIENT} was not registered`);
  return handler(null, input);
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('SESSION_SPAWN_TRANSIENT handler: Windows .cmd shim launch resolution wiring', () => {
  let context: MockContext;
  let ensureTrustMock: ReturnType<typeof vi.fn>;
  let buildCommandMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    ensureTrustMock = vi.fn(async () => {});
    buildCommandMock = vi.fn(() => 'claude');

    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: CMD_HEAD, version: '1.0.0' })),
      ensureTrust: ensureTrustMock,
      buildCommand: buildCommandMock,
    });

    context = createMockContext();
    registerTransientSessionHandlers(context as never);
  });

  it('fetches the session shell and hands it to resolveShimLaunch with the detected path and no prompt', async () => {
    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(context.sessionManager.getShell).toHaveBeenCalledTimes(1);
    expect(resolveShimLaunchMock).toHaveBeenCalledTimes(1);
    expect(resolveShimLaunchMock).toHaveBeenCalledWith({ agentPath: CMD_HEAD, shell: PWSH, prompt: undefined });
  });

  it('builds the command from the resolved head and passes the shell to the builder', async () => {
    resolveShimLaunchMock.mockResolvedValueOnce({ agentPath: PS1_SIBLING, prompt: undefined, strategy: 'ps1-sibling' });

    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(buildCommandMock).toHaveBeenCalledTimes(1);
    expect(buildCommandMock.mock.calls[0][0]).toMatchObject({ agentPath: PS1_SIBLING, shell: PWSH });
    expect(context.sessionManager.spawn).toHaveBeenCalledTimes(1);
  });

  it('spawns the PTY with the resolved head as agentCliPath', async () => {
    resolveShimLaunchMock.mockResolvedValueOnce({ agentPath: PS1_SIBLING, prompt: undefined, strategy: 'ps1-sibling' });

    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    const spawnInput = vi.mocked(context.sessionManager.spawn).mock.calls[0][0] as { agentCliPath?: string };
    expect(spawnInput.agentCliPath).toBe(PS1_SIBLING);
  });

  it('hands the builder the terminal\'s own process tag, the task id its PTY is spawned with', async () => {
    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    const commandOptions = buildCommandMock.mock.calls[0][0] as { taskProcessTag?: string };
    const spawnInput = vi.mocked(context.sessionManager.spawn).mock.calls[0][0] as { taskId: string };
    expect(commandOptions.taskProcessTag).toBe(spawnInput.taskId);
  });

  // A folder-shared adapter holds the file it writes under `ptySessionId`, and
  // the session layer releases with the session's own id, so the two must be one.
  it('hands the builder the same ptySessionId the spawn runs under', async () => {
    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    const commandOptions = buildCommandMock.mock.calls[0][0] as { ptySessionId?: string };
    const spawnInput = vi.mocked(context.sessionManager.spawn).mock.calls[0][0] as { id?: string };
    expect(commandOptions.ptySessionId).toBeDefined();
    expect(spawnInput.id).toBe(commandOptions.ptySessionId);
  });

  // Red-green: pass the bare urlForProject result (drop appendCallerSession) and
  // the URL loses its session segment, so the MCP server cannot resolve the
  // terminal's slot.
  it('names the terminal\'s own session in the agent\'s MCP URL', async () => {
    (context as unknown as { mcpServerHandle: unknown }).mcpServerHandle = {
      urlForProject: vi.fn((projectId: string) => `http://127.0.0.1:4000/mcp/${projectId}`),
      token: 'test-token',
    };

    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    const commandOptions = buildCommandMock.mock.calls[0][0] as { mcpServerUrl?: string; ptySessionId?: string; mcpServerToken?: string };
    const spawnInput = vi.mocked(context.sessionManager.spawn).mock.calls[0][0] as { id?: string };
    expect(spawnInput.id).toBeDefined();
    expect(commandOptions.mcpServerUrl).toBe(`http://127.0.0.1:4000/mcp/proj-1/${spawnInput.id}`);
    expect(commandOptions.mcpServerToken).toBe('test-token');
  });

  // Red-green: drop the catch's releaseCommandHold in transient-sessions.ts
  // and the built command's hold is never released.
  it('releases the built command\'s hold when buildEnv throws before the spawn', async () => {
    const removeHooks = vi.fn();
    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: CMD_HEAD, version: '1.0.0' })),
      ensureTrust: ensureTrustMock,
      buildCommand: buildCommandMock,
      buildEnv: vi.fn(() => { throw new Error('env failed'); }),
      removeHooks,
    });

    await expect(callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' })).rejects.toThrow('env failed');

    const commandOptions = buildCommandMock.mock.calls[0][0] as { ptySessionId?: string; cwd: string };
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledWith(commandOptions.cwd, commandOptions.ptySessionId);
  });

  // spawn() owns the hold once it is called: it releases a spawn that never
  // ran, and keeps the hold of one whose PTY started. A second release here
  // would strip the folder's file under that running agent.
  it('leaves a rejected spawn\'s hold to the session layer', async () => {
    const removeHooks = vi.fn();
    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: CMD_HEAD, version: '1.0.0' })),
      ensureTrust: ensureTrustMock,
      buildCommand: buildCommandMock,
      removeHooks,
    });
    vi.mocked(context.sessionManager.spawn).mockRejectedValueOnce(new Error('spawn failed'));

    await expect(callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' })).rejects.toThrow('spawn failed');

    expect(removeHooks).not.toHaveBeenCalled();
  });

  it('resolves after ensureTrust and before buildCommand', async () => {
    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    const ensureTrustOrder = ensureTrustMock.mock.invocationCallOrder[0];
    const resolveOrder = resolveShimLaunchMock.mock.invocationCallOrder[0];
    const buildOrder = buildCommandMock.mock.invocationCallOrder[0];
    expect(ensureTrustOrder).toBeLessThan(resolveOrder);
    expect(resolveOrder).toBeLessThan(buildOrder);
  });

  // Red-green: building with `getShell()` alone fails the shell assertions;
  // dropping `cliTarget` from the command options or the spawn input fails the
  // matching assertion.
  it('builds and spawns a distro CLI in that distro\'s shell, with its target', async () => {
    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      supportsWslCli: true,
      detect: vi.fn(async () => ({ found: true, path: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude', version: '2.1.311' })),
      ensureTrust: ensureTrustMock,
      buildCommand: buildCommandMock,
    });

    await callSpawnHandler(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(context.sessionManager.getShell).not.toHaveBeenCalled();
    expect(buildCommandMock.mock.calls[0][0]).toMatchObject({
      shell: 'wsl -d Ubuntu',
      cliTarget: { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/claude' },
    });
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      shell: 'wsl -d Ubuntu',
      cliTarget: {
        kind: 'wsl',
        distro: 'Ubuntu',
        homeLinux: '/home/dev',
        homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
        uncRoot: '\\\\wsl.localhost\\Ubuntu',
        env: {},
        linuxCliPath: '/home/dev/.local/bin/claude',
      },
    }));
  });
});
