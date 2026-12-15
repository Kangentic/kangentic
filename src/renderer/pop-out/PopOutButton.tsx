import { SquareArrowUpRightExit } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { usePopOut } from './usePopOut';
import { Tooltip } from '../components/Tooltip';
import type { PopOutKind, PopOutParamsByKind } from '../../shared/pop-out/pop-out';

/** Always-visible pop-out control for a surface's in-app header. Opens the surface's
 *  detached window, or focuses it if already open. */
export function PopOutButton<K extends PopOutKind>({ kind, params, label, labeled = false, onBeforeOpen }: {
  kind: K;
  params: PopOutParamsByKind[K];
  /** The button's name and tip, when it should not follow the window's state. */
  label?: string;
  /**
   * Show the name as text in a pill instead of an icon with a tip. For a header
   * with room for it (the pages the app rail opens); the Changes panel and the
   * Browser pane are narrow and keep the icon.
   */
  labeled?: boolean;
  /** Runs before the window opens, which waits for it: state the new window reads from disk. */
  onBeforeOpen?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const { isOpen, open, focus } = usePopOut(kind, params);
  const name = label ?? (isOpen ? t`Focus detached window` : t`Open in new window`);
  const handleClick = () => {
    if (isOpen) focus();
    else if (onBeforeOpen) void onBeforeOpen().then(open);
    else open();
  };

  if (labeled) {
    // The title bar's Command Terminal pill at rest: an edge border, round ends,
    // 12px medium text and a 16px icon, hovering to half the hover fill. Its right
    // padding is even with the left (that pill's wider `pr-3.5` only clears its
    // count badge). The text names the button, so there is no tip to repeat it.
    return (
      <button
        type="button"
        onClick={handleClick}
        className="flex items-center gap-1.5 rounded-full border border-edge py-1 pl-2 pr-2.5 text-xs font-medium text-fg-muted hover:text-fg hover:bg-surface-hover/50 transition-colors"
        data-testid={`pop-out-button-${kind}`}
      >
        <SquareArrowUpRightExit size={16} aria-hidden />
        <span className="whitespace-nowrap">{name}</span>
      </button>
    );
  }

  return (
    <Tooltip label={name}>
      <button
        type="button"
        onClick={handleClick}
        className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
        aria-label={name}
        data-testid={`pop-out-button-${kind}`}
      >
        <SquareArrowUpRightExit size={16} />
      </button>
    </Tooltip>
  );
}
