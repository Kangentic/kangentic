/**
 * A Command Terminal resuming an earlier conversation
 * (`startCommandTerminal` with `resumeAgentSessionId`,
 * src/main/ipc/handlers/transient-sessions.ts), driven through the real
 * SESSION_SPAWN_TRANSIENT handler. Harness shape follows
 * transient-session-spawn-ensure-trust.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

// The real target resolution, run as on Windows with a distro's facts already
// read, so a CLI in a distro resolves on any OS without calling wsl.exe. An
// adapter that declares no WSL support (every one but the ones a case opts in)
// resolves no target, as before. `isSameCliPlace` stays the real one: it is
// what the resume check under test calls.
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return {
    ...original,
    resolveCliTarget: (cliPath: string | null | undefined, adapterSupportsWsl: boolean) =>
      original.resolveCliTarget(cliPath, adapterSupportsWsl, {
        platform: 'win32',
        resolveFacts: async (distro: string) => ({
          distro,
          homeLinux: '/home/dev',
          homeUnc: `\\\\wsl.localhost\\${distro}\\home\\dev`,
          uncRoot: `\\\\wsl.localhost\\${distro}`,
          interactivePath: '/usr/bin',
          env: {},
          networkingMode: 'nat' as const,
        }),
      }),
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
}));

vi.mock('node:fs', () => ({ default: { mkdirSync: vi.fn(), rmSync: vi.fn() } }));
vi.mock('uuid', () => ({ v4: vi.fn(() => 'mock-transient-task-id') }));

const gitRevparseMock = vi.fn(async () => 'feature/drag\n');
const gitCheckoutMock = vi.fn(async () => undefined);
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    revparse: gitRevparseMock,
    status: vi.fn(async () => ({ files: [] })),
    checkout: gitCheckoutMock,
    merge: vi.fn(async () => undefined),
  })),
}));

const fetchIfStaleMock = vi.fn(async () => 'origin/main');
vi.mock('../../src/main/git/fetch-throttle', () => ({ fetchIfStale: () => fetchIfStaleMock() }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));
vi.mock('../../src/shared/git/git-utils', () => ({ resolveProjectRoot: vi.fn((projectPath: string) => projectPath) }));

const adapters = new Map<string, Record<string, unknown>>();
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    get: (name: string) => adapters.get(name),
    getOrThrow: (name: string) => {
      const adapter = adapters.get(name);
      if (!adapter) throw new Error(`no adapter ${name}`);
      return adapter;
    },
  },
}));

import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { setAccountService, type AccountService } from '../../src/main/accounts/account-service';
import { CursorAdapter } from '../../src/main/agent/adapters/cursor';
import { registerTransientSessionHandlers, startCommandTerminal } from '../../src/main/ipc/handlers/transient-sessions';
import { trackFeatureUsed } from '../../src/main/analytics/usage';
import { IPC } from '../../src/shared/ipc-channels';
import { serializeCliTarget } from '../../src/main/agent/shared/cli-target';
import type { SessionIdCreation, SpawnTransientSessionInput } from '../../src/shared/types';

const PROJECT_ROOT = 'C:/Users/dev/proj';

/**
 * `distro` installs the adapter's CLI in that WSL distro: it declares WSL
 * support and detects at the distro's own path, which resolves a target.
 * Without it the CLI is on this machine and resolves none.
 */
function makeAdapter(name: string, options: { resumable: boolean; distro?: string }) {
  return {
    name,
    displayName: name,
    supportsCallerSessionId: options.resumable,
    ...(options.distro ? { supportsWslCli: true } : {}),
    detect: vi.fn(async () => ({
      found: true,
      path: options.distro ? `\\\\wsl.localhost\\${options.distro}\\home\\dev\\.local\\bin\\${name}` : `/mock/${name}`,
      version: '1.0.0',
    })),
    ensureTrust: vi.fn(async () => undefined),
    buildCommand: vi.fn(() => name),
  };
}

/** A history row's `cli_target` for a CLI that ran in `distro`, as the session layer writes it. */
function storedDistroTarget(distro: string): string {
  const serialized = serializeCliTarget({
    kind: 'wsl',
    distro,
    homeLinux: '/home/dev',
    homeUnc: `\\\\wsl.localhost\\${distro}\\home\\dev`,
    uncRoot: `\\\\wsl.localhost\\${distro}`,
  });
  if (!serialized) throw new Error('serializeCliTarget gave no JSON for a distro target');
  return serialized;
}

function createContext(
  history: Record<string, { agent_name: string; label: string | null; cli_target?: string | null; named_by_user?: number; model?: string | null; effort?: string | null }>,
  options: { alreadyOpen?: boolean; transcriptGone?: boolean } = {},
) {
  return {
    currentProjectId: 'proj-1',
    projectRepo: {
      getById: vi.fn(() => ({ id: 'proj-1', path: PROJECT_ROOT, default_agent: 'codex', default_model: null, default_effort: null })),
    },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        agent: { cliPaths: {}, permissionMode: 'default' },
        git: { worktreesEnabled: false, defaultBaseBranch: 'main' },
        mcpServer: { enabled: false },
      })),
    },
    boardConfigManager: { getDefaultBaseBranchForPath: vi.fn(() => undefined) },
    mcpServerHandle: null,
    commandTerminalHistory: {
      find: vi.fn((_projectId: string, agentSessionId: string) => {
        const row = history[agentSessionId];
        return row ? { agent_session_id: agentSessionId, cwd: PROJECT_ROOT, ...row } : null;
      }),
      conversationAvailable: vi.fn(async () => options.transcriptGone !== true),
      claimResume: vi.fn(() => options.alreadyOpen !== true),
      settleResume: vi.fn(),
      recordRuntimeSettings: vi.fn(),
      list: vi.fn(async () => [{ agentSessionId: 'conversation-a' }]),
    },
    sessionManager: {
      spawn: vi.fn(async () => ({ id: 'session-1', status: 'running' })),
      getShell: vi.fn(async () => 'bash'),
      listSessions: vi.fn(() => []),
      setCommandTerminalLabel: vi.fn(() => true),
      renameCommandTerminal: vi.fn(() => true),
      endCommandTerminal: vi.fn(),
      emit: vi.fn(),
    },
  };
}

