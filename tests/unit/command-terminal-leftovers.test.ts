/**
 * Reaping what a Command Terminal's agent left running once the terminal ends
 * (src/main/ipc/helpers/command-terminal-leftovers.ts).
 *
 * The reap never force-kills Claude mid-exit: the reap's own agent-exit wait
 * covers the pty host's ask-then-terminate cleanup, and the delay is a
 * backstop past Claude's longest measured exit after a close. It reaps under
 * the terminal's own tag and folder, names the terminal in the report, never
 * touches a task session's removal, and does nothing once the app is quitting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Session, StoredCliTarget } from '../../src/shared/types';
import {
  COMMAND_TERMINAL_REAP_DELAY_MS,
  COMMAND_TERMINAL_REAP_RETRY_DELAY_MS,
  CommandTerminalLeftoverReaper,
  type CommandTerminalLeftoverTask,
} from '../../src/main/ipc/helpers/command-terminal-leftovers';
import { DEAD_ROOT_ORPHAN_EXIT_GRACE_MS } from '../../src/main/pty/host/dead-root-orphans';
import { AGENT_EXIT_REQUEST_TIMEOUT_MS, AGENT_EXIT_WAIT_MS } from '../../src/main/pty/host/exited-root-wait';

/** Claude 2.1.303's longest exit after its console was closed, with a real session's hooks and MCP server. */
const LONGEST_MEASURED_CLOSE_EXIT_MS = 4_000;

function removedSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    taskId: 'transient-task-uuid',
    projectId: 'project-1',
    pid: 4242,
    status: 'exited',
    shell: 'pwsh.exe',
    cwd: 'C:\\work\\project',
    startedAt: '2026-10-11T19:00:00.000Z',
    exitCode: 0,
    resuming: false,
    transient: true,
    commandTerminalSlot: 'slot-2',
    commandTerminalLabel: 'Count Markdown Files in Docs Folder',
    ...overrides,
  } as Session;
}

function makeRig(options: { shuttingDown?: boolean; willRestore?: (session: Session) => boolean } = {}) {
  const sessionManager = new EventEmitter();
  const reaps: Array<{ projectPath: string; task: CommandTerminalLeftoverTask }> = [];
  const reapDistros: string[][] = [];
  let shuttingDown = options.shuttingDown ?? false;
  const reaper = new CommandTerminalLeftoverReaper({
    sessionManager: sessionManager as never,
    reap: async (projectPath, task, wslDistros) => {
      reaps.push({ projectPath, task });
      reapDistros.push(wslDistros);
      return 'done';
    },
    tagIsLive: () => false,
    willRestore: options.willRestore,
    isShuttingDown: () => shuttingDown,
  });
  reaper.start();
  return { sessionManager, reaper, reaps, reapDistros, setShuttingDown: (value: boolean) => { shuttingDown = value; } };
}

