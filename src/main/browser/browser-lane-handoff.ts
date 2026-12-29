import { webContents as electronWebContents } from 'electron';
import { browserPaneRegistry, type BrowserPaneEntry, type PaneUnregisterReason } from './browser-pane-registry';
import { openLane, destroyLane, destroyLanesForTask, hasLaneForTask } from './browser-lane-manager';
import { forgetAgentControl, isUnderAgentControl } from './passkey-guard';
import { isShuttingDown } from '../shutdown-state';

/**
 * Keep an agent's browser alive when the user closes the task's window.
 *
 * The product rule this implements: a browser an agent is using belongs to the
 * AGENT, not to a piece of UI. The user must be free to close the task detail,
 * move around the board, and switch projects without disconnecting an agent
 * that is midway through verifying something.
 *
 * The mechanism it works around: an Electron `<webview>` guest dies the instant
 * its DOM node unmounts. The renderer now avoids unmounting a live agent's pane
 * wherever it can (see `.claude/rules/retained-pane-never-remounts.md`): the
 * window is retained across a project switch, PARKED when the user closes it,
 * and the pane is HELD when the user hides it with the Browser pill. What is
 * left for this file is the pane that genuinely unmounts - a renderer reload,
 * the pane detaching into a pop-out, a window dropped by displacement to
 * another host, the task leaving the board. Reproduced live before parking
 * existed, and the registry names it:
 *
 *   [browser-pane] unregister ... reason=guest-destroyed
 *
 * From there the agent was stuck: every drive returned `no-pane-open`, whose
 * hint says to call `open_pane`, which refused because the project was no longer
 * the open one.
 *
 * ## What happens instead
 *
 * When a user-visible pane an agent controls unmounts while its task still has a live
 * agent session, main opens an offscreen LANE at the same URL and registers it under a NEW
 * `lane_` handle for the same task. This is the task's SAME one surface in its
 * offscreen form, not a second one. An agent that omits `sessionId` resolves to
 * it through the ordinary caller-task rule, which ranks a lane right behind the
 * visible pane. An agent holding the old `pane_` handle is told the truth
 * instead of being retargeted: that handle now returns `surface-gone`, naming
 * the lane and saying that per-tab state did not carry over (the lane is a
 * fresh document in the same cookie jar).
 *
 * A pane only the person has used is never handed off, live agent or not
 * (`isUnderAgentControl`, decision 58). A live session alone used to be enough, so
 * popping out or docking a person's own page stood a lane up for it, and the lane
 * marked the page as an agent's: the guest that came back had a debugger attached
 * before it loaded. The cost, taken on purpose, is that a page the person took
 * back with a click or a key no longer outlives its window. The agent opens it
 * again when it needs it.
 *
 * The user's close is still honoured: the window really closes and its renderer
 * surface really goes away. What survives is a headless browser the agent owns.
 * A pane the AGENT put away with `close_pane` is never handed off: the registry
 * flags that unregister as deliberate, and resurrecting the page in a lane the
 * agent just asked to close would be the same class of surprise this file
 * exists to prevent.
 *
 * ## Reclaim
 *
 * When the user reopens that task's Browser pane, the offscreen surface is
 * destroyed. Two surfaces for one task would otherwise make every implicit call
 * ambiguous (`multiple-panes`), and the visible pane is the better answer
 * whenever it exists - the user can see it, and every supervision guard (the
 * veil, the ring, the label, the pointer block) lives on it.
 *
 * Every lane is reclaimed that way, with no exception, because a task has
 * exactly one surface. There used to be one: a lane the agent asked for with
 * `isolated: true` was its own working surface and was never touched here. That
 * argument came out with the parameter - see `browser-lane-manager.ts`.
 */

export interface LaneHandoffDependencies {
  /** True when the task still has a live agent session worth preserving for. */
  hasLiveSession(taskId: string): boolean;
}

let dependencies: LaneHandoffDependencies | null = null;

/**
 * Reasons a pane closure is worth handing off.
 *
 * `self-heal-dead-guest` is deliberately excluded: it means the registry noticed
 * an entry pointing at a guest that was ALREADY gone, so there is nothing live
 * to preserve and re-opening would resurrect a browser nobody asked for.
 */
const HANDOFF_REASONS: ReadonlySet<PaneUnregisterReason> = new Set([
  'renderer-unmount',
  'guest-destroyed',
]);
// `user-closed` is deliberately absent too: the user's Close control exists to
// free the guest's memory, and a lane would spend it again behind their back.
// So is `page-closed`: the page ended itself, like a tab closing, and loading
// its URL again can rebuild a form it already sent (a mail compose link holds
// the recipient, subject and body, so the lane showed the sent email with a
// live Send button). And so is `idle-closed`: the sweep closed the page to free
// its memory, and a lane would bring it straight back.

