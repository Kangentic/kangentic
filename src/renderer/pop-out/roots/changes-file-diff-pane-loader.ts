import { createChunkLoader } from '../../utils/chunk-loader';
import type { ChangesFileDiffPane } from './ChangesFileDiffPane';

export type ChangesFileDiffPaneComponent = typeof ChangesFileDiffPane;

// The pane's chunk holds Monaco, so it loads through a dynamic import and never
// joins the entry's static graph (see the lazy-monaco assertion in
// scripts/build.js). The type import above is erased.
//
// The surface's prewarm and bootstrap start this load and the root renders from
// it, in place of React.lazy: see `chunk-loader.ts` for what the lazy form
// costs. In a packaged build (measured on Windows) it kept a window with its
// content in hand at 15 ms waiting for its file list read, at about 85 ms.
export const changesFileDiffPaneLoader = createChunkLoader<ChangesFileDiffPaneComponent>(() =>
  import('./ChangesFileDiffPane').then((module) => module.ChangesFileDiffPane),
);
