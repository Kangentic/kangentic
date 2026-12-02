/**
 * UI test for the Changes panel branch header (PR 1).
 *
 * Verifies that the header surfaces the live branch context returned by
 * git.branchSummary: the current branch name and ahead/behind counts, then the
 * linked PR's pill when the task has one. The last commit is not repeated there:
 * History lists the commits. Uses the headless mock
 * (window.__mockBranchSummary) so no real git repo is needed.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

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

const PROJECT_ID = 'proj-branch-header';
const TASK_ID = 'task-branch-header';
const SESSION_ID = 'sess-branch-header';

const preConfig = `
  window.__mockBranchSummary = {
    currentBranch: 'feature/enhance-changes',
    ahead: 3,
    behind: 1,
    lastCommit: { hash: 'abc1234', subject: 'wire branch summary into header', timestamp: new Date().toISOString() },
  };
  window.__mockGitDiff = {
    files: [
      { path: 'src/index.ts', status: 'M', insertions: 4, deletions: 2, original: 'old', modified: 'new', language: 'typescript' },
    ],
    totalInsertions: 4,
    totalDeletions: 2,
  };

  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'Branch Header Test',
      path: '/mock/branch-header-test',
      github_url: null,
      default_agent: 'claude',
      last_opened: ts,
      created_at: ts,
    });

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
      cwd: '/mock/branch-header-test',
      startedAt: ts,
      exitCode: null,
    });

    state.tasks.push({
      id: '${TASK_ID}',
      title: 'Branch Header Task',
      description: 'Task used for Changes panel branch header test',
      swimlane_id: laneIds['Code Review'],
      position: 0,
      agent: 'claude',
      session_id: '${SESSION_ID}',
      worktree_path: '/mock/worktrees/branch-header',
      branch_name: 'feature/enhance-changes',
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

let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  const result = await launchWithState(preConfig);
  browser = result.browser;
  page = result.page;
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
});

test.afterAll(async () => {
  await browser?.close();
});

test.describe('Changes panel: branch header', () => {
  test('shows branch name and ahead/behind in the shared surface header, and no last commit', async () => {
    const card = page
      .locator('[data-swimlane-name="Code Review"]')
      .locator('text=Branch Header Task')
      .first();
    await card.click();

    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 8000 });

    // Open the Changes panel via the header pill, only if not already open.
    // A previous failed attempt may have left it open; clicking the toggle
    // then would close it, causing the branch-name wait to time out on retry.
    const fileTree = page.locator('[data-testid="changes-file-tree"]');
    if (!(await fileTree.isVisible())) {
      await page.locator('[data-testid="changes-toggle"]').click();
    }

    // In the task-detail embed the branch/commit context lives in the shared
    // detachable-surface header (surface-header-changes), not the file-tree's
    // own BranchHeader: the embed passes showBranchHeader={false} to
    // FileTreePanel to avoid rendering it twice (see ChangesPanel's
    // surfaceHeader and FileTreePanel's showBranchHeader prop). Only the
    // standalone TaskChangesDialog and the command-terminal Changes embed
    // still show BranchHeader inside the file tree.
    const surfaceHeader = page.locator('[data-testid="surface-header-changes"]');
    await surfaceHeader.waitFor({ state: 'visible', timeout: 8000 });

    // Branch name from the mocked branchSummary is visible, scoped to the
    // surface header so this also proves it did NOT render (duplicated)
    // inside the file tree.
    const branchName = surfaceHeader.locator('[data-testid="changes-branch-name"]');
    await expect(branchName).toHaveText('feature/enhance-changes', { timeout: 8000 });
    await expect(page.locator('[data-testid="changes-branch-name"]')).toHaveCount(1);

    // Ahead/behind from the same summary: 3 up, 1 down.
    const aheadBehind = surfaceHeader.locator('[data-testid="changes-ahead-behind"]');
    await expect(aheadBehind).toHaveText(/3\s*1/, { timeout: 3000 });
    // The task has a worktree of its own, so the row names no project folder.
    await expect(page.locator('[data-testid="changes-project-folder"]')).toHaveCount(0);

    // The summary carries a last commit, and the header leaves it out: the
    // History section below already lists it with every other commit.
    await expect(page.locator('[data-testid="changes-last-commit"]')).toHaveCount(0);
    await expect(surfaceHeader).not.toContainText('wire branch summary into header');

    // The file tree has no branch/commit content to size around in this
    // embed (it lives in the full-width surface header instead), so the tree
    // stays at its default width.
    await expect.poll(async () => (await fileTree.boundingBox())!.width, { timeout: 5000 }).toBeLessThan(240);

    // No PR is linked on this task, so the rail shows no Pull request section.
    await expect(page.locator('[data-testid="changes-pr-section"]')).toHaveCount(0);

    // Close panel + dialog so state does not leak to other tests.
    await page.locator('[data-testid="changes-toggle"]').click();
    await page.keyboard.press('Control+Shift+W');
    await expect(dialog).not.toBeVisible({ timeout: 8000 });
  });
});

// ─── No linked-PR chip in the surface header ────────────────────────────────

const PR_PROJECT_ID = 'proj-branch-header-pr';
const PR_TASK_ID = 'task-branch-header-pr';
const PR_SESSION_ID = 'sess-branch-header-pr';
const PR_URL = 'https://github.com/example/example/pull/77';
// PR_URL is seeded on the task so the task header has a PR to show.

const prPreConfig = `
  window.__mockBranchSummary = {
    currentBranch: 'feature/pr-chip',
    ahead: 1,
    behind: 0,
    lastCommit: { hash: 'def5678', subject: 'chip fixture commit', timestamp: new Date().toISOString() },
  };

  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PR_PROJECT_ID}',
      name: 'Branch Header PR Test',
      path: '/mock/branch-header-pr-test',
      github_url: null,
      default_agent: 'claude',
      last_opened: ts,
      created_at: ts,
    });

    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });

    state.sessions.push({
      id: '${PR_SESSION_ID}',
      taskId: '${PR_TASK_ID}',
      projectId: '${PR_PROJECT_ID}',
      pid: 9996,
      status: 'running',
      shell: 'bash',
      cwd: '/mock/branch-header-pr-test',
      startedAt: ts,
      exitCode: null,
    });

    state.tasks.push({
      id: '${PR_TASK_ID}',
      title: 'Branch Header PR Task',
      description: '',
      swimlane_id: laneIds['Code Review'],
      position: 0,
      agent: 'claude',
      session_id: '${PR_SESSION_ID}',
      worktree_path: '/mock/worktrees/branch-header-pr',
      branch_name: 'feature/pr-chip',
      pr_number: 77,
      pr_url: '${PR_URL}',
      pr_state: 'open',
      base_branch: 'main',
      archived_at: null,
      created_at: ts,
      updated_at: ts,
    });

    return { currentProjectId: '${PR_PROJECT_ID}' };
  });
`;

test.describe('Changes panel: linked PR', () => {
  let prBrowser: Browser;
  let prPage: Page;

  test.beforeAll(async () => {
    const result = await launchWithState(prPreConfig);
    prBrowser = result.browser;
    prPage = result.page;
    await prPage.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
  });

  test.afterAll(async () => {
    await prBrowser?.close();
  });

  test('a linked PR shows once, as the rail\'s Pull request section, and never as a pill in the Changes header', async () => {
    const card = prPage
      .locator('[data-swimlane-name="Code Review"]')
      .locator('text=Branch Header PR Task')
      .first();
    await card.click();

    const dialog = prPage.locator('[data-testid="task-detail-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 8000 });

    const fileTree = prPage.locator('[data-testid="changes-file-tree"]');
    if (!(await fileTree.isVisible())) {
      await prPage.locator('[data-testid="changes-toggle"]').click();
    }

    const surfaceHeader = prPage.locator('[data-testid="surface-header-changes"]');
    await surfaceHeader.waitFor({ state: 'visible', timeout: 8000 });

    // The branch context has loaded, so a missing pill is a decision, not a race.
    await expect(surfaceHeader.locator('[data-testid="changes-branch-name"]')).toHaveText('feature/pr-chip', { timeout: 8000 });
    // The header names the branch and stops there: the PR lives in the rail's
    // Pull request section, whose own button opens it.
    await expect(prPage.locator('[data-testid="changes-pr-section"]')).toHaveCount(1);
    await expect(prPage.locator('[data-testid="changes-pr-open"]')).toBeVisible();
    // Any PR control stamps data-pr-state (the pill and the open button both
    // do), so this holds whatever test id a pill in the header would carry.
    await expect(surfaceHeader.locator('[data-pr-state]')).toHaveCount(0);

    await prPage.locator('[data-testid="changes-toggle"]').click();
    await prPage.keyboard.press('Control+Shift+W');
    await expect(dialog).not.toBeVisible({ timeout: 8000 });
  });
});
