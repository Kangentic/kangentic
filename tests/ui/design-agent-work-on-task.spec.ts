/**
 * A task's Design agent working shows on the task (#1457). While the task's own agent has ended its
 * turn and its Design agent still works, the board card reads as working
 * (`shownActivitySessionId`), the own agent's idle raises no "Agent finished" toast, and the Design
 * agent starting a turn raises none either. When the Design agent goes idle with the own agent still
 * idle, the toast for the OWN agent shows, once (`idleToastSubject`, App.tsx's onActivity handler).
 *
 * `window.__mockFireActivity` stands in for main's SESSION_ACTIVITY broadcast, so every state
 * arrives through the app's real push handler. The card's mark is the observable for what the
 * board shows. Both parts boot one seed, so they are steps of one test.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, toastCountRightNow, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-design-work';
const TASK_ID = 'task-design-work';
const OWN_SESSION = 'sess-design-work-own';
const DESIGN_SESSION = 'sess-design-work-design';
const TASK_TITLE = 'Draw the pricing page';

const browsers: Browser[] = [];

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

test.describe('The Design agent at work on a task', () => {
  test('the card shows it working, the own agent finishing raises no toast until the Design agent stops', async () => {
    test.setTimeout(45_000);
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const page: Page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(`
      window.__mockPreConfigure(function (state) {
        var ts = new Date().toISOString();
        state.projects.push({
          id: '${PROJECT_ID}', name: 'Design Work', path: '/mock/design-work', github_url: null,
          default_agent: 'claude', last_opened: ts, created_at: ts,
        });
        var laneIds = {};
        state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
          var id = 'lane-dw-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
          laneIds[lane.name] = id;
          state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: ts }));
        });
        state.sessions.push({
          id: '${OWN_SESSION}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}', pid: 9400, status: 'running',
          shell: 'bash', cwd: '/mock/design-work', startedAt: ts, exitCode: null,
        });
        state.sessions.push({
          id: '${DESIGN_SESSION}', taskId: 'design-agent-for-work', projectId: '${PROJECT_ID}', pid: 9401, status: 'running',
          shell: 'bash', cwd: '/mock/design-work', startedAt: ts, exitCode: null, transient: true,
          designAgentFor: '${TASK_ID}',
        });
        state.tasks.push({
          id: '${TASK_ID}', display_id: 1, title: '${TASK_TITLE}', description: '',
          swimlane_id: laneIds['Code Review'], position: 0, agent: 'claude', session_id: '${OWN_SESSION}',
          worktree_path: null, branch_name: null, pr_number: null, pr_url: null, base_branch: null,
          use_worktree: 0, labels: [], priority: 0, attachment_count: 0, archived_at: null,
          created_at: ts, updated_at: ts,
        });
        return { currentProjectId: '${PROJECT_ID}' };
      });
    `);
    await gotoVite(page, VITE_URL);
    await page.waitForSelector('text=Kangentic', { timeout: 15000 });
    await page.locator(`[data-task-id="${TASK_ID}"]`).waitFor({ state: 'visible', timeout: 10000 });
    // The replica holds both sessions before a push is read against it.
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { sessions: unknown[] } } } }).__zustandStores;
      return stores.session.getState().sessions.length;
    })).toBe(2);
    // A minute, so a toast that should not exist cannot dismiss itself and a real one stays to be read.
    await page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: { notifications: { toasts: object } } }) => object) => void } } }).__zustandStores;
      stores.config.setState((state) => ({
        config: { ...state.config, notifications: { ...state.config.notifications, toasts: { ...state.config.notifications.toasts, durationSeconds: 60 } } },
      }));
    });

    /**
     * Pushes an activity and settles once the app has drawn it. The push handler writes the state
     * and raises its toast in one call, so a toast it raises is on screen two frames later.
     */
    const fire = async (sessionId: string, activity: 'thinking' | 'idle') => {
      await push(sessionId, activity);
      await expect.poll(() => page.evaluate((id) => {
        const stores = (window as unknown as { __zustandStores: { session: { getState: () => { sessionActivity: Record<string, string> } } } }).__zustandStores;
        return stores.session.getState().sessionActivity[id];
      }, sessionId)).toBe(activity);
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
    };
    const push = (sessionId: string, activity: 'thinking' | 'idle') => page.evaluate(({ id, activityState, projectId, taskId }) => {
      const send = (window as unknown as { __mockFireActivity: (id: string, state: string, reason: unknown, projectId: string, taskId: string) => void }).__mockFireActivity;
      send(id, activityState, { kind: activityState, since: Date.now() }, projectId, taskId);
    }, { id: sessionId, activityState: activity, projectId: PROJECT_ID, taskId: sessionId === DESIGN_SESSION ? 'design-agent-for-work' : TASK_ID });
    const card = page.locator(`[data-task-id="${TASK_ID}"]`);
    const finished = () => toastCountRightNow(page, 'Agent finished');
    const expectNoToast = async () => expect(await toastCountRightNow(page)).toBe(0);

    await test.step('the own agent works, and the card says so', async () => {
      await fire(OWN_SESSION, 'thinking');
      await expect(card.locator('[data-mark="agent-working"]')).toBeVisible();
    });

    await test.step('the Design agent starting a turn raises no toast', async () => {
      await fire(DESIGN_SESSION, 'thinking');
      await expectNoToast();
    });

    await test.step('the own agent going idle while the Design agent works raises no toast, and the card still reads as working', async () => {
      await fire(OWN_SESSION, 'idle');
      await expectNoToast();
      await expect(card.locator('[data-mark="agent-working"]')).toBeVisible();
      await expect(card.locator('[data-mark="agent-idle"]')).toHaveCount(0);
      // The Design agent pushing again as it works ends no wait either.
      await fire(DESIGN_SESSION, 'thinking');
      await expectNoToast();
    });

    await test.step('the Design agent going idle shows the own agent finished, once, and the card reads idle', async () => {
      await fire(DESIGN_SESSION, 'idle');
      await expect.poll(finished).toBe(1);
      await expect(page.getByTestId('toast').filter({ hasText: 'Agent finished' })).toContainText(TASK_TITLE);
      await expect(card.locator('[data-mark="agent-idle"]')).toBeVisible();
      await expect(card.locator('[data-mark="agent-working"]')).toHaveCount(0);
      // A later push from the Design agent raises it no second time.
      await fire(DESIGN_SESSION, 'thinking');
      expect(await finished()).toBe(1);
    });
  });
});
