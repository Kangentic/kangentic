/**
 * The Workflows page (#1351, canvas v46; #1358): an app rail page that lists
 * every project's workflows in Running, Paused, Draft and Finished sections,
 * and opens one full width.
 *
 * What a user loses if these go: the page as the one place every workflow is
 * found (another project's, a finished one), the fold that is remembered, a
 * search that sees into a folded section, the rail and Mod+Shift+L restoring
 * where the page was, New workflow asking which project's agent plans it, and
 * the name menu's Rename and Delete, which returns to the list.
 *
 * Assertions read state (test ids, data attributes, the mock's store), never
 * pixels (.claude/rules/cross-platform-parity.md).
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';
import { openWorkflowsPage, openWorkflowOnPage, workflowRow, closeWorkflowsPage } from './helpers/workflows-page';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const HOME_PROJECT_ID = 'wf-page-home';
const OTHER_PROJECT_ID = 'wf-page-mobile';

const HOURS = 60 * 60 * 1000;

interface SeedExtras {
  /** Workflow seeds added after the standard three. */
  extraWorkflows?: unknown[];
  /** Further projects on the machine, as [id, name]. */
  extraProjects?: Array<[string, string]>;
}

function seedScript(extras: SeedExtras = {}): string {
  const now = Date.now();
  const extraProjectLines = (extras.extraProjects ?? []).map(([id, name], index) =>
    `state.projects.push({ id: ${JSON.stringify(id)}, name: ${JSON.stringify(name)}, path: '/mock/extra-${index}', github_url: null, default_agent: 'claude', group_id: null, position: ${2 + index}, last_opened: dayAgoIso, created_at: dayAgoIso });`,
  ).join('\n      ');
  const hoursBefore = (hoursAgo: number) => new Date(now - hoursAgo * HOURS).toISOString();
  const workflows: unknown[] = [
    // Newest active: a draft on the other project, with a task planned on this one.
    {
      projectId: OTHER_PROJECT_ID,
      workflow: {
        id: 'wf-tokens', title: 'Theme tokens', state: 'draft', color_slot: 2, created_at: hoursBefore(1),
        draft: {
          tasks: [{
            key: 'task-1', title: 'Token table', description: '', project_id: HOME_PROJECT_ID, existing_task_id: null,
            route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [],
            labels: [], priority: 0, canvas_x: null, canvas_y: null,
          }],
          links: [],
        },
      },
    },
    { projectId: HOME_PROJECT_ID, workflow: { id: 'wf-api', title: 'Harden the API', state: 'running', color_slot: 3, created_at: hoursBefore(5), started_at: hoursBefore(4) } },
    { projectId: HOME_PROJECT_ID, workflow: { id: 'wf-invoices', title: 'Ship invoices', state: 'done', color_slot: 4, created_at: hoursBefore(30), started_at: hoursBefore(29), finished_at: hoursBefore(27) } },
  ];
  workflows.push(...(extras.extraWorkflows ?? []));
  return `
    window.__mockWorkflows = ${JSON.stringify(workflows)};
    window.__mockPreConfigure(function (state) {
      var nowIso = new Date().toISOString();
      var dayAgoIso = new Date(Date.now() - 86400000).toISOString();
      state.config.workflows = { agent: 'claude', model: 'haiku', effort: null };
      state.projects.push({ id: '${HOME_PROJECT_ID}', name: 'kangentic', path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: dayAgoIso, created_at: dayAgoIso });
      state.projects.push({ id: '${OTHER_PROJECT_ID}', name: 'kangentic-mobile', path: '/mock/kangentic-mobile', github_url: null, default_agent: 'claude', group_id: null, position: 1, last_opened: nowIso, created_at: dayAgoIso });
      ${extraProjectLines}
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + index, position: index, created_at: nowIso }));
      });
      return { currentProjectId: '${HOME_PROJECT_ID}' };
    });
  `;
}

async function launch(extras: SeedExtras = {}, width = 1600): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width, height: 950 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript(extras));
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

/** The page detached into its own window, booted on what the main window detached from. */
async function openDetached(browser: Browser, params: { homeProjectId?: string; workflowId?: string }): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(`${seedScript()}
    window.electronAPI.popOut.descriptor = { kind: 'workflows', params: ${JSON.stringify(params)} };`);
  await gotoVite(page, VITE_URL);
  return page;
}

