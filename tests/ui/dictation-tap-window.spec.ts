/**
 * #1401. The push-to-talk tap window on a mouse button, and the page back step a
 * guest-forwarded tap takes.
 *
 * What a user loses if these go: a back tap that typed half a sentence into the
 * field they were in, a hold that shows no chip and types nothing once the tap
 * window has passed, a chip that shows up after a tap that already went back, and
 * a back button over a Browser pane's page that dictates or goes nowhere instead
 * of leaving the open workflow.
 *
 * Boots its own browser with Chromium's fake microphone, as
 * `dictation-note-input.spec.ts` does, so the real hook reaches `recording`.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-dictate-tap';
const PROJECT_PATH = '/mock/dictate-tap-test';
const TASK_ID = 'task-dictate-tap';
const SESSION_ID = 'sess-dictate-tap';
const WORKFLOW_ID = 'wf-dictate-tap';

const PARTIAL_RAW = 'FIX THE SPACING';
const PARTIAL_SHOWN = 'Fix the spacing';

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Dictate Tap Test', path: '${PROJECT_PATH}',
      github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts,
    });
    state.projectConfigs['${PROJECT_PATH}'] = { browser: { enabled: true } };
    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-dt-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });
    state.sessions.push({
      id: '${SESSION_ID}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}',
      pid: 9301, status: 'running', shell: 'bash',
      cwd: '${PROJECT_PATH}', startedAt: ts, exitCode: null,
    });
    state.tasks.push({
      id: '${TASK_ID}', title: 'Dictate Tap Task', description: 'Tap window fixture',
      swimlane_id: laneIds['Code Review'], position: 0, agent: 'claude',
      session_id: '${SESSION_ID}', worktree_path: null, branch_name: null,
      pr_number: null, pr_url: null, base_branch: 'main',
      archived_at: null, created_at: ts, updated_at: ts,
    });
    if (window.__dictateTapWorkflow) {
      var task = state.tasks[state.tasks.length - 1];
      task.workflow_id = '${WORKFLOW_ID}';
      task.workflow_project_id = '${PROJECT_ID}';
    }
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let sharedBrowser: Browser;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  sharedBrowser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
});

test.afterAll(async () => {
  await sharedBrowser?.close();
});

interface LaunchOptions {
  dictationEnabled?: boolean;
  workflow?: boolean;
}

async function launch({ dictationEnabled = true, workflow = false }: LaunchOptions): Promise<Page> {
  const context = await sharedBrowser.newContext({
    viewport: { width: 1600, height: 1000 },
    permissions: ['microphone'],
  });
  const page = await context.newPage();
  await page.addInitScript((config: Record<string, unknown>) => {
    (window as unknown as { __mockConfigOverrides: Record<string, unknown> }).__mockConfigOverrides = config;
  }, {
    dictation: { enabled: dictationEnabled, autoSubmit: false, releaseBufferMs: 0 },
    hotkeyOverrides: { 'dictation.pushToTalk': 'Mouse:Back' },
  });
  await page.addInitScript({ path: MOCK_SCRIPT });
  if (workflow) {
    await page.addInitScript((workflowId: string) => {
      const seededWindow = window as unknown as { __dictateTapWorkflow: boolean; __mockWorkflows: unknown[] };
      seededWindow.__dictateTapWorkflow = true;
      seededWindow.__mockWorkflows = [{
        workflow: { id: workflowId, title: 'Tap plan', state: 'running', draft: null, color_slot: 1, agent_name: null },
      }];
    }, WORKFLOW_ID);
  }
  await page.addInitScript(preConfig);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
  return page;
}

interface StoreMap { [name: string]: { getState: () => Record<string, unknown> } }

async function openWorkflowFromCard(page: Page): Promise<void> {
  await page.locator(`[data-board-lanes] [data-task-id="${TASK_ID}"]`).click({ button: 'right' });
  await page.locator('[data-testid="context-open-workflow"]').click();
  await page.locator('[data-testid="workflows-view"]').waitFor({ state: 'visible', timeout: 15000 });
}

function workflowsPageOpen(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __zustandStores: StoreMap })
    .__zustandStores.workflowsPage.getState().pageOpen === true);
}

function dictationStatus(page: Page): Promise<string | null> {
  return page.evaluate(() => (window as unknown as { __zustandStores: StoreMap })
    .__zustandStores.dictation.getState().status as string);
}

function cancelCalls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window.electronAPI.dictation as unknown as { __cancelCalls: string[] }).__cancelCalls);
}

/** Records whether the live chip ever mounts from here on. */
function watchForChip(page: Page): Promise<void> {
  return page.evaluate(() => {
    const watched = window as unknown as { __chipSeen: boolean };
    watched.__chipSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="dictation-live-chip"]')) watched.__chipSeen = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
}

function chipSeen(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __chipSeen: boolean }).__chipSeen);
}

