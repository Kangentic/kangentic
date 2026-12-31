import { FolderPlus, FolderTree, SquareKanban } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { AddBoardLabel } from './AddBoardLabel';
import { SidebarMenu, SidebarMenuItem, type MenuPoint } from './SidebarMenu';

export interface SidebarBackgroundMenuProps {
  position: MenuPoint;
  /** The open project, which a new board goes to. Null with none open. */
  openProjectName: string | null;
  onAddGroup: () => void;
  onAddProject: () => void;
  onAddBoard: () => void;
  onClose: () => void;
}

/**
 * Right-click menu for the empty space below the project list.
 *
 * Without it that area falls through to Electron's native Copy / Paste /
 * Select All menu, which offers nothing a project list can act on and reads as
 * a bug. It holds the footer menu's items, in the footer's order.
 */
export function SidebarBackgroundMenu({
  position,
  openProjectName,
  onAddGroup,
  onAddProject,
  onAddBoard,
  onClose,
}: SidebarBackgroundMenuProps) {
  const { t } = useLingui();
  const closeThen = (action: () => void) => () => { onClose(); action(); };
  return (
    <SidebarMenu position={position} onClose={onClose} testId="sidebar-background-menu">
      <SidebarMenuItem icon={FolderTree} onSelect={closeThen(onAddGroup)} testId="sidebar-background-new-group">
        <Trans>Add group</Trans>
      </SidebarMenuItem>
      <SidebarMenuItem icon={FolderPlus} onSelect={closeThen(onAddProject)} testId="sidebar-background-add-project">
        <Trans>Add project</Trans>
      </SidebarMenuItem>
      <SidebarMenuItem
        icon={SquareKanban}
        disabled={openProjectName === null}
        disabledReason={t`Open a project first`}
        onSelect={closeThen(onAddBoard)}
        testId="sidebar-background-add-board"
      >
        <AddBoardLabel projectName={openProjectName} />
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
