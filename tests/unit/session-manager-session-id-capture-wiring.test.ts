/**
 * The session-id capture report, through the real `SessionManager`.
 *
 * `SessionIdManager` decides WHEN a session's id counts as late or never
 * captured. What `SessionManager` adds is the wiring that makes the decision
 * reportable: it snapshots the row at the 30 s window (with the adapter's store
 * check, run in the session's `commandCwd`), it tells the manager about a capture
 * only for an id the row takes, and it reads the row's status when the outcome is
 * reported. Tests that rebuild `SessionIdManager` with hand-written callbacks pass
 * whatever `SessionManager` does, so these run the real one.
 *
 * Tier: Unit. Node-pty is mocked, the host core runs in this process, and the
 * 30 s window and the 5 minute ceiling run on fake timers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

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
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

// A spy around the real swap-back, so a test can run it as Windows on any OS
// (the real one reads process.platform, which a Linux CI run cannot be).
vi.mock('../../src/main/agent/shared/shim-launch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/shim-launch')>();
  return { ...original, headlessCliPath: vi.fn(original.headlessCliPath) };
});

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

// The session-id report asks whether `node` is on PATH; answer at once, as a machine with node would.
vi.mock('which', () => ({ default: Object.assign(async () => '/usr/local/bin/node', { sync: () => '/usr/local/bin/node' }) }));

import * as pty from 'node-pty';
import { SessionManager } from '../../src/main/pty/session-manager';
import { resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { SessionIdManager, type SessionIdManagerCallbacks } from '../../src/main/pty/lifecycle/session-id-manager';
import { headlessCliPath } from '../../src/main/agent/shared/shim-launch';
import { InProcessPtyHostTransport } from '../../src/main/pty/host/pty-host-client';
import type { ManagedSession } from '../../src/main/pty/session-registry';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { AntigravityStatusParser } from '../../src/main/agent/adapters/antigravity/status-parser';
import { EventType, PromptReason } from '../../src/shared/types';
import type {
  AgentParser,
  OpeningPromptDelivery,
  SessionUsage,
  SessionIdHookLoadEvidence,
  SessionIdHookLoadEvidenceOptions,
  SessionIdLoginEvidence,
  SessionIdStoreEvidence,
  StoredCliTarget,
} from '../../src/shared/types';

const WINDOW_MS = 30_000;
/**
 * How long a late id read from the output waits for the agent's first output to
 * be noted, since the id and the output come from one chunk in either order.
 * `reportAgentSessionId` captures with source `output`, so every late report
 * below is sent this long after its capture.
 */
const OUTPUT_SETTLE_MS = 2_000;

let tmpDir: string;
let nextPid = 700;
let storeEvidence: ReturnType<typeof vi.fn<(options: { cwd: string; cliTarget?: unknown }) => Promise<SessionIdStoreEvidence>>>;
let loginEvidence: ReturnType<typeof vi.fn<(options: { cliPath: string | null; cliTarget?: unknown; accountHome?: string | null }) => Promise<SessionIdLoginEvidence>>>;
let hookLoadEvidence: ReturnType<typeof vi.fn<(options: SessionIdHookLoadEvidenceOptions) => Promise<SessionIdHookLoadEvidence>>>;

