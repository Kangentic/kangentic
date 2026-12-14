import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import {
  countUnreadAnnouncements,
  markArchiveEntryRead,
  type AnnouncementArchiveEntry,
} from '../../shared/release/announcements';

interface AnnouncementsState {
  /** The local archive, most recently seen first: every announcement ever active
   *  for this client, plus read-state. Backs the Announcements page and the
   *  unread badge on the rail's News item, which is the only notice a new
   *  announcement gets. It is populated from disk at mount, so it is non-empty
   *  during the 10s before the first poll and while offline. */
  history: AnnouncementArchiveEntry[];
  /** Whether the Announcements page is showing. Never persisted: a restart
   *  opens on the board, as it does for every page beside the rail. */
  pageOpen: boolean;
  /** The Earlier card opened in place on the page; null = none. The latest
   *  announcement is always written out in full, so it is never this id. */
  expandedId: string | null;

  /** Pull the archive (app mount and HMR resync, Pattern B). */
  loadHistory: () => Promise<void>;
  /** Called from the announcements:changed IPC push. */
  receiveHistory: (history: AnnouncementArchiveEntry[]) => void;
  /** Show the page. It marks the latest read once it shows it. */
  openPage: () => void;
  closePage: () => void;
  /** The rail's News item: open the page, or close it when it is showing. */
  togglePage: () => void;
  /** Open an Earlier card in place, or close the one that is open. */
  toggleExpanded: (announcementId: string) => void;
  /** Stamp an archive entry read. Optimistic, then fire-and-forget over IPC. */
  markRead: (announcementId: string) => void;
}

/** The News badge count: unread archive entries. */
export function selectUnreadAnnouncementCount(history: AnnouncementArchiveEntry[]): number {
  return countUnreadAnnouncements(history);
}

const announcementsStoreInitializer: StateCreator<AnnouncementsState> = (set, get) => ({
  history: [],
  pageOpen: false,
  expandedId: null,

  loadHistory: async () => {
    // Optional chaining: during Vite HMR full reloads the preload bridge may
    // predate this namespace (see the onPathMissing note in App.tsx).
    const history = await window.electronAPI.announcements?.getHistory();
    if (history) get().receiveHistory(history);
  },

  // A new archive can put the open Earlier card first, where it is the latest,
  // which is written out in full and is never an open card, so let go of it.
  receiveHistory: (history) => set((state) => ({
    history,
    expandedId: state.expandedId !== null && state.expandedId === history[0]?.announcement.id
      ? null
      : state.expandedId,
  })),

  openPage: () => set({ pageOpen: true }),

  closePage: () => set({ pageOpen: false, expandedId: null }),

  togglePage: () => {
    if (get().pageOpen) get().closePage();
    else get().openPage();
  },

  toggleExpanded: (announcementId) => {
    if (get().expandedId === announcementId) {
      set({ expandedId: null });
      return;
    }
    // Opening a card shows its full content, which is what read means.
    get().markRead(announcementId);
    set({ expandedId: announcementId });
  },

  markRead: (announcementId) => {
    const { history } = get();
    const stamped = markArchiveEntryRead(history, announcementId, new Date());
    // Update optimistically so the badge never lags a round-trip. Identity means
    // the local copy had nothing to change, so skip the re-render only.
    if (stamped !== history) set({ history: stamped });
    // The IPC fires UNCONDITIONALLY, even when the local copy changed nothing.
    // Main owns the durable archive, and this store's `history` can be behind
    // it: the push that carries a new announcement and the mount-time
    // loadHistory() race, and the page can show an entry this copy has not
    // stamped yet. Gating the write on the local copy would drop that read for
    // good. Main's handler no-ops on an unknown or already-read id, so an extra
    // call is free.
    // report-ok: main's IPC wrap reports a handler's rejection, and a read that did not
    // persist shows as unread again after the next archive load.
    void window.electronAPI.announcements?.markRead(announcementId).catch(() => undefined);
  },
});

const createAnnouncementsStore = () => create<AnnouncementsState>(announcementsStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime export is the non-component hook, so it is not a
// React Fast Refresh boundary. Pin the instance in `import.meta.hot.data` so
// a Fast Refresh cannot hand a second store to the rail's News item while the
// page stays subscribed to the first.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedAnnouncementsStore: ReturnType<typeof createAnnouncementsStore> | undefined = import.meta.hot?.data?.announcementsStore;
if (preservedAnnouncementsStore) refreshPinnedStore(preservedAnnouncementsStore, announcementsStoreInitializer);

export const useAnnouncementsStore = preservedAnnouncementsStore ?? createAnnouncementsStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.announcementsStore = useAnnouncementsStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