const rowNames = (page: Page, section: string) =>
  page.locator(`[data-testid="${section}"] [data-testid="workflows-row-name"]`);

test('the list shows every project\'s workflows and keeps the page\'s place', async () => {
  const { browser, page } = await launch();
  try {
    await test.step('the rail mark is green while a workflow runs', async () => {
      await expect(page.locator('[data-testid="app-rail-workflows-mark"]')).toHaveAttribute('data-tone', 'working');
    });

    await test.step('one section per state, Running then Draft then Finished, and none for a state no workflow is in', async () => {
      await openWorkflowsPage(page);
      const sectionIds = await page.locator('[data-testid="workflows-sections"] > section').evaluateAll(
        (sections) => sections.map((section) => section.getAttribute('data-testid')),
      );
      expect(sectionIds).toEqual(['workflows-running', 'workflows-draft', 'workflows-finished']);
      await expect(rowNames(page, 'workflows-running')).toHaveText(['Harden the API']);
      await expect(rowNames(page, 'workflows-draft')).toHaveText(['Theme tokens']);
      await expect(rowNames(page, 'workflows-finished')).toHaveText(['Ship invoices']);
      await expect(page.locator('[data-testid="workflows-running-count"]')).toHaveText('1');
      // Every row ends in a chevron, and one header row names the columns once.
      await expect(page.locator('[data-testid="workflows-row-chevron"]')).toHaveCount(3);
      await expect(page.locator('[data-testid="workflows-column-headers"]')).toContainText('Duration');
      // Home first, then the board a planned task goes on.
      await expect(workflowRow(page, 'Theme tokens').locator('[data-testid="workflows-row-project"]')).toHaveText(['kangentic-mobile', 'kangentic']);
      await expect(workflowRow(page, 'Theme tokens').locator('[data-testid="workflow-state-chip"]')).toHaveAttribute('data-state', 'draft');
      await expect(workflowRow(page, 'Ship invoices').locator('[data-testid="workflow-state-chip"]')).toHaveAttribute('data-state', 'done');
      // A draft has run for no time; a started one shows how long.
      await expect(workflowRow(page, 'Theme tokens').locator('[data-testid="workflows-row-duration"]')).toHaveCount(0);
      await expect(workflowRow(page, 'Ship invoices').locator('[data-testid="workflows-row-duration"]')).toHaveCount(1);
    });

    await test.step('a fold is remembered, and a search sees into it without changing it', async () => {
      await page.locator('[data-testid="workflows-finished-toggle"]').click();
      await expect(page.locator('[data-testid="workflows-finished"]')).toHaveAttribute('data-folded', 'true');
      await expect(rowNames(page, 'workflows-finished')).toHaveCount(0);
      await page.locator('[data-testid="workflows-search"]').fill('invoices');
      await expect(rowNames(page, 'workflows-finished')).toHaveText(['Ship invoices']);
      await expect(page.locator('[data-testid="workflows-running"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-finished"]')).toHaveAttribute('data-folded', 'true');
      await page.locator('[data-testid="workflows-search"]').fill('');
      await expect(rowNames(page, 'workflows-finished')).toHaveCount(0);
      // Kept app-wide in config, so it holds across a close and reopen.
      await expect.poll(() => page.evaluate(() => (window as unknown as {
        __zustandStores: { config: { getState: () => { config: { workflowsFinishedFolded?: boolean } } } };
      }).__zustandStores.config.getState().config.workflowsFinishedFolded)).toBe(true);
      await closeWorkflowsPage(page);
      await openWorkflowsPage(page);
      await expect(page.locator('[data-testid="workflows-finished"]')).toHaveAttribute('data-folded', 'true');
      await page.locator('[data-testid="workflows-finished-toggle"]').click();
      await expect(rowNames(page, 'workflows-finished')).toHaveText(['Ship invoices']);
    });

    await test.step('the project picker narrows the list to a project\'s workflows', async () => {
      await page.locator('[data-testid="workflows-projects"]').click();
      // From all projects, unticking the home leaves only the phone's board.
      await page.locator(`[data-testid="workflows-projects-row"][data-project-id="${HOME_PROJECT_ID}"]`).click();
      await page.keyboard.press('Escape');
      // Theme tokens is the one on the phone's board; the selection always holds at least one project.
      await expect(rowNames(page, 'workflows-draft')).toHaveText(['Theme tokens']);
      await expect(page.locator('[data-testid="workflows-running"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-finished"]')).toHaveCount(0);
      await page.locator('[data-testid="workflows-projects"]').click();
      await page.locator('[data-testid="workflows-projects-all"]').click();
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="workflows-row"]')).toHaveCount(3);
    });

    await test.step('a row opens its workflow, and Back returns to the list', async () => {
      await workflowRow(page, 'Harden the API').locator('[data-testid="workflows-row-name"]').click();
      await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible();
      await expect(page.locator('[data-testid="workflow-name-text"]')).toHaveText('Harden the API');
      await page.locator('[data-testid="workflows-back"]').click();
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
    });

    await test.step('from the board the rail restores the open workflow; on the page it goes to the list', async () => {
      await workflowRow(page, 'Harden the API').locator('[data-testid="workflows-row-name"]').click();
      await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible();
      await closeWorkflowsPage(page);
      await page.locator('[data-testid="app-rail-workflows"]').click();
      await expect(page.locator('[data-testid="workflow-name-text"]')).toHaveText('Harden the API');
      await page.locator('[data-testid="app-rail-workflows"]').click();
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
    });

    await test.step('Mod+Shift+L does what the rail item does', async () => {
      await closeWorkflowsPage(page);
      await page.locator('body').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('ControlOrMeta+Shift+L');
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
      await page.keyboard.press('ControlOrMeta+Shift+L');
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
    });
  } finally {
    await browser.close();
  }
});

