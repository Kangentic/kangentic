/**
 * UI test for the Changes panel's inline error when the FIRST diff load is refused.
 *
 * Electron delivers a rejected invoke as an Error whose message carries its own
 * decoration ("Error invoking remote method '<channel>': <Name>: <sentence>").
 * When the project folder is missing, main refuses with a plain sentence. The
 * panel must show that sentence alone (it goes through describeIpcError), not
 * the channel name or the error class. See ChangesPanel.tsx fetchFiles.
 *
 * Tier: UI. The visible text of the inline error is the behavior; no PTY or
 * real git is needed. The spec overrides `git.diffFiles` on the mock after boot.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const RUN_ID = Date.now();
const PROJECT_ID = `proj-missing-folder-${RUN_ID}`;
const TASK_ID = `task-missing-folder-${RUN_ID}`;
const SESSION_ID = `sess-missing-folder-${RUN_ID}`;

const MISSING_FOLDER_SENTENCE = 'The project folder is missing. It was moved, deleted, or is on a drive that is not connected.';
const ELECTRON_DECORATED_MESSAGE = `Error invoking remote method 'git:diffFiles': RefusalError: ${MISSING_FOLDER_SENTENCE}`;

async function launchWithTask(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();

  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(`
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Missing Folder Test ${RUN_ID}',
        path: '/mock/missing-folder-${RUN_ID}',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      var executingLaneId = null;
      state.DEFAULT_SWIMLANES.forEach(function (template, index) {
        var laneId = 'lane-missing-folder-' + template.name.toLowerCase().replace(/\\s+/g, '-') + '-${RUN_ID}';
        if (template.name === 'Executing') executingLaneId = laneId;
        state.swimlanes.push(Object.assign({}, template, {
          id: laneId,
          position: index,
          created_at: ts,
        }));
      });

      state.sessions.push({
        id: '${SESSION_ID}',
        taskId: '${TASK_ID}',
        projectId: '${PROJECT_ID}',
        pid: null,
        status: 'suspended',
        shell: 'bash',
        cwd: '/mock/missing-folder-${RUN_ID}',
        startedAt: ts,
        exitCode: null,
        resuming: false,
      });

      state.tasks.push({
        id: '${TASK_ID}',
        title: 'Missing Folder Task ${RUN_ID}',
        description: 'Changes panel first load is refused',
        swimlane_id: executingLaneId,
        position: 0,
        agent: 'claude',
        session_id: null,
        worktree_path: null,
        branch_name: null,
        pr_number: null,
        pr_url: null,
        base_branch: null,
        labels: [],
        priority: 0,
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });

      return { currentProjectId: '${PROJECT_ID}' };
    });
  `);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Executing"]').waitFor({ state: 'visible', timeout: 10000 });

  // Keep the session suspended so the dialog renders Changes without a live terminal.
  await page.evaluate(() => {
    window.electronAPI.sessions.reconcile = async function () {
      return null;
    };
  });

  return { browser, page };
}

test.describe('ChangesPanel - refused first load', () => {
  let browser: Browser;
  let page: Page;

  test.beforeAll(async () => {
    ({ browser, page } = await launchWithTask());
  });

  test.afterAll(async () => {
    await browser?.close();
  });

  test('shows main\'s sentence without Electron\'s invoke decoration', async () => {
    // Reject exactly as Electron delivers a refused invoke to the renderer.
    await page.evaluate((message) => {
      window.electronAPI.git.diffFiles = async function () {
        throw new Error(message);
      };
    }, ELECTRON_DECORATED_MESSAGE);

    const card = page.locator(`[data-task-id="${TASK_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 8000 });
    await card.click();
    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 8000 });

    const changesToggle = page.locator('[data-testid="changes-toggle"]');
    await changesToggle.waitFor({ state: 'visible', timeout: 8000 });
    await changesToggle.click();

    const inlineError = dialog.locator('span.text-red-400').filter({ hasText: 'project folder is missing' });
    await expect(inlineError).toBeVisible({ timeout: 8000 });
    await expect(inlineError).toHaveText(MISSING_FOLDER_SENTENCE);

    const shownText = (await inlineError.textContent()) ?? '';
    expect(shownText).not.toContain('Error invoking remote method');
    expect(shownText).not.toContain('git:diffFiles');
    expect(shownText).not.toContain('RefusalError');
  });
});
