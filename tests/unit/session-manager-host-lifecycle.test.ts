/**
 * SessionManager's side of the pty host: what it does when the host dies and
 * comes back, and which host events it refuses to apply.
 *
 * Separate from session-manager.test.ts for the same reason the other
 * session-manager-*.test.ts files are: it needs its own transport. This one is
 * the in-process host core plus the two seams a utility-process host offers
 * and the default in-process transport does not, a lifecycle listener (the
 * host dying, the host coming back) and a way to inject a host event.
 *
 * Pinned here:
 *  - The 'pty-host-lost' payload lists only the sessions the host took down. A
 *    row main was already ending (status 'suspended', or `intentionalExit`) is
 *    left out so recovery does not resume it against that intent; a running row
 *    and an id whose row is already gone are kept. A lost row stays in the
 *    registry, exited, which is what recovery reads its task from.
 *  - A restart replays the focus and tap sets and announces itself; a first
 *    start does neither.
 *  - A `firstOutput` or `altScreen` host event for a session no longer in the
 *    registry is dropped. Applying it would re-create the first-output latch and
 *    the alt-screen mirror that `remove()` just cleared, for a session that is gone.
 *  - A suspend asks the host for the raw scrollback (its last-resort agent
 *    session id scan) only while the id is unknown, and then waits at most 2 s.
 *  - A 'trace' host event is recorded into main's ring as the pty host's own
 *    entry (`'pty-host'`), with the timestamp the host stamped.
 *
 * Tier: Unit. Node-pty is mocked, the host core runs in this process.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

// `recordTerminalTrace` is gated on `__KANGENTIC_DEV__`, which vitest.config.mts
// pins to `false`, so the real implementation is a no-op here and a relayed
// trace leaves nothing to read. Wrap it (not replace it) so the arguments the
// relay passes are observable while every other test's behavior stays
// byte-identical.
vi.mock('../../src/main/pty/terminal-trace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/pty/terminal-trace')>();
  return { ...actual, recordTerminalTrace: vi.fn(actual.recordTerminalTrace) };
});

import * as pty from 'node-pty';
import { SessionManager, SHARED_RENDERER_ID } from '../../src/main/pty/session-manager';
import { recordTerminalTrace } from '../../src/main/pty/terminal-trace';
import { createFakeRendererPort } from './helpers/fake-renderer-port';
import type { ManagedSession } from '../../src/main/pty/session-registry';
import type { Session } from '../../src/shared/types';
import {
  InProcessPtyHostTransport,
  type PtyHostLifecycleListener,
} from '../../src/main/pty/host/pty-host-client';
import type {
  PtyHostCommand,
  PtyHostEvent,
  PtyHostMethod,
  PtyHostRequestMap,
} from '../../src/main/pty/host/protocol';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/shared/pty/pty-host';

/**
 * The in-process host core, with a hand on the host's lifecycle and event
 * stream. `hostDown()` and `hostUp()` call the listener `PtyHostClient`
 * installs, exactly as `UtilityPtyHostTransport` does when the process exits
 * and when its replacement says ready.
 */
class ControllableHostTransport extends InProcessPtyHostTransport {
  readonly posted: PtyHostCommand[] = [];
  /** Every request main made, with the per-request options the in-process
   *  transport itself ignores (a utility-process transport honors `timeoutMs`). */
  readonly requested: Array<{ method: PtyHostMethod; params: unknown; options: { timeoutMs?: number } | undefined }> = [];
  private lifecycle: PtyHostLifecycleListener | null = null;
  private deliver: ((event: PtyHostEvent) => void) | null = null;

  constructor() {
    super({ resolveAgent: () => undefined, transcriptSinkFor: () => null });
  }

  setLifecycleListener(listener: PtyHostLifecycleListener): void {
    this.lifecycle = listener;
  }

  override setEventListener(listener: (event: PtyHostEvent) => void): void {
    this.deliver = listener;
    super.setEventListener(listener);
  }

  override post(command: PtyHostCommand): void {
    this.posted.push(command);
    super.post(command);
  }

