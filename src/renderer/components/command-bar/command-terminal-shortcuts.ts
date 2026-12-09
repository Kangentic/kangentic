/**
 * The board's shortcuts as a Command Terminal runs them, shared by the
 * terminal's header (its pills and its ... menu) and its row menu in the rail.
 */

import { resolveShortcutCommand } from '../../utils/template-vars';
import type { ShortcutConfig } from '../../../shared/types';

/** A shortcut runs in the project root, on the branch the terminals share. */
export function runCommandTerminalShortcut(action: { command: string }, projectPath: string | null, branch: string | null): void {
  const cwd = projectPath ?? '';
  const resolved = resolveShortcutCommand(action.command, {
    cwd,
    branchName: branch ?? '',
    taskTitle: '',
    projectPath: cwd,
  });
  window.electronAPI.shell.exec(resolved, cwd);
}

/**
 * The board's shortcuts that have a command to run, in their saved order. Every
 * one shows both as a header pill and in the ... menu, so a pill that folds away
 * is already in the menu (#1403). A task window's header uses it too.
 */
export function runnableShortcuts(shortcuts: ShortcutConfig[]): ShortcutConfig[] {
  return shortcuts.filter((action) => !!action.command);
}