test('a project chip leaves the page for that project\'s board, and the rest of the row opens the workflow', async () => {
  const { browser, page } = await launch();
  try {
    await openWorkflowsPage(page);
    // The other project: the press switches to it, as the rail's project list does.
    await workflowRow(page, 'Theme tokens').locator(`[data-testid="workflows-row-project"][data-project-id="${OTHER_PROJECT_ID}"]`).click();
    await expect(page.locator('[data-testid="workflows-page"]')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as {
      __zustandStores: { project: { getState: () => { currentProject: { id: string } | null } } };
    }).__zustandStores.project.getState().currentProject?.id)).toBe(OTHER_PROJECT_ID);

    // A press on the row outside its chips opens the workflow, not a board.
    await openWorkflowsPage(page);
    const row = workflowRow(page, 'Harden the API');
    const activityBox = await row.locator('[data-testid="workflows-row-activity-cell"]').boundingBox();
    if (!activityBox || activityBox.width === 0) throw new Error('the Activity cell is not laid out');
    await page.mouse.click(activityBox.x + activityBox.width / 2, activityBox.y + activityBox.height / 2);
    await expect(page.locator('[data-testid="workflow-name-text"]')).toHaveText('Harden the API');
  } finally {
    await browser.close();
  }
});

test('the columns follow the list\'s width in one order: Created only when wide, no Projects when narrow', async () => {
  // The list is a container: full from 1140px of list, wide from 1550px. The rail and the
  // page's padding take the rest of the window, so 1300 and 1440 are full, 2000 wide and 1100 narrow.
  const { browser, page } = await launch();
  try {
    await openWorkflowsPage(page);
    const columnGap = () => page.locator('[data-testid="workflows-column-headers"]').evaluate((element) => parseFloat(getComputedStyle(element).columnGap));
    const row = workflowRow(page, 'Harden the API');
    const projectsShown = () => row.locator('[data-testid="workflows-row-projects"]').isVisible();
    const createdShown = () => row.locator('[data-testid="workflows-row-created"]').isVisible();
    /** The left edge of each named cell of the row, read in one pass, in the order given. */
    const leftEdges = (testIds: string[]) => row.evaluate((element, ids) => ids.map((id) => {
      const cell = element.querySelector(`[data-testid="${id}"]`);
      return cell ? cell.getBoundingClientRect().left : Number.NaN;
    }), testIds);
    const isAscending = (values: number[]) => values.every((value, index) => index === 0 || value > values[index - 1]);
    /**
     * How far the pill passes its grid cell's right edge with a three-digit count
     * ("120/150", the widest a real workflow reaches) written into it: the
     * Progress column has to hold the pill's fixed track plus that count.
     */
    const progressOverflow = () => row.locator('[data-testid="workflow-progress-pill"]').evaluate((pill) => {
      const count = pill.querySelector('[data-testid="workflow-progress-count"]');
      const cell = pill.parentElement;
      if (!count || !cell) return Number.NaN;
      const original = count.textContent;
      count.textContent = '120/150';
      const overflow = pill.getBoundingClientRect().right - cell.getBoundingClientRect().right;
      count.textContent = original;
      return overflow;
    });

    await test.step('at 1300 the full layout: 16px gaps, Name, State, Projects, Progress, Activity, Duration', async () => {
      await page.setViewportSize({ width: 1300, height: 950 });
      await expect.poll(columnGap).toBe(16);
      expect(await projectsShown()).toBe(true);
      expect(await createdShown()).toBe(false);
      expect(isAscending(await leftEdges([
        'workflows-row-name', 'workflow-state-chip', 'workflows-row-projects', 'workflow-progress-pill', 'workflows-row-activity-cell', 'workflows-row-duration',
      ]))).toBe(true);
      expect(await progressOverflow()).toBeLessThanOrEqual(0.5);
    });

    await test.step('at 1440, the width the list was signed off at, still the full layout', async () => {
      await page.setViewportSize({ width: 1440, height: 950 });
      await expect.poll(columnGap).toBe(16);
      expect(await projectsShown()).toBe(true);
      expect(await createdShown()).toBe(false);
    });

    await test.step('at 2000 the gaps grow to 24px, Created shows, and the progress pills fill one shared width', async () => {
      await page.setViewportSize({ width: 2000, height: 950 });
      await expect.poll(columnGap).toBe(24);
      await expect.poll(createdShown).toBe(true);
      expect(isAscending(await leftEdges(['workflows-row-activity-cell', 'workflows-row-created', 'workflows-row-duration']))).toBe(true);
      const widths = await page.locator('[data-testid="workflows-row"] [data-testid="workflow-progress-pill"]').evaluateAll(
        (pills) => pills.map((pill) => pill.getBoundingClientRect().width),
      );
      expect(widths.length).toBe(3);
      for (const width of widths) expect(Math.abs(width - widths[0])).toBeLessThan(2);
    });

    await test.step('narrow, as the detached window can be, Projects and Duration go and the order holds', async () => {
      await page.setViewportSize({ width: 1100, height: 950 });
      await expect.poll(projectsShown).toBe(false);
      await expect(workflowRow(page, 'Ship invoices').locator('[data-testid="workflows-row-duration"]')).toBeHidden();
      expect(isAscending(await leftEdges([
        'workflows-row-name', 'workflow-state-chip', 'workflow-progress-pill', 'workflows-row-activity-cell',
      ]))).toBe(true);
      expect(await progressOverflow()).toBeLessThanOrEqual(0.5);
    });

    await test.step('a workflow with no agent running, and a finished one, show a faint dash for Activity', async () => {
      await expect(row.locator('[data-testid="workflows-row-activity"]')).toHaveText('-');
      await expect(workflowRow(page, 'Ship invoices').locator('[data-testid="workflows-row-activity"]')).toHaveText('-');
    });
  } finally {
    await browser.close();
  }
});

