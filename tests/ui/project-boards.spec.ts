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
  await test.step('anywhere on the row folds it, without opening the project', async () => {
    await projectRow(BLOG).click();
    await expect(projectRow(BLOG)).toHaveAttribute('data-active', 'true');
    await expect(projectRow(STOREFRONT)).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId(`project-name-${STOREFRONT}`).click();
    await expect(boardRow(BUGFIX)).toHaveCount(0);
    await page.getByTestId(`project-fold-${STOREFRONT}`).click();
    await expect(boardRow(BUGFIX)).toBeVisible();
    await projectRow(STOREFRONT).press('Enter');
    await expect(projectRow(STOREFRONT)).toHaveAttribute('aria-expanded', 'false');
    await expect(projectRow(BLOG)).toHaveAttribute('data-active', 'true');
  });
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
    // Hotfix was open, and only Features has a Planning column of the two that are left.
    await expect(page.getByTestId('titlebar-board-name')).toHaveText('Features');
    await expect(page.locator('[data-swimlane-name="Planning"]')).toBeVisible();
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

  await test.step('Move down and Move up in a board\'s menu reorder them too', async () => {
    const menu = page.getByTestId('board-context-menu');
    await boardRow(BUGFIX).click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    await menu.getByRole('menuitem', { name: 'Move down' }).click();
    await expect.poll(boardNames).toEqual(['Features', 'Bugfix']);
    await boardRow(BUGFIX).click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Move up' }).click();
    await expect.poll(boardNames).toEqual(['Bugfix', 'Features']);
  });
});

const card = (taskId: string) => page.locator(`[data-task-id="${taskId}"]`).first();
const flyout = () => page.getByTestId('move-to-board-flyout');
const openBoardName = () => page.getByTestId('titlebar-board-name');

/** Open a task's window as a notification or search result does. */
const openTask = (taskId: string) => page.evaluate((id) => {
  const stores = (window as unknown as { __zustandStores: { session: { getState: () => { setDetailTaskId: (taskId: string) => void } } } }).__zustandStores;
  stores.session.getState().setDetailTaskId(id);
}, taskId);

/** Where the bridge has a task now. */
const columnOf = (taskId: string) => page.evaluate(async (id) => {
  const bridge = window as unknown as { electronAPI: { tasks: { list: () => Promise<Array<{ id: string; swimlane_id: string }>> } } };
  return (await bridge.electronAPI.tasks.list()).find((task) => task.id === id)?.swimlane_id ?? null;
}, taskId);