function createMockPty() {
  nextPid += 1;
  return {
    pid: nextPid,
    cols: 120,
    rows: 30,
    onData: vi.fn(() => ({ dispose: () => undefined })),
    onExit: vi.fn(() => ({ dispose: () => undefined })),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
}

/** An adapter with a capture strategy that never fires by itself, so the test decides when an id arrives. */
function makeAgentParser(): AgentParser {
  return {
    detectFirstOutput: () => false,
    removeHooks: vi.fn(),
    runtime: {
      activity: { kind: 'pty' as const, detectIdle: () => false },
      sessionId: { fromOutput: () => null, storeEvidence, loginEvidence, hookLoadEvidence },
    },
  } as unknown as AgentParser;
}

function makeManager(): SessionManager {
  const transport = new InProcessPtyHostTransport({ resolveAgent: () => undefined, transcriptSinkFor: () => null });
  return new SessionManager({ ptyHostTransport: transport });
}

/** The agent reports its id: the path every capture lands on, whichever pathway found it. */
function reportAgentSessionId(manager: SessionManager, sessionId: string, agentReportedId: string): void {
  const { telemetry } = manager as unknown as { telemetry: SessionTelemetry };
  telemetry.notifyAgentSessionId(sessionId, agentReportedId, 'output');
}

function registryRowOf(manager: SessionManager, sessionId: string): ManagedSession {
  const { registry } = manager as unknown as { registry: { get(id: string): ManagedSession | undefined } };
  const row = registry.get(sessionId);
  if (!row) throw new Error('no row');
  return row;
}

async function spawnAgentSession(manager: SessionManager, openingPrompt?: OpeningPromptDelivery): Promise<string> {
  const session = await manager.spawn({
    taskId: 'task-1',
    projectId: 'project-1',
    command: 'agent',
    cwd: tmpDir,
    agentParser: makeAgentParser(),
    agentName: 'codex',
    ...(openingPrompt ? { openingPrompt } : {}),
  });
  return session.id;
}

/** One of the agent's events, ingested as `onEventsParsed` ingests a batch once its ids are taken. */
function ingestAgentEvent(manager: SessionManager, sessionId: string, type: EventType, detail?: string): void {
  const { telemetry } = manager as unknown as { telemetry: SessionTelemetry };
  telemetry.ingestEvents(sessionId, [{ ts: Date.now(), type, ...(detail === undefined ? {} : { detail }) }]);
}

/** The session's PTY exits by itself, as node-pty reports it. */
function exitPty(spawnIndex = 0): void {
  const mockPty = vi.mocked(pty.spawn).mock.results[spawnIndex].value as unknown as ReturnType<typeof createMockPty>;
  const onExit = mockPty.onExit.mock.calls[0]?.[0] as ((exit: { exitCode: number; signal?: number }) => void) | undefined;
  if (!onExit) throw new Error('the PTY has no exit listener');
  onExit({ exitCode: 0, signal: 0 });
}

/** Past the window, with the pending report's store check settled. */
async function passTheWindow(): Promise<void> {
  await vi.advanceTimersByTimeAsync(WINDOW_MS);
}

function reportsNamed(errorName: string): Array<{ tags: Record<string, string> }> {
  return reportHandledError.mock.calls
    .filter((call) => (call[0] as Error).name === errorName)
    .map((call) => ({ tags: call[1] as Record<string, string> }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.mocked(pty.spawn).mockReset();
  vi.mocked(pty.spawn).mockImplementation(() => createMockPty() as unknown as pty.IPty);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-id-capture-'));
  storeEvidence = vi.fn(async () => 'absent' as SessionIdStoreEvidence);
  loginEvidence = vi.fn(async () => 'signed_in' as SessionIdLoginEvidence);
  hookLoadEvidence = vi.fn(async () => 'none' as SessionIdHookLoadEvidence);
  reportHandledError.mockClear();
  resetLaunchReports();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('a session whose id the capture window did not see', () => {
  it('reports nothing at the window: an id can still arrive', async () => {
    const manager = makeManager();
    await spawnAgentSession(manager);

    await passTheWindow();

    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('reports a late capture when the agent reports its id after the window', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    await passTheWindow();
    await vi.advanceTimersByTimeAsync(10_000);

    reportAgentSessionId(manager, sessionId, 'agent-session-0001');
    await vi.advanceTimersByTimeAsync(10);
    // Sent only once the agent's first output has had its chance to be noted (DESKTOP-4W).
    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS);

    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(1);
    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({
      source: 'agent_session_id',
      agent: 'codex',
      captured_after_s: '30-60',
    });
    expect(reportsNamed('AgentSessionIdNotCapturedError')).toHaveLength(0);

    // The late capture settled the session: removing it later reports no miss.
    manager.remove(sessionId);
    await vi.advanceTimersByTimeAsync(10);
    expect(reportsNamed('AgentSessionIdNotCapturedError')).toHaveLength(0);
  });

  // Without the reader every late report reads `not_read`, and a late id behind a
  // screen that waits on the user is never dropped (DESKTOP-4C).
  it('hands the window a reader of the session\'s output, so a late report can say what was on screen', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    registryRowOf(manager, sessionId).firstOutputAt = Date.now();
    vi.spyOn(manager, 'getLaunchOutput').mockResolvedValue('Ready.\r\n');

    await passTheWindow();
    reportAgentSessionId(manager, sessionId, 'agent-session-window-output');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({ output_class: 'other' });
  });

  it('reports nothing for an id that arrives inside the window', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);

    reportAgentSessionId(manager, sessionId, 'agent-session-0002');
    await passTheWindow();
    manager.remove(sessionId);
    await vi.advanceTimersByTimeAsync(10);

    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('asks the adapter about its store in the session folder and reports the answer as id_store', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    storeEvidence.mockResolvedValue('present');

    await passTheWindow();
    reportAgentSessionId(manager, sessionId, 'agent-session-0003');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    expect(storeEvidence).toHaveBeenCalledTimes(1);
    // A local session names no CLI target, and its folder is the one it was started in. The check is
    // asked about this session, so it gets the spawn time too.
    expect(storeEvidence).toHaveBeenCalledWith({
      cwd: tmpDir,
      cliTarget: null,
      spawnedAt: new Date(registryRowOf(manager, sessionId).startedAt),
      claimedSessionIds: new Set(),
    });
    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags.id_store).toBe('present');
  });

  it('asks the adapter whether its hook layer loaded, at the window and at the outcome, about this session\'s events file', async () => {
    const manager = makeManager();
    const eventsOutputPath = path.join(tmpDir, 'session-dir', 'events.jsonl');
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    const session = await manager.spawn({
      taskId: 'task-1',
      projectId: 'project-1',
      command: 'agent',
      cwd: tmpDir,
      agentParser: makeAgentParser(),
      agentName: 'opencode',
      eventsOutputPath,
    });
    hookLoadEvidence.mockResolvedValueOnce('none').mockResolvedValue('setup');

    await passTheWindow();
    // Asked at the window, while the session's folder surely exists, and again at the outcome,
    // whose answer wins: a hook layer that loads after the window still counts.
    expect(hookLoadEvidence).toHaveBeenCalledTimes(1);
    expect(hookLoadEvidence.mock.calls[0][0].phase).toBe('window');
    manager.remove(session.id);
    await vi.advanceTimersByTimeAsync(10);

    expect(hookLoadEvidence).toHaveBeenCalledTimes(2);
    // Each read says which it is: an agent whose hook file a teardown rewrites (Antigravity)
    // answers the outcome's from its events alone.
    expect(hookLoadEvidence).toHaveBeenLastCalledWith({
      cwd: tmpDir,
      eventsOutputPath,
      cliTarget: null,
      spawnedAt: new Date(session.startedAt),
      phase: 'outcome',
    });
    expect(reportsNamed('AgentSessionIdNotCapturedError')[0].tags.hook_load).toBe('setup');
  });

  // Sentry DESKTOP-4C on 0.73.1: the report said `hook_seen=no` as of the window, so a hook that
  // spoke minutes later read as one that never did.
  it('says a hook was seen when its first line came after the window and before the id', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    registryRowOf(manager, sessionId).hookTrust = 'confirmed';
    await passTheWindow();

    const { statusFileReader } = manager as unknown as {
      statusFileReader: { callbacks: { onEventsParsed(sessionId: string, rawLines: string[], events: unknown[]): void } };
    };
    const toolEvent = { ts: Date.now(), type: EventType.ToolStart, tool: 'shell' };
    statusFileReader.callbacks.onEventsParsed(sessionId, [JSON.stringify(toolEvent)], [toolEvent]);
    await vi.advanceTimersByTimeAsync(10_000);
    reportAgentSessionId(manager, sessionId, 'agent-session-late-hook');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    const [report] = reportsNamed('AgentSessionIdCapturedLateError');
    expect(report.tags).toMatchObject({ hook_trust: 'confirmed', hook_seen: 'yes' });
    expect(report.tags).not.toHaveProperty('hook_finding');
  });

  it("forwards the row's stored CLI target to the adapter's store check", async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    const wslTarget: StoredCliTarget = { kind: 'wsl', distro: 'TestDistro', homeLinux: '/home/dev' };
    registryRowOf(manager, sessionId).cliTarget = wslTarget;

    await passTheWindow();

    expect(storeEvidence).toHaveBeenCalledTimes(1);
    expect(storeEvidence).toHaveBeenCalledWith({
      cwd: tmpDir,
      cliTarget: wslTarget,
      spawnedAt: new Date(registryRowOf(manager, sessionId).startedAt),
      claimedSessionIds: new Set(),
    });
  });

  // Sentry DESKTOP-36 on 0.63.0: an untouched Command Terminal read `present` from the rollout of
  // a Codex started 13 s later in the same folder, which exited before the terminal was removed.
  it('names the id a removed sibling captured to the store check, at the window and at the settle', async () => {
    const manager = makeManager();
    const untouchedId = await spawnAgentSession(manager, 'none');
    await vi.advanceTimersByTimeAsync(13_000);

    const siblingParser = makeAgentParser();
    (siblingParser.runtime!.sessionId as { fromHook?: (hookContext: string) => string | null }).fromHook = (hookContext) =>
      (JSON.parse(hookContext) as { session_id?: string }).session_id ?? null;
    const sibling = await manager.spawn({
      taskId: 'task-2', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: siblingParser, agentName: 'codex',
    });
    const { statusFileReader } = manager as unknown as {
      statusFileReader: { callbacks: { onEventsParsed(sessionId: string, rawLines: string[], events: unknown[]): void } };
    };
    const hookLine = JSON.stringify({ ts: Date.now(), type: 'session_start', hookContext: JSON.stringify({ session_id: 'sibling-rollout-0001' }) });
    statusFileReader.callbacks.onEventsParsed(sibling.id, [hookLine], []);
    await vi.advanceTimersByTimeAsync(10);
    expect(registryRowOf(manager, sibling.id).agentSessionId).toBe('sibling-rollout-0001');
    manager.remove(sibling.id);

    await vi.advanceTimersByTimeAsync(WINDOW_MS - 13_000);
    manager.remove(untouchedId);
    await vi.advanceTimersByTimeAsync(10);

    expect(storeEvidence).toHaveBeenCalledTimes(2);
    for (const [options] of storeEvidence.mock.calls) {
      expect((options as { claimedSessionIds?: ReadonlySet<string> }).claimedSessionIds).toEqual(new Set(['sibling-rollout-0001']));
    }
  });

  it('never names a session\'s own id among the ids other sessions claimed', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    reportAgentSessionId(manager, sessionId, 'own-rollout-0001');
    const otherId = (await manager.spawn({
      taskId: 'task-2', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: makeAgentParser(), agentName: 'codex',
    })).id;
    const { claimedSessionIdsBesides } = manager as unknown as { claimedSessionIdsBesides(session: ManagedSession): ReadonlySet<string> };

    expect(claimedSessionIdsBesides.call(manager, registryRowOf(manager, sessionId))).toEqual(new Set());
    expect(claimedSessionIdsBesides.call(manager, registryRowOf(manager, otherId))).toEqual(new Set(['own-rollout-0001']));
  });

  // `SessionManager` hands its id manager a callback that resolves a session id to its row. A scan
  // calls it from a timer long after the spawn, so the row may be gone by then.
  it('wires the id manager\'s claimed-ids callback to the registry: other sessions\' ids, never its own, nothing for an unknown session', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    reportAgentSessionId(manager, sessionId, 'own-rollout-0002');
    const otherId = (await manager.spawn({
      taskId: 'task-2', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: makeAgentParser(), agentName: 'codex',
    })).id;
    reportAgentSessionId(manager, otherId, 'other-rollout-0002');
    const { sessionIdManager } = manager as unknown as { sessionIdManager: { callbacks: SessionIdManagerCallbacks } };
    const claimedSessionIdsBesides = sessionIdManager.callbacks.claimedSessionIdsBesides;
    if (!claimedSessionIdsBesides) throw new Error('SessionManager passes no claimed-ids callback');

    expect(claimedSessionIdsBesides(sessionId)).toEqual(new Set(['other-rollout-0002']));
    expect(claimedSessionIdsBesides(otherId)).toEqual(new Set(['own-rollout-0002']));
    expect(claimedSessionIdsBesides('no-such-session')).toEqual(new Set());
  });

  // The folder scan takes a file only once no prompted sibling could own it, so a prompt this
  // answer misses hands one terminal another's conversation (GitHub #1291).
  describe('whether a session may have been prompted, as the id manager asks it', () => {
    function askedOf(manager: SessionManager): (sessionId: string) => boolean {
      const { sessionIdManager } = manager as unknown as { sessionIdManager: { callbacks: SessionIdManagerCallbacks } };
      const mayHaveBeenPrompted = sessionIdManager.callbacks.mayHaveBeenPrompted;
      if (!mayHaveBeenPrompted) throw new Error('SessionManager passes no prompted callback');
      return mayHaveBeenPrompted;
    }

    it('answers false for a session started with no prompt that nothing has gone into', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      expect(askedOf(manager)(sessionId)).toBe(false);
    });

    it.each([
      { what: 'a person typed', act: (manager: SessionManager, sessionId: string) => manager.markUserInput(sessionId) },
      { what: 'Kangentic typed a command', act: (manager: SessionManager, sessionId: string) => manager.markSystemSubmit(sessionId) },
      { what: 'a hook reported a prompt', act: (manager: SessionManager, sessionId: string) => ingestAgentEvent(manager, sessionId, EventType.Prompt) },
    ])('answers true once $what', async ({ act }) => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      act(manager, sessionId);
      expect(askedOf(manager)(sessionId)).toBe(true);
    });

    it.each(['command_line', 'typed', undefined] as const)('answers true for an opening prompt of %s', async (openingPrompt) => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, openingPrompt);
      expect(askedOf(manager)(sessionId)).toBe(true);
    });

    it('answers true for a session whose row is gone', () => {
      expect(askedOf(makeManager())('no-such-session')).toBe(true);
    });
  });

  describe('the ids other sessions claimed', () => {
    type ClaimInternals = {
      claimedSessionIdsBesides(session: ManagedSession): ReadonlySet<string>;
      rememberClaimedAgentSessionId(agentSessionId: string, sessionId: string): void;
      claimedAgentSessionIds: Map<string, string>;
    };

    async function spawnOther(manager: SessionManager, cwd = tmpDir): Promise<string> {
      return (await manager.spawn({
        taskId: 'task-2', projectId: 'project-1', command: 'agent', cwd, agentParser: makeAgentParser(), agentName: 'codex',
      })).id;
    }

    it('reads the claimed set at each store check, so a sibling that captures after the window is named at the settle', async () => {
      const manager = makeManager();
      const siblingFolder = fs.mkdtempSync(path.join(tmpDir, 'sibling-'));
      const untouchedId = await spawnAgentSession(manager, 'none');
      const siblingId = await spawnOther(manager, siblingFolder);

      await passTheWindow();
      reportAgentSessionId(manager, siblingId, 'late-sibling-rollout-0001');
      await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);
      manager.remove(untouchedId);
      await vi.advanceTimersByTimeAsync(10);

      // The sibling runs in its own folder, so these are the untouched session's checks only.
      const untouchedChecks = storeEvidence.mock.calls
        .map(([options]) => options as { cwd: string; claimedSessionIds?: ReadonlySet<string> })
        .filter((options) => options.cwd === tmpDir);
      expect(untouchedChecks).toHaveLength(2);
      expect(untouchedChecks[0].claimedSessionIds).toEqual(new Set());
      expect(untouchedChecks[1].claimedSessionIds).toEqual(new Set(['late-sibling-rollout-0001']));
    });

    it('names the id a live other row holds, though no capture callback ran for it', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager);
      const otherId = await spawnOther(manager);
      registryRowOf(manager, otherId).agentSessionId = 'resume-spawn-time-id-0001';
      const internals = manager as unknown as ClaimInternals;

      expect(internals.claimedSessionIdsBesides.call(manager, registryRowOf(manager, sessionId))).toEqual(new Set(['resume-spawn-time-id-0001']));
      expect(internals.claimedSessionIdsBesides.call(manager, registryRowOf(manager, otherId))).toEqual(new Set());
    });

    it('leaves a session its own captured id even when another live row holds the same id', async () => {
      const manager = makeManager();
      const capturerId = await spawnAgentSession(manager);
      reportAgentSessionId(manager, capturerId, 'shared-rollout-0001');
      const otherId = await spawnOther(manager);
      registryRowOf(manager, otherId).agentSessionId = 'shared-rollout-0001';
      const internals = manager as unknown as ClaimInternals;

      expect(internals.claimedSessionIdsBesides.call(manager, registryRowOf(manager, capturerId)).has('shared-rollout-0001')).toBe(false);
      // The other row holds the id on its own row, which is also its own: it is left out there too.
      expect(internals.claimedSessionIdsBesides.call(manager, registryRowOf(manager, otherId)).has('shared-rollout-0001')).toBe(false);
      // A third session, holding neither, is told the id is claimed.
      const bystanderId = await spawnOther(manager);
      expect(internals.claimedSessionIdsBesides.call(manager, registryRowOf(manager, bystanderId)).has('shared-rollout-0001')).toBe(true);
    });

    it('keeps at most 512 captured ids and evicts the oldest first', () => {
      const manager = makeManager();
      const internals = manager as unknown as ClaimInternals;
      for (let index = 0; index <= 512; index += 1) {
        internals.rememberClaimedAgentSessionId(`claimed-id-${index}`, 'session-a');
      }

      expect(internals.claimedAgentSessionIds.size).toBe(512);
      expect(internals.claimedAgentSessionIds.has('claimed-id-0')).toBe(false);
      expect(internals.claimedAgentSessionIds.has('claimed-id-1')).toBe(true);
      expect(internals.claimedAgentSessionIds.has('claimed-id-512')).toBe(true);
    });

    it('moves a re-captured id to the newest end, so it outlives the next-oldest', () => {
      const manager = makeManager();
      const internals = manager as unknown as ClaimInternals;
      internals.rememberClaimedAgentSessionId('claimed-first', 'session-a');
      for (let index = 1; index < 512; index += 1) {
        internals.rememberClaimedAgentSessionId(`claimed-id-${index}`, 'session-a');
      }
      expect(internals.claimedAgentSessionIds.size).toBe(512);

      internals.rememberClaimedAgentSessionId('claimed-first', 'session-b');
      internals.rememberClaimedAgentSessionId('claimed-extra', 'session-a');

      expect(internals.claimedAgentSessionIds.size).toBe(512);
      expect(internals.claimedAgentSessionIds.has('claimed-first')).toBe(true);
      expect(internals.claimedAgentSessionIds.get('claimed-first')).toBe('session-b');
      expect(internals.claimedAgentSessionIds.has('claimed-id-1')).toBe(false);
      expect(internals.claimedAgentSessionIds.has('claimed-id-2')).toBe(true);
    });
  });

  it('reports the store as unknown when the adapter has no check', async () => {
    const manager = makeManager();
    const parser = makeAgentParser();
    delete (parser.runtime!.sessionId as { storeEvidence?: unknown }).storeEvidence;
    const session = await manager.spawn({
      taskId: 'task-1', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: parser, agentName: 'codex',
    });

    await passTheWindow();
    reportAgentSessionId(manager, session.id, 'agent-session-0004');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags.id_store).toBe('unknown');
  });

  it("reports a removed session as never captured, with the row's own status", async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    storeEvidence.mockResolvedValue('absent');
    await passTheWindow();

    manager.remove(sessionId);
    await vi.advanceTimersByTimeAsync(10);

    const reports = reportsNamed('AgentSessionIdNotCapturedError');
    expect(reports).toHaveLength(1);
    // remove() settles before it deletes the row, so the row's status is still there to read.
    expect(reports[0].tags).toMatchObject({
      source: 'agent_session_id',
      agent: 'codex',
      settled_by: 'removed',
      session_status: 'running',
      id_store: 'absent',
    });
    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(0);
  });

  it('reports a session still without an id at the ceiling as never captured', async () => {
    const manager = makeManager();
    await spawnAgentSession(manager);

    await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);

    expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({
      settled_by: 'ceiling',
      session_status: 'running',
    });
  });
});

