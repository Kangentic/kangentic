/**
 * UI tests for the bottom terminal panel NOT flashing expanded-then-collapsed on a project
 * switch (see src/renderer/utils/terminal-force-collapse.ts and the arm/clear in
 * useProjectSwitchEffect.ts).
 *
 * Root cause being guarded: on a switch the panel's `forceCollapsed` is driven by
 * `dialogSessionIds` (sessions owned by open detail windows), which is cleared synchronously and
 * only repopulated asynchronously once the destination's persisted windows restore. During that
 * (cold-path: ~hundreds of ms) gap the panel rendered expanded, then collapsed - a visible flash.
 * The fix arms a project-scoped `pendingDetailWindowsProjectId` from `config.workspaceByProject`
 * synchronously at the switch and ORs it into `forceCollapsed`, so the panel renders collapsed
 * from the first frame; it is cleared once the destination's workspace restore completes.
 *
 * Two deterministic assertions, neither dependent on sub-frame flash timing:
 *   1. Lifecycle: a real cold switch to a project whose workspace HAS detail windows arms the
 *      flag (captured by a Zustand subscription, which fires synchronously on every setState) and
 *      clears it once settled; a switch to a project with NO persisted windows never arms it.
 *   2. Consumption: AppLayout collapses the panel (data-collapsed) when the flag is armed for the
 *      project now shown, and ignores a stale arm for a different project.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_A_ID = 'proj-flash-a';
const PROJECT_B_ID = 'proj-flash-b';
const PROJECT_C_ID = 'proj-flash-c';
const PROJECT_D_ID = 'proj-flash-d';
const TASK_B_ID = 'task-flash-b';
const SESSION_D_ID = 'sess-flash-d';
const TASK_A_ID = 'task-flash-a';
const SESSION_A_ID = 'sess-flash-a';

// A valid persisted workspace (schema version 1) with a single detail window for B's task, so the
// cold switch to B arms the pending-collapse flag. D's workspace holds a single CONVERSATION
// window (kind: 'conversation') and no task-detail window at all - a conversation window never
// claims `dialogSessionIds` (useWindowSessionClaims skips it), so a switch to D must never arm the
// collapse signal. Before `destinationHasPersistedDetailWindows` replaced a bare
// `windows.length > 0` count, D would have wrongly armed the flag and collapsed the panel for no
// reason while it restores.
const WORKSPACE_OVERRIDES = JSON.stringify({
  workspaceByProject: {
    [PROJECT_B_ID]: {
      version: 1,
      windows: [
        {
          taskId: TASK_B_ID,
          title: 'Flash B Window',
          geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
          restoreGeometry: null,
          state: 'floating',
        },
      ],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: null,
    },
    [PROJECT_D_ID]: {
      version: 1,
      windows: [
        {
          taskId: SESSION_D_ID,
          kind: 'conversation',
          title: 'Flash D Conversation',
          geometry: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          restoreGeometry: null,
          state: 'floating',
        },
      ],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: null,
    },
  },
});

const preConfigScript = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    ['${PROJECT_A_ID}', '${PROJECT_B_ID}', '${PROJECT_C_ID}', '${PROJECT_D_ID}'].forEach(function (id, i) {
      state.projects.push({
        id: id,
        name: 'Flash Project ' + id,
        path: '/mock/' + id,
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });
    });

    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-flash-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });

    // A running session in A gives the panel a tab, so only the restore arm decides whether
    // it collapses. With no session at all, the panel holds itself at zero height ('no-sessions').
    state.sessions.push({
      id: '${SESSION_A_ID}',
      taskId: '${TASK_A_ID}',
      projectId: '${PROJECT_A_ID}',
      pid: 9999,
      status: 'running',
      shell: 'bash',
      cwd: '/mock/${PROJECT_A_ID}',
      startedAt: ts,
      exitCode: null,
    });
    state.tasks.push({
      id: '${TASK_A_ID}',
      display_id: 1,
      title: 'Flash A Task',
      description: '',
      swimlane_id: 'lane-flash-executing',
      position: 0,
      agent: 'claude',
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

    return { currentProjectId: '${PROJECT_A_ID}' };
  });
`;

async function launch(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();

  // Seed config.workspaceByProject BEFORE the mock module evaluates (it reads
  // window.__mockConfigOverrides when building its config object).
  await page.addInitScript(`window.__mockConfigOverrides = ${WORKSPACE_OVERRIDES};`);
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-testid="terminal-panel-container"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

/** Switch the active project by setting the project store directly (mirrors the sidebar click). */
async function switchToProject(page: Page, projectId: string): Promise<void> {
  await page.evaluate((targetId) => {
    const stores = (window as unknown as {
      __zustandStores?: {
        project: {
          getState: () => { projects: Array<{ id: string }> };
          setState: (partial: object) => void;
        };
      };
    }).__zustandStores;
    if (!stores) throw new Error('window.__zustandStores not exposed');
    const target = stores.project.getState().projects.find((p) => p.id === targetId);
    if (!target) throw new Error('Project not found in store: ' + targetId);
    stores.project.setState({ currentProject: target });
  }, projectId);
}