async function spawn(context: ReturnType<typeof createContext>, input: SpawnTransientSessionInput): Promise<unknown> {
  registerTransientSessionHandlers(context as never);
  const handler = capturedHandlers.get(IPC.SESSION_SPAWN_TRANSIENT)!;
  return handler(null, input);
}

describe('startCommandTerminal: resuming an earlier conversation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    adapters.clear();
    adapters.set('claude', makeAdapter('claude', { resumable: true }));
    adapters.set('codex', makeAdapter('codex', { resumable: true }));
    adapters.set('aider', makeAdapter('aider', { resumable: false }));
  });

  it("runs the conversation's own agent through its resume, keeps the name, and never checks out", async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: 'Fix the flaky drag test' } });
    const result = await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

    const claude = adapters.get('claude')!;
    expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
    expect(adapters.get('codex')!.buildCommand).not.toHaveBeenCalled();
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      agentSessionId: 'conversation-a',
      resuming: true,
      hasUserInput: true,
      commandTerminalSlot: 'slot-2',
      commandTerminalBranch: 'feature/drag',
    }));
    expect(context.sessionManager.setCommandTerminalLabel).toHaveBeenCalledWith('session-1', 'Fix the flaky drag test');
    expect(fetchIfStaleMock).not.toHaveBeenCalled();
    expect(gitCheckoutMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ slot: 'slot-2', branch: 'feature/drag' });
    // The conversation is claimed before the spawn and handed to its terminal after.
    expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledWith('proj-1', 'conversation-a');
    expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', 'session-1');
  });

  // Task #1070. Red: dropping the 4th argument of resolveSpawnAccount fails the first case; handing
  // it without a resume (dropping the resumeAgentSessionId guard) fails the second.
  describe('the conversation handed to the account service', () => {
    const resolveForSpawn = vi.fn(async () => null);

    beforeEach(() => {
      setAccountService({ resolveForSpawn } as unknown as AccountService);
    });
    afterEach(() => {
      setAccountService(null);
    });

    it('passes the resumed conversation and the project root on a resume', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

      expect(resolveForSpawn).toHaveBeenCalledTimes(1);
      expect((resolveForSpawn.mock.calls[0] as unknown[])[0]).toBe('claude');
      expect((resolveForSpawn.mock.calls[0] as unknown[])[3]).toEqual({ agentSessionId: 'conversation-a', cwd: PROJECT_ROOT });
    });

    it('passes no conversation on a fresh start', async () => {
      const context = createContext({});
      await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

      expect(resolveForSpawn).toHaveBeenCalledTimes(1);
      expect((resolveForSpawn.mock.calls[0] as unknown[])[3]).toBeUndefined();
    });
  });

  // Task #1200: a running terminal moved to another account restarts in its own slot, on its own
  // conversation, tag and grid, on the account named, and only once its old agent has exited.
  describe('restartCommandTerminalOn', () => {
    const resolveForSpawn = vi.fn(async (agent: string, accountId?: string | null) => ({ id: accountId ?? 'top', agent, kind: 'folder', env: {} }));
    let exitAgent: () => void = () => undefined;

    beforeEach(() => {
      setAccountService({ resolveForSpawn } as unknown as AccountService);
    });
    afterEach(() => {
      setAccountService(null);
    });

    function movingContext() {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: 'Fix the flaky drag test' } });
      const running = {
        id: 'old-session', taskId: 'terminal-tag', projectId: 'proj-1', transient: true, status: 'running',
        commandTerminalSlot: 'slot-2', agentSessionId: 'conversation-a', hasUserInput: true,
      };
      const order: string[] = [];
      const exited = new Promise<void>((resolve) => { exitAgent = resolve; });
      Object.assign(context.sessionManager, {
        getSession: vi.fn((id: string) => (id === running.id ? running : undefined)),
        getSessionAgentName: vi.fn(() => 'claude'),
        getLastDesktopDimensions: vi.fn(() => ({ cols: 132, rows: 40 })),
        getDimensions: vi.fn(() => ({ cols: 80, rows: 24 })),
        awaitExit: vi.fn(() => exited.then(() => { order.push('exited'); })),
        endCommandTerminal: vi.fn(() => { order.push('ended'); return 'ended'; }),
        spawn: vi.fn(async (input: { accountId: string | null }) => { order.push('spawned'); return { id: 'new-session', status: 'running', accountId: input.accountId }; }),
      });
      return { context, order, running };
    }

    it('ends the terminal as a respawn, waits for its agent, and resumes it in its slot on the account', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order } = movingContext();
      const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', 'Continue.', () => true);
      await vi.waitFor(() => expect(order).toEqual(['ended']));
      exitAgent();
      expect(await restarting).toBe('moved');

      expect(order).toEqual(['ended', 'exited', 'spawned']);
      expect(context.sessionManager.endCommandTerminal).toHaveBeenCalledWith('old-session', { respawn: true });
      expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledWith('proj-1', 'conversation-a');
      expect(resolveForSpawn.mock.calls.at(-1)?.[1]).toBe('account-2');
      const claude = adapters.get('claude')!;
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true, prompt: 'Continue.', taskId: 'terminal-tag' }));
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
        commandTerminalSlot: 'slot-2', cols: undefined, restoredGrid: { cols: 132, rows: 40 }, openingPrompt: 'command_line', startPath: 'resume',
      }));
    });

    // Task #1248: the account notice rides restartCommandTerminalOn -> startAgain -> startCommandTerminal
    // -> buildCommand. Red: dropping it at any hop fails the first case; spreading an undefined one
    // unconditionally fails the second (the key must be absent).
    it('hands the account notice to the resumed agent as sessionStartContext', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context } = movingContext();
      const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', 'Continue.', () => true, 'moved to account Work');
      exitAgent();
      expect(await restarting).toBe('moved');

      const claude = adapters.get('claude')!;
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionStartContext: 'moved to account Work' }));
    });

    it('leaves sessionStartContext off the options when the move gives none', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context } = movingContext();
      const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', 'Continue.', () => true);
      exitAgent();
      expect(await restarting).toBe('moved');

      const claude = adapters.get('claude')!;
      const options = (claude.buildCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect('sessionStartContext' in options).toBe(false);
    });

    it('stops nothing when the terminal left its safe point', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order } = movingContext();
      expect(await restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => false)).toBe('deferred');
      expect(order).toEqual([]);
    });

    it('waits on a terminal nobody has used yet: its history row goes with its end, so nothing would resume', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order, running } = movingContext();
      running.hasUserInput = false;
      expect(await restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true)).toBe('deferred');
      expect(order).toEqual([]);
    });

    it('ends nothing when the conversation has no history row to resume', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order } = movingContext();
      context.commandTerminalHistory.find.mockReturnValue(null);
      expect(await restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true)).toBe('failed');
      expect(order).toEqual([]);
    });

    it('holds the slot while the old agent exits, so another start cannot take it', async () => {
      const { restartCommandTerminalOn, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order } = movingContext();
      const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
      await vi.waitFor(() => expect(order).toEqual(['ended']));
      expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(true);
      exitAgent();
      expect(await restarting).toBe('moved');
      expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
    });

    it('leaves a terminal whose agent cannot resume a conversation by id where it is', async () => {
      const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
      const { context, order } = movingContext();
      Object.assign(context.sessionManager, { getSessionAgentName: vi.fn(() => 'aider') });
      expect(await restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true)).toBe('failed');
      expect(order).toEqual([]);
    });

    // The gap between the end and the new start: the old agent is still exiting, the conversation
    // and the slot are held by the move, and every way the move gives up hands both back.
    describe('the gap after the end', () => {
      /** A claim ledger like the real history's: a second claim of an open conversation is refused. */
      function withClaimLedger(context: ReturnType<typeof movingContext>['context']): Set<string> {
        const claimed = new Set<string>();
        context.commandTerminalHistory.claimResume.mockImplementation((_projectId: string, agentSessionId: string) => {
          if (claimed.has(agentSessionId)) return false;
          claimed.add(agentSessionId);
          return true;
        });
        context.commandTerminalHistory.settleResume.mockImplementation((_projectId: string, agentSessionId: string, sessionId: string | null) => {
          // A start that landed hands the claim to its terminal; a give-up frees it.
          if (sessionId === null) claimed.delete(agentSessionId);
        });
        return claimed;
      }

      it('claims the conversation in the same tick as the end, so an Earlier resume cannot take it while the old agent exits', async () => {
        const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order } = movingContext();
        withClaimLedger(context);
        const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
        await vi.waitFor(() => expect(order).toEqual(['ended']));

        // Still waiting on the old agent's exit: another caller's claim is refused.
        expect(context.sessionManager.awaitExit).toHaveBeenCalledTimes(1);
        expect(context.commandTerminalHistory.claimResume('proj-1', 'conversation-a')).toBe(false);

        exitAgent();
        expect(await restarting).toBe('moved');
      });

      it('fails and hands the conversation back when the slot cannot be held after the end', async () => {
        const { restartCommandTerminalOn, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { MAX_COMMAND_TERMINALS } = await import('../../src/shared/command-terminal/command-terminal-name');
        const { context, order } = movingContext();
        withClaimLedger(context);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        // Other starts in flight hold every place, so the freed slot cannot be reserved again.
        context.sessionManager.listSessions.mockReturnValue(
          Array.from({ length: MAX_COMMAND_TERMINALS }, (_unused, index) => ({
            id: `other-${index}`, projectId: 'proj-1', transient: true, status: 'running', commandTerminalSlot: `other-slot-${index}`,
          })) as never,
        );

        expect(await restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true)).toBe('failed');

        expect(order).toEqual(['ended']);
        expect(context.sessionManager.spawn).not.toHaveBeenCalled();
        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
        expect(context.commandTerminalHistory.claimResume('proj-1', 'conversation-a')).toBe(true);
        warn.mockRestore();
      });

      it.each([
        ['the project is gone (unknown-project)', (context: ReturnType<typeof movingContext>['context']) => {
          context.projectRepo.getById.mockReturnValue(null as never);
        }],
        ['the spawn throws', (context: ReturnType<typeof movingContext>['context']) => {
          context.sessionManager.spawn.mockRejectedValue(new Error('spawn exploded'));
        }],
      ])('fails, frees the slot and hands the conversation back when the start throws after the end: %s', async (_name, breakStart) => {
        const { restartCommandTerminalOn, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order } = movingContext();
        withClaimLedger(context);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        breakStart(context);
        const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
        await vi.waitFor(() => expect(order).toEqual(['ended']));
        exitAgent();

        expect(await restarting).toBe('failed');

        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
        expect(context.commandTerminalHistory.claimResume('proj-1', 'conversation-a')).toBe(true);
        warn.mockRestore();
      });

      it('fails when the terminal that started is on another account than the one asked for', async () => {
        const { restartCommandTerminalOn } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order } = movingContext();
        // The account service answers with a different account than the one named.
        resolveForSpawn.mockImplementationOnce(async (agent: string) => ({ id: 'account-other', agent, kind: 'folder', env: {} }));
        const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
        await vi.waitFor(() => expect(order).toEqual(['ended']));
        exitAgent();

        expect(await restarting).toBe('failed');
        expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'account-other' }));
      });

      it('starts no terminal when a Stop reaches the move in the gap, and gives the slot and the conversation back', async () => {
        const { restartCommandTerminalOn, stopCommandTerminalMove, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order } = movingContext();
        withClaimLedger(context);
        // No move holds an id nobody ended.
        expect(stopCommandTerminalMove('old-session')).toBe(false);
        const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
        await vi.waitFor(() => expect(order).toEqual(['ended']));
        // The move registers its hold after it takes the slot, so wait for it.
        await vi.waitFor(() => expect(stopCommandTerminalMove('old-session')).toBe(true));

        exitAgent();
        expect(await restarting).toBe('failed');

        expect(context.sessionManager.spawn).not.toHaveBeenCalled();
        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
        expect(context.commandTerminalHistory.claimResume('proj-1', 'conversation-a')).toBe(true);
        // The move is over, so the id is no longer held.
        expect(stopCommandTerminalMove('old-session')).toBe(false);
      });

      it('stops the move when the kill-transient handler is asked to end the id the move already ended', async () => {
        const { restartCommandTerminalOn, registerTransientSessionHandlers: registerHandlers, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order } = movingContext();
        withClaimLedger(context);
        // The move's own end finds the row; a Stop that follows finds none, as the real registry answers.
        context.sessionManager.endCommandTerminal
          .mockImplementationOnce(() => { order.push('ended'); return 'ended'; })
          .mockImplementation(() => 'not-found');
        registerHandlers(context as never);
        const killHandler = capturedHandlers.get(IPC.SESSION_KILL_TRANSIENT)!;
        const restarting = restartCommandTerminalOn(context as never, 'old-session', 'account-2', undefined, () => true);
        await vi.waitFor(() => expect(order).toEqual(['ended']));

        expect(() => killHandler(null, 'old-session')).not.toThrow();

        exitAgent();
        expect(await restarting).toBe('failed');
        expect(context.sessionManager.spawn).not.toHaveBeenCalled();
        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
        expect(context.commandTerminalHistory.claimResume('proj-1', 'conversation-a')).toBe(true);
      });
    });

    // What an end may lose: a used terminal with no conversation id yet, or none the agent can resume,
    // is never ended. Red-green: answering 'unused' for a missing agentSessionId fails the second case.
    describe('commandTerminalRestartability', () => {
      it.each([
        ['nobody typed into it', 'unused', (running: ReturnType<typeof movingContext>['running']) => { running.hasUserInput = false; }],
        ['it is used but its agent has not reported the conversation id yet', 'unresumable', (running: ReturnType<typeof movingContext>['running']) => { Object.assign(running, { agentSessionId: null }); }],
        ['it is not running', 'unresumable', (running: ReturnType<typeof movingContext>['running']) => { running.status = 'exited'; }],
        ['it has no slot to come back to', 'unresumable', (running: ReturnType<typeof movingContext>['running']) => { Object.assign(running, { commandTerminalSlot: undefined }); }],
        ['everything holds', 'restart', () => undefined],
      ])('answers for a terminal when %s', async (_name, expected, adjust) => {
        const { commandTerminalRestartability } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, running } = movingContext();
        adjust(running);
        expect(commandTerminalRestartability(context as never, 'old-session')).toBe(expected);
      });

      it('is unresumable when its agent cannot resume by id, or the conversation has no history row', async () => {
        const { commandTerminalRestartability } = await import('../../src/main/ipc/handlers/transient-sessions');
        const first = movingContext();
        Object.assign(first.context.sessionManager, { getSessionAgentName: vi.fn(() => 'aider') });
        expect(commandTerminalRestartability(first.context as never, 'old-session')).toBe('unresumable');

        const second = movingContext();
        second.context.commandTerminalHistory.find.mockReturnValue(null);
        expect(commandTerminalRestartability(second.context as never, 'old-session')).toBe('unresumable');
      });

      it('is unresumable for a session that does not exist', async () => {
        const { commandTerminalRestartability } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context } = movingContext();
        expect(commandTerminalRestartability(context as never, 'no-such-session')).toBe('unresumable');
      });
    });

    describe('endCommandTerminalForRestart', () => {
      it('defers, never fails, a used terminal whose conversation id is still to come, and ends nothing', async () => {
        const { endCommandTerminalForRestart } = await import('../../src/main/ipc/handlers/transient-sessions');
        const { context, order, running } = movingContext();
        Object.assign(running, { agentSessionId: null });
        expect(endCommandTerminalForRestart(context as never, 'old-session', () => true)).toBe('deferred');
        expect(order).toEqual([]);
        expect(context.sessionManager.endCommandTerminal).not.toHaveBeenCalled();
      });

      async function endForRestart() {
        const { endCommandTerminalForRestart, isCommandTerminalSlotStarting } = await import('../../src/main/ipc/handlers/transient-sessions');
        const fixture = movingContext();
        const ended = endCommandTerminalForRestart(fixture.context as never, 'old-session', () => true);
        if (typeof ended === 'string') throw new Error(`expected an ended terminal, got ${ended}`);
        return { ...fixture, ended, isCommandTerminalSlotStarting };
      }

      function givenUpCount(context: ReturnType<typeof movingContext>['context']): number {
        return context.commandTerminalHistory.settleResume.mock.calls.filter((call) => (call as unknown[])[2] === null).length;
      }

      it('gives the slot and the conversation back once however often giveUp is called, and starts nothing after', async () => {
        const { context, ended, isCommandTerminalSlotStarting } = await endForRestart();
        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(true);

        ended.giveUp();
        ended.giveUp();

        expect(isCommandTerminalSlotStarting('proj-1', 'slot-2')).toBe(false);
        expect(givenUpCount(context)).toBe(1);
        expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', null);

        exitAgent();
        expect(await ended.startAgain({})).toBeNull();
        expect(context.sessionManager.spawn).not.toHaveBeenCalled();
        expect(givenUpCount(context)).toBe(1);
      });

      // Red-green: dropping `if (settled) return null;` after `await exited` starts a terminal.
      it('starts no terminal when giveUp lands while startAgain waits on the old agent', async () => {
        const { context, ended, order } = await endForRestart();
        const starting = ended.startAgain({});
        ended.giveUp();
        exitAgent();

        expect(await starting).toBeNull();
        expect(order).toEqual(['ended', 'exited']);
        expect(context.sessionManager.spawn).not.toHaveBeenCalled();
        expect(givenUpCount(context)).toBe(1);
      });

      it('starts the conversation again on no account and with no prompt when it is given neither', async () => {
        const { context, ended } = await endForRestart();
        exitAgent();

        const started = await ended.startAgain({});

        expect(started).toMatchObject({ sessionId: 'new-session' });
        // No account named: the spawn asks the account service for none, and the start is a recovery, not a move.
        expect(resolveForSpawn.mock.calls.at(-1)?.[1]).toBeUndefined();
        expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ startPath: 'startup_recovery' }));
        expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
        expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.not.objectContaining({ prompt: expect.anything() }));
      });
    });
  });

  it("resumes a row a user named as a user's name, so a suggestion never replaces it", async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: 'My rail fix', named_by_user: 1 } });
    await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });
    expect(context.sessionManager.renameCommandTerminal).toHaveBeenCalledWith('session-1', 'My rail fix');
    expect(context.sessionManager.setCommandTerminalLabel).not.toHaveBeenCalled();
  });

  it('resumes a row a user cleared as a clear, so the namer stays off with no name to seed', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, named_by_user: 1 } });
    await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });
    expect(context.sessionManager.renameCommandTerminal).toHaveBeenCalledWith('session-1', null);
  });

  it('leaves a row nobody named to the namer', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, named_by_user: 0 } });
    await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });
    expect(context.sessionManager.renameCommandTerminal).not.toHaveBeenCalled();
    expect(context.sessionManager.setCommandTerminalLabel).not.toHaveBeenCalled();
  });

  it('refuses a conversation another terminal holds with conversation-open and spawns nothing', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } }, { alreadyOpen: true });
    await expect(spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }))
      .rejects.toMatchObject({ code: 'conversation-open' });
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    expect(context.commandTerminalHistory.settleResume).not.toHaveBeenCalled();
  });

  it('frees the claim when the resumed shell does not start', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
    context.sessionManager.spawn.mockResolvedValueOnce({ id: 'session-1', status: 'exited' });
    await expect(spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }))
      .rejects.toMatchObject({ code: 'spawn-failed' });
    expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', null);
  });

  it('starts a resume on the model and effort the conversation last set, and keeps them for a /clear', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, model: 'opus', effort: 'xhigh' } });
    await spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' });
    expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ model: 'opus', effort: 'xhigh' }));
    expect(context.commandTerminalHistory.recordRuntimeSettings).toHaveBeenCalledWith('session-1', { model: 'opus', effort: 'xhigh' });
  });

  it('falls back to the project default for a conversation that set no model', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
    context.projectRepo.getById.mockReturnValue({ id: 'proj-1', path: PROJECT_ROOT, default_agent: 'codex', default_model: 'sonnet' as never, default_effort: 'low' as never });
    await spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' });
    expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ model: 'sonnet', effort: 'low' }));
  });

  describe('a restart restoring a terminal', () => {
    const restore = { processTag: 'saved-tag', grid: { cols: 180, rows: 44 } };

    it('takes the claim its pass already holds as its own, and still settles it', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } }, { alreadyOpen: true });
      await startCommandTerminal(context as never, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' }, restore);
      expect(context.commandTerminalHistory.claimResume).not.toHaveBeenCalled();
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ commandTerminalSlot: 'slot-2' }));
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', 'session-1');
    });

    it('runs under its saved tag and grid, with the directory named by the new session', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      await startCommandTerminal(context as never, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }, restore);
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
        taskId: 'saved-tag',
        id: 'mock-transient-task-id',
        restoredGrid: { cols: 180, rows: 44 },
      }));
      expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ taskProcessTag: 'saved-tag' }));
      const { statusOutputPath } = vi.mocked(context.sessionManager.spawn).mock.calls[0][0 as never] as unknown as { statusOutputPath: string };
      expect(path.basename(path.dirname(statusOutputPath))).toBe('mock-transient-task-id');
    });

    it('takes a new tag when the row saved none', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      vi.mocked(uuidv4).mockReturnValueOnce('new-tag' as never);
      await startCommandTerminal(context as never, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }, { processTag: null, grid: null });
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'new-tag' }));
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ restoredGrid: expect.anything() }));
    });

    it('counts as nobody using the feature', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      await startCommandTerminal(context as never, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }, restore);
      expect(trackFeatureUsed).not.toHaveBeenCalled();
    });

    it('an Earlier resume still counts, and neither IPC nor a phone can pass a restore', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      await spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a', processTag: 'forged', grid: { cols: 1, rows: 1 } } as SpawnTransientSessionInput);
      expect(trackFeatureUsed).toHaveBeenCalledWith('command_terminal');
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ taskId: 'forged' }));
    });
  });

  it('starts fresh on the project default when no resume is asked for', async () => {
    const context = createContext({});
    await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });
    const codex = adapters.get('codex')!;
    expect(codex.buildCommand).toHaveBeenCalledWith(expect.not.objectContaining({ resume: true }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ hasUserInput: true }));
    expect(context.sessionManager.setCommandTerminalLabel).not.toHaveBeenCalled();
  });

  it.each([
    ['a conversation with no record', {}],
    ["one whose agent cannot resume by id", { 'conversation-a': { agent_name: 'aider', label: null } }],
  ])('refuses %s with conversation-gone and spawns nothing', async (_name, history) => {
    const context = createContext(history);
    await expect(spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }))
      .rejects.toMatchObject({ code: 'conversation-gone' });
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();
  });

  it('refuses a conversation whose transcript the agent purged since the list with conversation-gone, before claiming it', async () => {
    const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } }, { transcriptGone: true });
    await expect(spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }))
      .rejects.toMatchObject({ code: 'conversation-gone' });
    expect(context.commandTerminalHistory.conversationAvailable).toHaveBeenCalledWith(expect.objectContaining({ agent_session_id: 'conversation-a' }));
    expect(context.commandTerminalHistory.claimResume).not.toHaveBeenCalled();
    expect(context.sessionManager.spawn).not.toHaveBeenCalled();
  });

  // `/bg` moves a terminal's conversation into the agent CLI's own background
  // session, which a quit leaves running. A resume beside it would put a second
  // process on the conversation, so it is stopped first, on the agent's files
  // alone, and the resume names the id a `--resume` reaches.
  describe("a conversation in the agent CLI's own background session", () => {
    function withBackgroundSupport(options: { inBackground: boolean; resolvesTo?: string; distro?: string }, order: string[] = []) {
      const claude = makeAdapter('claude', { resumable: true, distro: options.distro });
      Object.assign(claude, {
        // The row is the background session itself when the files show one.
        backgroundSessionOf: vi.fn(async ({ agentSessionId }: { agentSessionId: string }) => {
          order.push('check');
          return options.inBackground ? agentSessionId : null;
        }),
        stopBackgroundSession: vi.fn(async () => { order.push('stop'); return true; }),
        resolveResumableSessionId: vi.fn(async ({ agentSessionId }: { agentSessionId: string }) => {
          order.push('resolve');
          return options.resolvesTo ?? agentSessionId;
        }),
      });
      claude.ensureTrust.mockImplementation(async () => { order.push('trust'); });
      adapters.set('claude', claude);
      return claude as typeof claude & {
        backgroundSessionOf: ReturnType<typeof vi.fn>;
        stopBackgroundSession: ReturnType<typeof vi.fn>;
        resolveResumableSessionId: ReturnType<typeof vi.fn>;
      };
    }

    it('stops it before the spawn and resumes the conversation it continued, claiming that one too', async () => {
      const order: string[] = [];
      const claude = withBackgroundSupport({ inBackground: true, resolvesTo: 'conversation-before-bg' }, order);
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: 'Fix the flaky drag test' } });

      await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

      expect(claude.backgroundSessionOf).toHaveBeenCalledWith({ agentSessionId: 'conversation-a', cwd: PROJECT_ROOT, place: null });
      expect(claude.stopBackgroundSession).toHaveBeenCalledWith({ agentSessionId: 'conversation-a', cliPath: '/mock/claude' });
      // Settled before anything is built for the spawn.
      expect(order).toEqual(['check', 'stop', 'resolve', 'trust']);
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-before-bg', resume: true }));
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'conversation-before-bg', resuming: true }));
      expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledWith('proj-1', 'conversation-a');
      expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledWith('proj-1', 'conversation-before-bg');
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', 'session-1');
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-before-bg', 'session-1');
    });

    // A conversation of a CLI that ran in a WSL distro keeps its transcripts in
    // that distro's home. The place the resume resolved for the CLI goes to both
    // reads, or each looks in this machine's folder, finds no transcript, and
    // the background session keeps running beside the resume. Red-green: handing
    // either read no place (null) fails the matching assertion below.
    it('hands the background check and the resumable-id lookup the distro its CLI resolved to', async () => {
      const claude = withBackgroundSupport({ inBackground: true, resolvesTo: 'conversation-before-bg', distro: 'Ubuntu' });
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, cli_target: storedDistroTarget('Ubuntu') } });

      await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

      const distroPlace = expect.objectContaining({
        kind: 'wsl',
        distro: 'Ubuntu',
        facts: expect.objectContaining({
          homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
          uncRoot: '\\\\wsl.localhost\\Ubuntu',
        }),
      });
      expect(claude.backgroundSessionOf).toHaveBeenCalledTimes(1);
      expect(claude.backgroundSessionOf).toHaveBeenCalledWith({ agentSessionId: 'conversation-a', cwd: PROJECT_ROOT, place: distroPlace });
      expect(claude.resolveResumableSessionId).toHaveBeenCalledTimes(1);
      expect(claude.resolveResumableSessionId).toHaveBeenCalledWith({ agentSessionId: 'conversation-a', cwd: PROJECT_ROOT, place: distroPlace });
      // The resume is the one the lookup named, so the settled id reached the spawn.
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'conversation-before-bg',
        resume: true,
        cliTarget: expect.objectContaining({ kind: 'wsl', distro: 'Ubuntu' }),
      }));
    });

    it('runs no CLI for a conversation that never moved into one', async () => {
      const claude = withBackgroundSupport({ inBackground: false, resolvesTo: 'conversation-before-bg' });
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });

      await spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' });

      expect(claude.backgroundSessionOf).toHaveBeenCalled();
      expect(claude.stopBackgroundSession).not.toHaveBeenCalled();
      expect(claude.resolveResumableSessionId).not.toHaveBeenCalled();
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
      expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledTimes(1);
    });

    it('leaves the background session the row moved into running while a live terminal holds it, and resumes the row', async () => {
      const claude = withBackgroundSupport({ inBackground: false });
      claude.backgroundSessionOf.mockImplementation(async () => 'background-held-live');
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      context.sessionManager.listSessions.mockReturnValue([{ id: 'terminal-1', agentSessionId: 'background-held-live', status: 'running' }] as never);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' });

      expect(claude.stopBackgroundSession).not.toHaveBeenCalled();
      expect(claude.resolveResumableSessionId).not.toHaveBeenCalled();
      expect(claude.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
      logSpy.mockRestore();
    });

    it('refuses with conversation-open when another terminal holds the conversation it continued, and hands both claims back', async () => {
      withBackgroundSupport({ inBackground: true, resolvesTo: 'conversation-before-bg' });
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null } });
      context.commandTerminalHistory.claimResume.mockImplementation((_projectId: string, agentSessionId: string) => agentSessionId === 'conversation-a');

      await expect(spawn(context, { projectId: 'proj-1', resumeAgentSessionId: 'conversation-a' }))
        .rejects.toMatchObject({ code: 'conversation-open' });

      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', null);
      expect(context.commandTerminalHistory.settleResume).not.toHaveBeenCalledWith('proj-1', 'conversation-before-bg', expect.anything());
    });
  });

  // A conversation is kept in the home of the place its CLI ran in. A CLI path
  // moved into, out of, or between distros since then would be handed a
  // `--resume` it cannot find. Red-green: dropping the `isSameCliPlace` check
  // lets each refusal below through to a spawn; comparing the stored JSON text
  // to the target (a string against an object) refuses the same-place cases.
  describe('where the conversation ran', () => {
    it.each([
      ['a conversation that ran in a distro, now on a CLI on this machine', { cli_target: storedDistroTarget('Ubuntu') }, undefined],
      ['a conversation from this machine (cli_target null), now on a CLI in a distro', { cli_target: null }, 'Ubuntu'],
      ['a conversation from before cli_target was kept, now on a CLI in a distro', {}, 'Ubuntu'],
      ['a conversation that ran in one distro, now on a CLI in another', { cli_target: storedDistroTarget('Ubuntu') }, 'Debian'],
    ])('refuses %s with conversation-gone, releases the claim and spawns nothing', async (_name, place, cliDistro) => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, ...place } });
      adapters.set('claude', makeAdapter('claude', { resumable: true, distro: cliDistro }));

      await expect(spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' }))
        .rejects.toMatchObject({ name: 'CommandTerminalStartError', code: 'conversation-gone' });

      // Claimed before the check, so the refusal has to hand it back.
      expect(context.commandTerminalHistory.claimResume).toHaveBeenCalledWith('proj-1', 'conversation-a');
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', null);
      expect(adapters.get('claude')!.buildCommand).not.toHaveBeenCalled();
      expect(context.sessionManager.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ['Ubuntu', 'Ubuntu'],
      ['Ubuntu', 'ubuntu'],
    ])('resumes a conversation that ran in %s on a CLI in %s, in that distro\'s shell', async (storedDistro, cliDistro) => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, cli_target: storedDistroTarget(storedDistro) } });
      adapters.set('claude', makeAdapter('claude', { resumable: true, distro: cliDistro }));

      await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

      expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'conversation-a',
        resume: true,
        cliTarget: expect.objectContaining({ kind: 'wsl', distro: cliDistro }),
      }));
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
        agentSessionId: 'conversation-a',
        resuming: true,
        shell: `wsl -d ${cliDistro}`,
      }));
      expect(context.commandTerminalHistory.settleResume).toHaveBeenCalledWith('proj-1', 'conversation-a', 'session-1');
    });

    it('resumes a conversation from this machine (cli_target null) on a CLI on this machine', async () => {
      const context = createContext({ 'conversation-a': { agent_name: 'claude', label: null, cli_target: null } });

      await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

      expect(adapters.get('claude')!.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
      expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'conversation-a', resuming: true }));
    });

    it('does not check the place for a start that resumes nothing', async () => {
      // A fresh start on a CLI in a distro has no earlier conversation to be elsewhere.
      const context = createContext({});
      adapters.set('codex', makeAdapter('codex', { resumable: true, distro: 'Ubuntu' }));

      await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

      expect(context.sessionManager.spawn).toHaveBeenCalled();
    });
  });
});

