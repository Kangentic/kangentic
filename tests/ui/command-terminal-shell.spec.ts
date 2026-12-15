/**
 * A Command Terminal's shell pane (#1302), in a browser over the mock bridge.
 *
 * The task window's spec (task-detail-shell-pane.spec.ts) walks the pane's
 * behaviors; this one proves the Command Terminal wiring only: the header pill
 * starts a shell for the terminal's slot and shows it in the side slot, the
 * shell and the Browser take turns there, and Ctrl+Shift+T reaches it through
 * the command-bar keybinding scope.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, openCommandTerminal } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-ct-shell';

// Wide enough that the header never folds its pills into the kebab.
const VIEWPORT = { width: 2560, height: 1440 };

const PRECONFIG = `
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'Command Shell Project',
      path: '/mock/command-shell',
      github_url: null,
      default_agent: 'claude',
      last_opened: timestamp,
      created_at: timestamp,
    });
    state.projectConfigs['/mock/command-shell'] = { browser: { enabled: true } };
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      state.swimlanes.push(Object.assign({}, s, { id: 'lane-cts-' + i, position: i, created_at: timestamp }));
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: VIEWPORT });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(PRECONFIG);
});

test.afterAll(async () => {
  await browser?.close();
});

test('the shell pill and its shortcut show the terminal\'s own shell beside it', async () => {
  test.setTimeout(60000);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  await openCommandTerminal(page);
  const terminalWindow = page.getByTestId('command-terminal-window');
  await expect(terminalWindow).toBeVisible({ timeout: 10000 });

  const shellSlot = page.getByTestId('command-bar-shell-slot');
  const shellPane = shellSlot.getByTestId('shell-pane');

  await test.step('nothing shows until asked, then the pill starts a shell owned by the slot', async () => {
    await expect(shellSlot).toHaveCount(0);
    await page.getByTestId('command-bar-shell-toggle').click();
    await expect(shellPane).toBeVisible();
    const owner = await page.evaluate((shellId) => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { sessions: Array<{ id: string; shellFor?: { kind: string } | null }> } } };
      }).__zustandStores;
      return stores.session.getState().sessions.find((session) => session.id === shellId)?.shellFor?.kind ?? null;
    }, await shellPane.getAttribute('data-session-id'));
    expect(owner).toBe('command-terminal');
  });

  await test.step('the Browser and the shell take turns in the side slot', async () => {
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(page.getByTestId('command-bar-browser-slot')).toBeVisible();
    await expect(shellSlot).toHaveCount(0);
    await page.getByTestId('command-bar-shell-toggle').click();
    await expect(shellPane).toBeVisible();
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
  });

  await test.step('Expand gives the shell the whole tile and Collapse gives the terminal back, its session still running', async () => {
    const agentTerminal = terminalWindow.getByTestId('command-bar-terminal-slot');
    await expect(agentTerminal).toHaveCount(1);
    await shellPane.getByTestId('shell-expand').click();
    await expect(agentTerminal).toHaveCount(0);
    await expect(shellPane).toBeVisible();
    await shellPane.getByTestId('shell-collapse').click();
    await expect(agentTerminal).toHaveCount(1);
    await expect(shellPane).toBeVisible();
  });

  await test.step('Ctrl+Shift+T (Cmd on macOS) hides and shows it', async () => {
    await page.keyboard.press('ControlOrMeta+Shift+T');
    await expect(shellSlot).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+Shift+T');
    await expect(shellPane).toBeVisible();
  });
});
