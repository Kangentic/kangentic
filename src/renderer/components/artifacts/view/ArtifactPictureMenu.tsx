import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { placeContextMenu, type MenuPlacement } from '../../board/context-menu-placement';
import type { ArtifactPictureMenuState } from './use-artifact-picture-menu';

/**
 * The right-click menu of an artifact card, a Timeline card or a board on the canvas (#1370): one
 * row, Copy image. It sits at the press point, moved inside the window, on the body so no
 * clipping box cuts it. It closes on a press outside, on Escape, and when the window loses focus,
 * which is what a press on the canvas does, since the canvas is a page of its own.
 */
export function ArtifactPictureMenu({ menu, onCopy, onClose }: {
  menu: ArtifactPictureMenuState;
  onCopy: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const { x: pointerX, y: pointerY } = menu;
  const [placement, setPlacement] = useState<MenuPlacement>({ left: pointerX, top: pointerY, maxHeight: undefined });

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    setPlacement(placeContextMenu(
      { x: pointerX, y: pointerY },
      { width: element.offsetWidth, height: element.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    ));
  }, [pointerX, pointerY]);

  useEffect(() => {
    const onPress = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    // Registered after the Timeline's own capture listener, which yields to an open menu.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener('mousedown', onPress, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('mousedown', onPress, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={menuRef}
      className="fixed z-[2147483646] min-w-[160px] rounded-lg border border-edge bg-surface-raised py-1 shadow-xl overlay-popover-in"
      style={{ left: placement.left, top: placement.top, transformOrigin: 'top left' }}
      onContextMenu={(event) => event.preventDefault()}
      data-dismissable-layer
      data-testid="artifact-picture-menu"
    >
      <button
        type="button"
        onClick={onCopy}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-fg-secondary hover:bg-surface-hover/40"
        data-testid="artifact-picture-menu-copy"
      >
        <Copy size={14} className="text-fg-faint" aria-hidden="true" />
        <Trans>Copy image</Trans>
      </button>
    </div>,
    document.body,
  );
}
