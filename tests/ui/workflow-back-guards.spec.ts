/**
 * #1401. The guards around an open workflow's way back: the Agent Monitor
 * crumb while the Monitor is in a window of its own, Escape and the mouse back
 * button while something sits over the page, the crumbs' tips only while a word
 * is hidden, and the origin a card's New workflow records.
 *
 * What a user loses if these go: a Monitor crumb that closes the page and opens
 * a second Monitor over the detached one, a back step that acts under the
 * Delete confirm, the Settings panel or a task window, a tip that repeats a
 * word on screen, and a back button that lands on the list after a workflow
 * was started from a board.
 *
 * The logic of each guard is pinned in `tests/unit/workflow-back.test.ts`. This
 * spec holds what only the page proves: the real click, key and pointer wiring.
 *
 * Reaches the app through `window.__zustandStores`, so it runs on the CI bundle.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-back-guards';
const PROJECT_NAME = 'kangentic';
const WORKFLOW_ID = 'wf-back-guards';
const WORKFLOW_TASK_ID = 'task-in-workflow';
const TODO_TASK_ID = 'task-in-todo';

interface StoreMap { [name: string]: { getState: () => Record<string, never> } }
type OriginSeed = { kind: 'monitor' } | { kind: 'board'; projectId: string };

const seedScript = `
  window.__mockWorkflows = [{
    workflow: { id: '${WORKFLOW_ID}', title: 'Back guards plan', state: 'running', draft: null, color_slot: 1, agent_name: null },
  }];
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}', name: '${PROJECT_NAME}', path: '/mock/back-guards',
      github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts,
    });
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-bg-' + index, position: index, created_at: ts }));
    });
    function task(id, displayId, title, lane, workflowId) {
      return {
        id: id, display_id: displayId, title: title, description: '', swimlane_id: 'lane-bg-' + lane,
        position: displayId, agent: 'claude', session_id: null, worktree_path: null, branch_name: null,
        pr_number: null, pr_url: null, pr_state: null, base_branch: 'main', use_worktree: 0, labels: [], priority: 0,
        attachment_count: 0, archived_at: null, workflow_id: workflowId, workflow_project_id: workflowId ? '${PROJECT_ID}' : null,
        route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], canvas_x: null, canvas_y: null,
        created_at: ts, updated_at: ts,
      };
    }
    state.tasks.push(task('${WORKFLOW_TASK_ID}', 1, 'Workflow task', 2, '${WORKFLOW_ID}'));
    state.tasks.push(task('${TODO_TASK_ID}', 2, 'Plain todo task', 0, null));
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let browser: Browser;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
});

test.afterAll(async () => {
  await browser?.close();
});

async function launch(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 950 } });
  const page = await context.newPage();
  await page.addInitScript((config: Record<string, unknown>) => {
    (window as unknown as { __mockConfigOverrides: Record<string, unknown> }).__mockConfigOverrides = config;
  }, { dictation: { enabled: false } });
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript);
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return page;
}

/** Shows the workflow on the page as an entry point opens it, with this origin. */
async function openWorkflow(page: Page, origin: OriginSeed | null): Promise<void> {
  await page.evaluate(({ projectId, workflowId, originSeed }) => {
    const stores = (window as unknown as { __zustandStores: Record<string, { getState: () => Record<string, (...args: unknown[]) => void> }> }).__zustandStores;
    stores.workflowsPage.getState().close();
    stores.workflowsPage.getState().openWorkflow(projectId, workflowId, null, originSeed);
  }, { projectId: PROJECT_ID, workflowId: WORKFLOW_ID, originSeed: origin });
  await expect(page.getByTestId('workflows-view')).toBeVisible();
}

