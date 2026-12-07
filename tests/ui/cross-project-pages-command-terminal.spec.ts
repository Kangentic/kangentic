/**
 * Usage, the Agent Monitor and the Knowledge Graph span projects, so, like the
 * Workflows page (#1376, `workflows-page.spec.ts`), they have no Command
 * Terminal (task #1383, `command-terminal.md`).
 *
 * What a user loses if these go: a title bar that offers one project's
 * terminals and names one project on a page about every project, a panel left
 * over Usage with no pill on the page to hide it, and a Ctrl+Shift+P that opens
 * the panel over a page it does not belong to.
 *
 * One boot, a `test.step` per page: the steps only open pages and press keys.
 * Assertions read test ids and the live stores, never pixels.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'cross-page-proj';

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var createdAt = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Cross Page Project', path: '/mock/cross-page-project', github_url: null,
      default_agent: 'claude', group_id: null, position: 0, last_opened: createdAt, created_at: createdAt,
    });
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      state.swimlanes.push(Object.assign({}, swimlane, { id: 'cross-page-lane-' + index, position: index, created_at: createdAt }));
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

async function launch(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig);
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

type ZustandStoreMap = Record<string, { getState: () => Record<string, unknown> }>;

interface CrossProjectPage {
  name: string;
  railTestId: string;
  pageTestId: string;
}

const PAGES: CrossProjectPage[] = [
  { name: 'Usage', railTestId: 'usage-stats-button', pageTestId: 'stats-page' },
  { name: 'Monitor', railTestId: 'agent-monitor-button', pageTestId: 'monitor-page' },
  { name: 'Graph', railTestId: 'knowledge-graph-button', pageTestId: 'knowledge-graph-page' },
];

/** Whether the panel is up, and how many Command Terminals the renderer pairs with a slot. */
function readPanel(page: Page) {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores: ZustandStoreMap }).__zustandStores;
    const sessionState = stores.session.getState();
    return {
      panelOpen: sessionState.commandBarVisible as boolean,
      terminals: Object.keys(sessionState.transientSessions as Record<string, unknown>).length,
    };
  });
}

/** The 1px rule between the Command Terminal pill and the window buttons. */
function windowControlsRules(page: Page) {
  return page.evaluate(() => {
    const cluster = document.querySelector('[data-testid="window-controls"]');
    if (!cluster) return null;
    return Array.from(cluster.children).filter((child) => getComputedStyle(child).width === '1px').length;
  });
}

async function openPage(page: Page, target: CrossProjectPage): Promise<void> {
  await page.locator(`[data-testid="${target.railTestId}"]`).click();
  await expect(page.locator(`[data-testid="${target.pageTestId}"]`)).toBeVisible();
}

async function backToBoard(page: Page, target: CrossProjectPage): Promise<void> {
  await page.locator('[data-testid="app-rail-projects"]').click();
  await expect(page.locator(`[data-testid="${target.pageTestId}"]`)).toHaveCount(0);
}

test('Usage, Monitor and Graph show no project or Command Terminal, and never sit under the panel', async () => {
  test.setTimeout(60000);
  const { browser, page } = await launch();
  const pill = page.locator('[data-testid="quick-session-button"]');
  const projectName = page.locator('[data-testid="titlebar-project-name"]');
  try {
    await test.step('Usage: opening it drops a panel open still waiting on main\'s restore', async () => {
      // Hold the next restore wait, as a boot's restore does. One shot, so the
      // steps below get the mock's own answer again.
      await page.evaluate(() => {
        const held = window as unknown as {
          __releaseRestore: () => void;
          electronAPI: { sessions: { waitForCommandTerminalRestore: () => Promise<unknown> } };
        };
        const sessions = held.electronAPI.sessions;
        const original = sessions.waitForCommandTerminalRestore;
        const gate = new Promise<void>((resolve) => { held.__releaseRestore = () => resolve(); });
        sessions.waitForCommandTerminalRestore = () => {
          sessions.waitForCommandTerminalRestore = original;
          return gate;
        };
      });
      const opening = page.locator('[data-testid="quick-session-opening"]');
      await pill.click();
      await expect(opening).toBeVisible();
      await openPage(page, PAGES[0]);
      // A held open would run in the release's own microtask, before the read
      // below, and would close Usage to show the panel.
      await page.evaluate(() => (window as unknown as { __releaseRestore: () => void }).__releaseRestore());
      expect((await readPanel(page)).panelOpen).toBe(false);
      await expect(page.locator(`[data-testid="${PAGES[0].pageTestId}"]`)).toBeVisible();
      await backToBoard(page, PAGES[0]);
      await expect(opening).toHaveCount(0);
    });

    for (const target of PAGES) {
      await test.step(`${target.name}: opening it with the panel up hides the panel and keeps its terminal running`, async () => {
        await pill.click();
        await expect.poll(() => readPanel(page)).toEqual({ panelOpen: true, terminals: 1 });
        // The panel's layer starts at the rail's edge, so the rail is in reach above it.
        await openPage(page, target);
        await expect.poll(() => readPanel(page)).toEqual({ panelOpen: false, terminals: 1 });
        await backToBoard(page, target);
      });

      await test.step(`${target.name}: the title bar drops the project name, the pill and its rule, and the board has them back`, async () => {
        await openPage(page, target);
        await expect(pill).toHaveCount(0);
        await expect(projectName).toHaveCount(0);
        // The mock reports win32, so the cluster exists; null would mean the check ran on nothing.
        expect(await windowControlsRules(page), 'the window controls exist, with no rule in them').toBe(0);
        await backToBoard(page, target);
        await expect(pill).toBeVisible();
        await expect(projectName).toBeVisible();
        expect(await windowControlsRules(page), 'one rule divides the pill from the window buttons').toBe(1);
      });

      await test.step(`${target.name}: Ctrl+Shift+P does nothing on the page`, async () => {
        // Positive control: on the board the key reaches the app and opens the panel.
        await page.keyboard.press('Control+Shift+P');
        await expect.poll(async () => (await readPanel(page)).panelOpen).toBe(true);
        await page.keyboard.press('Control+Shift+P');
        await expect.poll(async () => (await readPanel(page)).panelOpen).toBe(false);
        await openPage(page, target);
        await page.keyboard.press('Control+Shift+P');
        // An open waits only on the mock's already-resolved restore promise, so
        // it would land in a microtask, before this read's own round trip. It
        // would also close the page, which the next line checks.
        expect((await readPanel(page)).panelOpen).toBe(false);
        await expect(page.locator(`[data-testid="${target.pageTestId}"]`)).toBeVisible();
      });

      await test.step(`${target.name}: an open from anywhere else closes the page and shows the panel`, async () => {
        await page.evaluate(() => {
          const stores = (window as unknown as { __zustandStores: ZustandStoreMap }).__zustandStores;
          (stores.session.getState().setPendingOpenCommandTerminal as (value: boolean) => void)(true);
        });
        await expect(page.locator(`[data-testid="${target.pageTestId}"]`)).toHaveCount(0);
        await expect.poll(async () => (await readPanel(page)).panelOpen).toBe(true);
        await pill.click();
        await expect.poll(async () => (await readPanel(page)).panelOpen).toBe(false);
      });
    }
  } finally {
    await browser.close();
  }
});
