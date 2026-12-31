import { projectRowIndent } from './sidebar-row';

export interface SidebarDropSlotProps {
  projectName: string;
  heightPx: number;
  isGrouped: boolean;
}

/**
 * Where a project dragged in from another group will land: a dimmed copy of
 * its row inside the targeted group, the way the dragged row fills its slot in
 * its own group. Not a droppable, and a picture only, so it carries no row test
 * id and is hidden from assistive tech. Its height is the dragged row's, which
 * the drag's static hit map counts on (`toStaticY`, sidebar-drop.ts).
 */
export function SidebarDropSlot({ projectName, heightPx, isGrouped }: SidebarDropSlotProps) {
  return (
    <div
      aria-hidden
      data-testid="sidebar-drop-slot"
      style={{ height: heightPx, opacity: 0.4 }}
      className={`mx-1 box-border flex items-center rounded-md pr-1 text-sm text-fg-muted ${projectRowIndent(isGrouped)}`}
    >
      <span className="truncate font-medium min-w-0 select-none">{projectName}</span>
    </div>
  );
}
