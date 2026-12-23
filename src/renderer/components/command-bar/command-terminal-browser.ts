/**
 * A Command Terminal's Browser pane: the store-level actions, the open and close
 * requests main pushes for it, and its saved layout.
 *
 * The pane is the task-detail Browser pane, unchanged, keyed by the slot's
 * owner key (`commandTerminalBrowserOwner`, src/shared/browser/browser-owner.ts) in the
 * same session-store sets a task uses: `browserOpenTasks`, `browserHeldTasks`,
 * `browserGuestTasks`, `dividerRatio`. What differs is where it lives. A
 * `<webview>` dies the instant its node unmounts, and the Command Terminal panel
 * unmounts on every hide, project switch and Open in new window, so the pane
 * never renders inside the panel. `CommandTerminalBrowserHost` keeps it mounted
 * outside and lays it over the slot the window draws
 * (`COMMAND_TERMINAL_BROWSER_SLOT_ATTRIBUTE`).
 */

import { useEffect } from 'react';
import { useSessionStore } from '../../stores/session-store';
import { usePopOutStore } from '../../stores/pop-out-store';
import { applyAgentPaneOpen } from '../../utils/agent-pane-open';
import { isWindowClosing } from '../../utils/window-closing';
import { popOutInstanceKey } from '../../../shared/pop-out/pop-out';
import {
  commandTerminalBrowserOwner,
  isCommandTerminalBrowserOwner,
  parseCommandTerminalBrowserOwner,
} from '../../../shared/browser/browser-owner';
import { findLiveCommandTerminalSession } from '../../../shared/sessions/session-owner';
import type { BrowserCrashKind } from '../../../shared/browser/browser-crash';
import { DEFAULT_SPLIT_RATIO, clampSplitRatio } from '../../hooks/task-split-ratio';
import { commandTerminalChangesEntityId } from '../../stores/session-store/task-changes-panel-slice';
import { selectShellPaneOpen, shellPaneEntityId } from '../../stores/session-store/shell-pane-slice';

/** The event `announceCommandTerminalBrowserSlot` fires on `window`. */
export const COMMAND_TERMINAL_BROWSER_SLOT_EVENT = 'kangentic:command-terminal-browser-slot';

/** The attribute on the empty slot a Command Terminal window draws for its pane. */
export const COMMAND_TERMINAL_BROWSER_SLOT_ATTRIBUTE = 'data-command-terminal-browser-slot';

/**
 * Tell the host a slot mounted or unmounted, so it places or hides the pane at
 * once. The host also polls, but a minimized or hidden window throttles both
 * animation frames and timers, so a poll alone left a pane reporting `showing`
 * for seconds after the panel hid.
 */
export function announceCommandTerminalBrowserSlot(): void {
  window.dispatchEvent(new Event(COMMAND_TERMINAL_BROWSER_SLOT_EVENT));
}

/** Whether a project's Command Terminal panel is in a window of its own. Only
 *  the main window learns that (`popOut:changed`), so only it asks. */
export function isCommandTerminalPanelDetached(projectId: string): boolean {
  const key = popOutInstanceKey('command-terminal', { projectId, projectName: '' });
  return usePopOutStore.getState().openInstanceKeys[key] === true;
}

/**
 * Show or hide one of the slot's three side panels. Browser, Changes and the
 * shell (#1302) share the terminal's side, so opening one puts the others away;
 * hiding the Browser HOLDS it (the page stays loaded behind the terminal), and
 * hiding the shell leaves it running, exactly as the task window's pills do.
 */
function toggleCommandTerminalSide(projectId: string, slot: string, side: 'browser' | 'changes' | 'shell'): void {
  const ownerKey = commandTerminalBrowserOwner(projectId, slot);
  const changesId = commandTerminalChangesEntityId(projectId, slot);
  const shellOwner = { kind: 'command-terminal' as const, slot };
  const shellId = shellPaneEntityId(projectId, shellOwner);
  const state = useSessionStore.getState();
  const browserOpen = state.browserOpenTasks.has(ownerKey);
  const changesOpen = state.changesOpenTasks.has(changesId);
  const shellOpen = selectShellPaneOpen(state, projectId, shellOwner);
  const opening = side === 'browser' ? !browserOpen : side === 'changes' ? !changesOpen : !shellOpen;
  if (opening) {
    if (side !== 'browser' && browserOpen) state.toggleBrowserOpen(ownerKey);
    if (side !== 'changes' && changesOpen) state.toggleChangesOpen(changesId);
    if (side !== 'shell' && shellOpen) state.setShellOpen(shellId, false);
  }
  if (side === 'browser') state.toggleBrowserOpen(ownerKey);
  else if (side === 'changes') state.toggleChangesOpen(changesId);
  else if (shellOpen) state.setShellOpen(shellId, false);
  else void state.showShell(projectId, shellOwner);
}

