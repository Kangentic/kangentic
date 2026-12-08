import { describe, it, expect } from 'vitest';
import { nextFirstMessageScanDelayMs } from '../../src/main/agent/shared/first-message-scan';
import { SESSION_ID_CAPTURE_CEILING_MS } from '../../src/main/pty/lifecycle/session-id-manager';

// The scan reads once a second for 90 s, then every 5 s, and makes its last read one second
// inside the manager's capture ceiling. `nowMs` is explicit so no clock is involved.
describe('nextFirstMessageScanDelayMs', () => {
  const spawnedAtMs = 1_000_000;
  const lastReadMs = SESSION_ID_CAPTURE_CEILING_MS - 1_000;
  const delayAt = (elapsedMs: number) => nextFirstMessageScanDelayMs(spawnedAtMs, spawnedAtMs + elapsedMs);

  it('waits 1 s through the first 90 s', () => {
    expect(delayAt(0)).toBe(1_000);
    expect(delayAt(89_999)).toBe(1_000);
  });

  it('waits 5 s from the 90 s mark on', () => {
    expect(delayAt(90_000)).toBe(5_000);
  });

  it('cuts the wait to the time left before the last read', () => {
    expect(delayAt(lastReadMs - 300)).toBe(300);
    expect(delayAt(lastReadMs - 5_000)).toBe(5_000);
  });

  it('answers null once the last read is due', () => {
    expect(delayAt(lastReadMs - 1)).toBe(1);
    expect(delayAt(lastReadMs)).toBeNull();
    expect(delayAt(lastReadMs + 10_000)).toBeNull();
  });
});