  override request<M extends PtyHostMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<PtyHostRequestMap[M]['result']> {
    this.requested.push({ method, params, options });
    return super.request(method, params);
  }

  hostDown(): void {
    this.lifecycle?.onHostDown();
  }

  hostUp(restarted: boolean): void {
    this.lifecycle?.onHostUp(restarted);
  }

  /** A host event as the utility process would send it. */
  emitHostEvent(event: PtyHostEvent): void {
    this.deliver?.(event);
  }
}

let tmpDir: string;

/** A node-pty stand-in that never exits on its own: a host loss ends it. */
function createMockPty(pid: number) {
  return {
    pid,
    cols: 120,
    rows: 30,
    onData: vi.fn(() => ({ dispose: () => undefined })),
    onExit: vi.fn(() => ({ dispose: () => undefined })),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
}

function registryRow(manager: SessionManager, sessionId: string): ManagedSession | undefined {
  return (manager as unknown as { registry: { get(id: string): ManagedSession | undefined } }).registry.get(sessionId);
}

/** Main's synchronous mirror of each session's alternate-screen state. */
function altScreenMirror(manager: SessionManager): Map<string, boolean> {
  return (manager as unknown as { inAltScreen: Map<string, boolean> }).inAltScreen;
}

async function spawnSession(manager: SessionManager, taskId: string, pid: number) {
  vi.mocked(pty.spawn).mockReturnValue(createMockPty(pid) as unknown as pty.IPty);
  return manager.spawn({ taskId, command: '', cwd: tmpDir });
}

function makeManager() {
  const transport = new ControllableHostTransport();
  const manager = new SessionManager({ ptyHostTransport: transport });
  return { manager, transport };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-host-lifecycle-'));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("SessionManager: 'pty-host-lost' lists only what the host took down", () => {
  // Red-green: emit `sessionIds` unfiltered and the suspended and
  // intentionally-ended ids appear; drop the `!session ||` arm and the removed
  // id disappears; flip the status test and the running id disappears.
  it('keeps a running row and an id with no row, and leaves out a suspended or intentionally ended one', async () => {
    const { manager, transport } = makeManager();
    const running = await spawnSession(manager, 'task-running', 101);
    const suspending = await spawnSession(manager, 'task-suspending', 102);
    const killing = await spawnSession(manager, 'task-killing', 103);
    const removed = await spawnSession(manager, 'task-removed', 104);

    // main was already ending two of them when the host died: a suspend inside
    // its exit window, a kill inside its grace.
    const suspendingRow = registryRow(manager, suspending.id);
    const killingRow = registryRow(manager, killing.id);
    if (!suspendingRow || !killingRow) throw new Error('expected both rows to exist');
    suspendingRow.status = 'suspended';
    killingRow.intentionalExit = true;
    // And one was removed outright: its row is gone, the host still holds the PTY.
    manager.remove(removed.id);
    expect(registryRow(manager, removed.id)).toBeUndefined();

    const exitListener = vi.fn();
    const lostListener = vi.fn();
    manager.on('exit', exitListener);
    manager.on('pty-host-lost', lostListener);

    transport.hostDown();

    // Control: the host held all four, and each was reported exited through
    // its own exit listener, so what the list omits it omitted on purpose.
    expect(exitListener.mock.calls.map((call) => call[0]).sort()).toEqual(
      [running.id, suspending.id, killing.id, removed.id].sort(),
    );
    expect(exitListener.mock.calls.every((call) => call[1] === PTY_HOST_LOST_EXIT_CODE)).toBe(true);

    expect(lostListener).toHaveBeenCalledTimes(1);
    // Spawn order, which is the order the client holds its handles in.
    expect(lostListener.mock.calls[0][0]).toEqual([running.id, removed.id]);
  });

  // Recovery maps the lost ids back to tasks through listSessions(), and the
  // scoped auto-spawn restarts a task whose only row is exited. Both hold only
  // while a lost row stays in the registry, exited, with its task id. Red-green:
  // evict the row on a host-lost exit, or stamp it any status but 'exited', and
  // this fails.
  it('leaves a lost row in the registry, exited, with its task id, until the restart recovers it', async () => {
    const { manager, transport } = makeManager();
    const lost = await spawnSession(manager, 'task-lost', 105);

    transport.hostDown();

    const listed = manager.listSessions().find((session) => session.id === lost.id);
    expect(listed?.status).toBe('exited');
    expect(listed?.taskId).toBe('task-lost');
  });

  // A Command Terminal's row goes as its exit is reported, so the 'pty-host-lost'
  // handler can no longer find it, and the restore captures it from the removal.
  // Red-green: move the removal after onHostLost, or read the exit code after
  // the removal, and this fails.
  it("removes a lost Command Terminal first, with the crash's exit code on the snapshot", async () => {
    const { manager, transport } = makeManager();
    vi.mocked(pty.spawn).mockReturnValue(createMockPty(106) as unknown as pty.IPty);
    const terminal = await manager.spawn({ taskId: 'terminal-tag', command: '', cwd: tmpDir, transient: true, commandTerminalSlot: 'slot-2' });
    const order: string[] = [];
    const removals: Array<Session | undefined> = [];
    manager.on('session-removed', (_sessionId: string, session?: Session) => {
      order.push('removed');
      removals.push(session);
    });
    manager.on('pty-host-lost', () => order.push('lost'));
    manager.on('pty-host-restarted', () => order.push('restarted'));

    transport.hostDown();
    transport.hostUp(true);

    expect(order).toEqual(['removed', 'lost', 'restarted']);
    expect(removals[0]).toMatchObject({ id: terminal.id, exitCode: PTY_HOST_LOST_EXIT_CODE, commandTerminalSlot: 'slot-2', taskId: 'terminal-tag' });
    expect(registryRow(manager, terminal.id)).toBeUndefined();
  });

  it('announces an empty list when the host held nothing', async () => {
    const { manager, transport } = makeManager();
    const lostListener = vi.fn();
    manager.on('pty-host-lost', lostListener);

    transport.hostDown();

    expect(lostListener).toHaveBeenCalledTimes(1);
    expect(lostListener.mock.calls[0][0]).toEqual([]);
  });
});

