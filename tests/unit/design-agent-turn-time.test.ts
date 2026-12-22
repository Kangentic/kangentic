/**
 * How long a Design agent's turn takes (#1516), as its session row says it: `designAgentTurnStartedAt`
 * while one runs, `designAgentLastTurnMs` once it ended. The Designer bar draws nothing else, so a
 * turn this misses leaves the bar counting for good, or showing the time of another turn.
 *
 * A turn is activity after a message was sent in this run. A key alone starts no clock. For an agent
 * read by its output, activity over unsent text is the echo of the typing.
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
import {
  ActivityDetection,
  EventType,
  IdleReason,
  type ActivityDetectionStrategy,
  type AgentParser,
  type Session,
  type SessionEvent,
} from '../../src/shared/types';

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

  /** What main hears from the pty host: a renderer's typing, and the prompt's unsent text. */
  function hostEvent(event: { type: 'userInput'; at: number } | { type: 'promptDraft'; draft: string | null; sent?: boolean }): void {
    (manager as unknown as { handleHostEvent(event: unknown): void }).handleHostEvent({ sessionId, ...event });
  }

  function row(): ManagedSession {
    const found = (manager as unknown as { registry: SessionRegistry }).registry.get(sessionId);
    if (!found) throw new Error('The row is not in the registry.');
    return found;
  }

  function times(): { startedAt: string | undefined; lastTurnMs: number | undefined } {
    const session = manager.getSession(sessionId);
    return { startedAt: session?.designAgentTurnStartedAt, lastTurnMs: session?.designAgentLastTurnMs };
  }

  function start(designAgentFor: string | null, resumed: Partial<ManagedSession> = {}, activity?: ActivityDetectionStrategy): void {
    const placeholder = manager.registerSuspendedPlaceholder({ taskId: 'task-designer', projectId: 'project-designer', cwd: '/mock/cwd' });
    if (!placeholder) throw new Error('The placeholder was not registered.');
    sessionId = placeholder.id;
    Object.assign(row(), { status: 'running', transient: true, designAgentFor, ...resumed });
    // Only how the adapter says activity is detected is read here.
    const parser = activity ? ({ runtime: { activity } } as unknown as AgentParser) : undefined;
    telemetry().initSession(sessionId, parser);
    manager.on('session-changed', (_id: string, session: Session) => announced.push(session));
  }

  /**
   * A message and the 48 second turn that answers it, committed on the engine as output detection
   * does. A hook event would take a 'hooks_and_pty' agent off its output.
   */
  function completeFirstTurn(): void {
    manager.markUserInput(sessionId, { messageSent: true });
    telemetry().activityEngine.forceThinking(sessionId);
    wait(48);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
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
    manager.markUserInput(sessionId, { messageSent: true });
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
    manager.markUserInput(sessionId, { messageSent: true });
    send(EventType.Prompt);
    wait(5);
    send(ending);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 5_000 });
    expect(finished).not.toHaveBeenCalled();
  });

  it('counts on through a prompt that waits on a person, a plan approval included', () => {
    start('task-1');
    manager.markUserInput(sessionId, { messageSent: true });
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

    manager.markUserInput(sessionId, { messageSent: true });
    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:02.000Z', lastTurnMs: undefined });
  });

  it('times a first message that lands while the session still reads as working', () => {
    start('task-1');
    telemetry().activityEngine.forceThinking(sessionId);
    wait(2);
    manager.markUserInput(sessionId, { messageSent: true });
    // Already working, so no commit follows: the message itself starts the clock.
    expect(times().startedAt).toBe('2026-01-01T00:00:02.000Z');
    send(EventType.Prompt);
    expect(times().startedAt).toBe('2026-01-01T00:00:02.000Z');
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 5_000 });
  });

  it('starts no turn for a key alone, typed while a resumed session still reads as working', () => {
    start('task-1', { hasUserInput: true, designAgentLastTurnMs: 48_000 });
    telemetry().activityEngine.forceThinking(sessionId);
    hostEvent({ type: 'userInput', at: Date.now() });
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
    wait(2);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
  });

  it('keeps the last length through a key with no text, before a message, for an agent read by its output', () => {
    start('task-1', { hasUserInput: true, designAgentLastTurnMs: 48_000 }, ActivityDetection.pty());
    // An arrow key: the host reports input and no draft, and the redraw it causes reads as work.
    hostEvent({ type: 'userInput', at: Date.now() });
    telemetry().activityEngine.forceThinking(sessionId);
    expect(manager.getActivityCache()[sessionId]).toBe('thinking');
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
    wait(2);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
  });

  it.each([
    ['its output alone', ActivityDetection.pty()],
    ['its output until a hook reports', ActivityDetection.hooksAndPty()],
  ])('keeps the last length through the echo of unsent text, for an agent read by %s', (_what, activity) => {
    start('task-1', {}, activity);
    completeFirstTurn();

    hostEvent({ type: 'promptDraft', draft: 'h' });
    telemetry().activityEngine.forceThinking(sessionId);
    expect(manager.getActivityCache()[sessionId]).toBe('thinking');
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
    wait(2);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
  });

  it.each([
    ['the host says it was sent', true],
    ['an older program on an SSH host does not say', undefined],
  ])('counts from Enter, not the first key, for an agent read by its output (%s)', (_what, sent) => {
    start('task-1', {}, ActivityDetection.pty());
    completeFirstTurn();

    hostEvent({ type: 'promptDraft', draft: 'h' });
    telemetry().activityEngine.forceThinking(sessionId);
    wait(10);
    expect(times().startedAt).toBeUndefined();
    hostEvent({ type: 'promptDraft', draft: null, sent });
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:58.000Z', lastTurnMs: undefined });
    wait(5);
    telemetry().activityEngine.forceIdle(sessionId);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 5_000 });
  });

  it('starts no turn when typed text is cleared, or its session exits, with nothing sent', () => {
    start('task-1', {}, ActivityDetection.pty());
    completeFirstTurn();

    hostEvent({ type: 'promptDraft', draft: 'h' });
    telemetry().activityEngine.forceThinking(sessionId);
    hostEvent({ type: 'promptDraft', draft: null, sent: false });
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
  });

  it.each([
    ['its hooks', ActivityDetection.hooks()],
    ['its output until this turn\'s hook takes over', ActivityDetection.hooksAndPty()],
  ])('times a turn with text still unsent, for an agent read by %s', (_what, activity) => {
    start('task-1', {}, activity);
    completeFirstTurn();

    hostEvent({ type: 'promptDraft', draft: 'next' });
    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:48.000Z', lastTurnMs: undefined });
  });

  it('times a first message the host never saw as unsent text, for an agent read by its hooks', () => {
    start('task-1', { hasUserInput: true, designAgentLastTurnMs: 48_000 }, ActivityDetection.hooks());
    // History recall and Enter, or a paste that ends in a newline: keys, and no draft.
    hostEvent({ type: 'userInput', at: Date.now() });
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: 48_000 });
    wait(2);
    send(EventType.Prompt);
    expect(times()).toEqual({ startedAt: '2026-01-01T00:00:02.000Z', lastTurnMs: undefined });
  });

  it('records and announces no length for a turn its session\'s exit cuts off', () => {
    start('task-1');
    manager.markUserInput(sessionId, { messageSent: true });
    send(EventType.Prompt);
    wait(5);
    announced = [];
    row().status = 'exited';
    telemetry().activityEngine.forceIdle(sessionId);
    expect(manager.getActivityCache()[sessionId]).toBe('idle');
    expect(times().lastTurnMs).toBeUndefined();
    expect(announced).toEqual([]);
  });

  it('times and announces nothing for any other session', () => {
    start(null);
    manager.markUserInput(sessionId, { messageSent: true });
    announced = [];
    send(EventType.Prompt);
    wait(5);
    send(EventType.Idle);
    expect(times()).toEqual({ startedAt: undefined, lastTurnMs: undefined });
    expect(announced).toEqual([]);
  });
});
