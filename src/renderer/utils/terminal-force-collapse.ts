interface PanelSessionCounts {
  /** Sessions the bottom panel could show: running, non-transient, current project
   *  (`derivePanelSessions().active.length`). */
  activeSessionCount: number;
  /** How many of those still have a tab. The rest are detached: a task-detail window
   *  hosts their terminal (`derivePanelSessions().visible.length`). */
  visibleSessionCount: number;
}

interface ForceCollapseInput extends PanelSessionCounts {
  /** Destination project id armed at a project switch when that project has persisted detail
   *  windows that have not finished restoring yet, or null when nothing is pending. */
  pendingDetailWindowsProjectId: string | null;
  /** The project currently shown, used to scope the pending arm: a stale arm for a project we
   *  already left is ignored. */
  currentProjectId: string | null;
}

/**
 * Whether sessions exist but every one of them is detached to a detail window, so the bottom
 * panel has no tab to show.
 *
 * The panel renders nothing at all in this state (`TerminalPanel`'s blank `detached` empty
 * state: no tab bar, no expand control), so AppLayout gives its container no height
 * (`forceCollapseTakesNoHeight`). A user collapse is a different state and keeps its strip,
 * because that strip carries the tab bar and the expand control.
 */
export function isEveryPanelSessionDetached(counts: PanelSessionCounts): boolean {
  return counts.activeSessionCount > 0 && counts.visibleSessionCount === 0;
}

/** Why the bottom terminal panel is held collapsed, or null when nothing holds it. */
export type TerminalForceCollapse = 'every-session-detached' | 'no-sessions' | 'detail-windows-restoring' | null;

/**
 * Why the bottom terminal panel should render collapsed, if it should.
 *
 * The panel sheds a tab whenever that task's detail is open (a board window, the in-app Agent
 * Monitor, or the detached monitor - see `derivePanelSessions`), so it collapses once nothing is
 * left to show: sessions exist, but every one of them is being driven somewhere else
 * (`every-session-detached`).
 *
 * With no session at all in the project shown (`no-sessions`), the panel has nothing to render
 * either, and the board takes its height (#1353). The welcome checklist, not the panel, teaches a
 * new user to drag a task into a column that starts an agent. The first session that starts
 * lifts the hold and the panel opens at the user's saved height; neither the saved height nor the
 * user's own collapse is written.
 *
 * Both of those take the container to zero height (`forceCollapseTakesNoHeight`).
 *
 * The second reason covers a project switch: `pendingDetailWindowsProjectId` is armed for the
 * project now shown while its persisted detail windows are still mid-restore, which keeps the panel
 * collapsed from the first frame instead of flashing expanded before ownership is established
 * (`detail-windows-restoring`). This collapse keeps the usual strip. It is transient, and it snaps
 * rather than animates, because the arm is part of the switch key `useTerminalResize` suppresses
 * the height transition on.
 *
 * AppLayout reads the reason, not just the answer, because the restore arm keeps the strip while
 * the other two take the container to zero height. One value carries every reason, so they can
 * never disagree.
 */
export function resolveTerminalForceCollapse(input: ForceCollapseInput): TerminalForceCollapse {
  if (isEveryPanelSessionDetached(input)) return 'every-session-detached';
  if (input.activeSessionCount === 0 && input.currentProjectId !== null) return 'no-sessions';
  if (
    input.pendingDetailWindowsProjectId !== null &&
    input.pendingDetailWindowsProjectId === input.currentProjectId
  ) {
    return 'detail-windows-restoring';
  }
  return null;
}

/**
 * Whether a collapse reason takes the panel container to zero height rather than its 36px strip.
 *
 * The two reasons with nothing to render do: every session detached (no tab to show) and no
 * session at all (#1353). The strip held only a hint the welcome checklist already teaches, so
 * the board gets the height back. The restore arm keeps the strip, since it is transient and its
 * panel has tabs. A user collapse is not a reason here and always keeps the strip.
 */
export function forceCollapseTakesNoHeight(reason: TerminalForceCollapse): boolean {
  return reason === 'every-session-detached' || reason === 'no-sessions';
}

/** Whether the bottom terminal panel should render collapsed, for either reason above. */
export function shouldForceCollapseTerminal(input: ForceCollapseInput): boolean {
  return resolveTerminalForceCollapse(input) !== null;
}