describe('startCommandTerminal: the conversation a fresh start opens', () => {
  // A CLI that cannot take an id Kangentic chose but can create an empty chat
  // (Cursor's session screen) gets one created before launch. The launch opens
  // it, the session row carries it from the start, and an `agent-session-id`
  // is announced once the row exists, because the print stream will not report
  // an id the chat already has. Earlier conversations record a session when it
  // reports its id, so without that announcement this terminal is never
  // recorded.
  //
  // Red-green:
  // - Dropping the `emit` after the spawn fails the first case.
  // - Dropping `agentSessionId` from the spawn input (conversationSessionFields)
  //   or `{ sessionId, resume: false }` from the command options
  //   (conversationCommandOptions) fails the first case.
  // - Dropping `resume ||` from the guard before the helper makes a resume ask
  //   for a chat (and hand the CLI the new id instead of the resumed one).
  // - Dropping `|| adapter.supportsCallerSessionId` makes the helper mint an id
  //   for a CLI that reports its own after launch, which fails the caller-id case.
  // - Skipping the helper's reportsLaunchSessionId gate fails the print-launch case.
  function makeChatAdapter(
    name: string,
    options: { supportsCallerSessionId?: boolean; reportsLaunchSession?: boolean; chat?: string | null } = {},
  ) {
    const chat = options.chat === undefined ? 'chat-created' : options.chat;
    return {
      ...makeAdapter(name, { resumable: options.supportsCallerSessionId === true }),
      createSessionId: vi.fn(async (_cliPath: string, _workingDirectory: string): Promise<SessionIdCreation> => (
        chat ? { agentSessionId: chat, outcome: 'ok' } : { agentSessionId: null, outcome: 'no_id' }
      )),
      reportsLaunchSessionId: vi.fn((_launch: { permissionMode: string; nonInteractive?: boolean }): boolean => options.reportsLaunchSession === true),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    adapters.clear();
  });

  it('creates a chat at the project root, opens it fresh, seeds it on the row, and announces it once the row exists', async () => {
    const adapter = makeChatAdapter('codex');
    adapters.set('codex', adapter);
    const context = createContext({});

    await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(adapter.createSessionId).toHaveBeenCalledTimes(1);
    expect(adapter.createSessionId).toHaveBeenCalledWith('/mock/codex', PROJECT_ROOT);
    // The launch is asked with the resolved permission mode and no
    // nonInteractive flag: a Command Terminal is always the session screen.
    expect(adapter.reportsLaunchSessionId).toHaveBeenCalledTimes(1);
    const launch = adapter.reportsLaunchSessionId.mock.calls[0][0];
    expect(launch.permissionMode).toBe('default');
    expect(launch.nonInteractive).toBeUndefined();

    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'chat-created', resume: false }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'chat-created', sessionIdCreation: 'ok' }));
    // A fresh chat is not a resumed, already-used terminal.
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ resuming: true }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ hasUserInput: true }));

    expect(context.sessionManager.emit).toHaveBeenCalledTimes(1);
    expect(context.sessionManager.emit).toHaveBeenCalledWith('agent-session-id', 'session-1', 'mock-transient-task-id', 'proj-1', 'chat-created');

    // The chat exists before the command that opens it is built, and the id is
    // announced only after the spawn put the row in the registry.
    expect(adapter.createSessionId.mock.invocationCallOrder[0]).toBeLessThan(adapter.buildCommand.mock.invocationCallOrder[0]);
    expect(context.sessionManager.spawn.mock.invocationCallOrder[0]).toBeLessThan(context.sessionManager.emit.mock.invocationCallOrder[0]);
  });

  // Sentry DESKTOP-45: a Command Terminal never carries a prompt, so a Cursor in
  // a mode it runs as a print turn has nothing to print and opens its session
  // screen, which prints no id. Cursor's own decision answers, not a stub of it.
  it.each(['bypassPermissions', 'dontAsk', 'auto'] as const)('creates and opens a chat for a Cursor terminal in %s, so it can be resumed from Earlier', async (permissionMode) => {
    const cursor = new CursorAdapter();
    const adapter = { ...makeChatAdapter('codex'), reportsLaunchSessionId: vi.fn(cursor.reportsLaunchSessionId.bind(cursor)) };
    adapters.set('codex', adapter);
    const context = createContext({});
    context.configManager.getEffectiveConfig.mockReturnValue({
      agent: { cliPaths: {}, permissionMode },
      git: { worktreesEnabled: false, defaultBaseBranch: 'main' },
      mcpServer: { enabled: false },
    });

    await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(adapter.createSessionId).toHaveBeenCalledTimes(1);
    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ permissionMode, sessionId: 'chat-created', resume: false }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'chat-created', sessionIdCreation: 'ok' }));
    expect(context.sessionManager.emit).toHaveBeenCalledWith('agent-session-id', 'session-1', 'mock-transient-task-id', 'proj-1', 'chat-created');
  });

  it('announces nothing for a shell that did not start', async () => {
    adapters.set('codex', makeChatAdapter('codex'));
    const context = createContext({});
    context.sessionManager.spawn.mockResolvedValueOnce({ id: 'session-1', status: 'exited' });

    await expect(spawn(context, { projectId: 'proj-1', slot: 'slot-1' })).rejects.toMatchObject({ code: 'spawn-failed' });

    expect(context.sessionManager.emit).not.toHaveBeenCalled();
  });

  it.each([
    ['the launch reports its own id', { reportsLaunchSession: true }, 0, 'not_asked'],
    ['the CLI could not create a chat', { chat: null }, 1, 'no_id'],
  ])('opens no conversation, seeds no id and announces nothing when %s', async (_name, options, chatRequests, sessionIdCreation) => {
    const adapter = makeChatAdapter('codex', options);
    adapters.set('codex', adapter);
    const context = createContext({});

    await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(adapter.createSessionId).toHaveBeenCalledTimes(chatRequests);
    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.not.objectContaining({ sessionId: expect.anything() }));
    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.not.objectContaining({ resume: true }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ agentSessionId: expect.anything() }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ sessionIdCreation }));
    expect(context.sessionManager.emit).not.toHaveBeenCalled();
  });

  it('never asks a CLI that accepts a chosen id for a chat: it reports its own id after launch, as before', async () => {
    const adapter = makeChatAdapter('codex', { supportsCallerSessionId: true });
    adapters.set('codex', adapter);
    const context = createContext({});

    await spawn(context, { projectId: 'proj-1', slot: 'slot-1' });

    expect(adapter.createSessionId).not.toHaveBeenCalled();
    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.not.objectContaining({ sessionId: expect.anything() }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ agentSessionId: expect.anything() }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ sessionIdCreation: 'not_asked' }));
    expect(context.sessionManager.emit).not.toHaveBeenCalled();
  });

  it('resumes the earlier conversation without creating a chat, and announces nothing extra', async () => {
    // A createSessionId adapter counts as resumable by id.
    const adapter = makeChatAdapter('cursor');
    adapters.set('cursor', adapter);
    const context = createContext({ 'conversation-a': { agent_name: 'cursor', label: null } });

    await spawn(context, { projectId: 'proj-1', slot: 'slot-2', resumeAgentSessionId: 'conversation-a' });

    expect(adapter.createSessionId).not.toHaveBeenCalled();
    expect(adapter.buildCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'conversation-a', resume: true }));
    expect(context.sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      agentSessionId: 'conversation-a',
      resuming: true,
      hasUserInput: true,
      sessionIdCreation: 'not_asked',
    }));
    expect(context.sessionManager.emit).not.toHaveBeenCalled();
  });
});

describe('commandTerminalHistory:list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
  });

  function list(context: ReturnType<typeof createContext>, projectId: unknown): unknown {
    registerTransientSessionHandlers(context as never);
    return capturedHandlers.get(IPC.COMMAND_TERMINAL_HISTORY_LIST)!(null, projectId);
  }

  it("lists a known project's earlier conversations", async () => {
    const context = createContext({});
    await expect(list(context, 'proj-1')).resolves.toEqual([{ agentSessionId: 'conversation-a' }]);
    expect(context.commandTerminalHistory.list).toHaveBeenCalledWith('proj-1');
  });

  it.each([
    ['an id that names no project', 'proj-unknown'],
    ['a non-string id', 42],
  ])('answers %s with an empty list and never reads a database for it', (_name, projectId) => {
    const context = createContext({});
    context.projectRepo.getById.mockImplementation(((id: string) => (id === 'proj-1' ? { id: 'proj-1', path: PROJECT_ROOT, default_agent: 'codex', default_model: null, default_effort: null } : undefined)) as never);
    expect(list(context, projectId)).toEqual([]);
    expect(context.commandTerminalHistory.list).not.toHaveBeenCalled();
  });
});
