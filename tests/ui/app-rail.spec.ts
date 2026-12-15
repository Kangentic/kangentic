/**
 * UI tests for the app rail: the 64px column at the window's left edge that
 * holds the app's features (Projects, Find, Terminal, Monitor, Graph, Usage and
 * Workflows, then at the foot Update, News and Settings), each an icon over its name.
 *
 * One boot per seed, a `test.step` per behavior on the main one: the steps only
 * read and toggle, so a failure still names the case without paying the boot per
 * case. The other seeds are a project registered but not open, and none at all.
 *
 * Covers what the rail owns: every item shows its name, each opens its target,
 * a view's item is lit only while the view shows, a click on the rail lands
 * while a full-window layer is up (no layer covers it), Projects goes back to
 * the board or toggles the project panel, and Terminal opens and hides the
 * Command Terminal panel in the tone of the open project's terminals, as the
 * toolbar's button does.
 *
 * Assertions read state and attributes. The one geometry they read is which line
 * a row starts and ends on: Projects with the panel header and the toolbar,
 * Settings with the panel footer, and every rail page's header with Projects.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, APP_WINDOW_FLOOR } from './helpers';

/** The launch's own viewport, which the floor step goes back to. */
const VIEWPORT = { width: 1920, height: 1080 } as const;

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'rail-proj';
const TASK_ID = 'rail-task';
const SESSION_ID = 'rail-session';

/** One project with a running task in Code Review, so a task window can open and maximize. */
const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'Rail Project',
      path: '/mock/rail-project',
      github_url: null,
      default_agent: 'claude',
      group_id: null,
      position: 0,
      last_opened: ts,
      created_at: ts,
    });

    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'rail-lane-' + i;
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });

    state.sessions.push({
      id: '${SESSION_ID}',
      taskId: '${TASK_ID}',
      projectId: '${PROJECT_ID}',
      pid: 9999,
      status: 'running',
      shell: 'bash',
      cwd: '/mock/rail-project',
      startedAt: ts,
      exitCode: null,
    });

    state.tasks.push({
      id: '${TASK_ID}',
      display_id: 1,
      title: 'Rail Task',
      description: 'A running task whose window opens maximized',
      swimlane_id: laneIds['Code Review'],
      position: 0,
      agent: 'claude',
      session_id: '${SESSION_ID}',
      worktree_path: '/mock/worktrees/rail',
      branch_name: 'feature/rail',
      pr_number: null,
      pr_url: null,
      base_branch: 'main',
      archived_at: null,
      created_at: ts,
      updated_at: ts,
    });

    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

/** The same project registered but not open: the project panel shows, with no board. */
const noneOpenPreConfig = `${preConfig}
  window.__mockPreConfigure(function () { return { currentProjectId: null }; });
`;

/** Nothing registered: no project, so no project panel to show or hide. */
const noProjectPreConfig = `
  window.__mockPreConfigure(function (state) {
    state.projects.length = 0;
    return { currentProjectId: null };
  });
`;

async function launch(seed: string = preConfig): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seed);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  if (seed === preConfig) {
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  }
  return { browser, page };
}

/** Every rail item that is always there, and its one-word name. */
const NAMED_ITEMS = [
  { testId: 'app-rail-projects', name: 'Projects' },
  { testId: 'agent-monitor-button', name: 'Monitor' },
  { testId: 'knowledge-graph-button', name: 'Graph' },
  { testId: 'usage-stats-button', name: 'Usage' },
  { testId: 'app-rail-workflows', name: 'Workflows' },
  { testId: 'open-search-button', name: 'Find' },
  { testId: 'app-rail-command-terminal', name: 'Terminal' },
  { testId: 'update-available-button', name: 'Update' },
  { testId: 'announcements-button', name: 'News' },
  { testId: 'settings-button', name: 'Settings' },
];

const item = (page: Page, testId: string) => page.locator(`[data-testid="${testId}"]`);

