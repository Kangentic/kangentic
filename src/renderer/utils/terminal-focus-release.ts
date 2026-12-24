/**
 * How the whole-window `ErrorBoundary` empties the focused-terminal set without
 * importing `focused-terminals.ts`.
 *
 * The boundary is a class, and Fast Refresh remounts a class whenever its module
 * is re-evaluated. While it imported the registry, an edit to that file, or to
 * anything it imports, remounted the whole window and destroyed every Browser
 * pane guest. The registry registers its release here instead, so its own edits
 * stop short of the boundary. Keep this module free of imports.
 */

// hmr-safe: an edit here also re-evaluates focused-terminals.ts, which registers
// again. The boundary's old copy keeps the last release, and both empty one shared set.
let release: (() => void) | null = null;

/** Called by `focused-terminals.ts` each time it is evaluated, so the newest copy answers. */
export function registerTerminalFocusRelease(releaseFocus: () => void): void {
  release = releaseFocus;
}

/** Empty this window's focused-terminal set. Does nothing in a window that loaded no terminal. */
export function releaseTerminalFocus(): void {
  release?.();
}