describe("SessionManager: 'pty-host-restarted'", () => {
  it('replays the focus and tap sets to the replacement host and announces the restart', async () => {
    const { manager, transport } = makeManager();
    const session = await spawnSession(manager, 'task-focused', 201);
    manager.setFocusedSessions([session.id]);
    manager.subscribeDataTap(session.id);
    const restartedListener = vi.fn();
    manager.on('pty-host-restarted', restartedListener);
    transport.posted.length = 0;

    transport.hostUp(true);

    // The new host knows nothing, so it gets what gates its output.
    expect(transport.posted).toContainEqual({ type: 'setRendererFocus', rendererId: SHARED_RENDERER_ID, sessionIds: [session.id] });
    expect(transport.posted).toContainEqual({ type: 'setTapped', sessionIds: [session.id] });
    expect(restartedListener).toHaveBeenCalledTimes(1);
  });

  it('issues every renderer that held a port a new one before replaying each renderer\'s own focus set', async () => {
    const { manager, transport } = makeManager();
    const first = await spawnSession(manager, 'task-first-window', 203);
    const second = await spawnSession(manager, 'task-second-window', 204);
    const issued: number[] = [];
    // The IPC layer's broker: a new channel, whose host end comes back here.
    manager.on('renderer-ports-lost', (rendererIds: number[]) => {
      for (const rendererId of rendererIds) {
        issued.push(rendererId);
        expect(transport.posted.some((command) => command.type === 'setRendererFocus')).toBe(false);
        manager.attachRendererPort(rendererId, createFakeRendererPort().port);
      }
    });
    manager.attachRendererPort(1, createFakeRendererPort().port);
    manager.attachRendererPort(2, createFakeRendererPort().port);
    manager.attachRendererPort(3, createFakeRendererPort().port);
    manager.detachRendererPort(3);
    manager.setFocusedSessions([first.id], 1);
    manager.setFocusedSessions([second.id], 2);
    transport.posted.length = 0;

    transport.hostUp(true);

    // A renderer that went away gets none.
    expect(issued).toEqual([1, 2]);
    // Per renderer, not the union: the host routes each session's output to
    // the ports that show it.
    const focusReplays = transport.posted.filter((command) => command.type === 'setRendererFocus');
    expect(focusReplays).toEqual([
      { type: 'setRendererFocus', rendererId: 1, sessionIds: [first.id] },
      { type: 'setRendererFocus', rendererId: 2, sessionIds: [second.id] },
    ]);
  });

  it('does nothing for the host coming up the first time', async () => {
    const { manager, transport } = makeManager();
    const session = await spawnSession(manager, 'task-first-start', 202);
    manager.setFocusedSessions([session.id]);
    const restartedListener = vi.fn();
    manager.on('pty-host-restarted', restartedListener);
    transport.posted.length = 0;

    transport.hostUp(false);

    expect(transport.posted).toEqual([]);
    expect(restartedListener).not.toHaveBeenCalled();
  });
});

