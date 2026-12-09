/**
 * A saved board prompt that starts a fresh Command Terminal has no task, so its
 * task template variables are dropped before the opening message reaches the
 * spawn (src/main/ipc/handlers/transient-sessions.ts, `interpolatePromptWithoutTask`).
 * Drives the REAL spawn handler with the same doubles as
 * transient-session-spawn-ensure-trust.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
}));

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

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));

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

import { registerTransientSessionHandlers } from '../../src/main/ipc/handlers/transient-sessions';
import { IPC } from '../../src/shared/ipc-channels';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';

const PROJECT_ROOT = 'C:/Users/dev/proj';

function createMockContext(promptMessage: string) {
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
    boardConfigManager: {
      getDefaultBaseBranchForPath: vi.fn(() => undefined),
      getPromptEntriesForPath: vi.fn(() => ({ team: [{ id: 'example', name: 'Example', message: promptMessage }], local: [] })),
    },
    mcpServerHandle: null,
    sessionManager: {
      spawn: vi.fn(async () => ({ id: 'session-1' })),
      getShell: vi.fn(async () => 'bash'),
      getSession: vi.fn(() => ({ id: 'session-1', status: 'running' })),
      listSessions: vi.fn(() => []),
      awaitAgentReady: vi.fn(async () => true),
      awaitInputReady: vi.fn(async () => true),
      bracketedPasteMode: vi.fn(() => true),
    },
    terminalSubmit: { submitContent: vi.fn(async () => {}) },
  };
}

describe('SESSION_SPAWN_TRANSIENT with a saved board prompt', () => {
  let buildCommandMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    setRemoteLaunchResolver(null);
    buildCommandMock = vi.fn(() => 'claude');
    mockAgentRegistryGetOrThrow.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: '/mock/claude', version: '1.0.0' })),
      ensureTrust: vi.fn(async () => {}),
      buildCommand: buildCommandMock,
    });
  });

  it('drops every task variable from the opening message handed to the agent', async () => {
    const context = createMockContext('Look at {{title}} on {{branchName}}.');
    registerTransientSessionHandlers(context as never);
    const handler = capturedHandlers.get(IPC.SESSION_SPAWN_TRANSIENT);
    if (!handler) throw new Error('Handler was not registered');

    await handler(null, { projectId: 'proj-1', boardPromptId: 'example' });

    // A Command Terminal has no task: each variable is dropped and the text around it stays.
    // The interpolator collapses the double space a dropped variable leaves.
    expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'Look at on .' }));
    expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openingPrompt: 'command_line' }));
  });
});
