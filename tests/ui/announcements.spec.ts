/**
 * UI tests for the in-app announcements surface: the dismissible banner strip
 * above the board content, the Announcements page beside the app rail (the
 * latest announcement written out in full, an Earlier grid of cards that open
 * in place), the News item's unread badge, and dismissal persistence into
 * global config (dismissedAnnouncementIds).
 *
 * The active list is driven through the mock's eager
 * `__mockFireAnnouncementsChanged(active)` hook, which feeds the same
 * `announcements.onChanged` push App.tsx subscribes to at mount. Each test
 * seeds its own announcements with UNIQUE ids: dismissals persist in the
 * mock's global config for the life of the worker's page, so reusing an id
 * across tests would leak a dismissal into a later test.
 *
 * The page's open flag is one global boolean on the worker's shared page, so
 * every test that opens it closes it again before it ends.
 */
import { test, expect, chromium } from '@playwright/test';
import path from 'node:path';
import { launchPage, createProject, waitForViteReady, gotoVite } from './helpers';
import type { Browser, Page } from '@playwright/test';
import type { AppConfig } from '../../src/shared/types';
import type { Announcement } from '../../src/shared/announcements';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  const result = await launchPage();
  browser = result.browser;
  page = result.page;
  await createProject(page, `Announcements Test ${Date.now()}`);
});

test.afterAll(async () => {
  await browser?.close();
});

function makeAnnouncement(overrides: Partial<Announcement> & { id: string }): Announcement {
  return {
    title: `Title for ${overrides.id}`,
    body: `Body for ${overrides.id}`,
    links: [],
    ...overrides,
  };
}

/** An archive entry as the mock stores it, mirroring AnnouncementArchiveEntry. */
interface HistoryEntry {
  announcement: Announcement;
  firstSeenAt: string;
  readAt: string | null;
}

function makeHistoryEntry(
  announcement: Announcement,
  overrides: Partial<Omit<HistoryEntry, 'announcement'>> = {},
): HistoryEntry {
  return {
    announcement,
    firstSeenAt: new Date().toISOString(),
    readAt: null,
    ...overrides,
  };
}

/**
 * Fires the announcements-changed push once App.tsx's subscriber is attached.
 * Firing before the mount-effect subscription registers would be a silent
 * no-op (the eager mock hook tolerates zero listeners), so wait for it.
 *
 * The push carries `{ active, history }`. Omitting `history` lets the mock
 * derive one unread entry per active announcement, which is what a real poll
 * produces; pass it explicitly to model already-read or no-longer-active
 * entries. Each fire REPLACES the history wholesale, so a test's badge count
 * never inherits from an earlier test on the same worker page.
 */
async function fireAnnouncements(
  active: Announcement[],
  history?: HistoryEntry[],
): Promise<void> {
  await expect
    .poll(() => page.evaluate(() =>
      (window as unknown as { __mockAnnouncementsChangedListeners: unknown[] })
        .__mockAnnouncementsChangedListeners.length))
    .toBeGreaterThan(0);
  await page.evaluate(({ activeList, historyList }) => {
    (window as unknown as {
      __mockFireAnnouncementsChanged: (active: unknown[], history?: unknown[]) => void;
    }).__mockFireAnnouncementsChanged(activeList, historyList);
  }, {
    activeList: active as unknown as unknown[],
    historyList: history as unknown as unknown[] | undefined,
  });
}

async function getGlobalConfig(): Promise<AppConfig> {
  return page.evaluate(async () => window.electronAPI.config.getGlobal());
}

const announcementsPage = () => page.locator('[data-testid="announcements-page"]');
const newsItem = () => page.locator('[data-testid="announcements-button"]');
const badge = () => page.locator('[data-testid="announcements-unread-badge"]');
const cards = () => page.locator('[data-testid="announcement-card"]');
const latestCard = () => page.locator('[data-testid="announcement-latest"]');

/** Close the page when a test left it open, and wait out its exit animation. */
async function closeAnnouncementsPage(): Promise<void> {
  if (await announcementsPage().count() > 0) {
    await page.locator('[data-testid="announcements-close"]').click();
  }
  await expect(announcementsPage()).toHaveCount(0);
}

