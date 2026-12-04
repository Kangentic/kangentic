import type { ReactNode } from 'react';

interface StackedPillProps {
  /** Whether the pill stands for several links. One link draws the pill alone. */
  stacked: boolean;
  /** The pill's own fill class, which the sheet behind it repeats. */
  sheetClassName: string;
  /** Classes for the wrapper: the pill's slot on its row. */
  className?: string;
  children: ReactNode;
}

/**
 * A card pill that stands for several links (#1317): several issues,
 * or several artifacts. The pill shows the first link, and a narrower sheet
 * shows just past its right edge to say there are more. No count.
 *
 * The sheet sits 1px past the pill and is 2px shorter at each end, so every pill
 * on a row keeps one top edge. It repeats the pill's own fill rather than an
 * opaque copy of the card behind it, because the card is translucent and the
 * gap between the two is real space. The wrapper reserves the sheet's room on
 * its right, so the row's 6px gap is measured from the sheet.
 */
export function StackedPill({ stacked, sheetClassName, className, children }: StackedPillProps) {
  if (!stacked) return <span className={`relative flex min-w-0 ${className ?? ''}`}>{children}</span>;
  return (
    <span className={`relative flex min-w-0 mr-1 ${className ?? ''}`} data-stacked-pill>
      {children}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-[calc(100%+1px)] top-[2px] bottom-[2px] w-[3px] rounded-r-[4px] ${sheetClassName}`}
      />
    </span>
  );
}
