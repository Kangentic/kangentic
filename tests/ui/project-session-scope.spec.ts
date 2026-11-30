/**
 * UI tests for project-scoped session filtering.
 *
 * When switching between projects, the terminal panel and status bar should
 * only show sessions belonging to the current project. Sessions from other
 * projects must stay alive in the store (not cleared) so they reappear when
 * switching back.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_A_ID = 'proj-scope-a';
const PROJECT_B_ID = 'proj-scope-b';
const SESSION_A_ID = 'sess-scope-a';
const SESSION_B_ID = 'sess-scope-b';
const TASK_A_ID = 'task-scope-a';
const TASK_B_ID = 'task-scope-b';

/**
 * Pre-configure mock state with two projects, each having a running session.
 * Starts with Project A active.
 */
function twoProjectPreConfig(options?: { withUsage?: boolean }): string {
  const withUsage = options?.withUsage ?? false;
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      // --- Project A ---
      state.projects.push({
        id: '${PROJECT_A_ID}',
        name: 'Project Alpha',
        path: '/mock/project-alpha',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      // --- Project B ---
      state.projects.push({
        id: '${PROJECT_B_ID}',
        name: 'Project Beta',
        path: '/mock/project-beta',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      // Swimlanes (shared in mock, but fine for session-scope testing)
      state.DEFAULT_SWIMLANES.forEach(function (s, i) {
        state.swimlanes.push(Object.assign({}, s, {
          id: 'lane-scope-' + i,
          position: i,
          created_at: ts,
        }));
      });

      // --- Session A (belongs to Project A) ---
      state.sessions.push({
        id: '${SESSION_A_ID}',
        taskId: '${TASK_A_ID}',
        projectId: '${PROJECT_A_ID}',
        pid: 1001,
        status: 'running',
        shell: 'bash',
        cwd: '/mock/project-alpha',
        startedAt: ts,
        exitCode: null,
      });

      // --- Session B (belongs to Project B) ---
      state.sessions.push({
        id: '${SESSION_B_ID}',
        taskId: '${TASK_B_ID}',
        projectId: '${PROJECT_B_ID}',
        pid: 1002,
        status: 'running',
        shell: 'bash',
        cwd: '/mock/project-beta',
        startedAt: ts,
        exitCode: null,
      });

      state.activityCache['${SESSION_A_ID}'] = 'idle';
      state.activityCache['${SESSION_B_ID}'] = 'idle';

      // Tasks -- one per project
      state.tasks.push({
        id: '${TASK_A_ID}',
        title: 'Alpha Task',
        description: '',
        swimlane_id: 'lane-scope-0',
        position: 0,
        agent: null,
        session_id: '${SESSION_A_ID}',
        worktree_path: null,
        branch_name: null,
        pr_number: null,
        pr_url: null,
        base_branch: null,
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });

      state.tasks.push({
        id: '${TASK_B_ID}',
        title: 'Beta Task',
        description: '',
        swimlane_id: 'lane-scope-0',
        position: 1,
        agent: null,
        session_id: '${SESSION_B_ID}',
        worktree_path: null,
        branch_name: null,
        pr_number: null,
        pr_url: null,
        base_branch: null,
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });

      return { currentProjectId: '${PROJECT_A_ID}' };
    });
    ${withUsage ? `
    var origGetUsage = window.electronAPI.sessions.getUsage;
    window.electronAPI.sessions.getUsage = async function () {
      var result = {};
      result['${SESSION_A_ID}'] = {
        model: { id: 'claude-sonnet', displayName: 'Claude Sonnet' },
        contextWindow: { usedPercentage: 25, usedTokens: 1500, cacheTokens: 0, totalInputTokens: 1000, totalOutputTokens: 500, contextWindowSize: 200000 },
        cost: { totalCostUsd: 0.05, totalDurationMs: 5000 },
      };
      result['${SESSION_B_ID}'] = {
        model: { id: 'claude-sonnet', displayName: 'Claude Sonnet' },
        contextWindow: { usedPercentage: 50, usedTokens: 5000, cacheTokens: 0, totalInputTokens: 3000, totalOutputTokens: 2000, contextWindowSize: 200000 },
        cost: { totalCostUsd: 0.20, totalDurationMs: 10000 },
      };
      return result;
    };
    ` : ''}
  `;
}

async function launchWithState(preConfigScript: string): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();

  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });

  return { browser, page };
}

test.describe('Project Session Scope', () => {
  test('terminal panel only shows current project sessions', async () => {
    const { browser, page } = await launchWithState(twoProjectPreConfig());

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project A is active -- should see alpha-task tab, not beta-task
      const alphaTab = page.locator('button:has-text("alpha-task")');
      const betaTab = page.locator('button:has-text("beta-task")');

      await expect(alphaTab).toBeVisible();
      await expect(betaTab).not.toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('switching projects updates terminal panel to new project sessions', async () => {
    const { browser, page } = await launchWithState(twoProjectPreConfig());

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project A active -- alpha-task visible
      await expect(page.locator('button:has-text("alpha-task")')).toBeVisible();

      // Switch to Project B via sidebar. The toBeVisible assertion below
      // self-retries until the store updates - no fixed wait needed.
      await page.locator('[role="button"]:has-text("Project Beta")').click();

      // Now beta-task should be visible, alpha-task hidden
      const betaTab = page.locator('button:has-text("beta-task")');
      const alphaTab = page.locator('button:has-text("alpha-task")');

      await expect(betaTab).toBeVisible({ timeout: 3000 });
      await expect(alphaTab).not.toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('status bar counts and dashboard live cost scope to the current project', async () => {
    const { browser, page } = await launchWithState(twoProjectPreConfig({ withUsage: true }));

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project A is active -- status bar should show 1 agent (not 2)
      const sessionCount = page.locator('[data-testid="session-count"]');
      await expect(sessionCount).toHaveText('1 agent');
      // Both projects' tasks share the board in this fixture, so the count is the plural form.
      await expect(page.locator('[data-testid="task-count"]')).toHaveText('2 tasks');

      // The dashboard's live cost tile should only reflect Project A's
      // session ($0.05, not $0.25 across both projects).
      await page.locator('[data-testid="usage-stats-button"]').click();
      await page.locator('[data-testid="stats-page"]').waitFor({ state: 'visible', timeout: 10000 });
      const cost = page.locator('[data-testid="kpi-cost-value"]');
      await expect(cost).toContainText('$0.05', { timeout: 10000 });

      // Close the overlay (it covers the sidebar), switch to Project B, reopen.
      await page.locator('[data-testid="app-rail-projects"]').click();
      await page.locator('[data-testid="stats-page"]').waitFor({ state: 'hidden', timeout: 5000 });
      await page.locator('[role="button"]:has-text("Project Beta")').click();

      // Status bar now shows Project B's session; the reopened dashboard
      // shows Project B's live cost ($0.20).
      await expect(sessionCount).toHaveText('1 agent', { timeout: 3000 });
      await page.locator('[data-testid="usage-stats-button"]').click();
      await page.locator('[data-testid="stats-page"]').waitFor({ state: 'visible', timeout: 10000 });
      await expect(cost).toContainText('$0.20', { timeout: 10000 });
    } finally {
      await browser.close();
    }
  });

  test('status bar uses the singular forms for one agent and one task', async () => {
    // Drop Project Beta's task so exactly one active task remains alongside the one agent.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        state.tasks.splice(state.tasks.findIndex(function (task) { return task.id === '${TASK_B_ID}'; }), 1);
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
      await expect(page.locator('[data-testid="session-count"]')).toHaveText('1 agent');
      await expect(page.locator('[data-testid="task-count"]')).toHaveText('1 task');
    } finally {
      await browser.close();
    }
  });

  test('sidebar shows amber mail icon for projects with idle sessions', async () => {
    // Default fixture has both sessions set to 'idle' activity
    const { browser, page } = await launchWithState(twoProjectPreConfig());

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha (active) should show the amber idle mail icon
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');
      await expect(alphaRow.locator('svg.text-attention').first()).toBeVisible();
      await expect(alphaRow.getByTestId('sidebar-activity-counts')).toHaveAttribute('aria-label', /^1 idle(, 1 thinking)?$/);

      // Project Beta (non-active) should also show the amber idle mail icon
      const betaRow = page.locator('[role="button"]:has-text("Project Beta")');
      await expect(betaRow.locator('svg.text-attention').first()).toBeVisible();

      // Neither should show a green thinking spinner (only one indicator per row; idle uses amber)
      await expect(alphaRow.locator('svg.text-active')).toHaveCount(0);
      await expect(betaRow.locator('svg.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('sidebar shows green spinning loader for project with thinking sessions', async () => {
    // Override activity so Session A is thinking (not idle)
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        state.activityCache['${SESSION_A_ID}'] = 'thinking';
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha should show a green thinking spinner (no amber)
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');
      await expect(alphaRow.locator('svg.text-active').first()).toBeVisible();
      await expect(alphaRow.locator('svg.text-attention')).toHaveCount(0);

      // Project Beta still idle -- amber mail icon, no green
      const betaRow = page.locator('[role="button"]:has-text("Project Beta")');
      await expect(betaRow.locator('svg.text-attention').first()).toBeVisible();
      await expect(betaRow.locator('svg.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('sidebar shows no activity indicator for project with no running sessions', async () => {
    // Add a third project with no sessions
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.projects.push({
          id: 'proj-scope-c',
          name: 'Project Gamma',
          path: '/mock/project-gamma',
          github_url: null,
          default_agent: 'claude',
          last_opened: ts,
          created_at: ts,
        });
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Gamma has no sessions -- no activity indicator icon renders
      const gammaRow = page.locator('[role="button"]:has-text("Project Gamma")');
      await expect(gammaRow).toBeVisible();
      await expect(gammaRow.locator('svg.text-attention')).toHaveCount(0);
      await expect(gammaRow.locator('svg.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('mixed thinking+idle sessions show both indicators with counts', async () => {
    // Add a second session to Project A (thinking) while first stays idle
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.sessions.push({
          id: 'sess-scope-a2',
          taskId: 'task-scope-a2',
          projectId: '${PROJECT_A_ID}',
          pid: 1003,
          status: 'running',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
        });
        state.activityCache['sess-scope-a2'] = 'thinking';
        state.tasks.push({
          id: 'task-scope-a2',
          title: 'Alpha Task 2',
          description: '',
          swimlane_id: 'lane-scope-0',
          position: 2,
          agent: null,
          session_id: 'sess-scope-a2',
          worktree_path: null,
          branch_name: null,
          pr_number: null,
          pr_url: null,
          base_branch: null,
          archived_at: null,
          created_at: ts,
          updated_at: ts,
        });
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha shows both idle and thinking indicators with their counts,
      // and the counts badge names both.
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');
      await expect(alphaRow.locator('svg.text-active').first()).toBeVisible();
      await expect(alphaRow.locator('svg.text-attention').first()).toBeVisible();
      await expect(alphaRow.getByTestId('sidebar-activity-counts')).toHaveAttribute('aria-label', '1 idle, 1 thinking');
    } finally {
      await browser.close();
    }
  });

  test('count digits render next to icon for each activity type', async () => {
    // Project Alpha: 2 idle sessions + 3 thinking sessions.
    // Verifies that the numeric count span rendered by SidebarActivityCounts
    // contains the correct digit and is coloured with the matching attention/active class.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();

        // Add a second idle session to Project Alpha (first is already in base config)
        state.sessions.push({
          id: 'sess-count-idle-2',
          taskId: 'task-count-idle-2',
          projectId: '${PROJECT_A_ID}',
          pid: 2001,
          status: 'running',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
        });
        state.activityCache['sess-count-idle-2'] = 'idle';

        // Add 3 thinking sessions to Project Alpha
        ['sess-count-think-1', 'sess-count-think-2', 'sess-count-think-3'].forEach(function (sessionId, i) {
          state.sessions.push({
            id: sessionId,
            taskId: 'task-count-think-' + i,
            projectId: '${PROJECT_A_ID}',
            pid: 2010 + i,
            status: 'running',
            shell: 'bash',
            cwd: '/mock/project-alpha',
            startedAt: ts,
            exitCode: null,
          });
          state.activityCache[sessionId] = 'thinking';
        });
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');

      // Amber idle pair: icon present + count span shows "2"
      const idlePair = alphaRow.locator('svg.text-attention').first().locator('..');
      await expect(idlePair).toBeVisible();
      const idleCountSpan = alphaRow.locator('span.text-attention');
      await expect(idleCountSpan).toBeVisible();
      await expect(idleCountSpan).toContainText('2');

      // Green thinking pair: icon present + count span shows "3"
      const thinkingCountSpan = alphaRow.locator('span.text-active');
      await expect(thinkingCountSpan).toBeVisible();
      await expect(thinkingCountSpan).toContainText('3');

      // Project Beta still has 1 idle only -- count span shows "1"
      const betaRow = page.locator('[role="button"]:has-text("Project Beta")');
      const betaIdleCountSpan = betaRow.locator('span.text-attention');
      await expect(betaIdleCountSpan).toBeVisible();
      await expect(betaIdleCountSpan).toContainText('1');
    } finally {
      await browser.close();
    }
  });

  test('permission-blocked sessions count as idle, not active, in the sidebar', async () => {
    // Regression for the sidebar active/idle miscount: a session whose activity
    // is 'permission' (paused on a permission / AskUserQuestion prompt) requires
    // user interaction and must be bucketed with idle (amber), not active (green).
    // Project Alpha's base config already has 1 idle session; adding a permission
    // session must make the amber count read "2" with NO green active count.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.sessions.push({
          id: 'sess-permission-1',
          taskId: 'task-permission-1',
          projectId: '${PROJECT_A_ID}',
          pid: 5001,
          status: 'running',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
        });
        state.activityCache['sess-permission-1'] = 'permission';
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');

      // Amber idle span counts both the base idle session and the permission one.
      const idleCountSpan = alphaRow.locator('span.text-attention');
      await expect(idleCountSpan).toBeVisible();
      await expect(idleCountSpan).toContainText('2');

      // The permission session must NOT be counted as active -- no green span.
      await expect(alphaRow.locator('span.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('transient sessions are excluded from sidebar activity counts', async () => {
    // A session with transient=true must NOT contribute to the idle or thinking
    // count even if its activityCache entry says 'idle'.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.sessions.push({
          id: 'sess-transient-1',
          taskId: 'task-transient-1',
          projectId: '${PROJECT_A_ID}',
          pid: 3001,
          status: 'running',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
          transient: true,
        });
        state.activityCache['sess-transient-1'] = 'idle';
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha has 1 non-transient idle session (from base config) and
      // 1 transient idle session added above. Only the non-transient one should
      // be counted, so the amber count span must show "1", not "2".
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');
      const idleCountSpan = alphaRow.locator('span.text-attention');
      await expect(idleCountSpan).toBeVisible();
      await expect(idleCountSpan).toContainText('1');

      // No thinking count should appear for Project Alpha
      await expect(alphaRow.locator('span.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('non-running sessions are excluded from sidebar activity counts', async () => {
    // A session with status 'suspended' must NOT contribute to the idle count
    // even if its activityCache entry says 'idle'.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.sessions.push({
          id: 'sess-suspended-1',
          taskId: 'task-suspended-1',
          projectId: '${PROJECT_A_ID}',
          pid: 4001,
          status: 'suspended',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
        });
        state.activityCache['sess-suspended-1'] = 'idle';
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha has 1 running idle session (from base config) plus 1
      // suspended idle session. Only the running one counts; amber span = "1".
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');
      const idleCountSpan = alphaRow.locator('span.text-attention');
      await expect(idleCountSpan).toBeVisible();
      await expect(idleCountSpan).toContainText('1');

      // No thinking count should appear
      await expect(alphaRow.locator('span.text-active')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('aria-label on counts wrapper surfaces idle and thinking totals', async () => {
    // The outer <span> produced by SidebarActivityCounts carries an aria-label
    // of the form "{N} idle" or "{N} idle, {M} thinking" for screen-reader parity.
    // This test uses a project with 1 idle + 1 thinking session to exercise the
    // compound label path.
    const preConfig = twoProjectPreConfig() + `
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.sessions.push({
          id: 'sess-aria-think-1',
          taskId: 'task-aria-think-1',
          projectId: '${PROJECT_A_ID}',
          pid: 5001,
          status: 'running',
          shell: 'bash',
          cwd: '/mock/project-alpha',
          startedAt: ts,
          exitCode: null,
        });
        state.activityCache['sess-aria-think-1'] = 'thinking';
      });
    `;
    const { browser, page } = await launchWithState(preConfig);

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project Alpha: 1 idle (base) + 1 thinking (added above).
      // SidebarActivityCounts renders idle first then thinking in the label.
      const alphaRow = page.locator('[role="button"]:has-text("Project Alpha")');

      // The outer wrapper span with aria-label is NOT aria-hidden (the inner pairs are).
      // Targeted by its own testid rather than by DOM position: the row carries other
      // aria-labelled controls (the kebab, the Command Terminal indicator), so a
      // positional `[aria-label]` lookup silently re-points whenever the row's layout
      // changes.
      const countsWrapper = alphaRow.locator('[data-testid="sidebar-activity-counts"]');
      await expect(countsWrapper).toBeVisible();
      await expect(countsWrapper).toHaveAttribute('aria-label', /1 idle.*1 thinking|1 thinking.*1 idle/);
    } finally {
      await browser.close();
    }
  });

  test('sessions persist across project switch and reappear when switching back', async () => {
    const { browser, page } = await launchWithState(twoProjectPreConfig());

    try {
      await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });

      // Project A -- alpha-task visible
      await expect(page.locator('button:has-text("alpha-task")')).toBeVisible();

      // Switch to Project B. toBeVisible self-retries - no fixed wait needed.
      await page.locator('[role="button"]:has-text("Project Beta")').click();
      await expect(page.locator('button:has-text("beta-task")')).toBeVisible({ timeout: 3000 });
      await expect(page.locator('button:has-text("alpha-task")')).not.toBeVisible();

      // Switch back to Project A. toBeVisible self-retries - no fixed wait needed.
      await page.locator('[role="button"]:has-text("Project Alpha")').click();

      // Alpha session reappears -- it was not cleared
      await expect(page.locator('button:has-text("alpha-task")')).toBeVisible({ timeout: 3000 });
      await expect(page.locator('button:has-text("beta-task")')).not.toBeVisible();
    } finally {
      await browser.close();
    }
  });
});
