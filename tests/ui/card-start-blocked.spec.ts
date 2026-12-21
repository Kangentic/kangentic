/**
 * A start that never reached an agent says so on its card, in a warning tone in
 * place of "Paused", with the reason in the hover tip. A plain pause reads as a
 * choice, so three tasks that never ran looked like tasks with no terminal.
 *
 * UI-tier: what only a browser proves is the visible footer and its tip. Where the
 * reason comes from is pinned in `session-queue-folder-recheck.test.ts` and
 * `session-idle-timeout.test.ts`.
 *
 * Red-green: drop the `startBlockedReason` pass in `PendingFooter` and every
 * reason reads "Paused".
 *
 * The same board also tells an idle pause from a held one (#1104): the idle
 * timeout's pause reads "Paused while idle", a held pause keeps "Paused", and
 * the task window says which under its Resume button. A blocked start keeps its
 * own words even when the idle timeout paused it. Red-green: drop the `'auto'`
 * branch in `PendingFooter` and the idle card reads "Paused".
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-start-blocked';

const ROWS = [
  { taskId: 'task-worktree', status: 'suspended', reason: 'worktree-missing', exitCode: null, pausedBy: 'auto' },
  { taskId: 'task-taken', status: 'suspended', reason: 'worktree-taken', exitCode: null, pausedBy: 'system' },
  { taskId: 'task-folder', status: 'suspended', reason: 'folder-missing', exitCode: null, pausedBy: null },
  { taskId: 'task-never', status: 'suspended', reason: 'never-started', exitCode: null, pausedBy: null },
  { taskId: 'task-spawn', status: 'exited', reason: 'spawn-failed', exitCode: -1, pausedBy: null },
  { taskId: 'task-prompt', status: 'suspended', reason: 'prompt-too-long', exitCode: null, pausedBy: null },
  { taskId: 'task-shim', status: 'suspended', reason: 'shim-unreadable', exitCode: null, pausedBy: null },
  { taskId: 'task-host-live', status: 'exited', reason: 'host-terminal-live', exitCode: -1, pausedBy: null },
  { taskId: 'task-paused', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'user' },
  { taskId: 'task-idle', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'auto' },
  { taskId: 'task-resume-hang', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'user' },
  { taskId: 'task-resume-fail', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'user' },
  { taskId: 'task-system', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'system' },
  { taskId: 'task-lowmem', status: 'suspended', reason: undefined, exitCode: null, pausedBy: 'low_memory' },
];

const preConfig = (cardDensity: string) => `
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    Object.assign(state.config, { cardDensity: '${cardDensity}' });
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Start Blocked', path: '/mock/start-blocked', github_url: null,
      default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
    });
    var planningId = null;
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      var laneId = 'lane-sb-' + index;
      if (swimlane.name === 'Planning') planningId = laneId;
      state.swimlanes.push(Object.assign({}, swimlane, { id: laneId, position: index, created_at: timestamp }));
    });
    ${JSON.stringify(ROWS)}.forEach(function (row, index) {
      state.tasks.push({
        id: row.taskId, display_id: 1000 + index, title: 'Card ' + row.taskId, description: 'A task', swimlane_id: planningId,
        position: index, agent: 'claude', session_id: null, worktree_path: null, branch_name: null, pr_number: null,
        pr_url: null, base_branch: 'main', use_worktree: 1, labels: [], priority: 0, attachment_count: 0, archived_at: null,
        created_at: timestamp, updated_at: timestamp,
      });
      state.sessions.push({
        id: 'session-' + row.taskId, taskId: row.taskId, projectId: '${PROJECT_ID}', pid: null, status: row.status, shell: 'bash',
        cwd: '/mock/start-blocked', startedAt: timestamp, exitCode: row.exitCode, resuming: false, agentSessionId: null,
        startBlockedReason: row.reason, suspendedBy: row.pausedBy,
      });
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

async function launch(cardDensity = 'default'): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig(cardDensity));
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="Planning"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

function footerOf(page: Page, taskId: string) {
  return page.locator(`[data-task-id="${taskId}"]`).locator('[data-testid="status-bar"]');
}

interface StoreWindow {
  __zustandStores: {
    session: { getState(): { setDetailTaskId(taskId: string): void } };
    window: { getState(): { windows: Record<string, { id: string; anchor: string }> } };
  };
}

/** Open a task's window the way a card click does, and return its frame. */
async function openTaskWindow(page: Page, taskId: string) {
  await page.evaluate((id) => {
    (window as unknown as StoreWindow).__zustandStores.session.getState().setDetailTaskId(id);
  }, taskId);
  let windowId: string | null = null;
  await expect.poll(async () => {
    windowId = await page.evaluate((anchorId) => {
      const windows = (window as unknown as StoreWindow).__zustandStores.window.getState().windows;
      return Object.values(windows).find((candidate) => candidate.anchor === anchorId)?.id ?? null;
    }, taskId);
    return windowId;
  }, { timeout: 5000 }).not.toBeNull();
  const frame = page.locator(`[data-testid="window-frame-${windowId}"]`);
  await frame.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 5000 });
  await expect(frame.locator('button:has-text("Resume session")')).toBeVisible();
  return frame;
}