test('New workflow asks for a project, then opens the new workflow there', async () => {
  const { browser, page } = await launch();
  try {
    await openWorkflowsPage(page);
    await page.locator('[data-testid="workflows-new"]').click();
    const menu = page.locator('[data-testid="workflows-new-menu"]');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('Pick a project');
    await expect(page.locator('[data-testid="workflows-new-menu-info"]')).toHaveAccessibleDescription(/The workflow agent starts in this project\./);
    // Most recently used first.
    await expect(page.locator('[data-testid="workflows-new-menu-project"]')).toHaveText(['kangentic-mobile', 'kangentic']);
    await page.locator(`[data-testid="workflows-new-menu-project"][data-project-id="${OTHER_PROJECT_ID}"]`).click();
    await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible();
    await expect(page.locator('[data-testid="workflow-start"]')).toBeVisible();
    // Made on the picked project, and listed with the others.
    await page.locator('[data-testid="workflows-back"]').click();
    await expect(page.locator('[data-testid="workflows-draft-count"]')).toHaveText('2');
    const homes = await page.evaluate(async () => (await (window as unknown as {
      electronAPI: { workflows: { listAll: () => Promise<Array<{ homeProjectId: string }>> } };
    }).electronAPI.workflows.listAll()).map((entry) => entry.homeProjectId));
    expect(homes.filter((home) => home === OTHER_PROJECT_ID)).toHaveLength(2);
  } finally {
    await browser.close();
  }
});

