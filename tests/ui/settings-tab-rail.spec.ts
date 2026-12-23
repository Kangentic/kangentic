/**
 * The Settings tab rail.
 *
 * What only a browser proves: no tab name wraps, in English or in a language with longer names,
 * because the rail is as wide as its longest label; the content column keeps the one width the
 * settings cards are drawn for; a search's match counts do not move the panel; and the drawer
 * still fits beside the app rail at the 964x600 floor. The rail was a fixed 176px, where "Browser automation" took two
 * lines. Every tab also fits a maximized 2560x1440 window with no scrollbar. The list once
 * overflowed there by 1px. All geometry is read in the page and compared relatively, never against
 * a font's pixels.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage, createProject, APP_WINDOW_FLOOR } from './helpers';

/** The session's language, set the way main reports it, before the app loads. */
function inLanguage(locale: string): (page: Page) => Promise<void> {
  return (page) => page.addInitScript((displayLanguage) => {
    const mockWindow = window as unknown as {
      __mockShippedLocales: string[];
      __mockPreConfigure: (configure: (state: { config: Record<string, unknown> }) => Record<string, unknown>) => void;
    };
    mockWindow.__mockShippedLocales = ['en', displayLanguage];
    mockWindow.__mockPreConfigure((state) => {
      state.config.displayLanguage = displayLanguage;
      state.config.hasAnsweredLanguageSuggestion = true;
      // The project panel at its 400px maximum, the floor's worst case for the chrome
      // (`ui-conventions.md`). The drawer covers it, so the floor step holds either way.
      state.config.sidebar = { width: 400 };
      return {};
    });
  }, locale);
}

async function openSettings(page: Page): Promise<void> {
  await createProject(page, `settings-rail-${Date.now()}`);
  await page.locator('[data-testid="settings-button"]').click();
  await page.getByTestId('settings-panel').waitFor({ state: 'visible', timeout: 5000 });
  await panelSettled(page);
}

/** The drawer slides out from the app rail and floats 8px off it: wait until it sits there. */
async function panelSettled(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const panel = document.querySelector('[data-testid="settings-panel"]')!.getBoundingClientRect();
    const appRail = document.querySelector('[data-testid="app-rail"]')!.getBoundingClientRect();
    return Math.abs(panel.left - (appRail.right + 8));
  }), { timeout: 5000 }).toBeLessThan(1);
}

interface RailGeometry {
  /** Each tab's label height over the shortest one's: 1 for a label on one line. */
  labelLines: Array<{ tab: string | null; lines: number }>;
  railWidth: number;
  contentWidth: number;
  panelLeft: number;
  panelRight: number;
  panelBottom: number;
  /** Where the app rail ends: the drawer never covers it. */
  appRailRight: number;
  /** Where the status bar starts: the drawer stops above it. */
  statusBarTop: number;
  viewportWidth: number;
}

function railGeometry(page: Page): Promise<RailGeometry> {
  return page.evaluate(() => {
    const rail = document.querySelector('[data-testid="settings-tab-list"]')!;
    const labels = [...rail.querySelectorAll('[data-testid^="settings-tab-"]')].map((tab) => ({
      tab: tab.getAttribute('data-testid'),
      height: tab.querySelector('span span')!.getBoundingClientRect().height,
    }));
    const oneLine = Math.min(...labels.map((label) => label.height));
    const panel = document.querySelector('[data-testid="settings-panel"]')!.getBoundingClientRect();
    return {
      labelLines: labels.map((label) => ({ tab: label.tab, lines: Math.round(label.height / oneLine) })),
      railWidth: rail.getBoundingClientRect().width,
      contentWidth: document.querySelector('[data-testid="settings-content"]')!.getBoundingClientRect().width,
      panelLeft: panel.left,
      panelRight: panel.right,
      panelBottom: panel.bottom,
      appRailRight: document.querySelector('[data-testid="app-rail"]')!.getBoundingClientRect().right,
      statusBarTop: document.querySelector('[data-testid="app-status-bar"]')!.getBoundingClientRect().top,
      viewportWidth: window.innerWidth,
    };
  });
}

