/**
 * The app rail's width, and the edge every layer under the title bar starts at.
 *
 * The rail is chrome, like the title bar: nothing covers it. A layer that fills
 * the window below the title bar (a page such as Agent Monitor, a window layer,
 * the Command Terminal, a maximized dialog) is `fixed`, and it starts at the
 * rail's right edge, never at the window's. `tests/unit/chrome-layer-inset.test.ts`
 * fails a layer that pairs `top-10` with `left-0` or `inset-x-0`.
 *
 * Both class names are complete literals, because Tailwind reads source text.
 */

/** 64px, Tailwind's `w-16`. The minimum window width counts it (`src/main/index.ts`). */
export const APP_RAIL_WIDTH_PX = 64;

/** The rail's own width class. */
export const APP_RAIL_WIDTH_CLASS = 'w-16';

/** The left edge of a fixed layer beside the rail. Pair it with `right-0`. */
export const BESIDE_RAIL_CLASS = 'left-16';

/**
 * A page the rail opens slides out from the rail's edge, not from the window's
 * right side. `PAGE_SHELL_CLASS` goes on the page's fixed shell and clips the
 * slide at the rail, so the page never passes over it. `PAGE_SLIDE_CLASS` goes on
 * the element that carries the overlay phase's `panel` classes, and turns their
 * slide round (`settings-panel-in` in `index.css`). The property it sets is
 * registered there with `inherits: false`, so it turns that one element's slide
 * and never a panel's inside the page.
 */
export const PAGE_SHELL_CLASS = 'overflow-hidden';
export const PAGE_SLIDE_CLASS = '[--panel-slide-from:-100%]';