test('the name menu renames the workflow, and Delete goes back to the list', async () => {
  const { browser, page } = await launch();
  try {
    await openWorkflowOnPage(page, 'Theme tokens');
    await page.locator('[data-testid="workflow-name"]').click();
    await page.locator('[data-testid="workflow-rename"]').click();
    await page.locator('[data-testid="workflow-rename-input"]').fill('Design tokens');
    await page.locator('[data-testid="workflow-rename-confirm"]').click();
    await expect(page.locator('[data-testid="workflow-name-text"]')).toHaveText('Design tokens');

    await page.locator('[data-testid="workflow-name"]').click();
    await page.locator('[data-testid="workflow-delete"]').click();
    await page.locator('[data-testid="workflow-delete-confirm-confirm"]').click();
    await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
    await expect(rowNames(page, 'workflows-running')).toHaveText(['Harden the API']);
    // The draft was the section's only row, so the section goes with it.
    await expect(page.locator('[data-testid="workflows-draft"]')).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('Open in new window lands on the workflow it detached from, and on the list from the list', async () => {
  // A pop-out is a renderer of its own: the workflow comes only from the params
  // the main window's header sent, so a window that ignores them shows the list.
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  try {
    await test.step('detached from an open workflow, the window opens on it', async () => {
      const page = await openDetached(browser, { homeProjectId: HOME_PROJECT_ID, workflowId: 'wf-api' });
      await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible({ timeout: 10000 });
      await expect(page.locator('[data-testid="workflow-name"]')).toContainText('Harden the API');
      // Already its own window: no Open in new window in its header.
      await expect(page.locator('[data-testid="pop-out-button-workflows"]')).toHaveCount(0);
      // #1401: no board beside it, so the breadcrumb starts at Workflows.
      await expect(page.locator('[data-testid="workflow-crumb-origin"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-back"]')).toBeVisible();
      // A mouse back tap goes up to the list, the one place this window can go back to.
      await page.evaluate(async () => {
        const fire = (type: 'pointerdown' | 'pointerup', buttons: number): void => {
          document.body.dispatchEvent(new PointerEvent(type, { button: 3, buttons, pointerType: 'mouse', bubbles: true, cancelable: true }));
        };
        fire('pointerdown', 8);
        await new Promise((resolve) => setTimeout(resolve, 30));
        fire('pointerup', 0);
      });
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
      // The Workflows crumb reaches the list too.
      await workflowRow(page, 'Harden the API').locator('[data-testid="workflows-row-name"]').click();
      await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible();
      await page.locator('[data-testid="workflows-back"]').click();
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
    });
    await test.step('detached from the list, the window opens on the list', async () => {
      const page = await openDetached(browser, {});
      await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible({ timeout: 10000 });
      await expect(page.locator('[data-testid="workflows-view"]')).toHaveCount(0);
      // No board beside it, so a project chip is a plain tag there.
      const chip = page.locator('[data-testid="workflows-row-project"]').first();
      await expect(chip).toBeVisible();
      expect(await chip.evaluate((element) => element.tagName)).toBe('SPAN');
    });
  } finally {
    await browser.close();
  }
});

// A workflow the engine stopped (stored paused) fills the Paused section, so each
// section but Finished (which the first test folds) can be folded here.
const STORED_PAUSED = {
  projectId: HOME_PROJECT_ID,
  workflow: {
    id: 'wf-paused', title: 'Paused rollout', state: 'paused', color_slot: 5,
    created_at: new Date(Date.now() - 8 * HOURS).toISOString(),
    started_at: new Date(Date.now() - 7 * HOURS).toISOString(),
    paused_at: new Date(Date.now() - 6 * HOURS).toISOString(),
  },
};

test('each section\'s fold is remembered: Running, Paused and Draft hide their rows and write their own key', async () => {
  const { browser, page } = await launch({ extraWorkflows: [STORED_PAUSED] });
  const configValue = (key: string) => page.evaluate((configKey) => (window as unknown as {
    __zustandStores: { config: { getState: () => { config: Record<string, unknown> } } };
  }).__zustandStores.config.getState().config[configKey], key);
  try {
    await openWorkflowsPage(page);
    const sections = [
      { testId: 'workflows-running', key: 'workflowsRunningFolded', row: 'Harden the API' },
      { testId: 'workflows-paused', key: 'workflowsPausedFolded', row: 'Paused rollout' },
      { testId: 'workflows-draft', key: 'workflowsDraftFolded', row: 'Theme tokens' },
    ];
    for (const { testId, key, row } of sections) {
      await test.step(`${testId} folds, is remembered across a close, and unfolds`, async () => {
        const section = page.locator(`[data-testid="${testId}"]`);
        await expect(rowNames(page, testId)).toHaveText([row]);
        await page.locator(`[data-testid="${testId}-toggle"]`).click();
        await expect(section).toHaveAttribute('data-folded', 'true');
        await expect(rowNames(page, testId)).toHaveCount(0);
        await expect.poll(() => configValue(key)).toBe(true);
        // The other sections keep their own fold.
        for (const other of sections.filter((candidate) => candidate.testId !== testId)) {
          await expect(page.locator(`[data-testid="${other.testId}"]`)).toHaveAttribute('data-folded', 'false');
        }

        await closeWorkflowsPage(page);
        await openWorkflowsPage(page);
        await expect(section).toHaveAttribute('data-folded', 'true');

        await page.locator(`[data-testid="${testId}-toggle"]`).click();
        await expect(rowNames(page, testId)).toHaveText([row]);
        await expect.poll(() => configValue(key)).toBe(false);
      });
    }
  } finally {
    await browser.close();
  }
});

// #1376, #1401. What a user loses if these go: a breadcrumb whose first crumb sits
// where the list's title does, so opening a workflow moves nothing, and a title bar that never offers one
// project's Command Terminal on a page about every project's workflows.
type ZustandStoreMap = Record<string, { getState: () => Record<string, unknown> }>;

/** The panel and page flags, read from the live stores. */
function readPanelAndPage(page: Page) {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores: ZustandStoreMap }).__zustandStores;
    return { panelOpen: stores.session.getState().commandBarVisible, pageOpen: stores.workflowsPage.getState().pageOpen };
  });
}

