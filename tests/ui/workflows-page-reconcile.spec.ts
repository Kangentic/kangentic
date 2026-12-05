/**
 * UI tests for two Workflows page behaviors that need the real components:
 *
 * - A workflow deleted under the open view (by its agent, an MCP call, the other
 *   window) takes the page back to its list, but only once its row has been seen
 *   in the list. A workflow created a moment ago may not be listed yet, and
 *   opening it must not bounce the page back (`seenInList` in WorkflowsView).
 * - A paused workflow's duration on the list stops at its pause, not at now.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';
import { openWorkflowOnPage, openWorkflowsPage, workflowRow } from './helpers/workflows-page';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'workflows-reconcile-proj';

const HOUR_MS = 60 * 60 * 1000;
/** Started five hours ago and paused two and a half hours ago: a span of 2h 30m. */
const STARTED_HOURS_AGO = 5;
const PAUSED_HOURS_AGO = 2.5;

function seedScript(): string {
  return `
    (function () {
      var started = new Date(Date.now() - ${STARTED_HOURS_AGO} * ${HOUR_MS}).toISOString();
      var paused = new Date(Date.now() - ${PAUSED_HOURS_AGO} * ${HOUR_MS}).toISOString();
      window.__mockWorkflows = [
        { workflow: { id: 'wf-usage', title: 'Usage budgets', state: 'running', draft: null, color_slot: 5, agent_name: 'claude', started_at: started } },
        { workflow: { id: 'wf-paused', title: 'Paused rollout', state: 'paused', draft: null, color_slot: 3, agent_name: 'claude', started_at: started, paused_at: paused } },
      ];
      window.__mockWorkflowLinks = [];
      window.__mockPreConfigure(function (state) {
        var seededAt = new Date().toISOString();
        state.config.sidebar = { width: 240 };
        state.config.sidebarVisible = true;
        state.config.workflows = { agent: 'claude', model: 'haiku', effort: null };
        state.projects.push({ id: '${PROJECT_ID}', name: 'kangentic', path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: seededAt, created_at: seededAt });
        state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
          state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + index, position: index, created_at: seededAt }));
        });
        return { currentProjectId: '${PROJECT_ID}' };
      });
    })();
  `;
}

async function launch(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript());
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

const byTestId = (page: Page, testId: string) => page.locator(`[data-testid="${testId}"]`);

test.describe('Workflows page reconcile', () => {
  test('a workflow deleted under the open view takes the page back to its list', async () => {
    const { browser, page } = await launch();
    try {
      await openWorkflowOnPage(page, 'Usage budgets');
      await expect(byTestId(page, 'workflows-view')).toBeVisible();

      // The mock's every-project list loses the row, then pushes the change main would.
      await page.evaluate(async (projectId) => {
        const api = (window as unknown as { electronAPI: { workflows: { delete: (project: string, workflow: string) => Promise<unknown> } } }).electronAPI;
        await api.workflows.delete(projectId, 'wf-usage');
      }, PROJECT_ID);
      await page.evaluate((projectId) => {
        (window as unknown as { __mockFireWorkflowChanged: (event: { projectId: string; workflowId: string }) => void })
          .__mockFireWorkflowChanged({ projectId, workflowId: 'wf-usage' });
      }, PROJECT_ID);

      await expect(byTestId(page, 'workflows-list')).toBeVisible();
      await expect(byTestId(page, 'workflows-view')).toHaveCount(0);
      await expect(workflowRow(page, 'Usage budgets')).toHaveCount(0);
      await expect(workflowRow(page, 'Paused rollout')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('a workflow opened before its row is listed stays open, and stays once the row arrives', async () => {
    const { browser, page } = await launch();
    try {
      await openWorkflowsPage(page);

      // Hold the new workflow out of the every-project list, as a list read that
      // landed just before the create does, then create it and open it.
      const newWorkflowId = await page.evaluate(async (projectId) => {
        const win = window as unknown as {
          electronAPI: { workflows: { listAll: () => Promise<Array<{ summary: { workflow: { id: string } } }>>; create: (project: string, source: string | null) => Promise<{ id: string }> } };
          __zustandStores: { workflowsPage: { getState: () => { openWorkflow: (home: string, id: string) => void } } };
          __hiddenFromList: string[];
          __originalListAll: () => Promise<Array<{ summary: { workflow: { id: string } } }>>;
        };
        const workflows = win.electronAPI.workflows;
        win.__hiddenFromList = [];
        win.__originalListAll = workflows.listAll.bind(workflows);
        workflows.listAll = async () => (await win.__originalListAll()).filter((entry) => !win.__hiddenFromList.includes(entry.summary.workflow.id));
        // Hidden before the create's change push can reload the list.
        const original = workflows.create.bind(workflows);
        const created = await original(projectId, null);
        win.__hiddenFromList.push(created.id);
        win.__zustandStores.workflowsPage.getState().openWorkflow(projectId, created.id);
        return created.id;
      }, PROJECT_ID);

      await expect(byTestId(page, 'workflows-view')).toBeVisible();
      // Intentional fixed wait: nothing can be polled for a bounce that must not happen.
      // It outlasts the change push's list reload and the effect that would act on it.
      await page.waitForTimeout(800);
      await expect(byTestId(page, 'workflows-view')).toBeVisible();
      await expect(byTestId(page, 'workflows-list')).toHaveCount(0);

      // The row arrives: the view is still the workflow's.
      await page.evaluate(async (projectId) => {
        const win = window as unknown as {
          electronAPI: { workflows: { listAll: unknown } };
          __hiddenFromList: string[];
          __originalListAll: unknown;
          __mockFireWorkflowChanged: (event: { projectId: string; workflowId: string }) => void;
        };
        win.__hiddenFromList.length = 0;
        win.__mockFireWorkflowChanged({ projectId, workflowId: 'any' });
      }, PROJECT_ID);
      await expect.poll(() => page.evaluate((workflowId) => {
        const stores = (window as unknown as { __zustandStores: { workflow: { getState: () => { entries: Array<{ summary: { workflow: { id: string } } }> } } } }).__zustandStores;
        return stores.workflow.getState().entries.some((entry) => entry.summary.workflow.id === workflowId);
      }, newWorkflowId)).toBe(true);
      await expect(byTestId(page, 'workflows-view')).toBeVisible();
      await expect(byTestId(page, 'workflows-list')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('a paused workflow\'s duration stops at its pause, not at now', async () => {
    const { browser, page } = await launch();
    try {
      await openWorkflowsPage(page);

      const paused = workflowRow(page, 'Paused rollout').locator('[data-testid="workflows-row-duration"]');
      // Started 5h ago, paused 2h 30m ago: counted to now it would read 5h 0m.
      await expect(paused).toHaveText('2h 30m');

      const running = workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-duration"]');
      await expect(running).toHaveText(/^5h 0m$/);
    } finally {
      await browser.close();
    }
  });
});
