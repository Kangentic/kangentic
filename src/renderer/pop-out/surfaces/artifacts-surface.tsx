import { useConfigStore } from '../../stores/config-store';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { PopOutArtifactsRoot } from '../roots/PopOutArtifactsRoot';
import type { SurfaceDescriptor } from '../surface-registry';

/**
 * A task's Artifacts view in a window of its own (#1370). This renderer runs no
 * App.tsx, so it follows the artifacts push itself (declared in the kind's
 * `channels`) and reads the task by its params, never from the board.
 */
export const artifactsSurface: SurfaceDescriptor<'artifacts'> = {
  kind: 'artifacts',
  Root: PopOutArtifactsRoot,

  bootstrap: (_params, { signal }) => {
    void useConfigStore.getState().loadConfig();
    const unsubscribe = window.electronAPI.localArtifacts.onChanged((changed) => {
      useLocalArtifactsStore.getState().applyChanged(changed);
    });
    signal.addEventListener('abort', unsubscribe);
  },

  hmrResync: () => {
    void useConfigStore.getState().loadConfig();
  },

  inAppSurface: 'artifacts-view',
};