test.describe('Announcements banner and page', () => {
  test('banner shows the pushed announcement title and clears when the feed empties', async () => {
    const announcement = makeAnnouncement({ id: `banner-basic-${Date.now()}` });
    await fireAnnouncements([announcement]);

    const banner = page.locator('[data-testid="announcement-banner"]');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(announcement.title);

    // A retracted feed (announcement removed or expired upstream) clears the
    // banner without any user action.
    await fireAnnouncements([]);
    await expect(banner).toHaveCount(0);
  });

  test('the project panel header line meets the toolbar line, with and without a banner above the toolbar', async () => {
    // The header row takes the height of the banner plus the toolbar, so the two
    // bottom lines are one line from the rail to the window's edge (#1251, 5A).
    // A banner pushes the toolbar down, and the header has to follow it.
    const lineGap = () => page.evaluate(() => {
      const header = document.querySelector('[data-testid="project-sidebar-header"]');
      const toolbar = document.querySelector('[data-testid="view-toggle"]');
      if (!header || !toolbar) return null;
      return Math.abs(header.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().bottom);
    });

    await expect.poll(lineGap).toBeLessThanOrEqual(1);

    const announcement = makeAnnouncement({ id: `banner-header-line-${Date.now()}` });
    await fireAnnouncements([announcement]);
    const banner = page.locator('[data-testid="announcement-banner"]');
    await expect(banner).toBeVisible();
    // Non-vacuous: the banner really moved the toolbar down past the header's own
    // fallback height, so a header that ignored it would leave a gap.
    // The toolbar's parent is AppLayout's wrapper around the banner and the toolbar, which
    // always renders, so the assertion is safe.
    const toolbarBottom = await page.locator('[data-testid="view-toggle"]').evaluate(
      (element) => element.getBoundingClientRect().bottom - element.parentElement!.getBoundingClientRect().top,
    );
    expect(toolbarBottom).toBeGreaterThan(60);
    await expect.poll(lineGap).toBeLessThanOrEqual(1);

    await fireAnnouncements([]);
    await expect(banner).toHaveCount(0);
    await expect.poll(lineGap).toBeLessThanOrEqual(1);
  });

  test('Learn more opens the page on that announcement with markdown, sections, per-link QR, and recorded external link', async () => {
    const id = `page-${Date.now()}`;
    const announcement = makeAnnouncement({
      id,
      title: 'Kangentic Mobile status',
      body: 'Status of **both platforms** below.',
      sections: [
        { heading: 'iOS: in App Store review', body: 'Nothing to do yet.' },
        {
          heading: 'Android: closed testing',
          body: 'Two steps to join.',
          links: [{ label: 'Become a tester', url: 'https://play.google.com/apps/testing/com.kangentic.mobile', qr: true }],
        },
      ],
      links: [{ label: 'Read the blog post', url: 'https://kangentic.com/blog/' }],
    });
    await fireAnnouncements([announcement]);

    await page.locator('[data-testid="announcement-learn-more"]').click();
    await expect(announcementsPage()).toBeVisible();

    // The only archive entry is the latest, so it is the one written out in full.
    const latest = latestCard();
    await expect(latest).toHaveAttribute('data-announcement-id', id);
    await expect(latest).toContainText('Kangentic Mobile status');

    await test.step('markdown renders, not raw delimiters', async () => {
      await expect(latest.locator('strong', { hasText: 'both platforms' })).toBeVisible();
    });

    await test.step('sections render in authored order', async () => {
      const sections = latest.locator('[data-testid="announcement-section"]');
      await expect(sections).toHaveCount(2);
      await expect(sections.nth(0)).toContainText('iOS: in App Store review');
      await expect(sections.nth(1)).toContainText('Android: closed testing');
    });

    await test.step('exactly one QR, and a click on a link is recorded', async () => {
      // The qr-flagged section link only. The plain announcement-level link
      // renders as a pill: QR is per-link opt-in, not a default.
      const qrImages = latest.locator('[data-testid="announcement-qr"]');
      await expect(qrImages).toHaveCount(1);
      await expect(qrImages).toHaveAttribute('src', /^data:/);
      await expect(latest.locator('[data-testid="announcement-link"]')).toHaveCount(2);

      await page.evaluate(() => {
        window.__openedExternalUrls = [];
      });
      await latest.locator('[data-testid="announcement-section"]').nth(1)
        .locator('[data-testid="announcement-link"]').click();
      await expect
        .poll(() => page.evaluate(() => window.__openedExternalUrls))
        .toEqual(['https://play.google.com/apps/testing/com.kangentic.mobile']);
    });

    await test.step('the close button closes the page', async () => {
      await closeAnnouncementsPage();
    });

    // Leave no banner behind for tests sharing this worker's page.
    await fireAnnouncements([]);
  });

  test('a banner-opened page survives the feed dropping its announcement', async () => {
    // The page reads the archive, which keeps an announcement after the feed
    // withdraws it, so a poll that drops it (in dev, every renderer edit) must
    // not close the page.
    const announcement = makeAnnouncement({ id: `page-retract-${Date.now()}`, title: 'Withdrawn while open' });
    await fireAnnouncements([announcement]);

    await page.locator('[data-testid="announcement-learn-more"]').click();
    await expect(announcementsPage()).toBeVisible();

    await fireAnnouncements([], [makeHistoryEntry(announcement, { readAt: new Date().toISOString() })]);
    await expect(announcementsPage()).toBeVisible();
    await expect(latestCard()).toContainText('Withdrawn while open');

    await closeAnnouncementsPage();
    await fireAnnouncements([]);
  });

  test('dismiss persists the id to global config and promotes the next announcement', async () => {
    const stamp = Date.now();
    const first = makeAnnouncement({ id: `dismiss-first-${stamp}`, priority: 5 });
    const second = makeAnnouncement({ id: `dismiss-second-${stamp}` });
    await fireAnnouncements([first, second]);

    const banner = page.locator('[data-testid="announcement-banner"]');
    await expect(banner).toContainText(first.title);

    await page.locator('[data-testid="announcement-dismiss"]').click();

    // The next non-dismissed announcement takes the single banner slot.
    await expect(banner).toContainText(second.title);
    await expect
      .poll(async () => (await getGlobalConfig()).dismissedAnnouncementIds)
      .toContain(first.id);

    await page.locator('[data-testid="announcement-dismiss"]').click();
    await expect(banner).toHaveCount(0);
    await expect
      .poll(async () => (await getGlobalConfig()).dismissedAnnouncementIds)
      .toContain(second.id);

    // The prune-on-write in computeDismissedIdsAfterDismiss must RETAIN a
    // previously-dismissed id whose announcement is still in the active set
    // (only ids that dropped out of the active feed get pruned). Both `first`
    // and `second` are still active, so both dismissed ids should survive
    // the second dismissal's write.
    expect((await getGlobalConfig()).dismissedAnnouncementIds).toContain(first.id);
  });
});