/** A Back press on `document.body`, then wait (in the page, so a loaded runner adds no
 *  latency between the steps) until the hook is recording. Returns ms spent. */
function pressBackUntilRecording(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const started = performance.now();
    document.body.dispatchEvent(new PointerEvent('pointerdown', {
      button: 3, buttons: 8, pointerType: 'mouse', bubbles: true, cancelable: true,
    }));
    const stores = (window as unknown as { __zustandStores: StoreMap }).__zustandStores;
    while (stores.dictation.getState().status !== 'recording') {
      if (performance.now() - started > 5000) throw new Error('never reached recording');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return performance.now() - started;
  });
}

function backUp(page: Page): Promise<void> {
  return page.evaluate(() => {
    document.body.dispatchEvent(new PointerEvent('pointerup', {
      button: 3, buttons: 0, pointerType: 'mouse', bubbles: true, cancelable: true,
    }));
  });
}

function emitPartial(page: Page, text: string): Promise<void> {
  return page.evaluate((value) => {
    (window as unknown as { __emitDictationPartial: (id: string, text: string) => void })
      .__emitDictationPartial('mock-dictation-1', value);
  }, text);
}

const chipOf = (page: Page) => page.getByTestId('dictation-live-chip');
const searchOf = (page: Page) => page.locator('input[placeholder="Search board..."]');

test.describe('push-to-talk tap window', () => {
  test('a partial inside the tap window is held back, and a hold types it once the window has passed', async () => {
    const page = await launch({});
    try {
      const search = searchOf(page);
      await search.click();

      const spent = await pressBackUntilRecording(page);
      await emitPartial(page, PARTIAL_RAW);
      // Read in the same turn the partial landed. Inside the 200ms window the field
      // stays empty and the chip stays hidden: the press may still be a back tap.
      expect(spent, 'the press must still be inside the 200ms tap window').toBeLessThan(150);
      await expect(search).toHaveValue('');
      await expect(chipOf(page)).toHaveCount(0);

      // Past the window the hold is dictation: the chip shows and the held partial is typed.
      await expect(chipOf(page)).toBeVisible({ timeout: 5000 });
      await expect(search).toHaveValue(PARTIAL_SHOWN);

      await backUp(page);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('a quick tap never shows the chip or types into the field once the window has passed', async () => {
    const page = await launch({});
    try {
      const search = searchOf(page);
      await search.click();
      await watchForChip(page);

      await pressBackUntilRecording(page);
      await emitPartial(page, PARTIAL_RAW);
      await backUp(page);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');

      // A fixed budget past the 200ms window, not a poll: this asserts a
      // non-occurrence, and a poll would return on its first success.
      await page.waitForTimeout(500);
      expect(await chipSeen(page), 'a tap never shows the chip').toBe(false);
      await expect(search).toHaveValue('');
      expect(await cancelCalls(page)).toEqual(['mock-dictation-1']);
    } finally {
      await page.context().close();
    }
  });
});

test.describe('guest-forwarded back tap over an open workflow', () => {
  /** Main's guest push: a down, then an up `gapMs` later on main's clock. No Browser pane is
   *  registered for this guest id, so the page itself is what a tap steps back. */
  async function guestTap(page: Page, waitForRecording: boolean): Promise<void> {
    const pressedAt = Date.now();
    await page.evaluate((at) => {
      window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', at);
    }, pressedAt);
    if (waitForRecording) {
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
    }
    await page.evaluate((at) => {
      window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', at);
    }, pressedAt + 30);
  }

  test('with dictation on, a tap cancels the dictation and leaves the workflow', async () => {
    const page = await launch({ workflow: true });
    try {
      await openWorkflowFromCard(page);
      await watchForChip(page);
      await guestTap(page, true);

      await expect.poll(() => cancelCalls(page), { timeout: 10000 }).toEqual(['mock-dictation-1']);
      await expect.poll(() => workflowsPageOpen(page), { timeout: 10000 }).toBe(false);
      await expect(page.locator('[data-swimlane-name="Code Review"]')).toBeVisible();
      expect(await chipSeen(page)).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test('with dictation off, a tap leaves the workflow with nothing started', async () => {
    const page = await launch({ dictationEnabled: false, workflow: true });
    try {
      await openWorkflowFromCard(page);
      await guestTap(page, false);

      await expect.poll(() => workflowsPageOpen(page), { timeout: 10000 }).toBe(false);
      expect(await dictationStatus(page)).toBe('idle');
      expect(await cancelCalls(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
});
