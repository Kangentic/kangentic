/**
 * Unit tests for SessionManager's agent-absence closures
 * (`isAgentAbsenceCandidate` / `retireAgentlessSession`, wired into
 * SessionTelemetry's constructor callbacks and consumed by the bg-shell
 * watcher's agent-absence sweep).
 *
 * A session's PTY root is the SHELL - Kangentic spawns a shell and writes the
 * agent CLI command to its stdin - so the agent CLI is a DESCENDANT. When it
 * exits on its own (a user `/exit`, a crash, a launch that failed) the shell
 * survives, the PTY never fires onExit, and nothing marks the session finished:
 * the record stays `running`, the status bar counts a phantom agent, and the
 * bottom panel keeps a tab (`derivePanelSessions` filters on
 * `status === 'running'`).
 *
 * The watcher decides only what the PROCESS TREE says. Every session-shaped arm
 * of the decision lives in SessionManager, which is what these tests cover.
 * `tests/unit/bg-shell-watcher.test.ts` covers the tree side against a fake
 * probe; neither suite sees the other's half, so a bug in this resolution
 * would otherwise slip through both.
 *
 * A Command Terminal IS judged (C2): it runs the project's agent CLI under its
 * shell exactly as a task does, and when that agent exits the terminal ends
 * outright (`endCommandTerminal`), so no bare shell is left for a phone to type
 * into. Its own SessionEnd hook asks the sweep to look at once and waives the
 * spawn grace; the process tree still decides.
 *
 * The structure mirrors `session-manager-report-terminated-shells.test.ts`:
 * capture the callbacks object SessionManager hands to `new SessionTelemetry`
 * and drive it directly against a hand-seeded registry entry, so no real PTY,
 * OS probe, or spawn is needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// node-pty must be mocked before importing SessionManager.
vi.mock('node-pty', () => ({
  spawn: vi.fn(),
}));

vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});

vi.mock('../../src/main/shared/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/shared/paths')>()),
  adaptCommandForShell: (command: string) => command,
  buildSpawnClearPrelude: () => '',
  isUncPath: (candidatePath: string) => /^[\\/]{2}[^\\/]/.test(candidatePath),
}));

// A quit in progress, switched per test (reset in beforeEach).
const shutdown = vi.hoisted(() => ({ active: false }));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shutdown.active,
  setShuttingDown: () => { shutdown.active = true; },
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError,
}));

// Capture the callbacks object SessionManager hands to `new SessionTelemetry(...)`.
// The stub carries only what the paths under test reach: a Command Terminal's
// end goes through remove(), which clears the session's telemetry, and its
// SessionEnd asks for an absence check.
let capturedCallbacks: {
  isAgentAbsenceCandidate?: (sessionId: string) => boolean;
  retireAgentlessSession?: (sessionId: string) => void;
  onEvent?: (sessionId: string, event: { ts: number; type: string; detail?: string }) => void;
  onAgentSessionId?: (sessionId: string, agentReportedId: string, options: { source: SessionIdCaptureSource; conversationMoved?: boolean }) => void;
} | null = null;
const requestAgentAbsenceCheck = vi.fn();
const cancelAgentAbsenceCheck = vi.fn();
/** Whether the bg-shell watcher (and so the sweep) runs; see SessionTelemetry.hasAgentAbsenceSweep. */
const sweep = { available: true };