/**
 * Drop the pane flags of a slot whose terminal never started. Main closes a
 * slot's pane when its terminal ends, and a start that failed has no end to
 * close on, so a pill pressed while it was starting would wait in the store for
 * the next terminal in the slot. A slot another terminal holds keeps its flags,
 * since they are that terminal's.
 */
export function dropBrowserOfFailedStart(projectId: string, slot: string): void {
  const state = useSessionStore.getState();
  if (findLiveCommandTerminalSession(state.sessions, projectId, slot)) return;
  state.setBrowserOpen(commandTerminalBrowserOwner(projectId, slot), false);
}

/** The Globe pill, the kebab item and Mod+Shift+B: show or hide the slot's pane. */
export function toggleCommandTerminalBrowser(projectId: string, slot: string): void {
  toggleCommandTerminalSide(projectId, slot, 'browser');
}

/**
 * Show the slot's pane, putting its Changes panel away, and leave a pane that is
 * already showing alone: a link opened from the terminal into it.
 */
export function showCommandTerminalBrowser(projectId: string, slot: string): void {
  const ownerKey = commandTerminalBrowserOwner(projectId, slot);
  const changesId = commandTerminalChangesEntityId(projectId, slot);
  const state = useSessionStore.getState();
  if (state.browserOpenTasks.has(ownerKey)) return;
  if (state.changesOpenTasks.has(changesId)) state.toggleChangesOpen(changesId);
  state.setShellOpen(shellPaneEntityId(projectId, { kind: 'command-terminal', slot }), false);
  state.setBrowserOpen(ownerKey, true);
}

/** Show or hide the slot's Changes panel, holding a live Browser pane it replaces. */
export function toggleCommandTerminalChanges(projectId: string, slot: string): void {
  toggleCommandTerminalSide(projectId, slot, 'changes');
}

/** The shell pill, the kebab item and Mod+Shift+T: show the slot's shell, starting one, or hide it. */
export function toggleCommandTerminalShell(projectId: string, slot: string): void {
  toggleCommandTerminalSide(projectId, slot, 'shell');
}

// Owners whose saved layout this renderer has already read. Once per owner per
// renderer: a later read would undo what the user did since. Kept across a
// Fast Refresh, so a re-read cannot reopen a pane whose close failed to save.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hydratedOwners: Set<string> = import.meta.hot?.data?.hydratedOwners ?? new Set<string>();
// @ts-expect-error -- Vite handles import.meta.hot
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.dispose((data: Record<string, unknown>) => {
    data.hydratedOwners = hydratedOwners;
  });
}

/**
 * Bring a slot's saved layout into this renderer's store: the pane open after a
 * restart, or in the detached Command Terminal window, which starts with an
 * empty store. Skipped once the store already says anything about the pane, so
 * a click made while the read was in flight wins.
 */
export async function hydrateCommandTerminalBrowser(projectId: string, slot: string): Promise<void> {
  const ownerKey = commandTerminalBrowserOwner(projectId, slot);
  if (hydratedOwners.has(ownerKey)) return;
  hydratedOwners.add(ownerKey);
  // report-ok: main's IPC wrap reports a handler's rejection, and the pane starts as it does
  // with no saved layout.
  const saved = await window.electronAPI.browser.getCommandTerminalState(projectId, slot).catch(() => null);
  if (!saved) return;
  const state = useSessionStore.getState();
  if (saved.ratio !== undefined && state.dividerRatio[ownerKey] === undefined) {
    state.setDividerRatio(ownerKey, clampSplitRatio(saved.ratio));
  }
  if (saved.open && !state.browserOpenTasks.has(ownerKey) && !state.browserHeldTasks.has(ownerKey)) {
    state.setBrowserOpen(ownerKey, true);
  }
}

/**
 * Save each Command Terminal pane's open flag and split as they change. A task
 * saves the same two facts on its row (`scheduleDetailViewSave`, which skips a
 * `command-terminal::` key since it has no row), so this is the terminal's
 * equivalent. Only while the slot runs a terminal: the close main pushes when a
 * terminal ends for good must not write back the entry main just cleared. Never
 * from a window that is closing: its pane goes with the window, and saving it
 * closed would keep the main window's panel from bringing it back.
 */