test.describe('Announcements page and the News item', () => {
  test('News badges unread entries, the latest reads when the page shows it, and an Earlier card reads when opened', async () => {
    const stamp = Date.now();
    const latest = makeAnnouncement({ id: `news-latest-${stamp}`, title: 'The latest one' });
    const earlierUnread = makeAnnouncement({ id: `news-earlier-unread-${stamp}`, title: 'Earlier unread' });
    const earlierRead = makeAnnouncement({ id: `news-earlier-read-${stamp}`, title: 'Earlier read' });
    await fireAnnouncements([latest, earlierUnread, earlierRead], [
      makeHistoryEntry(latest),
      makeHistoryEntry(earlierUnread),
      makeHistoryEntry(earlierRead, { readAt: new Date().toISOString() }),
    ]);

    await test.step('two of three are unread, and the News item is permanent', async () => {
      await expect(newsItem()).toBeVisible();
      await expect(newsItem()).toHaveAttribute('data-active', 'false');
      await expect(badge()).toContainText('2');
    });

    await test.step('opening the page reads the latest, which it writes out in full', async () => {
      await newsItem().click();
      await expect(announcementsPage()).toBeVisible();
      await expect(newsItem()).toHaveAttribute('data-active', 'true');
      await expect(latestCard()).toHaveAttribute('data-announcement-id', latest.id);
      await expect(badge()).toContainText('1');
      await expect(cards()).toHaveCount(2);
      await expect(cards().nth(0)).toHaveAttribute('data-unread', 'true');
      await expect(cards().nth(1)).toHaveAttribute('data-unread', 'false');
      await expect(cards().nth(1).locator('[data-testid="announcement-read-mark"]')).toBeVisible();
      await expect(cards().nth(0).locator('[data-testid="announcement-new-chip"]')).toBeVisible();
    });

    await test.step('an Earlier card opens in place, spans the grid, and reads', async () => {
      const card = cards().nth(0);
      await expect(card).toHaveAttribute('data-expanded', 'false');
      const closedWidth = (await card.boundingBox())?.width ?? 0;

      await card.locator('[data-testid="announcement-card-toggle"]').click();
      await expect(card).toHaveAttribute('data-expanded', 'true');
      await expect(card.locator('[data-testid="announcement-card-toggle"]')).toHaveAttribute('aria-expanded', 'true');
      await expect(card).toHaveAttribute('data-unread', 'false');
      // Nothing unread left: the badge unmounts entirely rather than showing 0.
      await expect(badge()).toHaveCount(0);

      // It spans the grid (about two columns wide), a coarse check with room for
      // the gap and sub-pixel rounding.
      const gridWidth = (await page.locator('[data-testid="announcements-earlier"]').boundingBox())?.width ?? 0;
      const openWidth = (await card.boundingBox())?.width ?? 0;
      expect(openWidth).toBeGreaterThan(closedWidth * 1.5);
      expect(Math.abs(openWidth - gridWidth)).toBeLessThanOrEqual(2);

      // A second press closes it again.
      await card.locator('[data-testid="announcement-card-toggle"]').click();
      await expect(card).toHaveAttribute('data-expanded', 'false');
    });

    await test.step('Escape closes the page', async () => {
      await page.keyboard.press('Escape');
      await expect(announcementsPage()).toHaveCount(0);
      await expect(newsItem()).toHaveAttribute('data-active', 'false');
    });

    await fireAnnouncements([]);
  });

  test('an announcement that arrives while the page is open is read, and Escape with Settings over the page closes only Settings', async () => {
    const stamp = Date.now();
    const first = makeAnnouncement({ id: `live-first-${stamp}`, title: 'Already there' });
    const arriving = makeAnnouncement({ id: `live-arriving-${stamp}`, title: 'Arrives while open' });
    await fireAnnouncements([], [makeHistoryEntry(first)]);

    await newsItem().click();
    await expect(latestCard()).toHaveAttribute('data-announcement-id', first.id);
    await expect(badge()).toHaveCount(0);

    await test.step('a newer first entry pushed while the page shows is marked read', async () => {
      await page.evaluate(() => {
        (window as unknown as { __mockAnnouncementMarkReadCalls: string[] })
          .__mockAnnouncementMarkReadCalls = [];
      });
      await fireAnnouncements([arriving], [
        makeHistoryEntry(arriving),
        makeHistoryEntry(first, { readAt: new Date().toISOString() }),
      ]);
      await expect(latestCard()).toHaveAttribute('data-announcement-id', arriving.id);
      await expect
        .poll(() => page.evaluate(() =>
          (window as unknown as { __mockAnnouncementMarkReadCalls: string[] })
            .__mockAnnouncementMarkReadCalls))
        .toEqual([arriving.id]);
      // The page shows it, so News never counts it.
      await expect(badge()).toHaveCount(0);
    });

    await test.step('Escape with Settings open over the page closes Settings and leaves the page', async () => {
      await page.locator('[data-testid="settings-button"]').click();
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'hidden', timeout: 3000 });
      // Intentional fixed wait: a negative assertion. The page's exit animation
      // ends within its 300ms fallback, so past it a wrongly closing page is gone.
      await page.waitForTimeout(600);
      await expect(announcementsPage()).toBeVisible();
      // The page still owns Escape once Settings is gone.
      await page.keyboard.press('Escape');
      await expect(announcementsPage()).toHaveCount(0);
    });

    await fireAnnouncements([]);
  });

  test('News toggles the page closed on a second press', async () => {
    await fireAnnouncements([], [makeHistoryEntry(makeAnnouncement({ id: `toggle-${Date.now()}` }), { readAt: new Date().toISOString() })]);

    await newsItem().click();
    await expect(announcementsPage()).toBeVisible();
    // The page starts beside the rail, so the same item is still under the pointer.
    await newsItem().click();
    await expect(announcementsPage()).toHaveCount(0);

    await fireAnnouncements([]);
  });

  test('the page lists announcements that are no longer active, and the banner never showed', async () => {
    const stamp = Date.now();
    const retired = makeAnnouncement({ id: `history-retired-${stamp}`, title: 'Retired announcement' });
    const older = makeAnnouncement({ id: `history-older-${stamp}`, title: 'Older retired announcement' });
    // Empty active list with a non-empty archive: exactly the state of a fresh
    // launch before the first poll, and of an announcement deleted upstream.
    await fireAnnouncements([], [
      makeHistoryEntry(retired, { readAt: new Date().toISOString() }),
      makeHistoryEntry(older, { readAt: new Date().toISOString() }),
    ]);

    await expect(page.locator('[data-testid="announcement-banner"]')).toHaveCount(0);

    await newsItem().click();
    await expect(latestCard()).toContainText('Retired announcement');
    await expect(cards()).toHaveCount(1);
    await expect(cards().first()).toContainText('Older retired announcement');
    await expect(cards().first()).toHaveAttribute('data-unread', 'false');

    await closeAnnouncementsPage();
    await fireAnnouncements([]);
  });

  test('a dismissed announcement stays unread, so the badge keeps counting it', async () => {
    // Dismissed hides the banner; read silences the badge. They are separate
    // states in separate stores, and dismissing must not imply reading.
    const stamp = Date.now();
    const first = makeAnnouncement({ id: `badge-dismissed-${stamp}`, priority: 5 });
    const second = makeAnnouncement({ id: `badge-dismissed-2-${stamp}` });
    await fireAnnouncements([first, second]);
    await expect(badge()).toContainText('2');

    await page.locator('[data-testid="announcement-dismiss"]').click();
    await expect(page.locator('[data-testid="announcement-banner"]')).toContainText(second.title);
    // Banner moved on, badge did not: the first is dismissed but still unread.
    await expect(badge()).toContainText('2');

    await page.locator('[data-testid="announcement-dismiss"]').click();
    await expect(page.locator('[data-testid="announcement-banner"]')).toHaveCount(0);
    // Both dismissed, neither opened. News is now the ONLY way to reach them,
    // and it still says there are two unread.
    await expect(badge()).toContainText('2');

    await newsItem().click();
    await expect(latestCard()).toBeVisible();
    await expect(cards()).toHaveCount(1);
    await closeAnnouncementsPage();
    await fireAnnouncements([]);
  });

  test('the banner marks read durably even before the local archive has loaded', async () => {
    // Mount fires loadActive() and loadHistory() together without awaiting, so
    // after a renderer reload the banner (served from main's already-warm
    // cachedActive) can render and be clicked while the archive read is still
    // in flight. Modelled here as active-with-empty-history. The mark-read IPC
    // must still go out, or that read is silently lost forever: main owns the
    // durable archive and the renderer's copy is only a cache.
    const announcement = makeAnnouncement({ id: `read-before-history-${Date.now()}` });
    await page.evaluate(() => {
      (window as unknown as { __mockAnnouncementMarkReadCalls: string[] })
        .__mockAnnouncementMarkReadCalls = [];
    });
    await fireAnnouncements([announcement], []);
    await expect(badge()).toHaveCount(0);

    await page.locator('[data-testid="announcement-learn-more"]').click();
    await expect(announcementsPage()).toBeVisible();

    await expect
      .poll(() => page.evaluate(() =>
        (window as unknown as { __mockAnnouncementMarkReadCalls: string[] })
          .__mockAnnouncementMarkReadCalls))
      .toEqual([announcement.id]);

    await closeAnnouncementsPage();
    await fireAnnouncements([]);
  });

  test('the badge stays inside the rail and never clips a 2-digit count', async () => {
    // The badge is overlaid on the News icon's corner, so a pill that grows
    // must widen rather than clip its own digits, and must stay inside the
    // 64px rail instead of landing on the board.
    const stamp = Date.now();
    await fireAnnouncements([], Array.from({ length: 12 }, (_unused, index) =>
      makeHistoryEntry(makeAnnouncement({ id: `badge-geometry-${stamp}-${index}` }))));
    await expect(badge()).toContainText('12');

    const boxes = await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="app-rail"]');
      const badgeWrapper = document.querySelector('[data-testid="announcements-unread-badge"]');
      const badgeElement = badgeWrapper?.querySelector('span');
      return {
        rail: rail ? rail.getBoundingClientRect().toJSON() : null,
        badge: badgeWrapper ? badgeWrapper.getBoundingClientRect().toJSON() : null,
        clipped: badgeElement ? badgeElement.scrollWidth > badgeElement.clientWidth + 1 : true,
      };
    });

    if (!boxes.rail || !boxes.badge) throw new Error('missing element');
    expect(boxes.clipped).toBe(false);
    expect(boxes.badge.left).toBeGreaterThanOrEqual(boxes.rail.left);
    // +1 tolerates sub-pixel rounding between Windows and CI's headless Linux.
    expect(boxes.badge.right).toBeLessThanOrEqual(boxes.rail.right + 1);
    expect(boxes.badge.top).toBeGreaterThanOrEqual(0);
    expect(boxes.badge.height).toBeLessThanOrEqual(16);

    await fireAnnouncements([]);
  });

  test('the Developer tab seed button fills every announcement surface at once', async () => {
    // The dev trigger exists because the real poll needs the network and a
    // long wait, and the live feed usually holds a single entry - not enough to
    // exercise a badge count, a multi-card page, or an entry that has left the
    // active set. It renders only under __KANGENTIC_DEV__, which the UI tier's
    // Vite dev server sets.
    await fireAnnouncements([], []);
    await expect(badge()).toHaveCount(0);

    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });
    await page.getByRole('button', { name: 'Developer', exact: true }).click();
    await page.locator('[data-testid="dev-trigger-announcements-feed"]').click();
    await page.keyboard.press('Escape');
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'hidden', timeout: 3000 });

    // Two active announcements: the banner takes the higher-priority one...
    await expect(page.locator('[data-testid="announcement-banner"]'))
      .toContainText('Kangentic Mobile is live on iOS and Android');
    // ...both are unread, so the badge counts exactly those two...
    await expect(badge()).toContainText('2');

    // ...and the archive carries a third that is NOT active, which only the
    // local archive can produce. The headline is the latest; two cards follow.
    await newsItem().click();
    await expect(latestCard()).toContainText('Kangentic Mobile is live on iOS and Android');
    await expect(cards()).toHaveCount(2);
    await expect(cards().nth(1)).toContainText('Command Terminal');
    await expect(cards().nth(1)).toHaveAttribute('data-unread', 'false');
    await expect(cards().nth(0)).toHaveAttribute('data-unread', 'true');

    await closeAnnouncementsPage();
    await fireAnnouncements([]);
  });

  test('the page shows an empty state when nothing has ever been archived', async () => {
    await fireAnnouncements([], []);

    await newsItem().click();
    await expect(page.locator('[data-testid="announcements-empty"]')).toBeVisible();
    await expect(latestCard()).toHaveCount(0);
    await expect(cards()).toHaveCount(0);
    await expect(badge()).toHaveCount(0);

    await closeAnnouncementsPage();
  });
});

