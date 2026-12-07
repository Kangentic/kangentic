/**
 * UI tests for the Browser pill gate in TaskDetailHeader.
 *
 * Verifies:
 * - The pill is shown when browser.enabled !== false and a live session
 *   exists.
 * - The pill is hidden when browser.enabled === false.
 * - Browser and Changes pills are mutually exclusive (toggling one closes
 *   the other -- both panes share the same screen real estate inside the
 *   task detail body).
 *
 * Every test gets its own context and page and boots the app once, so no pill
 * state carries from one test to the next. The browser is Playwright's worker
 * fixture, so neither its launch nor its close is charged to a test or a hook.
 */
import { test, expect, type Page } from '@playwright/test';
import { loadApp } from './helpers';

// No test shares state with another, so CI workers can run them concurrently.
test.describe.configure({ mode: 'parallel' });

test.use({ viewport: { width: 1920, height: 1080 } });

const PROJECT_ID = 'proj-browser-pill';
const TASK_ID = 'task-browser-pill';
const SESSION_ID = 'sess-browser-pill';

function preConfigScript(browserEnabled: boolean): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Browser Pill Test',
        path: '/mock/browser-pill-test',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      state.projectConfigs['/mock/browser-pill-test'] = {
        browser: { enabled: ${browserEnabled ? 'true' : 'false'} },
      };

      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (s, i) {
        var id = 'lane-' + s.name.toLowerCase().replace(/\\s+/g, '-');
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
        cwd: '/mock/browser-pill-test',
        startedAt: ts,
        exitCode: null,
      });

      state.tasks.push({
        id: '${TASK_ID}',
        title: 'Pill Gate Task',
        description: 'Used to drive the Browser pill visibility gate',
        swimlane_id: laneIds['Code Review'],
        position: 0,
        agent: 'claude',
        session_id: '${SESSION_ID}',
        worktree_path: '/mock/worktrees/pill-gate',
        branch_name: 'feature/pill-gate',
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
}

async function openBoard(page: Page, browserEnabled: boolean): Promise<void> {
  await loadApp(page, {
    beforeLoad: async (target) => {
      await target.addInitScript(preConfigScript(browserEnabled));
    },
  });
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
}

async function openTaskDialog(page: Page) {
  const card = page.locator('[data-swimlane-name="Code Review"]').locator('text=Pill Gate Task').first();
  await card.click();
  await page.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 5000 });
}

// ─── browser.enabled = true ────────────────────────────────────────────────

test.describe('Browser pill gate (browser.enabled = true)', () => {
  test.beforeEach(async ({ page }) => {
    await openBoard(page, true);
  });

  test('pill is visible when browser.enabled is true', async ({ page }) => {
    await openTaskDialog(page);
    await expect(page.locator('[data-testid="browser-toggle"]')).toBeVisible();
  });

  test('Browser and Changes are mutually exclusive', async ({ page }) => {
    // Pre-seed a task URL so BrowserPane mounts the active branch
    // (data-testid="browser-pane"); without it we'd hit the empty state
    // (data-testid="browser-empty-state") and the assertions below would
    // need a different selector.
    await page.evaluate(() => {
      window.__mockBrowser?.seedTaskUrl('task-browser-pill', 'http://localhost:5173');
    });

    await openTaskDialog(page);

    const browserPill = page.locator('[data-testid="browser-toggle"]');
    const changesPill = page.locator('[data-testid="changes-toggle"]');

    await expect(browserPill).toBeVisible();
    await expect(changesPill).toBeVisible();

    // Open Changes first. The expand control is present only while the
    // Changes panel is open (split mode), so it doubles as the open signal.
    await changesPill.click();
    await expect(page.locator('[data-testid="changes-expand"]')).toBeVisible();

    // Now open Browser -- closes Changes (mutual exclusion).
    await browserPill.click();
    await expect(page.locator('[data-testid="browser-pane"]')).toBeVisible();
    await expect(page.locator('[data-testid="changes-expand"]')).toBeHidden();

    // Re-open Changes - displaces Browser.
    await changesPill.click();
    await expect(page.locator('[data-testid="changes-expand"]')).toBeVisible();
    // Displacing the Browser pane no longer UNMOUNTS it. `handleToggleChanges`
    // closes it through `toggleBrowserOpen`, which holds (`browserHeldTasks`),
    // so an agent mid-drive is not interrupted by the user reading a diff: the
    // pane moves to its own slot at `opacity: 0` and keeps its guest. Assert the
    // held slot rather than visibility, since Playwright counts an opacity-0
    // element as VISIBLE and `toBeHidden()` here would only pass if the guest
    // had been destroyed, which is the regression this now guards against.
    await expect(page.locator('[data-testid="task-detail-browser-held"]')).toHaveCount(1);
  });
});

// ─── browser.enabled = false ───────────────────────────────────────────────

test.describe('Browser pill gate (browser.enabled = false)', () => {
  test.beforeEach(async ({ page }) => {
    await openBoard(page, false);
  });

  test('pill is hidden when browser.enabled is false', async ({ page }) => {
    await openTaskDialog(page);
    // Both the Changes and Browser pills can render; we only assert Browser
    // is gone. Wait until the dialog has settled before checking absence.
    await expect(page.locator('[data-testid="changes-toggle"]')).toBeVisible();
    await expect(page.locator('[data-testid="browser-toggle"]')).toBeHidden();
  });
});