function subscribeCommandTerminalBrowserSaves(): () => void {
  return useSessionStore.subscribe((state, previous) => {
    if (state.browserOpenTasks === previous.browserOpenTasks && state.dividerRatio === previous.dividerRatio) return;
    if (isWindowClosing()) return;
    const owners = new Set<string>();
    for (const key of state.browserOpenTasks) if (!previous.browserOpenTasks.has(key)) owners.add(key);
    for (const key of previous.browserOpenTasks) if (!state.browserOpenTasks.has(key)) owners.add(key);
    for (const key of Object.keys(state.dividerRatio)) {
      if (state.dividerRatio[key] !== previous.dividerRatio[key]) owners.add(key);
    }
    for (const ownerKey of owners) {
      const owner = parseCommandTerminalBrowserOwner(ownerKey);
      if (!owner) continue;
      if (!findLiveCommandTerminalSession(state.sessions, owner.projectId, owner.slot)) continue;
      void window.electronAPI.browser.setCommandTerminalState(owner.projectId, owner.slot, {
        open: state.browserOpenTasks.has(ownerKey),
        ratio: state.dividerRatio[ownerKey] ?? DEFAULT_SPLIT_RATIO,
      })
        // report-ok: main's IPC wrap reports a handler's rejection. The pane keeps working,
        // and only the saved layout misses this change.
        .catch(() => undefined);
    }
  });
}

/**
 * Whether a page is alive for a terminal: a mounted guest (showing or held),
 * the offscreen form main reports, or a Browser window of its own. What the
 * globe on its Running row and the badge on its Globe pill read, as a task
 * card's globe reads `browserGuestTasks` and `browserOffscreenTasks`.
 */
export function useCommandTerminalBrowserAlive(projectId: string | null, slot: string): boolean {
  const ownerKey = projectId ? commandTerminalBrowserOwner(projectId, slot) : null;
  const inStore = useSessionStore((state) =>
    ownerKey !== null && (state.browserGuestTasks.has(ownerKey) || state.browserOffscreenTasks.has(ownerKey)));
  const poppedOut = usePopOutStore((state) =>
    ownerKey !== null && projectId !== null
    && state.openInstanceKeys[popOutInstanceKey('browser', { projectId, taskId: ownerKey })] === true);
  return inStore || poppedOut;
}

/**
 * Whether that page has stopped (out of memory, or a crash), and why: its Globe
 * pill's badge and its Running row's globe turn red, as a task's do (task #1226).
 */
export function useCommandTerminalBrowserCrash(projectId: string | null, slot: string): BrowserCrashKind | undefined {
  const ownerKey = projectId ? commandTerminalBrowserOwner(projectId, slot) : null;
  return useSessionStore((state) => (ownerKey !== null ? state.browserCrashedTasks.get(ownerKey) : undefined));
}

/**
 * Main's open and close requests for Command Terminal panes, the offscreen set,
 * and the saved layout, for one renderer. Mounted once in the main window
 * (`AppLayout`) and once in the detached Command Terminal window, which runs no
 * App.tsx and no board bridges. The board's `useBrowserPaneRequestBridge`
 * leaves every `command-terminal::` key to this.
 *
 * `scopeProjectId` is the detached window's project: it hosts that project's
 * panes and nothing else. The main window passes none, and leaves a project
 * whose panel is detached to that window.
 */
export function useCommandTerminalBrowserBridge(scopeProjectId?: string): void {
  useEffect(() => {
    const browser = window.electronAPI?.browser;
    if (!browser?.onPaneOpenRequest) return;
    // An agent's open_pane never shows the panel. A hidden panel's pane is already
    // mounted and composited at `opacity: 0` by `CommandTerminalBrowserHost`, so
    // the open flag is all it needs, and the user opening the panel shows it. An
    // own-work open mounts the pane held, behind the terminal, even with the
    // panel showing (decision 46).
    const unsubscribeOpen = browser.onPaneOpenRequest((projectId, ownerKey, purpose) => {
      if (!isCommandTerminalBrowserOwner(ownerKey)) return;
      if (scopeProjectId !== undefined && projectId !== scopeProjectId) return;
      if (scopeProjectId === undefined && isCommandTerminalPanelDetached(projectId)) return;
      applyAgentPaneOpen(ownerKey, purpose);
      useSessionStore.getState().refreshBrowserUrl(ownerKey);
    });
    const unsubscribeClose = browser.onPaneCloseRequest?.((projectId, ownerKeys) => {
      if (scopeProjectId !== undefined && projectId !== scopeProjectId) return;
      // Stop on the detached window's last terminal closes the window before
      // main's close of the pane lands. The window takes the pane with it.
      if (isWindowClosing()) return;
      const setBrowserOpen = useSessionStore.getState().setBrowserOpen;
      for (const ownerKey of ownerKeys) {
        if (isCommandTerminalBrowserOwner(ownerKey)) setBrowserOpen(ownerKey, false);
      }
    });
    const unsubscribeSaves = subscribeCommandTerminalBrowserSaves();
    return () => {
      unsubscribeOpen();
      unsubscribeClose?.();
      unsubscribeSaves();
    };
  }, [scopeProjectId]);
}