// Sentry DESKTOP-4C: a terminal started with no prompt took its first one
// minutes in, gave its id right behind it, and was reported late against its
// spawn. An agent may have no conversation, and so no id, until someone types.
describe('a session started with no opening prompt', () => {
  it('reports nothing when its id arrives with its first prompt, minutes after the spawn', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    await passTheWindow();
    await vi.advanceTimersByTimeAsync(150_000);

    // The order of one batch of hook records: its ids, then its events.
    reportAgentSessionId(manager, sessionId, 'agent-session-0006');
    ingestAgentEvent(manager, sessionId, EventType.Prompt);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(reportHandledError).not.toHaveBeenCalled();
  });

  // Sentry DESKTOP-36 on 0.65.0: an untouched Command Terminal Codex read `present` at the settle,
  // from a rollout another Codex wrote in the folder. The adapter's flag reaches the report through
  // SessionManager, and the row's own `hasUserInput` decides.
  describe('a Command Terminal whose store reads present at the settle', () => {
    async function spawnCommandTerminal(manager: SessionManager, conversationStartsAtFirstPrompt: boolean): Promise<string> {
      const agentParser = makeAgentParser();
      const runtime = agentParser.runtime as { sessionId: Record<string, unknown> };
      if (conversationStartsAtFirstPrompt) runtime.sessionId.conversationStartsAtFirstPrompt = true;
      const session = await manager.spawn({
        taskId: 'task-1',
        projectId: 'project-1',
        command: 'agent',
        cwd: tmpDir,
        agentParser,
        agentName: 'codex',
        openingPrompt: 'none',
        transient: true,
        startPath: 'command_terminal',
      });
      return session.id;
    }

    beforeEach(() => {
      storeEvidence.mockResolvedValueOnce('absent').mockResolvedValue('present');
    });

    it('reports nothing for one nobody typed into, for an agent that declares it makes its conversation at the first prompt', async () => {
      const manager = makeManager();
      const sessionId = await spawnCommandTerminal(manager, true);
      await passTheWindow();
      manager.remove(sessionId);
      await vi.advanceTimersByTimeAsync(10);
      expect(storeEvidence).toHaveBeenCalledTimes(2);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports one somebody typed into, with user_input yes', async () => {
      const manager = makeManager();
      const sessionId = await spawnCommandTerminal(manager, true);
      manager.markUserInput(sessionId);
      await passTheWindow();
      manager.remove(sessionId);
      await vi.advanceTimersByTimeAsync(10);
      expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({ user_input: 'yes', id_store: 'present' });
    });

    it('reports it for an agent that does not declare the flag', async () => {
      const manager = makeManager();
      const sessionId = await spawnCommandTerminal(manager, false);
      await passTheWindow();
      manager.remove(sessionId);
      await vi.advanceTimersByTimeAsync(10);
      expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({ user_input: 'no', id_store: 'present' });
    });
  });

  // Sentry DESKTOP-36 on 0.65.0, its second event: a board task Codex that startup recovery started
  // with no prompt, still running at the ceiling, `present` at the settle. The row's own
  // `hasSystemSubmit`, set by `markSystemSubmit` (which `TerminalSubmit.submitKeystrokes` calls for a
  // column's command), decides beside `hasUserInput`.
  describe('markSystemSubmit', () => {
    it('does nothing for a session the registry does not hold', () => {
      const manager = makeManager();
      expect(() => manager.markSystemSubmit('no-such-session')).not.toThrow();
      manager.dispose();
    });
  });

  describe('a board task startup recovery started, whose store reads present at the settle', () => {
    async function spawnRecoveredTask(manager: SessionManager): Promise<string> {
      const agentParser = makeAgentParser();
      const runtime = agentParser.runtime as { sessionId: Record<string, unknown> };
      runtime.sessionId.conversationStartsAtFirstPrompt = true;
      const session = await manager.spawn({
        taskId: 'task-1',
        projectId: 'project-1',
        command: 'agent',
        cwd: tmpDir,
        agentParser,
        agentName: 'codex',
        openingPrompt: 'none',
        startPath: 'startup_recovery',
      });
      return session.id;
    }

    beforeEach(() => {
      storeEvidence.mockResolvedValueOnce('absent').mockResolvedValue('present');
    });

    it('reports nothing for one nothing was submitted to', async () => {
      const manager = makeManager();
      await spawnRecoveredTask(manager);
      await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);
      expect(storeEvidence).toHaveBeenCalledTimes(2);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports one its column typed a command into, with system_submit yes', async () => {
      const manager = makeManager();
      const sessionId = await spawnRecoveredTask(manager);
      manager.markSystemSubmit(sessionId);
      await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);
      expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({
        start_path: 'startup_recovery', settled_by: 'ceiling', system_submit: 'yes', user_input: 'no', id_store: 'present',
      });
    });
  });

  // Sentry DESKTOP-4Z: the PTY tracker's stand-in for shell output marked a cmd error line as an agent that ran.
  it('names the stand-in prompt as the sign the agent ran', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    ingestAgentEvent(manager, sessionId, EventType.Prompt, PromptReason.PtyActivity);
    ingestAgentEvent(manager, sessionId, EventType.Prompt);
    expect(registryRowOf(manager, sessionId).agentRanBy).toBe('synthetic_event');
  });

  // Sentry DESKTOP-36 on 0.69.0: the stand-in is no sign of the agent's own, which the
  // never-captured report reads to tell a shell that never ran the line from a missed id.
  it('records an event of the agent\'s own only for one Kangentic did not make', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    ingestAgentEvent(manager, sessionId, EventType.Prompt, PromptReason.PtyActivity);
    expect(registryRowOf(manager, sessionId).agentHookObservedAt).toEqual(expect.any(Number));
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toBeUndefined();
    ingestAgentEvent(manager, sessionId, EventType.Prompt);
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toEqual(expect.any(Number));
  });

  it('records any non-synthetic event of the agent\'s own, not only a Prompt', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toBeUndefined();
    ingestAgentEvent(manager, sessionId, EventType.ToolStart);
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toEqual(expect.any(Number));
  });

  it('does not record a SessionEnd as an event of the agent\'s own', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    ingestAgentEvent(manager, sessionId, EventType.SessionEnd);
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toBeUndefined();
    expect(registryRowOf(manager, sessionId).agentHookObservedAt).toBeUndefined();
  });

  it('keeps the first event of its own as the stamp', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    ingestAgentEvent(manager, sessionId, EventType.ToolStart);
    const firstStamp = registryRowOf(manager, sessionId).agentOwnEventAt;
    expect(firstStamp).toEqual(expect.any(Number));
    vi.setSystemTime(Date.now() + 5_000);
    ingestAgentEvent(manager, sessionId, EventType.ToolStart);
    expect(registryRowOf(manager, sessionId).agentOwnEventAt).toBe(firstStamp);
  });

  describe('the first sign that the agent ran', () => {
    function enterAltScreen(manager: SessionManager, sessionId: string): void {
      const handler = manager as unknown as { handleHostEvent(event: { type: 'altScreen'; sessionId: string; inAltScreen: boolean }): void };
      handler.handleHostEvent({ type: 'altScreen', sessionId, inAltScreen: true });
    }

    it('is hook for a hook Prompt event with no detail', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      ingestAgentEvent(manager, sessionId, EventType.Prompt);
      expect(registryRowOf(manager, sessionId).agentRanBy).toBe('hook');
    });

    it('is alt_screen when the alt screen is the first sign', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      enterAltScreen(manager, sessionId);
      expect(registryRowOf(manager, sessionId).agentRanBy).toBe('alt_screen');
    });

    it('is session_id when an agent session id capture is the first sign', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      reportAgentSessionId(manager, sessionId, 'agent-session-0100');
      expect(registryRowOf(manager, sessionId).agentRanBy).toBe('session_id');
    });

    it('keeps the first sign when a different one comes later', async () => {
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager, 'none');
      enterAltScreen(manager, sessionId);
      ingestAgentEvent(manager, sessionId, EventType.Prompt);
      reportAgentSessionId(manager, sessionId, 'agent-session-0101');
      expect(registryRowOf(manager, sessionId).agentRanBy).toBe('alt_screen');
    });
  });

  it('reports the capture late when the only prompt before it was PTY output standing in for one', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'none');
    // What the PTY tracker pushes for a first frame: no one typed anything.
    ingestAgentEvent(manager, sessionId, EventType.Prompt, PromptReason.PtyActivity);
    await passTheWindow();
    await vi.advanceTimersByTimeAsync(150_000);

    reportAgentSessionId(manager, sessionId, 'agent-session-0007');
    await vi.advanceTimersByTimeAsync(5_000);

    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(1);
    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({
      opening_prompt: 'none',
      prompt_seen: 'no',
      after_prompt_s: 'none',
      captured_after_s: '60-300',
    });
  });
});

