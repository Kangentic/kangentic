export interface SidebarDragGhostProps {
  name: string;
  isActive: boolean;
}

/** What follows the pointer while a project or a board is dragged. */
export function SidebarDragGhost({ name, isActive }: SidebarDragGhostProps) {
  return (
    <div
      className={`bg-surface-raised border rounded px-3 py-1.5 text-sm shadow-lg opacity-90 ${
        isActive ? 'border-accent text-fg' : 'border-edge text-fg-muted'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-fg-faint" />
        <span className="truncate font-medium">{name}</span>
      </div>
    </div>
  );
}
