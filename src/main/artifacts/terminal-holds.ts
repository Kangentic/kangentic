/**
 * Which sessions' terminals each popped-out Artifacts window shows (#1370). One
 * PTY takes one xterm, so the other windows let go of a terminal one holds. A
 * window reports its whole set each time, so a lost report is repaired by the
 * next, and a window that goes takes its set with it.
 */
export class TerminalHolds {
  private readonly byWindow = new Map<number, ReadonlySet<string>>();

  /** Replace what one window holds. True when that changed anything. */
  sync(windowId: number, sessionIds: readonly string[]): boolean {
    const next = new Set(sessionIds);
    const current = this.byWindow.get(windowId) ?? new Set<string>();
    const same = next.size === current.size && [...next].every((sessionId) => current.has(sessionId));
    if (same) return false;
    if (next.size === 0) this.byWindow.delete(windowId);
    else this.byWindow.set(windowId, next);
    return true;
  }

  /** The sessions windows other than this one hold. */
  heldElsewhere(windowId: number): string[] {
    const held = new Set<string>();
    for (const [otherWindowId, sessionIds] of this.byWindow) {
      if (otherWindowId === windowId) continue;
      for (const sessionId of sessionIds) held.add(sessionId);
    }
    return [...held];
  }
}