// Sentry DESKTOP-36: a Codex that ran and exited about four seconds later, with
// no hook and no session written, read the same as a live conversation whose id
// was missed. The row now keeps when its agent ran and when its PTY exited, and
// such a run goes to the launch report: it had no conversation to capture.
describe('a session that never gave an id', () => {
  it('sends an agent that exited seconds after it ran as one launch report, with how long it ran', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'command_line');
    await vi.advanceTimersByTimeAsync(27_000);
    ingestAgentEvent(manager, sessionId, EventType.ToolStart);
    await vi.advanceTimersByTimeAsync(4_000);
    exitPty();
    await vi.advanceTimersByTimeAsync(100);
    expect(registryRowOf(manager, sessionId).status).toBe('exited');

    await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS);

    const reports = reportsNamed('AgentLaunchAgentExitedError');
    expect(reports).toHaveLength(1);
    expect(reports[0].tags).toMatchObject({
      source: 'agent_launch',
      stage: 'agent_exited',
      cause: 'no_conversation',
      opening_prompt: 'command_line',
      prompt_seen: 'no',
      settled_by: 'ceiling',
      session_status: 'exited',
      agent_ran_for_s: '1-5',
      id_store: 'absent',
    });
    expect(reportsNamed('AgentSessionIdNotCapturedError')).toHaveLength(0);
    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(0);
  });

  // A signed-out Codex opens on its sign-in screen: a frame and no conversation.
  // The adapter is asked at the window, with the command the session ran.
  it('asks the adapter whether its CLI holds a login, and reports nothing for one that is signed out', async () => {
    const manager = makeManager();
    loginEvidence.mockResolvedValue('signed_out');
    const sessionId = await spawnAgentSession(manager, 'command_line');
    registryRowOf(manager, sessionId).agentCliPath = path.join(tmpDir, 'codex');

    await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);

    expect(loginEvidence).toHaveBeenCalledTimes(1);
    expect(loginEvidence).toHaveBeenCalledWith({ cliPath: path.join(tmpDir, 'codex'), cliTarget: null, accountHome: null });
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('still reports a signed-out CLI that took a prompt, and says what the CLI answered', async () => {
    const manager = makeManager();
    loginEvidence.mockResolvedValue('signed_out');
    const sessionId = await spawnAgentSession(manager, 'command_line');
    ingestAgentEvent(manager, sessionId, EventType.Prompt);

    await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);

    expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({ login: 'signed_out', prompt_seen: 'yes' });
  });

  it('names no CLI for a session on a host, whose login this computer cannot ask about', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    const row = registryRowOf(manager, sessionId);
    row.agentCliPath = '/usr/local/bin/codex';
    row.hostId = 'host-1';

    await passTheWindow();

    expect(loginEvidence).toHaveBeenCalledWith({ cliPath: null, cliTarget: null, accountHome: null });
  });

  // A PowerShell or Git Bash launch keeps the .ps1 or sh sibling as agentCliPath, and the
  // login check spawns with no shell, where neither starts. The check gets the .cmd back.
  describe('the login check of a session launched through a shim sibling', () => {
    async function actAsWindows(): Promise<void> {
      const actual = await vi.importActual<typeof import('../../src/main/agent/shared/shim-launch')>('../../src/main/agent/shared/shim-launch');
      vi.mocked(headlessCliPath).mockImplementation((launchPath, dependencies) =>
        actual.headlessCliPath(launchPath, { platform: 'win32', ...dependencies }));
    }

    afterEach(async () => {
      const actual = await vi.importActual<typeof import('../../src/main/agent/shared/shim-launch')>('../../src/main/agent/shared/shim-launch');
      vi.mocked(headlessCliPath).mockImplementation(actual.headlessCliPath);
    });

    it('hands the check the .cmd beside a .ps1 launch path', async () => {
      await actAsWindows();
      const ps1Path = path.join(tmpDir, 'codex.ps1');
      const cmdPath = path.join(tmpDir, 'codex.cmd');
      fs.writeFileSync(cmdPath, '@echo off\r\n');
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager);
      registryRowOf(manager, sessionId).agentCliPath = ps1Path;

      await passTheWindow();

      expect(loginEvidence).toHaveBeenCalledTimes(1);
      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: cmdPath, cliTarget: null, accountHome: null });
    });

    it('passes a WSL session\'s CLI path through unchanged, with no swap back', async () => {
      await actAsWindows();
      const ps1Path = path.join(tmpDir, 'codex.ps1');
      fs.writeFileSync(path.join(tmpDir, 'codex.cmd'), '@echo off\r\n');
      const wslTarget: StoredCliTarget = { kind: 'wsl', distro: 'TestDistro', homeLinux: '/home/dev' };
      const manager = makeManager();
      const sessionId = await spawnAgentSession(manager);
      const row = registryRowOf(manager, sessionId);
      row.agentCliPath = ps1Path;
      row.cliTarget = wslTarget;

      await passTheWindow();

      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: ps1Path, cliTarget: wslTarget, accountHome: null });
    });
  });

  // The login a session read is in its account's home, so the check is asked about that home.
  describe('the login check of a session on an account', () => {
    async function loginCheckFor(resolver: ((accountId: string) => string | null | undefined) | null): Promise<void> {
      const manager = makeManager();
      if (resolver) manager.setAccountHomeResolver(resolver);
      const sessionId = await spawnAgentSession(manager);
      const row = registryRowOf(manager, sessionId);
      row.agentCliPath = path.join(tmpDir, 'codex');
      row.homeAccountId = 'account-2';
      await passTheWindow();
    }

    it('asks about the folder the account keeps its login in', async () => {
      const accountFolder = path.join(tmpDir, 'account-2-home');
      const resolver = vi.fn((accountId: string) => (accountId === 'account-2' ? accountFolder : undefined));
      await loginCheckFor(resolver);

      expect(resolver).toHaveBeenCalledWith('account-2');
      expect(loginEvidence).toHaveBeenCalledTimes(1);
      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: path.join(tmpDir, 'codex'), cliTarget: null, accountHome: accountFolder });
    });

    it('asks about the agent\'s own home for an account that lives there', async () => {
      await loginCheckFor(() => null);

      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: path.join(tmpDir, 'codex'), cliTarget: null, accountHome: null });
    });

    it('names no CLI for an account nobody knows, so the adapter answers unknown', async () => {
      await loginCheckFor(() => undefined);

      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: null, cliTarget: null, accountHome: null });
    });

    it('names no CLI for an account when no resolver was set', async () => {
      await loginCheckFor(null);

      expect(loginEvidence).toHaveBeenCalledWith({ cliPath: null, cliTarget: null, accountHome: null });
    });
  });

  it('reads running for a session whose agent is still up at the ceiling', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    await vi.advanceTimersByTimeAsync(2_000);
    ingestAgentEvent(manager, sessionId, EventType.ToolStart);

    await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 10);

    expect(reportsNamed('AgentSessionIdNotCapturedError')[0]?.tags).toMatchObject({ settled_by: 'ceiling', agent_ran_for_s: 'running' });
  });
});

