import type { Menu } from 'electron';

/**
 * The main window's native context menus, shown through one function so the
 * one that is open can be named and closed.
 *
 * Main shows two: the image menu ("Copy Image") for a right-click on an
 * `<img>`, and the edit menu (Copy, Paste, Select All) everywhere else. Both
 * appear only when the page did not `preventDefault` its `contextmenu` event,
 * so whether one opened is how a right-click on a component with its own menu
 * is checked: the component's menu shows and the native one does not.
 *
 * The dev inspection bridge reads `currentNativeContextMenu` after a
 * right-click it sends, reports the menu, and closes it, so a native popup
 * never stays on the screen behind a dev tool call or blocks the next one.
 */

export type NativeContextMenuKind = 'image' | 'edit';

export interface NativeContextMenuRecord {
  kind: NativeContextMenuKind;
  /** The menu's item labels, separators left out, as the user reads them. */
  labels: string[];
  /** `Date.now()` when the menu was asked to show. */
  openedAt: number;
}

let openMenu: { menu: Menu; record: NativeContextMenuRecord } | null = null;

export function showNativeContextMenu(menu: Menu, kind: NativeContextMenuKind): void {
  const entry = {
    menu,
    record: {
      kind,
      labels: menu.items.filter((item) => item.type !== 'separator').map((item) => item.label),
      openedAt: Date.now(),
    },
  };
  openMenu = entry;
  menu.popup({
    callback: () => {
      // A later menu may have replaced this one before it closed.
      if (openMenu === entry) openMenu = null;
    },
  });
}

/** The menu on screen now, or null when none is. */
export function currentNativeContextMenu(): NativeContextMenuRecord | null {
  return openMenu?.record ?? null;
}

/** Close the menu on screen. Returns false when none was open. */
export function closeNativeContextMenu(): boolean {
  if (!openMenu) return false;
  const { menu } = openMenu;
  openMenu = null;
  menu.closePopup();
  return true;
}
