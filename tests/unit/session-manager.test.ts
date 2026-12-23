/**
 * Comprehensive SessionManager unit tests covering scrollback, spawn failure,
 * shell arguments, environment filtering, data buffering, write/resize guards,
 * remove, killAll, query methods, and synthetic session_end.
 *
 * Follows the same mock/setup patterns as session-suspend.test.ts and
 * event-activity-derivation.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Mock node-pty before importing SessionManager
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
  adaptCommandForShell: (cmd: string) => cmd,
  buildSpawnClearPrelude: () => '',
  isUncPath: (p: string) => /^[\\/]{2}[^\\/]/.test(p),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

// Every session spawned here is young by the real predicate (startedAt is now,
// the mock never enters the alt screen), which would turn each kill() into the
// 1500 ms exit-sequence grace and break the instant-kill fixtures throughout
// this file. Pin it to the mature path; the grace itself is exercised in
// session-manager-deferred-kill.test.ts.
vi.mock('../../src/main/pty/lifecycle/deferred-kill', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/pty/lifecycle/deferred-kill')>()),
  isYoungSession: () => false,
}));

// `traceTerminal` is gated on `__KANGENTIC_DEV__`, which vitest.config.mts
// pins to `false` - the real implementation is a no-op in every test here.
// Wrap it (not replace it) so the trace payload contract is observable via
// `vi.mocked(traceTerminal).mock.calls` while every other test's behavior
// (already a no-op today) stays byte-identical.
vi.mock('../../src/main/pty/terminal-trace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/pty/terminal-trace')>();
  return { ...actual, traceTerminal: vi.fn(actual.traceTerminal) };
});

import * as pty from 'node-pty';
import { SessionManager, SHARED_RENDERER_ID } from '../../src/main/pty/session-manager';
import { InProcessPtyHostTransport } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostMethod, PtyHostRequestMap } from '../../src/main/pty/host/protocol';
import { createFakeRendererPort, receivedOutput } from './helpers/fake-renderer-port';
import { claudeSessionStartLine } from './helpers/claude-session-start';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { ClaudeSessionHistoryParser } from '../../src/main/agent/adapters/claude/session-history-parser';
import { QwenAdapter } from '../../src/main/agent/adapters/qwen-code/qwen-adapter';
import { QwenSessionHistoryParser } from '../../src/main/agent/adapters/qwen-code/session-history-parser';
import { traceTerminal } from '../../src/main/pty/terminal-trace';

const claudeAdapter = new ClaudeAdapter();
import { DEFAULT_CONFIG, EventType } from '../../src/shared/types';
import type { AgentParser, SessionEvent, StoredCliTarget } from '../../src/shared/types';

let tmpDir: string;

/** Create a mock PTY with controllable onData/onExit callbacks. */
function createMockPty() {
  let dataHandler: ((data: string) => void) | null = null;
  let exitHandler: ((e: { exitCode: number }) => void) | null = null;

  const mockPty = {
    pid: 12345,
    // node-pty's IPty exposes the live cols/rows; track them so resize() reads
    // back the current size.
    cols: 120,
    rows: 30,
    onData: vi.fn((cb: (data: string) => void) => {
      dataHandler = cb;
    }),
    onExit: vi.fn((cb: (e: { exitCode: number }) => void) => {
      exitHandler = cb;
    }),
    write: vi.fn(),
    resize: vi.fn((cols: number, rows: number) => {
      mockPty.cols = cols;
      mockPty.rows = rows;
    }),
    kill: vi.fn(() => {
      if (exitHandler) setTimeout(() => exitHandler!({ exitCode: 0 }), 0);
    }),
  };

  return {
    mockPty,
    feedData: (data: string) => dataHandler?.(data),
    triggerExit: (exitCode = 0) => exitHandler?.({ exitCode }),
  };
}

/**
 * The in-process host core, holding every `spawn` request until the test
 * releases it. A spawn is then observable inside `doSpawn`, between its start
 * and the host's answer, which the synchronous mock PTY otherwise hides.
 */
class HeldSpawnTransport extends InProcessPtyHostTransport {
  private readonly held: Array<() => void> = [];

  constructor() {
    super({ resolveAgent: () => undefined, transcriptSinkFor: () => null });
  }

  override request<M extends PtyHostMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
  ): Promise<PtyHostRequestMap[M]['result']> {
    if (method !== 'spawn') return super.request(method, params);
    return new Promise((resolve, reject) => {
      this.held.push(() => {
        super.request(method, params).then(resolve, reject);
      });
    });
  }

  get heldSpawns(): number {
    return this.held.length;
  }

  releaseSpawns(): void {
    for (const release of this.held.splice(0)) release();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir =fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-session-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Scrollback
// ---------------------------------------------------------------------------

describe('Scrollback', () => {
  let manager: SessionManager;
  let spawnedSessionId: string | null = null;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    if (spawnedSessionId) {
      await manager.suspend(spawnedSessionId);
      spawnedSessionId = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession() {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-scroll',
      command: '',
      cwd: tmpDir,
    });
    spawnedSessionId = session.id;
    return { session, ...mock };
  }

  it('truncates scrollback at 512KB limit', async () => {
    const { session, feedData } = await spawnSession();

    // Feed 600KB in one call
    const chunk = 'x'.repeat(600 * 1024);
    feedData(chunk);

    const scrollback = await manager.getScrollback(session.id);
    // getScrollback() prepends \x1b[0m (4 bytes) and findSafeStartIndex
    // may trim up to 32 bytes at the truncation boundary
    expect(scrollback.startsWith('\x1b[0m')).toBe(true);
    expect(scrollback.length).toBeLessThanOrEqual(512 * 1024 + 4);
    expect(scrollback.length).toBeGreaterThan(512 * 1024 - 32);
  });

  it('preserves scrollback under the limit', async () => {
    const { session, feedData } = await spawnSession();

    const chunk = 'y'.repeat(100 * 1024);
    feedData(chunk);

    const scrollback = await manager.getScrollback(session.id);
    // No truncation, so only the 4-byte SGR reset prefix is added
    expect(scrollback.startsWith('\x1b[0m')).toBe(true);
    expect(scrollback.length).toBe(100 * 1024 + 4);
  });

  it('accumulates scrollback across multiple onData calls', async () => {
    const { session, feedData } = await spawnSession();

    // 3 x 200KB = 600KB total -> should truncate to ~512KB
    const chunk = 'z'.repeat(200 * 1024);
    feedData(chunk);
    feedData(chunk);
    feedData(chunk);

    const scrollback = await manager.getScrollback(session.id);
    expect(scrollback.startsWith('\x1b[0m')).toBe(true);
    expect(scrollback.length).toBeLessThanOrEqual(512 * 1024 + 4);
    expect(scrollback.length).toBeGreaterThan(512 * 1024 - 32);
  });

  it('serves the parsed grid for an alt-screen session, not the byte log', async () => {
    const { session, feedData } = await spawnSession();

    // A fullscreen TUI: enter the alt screen, draw AAA, then overwrite the
    // same cells with BBB.
    feedData('\x1b[?1049h\x1b[2J\x1b[1;1HAAA');
    feedData('\x1b[1;1HBBB');

    const replay = await manager.getScrollback(session.id);
    // A byte log carries both draws; the parsed-grid frame holds only the
    // cells as they stand now, and its own alt-screen switch.
    expect(replay).toContain('BBB');
    expect(replay).not.toContain('AAA');
    expect(replay).toContain('\x1b[?1049h');
  });

  it('keeps the byte replay, history included, for a non-alt-screen session', async () => {
    const { session, feedData } = await spawnSession();

    feedData('first draw AAA\r\n');
    feedData('second draw BBB\r\n');

    const replay = await manager.getScrollback(session.id);
    expect(replay).toContain('AAA');
    expect(replay).toContain('BBB');
  });
});

// ---------------------------------------------------------------------------
// 2. Scrollback clearing on resize (width change)
// ---------------------------------------------------------------------------

describe('Scrollback clearing on resize', () => {
  let manager: SessionManager;
  let spawnedSessionId: string | null = null;
  // Note: the buffer manager's first resize after initSession is the "initial"
  // resize that establishes real terminal dimensions without clearing scrollback.
  // spawnSession() calls resize(120, 30) to simulate that initial resize, so
  // subsequent test resizes trigger the mid-session clearing behavior.

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    if (spawnedSessionId) {
      await manager.suspend(spawnedSessionId);
      spawnedSessionId = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession() {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-resize-scroll',
      command: '',
      cwd: tmpDir,
    });
    spawnedSessionId = session.id;
    // Simulate the initial resize that the renderer sends on first connect.
    // This establishes real terminal dimensions (120 cols matches PTY spawn).
    manager.resize(session.id, 120, 30);
    return { session, ...mock };
  }

  it('preserves scrollback when cols stay the same', async () => {
    const { session, feedData } = await spawnSession();

    feedData('hello world');

    // Resize with same cols as initial (120) but different rows
    const result = manager.resize(session.id, 120, 50);
    expect(result).toEqual({ colsChanged: false });

    const scrollback = await manager.getScrollback(session.id);
    expect(scrollback).toContain('hello world');
  });

  it('a resize the just-died PTY rejects never throws at the renderer, and the host records it', async () => {
    const { session, mockPty } = await spawnSession();
    // node-pty's WindowsPtyAgent.resize throws this once the child has exited
    // but before the 'exit' event (which nulls session.pty) lands, up to ~1s
    // later on Windows. Every guard before the native call still passes in
    // that window, so the throw used to escape as an unhandled IPC rejection.
    // The PTY now lives in the pty host: main reports the resize and the host
    // catches the native throw, recording it for the terminal forensics.
    mockPty.resize.mockImplementationOnce(() => {
      throw new Error('Cannot resize a pty that has already exited');
    });
    vi.mocked(traceTerminal).mockClear();

    let result: ReturnType<typeof manager.resize> | undefined;
    expect(() => {
      result = manager.resize(session.id, 200, 40);
    }).not.toThrow();

    expect(result).toEqual({ colsChanged: true });
    const failed = vi.mocked(traceTerminal).mock.calls.find((call) => call[1] === 'resize-failed');
    expect(failed?.[0]).toBe(session.id);
    expect(failed?.[2]).toMatchObject({
      cols: 200,
      rows: 40,
      message: expect.stringContaining('already exited'),
    });
  });

  it('a rows-only resize arms the repaint settle (arming widens; the report stays colsChanged)', async () => {
    const { session, feedData } = await spawnSession();

    // A fullscreen TUI frame so the settle's TUI gate holds.
    feedData('\x1b[2Jframe at 120x30');

    const result = manager.resize(session.id, 120, 50);
    // The wire/IPC report is unchanged - colsChanged only, exact shape.
    expect(result).toEqual({ colsChanged: false });

    // But the settle armed on the rows change, visible via the diagnostics row.
    const dimensions = (await manager.getTerminalDimensions()).find((row) => row.sessionId === session.id);
    expect(dimensions?.pendingRepaintAt).not.toBeNull();
    expect(dimensions?.lastRows).toBe(50);

    // The rows repaint lands with the erase marker; the settled sample has it.
    feedData('\x1b[2Jrepaint at 120x50');
    const scrollback = await manager.getScrollback(session.id);
    expect(scrollback).toContain('repaint at 120x50');
  });

  it('getTerminalDimensions surfaces geometryChangedAtRingIndex, armed only by an effective resize on top of existing ring content', async () => {
    const { session, feedData } = await spawnSession();

    // spawnSession()'s own initial resize (120x30) matches the PTY's actual
    // spawn dims, so it is a same-geometry no-op and never arms the gate -
    // the diagnostics row reports null for an unresized session.
    const beforeResize = (await manager.getTerminalDimensions()).find((row) => row.sessionId === session.id);
    expect(beforeResize?.geometryChangedAtRingIndex).toBeNull();

    feedData('hello world');
    // An EFFECTIVE resize (cols and rows both change) while the ring already
    // holds bytes arms the gate at the current ring length: everything
    // before that index was drawn for the OLD (120x30) geometry.
    manager.resize(session.id, 200, 40);

    const afterResize = (await manager.getTerminalDimensions()).find((row) => row.sessionId === session.id);
    expect(afterResize?.geometryChangedAtRingIndex).toBe('hello world'.length);
  });

  it('getScrollback skips the repaint-settle wait once the PTY is gone (killed before sampling)', async () => {
    const { session, feedData } = await spawnSession();

    // A fullscreen TUI frame so the settle's TUI-marker gate holds.
    feedData('\x1b[2Jframe at 120x30');

    // A rows-only resize arms the settle. No repaint marker ever follows, so
    // an AWAITED settle here would ride the full REPAINT_MAX_WAIT_MS (400ms)
    // deadline - confirm it actually armed before killing.
    manager.resize(session.id, 120, 50);
    const dimensionsBeforeKill = (await manager.getTerminalDimensions()).find((row) => row.sessionId === session.id);
    expect(dimensionsBeforeKill?.pendingRepaintAt).not.toBeNull();

    // kill() nulls session.pty (unlike remove(), it does NOT clear the
    // buffer manager's per-session state), so the pending-repaint stamp
    // survives in the buffer manager, but the session has no live PTY that
    // could ever deliver the repaint SIGWINCH triggers.
    manager.kill(session.id);
    spawnedSessionId = null; // already torn down; afterEach must not re-suspend it

    const startedAt = Date.now();
    const scrollback = await manager.getScrollback(session.id);
    const elapsedMs = Date.now() - startedAt;

    expect(scrollback).toContain('frame at 120x30');
    // Reverting the live-PTY guard measured 418ms here (rides the full 400ms
    // REPAINT_MAX_WAIT_MS deadline with no post-resize marker ever arriving).
    // 300ms keeps a CI-safe margin below that measured red while staying well
    // above the skipped-wait green path (native microtask time).
    expect(elapsedMs).toBeLessThan(300);
  });

  it('getSerializedFrame skips the repaint-settle wait once the PTY is gone (killed before sampling)', async () => {
    const { session, feedData } = await spawnSession();

    // A fullscreen TUI frame so the settle's TUI-marker gate holds.
    feedData('\x1b[2Jframe at 120x30');

    // A rows-only resize arms the settle. No repaint marker ever follows, so
    // an AWAITED settle here would ride the full REPAINT_MAX_WAIT_MS (400ms)
    // deadline - confirm it actually armed before killing.
    manager.resize(session.id, 120, 50);
    const dimensionsBeforeKill = (await manager.getTerminalDimensions()).find((row) => row.sessionId === session.id);
    expect(dimensionsBeforeKill?.pendingRepaintAt).not.toBeNull();

    // Same guard as getScrollback (see the sibling test above), applied to
    // getSerializedFrame's own live-PTY check.
    manager.kill(session.id);
    spawnedSessionId = null; // already torn down; afterEach must not re-suspend it

    const startedAt = Date.now();
    const serializedFrame = await manager.getSerializedFrame(session.id);
    const elapsedMs = Date.now() - startedAt;

    expect(serializedFrame).toContain('frame at 120x30');
    // Same CI-safe margin as the getScrollback sibling above.
    expect(elapsedMs).toBeLessThan(300);
  });

  it('preserves scrollback when cols change (no write-time clearing)', async () => {
    const { session, feedData } = await spawnSession();

    feedData('hello world');

    // Resize to different cols
    const result = manager.resize(session.id, 80, 24);
    expect(result).toEqual({ colsChanged: true });

    const scrollback = await manager.getScrollback(session.id);
    // Scrollback is preserved on resize (KISS read-time strip approach)
    expect(scrollback).toContain('hello world');
  });

  it('tracks lastCols correctly across multiple resizes', async () => {
    const { session, feedData } = await spawnSession();

    // Resize to 80 cols
    manager.resize(session.id, 80, 24);

    // Feed new data at 80 cols
    feedData('data at 80 cols');

    // Resize to same 80 cols (should preserve)
    manager.resize(session.id, 80, 30);
    expect(await manager.getScrollback(session.id)).toContain('data at 80 cols');

    // Resize to different cols - scrollback preserved (no write-time clearing)
    manager.resize(session.id, 100, 30);
    expect(await manager.getScrollback(session.id)).toContain('data at 80 cols');
  });

  it('clamps cols to minimum of 2', async () => {
    const { session, mockPty } = await spawnSession();

    manager.resize(session.id, 0, 24);

    // Should have been clamped to 2
    expect(mockPty.resize).toHaveBeenCalledWith(2, 24);
  });

  it('clamps rows to minimum of 1', async () => {
    const { session, mockPty } = await spawnSession();

    manager.resize(session.id, 80, 0);

    expect(mockPty.resize).toHaveBeenCalledWith(80, 1);
  });

  it('clamps negative values', async () => {
    const { session, mockPty } = await spawnSession();

    manager.resize(session.id, -10, -5);

    expect(mockPty.resize).toHaveBeenCalledWith(2, 1);
  });

  it('floors fractional values', async () => {
    const { session, mockPty } = await spawnSession();

    manager.resize(session.id, 80.7, 24.9);

    expect(mockPty.resize).toHaveBeenCalledWith(80, 24);
  });

  it('accumulates scrollback across col changes', async () => {
    const { session, feedData } = await spawnSession();

    feedData('old data');

    // Change cols - scrollback preserved
    manager.resize(session.id, 80, 24);
    expect(await manager.getScrollback(session.id)).toContain('old data');

    // New data arrives at new width
    feedData('new data');
    expect(await manager.getScrollback(session.id)).toContain('new data');
    expect(await manager.getScrollback(session.id)).toContain('old data');
  });
});

// ---------------------------------------------------------------------------
// 2b. Respawn grid (a successor starts at the grid of the row it replaces)
// ---------------------------------------------------------------------------