test('the first crumb sits on the list title, and the page has no Command Terminal', async () => {
  const { browser, page } = await launch();
  const session = () => readPanelAndPage(page);
  // The 1px rule between the Command Terminal toggle and the window buttons.
  const windowControlsRules = () => page.evaluate(() => {
    const cluster = document.querySelector('[data-testid="window-controls"]');
    if (!cluster) return null;
    return Array.from(cluster.children).filter((child) => getComputedStyle(child).width === '1px').length;
  });
  try {
    await test.step('the first crumb\'s icon and word sit at the list title\'s, with no rule before the name', async () => {
      await openWorkflowsPage(page);
      const listTitle = await page.evaluate(() => {
        const title = document.querySelector('[data-testid="surface-header-workflows"] h1') as HTMLElement;
        return { iconX: (title.previousElementSibling as Element).getBoundingClientRect().x, wordX: title.getBoundingClientRect().x };
      });
      await openWorkflowOnPage(page, 'Harden the API');
      // Opened from the list, so no origin: the first crumb is a project.
      await expect(page.getByTestId('workflow-crumb-origin')).toHaveAttribute('data-crumb-kind', 'project');
      const crumb = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="workflow-crumb-origin"]') as HTMLElement;
        const icon = button.querySelector('svg') as SVGElement;
        const word = button.querySelector('[data-crumb-origin-word]') as HTMLElement;
        const iconBox = icon.getBoundingClientRect();
        // The icon is 16px in the 18px slot, so its slot starts 1px before it.
        return { slotX: iconBox.x - (18 - iconBox.width) / 2, wordX: word.getBoundingClientRect().x, weight: getComputedStyle(button).fontWeight };
      });
      expect(Math.abs(crumb.slotX - listTitle.iconX), 'the icon\'s slot is the list icon\'s').toBeLessThanOrEqual(1);
      expect(Math.abs(crumb.wordX - listTitle.wordX), 'the word does not move').toBeLessThanOrEqual(1);
      expect(crumb.weight, 'medium, under the name\'s weight').toBe('500');
      const between = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="workflow-crumb-origin"]') as Element;
        const name = document.querySelector('[data-testid="workflow-name"]') as Element;
        return Array.from(document.querySelectorAll('[data-testid="workflow-header-divider"]')).filter((rule) =>
          (button.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
          && (name.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_PRECEDING) !== 0).length;
      });
      expect(between, 'no rule between the crumbs and the name').toBe(0);
      // The one rule left, between the name and the lifecycle button, is spaced 6px each side.
      const afterName = await page.evaluate(() => {
        const name = document.querySelector('[data-testid="workflow-name"]') as Element;
        return Array.from(document.querySelectorAll('[data-testid="workflow-header-divider"]'))
          .filter((rule) => (name.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
          .map((rule) => ({ left: getComputedStyle(rule).marginLeft, right: getComputedStyle(rule).marginRight }));
      });
      // The first rule after the name is the one before the lifecycle button; a later one is a different group's.
      expect(afterName[0], 'the rule after the name is spaced 6px each side').toEqual({ left: '6px', right: '6px' });
    });

    await test.step('the title bar shows no project name and no rule on the page, the rail keeps Terminal, and the board shows the name', async () => {
      await expect(page.locator('[data-testid="app-rail-command-terminal"]')).toBeVisible();
      await expect(page.locator('[data-testid="titlebar-project-name"]')).toHaveCount(0);
      // The mock reports win32, so the cluster exists; null here would mean the check ran on nothing.
      expect(await windowControlsRules(), 'the window controls exist, with no rule in them').toBe(0);
      await closeWorkflowsPage(page);
      await expect(page.locator('[data-testid="board-command-terminal"]')).toBeVisible();
      await expect(page.locator('[data-testid="titlebar-project-name"]')).toBeVisible();
      expect(await windowControlsRules(), 'the board puts no rule there either').toBe(0);
    });

    await test.step('Ctrl+Shift+P does nothing on the page', async () => {
      // Positive control: on the board the key reaches the app and opens the panel.
      await page.keyboard.press('Control+Shift+P');
      await expect.poll(session).toEqual({ panelOpen: true, pageOpen: false });
      await page.keyboard.press('Control+Shift+P');
      await expect.poll(session).toEqual({ panelOpen: false, pageOpen: false });
      await openWorkflowsPage(page);
      await page.keyboard.press('Control+Shift+P');
      // An open waits only on the mock's resolved restore, a microtask, so it
      // would have landed before this read, which is a task of its own.
      expect(await session()).toEqual({ panelOpen: false, pageOpen: true });
    });

    await test.step('an open from anywhere else lands on the board with the panel', async () => {
      await page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: ZustandStoreMap }).__zustandStores;
        (stores.session.getState().setPendingOpenCommandTerminal as (value: boolean) => void)(true);
      });
      await expect.poll(session).toEqual({ panelOpen: true, pageOpen: false });
    });
  } finally {
    await browser.close();
  }
});