test('a card moves to another board from its menu', async () => {
  await card('task-cart').click({ button: 'right' });
  const ownColumns = page.getByTestId('context-move-to');
  // Its own column is left out, and Archive covers its own Done.
  await expect(ownColumns).toHaveText(['To Do']);
  await expect(page.getByTestId('move-to-board')).toHaveText(['Bugfix']);

  await page.getByTestId('move-to-board').hover();
  const columns = flyout().getByTestId('context-move-to');
  await expect(columns).toHaveText(['To Do', 'Reproduce', 'Done']);

  await test.step('the flyout is outside the menu that scrolls, and inside the window', async () => {
    expect(await flyout().evaluate((element) => element.parentElement === document.body)).toBe(true);
    const box = await flyout().boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(1600);
  });

  await columns.filter({ hasText: 'Reproduce' }).click();
  await expect(flyout()).toHaveCount(0);
  await expect(card('task-cart')).toHaveCount(0);
  await expect(page.getByText('"Build the cart" is now in Reproduce on Bugfix.')).toBeVisible();
  expect(await columnOf('task-cart')).toBe(`${BUGFIX}-1`);
  await expect(openBoardName()).toHaveText('Features');

  await test.step('the task window\'s Move to reaches another board\'s column too', async () => {
    await openTask('task-search');
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByRole('button', { name: 'Move to', exact: true }).hover();
    await page.getByTestId('move-to-board').hover();
    const rows = flyout().getByTestId('kebab-move-to');
    await expect(rows).toHaveText(['To Do', 'Reproduce', 'Done']);
    // Pressed and held, then released. A menu that took the press as outside it
    // still lets a fast click land while it fades out.
    await rows.filter({ hasText: 'Reproduce' }).hover();
    await page.mouse.down();
    await expect(page.getByRole('button', { name: 'Actions', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await page.mouse.up();
    await expect.poll(() => columnOf('task-search')).toBe(`${BUGFIX}-1`);
  });
});

test('the keyboard opens a board\'s columns, and a project with one board lists none', async () => {
  await card('task-cart').click({ button: 'right' });
  await page.getByTestId('move-to-board').focus();
  await page.keyboard.press('ArrowRight');
  await expect(flyout().getByTestId('context-move-to').filter({ hasText: 'To Do' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(flyout().getByTestId('context-move-to').filter({ hasText: 'Reproduce' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(flyout()).toHaveCount(0);
  await expect(page.getByTestId('move-to-board')).toBeFocused();
  await page.keyboard.press('Escape');

  await projectRow(BLOG).click();
  await expect(openBoardName()).toHaveCount(0);
  await page.getByTestId('view-toggle-backlog').click();
  await page.evaluate(async () => {
    const bridge = window as unknown as { electronAPI: { backlog: { create: (input: { title: string }) => Promise<unknown> } }; __mockFireBacklogChangedByAgent: (projectId: string) => void };
    await bridge.electronAPI.backlog.create({ title: 'Write a post' });
    bridge.__mockFireBacklogChangedByAgent('project-blog');
  });
  await page.getByTestId('backlog-task-row').filter({ hasText: 'Write a post' }).click({ button: 'right' });
  await expect(page.getByTestId('backlog-row-menu')).toBeVisible();
  await expect(page.getByTestId('move-to-board')).toHaveCount(0);
});

test('a backlog item is promoted to a column of any board', async () => {
  await page.getByTestId('view-toggle-backlog').click();
  await page.evaluate(async () => {
    const bridge = window as unknown as { electronAPI: { backlog: { create: (input: { title: string }) => Promise<unknown> } }; __mockFireBacklogChangedByAgent: (projectId: string) => void };
    await bridge.electronAPI.backlog.create({ title: 'Refund twice' });
    bridge.__mockFireBacklogChangedByAgent('project-storefront');
  });
  const row = page.getByTestId('backlog-task-row').filter({ hasText: 'Refund twice' });
  await row.click({ button: 'right' });
  // The open board's columns, without Done.
  await expect(page.getByTestId('context-move-to-board')).toHaveText(['To Do', 'Planning']);
  await page.getByTestId('move-to-board').hover();
  const columns = flyout().getByTestId('context-move-to-board');
  await expect(columns).toHaveText(['To Do', 'Reproduce']);
  await columns.filter({ hasText: 'Reproduce' }).click();
  await expect(row).toHaveCount(0);
  // It went to a board that is not in view, so the toast says which.
  await expect(page.getByTestId('toast').filter({ hasText: '"Refund twice" is now in Reproduce on Bugfix.' })).toBeVisible();

  await boardRow(BUGFIX).click();
  await expect(page.locator('[data-swimlane-name="Reproduce"]').getByText('Refund twice')).toBeVisible();

  await test.step('the selection toolbar\'s Move to reaches another board\'s column too', async () => {
    await boardRow(FEATURES).click();
    await page.getByTestId('view-toggle-backlog').click();
    await page.evaluate(async () => {
      const bridge = window as unknown as { electronAPI: { backlog: { create: (input: { title: string }) => Promise<unknown> } }; __mockFireBacklogChangedByAgent: (projectId: string) => void };
      await bridge.electronAPI.backlog.create({ title: 'Refund thrice' });
      bridge.__mockFireBacklogChangedByAgent('project-storefront');
    });
    const selected = page.getByTestId('backlog-task-row').filter({ hasText: 'Refund thrice' });
    await selected.getByTestId('backlog-task-checkbox').check();
    await page.getByTestId('bulk-move-to-board-btn').click();
    await page.getByTestId('promote-popover').getByTestId('move-to-board').hover();
    await flyout().getByTestId('promote-move-to').filter({ hasText: 'Reproduce' }).click();
    await expect(selected).toHaveCount(0);
    await boardRow(BUGFIX).click();
    await expect(page.locator('[data-swimlane-name="Reproduce"]').getByText('Refund thrice')).toBeVisible();
  });
});

test('a project dragged past one that shows its boards moves through the list and drops in the group', async () => {
  const blog = (await projectRow(BLOG).boundingBox())!;
  const storefront = (await page.getByTestId(`project-block-${STOREFRONT}`).boundingBox())!;
  const x = blog.x + 60;
  const startY = blog.y + blog.height / 2;
  await page.mouse.move(x, startY);
  await page.mouse.down();
  await page.mouse.move(x, startY + 8);
  // Every pixel, because the slot row used to open and close without end at
  // the few where the group's header is nearer than the tall project's middle.
  for (let y = Math.round(startY) + 9; y <= storefront.y + 70; y += 1) await page.mouse.move(x, y);
  await expect(page.getByText('Failed to load the sidebar')).toHaveCount(0);
  await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(1);
  await page.mouse.up();
  await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
  await expect.poll(() => page.evaluate((id) => window.electronAPI.projects.list().then((projects) => projects.find((project) => project.id === id)?.group_id), BLOG)).toBe(SHOP_GROUP);
});

test('a project that shows its boards drags from its own row, up past the group and back', async () => {
  const row = (await projectRow(STOREFRONT).boundingBox())!;
  const blog = (await projectRow(BLOG).boundingBox())!;
  const x = row.x + 60;
  const startY = Math.round(row.y + row.height / 2);
  await page.mouse.move(x, startY);
  await page.mouse.down();
  for (let y = startY - 1; y >= blog.y - 20; y -= 1) await page.mouse.move(x, y);
  // On the ungrouped project's row, where the pointer is, not a block's height below it.
  await page.mouse.move(x, blog.y + 6);
  await expect(page.getByTestId('project-block-' + BLOG).locator('xpath=preceding-sibling::*[1]')).toHaveAttribute('data-testid', 'sidebar-drop-slot');
  for (let y = Math.round(blog.y); y <= startY + 260; y += 1) await page.mouse.move(x, y);
  await expect(page.getByText('Failed to load the sidebar')).toHaveCount(0);
  await page.mouse.move(x, startY);
  await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
  await page.mouse.up();
  expect(await page.evaluate((id) => window.electronAPI.projects.list().then((projects) => projects.find((project) => project.id === id)?.group_id), STOREFRONT)).toBe(SHOP_GROUP);
});

test('a dragged board looks like its row, with its name and counts and no control', async () => {
  const row = (await boardRow(BUGFIX).boundingBox())!;
  const name = (await page.getByTestId(`board-name-${BUGFIX}`).boundingBox())!;
  await page.mouse.move(row.x + 60, row.y + 18);
  await page.mouse.down();
  await page.mouse.move(row.x + 60, row.y + 28);
  const ghost = page.getByTestId('sidebar-drag-ghost');
  await expect(ghost).toHaveText(/^Bugfix\s*1\s*1$/);
  await expect(ghost.getByLabel('1 thinking')).toBeAttached();
  await expect(ghost.locator('button')).toHaveCount(0);
  await expect.poll(async () => Math.abs((await ghost.getByText('Bugfix').boundingBox())!.x - name.x)).toBeLessThan(2);
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
});

test('a hovered group header takes a small step in every theme, and stays a band in the panel', async () => {
  const header = page.locator('.sidebar-group-row').first();
  // The painted color on a canvas, since a mixed color is not reported as rgb().
  const lightness = () => header.evaluate((element) => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const painted = (node: Element) => {
      context.fillStyle = getComputedStyle(node).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      return (red + green + blue) / 3;
    };
    let panel = element.parentElement!;
    while (getComputedStyle(panel).backgroundColor === 'rgba(0, 0, 0, 0)') panel = panel.parentElement!;
    return { header: painted(element), panel: painted(panel) };
  });
  const settled = async () => {
    await expect.poll(async () => (await header.evaluate((element) => element.getAnimations().length))).toBe(0);
    return lightness();
  };
  // Lighter in a dark theme and darker in a light one, as every other row's hover is.
  const steps = [
    ...['dark', 'moon', 'forest', 'ocean', 'ember', 'rust'].map((theme) => ({ theme, direction: 1 })),
    ...['light', 'clay', 'sand', 'mint', 'sky', 'peach'].map((theme) => ({ theme, direction: -1 })),
  ];
  for (const { theme, direction } of steps) {
    await test.step(theme, async () => {
      await page.mouse.move(1200, 500);
      await page.evaluate((name) => {
        const { classList } = document.documentElement;
        [...classList].filter((className) => className.startsWith('theme-')).forEach((className) => classList.remove(className));
        if (name !== 'dark') classList.add(`theme-${name}`);
      }, theme);
      const atRest = await settled();
      await header.hover();
      const stepTaken = async () => ((await lightness()).header - atRest.header) * direction;
      await expect.poll(stepTaken, theme).toBeGreaterThan(2);
      expect((await settled()).header, theme).toBeLessThan(atRest.panel);
      expect(await stepTaken(), theme).toBeLessThan(15);
    });
  }
});

test('a key on a board\'s menu button opens the menu and not the board', async () => {
  await page.getByTestId(`board-menu-${BUGFIX}`).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('board-context-menu')).toBeVisible();
  await expect(boardRow(FEATURES)).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('Escape');

  // The row itself still answers the key.
  await boardRow(BUGFIX).focus();
  await page.keyboard.press('Enter');
  await expect(boardRow(BUGFIX)).toHaveAttribute('data-active', 'true');
});

test('a row\'s tint keeps clear of the rows and headers around it', async () => {
  // Rows touch, so there is no dead strip to click between them. The tint is
  // painted inside the row's transparent top and bottom border.
  const edges = await page.evaluate(() => (
    [...document.querySelectorAll('[data-testid="sidebar-project-list"] :is([data-testid^="project-row-"], [data-testid^="board-row-"], [data-testid^="project-group-"])')].map((row) => {
      const box = row.getBoundingClientRect();
      const style = getComputedStyle(row);
      const isTile = style.backgroundClip === 'padding-box';
      return {
        isTile,
        top: box.top + (isTile ? parseFloat(style.borderTopWidth) : 0),
        bottom: box.bottom - (isTile ? parseFloat(style.borderBottomWidth) : 0),
      };
    })
  ));
  expect(edges.filter((edge) => edge.isTile).length).toBeGreaterThan(3);
  expect(edges.some((edge) => !edge.isTile)).toBe(true);
  const gaps = edges.slice(1).map((edge, index) => ({ gap: edge.top - edges[index].bottom, hasTile: edge.isTile || edges[index].isTile }));
  for (const { gap, hasTile } of gaps) if (hasTile) expect(gap).toBeGreaterThan(3);
});

test('the smallest window keeps both names, the board rows and the Move to flyout on screen', async () => {
  const longName = 'Customer support and refunds backlog cleanup';
  await page.setViewportSize({ width: 964, height: 600 });
  await page.evaluate(async ({ projectId, boardId, name }) => {
    const bridge = window as unknown as { electronAPI: { projectBoards: { rename: (projectId: string, boardId: string, name: string) => Promise<unknown> } } };
    await bridge.electronAPI.projectBoards.rename(projectId, boardId, name);
  }, { projectId: STOREFRONT, boardId: BUGFIX, name: longName });
  await expect(boardRow(BUGFIX)).toContainText(longName);
  await boardRow(BUGFIX).click();
  await expect(openBoardName()).toHaveText(longName);

  const board = await openBoardName().boundingBox();
  const actions = await page.getByTestId('titlebar-actions').boundingBox();
  expect(board!.x + board!.width).toBeLessThanOrEqual(actions!.x);
  expect(board!.width).toBeGreaterThan(60);
  const row = await boardRow(BUGFIX).boundingBox();
  const sidebar = await page.getByTestId('sidebar-footer').boundingBox();
  expect(row!.x + row!.width).toBeLessThanOrEqual(sidebar!.x + sidebar!.width + 1);

  await page.locator('[data-task-id="task-totals"]').first().click({ button: 'right' });
  await page.getByTestId('move-to-board').first().hover();
  await expect(flyout()).toBeVisible();
  const menu = await flyout().boundingBox();
  expect(menu!.x).toBeGreaterThanOrEqual(0);
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(964);
  expect(menu!.y + menu!.height).toBeLessThanOrEqual(600);
});

test('opening a task shows its board, and coming back to the project does not', async () => {
  const setDetailTaskId = (taskId: string | null) => page.evaluate((id) => {
    const stores = (window as unknown as { __zustandStores: { session: { getState: () => { setDetailTaskId: (taskId: string | null) => void } } } }).__zustandStores;
    stores.session.getState().setDetailTaskId(id);
  }, taskId);

  await setDetailTaskId('task-totals');
  await expect(page.getByTestId('task-title-text')).toHaveText('Fix totals');
  await expect(openBoardName()).toHaveText('Bugfix');

  await test.step('the window stays as another board is opened, and a project switch keeps that board', async () => {
    await boardRow(FEATURES).click();
    await expect(openBoardName()).toHaveText('Features');
    await expect(page.getByTestId('task-title-text')).toHaveText('Fix totals');
    await projectRow(BLOG).click();
    await expect(openBoardName()).toHaveCount(0);
    await boardRow(FEATURES).click();
    await expect(page.getByTestId('task-title-text')).toHaveText('Fix totals');
    await expect(openBoardName()).toHaveText('Features');
  });

  await test.step('opening it again brings its board back', async () => {
    await setDetailTaskId('task-totals');
    await expect(openBoardName()).toHaveText('Bugfix');
  });
});

test('the Column Manager edits the open board, and a new column lands on it', async () => {
  await boardRow(BUGFIX).click();
  await expect(openBoardName()).toHaveText('Bugfix');
  await page.getByTestId('column-manager-button').click();
  const rows = page.getByTestId('board-manager-overview-row');
  await expect(rows.filter({ hasText: 'Reproduce' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'Planning' })).toHaveCount(0);

  await page.getByTestId('board-manager-add-column').click();
  // The dialog focuses and selects the name a frame after the click, so a key sent sooner is lost.
  await expect(page.getByTestId('board-manager-name')).toBeFocused();
  await page.keyboard.type('Verify');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('[data-swimlane-name="Verify"]')).toBeVisible();
  await boardRow(FEATURES).click();
  await expect(page.locator('[data-swimlane-name="Planning"]')).toBeVisible();
  await expect(page.locator('[data-swimlane-name="Verify"]')).toHaveCount(0);
});

/** The column a finished task finished in. `tasks.list` no longer has it. */
const finishedColumnOf = (taskId: string) => page.evaluate(async (id) => {
  const bridge = window as unknown as { electronAPI: { tasks: { listArchived: () => Promise<Array<{ id: string; swimlane_id: string }>> } } };
  return (await bridge.electronAPI.tasks.listArchived()).find((task) => task.id === id)?.swimlane_id ?? null;
}, taskId);

test('a finished task stays with its own board', async () => {
  const completedHeader = page.getByTestId('expand-completed-btn');
  const actions = page.getByRole('button', { name: 'Actions', exact: true });
  const archiveFromCard = async (taskId: string) => {
    await card(taskId).click({ button: 'right' });
    await page.getByTestId('context-archive-task').click();
  };

  // One finished on Features, so "only this board's" has something to leave out.
  await archiveFromCard('task-search');
  await expect(completedHeader).toHaveText('Completed (1)');
  await boardRow(BUGFIX).click();
  await expect(completedHeader).toHaveText('Completed (0)');

  await test.step('Archive on a card goes to that board\'s Done', async () => {
    await archiveFromCard('task-totals');
    await expect.poll(() => finishedColumnOf('task-totals')).toBe(`${BUGFIX}-2`);
  });

  await test.step('Archive in the task window goes to that board\'s Done', async () => {
    await openTask('task-login');
    await actions.click();
    await page.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect.poll(() => finishedColumnOf('task-login')).toBe(`${BUGFIX}-2`);
  });

  await test.step('the Done column and Completed Tasks list the open board\'s tasks only', async () => {
    await expect(completedHeader).toHaveText('Completed (2)');
    await expect(card('task-totals')).toBeVisible();
    await expect(card('task-search')).toHaveCount(0);
    await completedHeader.click();
    await expect(page.getByTestId('completed-tasks-search')).toBeVisible();
    await expect(page.getByTestId('restore-task-btn')).toHaveCount(2);
  });

  await test.step('Completed Tasks restores to the board\'s own columns', async () => {
    await page.getByTestId('restore-task-btn').first().click();
    await expect(page.getByTestId('restore-popover').getByRole('button')).toHaveText(['To Do', 'Reproduce']);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('restore-popover')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('completed-tasks-search')).toHaveCount(0);
  });

  await test.step('a finished card\'s menu restores to the board\'s own columns', async () => {
    await card('task-totals').click({ button: 'right' });
    await expect(page.getByTestId('archived-context-restore-to')).toHaveText(['To Do', 'Reproduce']);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('archived-context-restore-to')).toHaveCount(0);
  });

  await test.step('a finished task\'s window offers its own board\'s columns and no other board', async () => {
    await openTask('task-totals');
    await actions.click();
    await page.getByRole('button', { name: 'Move to', exact: true }).hover();
    await expect(page.getByTestId('kebab-move-to')).toHaveText(['To Do', 'Reproduce']);
    await expect(page.getByTestId('move-to-board')).toHaveCount(0);
  });
});

test('the Column Manager opens on the board asked for, and stays on it', async () => {
  const rows = page.getByTestId('board-manager-overview-row');

  await test.step('Edit columns in another board\'s menu', async () => {
    await boardRow(BUGFIX).click({ button: 'right' });
    await page.getByTestId('board-context-menu').getByRole('menuitem', { name: 'Edit columns' }).click();
    await expect(rows.filter({ hasText: 'Reproduce' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'Planning' })).toHaveCount(0);
  });

  await test.step('the open board changing under it', async () => {
    // As an agent's move or a notification does, since the dialog covers the sidebar.
    await page.evaluate((boardId) => {
      const stores = (window as unknown as { __zustandStores: { board: { getState: () => { showBoard: (boardId: string) => void } } } }).__zustandStores;
      stores.board.getState().showBoard(boardId);
    }, FEATURES);
    await expect(openBoardName()).toHaveText('Features');
    await expect(rows.filter({ hasText: 'Reproduce' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'Planning' })).toHaveCount(0);
  });
});

test('the terminal panel, the label filter and the cycle keys follow the open board', async () => {
  const tab = (taskId: string) => page.locator(`[data-testid="terminal-session-tab"][data-session-id="${taskId}-session"]`);
  const filter = page.getByTestId('board-filter-btn');
  const pickedLabel = page.getByTestId('board-filter-btn-popover').locator('[data-testid="filter-label"][data-label="ui"]');

  await test.step('the panel has tabs for the open board\'s agents only', async () => {
    await expect(tab('task-cart')).toBeVisible();
    await expect(tab('task-search')).toBeVisible();
    await expect(tab('task-totals')).toHaveCount(0);
    await boardRow(BUGFIX).click();
    await expect(tab('task-totals')).toBeVisible();
    await expect(tab('task-cart')).toHaveCount(0);
    await boardRow(FEATURES).click();
    await expect(tab('task-cart')).toBeVisible();
  });

  await test.step('a picked label stays listed on a board where no card has it', async () => {
    await page.evaluate(async () => {
      const bridge = window as unknown as {
        electronAPI: { tasks: { update: (input: { id: string; labels: string[] }) => Promise<unknown> } };
        __zustandStores: { board: { getState: () => { loadBoard: () => Promise<void> } } };
      };
      await bridge.electronAPI.tasks.update({ id: 'task-cart', labels: ['ui'] });
      await bridge.__zustandStores.board.getState().loadBoard();
    });
    await filter.click();
    await pickedLabel.click();
    await boardRow(BUGFIX).click();
    await expect(card('task-totals')).toHaveCount(0);
    await filter.click();
    await expect(pickedLabel).toBeVisible();
    await pickedLabel.click();
    await expect(card('task-totals')).toBeVisible();
    await page.keyboard.press('Escape');
    await boardRow(FEATURES).click();
    await expect(tab('task-cart')).toBeVisible();
  });

  await test.step('cycling to an agent on the other board brings that board up', async () => {
    await tab('task-search').click();
    await page.keyboard.press('Control+Tab');
    await expect(openBoardName()).toHaveText('Bugfix');
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { activeSessionId: string | null } } } }).__zustandStores;
      return stores.session.getState().activeSessionId;
    })).toBe('task-totals-session');
    // Landed on the panel's tab, not by the fallback that opens a task window.
    await expect(tab('task-totals')).toBeVisible();
    await expect(page.getByTestId('task-title-text')).toHaveCount(0);
  });
});