describe('Respawn grid', () => {
  // Every board respawn (a column move, a model switch, a resume) mints a NEW
  // session id: the transition engine passes randomUUID() as the spawn id. So
  // these spawns name no id. A same-id spawn is a queue promotion, covered in
  // 'Caller-owned session IDs' and 'Resting grid restore'.
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnFor(
    taskId: string,
    extra: {
      resuming?: boolean;
      restoredGrid?: { cols: number; rows: number };
      projectId?: string;
      transient?: boolean;
      workflowId?: string;
      designAgentFor?: string;
      designAgentLastTurnMs?: number;
    } = {},
  ) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId, command: '', cwd: tmpDir, ...extra });
    return { session, ...mock };
  }

  /** The grid the last PTY was spawned at (the mock reports 120x30 regardless). */
  function lastSpawnGrid(): [number, number] {
    const calls = vi.mocked(pty.spawn).mock.calls;
    const options = calls[calls.length - 1][2] as { cols: number; rows: number };
    return [options.cols, options.rows];
  }

  it('keeps the last turn length a resumed Design agent is spawned with', async () => {
    const { session } = await spawnFor('task-designer', {
      transient: true,
      designAgentFor: 'task-1',
      designAgentLastTurnMs: 48_000,
    });

    expect(manager.getSession(session.id)?.designAgentLastTurnMs).toBe(48_000);
  });

  /**
   * Spawning at 120x30 made whatever showed the old session reshape the new
   * one mid-boot (a resize plus two geometry re-asserts). Starting at the old
   * grid turns the mount fit into a no-op.
   */
  it('starts a respawn at the grid its predecessor last had', async () => {
    const { session } = await spawnFor('task-respawn-grid');
    manager.resize(session.id, 190, 50);
    await manager.suspend(session.id);

    const { session: successor, mockPty: successorPty } = await spawnFor('task-respawn-grid', { resuming: true });

    expect(successor.id).not.toBe(session.id);
    expect(lastSpawnGrid()).toEqual([190, 50]);
    // The surface that showed the old session fits the new one to the same box.
    manager.resize(successor.id, 190, 50);
    expect(successorPty.resize).not.toHaveBeenCalled();
  });

  it('prefers a resize that arrived while the predecessor was suspended', async () => {
    const { session } = await spawnFor('task-respawn-stash');
    manager.resize(session.id, 150, 40);
    await manager.suspend(session.id);
    // Stashed, not dropped: xterm never re-sends unchanged dims, and this is
    // newer than the grid the PTY last had.
    expect(manager.resize(session.id, 190, 40)).toEqual({ colsChanged: false });

    await spawnFor('task-respawn-stash', { resuming: true });

    expect(lastSpawnGrid()).toEqual([190, 40]);
  });

  /**
   * A sub-floor grid is the bottom panel's strip. Carried to a successor
   * nothing shows, it would start the agent in a 14-row letterbox; carried
   * while the panel still holds the old session, it saves the reshape.
   */
  it('carries a strip-shaped grid only while a surface still holds the predecessor', async () => {
    const { session: unheld } = await spawnFor('task-respawn-strip-unheld');
    manager.resize(unheld.id, 306, 14);
    await manager.suspend(unheld.id);
    await spawnFor('task-respawn-strip-unheld', { resuming: true });
    expect(lastSpawnGrid()).toEqual([120, 30]);

    const { session: held } = await spawnFor('task-respawn-strip-held');
    manager.setMountedSessions([held.id]);
    manager.resize(held.id, 306, 14);
    await manager.suspend(held.id);
    await spawnFor('task-respawn-strip-held', { resuming: true });
    expect(lastSpawnGrid()).toEqual([306, 14]);
  });

  /**
   * The strip floor is MOBILE_USABLE_MIN_ROWS (20): a 20-row grid is usable, so
   * an unheld successor still starts there, and only a shorter one is dropped.
   */
  it('treats a 20-row grid as usable, so it carries to an unheld successor and 19 rows does not', async () => {
    const { session: usable } = await spawnFor('task-respawn-floor-usable');
    manager.resize(usable.id, 306, 20);
    await manager.suspend(usable.id);
    await spawnFor('task-respawn-floor-usable', { resuming: true });
    expect(lastSpawnGrid()).toEqual([306, 20]);

    const { session: sliver } = await spawnFor('task-respawn-floor-sliver');
    manager.resize(sliver.id, 306, 19);
    await manager.suspend(sliver.id);
    await spawnFor('task-respawn-floor-sliver', { resuming: true });
    expect(lastSpawnGrid()).toEqual([120, 30]);
  });

  /**
   * A phone-held grid is given back by the size guard on release, but an exit
   * disarms the guard without restoring. Inherited, it would stick to the
   * successor with nothing left to undo it.
   */
  it('does not hand a phone-held grid to the successor', async () => {
    const { session } = await spawnFor('task-respawn-phone-hold');
    manager.resize(session.id, 190, 50);
    manager.resize(session.id, 80, 40, 'mobile');
    await manager.suspend(session.id);

    await spawnFor('task-respawn-phone-hold', { resuming: true });

    expect(lastSpawnGrid()).toEqual([190, 50]);
  });

  /**
   * suspend() marks the row `suspended` BEFORE its graceful shutdown resolves,
   * so for up to a few seconds the row is suspended with a live PTY and a
   * phone can still resize it. That resize reaches the stash branch, which
   * serves a desktop fit and must not take a phone's: the successor starts at
   * the stash (successorGridFor), and an exit disarms the size guard without
   * giving the phone's grid back.
   */
  it('does not stash a phone resize that lands while the predecessor is suspending', async () => {
    const { session } = await spawnFor('task-respawn-phone-suspending');
    manager.resize(session.id, 190, 50);

    // No await yet: suspend() has run up to its graceful shutdown, so the row
    // is already suspended but its PTY is still alive.
    const suspending = manager.suspend(session.id);
    expect(manager.getSession(session.id)?.status).toBe('suspended');
    expect(manager.isWritable(session.id)).toBe(true);
    expect(manager.resize(session.id, 80, 40, 'mobile')).toEqual({ colsChanged: false });
    await suspending;

    await spawnFor('task-respawn-phone-suspending', { resuming: true });

    expect(lastSpawnGrid()).toEqual([190, 50]);
  });

  /**
   * After a desktop restart the registry is empty, so no in-memory row speaks
   * for the session being resumed: the grid recorded on its session record does.
   */
  it('starts a resume with no in-memory predecessor at the recorded grid', async () => {
    await spawnFor('task-restored', { resuming: true, restoredGrid: { cols: 210, rows: 48 } });

    expect(lastSpawnGrid()).toEqual([210, 48]);
  });

  it('drops a recorded strip-shaped grid, and one that is not a real grid', async () => {
    // Nothing can still hold the old session, so the panel strip never carries.
    await spawnFor('task-restored-strip', { restoredGrid: { cols: 306, rows: 14 } });
    expect(lastSpawnGrid()).toEqual([120, 30]);

    await spawnFor('task-restored-garbage', { restoredGrid: { cols: Number.NaN, rows: 48 } });
    expect(lastSpawnGrid()).toEqual([120, 30]);

    // Either axis alone is enough to refuse it, and a NaN row would sail past
    // the row floor (NaN < 20 is false) into pty.spawn if only cols were checked.
    await spawnFor('task-restored-garbage-rows', { restoredGrid: { cols: 210, rows: Number.NaN } });
    expect(lastSpawnGrid()).toEqual([120, 30]);

    await spawnFor('task-restored-infinite', { restoredGrid: { cols: 210, rows: Number.POSITIVE_INFINITY } });
    expect(lastSpawnGrid()).toEqual([120, 30]);
  });

  /**
   * The grid comes off disk, and nothing downstream clamps it before pty.spawn:
   * a fractional size must be floored here, and a width below the 2-column
   * minimum SessionManager.resize also clamps to must not become a PTY.
   */
  it('floors a recorded grid to whole cells and refuses one narrower than 2 columns', async () => {
    await spawnFor('task-restored-fractional', { restoredGrid: { cols: 210.7, rows: 48.9 } });
    expect(lastSpawnGrid()).toEqual([210, 48]);

    await spawnFor('task-restored-one-column', { restoredGrid: { cols: 1, rows: 48 } });
    expect(lastSpawnGrid()).toEqual([120, 30]);

    // The floor is inclusive: 2 columns is the narrowest real grid.
    await spawnFor('task-restored-two-columns', { restoredGrid: { cols: 2, rows: 48 } });
    expect(lastSpawnGrid()).toEqual([2, 48]);

    // The row floor is inclusive too: 20 rows is the shortest usable grid (a
    // phone can fill its screen from it), one fewer is a strip.
    await spawnFor('task-restored-twenty-rows', { restoredGrid: { cols: 210, rows: 20 } });
    expect(lastSpawnGrid()).toEqual([210, 20]);

    await spawnFor('task-restored-nineteen-rows', { restoredGrid: { cols: 210, rows: 19 } });
    expect(lastSpawnGrid()).toEqual([120, 30]);
  });

  it('lets an in-memory predecessor win over the recorded grid', async () => {
    const { session } = await spawnFor('task-restored-inherit');
    manager.resize(session.id, 190, 50);
    await manager.suspend(session.id);

    await spawnFor('task-restored-inherit', { resuming: true, restoredGrid: { cols: 210, rows: 48 } });

    expect(lastSpawnGrid()).toEqual([190, 50]);
  });

  /**
   * A pty host crash leaves the lost row exited, which hands no grid on in
   * memory, so its recovery resume relies on the recorded grid too.
   */
  it('falls back to the recorded grid when the predecessor exited', async () => {
    const { session, triggerExit } = await spawnFor('task-restored-crashed');
    manager.resize(session.id, 150, 40);
    triggerExit(1);

    await spawnFor('task-restored-crashed', { resuming: true, restoredGrid: { cols: 210, rows: 48 } });

    expect(lastSpawnGrid()).toEqual([210, 48]);
  });

  /**
   * The respawn's sibling drain deletes the exited predecessor's row without a
   * kill, so the drain itself must drop the predecessor's transcript anchors
   * (session-manager-turn-anchor.test.ts covers kill, suspend and eviction).
   */
  it('forgets the transcript anchors of the exited predecessor it replaces', async () => {
    const { session, triggerExit } = await spawnFor('task-respawn-anchors');
    triggerExit(1);
    const anchorMaps = manager as unknown as {
      idleTranscriptAnchors: Map<string, unknown>;
      turnTranscriptAnchors: Map<string, unknown>;
    };
    anchorMaps.idleTranscriptAnchors.set(session.id, { anchor: null, settling: false });
    anchorMaps.turnTranscriptAnchors.set(session.id, { turnStartedAt: 1, anchor: null });

    const { session: successor } = await spawnFor('task-respawn-anchors', { resuming: true });

    expect(successor.id).not.toBe(session.id);
    expect(anchorMaps.idleTranscriptAnchors.has(session.id)).toBe(false);
    expect(anchorMaps.turnTranscriptAnchors.has(session.id)).toBe(false);
  });

  it('a killed predecessor hands nothing on', async () => {
    const { session } = await spawnFor('task-killed-resize');
    manager.resize(session.id, 170, 45);
    await manager.suspend(session.id);
    manager.resize(session.id, 190, 40); // stashed while suspended
    manager.kill(session.id); // deliberate teardown: an end, not a respawn

    // Neither the stash nor the grid the killed PTY last had carries over.
    await spawnFor('task-killed-resize');

    expect(lastSpawnGrid()).toEqual([120, 30]);
  });

  /**
   * A queue promotion keeps its id, and its row stays `queued` with no PTY
   * through the host round trip, which is after the spawn read its stash. A
   * resize that reaches the placeholder in that window (a renderer fit, a
   * phone's subscribe-time park) is stashed for a spawn that already read it.
   * Left orphaned under the live id, it would outrank the PTY's real grid in
   * successorGridFor after a suspend and start the successor at a grid the
   * PTY never had.
   */
  it('does not let a resize stashed during a promotion outrank the live grid for the successor', async () => {
    manager.setMaxConcurrent(1);
    const { session: slotHolder } = await spawnFor('task-promotion-slot');
    const queued = await manager.spawn({ taskId: 'task-promotion-resize', command: '', cwd: tmpDir });
    expect(queued.status).toBe('queued');

    // pty.spawn runs synchronously inside the host round trip, while the
    // placeholder is still the task's registry row and still `queued`.
    const duringHostSpawn: { statusSeen?: string; dimensionsAfterResize?: { cols: number; rows: number } | null } = {};
    const promotedMock = createMockPty();
    vi.mocked(pty.spawn).mockImplementationOnce(() => {
      duringHostSpawn.statusSeen = manager.getSession(queued.id)?.status;
      manager.resize(queued.id, 200, 45);
      duringHostSpawn.dimensionsAfterResize = manager.getDimensions(queued.id);
      return promotedMock.mockPty as unknown as pty.IPty;
    });
    manager.kill(slotHolder.id);
    await vi.waitFor(() => expect(manager.getSession(queued.id)?.status).toBe('running'));

    // The injection landed where it was meant to: the stash existed for the
    // placeholder, which had not yet become the live row.
    expect(duringHostSpawn.statusSeen).toBe('queued');
    expect(duringHostSpawn.dimensionsAfterResize).toEqual({ cols: 200, rows: 45 });

    // The PTY is then fitted to a grid of its own and suspended.
    manager.resize(queued.id, 190, 50);
    await manager.suspend(queued.id);

    await spawnFor('task-promotion-resize', { resuming: true });

    expect(lastSpawnGrid()).toEqual([190, 50]);
  });

  describe('with a column gate', () => {
    let columnFull: boolean;

    beforeEach(() => {
      columnFull = true;
      manager.setQueueGate({
        mustWait: () => columnFull,
        pick: () => (columnFull ? -1 : 0),
        countBlocked: (queued) => (columnFull ? queued.length : 0),
      });
    });

    it('queues a spawn its column holds back, with global slots free, and starts it on a drain', async () => {
      const queued = await manager.spawn({ taskId: 'task-gated', command: '', cwd: tmpDir });
      expect(queued.status).toBe('queued');

      columnFull = false;
      manager.drainQueue();

      await vi.waitFor(() => expect(manager.getSession(queued.id)?.status).toBe('running'));
    });

    it('counts a gated entry as claiming no slot, so the app does not read as full', async () => {
      const free = manager.getFreeAgentSlots();
      await manager.spawn({ taskId: 'task-gated', command: '', cwd: tmpDir });
      expect(manager.getFreeAgentSlots()).toBe(free);
    });

    it('refuses an early launch into a full column rather than queuing it', async () => {
      await expect(manager.spawn({ taskId: 'task-hidden', command: '', cwd: tmpDir, hiddenUntilAdopted: true })).rejects.toThrow('No agent slot is free');
    });

    it('announces a drain only when something waits', async () => {
      const announced = vi.fn();
      manager.on('queue-changed', announced);
      manager.drainQueue();
      expect(announced).not.toHaveBeenCalled();

      await manager.spawn({ taskId: 'task-gated', command: '', cwd: tmpDir });
      manager.drainQueue();
      expect(announced).toHaveBeenCalledTimes(1);
    });
  });

  describe('column holders', () => {
    it('lists a running agent, and neither a paused one nor a queued one', async () => {
      const { session: running } = await spawnFor('task-running');
      const { session: paused } = await spawnFor('task-paused');
      await manager.suspend(paused.id);
      manager.setMaxConcurrent(1);
      await manager.spawn({ taskId: 'task-queued', command: '', cwd: tmpDir });

      expect(manager.listColumnHolders().map((holder) => holder.taskId)).toEqual(['task-running']);
      expect(manager.listColumnHolders()[0].sessionId).toBe(running.id);
    });

    it('leaves out a Command Terminal and a workflow agent, which hold no column', async () => {
      await spawnFor('task-terminal', { transient: true });
      await spawnFor('task-workflow-agent', { transient: true, workflowId: 'workflow-1' });

      expect(manager.listColumnHolders()).toEqual([]);
    });

    it('keeps a restart in the line until its hold is released, then re-checks the queue', async () => {
      // A restart holds the slot its running agent has; the suspend that
      // follows would otherwise hand it to the next task in line.
      const { session } = await spawnFor('task-restarting', { projectId: 'project-a' });
      const release = manager.holdColumnSlot('project-a', 'task-restarting');
      await manager.suspend(session.id);

      expect(manager.listColumnHolders()).toEqual([{ projectId: 'project-a', taskId: 'task-restarting', sessionId: null }]);

      const drained = vi.spyOn(manager, 'drainQueue');
      release();

      expect(manager.listColumnHolders()).toEqual([]);
      expect(drained).toHaveBeenCalledTimes(1);
    });

    it('takes no hold for a task that holds no slot, and its release drains nothing', async () => {
      // A queued task's restart is not in the line's front: a hold would let
      // it past the tasks ahead of it.
      await spawnFor('task-running', { projectId: 'project-a' });
      manager.setMaxConcurrent(1);
      const queued = await manager.spawn({ taskId: 'task-queued', projectId: 'project-a', command: '', cwd: tmpDir });
      expect(queued.status).toBe('queued');
      const before = manager.listColumnHolders();

      const releaseQueued = manager.holdColumnSlot('project-a', 'task-queued');
      const releaseUnknown = manager.holdColumnSlot('project-a', 'task-never-spawned');

      expect(manager.listColumnHolders()).toEqual(before);
      expect(manager.listColumnHolders().some((holder) => holder.sessionId === null)).toBe(false);

      const drained = vi.spyOn(manager, 'drainQueue');
      releaseQueued();
      releaseUnknown();
      expect(drained).not.toHaveBeenCalled();
    });

    it('takes no hold for a task running in another project', async () => {
      await spawnFor('task-shared-id', { projectId: 'project-b' });

      manager.holdColumnSlot('project-a', 'task-shared-id');

      expect(manager.listColumnHolders().some((holder) => holder.sessionId === null)).toBe(false);
    });

    it('claims a project\'s running and queued tasks together, and no other project\'s', async () => {
      await spawnFor('task-running', { projectId: 'project-a' });
      await spawnFor('task-other-running', { projectId: 'project-b' });
      manager.setMaxConcurrent(1);
      await manager.spawn({ taskId: 'task-queued', projectId: 'project-a', command: '', cwd: tmpDir });
      await manager.spawn({ taskId: 'task-other-queued', projectId: 'project-b', command: '', cwd: tmpDir });

      expect([...manager.listColumnClaims('project-a')].sort()).toEqual(['task-queued', 'task-running']);
      expect([...manager.listColumnClaims('project-b')].sort()).toEqual(['task-other-queued', 'task-other-running']);
      expect([...manager.listColumnClaims('project-c')]).toEqual([]);
    });

    describe('while a spawn waits on the host', () => {
      // `spawnFor` finishes the spawn, so nothing there sees the gap. Two starts
      // arriving together must each see the other, or both enter a full column.
      let transport: HeldSpawnTransport;
      let held: SessionManager;
      const outcomes: Array<Promise<unknown>> = [];

      beforeEach(() => {
        transport = new HeldSpawnTransport();
        held = new SessionManager({ ptyHostTransport: transport });
        vi.mocked(pty.spawn).mockImplementation(() => createMockPty().mockPty as unknown as pty.IPty);
      });

      afterEach(async () => {
        transport.releaseSpawns();
        await Promise.allSettled(outcomes.splice(0));
        held.killAll();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      /** Start a spawn and leave it pending at the host. */
      async function spawnHeld(id: string, taskId: string, extra: { transient?: boolean; workflowId?: string } = {}): Promise<void> {
        const heldBefore = transport.heldSpawns;
        outcomes.push(held.spawn({ id, taskId, projectId: 'project-a', command: '', cwd: tmpDir, ...extra }).catch(() => undefined));
        await vi.waitFor(() => expect(transport.heldSpawns).toBe(heldBefore + 1));
      }

      it('lists a task agent whose spawn has not been answered, under the spawn\'s id', async () => {
        await spawnHeld('in-flight-1', 'task-in-flight');

        expect(held.getSession('in-flight-1')).toBeUndefined();
        expect(held.listColumnHolders()).toEqual([{ projectId: 'project-a', taskId: 'task-in-flight', sessionId: 'in-flight-1' }]);
        expect([...held.listColumnClaims('project-a')]).toEqual(['task-in-flight']);
        expect([...held.listColumnClaims('project-b')]).toEqual([]);
      });

      it('leaves out an in-flight Command Terminal and workflow agent, which hold no column', async () => {
        await spawnHeld('in-flight-terminal', 'task-terminal', { transient: true });
        await spawnHeld('in-flight-workflow', 'task-workflow-agent', { transient: true, workflowId: 'workflow-1' });
        await spawnHeld('in-flight-task', 'task-in-flight');

        expect(held.listColumnHolders().map((holder) => holder.taskId)).toEqual(['task-in-flight']);
      });

      it('drops a spawn that was cancelled while it waited', async () => {
        await spawnHeld('in-flight-cancelled', 'task-cancelled');
        await spawnHeld('in-flight-kept', 'task-kept');

        held.kill('in-flight-cancelled');

        expect(held.listColumnHolders().map((holder) => holder.taskId)).toEqual(['task-kept']);
      });

      it('lists the task once, under the same id, after the spawn is answered', async () => {
        await spawnHeld('in-flight-1', 'task-in-flight');

        transport.releaseSpawns();
        await vi.waitFor(() => expect(held.getSession('in-flight-1')?.status).toBe('running'));

        expect(held.listColumnHolders()).toEqual([{ projectId: 'project-a', taskId: 'task-in-flight', sessionId: 'in-flight-1' }]);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Remove
// ---------------------------------------------------------------------------

describe('Remove', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  async function spawnSession(taskId = 'task-remove') {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId,
      command: '',
      cwd: tmpDir,
    });
    return { session, ...mock };
  }

  it('fully removes session from all internal maps', async () => {
    const { session, feedData } = await spawnSession();

    // Populate scrollback
    feedData('hello');

    manager.remove(session.id);

    expect(manager.getSession(session.id)).toBeUndefined();
    expect(await manager.getScrollback(session.id)).toBe('');
    expect(manager.getEventsForSession(session.id)).toEqual([]);
    expect(manager.getUsageCache()[session.id]).toBeUndefined();
    expect(manager.getActivityCache()[session.id]).toBeUndefined();
  });

  it('remove on non-existent session does not throw', () => {
    expect(() => manager.remove('nonexistent-id')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 5. KillAll
// ---------------------------------------------------------------------------

describe('KillAll', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  async function spawnSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId,
      command: '',
      cwd: tmpDir,
    });
    return { session, ...mock };
  }

  it('removes all sessions from the manager', async () => {
    const { session: session1 } = await spawnSession('task-ka-1');
    const { session: session2 } = await spawnSession('task-ka-2');

    manager.killAll();

    expect(manager.getSession(session1.id)).toBeUndefined();
    expect(manager.getSession(session2.id)).toBeUndefined();
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('returns the PtyKillReport, wired through killAllSessions for the before-quit exit-callback drain', async () => {
    // Nothing else exercises this through the real SessionManager: session-shutdown-flow.test.ts
    // pins how killAllSessions builds the report against a synthetic
    // ShutdownContext, and shutdown-history-wiring.test.ts pins that
    // syncShutdownCleanup passes a mocked killAll's return value through -
    // neither calls the real SessionManager.killAll(), so a regression that
    // drops the `return` in session-manager.ts (leaving killAll() run
    // killAllSessions but resolve to undefined) would not be caught anywhere
    // else.
    const { mockPty: pty1 } = await spawnSession('task-ka-pid1');
    const { mockPty: pty2 } = await spawnSession('task-ka-pid2');

    const killReport = manager.killAll();

    expect(killReport).toEqual({ pids: [pty1.pid, pty2.pid], killedCount: 2, deferredCount: 0 });
  });

  it('kills all PTY processes', async () => {
    const { mockPty: pty1 } = await spawnSession('task-ka-k1');
    const { mockPty: pty2 } = await spawnSession('task-ka-k2');

    manager.killAll();

    expect(pty1.kill).toHaveBeenCalled();
    expect(pty2.kill).toHaveBeenCalled();
  });

  it('clears session queue', async () => {
    manager.setMaxConcurrent(1);
    await spawnSession('task-ka-q1');

    const mock2 = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock2.mockPty as unknown as pty.IPty);
    await manager.spawn({ taskId: 'task-ka-q2', command: '', cwd: tmpDir });

    expect(manager.queuedCount).toBe(1);

    manager.killAll();

    expect(manager.queuedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5b. kill() tags exits intentional (self-maintaining false-crash suppression)
// ---------------------------------------------------------------------------

describe('kill() marks deliberate teardown intentional', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession() {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-kill', command: '', cwd: tmpDir });
    return { session, ...mock };
  }

  // Every kill() is a deliberate teardown, never a crash. The force-kill exits
  // non-zero, so without the intentional tag the renderer fires a false
  // "Session crashed" notification. kill() must mark the session so onExit tags
  // the 'exit' event intentional - and it must do so unconditionally, so no
  // current or future caller (SESSION_RESET, executeCleanupWorktree, MCP
  // onTaskDeleted, ...) can forget and reintroduce the false crash.
  it('emits the exit event with intentional=true after kill()', async () => {
    const { session } = await spawnSession();
    const exitEvents: unknown[][] = [];
    manager.on('exit', (...args: unknown[]) => exitEvents.push(args));

    manager.kill(session.id);
    // The mock PTY's kill() schedules its onExit callback on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const exitCall = exitEvents.find((call) => call[0] === session.id);
    expect(exitCall).toBeDefined();
    // Positional args: (sessionId, exitCode, intentional).
    expect(exitCall![2]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. PTY Spawn Failure
// ---------------------------------------------------------------------------

describe('PTY spawn failure', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  it('returns dead session with exitCode -1 when PTY spawn throws', async () => {
    vi.mocked(pty.spawn).mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    const session = await manager.spawn({
      taskId: 'task-fail',
      command: '',
      cwd: tmpDir,
    });

    expect(session.status).toBe('exited');
    expect(session.exitCode).toBe(-1);
  });

  it('emits exit event with code -1 on spawn failure', async () => {
    vi.mocked(pty.spawn).mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    const exitEvents: Array<{ sessionId: string; exitCode: number }> = [];
    manager.on('exit', (sessionId: string, exitCode: number) => {
      exitEvents.push({ sessionId, exitCode });
    });

    await manager.spawn({
      taskId: 'task-fail-event',
      command: '',
      cwd: tmpDir,
    });

    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0].exitCode).toBe(-1);
  });

  it('failed session is accessible via getSession', async () => {
    vi.mocked(pty.spawn).mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    const session = await manager.spawn({
      taskId: 'task-fail-get',
      command: '',
      cwd: tmpDir,
    });

    const retrieved = manager.getSession(session.id);
    expect(retrieved).toBeDefined();
    expect(retrieved?.status).toBe('exited');
    expect(retrieved?.exitCode).toBe(-1);
  });

  it('analytics includes diagnostic properties on spawn failure', async () => {
    const { trackEvent } = await import('../../src/main/analytics/analytics');
    const errnoError = new Error('posix_spawnp failed.') as NodeJS.ErrnoException;
    errnoError.code = 'ENOENT';

    vi.mocked(pty.spawn).mockImplementation(() => {
      throw errnoError;
    });

    await manager.spawn({
      taskId: 'task-fail-diag',
      command: '',
      cwd: tmpDir,
    });

    expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({
      source: 'pty_spawn',
      shell: expect.any(String),
      cwdExists: expect.any(String),
      shellExists: expect.any(String),
      platform: process.platform,
      arch: process.arch,
    }));
  });

  it('falls back to home directory when CWD does not exist', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const nonExistentCwd = path.join(tmpDir, 'deleted-project');

    await manager.spawn({
      taskId: 'task-fail-cwd',
      command: '',
      cwd: nonExistentCwd,
    });

    const spawnCall = vi.mocked(pty.spawn).mock.calls[0];
    expect(spawnCall[2]?.cwd).toBe(os.homedir());

    // Clean up
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('CWD fallback tracks separate analytics event', async () => {
    const { trackEvent } = await import('../../src/main/analytics/analytics');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const nonExistentCwd = path.join(tmpDir, 'missing-dir');

    await manager.spawn({
      taskId: 'task-fail-cwd-track',
      command: '',
      cwd: nonExistentCwd,
    });

    expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({
      source: 'pty_spawn_cwd_missing',
      message: 'CWD does not exist, falling back to home directory',
      platform: process.platform,
    }));

    // Clean up
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('shows a posix_spawnp failure in the terminal as its raw error', async () => {
    vi.mocked(pty.spawn).mockImplementation(() => {
      throw new Error('posix_spawnp failed.');
    });

    const session = await manager.spawn({
      taskId: 'task-fail-posix',
      command: '',
      cwd: tmpDir,
    });

    const scrollback = await manager.getScrollback(session.id);
    expect(scrollback).toContain('Error: posix_spawnp failed.');

    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('shows any other spawn failure as its raw error too, which used to leave the terminal blank', async () => {
    vi.mocked(pty.spawn).mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    const session = await manager.spawn({
      taskId: 'task-fail-nodiag',
      command: '',
      cwd: tmpDir,
    });

    const scrollback = await manager.getScrollback(session.id);
    expect(scrollback).toContain('Error: spawn ENOENT');

    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('analytics includes errno code when available', async () => {
    const { trackEvent } = await import('../../src/main/analytics/analytics');
    const errnoError = new Error('spawn EACCES') as NodeJS.ErrnoException;
    errnoError.code = 'EACCES';
    errnoError.errno = -13;

    vi.mocked(pty.spawn).mockImplementation(() => {
      throw errnoError;
    });

    await manager.spawn({
      taskId: 'task-fail-errno',
      command: '',
      cwd: tmpDir,
    });

    expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({
      source: 'pty_spawn',
      errno: 'EACCES',
    }));
  });

  it('session record reflects fallback CWD when directory does not exist', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const nonExistentCwd = path.join(tmpDir, 'gone-project');

    const session = await manager.spawn({
      taskId: 'task-fail-cwd-record',
      command: '',
      cwd: nonExistentCwd,
    });

    expect(session.cwd).toBe(os.homedir());

    const retrieved = manager.getSession(session.id);
    expect(retrieved?.cwd).toBe(os.homedir());

    // Clean up
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

// ---------------------------------------------------------------------------
// 8. Shell Arguments
// ---------------------------------------------------------------------------

describe('Shell arguments', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    // Clean up any spawned sessions
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnWithShell(shell: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    manager.setShell(shell);
    await manager.spawn({
      taskId: `task-shell-${shell.replace(/\s+/g, '-')}`,
      command: '',
      cwd: tmpDir,
    });
    return vi.mocked(pty.spawn).mock.calls[vi.mocked(pty.spawn).mock.calls.length - 1];
  }

  it('WSL "wsl -d Ubuntu" → exe="wsl.exe", args=["-d", "Ubuntu"]', async () => {
    const call = await spawnWithShell('wsl -d Ubuntu');
    expect(call[0]).toBe('wsl.exe');
    expect(call[1]).toEqual(['-d', 'Ubuntu']);
  });

  it('cmd → args=[]', async () => {
    const call = await spawnWithShell('cmd');
    expect(call[0]).toBe('cmd');
    expect(call[1]).toEqual([]);
  });

  it('PowerShell → args=["-NoLogo"]', async () => {
    const call = await spawnWithShell('powershell');
    expect(call[0]).toBe('powershell');
    expect(call[1]).toEqual(['-NoLogo']);
  });

  it('pwsh → args=["-NoLogo"]', async () => {
    const call = await spawnWithShell('pwsh');
    expect(call[0]).toBe('pwsh');
    expect(call[1]).toEqual(['-NoLogo']);
  });

  it('fish → args=["--features=no-query-term"]', async () => {
    const call = await spawnWithShell('fish');
    expect(call[0]).toBe('fish');
    expect(call[1]).toEqual(['--features=no-query-term']);
  });

  it('nushell (nu) → args=[]', async () => {
    const call = await spawnWithShell('nu');
    expect(call[0]).toBe('nu');
    expect(call[1]).toEqual([]);
  });

  it('bash → args=["--login"]', async () => {
    const call = await spawnWithShell('/bin/bash');
    expect(call[0]).toBe('/bin/bash');
    expect(call[1]).toEqual(['--login']);
  });

  it('zsh → args=["--login"]', async () => {
    const call = await spawnWithShell('/bin/zsh');
    expect(call[0]).toBe('/bin/zsh');
    expect(call[1]).toEqual(['--login']);
  });
});

// ---------------------------------------------------------------------------
// 9. Environment Filtering
// ---------------------------------------------------------------------------

describe('Environment filtering', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    delete process.env.CLAUDECODE;
  });

  async function spawnWithEnv(inputEnv?: Record<string, string>) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    await manager.spawn({
      taskId: 'task-env',
      command: '',
      cwd: tmpDir,
      env: inputEnv,
    });
    const lastCall = vi.mocked(pty.spawn).mock.calls[vi.mocked(pty.spawn).mock.calls.length - 1];
    return lastCall[2]?.env as Record<string, string>;
  }

  it('strips CLAUDECODE from spawned PTY environment', async () => {
    process.env.CLAUDECODE = '1';

    const spawnedEnv = await spawnWithEnv();

    expect(spawnedEnv).not.toHaveProperty('CLAUDECODE');
  });

  it('merges input.env into spawned PTY environment', async () => {
    const spawnedEnv = await spawnWithEnv({ CUSTOM_VAR: 'hello' });

    expect(spawnedEnv.CUSTOM_VAR).toBe('hello');
  });

  it('input.env overrides process.env', async () => {
    process.env.MY_VAR = 'original';

    const spawnedEnv = await spawnWithEnv({ MY_VAR: 'overridden' });

    expect(spawnedEnv.MY_VAR).toBe('overridden');

    delete process.env.MY_VAR;
  });
});

// ---------------------------------------------------------------------------
// 10. Data Buffering
// ---------------------------------------------------------------------------

describe('Data buffering', () => {
  let manager: SessionManager;
  let spawnedSessionId: string | null = null;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    if (spawnedSessionId) {
      await manager.suspend(spawnedSessionId);
      spawnedSessionId = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession() {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-buffer',
      command: '',
      cwd: tmpDir,
    });
    spawnedSessionId = session.id;
    return { session, ...mock };
  }

  /** The renderer's port, as the shared renderer `setFocusedSessions` defaults to. */
  function attachRenderer() {
    const rendererPort = createFakeRendererPort();
    manager.attachRendererPort(SHARED_RENDERER_ID, rendererPort.port);
    return rendererPort;
  }

  it('batches multiple onData calls into single data emission', async () => {
    const { session, feedData } = await spawnSession();
    const rendererPort = attachRenderer();
    // The gate is default-closed: output only reaches a renderer that shows the session.
    manager.setFocusedSessions([session.id]);

    // Three rapid onData calls within the 16ms flush window
    feedData('aaa');
    feedData('bbb');
    feedData('ccc');

    // Wait for the 16ms setTimeout to flush
    await new Promise((resolve) => setTimeout(resolve, 50));

    const emissions = receivedOutput(rendererPort).filter((output) => output.sessionId === session.id);
    expect(emissions).toHaveLength(1);
    expect(emissions[0].data).toBe('aaabbbccc');
  });

  it('flush is skipped when session is removed during 16ms window', async () => {
    const { session, feedData } = await spawnSession();
    const rendererPort = attachRenderer();
    // Focus the session so a surviving flush WOULD reach the renderer -
    // otherwise this test passes vacuously under the default-closed gate.
    manager.setFocusedSessions([session.id]);

    feedData('data-before-remove');
    // Remove session before the 16ms flush fires
    manager.remove(session.id);
    spawnedSessionId = null; // already removed

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(receivedOutput(rendererPort).filter((output) => output.sessionId === session.id)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 11. Write and Resize (null guards)
// ---------------------------------------------------------------------------

describe('Write and resize', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('write to non-existent session does not throw', () => {
    expect(() => manager.write('nonexistent', 'hello')).not.toThrow();
  });

  it('resize on non-existent session returns colsChanged false', () => {
    const result = manager.resize('nonexistent', 80, 24);
    expect(result).toEqual({ colsChanged: false });
  });

  it('write no-ops after session is killed', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-write-killed',
      command: '',
      cwd: tmpDir,
    });

    manager.kill(session.id);
    mock.mockPty.write.mockClear();

    manager.write(session.id, 'should-not-arrive');

    expect(mock.mockPty.write).not.toHaveBeenCalled();
  });

  it('resize no-ops after session is killed', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-resize-killed',
      command: '',
      cwd: tmpDir,
    });

    manager.kill(session.id);
    mock.mockPty.resize.mockClear();

    manager.resize(session.id, 80, 24);

    expect(mock.mockPty.resize).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 10b. Dimension tracking (mobile fit-to-phone support)
// ---------------------------------------------------------------------------

describe('Dimension tracking', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('getDimensions reads the live PTY grid and returns null for an unknown session', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-dims', command: '', cwd: tmpDir });

    expect(manager.getDimensions(session.id)).toEqual({ cols: 120, rows: 30 });
    manager.resize(session.id, 80, 24);
    expect(manager.getDimensions(session.id)).toEqual({ cols: 80, rows: 24 });

    expect(manager.getDimensions('nonexistent')).toBeNull();
  });

  it('every grid-changing resize emits pty-resize with the clamped grid and its origin', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-dims-emit', command: '', cwd: tmpDir });

    const resizes: Array<[string, number, number, string]> = [];
    manager.on('pty-resize', (sessionId: string, cols: number, rows: number, origin: string) => resizes.push([sessionId, cols, rows, origin]));

    manager.resize(session.id, 80.7, 0);
    expect(resizes).toEqual([[session.id, 80, 1, 'desktop']]);

    // Explicit origins ride the emit unchanged, so the renderer's echo
    // listener can leave phone- and park-held grids alone (foreign-hold).
    manager.resize(session.id, 90, 20, 'mobile');
    manager.resize(session.id, 210, 48, 'park');
    expect(resizes.slice(1)).toEqual([
      [session.id, 90, 20, 'mobile'],
      [session.id, 210, 48, 'park'],
    ]);
  });

  it('the spawn announces its grid with the spawn origin', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const resizes: Array<[number, number, string]> = [];
    manager.on('pty-resize', (_sessionId: string, cols: number, rows: number, origin: string) => resizes.push([cols, rows, origin]));

    await manager.spawn({ taskId: 'task-dims-spawn-origin', command: '', cwd: tmpDir });
    expect(resizes).toEqual([[120, 30, 'spawn']]);
  });

  it('a resize to the current grid neither reshapes the PTY nor emits pty-resize', async () => {
    // A task-detail remount (a desktop project switch away and back) re-sends
    // its unchanged fit: xterm only skips re-sending dims within one
    // instance's lifetime. Broadcasting that no-op made every subscribed
    // phone re-seed a byte-identical frame over the relay (measured live
    // 2026-08-02), and the PTY paid a pointless reshape.
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-dims-noop', command: '', cwd: tmpDir });

    manager.resize(session.id, 210, 48);
    const resizes: Array<[string, number, number]> = [];
    manager.on('pty-resize', (sessionId: string, cols: number, rows: number) => resizes.push([sessionId, cols, rows]));
    mock.mockPty.resize.mockClear();

    const result = manager.resize(session.id, 210, 48);

    expect(result).toEqual({ colsChanged: false });
    expect(resizes).toEqual([]);
    expect(mock.mockPty.resize).not.toHaveBeenCalled();
    // The desktop restore target still records the re-asserted intent.
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 210, rows: 48 });
  });

  it('a mobile resize snapshots the desktop grid as the restore target; desktop resizes update it', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-dims-origin', command: '', cwd: tmpDir });

    // Nothing recorded before any resize.
    expect(manager.getLastDesktopDimensions(session.id)).toBeNull();

    // First mobile resize of a never-desktop-resized session: the pre-resize
    // grid (the spawn default) becomes the restore target.
    manager.resize(session.id, 48, 26, 'mobile');
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 120, rows: 30 });
    expect(manager.getDimensions(session.id)).toEqual({ cols: 48, rows: 26 });

    // A repeat mobile resize does NOT move the restore target.
    manager.resize(session.id, 44, 24, 'mobile');
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 120, rows: 30 });

    // A desktop resize (default origin) wins and updates the restore target.
    manager.resize(session.id, 190, 50);
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 190, rows: 50 });
  });

  it('kill clears the desktop-dims restore target with the pending resizes', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId: 'task-dims-kill', command: '', cwd: tmpDir });

    manager.resize(session.id, 190, 50);
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 190, rows: 50 });

    manager.kill(session.id);
    expect(manager.getLastDesktopDimensions(session.id)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 11b. Transcript-fallback handoff (background status.json fix)
// ---------------------------------------------------------------------------

describe('Transcript-fallback handoff', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.restoreAllMocks();
  });

  // A background (never-opened) Claude session never paints its statusline, so
  // status.json is never written and the card would stay on the spawn-time
  // model placeholder at 0%. The transcript-watch fallback (runtime.sessionHistory)
  // tails Claude's native session JSONL to derive the live model + context %.
  // Once status.json DOES flow (card opened / TUI painted), the fallback must
  // detach so status.json's full-replace cleanly wins and the two never race.
  // Regression guard for the board-card-stuck bug.
  it('attaches the transcript fallback at spawn and detaches it once status.json flows', async () => {
    // Mock locate to resolve to a temp transcript file immediately (the real
    // one would poll ~/.claude for up to 60s). Construct a fresh adapter AFTER
    // the spy so its runtime.sessionHistory.locate captures the mock.
    const historyFile = path.join(tmpDir, 'handoff-transcript.jsonl');
    fs.writeFileSync(
      historyFile,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-4-8',
          usage: {
            input_tokens: 5000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 10,
          },
        },
      }) + '\n',
    );
    vi.spyOn(ClaudeSessionHistoryParser, 'locate').mockResolvedValue(historyFile);
    const adapter = new ClaudeAdapter();

    const statusPath = path.join(tmpDir, 'handoff-status.json');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-handoff',
      command: '',
      cwd: tmpDir,
      agentSessionId: 'handoff-session-uuid',
      statusOutputPath: statusPath,
      agentParser: adapter,
    });

    const managerInternals = manager as unknown as {
      sessionHistoryReader: { isAttached(id: string): boolean };
      statusFileReader: { handleStatusChange(id: string): void };
    };

    // Wait for the fire-and-forget eager attach (it awaits the mocked locate)
    // AND its first transcript read. Polled, not a fixed wait: a fixed 30 ms
    // saw the attach but not the read on a loaded CI runner.
    await vi.waitFor(() => {
      expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(true);
      expect(manager.getUsageCache()[session.id]?.model.displayName).toBe('Opus 4.8');
    });
    // The fallback populated the card model + token occupancy from the
    // transcript, but NO window (it is not derivable from a model id): window
    // stays the 0 "unknown size" sentinel and the percentage stays 0, so the
    // card shows the model name only until status.json flows.
    const fallbackUsage = manager.getUsageCache()[session.id];
    expect(fallbackUsage?.contextWindow.usedTokens).toBe(5000);
    expect(fallbackUsage?.contextWindow.contextWindowSize).toBe(0);
    expect(fallbackUsage?.contextWindow.usedPercentage).toBe(0);

    // status.json now flows (Claude painted / card opened). Trigger the read;
    // onFirstStatus must detach the fallback reader.
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        context_window: {
          used_percentage: 12,
          total_input_tokens: 24000,
          total_output_tokens: 500,
          context_window_size: 200000,
          current_usage: { input_tokens: 24000 },
        },
        cost: { total_cost_usd: 0.02, total_duration_ms: 5000 },
        model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
      }),
    );
    managerInternals.statusFileReader.handleStatusChange(session.id);

    // The status read is async; the detach follows its dispatch.
    await vi.waitFor(() => expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(false));
  });

  // On a RESUME the transcript already holds the PRE-suspend conversation, whose
  // last entry is stale occupancy (Claude prunes/recomputes context on resume).
  // The eager attach passes startAtEnd, so the fallback starts at EOF and must
  // NOT surface that stale entry - the exact #286 failure (a 650k pre-suspend
  // snapshot rendered as an impossible percentage). Regression guard.
  it('does not surface stale pre-suspend occupancy on a resume (fallback starts at EOF)', async () => {
    const historyFile = path.join(tmpDir, 'resume-stale-transcript.jsonl');
    fs.writeFileSync(
      historyFile,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'stale',
          model: 'claude-opus-4-8',
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 446,
            cache_read_input_tokens: 649_950,
            output_tokens: 318,
          },
        },
      }) + '\n',
    );
    vi.spyOn(ClaudeSessionHistoryParser, 'locate').mockResolvedValue(historyFile);
    const adapter = new ClaudeAdapter();

    const statusPath = path.join(tmpDir, 'resume-stale-status.json');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-resume-stale',
      command: '',
      cwd: tmpDir,
      agentSessionId: 'resume-stale-uuid',
      statusOutputPath: statusPath,
      agentParser: adapter,
      resuming: true,
    });

    // Let the fire-and-forget eager attach (awaits the mocked locate) settle.
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The stale 650,398-token pre-suspend entry is behind the EOF cursor, so it
    // never reaches the usage cache. No stale tokens, and certainly no >100%.
    const usage = manager.getUsageCache()[session.id];
    expect(usage?.contextWindow.usedTokens ?? 0).not.toBe(650_398);
    expect(usage?.contextWindow.usedTokens ?? 0).toBe(0);
  });

  // The sibling test above never sets `session_id` in status.json, so
  // usage.sessionId is undefined and processStatusUpdate's one-shot capture
  // (session-telemetry.ts:315-321) never invokes onAgentSessionId. That means
  // the ENTIRE onAgentSessionId re-attach path in session-manager.ts (around
  // line 155-197 - the `!hasReceivedStatus` guard and
  // SessionHistoryReader.attach's idempotent early-return) goes completely
  // unexercised: the sibling test's final `isAttached() === false` assertion
  // passes purely from the unconditional onFirstStatus -> detach wiring, with
  // zero coverage of the nested re-attach in between. A real Claude
  // status.json always carries session_id (status-parser.ts:82), so this test
  // adds it to drive the full, realistic nested chain: handleStatusChange ->
  // onUsageParsed -> processStatusUpdate -> onAgentSessionId (nested
  // re-attach - a no-op here because the eager spawn-time attach already
  // holds the slot) -> firstStatusDelivered=true -> onFirstStatus -> detach.
  it('detaches the fallback after status.json (with session_id) drives a nested onAgentSessionId capture', async () => {
    const historyFile = path.join(tmpDir, 'handoff-transcript-nested.jsonl');
    fs.writeFileSync(
      historyFile,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-4-8',
          usage: {
            input_tokens: 5000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 10,
          },
        },
      }) + '\n',
    );
    vi.spyOn(ClaudeSessionHistoryParser, 'locate').mockResolvedValue(historyFile);
    const adapter = new ClaudeAdapter();

    const statusPath = path.join(tmpDir, 'handoff-status-nested.json');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-handoff-nested',
      command: '',
      cwd: tmpDir,
      agentSessionId: 'handoff-session-uuid-nested',
      statusOutputPath: statusPath,
      agentParser: adapter,
    });

    const managerInternals = manager as unknown as {
      sessionHistoryReader: { isAttached(id: string): boolean };
      statusFileReader: { handleStatusChange(id: string): void };
    };

    // Let the fire-and-forget eager attach (awaits the mocked locate) settle.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(true);

    const capturedAgentSessionIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedAgentSessionIds.push(agentReportedId);
    });

    // status.json now flows AND carries `session_id`, matching real Claude
    // output (status-parser.ts:82). This is the one payload difference from
    // the sibling test above.
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        session_id: 'handoff-session-uuid-nested',
        context_window: {
          used_percentage: 12,
          total_input_tokens: 24000,
          total_output_tokens: 500,
          context_window_size: 200000,
          current_usage: { input_tokens: 24000 },
        },
        cost: { total_cost_usd: 0.02, total_duration_ms: 5000 },
        model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
      }),
    );
    managerInternals.statusFileReader.handleStatusChange(session.id);

    // Proves the nested onAgentSessionId capture actually fired - without
    // this, the assertion below would pass for the wrong reason (like the
    // sibling test, purely from the unconditional detach wiring). The status
    // read is async, so wait for its dispatch.
    await vi.waitFor(() => expect(capturedAgentSessionIds).toContain('handoff-session-uuid-nested'));
    // The fallback still ends up detached: onFirstStatus's detach (fired
    // immediately after onUsageParsed, in the same synchronous call stack)
    // must win over the nested re-attach.
    expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(false);
  });

  // Mid-session fork (Claude /clear moves the live conversation to a NEW
  // session id, its SessionStart hook says `clear`, and the statusline
  // re-reports it): a status.json rewrite with that DIFFERENT session_id must
  // fire a SECOND 'agent-session-id' (the change-sensitive status channel),
  // mutate the live session (so the renderer observes the flip via
  // 'session-changed'), and must NOT re-attach the deliberately-detached
  // transcript fallback - the `!hasReceivedStatus` guard in session-manager's
  // onAgentSessionId is load-bearing for the fork case.
  it('a mid-session fork (new session_id in status.json) re-fires agent-session-id without re-attaching the fallback', async () => {
    const historyFile = path.join(tmpDir, 'fork-transcript.jsonl');
    fs.writeFileSync(historyFile, JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-4-8', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } }) + '\n');
    vi.spyOn(ClaudeSessionHistoryParser, 'locate').mockResolvedValue(historyFile);
    const adapter = new ClaudeAdapter();

    const statusPath = path.join(tmpDir, 'fork-status.json');
    const eventsPath = path.join(tmpDir, 'fork-events.jsonl');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-fork',
      command: '',
      cwd: tmpDir,
      agentSessionId: 'fork-uuid-original',
      statusOutputPath: statusPath,
      eventsOutputPath: eventsPath,
      agentParser: adapter,
    });

    const managerInternals = manager as unknown as {
      sessionHistoryReader: { isAttached(id: string): boolean };
      statusFileReader: { handleStatusChange(id: string): void; handleEventsChange(id: string): void };
      telemetry: { noteSessionStartHooks(id: string, rawLines: string[]): void };
    };
    const hookSpy = vi.spyOn(managerInternals.telemetry, 'noteSessionStartHooks');

    // Let the fire-and-forget eager attach (awaits the mocked locate) settle.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const capturedAgentSessionIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedAgentSessionIds.push(agentReportedId);
    });
    const sessionChangedAgentIds: Array<string | null> = [];
    manager.on('session-changed', (_sessionId: string, changedSession: { agentSessionId: string | null }) => {
      sessionChangedAgentIds.push(changedSession.agentSessionId);
    });

    const statusPayload = (sessionId: string) => JSON.stringify({
      session_id: sessionId,
      context_window: {
        used_percentage: 12,
        total_input_tokens: 24000,
        total_output_tokens: 500,
        context_window_size: 200000,
        current_usage: { input_tokens: 24000 },
      },
      cost: { total_cost_usd: 0.02, total_duration_ms: 5000 },
      model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
    });

    // First status write: normal capture of the launch id, fallback detaches.
    fs.writeFileSync(statusPath, statusPayload('fork-uuid-original'));
    managerInternals.statusFileReader.handleStatusChange(session.id);
    // Status reads are async: wait for each dispatch before the next write.
    await vi.waitFor(() => expect(capturedAgentSessionIds).toEqual(['fork-uuid-original']));
    expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(false);

    // The fork: Claude's SessionStart hook says `clear`, then status.json
    // re-reports the DIFFERENT id it named.
    fs.appendFileSync(eventsPath, claudeSessionStartLine('fork-uuid-after-clear', 'clear') + '\n');
    managerInternals.statusFileReader.handleEventsChange(session.id);
    await vi.waitFor(() => expect(hookSpy).toHaveBeenCalled());
    fs.writeFileSync(statusPath, statusPayload('fork-uuid-after-clear'));
    managerInternals.statusFileReader.handleStatusChange(session.id);

    await vi.waitFor(() => expect(capturedAgentSessionIds).toEqual(['fork-uuid-original', 'fork-uuid-after-clear']));
    // The live session mutated and 'session-changed' carried the new id out.
    expect(sessionChangedAgentIds).toContain('fork-uuid-after-clear');
    // The deliberately-detached transcript fallback stays detached.
    expect(managerInternals.sessionHistoryReader.isAttached(session.id)).toBe(false);

    // Same-id churn after the fork stays quiet. Wait for the read to be
    // dispatched, so the assertion below checks a delivered status.
    const dispatchSpy = vi.spyOn(
      managerInternals.statusFileReader as unknown as { dispatchStatus: (...args: unknown[]) => void },
      'dispatchStatus',
    );
    fs.writeFileSync(statusPath, statusPayload('fork-uuid-after-clear'));
    managerInternals.statusFileReader.handleStatusChange(session.id);
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1));
    expect(capturedAgentSessionIds).toEqual(['fork-uuid-original', 'fork-uuid-after-clear']);
  });

  // Qwen writes no status file, so its /clear reaches Kangentic only as a
  // SessionStart hook (`followsSessionStartMoves`). The session's id must
  // follow it, and the history tail must move to the new conversation's chat:
  // the reader attaches once per session, so without the re-point it kept
  // tailing the cleared conversation for the rest of the session.
  it('a Qwen /clear moves the session id and re-points the history tail at the new chat', async () => {
    const originalChat = path.join(tmpDir, 'qwen-original.jsonl');
    const clearedChat = path.join(tmpDir, 'qwen-cleared.jsonl');
    const assistantLine = (model: string) => JSON.stringify({
      type: 'assistant', model, contextWindowSize: 100000,
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10, totalTokenCount: 1010 },
      message: { role: 'model', parts: [{ text: 'ok' }] },
    }) + '\n';
    fs.writeFileSync(originalChat, assistantLine('qwen-before-clear'));
    fs.writeFileSync(clearedChat, assistantLine('qwen-after-clear'));
    const locate = vi.spyOn(QwenSessionHistoryParser, 'locate').mockImplementation(async ({ agentSessionId }) => (
      agentSessionId === 'qwen-cleared-id' ? clearedChat : originalChat
    ));
    const adapter = new QwenAdapter();

    const eventsPath = path.join(tmpDir, 'qwen-events.jsonl');
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-qwen-clear',
      command: '',
      cwd: tmpDir,
      agentSessionId: 'qwen-original-id',
      eventsOutputPath: eventsPath,
      agentParser: adapter,
    });
    const managerInternals = manager as unknown as {
      statusFileReader: { handleEventsChange(id: string): void };
    };
    await vi.waitFor(() => expect(manager.getUsageCache()[session.id]?.model.id).toBe('qwen-before-clear'));

    const capturedAgentSessionIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedAgentSessionIds.push(agentReportedId);
    });
    const qwenSessionStart = (agentSessionId: string, source: string) => JSON.stringify({
      ts: 1, type: 'session_start',
      hookContext: JSON.stringify({ session_id: agentSessionId, hook_event_name: 'SessionStart', source }),
    }) + '\n';

    fs.appendFileSync(eventsPath, qwenSessionStart('qwen-original-id', 'startup'));
    managerInternals.statusFileReader.handleEventsChange(session.id);
    await vi.waitFor(() => expect(capturedAgentSessionIds).toEqual(['qwen-original-id']));

    fs.appendFileSync(eventsPath, qwenSessionStart('qwen-cleared-id', 'clear'));
    managerInternals.statusFileReader.handleEventsChange(session.id);
    await vi.waitFor(() => expect(capturedAgentSessionIds).toEqual(['qwen-original-id', 'qwen-cleared-id']));
    expect(manager.listSessions().find((listed) => listed.id === session.id)?.agentSessionId).toBe('qwen-cleared-id');
    await vi.waitFor(() => expect(manager.getUsageCache()[session.id]?.model.id).toBe('qwen-after-clear'));
    expect(locate).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'qwen-cleared-id' }));
  });

  // The moved conversation's chat file does not exist until the user's next
  // prompt, so the re-point waits for it; and a move landing after the session
  // ended must leave the already-released tail alone.
  describe('a Qwen /clear move and the history tail', () => {
    const qwenSessionStart = (agentSessionId: string, source: string) => JSON.stringify({
      ts: 1, type: 'session_start',
      hookContext: JSON.stringify({ session_id: agentSessionId, hook_event_name: 'SessionStart', source }),
    }) + '\n';

    interface MoveHarness {
      sessionId: string;
      attachSpy: ReturnType<typeof vi.spyOn>;
      detachSpy: ReturnType<typeof vi.spyOn>;
      capturedAgentSessionIds: string[];
      sendClear: () => void;
    }

    async function spawnQwenSession(taskId: string, spyBeforeFirstCapture = false, rowStamp?: boolean): Promise<MoveHarness> {
      const originalChat = path.join(tmpDir, `${taskId}-original.jsonl`);
      const clearedChat = path.join(tmpDir, `${taskId}-cleared.jsonl`);
      fs.writeFileSync(originalChat, '');
      fs.writeFileSync(clearedChat, '');
      vi.spyOn(QwenSessionHistoryParser, 'locate').mockImplementation(async ({ agentSessionId }) => (
        agentSessionId === 'qwen-cleared-id' ? clearedChat : originalChat
      ));
      const eventsPath = path.join(tmpDir, `${taskId}-events.jsonl`);
      const mock = createMockPty();
      vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
      const session = await manager.spawn({
        taskId,
        command: '',
        cwd: tmpDir,
        agentSessionId: 'qwen-original-id',
        eventsOutputPath: eventsPath,
        agentParser: new QwenAdapter(),
      });
      const managerInternals = manager as unknown as {
        statusFileReader: { handleEventsChange(id: string): void };
        sessionHistoryReader: { attach(...args: unknown[]): Promise<void>; detach(id: string): void };
      };
      const capturedAgentSessionIds: string[] = [];
      manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
        capturedAgentSessionIds.push(agentReportedId);
      });
      if (rowStamp !== undefined) {
        const registry = (manager as unknown as { registry: { get(id: string): { reportsBackgroundCommands?: boolean } | undefined } }).registry;
        registry.get(session.id)!.reportsBackgroundCommands = rowStamp;
      }
      const earlyAttachSpy = spyBeforeFirstCapture
        ? vi.spyOn(managerInternals.sessionHistoryReader, 'attach')
        : null;
      fs.appendFileSync(eventsPath, qwenSessionStart('qwen-original-id', 'startup'));
      managerInternals.statusFileReader.handleEventsChange(session.id);
      await vi.waitFor(() => expect(capturedAgentSessionIds).toEqual(['qwen-original-id']));

      const attachSpy = earlyAttachSpy ?? vi.spyOn(managerInternals.sessionHistoryReader, 'attach');
      const detachSpy = vi.spyOn(managerInternals.sessionHistoryReader, 'detach');
      return {
        sessionId: session.id,
        attachSpy,
        detachSpy,
        capturedAgentSessionIds,
        sendClear: () => {
          fs.appendFileSync(eventsPath, qwenSessionStart('qwen-cleared-id', 'clear'));
          managerInternals.statusFileReader.handleEventsChange(session.id);
        },
      };
    }

    it('re-points with a waitForFile check after detaching the old tail', async () => {
      const harness = await spawnQwenSession('task-qwen-move-wait');
      harness.sendClear();
      await vi.waitFor(() => expect(harness.attachSpy).toHaveBeenCalledTimes(1));
      expect(harness.detachSpy).toHaveBeenCalledWith(harness.sessionId);
      expect(harness.attachSpy.mock.calls[0][0]).toEqual(expect.objectContaining({
        sessionId: harness.sessionId,
        agentSessionId: 'qwen-cleared-id',
        waitForFile: expect.any(Function),
      }));
    });

    it('the waitForFile check of a move holds while the session runs and ends with it', async () => {
      const harness = await spawnQwenSession('task-qwen-move-check');
      const registry = (manager as unknown as { registry: { get(id: string): { status: string } | undefined } }).registry;
      harness.sendClear();
      await vi.waitFor(() => expect(harness.attachSpy).toHaveBeenCalledTimes(1));
      const waitForFile = (harness.attachSpy.mock.calls[0][0] as { waitForFile: () => boolean }).waitForFile;

      expect(waitForFile()).toBe(true);
      const row = registry.get(harness.sessionId);
      expect(row).toBeDefined();
      row!.status = 'exited';
      expect(waitForFile()).toBe(false);
    });

    it('an ordinary id capture attaches without a waitForFile check', async () => {
      const harness = await spawnQwenSession('task-qwen-first-capture', true);
      expect(harness.attachSpy).toHaveBeenCalledTimes(1);
      const firstAttach = harness.attachSpy.mock.calls[0][0] as { agentSessionId: string; waitForFile?: unknown };
      expect(firstAttach.agentSessionId).toBe('qwen-original-id');
      expect(firstAttach.waitForFile).toBeUndefined();
    });

    // The id-capture attach is the path Kimi uses. Its parser must be made from
    // the row's stamp, or a background hold could never be released.
    it.each([true, false])('an id capture hands the row\'s reportsBackgroundCommands stamp (%s) to attach', async (stamp) => {
      const harness = await spawnQwenSession(`task-qwen-stamp-${stamp}`, true, stamp);
      expect(harness.attachSpy).toHaveBeenCalledTimes(1);
      expect(harness.attachSpy.mock.calls[0][0]).toEqual(expect.objectContaining({ reportsBackgroundCommands: stamp }));
    });

    it('a move that lands after the session ended neither detaches nor attaches', async () => {
      const harness = await spawnQwenSession('task-qwen-move-ended');
      const registry = (manager as unknown as { registry: { get(id: string): { status: string } | undefined } }).registry;
      const row = registry.get(harness.sessionId);
      expect(row).toBeDefined();
      row!.status = 'exited';

      harness.sendClear();
      await vi.waitFor(() => expect(harness.capturedAgentSessionIds).toEqual(['qwen-original-id', 'qwen-cleared-id']));
      expect(harness.detachSpy).not.toHaveBeenCalled();
      expect(harness.attachSpy).not.toHaveBeenCalled();
    });
  });

  // Claude Code 2.1.316's background daemon ran a moved conversation and an
  // empty spare with the task's own --settings, so both wrote this session's
  // status.json. The events file carries each one's SessionStart (`fork` and
  // `startup`), and the manager must hand those lines to the telemetry so only
  // the conversation that moved is followed. Without the wiring, the fork is
  // never confirmed and the session stays on its first id; with the old
  // capture, every write of the spare was a switch.
  /**
   * A Claude session whose status and events files the test writes, with the
   * original conversation's transcript at the path its status reports, under
   * a `projects/<slug>` folder in the test's temp directory.
   */
  async function spawnDaemonRig(taskId: string, originalTranscript: Array<Record<string, unknown>>) {
    const statusPath = path.join(tmpDir, `${taskId}-status.json`);
    const eventsPath = path.join(tmpDir, `${taskId}-events.jsonl`);
    const transcriptFolder = path.join(tmpDir, 'claude', 'projects', `${taskId}-slug`);
    fs.mkdirSync(transcriptFolder, { recursive: true });
    const transcriptPathOf = (agentSessionId: string) => path.join(transcriptFolder, `${agentSessionId}.jsonl`);
    fs.writeFileSync(transcriptPathOf('daemon-uuid-original'), originalTranscript.map((record) => JSON.stringify(record)).join('\n') + '\n');

    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId,
      command: '',
      cwd: tmpDir,
      agentSessionId: 'daemon-uuid-original',
      statusOutputPath: statusPath,
      eventsOutputPath: eventsPath,
      agentParser: new ClaudeAdapter(),
    });

    const managerInternals = manager as unknown as {
      statusFileReader: { handleStatusChange(id: string): void; handleEventsChange(id: string): void };
    };
    const capturedAgentSessionIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedAgentSessionIds.push(agentReportedId);
    });
    const usageCosts: number[] = [];
    manager.on('usage', (_sessionId: string, usage: { cost: { totalCostUsd: number } }) => {
      usageCosts.push(usage.cost.totalCostUsd);
    });

    const statusPayload = (agentSessionId: string, totalCostUsd: number) => JSON.stringify({
      session_id: agentSessionId,
      transcript_path: transcriptPathOf(agentSessionId),
      context_window: {
        used_percentage: totalCostUsd > 0 ? 40 : 0,
        total_input_tokens: totalCostUsd > 0 ? 24000 : 0,
        total_output_tokens: totalCostUsd > 0 ? 500 : 0,
        context_window_size: 200000,
        current_usage: { input_tokens: totalCostUsd > 0 ? 24000 : 0 },
      },
      cost: { total_cost_usd: totalCostUsd, total_duration_ms: 5000 },
      model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
    });
    const writeStatus = async (agentSessionId: string, totalCostUsd: number) => {
      const before = usageCosts.length;
      const dispatchSpy = vi.spyOn(
        managerInternals.statusFileReader as unknown as { dispatchStatus: (...args: unknown[]) => void },
        'dispatchStatus',
      );
      fs.writeFileSync(statusPath, statusPayload(agentSessionId, totalCostUsd));
      managerInternals.statusFileReader.handleStatusChange(session.id);
      // At least once, not exactly once: the reader's own file watch can see this
      // write too and read it again (a slow CI runner did, failing an exact count).
      // Reads are sequenced, so a read started before this handleStatusChange never
      // dispatches, and every call counted here read this write's content.
      await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalled());
      dispatchSpy.mockRestore();
      return usageCosts.length > before;
    };
    const appendHooks = async (lines: string[]) => {
      const before = manager.getEventsForSession(session.id).length;
      fs.appendFileSync(eventsPath, lines.map((line) => line + '\n').join(''));
      managerInternals.statusFileReader.handleEventsChange(session.id);
      await vi.waitFor(() => expect(manager.getEventsForSession(session.id).length).toBeGreaterThanOrEqual(before + lines.length));
    };
    return { session, capturedAgentSessionIds, usageCosts, writeStatus, appendHooks, transcriptPathOf };
  }

  const conversationTurn = [
    { type: 'user', message: { role: 'user', content: 'Set up CI' }, sessionId: 'daemon-uuid-original' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, sessionId: 'daemon-uuid-original' },
  ];

  it('follows the conversation /bg moved to, never a spare writing the same status file', async () => {
    const rig = await spawnDaemonRig('task-daemon', [
      ...conversationTurn,
      { type: 'continued-in', continuedInSessionId: 'daemon-uuid-moved' },
    ]);

    await rig.writeStatus('daemon-uuid-original', 1.5);
    expect(rig.capturedAgentSessionIds).toEqual(['daemon-uuid-original']);

    await rig.appendHooks([claudeSessionStartLine('daemon-uuid-spare', 'startup'), claudeSessionStartLine('daemon-uuid-moved', 'fork')]);
    // The move is checked against the original's transcript, which the manager
    // finds through the path the original's status reported.
    await rig.writeStatus('daemon-uuid-moved', 2.5);
    await vi.waitFor(() => expect(rig.capturedAgentSessionIds).toEqual(['daemon-uuid-original', 'daemon-uuid-moved']));

    expect(await rig.writeStatus('daemon-uuid-spare', 0)).toBe(false);
    expect(await rig.writeStatus('daemon-uuid-moved', 2.6)).toBe(true);
    expect(await rig.writeStatus('daemon-uuid-spare', 0)).toBe(false);

    expect(rig.capturedAgentSessionIds).toEqual(['daemon-uuid-original', 'daemon-uuid-moved']);
    expect(rig.usageCosts).not.toContain(0);
    expect(manager.listSessions().find((listed) => listed.id === rig.session.id)?.agentSessionId).toBe('daemon-uuid-moved');
  });

  it('stays on the terminal\'s conversation when /fork starts a copy beside it', async () => {
    const rig = await spawnDaemonRig('task-daemon-fork', conversationTurn);

    await rig.writeStatus('daemon-uuid-original', 1.5);
    await rig.appendHooks([claudeSessionStartLine('daemon-uuid-moved', 'fork')]);
    expect(await rig.writeStatus('daemon-uuid-moved', 0.2)).toBe(false);
    expect(await rig.writeStatus('daemon-uuid-original', 1.6)).toBe(true);
    expect(await rig.writeStatus('daemon-uuid-moved', 0.2)).toBe(false);

    expect(rig.capturedAgentSessionIds).toEqual(['daemon-uuid-original']);
    expect(manager.listSessions().find((listed) => listed.id === rig.session.id)?.agentSessionId).toBe('daemon-uuid-original');
  });

  // The manager answers the telemetry's "did the conversation move into the
  // background session?" with the adapter's own check
  // (`statusFile.confirmsBackgroundMove`), handing it the session's place and
  // the transcript its agent reported. The rig's adapter check is replaced by a
  // spy, so these pin the wiring and not the transcript reading (which
  // claude-background-sessions.test.ts covers).
  interface RegistryRowInternals {
    cliTarget?: StoredCliTarget | null;
    agentParser?: AgentParser;
  }

  /** The session's registry row and its adapter's status-file hook, which the test may replace. */
  function backgroundMoveCheckOf(sessionId: string) {
    const row = (manager as unknown as { registry: { get(id: string): RegistryRowInternals | undefined } }).registry.get(sessionId);
    const statusFile = row?.agentParser?.runtime?.statusFile;
    if (!row || !statusFile) throw new Error(`Session ${sessionId} has no registry row or no status-file hook`);
    return { row, statusFile };
  }

  /** The callback the manager gave the telemetry for the adapter's background-move check. */
  function wiredConfirmsBackgroundMove() {
    return (manager as unknown as {
      telemetry: { callbacks: { confirmsBackgroundMove(sessionId: string, fromAgentSessionId: string, toAgentSessionId: string): Promise<boolean> } };
    }).telemetry.callbacks.confirmsBackgroundMove;
  }

  it('hands the adapter the session\'s cwd, both ids, place and the transcript its status reported', async () => {
    const rig = await spawnDaemonRig('task-daemon-wiring', conversationTurn);
    await rig.writeStatus('daemon-uuid-original', 1.5);
    const { row, statusFile } = backgroundMoveCheckOf(rig.session.id);
    const cliTarget: StoredCliTarget = { kind: 'wsl', distro: 'Ubuntu' };
    row.cliTarget = cliTarget;
    const confirmsBackgroundMove = vi.spyOn(statusFile, 'confirmsBackgroundMove').mockResolvedValue(true);

    await rig.appendHooks([claudeSessionStartLine('daemon-uuid-moved', 'fork')]);

    await vi.waitFor(() => expect(confirmsBackgroundMove).toHaveBeenCalledTimes(1));
    expect(confirmsBackgroundMove).toHaveBeenCalledWith({
      cwd: tmpDir,
      fromAgentSessionId: 'daemon-uuid-original',
      toAgentSessionId: 'daemon-uuid-moved',
      cliTarget,
      transcriptPath: rig.transcriptPathOf('daemon-uuid-original'),
    });
  });

  it('answers false without asking the adapter once the session is gone', async () => {
    const rig = await spawnDaemonRig('task-daemon-gone', conversationTurn);
    await rig.writeStatus('daemon-uuid-original', 1.5);
    const { statusFile } = backgroundMoveCheckOf(rig.session.id);
    const confirmsBackgroundMove = vi.spyOn(statusFile, 'confirmsBackgroundMove').mockResolvedValue(true);
    const askManager = wiredConfirmsBackgroundMove();

    // While the session lives the question reaches the adapter and its answer comes back.
    await expect(askManager(rig.session.id, 'daemon-uuid-original', 'daemon-uuid-moved')).resolves.toBe(true);
    expect(confirmsBackgroundMove).toHaveBeenCalledTimes(1);

    manager.remove(rig.session.id);

    await expect(askManager(rig.session.id, 'daemon-uuid-original', 'daemon-uuid-moved')).resolves.toBe(false);
    expect(confirmsBackgroundMove).toHaveBeenCalledTimes(1);
  });

  it('answers false for a session whose adapter cannot confirm a move', async () => {
    const rig = await spawnDaemonRig('task-daemon-no-check', conversationTurn);
    const { statusFile } = backgroundMoveCheckOf(rig.session.id);
    delete statusFile.confirmsBackgroundMove;

    await expect(wiredConfirmsBackgroundMove()(rig.session.id, 'daemon-uuid-original', 'daemon-uuid-moved')).resolves.toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 11c. Model name seeding (background card shows model before status.json)
// ---------------------------------------------------------------------------

describe('Model name seeding', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  // A background (never-opened) Claude session may never write status.json, so
  // the card would sit on "Starting agent..." indefinitely. We seed the model
  // display name from the spawn command's --model flag so the card shows the
  // model immediately; the agent's own status.json later overrides it.
  it('seeds the usage model display name from the spawn command --model', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-seed',
      command: 'claude --model claude-opus-4-8 --effort xhigh',
      cwd: tmpDir,
      agentParser: claudeAdapter,
    });

    const usage = manager.getUsageCache()[session.id];
    expect(usage?.model.displayName).toBe('Opus 4.8');
    expect(usage?.model.id).toBe('claude-opus-4-8');
  });

  it('does not seed when the command encodes no model (agent default)', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-noseed',
      command: 'claude --resume abc-123 --effort xhigh',
      cwd: tmpDir,
      agentParser: claudeAdapter,
    });

    expect(manager.getUsageCache()[session.id]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 12. Query Methods for Missing Sessions (consolidated)
// ---------------------------------------------------------------------------

describe('Query methods for missing sessions', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  it('returns empty/undefined for non-existent session ID', async () => {
    expect(manager.getSession('ghost')).toBeUndefined();
    expect(manager.getEventsForSession('ghost')).toEqual([]);
    expect(await manager.getScrollback('ghost')).toBe('');
  });

  it('returns empty objects when no sessions exist', () => {
    expect(manager.getUsageCache()).toEqual({});
    expect(manager.getActivityCache()).toEqual({});
    expect(manager.getEventsCache()).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// 13. Synthetic Session End
// ---------------------------------------------------------------------------

describe('Synthetic session_end', () => {
  let manager: SessionManager;
  let spawnedSessionId: string | null = null;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    if (spawnedSessionId) {
      await manager.suspend(spawnedSessionId);
      spawnedSessionId = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  /** Append one JSONL event to the events file. */
  function appendEvent(filePath: string, event: Record<string, unknown>): void {
    fs.appendFileSync(filePath, JSON.stringify(event) + '\n');
  }

  /** Wait for the file watcher debounce (50ms) + processing time. */
  function waitForWatcher(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 200));
  }

  async function spawnWithEvents(taskId = 'task-synth') {
    const eventsPath = path.join(tmpDir, `${taskId}-events.jsonl`);
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const session = await manager.spawn({
      taskId,
      command: '',
      cwd: tmpDir,
      eventsOutputPath: eventsPath,
      agentParser: claudeAdapter,
    });

    spawnedSessionId = session.id;
    return { session, eventsPath, ...mock };
  }

  it('suspend injects synthetic session_end into event cache', async () => {
    const { session, eventsPath } = await spawnWithEvents('task-synth-suspend');

    // Write a tool_start event so the cache has content
    appendEvent(eventsPath, { ts: Date.now(), type: EventType.ToolStart, tool: 'Read' });
    await waitForWatcher();

    await manager.suspend(session.id);
    spawnedSessionId = null; // already suspended

    const events = manager.getEventsForSession(session.id);
    const lastEvent = events[events.length - 1];
    expect(lastEvent.type).toBe(EventType.SessionEnd);
  });

  it('suspend does not duplicate session_end if already present', async () => {
    const { session, eventsPath } = await spawnWithEvents('task-synth-nodup');

    // Write a session_end event from Claude Code's hook
    appendEvent(eventsPath, { ts: Date.now(), type: EventType.SessionEnd });
    await waitForWatcher();

    const eventsBefore = manager.getEventsForSession(session.id);
    const sessionEndCountBefore = eventsBefore.filter(
      (event) => event.type === EventType.SessionEnd
    ).length;

    await manager.suspend(session.id);
    spawnedSessionId = null;

    const eventsAfter = manager.getEventsForSession(session.id);
    const sessionEndCountAfter = eventsAfter.filter(
      (event) => event.type === EventType.SessionEnd
    ).length;

    // Should not have added another session_end
    expect(sessionEndCountAfter).toBe(sessionEndCountBefore);
  });

  it('suspend creates event cache entry if none existed', async () => {
    // Spawn without eventsOutputPath → no event watcher → no cache entry
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const session = await manager.spawn({
      taskId: 'task-synth-nocache',
      command: '',
      cwd: tmpDir,
      // no eventsOutputPath
    });
    spawnedSessionId = session.id;

    // Verify no events cached yet
    expect(manager.getEventsForSession(session.id)).toEqual([]);

    await manager.suspend(session.id);
    spawnedSessionId = null;

    const events = manager.getEventsForSession(session.id);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(EventType.SessionEnd);
  });

  it('onExit emits synthetic session_end for running sessions', async () => {
    // Spawn without eventsOutputPath so there's no pre-existing event cache
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const session = await manager.spawn({
      taskId: 'task-synth-exit',
      command: '',
      cwd: tmpDir,
    });
    spawnedSessionId = session.id;

    const emittedEvents: SessionEvent[] = [];
    manager.on('event', (sessionId: string, event: SessionEvent) => {
      if (sessionId === session.id) emittedEvents.push(event);
    });

    // Trigger PTY exit (simulates process ending)
    mock.triggerExit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // onExit should have injected a synthetic session_end
    const cached = manager.getEventsForSession(session.id);
    expect(cached.some((event) => event.type === EventType.SessionEnd)).toBe(true);
    expect(emittedEvents.some((event) => event.type === EventType.SessionEnd)).toBe(true);

    spawnedSessionId = null; // already exited
  });
});

// ---------------------------------------------------------------------------
// 14. Spawning Count (concurrent spawn slot reservation)
// ---------------------------------------------------------------------------

describe('Spawning count', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('holds the config default as its cap before any config is applied', () => {
    // The queue used to start at a hardcoded 5 while the config default was 8,
    // so a spawn that ran before the first setMaxConcurrent saw the wrong cap.
    expect(manager.getFreeAgentSlots()).toBe(DEFAULT_CONFIG.agent.maxConcurrentSessions);
  });

  it('setMaxConcurrent(null) is no limit: free slots read Infinity and no spawn queues', async () => {
    manager.setMaxConcurrent(1);
    expect(manager.getFreeAgentSlots()).toBe(1);

    manager.setMaxConcurrent(null);
    expect(manager.getFreeAgentSlots()).toBe(Number.POSITIVE_INFINITY);

    vi.mocked(pty.spawn).mockImplementation(() => createMockPty().mockPty as unknown as pty.IPty);
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        manager.spawn({ taskId: `task-unlimited-${index}`, command: '', cwd: tmpDir }),
      ),
    );

    expect(results.filter((session) => session.status === 'running')).toHaveLength(4);
    expect(results.filter((session) => session.status === 'queued')).toHaveLength(0);
    expect(manager.getFreeAgentSlots()).toBe(Number.POSITIVE_INFINITY);
  });

  it('5 concurrent spawn calls with maxConcurrent=3 - exactly 3 running + 2 queued', async () => {
    manager.setMaxConcurrent(3);

    // Use a slow mock PTY that takes time to "spawn" so we can test concurrency
    const mocks: ReturnType<typeof createMockPty>[] = [];
    vi.mocked(pty.spawn).mockImplementation(() => {
      const mock = createMockPty();
      mocks.push(mock);
      return mock.mockPty as unknown as pty.IPty;
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        manager.spawn({
          taskId: `task-concurrent-${index}`,
          command: '',
          cwd: tmpDir,
        }),
      ),
    );

    const running = results.filter(session => session.status === 'running');
    const queued = results.filter(session => session.status === 'queued');

    expect(running).toHaveLength(3);
    expect(queued).toHaveLength(2);
  });

  it('failed doSpawn decrements spawningCount and promotes queued session', async () => {
    manager.setMaxConcurrent(1);

    let spawnCallCount = 0;
    vi.mocked(pty.spawn).mockImplementation(() => {
      spawnCallCount++;
      if (spawnCallCount === 1) {
        // First spawn fails
        throw new Error('spawn ENOENT');
      }
      // Subsequent spawns succeed
      const mock = createMockPty();
      return mock.mockPty as unknown as pty.IPty;
    });

    // First spawn will fail (but still occupy a slot temporarily)
    const firstSession = await manager.spawn({
      taskId: 'task-fail-slot',
      command: '',
      cwd: tmpDir,
    });
    expect(firstSession.status).toBe('exited');
    expect(firstSession.exitCode).toBe(-1);

    // Second spawn should NOT be queued since the failed spawn freed its slot
    const secondSession = await manager.spawn({
      taskId: 'task-after-fail',
      command: '',
      cwd: tmpDir,
    });
    expect(secondSession.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// 13. Caller-owned session IDs
// ---------------------------------------------------------------------------

describe('Caller-owned session IDs', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('spawn uses caller-provided id when given', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const session = await manager.spawn({
      id: 'caller-owned-id',
      taskId: 'task-caller-id',
      command: '',
      cwd: tmpDir,
    });

    expect(session.id).toBe('caller-owned-id');
    expect(session.status).toBe('running');
  });

  it('queued session preserves caller-provided id through promotion', async () => {
    manager.setMaxConcurrent(1);

    const mocks: ReturnType<typeof createMockPty>[] = [];
    vi.mocked(pty.spawn).mockImplementation(() => {
      const mock = createMockPty();
      mocks.push(mock);
      return mock.mockPty as unknown as pty.IPty;
    });

    // First spawn fills the only slot
    const firstSession = await manager.spawn({
      taskId: 'task-fill-slot',
      command: '',
      cwd: tmpDir,
    });
    expect(firstSession.status).toBe('running');

    // Second spawn gets queued with a caller-provided ID
    const queuedSession = await manager.spawn({
      id: 'stable-queued-id',
      taskId: 'task-queued',
      command: '',
      cwd: tmpDir,
    });
    expect(queuedSession.status).toBe('queued');
    expect(queuedSession.id).toBe('stable-queued-id');

    // Kill first session to free the slot and trigger queue promotion
    manager.kill(firstSession.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Promoted session should still have the same caller-provided ID
    const promotedSession = manager.getSession('stable-queued-id');
    expect(promotedSession).toBeDefined();
    expect(promotedSession!.status).toBe('running');
    expect(promotedSession!.id).toBe('stable-queued-id');
  });
});

// ---------------------------------------------------------------------------
// 14. fromFilesystem session-ID capture wiring
// ---------------------------------------------------------------------------

describe('fromFilesystem session-ID capture wiring', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('fires agent-session-id event when fromFilesystem resolves with a UUID', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const capturedIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedIds.push(agentReportedId);
    });

    const expectedId = 'aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee';
    const stubAdapter = {
      ...claudeAdapter,
      name: 'stub-fs',
      supportsCallerSessionId: false,
      detectFirstOutput: () => true,
      removeHooks: () => {},
      runtime: {
        activity: claudeAdapter.runtime.activity,
        sessionId: {
          fromFilesystem: () => Promise.resolve(expectedId),
        },
      },
    };

    await manager.spawn({
      taskId: 'task-fs-capture',
      projectId: 'project-fs',
      command: '',
      cwd: tmpDir,
      agentParser: stubAdapter as unknown as typeof claudeAdapter,
      agentName: 'stub-fs',
    });

    // fromFilesystem resolves immediately (microtask) but the callback
    // chain goes through SessionTelemetry -> SessionManager event -> here.
    // Allow one tick for the async chain to settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(capturedIds).toContain(expectedId);
  });

  it('does NOT fire agent-session-id when session is removed before fromFilesystem resolves', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const capturedIds: string[] = [];
    manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, agentReportedId: string) => {
      capturedIds.push(agentReportedId);
    });

    // Deferred promise that we resolve AFTER killing the session.
    let resolveCapture!: (value: string | null) => void;
    const capturePromise = new Promise<string | null>((resolve) => {
      resolveCapture = resolve;
    });

    const stubAdapter = {
      ...claudeAdapter,
      name: 'stub-fs-delayed',
      supportsCallerSessionId: false,
      detectFirstOutput: () => true,
      removeHooks: () => {},
      runtime: {
        activity: claudeAdapter.runtime.activity,
        sessionId: {
          fromFilesystem: () => capturePromise,
        },
      },
    };

    const session = await manager.spawn({
      taskId: 'task-fs-guard',
      projectId: 'project-fs-guard',
      command: '',
      cwd: tmpDir,
      agentParser: stubAdapter as unknown as typeof claudeAdapter,
      agentName: 'stub-fs-delayed',
    });

    // Fully remove the session BEFORE resolving the filesystem capture.
    // remove() deletes from the sessions Map (unlike kill which just
    // sets status=exited but keeps the entry). The guard we are testing
    // is `!this.sessions.has(id)` at session-manager.ts:565.
    manager.remove(session.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Now resolve with a UUID - should be silently discarded.
    resolveCapture('bbbb2222-cccc-dddd-eeee-ffffffffffff');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(capturedIds).not.toContain('bbbb2222-cccc-dddd-eeee-ffffffffffff');
  });

  // Codex's scan measures its window from when the shell ran the typed line. The
  // session row records that as agentOutputAt, and the scan reads it on each pass.
  it('hands fromFilesystem the row\'s agentOutputAt as the typed line\'s time, null until it is set', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    let scanInput: { typedLineRanAt?: () => Date | null } | undefined;
    const stubAdapter = {
      ...claudeAdapter,
      name: 'stub-fs-line-time',
      supportsCallerSessionId: false,
      detectFirstOutput: () => true,
      removeHooks: () => {},
      runtime: {
        activity: claudeAdapter.runtime.activity,
        sessionId: {
          fromFilesystem: (input: { typedLineRanAt?: () => Date | null }) => {
            scanInput = input;
            return new Promise<string | null>(() => undefined);
          },
        },
      },
    };

    const session = await manager.spawn({
      taskId: 'task-fs-line-time',
      projectId: 'project-fs-line-time',
      command: '',
      cwd: tmpDir,
      agentParser: stubAdapter as unknown as typeof claudeAdapter,
      agentName: 'stub-fs-line-time',
    });

    expect(scanInput?.typedLineRanAt).toBeTypeOf('function');
    expect(scanInput?.typedLineRanAt?.()).toBeNull();

    // After the spawn, since a line time before the spawn is another spawn's and is ignored.
    const lineRanAtMs = Date.now() + 1_000;
    // getSession returns a copy, so the write goes to the registry's own row.
    const registry = (manager as unknown as { registry: { get: (id: string) => { agentOutputAt?: number | null } | undefined } }).registry;
    const row = registry.get(session.id);
    expect(row).toBeDefined();
    row!.agentOutputAt = lineRanAtMs;
    expect(scanInput?.typedLineRanAt?.()?.getTime()).toBe(lineRanAtMs);
  });
});