test('a row on three projects shows two chips and +N for the rest when its column is too narrow', async () => {
  const longName = 'a-deliberately-long-third-project-name-for-the-chip-cell';
  const spread = {
    projectId: HOME_PROJECT_ID,
    workflow: {
      id: 'wf-spread', title: 'Spread across boards', state: 'draft', color_slot: 6,
      created_at: new Date().toISOString(),
      draft: {
        tasks: [OTHER_PROJECT_ID, 'wf-page-third'].map((projectId, index) => ({
          key: `task-${index}`, title: `Task ${index}`, description: '', project_id: projectId, existing_task_id: null,
          route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [],
          labels: [], priority: 0, canvas_x: null, canvas_y: null,
        })),
        links: [],
      },
    },
  };
  // 1300 is the narrowest width that still shows the Projects column.
  const { browser, page } = await launch({ extraWorkflows: [spread], extraProjects: [['wf-page-third', longName]] }, 1300);
  try {
    await openWorkflowsPage(page);
    const row = workflowRow(page, 'Spread across boards');
    const more = row.locator('[data-testid="workflows-row-projects-more"]');
    await expect(more).toHaveText('+1');
    await expect(row.locator('[data-testid="workflows-row-project"]')).toHaveText(['kangentic', 'kangentic-mobile']);
    // The row with only two projects never collapses.
    await expect(workflowRow(page, 'Theme tokens').locator('[data-testid="workflows-row-projects-more"]')).toHaveCount(0);
  } finally {
    await browser.close();
  }
});
