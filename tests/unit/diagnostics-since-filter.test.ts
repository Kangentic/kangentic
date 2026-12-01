/**
 * The log tools' `since` bound (`kangentic_tail_logs`, `kangentic_get_recent_crashes`, the IPC log)
 * is compared as a time, not as text (task #1278). As text, `since: 2026-12-01T16:45:40Z` dropped
 * the entry at `16:45:40.859Z`, since `.` sorts before `Z`, and a bound with an offset other than
 * `Z` compared wrong: the move it was meant to find could not be found.
 */
import { describe, expect, it } from 'vitest';
import { isAtOrAfter, parseSinceMs } from '../../src/main/agent/mcp-http/diagnostics-tools';

describe('the log tools\' since bound', () => {
  it('keeps an entry later in the same second as a bound with no milliseconds', () => {
    const since = parseSinceMs('2026-12-01T16:45:40Z');
    expect(isAtOrAfter('2026-12-01T16:45:40.859Z', since)).toBe(true);
    expect(isAtOrAfter('2026-12-01T16:45:39.999Z', since)).toBe(false);
  });

  it('reads a bound with an offset other than Z as the instant it names', () => {
    // 11:45:40 at UTC-5 is 16:45:40 UTC.
    const since = parseSinceMs('2026-12-01T11:45:40-05:00');
    expect(isAtOrAfter('2026-12-01T16:45:40.000Z', since)).toBe(true);
    expect(isAtOrAfter('2026-12-01T16:45:39.000Z', since)).toBe(false);
    // As text this entry sorts after the bound and was kept, though it is hours earlier.
    expect(isAtOrAfter('2026-12-01T12:00:00.000Z', since)).toBe(false);
  });

  it('has no bound when none is given, and refuses a bound that is not a time', () => {
    expect(parseSinceMs(undefined)).toBeUndefined();
    expect(parseSinceMs('  ')).toBeUndefined();
    expect(isAtOrAfter('2026-12-01T16:45:40.000Z', undefined)).toBe(true);
    expect(parseSinceMs('yesterday afternoon')).toBeNull();
  });
});
