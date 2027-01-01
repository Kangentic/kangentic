/**
 * Unit tests for the start bound of SessionManager's agent-absence sweep
 * (`armLaunchStartBound` / `checkPendingLaunchOutput`, DESKTOP-2E): the guards
 * on a read in flight, the `launchOutputChecks` lifecycle, the ceiling look,
 * the backoff, and a read or classifier that fails.
 *
 * The happy paths live in `session-manager-agent-absence.test.ts`. The mock
 * scaffolding is copied from there: SessionTelemetry is stubbed, ManagedSession
 * rows are seeded into the private registry, and `getLaunchOutput` is spied.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => false,
  setShuttingDown: () => {},
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError: vi.fn(),
}));

let capturedCallbacks: {
  isAgentAbsenceCandidate?: (sessionId: string) => boolean;
  isActivityHeld?: (sessionId: string) => boolean;
  onEvent?: (sessionId: string, event: SessionEvent) => void;
} | null = null;
const requestAgentAbsenceCheck = vi.fn();

/** Set for a test that runs a real spawn, which calls telemetry methods this stub does not list. */
const telemetryStub = vi.hoisted(() => ({ answersEveryCall: false }));

/** Set to make `shellLineStateOf` throw. Everything else in the module stays real. */
const classifierFault = vi.hoisted(() => ({ throws: false }));

vi.mock('../../src/main/pty/launch-output-class', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/pty/launch-output-class')>();
  return {
    ...actual,
    shellLineStateOf: (rawScrollback: string, typedLineEcho?: string | null) => {
      if (classifierFault.throws) throw new TypeError('classifier exploded');
      return actual.shellLineStateOf(rawScrollback, typedLineEcho);
    },
  };
});

vi.mock('../../src/main/activity-engine/session-telemetry', () => {
  /** Any method not defined on `target` does nothing and returns undefined. */
  function withEveryMethod<Target extends object>(target: Target): Target {
    return new Proxy(target, {
      get: (object, property) => (property in object ? Reflect.get(object, property) : () => undefined),
    });
  }
  class MockSessionTelemetry {
    constructor(callbacks: typeof capturedCallbacks) {
      capturedCallbacks = callbacks;
      if (telemetryStub.answersEveryCall) {
        Object.assign(this, { activityEngine: withEveryMethod(this.activityEngine) });
        return withEveryMethod(this);
      }
    }
    get hasAgentAbsenceSweep(): boolean {
      return true;
    }
    readonly activityEngine = { markPtyChunk: (): void => {}, markPtyOutput: (): void => {} };
    removeSession(): void {}
    dispose(): void {}
    requestAgentAbsenceCheck(sessionId: string): void {
      requestAgentAbsenceCheck(sessionId);
    }
    cancelAgentAbsenceCheck(): void {}
  }
  return { SessionTelemetry: MockSessionTelemetry };
});

