/**
 * Several boards in one project (#1075), in the left panel: group, project and
 * board rows, folds and their counts, the name dialog, the menus, a drag of a
 * board, and the title bar's board name.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const STOREFRONT = 'project-storefront';
const BLOG = 'project-blog';
const SHOP_GROUP = 'group-shop';
const FEATURES = 'board-features';
const BUGFIX = 'board-bugfix';

/**
 * blog, ungrouped with one board, then the Shop group holding storefront with two:
 * Features (one agent working, one waiting) and Bugfix (one agent working, one paused task).
 */
const SEED = `
  window.__mockProjectBoards = {
    '${STOREFRONT}': [{ id: '${FEATURES}', name: 'Features' }, { id: '${BUGFIX}', name: 'Bugfix' }],
  };
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    // Wide enough for the paused count, which a list under 280px hides.
    state.config.sidebar = { width: 320 };
    state.projectGroups.push({ id: '${SHOP_GROUP}', name: 'Shop', position: 0, is_collapsed: false });
    [['${STOREFRONT}', 'storefront', '${SHOP_GROUP}'], ['${BLOG}', 'blog', null]].forEach(function (row, position) {
      state.projects.push({
        id: row[0], name: row[1], path: '/mock/' + row[1], github_url: null, default_agent: 'claude',
        group_id: row[2], position: position, last_opened: ts, created_at: ts,
      });
    });
    function addLanes(projectId, boardId, names) {
      names.forEach(function (name, position) {
        var stock = state.DEFAULT_SWIMLANES.find(function (lane) { return lane.name === name; }) || state.DEFAULT_SWIMLANES[1];
        state.swimlanes.push(Object.assign({}, stock, {
          id: boardId + '-' + position, projectId: projectId, board_id: boardId, name: name, position: position, created_at: ts,
        }));
      });
    }
    addLanes('${STOREFRONT}', '${FEATURES}', ['To Do', 'Planning', 'Done']);
    addLanes('${STOREFRONT}', '${BUGFIX}', ['To Do', 'Reproduce', 'Done']);
    function addTask(id, displayId, title, laneId, session) {
      state.tasks.push({
        id: id, display_id: displayId, projectId: '${STOREFRONT}', title: title, description: '',
        swimlane_id: laneId, position: 0, agent: null, session_id: session ? id + '-session' : null,
        worktree_path: null, branch_name: null, pr_number: null, pr_url: null, base_branch: null,
        archived_at: null, created_at: ts, updated_at: ts,
      });
      if (!session) return;
      state.sessions.push(Object.assign({
        id: id + '-session', taskId: id, projectId: '${STOREFRONT}', pid: 100, status: 'running',
        shell: 'bash', cwd: '/mock/storefront', startedAt: ts, exitCode: null,
      }, session.fields));
      if (session.activity) state.activityCache[id + '-session'] = session.activity;
    }
    addTask('task-cart', 1, 'Build the cart', '${FEATURES}-1', { activity: 'thinking' });
    addTask('task-search', 2, 'Add search', '${FEATURES}-1', { activity: 'idle' });
    addTask('task-totals', 3, 'Fix totals', '${BUGFIX}-1', { activity: 'thinking' });
    addTask('task-login', 4, 'Fix login', '${BUGFIX}-1', { fields: { status: 'suspended', suspendedBy: 'user', pid: null } });
    return { currentProjectId: '${STOREFRONT}' };
  });
`;

let browser: Browser;
let page: Page;

test.beforeEach(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(SEED);
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="Planning"]').waitFor({ state: 'visible', timeout: 15000 });
});

test.afterEach(async () => {
  await browser.close();
});

const boardRow = (boardId: string) => page.getByTestId(`board-row-${boardId}`);
const projectRow = (projectId: string) => page.getByTestId(`project-row-${projectId}`);
const boardNames = () => page.getByTestId(`project-boards-${STOREFRONT}`).locator('[data-testid^="board-name-"]').allTextContents();

