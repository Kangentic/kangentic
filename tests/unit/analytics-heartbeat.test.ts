import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, whenReady: () => new Promise(() => {}) },
  net: { request: vi.fn() },
}));

import {
  shouldEmitHeartbeat,
  HEARTBEAT_INTERVAL_MS,
} from '../../src/main/analytics/analytics';

describe('shouldEmitHeartbeat', () => {
  it('emits when at least one session is active', () => {
    expect(shouldEmitHeartbeat({ active: 1 })).toBe(true);
    expect(shouldEmitHeartbeat({ active: 3 })).toBe(true);
  });

  it('skips when there are no active sessions', () => {
    expect(shouldEmitHeartbeat({ active: 0 })).toBe(false);
  });
});

describe('HEARTBEAT_INTERVAL_MS', () => {
  it('stays at or above the volume floor: shortening it back toward 30 minutes made the heartbeat a third of all events', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBeGreaterThanOrEqual(45 * 60_000);
  });
});