describe('SessionManager: host events for a session no longer in the registry', () => {
  // A young session's kill waits out its exit grace, so after `remove()` its
  // PTY can still paint an exit screen and the host still reports it.
  //
  // Red-green: drop the `registry.has` guard on `firstOutput` and the removed id
  // is marked emitted and 'first-output' fires for it; drop it on `altScreen` and
  // the mirror regains an entry for it.

  it('drops a firstOutput event, and still applies one for a session main holds', async () => {
    const { manager, transport } = makeManager();
    const live = await spawnSession(manager, 'task-live', 301);
    const removed = await spawnSession(manager, 'task-gone', 302);
    manager.remove(removed.id);
    const firstOutputListener = vi.fn();
    manager.on('first-output', firstOutputListener);

    transport.emitHostEvent({ type: 'firstOutput', sessionId: removed.id, inAltScreen: false });
    expect(firstOutputListener).not.toHaveBeenCalled();

    // Control: the same event for a held session is applied, so the silence
    // above is the guard and not an event that never arrives.
    transport.emitHostEvent({ type: 'firstOutput', sessionId: live.id, inAltScreen: false });
    expect(firstOutputListener).toHaveBeenCalledTimes(1);
    expect(firstOutputListener).toHaveBeenCalledWith(live.id);
  });

  it('drops an altScreen event, and still mirrors one for a session main holds', async () => {
    const { manager, transport } = makeManager();
    const live = await spawnSession(manager, 'task-live', 311);
    const removed = await spawnSession(manager, 'task-gone', 312);
    manager.remove(removed.id);

    transport.emitHostEvent({ type: 'altScreen', sessionId: removed.id, inAltScreen: true });
    expect(altScreenMirror(manager).has(removed.id)).toBe(false);

    // Control: the same event for a held session lands in the mirror and
    // stamps the first alt-screen entry.
    transport.emitHostEvent({ type: 'altScreen', sessionId: live.id, inAltScreen: true });
    expect(altScreenMirror(manager).get(live.id)).toBe(true);
    expect(registryRow(manager, live.id)?.altScreenEnteredAt).toBeTypeOf('number');
  });

  // The launch report reads these off the row. They are no sign of work, so nothing else may move.
  it('keeps what the agent\'s status records said on the session\'s row, and starts a respawned id with none', async () => {
    const { manager, transport } = makeManager();
    const live = await spawnSession(manager, 'task-live', 341);
    expect(registryRow(manager, live.id)?.programStatus).toBeUndefined();

    transport.emitHostEvent({ type: 'programStatus', sessionId: live.id, facts: { working: 'no', lastScreen: 'idle' } });
    expect(registryRow(manager, live.id)?.programStatus).toEqual({ working: 'no', lastScreen: 'idle' });
    expect(registryRow(manager, live.id)?.agentRanAt).toBeUndefined();

    vi.mocked(pty.spawn).mockReturnValue(createMockPty(342) as unknown as pty.IPty);
    await manager.spawn({ id: live.id, taskId: 'task-second', command: '', cwd: tmpDir });
    expect(registryRow(manager, live.id)?.programStatus).toBeUndefined();
  });

  it('mirrors bracketed paste for a session main holds, unknown until the host reports it, and forgets it on removal', async () => {
    const { manager, transport } = makeManager();
    const live = await spawnSession(manager, 'task-live', 321);
    expect(manager.bracketedPasteMode(live.id)).toBeNull();

    transport.emitHostEvent({ type: 'pasteMode', sessionId: live.id, bracketed: true });
    expect(manager.bracketedPasteMode(live.id)).toBe(true);
    transport.emitHostEvent({ type: 'pasteMode', sessionId: live.id, bracketed: false });
    expect(manager.bracketedPasteMode(live.id)).toBe(false);

    manager.remove(live.id);
    expect(manager.bracketedPasteMode(live.id)).toBeNull();
    transport.emitHostEvent({ type: 'pasteMode', sessionId: live.id, bracketed: true });
    expect(manager.bracketedPasteMode(live.id)).toBeNull();
  });

  // Red-green: drop `bracketedPasteModes.delete(sessionId)` from `setBufferCols`
  // and the respawned id keeps the previous PTY's `true`, so a send would
  // paste raw into a fresh PTY that has not turned the mode on.
  it('forgets the bracketed paste mode when a spawn reuses the id, so the new PTY starts unknown', async () => {
    const { manager, transport } = makeManager();
    const live = await spawnSession(manager, 'task-first', 331);
    transport.emitHostEvent({ type: 'pasteMode', sessionId: live.id, bracketed: true });
    expect(manager.bracketedPasteMode(live.id)).toBe(true);

    // A queue promotion keeps its placeholder's id, so a spawn that names the
    // id is the public way to put a new PTY under an id the mirror knows.
    vi.mocked(pty.spawn).mockReturnValue(createMockPty(332) as unknown as pty.IPty);
    const respawned = await manager.spawn({ id: live.id, taskId: 'task-second', command: '', cwd: tmpDir });

    expect(respawned.id).toBe(live.id);
    expect(manager.bracketedPasteMode(live.id)).toBeNull();
  });
});