vi.mock('../../src/main/activity-engine/session-telemetry', () => {
  class MockSessionTelemetry {
    constructor(callbacks: typeof capturedCallbacks) {
      capturedCallbacks = callbacks;
    }
    get hasAgentAbsenceSweep(): boolean {
      return sweep.available;
    }
    // The host's `outputSeen` marks the engine; the start bound reads the output after.
    readonly activityEngine = { markPtyChunk: (): void => {}, markPtyOutput: (): void => {} };
    removeSession(): void {}
    // SessionManager.dispose() disposes its telemetry first.
    dispose(): void {}
    // suspend() closes the session's telemetry, and skips its scrollback scan once the id is known.
    emitSessionEnd(): void {}
    clearSessionTracking(): void {}
    // A host's link coming back tells the telemetry which sessions it held.
    noteLinkRestored(): void {}
    hasAgentSessionId(): boolean {
      return true;
    }
    requestAgentAbsenceCheck(sessionId: string): void {
      requestAgentAbsenceCheck(sessionId);
    }
    cancelAgentAbsenceCheck(sessionId: string): void {
      cancelAgentAbsenceCheck(sessionId);
    }
    // The automated keys guard's other two reasons, neither of which these tests open.
    getSessionActivity(): string {
      return 'idle';
    }
    getOpenWork(): { toolCalls: unknown[] } {
      return { toolCalls: [] };
    }
  }
  return { SessionTelemetry: MockSessionTelemetry };
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import launchCaptures from '../fixtures/launch-output-captures.json';
import { SessionManager } from '../../src/main/pty/session-manager';
import { resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { trackEvent } from '../../src/main/analytics/analytics';
import { waitForAutomatedKeysClearance } from '../../src/main/pty/automated-keys-guard';
import { UNRUN_LINE_CEILING_MS } from '../../src/main/pty/lifecycle/agent-output-tracker';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/main/pty/host/pty-host-client';
import type { ManagedSession } from '../../src/main/pty/session-registry';
import type { SessionIdCaptureSource } from '../../src/main/pty/lifecycle/session-id-manager';
import { IdleReason, PromptReason, type AgentParser } from '../../src/shared/types';
import type { ProcessInfo } from '../../src/main/activity-engine/background-shell/process-tree';
import type { HostProcessInfo } from '../../src/main/pty/host/protocol';

/** Mirrors AGENT_SPAWN_GRACE_MS in session-manager.ts (module-private). */
const SPAWN_GRACE_MS = 30_000;
/**
 * Past the grace, short of the start ceiling: where the sweep judged install
 * A's launches before the start bound (DESKTOP-2E).
 */
const insideStartBound = (): string => new Date(Date.now() - (SPAWN_GRACE_MS + 4_000)).toISOString();
/**
 * A PTY on an SSH host: no pid on this machine (`PtyHandle.pid` is null), and a
 * kill is a command the host carries out, counted through `onKill`.
 */
function hostPty(onKill: () => void = () => {}): ManagedSession['pty'] {
  return { pid: null, kill: onKill, sealUserInput: () => {} } as unknown as ManagedSession['pty'];
}
/** Mirrors COMMAND_TERMINAL_AGENT_END_SETTLE_MS in session-manager.ts. */
const END_SETTLE_MS = 5_000;

describe('SessionManager agent-absence wiring', () => {
  let manager: SessionManager;
  let killedPtys: number[];

  beforeEach(() => {
    capturedCallbacks = null;
    killedPtys = [];
    requestAgentAbsenceCheck.mockClear();
    cancelAgentAbsenceCheck.mockClear();
    sweep.available = true;
    shutdown.active = false;
    resetLaunchReports();
    manager = new SessionManager();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function sendAgentEvent(type: string, sessionId = 'session-1', detail?: string): void {
    const callback = capturedCallbacks?.onEvent;
    if (!callback) throw new Error('onEvent was not captured');
    callback(sessionId, { ts: Date.now(), type, ...(detail === undefined ? {} : { detail }) });
  }

  /** A fake PTY handle: only `pid`, `kill` and `sealUserInput` are reached by kill(). */
  function fakePty(pid: number): ManagedSession['pty'] {
    return {
      pid,
      kill: () => { killedPtys.push(pid); },
      sealUserInput: () => {},
    } as unknown as ManagedSession['pty'];
  }

  /**
   * Seed a ManagedSession directly into the private registry. spawn() cannot be
   * used: it needs a real PTY, and the fields under test (transient,
   * agentParser, startedAt) are exactly what a fixture must vary.
   *
   * The defaults describe a judgeable task agent: running, non-transient, with
   * an adapter, a live PTY, and past the start ceiling, so the sweep judges it
   * whether or not it ever showed its agent ran. Inside the ceiling a launch with
   * no such sign is judged only once its output names a cause (the start bound).
   */
  function seedSession(overrides: Partial<ManagedSession> = {}): ManagedSession {
    const registry = (manager as unknown as {
      registry: { set(id: string, session: ManagedSession): void };
    }).registry;
    const base: ManagedSession = {
      id: 'session-1',
      taskId: 'task-1',
      projectId: 'project-1',
      pty: fakePty(4242),
      status: 'running',
      shell: 'pwsh',
      cwd: '/mock/project-cwd',
      startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 5_000)).toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
      // Presence is what matters, not the contents: it means "an agent CLI was
      // supposed to be running under this PTY".
      agentParser: {} as unknown as ManagedSession['agentParser'],
      ...overrides,
    };
    registry.set(base.id, base);
    return base;
  }

  function isCandidate(sessionId = 'session-1'): boolean {
    const callback = capturedCallbacks?.isAgentAbsenceCandidate;
    if (!callback) throw new Error('isAgentAbsenceCandidate was not captured');
    return callback(sessionId);
  }

  function retire(sessionId = 'session-1'): void {
    const callback = capturedCallbacks?.retireAgentlessSession;
    if (!callback) throw new Error('retireAgentlessSession was not captured');
    callback(sessionId);
  }

  describe('hasAgentLeft, asked before a paste', () => {
    const SHELL = { pid: 4242, ppid: 1, comm: 'pwsh' };
    const CLI = { pid: 5000, ppid: 4242, comm: 'claude' };

    function answer(rows: ProcessInfo[]): void {
      (manager as unknown as { host: { listProcesses: () => Promise<ProcessInfo[]> } }).host.listProcesses = async () => rows;
    }

    it.each([
      { label: 'is true for a shell whose agent is gone', rows: [SHELL], overrides: {}, left: true },
      { label: 'is false while the agent runs', rows: [SHELL, CLI], overrides: {}, left: false },
      { label: 'is false when the listing cannot say', rows: [], overrides: {}, left: false },
      { label: 'is false under WSL, whose agent no listing reaches', rows: [SHELL], overrides: { shell: 'wsl -d Ubuntu' }, left: false },
      { label: 'is false on an SSH host', rows: [SHELL], overrides: { pty: hostPty() }, left: false },
      { label: 'is false for a launch that has not shown its agent', rows: [SHELL], overrides: { startedAt: new Date().toISOString() }, left: false },
    ])('$label', async ({ rows, overrides, left }) => {
      seedSession(overrides);
      answer(rows);
      expect(await manager.hasAgentLeft('session-1')).toBe(left);
    });

    it('is true inside the spawn grace once the agent has shown it ran', async () => {
      seedSession({ startedAt: new Date().toISOString(), agentStartObservedAt: Date.now() });
      answer([SHELL]);
      expect(await manager.hasAgentLeft('session-1')).toBe(true);
    });

    // The first frame's stand-in Prompt is the only sign an agent like Codex gives before its
    // first message, and the shell's own output makes it. Read once, a listing taken as the shell
    // runs the launch line finds no agent yet, and a healthy Design agent was ended as it started.
    it('waits for the process of an agent only a stand-in says ran', async () => {
      vi.useFakeTimers();
      seedSession({ startedAt: new Date().toISOString(), agentHookObservedAt: Date.now() });
      answer([SHELL]);
      const left = manager.hasAgentLeft('session-1');
      await vi.advanceTimersByTimeAsync(1_000);
      answer([SHELL, CLI]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await left).toBe(false);
    });

    it('is true when that process never appears', async () => {
      vi.useFakeTimers();
      seedSession({ startedAt: new Date().toISOString(), agentHookObservedAt: Date.now() });
      answer([SHELL]);
      const left = manager.hasAgentLeft('session-1');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await left).toBe(true);
    });

    // A line that runs past the grace starts its agent then, so one look would find none yet.
    it('still waits for that process past the grace, while the launch is inside its bound', async () => {
      vi.useFakeTimers();
      seedSession({ startedAt: insideStartBound(), agentHookObservedAt: Date.now(), agentOutputAt: Date.now() });
      answer([SHELL]);
      const left = manager.hasAgentLeft('session-1');
      await vi.advanceTimersByTimeAsync(1_000);
      answer([SHELL, CLI]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await left).toBe(false);
    });
  });

  // The Design agent's start asks this when its agent looks gone, so a slow shell is not taken for
  // an agent that exited (DESKTOP-4Z).
  describe('awaitLateLaunchLine, asked when an agent looks gone as it starts', () => {
    const signal = new AbortController().signal;

    it('answers true once the shell runs the line, however late inside the bound', async () => {
      vi.useFakeTimers();
      const session = seedSession({ startedAt: new Date().toISOString(), agentHookObservedAt: Date.now() });
      expect(manager.isLaunchLinePending('session-1')).toBe(true);
      const ran = manager.awaitLateLaunchLine('session-1', signal);
      await vi.advanceTimersByTimeAsync(60_000);
      session.agentOutputAt = Date.now();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await ran).toBe(true);
      expect(manager.isLaunchLinePending('session-1')).toBe(false);
    });

    it('answers false at the bound for a line that never ran', async () => {
      vi.useFakeTimers();
      seedSession({ startedAt: new Date().toISOString() });
      const settled = vi.fn();
      const ran = manager.awaitLateLaunchLine('session-1', signal).then((answer) => { settled(); return answer; });
      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS - 1_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await ran).toBe(false);
    });

    it.each<{ label: string; overrides: Partial<ManagedSession>; answer: boolean }>([
      { label: 'whose line already ran', overrides: { agentOutputAt: 1 }, answer: true },
      { label: 'whose agent showed a sign of its own', overrides: { agentOwnEventAt: 1 }, answer: true },
      { label: 'whose output named why it failed', overrides: { launchFailureIdentifiedAt: 1 }, answer: false },
      { label: 'whose shell is gone', overrides: { pty: null }, answer: false },
      { label: 'that has exited', overrides: { status: 'exited' }, answer: false },
      { label: 'past its bound', overrides: { startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString() }, answer: false },
    ])('answers $answer at once for a launch $label', async ({ overrides, answer }) => {
      seedSession({ startedAt: new Date().toISOString(), ...overrides });
      expect(manager.isLaunchLinePending('session-1')).toBe(false);
      expect(await manager.awaitLateLaunchLine('session-1', signal)).toBe(answer);
    });

    it('answers true when the agent shows a sign of its own mid-wait, its line never seen', async () => {
      vi.useFakeTimers();
      const session = seedSession({ startedAt: new Date().toISOString() });
      const ran = manager.awaitLateLaunchLine('session-1', signal);
      await vi.advanceTimersByTimeAsync(1_000);
      sendAgentEvent('tool_start');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await ran).toBe(true);
      expect(session.agentOutputAt).toBeUndefined();
    });

    // The line and the exit land between two polls, so only the status check can answer false.
    it('answers false when the session exits mid-wait', async () => {
      vi.useFakeTimers();
      const session = seedSession({ startedAt: new Date().toISOString() });
      const ran = manager.awaitLateLaunchLine('session-1', signal);
      await vi.advanceTimersByTimeAsync(1_000);
      session.agentOutputAt = Date.now();
      session.status = 'exited';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await ran).toBe(false);
    });

    it('stops waiting when the start is called off', async () => {
      vi.useFakeTimers();
      seedSession({ startedAt: new Date().toISOString() });
      const calledOff = new AbortController();
      const ran = manager.awaitLateLaunchLine('session-1', calledOff.signal);
      calledOff.abort();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await ran).toBe(false);
    });
  });

  describe('awaitStartupDrawn, asked before the first paste', () => {
    function startWait(): { done: () => boolean; stop: () => void } {
      const stop = new AbortController();
      let done = false;
      void manager.awaitStartupDrawn('session-1', stop.signal).then(() => { done = true; });
      return { done: () => done, stop: () => stop.abort() };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      seedSession();
    });

    it('holds while the agent draws and ends once it goes quiet, empty repaints aside', async () => {
      const wait = startWait();
      for (let frame = 0; frame < 4; frame += 1) {
        await vi.advanceTimersByTimeAsync(400);
        manager.emit('data-tap', 'session-1', 'OpenAI Codex');
      }
      expect(wait.done()).toBe(false);
      for (let frame = 0; frame < 7; frame += 1) {
        manager.emit('data-tap', 'session-1', '\x1b[?2026h\x1b[?2026l');
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(wait.done()).toBe(true);
    });

    it('gives up on an agent that draws nothing, and ends at once when the start is given up', async () => {
      const silent = startWait();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(silent.done()).toBe(true);

      const stopped = startWait();
      stopped.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped.done()).toBe(true);
    });
  });

  describe('a launch that ended before its agent showed it ran', () => {
    const ABANDON_MS = 15_000;

    function ended(session: ManagedSession, exit: { exitCode?: number; signal?: number | null; intentional: boolean }): void {
      (manager as unknown as {
        noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
      }).noteLaunchEnded(session, { exitCode: exit.exitCode ?? 1, signal: exit.signal ?? null, intentional: exit.intentional });
    }

    function sentTags(): Record<string, string> {
      return reportHandledError.mock.calls[0][1] as Record<string, string>;
    }

    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it('reports a shell that exited on its own, with its code', () => {
      ended(seedSession({ reportsAgentStart: true }), { exitCode: 1, intentional: false });
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(sentTags()).toMatchObject({ stage: 'shell_exit', exit_code: '1', exit_signal: 'none' });
    });

    it('reports the signal of a shell one killed, which reads as code 0 alone', () => {
      ended(seedSession({ reportsAgentStart: true }), { exitCode: 0, signal: 9, intentional: false });
      expect(sentTags()).toMatchObject({ stage: 'shell_exit', exit_code: '0', exit_signal: '9' });
    });

    it('reports a shell that died in its startup files for an adapter that reports no start', () => {
      // Its silence proves nothing, but the shell died before the typed line ran.
      ended(seedSession({ reportsAgentStart: false }), { exitCode: 1, intentional: false });
      expect(sentTags()).toMatchObject({ stage: 'shell_exit' });
    });

    it('stays quiet for such an adapter once the typed line ran', () => {
      ended(seedSession({ reportsAgentStart: false, agentOutputAt: Date.now() }), { intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('stays quiet for a shell with no agent', () => {
      ended(seedSession({ agentParser: undefined }), { intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'SessionStart', overrides: { agentStartObservedAt: 1 } },
      { label: 'alt screen', overrides: { altScreenEnteredAt: 1 } },
      { label: 'any hook', overrides: { agentHookObservedAt: 1 } },
      { label: 'an agent session id', overrides: { agentIdReportedAt: 1 } },
    ])('stays quiet once the agent showed $label', ({ overrides }) => {
      ended(seedSession({ reportsAgentStart: true, ...overrides }), { intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('leaves a host loss to its own report', () => {
      ended(seedSession({ reportsAgentStart: true }), { exitCode: -2, intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('leaves out a hidden agent, which was never the task\'s', () => {
      const session = seedSession({ reportsAgentStart: true });
      (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('session-1');
      ended(session, { intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('does not count a quick Stop as a failure', () => {
      const session = seedSession({
        reportsAgentStart: true,
        startedAt: new Date(Date.now() - (ABANDON_MS - 1_000)).toISOString(),
      });
      ended(session, { intentional: true });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports a kill past the threshold as a person giving up', async () => {
      const session = seedSession({
        reportsAgentStart: true,
        startedAt: new Date(Date.now() - (ABANDON_MS + 1_000)).toISOString(),
      });
      ended(session, { intentional: true });
      await session.launchOutputRead;
      // Ended by no path that read the process table, so nothing can say.
      expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'kill', agent_process: 'unknown' });
    });

    it('reports a pause past the threshold as a person giving up', async () => {
      const session = seedSession({
        reportsAgentStart: true,
        status: 'suspended',
        startedAt: new Date(Date.now() - (ABANDON_MS + 1_000)).toISOString(),
      });
      ended(session, { intentional: true });
      await session.launchOutputRead;
      expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'pause' });
    });

    /**
     * Sentry DESKTOP-2J on 0.67.0: a zsh drew its prompt at once and, in an
     * earlier launch of the same run, ran the typed line 19 s after the spawn.
     * A launch of it paused at 17 s was still loading its profile, not a launch
     * that did nothing, so it is counted. A shell that ran its line at 2 s has no
     * such excuse at 17 s, and still reports.
     */
    describe('a launch stopped while its shell was still loading', () => {
      const pausedAtMs = 17_000;

      beforeEach(() => {
        vi.mocked(trackEvent).mockClear();
      });

      /**
       * An earlier launch of the same shell whose typed line ran `ranAtMs` after
       * its spawn, through the host's own `agentOutput` event.
       */
      function earlierLaunchRanLineAt(ranAtMs: number, shell = 'zsh'): void {
        seedSession({ id: 'session-0', shell, startedAt: new Date(Date.now() - ranAtMs).toISOString() });
        (manager as unknown as { handleHostEvent: (event: { type: 'agentOutput'; sessionId: string }) => void })
          .handleHostEvent({ type: 'agentOutput', sessionId: 'session-0' });
      }

      function pausedLoadingLaunch(overrides: Partial<ManagedSession> = {}): ManagedSession {
        const startedAtMs = Date.now() - pausedAtMs;
        return seedSession({
          shell: 'zsh',
          reportsAgentStart: true,
          status: 'suspended',
          suspendedBy: 'user',
          startedAt: new Date(startedAtMs).toISOString(),
          // The instant prompt: output at once, and no typed line run yet.
          firstOutputAt: startedAtMs + 500,
          ...overrides,
        });
      }

      /** A launch killed (still running when ended) while its shell was loading. */
      function killedLoadingLaunch(): ManagedSession {
        return pausedLoadingLaunch({ status: 'running', suspendedBy: undefined });
      }

      function slowShellCounts(): unknown[] {
        return vi.mocked(trackEvent).mock.calls
          .filter((call) => call[0] === 'app_error' && (call[1] as Record<string, string>).reason === 'stopped_before_shells_usual_line')
          .map((call) => call[1]);
      }

      it('counts the pause and reports nothing when the shell took longer to run its line before', async () => {
        earlierLaunchRanLineAt(19_000);
        const session = pausedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(slowShellCounts()).toEqual([expect.objectContaining({ source: 'agent_launch', ended_by: 'pause', shell: 'zsh' })]);
      });

      it('reports the pause when the shell ran its line long before that', async () => {
        earlierLaunchRanLineAt(2_000);
        const session = pausedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(slowShellCounts()).toEqual([]);
        expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'pause', paused_by: 'user', shell: 'zsh' });
      });

      it('reports the pause when no earlier launch of the shell ran its line', async () => {
        const session = pausedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(slowShellCounts()).toEqual([]);
        expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'pause' });
      });

      it('counts a kill the same way, as ended_by kill, and reports nothing', async () => {
        earlierLaunchRanLineAt(19_000);
        const session = killedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(slowShellCounts()).toEqual([expect.objectContaining({ source: 'agent_launch', ended_by: 'kill', shell: 'zsh' })]);
      });

      it('marks the launch as noted once it is counted', () => {
        earlierLaunchRanLineAt(19_000);
        const session = pausedLoadingLaunch();

        ended(session, { intentional: true });

        expect(session.launchFailureNoted).toBe(true);
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('names nobody in paused_by for a kill', async () => {
        const session = killedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'kill', paused_by: 'none' });
      });

      it('names nobody in paused_by for a pause whose record has no suspendedBy', async () => {
        const session = pausedLoadingLaunch({ suspendedBy: undefined });

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'pause', paused_by: 'none' });
      });

      it('passes a non-user suspendedBy through as paused_by', async () => {
        const session = pausedLoadingLaunch({ suspendedBy: 'auto' });

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(sentTags()).toMatchObject({ stage: 'abandoned', ended_by: 'pause', paused_by: 'auto' });
      });

      it('judges only against the same shell', async () => {
        earlierLaunchRanLineAt(19_000, 'bash');
        const session = pausedLoadingLaunch();

        ended(session, { intentional: true });
        await session.launchOutputRead;

        expect(slowShellCounts()).toEqual([]);
        expect(sentTags()).toMatchObject({ stage: 'abandoned' });
      });
    });

    /**
     * `agent_process` says whether the shell still had an agent under it when
     * the launch was ended: `present` is a CLI that ran and stayed silent,
     * `absent` a command that already ended. It is read where the launch is
     * ended, ahead of the kill, since the kill ends a live agent; and the kill
     * never waits on it.
     */
    describe('whether an agent process existed when the launch was ended', () => {
      const SHELL_PID = 4242;
      let answerListing: (rows: HostProcessInfo[]) => void;
      let failListing: (error: Error) => void;
      let listProcesses: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        listProcesses = vi.fn(() => new Promise((resolve, reject) => {
          answerListing = resolve;
          failListing = reject;
        }));
        (manager as unknown as { host: { listProcesses: typeof listProcesses } }).host.listProcesses = listProcesses;
      });

      /** Past the abandon bound and the young-session window, so kill() closes at once. */
      function seedAbandonable(overrides: Partial<ManagedSession> = {}): ManagedSession {
        return seedSession({ reportsAgentStart: true, shell: '/bin/zsh', ...overrides });
      }

      /** The PTY's exit for a session Kangentic ended, as the spawn flow reports it. */
      async function exitAfterEnd(session: ManagedSession): Promise<Record<string, string>> {
        ended(session, { exitCode: 0, signal: 1, intentional: true });
        await session.launchOutputRead;
        return sentTags();
      }

      it.each([
        { label: 'a CLI under the shell', rows: [{ pid: 5000, ppid: SHELL_PID, comm: 'claude' }], presence: 'present' },
        { label: 'only a console host', rows: [{ pid: 5000, ppid: SHELL_PID, comm: 'conhost' }], presence: 'absent' },
        { label: 'nothing', rows: [], presence: 'absent' },
      ])('reads $presence when the shell had $label under it', async ({ rows, presence }) => {
        const session = seedAbandonable();
        manager.kill('session-1');
        answerListing([{ pid: SHELL_PID, ppid: 1, comm: 'zsh' }, { pid: 77, ppid: 1, comm: 'launchd' }, ...rows]);

        expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', ended_by: 'kill', agent_process: presence });
      });

      it('sends the kill without waiting for the read', () => {
        seedAbandonable();
        manager.kill('session-1');

        expect(listProcesses).toHaveBeenCalledTimes(1);
        // The listing has not answered, and the shell was closed anyway.
        expect(killedPtys).toEqual([SHELL_PID]);
      });

      // Sentry DESKTOP-76 and DESKTOP-2J: both kills on Windows read `unknown`.
      it('names the shell it is about to kill, and reads the agent it left from a listing without it', async () => {
        const session = seedAbandonable();
        manager.kill('session-1');
        expect(listProcesses).toHaveBeenCalledWith(SHELL_PID);
        answerListing([{ pid: 5000, ppid: SHELL_PID, comm: 'claude', startedByShell: true }]);

        expect(await exitAfterEnd(session)).toMatchObject({ ended_by: 'kill', agent_process: 'present' });
      });

      it('reads unknown when the read fails', async () => {
        const session = seedAbandonable();
        manager.kill('session-1');
        failListing(new Error('pty host timed out'));

        expect(await exitAfterEnd(session)).toMatchObject({ agent_process: 'unknown' });
      });

      it('reads unknown from a listing that no longer holds the shell, which cannot see its children', async () => {
        const session = seedAbandonable();
        manager.kill('session-1');
        answerListing([{ pid: 77, ppid: 1, comm: 'launchd' }]);

        expect(await exitAfterEnd(session)).toMatchObject({ agent_process: 'unknown' });
      });

      it('reads unknown for a WSL shell, whose agent no host listing reaches', async () => {
        const session = seedAbandonable({ shell: 'wsl -d Ubuntu' });
        manager.kill('session-1');

        expect(listProcesses).not.toHaveBeenCalled();
        expect(await exitAfterEnd(session)).toMatchObject({ agent_process: 'unknown' });
      });

      it('reads it for a pause too', async () => {
        const session = seedAbandonable({ consoleCloseIsGraceful: true });
        const paused = manager.suspend('session-1');
        answerListing([{ pid: SHELL_PID, ppid: 1, comm: 'zsh' }, { pid: 5000, ppid: SHELL_PID, comm: 'node' }]);
        // The PTY's exit, which the suspend waits for after its close.
        await vi.waitFor(() => expect(killedPtys).toEqual([SHELL_PID]));
        manager.emit('exit', 'session-1', 0, true);
        await paused;

        expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', ended_by: 'pause', agent_process: 'present' });
      });

      // Sentry DESKTOP-2N on 0.64.0: a kill with `shell_printed=after_launch` still
      // sent `not_read`. The output was read at the exit, after the row had gone.
      it('reads what the launch printed when it was ended, so a row gone before the exit still says it', async () => {
        const session = seedAbandonable({ firstOutputAt: Date.now() - 60_000 });
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('$ claude\r\nzsh: command not found: claude\r\n$ ');
        manager.kill('session-1');
        answerListing([{ pid: SHELL_PID, ppid: 1, comm: 'zsh' }]);
        // The row goes before the PTY's exit lands, as a kill then a remove does.
        (manager as unknown as { registry: { delete(id: string): void } }).registry.delete('session-1');

        expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', ended_by: 'kill', output_class: 'command_not_found', cause: 'command_not_found' });
        expect(read).toHaveBeenCalledTimes(1);
      });

      // Sentry DESKTOP-2J on 0.73.1: `launcher=missing` was read after the session's folder,
      // which holds the launcher, was removed. It is read where the end is decided.
      it('reads the launcher as it was when the launch was ended, not at the report', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-launcher-at-end-'));
        try {
          const launcherPath = path.join(folder, 'launch.sh');
          fs.writeFileSync(launcherPath, '#!/bin/sh\n');
          const session = seedAbandonable({ launcherPath });
          manager.kill('session-1');
          answerListing([{ pid: SHELL_PID, ppid: 1, comm: 'zsh' }]);
          fs.rmSync(folder, { recursive: true, force: true });

          expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', launcher: 'present' });
        } finally {
          fs.rmSync(folder, { recursive: true, force: true });
        }
      });

      it('lets go of the read at the exit, so a row that outlives it keeps no copy of the ring', async () => {
        const session = seedAbandonable({ firstOutputAt: Date.now() - 60_000 });
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('$ claude\r\nzsh: command not found: claude\r\n$ ');
        manager.kill('session-1');
        answerListing([{ pid: SHELL_PID, ppid: 1, comm: 'zsh' }]);
        expect(session.launchOutputAtEnd).toBeDefined();

        await exitAfterEnd(session);

        expect(session.launchOutputAtEnd).toBeUndefined();
      });

      it('reads unreadable when that read fails, and leaves no rejection unhandled', async () => {
        const session = seedAbandonable({ firstOutputAt: Date.now() - 60_000 });
        vi.spyOn(manager, 'getLaunchOutput').mockRejectedValue(new Error('pty host timed out'));
        manager.kill('session-1');
        answerListing([]);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', output_class: 'unreadable' });
      });

      it('posts no output read for a launch that printed nothing', async () => {
        const session = seedAbandonable();
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('');
        manager.kill('session-1');
        answerListing([]);

        expect(await exitAfterEnd(session)).toMatchObject({ stage: 'abandoned', output_class: 'not_read' });
        expect(read).not.toHaveBeenCalled();
      });

      it('posts no read for a quick Stop, which is no failure', () => {
        seedAbandonable({ startedAt: new Date(Date.now() - (ABANDON_MS - 1_000)).toISOString(), consoleCloseIsGraceful: true });
        manager.kill('session-1');

        expect(listProcesses).not.toHaveBeenCalled();
      });

      it('posts no read for a launch whose agent showed it ran', () => {
        seedAbandonable({ agentStartObservedAt: 1 });
        manager.kill('session-1');

        expect(listProcesses).not.toHaveBeenCalled();
      });

      it('posts no read for a shell with no agent parser, and leaves it out of the quit list', () => {
        seedAbandonable({ agentParser: undefined });

        expect(manager.abandonedLaunchTags()).toEqual([]);

        manager.kill('session-1');

        expect(listProcesses).not.toHaveBeenCalled();
      });
    });

    it('does not read a stop of an adapter that reports no start as anything', () => {
      ended(seedSession({ reportsAgentStart: false }), { intentional: true });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports the pause the sweep asked for only the once', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ reportsAgentStart: true });
      retire();
      ended(session, { intentional: true });
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(sentTags()).toMatchObject({ stage: 'never_started' });
    });

    it('lists what a quit is about to end, for the next launch to report', () => {
      seedSession({ reportsAgentStart: true, id: 'gave-up', agentName: 'claude' });
      seedSession({ reportsAgentStart: true, id: 'quick', startedAt: new Date(Date.now() - 1_000).toISOString() });
      seedSession({ reportsAgentStart: true, id: 'ran', agentStartObservedAt: 1 });
      seedSession({ reportsAgentStart: false, id: 'silent' });
      const launches = manager.abandonedLaunchTags();
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({ agent: 'claude', ended_by: 'quit', agent_process: 'unknown', output_class: 'not_read' });
    });

    // Sentry DESKTOP-2N: a person installing an update read as a person giving up.
    it('says what began the quit on each launch it lists, user unless told otherwise', () => {
      seedSession({ reportsAgentStart: true, id: 'gave-up', agentName: 'claude' });
      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ ended_by: 'quit', quit_by: 'user' });
      expect(manager.abandonedLaunchTags(Date.now(), 'update')[0]).toMatchObject({ ended_by: 'quit', quit_by: 'update' });
      expect(manager.abandonedLaunchTags(Date.now(), 'os')[0]).toMatchObject({ quit_by: 'os' });
    });
  });

  describe('launch-failure wiring that real events and a quit reach', () => {
    beforeEach(() => {
      reportHandledError.mockClear();
    });

    function hide(sessionId = 'session-1'): void {
      (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add(sessionId);
    }

    it('stamps the id the agent reported and says the agent ran, so a silent hook does not earn a retry', async () => {
      const session = seedSession({ reportsAgentStart: true, startPath: 'board' });
      const agentRan = vi.fn();
      manager.on('agent-ran', agentRan);
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);

      capturedCallbacks?.onAgentSessionId?.('session-1', 'agent-uuid', { source: 'hook' });

      expect(typeof session.agentIdReportedAt).toBe('number');
      expect(agentRan).toHaveBeenCalledTimes(1);
      expect(manager.agentStartPending('session-1')).toBe(false);
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('spends no retry on a line the shell refused as too long: the same line gets the same answer', async () => {
      const session = seedSession({ reportsAgentStart: true, startPath: 'board' });
      session.launchOutputRead = Promise.resolve('line_too_long');

      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('keeps the retry for a conversation the CLI could not find, which starts fresh once marked', async () => {
      const session = seedSession({ reportsAgentStart: true, startPath: 'resume' });
      session.launchOutputRead = Promise.resolve('conversation_missing');

      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
    });

    it('stamps the first alt-screen entry and says the agent ran once', () => {
      const session = seedSession({ reportsAgentStart: true });
      const agentRan = vi.fn();
      manager.on('agent-ran', agentRan);
      const hostEvent = (inAltScreen: boolean): void => {
        (manager as unknown as { handleHostEvent(event: unknown): void })
          .handleHostEvent({ type: 'altScreen', sessionId: 'session-1', inAltScreen });
      };

      hostEvent(false);
      expect(session.altScreenEnteredAt).toBeUndefined();
      expect(agentRan).not.toHaveBeenCalled();

      hostEvent(true);
      expect(typeof session.altScreenEnteredAt).toBe('number');
      expect(agentRan).toHaveBeenCalledTimes(1);

      hostEvent(true);
      expect(agentRan).toHaveBeenCalledTimes(1);
    });

    it('reports an agent that exited at start once, however often it is told', () => {
      seedSession({ reportsAgentStart: true });
      manager.noteAgentExitedAtStart('session-1');
      manager.noteAgentExitedAtStart('session-1');
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentLaunchAgentExitedError');
    });

    describe('a Design agent gone before its input box', () => {
      /** One that showed it ran, with what it printed still in the host. */
      function seedDesignAgent(overrides: Partial<ManagedSession> = {}): ManagedSession {
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('could not draw Acme billing\r\n$ ');
        return seedSession({
          agentName: 'claude', startPath: 'design_agent', transient: true, designAgentFor: 'task-1',
          firstOutputAt: Date.now(), agentRanAt: Date.now(), agentStartObservedAt: Date.now(), ...overrides,
        });
      }
      function endLaunch(session: ManagedSession): void {
        (manager as unknown as {
          noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
        }).noteLaunchEnded(session, { exitCode: 1, signal: null, intentional: false });
      }

      it.each([
        { how: 'left its shell open', overrides: {}, unwatched: false, level: 'error', exitTags: { exit_by: 'agent' } },
        { how: 'took its shell with it', overrides: { status: 'exited', pty: null, exitCode: 1 } as Partial<ManagedSession>, unwatched: false, level: 'error', exitTags: { exit_by: 'pty', exit_code: '1' } },
        { how: 'nobody had messaged', overrides: {}, unwatched: true, level: 'warning', exitTags: { exit_by: 'agent' } },
      ])('is sent once when it $how, at $level, with none of its output', async ({ overrides, unwatched, level, exitTags }) => {
        const session = seedDesignAgent(overrides);
        // The exit's own report says nothing, because the agent ran.
        endLaunch(session);
        expect(reportHandledError).not.toHaveBeenCalled();

        manager.noteDesignAgentExitedAtStart('session-1', unwatched);
        // A report starts its read of the output at once, so the same read says nothing else started one.
        const read = session.launchOutputRead;
        expect(read).toBeDefined();
        manager.noteDesignAgentExitedAtStart('session-1', unwatched);
        endLaunch(session);
        expect(session.launchOutputRead).toBe(read);
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        const [error, tags, , fingerprint, sentLevel] = reportHandledError.mock.calls[0];
        expect(error.message).toBe('Agent launch failed: agent_exited (other)');
        expect(tags).toMatchObject({ stage: 'agent_exited', agent: 'claude', start_path: 'design_agent', ...exitTags });
        expect(sentLevel).toBe(level);
        expect(fingerprint.includes('unwatched')).toBe(unwatched);
        expect(JSON.stringify(reportHandledError.mock.calls)).not.toContain('Acme');
      });

      it('keeps the report of one somebody waited on when an unwatched one went first', async () => {
        seedDesignAgent();
        manager.noteDesignAgentExitedAtStart('session-1', true);
        seedDesignAgent({ id: 'session-2' });
        manager.noteDesignAgentExitedAtStart('session-2', false);
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(2));
        expect(reportHandledError.mock.calls.map((call) => call[4])).toEqual(['warning', 'error']);
      });

      it.each([
        { label: 'one stopped on purpose', overrides: { status: 'exited', pty: null, exitCode: 1, intentionalExit: true } as Partial<ManagedSession>, quitting: false },
        { label: 'one lost with the pty host', overrides: { status: 'exited', pty: null, exitCode: PTY_HOST_LOST_EXIT_CODE } as Partial<ManagedSession>, quitting: false },
        { label: 'one a quit ended', overrides: {}, quitting: true },
      ])('sends nothing for $label', ({ overrides, quitting }) => {
        const session = seedDesignAgent(overrides);
        shutdown.active = quitting;
        manager.noteDesignAgentExitedAtStart('session-1', false);
        // No report was claimed and no read of the output began, so none can follow.
        expect(session.launchFailureNoted).not.toBe(true);
        expect(session.launchOutputRead).toBeUndefined();
        expect(reportHandledError).not.toHaveBeenCalled();
      });
    });

    // Sentry DESKTOP-2J on 0.73.1: a Design agent stalled at start reported nothing until a
    // kill three minutes later, which sent `abandoned (other)` and named no screen.
    describe('a Design agent stalled before its input box', () => {
      const SCREEN_LINE = 'Quick safety check: trust this folder?';
      function seedStalled(printed: string, overrides: Partial<ManagedSession> = {}): ManagedSession {
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(printed);
        const agentParser = { namesStartupScreen: (output: string) => (output.includes(SCREEN_LINE) ? 'trust_prompt' : null) } as unknown as AgentParser;
        return seedSession({
          agentName: 'claude', startPath: 'design_agent', transient: true, designAgentFor: 'task-1',
          reportsAgentStart: true, firstOutputAt: Date.now(), agentParser, ...overrides,
        });
      }
      function endLaunch(session: ManagedSession): void {
        (manager as unknown as {
          noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
        }).noteLaunchEnded(session, { exitCode: 0, signal: 1, intentional: true });
      }

      it.each([
        { resuming: false, resumed: 'no' },
        { resuming: true, resumed: 'yes' },
      ])('sends one start_stalled at error for output that names no screen, resumed $resumed, and nothing at its kill', async ({ resuming, resumed }) => {
        const session = seedStalled('drawing Acme billing\r\n', { resuming });
        vi.mocked(trackEvent).mockClear();

        manager.noteDesignAgentStalledAtStart('session-1', false);
        expect(session.launchFailureNoted).toBe(true);
        await session.launchOutputRead;
        // Its kill and a later exit at start, the paths that reported before, send nothing more.
        manager.kill('session-1');
        endLaunch(session);
        manager.noteDesignAgentExitedAtStart('session-1', false);
        await session.launchOutputRead;

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        const [error, tags, , , level] = reportHandledError.mock.calls[0];
        expect(error.name).toBe('AgentLaunchStartStalledError');
        expect(tags).toMatchObject({ stage: 'start_stalled', start_path: 'design_agent', resumed, output_class: 'other' });
        expect(level).toBe('error');
        expect(JSON.stringify(reportHandledError.mock.calls)).not.toContain('Acme');
      });

      it('counts a screen its user answers and sends nothing, at the stall or at its kill', async () => {
        const session = seedStalled(`${SCREEN_LINE}\r\n`);
        vi.mocked(trackEvent).mockClear();

        manager.noteDesignAgentStalledAtStart('session-1', false);
        await session.launchOutputRead;
        manager.kill('session-1');
        endLaunch(session);

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(vi.mocked(trackEvent).mock.calls.filter((call) => call[0] === 'app_error').map((call) => call[1])).toEqual([
          expect.objectContaining({ source: 'agent_launch', reason: 'start_stalled_on_user_screen', agent: 'claude', startup_screen: 'trust_prompt' }),
        ]);
      });

      it('reports nothing during a quit', () => {
        const session = seedStalled('drawing\r\n');
        shutdown.active = true;
        manager.noteDesignAgentStalledAtStart('session-1', false);
        expect(session.launchFailureNoted).not.toBe(true);
        expect(reportHandledError).not.toHaveBeenCalled();
      });
    });

    // Sentry DESKTOP-4Z: the death at start is settled minutes after the exit, by
    // the capture ceiling, and its report read nothing of what the agent printed.
    describe('a death at start settled at the capture ceiling', () => {
      /** Through the manager's own capture timers: past the window, dead, then the ceiling. */
      async function settleDeathAtStart(beforeCeiling: () => void = () => undefined): Promise<Record<string, string>> {
        vi.useFakeTimers();
        const agentParser = { runtime: { sessionId: { fromHook: () => null } } } as unknown as AgentParser;
        const session = seedSession({ agentParser, agentName: 'codex', firstOutputAt: Date.now(), startedAt: new Date().toISOString() });
        (manager as unknown as {
          sessionIdManager: { init(id: string, parser: AgentParser, cwd: string, agentName: string): void };
        }).sessionIdManager.init('session-1', agentParser, '/mock/project-cwd', 'codex');
        session.agentRanAt = Date.now() + 2_000;
        await vi.advanceTimersByTimeAsync(31_000);
        Object.assign(session, { status: 'exited', pty: null, exitCode: 1, exitedAt: Date.now() });
        beforeCeiling();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        vi.useRealTimers();
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        return reportHandledError.mock.calls[0][1] as Record<string, string>;
      }

      it('reads what the session printed, which the host still holds', async () => {
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('Segmentation fault\r\n$ ');
        expect(await settleDeathAtStart()).toMatchObject({
          stage: 'agent_exited', cause: 'no_conversation', output_class: 'crashed', exit_code: '1', exit_by: 'pty',
        });
        expect(read).toHaveBeenCalledWith('session-1');
      });

      // The window posts its own read while the ring is this launch's (a late id's
      // `output_class`), so these count only the reads made at the outcome.
      it('reads nothing for a session that printed nothing of its own', async () => {
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('the last session\'s words');
        let readsAtWindow = 0;
        const tags = await settleDeathAtStart(() => {
          readsAtWindow = read.mock.calls.length;
          (manager as unknown as { registry: { get(id: string): ManagedSession } }).registry.get('session-1').firstOutputAt = null;
        });
        expect(tags).toMatchObject({ cause: 'no_conversation', output_class: 'not_read' });
        expect(read).toHaveBeenCalledTimes(readsAtWindow);
      });

      // The ring under an id is the row's own. A different row under the same id,
      // even one that printed and exited, holds output that is not this launch's.
      // A removed row never reaches the read: its status is null, so no death at
      // start is reported, and the guard has no case of its own to pin.
      it('reads nothing once another session holds the id, though that one printed', async () => {
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('the other session\'s words');
        let readsAtWindow = 0;
        const tags = await settleDeathAtStart(() => {
          readsAtWindow = read.mock.calls.length;
          const registry = (manager as unknown as { registry: { get(id: string): ManagedSession; set(id: string, session: ManagedSession): void } }).registry;
          registry.set('session-1', { ...registry.get('session-1'), firstOutputAt: Date.now() });
        });
        expect(tags).toMatchObject({ cause: 'no_conversation', output_class: 'not_read' });
        expect(read).toHaveBeenCalledTimes(readsAtWindow);
      });
    });

    it('does not double a launch already reported', () => {
      seedSession({ reportsAgentStart: true });
      retire();
      manager.noteAgentExitedAtStart('session-1');
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('reports nothing for a launch ending during a quit', () => {
      shutdown.active = true;
      const session = seedSession({ reportsAgentStart: true });
      (manager as unknown as {
        noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
      }).noteLaunchEnded(session, { exitCode: 1, signal: null, intentional: false });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('lets no retry spawn once a quit has begun', async () => {
      seedSession({ reportsAgentStart: true, startPath: 'board' });
      shutdown.active = true;
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('leaves out of the quit list a suspended session, one already reported, and a hidden one', () => {
      const longAgo = new Date(Date.now() - 60_000).toISOString();
      seedSession({ id: 'kept', reportsAgentStart: true, startedAt: longAgo });
      seedSession({ id: 'suspended', reportsAgentStart: true, startedAt: longAgo, status: 'suspended' });
      seedSession({ id: 'noted', reportsAgentStart: true, startedAt: longAgo, launchFailureNoted: true });
      seedSession({ id: 'hidden', reportsAgentStart: true, startedAt: longAgo });
      hide('hidden');
      const launches = manager.abandonedLaunchTags();
      expect(launches).toHaveLength(1);
    });
  });

  describe('whether a failed launch may retry', () => {
    it('says yes with no sign the agent ran', async () => {
      seedSession({ reportsAgentStart: true, startPath: 'board' });
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
    });

    it.each([
      { outputClass: 'login_required' as const },
      { outputClass: 'bad_configuration' as const },
    ])('says no for $outputClass, which a second launch cannot fix', async ({ outputClass }) => {
      seedSession({ reportsAgentStart: true, startPath: 'board', launchOutputRead: Promise.resolve(outputClass) });
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it.each([
      { outputClass: 'other' as const },
      { outputClass: 'command_not_found' as const },
      { outputClass: 'unknown_option' as const },
      { outputClass: 'not_read' as const },
      { outputClass: 'unreadable' as const },
    ])('says yes for $outputClass, which may be ours', async ({ outputClass }) => {
      seedSession({ reportsAgentStart: true, startPath: 'board', launchOutputRead: Promise.resolve(outputClass) });
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
    });

    it('waits for the output read before it answers', async () => {
      let finishRead!: (outputClass: 'login_required') => void;
      const launchOutputRead = new Promise<'login_required'>((resolve) => { finishRead = resolve; });
      seedSession({ reportsAgentStart: true, startPath: 'board', launchOutputRead });
      const answer = manager.mayRetryLaunch('session-1');
      finishRead('login_required');
      expect(await answer).toBe(false);
    });

    it.each([
      { label: 'a retry, which is never retried', overrides: { startPath: 'retry' as const } },
      { label: 'a late start hook', overrides: { agentStartObservedAt: 1 } },
      { label: 'any other hook', overrides: { agentHookObservedAt: 1, agentOwnEventAt: 1 } },
      { label: 'a first frame', overrides: { altScreenEnteredAt: 1 } },
      { label: 'a session id the agent gave', overrides: { agentIdReportedAt: 1 } },
      { label: 'an adapter whose silence proves nothing', overrides: { reportsAgentStart: false } },
    ])('says no for $label', async ({ overrides }) => {
      seedSession({ reportsAgentStart: true, startPath: 'board', ...overrides });
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('says no for a session that is gone', async () => {
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });
  });

  // Sentry DESKTOP-3X: PowerShell exited with STATUS_DLL_INIT_FAILED under a
  // second, before printing anything. The report went, and the task was left
  // with an exited row and no retry.
  describe('a shell that died before its typed line ran', () => {
    const DLL_INIT_FAILED = -1073741502;

    function ended(session: ManagedSession, exit: { exitCode?: number; intentional: boolean }): void {
      (manager as unknown as {
        noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
      }).noteLaunchEnded(session, { exitCode: exit.exitCode ?? DLL_INIT_FAILED, signal: null, intentional: exit.intentional });
    }

    /** The fields the PTY exit sets before the exit listener runs (`performSpawn`'s onPtyExit). */
    function exited(session: ManagedSession, exitCode: number = DLL_INIT_FAILED): void {
      session.status = 'exited';
      session.exitCode = exitCode;
      session.pty = null;
    }

    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it('is marked, still reports shell_exit, and may retry whatever the adapter reports', async () => {
      const session = seedSession({ reportsAgentStart: false, startPath: 'board' });
      ended(session, { intentional: false });
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(true);
      expect((reportHandledError.mock.calls[0][1] as Record<string, string>).stage).toBe('shell_exit');
      exited(session);
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
    });

    it('is marked even when the launch already reported', () => {
      ended(seedSession({ reportsAgentStart: true, launchFailureNoted: true }), { intentional: false });
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(true);
    });

    it('reports nothing a second time for a launch that already reported', () => {
      const reportLaunchOf = vi.spyOn(manager as unknown as { reportLaunchOf(): void }, 'reportLaunchOf');
      ended(seedSession({ reportsAgentStart: true, launchFailureNoted: true }), { intentional: false });
      expect(reportLaunchOf).not.toHaveBeenCalled();
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('may not retry once agent-run evidence lands after the mark', async () => {
      const session = seedSession({ reportsAgentStart: false, startPath: 'board' });
      ended(session, { intentional: false });
      exited(session);
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
      session.agentStartObservedAt = Date.now();
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it.each([
      { outputClass: 'login_required' as const },
      { outputClass: 'line_too_long' as const },
    ])('may not retry a marked launch whose output was $outputClass', async ({ outputClass }) => {
      const session = seedSession({
        reportsAgentStart: false, startPath: 'board', launchFailureNoted: true, launchOutputRead: Promise.resolve(outputClass),
      });
      ended(session, { intentional: false });
      exited(session);
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(true);
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('is not marked for a workflow agent session, which is transient but not a Command Terminal', () => {
      ended(seedSession({
        reportsAgentStart: true, transient: true, workflowId: 'workflow-1', taskId: 'workflow-1',
      }), { intentional: false });
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(false);
    });

    it.each([
      { label: 'an intentional exit', overrides: {}, exit: { intentional: true } },
      { label: 'a host loss', overrides: {}, exit: { exitCode: PTY_HOST_LOST_EXIT_CODE, intentional: false } },
      { label: 'a shell that printed', overrides: { firstOutputAt: Date.now() }, exit: { intentional: false } },
      { label: 'a typed line that ran', overrides: { firstOutputAt: Date.now(), agentOutputAt: Date.now() }, exit: { intentional: false } },
      { label: 'an agent that ran', overrides: { agentStartObservedAt: Date.now() }, exit: { intentional: false } },
      { label: 'a Command Terminal', overrides: { transient: true }, exit: { intentional: false } },
    ])('is not marked for $label', ({ overrides, exit }) => {
      ended(seedSession({ reportsAgentStart: true, ...overrides }), exit);
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(false);
    });

    it('is not marked during a quit', () => {
      shutdown.active = true;
      ended(seedSession({ reportsAgentStart: true }), { intentional: false });
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(false);
    });

    it('is not marked for a session hidden until adopted', () => {
      const session = seedSession({ reportsAgentStart: true });
      (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('session-1');
      ended(session, { intentional: false });
      expect(manager.shellDiedBeforeLaunch('session-1')).toBe(false);
    });

    it('may not retry a retry', async () => {
      const session = seedSession({ reportsAgentStart: false, startPath: 'retry' });
      ended(session, { intentional: false });
      exited(session);
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it('parks the exited row as paused, under its own id, with no exit code', () => {
      const session = seedSession({ reportsAgentStart: true });
      ended(session, { intentional: false });
      exited(session);
      const changed = vi.fn();
      manager.on('session-changed', changed);

      expect(manager.parkFailedLaunch('session-1')).toBe(true);
      expect(session.status).toBe('suspended');
      expect(session.exitCode).toBeNull();
      expect(changed).toHaveBeenCalledTimes(1);
      expect(changed.mock.calls[0][0]).toBe('session-1');
      expect(changed.mock.calls[0][1]).toMatchObject({ status: 'suspended' });
    });

    it('parks nothing that is not such a launch\'s exited row', () => {
      const unmarked = seedSession({ id: 'unmarked', status: 'exited' });
      const live = seedSession({ id: 'live', shellDiedBeforeLaunch: true });
      expect(manager.parkFailedLaunch('unmarked')).toBe(false);
      expect(manager.parkFailedLaunch('live')).toBe(false);
      expect(manager.parkFailedLaunch('gone')).toBe(false);
      expect(unmarked.status).toBe('exited');
      expect(live.status).toBe('running');
    });
  });

  // Sentry DESKTOP-2M: a fresh launch Kangentic ended in its first second kept
  // its minted id on a resumable record, and the next resume printed "No
  // conversation found". The end of such a launch is announced whoever ended it.
  describe('a fresh launch that ended with its CLI never run', () => {
    const MINTED = { mintedAgentSessionId: true, agentSessionId: '935a5611-0f79-4f34-a5ea-62f2a4bd7894' };

    function ended(session: ManagedSession, exit: { exitCode?: number; intentional: boolean }): void {
      (manager as unknown as {
        noteLaunchEnded(row: ManagedSession, ending: { exitCode: number; signal: number | null; intentional: boolean }): void;
      }).noteLaunchEnded(session, { exitCode: exit.exitCode ?? 1, signal: null, intentional: exit.intentional });
    }

    function announced(): ReturnType<typeof vi.fn> {
      const listener = vi.fn();
      manager.on('launch-ended-before-agent-ran', listener);
      return listener;
    }

    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it.each([
      { label: 'a Pause or a move in its first second, before the terminal printed', overrides: {}, intentional: true },
      { label: 'a shell that died on its own before it printed', overrides: {}, intentional: false },
      { label: 'a typed line that never ran, for an adapter that reports its start', overrides: { firstOutputAt: Date.now(), reportsAgentStart: true }, intentional: true },
    ])('is announced, with the ids off the session itself, for $label', ({ overrides, intentional }) => {
      const listener = announced();
      const session = seedSession({ ...MINTED, ...overrides });
      ended(session, { intentional });
      expect(listener).toHaveBeenCalledWith('session-1', 'project-1', 'task-1');
      expect(manager.agentNeverRan('session-1')).toBe(true);
    });

    it.each([
      { label: 'a resume, whose conversation an earlier launch wrote', overrides: { mintedAgentSessionId: false } },
      { label: 'a launch that minted no id', overrides: { agentSessionId: undefined } },
      { label: 'a typed line that ran', overrides: { firstOutputAt: Date.now(), agentOutputAt: Date.now(), reportsAgentStart: true } },
      // A shell whose clear the handoff test does not know never shows the line run.
      { label: 'a printed terminal under an adapter whose silence proves nothing', overrides: { firstOutputAt: Date.now(), reportsAgentStart: false } },
      { label: 'an agent that started', overrides: { agentStartObservedAt: Date.now() } },
      { label: 'an agent that entered its alt screen', overrides: { altScreenEnteredAt: Date.now() } },
      { label: 'an agent that reported its own id', overrides: { agentIdReportedAt: Date.now() } },
      { label: 'a Command Terminal', overrides: { transient: true } },
      { label: 'a workflow agent', overrides: { transient: true, workflowId: 'workflow-1' } },
      // The same session as the local positive above (no firstOutputAt), differing only by its host:
      // a remote pty has no local pid and its output starts later, so silence proves nothing.
      { label: 'a launch on an SSH host', overrides: { hostId: 'host-1' } },
      { label: 'a launch whose pty has no pid, as a remote one has none', overrides: { pty: hostPty() } },
    ])('is not announced for $label', ({ overrides }) => {
      const listener = announced();
      ended(seedSession({ ...MINTED, ...overrides }), { intentional: true });
      expect(listener).not.toHaveBeenCalled();
      expect(manager.agentNeverRan('session-1')).toBe(false);
    });

    // Sentry DESKTOP-7D: the line ran, the launch ended, and its agent never
    // showed. The launch alone cannot say no conversation exists, so it asks.
    describe('whose line ran and whose agent never showed', () => {
      const LINE_RAN = {
        ...MINTED, firstOutputAt: Date.now(), agentOutputAt: Date.now(), reportsAgentStart: true, hooksRunNode: true, nodeOnPathAtSpawn: 'yes' as const,
        startedAt: new Date(Date.now() - 39_000).toISOString(),
      };

      function unseen(): ReturnType<typeof vi.fn> {
        const listener = vi.fn();
        manager.on('launch-ended-agent-unseen', listener);
        return listener;
      }

      it.each([{ intentional: true }, { intentional: false }])('is announced apart, to be checked on disk (intentional $intentional)', ({ intentional }) => {
        const neverRan = announced();
        const listener = unseen();
        ended(seedSession(LINE_RAN), { intentional });
        expect(listener.mock.calls).toEqual([['session-1', 'project-1', 'task-1']]);
        expect(neverRan).not.toHaveBeenCalled();
        // The quit's own test does not widen: it has no time to look at the disk.
        expect(manager.agentNeverRan('session-1')).toBe(false);
      });

      it.each([
        { label: 'a node only the login shell finds', overrides: { nodeOnPathAtSpawn: 'login_shell' as const } },
        { label: 'an adapter whose hooks need no node', overrides: { hooksRunNode: undefined, nodeOnPathAtSpawn: 'no' as const } },
      ])('is announced for $label', ({ overrides }) => {
        const listener = unseen();
        ended(seedSession({ ...LINE_RAN, ...overrides }), { intentional: true });
        expect(listener.mock.calls).toEqual([['session-1', 'project-1', 'task-1']]);
      });

      it.each([
        { label: 'a resume', overrides: { mintedAgentSessionId: false } },
        { label: 'an agent that started', overrides: { agentStartObservedAt: Date.now() } },
        { label: 'an adapter whose silence proves nothing', overrides: { reportsAgentStart: false } },
        { label: 'a session a person typed into', overrides: { hasUserInput: true } },
        { label: 'hooks that had no node to run', overrides: { nodeOnPathAtSpawn: 'no' as const } },
        { label: 'hooks whose node is not known', overrides: { nodeOnPathAtSpawn: 'unknown' as const } },
        { label: 'a launch past its start bound', overrides: { startedAt: new Date(Date.now() - 60 * 60_000).toISOString() } },
        { label: 'a launch on an SSH host', overrides: { hostId: 'host-1' } },
        { label: 'a Command Terminal', overrides: { transient: true } },
      ])('is not announced for $label', ({ overrides }) => {
        const listener = unseen();
        ended(seedSession({ ...LINE_RAN, ...overrides }), { intentional: true });
        expect(listener).not.toHaveBeenCalled();
      });

      it('is not announced during a quit', () => {
        shutdown.active = true;
        const listener = unseen();
        ended(seedSession(LINE_RAN), { intentional: true });
        expect(listener).not.toHaveBeenCalled();
      });
    });

    it('is not announced for a session hidden until adopted', () => {
      const listener = announced();
      const session = seedSession(MINTED);
      (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('session-1');
      ended(session, { intentional: true });
      expect(listener).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'a quit, which marks the record itself', exitCode: 1, quitting: true },
      { label: 'a host loss', exitCode: PTY_HOST_LOST_EXIT_CODE, quitting: false },
    ])('is not announced during $label', ({ exitCode, quitting }) => {
      shutdown.active = quitting;
      const listener = announced();
      ended(seedSession(MINTED), { exitCode, intentional: false });
      expect(listener).not.toHaveBeenCalled();
    });

    it('still answers for the quit\'s own synchronous read, and false for an unknown id', () => {
      seedSession(MINTED);
      shutdown.active = true;
      expect(manager.agentNeverRan('session-1')).toBe(true);
      expect(manager.agentNeverRan('no-such-session')).toBe(false);
    });
  });

  describe('whether a launch still owes a sign its agent ran', () => {
    it('is pending for an adapter that reports its start, until the agent shows it', () => {
      seedSession({ reportsAgentStart: true });
      const agentRan = vi.fn();
      manager.on('agent-ran', agentRan);
      expect(manager.agentStartPending('session-1')).toBe(true);

      sendAgentEvent('prompt');

      expect(agentRan).toHaveBeenCalledTimes(1);
      expect(agentRan).toHaveBeenCalledWith('session-1');
      expect(manager.agentStartPending('session-1')).toBe(false);
    });

    it('says so once, however many hooks land', () => {
      seedSession({ reportsAgentStart: true });
      const agentRan = vi.fn();
      manager.on('agent-ran', agentRan);

      sendAgentEvent('prompt');
      sendAgentEvent('tool_start');

      expect(agentRan).toHaveBeenCalledTimes(1);
    });

    it('is never pending for an adapter whose silence proves nothing, or a session that is gone', () => {
      seedSession({ reportsAgentStart: false });
      expect(manager.agentStartPending('session-1')).toBe(false);
      expect(manager.agentStartPending('no-such-session')).toBe(false);
    });

    it('answers what the report found, for the notice', async () => {
      seedSession({ reportsAgentStart: true, launchOutputRead: Promise.resolve('login_required') });
      expect(await manager.launchOutputClass('session-1')).toBe('login_required');
      expect(await manager.launchOutputClass('no-such-session')).toBeUndefined();
    });
  });

  // Claude can sit at a screen it draws before it starts (its bypass warning, its
  // trust prompt; Sentry DESKTOP-2J), whose focused choice is "No, exit". An
  // automated Enter there ends Claude, so no automated key goes in until it starts.
  describe('automated keys before the agent showed it started', () => {
    it('are held for an adapter that reports its start, until a hook says it ran', async () => {
      seedSession({ reportsAgentStart: true });
      expect(manager.automatedKeysBlocker('session-1')).toBe('the agent has not shown it started');

      const clearance = waitForAutomatedKeysClearance(manager, 'session-1', { timeoutMs: 60_000, source: 'test' });
      sendAgentEvent('session_start');

      await expect(clearance).resolves.toBe('clear');
      expect(manager.automatedKeysBlocker('session-1')).toBeNull();
    });

    it('are not held for an adapter whose silence proves nothing', () => {
      seedSession({ reportsAgentStart: false });
      expect(manager.automatedKeysBlocker('session-1')).toBeNull();
    });

    it('are not held for an agent taken back from a host, which started before the quit', () => {
      seedSession({ reportsAgentStart: true, agentStartObservedAt: Date.now() });
      expect(manager.automatedKeysBlocker('session-1')).toBeNull();
    });
  });

  describe('a retry that worked', () => {
    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it('reports the recovery on its first sign, once', () => {
      seedSession({ reportsAgentStart: true, startPath: 'retry' });
      sendAgentEvent('session_start');
      sendAgentEvent('prompt');
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentLaunchRecoveredError');
    });

    it('stays quiet for a launch that was no retry', () => {
      seedSession({ reportsAgentStart: true, startPath: 'board' });
      sendAgentEvent('session_start');
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('takes no synthesized SessionEnd for a sign the agent ran', () => {
      const session = seedSession({ reportsAgentStart: true, startPath: 'retry' });
      sendAgentEvent('session_end');
      expect(session.agentHookObservedAt).toBeUndefined();
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  // Sentry DESKTOP-7D: a skipped retry sent nothing.
  describe('what became of a retry', () => {
    beforeEach(() => {
      reportHandledError.mockClear();
    });

    async function sent(): Promise<unknown[][]> {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return reportHandledError.mock.calls as unknown[][];
    }

    it('goes as a warning of its own, with the launch\'s tags and what its output read', async () => {
      seedSession({ reportsAgentStart: true, launchOutputRead: Promise.resolve('conversation_missing') });
      manager.launchRetryReporter('session-1')('resume_miss');

      const calls = await sent();
      expect(calls).toHaveLength(1);
      const [error, tags, , fingerprint, level] = calls[0];
      expect((error as Error).name).toBe('AgentLaunchRetryOutcomeError');
      expect(tags).toMatchObject({ stage: 'retry_outcome', retry: 'resume_miss', output_class: 'conversation_missing', attempt: '1', shell: 'pwsh' });
      expect(fingerprint).toEqual(['agent-launch', 'retry_outcome', 'resume_miss']);
      expect(level).toBe('warning');
    });

    it('still goes once the row has left the registry, and after the launch\'s own report', async () => {
      const session = seedSession({ reportsAgentStart: true, launchFailureNoted: true });
      const note = manager.launchRetryReporter('session-1');
      (manager as unknown as { registry: { delete(id: string): void } }).registry.delete('session-1');
      note('made');
      expect(await sent()).toHaveLength(1);
      expect(session.launchFailureNoted).toBe(true);
    });

    it('sends each word once a run, so one word never hides another', async () => {
      seedSession({ reportsAgentStart: true });
      const note = manager.launchRetryReporter('session-1');
      note('not_allowed');
      note('not_allowed');
      note('made');
      expect((await sent()).map(([, tags]) => (tags as Record<string, string>).retry)).toEqual(['not_allowed', 'made']);
    });

    it.each(['login_required', 'bad_configuration'] as const)('sends nothing for the user\'s own setup (%s), as its launch report does not', async (outputClass) => {
      seedSession({ reportsAgentStart: true, launchOutputRead: Promise.resolve(outputClass) });
      manager.launchRetryReporter('session-1')('not_allowed');
      expect(await sent()).toHaveLength(0);
    });

    it('sends nothing during a quit, or for a session it does not know', async () => {
      seedSession({ reportsAgentStart: true });
      manager.launchRetryReporter('no-such-session')('made');
      const note = manager.launchRetryReporter('session-1');
      shutdown.active = true;
      note('made');
      expect(await sent()).toHaveLength(0);
    });

    // DESKTOP-7D itself: the CLI ran and said why it ended, so no retry was ever weighed.
    it('reads not_considered on a CLI that named its own failure', async () => {
      seedSession({ reportsAgentStart: true, agentStartObservedAt: Date.now() });
      manager.noteAgentExitedAtStart('session-1');
      const calls = await sent();
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({ stage: 'agent_exited', retry: 'not_considered' });
    });
  });

  // The session-id report's `prompt_seen` reads this stamp off the row.
  describe('a prompt the agent took', () => {
    it('stamps the first Prompt event on the row, and keeps that first time', () => {
      const session = seedSession({ reportsAgentStart: true });
      sendAgentEvent('session_start');
      expect(session.promptObservedAt).toBeUndefined();
      sendAgentEvent('prompt');
      const first = session.promptObservedAt;
      expect(typeof first).toBe('number');
      sendAgentEvent('prompt');
      expect(session.promptObservedAt).toBe(first);
    });

    // The PTY tracker pushes a Prompt of its own for a session's first frame
    // (`PromptReason.PtyActivity`). Stamped, it made a boot frame read as the
    // first prompt, and a capture minutes later as late by it (Sentry DESKTOP-4C).
    it('takes no PTY output standing in for a prompt, and still takes the real one after it', () => {
      const session = seedSession({ reportsAgentStart: true });
      sendAgentEvent('prompt', 'session-1', PromptReason.PtyActivity);
      expect(session.promptObservedAt).toBeUndefined();
      sendAgentEvent('prompt');
      expect(typeof session.promptObservedAt).toBe('number');
    });
  });

  describe('a shell the sweep cannot judge', () => {
    function armCheck(sessionId = 'session-1'): void {
      (manager as unknown as { armUnjudgedLaunchCheck(id: string): void }).armUnjudgedLaunchCheck(sessionId);
    }

    beforeEach(() => {
      reportHandledError.mockClear();
      vi.useFakeTimers();
    });

    it('reports a launch that showed nothing by the ceiling, and pauses nothing', () => {
      sweep.available = false;
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      seedSession({ reportsAgentStart: true });
      armCheck();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', judge: 'timer' });
      expect(neverStarted).not.toHaveBeenCalled();
    });

    // A shell that is merely slow to reach its agent is not a failed launch. The
    // timer waits the start ceiling, not the 30 s grace, so a profile that runs
    // for a minute does not read as a launch that never started.
    //
    // Red-green: arm the timer at the spawn grace instead of UNRUN_LINE_CEILING_MS
    // in armUnjudgedLaunchCheck and this fails.
    it('reports nothing until the ceiling, then reports', () => {
      sweep.available = false;
      seedSession({ reportsAgentStart: true, startedAt: new Date().toISOString() });
      armCheck();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS - 1);
      expect(reportHandledError).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    // The line waits on a slow shell here as it does where the sweep judges (#1424), and a shell
    // that stopped short of it is reported at two minutes as before. The look reads the output
    // itself, since `checkPendingLaunchOutput` reads nothing under WSL or with the watcher off.
    describe.each([
      { label: 'with the watcher off', seed: (): Partial<ManagedSession> => { sweep.available = false; return {}; } },
      { label: 'under WSL', seed: (): Partial<ManagedSession> => ({ shell: 'wsl -d Ubuntu' }) },
      { label: 'on an SSH host', seed: (): Partial<ManagedSession> => ({ hostId: 'host-1', shell: '/bin/bash', pty: hostPty() }) },
    ])('$label', ({ seed }) => {
      const TWO_MINUTES_MS = 120_000;
      const ECHOED_LINE = 'dev@box:~$ clear; claude --resume';

      function armFreshLaunch(printed: string): void {
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(printed);
        seedSession({
          reportsAgentStart: true,
          startedAt: new Date().toISOString(),
          firstOutputAt: Date.now(),
          lastOutputAt: Date.now(),
          typedLineEcho: 'clear; claude --resume',
          ...seed(),
        });
        armCheck();
        (manager as unknown as { armUnrunLineLook(id: string): void }).armUnrunLineLook('session-1');
      }

      it('waits on a shell that has echoed the line, and reports once at the bound', async () => {
        armFreshLaunch(ECHOED_LINE);
        await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS - 1);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ judge: 'timer', start_wait_s: 'over_240' });
      });

      it('reports a shell stopped at its bare prompt at two minutes', async () => {
        armFreshLaunch('dev@box:~$ ');
        await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS - 1);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ judge: 'timer', start_wait_s: '120_150' });
      });
    });

    // Red-green: report at the ceiling whatever `agentOutputAt` says and this fails.
    it('waits out the grace of a line the shell ran late, then reports once', () => {
      sweep.available = false;
      const session = seedSession({ reportsAgentStart: true, startedAt: new Date().toISOString() });
      armCheck();
      vi.advanceTimersByTime(100_000);
      session.agentOutputAt = Date.now();
      vi.advanceTimersByTime(59_999);
      expect(reportHandledError).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', judge: 'timer' });
    });

    it('reports a WSL shell, which the sweep never judges', () => {
      seedSession({ reportsAgentStart: true, shell: 'wsl -d Ubuntu' });
      armCheck();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ judge: 'timer', shell: 'other' });
    });

    it('reports a launch on an SSH host, which the sweep has no tree for', () => {
      seedSession({ reportsAgentStart: true, hostId: 'host-1', shell: '/bin/bash', pty: hostPty() });
      armCheck();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ judge: 'timer' });
    });

    it('reports nothing for a host launch while its link is down, since its hooks are held', () => {
      seedSession({ reportsAgentStart: true, hostId: 'host-1', shell: '/bin/bash', pty: hostPty() });
      armCheck();
      (manager as unknown as { hostsWithLinkDown: Set<string> }).hostsWithLinkDown.add('host-1');
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('stays quiet once the agent showed it ran', () => {
      sweep.available = false;
      const session = seedSession({ reportsAgentStart: true });
      armCheck();
      session.agentStartObservedAt = Date.now();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'killed', undo: (session: ManagedSession) => { session.status = 'exited'; session.pty = null; } },
      { label: 'suspended', undo: (session: ManagedSession) => { session.status = 'suspended'; } },
      { label: 'removed', undo: () => { (manager as unknown as { registry: { delete(id: string): boolean } }).registry.delete('session-1'); } },
      { label: 'hidden until adopted', undo: () => { (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('session-1'); } },
    ])('reports nothing for a session $label before the ceiling', ({ undo }) => {
      sweep.available = false;
      const session = seedSession({ reportsAgentStart: true });
      armCheck();
      undo(session);
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('arms nothing where the sweep can judge', () => {
      seedSession({ reportsAgentStart: true });
      armCheck();
      vi.advanceTimersByTime(UNRUN_LINE_CEILING_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  describe('a launch that never started', () => {
    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it('reports a shell\'s own failure for an adapter that reports no start, and retires as usual', async () => {
      const session = seedSession({ firstOutputAt: Date.now() });
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('$ aider\r\nzsh: command not found: aider\r\n$ ');
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      retire();
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', output_class: 'command_not_found' });
      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('exited');
    });

    it('reports a task session retired with no sign its agent started, once', () => {
      seedSession({ reportsAgentStart: true });
      retire();
      retire();
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('reports a Command Terminal retired at the ceiling', () => {
      seedSession({
        transient: true,
        reportsAgentStart: true,
        startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString(),
      });
      retire();
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('does not report a task session whose agent sent SessionStart and left', () => {
      // A task session's evidence had no stamp before this report: a plain
      // `/exit` would read as a launch that never started.
      seedSession({ reportsAgentStart: true });
      sendAgentEvent('session_start');
      retire();
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('does not report an adapter that reports no start', () => {
      seedSession();
      retire();
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('hands a task to its pause instead of retiring it, so its Resume stands', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ reportsAgentStart: true });

      retire();

      expect(neverStarted).toHaveBeenCalledTimes(1);
      expect(neverStarted.mock.calls[0][0]).toBe('session-1');
      expect(session.status).toBe('running');
      expect(session.overrideExitCode).toBeUndefined();
      expect(killedPtys).toEqual([]);
    });

    it('retires the row when the listener calls it again after a pause that did not land, reporting once', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ reportsAgentStart: true });

      retire();
      retire();

      expect(neverStarted).toHaveBeenCalledTimes(1);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(session.status).toBe('exited');
      expect(killedPtys).toEqual([4242]);
    });

    it('retires a session hidden until adopted instead of announcing it to a pause nobody may learn of', () => {
      // `emit` returns false for a hidden session, so the listener never hears
      // of it and the retire must fall through to the kill, or it stays a
      // running phantom.
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ reportsAgentStart: true });
      (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('session-1');

      retire();

      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('exited');
      expect(killedPtys).toEqual([4242]);
    });

    it('ends a Command Terminal as before, with no pause', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      seedSession({
        transient: true,
        reportsAgentStart: true,
        startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString(),
      });

      retire();

      expect(neverStarted).not.toHaveBeenCalled();
      expect(killedPtys).toEqual([4242]);
    });

    it('keeps the exited row a workflow\'s agent restarts from', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ transient: true, workflowId: 'workflow-1', taskId: 'workflow-1', reportsAgentStart: true });

      retire();

      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('exited');
    });
  });

  describe('a board launch\'s start bound (DESKTOP-2E)', () => {
    const namesMiss = {
      namesMissingConversation: (output: string, id: string) => output.includes(`No conversation found with session ID: ${id}`),
    } as unknown as AgentParser;

    function outputSeen(sessionId = 'session-1'): void {
      (manager as unknown as { handleHostEvent(event: { type: 'outputSeen'; sessionId: string; chunks: number }): void })
        .handleHostEvent({ type: 'outputSeen', sessionId, chunks: 1 });
    }

    function armStartBound(sessionId = 'session-1'): void {
      (manager as unknown as { armLaunchStartBound(id: string): void }).armLaunchStartBound(sessionId);
    }

    beforeEach(() => {
      reportHandledError.mockClear();
    });

    it('does not judge a task whose shell is still starting its agent, past the grace and short of the ceiling', () => {
      // Install A: a Windows PowerShell whose profile ran past 30 s. The line
      // ran once the shell got to it (measured late, never lost), but the sweep
      // had already paused the task and spent its retry.
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000) });

      expect(isCandidate()).toBe(false);
      retire();

      expect(neverStarted).not.toHaveBeenCalled();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(session.status).toBe('running');
      expect(killedPtys).toEqual([]);
    });

    it('judges the same launch once the start ceiling has passed, as before', () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      seedSession({ reportsAgentStart: true, startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString() });

      expect(isCandidate()).toBe(true);
      retire();

      expect(neverStarted).toHaveBeenCalledTimes(1);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it.each([
      { outputClass: 'no_such_file', output: '$ claude\r\nzsh: no such file or directory: /opt/claude\r\n$ ', overrides: {} },
      { outputClass: 'line_too_long', output: 'C:\\project>cls & claude\r\nThe input line is too long.\r\n', overrides: {} },
      {
        outputClass: 'conversation_missing',
        output: 'No conversation found with session ID: conversation-1\r\nPS C:\\project> ',
        overrides: { agentParser: namesMiss, resuming: true, agentSessionId: 'conversation-1' },
      },
    ])('judges a launch whose output names $outputClass at the grace, and asks the sweep to look now', async ({ output, overrides }) => {
      const session = seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000), ...overrides });
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(output);

      outputSeen();

      await vi.waitFor(() => expect(isCandidate()).toBe(true));
      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
      // A look, not a report: the sweep reports once, when it judges.
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(session.launchFailureNoted).toBeUndefined();
    });

    describe('a shell refusing a word the person typed', () => {
      const refusalOutput = '$ clear; claude --x\r\nzsh: command not found: lss\r\n$ ';
      const grace = { reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000), typedLine: 'clear; claude --x' };

      it('is not taken for the launch failing, so a live agent is not retired over a typo', async () => {
        const session = seedSession({ ...grace, hasUserInput: true });
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(refusalOutput);

        outputSeen();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      });

      it('is judged as the launch failing when nobody typed, which is the control', async () => {
        seedSession({ ...grace });
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(refusalOutput);

        outputSeen();

        await vi.waitFor(() => expect(isCandidate()).toBe(true));
        expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
      });
    });

    it('keeps waiting on output that names no cause', async () => {
      seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000) });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('Loading personal and system profiles took 31204ms.\r\nPS C:\\project> ');

      outputSeen();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-2N: five quit events, each `not_read`, since a quit cannot read
    // the host's ring. The start bound's read before it keeps its class for the quit.
    it('keeps the class it read for a quit to record, with who wrote output that named no cause', async () => {
      seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000) });
      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ output_class: 'not_read' });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('    + CategoryInfo          : ParserError: (:) []\r\nPS C:\\project> ');

      outputSeen();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const [launch] = manager.abandonedLaunchTags();
      expect(launch).toMatchObject({ ended_by: 'quit', output_class: 'other', other_from: 'shell' });
      expect(JSON.stringify(launch)).not.toContain('ParserError');
    });

    // Sentry DESKTOP-36: the quit's report carries the word for which term the shell
    // quoted, which needs the line main typed, kept on the row.
    it('keeps the word for the term a shell could not run, read against the typed line, for a quit to record', async () => {
      seedSession({
        reportsAgentStart: true,
        startedAt: insideStartBound(),
        firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000),
        // This file mocks the clear prelude to nothing, so the line is typed without it.
        typedLine: launchCaptures.windowsTermTypedLines.pwsh7MissingHead.replace('Clear-Host; ', ''),
      });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(launchCaptures.pwsh7MissingHead);

      outputSeen();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'head' });
    });

    // Sentry DESKTOP-76: a Claude whose Git Bash hooks found no node never showed it
    // started. The quit's record says where node came from at the spawn.
    it('records where the hooks\' node came from at the spawn, for a quit to send', () => {
      seedSession({ reportsAgentStart: true, hooksRunNode: true, nodeOnPathAtSpawn: 'no', startedAt: insideStartBound() });
      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ ended_by: 'quit', node_on_path: 'no' });
    });

    // Sentry DESKTOP-2J: a Claude launch stopped at its bypass warning. The screen is
    // kept for the quit, and it names no failure, so the launch is not retired on it.
    it('keeps the startup screen it read for a quit to record, and leaves the launch to the sweep', async () => {
      seedSession({
        reportsAgentStart: true,
        startedAt: insideStartBound(),
        firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000),
        agentParser: { namesStartupScreen: () => 'bypass_warning' } as unknown as ManagedSession['agentParser'],
      });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('the screen Claude drew');

      outputSeen();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ output_class: 'startup_screen', startup_screen: 'bypass_warning' });
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('replaces what an earlier read kept when a later read names a cause, and drops who wrote it', async () => {
      vi.useFakeTimers();
      seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000) });
      const read = vi.spyOn(manager, 'getLaunchOutput')
        .mockResolvedValueOnce('    + CategoryInfo          : ParserError: (:) []\r\nPS C:\\project> ')
        .mockResolvedValueOnce('$ claude\r\nzsh: command not found: claude\r\n$ ');

      outputSeen();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(manager.abandonedLaunchTags()[0]).toMatchObject({ output_class: 'other', other_from: 'shell' });

      outputSeen();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(2);

      const [launch] = manager.abandonedLaunchTags();
      expect(launch).toMatchObject({ ended_by: 'quit', output_class: 'command_not_found' });
      expect(launch).not.toHaveProperty('other_from');
    });

    it('reads one output at a time, and reads again for output that landed during a read', async () => {
      vi.useFakeTimers();
      seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000) });
      const answers: Array<(text: string) => void> = [];
      const read = vi.spyOn(manager, 'getLaunchOutput').mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));

      outputSeen();
      outputSeen();
      outputSeen();
      expect(read).toHaveBeenCalledTimes(1);

      answers[0]('PS C:\\project> ');
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads nothing inside the grace, where the agent has not had its chance', () => {
      seedSession({ reportsAgentStart: true, startedAt: new Date(Date.now() - 2_000).toISOString(), firstOutputAt: Date.now() - 1_900 });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('zsh: no such file or directory: /opt/claude\r\n');

      outputSeen();

      expect(read).not.toHaveBeenCalled();
    });

    it('reads nothing for a launch whose agent already showed it ran', () => {
      seedSession({ reportsAgentStart: true, startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000), agentStartObservedAt: Date.now() - 30_000 });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('zsh: no such file or directory: /opt/claude\r\n');

      outputSeen();

      expect(read).not.toHaveBeenCalled();
    });

    it('reads the output at the grace, and asks the sweep to look at the ceiling, for a launch that shows nothing', async () => {
      vi.useFakeTimers();
      seedSession({ reportsAgentStart: true, startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('PS C:\\project> ');

      armStartBound();
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS - 1);
      expect(read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS - SPAWN_GRACE_MS);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
      expect(isCandidate()).toBe(true);
    });

    it('still reads at the grace when its timer fires before the clock reaches it', async () => {
      // Node starts a timer from the loop's cached time, so it can fire with
      // Date.now() a few ms short of its target. This read is the only one
      // that sees failure output printed early and never followed by more.
      vi.useFakeTimers();
      seedSession({ reportsAgentStart: true, startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('zsh: no such file or directory: /opt/claude\r\n');

      armStartBound();
      // Set the clock back without firing anything, so the timer fires 5 ms early.
      vi.setSystemTime(Date.now() - 5);
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS);
      await vi.advanceTimersByTimeAsync(5);

      expect(read).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(isCandidate()).toBe(true));
    });

    it('asks nothing at the ceiling for a launch whose agent ran', async () => {
      vi.useFakeTimers();
      const session = seedSession({ reportsAgentStart: true, startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('PS C:\\project> ');

      armStartBound();
      await vi.advanceTimersByTimeAsync(10_000);
      session.agentStartObservedAt = Date.now();
      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('arms nothing where the sweep cannot judge, which the unjudged-launch timer covers', async () => {
      vi.useFakeTimers();
      seedSession({ reportsAgentStart: true, shell: 'wsl -d Ubuntu', startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('zsh: no such file or directory: /opt/claude\r\n');

      armStartBound();
      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS);

      expect(read).not.toHaveBeenCalled();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-4Z on 0.75.0: a slow Windows PowerShell printed at 5 s, the PTY tracker's
    // silence idle landed 3 s later, and the sweep took that for an agent that ran. It ended the
    // launch at 33 s with the typed line still waiting in the shell.
    describe('a launch whose only sign is a stand-in the shell\'s own output made (DESKTOP-4Z)', () => {
      const SILENCE_IDLE = { standIn: 'the silence idle', type: 'idle', detail: IdleReason.Silence };
      const OUTPUT_PROMPT = { standIn: 'the first-output prompt', type: 'prompt', detail: PromptReason.PtyActivity };
      const standIns = [SILENCE_IDLE, OUTPUT_PROMPT];
      const pastBound = (): string => new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString();

      /** Past the grace, short of the bound, with shell output, one stand-in and no line run. */
      function seedStandInOnly(overrides: Partial<ManagedSession> = {}, { type, detail } = SILENCE_IDLE): ManagedSession {
        const session = seedSession({ startedAt: insideStartBound(), firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000), ...overrides });
        sendAgentEvent(type, session.id, detail);
        // The bug's shape: the stamp every event sets is there, and nothing of the agent's own.
        expect(session.agentHookObservedAt).toEqual(expect.any(Number));
        expect(session.agentOwnEventAt).toBeUndefined();
        return session;
      }

      it.each(standIns)('is not judged at the grace on $standIn', (standIn) => {
        const session = seedStandInOnly({}, standIn);

        expect(isCandidate()).toBe(false);
        retire();

        expect(session.status).toBe('running');
        expect(killedPtys).toEqual([]);
      });

      it.each(standIns)('does not end a Command Terminal at the grace on $standIn', (standIn) => {
        seedStandInOnly({ transient: true }, standIn);

        expect(isCandidate()).toBe(false);
        retire();

        expect(killedPtys).toEqual([]);
      });

      it('is still not judged once the shell has run the line, which makes the stand-in no more the agent\'s', () => {
        seedStandInOnly({ agentOutputAt: Date.now() - 1_000 });
        expect(isCandidate()).toBe(false);
      });

      it.each<{ sign: string; show: (session: ManagedSession) => void }>([
        { sign: 'an alt screen', show: (session) => { session.altScreenEnteredAt = Date.now(); } },
        { sign: 'an event of its own', show: () => sendAgentEvent('tool_start') },
        { sign: 'a session id of its own', show: (session) => { session.agentIdReportedAt = Date.now(); } },
        { sign: 'nothing, past its bound', show: (session) => { session.startedAt = pastBound(); } },
      ])('is judged once it shows $sign', ({ show }) => {
        const session = seedStandInOnly();
        expect(isCandidate()).toBe(false);
        show(session);
        expect(isCandidate()).toBe(true);
      });

      it('has its output read at the grace, and is judged then when that names a cause', async () => {
        const session = seedStandInOnly();
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('$ agy\r\nzsh: no such file or directory: /opt/agy\r\n$ ');

        outputSeen();

        await vi.waitFor(() => expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1'));
        expect(session.launchFailureIdentifiedBy).toBe('named_cause');
        expect(isCandidate()).toBe(true);
      });

      it.each([
        { order: 'after its bound was armed', standInFirst: false },
        { order: 'before its bound was armed', standInFirst: true },
      ])('gets both looks when the stand-in lands $order', async ({ standInFirst }) => {
        vi.useFakeTimers();
        seedSession({ startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('PS C:\\project> ');

        if (standInFirst) sendAgentEvent('idle', 'session-1', IdleReason.Silence);
        armStartBound();
        if (!standInFirst) sendAgentEvent('idle', 'session-1', IdleReason.Silence);

        await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS);
        expect(read).toHaveBeenCalledTimes(1);
        expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS - SPAWN_GRACE_MS);
        expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
        expect(isCandidate()).toBe(true);
      });

      it('exits at its bound, with no pause, for an adapter whose silence proves nothing', () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const session = seedStandInOnly({ startedAt: pastBound() });

        retire();

        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('exited');
      });

      // Droid reports its start and is read from its terminal output too, so it gets stand-ins.
      it('pauses at its bound for an adapter that reports its start, as a silent launch does', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('PS C:\\project> ');
        const session = seedStandInOnly({ reportsAgentStart: true, startedAt: pastBound() });

        retire();

        expect(neverStarted).toHaveBeenCalledTimes(1);
        expect(session.status).toBe('running');
        expect(killedPtys).toEqual([]);
        // The report waits for its own read of the output.
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started' });
      });

      function hostEvent(event: { type: 'agentOutput'; sessionId: string } | { type: 'altScreen'; sessionId: string; inAltScreen: boolean }): void {
        (manager as unknown as { handleHostEvent(received: typeof event): void }).handleHostEvent(event);
      }

      it.each<{ by: string; show: () => void }>([
        { by: 'the shell running the line', show: () => hostEvent({ type: 'agentOutput', sessionId: 'session-1' }) },
        { by: 'an alt screen', show: () => hostEvent({ type: 'altScreen', sessionId: 'session-1', inAltScreen: true }) },
      ])('counts no agent as run on a stand-in until $by, and says so once', ({ show }) => {
        const agentRan = vi.fn();
        manager.on('agent-ran', agentRan);
        seedStandInOnly({ reportsAgentStart: true });

        expect(agentRan).not.toHaveBeenCalled();
        expect(manager.agentStartPending('session-1')).toBe(true);
        expect(manager.automatedKeysBlocker('session-1')).toBe('the agent has not shown it started');

        show();
        expect(agentRan).toHaveBeenCalledExactlyOnceWith('session-1');
        expect(manager.agentStartPending('session-1')).toBe(false);
        expect(manager.automatedKeysBlocker('session-1')).toBeNull();

        show();
        sendAgentEvent('session_start');
        expect(agentRan).toHaveBeenCalledTimes(1);
      });

      // With no stand-in, the line running is the shell's doing alone.
      it('counts no agent as run when the shell runs the line and nothing else has shown', async () => {
        const agentRan = vi.fn();
        manager.on('agent-ran', agentRan);
        const session = seedSession({ reportsAgentStart: true, startPath: 'board', startedAt: insideStartBound() });

        hostEvent({ type: 'agentOutput', sessionId: 'session-1' });

        expect(session.agentOutputAt).toEqual(expect.any(Number));
        expect(agentRan).not.toHaveBeenCalled();
        expect(manager.agentStartPending('session-1')).toBe(true);
        expect(await manager.mayRetryLaunch('session-1')).toBe(true);
      });

      // The order a healthy shell gives: the line runs, then the tracker makes its stand-in.
      it('counts a stand-in as the agent running once the shell has run the line', () => {
        const agentRan = vi.fn();
        manager.on('agent-ran', agentRan);
        seedSession({ reportsAgentStart: true, startedAt: insideStartBound() });
        hostEvent({ type: 'agentOutput', sessionId: 'session-1' });
        expect(agentRan).not.toHaveBeenCalled();

        sendAgentEvent('idle', 'session-1', IdleReason.Silence);

        expect(agentRan).toHaveBeenCalledExactlyOnceWith('session-1');
        expect(manager.agentStartPending('session-1')).toBe(false);
      });

      it('counts a stand-in at once for an adapter whose silence proves nothing', () => {
        const agentRan = vi.fn();
        manager.on('agent-ran', agentRan);
        seedStandInOnly({ reportsAgentStart: false });
        expect(agentRan).toHaveBeenCalledExactlyOnceWith('session-1');
      });

      it('reports no recovery for a retry on a stand-in alone, and does on its first real hook', () => {
        seedStandInOnly({ reportsAgentStart: true, startPath: 'retry' });
        expect(reportHandledError).not.toHaveBeenCalled();

        sendAgentEvent('session_start');
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentLaunchRecoveredError');
      });

      // The call takes the session's one launch report even when it sends nothing, and a launch
      // with a stand-in still owes its session-id answer.
      it.each([
        { label: 'keeps', sign: 'only a stand-in', standIn: true, taken: undefined },
        { label: 'takes', sign: 'no sign at all', standIn: false, taken: true },
      ])('$label the launch report when it retires an adapter whose silence proves nothing, with $sign', ({ standIn, taken }) => {
        const overrides: Partial<ManagedSession> = { reportsAgentStart: false, startedAt: pastBound() };
        const session = standIn ? seedStandInOnly(overrides) : seedSession(overrides);
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('PS C:\\project> ');

        retire();

        expect(session.status).toBe('exited');
        expect(session.launchFailureNoted).toBe(taken);
      });

      it.each([
        { label: 'its line was not seen to run', overrides: { reportsAgentStart: true }, retries: true },
        { label: 'its line ran, so its prompt may have', overrides: { reportsAgentStart: true, agentOutputAt: 1 }, retries: false },
        { label: 'its adapter\'s silence proves nothing', overrides: { reportsAgentStart: false }, retries: false },
      ])('answers the one retry with $retries when $label', async ({ overrides, retries }) => {
        seedStandInOnly({ startPath: 'board', ...overrides });
        expect(await manager.mayRetryLaunch('session-1')).toBe(retries);
      });
    });
  });

  describe('a launch on an SSH host, whose PTY has no pid here (DESKTOP-4Y)', () => {
    /**
     * The watcher has no process tree for a host session (`getSessionRootPid`
     * answers null for it), so a request for the sweep to look goes nowhere. A host
     * launch is judged at the grace on its output alone, and only when that
     * output names a cause.
     */
    const namesMiss = {
      namesMissingConversation: (output: string, id: string) => output.includes(`No conversation found with session ID: ${id}`),
    } as unknown as AgentParser;
    const MISSING_CONVERSATION_OUTPUT = 'No conversation found with session ID: conversation-1\r\n[dev@host project]$ ';

    let hostKills: number;

    /** A resume of a conversation that never took a turn, past the grace, on host `host-1`. */
    function seedHostResume(overrides: Partial<ManagedSession> = {}): ManagedSession {
      return seedSession({
        pty: hostPty(() => { hostKills += 1; }),
        hostId: 'host-1',
        shell: '/bin/bash',
        reportsAgentStart: true,
        resuming: true,
        agentSessionId: 'conversation-1',
        agentParser: namesMiss,
        startedAt: insideStartBound(),
        firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000),
        ...overrides,
      });
    }

    function outputSeen(sessionId = 'session-1'): void {
      (manager as unknown as { handleHostEvent(event: { type: 'outputSeen'; sessionId: string; chunks: number }): void })
        .handleHostEvent({ type: 'outputSeen', sessionId, chunks: 1 });
    }

    function armStartBound(sessionId = 'session-1'): void {
      (manager as unknown as { armLaunchStartBound(id: string): void }).armLaunchStartBound(sessionId);
    }

    function setLinkDown(hostId: string): void {
      (manager as unknown as { hostsWithLinkDown: Set<string> }).hostsWithLinkDown.add(hostId);
    }

    beforeEach(() => {
      hostKills = 0;
      reportHandledError.mockClear();
    });

    it('pauses a resume whose output says the conversation is missing, at the grace, through agent-never-started', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      seedHostResume();
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      outputSeen();

      await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
      expect(neverStarted.mock.calls[0][0]).toBe('session-1');
      // The sweep has no tree for a host session, so a request to it would go nowhere.
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started' });
    });

    // The start bound reads this launch's output, so its retirement has to follow (DESKTOP-4Z).
    it('pauses a launch whose only sign is a stand-in when its output names a cause', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedHostResume();
      sendAgentEvent('idle', 'session-1', IdleReason.Silence);
      expect(session.agentHookObservedAt).toEqual(expect.any(Number));
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      outputSeen();

      await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
    });

    it('retires the row when nothing takes the pause, so the task is not left running', async () => {
      const session = seedHostResume();
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      outputSeen();

      await vi.waitFor(() => expect(session.status).toBe('exited'));
      expect(hostKills).toBe(1);
    });

    it('reads the output at the grace from the start bound, as it does for a local launch', async () => {
      vi.useFakeTimers();
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      seedHostResume({ startedAt: new Date().toISOString(), firstOutputAt: Date.now() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      armStartBound();
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS - 1);
      expect(read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      // The start bound's read, then the launch report's own read for its output class.
      expect(read).toHaveBeenCalledTimes(2);
      expect(neverStarted).toHaveBeenCalledTimes(1);
    });

    it('reads a host launch\'s output inside the bound and keeps it running when the output names no cause', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedHostResume();
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('[dev@host project]$ ');

      outputSeen();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(session.launchFailureIdentifiedAt).toBeUndefined();
      expect(isCandidate()).toBe(false);
      retire();
      expect(neverStarted).not.toHaveBeenCalled();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(session.status).toBe('running');
      expect(hostKills).toBe(0);
    });

    describe('an agent that exited at start in words no class matched (DESKTOP-2E)', () => {
      // bash's echo of the typed line, the handoff clear (`clear_shape=ed2`), the
      // agent's own line, then what is newest: the shell's prompt back, or the agent.
      const ECHO_AND_CLEAR = 'root@host:~# clear; claude --dangerously-skip-permissions\r\n\x1b[H\x1b[2J\x1b[3J';
      const PROMPT_BACK = `${ECHO_AND_CLEAR}something the agent printed before it left\r\nroot@host:~# `;
      const AGENT_LAST = `${ECHO_AND_CLEAR}something the agent printed\r\nstill working on it\r\n`;
      const plainParser = {} as unknown as AgentParser;

      function seedHostLaunch(overrides: Partial<ManagedSession> = {}): ManagedSession {
        return seedHostResume({ resuming: false, agentParser: plainParser, ...overrides });
      }

      it('pauses a host launch whose shell prompt came back, and reports it as judged by that', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const session = seedHostLaunch();
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(PROMPT_BACK);

        outputSeen();

        await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
        expect(session.launchOutputSeen?.outputClass).toBe('other');
        expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          stage: 'never_started',
          judge: 'prompt_back',
          output_class: 'other',
          other_from: 'agent_exited',
        });
      });

      it('keeps waiting when the agent\'s own line is newest', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const session = seedHostLaunch();
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(AGENT_LAST);

        outputSeen();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(neverStarted).not.toHaveBeenCalled();
        expect(reportHandledError).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
      });

      it('records which judge stamped the launch: the prompt coming back, or a line that named a cause', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const promptBack = seedHostLaunch();
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(PROMPT_BACK);
        outputSeen();
        await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
        expect(promptBack.launchFailureIdentifiedBy).toBe('prompt_back');
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ judge: 'prompt_back' });
      });

      it('reports a host launch a named cause stamped as judged by the sweep', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const named = seedHostResume();
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);
        outputSeen();
        await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
        expect(named.launchFailureIdentifiedBy).toBe('named_cause');
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', judge: 'sweep' });
      });

      describe('what keeps a prompt that came back from judging the launch', () => {
        /** Read the output through the real check, then let it settle. */
        async function readThroughCheck(output: string): Promise<void> {
          const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(output);
          outputSeen();
          await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
          await new Promise((resolve) => setTimeout(resolve, 0));
        }

        function judgesPromptBack(session: ManagedSession, rawScrollback: string): boolean {
          return (manager as unknown as { isHostPromptBack(session: ManagedSession, outputClass: string, rawScrollback: string): boolean })
            .isHostPromptBack(session, 'other', rawScrollback);
        }

        it('judges the prompt back when nothing else holds it, so the cases below are not vacuous', () => {
          const session = seedHostLaunch();
          session.launchOutputSeen = { outputClass: 'other', detailTags: { other_from: 'agent_exited' } };
          expect(judgesPromptBack(session, PROMPT_BACK)).toBe(true);
        });

        it('judges it for a launch whose only sign is a stand-in, which the shell\'s output makes', () => {
          const session = seedHostLaunch();
          sendAgentEvent('idle', 'session-1', IdleReason.Silence);
          expect(session.agentHookObservedAt).toEqual(expect.any(Number));
          session.launchOutputSeen = { outputClass: 'other', detailTags: { other_from: 'agent_exited' } };
          expect(judgesPromptBack(session, PROMPT_BACK)).toBe(true);
        });

        it('does not judge a launch whose agent already started', () => {
          const session = seedHostLaunch({ agentStartObservedAt: Date.now() - 10_000 });
          session.launchOutputSeen = { outputClass: 'other', detailTags: { other_from: 'agent_exited' } };
          expect(judgesPromptBack(session, PROMPT_BACK)).toBe(false);
        });

        it('does not judge while the host\'s link is down', async () => {
          const neverStarted = vi.fn();
          manager.on('agent-never-started', neverStarted);
          const session = seedHostLaunch();
          setLinkDown('host-1');
          await readThroughCheck(PROMPT_BACK);

          expect(session.launchOutputSeen?.detailTags.other_from).toBe('agent_exited');
          expect(session.launchFailureIdentifiedAt).toBeUndefined();
          expect(neverStarted).not.toHaveBeenCalled();
        });

        it('does not judge a ring where the line was never found, which reads unknown', async () => {
          const neverStarted = vi.fn();
          manager.on('agent-never-started', neverStarted);
          const session = seedHostLaunch();
          await readThroughCheck('[dev@host project]$ ');

          expect(session.launchOutputSeen?.detailTags.other_from).toBe('unknown');
          expect(session.launchFailureIdentifiedAt).toBeUndefined();
          expect(neverStarted).not.toHaveBeenCalled();
        });

        it('does not judge a newest line that only starts with the prompt, which an agent\'s own line can do', async () => {
          const neverStarted = vi.fn();
          manager.on('agent-never-started', neverStarted);
          const session = seedHostLaunch();
          await readThroughCheck(`${ECHO_AND_CLEAR}something the agent printed\r\nroot@host:~# whoami\r\n`);

          // The looser read says the agent exited, and only the bare-prompt test holds it back.
          expect(session.launchOutputSeen?.detailTags.other_from).toBe('agent_exited');
          expect(session.launchFailureIdentifiedAt).toBeUndefined();
          expect(neverStarted).not.toHaveBeenCalled();
          expect(session.status).toBe('running');
        });
      });

      // The listener of `agent-never-started` owns the pause once the report is out. A link
      // that drops and returns before it lands must not retire the session a second time.
      it('does not retire a prompt-back launch again when its link drops and returns', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const session = seedHostLaunch();
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(PROMPT_BACK);
        outputSeen();
        await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
        expect(session.launchFailureNoted).toBe(true);

        setLinkDown('host-1');
        (manager as unknown as { handleHostEvent(event: { type: 'remoteLink'; hostId: string; state: 'connected' }): void })
          .handleHostEvent({ type: 'remoteLink', hostId: 'host-1', state: 'connected' });

        expect(neverStarted).toHaveBeenCalledTimes(1);
        expect(hostKills).toBe(0);
        expect(session.status).toBe('running');
      });

      it('leaves a local launch with the same output to the tree', async () => {
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);
        const session = seedSession({
          shell: '/bin/bash',
          reportsAgentStart: true,
          agentParser: plainParser,
          startedAt: insideStartBound(),
          firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000),
        });
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(PROMPT_BACK);

        outputSeen();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
      });
    });

    it('never judges a host launch past the ceiling on silence, where a local one is judged by the tree', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedHostResume({ startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 5_000)).toISOString() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('[dev@host project]$ ');

      outputSeen();
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Past the ceiling a local launch is judged by the tree; a host has no tree to judge by.
      expect(read).not.toHaveBeenCalled();
      expect(isCandidate()).toBe(false);
      retire();
      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('running');
    });

    it('judges nothing while its link is down', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedHostResume({ launchFailureIdentifiedAt: Date.now() });
      setLinkDown('host-1');

      expect(isCandidate()).toBe(false);
      retire();

      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('running');
    });

    it('judges nothing for a host launch whose agent showed it ran', () => {
      seedHostResume({ launchFailureIdentifiedAt: Date.now(), agentStartObservedAt: Date.now() - 10_000 });
      expect(isCandidate()).toBe(false);
    });

    describe('what makes a session count as on an SSH host', () => {
      function treeCanJudge(): boolean {
        const internals = manager as unknown as {
          canTreeJudgeAgent(session: ManagedSession): boolean;
          registry: { get(id: string): ManagedSession | undefined };
        };
        return internals.canTreeJudgeAgent(internals.registry.get('session-1') as ManagedSession);
      }

      it('counts a session with a host id as on a host even when its PTY has a pid', () => {
        seedSession({ hostId: 'host-1', shell: '/bin/bash', pty: fakePty(4242) });
        expect(treeCanJudge()).toBe(false);
      });

      it('counts a live PTY with no pid as on a host even with no host id', () => {
        seedSession({ shell: '/bin/bash', pty: hostPty() });
        expect(treeCanJudge()).toBe(false);
      });

      it('leaves a local session with a pid and no host id to the tree', () => {
        seedSession({ shell: '/bin/bash', pty: fakePty(4242) });
        expect(treeCanJudge()).toBe(true);
      });
    });

    describe('the guards on a host launch whose output named a cause', () => {
      it.each([
        { label: 'exited', mutate: (session: ManagedSession) => { session.status = 'exited'; } },
        { label: 'suspended', mutate: (session: ManagedSession) => { session.status = 'suspended'; } },
        { label: 'with no PTY', mutate: (session: ManagedSession) => { session.pty = null; } },
      ])('is not a candidate once the session is $label', ({ mutate }) => {
        const session = seedHostResume({ launchFailureIdentifiedAt: Date.now() });
        expect(isCandidate()).toBe(true);
        mutate(session);
        expect(isCandidate()).toBe(false);
      });

      it('is not a candidate inside the spawn grace', () => {
        seedHostResume({
          launchFailureIdentifiedAt: Date.now(),
          startedAt: new Date(Date.now() - 10_000).toISOString(),
          firstOutputAt: Date.now() - 10_000,
        });
        expect(isCandidate()).toBe(false);
      });
    });

    it('arms no ceiling look for a host launch, whose silence nothing judges', async () => {
      vi.useFakeTimers();
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('[dev@host project]$ ');
      seedHostResume({ startedAt: new Date().toISOString(), firstOutputAt: Date.now() });

      armStartBound();
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS);
      expect(read).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    describe('when the launch changes during the output read', () => {
      let resolveRead: (output: string) => void;
      let read: { mock: unknown };
      const neverStarted = vi.fn();

      async function startRead(): Promise<void> {
        neverStarted.mockClear();
        manager.on('agent-never-started', neverStarted);
        read = vi.spyOn(manager, 'getLaunchOutput').mockReturnValue(new Promise<string>((resolve) => { resolveRead = resolve; }));
        outputSeen();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      }

      async function finishRead(output: string): Promise<void> {
        resolveRead(output);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      it('retires nothing when the agent showed it ran while the read was out', async () => {
        const session = seedHostResume();
        await startRead();
        session.agentStartObservedAt = Date.now();

        await finishRead(MISSING_CONVERSATION_OUTPUT);

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
        expect(hostKills).toBe(0);
      });

      it('retires nothing when the row left the registry while the read was out', async () => {
        const session = seedHostResume();
        await startRead();
        (manager as unknown as { registry: { delete(id: string): boolean } }).registry.delete('session-1');

        await finishRead(MISSING_CONVERSATION_OUTPUT);

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(neverStarted).not.toHaveBeenCalled();
        expect(hostKills).toBe(0);
      });

      it('retires a stamped launch when its link comes back, since a drop during the read left it unretired', async () => {
        const session = seedHostResume();
        await startRead();
        setLinkDown('host-1');

        await finishRead(MISSING_CONVERSATION_OUTPUT);

        expect(typeof session.launchFailureIdentifiedAt).toBe('number');
        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');

        (manager as unknown as { handleHostEvent(event: { type: 'remoteLink'; hostId: string; state: 'connected' }): void })
          .handleHostEvent({ type: 'remoteLink', hostId: 'host-1', state: 'connected' });

        await vi.waitFor(() => expect(neverStarted).toHaveBeenCalledTimes(1));
        expect(neverStarted.mock.calls[0][0]).toBe('session-1');
      });
    });

    describe('when a host link comes back', () => {
      const neverStarted = vi.fn();

      function linkConnected(hostId: string): void {
        (manager as unknown as { handleHostEvent(event: { type: 'remoteLink'; hostId: string; state: 'connected' }): void })
          .handleHostEvent({ type: 'remoteLink', hostId, state: 'connected' });
      }

      beforeEach(() => {
        neverStarted.mockClear();
        manager.on('agent-never-started', neverStarted);
      });

      it('leaves a host launch alone that no output ever named a cause for', () => {
        const session = seedHostResume();
        setLinkDown('host-1');
        linkConnected('host-1');

        expect(session.launchFailureIdentifiedAt).toBeUndefined();
        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
        expect(hostKills).toBe(0);
      });

      it('leaves a stamped launch on another host alone', () => {
        const session = seedHostResume({ launchFailureIdentifiedAt: Date.now() });
        // Only host-2's link dropped and returned; host-1's launch is no business of that restore.
        setLinkDown('host-2');
        linkConnected('host-2');

        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
        expect(hostKills).toBe(0);
      });

      it('does not retire a stamped launch whose report already went out, which its pause owns', () => {
        const session = seedHostResume({ launchFailureIdentifiedAt: Date.now(), launchFailureNoted: true });
        setLinkDown('host-1');

        linkConnected('host-1');

        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
        expect(hostKills).toBe(0);
      });

      it('does not retire a stamped launch whose agent showed it ran while the link was down', () => {
        const session = seedHostResume({ launchFailureIdentifiedAt: Date.now() });
        setLinkDown('host-1');
        session.agentStartObservedAt = Date.now();

        linkConnected('host-1');

        expect(neverStarted).not.toHaveBeenCalled();
        expect(session.status).toBe('running');
        expect(hostKills).toBe(0);
      });
    });

    it('never judges an adapter that reports no start on its output, which could be the live agent\'s own', async () => {
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      const session = seedHostResume({ reportsAgentStart: false });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      outputSeen();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(read).not.toHaveBeenCalled();
      session.launchFailureIdentifiedAt = Date.now();
      expect(isCandidate()).toBe(false);
      retire();
      expect(neverStarted).not.toHaveBeenCalled();
      expect(session.status).toBe('running');
      expect(hostKills).toBe(0);
    });

    it('still judges a local launch with a pid through the tree, as before', async () => {
      seedSession({
        reportsAgentStart: true,
        resuming: true,
        agentSessionId: 'conversation-1',
        agentParser: namesMiss,
        startedAt: insideStartBound(),
        firstOutputAt: Date.now() - (SPAWN_GRACE_MS + 3_000),
      });
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(MISSING_CONVERSATION_OUTPUT);

      outputSeen();

      await vi.waitFor(() => expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1'));
      expect(isCandidate()).toBe(true);
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  describe('isAgentAbsenceCandidate', () => {
    it('accepts a running, non-transient task agent past its spawn grace once its agent ran', () => {
      seedSession({ startedAt: insideStartBound(), agentStartObservedAt: Date.now() - 20_000 });
      expect(isCandidate()).toBe(true);
    });

    it('accepts a task agent with no sign it ran once the start ceiling has passed', () => {
      seedSession();
      expect(isCandidate()).toBe(true);
    });

    it('judges a workflow\'s own agent like a task\'s: past its grace once a hook shows it ran', () => {
      // Transient too, but no Command Terminal. The start bound covers every
      // launch, so a hook is what lets it be judged short of the ceiling.
      seedSession({ transient: true, workflowId: 'workflow-1', taskId: 'workflow-1', startedAt: insideStartBound(), agentHookObservedAt: Date.now(), agentOwnEventAt: Date.now() });
      expect(isCandidate()).toBe(true);
    });

    it('ACCEPTS a transient Command Terminal past its spawn grace once its agent started: C2 ends it when that agent exits', () => {
      // A Command Terminal types the project's agent CLI into its shell, the
      // same shape as a task session, so an empty tree means its agent is gone
      // and only a bare shell is left.
      seedSession({ transient: true, startedAt: insideStartBound(), agentStartObservedAt: Date.now() - 20_000 });
      expect(isCandidate()).toBe(true);
    });

    it('still refuses a Command Terminal inside its spawn grace while its agent has said nothing', () => {
      seedSession({ transient: true, startedAt: new Date(Date.now() - 1_000).toISOString() });
      expect(isCandidate()).toBe(false);
    });

    it('refuses a Command Terminal past its grace with no evidence its agent started', () => {
      // A shell slower than the grace to reach the agent command shows the
      // same empty tree as an agent that exited. A task would keep a resumable
      // row; a terminal would be ended outright, losing nothing yet but the
      // agent the user is waiting for.
      seedSession({ transient: true, startedAt: insideStartBound() });
      expect(isCandidate()).toBe(false);
    });

    it('takes the agent\'s first alt-screen entry as evidence it started, which no shell emits', () => {
      seedSession({ transient: true, startedAt: insideStartBound(), altScreenEnteredAt: Date.now() - 20_000 });
      expect(isCandidate()).toBe(true);
    });

    it('judges a Command Terminal with no evidence once the start ceiling has passed', () => {
      // A launch that failed (the CLI missing) and a PTY-only adapter both
      // report nothing; without the ceiling either would stay a bare shell.
      seedSession({ transient: true, startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS + 1)).toISOString() });
      expect(isCandidate()).toBe(true);
    });

    it.each([
      { label: 'a Command Terminal', overrides: { transient: true } },
      { label: 'a task', overrides: {} },
    ])('still refuses $label with no evidence just short of the start ceiling', ({ overrides }) => {
      // The lower side of the ceiling. The 1 s margin keeps real timers from
      // flaking the check.
      seedSession({ ...overrides, startedAt: new Date(Date.now() - (UNRUN_LINE_CEILING_MS - 1_000)).toISOString() });
      expect(isCandidate()).toBe(false);
    });

    it('keeps the start evidence a floor above the grace, never in place of it', () => {
      // The evidence gate only adds a condition: a terminal whose agent
      // started inside the grace is judged no earlier than before.
      seedSession({ transient: true, startedAt: new Date(Date.now() - 1_000).toISOString(), agentStartObservedAt: Date.now() });
      expect(isCandidate()).toBe(false);
    });

    it('waives the spawn grace for a Command Terminal whose agent reported its own end', () => {
      // A `/exit` inside the first 30 s: the agent demonstrably ran, so the
      // grace (for an agent that has not started yet) no longer applies.
      seedSession({ transient: true, startedAt: new Date(Date.now() - 1_000).toISOString(), agentEndSignaledAt: Date.now() });
      expect(isCandidate()).toBe(true);
    });

    it('never waives the grace for a task session, whatever its stamp says', () => {
      seedSession({ startedAt: new Date(Date.now() - 1_000).toISOString(), agentEndSignaledAt: Date.now() });
      expect(isCandidate()).toBe(false);
    });

    it('refuses a session with no agent adapter (run_script, bare shell)', () => {
      // Nothing was ever meant to run an agent CLI under this PTY, so an empty
      // process tree is the expected steady state, not a fault.
      seedSession({ agentParser: undefined });
      expect(isCandidate()).toBe(false);
    });

    it('REFUSES a WSL session, whose agent is never a Win32 descendant of the PTY root', () => {
      // The sweep's whole premise is "the agent is a descendant of pty.pid".
      // Under WSL the root is `wsl.exe` and the agent is not a Win32 child of
      // it - a distro-native CLI lives in another PID namespace, and the
      // interop path Kangentic uses launches the Windows binary through WSL's
      // binfmt host. The Windows probe reads `Win32_Process`, so a HEALTHY WSL
      // agent shows an empty descendant set and every other guard passes.
      // Without this arm the sweep force-kills live WSL sessions.
      for (const shell of ['wsl -d Ubuntu', 'wsl.exe -d Ubuntu', 'WSL -d Debian', 'wsl', 'wsl.exe'] as const) {
        seedSession({ shell });
        expect(isCandidate()).toBe(false);
      }
      // Guard the guard: the exclusion must be scoped to the WSL spec form and
      // must not swallow an ordinary shell that merely starts with the letters.
      seedSession({ shell: 'pwsh' });
      expect(isCandidate()).toBe(true);
    });

    it('refuses a session that is not running', () => {
      for (const status of ['queued', 'suspended', 'exited'] as const) {
        seedSession({ status });
        expect(isCandidate()).toBe(false);
      }
    });

    it('refuses a session with no live PTY', () => {
      // No live tree to judge, and a session whose PTY already exited is not a
      // phantom - it is just exited.
      seedSession({ pty: null });
      expect(isCandidate()).toBe(false);
    });

    it('refuses a session still inside its spawn grace', () => {
      // The shell starts FIRST and the CLI command is written to its stdin
      // ~100ms later, so "no agent yet" is genuinely expected here.
      seedSession({ startedAt: new Date(Date.now() - 1_000).toISOString() });
      expect(isCandidate()).toBe(false);
    });

    it('accepts once the grace has elapsed, for an agent that showed it ran', () => {
      seedSession({
        startedAt: new Date(Date.now() - (SPAWN_GRACE_MS + 1)).toISOString(),
        agentIdReportedAt: Date.now(),
      });
      expect(isCandidate()).toBe(true);
    });

    it('refuses a session with an unparseable startedAt rather than assuming it is old', () => {
      seedSession({ startedAt: 'not-a-timestamp' });
      expect(isCandidate()).toBe(false);
    });

    it('refuses an unknown session id without throwing', () => {
      expect(isCandidate('does-not-exist')).toBe(false);
    });
  });

  describe('retireAgentlessSession', () => {
    it('forces exit code 0, tags the exit intentional, and kills the leftover shell', () => {
      const session = seedSession();

      retire();

      // 0, not the OS code: a force-kill reports abnormally on every platform,
      // and SessionRepository.getInterruptedExited resumes exactly those on the
      // next launch - which would resurrect the conversation the user ended.
      expect(session.overrideExitCode).toBe(0);
      // Suppresses the renderer's false "Session crashed" toast: the agent's own
      // exit was the event, Kangentic is only noticing it late.
      expect(session.intentionalExit).toBe(true);
      expect(killedPtys).toEqual([4242]);
      expect(session.pty).toBeNull();
    });

    it('re-checks the guard, so a session suspended during the async gap is untouched', () => {
      // The watcher decides asynchronously; by the time this runs the session
      // may already have been suspended or killed.
      const session = seedSession({ status: 'suspended' });

      retire();

      expect(session.overrideExitCode).toBeUndefined();
      expect(session.intentionalExit).toBeUndefined();
      expect(killedPtys).toEqual([]);
      expect(session.pty).not.toBeNull();
    });

    it('ENDS a transient Command Terminal: kills its shell and removes the row, with no exited stamp or exit-code override', () => {
      const session = seedSession({ transient: true, agentStartObservedAt: Date.now() - 20_000 });
      const removed: string[] = [];
      const changed: string[] = [];
      manager.on('session-removed', (id: string) => { removed.push(id); });
      manager.on('session-changed', (id: string) => { changed.push(id); });

      retire();

      expect(killedPtys).toEqual([4242]);
      expect(session.intentionalExit).toBe(true);
      expect(session.overrideExitCode).toBeUndefined();
      // The removal is the only announcement: no exited status was stamped
      // and pushed before it.
      expect(session.status).toBe('running');
      expect(changed).toEqual([]);
      expect(removed).toEqual(['session-1']);
      expect(manager.getSession('session-1')).toBeUndefined();
    });

    it('retires a workflow\'s own agent like a task\'s: its exited row stays, for the Workflows pane to read', () => {
      // The pane notices a resume that failed from this exited row and starts
      // the agent over; ending it as a Command Terminal would remove the row.
      const session = seedSession({ transient: true, workflowId: 'workflow-1', taskId: 'workflow-1' });
      const removed: string[] = [];
      manager.on('session-removed', (id: string) => { removed.push(id); });

      retire();

      expect(killedPtys).toEqual([4242]);
      expect(session.overrideExitCode).toBe(0);
      expect(removed).toEqual([]);
      expect(manager.getSession('session-1')).toBeDefined();
    });

    it('is a no-op for an unknown session id', () => {
      expect(() => retire('does-not-exist')).not.toThrow();
      expect(killedPtys).toEqual([]);
    });

    /**
     * Regression guard for a gap a live preview caught and the rest of this
     * suite could not: main and the DB were both correct (`exited`, code 0)
     * while the BOARD kept counting the agent and the bottom panel kept its
     * tab - the two symptoms the sweep exists to remove.
     *
     * Cause: the renderer's SESSION_EXIT handler returns early on an
     * INTENTIONAL exit (App.tsx), because it cannot distinguish a suspend from
     * a hard end without racing the suspended status push, so it never runs its
     * own `updateSessionStatus`. Both `derivePanelSessions` and the agent count
     * read the renderer store, so they stayed on the stale `running`.
     *
     * `session-changed` is the authoritative channel (broadcast as
     * SESSION_STATUS) and carries a resolved status, so it has no such
     * ambiguity. Emitting it is what actually clears the phantom.
     */
    it('emits session-changed carrying the resolved exited status, so the board stops counting it', () => {
      const session = seedSession();
      const changed: Array<{ id: string; status: string; exitCode: number | null }> = [];
      manager.on('session-changed', (id: string, payload: { status: string; exitCode: number | null }) => {
        changed.push({ id, status: payload.status, exitCode: payload.exitCode });
      });

      retire();

      expect(changed).toEqual([
        { id: 'session-1', status: 'exited', exitCode: 0 },
      ]);
      expect(session.status).toBe('exited');
    });

    it('does not announce a status change for a session it refused to retire', () => {
      seedSession({ status: 'suspended' });
      const changed: string[] = [];
      manager.on('session-changed', (id: string) => { changed.push(id); });

      retire();

      expect(changed).toEqual([]);
    });

    it('announces a Command Terminal\'s end as a removal, never as an exited status', () => {
      // The renderer closes the terminal's window, and a phone gets
      // session-ended, on the removal; an exited row would leave both behind.
      seedSession({ transient: true, agentStartObservedAt: Date.now() - 20_000 });
      const order: string[] = [];
      manager.on('agent-absent', (id: string) => { order.push(`agent-absent:${id}`); });
      manager.on('session-changed', (id: string) => { order.push(`session-changed:${id}`); });
      manager.on('session-removed', (id: string) => { order.push(`session-removed:${id}`); });

      retire();

      expect(order).toEqual(['agent-absent:session-1', 'session-removed:session-1']);
    });

    /**
     * The kill below tags the exit intentional, and the exit listener rightly
     * reads an intentional exit as carrying no failure. So an agent that ended
     * at boot with its own account of why (Claude's "No conversation found
     * with session ID" on a `--resume` whose transcript is gone) reached the
     * user as a card that went quiet. The retirement announces the absence
     * FIRST, while the session is still `running` and its ring still holds
     * the CLI's last words, so the IPC layer can ask the adapter to read them.
     */
    it('emits agent-absent before the kill, so the CLI\'s last words can be read', () => {
      seedSession();
      const order: string[] = [];
      manager.on('agent-absent', (id: string, payload: { id: string; status: string }) => {
        order.push(`agent-absent:${id}:${payload.status}`);
      });
      manager.on('session-changed', (id: string) => { order.push(`session-changed:${id}`); });

      retire();

      expect(order).toEqual(['agent-absent:session-1:running', 'session-changed:session-1']);
    });

    it('does not announce an absence for a session it refused to retire', () => {
      seedSession({ status: 'suspended' });
      const absent: string[] = [];
      manager.on('agent-absent', (id: string) => { absent.push(id); });

      retire();

      expect(absent).toEqual([]);
    });
  });

  describe('a Command Terminal agent\'s own end (the /exit fast path)', () => {
    it('a SessionEnd stamps the terminal and asks the sweep to look now', () => {
      const session = seedSession({ transient: true });

      sendAgentEvent('session_end');

      expect(typeof session.agentEndSignaledAt).toBe('number');
      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
    });

    it('a SessionStart clears the stamp, as /clear sends both with the agent still running', () => {
      const session = seedSession({ transient: true, startedAt: new Date(Date.now() - 1_000).toISOString() });

      sendAgentEvent('session_end');
      sendAgentEvent('session_start');

      expect(session.agentEndSignaledAt).toBeNull();
      // Back inside the grace: nothing waives it any more.
      expect(isCandidate()).toBe(false);
      // And the fast looks the SessionEnd asked for are withdrawn: each one
      // lists every process on the machine to find a live agent.
      expect(cancelAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
    });

    it('ignores a task session\'s SessionEnd: its row only needs the ordinary sweep', () => {
      const session = seedSession();

      sendAgentEvent('session_end');

      expect(session.agentEndSignaledAt).toBeUndefined();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('ignores a workflow agent\'s SessionEnd too: it is transient, but no Command Terminal', () => {
      const session = seedSession({ transient: true, workflowId: 'workflow-1', taskId: 'workflow-1' });

      sendAgentEvent('session_end');

      expect(session.agentEndSignaledAt).toBeUndefined();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('ignores the synthetic SessionEnd a kill emits for a terminal with no live PTY', () => {
      const session = seedSession({ transient: true, pty: null });

      sendAgentEvent('session_end');

      expect(session.agentEndSignaledAt).toBeUndefined();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('still forwards every event to listeners', () => {
      seedSession({ transient: true });
      const forwarded: string[] = [];
      manager.on('event', (_id: string, event: { type: string }) => { forwarded.push(event.type); });

      sendAgentEvent('session_end');
      sendAgentEvent('prompt');

      expect(forwarded).toEqual(['session_end', 'prompt']);
    });

    it('a first SessionStart stamps the start evidence once, and a /clear keeps it', () => {
      // Fake timers so the clock moves between the two SessionStarts. On real
      // timers both Date.now() reads usually share a millisecond, and a stamp
      // that was overwritten instead of kept would still compare equal.
      vi.useFakeTimers();
      const session = seedSession({ transient: true, startedAt: insideStartBound() });
      expect(isCandidate()).toBe(false);

      sendAgentEvent('session_start');
      const firstStart = session.agentStartObservedAt;

      expect(typeof firstStart).toBe('number');
      expect(isCandidate()).toBe(true);

      vi.advanceTimersByTime(5_000);
      sendAgentEvent('session_end');
      sendAgentEvent('session_start');

      expect(session.agentStartObservedAt).toBe(firstStart);
    });

    it('stamps start evidence on a task session too, and the grace still holds it', () => {
      const session = seedSession({ startedAt: new Date(Date.now() - 1_000).toISOString() });

      sendAgentEvent('session_start');

      expect(typeof session.agentStartObservedAt).toBe('number');
      expect(isCandidate()).toBe(false);
    });
  });

  describe('the end settle, where the process tree cannot judge (a WSL shell, or the watcher off)', () => {
    /**
     * Seed a terminal whose agent started and is mature (spawned over a minute
     * ago, so a kill is not deferred for the boot canary). Fake timers go on
     * first: the settle timer and the seeded clock must share them.
     */
    function seedMatureTerminal(overrides: Partial<ManagedSession> = {}): ManagedSession {
      return seedSession({
        transient: true,
        startedAt: new Date(Date.now() - 90_000).toISOString(),
        agentStartObservedAt: Date.now() - 80_000,
        ...overrides,
      });
    }

    /** How many end settle timers are armed (the private map, not the fake clock). */
    function settleTimerCount(): number {
      return (manager as unknown as { agentEndSettleTimers: Map<string, unknown> }).agentEndSettleTimers.size;
    }

    function recordEnd(): { removed: string[]; absent: string[] } {
      const removed: string[] = [];
      const absent: string[] = [];
      manager.on('session-removed', (id: string) => { removed.push(id); });
      manager.on('agent-absent', (id: string) => { absent.push(id); });
      return { removed, absent };
    }

    it('ends a WSL terminal when no SessionStart follows its agent\'s SessionEnd within the settle', () => {
      vi.useFakeTimers();
      seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed, absent } = recordEnd();
      const killSpy = vi.spyOn(manager, 'kill');

      sendAgentEvent('session_end');
      // The sweep never judges a WSL shell, so it is not asked to look.
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      vi.advanceTimersByTime(END_SETTLE_MS - 1);
      expect(removed).toEqual([]);

      vi.advanceTimersByTime(1);

      expect(absent).toEqual(['session-1']);
      expect(removed).toEqual(['session-1']);
      expect(manager.getSession('session-1')).toBeUndefined();
      // Nothing saw the agent's process gone, so kill() decides on its own
      // whether the exit sequence and its grace are owed.
      expect(killSpy).toHaveBeenNthCalledWith(1, 'session-1', undefined);
      expect(killedPtys).toEqual([4242]);
    });

    it('keeps the terminal when a SessionStart lands inside the settle, as a /clear sends', () => {
      vi.useFakeTimers();
      const session = seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      vi.advanceTimersByTime(END_SETTLE_MS / 2);
      sendAgentEvent('session_start');
      vi.advanceTimersByTime(END_SETTLE_MS * 3);

      expect(removed).toEqual([]);
      expect(session.agentEndSignaledAt).toBeNull();
      expect(manager.getSession('session-1')).toBeDefined();
    });

    it('ends a terminal on an SSH host through the settle, as the sweep has no tree for its PTY', () => {
      // A host PTY has no pid here, so the watcher has no process tree for it
      // and a request for the sweep to look would go nowhere (DESKTOP-4Y).
      vi.useFakeTimers();
      let hostKills = 0;
      seedMatureTerminal({
        hostId: 'host-1',
        shell: '/bin/bash',
        pty: hostPty(() => { hostKills += 1; }),
      });
      const { removed, absent } = recordEnd();

      sendAgentEvent('session_end');
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      expect(settleTimerCount()).toBe(1);
      vi.advanceTimersByTime(END_SETTLE_MS);

      expect(absent).toEqual(['session-1']);
      expect(removed).toEqual(['session-1']);
      expect(manager.getSession('session-1')).toBeUndefined();
      expect(hostKills).toBe(1);
    });

    it('ends a terminal on any shell when the watcher, and so the sweep, is off', () => {
      vi.useFakeTimers();
      sweep.available = false;
      seedMatureTerminal();
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      vi.advanceTimersByTime(END_SETTLE_MS);

      expect(removed).toEqual(['session-1']);
    });

    it('leaves the end to the process tree wherever the sweep can judge', () => {
      vi.useFakeTimers();
      seedMatureTerminal();
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      vi.advanceTimersByTime(END_SETTLE_MS * 3);

      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
      expect(removed).toEqual([]);
    });

    it('does nothing when the terminal was stopped during the settle', () => {
      vi.useFakeTimers();
      seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed, absent } = recordEnd();

      sendAgentEvent('session_end');
      expect(settleTimerCount()).toBe(1);
      manager.endCommandTerminal('session-1');
      // The removal itself cancels the settle. The private map is read instead
      // of the fake clock's timer count because endCommandTerminal's awaitExit
      // arms a safety timeout of its own.
      expect(settleTimerCount()).toBe(0);
      vi.advanceTimersByTime(END_SETTLE_MS);

      // The Stop's own removal, and no second end.
      expect(removed).toEqual(['session-1']);
      expect(absent).toEqual([]);
    });

    it('restarts the settle on a second SessionEnd, so the latest one decides when the terminal ends', () => {
      vi.useFakeTimers();
      seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      vi.advanceTimersByTime(3_000);
      sendAgentEvent('session_end');
      // 5.5 s after the first SessionEnd: its timer would have run out by now.
      vi.advanceTimersByTime(2_500);
      expect(removed).toEqual([]);
      expect(settleTimerCount()).toBe(1);

      // 5 s after the second.
      vi.advanceTimersByTime(2_500);
      expect(removed).toEqual(['session-1']);
    });

    it('cancels a pending settle when the manager is disposed', () => {
      vi.useFakeTimers();
      seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed, absent } = recordEnd();

      sendAgentEvent('session_end');
      expect(settleTimerCount()).toBe(1);
      manager.dispose();
      expect(settleTimerCount()).toBe(0);
      vi.advanceTimersByTime(END_SETTLE_MS * 2);

      // dispose() never touches the registry, and the settle must not end a
      // terminal in the middle of a quit.
      expect(absent).toEqual([]);
      expect(removed).toEqual([]);
      expect(manager.getSession('session-1')).toBeDefined();
    });

    it.each(['wsl', 'wsl.exe'])('ends a terminal on a bare %s shell through the settle, as the sweep cannot judge it', (shell) => {
      vi.useFakeTimers();
      seedMatureTerminal({ shell });
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      vi.advanceTimersByTime(END_SETTLE_MS);

      expect(removed).toEqual(['session-1']);
    });

    it('does nothing when the terminal stopped running during the settle', () => {
      vi.useFakeTimers();
      const session = seedMatureTerminal({ shell: 'wsl -d Ubuntu' });
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      session.status = 'suspended';
      vi.advanceTimersByTime(END_SETTLE_MS);

      expect(removed).toEqual([]);
    });

    it('arms nothing for a task session\'s SessionEnd', () => {
      vi.useFakeTimers();
      seedSession({ shell: 'wsl -d Ubuntu', startedAt: new Date(Date.now() - 90_000).toISOString() });
      const { removed } = recordEnd();

      sendAgentEvent('session_end');
      vi.advanceTimersByTime(END_SETTLE_MS * 3);

      expect(removed).toEqual([]);
      expect(manager.getSession('session-1')).toBeDefined();
    });
  });
});