test('lists group, project and board, and a click on a board shows it', async () => {
  await test.step('the ungrouped project comes before the group, and has no fold', async () => {
    const blog = await projectRow(BLOG).boundingBox();
    const group = await page.getByTestId(`project-group-${SHOP_GROUP}`).boundingBox();
    expect(blog!.y).toBeLessThan(group!.y);
    await expect(page.getByTestId(`project-fold-${BLOG}`)).toHaveCount(0);
  });

  await test.step('each level steps in', async () => {
    const projectName = await page.getByTestId(`project-name-${STOREFRONT}`).boundingBox();
    const boardName = await page.getByTestId(`board-name-${BUGFIX}`).boundingBox();
    expect(boardName!.x).toBeGreaterThan(projectName!.x + 4);
  });

  await test.step('each board counts its own agents, and the unfolded project counts none', async () => {
    await expect(boardRow(FEATURES).getByLabel('1 idle, 1 thinking')).toBeVisible();
    await expect(boardRow(BUGFIX).getByLabel('1 thinking')).toBeVisible();
    await expect(boardRow(BUGFIX).getByTestId('sidebar-paused-count')).toBeVisible();
    await expect(projectRow(STOREFRONT).getByTestId('sidebar-activity-counts')).toHaveCount(0);
  });

  await expect(boardRow(FEATURES)).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('titlebar-board-name')).toHaveText('Features');

  await boardRow(BUGFIX).click();
  await expect(page.locator('[data-swimlane-name="Reproduce"]')).toBeVisible();
  await expect(page.locator('[data-swimlane-name="Planning"]')).toHaveCount(0);
  await expect(boardRow(BUGFIX)).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('titlebar-board-name')).toHaveText('Bugfix');

  await test.step('opening another project and a board of this one lands on that board', async () => {
    await projectRow(BLOG).click();
    await expect(projectRow(BLOG)).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('titlebar-board-name')).toHaveCount(0);
    await boardRow(FEATURES).click();
    await expect(page.locator('[data-swimlane-name="Planning"]')).toBeVisible();
    await expect(page.getByTestId('titlebar-board-name')).toHaveText('Features');
  });
});

test('a folded project and a folded group add up what is under them', async () => {
  const fold = page.getByTestId(`project-fold-${STOREFRONT}`);
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.click();
  await expect(boardRow(BUGFIX)).toHaveCount(0);
  await expect(projectRow(STOREFRONT).getByLabel('1 idle, 2 thinking')).toBeVisible();
  await expect(projectRow(STOREFRONT).getByTestId('sidebar-paused-count')).toBeVisible();

  const group = page.getByTestId(`project-group-${SHOP_GROUP}`);
  await expect(group.getByTestId('sidebar-activity-counts')).toHaveCount(0);
  await group.getByText('Shop').click();
  await expect(projectRow(STOREFRONT)).toHaveCount(0);
  await expect(group.getByLabel('1 idle, 2 thinking')).toBeVisible();

  await test.step('the fold is remembered', async () => {
    const folded = await page.evaluate(async () => (
      window as unknown as { electronAPI: { config: { getGlobal: () => Promise<{ foldedProjects?: string[] }> } } }
    ).electronAPI.config.getGlobal());
    expect(folded.foldedProjects).toEqual([STOREFRONT]);
  });
});

test('a new board needs a free name, starts with To Do and Done, and opens', async () => {
  await page.getByTestId('sidebar-footer-more-button').click();
  await page.getByTestId('sidebar-add-board-button').click();
  const input = page.getByTestId('sidebar-name-input');
  await expect(input).toBeFocused();
  await expect(page.getByTestId('sidebar-name-confirm')).toBeDisabled();

  await input.fill('bugfix');
  await expect(page.getByTestId('sidebar-name-error')).toBeVisible();
  await expect(page.getByTestId('sidebar-name-confirm')).toBeDisabled();

  await input.fill('Spikes');
  await expect(page.getByTestId('sidebar-name-error')).toHaveCount(0);
  await input.press('Enter');
  await expect(page.getByTestId('sidebar-name-dialog')).toHaveCount(0);
  await expect.poll(boardNames).toEqual(['Features', 'Bugfix', 'Spikes']);
  await expect(page.getByTestId('titlebar-board-name')).toHaveText('Spikes');
  await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
  await expect(page.locator('[data-swimlane-name="Planning"]')).toHaveCount(0);
});

