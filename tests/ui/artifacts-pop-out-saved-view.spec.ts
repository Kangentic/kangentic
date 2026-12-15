/**
 * Popping a task out of its Artifacts view (#1457) hands the new window the task's saved view.
 *
 * - PopOutTaskButton runs `flushDetailViewSave` BEFORE the open, so a view change made inside the
 *   500 ms save debounce is on the task's row by the time the new window reads it.
 * - PopOutTaskDetailRoot hydrates the saved view first (loadTaskView), so a window opened with no
 *   artifact in its params still opens on the artifact and place the task last saved.
 *
 * Neighbour: artifacts-view.spec.ts ("Open in new window ..."), which pins the params the button
 * sends and the close read-back, not the order of save and open, nor the saved view as the source.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-artifacts-popout-save';
const SAVED_PLACE = { artifactId: 'art-notes', x: 21, y: 43, zoom: 0.75 };

const ARTIFACTS = {
  'task-pop': [
    {
      id: 'art-pricing', taskId: 'task-pop', name: 'Pricing page', kind: 'canvas', original: null,
      versions: [
        { number: 1, savedAt: '2026-12-01T10:00:00.000Z', bytes: 2048 },
        { number: 2, savedAt: '2026-12-02T10:00:00.000Z', bytes: 4096 },
        { number: 3, savedAt: '2026-12-03T10:00:00.000Z', bytes: 8192 },
      ],
      nextVersion: 4, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
    {
      id: 'art-notes', taskId: 'task-pop', name: 'Release notes', kind: 'canvas', original: null,
      versions: [{ number: 1, savedAt: '2026-12-04T10:00:00.000Z', bytes: 1024 }],
      nextVersion: 2, createdAt: '2026-12-04T10:00:00.000Z', updatedAt: '2026-12-04T10:00:00.000Z',
    },
  ],
};

function preConfigScript(taskPatch: Record<string, unknown>): string {
  return `
    window.__mockLocalArtifacts = ${JSON.stringify(ARTIFACTS)};
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Artifacts Pop Out', path: '/mock/artifacts-pop-out', github_url: null,
        default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
      });
      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
      });
      state.sessions.push({
        id: 'sess-pop', taskId: 'task-pop', projectId: '${PROJECT_ID}', pid: 9200, status: 'running',
        shell: 'bash', cwd: '/mock/artifacts-pop-out', startedAt: timestamp, exitCode: null,
      });
      state.tasks.push(Object.assign({
        id: 'task-pop', display_id: 1, title: 'Pop out task', description: '',
        swimlane_id: laneIds['Planning'], position: 0, agent: 'claude', session_id: 'sess-pop',
        worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
        created_at: timestamp, updated_at: timestamp, pr_number: null, pr_url: null, artifacts: [],
      }, ${JSON.stringify(taskPatch)}));
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

const browsers: Browser[] = [];

async function newPage(taskPatch: Record<string, unknown>, extraInitScript = ''): Promise<Page> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript(taskPatch));
  if (extraInitScript) await page.addInitScript(extraInitScript);
  return page;
}

/** The mock has no viewer page: answer its commands, and hold its event poll open. */
async function stubViewer(page: Page): Promise<void> {
  await page.getByTestId('artifact-viewer-webview').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const element = document.querySelector('[data-testid="artifact-viewer-webview"]') as HTMLElement & { executeJavaScript: (code: string) => Promise<unknown>; getWebContentsId: () => number };
    const queued: unknown[] = [];
    let waiter: ((events: unknown[]) => void) | null = null;
    const host = window as unknown as { __pushViewerEvent: (event: unknown) => void };
    host.__pushViewerEvent = (event) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve([event]);
      } else queued.push(event);
    };
    element.getWebContentsId = () => 11;
    element.executeJavaScript = (code) => {
      if (code.includes('.show(')) return Promise.resolve({ ok: true });
      if (!code.includes('.next()')) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        if (queued.length > 0) resolve(queued.splice(0));
        else waiter = resolve;
      });
    };
    element.dispatchEvent(new Event('dom-ready'));
  });
}

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

