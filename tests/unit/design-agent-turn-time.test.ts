/**
 * How long a Design agent's turn takes (#1516), as its session row says it: `designAgentTurnStartedAt`
 * while one runs, `designAgentLastTurnMs` once it ended. The Designer bar draws nothing else, so a
 * turn this misses leaves the bar counting for good, or showing the time of another turn.
 *
 * Driven through the real SessionManager, telemetry and engine, on a clock the test moves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node-pty', () => ({
  spawn: vi.fn(),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { EventType, IdleReason, type Session, type SessionEvent } from '../../src/shared/types';

const STARTED_AT = Date.parse('2026-01-01T00:00:00.000Z');

describe('the time of a Design agent\'s turn', () => {
  let manager: SessionManager;
  let sessionId: string;
  let announced: Session[];

  function telemetry(): SessionTelemetry {
    return (manager as unknown as { telemetry: SessionTelemetry }).telemetry;
  }

  function send(type: EventType, extra: Partial<SessionEvent> = {}): void {
    telemetry().ingestEvents(sessionId, [{ ts: Date.now(), type, ...extra }]);
  }

  function wait(seconds: number): void {
    vi.setSystemTime(Date.now() + seconds * 1000);
  }

  function times(): { startedAt: string | undefined; lastTurnMs: number | undefined } {
    const session = manager.getSession(sessionId);
    return { startedAt: session?.designAgentTurnStartedAt, lastTurnMs: session?.designAgentLastTurnMs };
  }

  function start(designAgentFor: string | null, resumed: Partial<ManagedSession> = {}): void {
    const placeholder = manager.registerSuspendedPlaceholder({ taskId: 'task-designer', projectId: 'project-designer', cwd: '/mock/cwd' });
    if (!placeholder) throw new Error('The placeholder was not registered.');
    sessionId = placeholder.id;
    const row = (manager as unknown as { registry: SessionRegistry }).registry.get(sessionId);
    if (!row) throw new Error('The row is not in the registry.');
    Object.assign(row, { status: 'running', transient: true, designAgentFor, ...resumed });
    telemetry().initSession(sessionId);
    manager.on('session-changed', (_id: string, session: Session) => announced.push(session));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: STARTED_AT });
    announced = [];
    manager = new SessionManager({
      activityEngineOptions: { bgShellEscapeHatchMs: 60_000, staleThinkingTimeoutMs: 60_000, idleStabilityWindowMs: 0 },
    });
  });

  afterEach(() => {
    manager.dispose();
    vi.useRealTimers();
  });

  it('counts from the turn\'s start, holds its length once it ends, and starts over on the next', () => {
    start('task-1');
    manager.markUserInput(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: undefined });

    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:00.000Z', lastTurnMs: undefined });
    wait(48);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });

    wait(600);
    expect(times().lastTurnMs).toBe(48_000);

    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:10:48.000Z', lastTurnMs: undefined });
    wait(3);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 3_000 });

    // The first message, then each start and end, and nothing in between.
    expect(announced.map((session) => session.designAgentLastTurnMs)).toEqual([undefined, undefined, 48_000, undefined, 3_000]);
  });

  it.each([
    ['the person interrupts it', EventType.Interrupted],
    ['it fails', EventType.TurnFailed],
  ])('stops when %s, which ends no turn the agent finished', (_what, ending) => {
    start('task-1');
    const finished = vi.fn();
    manager.on('transient-turn-ended', finished);
    manager.markUserInput(sessionId);
    send(EventType.Prompt);
    wait(5);
    send(ending);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 5_000 });
    expect(finished).not.toHaveBeenCalled();
  });

  it('counts on through a prompt that waits on a person, a plan approval included', () => {
    start('task-1');
    manager.markUserInput(sessionId);
    send(EventType.Prompt);
    wait(10);
    send(EventType.ToolStart, { tool: 'ExitPlanMode', toolId: 'plan' });
    send(EventType.Idle, { detail: IdleReason.Permission });
    expect(manager.getActivityCache()[sessionId]).toBe('permission');
    expect(times().startedAt).toBe('2026-01-01T00:00:00.000Z');
    wait(20);
    send(EventType.ToolEnd, { tool: 'ExitPlanMode', toolId: 'plan' });
    expect(times().startedAt).toBe('2026-01-01T00:00:00.000Z');
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 35_000 });
  });

  it('times nothing before the first message', () => {
    start('task-1');
    send(EventType.Prompt);
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: undefined });
    expect(announced).toEqual([]);
  });

  it('keeps the last length of a resumed conversation through its boot, until a message starts a turn', () => {
    start('task-1', { hasUserInput: true, designAgentLastTurnMs: 48_000 });
    // The CLI redraws its conversation, which an agent read by its output reports as work.
    telemetry().activityEngine.forceThinking(sessionId);
    expect(manager.getActivityCache()[sessionId]).toBe('thinking');
    wait(2);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });

    manager.markUserInput(sessionId);
    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:02.000Z', lastTurnMs: undefined });
  });

  it('times a first message that lands while the session still reads as working', () => {
    start('task-1');
    telemetry().activityEngine.forceThinking(sessionId);
    wait(2);
    manager.markUserInput(sessionId);
    send(EventType.Prompt);
    expect(times().startedAt).toBe('2026-01-01T00:00:02.000Z');
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 5_000 });
  });

  it('times and announces nothing for any other session', () => {
    start(null);
    manager.markUserInput(sessionId);
    announced = [];
    send(EventType.Prompt);
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: undefined });
    expect(announced).toEqual([]);
  });
});
