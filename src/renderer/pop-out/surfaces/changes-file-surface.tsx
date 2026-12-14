import { PopOutChangesFileRoot } from '../roots/PopOutChangesFileRoot';
import { changesFileDiffPaneLoader } from '../roots/changes-file-diff-pane-loader';
import type { SurfaceDescriptor } from '../surface-registry';
import { reportRendererFailure } from '../../utils/renderer-failure';

export const changesFileSurface: SurfaceDescriptor<'changes-file'> = {
  kind: 'changes-file',
  Root: PopOutChangesFileRoot,

  bootstrap: (_params, _context) => {
    // Warm the Monaco-bearing pane chunk so it downloads in parallel with the
    // root's first data fetch; the root reads the same load from the loader.
    // Kicked here (a pop-out renderer only) rather than at the root's
    // module scope, which would make the MAIN window fetch the Monaco chunk at
    // startup (see the lazy-monaco assertion in scripts/build.js).
    changesFileDiffPaneLoader.start();
    // No store hydration: this surface resolves everything from its params boot
    // seed (see PopOutChangesFileParams), so there is nothing to load - store
    // round trips here would only delay the first paint. Live diff updates are
    // the root's own git.subscribeDiff / onDiffChanged wiring.
  },

  prewarm: () => {
    // The pane's chunk, which every open of this kind loads, and then one
    // throwaway diff editor (see prewarm-diff-editor.ts for what that buys).
    // Both are dynamic imports, as in bootstrap, so the main window loads neither.
    // Loading the pane through the loader is what lets an adopted window's
    // first render be the pane itself.
    changesFileDiffPaneLoader.start();
    import('../roots/prewarm-diff-editor')
      .then((module) => {
        module.prewarmDiffEditor();
      })
      .catch((error: unknown) => {
        reportRendererFailure('pop_out', 'prewarm', error);
      });
  },

  hmrResync: () => {
    // No stores to re-sync (see bootstrap); the root's own fetch state survives
    // Fast Refresh, and the watcher subscription re-registers on remount.
  },

  // Additive surface: a detached read of ONE file. The inline diff pane it was
  // opened from stays mounted - there is no in-app counterpart to suppress.
  inAppSurface: null,
};