describe('CommandTerminalLeftoverReaper', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('leaves a terminal that comes back alone: what it left running is still its own', async () => {
    const { sessionManager, reaps } = makeRig({ willRestore: (session) => session.id === 'session-1' });
    sessionManager.emit('session-removed', 'session-1', removedSession());
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
    expect(reaps).toEqual([]);
  });

  it('still reaps a terminal that does not come back', async () => {
    const { sessionManager, reaps } = makeRig({ willRestore: () => false });
    sessionManager.emit('session-removed', 'session-1', removedSession());
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
    expect(reaps).toHaveLength(1);
  });

  it('leaves the orphan grace to the reap\'s own wait, and backstops past Claude\'s longest measured exit', () => {
    // The reap's agent-exit request outlives the orphan cleanup's grace and the killed-shell bound,
    // so a terminal whose root the host holds is never reaped mid-exit, whatever the delay.
    expect(AGENT_EXIT_REQUEST_TIMEOUT_MS).toBeGreaterThan(DEAD_ROOT_ORPHAN_EXIT_GRACE_MS);
    expect(AGENT_EXIT_REQUEST_TIMEOUT_MS).toBeGreaterThan(AGENT_EXIT_WAIT_MS);
    // A root that wait cannot hold (a WSL shell, the in-process core) gets the delay alone.
    expect(COMMAND_TERMINAL_REAP_DELAY_MS).toBeGreaterThan(LONGEST_MEASURED_CLOSE_EXIT_MS);
  });

  it('keeps the backstop delay short, because the reap\'s own agent-exit wait already covers the orphan grace', () => {
    // The delay is 5 s, not the 12 s it was before the reap waited for the agent. A root the host
    // holds is waited on by the reap itself, so the delay only backstops a root with no ledger
    // (a WSL shell, the in-process core), and no longer needs to outlast the orphan grace.
    expect(COMMAND_TERMINAL_REAP_DELAY_MS).toBeLessThan(DEAD_ROOT_ORPHAN_EXIT_GRACE_MS);
    expect(COMMAND_TERMINAL_REAP_DELAY_MS).toBeLessThanOrEqual(AGENT_EXIT_WAIT_MS);
  });

  it('reaps the terminal\'s own tag in its own folder, named for the report, only after an exiting agent has had its time', async () => {
    const rig = makeRig();
    rig.sessionManager.emit('session-removed', 'session-1', removedSession());

    // Claude's clean exit after a Stop takes 0.4 to 4 s: nothing may be reaped then.
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS - 1);
    expect(rig.reaps).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(rig.reaps).toEqual([{
      projectPath: 'C:\\work\\project',
      task: { id: 'transient-task-uuid', worktree_path: null, title: 'Count Markdown Files in Docs Folder' },
    }]);
  });

  it('reaps in the distro its shell ran in, which a CLI path into a distro gives it, and in none for another shell', async () => {
    const rig = makeRig();
    rig.sessionManager.emit('session-removed', 'session-1', removedSession({ shell: 'wsl -d Ubuntu' }));
    rig.sessionManager.emit('session-removed', 'session-2', removedSession({ id: 'session-2', shell: 'pwsh.exe' }));
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
    expect(rig.reapDistros).toEqual([['Ubuntu'], []]);
  });

  it('names an unnamed terminal by its slot', async () => {
    const rig = makeRig();
    rig.sessionManager.emit('session-removed', 'session-1', removedSession({ commandTerminalLabel: null }));
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
    expect(rig.reaps[0]?.task.title).toBe('Command Terminal 2');
  });

  it('never reaps on a task session\'s removal: a task is reaped by its own terminal transition', async () => {
    const rig = makeRig();
    rig.sessionManager.emit('session-removed', 'session-9', removedSession({ transient: false, taskId: 'task-9' }));
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 2);
    expect(rig.reaps).toEqual([]);
  });

  it('never reaps on a workflow agent\'s removal: transient, but no terminal, and its end already waits for its exit', async () => {
    const rig = makeRig();
    rig.sessionManager.emit('session-removed', 'workflow-agent', removedSession({ id: 'workflow-agent', taskId: 'workflow-1', workflowId: 'workflow-1', commandTerminalSlot: null }));
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 2);
    expect(rig.reaps).toEqual([]);
  });

  it('reaps nothing once the app is quitting, and nothing after dispose', async () => {
    const quitting = makeRig();
    quitting.sessionManager.emit('session-removed', 'session-1', removedSession());
    quitting.setShuttingDown(true);

    const disposed = makeRig();
    disposed.sessionManager.emit('session-removed', 'session-1', removedSession());
    disposed.reaper.dispose();
    disposed.sessionManager.emit('session-removed', 'session-2', removedSession({ id: 'session-2' }));

    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 2);
    expect(quitting.reaps).toEqual([]);
    expect(disposed.reaps).toEqual([]);
    expect(disposed.sessionManager.listenerCount('session-removed')).toBe(0);
  });

  // `/bg` moves a terminal's conversation into the agent CLI's own background
  // session, which runs outside the PTY, tagged and in the terminal's folder, so
  // the reap would kill it with no exit of its own. The CLI stops it first.
  describe("the agent CLI's own background session", () => {
    function makeStopRig(options: { stop?: () => Promise<void>; cliTarget?: StoredCliTarget | null } = {}) {
      const sessionManager = new EventEmitter();
      // The registry row, deleted right after the removal's emit, as remove() does.
      const rows = new Map<string, { agentName: string; cliTarget: StoredCliTarget | null }>([
        ['session-1', { agentName: 'claude', cliTarget: options.cliTarget ?? null }],
      ]);
      Object.assign(sessionManager, {
        getSessionAgentName: (sessionId: string) => rows.get(sessionId)?.agentName,
        getSessionCliTarget: (sessionId: string) => rows.get(sessionId)?.cliTarget ?? null,
      });
      const order: string[] = [];
      let finishStop: () => void = () => undefined;
      const stopBackgroundSession = vi.fn((_ended: unknown) => {
        order.push('stop');
        if (options.stop) return options.stop();
        return new Promise<void>((resolve) => { finishStop = resolve; });
      });
      let shuttingDown = false;
      const reaper = new CommandTerminalLeftoverReaper({
        sessionManager: sessionManager as never,
        reap: async () => { order.push('reap'); return 'done'; },
        tagIsLive: () => false,
        stopBackgroundSession,
        isShuttingDown: () => shuttingDown,
      });
      reaper.start();
      const remove = (session: Session) => {
        sessionManager.emit('session-removed', session.id, session);
        rows.delete(session.id);
      };
      return { stopBackgroundSession, order, remove, finishStop: () => finishStop(), setShuttingDown: (value: boolean) => { shuttingDown = value; } };
    }

    it("stops it with the agent and place the row named at the removal, and reaps only once the stop is done", async () => {
      const rig = makeStopRig();
      rig.remove(removedSession({ agentSessionId: 'background-conversation-1' }));

      await vi.advanceTimersByTimeAsync(0);
      // Read during the emit: the row was gone by the time the stop ran.
      expect(rig.stopBackgroundSession).toHaveBeenCalledWith({
        agentName: 'claude',
        agentSessionId: 'background-conversation-1',
        cwd: 'C:\\work\\project',
        cliTarget: null,
      });

      // The stop can take its whole budget; the reap waits past its own delay for it.
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 2);
      expect(rig.order).toEqual(['stop']);
      rig.finishStop();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.order).toEqual(['stop', 'reap']);
    });

    // A conversation of a CLI that ran in a WSL distro keeps its transcripts in
    // that distro's home, so the stop is told where the terminal's CLI ran. The
    // row that holds it is deleted once the removal's listeners return, and the
    // stop runs on a later tick, so the read has to happen during the emit.
    // Red-green: handing the stop no target (null) reads the distro's
    // transcripts as this machine's, finds none, and leaves the session running.
    it("hands the stop the WSL target the row named at the removal, though the row is gone by the time the stop runs", async () => {
      const wslTarget: StoredCliTarget = {
        kind: 'wsl',
        distro: 'Ubuntu',
        homeLinux: '/home/dev',
        homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
        uncRoot: '\\\\wsl.localhost\\Ubuntu',
        env: {},
        linuxCliPath: '/home/dev/.local/bin/claude',
      };
      const rig = makeStopRig({ cliTarget: wslTarget });
      rig.remove(removedSession({ agentSessionId: 'background-conversation-1', shell: 'wsl -d Ubuntu' }));

      await vi.advanceTimersByTimeAsync(0);

      expect(rig.stopBackgroundSession).toHaveBeenCalledTimes(1);
      expect(rig.stopBackgroundSession).toHaveBeenCalledWith({
        agentName: 'claude',
        agentSessionId: 'background-conversation-1',
        cwd: 'C:\\work\\project',
        cliTarget: wslTarget,
      });
    });

    it('still reaps, after the delay, when the stop fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const rig = makeStopRig({ stop: async () => { throw new Error('supervisor gone'); } });
      rig.remove(removedSession({ agentSessionId: 'background-conversation-1' }));

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);

      expect(rig.order).toEqual(['stop', 'reap']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('background session stop failed'), 'supervisor gone');
      warn.mockRestore();
    });

    it('asks nothing for a terminal whose agent never reported a conversation, or once the app is quitting', async () => {
      const rig = makeStopRig();
      rig.remove(removedSession({ agentSessionId: null }));
      rig.setShuttingDown(true);
      rig.remove(removedSession({ id: 'session-2', agentSessionId: 'background-conversation-2' }));

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 2);

      expect(rig.stopBackgroundSession).not.toHaveBeenCalled();
    });
  });

  // A move to another account ends a terminal to start it again in its slot, under the same tag
  // (`commandTerminalRespawn`). What its agent left running is the next terminal's, unless the move
  // gives up, which makes the end an end like any other.
  describe('a terminal ended to start again in its slot (a move to another account)', () => {
    type Outcome = 'starting' | 'back' | 'gone';
    const wslTarget: StoredCliTarget = {
      kind: 'wsl',
      distro: 'Ubuntu',
      homeLinux: '/home/dev',
      homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
      uncRoot: '\\\\wsl.localhost\\Ubuntu',
      env: {},
      linuxCliPath: '/home/dev/.local/bin/claude',
    };

    function makeRespawnRig(options: { outcomes?: Outcome[]; withOutcomeDep?: boolean; willRestore?: (session: Session) => boolean } = {}) {
      const sessionManager = new EventEmitter();
      // The registry row the getters read, deleted right after the removal's emit, as remove() does.
      const rows = new Map<string, { agentName: string; cliTarget: StoredCliTarget | null; homeAccountId: string | null }>([
        ['session-1', { agentName: 'claude', cliTarget: wslTarget, homeAccountId: 'account-home' }],
      ]);
      Object.assign(sessionManager, {
        getSessionAgentName: (sessionId: string) => rows.get(sessionId)?.agentName,
        getSessionCliTarget: (sessionId: string) => rows.get(sessionId)?.cliTarget ?? null,
        getSessionHomeAccountId: (sessionId: string) => rows.get(sessionId)?.homeAccountId ?? null,
      });
      const order: string[] = [];
      const outcomes = [...(options.outcomes ?? [])];
      const respawnOutcome = vi.fn((_session: Session): Outcome => outcomes.shift() ?? 'starting');
      const stopBackgroundSession = vi.fn(async (_ended: unknown) => { order.push('stop'); });
      const reaps: CommandTerminalLeftoverTask[] = [];
      const reaper = new CommandTerminalLeftoverReaper({
        sessionManager: sessionManager as never,
        reap: async (_projectPath, task) => { order.push('reap'); reaps.push(task); return 'done'; },
        tagIsLive: () => false,
        stopBackgroundSession,
        willRestore: options.willRestore,
        ...(options.withOutcomeDep === false ? {} : { respawnOutcome }),
        isShuttingDown: () => false,
      });
      reaper.start();
      const remove = (session: Session) => {
        sessionManager.emit('session-removed', session.id, session);
        rows.delete(session.id);
      };
      return { reaper, remove, order, reaps, respawnOutcome, stopBackgroundSession, pushOutcome: (outcome: Outcome) => { outcomes.push(outcome); } };
    }

    function respawnedSession(overrides: Partial<Session> = {}): Session {
      return removedSession({ commandTerminalRespawn: true, agentSessionId: 'conversation-1', accountId: 'account-new', ...overrides });
    }

    it('reaps nothing and stops no background session once a terminal is back under its tag', async () => {
      const rig = makeRespawnRig({ outcomes: ['starting', 'back'] });
      rig.remove(respawnedSession());

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 10);

      // Asked while the start was in flight, asked once more, never asked again after it answered back.
      expect(rig.respawnOutcome).toHaveBeenCalledTimes(2);
      expect(rig.stopBackgroundSession).not.toHaveBeenCalled();
      expect(rig.order).toEqual([]);
    });

    it('stops the background session the removal named and then reaps when the move gave up', async () => {
      const rig = makeRespawnRig({ outcomes: ['starting', 'gone'] });
      rig.remove(respawnedSession());

      // The first check is a full delay out, and the start is still in flight at it.
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      expect(rig.order).toEqual([]);
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      expect(rig.order).toEqual(['stop']);
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);

      expect(rig.order).toEqual(['stop', 'reap']);
      // Read during the emit: the row was gone, and the getters answer nothing, by the time the stop ran.
      expect(rig.stopBackgroundSession).toHaveBeenCalledWith({
        agentName: 'claude',
        agentSessionId: 'conversation-1',
        cwd: 'C:\\work\\project',
        cliTarget: wslTarget,
        // The home it ran in, not the account the session now carries.
        accountId: 'account-home',
      });
      expect(rig.reaps).toEqual([{ id: 'transient-task-uuid', worktree_path: null, title: 'Count Markdown Files in Docs Folder' }]);
    });

    it('reaps nothing when no outcome source is wired', async () => {
      const rig = makeRespawnRig({ withOutcomeDep: false });
      rig.remove(respawnedSession());

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 10);

      expect(rig.order).toEqual([]);
    });

    it('lets willRestore decide a normal end only, and the move\'s outcome decide a respawn end', async () => {
      const willRestore = vi.fn((_session: Session) => true);
      const rig = makeRespawnRig({ outcomes: ['gone'], willRestore });
      // A normal end that will restore is skipped, whatever the outcome source says.
      rig.remove(removedSession({ id: 'session-1', taskId: 'normal-task' }));
      // A respawn end that gave up reaps, though willRestore would have said the terminal comes back.
      rig.remove(respawnedSession({ id: 'session-2', taskId: 'respawn-task' }));

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 3);

      expect(rig.reaps.map((task) => task.id)).toEqual(['respawn-task']);
      expect(willRestore).toHaveBeenCalledTimes(1);
      expect(willRestore).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }));
      expect(rig.respawnOutcome).toHaveBeenCalledTimes(1);
      expect(rig.respawnOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-2' }));
    });

    it('cancels the wait, the background-session stop and the reap on dispose', async () => {
      const rig = makeRespawnRig({ outcomes: ['starting'] });
      rig.remove(respawnedSession());
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      expect(rig.respawnOutcome).toHaveBeenCalledTimes(1);

      rig.reaper.dispose();
      // Had the wait survived, the next check would see the move give up.
      rig.pushOutcome('gone');
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS * 10);

      expect(rig.respawnOutcome).toHaveBeenCalledTimes(1);
      expect(rig.stopBackgroundSession).not.toHaveBeenCalled();
      expect(rig.order).toEqual([]);
    });
  });

  // Sentry DESKTOP-71: a Command Terminal is reaped once, at its end, and its made-up tag is on no
  // task row, so the startup sweep never reaches it. A reap that failed (a macOS window list that
  // ran out of time twice) left its dev server running until the user found it.
  describe('a reap that did not finish', () => {
    function makeLaterRig(options: { outcomes: Array<'done' | 'failed' | 'throws'> }) {
      const sessionManager = new EventEmitter();
      const reaps: Array<{ projectPath: string; task: CommandTerminalLeftoverTask; wslDistros: string[] }> = [];
      const outcomes = [...options.outcomes];
      let shuttingDown = false;
      let tagLive = false;
      const tagIsLive = vi.fn((_session: Session) => tagLive);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const reaper = new CommandTerminalLeftoverReaper({
        sessionManager: sessionManager as never,
        reap: async (projectPath, task, wslDistros) => {
          reaps.push({ projectPath, task, wslDistros });
          const outcome = outcomes.shift() ?? 'done';
          if (outcome === 'throws') throw new Error('reap threw');
          return outcome;
        },
        tagIsLive,
        isShuttingDown: () => shuttingDown,
      });
      reaper.start();
      return {
        reaper,
        reaps,
        tagIsLive,
        warn,
        remove: (session: Session) => sessionManager.emit('session-removed', session.id, session),
        setShuttingDown: (value: boolean) => { shuttingDown = value; },
        setTagLive: (value: boolean) => { tagLive = value; },
      };
    }

    afterEach(() => vi.restoreAllMocks());

    it('reaps once more, with the same folder, tag and distro, a retry delay after the reap failed', async () => {
      const rig = makeLaterRig({ outcomes: ['failed', 'done'] });
      rig.remove(removedSession({ shell: 'wsl -d Ubuntu' }));

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      expect(rig.reaps).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS - 1);
      expect(rig.reaps).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(rig.reaps).toHaveLength(2);
      expect(rig.reaps[1]).toEqual(rig.reaps[0]);
      expect(rig.reaps[1]).toEqual({
        projectPath: 'C:\\work\\project',
        task: { id: 'transient-task-uuid', worktree_path: null, title: 'Count Markdown Files in Docs Folder' },
        wslDistros: ['Ubuntu'],
      });
    });

    it('reaps once more after a reap that threw, and never a third time after the later one fails too', async () => {
      const rig = makeLaterRig({ outcomes: ['throws', 'failed'] });
      rig.remove(removedSession());

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS + COMMAND_TERMINAL_REAP_RETRY_DELAY_MS * 5);

      expect(rig.reaps).toHaveLength(2);
      expect(rig.warn).toHaveBeenCalledWith(expect.stringContaining('leftover reap failed'), 'reap threw');
    });

    it('reaps no more after a reap that finished', async () => {
      const rig = makeLaterRig({ outcomes: ['done'] });
      rig.remove(removedSession());

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS + COMMAND_TERMINAL_REAP_RETRY_DELAY_MS * 5);

      expect(rig.reaps).toHaveLength(1);
      expect(rig.tagIsLive).not.toHaveBeenCalled();
    });

    it('schedules no retry for a reap still in flight when the reaper is disposed', async () => {
      // `later()` returns early once disposed. Without that guard the failed answer arms a timer
      // `dispose()` already cleared, and a reaper that was torn down reaps again a minute later.
      // Red-green: drop the `if (this.disposed) return;` line in later() and this sees 2 reaps.
      const sessionManager = new EventEmitter();
      let reapCount = 0;
      let resolveFirstReap: (outcome: 'failed') => void = () => undefined;
      const reaper = new CommandTerminalLeftoverReaper({
        sessionManager: sessionManager as never,
        reap: () => {
          reapCount += 1;
          return new Promise<'failed'>((resolve) => { resolveFirstReap = resolve; });
        },
        tagIsLive: () => false,
        isShuttingDown: () => false,
      });
      reaper.start();
      sessionManager.emit('session-removed', 'session-1', removedSession());

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      expect(reapCount).toBe(1);

      reaper.dispose();
      resolveFirstReap('failed');
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS * 2);
      expect(reapCount).toBe(1);
    });

    it('reaps no more once the app is quitting, once a terminal runs under the tag again, or after dispose', async () => {
      const quitting = makeLaterRig({ outcomes: ['failed'] });
      quitting.remove(removedSession());
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      quitting.setShuttingDown(true);

      // A restored or re-homed terminal keeps its id (task #1200): what runs under the tag is its own again.
      const live = makeLaterRig({ outcomes: ['failed'] });
      live.remove(removedSession());
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      live.setTagLive(true);

      const disposed = makeLaterRig({ outcomes: ['failed'] });
      disposed.remove(removedSession());
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
      disposed.reaper.dispose();

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS * 5);

      expect(quitting.reaps).toHaveLength(1);
      expect(live.reaps).toHaveLength(1);
      // Asked when the later reap was due, not when it was scheduled.
      expect(live.tagIsLive).toHaveBeenCalledTimes(1);
      expect(disposed.reaps).toHaveLength(1);
    });
  });

  it('logs a failed reap and never throws', async () => {
    const sessionManager = new EventEmitter();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reaper = new CommandTerminalLeftoverReaper({
      sessionManager: sessionManager as never,
      reap: async () => { throw new Error('reader_load'); },
      tagIsLive: () => false,
      isShuttingDown: () => false,
    });
    reaper.start();
    sessionManager.emit('session-removed', 'session-1', removedSession());
    await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_DELAY_MS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('leftover reap failed'), 'reader_load');
    warn.mockRestore();
  });
});