test('a group\'s menu adds a project to it, and a group made elsewhere shows up', async () => {
  const shopList = page.locator(`[data-sidebar-group-list="${SHOP_GROUP}"]`);
  const groups = page.locator('[data-testid^="project-group-"]');

  await test.step('a group made elsewhere arrives with the project list push', async () => {
    await expect(groups).toHaveCount(1);
    await page.evaluate(async () => {
      const bridge = window as unknown as {
        electronAPI: { projectGroups: { create: (input: { name: string }) => Promise<unknown> } };
        __mockFireProjectListChanged: () => void;
      };
      await bridge.electronAPI.projectGroups.create({ name: 'Elsewhere' });
      bridge.__mockFireProjectListChanged();
    });
    await expect(groups.filter({ hasText: 'Elsewhere' })).toBeVisible();
  });

  await test.step('Add project from a group\'s menu', async () => {
    await page.evaluate(() => {
      (window as unknown as { __mockFolderPath: string }).__mockFolderPath = '/mock/toolshed';
    });
    await page.getByTestId(`project-group-${SHOP_GROUP}`).click({ button: 'right' });
    await page.getByTestId('group-context-menu').getByRole('menuitem', { name: 'Add project' }).click();
    await expect(shopList.locator('[data-testid^="project-row-"]').filter({ hasText: 'toolshed' })).toBeVisible();
  });
});
