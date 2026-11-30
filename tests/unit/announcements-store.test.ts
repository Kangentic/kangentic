/**
 * Unit tests for the announcements store (`src/renderer/stores/announcements-store.ts`).
 *
 * tests/ui/announcements.spec.ts exercises this store end to end through the
 * real rail, banner and Announcements page over a headless mock-electron-api,
 * including markRead firing over IPC. Two things stay out of that tier's reach:
 *
 *   - `markRead`'s `.catch(() => undefined)` swallow of a rejected IPC call.
 *     The UI mock's markRead always resolves, so no UI assertion can tell
 *     the difference between a present `.catch()` and a missing one - only
 *     an ACTUALLY-rejecting promise plus an `unhandledRejection` listener
 *     can observe that.
 *   - Which announcement `openPage` and `toggleExpanded` open and mark read.
 *     The page draws the result, but the rule itself (the latest is never the
 *     expanded card, the banner's announcement is read even before the archive
 *     loads, a poll never closes the page) is store logic, and here it runs
 *     without a browser.
 *
 * window.electronAPI.announcements is stubbed globally before importing the
 * store (Node, non-jsdom unit tier), following the same
 * stub-then-import-after pattern as updater-store.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Announcement, AnnouncementArchiveEntry } from '../../src/shared/announcements';

const markReadMock = vi.fn();
(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    announcements: {
      getActive: vi.fn(),
      getHistory: vi.fn(),
      markRead: markReadMock,
    },
  },
};

// Imported after the stub so the store module sees it.
import { useAnnouncementsStore } from '../../src/renderer/stores/announcements-store';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeAnnouncement(overrides: Partial<Announcement> & { id: string }): Announcement {
  return {
    title: `Title ${overrides.id}`,
    body: `Body ${overrides.id}`,
    links: [],
    ...overrides,
  };
}

function makeEntry(
  announcement: Announcement,
  overrides: Partial<Omit<AnnouncementArchiveEntry, 'announcement'>> = {},
): AnnouncementArchiveEntry {
  return {
    announcement,
    firstSeenAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    readAt: null,
    ...overrides,
  };
}

function resetStore(): void {
  useAnnouncementsStore.setState({
    active: [],
    history: [],
    pageOpen: false,
    expandedId: null,
  });
}

function readAtOf(announcementId: string): string | null | undefined {
  return useAnnouncementsStore.getState().history
    .find((entry) => entry.announcement.id === announcementId)?.readAt;
}

beforeEach(() => {
  resetStore();
  // Restore a well-behaved markRead before every test, so a test that swaps
  // in a rejecting implementation (below) never leaks into a sibling test.
  markReadMock.mockReset().mockResolvedValue(undefined);
  (window as unknown as {
    electronAPI: { announcements: { markRead: (announcementId: string) => Promise<void> } };
  }).electronAPI.announcements.markRead = markReadMock;
});

// ---------------------------------------------------------------------------
// markRead() - the IPC failure path
// ---------------------------------------------------------------------------

describe('markRead()', () => {
  it('swallows a rejected markRead IPC call instead of leaving it unhandled', async () => {
    // A plain rejecting function, not `vi.fn().mockRejectedValue(...)`: a mock
    // built that way instruments its own returned promise for mock.results
    // tracking, which itself attaches a handler and would mask a missing
    // `.catch()` in the store - the assertion below would pass either way.
    const rejectingMarkRead = () => Promise.reject(new Error('disk full'));
    (window as unknown as {
      electronAPI: { announcements: { markRead: () => Promise<void> } };
    }).electronAPI.announcements.markRead = rejectingMarkRead;
    const announcement = makeAnnouncement({ id: 'a1' });
    useAnnouncementsStore.setState({ history: [makeEntry(announcement)] });

    // markRead() does not await the IPC call, so a synchronous
    // throw/not-throw assertion here would pass whether or not the
    // rejection is actually caught. Listen for Node's 'unhandledRejection'
    // instead: it only fires if the store's `.catch(() => undefined)` is
    // missing or broken, which is the real thing this test guards.
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      useAnnouncementsStore.getState().markRead('a1');

      // Cross a macrotask boundary so Node's unhandled-rejection check
      // (which runs after the microtask queue drains) has a chance to fire
      // before we assert on it.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(unhandledRejections).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The page: what opens, and what that marks read
// ---------------------------------------------------------------------------

describe('openPage()', () => {
  const latest = makeAnnouncement({ id: 'latest' });
  const earlier = makeAnnouncement({ id: 'earlier' });

  it('opens the page with no card expanded and reads nothing when no announcement is named', () => {
    useAnnouncementsStore.setState({ history: [makeEntry(latest), makeEntry(earlier)] });

    useAnnouncementsStore.getState().openPage();

    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
    expect(useAnnouncementsStore.getState().expandedId).toBeNull();
    // The page marks the latest read once it shows it, not the store on open.
    expect(markReadMock).not.toHaveBeenCalled();
  });

  it('expands and reads the named announcement when it is an earlier one', () => {
    useAnnouncementsStore.setState({ history: [makeEntry(latest), makeEntry(earlier)] });

    useAnnouncementsStore.getState().openPage('earlier');

    expect(useAnnouncementsStore.getState().expandedId).toBe('earlier');
    expect(readAtOf('earlier')).not.toBeNull();
    expect(readAtOf('latest')).toBeNull();
    expect(markReadMock).toHaveBeenCalledWith('earlier');
  });

  it('never expands the latest, which the page already writes out in full', () => {
    useAnnouncementsStore.setState({ history: [makeEntry(latest), makeEntry(earlier)] });

    useAnnouncementsStore.getState().openPage('latest');

    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
    expect(useAnnouncementsStore.getState().expandedId).toBeNull();
    expect(readAtOf('latest')).not.toBeNull();
  });

  it('sends the read to main for a banner announcement the archive has not loaded yet', () => {
    useAnnouncementsStore.getState().openPage('not-archived-yet');

    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
    expect(markReadMock).toHaveBeenCalledWith('not-archived-yet');
  });
});

describe('receiveHistory() and the expanded card', () => {
  const latest = makeAnnouncement({ id: 'latest' });
  const earlier = makeAnnouncement({ id: 'earlier' });

  it('lets go of an expanded id that the loaded archive shows is the latest, and keeps the page open', () => {
    useAnnouncementsStore.getState().openPage('latest');
    expect(useAnnouncementsStore.getState().expandedId).toBe('latest');

    useAnnouncementsStore.getState().receiveHistory([makeEntry(latest), makeEntry(earlier)]);

    expect(useAnnouncementsStore.getState().expandedId).toBeNull();
    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
  });

  it('keeps an Earlier card the user opened across a poll that still lists it second', () => {
    useAnnouncementsStore.setState({ history: [makeEntry(latest), makeEntry(earlier)], pageOpen: true, expandedId: 'earlier' });

    useAnnouncementsStore.getState().receiveHistory([makeEntry(latest), makeEntry(earlier)]);

    expect(useAnnouncementsStore.getState().expandedId).toBe('earlier');
    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
  });
});

describe('toggleExpanded()', () => {
  const latest = makeAnnouncement({ id: 'latest' });
  const earlier = makeAnnouncement({ id: 'earlier' });
  const oldest = makeAnnouncement({ id: 'oldest' });

  it('opens one card at a time, reads the one it opens, and closes it on a second press', () => {
    useAnnouncementsStore.setState({
      history: [makeEntry(latest), makeEntry(earlier), makeEntry(oldest)],
      pageOpen: true,
    });

    useAnnouncementsStore.getState().toggleExpanded('earlier');
    expect(useAnnouncementsStore.getState().expandedId).toBe('earlier');
    expect(readAtOf('earlier')).not.toBeNull();
    expect(readAtOf('oldest')).toBeNull();

    useAnnouncementsStore.getState().toggleExpanded('oldest');
    expect(useAnnouncementsStore.getState().expandedId).toBe('oldest');
    expect(readAtOf('oldest')).not.toBeNull();

    markReadMock.mockClear();
    useAnnouncementsStore.getState().toggleExpanded('oldest');
    expect(useAnnouncementsStore.getState().expandedId).toBeNull();
    // Closing a card is not a read.
    expect(markReadMock).not.toHaveBeenCalled();
  });
});

describe('closing and polling', () => {
  it('closePage() forgets the expanded card, so the next open starts from the latest', () => {
    useAnnouncementsStore.setState({ pageOpen: true, expandedId: 'earlier' });

    useAnnouncementsStore.getState().closePage();

    expect(useAnnouncementsStore.getState().pageOpen).toBe(false);
    expect(useAnnouncementsStore.getState().expandedId).toBeNull();
  });

  it('togglePage() opens a closed page and closes an open one', () => {
    useAnnouncementsStore.getState().togglePage();
    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);

    useAnnouncementsStore.getState().togglePage();
    expect(useAnnouncementsStore.getState().pageOpen).toBe(false);
  });

  it('receiveActive() leaves the page and its open card alone when the feed withdraws an announcement', () => {
    const withdrawn = makeAnnouncement({ id: 'withdrawn' });
    useAnnouncementsStore.setState({
      active: [withdrawn],
      history: [makeEntry(makeAnnouncement({ id: 'latest' })), makeEntry(withdrawn)],
      pageOpen: true,
      expandedId: 'withdrawn',
    });

    // The page reads the archive, which keeps what the feed drops. This path
    // also runs on every HMR re-sync, so closing here would close the page
    // under a developer on every renderer edit.
    useAnnouncementsStore.getState().receiveActive([]);

    expect(useAnnouncementsStore.getState().active).toEqual([]);
    expect(useAnnouncementsStore.getState().pageOpen).toBe(true);
    expect(useAnnouncementsStore.getState().expandedId).toBe('withdrawn');
  });
});
