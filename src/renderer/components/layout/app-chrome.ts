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
 * The height of the header row under the title bar, its 1px bottom line included:
 * the board toolbar, the project panel's header, the rail's Projects item and every
 * rail page's header. One number, so the toolbar's line runs from the rail to the
 * window's edge, and the lit Projects fill ends on it (#1363).
 */
export const BOARD_TOOLBAR_HEIGHT_PX = 51;

/**
 * The height of the project panel's footer row (Add project), its 1px top line
 * included, and of the rail's Settings item beside it. Settings starts on the
 * footer's line and ends on the status bar's, as Projects does at the top.
 */
export const PANEL_FOOTER_HEIGHT_PX = 47;

/**
 * The header row of a page the rail opens (Agent Monitor, Knowledge Graph, Usage,
 * Workflows, News, Update). These pages open and close in place, with no motion and
 * no close button: the rail, Escape and the page's own lit rail item close them.
 *
 * `BOARD_TOOLBAR_HEIGHT_PX` tall, so a page's header line is the board toolbar's
 * line and the switch between the board and a page never moves it. The class
 * spells the number out because Tailwind reads source text. A page draws no top
 * line of its own: the title bar's line is the only one above the header. The
 * Changes panel's header shares `DetachableSurfaceHeader` and keeps its own default.
 */
export const PAGE_HEADER_CLASS = 'h-[51px] px-4';
