import { ArrowDown, ArrowUp, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { SidebarMenu, SidebarMenuDivider, SidebarMenuItem, type MenuPoint } from './SidebarMenu';

export interface GroupContextMenuProps {
  position: MenuPoint;
  isFirst: boolean;
  isLast: boolean;
  onRename: () => void;
  onAddProject: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function GroupContextMenu({
  position,
  isFirst,
  isLast,
  onRename,
  onAddProject,
  onMoveUp,
  onMoveDown,
  onDelete,
  onClose,
}: GroupContextMenuProps) {
  const closeThen = (action: () => void) => () => { onClose(); action(); };
  return (
    <SidebarMenu position={position} onClose={onClose} testId="group-context-menu">
      <SidebarMenuItem icon={Pencil} onSelect={closeThen(onRename)}><Trans>Rename</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={FolderPlus} onSelect={closeThen(onAddProject)}><Trans>Add project</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={ArrowUp} disabled={isFirst} onSelect={closeThen(onMoveUp)}><Trans>Move up</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={ArrowDown} disabled={isLast} onSelect={closeThen(onMoveDown)}><Trans>Move down</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={Trash2} danger onSelect={closeThen(onDelete)}><Trans>Delete</Trans></SidebarMenuItem>
    </SidebarMenu>
  );
}