test.describe('Popping a task out of its Artifacts view', () => {
  test('a view change inside the save debounce is on the task before the window is asked for', async () => {
    // Every save and every open is logged in the order main would see it. The save is held 300 ms so
    // an open that did not wait for it would be logged first.
    const page = await newPage({}, `
      window.__orderLog = [];
      window.__savedBlobs = [];
      var originalSave = window.electronAPI.tasks.setDetailViewState;
      window.electronAPI.tasks.setDetailViewState = function (taskId, state, projectId) {
        window.__orderLog.push('save-start');
        window.__savedBlobs.push(state);
        return new Promise(function (resolve) { setTimeout(resolve, 300); })
          .then(function () { return originalSave(taskId, state, projectId); })
          .then(function () { window.__orderLog.push('save-end'); });
      };
      var originalOpen = window.electronAPI.popOut.open;
      window.electronAPI.popOut.open = function () {
        window.__orderLog.push('open');
        return originalOpen.apply(this, arguments);
      };
    `);
    await gotoVite(page, VITE_URL);
    await page.waitForSelector('text=Kangentic', { timeout: 15000 });
    await page.locator('[data-task-id="task-pop"]').getByText('Pop out task').first().click();
    await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    // Let the toggle and card saves go out, so the log holds only what the view change adds.
    await expect.poll(() => page.evaluate(() => (window as unknown as { __orderLog: string[] }).__orderLog.at(-1)), { timeout: 5000 }).toBe('save-end');
    await page.evaluate(() => { (window as unknown as { __orderLog: string[]; __savedBlobs: unknown[] }).__orderLog.length = 0; (window as unknown as { __savedBlobs: unknown[] }).__savedBlobs.length = 0; });

    await page.evaluate(() => (window as unknown as { __pushViewerEvent: (event: unknown) => void }).__pushViewerEvent({ type: 'view', x: 7, y: 9, zoom: 0.4 }));
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } } }).__zustandStores;
      return stores.session.getState().artifactsPlace['task-pop']?.zoom ?? null;
    })).toBe(0.4);
    await page.getByTestId('pop-out-button-task-detail').click();

    await expect.poll(() => page.evaluate(() => (window as unknown as { __orderLog: string[] }).__orderLog.includes('open')), { timeout: 5000 }).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __orderLog: string[] }).__orderLog)).toEqual(['save-start', 'save-end', 'open']);
    const saved = await page.evaluate(() => (window as unknown as { __savedBlobs: unknown[] }).__savedBlobs);
    expect(JSON.stringify(saved[0])).toContain('"zoom":0.4');
  });

  test('a window opened with no artifact in its params opens on the place the task last saved', async () => {
    const page = await newPage(
      { detail_view_state: JSON.stringify({ artifactsOpen: true, artifactsSelected: 'art-notes', artifactsPlace: SAVED_PLACE }) },
      `window.electronAPI.popOut.descriptor = { kind: 'task-detail', params: { taskId: 'task-pop', projectId: '${PROJECT_ID}', taskDisplayId: 1, taskTitle: 'Pop out task' } };`,
    );
    await gotoVite(page, VITE_URL);
    // Release notes has one version and Pricing page has three, so the chip says which one is open.
    await expect(page.getByTestId('artifact-version-chip')).toContainText('v1', { timeout: 15000 });
    expect(await page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, unknown>; artifactsSelected: Record<string, string>; artifactsOpenTasks: Set<string> } } } }).__zustandStores;
      const state = stores.session.getState();
      return { place: state.artifactsPlace['task-pop'], selected: state.artifactsSelected['task-pop'], open: state.artifactsOpenTasks.has('task-pop') };
    })).toEqual({ place: SAVED_PLACE, selected: 'art-notes', open: true });
  });
});
