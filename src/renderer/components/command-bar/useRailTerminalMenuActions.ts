/**
 * What a terminal's menu items do from the rail: its Running row and its mark
 * in the collapsed strip (`CommandTerminalRowMenu`).
 *
 * Commands, Switch branch, Show changes and Show browser open something inside the terminal,
 * so they bring it to the front first (expanded over the others when one is
 * expanded, focused when they tile) and leave the slot's window a request to
 * open it there (`requestCommandTerminalWindowAction`). Open folder, the
 * shortcuts and Stop act where the terminal is. Rename is the caller's: a row
 * edits its name in place, and a strip mark, which has no room for a field,
 * asks the window.
 */

import { useMemo } from 'react';
import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { transientKey, type CommandTerminalWindowAction } from '../../stores/session-store/transient-session-slice';
import { commandTerminalChangesEntityId } from '../../stores/session-store/task-changes-panel-slice';
import { selectShellPaneOpen } from '../../stores/session-store/shell-pane-slice';
import { resolveProjectRoot } from '../../../shared/git/git-utils';
import type { CommandTerminalMenuActions } from './CommandTerminalMenuItems';
import { runCommandTerminalShortcut, runnableShortcuts } from './command-terminal-shortcuts';
import { useCommandTerminalBrowserAlive } from './command-terminal-browser';
import { closeBrowserForTask } from '../browser/close-browser';
import { commandTerminalBrowserOwner } from '../../../shared/browser/browser-owner';

/** A terminal as the rail lists it. */
export interface RailCommandTerminal {
  windowId: string;
  slot: string;
}

export function useRailTerminalMenuActions(
  projectId: string | null,
  terminal: RailCommandTerminal,
  handlers: {
    onBringToFront: (windowId: string) => void;
    onStop: () => void;
    stopping: boolean;
    onRename: () => void;
    /** The terminal's own (`useCommandTerminalRename`), so the header and the row menu say the same. */
    renameDisabledReason: string | null;
  },
): CommandTerminalMenuActions {
  const rawProjectPath = useProjectStore((state) => state.currentProject?.path ?? null);
  const projectPath = useMemo(() => (rawProjectPath ? resolveProjectRoot(rawProjectPath) : null), [rawProjectPath]);
  const shortcuts = useBoardStore((state) => state.shortcuts);
  const menuShortcuts = useMemo(() => runnableShortcuts(shortcuts), [shortcuts]);
  const changesOpen = useSessionStore((state) =>
    projectId !== null && state.changesOpenTasks.has(commandTerminalChangesEntityId(projectId, terminal.slot)));
  const browserOpen = useSessionStore((state) =>
    projectId !== null && state.browserOpenTasks.has(commandTerminalBrowserOwner(projectId, terminal.slot)));
  const browserAlive = useCommandTerminalBrowserAlive(projectId, terminal.slot);
  const shellOpen = useSessionStore((state) =>
    selectShellPaneOpen(state, projectId, { kind: 'command-terminal', slot: terminal.slot }));
  const branch = useSessionStore((state) =>
    projectId ? state.transientSessions[transientKey(projectId, terminal.slot)]?.branch ?? null : null);
  const sessionId = useSessionStore((state) =>
    projectId ? state.transientSessions[transientKey(projectId, terminal.slot)]?.sessionId ?? null : null);
  const sessionRunning = useSessionStore((state) =>
    sessionId !== null && state.sessions.some((session) => session.id === sessionId && session.status === 'running'));
  const { onBringToFront, onStop, stopping, onRename, renameDisabledReason } = handlers;

  const bringUpAnd = (action: CommandTerminalWindowAction): void => {
    if (!projectId) return;
    onBringToFront(terminal.windowId);
    useSessionStore.getState().requestCommandTerminalWindowAction(projectId, terminal.slot, action);
  };

  return {
    onRename,
    renameDisabledReason,
    projectPath,
    onOpenFolder: () => { if (projectPath) window.electronAPI.shell.openPath(projectPath); },
    onCommands: () => bringUpAnd('commands'),
    // Pasted where the terminal is, like a shortcut: nothing opens inside it.
    promptSessionId: sessionRunning ? sessionId : null,
    promptsProjectPath: rawProjectPath,
    onSwitchBranch: () => bringUpAnd('switch-branch'),
    changesOpen,
    onToggleChanges: () => bringUpAnd('toggle-changes'),
    shellOpen,
    onToggleShell: () => bringUpAnd('toggle-shell'),
    browserOpen,
    onToggleBrowser: () => bringUpAnd('toggle-browser'),
    browserAlive,
    // Acts where the page is, like Stop: a held or offscreen page has no pane
    // on screen to bring up first.
    onCloseBrowser: () => {
      if (projectId) void closeBrowserForTask(commandTerminalBrowserOwner(projectId, terminal.slot), projectId);
    },
    shortcuts: menuShortcuts,
    onShortcut: (action) => runCommandTerminalShortcut(action, projectPath, branch),
    stopping,
    onStop,
  };
}
