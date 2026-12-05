/**
 * The Workflows page's own task-window layer (#1351, owner decisions in
 * Planning). A task opened from an open workflow's canvas opens over the canvas,
 * whichever board it is on, with no project switch. Those windows live only while
 * that workflow stays open: Back to the list closes them, and opening the
 * workflow again shows the bare canvas. A task is open in one place only, so
 * opening it on the page moves its window off the board, and Open on board moves
 * it back.
 *
 * What a user loses if these go: a canvas that throws them onto another project's
 * board to read one task, windows from one workflow left over another, and the
 * same task open twice with two terminals.
 *
 * Assertions read state (window stores, main's ownership record in the mock),
 * never pixels (.claude/rules/cross-platform-parity.md).
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';
import { openWorkflowOnPage } from './helpers/workflows-page';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const HOME_PROJECT_ID = 'wf-layer-home';
const OTHER_PROJECT_ID = 'wf-layer-mobile';

/** A running workflow of two To Do tasks: one on its home board, one on the phone's. */
function seedScript(): string {
  return `
    window.__mockWorkflows = [{ projectId: '${HOME_PROJECT_ID}', workflow: { id: 'wf-relay', title: 'Relay reconnect', state: 'running', draft: null } }];
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({ id: '${HOME_PROJECT_ID}', name: 'kangentic', path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: ts, created_at: ts });
      state.projects.push({ id: '${OTHER_PROJECT_ID}', name: 'kangentic-mobile', path: '/mock/kangentic-mobile', github_url: null, default_agent: 'claude', group_id: null, position: 1, last_opened: ts, created_at: ts });
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'wf-layer-lane-' + index, position: index, created_at: ts }));
      });
      [['run-home', 'Reconnect the relay', null], ['run-phone', 'Reconnect the phone', '${OTHER_PROJECT_ID}']].forEach(function (row, index) {
        var task = {
          id: row[0], display_id: 40 + index, title: row[1], description: '',
          swimlane_id: 'wf-layer-lane-0', position: index, agent: 'claude', session_id: null,
          worktree_path: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null,
          base_branch: null, use_worktree: 0, labels: [], priority: 0, attachment_count: 0, archived_at: null,
          workflow_id: 'wf-relay', workflow_project_id: '${HOME_PROJECT_ID}',
          route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [],
          canvas_x: null, canvas_y: null, created_at: ts, updated_at: ts,
        };
        if (row[2]) task.projectId = row[2];
        state.tasks.push(task);
      });
      return { currentProjectId: '${HOME_PROJECT_ID}' };
    });
  `;
}

async function launch(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1700, height: 1000 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript());
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

const card = (page: Page, taskId: string) =>
  page.locator(`[data-testid="workflow-canvas-card"][data-workflow-task-key="${taskId}"]`);

/** The task ids open in the page's own layer. */
function pageWindowTaskIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores: { workflowsWindows: { getState: () => { windows: Record<string, { anchor: string }> } } };
    }).__zustandStores;
    return Object.values(stores.workflowsWindows.getState().windows).map((entry) => entry.anchor.split(':').pop() ?? '');
  });
}

/** The task ids open in the board's layer. */
function boardWindowTaskIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores: { window: { getState: () => { windows: Record<string, { kind: string; anchor: string }> } } };
    }).__zustandStores;
    return Object.values(stores.window.getState().windows).filter((entry) => entry.kind === 'task-detail').map((entry) => entry.anchor);
  });
}

/** Main's record of which host shows each task, keyed `projectId:taskId`. */
function ownerHosts(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const owners = (window as unknown as {
      electronAPI: { taskDetailOwnership: { __owners: Record<string, { host: string }> } };
    }).electronAPI.taskDetailOwnership.__owners;
    return Object.fromEntries(Object.entries(owners).map(([key, value]) => [key, value.host]));
  });
}

function currentProjectId(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores: { project: { getState: () => { currentProject: { id: string } | null } } };
    }).__zustandStores;
    return stores.project.getState().currentProject?.id ?? null;
  });
}

test('a canvas card opens over the canvas on any board, and Back closes its windows', async () => {
  const { browser, page } = await launch();
  try {
    await openWorkflowOnPage(page, 'Relay reconnect');

    await test.step('another board\'s task opens in the page\'s layer, with no project switch', async () => {
      await card(page, 'run-phone').dblclick();
      await expect.poll(() => pageWindowTaskIds(page)).toEqual(['run-phone']);
      await expect(page.locator('#workflows-detail-layer-root [data-testid^="window-frame-"]')).toHaveCount(1);
      expect(await currentProjectId(page)).toBe(HOME_PROJECT_ID);
      expect(await boardWindowTaskIds(page)).toEqual([]);
      await expect.poll(() => ownerHosts(page)).toEqual({ [`${OTHER_PROJECT_ID}:run-phone`]: 'workflows' });
    });

    await test.step('Back to the list closes it, and the workflow reopens bare', async () => {
      await page.locator('[data-testid="workflows-back"]').click();
      await expect.poll(() => pageWindowTaskIds(page)).toEqual([]);
      await expect.poll(() => ownerHosts(page)).toEqual({});
      await openWorkflowOnPage(page, 'Relay reconnect');
      await expect(card(page, 'run-phone')).toBeVisible();
      expect(await pageWindowTaskIds(page)).toEqual([]);
    });
  } finally {
    await browser.close();
  }
});

test('a task open on the board moves to the page, and Open on board moves it back', async () => {
  const { browser, page } = await launch();
  try {
    await test.step('opening it on the page closes the board\'s window', async () => {
      await page.locator('[data-task-id="run-home"]').click();
      await expect.poll(() => boardWindowTaskIds(page)).toEqual(['run-home']);
      await openWorkflowOnPage(page, 'Relay reconnect');
      await card(page, 'run-home').dblclick();
      await expect.poll(() => pageWindowTaskIds(page)).toEqual(['run-home']);
      await expect.poll(() => boardWindowTaskIds(page)).toEqual([]);
      await expect.poll(() => ownerHosts(page)).toEqual({ [`${HOME_PROJECT_ID}:run-home`]: 'workflows' });
    });

    await test.step('Open on board leaves the page and opens it on its board', async () => {
      await card(page, 'run-home').click({ button: 'right' });
      await page.locator('[data-testid="workflow-card-menu-open-on-board"]').click();
      await expect(page.locator('[data-testid="workflows-page"]')).toHaveCount(0);
      await expect.poll(() => boardWindowTaskIds(page)).toEqual(['run-home']);
      await expect.poll(() => pageWindowTaskIds(page)).toEqual([]);
      await expect.poll(() => ownerHosts(page)).toEqual({ [`${HOME_PROJECT_ID}:run-home`]: 'board' });
    });
  } finally {
    await browser.close();
  }
});