function pageState(page: Page): Promise<{ pageOpen: boolean; viewKind: string; monitorOpen: boolean }> {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores: StoreMap }).__zustandStores;
    const workflowsPage = stores.workflowsPage.getState() as unknown as { pageOpen: boolean; view: { kind: string } };
    const monitor = stores.monitor.getState() as unknown as { monitorOpen: boolean };
    return { pageOpen: workflowsPage.pageOpen, viewKind: workflowsPage.view.kind, monitorOpen: monitor.monitorOpen };
  });
}

/** A Back button tap, press and lift 30ms apart in one evaluate so a loaded runner cannot stretch it into a hold. */
function backTap(page: Page): Promise<void> {
  return page.evaluate(async () => {
    const fire = (type: 'pointerdown' | 'pointerup', buttons: number): void => {
      document.body.dispatchEvent(new PointerEvent(type, { button: 3, buttons, pointerType: 'mouse', bubbles: true, cancelable: true }));
    };
    fire('pointerdown', 8);
    await new Promise((resolve) => setTimeout(resolve, 30));
    fire('pointerup', 0);
  });
}

/** A press cannot be polled for "nothing happened", so each refusal waits out a fixed budget. */
const REFUSAL_BUDGET_MS = 600;

test('the Agent Monitor crumb raises the Monitor window and keeps the page while the Monitor is popped out', async () => {
  const page = await launch();
  try {
    const origin = page.getByTestId('workflow-crumb-origin');

    await test.step('popped out: the crumb and a back tap focus the window, and the page stays', async () => {
      await page.evaluate(() => {
        const popOutKeys = ['monitor'];
        (window as unknown as { __zustandStores: Record<string, { getState: () => { setOpen: (keys: string[]) => void } }> })
          .__zustandStores.popOut.getState().setOpen(popOutKeys);
        (window as unknown as { __mockPopOut: { reset: () => void } }).__mockPopOut.reset();
      });
      await openWorkflow(page, { kind: 'monitor' });
      await expect(origin).toHaveAttribute('data-crumb-kind', 'monitor');

      await origin.click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockPopOut: { getCalls: () => Array<{ type: string; kind: string }> } })
        .__mockPopOut.getCalls().filter((call) => call.type === 'focus' && call.kind === 'monitor').length)).toBe(1);
      await backTap(page);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockPopOut: { getCalls: () => Array<{ type: string; kind: string }> } })
        .__mockPopOut.getCalls().filter((call) => call.type === 'focus' && call.kind === 'monitor').length)).toBe(2);

      expect(await pageState(page)).toEqual({ pageOpen: true, viewKind: 'workflow', monitorOpen: false });
    });

    await test.step('not popped out: the crumb closes the page and opens the in-app Monitor', async () => {
      await page.evaluate(() => {
        (window as unknown as { __zustandStores: Record<string, { getState: () => { setOpen: (keys: string[]) => void } }> })
          .__zustandStores.popOut.getState().setOpen([]);
      });
      await origin.click();
      await expect.poll(() => pageState(page)).toEqual({ pageOpen: false, viewKind: 'workflow', monitorOpen: true });
    });
  } finally {
    await page.context().close();
  }
});

test('Escape closes only the Delete confirm over an open workflow, and the page stays on it', async () => {
  const page = await launch();
  try {
    await openWorkflow(page, { kind: 'board', projectId: PROJECT_ID });
    await page.getByTestId('workflow-name').click();
    await page.getByTestId('workflow-delete').click();
    const confirm = page.getByTestId('workflow-delete-confirm');
    await expect(confirm).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    // Intentional fixed wait: no poll can show that the page did not move.
    await page.waitForTimeout(REFUSAL_BUDGET_MS);
    expect(await pageState(page)).toMatchObject({ pageOpen: true, viewKind: 'workflow' });

    await page.keyboard.press('Escape');
    await expect.poll(() => pageState(page)).toMatchObject({ pageOpen: true, viewKind: 'list' });
  } finally {
    await page.context().close();
  }
});