test.describe('Announcements mount-time pull', () => {
  // This test manages its own browser/page (not the shared per-worker one
  // above): it needs window.__mockActiveAnnouncements seeded BEFORE React
  // mounts, which requires a SECOND addInitScript registered after the
  // mock's own (the mock sets __mockActiveAnnouncements = [] eagerly at
  // bootstrap; addInitScript calls run in registration order, so registering
  // the seed after the mock script lets it overwrite that default before
  // page.goto ever runs the app bundle). Never fires
  // __mockFireAnnouncementsChanged: the whole point is proving the PULL path
  // (App.tsx's mount-effect loadActive()) works with no push at all.
  test('the banner shows an announcement that was already active before the renderer mounted, with no push', async () => {
    const announcement = makeAnnouncement({ id: `mount-pull-${Date.now()}`, title: 'Seeded before mount' });

    await waitForViteReady(VITE_URL);
    const isolatedBrowser = await chromium.launch({ headless: true });
    try {
      const context = await isolatedBrowser.newContext({ viewport: { width: 1920, height: 1080 } });
      const isolatedPage = await context.newPage();

      await isolatedPage.addInitScript({ path: MOCK_SCRIPT });
      await isolatedPage.addInitScript((seeded) => {
        (window as unknown as { __mockActiveAnnouncements: unknown[] }).__mockActiveAnnouncements = [seeded];
      }, announcement as unknown as Record<string, unknown>);

      await gotoVite(isolatedPage, VITE_URL);
      await isolatedPage.waitForLoadState('load');
      await isolatedPage.waitForSelector('text=Kangentic', { timeout: 15000 });

      const banner = isolatedPage.locator('[data-testid="announcement-banner"]');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(announcement.title);
    } finally {
      await isolatedBrowser.close();
    }
  });

  // Sibling to the banner test above, proving the OTHER half of mount-time
  // Pattern B: the local ARCHIVE pull (loadHistory()), not the active-list pull
  // (loadActive()). This is what keeps the News badge correct at boot and
  // while offline, before any poll (and therefore any announcements:changed
  // push) has ever landed - seed window.__mockAnnouncementHistory only, never
  // fire __mockFireAnnouncementsChanged, and confirm the badge still counts the
  // seeded unread entries.
  test('News badges an archive that was already recorded before the renderer mounted, with no push', async () => {
    const stamp = Date.now();
    const firstUnread = makeAnnouncement({ id: `mount-pull-history-1-${stamp}` });
    const secondUnread = makeAnnouncement({ id: `mount-pull-history-2-${stamp}` });
    const alreadyRead = makeAnnouncement({ id: `mount-pull-history-3-${stamp}` });
    const seededHistory = [
      makeHistoryEntry(firstUnread),
      makeHistoryEntry(secondUnread),
      makeHistoryEntry(alreadyRead, { readAt: new Date().toISOString() }),
    ];

    await waitForViteReady(VITE_URL);
    const isolatedBrowser = await chromium.launch({ headless: true });
    try {
      const context = await isolatedBrowser.newContext({ viewport: { width: 1920, height: 1080 } });
      const isolatedPage = await context.newPage();

      await isolatedPage.addInitScript({ path: MOCK_SCRIPT });
      await isolatedPage.addInitScript((seeded) => {
        (window as unknown as { __mockAnnouncementHistory: unknown[] }).__mockAnnouncementHistory = seeded;
      }, seededHistory as unknown as Record<string, unknown>[]);

      await gotoVite(isolatedPage, VITE_URL);
      await isolatedPage.waitForLoadState('load');
      await isolatedPage.waitForSelector('text=Kangentic', { timeout: 15000 });

      const isolatedNews = isolatedPage.locator('[data-testid="announcements-button"]');
      await expect(isolatedNews).toBeVisible();
      const isolatedBadge = isolatedPage.locator('[data-testid="announcements-unread-badge"]');
      await expect(isolatedBadge).toContainText('2');
    } finally {
      await isolatedBrowser.close();
    }
  });
});
