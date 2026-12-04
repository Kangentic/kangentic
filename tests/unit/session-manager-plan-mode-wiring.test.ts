/**
 * Wiring test for `SessionManager.hadLeftPlanModeBy`.
 *
 * The method is a facade over the manager's SessionTelemetry, whose plan-mode
 * trail has its own tests (plan-mode-trail.test.ts). The turn-end runner reads
 * the answer through the manager, so this file crosses the REAL SessionManager
 * and its real telemetry: events fed to the session's telemetry must come back
 * out of the manager's own method.
 *
 * Red-green: making `hadLeftPlanModeBy` return false (or forward the wrong
 * session id) fails the first assertion below.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('node-pty', () => ({
  spawn: vi.fn(),
}));

vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { AgentTool, EventType } from '../../src/shared/types';

/** Type-cast helper to reach the private telemetry field, as the sibling suites do. */
function getTelemetry(manager: SessionManager): SessionTelemetry {
  return (manager as unknown as { telemetry: SessionTelemetry }).telemetry;
}

describe('SessionManager.hadLeftPlanModeBy', () => {
  let manager: SessionManager;

  afterEach(() => {
    manager.dispose();
  });

  it('answers from the plan mode the session\'s agent reported', () => {
    manager = new SessionManager();
    const session = manager.registerSuspendedPlaceholder({ taskId: 'task-1', projectId: 'project-1', cwd: '/mock' });
    const telemetry = getTelemetry(manager);
    telemetry.initSession(session.id);

    // In plan mode first, then out of it: the agent left plan mode.
    telemetry.ingestEvents(session.id, [{ ts: 0, type: EventType.Prompt, planMode: true }]);
    telemetry.ingestEvents(session.id, [{ ts: 0, type: EventType.Idle, planMode: false }]);

    // Both reports were stamped on the ingest clock, at or before now.
    expect(manager.hadLeftPlanModeBy(session.id, Date.now())).toBe(true);
  });

  it('answers no for a session still in plan mode', () => {
    manager = new SessionManager();
    const session = manager.registerSuspendedPlaceholder({ taskId: 'task-1', projectId: 'project-1', cwd: '/mock' });
    const telemetry = getTelemetry(manager);
    telemetry.initSession(session.id);

    telemetry.ingestEvents(session.id, [{ ts: 0, type: EventType.Prompt, planMode: true }]);

    expect(manager.hadLeftPlanModeBy(session.id, Date.now())).toBe(false);
  });

  it('answers no for an unknown session', () => {
    manager = new SessionManager();

    expect(manager.hadLeftPlanModeBy('unknown-session', Date.now())).toBe(false);
  });
});

/**
 * `SessionManager.reportedPlanMode` is what a task move reads to decide a
 * plan-boundary restart (`readLiveSessionFate`). Every move test stubs it, so
 * this crosses the REAL manager and telemetry: a facade that returned a fixed
 * value, or forwarded the wrong id, would turn the restart on or off for every
 * live session with nothing else failing.
 *
 * Red-green: making `reportedPlanMode` return null (or `!this.telemetry...`)
 * fails the first two tests.
 */
describe('SessionManager.reportedPlanMode', () => {
  let manager: SessionManager;

  afterEach(() => {
    manager.dispose();
  });

  function registerReportingSession(): { sessionId: string; telemetry: SessionTelemetry } {
    manager = new SessionManager();
    const session = manager.registerSuspendedPlaceholder({ taskId: 'task-1', projectId: 'project-1', cwd: '/mock' });
    const telemetry = getTelemetry(manager);
    telemetry.initSession(session.id);
    return { sessionId: session.id, telemetry };
  }

  it('answers the mode the session\'s agent last reported', () => {
    const { sessionId, telemetry } = registerReportingSession();

    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.Prompt, planMode: true }]);
    expect(manager.reportedPlanMode(sessionId)).toBe(true);

    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.Idle, planMode: false }]);
    expect(manager.reportedPlanMode(sessionId)).toBe(false);
  });

  it('reads an approved ExitPlanMode as out of plan mode, before the turn\'s Stop reports it', () => {
    const { sessionId, telemetry } = registerReportingSession();
    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.Prompt, planMode: true }]);

    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.ToolEnd, tool: AgentTool.ExitPlanMode }]);

    expect(manager.reportedPlanMode(sessionId)).toBe(false);
  });

  it('answers null for a session that reported nothing, and for an unknown session', () => {
    const { sessionId, telemetry } = registerReportingSession();
    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.Prompt }]);

    expect(manager.reportedPlanMode(sessionId)).toBeNull();
    expect(manager.reportedPlanMode('unknown-session')).toBeNull();
  });

  it('answers null again once the session is suspended, so a resume reports afresh', () => {
    const { sessionId, telemetry } = registerReportingSession();
    telemetry.ingestEvents(sessionId, [{ ts: 0, type: EventType.Prompt, planMode: true }]);
    expect(manager.reportedPlanMode(sessionId)).toBe(true);

    telemetry.clearSessionTracking(sessionId);

    expect(manager.reportedPlanMode(sessionId)).toBeNull();
  });
});
