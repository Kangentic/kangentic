import {
  ArrowDown, ArrowUp, CopyPlus, Folder, FolderOpen, FolderTree, Pencil, Settings, Settings2, SquareKanban, Trash2,
} from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Project, ProjectGroup } from '../../../../shared/types';
import { SidebarMenu, SidebarMenuDivider, SidebarMenuFlyout, SidebarMenuItem, type MenuPoint } from './SidebarMenu';

export interface ProjectContextMenuProps {
  position: MenuPoint;
  project: Project;
  groups: ProjectGroup[];
  /** With several boards, Edit columns and Duplicate board are in each board's own menu. */
  hasSeveralBoards: boolean;
  /** False while the project's boards are not known: its database is from before boards, and nobody has opened it since. */
  canDuplicateBoard: boolean;
  isFirst: boolean;
  isLast: boolean;
  onRename: () => void;
  onEditColumns: () => void;
  onOpenSettings: () => void;
  onOpenInExplorer: () => void;
  onAddBoard: () => void;
  onDuplicateBoard: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  /** Null takes the project out of its group. */
  onMoveToGroup: (groupId: string | null) => void;
  onDelete: () => void;
  onClose: () => void;
}

export function ProjectContextMenu({
  position,
  project,
  groups,
  hasSeveralBoards,
  canDuplicateBoard,
  isFirst,
  isLast,
  onRename,
  onEditColumns,
  onOpenSettings,
  onOpenInExplorer,
  onAddBoard,
  onDuplicateBoard,
  onMoveUp,
  onMoveDown,
  onMoveToGroup,
  onDelete,
  onClose,
}: ProjectContextMenuProps) {
  const { t } = useLingui();
  const closeThen = (action: () => void) => () => { onClose(); action(); };
  const otherGroups = groups.filter((group) => group.id !== project.group_id);
  return (
    <SidebarMenu position={position} onClose={onClose} testId="project-context-menu">
      <SidebarMenuItem icon={Pencil} onSelect={closeThen(onRename)}><Trans>Rename</Trans></SidebarMenuItem>
      {!hasSeveralBoards && (
        <SidebarMenuItem icon={Settings2} onSelect={closeThen(onEditColumns)}><Trans>Edit columns</Trans></SidebarMenuItem>
      )}
      <SidebarMenuItem icon={Settings} onSelect={closeThen(onOpenSettings)}><Trans>Project settings</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={FolderOpen} onSelect={closeThen(onOpenInExplorer)}><Trans>Open in Explorer</Trans></SidebarMenuItem>
      <SidebarMenuDivider />
      <SidebarMenuItem icon={SquareKanban} onSelect={closeThen(onAddBoard)}><Trans>Add board</Trans></SidebarMenuItem>
      {!hasSeveralBoards && (
        <SidebarMenuItem
          icon={CopyPlus}
          disabled={!canDuplicateBoard}
          disabledReason={t`Open this project first`}
          onSelect={closeThen(onDuplicateBoard)}
          testId="project-duplicate-board"
        >
          <Trans>Duplicate board</Trans>
        </SidebarMenuItem>
      )}
      <SidebarMenuDivider />
      <SidebarMenuItem icon={ArrowUp} disabled={isFirst} onSelect={closeThen(onMoveUp)}><Trans>Move up</Trans></SidebarMenuItem>
      <SidebarMenuItem icon={ArrowDown} disabled={isLast} onSelect={closeThen(onMoveDown)}><Trans>Move down</Trans></SidebarMenuItem>
      {otherGroups.length > 0 && (
        <SidebarMenuFlyout icon={FolderTree} label={<Trans>Move to group</Trans>} testId="project-move-to-group">
          {otherGroups.map((group) => (
            <SidebarMenuItem key={group.id} icon={FolderTree} onSelect={closeThen(() => onMoveToGroup(group.id))}>
              {group.name}
            </SidebarMenuItem>
          ))}
        </SidebarMenuFlyout>
      )}
      {project.group_id && (
        <SidebarMenuItem icon={Folder} onSelect={closeThen(() => onMoveToGroup(null))}><Trans>Remove from group</Trans></SidebarMenuItem>
      )}
      <SidebarMenuDivider />
      <SidebarMenuItem icon={Trash2} danger onSelect={closeThen(onDelete)}><Trans>Delete</Trans></SidebarMenuItem>
    </SidebarMenu>
  );
}
