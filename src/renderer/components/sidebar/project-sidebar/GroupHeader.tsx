import React, { useState, useRef, useEffect } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { ChevronDown, ChevronRight, Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { CountBadge } from '../../CountBadge';
import { Tooltip } from '../../Tooltip';
import type { ProjectGroup } from '../../../../shared/types';
import { groupHeaderId } from './sidebar-drop';

export interface GroupHeaderProps {
  group: ProjectGroup;
  projectCount: number;
  isRenaming: boolean;
  onToggleCollapsed: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onContextMenu: (event: React.MouseEvent, group: ProjectGroup) => void;
  onCancelRename: () => void;
}

export function GroupHeader({
  group,
  projectCount,
  isRenaming,
  onToggleCollapsed,
  onRename,
  onContextMenu,
  onCancelRename,
}: GroupHeaderProps) {
  const { t } = useLingui();
  const groupName = group.name;
  const { setNodeRef, isOver } = useDroppable({ id: groupHeaderId(group.id) });
  const [editName, setEditName] = useState(group.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isRenaming && inputRef.current) {
      setEditName(group.name);
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isRenaming, group.name]);

  const handleSubmitRename = () => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== group.name) {
      onRename(group.id, trimmed);
    } else {
      onCancelRename();
    }
  };

  const handleRowClick = (event: React.MouseEvent) => {
    if (isRenaming) return;
    const target = event.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-group-actions]')) return;
    onToggleCollapsed(group.id);
  };

  return (
    // select-none-ok: scoped to the group name span below, so it never reaches
    // the rename input this row swaps in.
    <div
      ref={setNodeRef}
      onClick={handleRowClick}
      onContextMenu={(event) => onContextMenu(event, group)}
      data-testid={`project-group-${group.id}`}
      className={`group flex items-center gap-1.5 px-3 py-2 border-t cursor-pointer transition-colors ${
        isOver
          ? 'bg-accent/10 ring-1 ring-inset ring-accent/50 border-t-accent/50'
          : 'bg-surface-hover/20 hover:bg-surface-hover/40 border-t-edge/50'
      }`}
    >
      {/* Chevron indicator */}
      <span className="flex-shrink-0 p-0.5 text-fg-muted">
        {group.is_collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
      </span>

      <div className="flex-1 min-w-0 flex items-center gap-1.5">
        {isRenaming ? (
          <input
            ref={inputRef}
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            onBlur={handleSubmitRename}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') handleSubmitRename();
              if (e.key === 'Escape') {
                setEditName(group.name);
                onCancelRename();
              }
            }}
            className="flex-1 min-w-0 text-xs font-semibold uppercase tracking-wider bg-transparent border-b border-accent text-fg outline-none px-0.5"
          />
        ) : (
          <span
            className="min-w-0 text-xs font-semibold uppercase tracking-wider text-fg-muted truncate select-none"
          >
            {group.name}
          </span>
        )}
        <CountBadge count={projectCount} variant="tinted" size="pill" className="flex-shrink-0 text-fg-muted" testId={`group-count-${group.id}`} />
      </div>

      <Tooltip label={t`Group options (or right-click)`}>
        <button
          type="button"
          data-group-actions
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onContextMenu(event, group);
          }}
          className="flex-shrink-0 p-1 rounded text-fg-disabled hover:text-fg-muted hover:bg-surface-hover/60 transition-[opacity,color,background-color] opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          data-testid={`group-menu-${group.id}`}
          aria-label={t`Open menu for group ${groupName}`}
        >
          <Ellipsis size={14} />
        </button>
      </Tooltip>
    </div>
  );
}