/** True when the element at the item's center is the item or inside it: nothing covers it. */
async function isReachable(page: Page, testId: string): Promise<boolean> {
  return page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="${id}"]`);
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit !== null && element.contains(hit);
  }, testId);
}

test('with no project registered Projects is disabled until a page shows, where it is the way back', async () => {
  const { browser, page } = await launch(noProjectPreConfig);
  try {
    const projects = item(page, 'app-rail-projects');
    await expect(projects).toBeVisible();
    await expect(projects).toBeDisabled();

    await item(page, 'agent-monitor-button').click();
    await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();
    await expect(projects).toBeEnabled();
    await expect(projects).toHaveAccessibleDescription(/^Back to the board/);

    await projects.click();
    await expect(page.locator('[data-testid="monitor-page"]')).toHaveCount(0);
    await expect(projects).toBeDisabled();
  } finally {
    await browser.close();
  }
});

test('the project panel header is the toolbar row\'s height with and without a project open', async () => {
  // Both are held to one constant (BOARD_TOOLBAR_HEIGHT_PX), so neither is measured
  // from the other. A change that gives one its own height steps the header line.
  const { browser, page } = await launch(noneOpenPreConfig);
  try {
    const header = page.locator('[data-testid="project-sidebar-header"]');
    const toolbar = page.locator('[data-testid="view-toggle"]');
    const box = (testId: string) => page.evaluate((id) => {
      const rect = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null;
    }, testId);

    await expect(header).toBeVisible();
    await expect(toolbar).toHaveCount(0);
    const headerWithNoneOpen = await box('project-sidebar-header');
    expect(Math.abs((headerWithNoneOpen?.height ?? 0) - 51), 'the header is 51px with no board').toBeLessThanOrEqual(1);

    await item(page, `project-row-${PROJECT_ID}`).click();
    await expect(toolbar).toBeVisible();
    const headerOverBoard = await box('project-sidebar-header');
    const toolbarBox = await box('view-toggle');
    expect(Math.abs((toolbarBox?.height ?? 0) - 51), 'the toolbar is 51px').toBeLessThanOrEqual(1);
    expect(Math.abs((headerOverBoard?.height ?? 0) - (headerWithNoneOpen?.height ?? 0)), 'opening a project does not change the header').toBeLessThanOrEqual(1);
    expect(Math.abs((headerOverBoard?.bottom ?? 0) - (toolbarBox?.bottom ?? 0)), 'the header and the toolbar end on one line').toBeLessThanOrEqual(1);
  } finally {
    await browser.close();
  }
});
test('the app rail names every feature, opens each, stays in reach, and goes back to the board', async () => {
  // One boot carries every step, so the run is longer than the 15 s a single-case test gets.
  test.setTimeout(60000);
  const { browser, page } = await launch();
  try {
    const rail = page.locator('[data-testid="app-rail"]');
    const sidebar = page.locator('[data-testid="sidebar-area"]');
    const toolbarButton = page.locator('[data-testid="board-command-terminal"]');
    const terminalItem = page.locator('[data-testid="app-rail-command-terminal"]');
    const terminalPanel = page.locator('[data-testid="command-terminal-panel"]');

    await test.step('the rail is there with every item, each showing its name as text', async () => {
      await expect(rail).toBeVisible();
      for (const { testId, name } of NAMED_ITEMS) {
        await expect(item(page, testId), `${testId} shows "${name}"`).toContainText(name);
      }
      // A hovered item does not look lit: on Projects, pointing at Monitor used to
      // draw Monitor with the lit item's own fill and name colour.
      const look = (testId: string) => item(page, testId).evaluate((element) => {
        const style = getComputedStyle(element);
        return `${style.backgroundColor} ${style.color}`;
      });
      // The colour transition is switched off for the read, so each look is the
      // settled one and never a frame on the way to it.
      const noTransition = await page.addStyleTag({ content: '[data-testid="app-rail"] button { transition: none !important; }' });
      const restingLook = await look('agent-monitor-button');
      await item(page, 'agent-monitor-button').hover();
      const hoveredLook = await look('agent-monitor-button');
      expect(hoveredLook, 'hover changes the item').not.toBe(restingLook);
      expect(hoveredLook, 'a hovered item has a look of its own, never the lit one').not.toBe(await look('app-rail-projects'));
      // The lit item spans the rail's content width and has square corners.
      const litShape = await page.evaluate(() => {
        const railElement = document.querySelector('[data-testid="app-rail"]');
        const litItem = document.querySelector('[data-testid="app-rail-projects"]');
        if (railElement === null || litItem === null) return null;
        return {
          railContentWidth: railElement.clientWidth,
          itemWidth: litItem.getBoundingClientRect().width,
          radius: getComputedStyle(litItem).borderTopLeftRadius,
        };
      });
      expect(litShape).not.toBeNull();
      expect(Math.abs((litShape?.itemWidth ?? 0) - (litShape?.railContentWidth ?? 0)), 'the lit fill spans the rail').toBeLessThanOrEqual(1);
      expect(litShape?.radius, 'the fill has square edges').toBe('0px');
      // Its tip opens beside the item, clear of the rail: above it, the tip covered
      // the item over the one pointed at.
      const tip = page.locator('[data-tooltip]');
      await expect(tip).toBeVisible();
      await expect(tip).toHaveAttribute('data-side', 'right');
      const overlapsRail = await page.evaluate(() => {
        const tipBox = document.querySelector('[data-tooltip]')?.getBoundingClientRect();
        const railBox = document.querySelector('[data-testid="app-rail"]')?.getBoundingClientRect();
        return tipBox === undefined || railBox === undefined || tipBox.left < railBox.right - 8;
      });
      expect(overlapsRail, 'the tip starts at the rail\'s edge or past it, over no other item').toBe(false);
      await page.mouse.move(600, 400);
      await noTransition.evaluate((element) => element.remove());
      // The toolbar holds the Command Terminal button by its name, and the title bar
      // holds neither it nor a rail feature.
      await expect(toolbarButton).toContainText('Command Terminal');
      await expect(page.locator('[data-testid="titlebar-actions"]').getByRole('button', { name: 'Command Terminal' })).toHaveCount(0);
      await expect(page.locator('[data-testid="titlebar-actions"] [data-testid="settings-button"]')).toHaveCount(0);
    });

    await test.step('Projects and Settings start and end on the lines beside them, and every page header ends on Projects\' line', async () => {
      const box = (selector: string) => page.evaluate((query) => {
        const rect = document.querySelector(query)?.getBoundingClientRect();
        return rect ? { top: rect.top, bottom: rect.bottom } : null;
      }, selector);
      const boxOf = async (selector: string) => {
        const found = await box(selector);
        if (found === null) throw new Error(`${selector} has no box`);
        return found;
      };
      // Half a pixel: these rows are whole pixels on every platform, and a 1px
      // tolerance would pass the doubled line under the title bar this step exists for.
      const TOLERANCE = 0.5;
      const railBox = await boxOf('[data-testid="app-rail"]');
      const projectsBox = await boxOf('[data-testid="app-rail-projects"]');
      const settingsBox = await boxOf('[data-testid="settings-button"]');
      const headerBox = await boxOf('[data-testid="project-sidebar-header"]');
      const toolbarBox = await boxOf('[data-testid="view-toggle"]');
      const footerBox = await boxOf('[data-testid="sidebar-footer"]');

      expect(Math.abs(projectsBox.top - railBox.top), 'Projects starts on the title bar\'s line').toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(projectsBox.bottom - headerBox.bottom), 'Projects ends on the panel header\'s line').toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(projectsBox.bottom - toolbarBox.bottom), 'Projects ends on the toolbar\'s line').toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(settingsBox.top - footerBox.top), 'Settings starts on the panel footer\'s line').toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(settingsBox.bottom - railBox.bottom), 'Settings ends at the rail\'s foot').toBeLessThanOrEqual(TOLERANCE);

      // Every rail page sits on the title bar with no line of its own, so its
      // header ends where Projects does. Update is always on the rail, so it is here too.
      const railPages = [
        { testId: 'agent-monitor-button', pageId: 'monitor-page', headerId: 'surface-header-monitor' },
        { testId: 'knowledge-graph-button', pageId: 'knowledge-graph-page', headerId: 'surface-header-knowledge-graph' },
        { testId: 'usage-stats-button', pageId: 'stats-page', headerId: 'surface-header-stats' },
        { testId: 'app-rail-workflows', pageId: 'workflows-page', headerId: 'surface-header-workflows' },
        { testId: 'announcements-button', pageId: 'announcements-page', headerId: 'announcements-header' },
        { testId: 'update-available-button', pageId: 'updates-page', headerId: 'updates-header' },
      ];
      for (const { testId, pageId, headerId } of railPages) {
        await item(page, testId).click();
        await expect(page.locator(`[data-testid="${pageId}"]`)).toBeVisible();
        const pageHeader = await boxOf(`[data-testid="${headerId}"]`);
        expect(Math.abs(pageHeader.top - railBox.top), `${headerId} starts on the title bar's line`).toBeLessThanOrEqual(TOLERANCE);
        expect(Math.abs(pageHeader.bottom - projectsBox.bottom), `${headerId} ends on Projects' line`).toBeLessThanOrEqual(TOLERANCE);
      }
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="updates-page"]')).toHaveCount(0);
    });
    await test.step('every item fits the rail at the 964x600 window floor', async () => {
      // The rail is a column, so its floor is the height: an item past the rail's
      // bottom is cut off with no scrollbar to reach it.
      await page.setViewportSize(APP_WINDOW_FLOOR);
      const railBox = await rail.boundingBox();
      if (railBox === null) throw new Error('the rail has no box');
      for (const { testId } of NAMED_ITEMS) {
        const box = await item(page, testId).boundingBox();
        if (box === null) throw new Error(`${testId} has no box`);
        expect(box.y + box.height, `${testId} ends inside the rail`).toBeLessThanOrEqual(railBox.y + railBox.height + 1);
        expect(await isReachable(page, testId), `${testId} is reachable at the floor`).toBe(true);
      }
      await page.setViewportSize(VIEWPORT);
    });

    await test.step('Projects closes and reopens the project panel', async () => {
      const panelInner = sidebar.locator(':scope > div').first();
      const resizeHandle = page.locator('[data-testid="sidebar-resize-handle"]');
      await expect(sidebar).toHaveAttribute('data-open', 'true');
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'true');
      // Open, the item says what the next press does, and the panel can be grabbed.
      await expect(item(page, 'app-rail-projects')).toHaveAccessibleDescription(/^Hide projects/);
      await expect(resizeHandle).toHaveCount(1);
      await expect(panelInner).not.toHaveAttribute('inert');
      const panelWidth = () => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width));
      const openWidth = await panelWidth();
      await item(page, 'app-rail-projects').click();
      await expect(sidebar).toHaveAttribute('data-open', 'false');
      // Closed, the panel has no width: there is no strip left behind.
      await expect.poll(panelWidth).toBe(0);
      await expect(item(page, 'app-rail-projects')).toHaveAccessibleDescription(/^Show projects/);
      // Closed, Tab cannot reach what is off screen and there is no edge to drag.
      await expect(panelInner).toHaveAttribute('inert', '');
      await expect(resizeHandle).toHaveCount(0);
      await item(page, 'app-rail-projects').click();
      await expect(sidebar).toHaveAttribute('data-open', 'true');
      await expect(panelInner).not.toHaveAttribute('inert');
      await expect(resizeHandle).toHaveCount(1);
      // The panel's own chevron closes it too, and the rail brings it back.
      // `data-open` flips before the panel has its width, and while it widens the
      // chevron is clipped and can move out from under the click.
      await expect.poll(panelWidth).toBe(openWidth);
      await page.locator('[data-testid="sidebar-collapse-button"]').click();
      await expect(sidebar).toHaveAttribute('data-open', 'false');
      await item(page, 'app-rail-projects').click();
      await expect(sidebar).toHaveAttribute('data-open', 'true');
    });

    await test.step('Monitor opens its page, lights its item, and another item lands through it', async () => {
      await item(page, 'agent-monitor-button').click();
      await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();
      await expect(item(page, 'agent-monitor-button')).toHaveAttribute('data-active', 'true');
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'false');
      // With a page showing, Projects is the way back to the board and says so.
      await expect(item(page, 'app-rail-projects')).toHaveAccessibleDescription(/^Back to the board/);
      expect(await isReachable(page, 'knowledge-graph-button')).toBe(true);

      // A click on a different item lands: the Graph replaces the Monitor.
      await item(page, 'knowledge-graph-button').click();
      await expect(page.locator('[data-testid="knowledge-graph-page"]')).toBeVisible();
      await expect(page.locator('[data-testid="monitor-page"]')).toHaveCount(0);
      await expect(item(page, 'knowledge-graph-button')).toHaveAttribute('data-active', 'true');
      await expect(item(page, 'agent-monitor-button')).toHaveAttribute('data-active', 'false');
    });

    await test.step('Usage opens its page, then Projects goes back to the board', async () => {
      await item(page, 'usage-stats-button').click();
      await expect(page.locator('[data-testid="stats-page"]')).toBeVisible();
      await expect(item(page, 'usage-stats-button')).toHaveAttribute('data-active', 'true');
      await expect(page.locator('[data-testid="knowledge-graph-page"]')).toHaveCount(0);

      // The page has no close button; its pop-out is a pill that shows its name.
      await expect(page.locator('[data-testid="pop-out-button-stats"]')).toHaveText('Open in new window');

      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="stats-page"]')).toHaveCount(0);
      await expect(item(page, 'usage-stats-button')).toHaveAttribute('data-active', 'false');
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'true');
      // Going back to the board left the project panel as it was.
      await expect(sidebar).toHaveAttribute('data-open', 'true');
    });

    await test.step('News opens the Announcements page and lights its item', async () => {
      await item(page, 'announcements-button').click();
      await expect(page.locator('[data-testid="announcements-page"]')).toBeVisible();
      await expect(item(page, 'announcements-button')).toHaveAttribute('data-active', 'true');
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="announcements-page"]')).toHaveCount(0);
      await expect(item(page, 'announcements-button')).toHaveAttribute('data-active', 'false');
    });

    await test.step('the pages share one slot: opening one closes the page that was open', async () => {
      const announcements = page.locator('[data-testid="announcements-page"]');
      const pages = [
        { testId: 'agent-monitor-button', pageId: 'monitor-page', headerId: 'surface-header-monitor' },
        { testId: 'knowledge-graph-button', pageId: 'knowledge-graph-page', headerId: 'surface-header-knowledge-graph' },
        { testId: 'usage-stats-button', pageId: 'stats-page', headerId: 'surface-header-stats' },
        { testId: 'app-rail-workflows', pageId: 'workflows-page', headerId: 'surface-header-workflows' },
      ];
      /** Where a page's header ends. Every rail page holds one height, so switching pages never moves it. */
      const headerBottom = async (headerId: string): Promise<number> => {
        const box = await page.locator(`[data-testid="${headerId}"]`).boundingBox();
        if (box === null) throw new Error(`${headerId} has no box`);
        return box.y + box.height;
      };
      /**
       * Click a rail item, wait for its page to mount (a bounded run of macrotask
       * turns, a few ms each, far under the old 200ms slide), and read the
       * animation on the page's content. The UI tier runs with animations on, and
       * the old slide played `settings-panel-in` on this element for 200ms.
       */
      const openAndReadAnimation = (buttonId: string, viewId: string) =>
        page.evaluate(async ({ buttonId: railId, viewId: pageTestId }) => {
          document.querySelector<HTMLElement>(`[data-testid="${railId}"]`)?.click();
          let content: Element | null = null;
          for (let turn = 0; turn < 10 && content === null; turn++) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            content = document.querySelector(`[data-testid="${pageTestId}"]`)?.firstElementChild ?? null;
          }
          return content ? getComputedStyle(content).animationName : 'not mounted';
        }, { buttonId, viewId });
      /**
       * Run a close from inside the page, then count the page's elements after a few
       * macrotask turns (stopping once it is gone). The old exit animation held the
       * page for 200ms, with a 300ms fallback timer.
       */
      const closeAndCount = (closeWith: 'escape' | 'projects', viewId: string) =>
        page.evaluate(async ({ closeWith: how, viewId: pageTestId }) => {
          if (how === 'escape') {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          } else {
            document.querySelector<HTMLElement>('[data-testid="app-rail-projects"]')?.click();
          }
          let remaining = 1;
          for (let turn = 0; turn < 5 && remaining > 0; turn++) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            remaining = document.querySelectorAll(`[data-testid="${pageTestId}"]`).length;
          }
          return remaining;
        }, { closeWith, viewId });
      const popOutIds: Record<string, string> = {
        'monitor-page': 'pop-out-button-monitor',
        'knowledge-graph-page': 'pop-out-button-knowledge-graph',
        'stats-page': 'pop-out-button-stats',
        'workflows-page': 'pop-out-button-workflows',
      };
      for (const { testId, pageId, headerId } of pages) {
        const view = page.locator(`[data-testid="${pageId}"]`);
        // Opening a view while News is open closes News. News opens in place too.
        expect(await openAndReadAnimation('announcements-button', 'announcements-page')).toBe('none');
        await expect(announcements).toBeVisible();
        // No close button: the News header holds only its title.
        await expect(page.locator('[data-testid="announcements-header"] button')).toHaveCount(0);
        expect(await openAndReadAnimation(testId, pageId)).toBe('none');
        await expect(view).toBeVisible();
        // No close button here either: the one button is the labeled pop-out pill.
        await expect(page.locator(`[data-testid="${headerId}"] button`)).toHaveCount(1);
        await expect(page.locator(`[data-testid="${popOutIds[pageId]}"]`)).toHaveText('Open in new window');
        // Escape closes it at once, with nothing open over the page.
        expect(await closeAndCount('escape', pageId)).toBe(0);
        await item(page, testId).click();
        await expect(view).toBeVisible();
        await expect(announcements).toHaveCount(0);
        await expect(item(page, 'announcements-button')).toHaveAttribute('data-active', 'false');
        const viewHeaderBottom = await headerBottom(headerId);
        // Opening News while that view is open closes the view.
        await item(page, 'announcements-button').click();
        await expect(announcements).toBeVisible();
        await expect(view).toHaveCount(0);
        // News has only its title in its header, and its edge still meets the view's.
        expect(Math.abs((await headerBottom('announcements-header')) - viewHeaderBottom)).toBeLessThanOrEqual(1);
        await expect(item(page, testId)).toHaveAttribute('data-active', 'false');
        // Projects closes News at once too.
        expect(await closeAndCount('projects', 'announcements-page')).toBe(0);
      }
    });

    await test.step('Find opens the search palette, and Settings opens and closes the panel', async () => {
      await item(page, 'open-search-button').click();
      await expect(page.locator('[data-testid="search-palette"]')).toBeVisible();
      // Lit while its search box is open, as Settings is for its panel, and not after.
      await expect(item(page, 'open-search-button')).toHaveAttribute('data-active', 'true');
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="search-palette"]')).toHaveCount(0);
      await expect(item(page, 'open-search-button')).toHaveAttribute('data-active', 'false');
      // It sits second, right under Projects, with Terminal under it and the first
      // divider below them: the items under the divider each open a page.
      const order = await rail.evaluate((element) =>
        Array.from(element.children).slice(0, 5).map((child) => child.getAttribute('data-testid') ?? 'rule'));
      expect(order).toEqual(['app-rail-projects', 'open-search-button', 'app-rail-command-terminal', 'rule', 'agent-monitor-button']);

      const settings = item(page, 'settings-button');
      await expect(settings).toHaveAccessibleDescription(/^Open settings/);
      await settings.click();
      await expect(page.locator('[data-testid="settings-panel"]').first()).toBeVisible();
      await expect(settings).toHaveAttribute('data-active', 'true');
      await expect(settings).toHaveAccessibleDescription(/^Close settings/);
      // The dim covers the content area only (#1405), so the Settings item is a
      // real button under the pointer, and it closes the panel.
      await settings.click();
      await expect(page.locator('[data-testid="settings-panel"]')).toHaveCount(0);
      await expect(settings).toHaveAttribute('data-active', 'false');
    });

    await test.step('with Settings open the rail, title bar and status bar stay live, and a rail item closes Settings and goes there', async () => {
      const panel = page.locator('[data-testid="settings-panel"]');
      const openSettings = async () => {
        await item(page, 'settings-button').click();
        await expect(panel).toBeVisible();
      };

      await openSettings();
      // Nothing of the panel or its dim covers the chrome: every rail item
      // and the status bar take the pointer.
      for (const { testId } of NAMED_ITEMS) {
        expect(await isReachable(page, testId), `${testId} is covered while Settings is open`).toBe(true);
      }
      expect(await isReachable(page, 'app-status-bar'), 'the status bar is covered').toBe(true);
      // The drawer slides out from the rail and settles a gap off its edge, not at the
      // window's right.
      const readGeometry = () => page.evaluate(() => {
        const railRect = document.querySelector('[data-testid="app-rail"]')!.getBoundingClientRect();
        const panelRect = document.querySelector('[data-testid="settings-panel"]')!.getBoundingClientRect();
        return { gap: panelRect.left - railRect.right, rightRoom: window.innerWidth - panelRect.right };
      });
      await expect.poll(async () => (await readGeometry()).gap).toBeGreaterThan(4);
      const geometry = await readGeometry();
      expect(geometry.gap).toBeLessThan(16);
      expect(geometry.rightRoom).toBeGreaterThan(100);
      // Settings lights alone: Projects, lit for the board under the dim, goes dark.
      await expect(item(page, 'settings-button')).toHaveAttribute('data-active', 'true');
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'false');
      await expect(item(page, 'app-rail-projects')).toHaveAccessibleDescription(/^Back to the board/);

      // A rail item's tip draws over the dim, not under it.
      await item(page, 'app-rail-workflows').hover();
      const tip = page.getByRole('tooltip');
      await expect(tip).toBeVisible();
      // The tip takes no pointer, so hit testing skips it; lift that for the probe alone,
      // so the hit answers which of the tip and the dim paints on top.
      await expect.poll(() => tip.evaluate((element) => {
        const tipElement = element as HTMLElement;
        const previous = tipElement.style.pointerEvents;
        tipElement.style.pointerEvents = 'auto';
        const rect = tipElement.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        tipElement.style.pointerEvents = previous;
        return hit !== null && (tipElement === hit || tipElement.contains(hit));
      })).toBe(true);

      // A rail item is a deliberate move: Settings closes and Workflows shows.
      await item(page, 'app-rail-workflows').click();
      await expect(panel).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-page"]')).toBeVisible();
      await expect(item(page, 'app-rail-workflows')).toHaveAttribute('data-active', 'true');

      // Settings over a page that is already showing: its item uncovers the page
      // rather than toggling it shut.
      await openSettings();
      await expect(item(page, 'app-rail-workflows')).toHaveAttribute('data-active', 'false');
      await item(page, 'app-rail-workflows').click();
      await expect(panel).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-page"]')).toBeVisible();

      // Projects goes back to the board: Settings closes and so does the page under it.
      await openSettings();
      await item(page, 'app-rail-projects').click();
      await expect(panel).toHaveCount(0);
      await expect(page.locator('[data-testid="workflows-page"]')).toHaveCount(0);
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'true');

      // A page's shortcut does what its rail item does.
      await openSettings();
      await page.keyboard.press('ControlOrMeta+Shift+M');
      await expect(panel).toHaveCount(0);
      await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="monitor-page"]')).toHaveCount(0);
    });

    await test.step('a maximized task window leaves the rail clickable', async () => {
      await page.locator('[data-swimlane-name="Code Review"]').locator('text=Rail Task').first().click();
      const dialog = page.locator('[data-testid="task-detail-dialog"]');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('[data-testid="task-detail-maximize"]').click();
      for (const { testId } of NAMED_ITEMS) {
        expect(await isReachable(page, testId), `${testId} is covered by the maximized window`).toBe(true);
      }
      // A click on the rail lands: Monitor opens over the window.
      await item(page, 'agent-monitor-button').click();
      await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="monitor-page"]')).toHaveCount(0);
    });

    await test.step('the Command Terminal controls show the running terminals: a toned count on the toolbar\'s, a tone on the rail\'s', async () => {
      const terminalMark = page.locator('[data-testid="app-rail-command-terminal-icon"]');
      await expect(toolbarButton).toHaveAttribute('data-count', '0');
      await expect(page.locator('[data-testid="board-command-terminal-count"]')).toHaveCount(0);
      await expect(toolbarButton).toHaveAccessibleDescription(/^No terminals running/);
      await expect(terminalItem).toHaveAccessibleDescription(/^No terminals running/);
      await expect(terminalMark).toHaveAttribute('data-activity', 'rest');

      // Two running Command Terminals in the open project, one working and one
      // waiting. Working wins, so both controls read working.
      await page.evaluate((projectId) => {
        const stores = (window as unknown as {
          __zustandStores?: { session: { getState: () => { sessions: unknown[]; sessionActivity: Record<string, string> }; setState: (patch: unknown) => void } };
        }).__zustandStores;
        if (!stores) throw new Error('window.__zustandStores not exposed');
        const state = stores.session.getState();
        const startedAt = new Date().toISOString();
        const terminal = (id: string) => ({
          id, taskId: `task-${id}`, projectId, pid: 2001, status: 'running', shell: 'bash',
          cwd: '/mock/rail-project', startedAt, exitCode: null, transient: true,
        });
        stores.session.setState({
          sessions: [...state.sessions, terminal('rail-ct-1'), terminal('rail-ct-2')],
          sessionActivity: { ...state.sessionActivity, 'rail-ct-1': 'thinking', 'rail-ct-2': 'idle' },
        });
      }, PROJECT_ID);

      await expect(toolbarButton).toHaveAttribute('data-count', '2');
      await expect(toolbarButton).toHaveAttribute('data-activity', 'thinking');
      await expect(page.locator('[data-testid="board-command-terminal-count"]')).toHaveText('2');
      await expect(toolbarButton).toHaveAccessibleDescription(/2 Command Terminals running \(working\)/);
      await expect(terminalMark).toHaveAttribute('data-activity', 'thinking');
      await expect(terminalItem).toHaveAccessibleDescription(/2 Command Terminals running \(working\)/);
      // The count stays off the rail, whose one badge means unread news.
      expect((await terminalItem.innerText()).trim()).toBe('Terminal');

      // The working one stops: the waiting one is all that is left to read.
      await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores?: { session: { getState: () => { sessions: Array<{ id: string }>; sessionActivity: Record<string, string> }; setState: (patch: unknown) => void } };
        }).__zustandStores;
        if (!stores) throw new Error('window.__zustandStores not exposed');
        const state = stores.session.getState();
        stores.session.setState({
          sessions: state.sessions.filter((session) => session.id !== 'rail-ct-1'),
        });
      });
      await expect(toolbarButton).toHaveAttribute('data-count', '1');
      await expect(toolbarButton).toHaveAttribute('data-activity', 'idle');
      await expect(toolbarButton).toHaveAccessibleDescription(/1 Command Terminal running \(needs you\)/);
    });

    await test.step('with the Command Terminal open its rail item is lit beside Projects, and the rail is still clickable', async () => {
      await expect(terminalItem).toHaveAttribute('data-active', 'false');
      // The maximized task window still covers the toolbar here, so its button is out
      // of reach and the rail item is the way in.
      await terminalItem.click();
      await expect(terminalPanel).toBeVisible();
      await expect(terminalItem).toHaveAttribute('data-active', 'true');
      await expect(terminalItem).toHaveAccessibleDescription('Hide Command Terminal');
      await expect(item(page, 'app-rail-projects')).toHaveAttribute('data-active', 'true');
      for (const { testId } of NAMED_ITEMS) {
        expect(await isReachable(page, testId), `${testId} is covered by the Command Terminal layer`).toBe(true);
      }
      await item(page, 'announcements-button').click();
      await expect(page.locator('[data-testid="announcements-page"]')).toBeVisible();
      // Opening a page hides the Command Terminal.
      await expect(terminalPanel).toHaveCount(0);
      await expect(terminalItem).toHaveAttribute('data-active', 'false');
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="announcements-page"]')).toHaveCount(0);
    });

    await test.step('opening the Command Terminal closes Settings, by its rail item or its shortcut', async () => {
      const panel = page.locator('[data-testid="settings-panel"]');
      // Settings dims the toolbar and not the rail, so the rail item takes the click.
      await item(page, 'settings-button').click();
      await expect(panel).toBeVisible();
      await terminalItem.click();
      await expect(panel).toHaveCount(0);
      await expect(terminalPanel).toBeVisible();
      // Settings opened over the panel lights alone, and the item uncovers the panel
      // rather than hiding it.
      await item(page, 'settings-button').click();
      await expect(panel).toBeVisible();
      await expect(terminalItem).toHaveAttribute('data-active', 'false');
      await terminalItem.click();
      await expect(panel).toHaveCount(0);
      await expect(terminalPanel).toBeVisible();
      await terminalItem.click();
      await expect(terminalPanel).toHaveCount(0);
      // The shortcut opens the panel the same way.
      await item(page, 'settings-button').click();
      await expect(panel).toBeVisible();
      await page.keyboard.press('Control+Shift+P');
      await expect(panel).toHaveCount(0);
      await expect(terminalPanel).toBeVisible();
      await terminalItem.click();
      await expect(terminalPanel).toHaveCount(0);
    });

    await test.step('the Update item is always there, its cloud follows the update, and it opens the Updates page', async () => {
      const update = item(page, 'update-available-button');
      const icon = page.locator('[data-testid="update-state-icon"]');
      await expect(update).toBeVisible();
      await expect(icon).toHaveAttribute('data-phase', 'up-to-date');
      await page.evaluate(() => {
        const hook = window.__mockFireUpdateStatus;
        if (!hook) throw new Error('window.__mockFireUpdateStatus is not installed by the mock');
        hook({ phase: 'ready', version: '9.9.9', releaseNotes: '## Fixes\n- Some notes', passwordRequired: false, supported: true });
      });
      await expect(icon).toHaveAttribute('data-phase', 'ready');
      await expect(update).toHaveAccessibleDescription(/Version 9\.9\.9 is ready to install/);
      await update.click();
      await expect(page.locator('[data-testid="updates-page"]')).toBeVisible();
      await expect(update).toHaveAttribute('data-active', 'true');
      await item(page, 'app-rail-projects').click();
      await expect(page.locator('[data-testid="updates-page"]')).toHaveCount(0);
    });

    await test.step('every item fits at the 964x600 floor, and the gap goes back to 6px at 640', async () => {
      const readRail = () => rail.evaluate((element) => ({
        overflow: element.scrollHeight - element.clientHeight,
        gap: getComputedStyle(element).rowGap,
      }));
      await page.setViewportSize(APP_WINDOW_FLOOR);
      await expect.poll(readRail).toEqual({ overflow: 0, gap: '2px' });
      await page.setViewportSize({ width: APP_WINDOW_FLOOR.width, height: 640 });
      await expect.poll(readRail).toEqual({ overflow: 0, gap: '6px' });
    });

    await test.step('in a window shorter than its items the rail scrolls inside itself, and the app shell does not', async () => {
      // Shorter than the app's own floor, which a test viewport can be. The rail's
      // items then overflowed the shell, the shell scrolled as a whole, and a press
      // low in the window pulled the title bar off the top: two popover specs that
      // shrink the window flaked on it.
      await page.setViewportSize({ width: 1280, height: 320 });
      const overflow = await rail.evaluate((element) => {
        const scrollable: string[] = [];
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.scrollHeight > ancestor.clientHeight + 1) {
            scrollable.push(ancestor.tagName + (ancestor.getAttribute('data-testid') ? `[${ancestor.getAttribute('data-testid')}]` : ''));
          }
        }
        return { scrollable, railScrolls: element.scrollHeight > element.clientHeight, railFitsItsBox: element.getBoundingClientRect().bottom <= window.innerHeight };
      });
      expect(overflow.scrollable, 'nothing above the rail can scroll').toEqual([]);
      expect(overflow.railScrolls, 'the rail holds its own overflow').toBe(true);
      expect(overflow.railFitsItsBox, 'the rail ends inside the window').toBe(true);
    });
  } finally {
    await browser.close();
  }
});
