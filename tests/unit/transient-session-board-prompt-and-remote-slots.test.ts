/**
 * startCommandTerminal (src/main/ipc/handlers/transient-sessions.ts), the parts
 * a saved prompt start and an SSH project's slot allocation add:
 *   - a slot an SSH terminal's `remote_command_terminals` row holds counts toward
 *     the cap and is never handed out again for a remote project (and is ignored
 *     for a local one, whose rows are never in that table),
 *   - a saved prompt that must be typed in (a leading dash, a double quote on a
 *     non-POSIX shell, line breaks on cmd) instead of riding the command line,
 *   - the refusals a saved prompt start has, and the prompt delivery error for a
 *     queued session that never started.
 *
 * Scaffold follows transient-session-spawn-ensure-trust.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const remoteSlots = vi.hoisted(() => ({ held: new Set<string>() }));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
// The rest stays real: a shim case below writes one and the launch reads it back.
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, default: { ...original, mkdirSync: vi.fn(), rmSync: vi.fn() } };
});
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
vi.mock('../../src/main/git/fetch-throttle', () => ({ fetchIfStale: vi.fn(async () => 'origin/main') }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));
vi.mock('../../src/shared/git/git-utils', () => ({ resolveProjectRoot: vi.fn((projectPath: string) => projectPath) }));

const mockAgentRegistryGetOrThrow = vi.fn();
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { getOrThrow: (name: string) => mockAgentRegistryGetOrThrow(name) },
}));

vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  remoteCommandTerminalSlots: () => new Set(remoteSlots.held),
  recordRemoteCommandTerminal: () => () => {},
  settleFailedRemoteCommandTerminal: async () => {},
}));

vi.mock('../../src/main/transition-engine/turn-completion', () => ({
  waitForTurnCompletion: async () => 'completed',
}));

import { startCommandTerminal, CommandTerminalStartError } from '../../src/main/ipc/handlers/transient-sessions';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { MAX_COMMAND_TERMINALS, commandTerminalSlotId } from '../../src/shared/command-terminal/command-terminal-name';
import { GAP_PROMPT, SHIM_SHELLS, shimCommandOf, writeBatchShim } from './helpers/batch-shim-fixture';

const PROJECT_ROOT = 'C:/Users/dev/proj';
const REMOTE = { hostId: 'host-1', cwd: '/project/real', shellName: 'bash' };
const REMOTE_PLACE = {
  kind: 'ssh' as const,
  hostId: REMOTE.hostId,
  shellName: REMOTE.shellName,
  linuxCliPath: 'claude',
  home: '/home/dev',
  localHome: '/mirror',
  roots: [{ local: PROJECT_ROOT, host: REMOTE.cwd }],
};

function createContext(boardPromptBody = 'Review the diff') {
  return {
    currentProjectId: 'proj-1',
    projectRepo: {
      getById: vi.fn((): Record<string, unknown> => ({
        id: 'proj-1', path: PROJECT_ROOT, default_agent: 'claude', default_model: null, default_effort: null,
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
      getPromptEntriesForPath: vi.fn(() => ({ team: [{ id: 'saved', name: 'Saved', message: boardPromptBody }], local: [] })),
    },
    mcpServerHandle: null,
    sessionManager: {
      spawn: vi.fn(async (): Promise<Record<string, unknown>> => ({ id: 'session-1', status: 'running' })),
      getSession: vi.fn((): Record<string, unknown> | undefined => ({ id: 'session-1', status: 'running' })),
      getShell: vi.fn(async () => 'bash'),
      listSessions: vi.fn((): Record<string, unknown>[] => []),
      awaitAgentReady: vi.fn(async () => true),
      awaitInputReady: vi.fn(async () => true),
      bracketedPasteMode: vi.fn(() => true),
      on: vi.fn(),
      off: vi.fn(),
    },
    terminalSubmit: { submitContent: vi.fn(async () => {}) },
  };
}
type TestContext = ReturnType<typeof createContext>;

function startWith(context: TestContext, input: Record<string, unknown>, restore?: unknown): Promise<unknown> {
  return startCommandTerminal(context as never, { projectId: 'proj-1', ...input } as never, restore as never);
}

describe('startCommandTerminal: SSH slots and saved prompt starts', () => {
  let buildCommandMock: ReturnType<typeof vi.fn>;
  let agent: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    remoteSlots.held.clear();
    setRemoteLaunchResolver(null);
    buildCommandMock = vi.fn(() => 'claude');
    agent = {
      name: 'claude',
      displayName: 'Claude Code',
      detect: vi.fn(async () => ({ found: true, path: '/mock/claude', version: '1.0.0' })),
      ensureTrust: vi.fn(async () => undefined),
      buildCommand: buildCommandMock,
    };
    mockAgentRegistryGetOrThrow.mockImplementation(() => agent);
  });

  describe('a slot held by a remote_command_terminals row', () => {
    function makeRemote(context: TestContext): void {
      context.projectRepo.getById.mockReturnValue({
        id: 'proj-1', path: PROJECT_ROOT, default_agent: 'claude', remote: { hostId: REMOTE.hostId, path: REMOTE.cwd },
      });
      setRemoteLaunchResolver({ resolve: vi.fn(async () => ({ remote: REMOTE, place: REMOTE_PLACE })), resolveShell: async () => null });
    }

    it('is never handed out again for a remote project: the next free slot is used', async () => {
      const context = createContext();
      makeRemote(context);
      remoteSlots.held.add('slot-1');
      remoteSlots.held.add('slot-2');

      await expect(startWith(context, {})).resolves.toMatchObject({ slot: 'slot-3' });
      expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ commandTerminalSlot: 'slot-3' }));
    });

    it('refuses a request for that slot with slot-taken', async () => {
      const context = createContext();
      makeRemote(context);
      remoteSlots.held.add('slot-1');

      await expect(startWith(context, { slot: 'slot-1' })).rejects.toMatchObject({ code: 'slot-taken' });
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('counts toward the cap with no live local session, alone and beside a live one', async () => {
      const context = createContext();
      makeRemote(context);
      for (let slotNumber = 1; slotNumber <= MAX_COMMAND_TERMINALS; slotNumber += 1) remoteSlots.held.add(commandTerminalSlotId(slotNumber));
      await expect(startWith(context, {})).rejects.toMatchObject({ code: 'command-terminal-limit' });

      remoteSlots.held.clear();
      remoteSlots.held.add('slot-1');
      remoteSlots.held.add('slot-2');
      remoteSlots.held.add('slot-3');
      context.sessionManager.listSessions.mockReturnValue([
        { id: 'live', projectId: 'proj-1', transient: true, commandTerminalSlot: 'slot-4', status: 'running' },
      ]);
      await expect(startWith(context, {})).rejects.toBeInstanceOf(CommandTerminalStartError);
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('is ignored for a local project, which never has such rows', async () => {
      const context = createContext();
      remoteSlots.held.add('slot-1');
      await expect(startWith(context, { slot: 'slot-1' })).resolves.toMatchObject({ slot: 'slot-1' });
    });
  });

  describe('a saved prompt that cannot ride the command line', () => {
    const typedAgent = (): void => {
      agent.freshPromptDelivery = 'typed';
    };

    it('is typed in, not put on the command line, when it starts with a dash', async () => {
      const context = createContext('--dangerous flag-looking text');
      await expect(startWith(context, { boardPromptId: 'saved' })).resolves.toMatchObject({ session: { id: 'session-1' } });
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: undefined }));
      expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openingPrompt: 'typed' }));
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith(
        'session-1', '--dangerous flag-looking text', expect.objectContaining({ retryEnter: false }),
      );
    });

    it('is typed in when it holds a double quote and the shell is not POSIX', async () => {
      const context = createContext('say "hello"');
      context.sessionManager.getShell.mockResolvedValue('powershell.exe');
      await startWith(context, { boardPromptId: 'saved' });
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: undefined }));
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith('session-1', 'say "hello"', expect.anything());
    });

    it('is typed in when it has line breaks and the shell is cmd, which flattens them', async () => {
      const context = createContext('line one\nline two');
      context.sessionManager.getShell.mockResolvedValue('cmd.exe');
      await startWith(context, { boardPromptId: 'saved' });
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: undefined }));
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith('session-1', 'line one\nline two', expect.anything());
    });

    it('normalizes CRLF to LF before it is typed', async () => {
      const context = createContext('-a\r\nb\rc');
      await startWith(context, { boardPromptId: 'saved' });
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith('session-1', '-a\nb\nc', expect.anything());
    });

    it('is refused, and nothing launches, when the agent cannot take a typed opening with these settings', async () => {
      agent.firstPromptMayBeTyped = () => false;
      const context = createContext('-leading dash');
      await expect(startWith(context, { boardPromptId: 'saved' })).rejects.toThrow(
        'This agent cannot receive the prompt safely with its current terminal settings.',
      );
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('rides the command line when it is a plain one-liner in a POSIX shell', async () => {
      const context = createContext('Review the diff');
      await startWith(context, { boardPromptId: 'saved' });
      expect(buildCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'Review the diff' }));
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-3Y on 0.74.0: this prompt passes the check on its own length, and the line it
    // makes is past what a `.cmd` shim that cannot be read past may carry.
    describe.each(SHIM_SHELLS)('through a .cmd shim, with a line past its budget, under %s', (shell) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      let shimDirectory: string;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        shimDirectory = mkdtempSync(path.join(os.tmpdir(), 'command-terminal-shim-'));
        agent.firstPromptMayBeTyped = () => true;
        buildCommandMock.mockImplementation(shimCommandOf);
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform);
        rmSync(shimDirectory, { recursive: true, force: true });
      });

      const startThrough = async (kind: 'unreadable' | 'readable') => {
        const shimPath = writeBatchShim(shimDirectory, kind);
        agent.detect = vi.fn(async () => ({ found: true, path: shimPath, version: '1.0.0' }));
        const context = createContext(GAP_PROMPT);
        context.sessionManager.getShell.mockResolvedValue(shell);
        await startWith(context, { boardPromptId: 'saved' });
        return { context, commandWithout: shimCommandOf({ agentPath: shimPath, shell }) };
      };

      it('is typed in when the shim cannot be read past', async () => {
        const { context, commandWithout } = await startThrough('unreadable');
        expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: commandWithout, openingPrompt: 'typed' }));
        expect(context.terminalSubmit.submitContent).toHaveBeenCalledExactlyOnceWith('session-1', GAP_PROMPT, expect.anything());
      });

      it('stays on the command line for an agent whose first prompt may not be typed', async () => {
        agent.firstPromptMayBeTyped = () => false;
        const { context } = await startThrough('unreadable');
        expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          command: expect.stringContaining(GAP_PROMPT), openingPrompt: 'command_line',
        }));
        expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      });

      it('rides the command line when it can', async () => {
        const { context } = await startThrough('readable');
        expect(buildCommandMock).toHaveBeenCalledTimes(1);
        expect(context.sessionManager.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          command: expect.stringContaining(GAP_PROMPT), openingPrompt: 'command_line',
        }));
        expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      });
    });

    it('reports promptDeliveryError for a queued session that never starts, and sends nothing', async () => {
      typedAgent();
      const context = createContext();
      context.sessionManager.spawn.mockResolvedValue({ id: 'session-1', status: 'queued' });
      // Left the queue without running (not exited, not removed).
      context.sessionManager.getSession.mockReturnValue({ id: 'session-1', status: 'suspended' });

      await expect(startWith(context, { boardPromptId: 'saved' })).resolves.toMatchObject({ promptDeliveryError: true });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('delivers once a queued session starts running, with no error flag', async () => {
      typedAgent();
      const context = createContext();
      context.sessionManager.spawn.mockResolvedValue({ id: 'session-1', status: 'queued' });
      const result = await startWith(context, { boardPromptId: 'saved' });
      expect(result).not.toHaveProperty('promptDeliveryError');
      expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1);
    });

    it('rejects when the terminal exited before its prompt could be confirmed', async () => {
      typedAgent();
      const context = createContext();
      context.sessionManager.spawn.mockResolvedValue({ id: 'session-1', status: 'queued' });
      context.sessionManager.getSession.mockReturnValue({ id: 'session-1', status: 'exited' });
      await expect(startWith(context, { boardPromptId: 'saved' })).rejects.toThrow(
        'The Command Terminal closed before its prompt could be confirmed.',
      );
    });
  });

  describe('the slot of a start still typing its prompt in', () => {
    /** A start in slot-1 whose terminal is up and whose prompt is still being typed in. */
    async function startHeldAtDelivery(context: TestContext) {
      agent.freshPromptDelivery = 'typed';
      let finishDelivery = (): void => {};
      context.terminalSubmit.submitContent.mockImplementationOnce(() => new Promise<void>((resolve) => { finishDelivery = resolve; }));
      const start = startWith(context, { slot: 'slot-1', boardPromptId: 'saved' });
      await vi.waitFor(() => expect(context.terminalSubmit.submitContent).toHaveBeenCalledTimes(1));
      return { start, finishDelivery: () => finishDelivery() };
    }

    it('is free for the next start once that terminal has ended', async () => {
      const context = createContext();
      const held = await startHeldAtDelivery(context);

      // Its terminal is gone (listSessions holds no row), as after a branch switch's kill.
      await expect(startWith(context, { slot: 'slot-1' })).resolves.toMatchObject({ slot: 'slot-1' });

      held.finishDelivery();
      await held.start;
    });

    it('stays with the next start when the first one settles', async () => {
      const context = createContext();
      const held = await startHeldAtDelivery(context);
      let finishSpawn = (): void => {};
      context.sessionManager.spawn.mockImplementationOnce(() => new Promise((resolve) => {
        finishSpawn = () => resolve({ id: 'session-2', status: 'running' });
      }));
      const next = startWith(context, { slot: 'slot-1' });
      await vi.waitFor(() => expect(context.sessionManager.spawn).toHaveBeenCalledTimes(2));

      held.finishDelivery();
      await held.start;

      await expect(startWith(context, { slot: 'slot-1' })).rejects.toMatchObject({ code: 'slot-taken' });
      finishSpawn();
      await next;
    });
  });

  describe('saved prompt refusals', () => {
    it('refuses a prompt that is no longer saved, naming it, with nothing launched', async () => {
      const context = createContext();
      await expect(startWith(context, { boardPromptId: 'gone' })).rejects.toThrow('That prompt is no longer saved in this project.');
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('refuses a saved prompt id that is not a string', async () => {
      const context = createContext();
      await expect(startWith(context, { boardPromptId: 42 })).rejects.toBeInstanceOf(RefusalError);
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('refuses a saved prompt on a resume of an earlier conversation', async () => {
      const context = createContext();
      await expect(startWith(context, { boardPromptId: 'saved', resumeAgentSessionId: 'conversation-a' })).rejects.toThrow(
        'A saved prompt can only start a fresh Command Terminal.',
      );
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it('refuses a saved prompt on a restore, and frees the slot the restore held', async () => {
      const context = createContext();
      const release = vi.fn();
      await expect(startWith(context, { boardPromptId: 'saved' }, { reservation: { slot: 'slot-1', release } })).rejects.toThrow(
        'A saved prompt can only start a fresh Command Terminal.',
      );
      expect(release).toHaveBeenCalledTimes(1);
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });
  });
});