test('the mouse back button is refused over a task window or the Settings panel, and goes back once they close', async () => {
  const page = await launch();
  try {
    await openWorkflow(page, { kind: 'board', projectId: PROJECT_ID });

    await test.step('a task window over the workflow', async () => {
      const taskWindow = page.locator('#workflows-detail-layer-root [data-testid^="window-frame-"]');
      await page.locator(`[data-testid="workflow-canvas-card"][data-workflow-task-key="${WORKFLOW_TASK_ID}"]`).dblclick();
      await expect(taskWindow).toHaveCount(1);

      await backTap(page);
      // Intentional fixed wait: no poll can show that the page did not move.
      await page.waitForTimeout(REFUSAL_BUDGET_MS);
      expect(await pageState(page)).toMatchObject({ pageOpen: true, viewKind: 'workflow' });
      await expect(taskWindow).toHaveCount(1);

      await page.evaluate(() => {
        const manager = (window as unknown as { __zustandStores: Record<string, { getState: () => { windows: Record<string, unknown>; closeWindow: (id: string) => void } }> })
          .__zustandStores.workflowsWindows.getState();
        for (const windowId of Object.keys(manager.windows)) manager.closeWindow(windowId);
      });
      await expect(taskWindow).toHaveCount(0);
    });

    await test.step('the Settings panel over the workflow', async () => {
      await page.evaluate(() => {
        (window as unknown as { __zustandStores: Record<string, { getState: () => { setSettingsOpen: (open: boolean) => void } }> })
          .__zustandStores.config.getState().setSettingsOpen(true);
      });
      await expect.poll(() => page.evaluate(() => (window as unknown as { __zustandStores: StoreMap })
        .__zustandStores.config.getState().settingsOpen)).toBe(true);

      await backTap(page);
      await page.waitForTimeout(REFUSAL_BUDGET_MS);
      expect(await pageState(page)).toMatchObject({ pageOpen: true, viewKind: 'workflow' });

      await page.evaluate(() => {
        (window as unknown as { __zustandStores: Record<string, { getState: () => { setSettingsOpen: (open: boolean) => void } }> })
          .__zustandStores.config.getState().setSettingsOpen(false);
      });
      await expect.poll(() => page.evaluate(() => (window as unknown as { __zustandStores: StoreMap })
        .__zustandStores.config.getState().settingsOpen)).toBe(false);
    });

    await test.step('with nothing over it the same tap goes back to the board', async () => {
      await backTap(page);
      await expect.poll(() => pageState(page)).toMatchObject({ pageOpen: false });
      await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
    });
  } finally {
    await page.context().close();
  }
});

test('a crumb shows no tip while its word is on screen', async () => {
  const page = await launch();
  try {
    await openWorkflow(page, { kind: 'board', projectId: PROJECT_ID });
    await expect(page.getByTestId('workflow-breadcrumb')).toHaveAttribute('data-crumb-step', '0');

    for (const testId of ['workflow-crumb-origin', 'workflows-back']) {
      await page.mouse.move(1, 1);
      await page.getByTestId(testId).hover();
      // Intentional fixed wait: past the tip's dwell (TOOLTIP_DWELL_MS, 400ms), since a tip that is not coming cannot be polled for.
      await page.waitForTimeout(900);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    }
  } finally {
    await page.context().close();
  }
});

test('a workflow started from a card on a board goes back to that board on the mouse back button', async () => {
  const page = await launch();
  try {
    await page.locator(`[data-board-lanes] [data-task-id="${TODO_TASK_ID}"]`).click({ button: 'right' });
    await page.getByTestId('context-new-workflow').click();
    await expect(page.getByTestId('workflows-view')).toBeVisible();

    const origin = page.getByTestId('workflow-crumb-origin');
    await expect(origin).toHaveAttribute('data-crumb-kind', 'project');
    await expect(origin).toHaveAccessibleName(PROJECT_NAME);

    // Without the recorded origin the same tap would go up to the list instead.
    await backTap(page);
    await expect.poll(() => pageState(page)).toMatchObject({ pageOpen: false });
    await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
  } finally {
    await page.context().close();
  }
});