test('the first extra board of a project says what the current one will be called', async () => {
  await projectRow(BLOG).click({ button: 'right' });
  await page.getByTestId('project-context-menu').getByText('Add board').click();
  await expect(page.getByTestId('sidebar-name-note')).toContainText('Default');
  await page.getByTestId('sidebar-name-input').fill('Posts');
  await page.getByTestId('sidebar-name-confirm').click();
  await expect(page.getByTestId(`project-boards-${BLOG}`).locator('[data-testid^="board-name-"]')).toHaveText(['Default', 'Posts']);
});

test('the board menu renames, duplicates and deletes', async () => {
  const menu = page.getByTestId('board-context-menu');

  await test.step('rename', async () => {
    await boardRow(BUGFIX).click({ button: 'right' });
    await menu.getByText('Rename').click();
    const input = boardRow(BUGFIX).locator('input');
    await input.fill('Defects');
    await input.press('Enter');
    await expect(page.getByTestId(`board-name-${BUGFIX}`)).toHaveText('Defects');
  });

  await test.step('duplicate copies the columns and none of the tasks', async () => {
    await boardRow(BUGFIX).click({ button: 'right' });
    await menu.getByText('Duplicate board').click();
    await expect(page.getByTestId('sidebar-name-note')).toContainText('Defects');
    await page.getByTestId('sidebar-name-input').fill('Hotfix');
    await page.getByTestId('sidebar-name-confirm').click();
    await expect(page.getByTestId('titlebar-board-name')).toHaveText('Hotfix');
    await expect(page.locator('[data-swimlane-name="Reproduce"]')).toBeVisible();
    await expect(page.locator('[data-swimlane-name="Reproduce"]').getByText('Fix totals')).toHaveCount(0);
  });

  await test.step('a board with a running agent is not deleted, and the toast says why', async () => {
    await boardRow(FEATURES).click({ button: 'right' });
    await menu.getByText('Delete').click();
    await expect(page.getByText('Delete Features and its 2 tasks?')).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByTestId('toast').filter({ hasText: "Couldn't delete board" })).toBeVisible();
    await expect(boardRow(FEATURES)).toBeVisible();
  });

  await test.step('an empty board goes, and another one shows', async () => {
    await page.locator('[data-testid^="board-row-"]', { hasText: 'Hotfix' }).click({ button: 'right' });
    await menu.getByText('Delete').click();
    await expect(page.getByText('Delete Hotfix?')).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.poll(boardNames).toEqual(['Features', 'Defects']);
    await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
  });
});

test('boards reorder by dragging, and the project stays where it is', async () => {
  const from = (await boardRow(BUGFIX).boundingBox())!;
  const to = (await boardRow(FEATURES).boundingBox())!;
  const x = from.x + from.width / 2;
  await page.mouse.move(x, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, from.y + from.height / 2 - 10, { steps: 3 });
  await page.mouse.move(x, to.y + to.height * 0.25, { steps: 10 });
  await page.mouse.up();
  await expect.poll(boardNames).toEqual(['Bugfix', 'Features']);
  // A drag is not a click: the open board is still the one that was open.
  await expect(page.getByTestId('titlebar-board-name')).toHaveText('Features');
  await expect(page.locator(`[data-sidebar-group-list="${SHOP_GROUP}"]`).getByTestId(`project-row-${STOREFRONT}`)).toBeVisible();
});