/** Start recording every value `pendingDetailWindowsProjectId` takes (the subscription fires
 *  synchronously on each setState, so a transient arm-then-clear is captured deterministically). */
async function startPendingLog(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores?: {
        session: {
          getState: () => { pendingDetailWindowsProjectId: string | null };
          subscribe: (listener: () => void) => () => void;
        };
      };
      __pendingLog?: Array<string | null>;
    }).__zustandStores;
    if (!stores) throw new Error('window.__zustandStores not exposed');
    const log: Array<string | null> = [];
    (window as unknown as { __pendingLog: Array<string | null> }).__pendingLog = log;
    log.push(stores.session.getState().pendingDetailWindowsProjectId);
    stores.session.subscribe(() => {
      log.push(stores.session.getState().pendingDetailWindowsProjectId);
    });
  });
}

async function readPendingLog(page: Page): Promise<Array<string | null>> {
  return page.evaluate(() => (window as unknown as { __pendingLog?: Array<string | null> }).__pendingLog ?? []);
}

async function setPendingProjectId(page: Page, projectId: string | null): Promise<void> {
  await page.evaluate((id) => {
    const stores = (window as unknown as {
      __zustandStores?: { session: { getState: () => { setPendingDetailWindowsProjectId: (id: string | null) => void } } };
    }).__zustandStores;
    if (!stores) throw new Error('window.__zustandStores not exposed');
    stores.session.getState().setPendingDetailWindowsProjectId(id);
  }, projectId);
}