function onPaneClosed(entry: BrowserPaneEntry, reason: PaneUnregisterReason, deliberate: boolean): void {
  if (!dependencies) return;
  // Quitting is not a hand-off. A lane opened this late would construct a fresh
  // OS window inside the teardown and outlive the app-quit sweep, holding the
  // window count above zero - which is what stops the app quitting at all.
  if (isShuttingDown()) return;
  // Never hand off a lane. A lane closing is either the agent's own decision or
  // a cleanup path, and re-opening it would make lanes impossible to close.
  if (entry.kind === 'lane') return;
  // The agent asked for this pane to go away (`close_pane`). Standing a lane up
  // behind its back would undo exactly what it requested.
  if (deliberate) return;
  if (!HANDOFF_REASONS.has(reason)) return;
  // Nothing to preserve: a pane on its empty state has no page to carry over.
  if (!entry.url) return;
  if (!entry.projectId) return;
  if (!dependencies.hasLiveSession(entry.taskId)) return;
  // A page no agent controls is the person's: nothing of an agent's is lost with it.
  if (!isUnderAgentControl(entry.projectId, entry.taskId)) return;
  if (hasLaneForTask(entry.taskId)) return;

  // `entry.projectId` and not the ambient current project: the pane may well be
  // closing while a DIFFERENT project is open (a retained pane survives a
  // project switch), and that is precisely the backgrounded-agent case this
  // hand-off exists for.
  void openLane({
    taskId: entry.taskId,
    projectId: entry.projectId,
    // Owned by the pane's session, so it dies with the agent it serves.
    ownerSessionId: entry.ownerSessionId ?? undefined,
    url: entry.url,
  })
    .then((result) => {
      // The liveness gate above, asked again once the lane is open: the agent
      // can stop while the jar seed and the first load run, and a Pause's
      // suspend never destroys its lanes, so this is the only place left to
      // notice. A Done move cancels the open itself, through `closeTaskWindows`.
      if (result.ok && dependencies?.hasLiveSession(entry.taskId) !== true) {
        if (destroyLane(result.laneId)) forgetAgentControl(entry.projectId, entry.taskId);
        console.log(
          `[browser-pane] handoff task=${entry.taskId.slice(0, 8)} lane=${result.laneId} closed at once ` +
            '(the agent ended while the lane opened)',
        );
        return;
      }
      if (result.ok) {
        console.log(
          `[browser-pane] handoff task=${entry.taskId.slice(0, 8)} url=${entry.url} lane=${result.laneId} ` +
            `(pane unmounted: ${reason}; agent keeps its browser)`,
        );
      } else {
        console.warn(`[browser-pane] handoff failed for task=${entry.taskId.slice(0, 8)}: ${result.detail}`);
      }
    })
    .catch((error: unknown) => {
      console.warn(`[browser-pane] handoff threw for task=${entry.taskId.slice(0, 8)}:`, error);
    });
}

function onPaneRegistered(entry: BrowserPaneEntry): void {
  // The user's own pane is back, so the offscreen form of this task's surface
  // is no longer the answer - and keeping both would make every implicit call
  // ambiguous.
  if (entry.kind === 'lane') return;
  // Only a pane with a live guest replaces the offscreen surface. A pane bound
  // to a guest that is already gone cannot be driven, and reclaiming for it
  // destroyed the agent's only working surface (decision 49).
  const guest = electronWebContents.fromId(entry.webContentsId);
  if (!guest || guest.isDestroyed()) return;
  const destroyed = destroyLanesForTask(entry.taskId);
  if (destroyed > 0) {
    console.log(
      `[browser-pane] reclaimed task=${entry.taskId.slice(0, 8)} ` +
        `(offscreen surface closed, the visible pane is back)`,
    );
  }
}

/** Wire the hand-off. Called once at startup. */
export function installLaneHandoff(deps: LaneHandoffDependencies): void {
  dependencies = deps;
  browserPaneRegistry.setPaneClosedHandler(onPaneClosed);
  browserPaneRegistry.setPaneRegisteredHandler(onPaneRegistered);
}

/** Test seam. */
export function uninstallLaneHandoff(): void {
  dependencies = null;
  browserPaneRegistry.setPaneClosedHandler(null);
  browserPaneRegistry.setPaneRegisteredHandler(null);
}
