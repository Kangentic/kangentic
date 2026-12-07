import type { AgentPermissionEntry } from '../../../../shared/types';

/**
 * Codex's permission entries, named as Codex names them.
 *
 * Four are the entries of Codex's own `/permissions` menu (codex-cli
 * 0.176.0-alpha.30, `tui/src/chatwidget/permissions_menu.rs`): Read Only, Ask
 * for approval, Approve for me and Full Access. The two "Never Ask" entries
 * have no menu name: they are the same sandboxes with `--ask-for-approval
 * never`, which Codex reaches only by flag.
 *
 * "Approve for me" is offered only for a Codex whose `--help` lists
 * `--approve-for-me` (`help-features.ts`). Without the flag there is nothing
 * to launch it with, so the entry is left out rather than shown and launched
 * as "Ask for approval".
 */
export function codexPermissions(approveForMe: boolean): AgentPermissionEntry[] {
  return [
    { mode: 'plan', label: 'Read Only' },
    { mode: 'dontAsk', label: 'Read Only, Never Ask' },
    { mode: 'default', label: 'Ask for approval' },
    ...(approveForMe ? [{ mode: 'auto', label: 'Approve for me' } satisfies AgentPermissionEntry] : []),
    { mode: 'acceptEdits', label: 'Workspace Write, Never Ask' },
    { mode: 'bypassPermissions', label: 'Full Access' },
  ];
}
