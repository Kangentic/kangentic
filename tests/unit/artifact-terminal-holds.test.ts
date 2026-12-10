/**
 * Which terminals each popped-out Artifacts window holds (#1370). If this goes
 * wrong, a closed window keeps a task's terminal for good, or two windows draw
 * one PTY and resize it against each other.
 */
import { describe, expect, it } from 'vitest';
import { TerminalHolds } from '../../src/main/artifacts/terminal-holds';

describe('TerminalHolds', () => {
  it('tells every other window, never the holder', () => {
    const holds = new TerminalHolds();
    expect(holds.sync(1, ['session-a'])).toBe(true);
    expect(holds.heldElsewhere(1)).toEqual([]);
    expect(holds.heldElsewhere(2)).toEqual(['session-a']);
  });

  it('replaces the set, so a report that changes nothing publishes nothing', () => {
    const holds = new TerminalHolds();
    holds.sync(1, ['session-a']);
    expect(holds.sync(1, ['session-a'])).toBe(false);
    expect(holds.sync(1, ['session-b'])).toBe(true);
    expect(holds.heldElsewhere(2)).toEqual(['session-b']);
  });

  it('gives back what a window held, and leaves the other windows alone', () => {
    const holds = new TerminalHolds();
    holds.sync(1, ['session-a']);
    holds.sync(2, ['session-b']);
    expect(holds.sync(1, [])).toBe(true);
    expect(holds.sync(1, [])).toBe(false);
    expect(holds.heldElsewhere(3)).toEqual(['session-b']);
  });
});