import { SessionManager } from '../../src/main/pty/session-manager';
import { SESSION_ID_CAPTURE_CEILING_MS } from '../../src/main/pty/lifecycle/session-id-manager';
import { resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { AGENT_START_CEILING_MS, UNRUN_LINE_CEILING_MS } from '../../src/main/pty/lifecycle/agent-output-tracker';
import type { ManagedSession } from '../../src/main/pty/session-registry';
import { reportHandledError } from '../../src/main/analytics/error-reporting';
import { ActivityDetection, EventType, IdleReason, type AgentParser, type Session, type SessionEvent } from '../../src/shared/types';
import { spawn as spawnPty } from 'node-pty';

/** Mirrors AGENT_SPAWN_GRACE_MS in session-manager.ts (module-private). */
const SPAWN_GRACE_MS = 30_000;
/** Mirrors SHELL_STOPPED_QUIET_MS in session-manager.ts (module-private). */
const STOPPED_QUIET_MS = 60_000;
/** Mirrors UNRUN_LINE_LOOK_INTERVAL_MS in session-manager.ts (module-private). */
const LOOK_INTERVAL_MS = 5_000;
/** Mirrors LATE_LINE_START_GRACE_MS in session-manager.ts (module-private). */
const LATE_LINE_GRACE_MS = 60_000;
/** Mirrors UNRUN_LINE_FIRST_LOOK_MS in session-manager.ts (module-private). */
const UNRUN_LINE_LOOK_AT_MS = AGENT_START_CEILING_MS - 10_000;
const NO_SUCH_FILE_OUTPUT = 'zsh: no such file or directory: /opt/claude\r\n';
const BAD_INTERPRETER_OUTPUT = 'bash: /opt/claude: /usr/bin/node: bad interpreter: No such file or directory\r\n';
const QUIET_OUTPUT = 'PS C:\\Users\\dev> ';

describe('SessionManager start bound', () => {
  let manager: SessionManager;

  beforeEach(() => {
    capturedCallbacks = null;
    requestAgentAbsenceCheck.mockClear();
    vi.mocked(reportHandledError).mockClear();
    resetLaunchReports();
    telemetryStub.answersEveryCall = false;
    classifierFault.throws = false;
    manager = new SessionManager();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function getRegistry(): { set(id: string, session: ManagedSession): void; get(id: string): ManagedSession | undefined } {
    return (manager as unknown as {
      registry: { set(id: string, session: ManagedSession): void; get(id: string): ManagedSession | undefined };
    }).registry;
  }

  /** Seeded `elapsedMs` past spawn, with output already seen, so it awaits its start inside the bound. */
  function seedSession(overrides: Partial<ManagedSession> = {}, elapsedMs = SPAWN_GRACE_MS + 4_000): ManagedSession {
    const base: ManagedSession = {
      id: 'session-1',
      taskId: 'task-1',
      projectId: 'project-1',
      pty: { pid: 4242, kill: () => {}, sealUserInput: () => {} } as unknown as ManagedSession['pty'],
      status: 'running',
      shell: 'pwsh',
      cwd: '/mock/project-cwd',
      startedAt: new Date(Date.now() - elapsedMs).toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
      agentParser: {} as unknown as ManagedSession['agentParser'],
      reportsAgentStart: true,
      firstOutputAt: Date.now() - elapsedMs + 1_000,
      lastOutputAt: Date.now() - elapsedMs + 1_000,
      ...overrides,
    };
    getRegistry().set(base.id, base);
    return base;
  }

  function isCandidate(sessionId = 'session-1'): boolean {
    const callback = capturedCallbacks?.isAgentAbsenceCandidate;
    if (!callback) throw new Error('isAgentAbsenceCandidate was not captured');
    return callback(sessionId);
  }

  function outputSeen(sessionId = 'session-1'): void {
    (manager as unknown as { handleHostEvent(event: { type: 'outputSeen'; sessionId: string; chunks: number }): void })
      .handleHostEvent({ type: 'outputSeen', sessionId, chunks: 1 });
  }

  /** Both looks a spawn arms for a launch the sweep can judge. */
  function armStartBound(sessionId = 'session-1'): void {
    const armed = manager as unknown as { armLaunchStartBound(id: string): void; armUnrunLineLook(id: string): void };
    armed.armLaunchStartBound(sessionId);
    armed.armUnrunLineLook(sessionId);
  }

  /** The host saw the shell run the typed line, as `AgentOutputTracker` reports it. */
  function typedLineRan(sessionId = 'session-1'): void {
    (manager as unknown as { handleHostEvent(event: { type: 'agentOutput'; sessionId: string }): void })
      .handleHostEvent({ type: 'agentOutput', sessionId });
  }

  /** A read the test resolves by hand. */
  function deferredReads(): { answers: Array<(text: string) => void>; read: ReturnType<typeof vi.spyOn> } {
    const answers: Array<(text: string) => void> = [];
    const read = vi.spyOn(manager, 'getLaunchOutput').mockImplementation(
      () => new Promise<string>((resolve) => { answers.push(resolve); }),
    );
    return { answers, read };
  }

  describe('a read in flight that is overtaken', () => {
    it('stamps nothing when the registry row was replaced before the read resolved', async () => {
      vi.useFakeTimers();
      const original = seedSession();
      const { answers } = deferredReads();

      outputSeen();
      const replacement = seedSession();
      answers[0](NO_SUCH_FILE_OUTPUT);
      await vi.advanceTimersByTimeAsync(0);

      expect(original.launchFailureIdentifiedAt).toBeUndefined();
      expect(replacement.launchFailureIdentifiedAt).toBeUndefined();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('stamps nothing when the agent showed it ran before the read resolved', async () => {
      vi.useFakeTimers();
      const session = seedSession();
      const { answers } = deferredReads();

      outputSeen();
      session.agentStartObservedAt = Date.now();
      answers[0](NO_SUCH_FILE_OUTPUT);
      await vi.advanceTimersByTimeAsync(0);

      expect(session.launchFailureIdentifiedAt).toBeUndefined();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });
  });

  describe('the launchOutputChecks lifecycle', () => {
    it('reads again for a fresh outputSeen once the cooldown ended with no output during the read', async () => {
      vi.useFakeTimers();
      seedSession();
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);

      outputSeen();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);

      // Inside the cooldown the entry is still held: no new read.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledTimes(1);

      // After the cooldown (2 s inside the first seconds past the grace) nothing was owed.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(read).toHaveBeenCalledTimes(1);

      outputSeen();
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads nothing for output seen while the session has evidence, and reads once evidence is cleared', async () => {
      vi.useFakeTimers();
      const session = seedSession({ agentStartObservedAt: Date.now() });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);

      outputSeen();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).not.toHaveBeenCalled();

      session.agentStartObservedAt = undefined;
      outputSeen();
      expect(read).toHaveBeenCalledTimes(1);
    });
  });

  describe('the ceiling look', () => {
    async function armAndPassGrace(session: ManagedSession): Promise<void> {
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);
      armStartBound(session.id);
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS);
    }

    it('asks the sweep to look for a still-running launch with no evidence (control)', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, 0);
      await armAndPassGrace(session);

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - SPAWN_GRACE_MS);

      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
    });

    it('asks nothing for a session that exited before the ceiling', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, 0);
      await armAndPassGrace(session);
      session.status = 'exited';

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - SPAWN_GRACE_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('asks nothing for a session that lost its pty before the ceiling', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, 0);
      await armAndPassGrace(session);
      session.pty = null;

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - SPAWN_GRACE_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('asks nothing for a session whose registry row was replaced before the ceiling', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, 0);
      await armAndPassGrace(session);
      seedSession({}, 0);

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - SPAWN_GRACE_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });
  });

  // The shell ran the typed line 100 s after the spawn, and the launch was judged at 124 s,
  // paused and started again. The retry showed its agent 9 s after its own line.
  describe('a line the shell ran late (DESKTOP-2E on 0.74.0)', () => {
    const LATE_LINE_AT_MS = 100_000;
    const LATE_BOUND_MS = LATE_LINE_AT_MS + LATE_LINE_GRACE_MS;

    /** Armed at the spawn, then taken to the line, stamped as `agentOutput` stamps it. */
    async function armAndRunLineAt(lineAtMs: number): Promise<ManagedSession> {
      vi.useFakeTimers();
      const session = seedSession({}, 0);
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);
      armStartBound();
      await vi.advanceTimersByTimeAsync(lineAtMs);
      session.agentOutputAt = Date.now();
      return session;
    }

    it('is judged once its own grace ends, not at the ceiling, and the sweep is asked then', async () => {
      await armAndRunLineAt(LATE_LINE_AT_MS);

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - LATE_LINE_AT_MS);
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(LATE_BOUND_MS - AGENT_START_CEILING_MS - 1);
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
    });

    it('asks nothing at the later bound once the agent showed it ran', async () => {
      const session = await armAndRunLineAt(LATE_LINE_AT_MS);
      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - LATE_LINE_AT_MS);
      session.agentStartObservedAt = Date.now();

      await vi.advanceTimersByTimeAsync(LATE_LINE_GRACE_MS);

      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'a line that ran 3 s in', lineAtMs: 3_000 },
      { label: 'a line that ran 60 s in', lineAtMs: 60_000 },
    ])('still judges $label at the ceiling', async ({ lineAtMs }) => {
      await armAndRunLineAt(lineAtMs);

      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - lineAtMs - 1);
      expect(isCandidate()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
    });

    it('is judged on the cause its output names past the ceiling, before its grace ends', async () => {
      const session = await armAndRunLineAt(LATE_LINE_AT_MS);
      await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS + 5_000 - LATE_LINE_AT_MS);
      expect(isCandidate()).toBe(false);

      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(NO_SUCH_FILE_OUTPUT);
      outputSeen();
      await vi.advanceTimersByTimeAsync(0);

      expect(session.launchFailureIdentifiedBy).toBe('named_cause');
      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
    });

    // The wait after a read reaches 45 s at the ceiling. The grace is longer, so the read
    // owed to the late line's own output comes before the launch is judged.
    it('reads what a late line printed inside a cooldown before its grace ends', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, AGENT_START_CEILING_MS - 1_000);
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);
      outputSeen();
      await vi.advanceTimersByTimeAsync(500);
      session.agentOutputAt = Date.now();
      read.mockResolvedValue(NO_SUCH_FILE_OUTPUT);
      outputSeen();

      await vi.advanceTimersByTimeAsync(LATE_LINE_GRACE_MS - 1);

      expect(session.launchFailureIdentifiedBy).toBe('named_cause');
    });
  });

  // A throttled Windows PowerShell echoed the typed line and had not run it at 124 s. The launch
  // was stopped there, and its one retry started an equally slow shell from zero (#1424).
  describe('a line the shell has not run yet (DESKTOP-2E, 99 and 9A)', () => {
    // Past the id ceiling the launch is reported as `id_ceiling` instead, while it still waits.
    it('ends its longest wait by the session id ceiling', () => {
      expect(UNRUN_LINE_CEILING_MS + LATE_LINE_GRACE_MS).toBeLessThanOrEqual(SESSION_ID_CAPTURE_CEILING_MS);
    });

    const PROMPT = 'PS C:\\Users\\dev> ';
    const TYPED_LINE = 'Clear-Host; & "C:\\tools\\claude.exe" --settings "C:\\project\\settings.json" "Fix the slow start. Ready?"';
    const BANNER = 'Windows PowerShell\r\nCopyright (C) Microsoft Corporation. All rights reserved.\r\n\r\n';
    const ECHOED_LINE = `${BANNER}${PROMPT}${TYPED_LINE}`;
    const QUESTION = '[oh-my-zsh] Would you like to update? [Y/n] ';

    // A row's name arrives lowercased with no `.exe`, as the host's table writes it.
    const SHELL_ROW = { pid: 4242, ppid: 1, comm: 'powershell' };

    /** What the shell shows, read by the real classifier. */
    let shown = '';

    function listsProcesses(rows: object[]): void {
      (manager as unknown as { host: { listProcesses: () => Promise<object[]> } }).host.listProcesses = async () => rows;
    }

    function armLaunch(firstOutput: string, overrides: Partial<ManagedSession> = {}): ManagedSession {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      shown = firstOutput;
      vi.spyOn(manager, 'getLaunchOutput').mockImplementation(async () => shown);
      listsProcesses([SHELL_ROW]);
      const session = seedSession({ firstOutputAt: undefined, lastOutputAt: undefined, typedLineEcho: TYPED_LINE, ...overrides }, 0);
      if (firstOutput !== '') outputSeen();
      armStartBound();
      return session;
    }

    function show(output: string): void {
      shown = output;
      outputSeen();
    }

    function elapsed(session: ManagedSession): number {
      return Date.now() - Date.parse(session.startedAt);
    }

    async function advanceTo(session: ManagedSession, atMs: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(atMs - elapsed(session));
    }

    it.each([
      { label: 'echoed the line', output: ECHOED_LINE },
      { label: 'printed only its banner', output: BANNER },
      { label: 'printed nothing', output: '' },
    ])('keeps the first shell when it $label and runs it at 150 s', async ({ output }) => {
      const session = armLaunch(output);

      await advanceTo(session, AGENT_START_CEILING_MS + 4_000);
      expect(isCandidate()).toBe(false);
      await advanceTo(session, 150_000);
      expect(isCandidate()).toBe(false);
      outputSeen();
      typedLineRan();
      await advanceTo(session, 159_000);
      expect(isCandidate()).toBe(false);
      session.altScreenEnteredAt = Date.now();

      await advanceTo(session, UNRUN_LINE_CEILING_MS + LATE_LINE_GRACE_MS);
      expect(session.status).toBe('running');
      expect(session.pty).not.toBeNull();
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('gives a line that ran at 150 s its own grace, then judges it', async () => {
      const session = armLaunch(ECHOED_LINE);
      await advanceTo(session, 150_000);
      typedLineRan();

      await advanceTo(session, 150_000 + LATE_LINE_GRACE_MS - 1);
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
      await advanceTo(session, 150_000 + LATE_LINE_GRACE_MS);

      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
    });

    it('judges a line that never ran once, at the longer ceiling, and does not retry it', async () => {
      const session = armLaunch(ECHOED_LINE);
      await advanceTo(session, UNRUN_LINE_CEILING_MS - 1);
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await advanceTo(session, UNRUN_LINE_CEILING_MS);
      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
      const neverStarted = vi.fn();
      manager.on('agent-never-started', neverStarted);
      manager.retireAgentlessSession('session-1');

      expect(neverStarted).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(reportHandledError)).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(reportHandledError).mock.calls[0])).toContain('over_240');
      expect(JSON.stringify(vi.mocked(reportHandledError).mock.calls[0])).not.toContain('Fix the slow start');
      expect(await manager.mayRetryLaunch('session-1')).toBe(false);
    });

    it.each([
      { label: 'its bare prompt', output: `${BANNER}${PROMPT}` },
      { label: 'a question', output: QUESTION },
      { label: 'a question in front of the echoed line', output: `${QUESTION}${TYPED_LINE}` },
    ])('judges a shell quiet at $label at the ceiling, as before, with its retry', async ({ output }) => {
      const session = armLaunch(output);
      await advanceTo(session, AGENT_START_CEILING_MS - 1);
      expect(isCandidate()).toBe(false);
      await advanceTo(session, AGENT_START_CEILING_MS);

      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
      expect(session.startSlow ?? false).toBe(false);
      manager.retireAgentlessSession('session-1');
      expect(await manager.mayRetryLaunch('session-1')).toBe(true);
    });

    it('judges a shell that stops at a question while the line waits, once it has gone quiet', async () => {
      const session = armLaunch(BANNER);
      await advanceTo(session, 140_000);
      show(`${BANNER}${QUESTION}`);
      await advanceTo(session, 140_000 + STOPPED_QUIET_MS - 1);
      expect(isCandidate()).toBe(false);

      await advanceTo(session, 140_000 + STOPPED_QUIET_MS + 2 * LOOK_INTERVAL_MS);
      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledTimes(1);
      expect(session.startSlow).toBe(false);
    });

    // The read owed to a late line's output comes before its grace ends only while the cooldown is capped.
    it('reads what a line that ran at 200 s printed before that line is judged', async () => {
      vi.useFakeTimers();
      const session = seedSession({}, 199_000);
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);
      outputSeen();
      await vi.advanceTimersByTimeAsync(500);
      session.agentOutputAt = Date.now();
      read.mockResolvedValue(NO_SUCH_FILE_OUTPUT);
      outputSeen();

      await vi.advanceTimersByTimeAsync(LATE_LINE_GRACE_MS - 1);

      expect(session.launchFailureIdentifiedBy).toBe('named_cause');
    });

    // PowerShell draws its prompt 3 s before it reads the waiting line on a fast computer
    // (the slow shell probe), so a slow one sits at a bare prompt for far longer.
    it.each([
      { label: 'before the ceiling', promptAtMs: 90_000, lineAtMs: 130_000 },
      { label: 'past it', promptAtMs: 140_000, lineAtMs: 180_000 },
    ])('keeps a shell that draws its prompt $label and then runs the line', async ({ promptAtMs, lineAtMs }) => {
      const session = armLaunch(BANNER);
      await advanceTo(session, promptAtMs);
      show(`${BANNER}${PROMPT}`);
      await advanceTo(session, lineAtMs);
      expect(isCandidate()).toBe(false);
      outputSeen();
      typedLineRan();

      await advanceTo(session, lineAtMs + LATE_LINE_GRACE_MS - 1);
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    it('keeps waiting once the clear is there with nothing printed after it', async () => {
      const session = armLaunch(`${ECHOED_LINE}\r\n\x1b[2J\x1b[3J\x1b[H`);
      await advanceTo(session, AGENT_START_CEILING_MS + 4_000);
      expect(isCandidate()).toBe(false);
    });

    it('never takes back a judgment for a line stamped after the wait ended', async () => {
      const session = armLaunch(`${BANNER}${PROMPT}`);
      await advanceTo(session, AGENT_START_CEILING_MS);
      expect(isCandidate()).toBe(true);
      typedLineRan();
      expect(isCandidate()).toBe(true);
    });

    it('takes no account of a line stamped at or past the longer ceiling', () => {
      vi.useFakeTimers();
      seedSession({ agentOutputAt: Date.now() }, UNRUN_LINE_CEILING_MS);
      expect(isCandidate()).toBe(true);
    });

    it('does not end the wait on a read that never answers or fails', async () => {
      const session = armLaunch(`${BANNER}${PROMPT}`);
      const read = vi.spyOn(manager, 'getLaunchOutput').mockImplementation(() => new Promise<string>(() => {}));
      await advanceTo(session, AGENT_START_CEILING_MS + 4_000);
      expect(read).toHaveBeenCalled();
      expect(isCandidate()).toBe(false);
    });

    it('reads again after a read that failed', async () => {
      const session = armLaunch(`${BANNER}${PROMPT}`);
      await advanceTo(session, 109_000);
      vi.spyOn(manager, 'getLaunchOutput').mockRejectedValueOnce(new Error('host restarting')).mockImplementation(async () => shown);
      await advanceTo(session, AGENT_START_CEILING_MS);
      expect(isCandidate()).toBe(true);
    });

    it('reports a shell that exits while the line waits once, and looks no further', async () => {
      const session = armLaunch(ECHOED_LINE);
      await advanceTo(session, 150_000);
      (manager as unknown as { noteLaunchEnded(row: ManagedSession, exit: { exitCode: number; signal?: number }): void })
        .noteLaunchEnded(session, { exitCode: 1 });
      session.pty = null;
      session.status = 'exited';
      await advanceTo(session, UNRUN_LINE_CEILING_MS + LATE_LINE_GRACE_MS);

      expect(vi.mocked(reportHandledError)).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(reportHandledError).mock.calls[0])).toContain('shell_exit');
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();
    });

    // The stale-thinking watchdog forces idle after 180 s of silence, inside the longer wait: the
    // task would read idle, and notify, for an agent that has not started.
    it('holds the stale-thinking watchdog until the line runs', async () => {
      const session = armLaunch(ECHOED_LINE);
      await advanceTo(session, 200_000);
      expect(capturedCallbacks?.isActivityHeld?.('session-1')).toBe(true);
      typedLineRan();
      expect(capturedCallbacks?.isActivityHeld?.('session-1')).toBe(false);
    });

    it('lets the watchdog go when the wait ends with the line never run', async () => {
      const session = armLaunch(ECHOED_LINE);
      await advanceTo(session, UNRUN_LINE_CEILING_MS);
      expect(capturedCallbacks?.isActivityHeld?.('session-1')).toBe(false);
    });

    // Codex and others report no start, so the sync hold above never applies to them, and a
    // column's message was typed into the shell about 15 s after the spawn.
    describe('automated keys for an agent that reports no start', () => {
      const AGENT_ROW = { pid: 4243, ppid: 4242, comm: 'codex' };

      function armSilentAgent(rows: object[], overrides: Partial<ManagedSession> = {}): ManagedSession {
        const session = armLaunch(ECHOED_LINE, { reportsAgentStart: false, agentCliPath: 'C:\\tools\\codex.cmd', ...overrides });
        listsProcesses(rows);
        return session;
      }

      const blocker = (): Promise<string | null> => manager.automatedKeysScreenBlocker('session-1');

      it('holds them until the line runs', async () => {
        const session = armSilentAgent([SHELL_ROW]);
        await advanceTo(session, 150_000);
        expect(await blocker()).toBe('the shell has not started the agent');
        typedLineRan();
        expect(await blocker()).toBeNull();
      });

      it('lets them go when the agent runs in a shell whose line is never seen', async () => {
        const session = armSilentAgent([SHELL_ROW, AGENT_ROW]);
        await advanceTo(session, 20_000);
        expect(await blocker()).toBeNull();
      });

      it('never lets them into a shell with no agent, even once the wait is over', async () => {
        const session = armSilentAgent([SHELL_ROW]);
        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(await blocker()).toBe('the shell has not started the agent');
      });

      it('holds them no longer than the wait on an SSH host, where no process can be read', async () => {
        const session = armSilentAgent([], { hostId: 'host-1' });
        await advanceTo(session, 150_000);
        expect(await blocker()).toBe('the shell has not started the agent');
        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(await blocker()).toBeNull();
      });

      // A slow profile runs programs of its own under the shell, so "some process" proves nothing.
      it.each([
        { label: 'a prompt theme', shellComm: 'powershell', helperComm: 'oh-my-posh' },
        { label: 'conda', shellComm: 'powershell', helperComm: 'conda' },
        { label: 'git', shellComm: 'powershell', helperComm: 'git' },
        { label: 'node', shellComm: 'powershell', helperComm: 'node' },
        { label: 'the bash a Git Bash launcher starts', shellComm: 'bash', helperComm: 'bash' },
      ])('holds them while only $label runs under the shell, until the wait ends', async ({ shellComm, helperComm }) => {
        const session = armSilentAgent([
          { ...SHELL_ROW, comm: shellComm },
          { pid: 4243, ppid: SHELL_ROW.pid, comm: helperComm },
        ]);

        await advanceTo(session, 150_000);
        expect(await blocker()).toBe('the shell has not started the agent');

        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(await blocker()).toBeNull();
      });

      it('lets them go when the launched program runs under an intermediate process', async () => {
        const session = armSilentAgent([
          SHELL_ROW,
          { pid: 4243, ppid: SHELL_ROW.pid, comm: 'cmd' },
          { pid: 4244, ppid: 4243, comm: 'codex' },
        ]);

        await advanceTo(session, 20_000);

        expect(await blocker()).toBeNull();
      });

      it('holds them for the wait when the launch has no CLI path to look for', async () => {
        const session = armSilentAgent([SHELL_ROW, AGENT_ROW], { agentCliPath: undefined });

        await advanceTo(session, 150_000);
        expect(await blocker()).toBe('the shell has not started the agent');

        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(await blocker()).toBeNull();
      });

      // A listing read there shows only the shell for ever, so it would say "no agent" for ever.
      it.each<{ label: string; overrides: Partial<ManagedSession>; watcherOff?: boolean }>([
        { label: 'under WSL', overrides: { shell: 'wsl.exe -d Ubuntu' } },
        { label: 'with the background-shell watcher off', overrides: {}, watcherOff: true },
        { label: 'on an SSH host whose listing holds the shell pid', overrides: { hostId: 'host-1' } },
      ])('holds them no longer than the wait $label', async ({ overrides, watcherOff }) => {
        if (watcherOff) {
          const { telemetry } = manager as unknown as { telemetry: { hasAgentAbsenceSweep: boolean } };
          vi.spyOn(telemetry, 'hasAgentAbsenceSweep', 'get').mockReturnValue(false);
        }
        const session = armSilentAgent([SHELL_ROW], overrides);

        await advanceTo(session, 150_000);
        expect(await blocker()).toBe('the shell has not started the agent');

        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(await blocker()).toBeNull();
      });

      it('holds nothing for a session with no agent', async () => {
        const session = armSilentAgent([SHELL_ROW], { agentParser: undefined });

        await advanceTo(session, 20_000);

        expect(await blocker()).toBeNull();
      });

      it('holds nothing when the line runs during the process listing', async () => {
        const session = armSilentAgent([SHELL_ROW]);
        await advanceTo(session, 20_000);
        const answers: Array<(rows: object[]) => void> = [];
        (manager as unknown as { host: { listProcesses: () => Promise<object[]> } }).host.listProcesses =
          () => new Promise<object[]>((resolve) => { answers.push(resolve); });

        const verdict = blocker();
        await vi.advanceTimersByTimeAsync(0);
        typedLineRan();
        answers[0]([SHELL_ROW]);

        expect(await verdict).toBeNull();
      });
    });

    describe('the look at a line that has not run', () => {
      /** Arms the look alone, so its reads and its answers are the only ones. */
      function armLook(overrides: Partial<ManagedSession> = {}): ManagedSession {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        listsProcesses([SHELL_ROW]);
        const session = seedSession({ firstOutputAt: undefined, lastOutputAt: undefined, typedLineEcho: TYPED_LINE, ...overrides }, 0);
        (manager as unknown as { armUnrunLineLook(id: string): void }).armUnrunLineLook(session.id);
        return session;
      }

      /** Output the shell has just printed, with no read by the start bound beside the look's. */
      function printedNow(session: ManagedSession): void {
        session.lastOutputAt = Date.now();
      }

      it('ignores an answer that new output overtook, and reads again once that is quiet', async () => {
        const session = armLook();
        printedNow(session);
        const { answers, read } = deferredReads();
        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS);
        expect(read).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1_000);
        printedNow(session);
        answers[0](`${BANNER}${PROMPT}`);
        await vi.advanceTimersByTimeAsync(0);
        expect(session.lineWaitOver).toBeUndefined();

        await vi.advanceTimersByTimeAsync(STOPPED_QUIET_MS + LOOK_INTERVAL_MS);
        expect(read).toHaveBeenCalledTimes(2);
        answers[1](`${BANNER}${PROMPT}`);
        await vi.advanceTimersByTimeAsync(0);
        expect(session.lineWaitOver).toBe(true);
      });

      it('does not end the wait when the line ran during its read', async () => {
        const session = armLook();
        printedNow(session);
        const { answers, read } = deferredReads();
        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS);
        expect(read).toHaveBeenCalledTimes(1);

        typedLineRan();
        answers[0](`${BANNER}${PROMPT}`);
        await vi.advanceTimersByTimeAsync(0);

        expect(session.lineWaitOver).toBeUndefined();
      });

      it('reads quiet output that has not changed only once', async () => {
        const session = armLook();
        printedNow(session);
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(ECHOED_LINE);

        await advanceTo(session, 200_000);

        expect(read).toHaveBeenCalledTimes(1);
      });

      it('reads nothing from a shell that printed nothing', async () => {
        const session = armLook();
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(`${BANNER}${PROMPT}`);

        await advanceTo(session, 200_000);

        expect(read).not.toHaveBeenCalled();
        expect(session.lineWaitOver).toBeUndefined();
      });

      it.each([
        { label: 'down', linkDown: true, reads: 0, waitOver: undefined },
        { label: 'up', linkDown: false, reads: 1, waitOver: true },
      ])('reads a host launch $reads times while its link is $label', async ({ linkDown, reads, waitOver }) => {
        const session = armLook({ hostId: 'host-1' });
        printedNow(session);
        if (linkDown) (manager as unknown as { hostsWithLinkDown: Set<string> }).hostsWithLinkDown.add('host-1');
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(`${BANNER}${PROMPT}`);

        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS);

        expect(read).toHaveBeenCalledTimes(reads);
        expect(session.lineWaitOver).toBe(waitOver);
      });

      it('reads again after a failed read and reports nothing', async () => {
        const session = armLook();
        printedNow(session);
        const read = vi.spyOn(manager, 'getLaunchOutput')
          .mockRejectedValueOnce(new Error('host restarting'))
          .mockResolvedValue(`${BANNER}${PROMPT}`);

        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS + LOOK_INTERVAL_MS);

        expect(read).toHaveBeenCalledTimes(2);
        expect(session.lineWaitOver).toBe(true);
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('reports a classifier that throws once, and goes on waiting on the launch', async () => {
        classifierFault.throws = true;
        const session = armLook();
        printedNow(session);
        const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(`${BANNER}${PROMPT}`);
        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS);
        printedNow(session);

        await advanceTo(session, UNRUN_LINE_LOOK_AT_MS + STOPPED_QUIET_MS + 2 * LOOK_INTERVAL_MS);

        expect(read).toHaveBeenCalledTimes(2);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(vi.mocked(reportHandledError).mock.calls[0])).toContain('shell_line_state');
        expect(session.lineWaitOver).toBeUndefined();
        expect(session.startSlow).toBe(true);
        expect(isCandidate()).toBe(false);
      });
    });

    describe('a shell on the unjudged path that stops late', () => {
      it('is reported once its wait ends, near 200 s, not at the longer ceiling', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let output = BANNER;
        vi.spyOn(manager, 'getLaunchOutput').mockImplementation(async () => output);
        const session = seedSession({ shell: 'wsl.exe -d Ubuntu', lastOutputAt: undefined, typedLineEcho: TYPED_LINE }, 0);
        const armed = manager as unknown as { armUnjudgedLaunchCheck(id: string): void; armUnrunLineLook(id: string): void };
        armed.armUnjudgedLaunchCheck(session.id);
        armed.armUnrunLineLook(session.id);

        await advanceTo(session, 140_000);
        output = `${BANNER}${QUESTION}`;
        session.lastOutputAt = Date.now();
        await advanceTo(session, 140_000 + STOPPED_QUIET_MS - 1);
        expect(reportHandledError).not.toHaveBeenCalled();

        await advanceTo(session, 140_000 + STOPPED_QUIET_MS + 3 * LOOK_INTERVAL_MS);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
      });
    });

    describe('retiring a launch that never showed its agent', () => {
      // `unrunLineCeilingPassed` refuses the retry, so it is only for a shell that had the whole wait.
      it.each<{ label: string; elapsedMs: number; overrides: () => Partial<ManagedSession> }>([
        { label: 'its wait ended early', elapsedMs: UNRUN_LINE_CEILING_MS + 10_000, overrides: () => ({ lineWaitOver: true }) },
        {
          label: 'its line ran at 200 s',
          elapsedMs: 200_000 + LATE_LINE_GRACE_MS,
          overrides: () => ({ agentOutputAt: Date.now() - LATE_LINE_GRACE_MS }),
        },
        {
          label: 'its output named a cause before the longer ceiling',
          elapsedMs: 150_000,
          overrides: () => ({ launchFailureIdentifiedAt: Date.now(), launchFailureIdentifiedBy: 'named_cause' as const }),
        },
      ])('still retries a launch when $label', async ({ elapsedMs, overrides }) => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);
        const session = seedSession(overrides(), elapsedMs);
        const neverStarted = vi.fn();
        manager.on('agent-never-started', neverStarted);

        manager.retireAgentlessSession(session.id);

        expect(neverStarted).toHaveBeenCalledTimes(1);
        expect(session.unrunLineCeilingPassed).toBeUndefined();
        expect(await manager.mayRetryLaunch(session.id)).toBe(true);
      });
    });

    describe('what the card is told', () => {
      function slowChanges(): Array<boolean | undefined> {
        const changes: Array<boolean | undefined> = [];
        manager.on('session-changed', (_sessionId: string, pushed: Session) => { changes.push(pushed.startSlow); });
        return changes;
      }

      it('says the start is slow past the ceiling, and takes it back when the line runs', async () => {
        const session = armLaunch(ECHOED_LINE);
        const changes = slowChanges();
        await advanceTo(session, AGENT_START_CEILING_MS - 1);
        expect(changes).toEqual([]);
        await advanceTo(session, AGENT_START_CEILING_MS + LOOK_INTERVAL_MS);
        expect(changes).toEqual([true]);
        await advanceTo(session, 150_000);
        typedLineRan();
        expect(changes).toEqual([true, undefined]);
      });

      it('takes it back when the agent shows a sign and the line was never seen', async () => {
        const session = armLaunch(ECHOED_LINE);
        const changes = slowChanges();
        await advanceTo(session, 130_000);
        session.agentHookLineAt = Date.now();
        await advanceTo(session, 130_000 + LOOK_INTERVAL_MS);
        expect(changes).toEqual([true, undefined]);
      });

      // An agent that reports no start (Codex) counts a stand-in as its run, and the shell's own
      // output can make one while the line still waits. The card must not flip to a model at 0%.
      it('keeps saying so when a stand-in lands for an agent that reports no start', async () => {
        const session = armLaunch(ECHOED_LINE, { reportsAgentStart: false });
        const changes = slowChanges();
        await advanceTo(session, 130_000);

        capturedCallbacks?.onEvent?.(session.id, { ts: Date.now(), type: EventType.Idle, detail: IdleReason.Silence });

        expect(session.agentRanBy).toBe('synthetic_event');
        expect(changes).toEqual([true]);
      });

      it('takes it back when the wait ends', async () => {
        const session = armLaunch(ECHOED_LINE);
        const changes = slowChanges();
        await advanceTo(session, UNRUN_LINE_CEILING_MS);
        expect(changes).toEqual([true, undefined]);
      });

      it('takes it back at once when the agent draws its first frame', async () => {
        const session = armLaunch(ECHOED_LINE);
        const changes = slowChanges();
        await advanceTo(session, 130_000);
        expect(changes).toEqual([true]);

        (manager as unknown as { handleHostEvent(event: { type: 'altScreen'; sessionId: string; inAltScreen: boolean }): void })
          .handleHostEvent({ type: 'altScreen', sessionId: session.id, inAltScreen: true });

        expect(changes).toEqual([true, undefined]);
      });

      it.each<{ label: string; end: (session: ManagedSession) => void }>([
        { label: 'lost its pty', end: (session) => { session.pty = null; } },
        { label: 'exited', end: (session) => { session.status = 'exited'; } },
        { label: 'was replaced in the registry', end: (session) => { getRegistry().set(session.id, { ...session, startSlow: undefined }); } },
      ])('pushes nothing more for a row that $label', async ({ end }) => {
        const session = armLaunch(ECHOED_LINE);
        const changes = slowChanges();
        await advanceTo(session, 130_000);
        expect(changes).toEqual([true]);

        end(session);
        await advanceTo(session, 130_000 + 2 * LOOK_INTERVAL_MS);

        expect(session.startSlow).toBe(false);
        expect(changes).toEqual([true]);
      });

      // A shell whose clear is not recognized never shows the line, with the agent up in it.
      it.each([
        { label: 'its own program', comm: 'claude', expected: [] },
        { label: 'only a profile helper', comm: 'oh-my-posh', expected: [true] },
      ])('says a start is slow or not with $label under the shell', async ({ comm, expected }) => {
        const session = armLaunch(ECHOED_LINE, { agentCliPath: 'C:\\tools\\claude.exe' });
        listsProcesses([SHELL_ROW, { pid: 4243, ppid: SHELL_ROW.pid, comm }]);
        const changes = slowChanges();

        await advanceTo(session, 200_000);

        expect(changes).toEqual(expected);
      });

      it('is told of a slow start by a real spawn', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        telemetryStub.answersEveryCall = true;
        manager = new SessionManager();
        vi.mocked(spawnPty).mockReturnValue({
          pid: SHELL_ROW.pid,
          cols: 120,
          rows: 30,
          onData: () => ({ dispose: () => {} }),
          onExit: () => ({ dispose: () => {} }),
          write: () => {},
          resize: () => {},
          kill: () => {},
        } as unknown as ReturnType<typeof spawnPty>);
        listsProcesses([SHELL_ROW]);
        const changes = slowChanges();
        const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-slow-start-'));
        try {
          const spawned = await manager.spawn({
            taskId: 'task-spawned',
            projectId: 'project-1',
            command: 'claude --model haiku',
            cwd: projectFolder,
            agentParser: {
              name: 'slow-agent',
              detectFirstOutput: () => false,
              runtime: { activity: ActivityDetection.hooks(), reportsTurnEnd: true },
              removeHooks: () => undefined,
            } as unknown as AgentParser,
          });
          expect(spawned.status).toBe('running');

          await vi.advanceTimersByTimeAsync(AGENT_START_CEILING_MS - 1_000);
          expect(changes).not.toContain(true);
          await vi.advanceTimersByTimeAsync(1_000 + LOOK_INTERVAL_MS);

          expect(changes).toContain(true);
        } finally {
          fs.rmSync(projectFolder, { recursive: true, force: true });
        }
      });
    });
  });

  describe('output classes through the start bound', () => {
    it('marks a launch whose output is a bad interpreter line a candidate at the grace', async () => {
      vi.useFakeTimers();
      seedSession({}, 0);
      vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(BAD_INTERPRETER_OUTPUT);

      armStartBound();
      await vi.advanceTimersByTimeAsync(SPAWN_GRACE_MS);
      await vi.advanceTimersByTimeAsync(0);

      expect(isCandidate()).toBe(true);
      expect(requestAgentAbsenceCheck).toHaveBeenCalledWith('session-1');
    });
  });

  describe('a read or a classifier that fails', () => {
    const throwingParsers: Array<{ label: string; parser: AgentParser; overrides: Partial<ManagedSession> }> = [
      {
        label: 'namesMissingConversation',
        parser: {
          namesMissingConversation: () => { throw new Error('classifier exploded'); },
        } as unknown as AgentParser,
        overrides: { resuming: true, agentSessionId: 'conversation-1' },
      },
      {
        label: 'identifyUserSetupFailure',
        parser: {
          identifyUserSetupFailure: () => { throw new Error('classifier exploded'); },
        } as unknown as AgentParser,
        overrides: {},
      },
    ];

    it.each(throwingParsers)('logs a $label that throws, judges nothing, and reads again after the cooldown', async ({ parser, overrides }) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      seedSession({ agentParser: parser, ...overrides });
      const read = vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue(QUIET_OUTPUT);

      outputSeen();
      await vi.advanceTimersByTimeAsync(0);

      expect(read).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[START_BOUND] Launch output check failed'), 'classifier exploded');
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_500);
      outputSeen();
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('logs a read that rejects, judges nothing, and reads again after the cooldown', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      seedSession();
      const read = vi.spyOn(manager, 'getLaunchOutput').mockRejectedValue(new Error('host unreachable'));

      outputSeen();
      await vi.advanceTimersByTimeAsync(0);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[START_BOUND] Launch output check failed'), 'host unreachable');
      expect(isCandidate()).toBe(false);
      expect(requestAgentAbsenceCheck).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_500);
      outputSeen();
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  describe('the backoff', () => {
    it('waits half the time past the grace before a re-read for output that landed during a read', async () => {
      vi.useFakeTimers();
      // 70 s after spawn, 40 s past the grace: the cooldown is (70_000 - 30_000) / 2 = 20 s.
      seedSession({}, 70_000);
      const { answers, read } = deferredReads();

      outputSeen();
      outputSeen();
      expect(read).toHaveBeenCalledTimes(1);

      answers[0](QUIET_OUTPUT);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(17_000);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  // The launch report times an agent the sweep retired by this (`agentEndedAt`).
  it('stamps every output on the row, the latest last', async () => {
    vi.useFakeTimers();
    const session = seedSession({ agentRanAt: Date.now() });
    outputSeen();
    const first = session.lastOutputAt;
    await vi.advanceTimersByTimeAsync(5_000);
    outputSeen();
    expect(typeof first).toBe('number');
    expect(session.lastOutputAt).toBe((first as number) + 5_000);
  });
});
