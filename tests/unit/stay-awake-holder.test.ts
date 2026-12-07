/**
 * Stay awake's holder (task #1241): the computer stays awake while any agent
 * session is running, and sleeps as usual otherwise.
 *
 * What a user loses if this goes: either the feature (a laptop that idle-sleeps
 * mid-run) or the opposite, a laptop that never sleeps because a paused or exited
 * session kept the hold. Runs the real holder and the real session-manager wiring
 * against a fake blocker.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { StayAwakeHolder, attachStayAwakeToSessionManager, STAY_AWAKE_LOG_LINES, type StayAwakeSessionSource } from '../../src/main/platform/stay-awake-holder';
import type { StayAwakeBlocker, StayAwakeBlockerState } from '../../src/main/platform/stay-awake-blocker';
import type { Session, SessionStatus } from '../../src/shared/types';

function fakeBlocker() {
  let state: StayAwakeBlockerState = 'none';
  const blocker: StayAwakeBlocker & { holds: number; releases: number } = {
    holds: 0,
    releases: 0,
    hold: vi.fn(() => { blocker.holds += 1; state = 'held'; }),
    release: vi.fn(() => { blocker.releases += 1; state = 'none'; }),
    state: () => state,
  };
  return blocker;
}

function makeHolder(options: { enabled?: boolean; blocker?: StayAwakeBlocker } = {}) {
  const blocker = (options.blocker ?? fakeBlocker()) as ReturnType<typeof fakeBlocker>;
  const reporter = { report: vi.fn() };
  const lines: string[] = [];
  const holder = new StayAwakeHolder({ blocker, reporter, enabled: options.enabled ?? true, log: (line) => lines.push(line) });
  return { holder, blocker, reporter, lines };
}

class FakeSessionManager extends EventEmitter implements StayAwakeSessionSource {
  sessions: Pick<Session, 'id' | 'status' | 'shellFor'>[] = [];
  listSessions() {
    return this.sessions;
  }
  change(id: string, status: SessionStatus) {
    this.emit('session-changed', id, { id, status });
  }
}

describe('StayAwakeHolder', () => {
  it('holds once while sessions run, however many', () => {
    const { holder, blocker, lines } = makeHolder();
    holder.noteSession('a', 'running');
    holder.noteSession('b', 'running');
    expect(blocker.holds).toBe(1);
    expect(holder.isHeld()).toBe(true);
    expect(lines).toEqual([STAY_AWAKE_LOG_LINES.started]);
  });

  it.each<SessionStatus>(['suspended', 'queued', 'exited'])('releases when the last running session turns %s', (status) => {
    const { holder, blocker } = makeHolder();
    holder.noteSession('a', 'running');
    holder.noteSession('b', 'running');
    holder.noteSession('a', status);
    expect(blocker.releases).toBe(0);
    holder.noteSession('b', status);
    expect(blocker.releases).toBe(1);
    expect(holder.isHeld()).toBe(false);
  });

  it('never holds for queued or suspended sessions alone', () => {
    const { holder, blocker } = makeHolder();
    holder.noteSession('a', 'queued');
    holder.noteSession('b', 'suspended');
    expect(blocker.holds).toBe(0);
  });

  it('turning the switch off releases a hold, and on takes it again while a session runs', () => {
    const { holder, blocker, lines } = makeHolder();
    holder.noteSession('a', 'running');
    holder.setEnabled(false);
    expect(blocker.releases).toBe(1);
    holder.setEnabled(true);
    expect(blocker.holds).toBe(2);
    expect(lines).toEqual([STAY_AWAKE_LOG_LINES.started, STAY_AWAKE_LOG_LINES.released, STAY_AWAKE_LOG_LINES.started]);
  });

  it('holds nothing while the switch is off', () => {
    const { holder, blocker } = makeHolder({ enabled: false });
    holder.noteSession('a', 'running');
    expect(blocker.holds).toBe(0);
  });

  it('reports a blocker that throws and keeps working', () => {
    const blocker = fakeBlocker();
    blocker.hold = vi.fn(() => { throw new Error('boom'); });
    const { holder, reporter } = makeHolder({ blocker });
    holder.noteSession('a', 'running');
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'start' } });
    holder.noteSession('a', 'exited');
    expect(blocker.release).toHaveBeenCalledTimes(1);
  });

  it('logs no started line for a hold that threw, and the later release still runs', () => {
    const blocker = fakeBlocker();
    blocker.hold = vi.fn(() => { throw new Error('boom'); });
    const { holder, reporter, lines } = makeHolder({ blocker });
    holder.noteSession('a', 'running');
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'start' } });
    expect(lines).not.toContain(STAY_AWAKE_LOG_LINES.started);
    expect(lines).toEqual([]);
    holder.noteSession('a', 'exited');
    expect(blocker.release).toHaveBeenCalledTimes(1);
  });

  it('reports a release that threw as stop and still logs the released line', () => {
    const blocker = fakeBlocker();
    blocker.release = vi.fn(() => { throw new Error('boom'); });
    const { holder, reporter, lines } = makeHolder({ blocker });
    holder.noteSession('a', 'running');
    holder.noteSession('a', 'exited');
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'stop' } });
    expect(lines).toEqual([STAY_AWAKE_LOG_LINES.started, STAY_AWAKE_LOG_LINES.released]);
  });
});

describe('attachStayAwakeToSessionManager', () => {
  it('counts sessions already running when it attaches', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    manager.sessions = [{ id: 'a', status: 'running' }, { id: 'b', status: 'suspended' }];
    attachStayAwakeToSessionManager(holder, manager);
    expect(blocker.holds).toBe(1);
  });

  it('never holds for a shell pane, which runs no agent and is never paused (#1302)', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    const shell = { id: 'shell', status: 'running' as const, shellFor: { kind: 'task' as const, taskId: 'task-1' } };
    manager.sessions = [shell];
    attachStayAwakeToSessionManager(holder, manager);
    manager.emit('session-changed', shell.id, shell);
    manager.emit('exit', 'other', 0);
    expect(blocker.holds).toBe(0);
    // An agent beside it still holds, and the shell does not keep the hold once the agent stops.
    manager.sessions = [shell, { id: 'agent', status: 'running' }];
    manager.change('agent', 'running');
    expect(blocker.holds).toBe(1);
    manager.sessions = [shell];
    manager.emit('session-removed', 'agent', { id: 'agent', status: 'exited' });
    expect(blocker.releases).toBe(1);
  });

  it('follows session-changed, and releases once an exit and a removal leave the list', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    attachStayAwakeToSessionManager(holder, manager);
    manager.sessions = [{ id: 'a', status: 'running' }, { id: 'b', status: 'running' }];
    manager.change('a', 'running');
    manager.change('b', 'running');
    expect(blocker.holds).toBe(1);
    manager.sessions = [{ id: 'a', status: 'exited' }, { id: 'b', status: 'running' }];
    manager.emit('exit', 'a', 0);
    expect(blocker.releases).toBe(0);
    manager.sessions = [{ id: 'a', status: 'exited' }];
    manager.emit('session-removed', 'b', { id: 'b', status: 'exited' });
    expect(blocker.releases).toBe(1);
  });

  it('keeps the hold through a late exit for a session the list still shows running', () => {
    // A respawn that reuses the row, or a superseded PTY's exit landing late.
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    attachStayAwakeToSessionManager(holder, manager);
    manager.sessions = [{ id: 'a', status: 'running' }];
    manager.change('a', 'running');
    manager.emit('exit', 'a', -1);
    expect(blocker.releases).toBe(0);
    expect(holder.isHeld()).toBe(true);
  });

  it('resyncs from the list when the pty host is lost', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    attachStayAwakeToSessionManager(holder, manager);
    manager.change('a', 'running');
    manager.sessions = [{ id: 'a', status: 'suspended' }];
    manager.emit('pty-host-lost', ['a']);
    expect(blocker.releases).toBe(1);
  });

  it('resyncs from the list when the pty host restarts', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    attachStayAwakeToSessionManager(holder, manager);
    expect(blocker.holds).toBe(0);
    manager.sessions = [{ id: 'a', status: 'running' }];
    manager.emit('pty-host-restarted');
    expect(blocker.holds).toBe(1);
  });

  it('stops listening after the detach, on all five events', () => {
    const { holder, blocker } = makeHolder();
    const manager = new FakeSessionManager();
    const events = ['session-changed', 'exit', 'session-removed', 'pty-host-lost', 'pty-host-restarted'];
    const detach = attachStayAwakeToSessionManager(holder, manager);
    for (const event of events) expect(manager.listenerCount(event)).toBe(1);
    detach();
    for (const event of events) expect(manager.listenerCount(event)).toBe(0);
    manager.change('a', 'running');
    expect(blocker.holds).toBe(0);
  });
});
