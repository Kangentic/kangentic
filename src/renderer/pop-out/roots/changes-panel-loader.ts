import { createChunkLoader } from '../../utils/chunk-loader';

// The Changes panel's chunk holds Monaco, so it loads through a dynamic import
// and never joins the entry's static graph (see the lazy-monaco assertion in
// scripts/build.js). The detached Changes window reads it from this loader in
// place of React.lazy, so a loaded panel renders on its first commit: see
// `chunk-loader.ts` for what the lazy form cost.
export const changesPanelLoader = createChunkLoader(() =>
  import('../../components/dialogs/task-detail/changes/ChangesPanel').then((module) => module.ChangesPanel),
);
