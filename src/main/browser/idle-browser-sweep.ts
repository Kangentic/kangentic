import { browserPaneRegistry } from './browser-pane-registry';
import { closeIdleBrowser } from './browser-pane-opener';
import { guestDriveDepth } from './guest-drive-queue';
import { isAgentDriving } from './agent-input-signal';
import { createChokepointReporter } from '../analytics/handled-report';

/**
 * Close Browser pages nobody can see and nothing uses (#1518, Settings >
 * Performance > Idle browsers).
 *
 * Every page is a renderer process, and a page keeps running once it is out of
 * sight: behind a terminal, in a task window the user closed, or offscreen. An
 * offscreen page used to be reclaimed only when another one opened, and a
 * hidden pane never was, so a day of work left one process per task visited.
 *
 * A page is idle when it is off the user's screen, no agent call is running or
 * waiting on it, and `lastUsedAt` is 30 minutes old. A page on screen never
 * closes, a popped-out one included, and neither does one left showing in
 * another project's window: switching back shows it again.
 */

/**
 * Generous on purpose. An agent that paused on a page comes back to an error
 * and a reload, which costs more than holding one process a while longer.
 */
export const IDLE_BROWSER_LIMIT_MS = 30 * 60 * 1000;

const SWEEP_INTERVAL_MS = 60 * 1000;

const idleBrowserReporter = createChokepointReporter('idle_browser_sweep');

/** Close every page that is idle now. Returns how many closed. */
export function sweepIdleBrowsers(): number {
  const now = Date.now();
  let closed = 0;
  for (const entry of browserPaneRegistry.list()) {
    if (entry.visibility === 'showing') continue;
    if (now - entry.lastUsedAt < IDLE_BROWSER_LIMIT_MS) continue;
    if (guestDriveDepth(entry.webContentsId) > 0 || isAgentDriving(entry.webContentsId)) continue;
    try {
      if (closeIdleBrowser(entry)) closed += 1;
    } catch (error) {
      // report-warning: the page stays open and out of sight, and the next pass tries it again.
      idleBrowserReporter.report(error, { tags: { stage: 'close', surface: entry.kind }, level: 'warning' });
    }
  }
  return closed;
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Start the sweep, once per run. The setting is read on each pass, so a change
 * takes effect within a minute with nothing to notify.
 */
export function startIdleBrowserSweepOnce(dependencies: { isEnabled: () => boolean }): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    try {
      if (dependencies.isEnabled()) sweepIdleBrowsers();
    } catch (error) {
      // report-warning: one pass was skipped, and the next runs in a minute.
      idleBrowserReporter.report(error, { tags: { stage: 'pass' }, level: 'warning' });
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

/** Stop the sweep. Synchronous: it runs on the quit path. */
export function stopIdleBrowserSweep(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