// Sentry DESKTOP-4J: agy's id came minutes late, and the report could say neither
// whether an agy hook had fired (`hook_seen` counted the PTY tracker's first-frame
// Prompt) nor which path the id finally came through.
describe('what a late report says about the hooks and the path', () => {
  type ReaderCallbacks = { onEventsParsed(sessionId: string, rawLines: string[], events: unknown[]): void };

  /** A batch read from the session's events file, as the status-file reader hands it on. */
  function deliverHookLines(manager: SessionManager, sessionId: string, rawLines: string[]): void {
    const { statusFileReader } = manager as unknown as { statusFileReader: { callbacks: ReaderCallbacks } };
    statusFileReader.callbacks.onEventsParsed(sessionId, rawLines, []);
  }

  it('reads hook_seen no when only the PTY stand-in prompt reached the session by the window', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'command_line');
    ingestAgentEvent(manager, sessionId, EventType.Prompt, PromptReason.PtyActivity);
    // A status line's events carry no hook lines either.
    deliverHookLines(manager, sessionId, []);
    await passTheWindow();

    reportAgentSessionId(manager, sessionId, 'agent-session-0008');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    expect(registryRowOf(manager, sessionId).agentHookObservedAt).toEqual(expect.any(Number));
    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({ hook_seen: 'no', captured_by: 'output' });
  });

  it('reads hook_seen yes for a line the agent\'s hooks wrote, and names the hook path that gave the id', async () => {
    const manager = makeManager();
    const parser = makeAgentParser();
    (parser.runtime!.sessionId as { fromHook?: (hookContext: string) => string | null }).fromHook = (hookContext) =>
      (JSON.parse(hookContext) as { conversationId?: string }).conversationId ?? null;
    const session = await manager.spawn({
      taskId: 'task-1', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: parser, agentName: 'antigravity',
    });
    deliverHookLines(manager, session.id, [JSON.stringify({ ts: Date.now(), type: 'prompt' })]);
    await passTheWindow();

    const hookLine = JSON.stringify({ ts: Date.now(), type: 'prompt', hookContext: JSON.stringify({ conversationId: 'agent-session-0009' }) });
    deliverHookLines(manager, session.id, [hookLine]);
    await vi.advanceTimersByTimeAsync(10);

    expect(registryRowOf(manager, session.id).agentSessionId).toBe('agent-session-0009');
    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({ hook_seen: 'yes', captured_by: 'hook' });
  });

  it('keeps the time of the first hook batch when later batches arrive', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'command_line');
    const firstBatchAt = Date.now();
    deliverHookLines(manager, sessionId, [JSON.stringify({ ts: firstBatchAt, type: 'prompt' })]);
    expect(registryRowOf(manager, sessionId).agentHookLineAt).toBe(firstBatchAt);

    await vi.advanceTimersByTimeAsync(5_000);
    deliverHookLines(manager, sessionId, [JSON.stringify({ ts: Date.now(), type: 'prompt' })]);

    expect(Date.now()).toBeGreaterThan(firstBatchAt);
    expect(registryRowOf(manager, sessionId).agentHookLineAt).toBe(firstBatchAt);
  });

  it('tells telemetry about a batch that carries hook lines, and not about an empty one', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager, 'command_line');
    const { telemetry } = manager as unknown as { telemetry: SessionTelemetry };
    const notifyHookLines = vi.spyOn(telemetry, 'notifyHookLines');

    deliverHookLines(manager, sessionId, []);
    expect(notifyHookLines).not.toHaveBeenCalled();

    deliverHookLines(manager, sessionId, [JSON.stringify({ ts: Date.now(), type: 'prompt' })]);
    expect(notifyHookLines).toHaveBeenCalledTimes(1);
    expect(notifyHookLines).toHaveBeenCalledWith(sessionId);
  });

  it('names the scrollback scan for an id first found at the suspend', async () => {
    const manager = makeManager();
    const parser = makeAgentParser();
    const session = await manager.spawn({
      taskId: 'task-1', projectId: 'project-1', command: 'agent', cwd: tmpDir, agentParser: parser, agentName: 'antigravity',
    });
    await passTheWindow();

    const { sessionIdManager } = manager as unknown as { sessionIdManager: SessionIdManager };
    sessionIdManager.scanScrollback(session.id, { ...parser, runtime: { ...parser.runtime!, sessionId: { fromOutput: () => 'agent-session-0010' } } } as AgentParser, 'shutdown summary');
    await vi.advanceTimersByTimeAsync(10);

    expect(reportsNamed('AgentSessionIdCapturedLateError')[0].tags).toMatchObject({ hook_seen: 'no', captured_by: 'scrollback' });
  });
});

