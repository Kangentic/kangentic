import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useUsageDashboardStore } from '../../stores/usage-dashboard-store';
import { enqueueUsage } from '../../lib/session-update-coalescer';
import { PopOutStatsRoot } from '../roots/PopOutStatsRoot';
import type { SurfaceDescriptor } from '../surface-registry';

/**
 * How long the first read waits for the config before it goes without it. A
 * config read that fails never lands, and the window must still show figures.
 */
const CONFIG_WAIT_CEILING_MS = 2_000;

/** Resolves once this window's first config read has landed, at the ceiling, or on abort. */
function configLanded(signal: AbortSignal): Promise<void> {
  if (useConfigStore.getState().configLoaded) return Promise.resolve();
  return new Promise((resolve) => {
    const settle = () => {
      clearTimeout(ceiling);
      unsubscribe();
      signal.removeEventListener('abort', settle);
      resolve();
    };
    const ceiling = setTimeout(settle, CONFIG_WAIT_CEILING_MS);
    // Registered after the usage store's own config subscription, so by the
    // time this one hears the config, that one has adopted the saved range.
    const unsubscribe = useConfigStore.subscribe((state) => {
      if (state.configLoaded) settle();
    });
    signal.addEventListener('abort', settle);
  });
}

export const statsSurface: SurfaceDescriptor<'stats'> = {
  kind: 'stats',
  Root: PopOutStatsRoot,

  bootstrap: (_params, { signal }) => {
    // Projects for the scope picker.
    void useProjectStore.getState().loadProjects();

    // This window's OWN usage-dashboard-store instance starts closed, with the
    // default range and no project. Its first read waits for the two things
    // that decide what it asks for: the current project (the scope) and the
    // config (the saved range and scope kind). A read sent before them asked
    // for All Projects over Live, the most expensive read there is, and the
    // read the window needed then queued behind it on the index's one thread:
    // 5 to 7 seconds for the first figures, against 1.2 to 1.6 for the one
    // read. Until it opens, the body draws its tiles pulsing.
    void Promise.all([useProjectStore.getState().loadCurrent(), configLanded(signal)]).then(() => {
      if (signal.aborted) return;
      // Opening flips the store on (so the body's own polls stop being no-ops)
      // and starts the one read.
      useUsageDashboardStore.getState().open();
    });

    // Live usage pushes -> coalescer -> session-store.sessionUsage, which
    // StatsDashboardBody already subscribes for its debounced refetch. This is
    // the one wire the pop-out needs beyond what StatsDashboardBody already does.
    const unsubscribe = window.electronAPI.sessions.onUsage((sessionId, data) => enqueueUsage(sessionId, data));
    signal.addEventListener('abort', unsubscribe);
  },

  hmrResync: () => {
    // A no-op until the first read has opened the store, which is what it waits for.
    void useUsageDashboardStore.getState().loadDashboardStats({ force: true });
  },

  inAppSurface: 'stats-overlay',
};
