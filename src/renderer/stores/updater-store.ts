import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import type { ReleaseHistoryEntry, UpdateStatus } from '../../shared/types';
import { reportRendererFailure } from '../utils/renderer-failure';

/** The status before main's first answer: nothing to show yet. */
export const INITIAL_UPDATE_STATUS: UpdateStatus = { phase: 'idle', passwordRequired: false, supported: false };

export type ReleaseHistoryState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; releases: ReleaseHistoryEntry[] }
  | { state: 'error' };

interface UpdaterState {
  /** Main's updater status, kept current by the `updater.onStatus` push. */
  status: UpdateStatus;
  /** True while the Updates page is showing (task #1264). Never persisted. */
  pageOpen: boolean;
  /** Published releases for Earlier releases, loaded when the page opens. */
  history: ReleaseHistoryState;
  /** Earlier releases the user opened on the page. */
  expandedVersions: string[];
  /** True while a Check for updates the user asked for is running. */
  checking: boolean;
  /** The "A new update" toast still up, so a newer version updates it in place. */
  newUpdateToastId: string | null;

  receiveStatus: (status: UpdateStatus) => void;
  /** Re-read main's status (boot, and the HMR re-sync). */
  loadStatus: () => Promise<void>;
  openPage: () => void;
  closePage: () => void;
  togglePage: () => void;
  /** Load the release history, unless it is loaded and already holds the newest version known. */
  loadHistory: () => Promise<void>;
  toggleExpanded: (version: string) => void;
  checkNow: () => Promise<void>;
  restartToUpdate: () => void;
  cancelRestart: () => void;
  setNewUpdateToastId: (toastId: string | null) => void;
}

const updaterStoreInitializer: StateCreator<UpdaterState> = (set, get) => ({
  status: INITIAL_UPDATE_STATUS,
  pageOpen: false,
  history: { state: 'idle' },
  expandedVersions: [],
  checking: false,
  newUpdateToastId: null,

  receiveStatus: (status) => {
    const { history } = get();
    // A newer release than the loaded list holds: load the list again next time.
    const newest = history.state === 'ok' ? history.releases[0]?.version : undefined;
    const historyIsStale = history.state === 'ok' && status.version !== undefined && status.version !== newest
      && !history.releases.some((release) => release.version === status.version);
    set({ status, ...(historyIsStale ? { history: { state: 'idle' } } : {}) });
  },

  loadStatus: async () => {
    try {
      const status = await window.electronAPI.updater.getStatus();
      get().receiveStatus(status);
    } catch (error) {
      reportRendererFailure('updater', 'load_status', error);
    }
  },

  openPage: () => {
    set({ pageOpen: true });
  },

  closePage: () => {
    set({ pageOpen: false });
  },

  togglePage: () => {
    set({ pageOpen: !get().pageOpen });
  },

  loadHistory: async () => {
    const { history } = get();
    if (history.state === 'loading' || history.state === 'ok') return;
    set({ history: { state: 'loading' } });
    try {
      const result = await window.electronAPI.updater.getReleaseHistory();
      set({ history: result.ok ? { state: 'ok', releases: result.releases } : { state: 'error' } });
    } catch (error) {
      set({ history: { state: 'error' } });
      reportRendererFailure('updater', 'load_history', error);
    }
  },

  toggleExpanded: (version) => {
    const { expandedVersions } = get();
    set({
      expandedVersions: expandedVersions.includes(version)
        ? expandedVersions.filter((expanded) => expanded !== version)
        : [...expandedVersions, version],
    });
  },

  checkNow: async () => {
    if (get().checking) return;
    set({ checking: true });
    try {
      await window.electronAPI.updater.checkForUpdate();
    } catch (error) {
      reportRendererFailure('updater', 'check', error);
    } finally {
      set({ checking: false });
    }
  },

  restartToUpdate: () => {
    void window.electronAPI.updater.installUpdate()
      .catch((error: unknown) => { reportRendererFailure('updater', 'install', error); });
  },

  cancelRestart: () => {
    void window.electronAPI.updater.cancelInstall()
      .catch((error: unknown) => { reportRendererFailure('updater', 'cancel_install', error); });
  },

  setNewUpdateToastId: (toastId) => {
    set({ newUpdateToastId: toastId });
  },
});

const createUpdaterStore = () => create<UpdaterState>(updaterStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime export is the non-component `useUpdaterStore`, so it
// is not a React Fast Refresh boundary. Pin the instance in
// `import.meta.hot.data` so a Fast Refresh cannot hand a second store to the
// rail while the Updates page stays subscribed to the first.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedUpdaterStore: ReturnType<typeof createUpdaterStore> | undefined = import.meta.hot?.data?.updaterStore;
if (preservedUpdaterStore) refreshPinnedStore(preservedUpdaterStore, updaterStoreInitializer);

export const useUpdaterStore = preservedUpdaterStore ?? createUpdaterStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.updaterStore = useUpdaterStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
