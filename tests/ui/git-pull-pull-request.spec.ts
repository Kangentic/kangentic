/**
 * Pull from pull request and the fork push gate, as the task window's Actions menu
 * shows them: Pull waits on uncommitted changes, a fork whose owner allows no
 * maintainer edits turns Push off, and a failed pull toasts "Couldn't pull". The
 * logic behind each reason is in useGitActions.tsx; the git itself is unit-tested
 * on real repositories (git-actions.test.ts).
 */
import { test, expect, type Page, type Locator } from '@playwright/test';
import { chromium, type Browser } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, VITE_URL } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const PROJECT_ID = 'proj-pull';
const SESSION_ID = 'sess-pull';

const FORK_PR = {
  pr_number: 5, pr_url: 'https://github.com/example/repo/pull/5', pr_state: 'open', pr_merge_readiness: 'pending',
  pr_head_sha: 'a'.repeat(40), pr_head_branch: 'contrib', pr_head_repository: 'contributor/repo', pr_maintainer_can_push: 0, pr_head_local_sha: null,
};
const FORK_STATE = { pushTarget: 'contrib', pushRepository: 'contributor/repo', canCreatePullRequest: false, pullRequestAhead: true };

function preConfig(workState: Record<string, unknown>): string {
  return `
    window.__mockGitWorkState = ${JSON.stringify(workState)};
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({ id: '${PROJECT_ID}', name: 'Pull', path: '/mock/pull', github_url: null, default_agent: 'claude', default_model: null, default_effort: null, group_id: null, position: 0, last_opened: ts, created_at: ts });
      state.DEFAULT_SWIMLANES.forEach(function (s, i) {
        state.swimlanes.push(Object.assign({}, s, { id: 'lane-' + s.name.toLowerCase().replace(/\\s+/g, '-'), position: i, created_at: ts }));
      });
      var lane = state.swimlanes.find(function (l) { return l.name === 'Executing'; }) || state.swimlanes[2];
      state.tasks.push(Object.assign({
        id: 'task-pull', title: 'Pull a fork', description: 'Body', swimlane_id: lane.id, position: 0, agent: 'claude', session_id: '${SESSION_ID}',
        worktree_path: '/mock/pull/.kangentic/worktrees/9', branch_name: 'task-branch', base_branch: null, use_worktree: 1, pushed_branch: null,
        labels: [], priority: 0, attachment_count: 0, archived_at: null, created_at: ts, updated_at: ts, display_id: 9,
      }, ${JSON.stringify(FORK_PR)}));
      state.sessions.push({ id: '${SESSION_ID}', taskId: 'task-pull', projectId: '${PROJECT_ID}', pid: 1, status: 'exited', shell: 'bash', cwd: '/mock/pull/.kangentic/worktrees/9', startedAt: ts, exitCode: null, resuming: false });
      state.activityCache['${SESSION_ID}'] = 'idle';
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

let browser: Browser;
test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
});
test.afterAll(async () => { await browser.close(); });

async function boot(workState: Record<string, unknown>): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig(workState));
  await gotoVite(page, VITE_URL);
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  return page;
}

async function openActionsMenu(page: Page): Promise<Locator> {
  await page.locator('text=Pull a fork').first().click();
  const dialog = page.getByTestId('task-detail-dialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: 'Actions' }).click();
  const menu = page.getByRole('menu');
  await menu.waitFor({ state: 'visible' });
  return menu;
}

test('the menu turns Pull off with uncommitted changes and Push off for a fork that allows no edits', async () => {
  const page = await boot({ ...FORK_STATE, uncommittedFileCount: 2, unpushedCommitCount: 1, pushBlockedBy: 'contributor' });
  const menu = await openActionsMenu(page);

  await test.step('Pull names the uncommitted changes', async () => {
    const pull = menu.getByTestId('kebab-git-pull-pull-request');
    await expect(pull).toBeDisabled();
    await expect(pull).toHaveAccessibleDescription('Commit or discard the changes first');
  });

  await test.step('Push is off and names the fork owner', async () => {
    const push = menu.getByTestId('kebab-git-push');
    await expect(push).toBeDisabled();
    await expect(push).toHaveAccessibleDescription('contributor does not allow edits by maintainers');
  });
  await page.context().close();
});

test('a failed pull toasts "Couldn\'t pull" with the host\'s reason', async () => {
  const page = await boot({ ...FORK_STATE });
  const menu = await openActionsMenu(page);
  await page.evaluate(() => {
    (window as unknown as { __mockGitActionResult: unknown }).__mockGitActionResult = {
      outcome: 'failed', step: 'pull', message: 'The branch has diverged',
    };
  });
  const pull = menu.getByTestId('kebab-git-pull-pull-request');
  await expect(pull).toBeEnabled();
  await pull.click();
  const toast = page.getByTestId('toast').filter({ hasText: "Couldn't pull" });
  await expect(toast.getByTestId('toast-title')).toHaveText("Couldn't pull");
  await expect(toast.getByTestId('toast-body')).toContainText('The branch has diverged');
  await page.context().close();
});