// GitHub #392: a task that quoted an older session's id was linked to that session. The matcher and
// the host's scan are quoted-session-ids.test.ts's; these run what SessionManager adds around them.
describe('an id quoted in text Kangentic sent', () => {
  const QUOTED_ID = '019d60ac-b67c-7a22-bcbb-af55c8295c38';
  const OWN_ID = '4231e6aa-5409-4749-9272-270e9aab079b';
  const line = (id: string) => `session id: ${id}\r\n`;

  /** An agent that names its id in its output, read by the same matcher in the host and at the suspend. */
  function namingParser(): AgentParser {
    const parser = makeAgentParser();
    (parser.runtime!.sessionId as { fromOutput: (text: string) => string | null }).fromOutput = (text) =>
      /session id:\s+([0-9a-f-]{36})/.exec(text)?.[1] ?? null;
    return parser;
  }

  /** `hostScans: false` is a host program whose scan found nothing, so only the suspend scan is left. */
  function managerFor(parser: AgentParser, hostScans: boolean) {
    const transport = new InProcessPtyHostTransport({ resolveAgent: () => (hostScans ? parser : undefined), transcriptSinkFor: () => null });
    return { manager: new SessionManager({ ptyHostTransport: transport }), transport };
  }

  function spawnWith(manager: SessionManager, parser: AgentParser, command: string, agentSessionId?: string) {
    return manager.spawn({
      taskId: 'task-1',
      projectId: 'project-1',
      command,
      cwd: tmpDir,
      agentParser: parser,
      agentName: 'codex',
      ...(agentSessionId ? { agentSessionId } : {}),
    });
  }

  function feed(data: string, spawnIndex = 0): void {
    const mockPty = vi.mocked(pty.spawn).mock.results[spawnIndex].value as unknown as ReturnType<typeof createMockPty>;
    const onData = (mockPty.onData.mock.calls as unknown[][])[0][0] as (data: string) => void;
    onData(data);
  }

  async function suspend(manager: SessionManager, sessionId: string): Promise<void> {
    const suspended = manager.suspend(sessionId);
    await vi.advanceTimersByTimeAsync(10_000);
    await suspended;
  }

  it('is not recorded from the echoed command, and the agent\'s own id is', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, true);
    const session = await spawnWith(manager, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`);

    feed(`$ agent 'it said ${line(QUOTED_ID)}'`);
    expect(registryRowOf(manager, session.id).agentSessionId).toBeUndefined();

    feed(line(OWN_ID));
    expect(registryRowOf(manager, session.id).agentSessionId).toBe(OWN_ID);
  });

  it('is not recorded from a message sent before the agent named its id, whole or in pieces', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, true);
    const session = await spawnWith(manager, parser, 'agent');

    manager.write(session.id, line(QUOTED_ID));
    feed(line(QUOTED_ID));
    expect(registryRowOf(manager, session.id).agentSessionId).toBeUndefined();

    const secondQuoted = QUOTED_ID.replace('019d', '029d');
    manager.noteSentText(session.id, line(secondQuoted));
    manager.writeRaw(session.id, line(secondQuoted).slice(0, 20));
    manager.writeRaw(session.id, line(secondQuoted).slice(20));
    feed(line(secondQuoted));
    expect(registryRowOf(manager, session.id).agentSessionId).toBeUndefined();

    feed(line(OWN_ID));
    expect(registryRowOf(manager, session.id).agentSessionId).toBe(OWN_ID);
  });

  it('is still recorded when a person typed it, since `/resume <id>` goes to that conversation', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, true);
    const session = await spawnWith(manager, parser, 'agent');

    manager.write(session.id, `/resume ${QUOTED_ID}`, 'user');
    feed(line(QUOTED_ID));

    expect(registryRowOf(manager, session.id).agentSessionId).toBe(QUOTED_ID);
  });

  it('is dropped when an older host program reports it', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, false);
    const session = await spawnWith(manager, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`);
    const report = (capturedId: string) => (manager as unknown as { handleHostEvent(event: unknown): void })
      .handleHostEvent({ type: 'agentSessionId', sessionId: session.id, capturedId });

    report(QUOTED_ID);
    expect(registryRowOf(manager, session.id).agentSessionId).toBeUndefined();

    report(OWN_ID);
    expect(registryRowOf(manager, session.id).agentSessionId).toBe(OWN_ID);
  });

  it('is not recorded by the scan at the suspend, which still finds the agent\'s own', async () => {
    const parser = namingParser();
    const quotedOnly = managerFor(parser, false).manager;
    const first = await spawnWith(quotedOnly, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`);
    feed(line(QUOTED_ID));
    await suspend(quotedOnly, first.id);
    expect(registryRowOf(quotedOnly, first.id).agentSessionId).toBeUndefined();

    const both = managerFor(parser, false).manager;
    const second = await spawnWith(both, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`);
    feed(`${line(QUOTED_ID)}${line(OWN_ID)}`, 1);
    await suspend(both, second.id);
    expect(registryRowOf(both, second.id).agentSessionId).toBe(OWN_ID);
  });

  it('is not the exit summary of the task\'s previous session, whose output the respawn carried over', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, false);
    const previous = await spawnWith(manager, parser, 'agent');
    feed(line(QUOTED_ID));
    await suspend(manager, previous.id);

    const next = await spawnWith(manager, parser, 'agent');
    feed('no id printed\r\n', 1);
    await suspend(manager, next.id);

    expect(registryRowOf(manager, next.id).agentSessionId).toBeUndefined();
  });

  it('stays on main\'s own list beside the command\'s, when a message typed later quotes another', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, false);
    const session = await spawnWith(manager, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`);
    const secondQuoted = QUOTED_ID.replace('019d', '029d');

    manager.write(session.id, line(secondQuoted));
    feed(`${line(QUOTED_ID)}${line(secondQuoted)}`);
    await suspend(manager, session.id);

    expect(registryRowOf(manager, session.id).agentSessionId).toBeUndefined();
  });

  it('does not replace the id a launch already has, when the suspend scans the echoed command', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, false);
    const session = await spawnWith(manager, parser, `agent 'it said ${line(QUOTED_ID).trim()}'`, OWN_ID);

    feed(`$ agent 'it said ${line(QUOTED_ID)}'`);
    await suspend(manager, session.id);

    expect(registryRowOf(manager, session.id).agentSessionId).toBe(OWN_ID);
  });

  it('leaves a resume\'s own id off the list, though its command holds that id', async () => {
    const parser = namingParser();
    const { manager } = managerFor(parser, false);
    const command = `agent resume ${OWN_ID} 'it said ${line(QUOTED_ID).trim()}'`;
    const session = await spawnWith(manager, parser, command, OWN_ID);

    feed(`${line(QUOTED_ID)}${line(OWN_ID)}`);
    await suspend(manager, session.id);

    expect(registryRowOf(manager, session.id).agentSessionId).toBe(OWN_ID);
    expect(registryRowOf(manager, session.id).quotedSessionIds).toEqual([QUOTED_ID]);
  });
});

describe('an id a host reports that is no plain name', () => {
  // The remote spawn needs the whole link stack, so the row is marked as a host's after a local spawn: the
  // guard in onAgentSessionId reads only `session.hostId`.
  it('is no late capture: the session stays a miss and is reported never captured', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    registryRowOf(manager, sessionId).hostId = 'host-1';
    await passTheWindow();

    reportAgentSessionId(manager, sessionId, '../escape');
    await vi.advanceTimersByTimeAsync(10);

    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(0);
    expect(registryRowOf(manager, sessionId).agentSessionId).toBeUndefined();

    manager.remove(sessionId);
    await vi.advanceTimersByTimeAsync(10);
    expect(reportsNamed('AgentSessionIdNotCapturedError')).toHaveLength(1);
  });

  it('is still a late capture when the host reports a plain name', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);
    registryRowOf(manager, sessionId).hostId = 'host-1';
    await passTheWindow();

    reportAgentSessionId(manager, sessionId, 'agent-session-0005');
    await vi.advanceTimersByTimeAsync(OUTPUT_SETTLE_MS + 10);

    expect(reportsNamed('AgentSessionIdCapturedLateError')).toHaveLength(1);
  });
});

// Sentry DESKTOP-4J: an agy session whose hooks were silent got its id only from the shutdown summary.
// Its status line's `conversation_id` is taken as a first capture, and only while the row holds no id.
// SessionTelemetry asks the host which id the row holds (`agentSessionIdOf`) and takes none without
// the answer, so these run the real SessionManager's answer through the real Antigravity parser.
describe('a status line id taken only as the first capture', () => {
  function statusNaming(conversationId: string): SessionUsage {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      model: { id: 'gemini-3.5-flash', display_name: 'Gemini 3.5 Flash' },
      conversation_id: conversationId,
    }));
    if (!usage) throw new Error('the parser read no usage');
    return usage;
  }

  function deliverStatus(manager: SessionManager, sessionId: string, usage: SessionUsage): void {
    const { telemetry } = manager as unknown as { telemetry: SessionTelemetry };
    telemetry.processStatusUpdate(sessionId, usage);
  }

  it('gives a fresh session the id its status line names', async () => {
    const manager = makeManager();
    const sessionId = await spawnAgentSession(manager);

    deliverStatus(manager, sessionId, statusNaming('11111111-1111-4111-8111-111111111111'));

    expect(registryRowOf(manager, sessionId).agentSessionId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('keeps the id a resumed session was spawned with', async () => {
    const manager = makeManager();
    const session = await manager.spawn({
      taskId: 'task-1',
      projectId: 'project-1',
      command: 'agent',
      cwd: tmpDir,
      agentParser: makeAgentParser(),
      agentName: 'codex',
      agentSessionId: '22222222-2222-4222-8222-222222222222',
    });

    deliverStatus(manager, session.id, statusNaming('33333333-3333-4333-8333-333333333333'));

    expect(registryRowOf(manager, session.id).agentSessionId).toBe('22222222-2222-4222-8222-222222222222');
  });
});