describe('SessionManager: suspend and the last-resort scrollback scan', () => {
  // `SUSPEND_SCROLLBACK_SCAN_TIMEOUT_MS` in session-manager.ts, which is not
  // exported. Pinned here as the contract: a suspend never waits on the host's
  // scrollback longer than this, whatever the transport's default budget is.
  const SCAN_TIMEOUT_MS = 2_000;

  // Red-green: drop the `hasAgentSessionId` guard and the known-id case makes a
  // `getRawScrollback` request; drop the timeout argument and the unknown-id
  // case's request carries no options (it waits the transport's whole default
  // budget), so `toEqual({ timeoutMs: 2000 })` fails on `undefined`.

  /** Suspend a session whose mock PTY never exits, to the end of the suspend. */
  async function suspendToCompletion(manager: SessionManager, sessionId: string): Promise<void> {
    const suspending = manager.suspend(sessionId);
    // The exit sequence gets 1500 ms to end the agent, then the force-kill gets
    // 1500 ms to propagate. The mock PTY never exits, so both run out.
    await vi.advanceTimersByTimeAsync(3_100);
    await suspending;
  }

  function rawScrollbackRequests(transport: ControllableHostTransport) {
    return transport.requested.filter((request) => request.method === 'getRawScrollback');
  }

  it('asks the host for the raw scrollback, waiting at most 2 s, while the agent session id is unknown', async () => {
    const { manager, transport } = makeManager();
    const session = await spawnSession(manager, 'task-unknown-id', 401);
    expect(registryRow(manager, session.id)?.agentSessionId).toBeFalsy();
    transport.requested.length = 0;

    await suspendToCompletion(manager, session.id);

    const requests = rawScrollbackRequests(transport);
    expect(requests).toHaveLength(1);
    // Not the ring a respawn carried over, whose agent's exit summary names its own id.
    expect(requests[0].params).toEqual({ sessionId: session.id, ownOutputOnly: true });
    expect(requests[0].options).toEqual({ timeoutMs: SCAN_TIMEOUT_MS });
    expect(registryRow(manager, session.id)?.status).toBe('suspended');
  });

  it('does not ask the host for the raw scrollback once the agent session id is known', async () => {
    const { manager, transport } = makeManager();
    const session = await spawnSession(manager, 'task-known-id', 402);
    // The id arrives the way a real capture does: the host reports it.
    transport.emitHostEvent({ type: 'agentSessionId', sessionId: session.id, capturedId: 'agent-session-402' });
    // Control: the capture landed, so the silence below is the guard and not an
    // id the manager never received.
    expect(registryRow(manager, session.id)?.agentSessionId).toBe('agent-session-402');
    transport.requested.length = 0;

    await suspendToCompletion(manager, session.id);

    // Any request at all, not one carrying the 2 s option: the call before the
    // fix passed no options, so a filter on the option would stay empty, and
    // green, against that code.
    expect(rawScrollbackRequests(transport)).toEqual([]);
    expect(registryRow(manager, session.id)?.status).toBe('suspended');
    expect(registryRow(manager, session.id)?.agentSessionId).toBe('agent-session-402');
  });

  // Red-green: change the 'output' argument at the host-event case and the third
  // argument no longer reads 'output', so the late report would name the wrong path.
  it("hands an id the host captured from the output to telemetry as an 'output' capture", async () => {
    const { manager, transport } = makeManager();
    const session = await spawnSession(manager, 'task-output-source', 403);
    const { telemetry } = manager as unknown as { telemetry: { notifyAgentSessionId(sessionId: string, capturedId: string, source: string): void } };
    const notifyAgentSessionId = vi.spyOn(telemetry, 'notifyAgentSessionId');

    transport.emitHostEvent({ type: 'agentSessionId', sessionId: session.id, capturedId: 'agent-session-403' });

    expect(notifyAgentSessionId).toHaveBeenCalledTimes(1);
    expect(notifyAgentSessionId).toHaveBeenCalledWith(session.id, 'agent-session-403', 'output');
  });
});

