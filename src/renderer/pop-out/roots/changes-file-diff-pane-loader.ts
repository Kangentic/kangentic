import type { ChangesFileDiffPane } from './ChangesFileDiffPane';

export type ChangesFileDiffPaneComponent = typeof ChangesFileDiffPane;

// The pane's chunk holds Monaco, so it loads through a dynamic import and never
// joins the entry's static graph (see the lazy-monaco assertion in
// scripts/build.js). The type import above is erased.
//
// The root reads the loaded component from here in place of React.lazy and a
// Suspense boundary. A lazy component suspends on its first render even when
// its chunk is already loaded, React commits the boundary's fallback, and it
// then holds the pane's own commit for up to 300 ms after that fallback unless
// another update lands first. In a packaged build (measured on Windows) that kept a window with its
// content in hand at 15 ms waiting for its file list read, at about 85 ms.
// A state update from this promise commits as soon as it renders.
//
// Both values start over when this module is evaluated again in dev, and the
// next call reads the chunk from the module map.
let loadedPane: ChangesFileDiffPaneComponent | null = null; // hmr-safe: a re-evaluation loads the chunk again from the module map, at no cost.
let paneLoad: Promise<ChangesFileDiffPaneComponent> | null = null; // hmr-safe: as loadedPane, a fresh load is the reset value.

/**
 * Starts the pane chunk's load without waiting on it. A failed load is the
 * root's to show: its own wait on the same promise rejects, and its error
 * boundary shows and reports that one.
 */
export function startChangesFileDiffPaneLoad(): void {
  loadChangesFileDiffPane().catch(() => {
    // report-ok: the root's own wait on this promise rejects too, and its error boundary shows and reports that one.
  });
}

/** Starts the pane chunk's load, once, and resolves with the pane. */
export function loadChangesFileDiffPane(): Promise<ChangesFileDiffPaneComponent> {
  paneLoad ??= import('./ChangesFileDiffPane').then((module) => {
    loadedPane = module.ChangesFileDiffPane;
    return module.ChangesFileDiffPane;
  });
  return paneLoad;
}

/** The pane when its chunk has loaded, for a first render that needs no wait. */
export function peekChangesFileDiffPane(): ChangesFileDiffPaneComponent | null {
  return loadedPane;
}
