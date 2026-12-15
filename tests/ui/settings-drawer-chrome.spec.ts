/**
 * UI tests for the Settings drawer and the app's chrome (task #1405).
 *
 * The Settings panel is a drawer beside the app rail whose dim covers only the
 * content area, so the rail, the title bar and the status bar stay clickable while
 * it is open. A move from the chrome closes Settings and goes where the control
 * says. When the destination is already showing under Settings, closing Settings
 * is the whole move: it is uncovered, not toggled shut.
 *
 * Covers the status-bar version pill, every rail item, the page shortcuts, the
 * Command Terminal and Find shortcuts, and where the dim ends with the status bar
 * shown and hidden. The rail's first-click behavior and the Workflows item are
 * also covered in app-rail.spec.ts. This file holds the rest of the matrix.
 *
 * One boot carries every step of the main test (the steps only read and toggle),
 * and a second boot seeds the hidden status bar.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'drawer-proj';

/** One open project on the default board, with the status bar as configured. */
function seedFor(statusBarVisible: boolean): string {
  return `
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Drawer Project',
        path: '/mock/drawer-project',
        github_url: null,
        default_agent: 'claude',
        group_id: null,
        position: 0,
        last_opened: timestamp,
        created_at: timestamp,
      });
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'drawer-lane-' + index, position: index, created_at: timestamp }));
      });
      state.config.statusBarVisible = ${statusBarVisible};
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

async function launch(statusBarVisible: boolean): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedFor(statusBarVisible));
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

const byTestId = (page: Page, testId: string) => page.locator(`[data-testid="${testId}"]`);

/** Open Settings from the rail and wait until its panel shows. */
async function openSettings(page: Page): Promise<void> {
  await byTestId(page, 'settings-button').click();
  await expect(byTestId(page, 'settings-panel')).toBeVisible();
}

/** Rail items that open a page, with the page each one shows. */
const RAIL_PAGES = [
  { name: 'Monitor', testId: 'agent-monitor-button', pageId: 'monitor-page' },
  { name: 'Graph', testId: 'knowledge-graph-button', pageId: 'knowledge-graph-page' },
  { name: 'Usage', testId: 'usage-stats-button', pageId: 'stats-page' },
  { name: 'Update', testId: 'update-available-button', pageId: 'updates-page' },
  { name: 'News', testId: 'announcements-button', pageId: 'announcements-page' },
];

test('with Settings open, the chrome closes it and goes where it says', async () => {
  // One boot carries every step, so the run is longer than the default.
  test.setTimeout(90000);
  const { browser, page } = await launch(true);
  try {
    const panel = byTestId(page, 'settings-panel');
    const toBoard = async () => {
      await byTestId(page, 'app-rail-projects').click();
      await expect(panel).toHaveCount(0);
    };

    await test.step('the version pill closes Settings and shows Updates, then uncovers Updates when it is already showing', async () => {
      const pill = byTestId(page, 'status-bar-version-pill');
      await expect(pill).toBeVisible();
      await openSettings(page);
      await pill.click();
      await expect(panel).toHaveCount(0);
      await expect(byTestId(page, 'updates-page')).toBeVisible();

      // Updates is showing under Settings now: the pill uncovers it, never toggles it shut.
      await openSettings(page);
      await expect(byTestId(page, 'updates-page')).toBeVisible();
      await pill.click();
      await expect(panel).toHaveCount(0);
      await expect(byTestId(page, 'updates-page')).toBeVisible();
      await toBoard();
      await expect(byTestId(page, 'updates-page')).toHaveCount(0);
    });

    for (const { name, testId, pageId } of RAIL_PAGES) {
      await test.step(`the ${name} item closes Settings and shows its page, and uncovers it when it is already showing`, async () => {
        await openSettings(page);
        await byTestId(page, testId).click();
        await expect(panel).toHaveCount(0);
        await expect(byTestId(page, pageId)).toBeVisible();

        // The page is showing under Settings: its item only closes Settings.
        await openSettings(page);
        await expect(byTestId(page, pageId)).toBeVisible();
        await byTestId(page, testId).click();
        await expect(panel).toHaveCount(0);
        await expect(byTestId(page, pageId)).toBeVisible();

        await toBoard();
        await expect(byTestId(page, pageId)).toHaveCount(0);
      });
    }

    await test.step('the Find item closes Settings and opens the search palette', async () => {
      await openSettings(page);
      await byTestId(page, 'open-search-button').click();
      await expect(panel).toHaveCount(0);
      await expect(byTestId(page, 'search-palette')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(byTestId(page, 'search-palette')).toHaveCount(0);
    });

    const shortcutPages = [
      { name: 'Workflows', openWith: 'app-rail-workflows', pageId: 'workflows-page', combo: 'ControlOrMeta+Shift+L' },
      { name: 'Usage', openWith: 'usage-stats-button', pageId: 'stats-page', combo: 'ControlOrMeta+Shift+U' },
    ];
    for (const { name, openWith, pageId, combo } of shortcutPages) {
      await test.step(`the ${name} shortcut uncovers its page when it is already showing under Settings`, async () => {
        await byTestId(page, openWith).click();
        await expect(byTestId(page, pageId)).toBeVisible();
        await openSettings(page);
        await page.keyboard.press(combo);
        await expect(panel).toHaveCount(0);
        await expect(byTestId(page, pageId)).toBeVisible();
        await toBoard();
        await expect(byTestId(page, pageId)).toHaveCount(0);
      });
    }

    await test.step('the Command Terminal shortcut uncovers the open panel instead of hiding it', async () => {
      const terminalItem = byTestId(page, 'app-rail-command-terminal');
      const terminalPanel = byTestId(page, 'command-terminal-panel');
      await terminalItem.click();
      await expect(terminalPanel).toBeVisible();
      await openSettings(page);
      await page.keyboard.press('Control+Shift+P');
      await expect(panel).toHaveCount(0);
      await expect(terminalPanel).toBeVisible();
      await expect(terminalItem).toHaveAttribute('data-active', 'true');
      await terminalItem.click();
      await expect(terminalPanel).toHaveCount(0);
    });

    await test.step('the Find shortcut closes Settings and opens the search palette', async () => {
      await openSettings(page);
      await page.keyboard.press('ControlOrMeta+Shift+F');
      await expect(panel).toHaveCount(0);
      await expect(byTestId(page, 'search-palette')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(byTestId(page, 'search-palette')).toHaveCount(0);
    });

    await test.step('the Find shortcut uncovers a palette that is already open under Settings instead of closing it', async () => {
      await page.keyboard.press('ControlOrMeta+Shift+F');
      await expect(byTestId(page, 'search-palette')).toBeVisible();
      // The palette's own overlay may cover the rail, so Settings opens by its shortcut.
      await page.keyboard.press('ControlOrMeta+Shift+S');
      await expect(panel).toBeVisible();
      await expect(byTestId(page, 'search-palette')).toBeVisible();
      await page.keyboard.press('ControlOrMeta+Shift+F');
      await expect(panel).toHaveCount(0);
      await expect(byTestId(page, 'search-palette')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(byTestId(page, 'search-palette')).toHaveCount(0);
    });

    await test.step('with the status bar showing, the dim ends where the status bar starts', async () => {
      await openSettings(page);
      await expect(byTestId(page, 'app-status-bar')).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const backdrop = document.querySelector('[data-testid="settings-panel"]')?.parentElement;
        const statusBar = document.querySelector('[data-testid="app-status-bar"]');
        if (!backdrop || !statusBar) return null;
        return Math.abs(backdrop.getBoundingClientRect().bottom - statusBar.getBoundingClientRect().top) <= 1;
      })).toBe(true);
    });
  } finally {
    await browser.close();
  }
});

test('with the status bar hidden, the dim runs to the window\'s bottom', async () => {
  const { browser, page } = await launch(false);
  try {
    await openSettings(page);
    await expect(byTestId(page, 'app-status-bar')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const backdrop = document.querySelector('[data-testid="settings-panel"]')?.parentElement;
      if (!backdrop) return null;
      return Math.abs(backdrop.getBoundingClientRect().bottom - window.innerHeight) <= 1;
    })).toBe(true);
  } finally {
    await browser.close();
  }
});
