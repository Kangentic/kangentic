/**
 * The task window's shell pane (#1302), in a browser over the mock bridge.
 *
 * What only a browser proves here: the header pill and the kebab item drive a
 * real pane, the shell shares the right half with Changes (one at a time), its
 * Expand and Collapse change the layout, Ctrl+Shift+T reaches it through the
 * keybinding registry, and the pane closes when the shell's session is removed,
 * which is how `exit` closes it on the desktop. The store logic behind it is
 * the unit tier's (shell-pane-slice.test.ts); the real PTY is the E2E tier's.
 *
 * One boot, one step per behavior: every step reads the same seed.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-shell-pane';
const TASK_ID = 'task-shell-pane';
const SESSION_ID = 'sess-shell-pane-agent';

function preConfigScript(): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Shell Pane Test',
        path: '/mock/shell-pane-test',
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
        cwd: '/mock/worktrees/shell-pane',
        startedAt: ts,
        exitCode: null,
      });
      state.tasks.push({
        id: '${TASK_ID}',
        title: 'Shell Pane Task',
        description: 'Drives the shell pane',
        swimlane_id: laneIds['Code Review'],
        position: 0,
        agent: 'claude',
        session_id: '${SESSION_ID}',
        worktree_path: '/mock/worktrees/shell-pane',
        branch_name: 'feature/shell-pane',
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

let browser: Browser;
let page: Page;

/** The session ids the renderer last told main to stream terminal output for. */
function lastFocusedSessionIds(): Promise<string[]> {
  return page.evaluate(() => {
    const mockWindow = window as unknown as { electronAPI: { sessions: { __setFocusedCalls: string[][] } } };
    return mockWindow.electronAPI.sessions.__setFocusedCalls.at(-1) ?? [];
  });
}

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript());
});

test.afterAll(async () => {
  await browser?.close();
});

test('the shell pane opens, shares the side, expands, and closes when its shell ends', async () => {
  // One boot walks six behaviors, so it gets the room six tests would.
  test.setTimeout(60000);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').locator('text=Shell Pane Task').first().click();
  await page.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 5000 });

  const shellPill = page.locator('[data-testid="shell-toggle"]');
  const changesPill = page.locator('[data-testid="changes-toggle"]');
  const shellPane = page.locator('[data-testid="shell-pane"]');

  let firstShellId: string | null = null;

  await test.step('the pill starts a shell and shows it beside the agent', async () => {
    await expect(shellPill).toBeVisible();
    // The status bar counts agents, and a shell runs none.
    const sessionCount = page.getByTestId('session-count');
    await expect(sessionCount).toHaveText(/1 agent\b/);
    await shellPill.click();
    await expect(shellPane).toBeVisible();
    await expect(shellPane.getByTestId('shell-cwd')).toHaveText('/mock/worktrees/shell-pane');
    await expect(sessionCount).toHaveText(/1 agent\b/);
    firstShellId = await shellPane.getAttribute('data-session-id');
    expect(firstShellId).toBeTruthy();
    // The shell is its own session, never the task's agent.
    expect(firstShellId).not.toBe(SESSION_ID);
    // With a running agent the shell takes the split row's right panel.
    await expect(page.locator('[data-testid="task-detail-right-panel"]').locator('[data-testid="shell-pane"]')).toBeVisible();
    // Main streams output only for focused sessions: both terminals are on screen.
    await expect.poll(lastFocusedSessionIds).toEqual(expect.arrayContaining([SESSION_ID, firstShellId]));
  });

  await test.step('Changes and the shell take turns on the side, and the shell keeps running', async () => {
    await changesPill.click();
    await expect(page.locator('[data-testid="changes-expand"]')).toBeVisible();
    await expect(shellPane).toHaveCount(0);
    await shellPill.click();
    await expect(shellPane).toBeVisible();
    await expect(page.locator('[data-testid="changes-expand"]')).toHaveCount(0);
    // Hiding is not ending: the same shell comes back.
    await expect(shellPane).toHaveAttribute('data-session-id', firstShellId ?? '');
  });

  await test.step('Expand gives the shell the window, and Collapse puts it back', async () => {
    await page.locator('[data-testid="shell-expand"]').click();
    await expect(page.locator('[data-testid="shell-collapse"]')).toBeVisible();
    await expect(page.locator('[data-testid="shell-expand"]')).toHaveCount(0);
    await page.locator('[data-testid="shell-collapse"]').click();
    await expect(page.locator('[data-testid="shell-expand"]')).toBeVisible();
  });

  await test.step('the kebab item says Hide while the shell shows, and hides it', async () => {
    await page.locator('[data-testid="task-detail-dialog"]').getByRole('button', { name: 'Actions', exact: true }).click();
    const kebabShell = page.locator('[data-testid="kebab-toggle-shell"]');
    await expect(kebabShell).toHaveText(/Hide shell/);
    await kebabShell.click();
    await expect(shellPane).toHaveCount(0);
    // A hidden shell stops streaming; the agent beside it does not.
    await expect.poll(lastFocusedSessionIds).not.toContain(firstShellId);
    expect(await lastFocusedSessionIds()).toContain(SESSION_ID);
  });

  await test.step('Ctrl+Shift+T (Cmd on macOS) shows it again', async () => {
    // The window still has focus from the kebab click: no click needed first.
    await page.keyboard.press('ControlOrMeta+Shift+T');
    await expect(shellPane).toBeVisible();
    await expect(shellPane).toHaveAttribute('data-session-id', firstShellId ?? '');
  });

  await test.step('the shell ending closes the pane, and the next Show starts a new shell', async () => {
    await page.evaluate((shellId) => {
      (window as unknown as { __mockShellExit: (sessionId: string) => void }).__mockShellExit(shellId);
    }, firstShellId ?? '');
    await expect(shellPane).toHaveCount(0);
    await expect(page.locator('[data-testid="task-detail-right-panel"]')).toHaveCount(0);
    await shellPill.click();
    await expect(shellPane).toBeVisible();
    await expect(shellPane).not.toHaveAttribute('data-session-id', firstShellId ?? '');
  });
});
