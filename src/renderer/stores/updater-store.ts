import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import type { ReleaseHistoryEntry, UpdateInstallAnswer, UpdateStatus } from '../../shared/types';
import { reportRendererFailure } from '../utils/renderer-failure';

/** The status before main's first answer: nothing to show yet. */
export const INITIAL_UPDATE_STATUS: UpdateStatus = { phase: 'idle', passwordRequired: false, supported: false };

export type ReleaseHistoryState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; releases: ReleaseHistoryEntry[] }
  | { state: 'error' };

/** What the launch check found, for `finishLaunchCheck`. */
export interface LaunchCheckResult {
  /** This launch is the first on its version, so it opens on the Updates page. */
  landing: boolean;
  /** The version the user last left the page on. Empty when none is recorded. */
  previousVersion: string;
  /** The version this app runs. */
  runningVersion: string;
}

interface UpdaterState {
  /** Main's updater status, kept current by the `updater.onStatus` push. */
  status: UpdateStatus;
  /** True while the Updates page is showing (task #1264). Never persisted. */
  pageOpen: boolean;
  /** Published releases for Earlier releases, loaded when the page opens. */
  history: ReleaseHistoryState;
  /**
   * The pending version the last history load was asked for, so a list that
   * lacks it (GitHub not caught up yet, or a filtered prerelease) is loaded
   * again once for that version, not on every status push.
   */
  historyRequestedFor: string | undefined;
  /** Earlier releases the user opened on the page. */
  expandedVersions: string[];
  /** True while a Check for updates the user asked for is running. */
  checking: boolean;
  /** The "A new update" toast still up, so a newer version updates it in place. */
  newUpdateToastId: string | null;
  /**
   * The launch check has run (App.tsx). The content area paints nothing before
   * it, so the board never shows ahead of the page a launch opens on.
   */
  launchChecked: boolean;
  /** The page is up because this launch is the first on a new version (task #1425). */
  landing: boolean;
  /** The version last seen before this launch landed, kept for the whole run. Null when it did not land. */
  previousVersion: string | null;

  /** Record the launch check, opening the page in the same update when it lands. Only the first call counts. */
  finishLaunchCheck: (result: LaunchCheckResult) => void;
  /** The user left the page this launch opened on. */
  endLanding: () => void;
  receiveStatus: (status: UpdateStatus) => void;
  /** Re-read main's status (boot, and the HMR re-sync). */
  loadStatus: () => Promise<void>;
  openPage: () => void;
  closePage: () => void;
  togglePage: () => void;
  /** Load the release history, unless it is loading or loaded. */
  loadHistory: () => Promise<void>;
  toggleExpanded: (version: string) => void;
  checkNow: () => Promise<void>;
  /** Main's answer, or null when the call failed (already reported). */
  restartToUpdate: () => Promise<UpdateInstallAnswer | null>;
  cancelRestart: () => void;
  setNewUpdateToastId: (toastId: string | null) => void;
}

/**
 * Whether a settled history should load again for `version`: once per pending
 * version it does not hold, and a failed load once per new pending version.
 */
function historyNeedsReload(history: ReleaseHistoryState, version: string | undefined, requestedFor: string | undefined): boolean {
  if (version === undefined || version === requestedFor) return false;
  if (history.state === 'error') return true;
  return history.state === 'ok' && !history.releases.some((release) => release.version === version);
}

const updaterStoreInitializer: StateCreator<UpdaterState> = (set, get) => ({
  status: INITIAL_UPDATE_STATUS,
  pageOpen: false,
  history: { state: 'idle' },
  historyRequestedFor: undefined,
  expandedVersions: [],
  checking: false,
  newUpdateToastId: null,
  launchChecked: false,
  landing: false,
  previousVersion: null,

  finishLaunchCheck: ({ landing, previousVersion, runningVersion }) => {
    if (get().launchChecked) return;
    if (!landing) {
      set({ launchChecked: true });
      return;
    }
    // One `set`, so no render sees the check done and the page not up yet. The
    // running release is opened for when a newer update holds the header card
    // and leaves it first in Earlier releases.
    set({ launchChecked: true, landing: true, pageOpen: true, previousVersion, expandedVersions: [runningVersion] });
  },

  endLanding: () => {
    set({ landing: false });
  },

  receiveStatus: (status) => {
    const { history, historyRequestedFor } = get();
    const reload = historyNeedsReload(history, status.version, historyRequestedFor);
    set({ status, ...(reload ? { history: { state: 'idle' } } : {}) });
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
    // Reopening the page tries a failed history load again.
    set({ pageOpen: true, ...(get().history.state === 'error' ? { history: { state: 'idle' } } : {}) });
  },

  closePage: () => {
    if (get().pageOpen) set({ pageOpen: false });
  },

  togglePage: () => {
    if (get().pageOpen) get().closePage();
    else get().openPage();
  },

  loadHistory: async () => {
    const { history, status } = get();
    if (history.state === 'loading' || history.state === 'ok') return;
    const requestedFor = status.version;
    set({ history: { state: 'loading' }, historyRequestedFor: requestedFor });
    let loaded: ReleaseHistoryState;
    try {
      const result = await window.electronAPI.updater.getReleaseHistory();
      loaded = result.ok ? { state: 'ok', releases: result.releases } : { state: 'error' };
    } catch (error) {
      loaded = { state: 'error' };
      reportRendererFailure('updater', 'load_history', error);
    }
    // A newer version pushed while this load was in flight gets its own load.
    const reload = historyNeedsReload(loaded, get().status.version, requestedFor);
    set({ history: reload ? { state: 'idle' } : loaded });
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

  restartToUpdate: async () => {
    try {
      return await window.electronAPI.updater.installUpdate();
    } catch (error) {
      reportRendererFailure('updater', 'install', error);
      return null;
    }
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