describe("SessionManager: a relayed host 'trace' event", () => {
  // The host has no ring of its own to read: its entries reach main's ring
  // through this relay, where `source` alone reads `main` for both sides. The
  // `process` field is what lets the devtools route tell a resize the host
  // applied from one main applied.
  //
  // Red-green: drop `, 'pty-host'` from the `case 'trace'` call in
  // session-manager.ts and the fifth argument is `undefined` (the ring would
  // then stamp the entry `main`); replace `event.ts` with `Date.now()` and the
  // relayed timestamp no longer matches.

  it("records the entry as the pty host's, with the timestamp the host stamped", () => {
    const { transport } = makeManager();
    // Distinct from `Date.now()` under any clock, so a re-stamp cannot match.
    const hostTimestamp = 1_700_000_000_123;
    vi.mocked(recordTerminalTrace).mockClear();

    transport.emitHostEvent({
      type: 'trace',
      sessionId: 'session-traced',
      event: 'resize-applied',
      detail: { cols: 132, rows: 40 },
      ts: hostTimestamp,
    });

    expect(recordTerminalTrace).toHaveBeenCalledTimes(1);
    expect(recordTerminalTrace).toHaveBeenCalledWith(
      'session-traced',
      'resize-applied',
      { cols: 132, rows: 40 },
      hostTimestamp,
      'pty-host',
    );
  });

  it('relays an entry with no detail the same way', () => {
    const { transport } = makeManager();
    const hostTimestamp = 1_700_000_000_456;
    vi.mocked(recordTerminalTrace).mockClear();

    transport.emitHostEvent({ type: 'trace', sessionId: 'session-bare', event: 'settle', ts: hostTimestamp });

    expect(recordTerminalTrace).toHaveBeenCalledTimes(1);
    expect(recordTerminalTrace).toHaveBeenCalledWith('session-bare', 'settle', undefined, hostTimestamp, 'pty-host');
  });
});