// ---------------------------------------------------------------------------
// 14. safeKillPty behavior (tested via observable effects on public API)
// ---------------------------------------------------------------------------

/**
 * Create a mock PTY whose .kill() throws a synthetic errno error.
 *
 * Used to exercise safeKillPty's error-swallowing logic without importing the
 * private helper directly. The factory returns the same shape as createMockPty
 * but never auto-fires the exit handler on kill - callers must trigger it
 * manually if they need the exit event, or simply observe that the public
 * method (killAll / suspend) did not throw.
 */
function createAlreadyDeadPty(errnoCode: string) {
  let exitHandler: ((e: { exitCode: number }) => void) | null = null;

  const killError = new Error(`kill ESRCH`) as NodeJS.ErrnoException;
  killError.code = errnoCode;
  killError.syscall = 'kill';

  const mockPty = {
    pid: 99999,
    onData: vi.fn((_cb: (data: string) => void) => {}),
    onExit: vi.fn((cb: (e: { exitCode: number }) => void) => {
      exitHandler = cb;
    }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(() => {
      throw killError;
    }),
  };

  return {
    mockPty,
    triggerExit: (exitCode = 0) => exitHandler?.({ exitCode }),
  };
}

describe('safeKillPty behavior', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  // -- killAll surface tests (EACCES, ESRCH, EPERM) -------------------------

  it('killAll does not throw when PTY.kill() raises EACCES (already dead - Windows)', async () => {
    const dead = createAlreadyDeadPty('EACCES');
    vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

    await manager.spawn({ taskId: 'task-dead-eacces', command: '', cwd: tmpDir });

    // If safeKillPty propagated the error, killAll() would throw here.
    expect(() => manager.killAll()).not.toThrow();
  });

  it('killAll does not throw when PTY.kill() raises ESRCH (already dead - POSIX)', async () => {
    const dead = createAlreadyDeadPty('ESRCH');
    vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

    await manager.spawn({ taskId: 'task-dead-esrch', command: '', cwd: tmpDir });

    expect(() => manager.killAll()).not.toThrow();
  });

  it('killAll does not throw on unexpected errno (EPERM) but emits console.warn', async () => {
    const dead = createAlreadyDeadPty('EPERM');
    vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

    await manager.spawn({ taskId: 'task-dead-eperm', command: '', cwd: tmpDir });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => manager.killAll()).not.toThrow();
      // The kill lands in the pty host, which logs the unexpected errno.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[pty-host]'),
        expect.anything(),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('killAll does NOT emit console.warn for EACCES (expected errno)', async () => {
    const dead = createAlreadyDeadPty('EACCES');
    vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

    await manager.spawn({ taskId: 'task-dead-eacces-quiet', command: '', cwd: tmpDir });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      manager.killAll();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('killAll does NOT emit console.warn for ESRCH (expected errno)', async () => {
    const dead = createAlreadyDeadPty('ESRCH');
    vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

    await manager.spawn({ taskId: 'task-dead-esrch-quiet', command: '', cwd: tmpDir });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      manager.killAll();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  // -- suspend() when the force-kill finds the PTY already dead ----------------

  /**
   * suspend() sends the exit sequence, waits up to 1500ms for a natural exit,
   * then force-kills and waits up to another 1500ms for the kill to propagate.
   * The PTY lives in the pty host, so a kill that finds the child already dead
   * (EACCES/ESRCH) fails there, not in main's call: main can skip the second
   * wait only once the host has REPORTED the exit (RemotePty.kill then throws
   * ESRCH, see pty-host-client.test.ts). Otherwise the dead child's exit arrives
   * on its own and ends the wait; with no exit at all, suspend() is bounded by
   * the two waits and never throws.
   */
  for (const errnoCode of ['EACCES', 'ESRCH'] as const) {
    it(`suspend() settles within the grace and propagation waits when the host's kill throws ${errnoCode}`, async () => {
      vi.useFakeTimers();
      try {
        const dead = createAlreadyDeadPty(errnoCode);
        vi.mocked(pty.spawn).mockReturnValue(dead.mockPty as unknown as pty.IPty);

        const freshManager = new SessionManager();
        const session = await freshManager.spawn({ taskId: `task-kill-dead-${errnoCode}`, command: '', cwd: tmpDir });

        let settled = false;
        const suspendPromise = freshManager.suspend(session.id).then(() => { settled = true; });

        await vi.advanceTimersByTimeAsync(1500);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1500);
        await suspendPromise;
        expect(settled).toBe(true);

        freshManager.killAll();
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 15. attachSession dispatch contract
// ---------------------------------------------------------------------------

describe('attachSession dispatch contract', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnWithAdapter(
    taskId: string,
    adapter: import('../../src/shared/types').AgentParser & {
      attachSession?(context: import('../../src/shared/types').SessionContext): import('../../src/shared/types').SessionAttachment | void;
    },
  ) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId,
      projectId: 'project-attach-test',
      command: '',
      cwd: tmpDir,
      agentParser: adapter as unknown as Parameters<typeof manager.spawn>[0]['agentParser'],
    });
    return { session, ...mock };
  }

  it('calls attachSession with a SessionContext whose sessionId matches the spawned session', async () => {
    const capturedContexts: import('../../src/shared/types').SessionContext[] = [];

    const adapter = {
      ...claudeAdapter,
      attachSession(context: import('../../src/shared/types').SessionContext) {
        capturedContexts.push(context);
        return { dispose: vi.fn() };
      },
    };

    const { session } = await spawnWithAdapter('task-attach-context', adapter);

    expect(capturedContexts).toHaveLength(1);
    expect(capturedContexts[0].sessionId).toBe(session.id);
    expect(typeof capturedContexts[0].applyUsage).toBe('function');
  });

  it('stores the returned attachment on the session (dispose called when session exits via onExit)', async () => {
    const disposeSpy = vi.fn();

    const adapter = {
      ...claudeAdapter,
      attachSession() {
        return { dispose: disposeSpy };
      },
    };

    const { triggerExit } = await spawnWithAdapter('task-attach-dispose-exit', adapter);

    expect(disposeSpy).not.toHaveBeenCalled();

    triggerExit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('applyUsage inside the context calls usageTracker.setSessionUsage and emits usage event', async () => {
    let capturedContext: import('../../src/shared/types').SessionContext | null = null;

    const adapter = {
      ...claudeAdapter,
      attachSession(context: import('../../src/shared/types').SessionContext) {
        capturedContext = context;
        return { dispose: vi.fn() };
      },
    };

    const { session } = await spawnWithAdapter('task-attach-apply-usage', adapter);

    const usageEvents: Array<{ sessionId: string; usage: Partial<import('../../src/shared/types').SessionUsage> }> = [];
    manager.on('usage', (sessionId: string, usage: import('../../src/shared/types').SessionUsage) => {
      usageEvents.push({ sessionId, usage });
    });

    expect(capturedContext).not.toBeNull();

    capturedContext!.applyUsage({ model: { id: 'cursor-small', displayName: 'Cursor Small' } });

    // SessionTelemetry.setSessionUsage triggers the onUsageChange callback which emits 'usage'
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(usageEvents.some((e) => e.sessionId === session.id)).toBe(true);
    const usageCache = manager.getUsageCache();
    expect(usageCache[session.id]?.model?.id).toBe('cursor-small');
  });

  it('applyUsage is a no-op once the session has been removed (torn-down guard)', async () => {
    let capturedContext: import('../../src/shared/types').SessionContext | null = null;

    const adapter = {
      ...claudeAdapter,
      attachSession(context: import('../../src/shared/types').SessionContext) {
        capturedContext = context;
        return { dispose: vi.fn() };
      },
    };

    const { session } = await spawnWithAdapter('task-attach-noop-after-remove', adapter);

    manager.remove(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // This should not throw and should not write to any tracker
    expect(() => capturedContext!.applyUsage({ model: { id: 'zombie', displayName: 'Zombie' } })).not.toThrow();

    // Session is gone - usage cache entry must not exist
    expect(manager.getUsageCache()['zombie']).toBeUndefined();
  });

  it('adapterAttachment.dispose called on remove()', async () => {
    const disposeSpy = vi.fn();

    const adapter = {
      ...claudeAdapter,
      attachSession() {
        return { dispose: disposeSpy };
      },
    };

    const { session } = await spawnWithAdapter('task-attach-dispose-remove', adapter);

    expect(disposeSpy).not.toHaveBeenCalled();

    manager.remove(session.id);

    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('adapterAttachment.dispose called on respawn (replace-existing path) before second attachSession fires', async () => {
    const callOrder: string[] = [];
    const disposeFirstSpy = vi.fn(() => { callOrder.push('dispose-first'); });

    let attachCallCount = 0;
    const adapter = {
      ...claudeAdapter,
      attachSession() {
        attachCallCount++;
        if (attachCallCount === 1) {
          callOrder.push('attach-first');
          return { dispose: disposeFirstSpy };
        }
        callOrder.push('attach-second');
        return { dispose: vi.fn() };
      },
    };

    // First spawn
    const { session: firstSession } = await spawnWithAdapter('task-attach-respawn', adapter);
    expect(firstSession.taskId).toBe('task-attach-respawn');
    expect(attachCallCount).toBe(1);

    // Respawn (same taskId, triggers replace-existing path)
    const mock2 = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock2.mockPty as unknown as pty.IPty);
    await manager.spawn({
      taskId: 'task-attach-respawn',
      projectId: 'project-attach-test',
      command: '',
      cwd: tmpDir,
      agentParser: adapter as unknown as Parameters<typeof manager.spawn>[0]['agentParser'],
    });

    expect(attachCallCount).toBe(2);
    // dispose must have been called before the second attachSession fires
    const disposeIdx = callOrder.indexOf('dispose-first');
    const attachSecondIdx = callOrder.indexOf('attach-second');
    expect(disposeFirstSpy).toHaveBeenCalledTimes(1);
    expect(disposeIdx).toBeLessThan(attachSecondIdx);
  });

  it('adapter WITHOUT attachSession method spawns without error (optional-chain regression guard)', async () => {
    // Use a minimal adapter that explicitly has no attachSession property
    const adapterWithoutAttach = {
      ...claudeAdapter,
      attachSession: undefined,
    };

    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    let spawnError: unknown = null;
    try {
      await manager.spawn({
        taskId: 'task-no-attach',
        projectId: 'project-no-attach',
        command: '',
        cwd: tmpDir,
        agentParser: adapterWithoutAttach as unknown as Parameters<typeof manager.spawn>[0]['agentParser'],
      });
    } catch (error) {
      spawnError = error;
    }

    expect(spawnError).toBeNull();
    // Session should be running
    const sessions = manager.listSessions();
    const spawnedSession = sessions.find((s) => s.taskId === 'task-no-attach');
    expect(spawnedSession?.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// 15b. getFirstOutputCache() wrapper
//
// Contract:
//  - Empty object when no session has emitted first output.
//  - { [sessionId]: true } for every session that has produced first output.
//  - Reflects remove(): a removed session no longer appears.
// ---------------------------------------------------------------------------

describe('getFirstOutputCache', () => {
  let manager: SessionManager;
  // Track sessions that need cleanup in afterEach.
  const spawnedIds: string[] = [];

  beforeEach(() => {
    manager = new SessionManager();
    spawnedIds.length = 0;
  });

  afterEach(async () => {
    // Kill any lingering PTYs created during the test.
    for (const sessionId of spawnedIds) {
      manager.kill(sessionId);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('returns an empty object when no session has emitted first output', () => {
    expect(manager.getFirstOutputCache()).toEqual({});
  });

  it('includes a session ID once the session emits a qualifying PTY chunk', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-first-output-1',
      command: '',
      cwd: tmpDir,
    });
    spawnedIds.push(session.id);

    // Before any data - not in cache.
    expect(manager.getFirstOutputCache()[session.id]).toBeUndefined();

    // Feed a qualifying chunk (non-empty, no custom detector).
    mock.feedData('hello from PTY');

    // Allow the 16ms flush debounce to fire.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const cache = manager.getFirstOutputCache();
    expect(cache[session.id]).toBe(true);
    expect(Object.keys(cache)).toEqual([session.id]);
  });

  it('returns true for each of multiple sessions that have emitted', async () => {
    const mock1 = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock1.mockPty as unknown as pty.IPty);
    const session1 = await manager.spawn({
      taskId: 'task-first-output-multi-1',
      command: '',
      cwd: tmpDir,
    });
    spawnedIds.push(session1.id);

    const mock2 = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock2.mockPty as unknown as pty.IPty);
    const session2 = await manager.spawn({
      taskId: 'task-first-output-multi-2',
      command: '',
      cwd: tmpDir,
    });
    spawnedIds.push(session2.id);

    mock1.feedData('output-from-session-1');
    mock2.feedData('output-from-session-2');

    await new Promise((resolve) => setTimeout(resolve, 50));

    const cache = manager.getFirstOutputCache();
    expect(cache[session1.id]).toBe(true);
    expect(cache[session2.id]).toBe(true);
    expect(Object.keys(cache).sort()).toEqual([session1.id, session2.id].sort());
  });

  it('keeps a resumed session marked resuming after its first output', async () => {
    // The card and the context bar label their spinner from this flag until the model name
    // lands. Clearing it at first output flipped a resumed card to "Starting agent...", which
    // reads as the resume having failed; the flag means "spawned as a resume" for the session's
    // whole life, and first output is not a reason to push the row again.
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-first-output-resumed',
      command: '',
      cwd: tmpDir,
      resuming: true,
    });
    spawnedIds.push(session.id);
    const changed: string[] = [];
    manager.on('session-changed', (changedSessionId: string) => { changed.push(changedSessionId); });

    mock.feedData('resumed transcript repaint');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(manager.getFirstOutputCache()[session.id]).toBe(true);
    expect(manager.getSession(session.id)?.resuming).toBe(true);
    expect(changed).not.toContain(session.id);
  });

  it('removes a session from the cache after remove() is called', async () => {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({
      taskId: 'task-first-output-remove',
      command: '',
      cwd: tmpDir,
    });
    // Do NOT push to spawnedIds: we call remove() explicitly in the test.

    mock.feedData('data');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(manager.getFirstOutputCache()[session.id]).toBe(true);

    manager.remove(session.id);

    expect(manager.getFirstOutputCache()[session.id]).toBeUndefined();
    expect(manager.getFirstOutputCache()).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// 16. findLiveSessionByTaskId delegate
// ---------------------------------------------------------------------------

describe('findLiveSessionByTaskId delegate', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('forwards the call to the registry and passes through the return value', async () => {
    // Spawn a running session so the registry has a live entry for the task.
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);

    const session = await manager.spawn({
      taskId: 'task-delegate-live',
      command: '',
      cwd: tmpDir,
    });

    // The delegate must return the same session DTO as querying by id directly.
    const result = manager.findLiveSessionByTaskId('task-delegate-live');

    expect(result).toBeDefined();
    expect(result!.id).toBe(session.id);
    expect(result!.taskId).toBe('task-delegate-live');
    expect(result!.status).toBe('running');
    // Confirm the DTO does not expose internal ManagedSession fields.
    expect('pty' in result!).toBe(false);
  });

  it('returns undefined when no live session exists for the taskId', () => {
    // Empty registry - delegate must pass through undefined without throwing.
    const result = manager.findLiveSessionByTaskId('task-delegate-missing');
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 17. Per-renderer focus scoping (setFocusedSessions / clearFocusedSessionsFor)
// ---------------------------------------------------------------------------

describe('Per-renderer focus scoping', () => {
  // More than one renderer can publish a focused-session set (the main window
  // via useFocusedSessionsSync, a detached Agent Monitor window publishing its
  // own). setFocusedSessions and clearFocusedSessionsFor must only release
  // backpressure accounting for sessions the CALLING renderer actually
  // affected - never another renderer's sessions, and never a session another
  // renderer still has focused. Both used to be blanket operations
  // (`backpressure.reset()` / an unconditional release loop) that were safe
  // only with a single publisher.
  let manager: SessionManager;
  let spawnedSessionIds: string[] = [];

  beforeEach(() => {
    manager = new SessionManager();
    spawnedSessionIds = [];
  });

  afterEach(async () => {
    manager.killAll();
    spawnedSessionIds = [];
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId, command: '', cwd: tmpDir });
    spawnedSessionIds.push(session.id);
    return { session, ...mock };
  }

  /** Bytes emitted-but-unacknowledged for a session, via the public pipeline-stats seam. */
  async function inFlightBytesFor(sessionId: string): Promise<number> {
    const stats = await manager.getPipelineStats();
    return stats.find((row) => row.sessionId === sessionId)?.inFlightBytes ?? 0;
  }

  it('setFocusedSessions releases only the calling renderer\'s own affected sessions', async () => {
    const RENDERER_1 = 1;
    const RENDERER_2 = 2;
    const { session: sessionA, feedData: feedA } = await spawnSession('task-scope-a');
    const { session: sessionB, feedData: feedB } = await spawnSession('task-scope-b');
    // Each renderer holds its port before it publishes focus, as the preload
    // asks for one at load: output no port takes is never counted in flight.
    manager.attachRendererPort(RENDERER_1, createFakeRendererPort().port);
    manager.attachRendererPort(RENDERER_2, createFakeRendererPort().port);

    manager.setFocusedSessions([sessionA.id], RENDERER_1);
    manager.setFocusedSessions([sessionB.id], RENDERER_2);

    feedA('hello-a');
    feedB('hello-b');
    // Let the 16ms flush window land both emissions before reading inFlight.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Sanity: both sessions actually accumulated in-flight accounting, or the
    // assertions below would pass vacuously.
    expect(await inFlightBytesFor(sessionA.id)).toBeGreaterThan(0);
    expect(await inFlightBytesFor(sessionB.id)).toBeGreaterThan(0);

    // Renderer 2 changes its OWN focus away from session B. Session B was in
    // renderer 2's affected set (previous ∪ new), so it is released. Session A
    // was never in renderer 2's set and must be left alone.
    manager.setFocusedSessions([], RENDERER_2);

    expect(await inFlightBytesFor(sessionB.id)).toBe(0);
    expect(await inFlightBytesFor(sessionA.id)).toBeGreaterThan(0);
  });

  it('clearFocusedSessionsFor releases only sessions no other renderer still has focused', async () => {
    const RENDERER_1 = 1;
    const RENDERER_2 = 2;
    const { session: sessionA, feedData: feedA } = await spawnSession('task-scope-c');
    const { session: sessionB, feedData: feedB } = await spawnSession('task-scope-d');
    manager.attachRendererPort(RENDERER_1, createFakeRendererPort().port);
    manager.attachRendererPort(RENDERER_2, createFakeRendererPort().port);

    // Renderer 1 has both sessions visible; renderer 2 also has session B
    // (e.g. the same terminal shown in a detached monitor window).
    manager.setFocusedSessions([sessionA.id, sessionB.id], RENDERER_1);
    manager.setFocusedSessions([sessionB.id], RENDERER_2);

    feedA('hello-a');
    feedB('hello-b');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await inFlightBytesFor(sessionA.id)).toBeGreaterThan(0);
    expect(await inFlightBytesFor(sessionB.id)).toBeGreaterThan(0);

    // Renderer 1's window closes. Session A had no other consumer, so its
    // accounting is released. Session B is still held by renderer 2 and must
    // keep its in-flight accounting intact.
    manager.clearFocusedSessionsFor(RENDERER_1);

    expect(await inFlightBytesFor(sessionA.id)).toBe(0);
    expect(await inFlightBytesFor(sessionB.id)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Resting grid: a session nobody is showing goes to the resting grid
// ---------------------------------------------------------------------------

describe('Resting grid restore', () => {
  // Every surface fits the ONE PTY grid to its own box, and the bottom panel is
  // a wide short strip - so a session last shown there was left at 306x14 and
  // nothing ever gave it back. The agent kept working in a 14-row window, and a
  // paired phone (which mirrors the grid 1:1) could not fill its screen from 14
  // rows no matter what it did locally.
  let manager: SessionManager;
  let spawnedSessionIds: string[] = [];
  // The bottom panel's real geometry, measured live on a 2154px-wide window.
  const PANEL_COLS = 306;
  const PANEL_ROWS = 14;
  // The probe stands in for the mobile bridge (production registers it in
  // attachContext): the guard registry's armed entries and the read-stream
  // subscriptions. Default: no holds, every session watched - the park is a
  // mobile feature and fires only for sessions a phone streams, so tests of
  // the park itself need a watcher.
  let mobileSizeHolds: Set<string>;
  let mobileStreamWatchers: Set<string> | 'all';

  beforeEach(() => {
    // 10ms rather than the production second: what is under test is the
    // debounce, not its length.
    manager = new SessionManager({ restingGridDelayMs: 10 });
    spawnedSessionIds = [];
    mobileSizeHolds = new Set();
    mobileStreamWatchers = 'all';
    manager.setMobileTerminalProbe({
      isSizeHeld: (sessionId) => mobileSizeHolds.has(sessionId),
      hasStreamSubscriber: (sessionId) => mobileStreamWatchers === 'all' || mobileStreamWatchers.has(sessionId),
    });
  });

  afterEach(async () => {
    manager.killAll();
    spawnedSessionIds = [];
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId, command: '', cwd: tmpDir });
    spawnedSessionIds.push(session.id);
    return { session, ...mock };
  }

  /** Wait past the (shrunk) debounce. */
  const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 40));

  /**
   * Acquire the panel's strip grid the only way it can be acquired now: with
   * no phone streaming. The floor policy makes resize() refuse a sub-floor
   * desktop grid while a phone streams, so every "session left at the strip"
   * scenario begins before the phone subscribed.
   */
  function grabPanelGridUnwatched(sessionId: string): void {
    const previousWatchers = mobileStreamWatchers;
    mobileStreamWatchers = new Set();
    manager.resize(sessionId, PANEL_COLS, PANEL_ROWS);
    mobileStreamWatchers = previousWatchers;
  }

  // The resting grid is DETAIL-shaped (210x48), deliberately not the 120x30
  // spawn default: the phone mirrors it 1:1, and the desktop-sized layout
  // proved more readable there than any phone-fitted grid.
  const REST_COLS = 210;
  const REST_ROWS = 48;

  it('parks a session at the resting grid once no renderer shows it', async () => {
    const { session, mockPty } = await spawnSession('task-rest-a');
    manager.setFocusedSessions([session.id]);
    grabPanelGridUnwatched(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);

    manager.setFocusedSessions([]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  it('leaves a session another window still shows alone', async () => {
    const { session, mockPty } = await spawnSession('task-rest-b');
    manager.setFocusedSessions([session.id], 1);
    manager.setFocusedSessions([session.id], 2);
    grabPanelGridUnwatched(session.id);

    manager.setFocusedSessions([], 1);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  it('is cancelled by a surface switch inside the delay', async () => {
    const { session, mockPty } = await spawnSession('task-rest-c');
    manager.setFocusedSessions([session.id]);
    grabPanelGridUnwatched(session.id);

    // Dispose then mount elsewhere: the session blinks out of the focused set
    // and straight back in. Reshaping the PTY in that gap would add two
    // reflows to every switch.
    manager.setFocusedSessions([]);
    manager.setFocusedSessions([session.id]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  it('never takes back a grid a phone is holding', async () => {
    const { session, mockPty } = await spawnSession('task-rest-d');
    manager.setFocusedSessions([session.id]);
    // The interactive-terminal handler arms the guard BEFORE resizing; the
    // probe's hold entry is that guard.
    mobileSizeHolds.add(session.id);
    manager.resize(session.id, 80, 40, 'mobile');

    manager.setFocusedSessions([]);
    await settle();

    // The phone owns the grid until it releases (interactive-terminal
    // release-size), which restores the desktop's own dimensions.
    expect([mockPty.cols, mockPty.rows]).toEqual([80, 40]);
  });

  /**
   * The hold must be read from the guard registry, never inferred from who
   * resized last: contention is latest-writer-wins for the GRID, but the
   * guard stays armed until the phone releases, and a desktop resize in
   * between makes the desktop the last writer while the phone still holds.
   */
  it('honors a phone hold even after a desktop resize made itself the last writer', async () => {
    const { session, mockPty } = await spawnSession('task-rest-hold-vs-writer');
    manager.setFocusedSessions([session.id]);
    mobileSizeHolds.add(session.id);
    manager.resize(session.id, 80, 40, 'mobile');
    // Desktop wins the grid (an above-floor grid, so the floor policy lets it
    // through); the guard stays armed.
    manager.resize(session.id, 190, 50);

    manager.setFocusedSessions([]);
    await settle();

    // A last-writer heuristic parks here, reshaping the PTY out from under
    // the still-holding phone.
    expect([mockPty.cols, mockPty.rows]).toEqual([190, 50]);
  });

  /**
   * The park goes through resize() for the buffer settle, the activity
   * suppression, and the pty-resize emit - but it must NOT record itself as
   * the desktop's grid, or a phone's later release-size "restores" to the
   * park instead of the real desktop geometry (observed live on three
   * sessions: parked PTYs reporting 120x30 as their desktop dims).
   */
  it('parks without recording itself as the desktop grid', async () => {
    const { session, mockPty } = await spawnSession('task-rest-restore-target');
    manager.setFocusedSessions([session.id]);
    grabPanelGridUnwatched(session.id);

    manager.setFocusedSessions([]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
  });

  /**
   * The park is a MOBILE feature (it normalizes the resting grid so a phone
   * does not mirror a strip): a session no phone streams must never pay its
   * SIGWINCH + reflow + repaint.
   */
  it('never parks a session no phone is streaming', async () => {
    const { session, mockPty } = await spawnSession('task-rest-no-watcher');
    mobileStreamWatchers = new Set();
    manager.setFocusedSessions([session.id]);
    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    manager.setFocusedSessions([]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  /** An unpaired desktop (no bridge ever attached) is untouched by the park. */
  it('never parks when no mobile bridge ever attached', async () => {
    const unpairedManager = new SessionManager({ restingGridDelayMs: 10 });
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await unpairedManager.spawn({ taskId: 'task-rest-unpaired', command: '', cwd: tmpDir });
    unpairedManager.setFocusedSessions([session.id]);
    unpairedManager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    unpairedManager.setFocusedSessions([]);
    await settle();

    expect([mock.mockPty.cols, mock.mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
    unpairedManager.killAll();
  });

  /**
   * The full phone visit, end to end: hold blocks the park, release restores
   * the real desktop grid, and the re-park (requested by the guard teardown
   * in production) returns the session to the resting grid so the NEXT phone
   * visit finds park dims again.
   */
  it('re-parks after the phone releases its hold', async () => {
    const { session, mockPty } = await spawnSession('task-rest-release');
    manager.setFocusedSessions([session.id]);
    grabPanelGridUnwatched(session.id);
    mobileSizeHolds.add(session.id);
    manager.resize(session.id, 80, 40, 'mobile');

    manager.setFocusedSessions([]);
    await settle();
    expect([mockPty.cols, mockPty.rows]).toEqual([80, 40]);

    // The guard teardown: drop the hold, restore desktop dims, re-run the
    // park decision (terminal-size-guard.ts does exactly this sequence).
    // The restore target is the sub-floor strip and the phone is still
    // STREAMING, so the floor policy refuses the restore itself - the
    // reconsider then parks the unheld session either way.
    mobileSizeHolds.delete(session.id);
    const restore = manager.getLastDesktopDimensions(session.id);
    expect(restore).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);
    manager.reconsiderRestingGridAfterMobileRelease(session.id);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * A phone subscribing to a session that went unheld BEFORE the phone was
   * watching (or before pairing existed) must not inherit the strip: the
   * read-stream handler parks immediately - no debounce - so the one seed it
   * builds next already carries the resting grid. A desktop surface holding
   * a USABLE grid is respected; a surface holding a sub-floor strip is not
   * (user decision 2026-08-02): the phone would otherwise be stuck in a
   * sliver view with no recovery available away from the desk, so the
   * subscribe-time park overrides that hold and the panel renders the
   * resting grid clipped instead.
   */
  it('parks immediately for a subscribing phone, overriding only a sub-floor hold', async () => {
    const { session, mockPty } = await spawnSession('task-rest-subscribe');
    // A surface that sized the PTY has an xterm mounted: that is the hold.
    manager.setFocusedSessions([session.id]);
    manager.setMountedSessions([session.id]);

    // Held at a usable grid: respected, never touched.
    manager.resize(session.id, 190, 50);
    manager.parkRestingGridForMobileSubscriber(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([190, 50]);

    // Held at the panel's sub-floor strip: the rescue parks it anyway.
    grabPanelGridUnwatched(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
    manager.parkRestingGridForMobileSubscriber(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);

    // Unheld: parks as before.
    grabPanelGridUnwatched(session.id);
    manager.setFocusedSessions([]);
    manager.setMountedSessions([]);
    manager.parkRestingGridForMobileSubscriber(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * A focus claim with no xterm behind it holds no grid. A minimized pop-out
   * monitor focuses its windows' sessions without building their terminals,
   * and a detail window restored with Changes expanded keeps its claim while
   * its TerminalTab is unmounted. Neither ever sized the PTY, so it sits at
   * the 120x30 spawn default, which is above the floor and so out of reach of
   * the sub-floor override. Nothing mounted means nothing can disagree with a
   * reshape, and a surface that mounts later fits the PTY to itself anyway.
   */
  it('parks past a focus claim with no mounted terminal for a subscribing phone', async () => {
    const { session, mockPty } = await spawnSession('task-rest-focus-only');
    manager.setFocusedSessions([session.id]);

    manager.parkRestingGridForMobileSubscriber(session.id);

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  it('still treats a focus claim as a hold for the background park', async () => {
    const { session, mockPty } = await spawnSession('task-rest-focus-only-debounced');
    manager.setFocusedSessions([session.id]);

    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([120, 30]);
  });

  /**
   * A full queue hands back a `queued` placeholder with no PTY, and the task
   * row (so the phone) learns that id. The promotion keeps the id, so the
   * phone's subscription survives into the real spawn - which used to land at
   * the 120x30 default with nothing left to park it. Parking the placeholder
   * stashes the resting grid, so the PTY is BORN there: no reflow mid-boot.
   */
  it('parks a queued placeholder so its promotion spawns at the resting grid', async () => {
    manager.setMaxConcurrent(1);
    const { session: slotHolder } = await spawnSession('task-rest-queue-slot');
    manager.setFocusedSessions([slotHolder.id]);
    const queued = await manager.spawn({ taskId: 'task-rest-queued', command: '', cwd: tmpDir });
    expect(queued.status).toBe('queued');

    manager.parkRestingGridForMobileSubscriber(queued.id);
    // The seed the phone is served right now already reports the resting grid.
    expect(manager.getDimensions(queued.id)).toEqual({ cols: REST_COLS, rows: REST_ROWS });

    const gridEvents: Array<[number, number, string]> = [];
    manager.on('pty-resize', (resizedSessionId: string, cols: number, rows: number, origin: string) => {
      if (resizedSessionId === queued.id) gridEvents.push([cols, rows, origin]);
    });
    const promoted = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(promoted.mockPty as unknown as pty.IPty);
    manager.kill(slotHolder.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(manager.getSession(queued.id)?.status).toBe('running');
    // The mock reports 120x30 whatever it was spawned at, so read the spawn.
    expect(pty.spawn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cols: REST_COLS, rows: REST_ROWS }),
    );
    expect(promoted.mockPty.resize).not.toHaveBeenCalled();
    // The phone subscribed before the PTY existed, so the spawn's own grid
    // announcement is how it hears the real grid (read-stream forwards it as
    // terminal-resize). Exactly one: the post-spawn park found nothing to do.
    expect(gridEvents).toEqual([[REST_COLS, REST_ROWS, 'spawn']]);
  });

  /**
   * The phone re-subscribes with terminal:true on every cold-launch fan-out,
   * reconnect and foreground. A redundant resize would make the TUI redraw,
   * which shows on the phone as a flash, so a session already at the resting
   * grid must not even enter resize(): no PTY resize (no SIGWINCH), no
   * buffer resize, no grid event.
   */
  it('a repeat subscribe at the resting grid touches nothing', async () => {
    const { session, mockPty } = await spawnSession('task-rest-repeat-subscribe');
    manager.parkRestingGridForMobileSubscriber(session.id);
    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);

    const gridEvents: Array<[number, number]> = [];
    manager.on('pty-resize', (_sessionId: string, cols: number, rows: number) => gridEvents.push([cols, rows]));
    mockPty.resize.mockClear();
    vi.mocked(traceTerminal).mockClear();

    manager.parkRestingGridForMobileSubscriber(session.id);
    // A focus claim with nothing mounted is overridden, and still a no-op.
    manager.setFocusedSessions([session.id]);
    manager.parkRestingGridForMobileSubscriber(session.id);
    manager.setFocusedSessions([]);
    await settle();
    manager.parkRestingGridForMobileSubscriber(session.id);

    expect(mockPty.resize).not.toHaveBeenCalled();
    expect(gridEvents).toEqual([]);
    const resizeTraces = vi.mocked(traceTerminal).mock.calls
      .filter(([tracedSessionId, event]) => tracedSessionId === session.id && String(event).startsWith('resize'));
    expect(resizeTraces).toEqual([]);
  });

  it('leaves a suspended row alone: its resume spawns under a new id', async () => {
    const { session } = await spawnSession('task-rest-suspended');
    await manager.suspend(session.id);

    manager.parkRestingGridForMobileSubscriber(session.id);

    expect(manager.getDimensions(session.id)).toEqual({ cols: 120, rows: 30 });
  });

  /**
   * Nothing re-ran the park decision when a PTY came up, so a session a phone
   * streams from before its PTY exists depended on some later focus or mount
   * change to ever be parked.
   */
  it('parks a PTY that comes up unheld while a phone streams it', async () => {
    const { mockPty } = await spawnSession('task-rest-born-unheld');

    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * The park is a grid the PTY really has, and the surface or phone that shows
   * the session next meets its successor, which gets a new id. Starting that
   * successor at the parked grid means a phone still streaming the task finds
   * the resting grid in place with no park mid-boot (and agrees with what
   * persistPtyGrid records, which counts a park too). Remembering only desktop
   * resizes would hand the successor the pre-park spawn grid instead.
   */
  it('starts a respawn at the resting grid its predecessor was parked at', async () => {
    const { session, mockPty } = await spawnSession('task-rest-respawn-parked');
    await settle();
    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
    await manager.suspend(session.id);

    const successorMock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(successorMock.mockPty as unknown as pty.IPty);
    const successor = await manager.spawn({ taskId: 'task-rest-respawn-parked', command: '', cwd: tmpDir, resuming: true });
    spawnedSessionIds.push(successor.id);

    expect(successor.id).not.toBe(session.id);
    // The mock reports 120x30 whatever it was spawned at, so read the spawn.
    // Compared as a bare grid: a failed toHaveBeenCalledWith would print the
    // whole spawn environment.
    const spawnCalls = vi.mocked(pty.spawn).mock.calls;
    const spawnOptions = spawnCalls[spawnCalls.length - 1][2] as { cols: number; rows: number };
    expect([spawnOptions.cols, spawnOptions.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * A resume mints a new id and drops the replaced row, so a grid stashed or
   * recorded under the old id is never read again. It used to stay in the
   * maps for the life of the app.
   */
  it('drops the grids kept for a row a new-id respawn replaces', async () => {
    const { session } = await spawnSession('task-rest-sibling');
    mobileStreamWatchers = new Set();
    await manager.suspend(session.id);
    manager.resize(session.id, 190, 40);
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: 190, rows: 40 });

    const successorMock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(successorMock.mockPty as unknown as pty.IPty);
    const successor = await manager.spawn({ taskId: 'task-rest-sibling', command: '', cwd: tmpDir, resuming: true });
    expect(successor.id).not.toBe(session.id);

    expect(manager.getLastDesktopDimensions(session.id)).toBeNull();
    // Nothing is left for a later spawn under the old id to inherit. The
    // successor is killed first so it hands no grid on either (see
    // 'Respawn grid'), which leaves the old id's stash as the only source.
    manager.kill(successor.id);
    const laterMock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(laterMock.mockPty as unknown as pty.IPty);
    await manager.spawn({ id: session.id, taskId: 'task-rest-sibling', command: '', cwd: tmpDir });
    expect(pty.spawn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cols: 120, rows: 30 }),
    );
  });

  it('a size-guard hold blocks even the subscribe-time rescue', async () => {
    const { session, mockPty } = await spawnSession('task-rest-subscribe-guard');
    manager.setFocusedSessions([session.id]);
    // A mobile-origin resize is not floor-gated (the phone asked for it), so
    // a sub-floor phone grid with the guard armed is reachable.
    mobileSizeHolds.add(session.id);
    manager.resize(session.id, 80, 10, 'mobile');

    manager.parkRestingGridForMobileSubscriber(session.id);

    expect([mockPty.cols, mockPty.rows]).toEqual([80, 10]);
  });

  it('does not resize a session already at the resting grid', async () => {
    const { session, mockPty } = await spawnSession('task-rest-e');
    manager.setFocusedSessions([session.id]);
    manager.resize(session.id, REST_COLS, REST_ROWS);
    mockPty.resize.mockClear();

    manager.setFocusedSessions([]);
    await settle();

    // No reflow, no repaint, no settle to pay on the next open.
    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  /**
   * The case that makes focus alone the WRONG signal. A parked terminal
   * (Backlog view, or a window occluded by a maximized one) is unfocused but
   * still mounted at its own grid, and it will never re-send that grid - xterm
   * emits a resize only when its OWN size changes. Reshaping the PTY under it
   * leaves the two permanently disagreeing, and the reveal (which deliberately
   * skips the resize, having assumed the PTY could not have moved) would then
   * replay a frame drawn for the wrong grid.
   */
  it('leaves a parked-but-mounted terminal\'s grid alone', async () => {
    const { session, mockPty } = await spawnSession('task-rest-parked');
    manager.setFocusedSessions([session.id]);
    manager.setMountedSessions([session.id]);
    grabPanelGridUnwatched(session.id);

    // Board -> Backlog: the terminal parks. Unfocused, still mounted.
    manager.setFocusedSessions([]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  it('parks once the last terminal holding the grid unmounts', async () => {
    const { session, mockPty } = await spawnSession('task-rest-unmount');
    manager.setFocusedSessions([session.id]);
    manager.setMountedSessions([session.id]);
    grabPanelGridUnwatched(session.id);
    manager.setFocusedSessions([]);
    await settle();
    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);

    // The pane unmounts: nothing holds the grid now.
    manager.setMountedSessions([]);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  it('keeps a grid another window still has mounted', async () => {
    const { session, mockPty } = await spawnSession('task-rest-two-windows');
    manager.setFocusedSessions([session.id], 1);
    manager.setMountedSessions([session.id], 1);
    manager.setMountedSessions([session.id], 2);
    grabPanelGridUnwatched(session.id);

    manager.setFocusedSessions([], 1);
    manager.setMountedSessions([], 1);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  it('parks the sessions of a window that closes', async () => {
    const { session, mockPty } = await spawnSession('task-rest-f');
    manager.setFocusedSessions([session.id], 7);
    manager.setMountedSessions([session.id], 7);
    grabPanelGridUnwatched(session.id);

    // The window is gone: both its focused and its mounted claims die with it.
    manager.clearFocusedSessionsFor(7);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * The floor policy itself (user decision 2026-08-02): while a phone streams
   * a session, a desktop-origin resize below MOBILE_USABLE_MIN_ROWS is
   * refused outright - the phone mirrors the grid 1:1 and cannot make a
   * strip taller, so the panel's ~14-row grab must never reach it. The
   * refusal is invisible to an unpaired desktop and to any usable grid.
   */
  it('refuses a sub-floor desktop resize while a phone streams the session', async () => {
    const { session, mockPty } = await spawnSession('task-floor-refuse');
    manager.setFocusedSessions([session.id]);
    const resizes: Array<[number, number]> = [];
    manager.on('pty-resize', (_sessionId: string, cols: number, rows: number) => resizes.push([cols, rows]));
    mockPty.resize.mockClear();

    const result = manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    // `refused` marks the one outcome where main deliberately HOLDS the grid
    // against the caller. The echo re-assert (width-drift self-heal) reads it
    // to stop after a single refused IPC instead of retrying to its cap, and
    // `held` names the grid kept, which the refused terminal conforms to
    // (useTerminal's conformToHeldGrid); every other early return stays the
    // bare { colsChanged: false }.
    expect(result).toEqual({ colsChanged: false, refused: true, held: { cols: 120, rows: 30 } });
    expect(mockPty.resize).not.toHaveBeenCalled();
    expect(resizes).toEqual([]);
    expect([mockPty.cols, mockPty.rows]).toEqual([120, 30]);
    // The refused grid still records what the desktop WANTED, so a later
    // restore (phone gone, panel still up) has the right target.
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
  });

  it('lets the same sub-floor resize through when no phone streams', async () => {
    const { session, mockPty } = await spawnSession('task-floor-unwatched');
    manager.setFocusedSessions([session.id]);
    mobileStreamWatchers = new Set();

    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    expect([mockPty.cols, mockPty.rows]).toEqual([PANEL_COLS, PANEL_ROWS]);
  });

  it('lets an above-floor desktop resize through while a phone streams', async () => {
    const { session, mockPty } = await spawnSession('task-floor-above');
    manager.setFocusedSessions([session.id]);

    manager.resize(session.id, 150, 35);

    expect([mockPty.cols, mockPty.rows]).toEqual([150, 35]);
  });

  /**
   * A REFUSED resize must not eat a pending park: resize() cancels the
   * debounced restore up front on the assumption the resize will be honored,
   * and without a reschedule in the refusal branch a sub-floor session whose
   * rescue was mid-debounce would strand on the sliver.
   */
  it('a refused resize re-arms a pending park instead of consuming it', async () => {
    const { session, mockPty } = await spawnSession('task-floor-rearm');
    manager.setFocusedSessions([session.id]);
    grabPanelGridUnwatched(session.id);
    manager.setFocusedSessions([]);

    // The debounced park is now pending. A trailing desktop-origin sub-floor
    // resize (a stale in-flight panel fit) is refused - and must reschedule.
    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);
    await settle();

    expect([mockPty.cols, mockPty.rows]).toEqual([REST_COLS, REST_ROWS]);
  });

  /**
   * The floor applies to the pre-spawn stash too: a sub-floor desktop fit
   * landing while the PTY is down (mid-suspend, pre-respawn) would otherwise
   * respawn the session at the strip while a phone streams it.
   */
  it('does not stash a sub-floor desktop grid for a suspended session a phone streams', async () => {
    const { session } = await spawnSession('task-floor-stash');
    await manager.suspend(session.id);

    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    // The stash was skipped (dimensions fall back to the spawn default), but
    // the desktop's INTENT is still the restore target.
    expect(manager.getDimensions(session.id)).toEqual({ cols: 120, rows: 30 });
    expect(manager.getLastDesktopDimensions(session.id)).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
  });

  it('still stashes a sub-floor grid for a suspended session when no phone streams', async () => {
    const { session } = await spawnSession('task-floor-stash-unwatched');
    await manager.suspend(session.id);
    mobileStreamWatchers = new Set();

    manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    expect(manager.getDimensions(session.id)).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
  });

  /**
   * The pre-spawn stash is a deferral, not a refusal: the PTY does not exist,
   * so nothing was held AGAINST the caller and nothing changed that could
   * echo. `refused` must stay reserved for the floor's deliberate hold, or the
   * echo re-assert would burn its budget on a session that is merely
   * mid-respawn.
   */
  it('a stashed resize neither emits pty-resize nor reports refused', async () => {
    const { session } = await spawnSession('task-floor-stash-shape');
    await manager.suspend(session.id);
    mobileStreamWatchers = new Set();

    const resizes: Array<[number, number]> = [];
    manager.on('pty-resize', (_sessionId: string, cols: number, rows: number) => resizes.push([cols, rows]));

    const result = manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    expect(result).toEqual({ colsChanged: false });
    expect(resizes).toEqual([]);
  });

  /**
   * suspend() marks the record 'suspended' BEFORE gracefulPtyShutdown
   * resolves, so the PTY stays non-null for up to ~3s of teardown. A resize
   * landing in that window must stash like any suspended-session resize:
   * reshaping the dying PTY would SIGWINCH a mid-exit agent and re-broadcast
   * a pty-resize echo that arms re-asserts on other mounted terminals during
   * teardown.
   */
  it('a resize in suspend\'s marked-but-alive window stashes instead of reshaping the dying PTY', async () => {
    const { session, mockPty } = await spawnSession('task-floor-suspend-window');
    mobileStreamWatchers = new Set();

    const resizes: Array<[number, number]> = [];
    manager.on('pty-resize', (_sessionId: string, cols: number, rows: number) => resizes.push([cols, rows]));
    mockPty.resize.mockClear();

    // Deliberately not awaited yet: the status flip is synchronous, the PTY
    // teardown is not - this is the marked-but-alive window.
    const suspendPromise = manager.suspend(session.id);
    const result = manager.resize(session.id, PANEL_COLS, PANEL_ROWS);

    expect(result).toEqual({ colsChanged: false });
    expect(mockPty.resize).not.toHaveBeenCalled();
    expect(resizes).toEqual([]);

    await suspendPromise;
    // The stash recorded the intent, so the respawn lands at the real size.
    expect(manager.getDimensions(session.id)).toEqual({ cols: PANEL_COLS, rows: PANEL_ROWS });
  });
});

// ---------------------------------------------------------------------------
// Post-boot geometry re-assert (spawn-race fix, task 573)
// ---------------------------------------------------------------------------

describe('Post-boot geometry re-assert', () => {
  // A resize applied inside the spawn window can be lost: ConPTY only delivers
  // a resize to a connected client, and the fit lands while the agent is still
  // booting behind the shell. The geometry is re-delivered as a jiggle (cols-1,
  // then cols back) via DIRECT pty.resize calls - two genuine changes nothing
  // in the chain can deduplicate, and no pty-resize broadcast that would burn
  // the renderer's echo re-assert budget or re-seed phone frames. Two triggers
  // fire it: the adapter first-output latch (which a SHELL preamble can trip -
  // pwsh 7.6 emits the cursor-hide escape Claude's detector matches - so it
  // disarms only when the output provably came from the TUI) and the stream's
  // first alt-screen entry, which nothing but the TUI can produce.
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    // No agent adapter, so ANY non-empty chunk counts as first output.
    const session = await manager.spawn({ taskId, command: '', cwd: tmpDir });
    return { session, ...mock };
  }

  async function spawnClaudeSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    // The REAL Claude adapter: its detectFirstOutput matches the cursor-hide
    // escape, which pwsh 7.6's shell preamble also carries - the collision
    // the preamble-ordering tests below pin.
    const session = await manager.spawn({
      taskId,
      command: '',
      cwd: tmpDir,
      agentParser: claudeAdapter,
    });
    return { session, ...mock };
  }

  /** Wait past the buffer manager's 16ms flush that feeds the first-output latch. */
  const settleFlush = () => new Promise((resolve) => setTimeout(resolve, 40));

  it('re-delivers the geometry as a jiggle on first output, without broadcasting', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert');

    manager.resize(session.id, 306, 48);
    expect(mockPty.resize.mock.calls).toEqual([[306, 48]]);
    mockPty.resize.mockClear();

    // Attached AFTER the arming resize so only post-first-output emissions count.
    const broadcasts: unknown[] = [];
    manager.on('pty-resize', (...args: unknown[]) => broadcasts.push(args));

    feedData('agent output');
    await settleFlush();

    expect(mockPty.resize.mock.calls).toEqual([[305, 48], [306, 48]]);
    expect(broadcasts).toEqual([]);
  });

  it('fires at most once: later output does not re-jiggle', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-once');

    manager.resize(session.id, 306, 48);
    mockPty.resize.mockClear();
    feedData('first output');
    await settleFlush();
    expect(mockPty.resize.mock.calls).toEqual([[305, 48], [306, 48]]);

    mockPty.resize.mockClear();
    feedData('more output');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  it('does not fire when no resize was applied before first output', async () => {
    const { mockPty, feedData } = await spawnSession('task-reassert-none');

    feedData('agent output');
    await settleFlush();

    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  it('a same-dims (noop) resize does not arm it', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-noop');

    // Matches the 120x30 spawn grid, so resize() short-circuits before
    // pty.resize and never arms.
    manager.resize(session.id, 120, 30);
    feedData('agent output');
    await settleFlush();

    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  it('a post-first-output resize lies dormant until an alt-screen entry consumes it', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-late');

    feedData('first output');
    await settleFlush();

    // A running child observes this directly (verified live), and first-output
    // is already spent, so nothing fires on further plain output - but the
    // pre-TUI arm stays set (the stream never entered the alt buffer, so this
    // could still be a shell whose agent has not booted).
    manager.resize(session.id, 306, 48);
    expect(mockPty.resize.mock.calls).toEqual([[306, 48]]);
    mockPty.resize.mockClear();

    feedData('more output');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();

    // The TUI takeover consumes the dormant arm exactly once.
    feedData('\x1b[?1049h');
    expect(mockPty.resize.mock.calls).toEqual([[305, 48], [306, 48]]);
  });

  it('arms on a pre-TUI resize even when the shell preamble already tripped first-output (task #573 live shape)', async () => {
    const { session, mockPty, feedData } = await spawnClaudeSession('task-reassert-preamble');

    // pwsh 7.6's startup preamble carries the cursor-hide escape Claude's
    // detector matches: the latch trips on SHELL bytes, ~tens of ms after
    // spawn, seconds before the agent exists.
    feedData('\x1b[?25l\x1b[2JPS preamble');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();

    // The fit resize lands after the preamble. Under the old first-output
    // arming criterion this read as post-first-output and never armed - the
    // 2026-08-30 live recurrence.
    manager.resize(session.id, 306, 19);
    expect(mockPty.resize.mock.calls).toEqual([[306, 19]]);
    mockPty.resize.mockClear();
    const broadcasts: unknown[] = [];
    manager.on('pty-resize', (...args: unknown[]) => broadcasts.push(args));

    // Plain shell output must not fire anything (first-output is spent).
    feedData('shell prompt noise\r\n');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();

    // The alt-screen entry - the one signal a shell cannot fake - fires the
    // jiggle synchronously, with no broadcast.
    feedData('\x1b[?1049h\x1b[?25l frame');
    expect(mockPty.resize.mock.calls).toEqual([[305, 19], [306, 19]]);
    expect(broadcasts).toEqual([]);

    // Disarmed: leaving and re-entering the alt buffer does not re-jiggle
    // without a new pre-TUI resize.
    mockPty.resize.mockClear();
    feedData('\x1b[?1049l\x1b[?1049h');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  it('a preamble-tripped first output jiggles but keeps the arm for the real TUI takeover', async () => {
    const { session, mockPty, feedData } = await spawnClaudeSession('task-reassert-two-stage');

    // The other race ordering: the fit lands BEFORE the preamble, so the
    // first-output trigger fires while the stream is still pre-TUI.
    manager.resize(session.id, 306, 19);
    mockPty.resize.mockClear();

    feedData('\x1b[?25l\x1b[2JPS preamble');
    await settleFlush();
    // The jiggle fires (one harmless repaint at worst) but does NOT disarm:
    // the output was not provably the TUI's, and the booting agent may still
    // miss this delivery.
    expect(mockPty.resize.mock.calls).toEqual([[305, 19], [306, 19]]);

    mockPty.resize.mockClear();
    feedData('\x1b[?1049h frame');
    expect(mockPty.resize.mock.calls).toEqual([[305, 19], [306, 19]]);
  });

  it('swallows a resize failure from a just-died ConPTY', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-throw');

    manager.resize(session.id, 306, 48);
    mockPty.resize.mockImplementation(() => {
      throw new Error('EPIPE');
    });

    feedData('agent output');
    await settleFlush();

    // No unhandled throw escaped the flush callback; the session survives.
    expect(manager.getSession(session.id)).toBeDefined();
  });

  it('swallows a resize failure on the restore leg after the jiggle leg lands', async () => {
    // Distinct from the case above: there the arming resize's own mock throws,
    // so only the FIRST (jiggle) resize call inside reassertGeometryForBootingChild
    // is ever attempted. Here the jiggle leg succeeds and only the SECOND
    // (restore) call fails - the only case that exercises the function's
    // second try/catch, which the case above cannot reach.
    const { session, mockPty, feedData } = await spawnSession('task-reassert-restore-fails');

    manager.resize(session.id, 306, 48);
    expect(mockPty.resize.mock.calls).toEqual([[306, 48]]);
    mockPty.resize.mockClear();

    // Installed AFTER the arming resize succeeds, so the flag is armed with
    // pty.cols already at 306 before the jiggle begins.
    let resizeCallCount = 0;
    mockPty.resize.mockImplementation((cols: number, rows: number) => {
      resizeCallCount++;
      if (resizeCallCount === 2) throw new Error('EPIPE');
      mockPty.cols = cols;
      mockPty.rows = rows;
    });

    feedData('agent output');
    await settleFlush();

    // Both legs were attempted: the narrow jiggle leg landed, the restore did not.
    expect(mockPty.resize.mock.calls).toEqual([[305, 48], [306, 48]]);
    // No unhandled throw escaped the flush callback; the session survives.
    expect(manager.getSession(session.id)).toBeDefined();

    // First-output is a spent one-shot, so a later plain-output chunk does
    // not retry the stranded restore (mirrors the at-most-once case above).
    mockPty.resize.mockClear();
    feedData('more output');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  it('skips the jiggle when the session was killed before the flush delivered first output', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-killed');

    manager.resize(session.id, 306, 48);
    mockPty.resize.mockClear();
    manager.kill(session.id);

    feedData('late output');
    await settleFlush();

    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  /**
   * ConPTY can deliver a single escape sequence split across two onData
   * chunks - `modeParseCarry` (pty-buffer-manager.ts) exists specifically to
   * reassemble that split before parsing modes. Every other alt-screen-enter
   * case in this file feeds `\x1b[?1049h` whole in one `feedData` call, so
   * the carry-reassembled path itself has no coverage without this test.
   */
  it('fires the alt-screen jiggle exactly once when the entry escape is split across two onData chunks', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-split-escape');

    manager.resize(session.id, 306, 48);
    expect(mockPty.resize.mock.calls).toEqual([[306, 48]]);
    mockPty.resize.mockClear();

    // Split mid-parameter: neither half alone carries a complete DECSET, so
    // only the carry-reassembled `combined` string can detect the entry.
    feedData('\x1b[?10');
    expect(mockPty.resize).not.toHaveBeenCalled();

    feedData('49h frame');
    expect(mockPty.resize.mock.calls).toEqual([[305, 48], [306, 48]]);

    // The alt-screen trigger always disarms, so further output never re-fires.
    mockPty.resize.mockClear();
    feedData('more output');
    await settleFlush();
    expect(mockPty.resize).not.toHaveBeenCalled();
  });

  /**
   * `traceTerminal` carries the forensics contract docs/architecture/sessions/output-streaming.md
   * promises ("names the trigger"), but it is otherwise unobserved anywhere
   * in this file - its `__KANGENTIC_DEV__` gate is pinned off by
   * vitest.config.mts's `define`, so the real implementation is a no-op here.
   * Spying it directly is the only way to pin which trigger fired, and that
   * `resize-applied`'s field is `preTuiReady`, not the old `preFirstOutput`.
   */
  it('records the trigger and preTuiReady fields in the trace payloads', async () => {
    const { session, mockPty, feedData } = await spawnSession('task-reassert-trace');
    const trace = vi.mocked(traceTerminal);

    manager.resize(session.id, 306, 48);
    const applied = trace.mock.calls.find(
      ([tracedSessionId, event]) => tracedSessionId === session.id && event === 'resize-applied',
    );
    expect(applied?.[2]).toMatchObject({ preTuiReady: true });
    expect(applied?.[2]).not.toHaveProperty('preFirstOutput');
    trace.mockClear();
    mockPty.resize.mockClear();

    // First-output trigger: jiggles but (not yet in the alt buffer) does not
    // disarm, so the flag survives for the alt-screen trigger below.
    feedData('first output');
    await settleFlush();
    const firstOutputReassert = trace.mock.calls.find(
      ([tracedSessionId, event]) => tracedSessionId === session.id && event === 'resize-reassert',
    );
    expect(firstOutputReassert?.[2]).toMatchObject({ trigger: 'first-output' });
    trace.mockClear();
    mockPty.resize.mockClear();

    // Alt-screen trigger: the still-armed flag fires a second, independent jiggle.
    feedData('\x1b[?1049h frame');
    const altScreenReassert = trace.mock.calls.find(
      ([tracedSessionId, event]) => tracedSessionId === session.id && event === 'resize-reassert',
    );
    expect(altScreenReassert?.[2]).toMatchObject({ trigger: 'alt-screen-enter' });
  });
});

// ---------------------------------------------------------------------------
// 18. isSessionTeardownInFlight delegate
// ---------------------------------------------------------------------------

describe('isSessionTeardownInFlight delegate', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    manager.killAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  async function spawnSession(taskId: string) {
    const mock = createMockPty();
    vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
    const session = await manager.spawn({ taskId, command: '', cwd: tmpDir });
    return { session, ...mock };
  }

  it('reads false for a freshly spawned, running session', async () => {
    const { session } = await spawnSession('task-teardown-running');

    expect(manager.isSessionTeardownInFlight(session.id)).toBe(false);
  });

  it('reads true for a session id the registry has never heard of', () => {
    expect(manager.isSessionTeardownInFlight('session-teardown-missing')).toBe(true);
  });

  it('reads true for a killed session while a still-running sibling session reads false', async () => {
    // Proves the sessionId argument is forwarded, not ignored: both sessions
    // live in the same registry, and only the killed one flips true. `kill()`
    // stamps `intentionalExit = true` synchronously, before any PTY write, so
    // no wait is needed after the call (isYoungSession is pinned to false for
    // this whole file, so kill() also takes the immediate, non-deferred path).
    const { session: killedSession } = await spawnSession('task-teardown-killed');
    const { session: runningSession } = await spawnSession('task-teardown-sibling');

    manager.kill(killedSession.id);

    expect(manager.isSessionTeardownInFlight(killedSession.id)).toBe(true);
    expect(manager.isSessionTeardownInFlight(runningSession.id)).toBe(false);
  });
});
