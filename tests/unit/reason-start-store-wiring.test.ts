/**
 * The stores' wiring of the reason-start record (activity-reason-start.ts).
 * The Activity column names a tool only once it has lasted the settle time, and
 * that clock is the moment a store first saw the reason. A store that stops
 * noting it leaves every line on "Thinking" forever, and one that stops
 * forgetting leaks records for sessions that are gone.
 *
 * Drives the real session and monitor stores with `window.electronAPI` stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityReason, MonitorSessionRow, MonitorSnapshot } from '../../src/shared/types';
import { DEFAULT_CONFIG } from '../../src/shared/types';

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    config: {
      set: vi.fn(),
      get: async () => DEFAULT_CONFIG,
      getGlobal: async () => DEFAULT_CONFIG,
      getProjectOverrides: async () => null,
    },
    projects: { list: async () => [] },
    sessions: {
      list: async () => [],
      getUsage: async () => ({}),
      getActivity: async () => ({}),
      getActivityReasons: async () => ({}),
      getEventsCache: async () => ({}),
      getFirstOutput: async () => ({}),
      getMessageTrails: async () => ({}),
    },
    tasks: { getSpawnProgress: async () => ({}) },
    monitor: { getSnapshot: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() },
  },
};

import { useSessionStore } from '../../src/renderer/stores/session-store';
import { useMonitorStore } from '../../src/renderer/stores/monitor-store';
import { peekReasonStart, resetReasonStarts } from '../../src/renderer/utils/activity-reason-start';

const SESSION_ID = 'session-wiring';
const bashReason: ActivityReason = { kind: 'tool', pendingCount: 1, currentTool: 'Bash' };
const readReason: ActivityReason = { kind: 'tool', pendingCount: 1, currentTool: 'Read' };

function makeRow(sessionId: string, activityReason: ActivityReason | null): MonitorSessionRow {
  return {
    sessionId,
    projectId: 'project-1',
    projectName: 'kangentic',
    taskId: `task-${sessionId}`,
    taskTitle: 'Task',
    outputPeek: [],
    displayId: 1,
    columnName: 'Tests',
    commandTerminalBranch: null,
    labels: [],
    prUrl: null,
    prNumber: null,
    prState: null,
    agentName: 'claude',
    modelDisplayName: 'Opus 5',
    effort: null,
    permissionMode: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    exitedAt: null,
    status: 'running',
    activity: 'thinking',
    activityReason,
    lastEvent: null,
    contextPercent: null,
    isolated: false,
    isCommandTerminal: false,
  };
}

function snapshotOf(rows: MonitorSessionRow[]): MonitorSnapshot {
  return { rows, generatedAt: '2026-01-01T00:00:00.000Z' };
}

describe('reason start wiring in the stores', () => {
  beforeEach(() => {
    resetReasonStarts();
    useMonitorStore.setState({ rows: [], loaded: false, snapshotGeneration: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('session store: a tool push records a start, the same tool keeps it, a new tool restarts it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    useSessionStore.getState().updateActivity(SESSION_ID, 'thinking', bashReason);
    expect(peekReasonStart(SESSION_ID, bashReason)).toBe(1_000);

    vi.setSystemTime(5_000);
    useSessionStore.getState().updateActivity(SESSION_ID, 'thinking', { ...bashReason, pendingCount: 3 });
    expect(peekReasonStart(SESSION_ID, bashReason)).toBe(1_000);

    vi.setSystemTime(6_000);
    useSessionStore.getState().updateActivity(SESSION_ID, 'thinking', readReason);
    expect(peekReasonStart(SESSION_ID, readReason)).toBe(6_000);
    expect(peekReasonStart(SESSION_ID, bashReason)).toBeNull();
  });

  it('session store: removeSession forgets the record', () => {
    useSessionStore.getState().updateActivity(SESSION_ID, 'thinking', bashReason);
    expect(peekReasonStart(SESSION_ID, bashReason)).not.toBeNull();
    useSessionStore.getState().removeSession(SESSION_ID);
    expect(peekReasonStart(SESSION_ID, bashReason)).toBeNull();
  });

  it('monitor store: a snapshot records each row, and a row that leaves is forgotten', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    useMonitorStore.getState().applySnapshot(snapshotOf([makeRow('stays', bashReason), makeRow('leaves', readReason)]));
    expect(peekReasonStart('stays', bashReason)).toBe(2_000);
    expect(peekReasonStart('leaves', readReason)).toBe(2_000);

    vi.setSystemTime(3_000);
    useMonitorStore.getState().applySnapshot(snapshotOf([makeRow('stays', bashReason)]));
    expect(peekReasonStart('stays', bashReason)).toBe(2_000);
    expect(peekReasonStart('leaves', readReason)).toBeNull();
  });

  it('monitor store: an activity push records only for a session that has a row', () => {
    useMonitorStore.getState().applySnapshot(snapshotOf([makeRow('known', null)]));
    useMonitorStore.getState().applyActivity('known', 'thinking', bashReason);
    useMonitorStore.getState().applyActivity('unknown', 'thinking', bashReason);
    expect(peekReasonStart('known', bashReason)).not.toBeNull();
    expect(peekReasonStart('unknown', bashReason)).toBeNull();
  });
});
