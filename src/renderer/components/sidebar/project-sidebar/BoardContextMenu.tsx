import { ArrowDown, ArrowUp, CopyPlus, FolderOpen, Pencil, Settings2, Trash2 } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { SidebarMenu, SidebarMenuDivider, SidebarMenuItem, type MenuPoint } from './SidebarMenu';

export interface BoardContextMenuProps {
  position: MenuPoint;
  isFirst: boolean;
  isLast: boolean;
  onRename: () => void;
  onEditColumns: () => void;
  onOpenInExplorer: () => void;
  onDuplicate: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
  onClose: () => void;
}

/** One board's menu, in a project that has several. */
export function BoardContextMenu({
  position,
  isFirst,
  isLast,
  onRename,
  onEditColumns,
  onOpenInExplorer,
  onDuplicate,
  onMoveUp,
  onMoveDown,
  onDelete,
  onClose,
}: BoardContextMenuProps) {
  const closeThen = (action: () => void) => () => { onClose(); action(); };
  return (
    <SidebarMenu position={position} onClose={onClose} testId="board-context-menu">
      <SidebarMenuItem icon={Pencil} onSelect={closeThen(onRename)}><Trans>Rename</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={Settings2} onSelect={closeThen(onEditColumns)}><Trans>Edit columns</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={FolderOpen} onSelect={closeThen(onOpenInExplorer)}><Trans>Open in Explorer</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={CopyPlus} onSelect={closeThen(onDuplicate)}><Trans>Duplicate board</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={ArrowUp} disabled={isFirst} onSelect={closeThen(onMoveUp)}><Trans>Move up</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={ArrowDown} disabled={isLast} onSelect={closeThen(onMoveDown)}><Trans>Move down</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={Trash2} danger onSelect={closeThen(onDelete)}><Trans>Delete</Trans></SidebarMenuItem>
    </SidebarMenu>
  );
}
