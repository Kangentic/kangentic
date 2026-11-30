import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import {
  countUnreadAnnouncements,
  markArchiveEntryRead,
  type Announcement,
  type AnnouncementArchiveEntry,
} from '../../shared/announcements';

interface AnnouncementsState {
  /** Active announcements for this client, filtered and sorted by the main
   *  process (targeting + expiry). Still CONTAINS dismissed items: dismissal
   *  is applied renderer-side against config.dismissedAnnouncementIds (see
   *  selectBannerAnnouncement), so a dismissal is instant with no IPC
   *  round-trip and the dismissal prune can see the full active set. */
  active: Announcement[];
  /** The local archive, most recently seen first: every announcement ever active
   *  for this client, plus read-state. Backs the Announcements page and the
   *  unread badge on the rail's News item, and unlike `active` it is populated
   *  from disk at mount, so it is non-empty during the 10s before the first
   *  poll and while offline. */
  history: AnnouncementArchiveEntry[];
  /** Whether the Announcements page is showing. Never persisted: a restart
   *  opens on the board, as it does for every page beside the rail. */
  pageOpen: boolean;
  /** The Earlier card opened in place on the page; null = none. The latest
   *  announcement is always written out in full, so it is never this id. */
  expandedId: string | null;

  /** Pull the current active list (app mount and HMR resync, Pattern B). */
  loadActive: () => Promise<void>;
  /** Pull the archive (app mount and HMR resync, Pattern B). */
  loadHistory: () => Promise<void>;
  /** Called from the announcements:changed IPC push. */
  receiveActive: (active: Announcement[]) => void;
  /** Called from the announcements:changed IPC push. */
  receiveHistory: (history: AnnouncementArchiveEntry[]) => void;
  /** Show the page. With an id (the banner's "Learn more"), that announcement
   *  is marked read and, when it is not the latest, opened in place. */
  openPage: (announcementId?: string) => void;
  closePage: () => void;
  /** The rail's News item: open the page, or close it when it is showing. */
  togglePage: () => void;
  /** Open an Earlier card in place, or close the one that is open. */
  toggleExpanded: (announcementId: string) => void;
  /** Stamp an archive entry read. Optimistic, then fire-and-forget over IPC. */
  markRead: (announcementId: string) => void;
}

/**
 * The announcement the banner shows: the first active entry the user has not
 * dismissed (main pre-sorted by priority, then recency). One at a time, no
 * stacking. Pure so the banner component and tests share it.
 */
export function selectBannerAnnouncement(
  active: Announcement[],
  dismissedIds: string[],
): Announcement | null {
  return active.find((announcement) => !dismissedIds.includes(announcement.id)) ?? null;
}

/**
 * The News badge count: unread archive entries.
 *
 * Deliberately NOT filtered by dismissal. Dismissed hides the banner; read
 * silences the badge. A dismissed-but-unread announcement still counts, because
 * the badge means "there is something you have not read".
 */
export function selectUnreadAnnouncementCount(history: AnnouncementArchiveEntry[]): number {
  return countUnreadAnnouncements(history);
}

const announcementsStoreInitializer: StateCreator<AnnouncementsState> = (set, get) => ({
  active: [],
  history: [],
  pageOpen: false,
  expandedId: null,

  loadActive: async () => {
    // Optional chaining: during Vite HMR full reloads the preload bridge may
    // predate this namespace (see the onPathMissing note in App.tsx).
    const active = await window.electronAPI.announcements?.getActive();
    if (active) get().receiveActive(active);
  },

  loadHistory: async () => {
    const history = await window.electronAPI.announcements?.getHistory();
    if (history) get().receiveHistory(history);
  },

  // The page reads the archive, which keeps an announcement after the feed
  // withdraws it, so a new active list never closes anything.
  receiveActive: (active) => set({ active }),

  // `openPage(id)` can run before the archive loads, when it cannot tell that
  // the id is the latest. The latest is written out in full and is never an
  // open Earlier card, so an archive that puts the open id first lets go of it.
  receiveHistory: (history) => set((state) => ({
    history,
    expandedId: state.expandedId !== null && state.expandedId === history[0]?.announcement.id
      ? null
      : state.expandedId,
  })),

  openPage: (announcementId) => {
    if (announcementId === undefined) {
      set({ pageOpen: true });
      return;
    }
    // The banner names its announcement, so reading it is the user's ask
    // whether or not the archive has loaded yet (`markRead` writes either way).
    get().markRead(announcementId);
    const latestId = get().history[0]?.announcement.id;
    set({ pageOpen: true, expandedId: announcementId === latestId ? null : announcementId });
  },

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
    // Main owns the durable archive, and this store's `history` can legitimately
    // be behind it: mount fires loadActive() and loadHistory() together without
    // awaiting, so after a renderer reload the banner (served from main's
    // already-warm cachedActive) can render and be clicked while the archive's
    // disk read is still in flight. Gating the write on the local copy would
    // silently drop that read forever. Main's handler no-ops on an unknown or
    // already-read id, so an extra call is free.
    // report-ok: main's IPC wrap reports a handler's rejection, and a read that did not
    // persist shows as unread again after the next archive load (same shape as
    // dismissAnnouncement in config-store.ts).
    void window.electronAPI.announcements?.markRead(announcementId).catch(() => undefined);
  },
});

const createAnnouncementsStore = () => create<AnnouncementsState>(announcementsStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime export is the non-component hook, so it is not a
// React Fast Refresh boundary. Pin the instance in `import.meta.hot.data` so
// a Fast Refresh cannot hand a second store to the banner while the page
// stays subscribed to the first.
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