test.describe('terminal panel - no flash on project switch', () => {
  test('cold switch to a project with persisted detail windows arms then clears the collapse flag', async () => {
    const { browser, page } = await launch();
    try {
      await startPendingLog(page);

      // B was never visited -> cold path. Its workspace has a detail window, so the switch must
      // arm pendingDetailWindowsProjectId = B (the panel renders collapsed from frame one), then
      // clear it to null once B's workspace restore completes.
      await switchToProject(page, PROJECT_B_ID);

      // Settle: the arm is cleared after the deferred cold restore runs.
      await expect
        .poll(async () => (await readPendingLog(page)).at(-1), { timeout: 8000, intervals: [100, 200, 300] })
        .toBe(null);

      const log = await readPendingLog(page);
      // The flag was armed for B at some point during the switch (the first-frame collapse fix)...
      expect(log).toContain(PROJECT_B_ID);
      // ...and never armed for any OTHER project.
      expect(log.filter((value) => value !== null && value !== PROJECT_B_ID)).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('cold switch to a project with NO persisted windows never arms the flag', async () => {
    const { browser, page } = await launch();
    try {
      await startPendingLog(page);

      // C has no persisted workspace -> the switch must arm to null (disarm), never to C, so the
      // common case keeps the panel expanded with no new collapse-then-expand motion. Switch to C,
      // then to B (which DOES have persisted windows): B's arm appearing in the log is a
      // deterministic barrier proving C's full switch lifecycle has flushed (no bare timeout), so
      // we can then assert C never armed at any point.
      await switchToProject(page, PROJECT_C_ID);
      await switchToProject(page, PROJECT_B_ID);

      await expect
        .poll(async () => (await readPendingLog(page)).includes(PROJECT_B_ID), {
          timeout: 8000,
          intervals: [100, 200, 300],
        })
        .toBe(true);

      // Only null and B's arm may appear: the no-windows destination C must never have armed.
      const log = await readPendingLog(page);
      expect(log.filter((value) => value !== null && value !== PROJECT_B_ID)).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('cold switch to a project whose persisted workspace has ONLY a conversation window never arms the flag', async () => {
    const { browser, page } = await launch();
    try {
      await startPendingLog(page);

      // D's persisted workspace has exactly one window and it is `kind: 'conversation'` - zero
      // task-detail windows. A conversation window never claims dialogSessionIds
      // (useWindowSessionClaims skips it), so switching to D must never arm the collapse signal;
      // only `destinationHasPersistedDetailWindows` counting a `task-detail` window should.
      // Reverting to a bare `windows.length > 0` count would wrongly arm this. Switch to D, then to
      // B (which DOES have a persisted task-detail window): B's arm appearing in the log is a
      // deterministic barrier proving D's full switch lifecycle has flushed (no bare timeout), so
      // we can then assert D never armed at any point.
      await switchToProject(page, PROJECT_D_ID);
      await switchToProject(page, PROJECT_B_ID);

      await expect
        .poll(async () => (await readPendingLog(page)).includes(PROJECT_B_ID), {
          timeout: 8000,
          intervals: [100, 200, 300],
        })
        .toBe(true);

      // Only null and B's arm may appear: the conversation-only destination D must never have armed.
      const log = await readPendingLog(page);
      expect(log.filter((value) => value !== null && value !== PROJECT_B_ID)).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('AppLayout collapses the panel when the flag is armed for the current project, ignores a stale arm', async () => {
    const { browser, page } = await launch();
    try {
      const container = page.locator('[data-testid="terminal-panel-container"]');

      // Project A has a running session and no detail window -> panel expanded.
      await expect(container).toHaveAttribute('data-collapsed', 'false');

      // Arm for the current project (A) -> the helper forces the panel collapsed.
      await setPendingProjectId(page, PROJECT_A_ID);
      await expect(container).toHaveAttribute('data-collapsed', 'true');

      // A stale arm for a DIFFERENT project must be ignored (project-scoped) -> panel expands.
      await setPendingProjectId(page, PROJECT_B_ID);
      await expect(container).toHaveAttribute('data-collapsed', 'false');

      // Disarm -> stays expanded.
      await setPendingProjectId(page, PROJECT_A_ID);
      await expect(container).toHaveAttribute('data-collapsed', 'true');
      await setPendingProjectId(page, null);
      await expect(container).toHaveAttribute('data-collapsed', 'false');
    } finally {
      await browser.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The no-session hold and the first session list (#1353).
//
// With no running session in the project shown, the panel holds itself at zero height
// WITHOUT writing the user's own collapse or saved height, and the toggle shortcut does
// nothing. Before the first session list lands every project reads as sessionless, so the
// list's arrival must SNAP the panel to its height rather than slide it open.
// ---------------------------------------------------------------------------

const HOLD_PROJECT_ID = 'proj-hold';
const HOLD_TASK_ID = 'task-hold';
const HOLD_SESSION_ID = 'sess-hold';
const SAVED_PANEL_HEIGHT = 320;
// Playwright runs the saved height through layout, so a few pixels of slack covers rounding
// and the content-column clamp without hiding a wrong height (0 vs 320).
const HEIGHT_TOLERANCE_PX = 6;

interface HoldOptions {
  /** Seed the project's running session, so the panel has a tab from the first list. */
  withSession: boolean;
  /** Delay, in ms, the mock adds to `sessions.list()`; 0 leaves it untouched. */
  holdSessionListMs: number;
}

// The collapsed strip's height (`COLLAPSED_HEIGHT` in AppLayout).
const COLLAPSED_STRIP_HEIGHT = 36;

function holdSessionRow(): string {
  return `{
    id: '${HOLD_SESSION_ID}',
    taskId: '${HOLD_TASK_ID}',
    projectId: '${HOLD_PROJECT_ID}',
    pid: 7001,
    status: 'running',
    shell: 'bash',
    cwd: '/mock/${HOLD_PROJECT_ID}',
    startedAt: new Date().toISOString(),
    exitCode: null,
  }`;
}

function buildHoldPreConfig(options: HoldOptions): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({
        id: '${HOLD_PROJECT_ID}',
        name: 'Hold Project',
        path: '/mock/${HOLD_PROJECT_ID}',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });
      state.DEFAULT_SWIMLANES.forEach(function (s, i) {
        state.swimlanes.push(Object.assign({}, s, { id: 'lane-hold-' + i, position: i, created_at: ts }));
      });
      var executingLane = state.swimlanes.filter(function (s) { return s.name === 'Executing'; })[0];
      state.config.terminal.panelHeight = ${SAVED_PANEL_HEIGHT};
      state.config.terminal.panelCollapsed = false;
      ${options.withSession ? `state.sessions.push(${holdSessionRow()}); state.activityCache['${HOLD_SESSION_ID}'] = 'idle';` : ''}
      state.tasks.push({
        id: '${HOLD_TASK_ID}',
        display_id: 1,
        title: 'Hold Task',
        description: '',
        swimlane_id: executingLane.id,
        position: 0,
        agent: 'claude',
        session_id: ${options.withSession ? `'${HOLD_SESSION_ID}'` : 'null'},
        worktree_path: null,
        branch_name: null,
        pr_number: null,
        pr_url: null,
        base_branch: null,
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });
      return { currentProjectId: '${HOLD_PROJECT_ID}' };
    });

    // Every config write, so a spec can prove the hold wrote nothing of the user's.
    window.__configSetCalls = [];
    (function () {
      var originalSet = window.electronAPI.config.set;
      window.electronAPI.config.set = function (partial) {
        window.__configSetCalls.push(JSON.parse(JSON.stringify(partial || {})));
        return originalSet.apply(this, arguments);
      };
    })();

    ${options.holdSessionListMs > 0 ? `
    // Hold the first session list, as a slow main does on boot.
    (function () {
      var originalList = window.electronAPI.sessions.list;
      window.electronAPI.sessions.list = function () {
        var args = arguments;
        var self = this;
        return new Promise(function (resolve) {
          setTimeout(function release() {
            // Not before the sampler has seen the panel, or a page that got no frame in time records no first height.
            if (window.__panelHeightsSeen.length === 0) { setTimeout(release, 50); return; }
            resolve(originalList.apply(self, args));
          }, ${options.holdSessionListMs});
        });
      };
    })();` : ''}

    // Every height transition the panel container starts, plus the heights it was seen at.
    window.__panelHeightTransitions = [];
    window.__panelHeightsSeen = [];
    document.addEventListener('transitionrun', function (event) {
      var target = event.target;
      if (event.propertyName === 'height' && target && target.getAttribute &&
          target.getAttribute('data-testid') === 'terminal-panel-container') {
        window.__panelHeightTransitions.push(event.propertyName);
      }
    }, true);
    (function sample() {
      var container = document.querySelector('[data-testid="terminal-panel-container"]');
      if (container) {
        var rounded = Math.round(container.getBoundingClientRect().height);
        var seen = window.__panelHeightsSeen;
        if (seen.length === 0 || seen[seen.length - 1] !== rounded) seen.push(rounded);
      }
      requestAnimationFrame(sample);
    })();
  `;
}

async function launchHold(options: HoldOptions): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(buildHoldPreConfig(options));
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  // Attached, not visible: with no session the container is 0 tall, which Playwright never
  // counts as visible.
  await page.locator('[data-testid="terminal-panel-container"]').waitFor({ state: 'attached', timeout: 15000 });
  return { browser, page };
}

async function panelHeight(page: Page): Promise<number> {
  return page.locator('[data-testid="terminal-panel-container"]').evaluate(
    (element) => Math.round(element.getBoundingClientRect().height),
  );
}

async function userPanelWrites(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const calls = (window as unknown as { __configSetCalls: Array<{ terminal?: Record<string, unknown> }> }).__configSetCalls;
    return calls.filter((call) => call.terminal && ('panelCollapsed' in call.terminal || 'panelHeight' in call.terminal));
  });
}

test.describe('terminal panel - no-session hold', () => {
  test('the toggle shortcut does nothing without a session, and the first session lifts the hold to the saved height', async () => {
    const { browser, page } = await launchHold({ withSession: false, holdSessionListMs: 0 });
    try {
      const container = page.locator('[data-testid="terminal-panel-container"]');

      await test.step('no session: the panel takes no height', async () => {
        await expect(container).toHaveAttribute('data-collapsed', 'true');
        await expect(page.locator('[data-testid="terminal-panel-empty"]')).toHaveAttribute('data-state', 'no-sessions');
        await expect.poll(() => panelHeight(page)).toBe(0);
        await expect(page.locator('[data-testid="terminal-resize-handle"]')).toHaveCount(0);
      });

      await test.step('the toggle shortcut writes nothing and changes nothing', async () => {
        // The keybinding handler is synchronous, so a write it made would already be logged
        // when the press resolves. No wait is needed to assert its absence.
        await page.locator('body').click({ position: { x: 5, y: 5 } });
        await page.keyboard.press('ControlOrMeta+Shift+J');
        expect(await userPanelWrites(page)).toEqual([]);
        await expect(container).toHaveAttribute('data-collapsed', 'true');
      });

      await test.step('the first running session lifts the hold to the saved height', async () => {
        await page.evaluate((sessionRow) => {
          (window as unknown as { __mockFireStatus: (id: string, session: object) => void })
            .__mockFireStatus(sessionRow.id, sessionRow);
        }, JSON.parse(JSON.stringify({
          id: HOLD_SESSION_ID,
          taskId: HOLD_TASK_ID,
          projectId: HOLD_PROJECT_ID,
          pid: 7001,
          status: 'running',
          shell: 'bash',
          cwd: `/mock/${HOLD_PROJECT_ID}`,
          startedAt: new Date().toISOString(),
          exitCode: null,
        })));
        await expect(container).toHaveAttribute('data-collapsed', 'false');
        await expect
          .poll(() => panelHeight(page), { timeout: 5000 })
          .toBeGreaterThanOrEqual(SAVED_PANEL_HEIGHT - HEIGHT_TOLERANCE_PX);
        expect(Math.abs((await panelHeight(page)) - SAVED_PANEL_HEIGHT)).toBeLessThanOrEqual(HEIGHT_TOLERANCE_PX);
        // The hold never wrote the user's collapse or height, on the way in or out.
        expect(await userPanelWrites(page)).toEqual([]);
      });

      await test.step('with a session, the same shortcut folds the panel', async () => {
        // Also the control for the no-session step: this key does reach its binding.
        await page.locator('body').click({ position: { x: 5, y: 5 } });
        await page.keyboard.press('ControlOrMeta+Shift+J');
        await expect(container).toHaveAttribute('data-collapsed', 'true');
        await expect.poll(() => userPanelWrites(page)).not.toEqual([]);
      });
    } finally {
      await browser.close();
    }
  });

  test('the user\'s own collapse survives the no-session hold: the next session opens the 36px strip, not the saved height', async () => {
    // The user collapses with a session running (the one write this test expects), the session
    // ends, and a new one starts. The hold must give the strip back, still collapsed.
    const { browser, page } = await launchHold({ withSession: true, holdSessionListMs: 0 });
    try {
      const container = page.locator('[data-testid="terminal-panel-container"]');
      let collapseWrites: unknown[] = [];
      const sessionRow = {
        id: HOLD_SESSION_ID,
        taskId: HOLD_TASK_ID,
        projectId: HOLD_PROJECT_ID,
        pid: 7001,
        status: 'running',
        shell: 'bash',
        cwd: `/mock/${HOLD_PROJECT_ID}`,
        startedAt: new Date().toISOString(),
        exitCode: null,
      };

      await test.step('the user collapses the panel while a session runs', async () => {
        await expect(container).toHaveAttribute('data-collapsed', 'false', { timeout: 10000 });
        await page.locator('body').click({ position: { x: 5, y: 5 } });
        await page.keyboard.press('ControlOrMeta+Shift+J');
        await expect(container).toHaveAttribute('data-collapsed', 'true');
        await expect.poll(async () => (await userPanelWrites(page)).length).toBeGreaterThan(0);
        // The toggle's updater may run twice under StrictMode, so count the writes instead of pinning one.
        collapseWrites = await userPanelWrites(page);
        for (const write of collapseWrites) expect(write).toEqual({ terminal: { panelCollapsed: true } });
        await expect
          .poll(async () => Math.abs((await panelHeight(page)) - COLLAPSED_STRIP_HEIGHT), { timeout: 5000 })
          .toBeLessThanOrEqual(HEIGHT_TOLERANCE_PX);
      });

      await test.step('the last session goes: the panel takes no height, not the strip', async () => {
        await page.evaluate((row) => {
          (window as unknown as { __mockFireRemoved: (id: string, session: object, projectId: string) => void })
            .__mockFireRemoved(row.id, row, row.projectId);
        }, sessionRow);
        await expect(page.locator('[data-testid="terminal-panel-empty"]')).toHaveAttribute('data-state', 'no-sessions');
        await expect.poll(() => panelHeight(page), { timeout: 5000 }).toBe(0);
      });

      await test.step('the next session opens the strip, still collapsed, and nothing is rewritten', async () => {
        await page.evaluate((row) => {
          (window as unknown as { __mockFireStatus: (id: string, session: object) => void })
            .__mockFireStatus(row.id, row);
        }, sessionRow);
        await expect
          .poll(async () => Math.abs((await panelHeight(page)) - COLLAPSED_STRIP_HEIGHT), { timeout: 5000 })
          .toBeLessThanOrEqual(HEIGHT_TOLERANCE_PX);
        await expect(container).toHaveAttribute('data-collapsed', 'true');
        // Only the user's own collapse: the hold wrote neither a collapse nor a height.
        expect(await userPanelWrites(page)).toEqual(collapseWrites);
      });
    } finally {
      await browser.close();
    }
  });

  test('a slow first session list snaps the panel open instead of sliding it', async () => {
    const { browser, page } = await launchHold({ withSession: true, holdSessionListMs: 900 });
    try {
      const container = page.locator('[data-testid="terminal-panel-container"]');
      // The list lands well after the 250ms snap window of the project switch, so only the
      // `listed` segment of the switch key can suppress the transition.
      await expect(container).toHaveAttribute('data-collapsed', 'false', { timeout: 10000 });
      await expect
        .poll(() => panelHeight(page), { timeout: 5000 })
        .toBeGreaterThanOrEqual(SAVED_PANEL_HEIGHT - HEIGHT_TOLERANCE_PX);

      const readHeightsSeen = (): Promise<number[]> => page.evaluate(
        () => (window as unknown as { __panelHeightsSeen: number[] }).__panelHeightsSeen,
      );
      // Non-vacuous: the panel really was held at zero height before the list landed.
      expect((await readHeightsSeen())[0]).toBeLessThanOrEqual(1);
      // The sampler runs once a frame, so it can trail the height read above.
      await expect
        .poll(async () => (await readHeightsSeen()).at(-1), { timeout: 5000 })
        .toBeGreaterThanOrEqual(SAVED_PANEL_HEIGHT - HEIGHT_TOLERANCE_PX);
      // And no height transition ever ran on the way up.
      const transitions = await page.evaluate(
        () => (window as unknown as { __panelHeightTransitions: string[] }).__panelHeightTransitions,
      );
      expect(transitions).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