test.describe('Settings tab rail', () => {
  for (const locale of ['en', 'ru', 'de']) {
    test(`no tab name wraps (${locale}), and the content column keeps its width`, async () => {
      const { browser, page } = await launchPage({ beforeLoad: inLanguage(locale) });
      try {
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(locale);
        await openSettings(page);
        const geometry = await railGeometry(page);
        expect(geometry.labelLines.filter((label) => label.lines > 1)).toEqual([]);
        // The cards' one-line budgets are measured against this column; a real tolerance for
        // a scrollbar that takes room on one platform and none on another.
        expect(geometry.contentWidth).toBeGreaterThan(520);
        expect(geometry.contentWidth).toBeLessThan(548);
        expect(geometry.panelRight).toBeLessThanOrEqual(geometry.viewportWidth + 1);

        // English: the search reads the same page after the width checks, which it does not change.
        if (locale === 'en') {
          await test.step('a search draws its match counts without moving the rail or the panel', async () => {
            const before = geometry;
            await page.getByTestId('settings-search').fill('a');
            await expect(page.locator('[data-testid^="settings-search-count-"]').first()).toBeVisible();
            const during = await railGeometry(page);
            expect(Math.abs(during.railWidth - before.railWidth)).toBeLessThan(1);
            expect(Math.abs(during.panelLeft - before.panelLeft)).toBeLessThan(1);
            expect(during.labelLines.filter((label) => label.lines > 1)).toEqual([]);
          });

          await test.step('every tab fits a maximized 2560x1440 window with no scrollbar', async () => {
            await page.getByTestId('settings-search').fill('');
            // 1440 less the 48px Windows taskbar. At 1440 the old overflow would not show.
            await page.setViewportSize({ width: 2560, height: 1392 });
            await panelSettled(page);
            // The project tabs make the list its longest and the status bar its box the shortest.
            await expect(page.getByTestId('settings-tab-general')).toBeVisible();
            await expect(page.getByTestId('app-status-bar')).toBeVisible();
            const list = await page.getByTestId('settings-tab-list').evaluate((element) => ({
              contentHeight: element.scrollHeight,
              boxHeight: element.clientHeight,
            }));
            // The bug was 1px of overflow, so there is no tolerance. Both values are integers and
            // no row's height depends on a font, so this reads the same on every platform.
            // About 3px is spare, so one more tab fails here.
            expect(
              list.contentHeight,
              'The Settings tab list scrolls in a maximized 2560x1440 window. Make room for the new row in the list. Do not add a tolerance or cut the bottom padding.',
            ).toBeLessThanOrEqual(list.boxHeight);
          });
        }

        // Russian, the longest language: the floor is the same page at a smaller window.
        if (locale === 'ru') {
          await test.step('fits the window at the 964x600 floor in the longest language', async () => {
            await page.setViewportSize(APP_WINDOW_FLOOR);
            await panelSettled(page);
            const floorGeometry = await railGeometry(page);
            // Beside the rail and above the status bar, both of which stay clear, and at least
            // its 8px gap short of the window's right edge. The project panel's width does not
            // matter: the drawer covers it at any width.
            expect(floorGeometry.panelLeft).toBeGreaterThan(floorGeometry.appRailRight);
            expect(floorGeometry.panelRight).toBeLessThanOrEqual(floorGeometry.viewportWidth - 7);
            expect(floorGeometry.panelBottom).toBeLessThan(floorGeometry.statusBarTop);
            expect(floorGeometry.contentWidth).toBeGreaterThan(520);
            expect(floorGeometry.labelLines.filter((label) => label.lines > 1)).toEqual([]);
          });
        }
      } finally {
        await browser.close();
      }
    });
  }
});
