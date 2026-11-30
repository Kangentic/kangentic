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
 * The header row of a page the rail opens (Agent Monitor, Knowledge Graph, Usage,
 * Announcements). These pages open and close in place, with no motion and no
 * close button: the rail, Escape and the page's own lit rail item close them.
 *
 * 49px is the height the old 28px close button gave the row (`py-2.5` around it
 * plus the 1px bottom border; Tailwind's preflight makes it border-box). Without
 * the button the rows fell to 47px (the 26px pop-out pill) and 41px (News, title
 * only), so the header edge moved as the rail switched pages. The Changes panel's
 * header shares `DetachableSurfaceHeader` and keeps its own default.
 */
export const PAGE_HEADER_CLASS = 'h-[49px] px-4';
