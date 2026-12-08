/**
 * UI tests for the task window's Artifacts view (#1370): the header toggle, the
 * overview, one artifact with its version menu, and a confirmed delete.
 *
 * The store's rules and the version decisions are unit tests in
 * local-artifacts-view.test.ts. This pins what only a browser proves: the view
 * covers the body and hands it back, its version menu portals out of the window
 * and closes on Escape without closing the window, and a delete goes through
 * the confirm, with the menu waiting behind it, and leaves the list without
 * that version.
 *
 * What a user loses if this goes: a toggle that opens nothing, a menu clipped
 * by the window, an Escape that closes the task window, or a delete that asks
 * nothing.
 *
 * The mock has no loopback server, so the viewer frame loads about:blank and
 * nothing here reads the canvas.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-artifacts-view';

const LOCAL_ARTIFACTS = {
  'task-art': [
    {
      id: 'art-pricing', taskId: 'task-art', name: 'Pricing page', kind: 'canvas', original: null,
      versions: [
        { number: 1, savedAt: '2026-12-01T10:00:00.000Z', bytes: 2048 },
        { number: 2, savedAt: '2026-12-02T10:00:00.000Z', bytes: 4096 },
        { number: 3, savedAt: '2026-12-03T10:00:00.000Z', bytes: 8192 },
      ],
      nextVersion: 4, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
  ],
};

function preConfigScript(withArtifacts: boolean): string {
  return `
    window.__mockLocalArtifacts = ${JSON.stringify(withArtifacts ? LOCAL_ARTIFACTS : {})};
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Artifacts View', path: '/mock/artifacts-view', github_url: null,
        default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
      });
      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
      });
      state.sessions.push({
        id: 'sess-art', taskId: 'task-art', projectId: '${PROJECT_ID}', pid: 9100, status: 'running',
        shell: 'bash', cwd: '/mock/artifacts-view', startedAt: timestamp, exitCode: null,
      });
      state.tasks.push({
        id: 'task-art', display_id: 1, title: 'Artifacts task', description: '',
        swimlane_id: laneIds['Planning'], position: 0, agent: 'claude', session_id: 'sess-art',
        worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
        created_at: timestamp, updated_at: timestamp, pr_number: null, pr_url: null, artifacts: [],
      });
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

const browsers: Browser[] = [];

async function openTaskWindow(withArtifacts: boolean): Promise<Page> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript(withArtifacts));
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-task-id="task-art"]').getByText('Artifacts task').first().click();
  await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
  return page;
}

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

test.describe('Artifacts view', () => {
  test('a task with no artifacts shows the empty view, and Terminal hands the body back', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(false);
    const toggle = page.getByTestId('artifacts-view-toggle');
    await toggle.click();
    await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
    await expect(page.getByTestId('task-detail-body-slot')).toHaveAttribute('inert', '');

    await page.getByTestId('artifacts-view-terminal').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(page.getByTestId('task-detail-body-slot')).not.toHaveAttribute('inert', '');
  });

  test('an artifact opens on its newest version, and a version delete is confirmed', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Pricing page');
    await expect(cards.first()).toContainText('v3');

    await cards.first().click();
    const chip = page.getByTestId('artifact-version-chip');
    await expect(chip).toHaveText('v3');

    await test.step('the menu portals out of the window and Escape closes only the menu', async () => {
      await chip.click();
      const menu = page.getByTestId('artifact-version-menu');
      await expect(menu).toBeVisible();
      await expect(menu.getByTestId('artifact-version-row')).toHaveCount(3);
      const insideWindow = await menu.evaluate((element) => Boolean(element.closest('[data-testid="task-detail-dialog"]')));
      expect(insideWindow).toBe(false);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });

    await test.step('picking v1 shows it, and its delete asks first', async () => {
      await chip.click();
      const rows = page.getByTestId('artifact-version-row');
      await rows.filter({ hasText: 'v1' }).getByRole('menuitem').click();
      await expect(chip).toHaveText('v1');
      await expect(page.getByTestId('artifact-delete-previous')).toHaveCount(0);

      await chip.click();
      const menu = page.getByTestId('artifact-version-menu');
      const confirm = page.getByTestId('artifact-delete-confirm');
      await rows.filter({ hasText: 'v2' }).getByTestId('artifact-version-delete').click();
      await expect(confirm).toContainText('Delete v2?');
      // The menu waits behind the confirm, inert, and a cancel lands back on it.
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('inert', '');
      // Behind the dialog, but still in front of the task window it belongs to.
      const stacking = await page.evaluate(() => {
        const zOf = (selector: string) => Number(getComputedStyle(document.querySelector(selector) as Element).zIndex);
        const dialogRoot = document.querySelector('[data-testid="artifact-delete-confirm"]')?.closest('.fixed');
        return {
          menu: zOf('[data-testid="artifact-version-menu"]'),
          windows: zOf('[data-testid="window-overlay"]'),
          dialog: dialogRoot ? Number(getComputedStyle(dialogRoot).zIndex) : Number.NaN,
        };
      });
      expect(stacking.menu).toBeGreaterThan(stacking.windows);
      expect(stacking.menu).toBeLessThan(stacking.dialog);
      await page.getByTestId('artifact-delete-confirm-cancel').click();
      await expect(confirm).toHaveCount(0);
      await expect(menu).not.toHaveAttribute('inert', '');
      await expect(rows).toHaveCount(3);

      await rows.filter({ hasText: 'v2' }).getByTestId('artifact-version-delete').click();
      await page.getByTestId('artifact-delete-confirm-confirm').click();
      await expect(confirm).toHaveCount(0);
      await expect(menu).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'v2' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });

    await test.step('the back button returns to the overview', async () => {
      await page.getByTestId('artifacts-view-back').click();
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
    });
  });
});
