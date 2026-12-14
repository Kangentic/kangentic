/**
 * A Command Terminal's menu items, in ONE list: the terminal's ... menu in its
 * header and the right-click menu on its Running row (or its chip in the
 * collapsed rail) both render this, so the two can never offer different
 * things. Each host supplies what an item does, because a hidden terminal's row
 * has to bring the terminal up before it can open its Commands palette, its
 * branch picker or its Changes (`CommandTerminalRowMenu`).
 */

import { CircleStop, FolderOpen, GitBranch, GitCompare, Globe, Pencil, Search, SquareChevronRight, Terminal } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { KebabMenuItem, KebabMenuDivider } from '../KebabMenu';
import { ShortcutGlyph } from '../../utils/swimlane-icons';
import { GitMenuItems } from '../dialogs/git/GitMenuItems';
import type { GitActions } from '../dialogs/git/useGitActions';
import type { ShortcutConfig } from '../../../shared/types';
import { PromptsFlyout } from '../board/PromptsMenu';
import { usePromptSender } from '../../hooks/usePromptSender';

export interface CommandTerminalMenuActions {
  onRename: () => void;
  /** Why Rename is off (the terminal is still starting), or null when it is on. */
  renameDisabledReason: string | null;
  /** The project root Open folder opens; no Open folder or Changes item without one. */
  projectPath: string | null;
  onOpenFolder: () => void;
  onCommands: () => void;
  /** The running agent a saved prompt goes to; no Prompts item while the terminal is starting. */
  promptSessionId: string | null;
  /** The project whose saved prompts the Prompts item lists (its registered path). */
  promptsProjectPath: string | null;
  onSwitchBranch: () => void;
  changesOpen: boolean;
  onToggleChanges: () => void;
  /** The terminal's shell pane (#1302) is showing (Hide shell) or not (Show shell). */
  shellOpen: boolean;
  onToggleShell: () => void;
  /** The terminal's Browser pane is showing (Hide browser) or not (Show browser). */
  browserOpen: boolean;
  onToggleBrowser: () => void;
  /** A page is alive for this terminal (showing, hidden, popped out, or offscreen). */
  browserAlive: boolean;
  /** The user's Close: discard the page and free its memory, never the hide. */
  onCloseBrowser: () => void;
  /** Find in terminal, from the header's menu only: a Running row's terminal may be behind another. */
  terminalFind?: { open: boolean; onToggle: () => void };
  /** The checkout's commit, push and create pull request, from the header's menu only, as Find is. */
  git?: GitActions;
  /** The board's shortcuts the menu lists, in order. */
  shortcuts: ShortcutConfig[];
  onShortcut: (action: ShortcutConfig) => void;
  stopping: boolean;
  onStop: () => void;
}

interface CommandTerminalMenuItemsProps extends CommandTerminalMenuActions {
  /** Close the menu before an item acts. */
  close: () => void;
  /** Prefix for each item's test id, so the header and the row menus stay apart. */
  testIdPrefix: string;
}

export function CommandTerminalMenuItems({
  close,
  testIdPrefix,
  onRename,
  renameDisabledReason,
  projectPath,
  onOpenFolder,
  onCommands,
  promptSessionId,
  promptsProjectPath,
  onSwitchBranch,
  changesOpen,
  onToggleChanges,
  shellOpen,
  onToggleShell,
  browserOpen,
  onToggleBrowser,
  browserAlive,
  onCloseBrowser,
  terminalFind,
  git,
  shortcuts,
  onShortcut,
  stopping,
  onStop,
}: CommandTerminalMenuItemsProps) {
  const { t } = useLingui();
  const promptSender = usePromptSender();
  return (
    <>
      {/* First: it is about this terminal itself. */}
      <KebabMenuItem
        icon={<Pencil size={14} />}
        label={t`Rename`}
        onClick={() => { close(); onRename(); }}
        disabled={renameDisabledReason !== null}
        disabledReason={renameDisabledReason}
        data-testid={`${testIdPrefix}-rename`}
      />
      {terminalFind && (
        <KebabMenuItem
          icon={<Search size={14} />}
          label={terminalFind.open ? t`Close find` : t`Find in terminal`}
          onClick={() => { close(); terminalFind.onToggle(); }}
          data-testid={`${testIdPrefix}-find`}
        />
      )}
      {projectPath && (
        <KebabMenuItem
          icon={<FolderOpen size={14} />}
          label={t`Open folder`}
          onClick={() => { close(); onOpenFolder(); }}
          data-testid={`${testIdPrefix}-open-folder`}
        />
      )}
      <KebabMenuItem
        icon={<SquareChevronRight size={14} />}
        label={t`Commands`}
        onClick={() => { close(); onCommands(); }}
        data-testid={`${testIdPrefix}-commands`}
      />
      {promptSessionId && (
        <PromptsFlyout
          projectPath={promptsProjectPath}
          onPick={(promptId) => { close(); promptSender.toCommandTerminal(promptSessionId, promptId); }}
          onClose={close}
          testIdPrefix={testIdPrefix}
        />
      )}
      <KebabMenuItem
        icon={<GitBranch size={14} />}
        label={t`Switch branch`}
        onClick={() => { close(); onSwitchBranch(); }}
        data-testid={`${testIdPrefix}-switch-branch`}
      />
      {projectPath && (
        <KebabMenuItem
          icon={<GitCompare size={14} />}
          label={changesOpen ? t`Hide changes` : t`Show changes`}
          onClick={() => { close(); onToggleChanges(); }}
          data-testid={`${testIdPrefix}-toggle-changes`}
        />
      )}
      {git && <GitMenuItems git={git} close={close} />}
      {projectPath && (
        <KebabMenuItem
          icon={<Terminal size={14} />}
          label={shellOpen ? t`Hide shell` : t`Show shell`}
          onClick={() => { close(); onToggleShell(); }}
          data-testid={`${testIdPrefix}-toggle-shell`}
        />
      )}
      {/* The task window's pair: Hide keeps the page for the agent, Close ends it. */}
      <KebabMenuItem
        icon={<Globe size={14} />}
        label={browserOpen ? t`Hide browser` : t`Show browser`}
        onClick={() => { close(); onToggleBrowser(); }}
        data-testid={`${testIdPrefix}-toggle-browser`}
      />
      {browserAlive && (
        <KebabMenuItem
          icon={<CircleStop size={14} />}
          label={t`Close browser`}
          onClick={() => { close(); onCloseBrowser(); }}
          data-testid={`${testIdPrefix}-close-browser`}
        />
      )}
      {shortcuts.length > 0 && (
        <>
          <KebabMenuDivider />
          {shortcuts.map((action) => (
            <KebabMenuItem
              key={action.id ?? action.label}
              icon={<ShortcutGlyph name={action.icon} size={14} />}
              label={action.label}
              onClick={() => { close(); onShortcut(action); }}
              data-testid={`${testIdPrefix}-${action.label.toLowerCase().replace(/\s+/g, '-')}`}
            />
          ))}
        </>
      )}
      <KebabMenuDivider />
      <KebabMenuItem
        icon={<CircleStop size={14} />}
        label={stopping ? t`Stopping...` : t`Stop terminal`}
        onClick={() => { close(); onStop(); }}
        disabled={stopping}
        destructive
        data-testid={`${testIdPrefix}-stop`}
      />
    </>
  );
}
