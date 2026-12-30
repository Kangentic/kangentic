/**
 * A menu's flyout that renders in a portal sits outside the menu's own element,
 * so the menu's outside-press check would read a press on it as outside and
 * close before the click lands. The flyout's root carries `data-menu-flyout`, and
 * every menu that hosts one asks this first.
 */
export function isInMenuFlyout(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-menu-flyout]') !== null;
}
