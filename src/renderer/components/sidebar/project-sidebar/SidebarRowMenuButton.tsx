import type { MouseEvent } from 'react';
import { Ellipsis } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';

export interface SidebarRowMenuButtonProps {
  /** The button always shows on the selected row, and on hover or focus on the others. */
  isSelected: boolean;
  /** Names the row whose menu it opens. */
  label: string;
  testId: string;
  onOpen: (event: MouseEvent) => void;
}

/** The menu button at the end of a project's or a board's row. */
export function SidebarRowMenuButton({ isSelected, label, testId, onOpen }: SidebarRowMenuButtonProps) {
  const { t } = useLingui();
  return (
    <Tooltip label={t`More options`}>
      <button
        type="button"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(event);
        }}
        className={`-ml-1 flex-shrink-0 p-1 rounded transition-[opacity,color,background-color] outline-none ${
          isSelected
            ? 'opacity-100 text-fg-muted hover:text-fg hover:bg-surface-hover'
            : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-fg-disabled hover:text-fg-muted hover:bg-surface-hover/60'
        }`}
        data-testid={testId}
        aria-label={label}
      >
        <Ellipsis size={14} />
      </button>
    </Tooltip>
  );
}
