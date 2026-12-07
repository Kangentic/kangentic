/**
 * The project sidebar's paused count (#1366). What a user loses if it breaks: the reminder that
 * work is parked in a project they are not looking at. The builder's rules live in
 * tests/unit/project-paused-tasks.test.ts; this spec proves what only a browser shows: the pair
 * on each row, its tip, the 280px container hide, a click falling through to open the project,
 * and a live push dropping the count.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_A_ID = 'proj-paused-a';
const PROJECT_B_ID = 'proj-paused-b';

/**
 * Project A has one card paused by the user and one paused while idle, plus a card whose start
 * never reached an agent and an archived card, neither of which counts, and a running Command
 * Terminal. Project B has ten paused cards, so its tip stops at eight.
 */
function seedScript(sidebarWidth: number): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = '2026-12-01T10:00:00.000Z';
      state.config.sidebar = { width: ${sidebarWidth} };
      [['${PROJECT_A_ID}', 'Project Alpha'], ['${PROJECT_B_ID}', 'Project Beta']].forEach(function (pair, index) {
        state.projects.push({
          id: pair[0], name: pair[1], path: '/mock/' + pair[0], github_url: null,
          default_agent: 'claude', last_opened: ts, created_at: ts, position: index,
        });
      });
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        state.swimlanes.push(Object.assign({}, lane, { id: 'lane-paused-' + index, position: index, created_at: ts }));
      });
      function addCard(projectId, id, displayId, title, laneIndex, position, session, archived) {
        state.tasks.push({
          id: id, display_id: displayId, projectId: projectId, title: title, description: '',
          swimlane_id: 'lane-paused-' + laneIndex, position: position, agent: null,
          session_id: session ? session.id : null, worktree_path: null, branch_name: null,
          pr_number: null, pr_url: null, base_branch: null,
          archived_at: archived ? ts : null, created_at: ts, updated_at: ts,
        });
        if (session) {
          state.sessions.push(Object.assign({
            taskId: id, projectId: projectId, pid: null, status: 'suspended',
            shell: 'bash', cwd: '/mock/' + projectId, startedAt: ts, exitCode: null,
          }, session));
        }
      }
      addCard('${PROJECT_A_ID}', 'task-a-user', 11, 'Paused by hand', 2, 0, { id: 'sess-a-user', suspendedBy: 'user' });
      addCard('${PROJECT_A_ID}', 'task-a-idle', 12, 'Paused while it sat idle', 1, 0, { id: 'sess-a-idle', suspendedBy: 'auto' });
      addCard('${PROJECT_A_ID}', 'task-a-blocked', 13, 'Never started', 1, 1, { id: 'sess-a-blocked', suspendedBy: 'system', startBlockedReason: 'worktree-missing' });
      addCard('${PROJECT_A_ID}', 'task-a-archived', 14, 'Archived while paused', 1, 2, { id: 'sess-a-archived', suspendedBy: 'user' }, true);
      // A running Command Terminal on Alpha, so the row has a live indicator for the paused pair
      // to follow.
      state.sessions.push({
        id: 'sess-a-terminal', taskId: 'task-sess-a-terminal', projectId: '${PROJECT_A_ID}', pid: 2001,
        status: 'running', shell: 'bash', cwd: '/mock/${PROJECT_A_ID}', startedAt: ts, exitCode: null,
        transient: true,
      });
      for (var index = 0; index < 10; index++) {
        addCard('${PROJECT_B_ID}', 'task-b-' + index, 100 + index, 'Beta paused card ' + index, 1, index, { id: 'sess-b-' + index, suspendedBy: 'user' });
      }
      return { currentProjectId: '${PROJECT_A_ID}' };
    });
  `;
}

async function launch(sidebarWidth: number): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript(sidebarWidth));
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

function pausedCountOf(page: Page, projectId: string) {
  return page.locator(`[data-testid="project-row-${projectId}"] [data-testid="sidebar-paused-count"]`);
}

test.describe('Sidebar paused count', () => {
  test('counts each project\'s paused cards and lists them in the tip', async () => {
    const { browser, page } = await launch(400);
    try {
      const alpha = pausedCountOf(page, PROJECT_A_ID);
      const beta = pausedCountOf(page, PROJECT_B_ID);

      await test.step('each row shows its own count; a blocked start and an archived card add nothing', async () => {
        await expect(alpha).toBeVisible();
        await expect(alpha).toHaveAttribute('aria-label', '2 paused tasks');
        await expect(alpha).toContainText('2');
        await expect(beta).toHaveAttribute('aria-label', '10 paused tasks');
        await expect(alpha.locator('[data-mark="agent-paused"]')).toHaveCount(1);
      });

      await test.step('the pair comes last, after every live indicator, right before the row menu', async () => {
        const neighbours = await alpha.evaluate((pair) => ({
          before: pair.previousElementSibling?.getAttribute('data-testid') ?? null,
          after: pair.nextElementSibling?.getAttribute('aria-label') ?? null,
        }));
        expect(neighbours).toEqual({ before: 'project-terminals-proj-paused-a', after: 'Open menu for Project Alpha' });
      });

      await test.step('the tip lists number, title, column and state, in board order', async () => {
        await alpha.hover();
        const tip = page.locator('[data-testid="sidebar-paused-tip"]');
        await expect(tip).toBeVisible();
        const titles = tip.locator('[data-testid="sidebar-paused-tip-title"]');
        await expect(titles).toHaveText(['Paused while it sat idle', 'Paused by hand']);
        await expect(tip).toContainText('#12');
        await expect(tip).toContainText('Paused while idle');
        await expect(tip).toContainText('#11');
        // Each row's state cell is the second sibling after its title (title, column, state).
        const stateOf = (rowTitle: string) => titles.filter({ hasText: rowTitle }).locator('xpath=following-sibling::span[2]');
        await expect(stateOf('Paused while it sat idle')).toHaveText(/^Paused while idle$/);
        await expect(stateOf('Paused by hand')).toHaveText(/^Paused$/);
        await expect(tip).not.toContainText('Never started');
        await expect(tip).not.toContainText('Archived while paused');
        await expect(page.locator('[data-testid="sidebar-paused-tip-more"]')).toHaveCount(0);
      });

      await test.step('a long list stops at eight lines, then says how many more', async () => {
        await page.mouse.move(0, 0);
        await beta.hover();
        const tip = page.locator('[data-testid="sidebar-paused-tip"]');
        await expect(tip.locator('[data-testid="sidebar-paused-tip-title"]')).toHaveCount(8);
        await expect(page.locator('[data-testid="sidebar-paused-tip-more"]')).toHaveText('and 2 more');
      });
    } finally {
      await browser.close();
    }
  });

  test('a click on the pair opens its project', async () => {
    const { browser, page } = await launch(400);
    try {
      await pausedCountOf(page, PROJECT_B_ID).click();
      await expect(page.getByText('Beta paused card 0').first()).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: Record<string, { getState: () => { currentProject?: { id: string } | null } }> }).__zustandStores;
        return stores.project.getState().currentProject?.id ?? null;
      })).toBe(PROJECT_B_ID);
    } finally {
      await browser.close();
    }
  });

  test('the pair hides in a list narrower than 280px', async () => {
    const { browser, page } = await launch(200);
    try {
      await expect(pausedCountOf(page, PROJECT_A_ID)).toBeAttached();
      await expect(pausedCountOf(page, PROJECT_A_ID)).toBeHidden();
    } finally {
      await browser.close();
    }
  });

  test('a resumed card leaves the count at once', async () => {
    const { browser, page } = await launch(400);
    try {
      const alpha = pausedCountOf(page, PROJECT_A_ID);
      await expect(alpha).toHaveAttribute('aria-label', '2 paused tasks');
      await page.evaluate(() => {
        const fire = (window as unknown as { __mockFireStatus: (sessionId: string, session: Record<string, unknown>) => void }).__mockFireStatus;
        fire('sess-a-user', {
          id: 'sess-a-user', taskId: 'task-a-user', projectId: 'proj-paused-a', status: 'running',
          pid: 4242, shell: 'bash', cwd: '/mock/proj-paused-a', startedAt: '2026-12-01T11:00:00.000Z', exitCode: null,
        });
      });
      await expect(alpha).toHaveAttribute('aria-label', '1 paused task');
    } finally {
      await browser.close();
    }
  });
});