test.describe('A start that never reached an agent', () => {
  test('says so in place of Paused, with the reason in its tip', async () => {
    const { browser, page } = await launch();
    try {
      await test.step('says so in place of Paused, with the reason in its tip', async () => {
        for (const [taskId, label, tip] of [
          ['task-worktree', 'Worktree missing', 'Its worktree folder is gone. Resume makes it again from the branch.'],
          ['task-taken', 'Worktree taken', 'Another installation\'s task uses its folder. Move it to To Do for a new one.'],
          ['task-folder', 'Folder missing', 'The folder this agent starts in is gone.'],
          ['task-never', 'Didn\'t start', 'The agent never reported that it started.'],
          ['task-spawn', 'Didn\'t start', 'The terminal could not start. Its window shows why.'],
          ['task-prompt', 'Didn\'t start', 'Its prompt is too long for this agent to start with.'],
          ['task-shim', 'Didn\'t start', 'Its launcher could not be read, so it could not start safely from this shell.'],
          ['task-host-live', 'Didn\'t start', 'A terminal for this task is still running on its host.'],
        ]) {
          const footer = footerOf(page, taskId);
          await expect(footer).toHaveText(label);
          await footer.getByText(label).hover();
          await expect(page.getByRole('tooltip')).toHaveText(tip);
          await page.mouse.move(0, 0);
          await expect(page.getByRole('tooltip')).toHaveCount(0);
        }
      });

      await test.step('a plain pause still reads Paused, in the quiet tone', async () => {
        const paused = footerOf(page, 'task-paused');
        await expect(paused).toHaveText('Paused');
        await expect(paused.locator('span.text-fg-faint')).toHaveCount(1);
        await expect(footerOf(page, 'task-never').locator('span.text-warning')).toHaveCount(1);
      });

      await test.step('an idle pause says so, in the same quiet tone', async () => {
        const idle = footerOf(page, 'task-idle');
        await expect(idle).toHaveText('Paused while idle');
        await expect(idle.locator('span.text-fg-faint')).toHaveCount(1);
      });

      await test.step('the task window says who paused it under Resume', async () => {
        const held = await openTaskWindow(page, 'task-paused');
        await expect(held.getByTestId('task-detail-pause-note')).toHaveText('Stays paused until resumed.');
        const idle = await openTaskWindow(page, 'task-idle');
        await expect(idle.getByTestId('task-detail-pause-note')).toHaveText('Paused while idle.');
      });

      // The note goes while the Resume is in flight and after it failed. Red-green:
      // drop `!toggling` / `!resumeFailed` from the note's guard and each step fails.
      await test.step('no pause note while the Resume is in flight', async () => {
        const hanging = await openTaskWindow(page, 'task-resume-hang');
        await expect(hanging.getByTestId('task-detail-pause-note')).toHaveText('Stays paused until resumed.');
        await page.evaluate(() => {
          (window as unknown as { electronAPI: { sessions: { resume: () => Promise<never> } } })
            .electronAPI.sessions.resume = () => new Promise<never>(() => {});
        });
        await hanging.locator('button:has-text("Resume session")').click();
        await expect(hanging.locator('button:has-text("Resuming agent...")')).toBeVisible();
        await expect(hanging.getByTestId('task-detail-pause-note')).toHaveCount(0);
      });

      await test.step('no pause note after a Resume that failed', async () => {
        const failing = await openTaskWindow(page, 'task-resume-fail');
        await expect(failing.getByTestId('task-detail-pause-note')).toHaveText('Stays paused until resumed.');
        await page.evaluate(() => {
          (window as unknown as { electronAPI: { sessions: { resume: () => Promise<never> } } })
            .electronAPI.sessions.resume = () => Promise.reject(new Error('mock resume failed'));
        });
        await failing.locator('button:has-text("Resume session")').click();
        await expect(failing.locator('button:has-text("Reset session")')).toBeVisible();
        await expect(failing.getByTestId('task-detail-pause-note')).toHaveCount(0);
      });

      // Red-green: drop the 'low_memory' clause and it has no note; drop the
      // `suspendedBy` guard's else-branch shape (note for any value) and 'system' gets one.
      await test.step('a low-memory pause is held like the user\'s, and a system pause says nothing', async () => {
        await expect(footerOf(page, 'task-lowmem')).toHaveText('Paused');
        await expect(footerOf(page, 'task-system')).toHaveText('Paused');
        const lowMemory = await openTaskWindow(page, 'task-lowmem');
        await expect(lowMemory.getByTestId('task-detail-pause-note')).toHaveText('Stays paused until resumed.');
        const system = await openTaskWindow(page, 'task-system');
        await expect(system.getByTestId('task-detail-pause-note')).toHaveCount(0);
      });

      await test.step('a blocked start keeps its own words, even when the idle timeout paused it', async () => {
        const blocked = await openTaskWindow(page, 'task-worktree');
        await expect(blocked.getByTestId('task-detail-pause-note')).toHaveCount(0);
      });
    } finally {
      await browser.close();
    }
  });

  test('a compact card, which has no footer, says it under the title', async () => {
    const { browser, page } = await launch('compact');
    try {
      await expect(page.locator('[data-task-id="task-worktree"]').getByTestId('task-card-start-blocked-line')).toHaveText('Worktree missing');
      await expect(page.locator('[data-task-id="task-paused"]').getByTestId('task-card-start-blocked-line')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});
