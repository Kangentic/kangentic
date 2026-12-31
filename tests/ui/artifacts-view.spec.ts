/**
 * UI tests for the task window's Artifacts view (#1370): the header toggle, the
 * overview, one artifact with its version menu, and a confirmed delete.
 *
 * The store's rules and the version decisions are unit tests in
 * local-artifacts-view.test.ts. This pins what only a browser proves: the view
 * covers the body and hands it back, its version menu portals out of the window
 * and closes on Escape without closing the window, and a delete goes through
 * the confirm, with the menu waiting behind it, and leaves the list without
 * that version.
 *
 * What a user loses if this goes: a toggle that opens nothing, a menu clipped
 * by the window, an Escape that closes the task window, or a delete that asks
 * nothing.
 *
 * The mock has no loopback server, so the viewer frame loads about:blank and
 * nothing here reads the canvas.
 */
import { test, expect, chromium, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, toastCountRightNow } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-artifacts-view';

const LOCAL_ARTIFACTS = {
  'task-art': [
    {
      id: 'art-pricing', taskId: 'task-art', name: 'Pricing page', kind: 'canvas', original: null,
      versions: [
        { number: 1, savedAt: '2026-12-01T10:00:00.000Z', bytes: 2048 },
        { number: 2, savedAt: '2026-12-02T10:00:00.000Z', bytes: 4096 },
        { number: 3, savedAt: '2026-12-03T10:00:00.000Z', bytes: 8192 },
      ],
      nextVersion: 4, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
  ],
};

// A second artifact, so a delete of the first leaves a card for the overview to fall back to.
const TWO_ARTIFACTS = {
  'task-art': [
    ...LOCAL_ARTIFACTS['task-art'],
    {
      id: 'art-notes', taskId: 'task-art', name: 'Release notes', kind: 'page', original: null,
      versions: [{ number: 1, savedAt: '2026-12-04T10:00:00.000Z', bytes: 1024 }],
      nextVersion: 2, createdAt: '2026-12-04T10:00:00.000Z', updatedAt: '2026-12-04T10:00:00.000Z',
    },
  ],
};

// A canvas on the To Do task, with the view left open in its saved state, as a
// first artifact saved from a Command Terminal left it.
const TODO_ARTIFACT = { ...LOCAL_ARTIFACTS['task-art'][0], id: 'art-todo', taskId: 'task-todo', name: 'First-run canvas' };
const TODO_VIEW_LEFT_OPEN = {
  local_artifacts: [{
    id: 'art-todo', name: 'First-run canvas', kind: 'canvas', latestVersion: 3, originalKind: null, originalUrl: null,
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z', published: null,
  }],
  detail_view_state: JSON.stringify({ artifactsOpen: true, artifactsSelected: 'art-todo' }),
};

function preConfigScript(seed: Record<string, unknown>, todoPatch: Record<string, unknown> = {}): string {
  return `
    window.__mockLocalArtifacts = ${JSON.stringify(seed)};
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Artifacts View', path: '/mock/artifacts-view', github_url: null,
        default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
      });
      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
      });
      state.sessions.push({
        id: 'sess-art', taskId: 'task-art', projectId: '${PROJECT_ID}', pid: 9100, status: 'running',
        shell: 'bash', cwd: '/mock/artifacts-view', startedAt: timestamp, exitCode: null,
      });
      state.tasks.push({
        id: 'task-art', display_id: 1, title: 'Artifacts task', description: '',
        swimlane_id: laneIds['Planning'], position: 0, agent: 'claude', session_id: 'sess-art',
        worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
        created_at: timestamp, updated_at: timestamp, pr_number: null, pr_url: null, artifacts: [],
      });
      // Still in To Do, so its window opens on the edit form.
      state.tasks.push(Object.assign({
        id: 'task-todo', display_id: 2, title: 'Unstarted task', description: '',
        swimlane_id: laneIds['To Do'], position: 0, agent: null, session_id: null,
        worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
        created_at: timestamp, updated_at: timestamp, pr_number: null, pr_url: null, artifacts: [],
      }, ${JSON.stringify(todoPatch)}));
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

const browsers: Browser[] = [];

async function bootBoard(seed: Record<string, unknown>, options: { introSeen?: boolean; extraInitScript?: string; todoPatch?: Record<string, unknown> } = {}): Promise<Page> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  if (options.introSeen === false) {
    await page.addInitScript(() => {
      (window as unknown as { __mockConfigOverrides: Record<string, unknown> }).__mockConfigOverrides = { artifactsIntroSeen: false };
    });
  }
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript(seed, options.todoPatch));
  if (options.extraInitScript) await page.addInitScript(options.extraInitScript);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  return page;
}

async function openTaskWindow(withArtifacts: boolean | Record<string, unknown>, extraInitScript?: string): Promise<Page> {
  const seed = typeof withArtifacts === 'boolean' ? (withArtifacts ? LOCAL_ARTIFACTS : {}) : withArtifacts;
  const page = await bootBoard(seed, { extraInitScript });
  await page.locator('[data-task-id="task-art"]').getByText('Artifacts task').first().click();
  await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
  return page;
}

/** A running Design agent for the first task: transient, its own task id, named by designAgentFor. */
function designAgentSeed(activity = 'idle', messaged = false): string {
  return `
    window.__mockPreConfigure(function (state) {
      state.sessions.push({
        id: 'sess-design', taskId: 'design-agent-1', projectId: '${PROJECT_ID}', pid: 9200, status: 'running',
        shell: 'bash', cwd: '/mock/artifacts-view', startedAt: new Date().toISOString(), exitCode: null,
        resuming: false, transient: true, designAgentFor: 'task-art', permissionMode: 'bypassPermissions',
        hasUserInput: ${messaged},
      });
      state.activityCache['sess-design'] = '${activity}';
      return {};
    });
  `;
}

interface ViewerStub { setLiveCalls: number; shows: number; shown: string; shownAll: string[]; returnedView: { x: number; y: number; zoom: number } | null; marksMoved: boolean; picture: string[]; resets: number; widthFits: number; fits: number; focuses: number; glides: string[]; tools: string[]; toolKeys: string[]; marks: { number: number; pending?: boolean; rects?: unknown[] }[]; designerCalls: string[]; themeCalls: string[] }
type ViewerStubWindow = Window & { __viewerStub: ViewerStub; __pushViewerEvent: (event: unknown) => void; __mockArtifactPick: unknown };

/** The mock has no viewer page: stand in for its commands, its event queue, and where its marks are. */
async function stubViewer(page: Page): Promise<void> {
  await page.getByTestId('artifact-viewer-webview').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const element = document.querySelector('[data-testid="artifact-viewer-webview"]') as HTMLElement & { executeJavaScript: (code: string) => Promise<unknown>; getWebContentsId: () => number };
    const state = { queued: [] as unknown[], waiter: null as ((events: unknown[]) => void) | null, setLiveCalls: 0, shows: 0, shown: '', shownAll: [] as string[], returnedView: null as { x: number; y: number; zoom: number } | null, marksMoved: true, resets: 0, widthFits: 0, fits: 0, focuses: 0, glides: [] as string[], tools: [] as string[], toolKeys: [] as string[], picture: [] as string[], designerCalls: [] as string[], themeCalls: [] as string[], marks: [] as { number: number; pending?: boolean }[] };
    const host = window as unknown as { __viewerStub: typeof state; __pushViewerEvent: (event: unknown) => void };
    host.__viewerStub = state;
    host.__pushViewerEvent = (event) => {
      if (state.waiter) {
        const waiter = state.waiter;
        state.waiter = null;
        waiter([event]);
      } else state.queued.push(event);
    };
    element.getWebContentsId = () => 11;
    element.focus = () => { state.focuses += 1; };
    element.executeJavaScript = (code) => {
      if (code.includes('.show(')) {
        state.shows += 1;
        state.shown = code;
        state.shownAll.push(code);
        return Promise.resolve({ ok: true });
      }
      if (code.includes('.setLive(null)')) state.setLiveCalls += 1;
      const designer = /\.setDesignerWorking\((.*)\)$/.exec(code);
      if (designer) state.designerCalls.push(designer[1]);
      if (code.includes('.setTheme(')) state.themeCalls.push(code);
      if (code.includes('.reset(')) {
        state.resets += 1;
        return Promise.resolve({ x: 0, y: 0, zoom: 1 });
      }
      if (code.includes('.fitView(')) {
        state.fits += 1;
        return Promise.resolve({ x: 0, y: 0, zoom: 0.8, fit: 'view' });
      }
      if (code.includes('.fitWidth(')) {
        state.widthFits += 1;
        return Promise.resolve({ x: 0, y: 0, zoom: 0.9, fit: 'width' });
      }
      if (code.includes('.glideTo(')) state.glides.push(code);
      // The view moves for a send's picture, and goes back once it is taken.
      if (code.includes('.showMarks()')) {
        state.picture.push('showMarks');
        return Promise.resolve(state.marksMoved);
      }
      if (code.includes('.returnFromMarks()')) {
        state.picture.push('returnFromMarks');
        return Promise.resolve(state.returnedView);
      }
      const tool = /\.setTool\("(\w+)"\)$/.exec(code);
      if (tool) state.tools.push(tool[1]);
      const toolKeys = /\.setToolKeys\((.*)\)$/s.exec(code);
      if (toolKeys) state.toolKeys.push(toolKeys[1]);
      const marks = /\.setMarks\((.*)\)$/s.exec(code);
      if (marks) state.marks = JSON.parse(marks[1]) as typeof state.marks;
      if (code.includes('.markPlaces()')) {
        return Promise.resolve({
          width: element.clientWidth,
          height: element.clientHeight,
          marks: state.marks.map((mark) => ({ number: mark.number, pending: mark.pending === true, x: 200, y: 100 + mark.number * 60, width: 80, height: 30 })),
        });
      }
      if (!code.includes('.next()')) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        if (state.queued.length > 0) resolve(state.queued.splice(0));
        else state.waiter = resolve;
      });
    };
    element.dispatchEvent(new Event('dom-ready'));
  });
}

/** A second project to switch to. */
const OTHER_PROJECT = `
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    // A task with no project shows on every board of the mock.
    state.tasks.forEach(function (task) { task.projectId = '${PROJECT_ID}'; });
    state.projects.push({ id: 'proj-other', name: 'Other', path: '/mock/other', github_url: null, default_agent: 'claude', last_opened: timestamp, created_at: timestamp });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

async function switchProject(page: Page, projectId: string): Promise<void> {
  await page.evaluate((id) =>
    (window as unknown as { __zustandStores: { project: { getState: () => { openProject: (project: string) => Promise<void> } } } }).__zustandStores.project.getState().openProject(id), projectId);
}

/** An open Browser pane is what makes a project switch keep the task window mounted, out of sight. */
async function keepWindowOnSwitch(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores: { session: { getState: () => { setBrowserOpen: (taskId: string, open: boolean) => void } } } }).__zustandStores;
    stores.session.getState().setBrowserOpen('task-art', true);
  });
}

type SignWindow = Window & { __signSeen?: { frames: number; below: number[]; transitions: number } };

/** Note every frame of the sign from here on, since a 200ms fade would be over before a check could look. */
async function watchSign(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = window as unknown as SignWindow;
    const watching = host.__signSeen !== undefined;
    host.__signSeen = { frames: 0, below: [], transitions: 0 };
    if (watching) return;
    const look = () => {
      const seen = host.__signSeen;
      if (!seen) return;
      for (const element of document.querySelectorAll('.kng-designer-sign')) {
        seen.frames += 1;
        const opacity = Number(getComputedStyle(element).opacity);
        if (opacity < 1) seen.below.push(opacity);
        seen.transitions += element.getAnimations().filter((animation) => animation instanceof CSSTransition).length;
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

/** The sign was drawn at full strength in every frame watched: no fade in. */
async function expectSignAtOnce(page: Page): Promise<void> {
  const seen = () => page.evaluate(() => (window as unknown as SignWindow).__signSeen);
  await expect.poll(async () => (await seen())?.frames ?? 0).toBeGreaterThan(40);
  expect(await seen()).toMatchObject({ below: [], transitions: 0 });
}

/** A move made by something other than a drag, as an automation or an agent makes one. */
async function moveTask(page: Page, taskId: string, laneId: string): Promise<void> {
  await page.evaluate(([movedTaskId, targetSwimlaneId, projectId]) =>
    window.electronAPI.tasks.move({ taskId: movedTaskId, targetSwimlaneId, targetPosition: 0 }, projectId), [taskId, laneId, PROJECT_ID]);
}

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

test.describe('Artifacts view', () => {
  test('a task with no artifacts shows the empty view over the window body', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(false);
    const toggle = page.getByTestId('artifacts-view-toggle');
    await toggle.click();
    await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
    await expect(page.getByTestId('task-detail-body-slot')).toHaveAttribute('inert', '');

    await test.step('a file sent to a host shows what has crossed, and Cancel keeps nothing and says nothing', async () => {
      await page.evaluate(() => {
        (window as unknown as { __mockArtifactImportToHost: { totalBytes: number } }).__mockArtifactImportToHost = { totalBytes: 8 * 1024 * 1024 };
      });
      await page.getByTestId('artifacts-view-drop-zone').evaluate((zone) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array([0, 0, 0, 0x18])], 'Walkthrough.mp4'));
        zone.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      });
      const progress = page.getByTestId('artifacts-view-import-progress');
      await expect(progress).toContainText('Walkthrough.mp4');
      await expect(progress).toContainText('sent to the host');
      await expect(progress.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(2 * 1024 * 1024));

      // The copy lives in the store, so closing the view mid-copy and opening it again finds it still going.
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(progress).toContainText('Walkthrough.mp4');
      await expect(progress.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(2 * 1024 * 1024));

      await page.getByTestId('artifacts-view-import-cancel').click();
      await expect(progress).toHaveCount(0);
      await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
      await expect(page.getByText("Couldn't bring it in")).toHaveCount(0);
      await page.evaluate(() => {
        (window as unknown as { __mockArtifactImportToHost: null }).__mockArtifactImportToHost = null;
      });
    });

    // A file of a type nothing draws is taken, not refused: it opens as its own artifact.
    await page.getByTestId('artifacts-view-drop-zone').evaluate((zone) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'Release bundle.zip'));
      zone.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('artifacts-view-empty')).toHaveCount(0);
    await expect(page.getByTestId('artifacts-view-name')).toContainText('Release bundle');
    await expect(page.getByText("Couldn't bring it in")).toHaveCount(0);

    await test.step('several files dropped at once are all added, and the overview stays', async () => {
      await page.getByTestId('artifacts-view-back').click();
      const cards = page.getByTestId('artifacts-view-card');
      await expect(cards).toHaveCount(1);
      await cards.first().evaluate((card) => {
        const transfer = new DataTransfer();
        for (const name of ['Orders.csv', 'Notes.md', 'Logo.png']) transfer.items.add(new File([new Uint8Array([0x41])], name));
        card.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      });
      await expect(cards).toHaveCount(4);
      for (const name of ['Orders', 'Notes', 'Logo']) await expect(cards.filter({ hasText: name })).toHaveCount(1);
    });
  });

  test('the first open shows the intro card once, and Escape puts it away for good', async () => {
    test.setTimeout(30_000);
    const page = await bootBoard({}, { introSeen: false });
    await page.locator('[data-task-id="task-art"]').getByText('Artifacts task').first().click();
    await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-intro-card')).toBeVisible();
    await expect(page.getByTestId('artifacts-intro-dismiss')).toBeFocused();

    // Closing a toast is no click outside the card, which would put it away for good.
    await page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores: { toast: { getState: () => { addToast: (toast: Record<string, unknown>) => string } } };
      }).__zustandStores;
      stores.toast.getState().addToast({ title: 'Update ready', message: 'Version 9.9.9 is ready.', persistent: true });
    });
    await page.getByTestId('toast-dismiss').click();
    await expect.poll(() => toastCountRightNow(page), { timeout: 5000 }).toBe(0);
    await expect(page.getByTestId('artifacts-intro-card')).toBeVisible();

    // Escape takes the card and nothing else: the task window stays.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('artifacts-intro')).toHaveCount(0);
    await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await window.electronAPI.config.get()).artifactsIntroSeen)).toBe(true);

    // Never again, on the next open of the view.
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toBeVisible();
    await expect(page.getByTestId('artifacts-intro')).toHaveCount(0);
  });

  test('each overview open copies again only a link Original with no version yet', async () => {
    test.setTimeout(30_000);
    const original = (kind: string, url: string | null) => ({ kind, ...(url ? { url } : {}), file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z' });
    const artifact = (id: string, name: string, source: Record<string, unknown>, versions: number) => ({
      id, taskId: 'task-art', name, kind: 'page', original: source,
      versions: versions > 0 ? [{ number: 1, savedAt: '2026-12-02T10:00:00.000Z', bytes: 10 }] : [],
      nextVersion: versions + 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
    });
    const page = await openTaskWindow({
      'task-art': [
        artifact('art-signin', 'Checkout', original('web', 'https://example.com/checkout'), 0),
        artifact('art-frozen', 'Pricing', original('web', 'https://example.com/pricing'), 1),
        artifact('art-dropped', 'Mock', original('image', null), 0),
      ],
    });
    const retakes = () => page.evaluate(() => ((window as unknown as { __mockRetakeOriginalCalls?: { artifactId: string; projectId: string }[] }).__mockRetakeOriginalCalls ?? []));

    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view-card')).toHaveCount(3);
    await expect.poll(retakes).toEqual([{ taskId: 'task-art', artifactId: 'art-signin', projectId: PROJECT_ID }]);

    // Hidden and shown again is a new open: the link is copied once more. The second press waits
    // for the slide out to end, since a press during it only turns the view back (#1489).
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await page.getByTestId('artifacts-view-toggle').click();
    await expect.poll(async () => (await retakes()).map((call) => call.artifactId)).toEqual(['art-signin', 'art-signin']);
  });

  test('a live link board opens the site in the task jar, and each way out copies the Original again once', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow({
      'task-art': [{
        id: 'art-signin', taskId: 'task-art', name: 'Checkout', kind: 'page',
        original: { kind: 'web', url: 'https://example.com/checkout', file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z' },
        versions: [], nextVersion: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
      }],
      // A Designer at work, for the edge a live page has to draw for itself (#1526).
    }, designAgentSeed('thinking', true));
    const retakes = () => page.evaluate(() => ((window as unknown as { __mockRetakeOriginalCalls?: unknown[] }).__mockRetakeOriginalCalls ?? []).length);
    const GUEST_ID = 4242;

    await page.getByTestId('artifacts-view-toggle').click();
    await expect.poll(retakes).toBe(1);
    await page.getByTestId('artifacts-view-card').first().click();
    await page.getByTestId('artifact-viewer-webview').waitFor({ state: 'attached' });

    await stubViewer(page);

    const overlay = page.getByTestId('artifact-live-link');
    const goLive = async () => {
      await page.evaluate(() => (window as unknown as { __pushViewerEvent: (event: unknown) => void }).__pushViewerEvent({ type: 'live', board: 0 }));
      await expect(overlay).toBeVisible();
      const live = page.getByTestId('artifact-live-link-webview');
      await expect(live).toHaveAttribute('src', 'https://example.com/checkout');
      // The task's own jar, never the viewer's partition.
      await expect(live).toHaveAttribute('partition', 'persist:kng-projartifactsview-taskart');
      await page.evaluate((guestId) => {
        const element = document.querySelector('[data-testid="artifact-live-link-webview"]') as HTMLElement & { getWebContentsId: () => number; focus: () => void };
        element.getWebContentsId = () => guestId;
        element.dispatchEvent(new Event('dom-ready'));
      }, GUEST_ID);
    };

    await test.step('Escape typed into the page leaves live', async () => {
      await goLive();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockLiveLinkGuests?: number[] }).__mockLiveLinkGuests ?? [])).toEqual([GUEST_ID]);
      // Another guest's Escape is not this page's.
      await page.evaluate(() => (window as unknown as { __mockLiveLinkEscape: (id: number) => void }).__mockLiveLinkEscape(7));
      await expect(overlay).toBeVisible();
      await page.evaluate((guestId) => (window as unknown as { __mockLiveLinkEscape: (id: number) => void }).__mockLiveLinkEscape(guestId), GUEST_ID);
      await expect(overlay).toHaveCount(0);
      await expect.poll(retakes).toBe(2);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __viewerStub: { setLiveCalls: number } }).__viewerStub.setLiveCalls)).toBe(1);
    });

    await test.step('the Live chip leaves live', async () => {
      await goLive();
      // The live page covers the canvas's edge, so it draws one of its own.
      await expect(overlay.getByTestId('artifacts-designer-edge')).toHaveAttribute('data-working', 'true');
      await page.getByTestId('artifact-live-link-chip').click();
      await expect(overlay).toHaveCount(0);
      await expect.poll(retakes).toBe(3);
    });

    await test.step('a press outside the page leaves live', async () => {
      await goLive();
      await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
      await expect(overlay).toHaveCount(0);
      await expect.poll(retakes).toBe(4);
    });

    await test.step('Escape in the app leaves live and keeps the task window open', async () => {
      await goLive();
      await page.getByTestId('artifact-live-link-chip').focus();
      await page.keyboard.press('Escape');
      await expect(overlay).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
      await expect.poll(retakes).toBe(5);
    });

    await test.step('a new copy that lands while live is drawn only after leaving, so it cannot end the live board', async () => {
      const shows = () => page.evaluate(() => (window as unknown as { __viewerStub: { shows: number } }).__viewerStub.shows);
      // The last leave's copy has been drawn once it settles.
      let settled = -1;
      await expect.poll(async () => {
        const now = await shows();
        const same = now === settled;
        settled = now;
        return same;
      }, { intervals: [300] }).toBe(true);
      await goLive();
      // A copy from an earlier leave lands while this board is live.
      const listCalls = () => page.evaluate(() => (window as unknown as { __mockLocalArtifactListCalls?: number }).__mockLocalArtifactListCalls ?? 0);
      const listedBefore = await listCalls();
      await page.evaluate((projectId) => window.electronAPI.localArtifacts.retakeOriginal('task-art', 'art-signin', projectId), PROJECT_ID);
      await expect.poll(retakes).toBe(6);
      // The change push lists the task again; two frames later the view has drawn what it holds.
      await expect.poll(listCalls).toBeGreaterThan(listedBefore);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await shows()).toBe(settled);
      await expect(overlay).toBeVisible();
      await page.getByTestId('artifact-live-link-chip').click();
      await expect(overlay).toHaveCount(0);
      await expect.poll(shows).toBeGreaterThan(settled);
    });

    await test.step('the mouse back button in the page goes through its own history first, then leaves live', async () => {
      // The page takes the mouse, so main sends the press back, as it does for a Browser pane.
      const pressBack = (guestId: number) => page.evaluate((webContentsId) => {
        const { __mockBrowser } = window as unknown as { __mockBrowser: { emitGuestMouseButton: (id: number, button: string, phase: string, at: number) => void } };
        const at = Date.now();
        __mockBrowser.emitGuestMouseButton(webContentsId, 'back', 'down', at);
        __mockBrowser.emitGuestMouseButton(webContentsId, 'back', 'up', at + 40);
      }, guestId);
      const pressForward = (guestId: number) => page.evaluate((webContentsId) => {
        const { __mockBrowser } = window as unknown as { __mockBrowser: { emitGuestMouseButton: (id: number, button: string, phase: string, at: number) => void } };
        const at = Date.now();
        __mockBrowser.emitGuestMouseButton(webContentsId, 'forward', 'down', at);
        __mockBrowser.emitGuestMouseButton(webContentsId, 'forward', 'up', at + 40);
      }, guestId);
      const pagesBack = () => page.evaluate(() => (window as unknown as { __livePagesBack: number }).__livePagesBack);
      const pagesForward = () => page.evaluate(() => (window as unknown as { __livePagesForward: number }).__livePagesForward);
      await goLive();
      await page.evaluate(() => {
        const counted = window as unknown as { __livePagesBack: number; __livePagesForward: number; __liveCanGoForward: boolean };
        counted.__livePagesBack = 0;
        counted.__livePagesForward = 0;
        counted.__liveCanGoForward = false;
        const element = document.querySelector('[data-testid="artifact-live-link-webview"]');
        Object.assign(element as HTMLElement, {
          canGoBack: () => counted.__livePagesBack === 0,
          goBack: () => { counted.__livePagesBack += 1; },
          canGoForward: () => counted.__liveCanGoForward,
          goForward: () => { counted.__livePagesForward += 1; },
        });
      });
      // The forward button does nothing while the page has no forward history, and the page stays live.
      await pressForward(GUEST_ID);
      await expect(overlay).toBeVisible();
      expect(await pagesForward()).toBe(0);
      await page.evaluate(() => { (window as unknown as { __liveCanGoForward: boolean }).__liveCanGoForward = true; });
      // Another guest's press is not this page's.
      await pressForward(7);
      expect(await pagesForward()).toBe(0);
      await pressForward(GUEST_ID);
      await expect.poll(pagesForward).toBe(1);
      await expect(overlay).toBeVisible();
      // A back press on the app's own UI (the Live chip) is the host's, never given to the live page.
      await page.evaluate(() => {
        document.querySelector('[data-testid="artifact-live-link-chip"]')?.dispatchEvent(new PointerEvent('pointerdown', { button: 3, bubbles: true }));
      });
      await expect(overlay).toBeVisible();
      expect(await pagesBack()).toBe(0);
      // Another guest's press is not this page's.
      await pressBack(7);
      expect(await pagesBack()).toBe(0);
      await pressBack(GUEST_ID);
      await expect.poll(pagesBack).toBe(1);
      await expect(overlay).toBeVisible();
      await pressBack(GUEST_ID);
      await expect(overlay).toHaveCount(0);
      expect(await pagesBack()).toBe(1);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });
  });

  test.describe('opening a link (#1470)', () => {
    const FIRST = 'https://example.com/first';
    const SECOND = 'https://example.com/second';
    const PASTED = 'https://example.com/pasted';
    const opening =(page: Page) => page.getByTestId('artifact-link-opening');
    const spinner = (page: Page) => page.getByTestId('artifact-link-spinner');
    const overview = (page: Page) => page.getByTestId('artifacts-view-overview');
    const live = (page: Page) => page.getByTestId('artifact-live-link');
    const linkCard = (page: Page, url: string) => page.locator(`[data-testid="artifacts-view-link-card"][data-artifact-url="${url}"]`);

    type LinkPlan = { failure?: string; unopened?: boolean };
    type LinkWindow = Window & {
      __mockLinkCopies: Record<string, LinkPlan & { gate?: Promise<void> }>;
      __openLinkGates: Record<string, () => void>;
      __mockSnapshotOriginalCalls?: { url: string }[];
    };
    /** Hold a link's copy until `release`, which can say how it ends. */
    const hold = (page: Page, url: string) => page.evaluate((link) => {
      const host = window as unknown as LinkWindow;
      host.__openLinkGates = host.__openLinkGates ?? {};
      const gate = new Promise<void>((resolve) => { host.__openLinkGates[link] = resolve; });
      host.__mockLinkCopies = { ...host.__mockLinkCopies, [link]: { gate } };
    }, url);
    const release = (page: Page, url: string, plan: LinkPlan = {}) => page.evaluate(([link, ending]) => {
      const host = window as unknown as LinkWindow;
      host.__mockLinkCopies = { ...host.__mockLinkCopies, [link]: ending };
      host.__openLinkGates[link]();
    }, [url, plan] as const);
    const plan = (page: Page, url: string, ending: LinkPlan) => page.evaluate(([link, next]) => {
      const host = window as unknown as LinkWindow;
      host.__mockLinkCopies = { ...host.__mockLinkCopies, [link]: next };
    }, [url, ending] as const);
    const copiesAsked = (page: Page) => page.evaluate(() => ((window as unknown as LinkWindow).__mockSnapshotOriginalCalls ?? []).map((call) => call.url));
    const listed = (page: Page) => page.evaluate(async (projectId) => (await window.electronAPI.localArtifacts.list('task-art', projectId)).length, PROJECT_ID);

    type PageEvent = { name: string; isMainFrame?: boolean };
    const dispatchPageEvents = (page: Page, events: PageEvent[]) => page.getByTestId('artifact-live-link-webview').evaluate((element, sent) => {
      for (const { name, ...details } of sent) element.dispatchEvent(Object.assign(new Event(name), details));
    }, events);
    /** The live page as Electron reports it: the link loading, then each `later` event. */
    const livePageEvents = (page: Page, later: PageEvent[] = []) => dispatchPageEvents(page, [{ name: 'did-navigate' }, { name: 'did-stop-loading' }, ...later]);
    /**
     * Holds back the timers the live page's cover cap and the jar sync cap set (both 3000 ms), so the
     * cover lifts only on `did-stop-loading` until `release` runs them. No wall-clock is read.
     */
    const holdCoverCap = (page: Page) => page.evaluate(() => {
      type Held = { held: Map<number, () => void>; hold: boolean };
      const host = window as unknown as { __coverCap: Held };
      const held = new Map<number, () => void>();
      host.__coverCap = { held, hold: true };
      let nextId = -1;
      const realSetTimeout = window.setTimeout.bind(window);
      const realClearTimeout = window.clearTimeout.bind(window);
      window.setTimeout = ((callback: () => void, delay?: number, ...rest: unknown[]) => {
        if (host.__coverCap.hold && delay === 3000) {
          nextId -= 1;
          held.set(nextId, callback);
          return nextId;
        }
        return realSetTimeout(callback, delay, ...rest);
      }) as unknown as typeof window.setTimeout;
      window.clearTimeout = ((id?: number) => {
        if (typeof id === 'number' && held.delete(id)) return;
        realClearTimeout(id);
      }) as typeof window.clearTimeout;
    });
    const releaseCoverCap = (page: Page) => page.evaluate(() => {
      const state = (window as unknown as { __coverCap: { held: Map<number, () => void>; hold: boolean } }).__coverCap;
      state.hold = false;
      const callbacks = Array.from(state.held.values());
      state.held.clear();
      for (const callback of callbacks) callback();
      return callbacks.length;
    });
    const SIGN_IN = [{ name: 'did-navigate' }, { name: 'did-stop-loading' }];

    const LINKS_SCRIPT = `window.__mockPreConfigure(function (state) {
      state.tasks.find(function (task) { return task.id === 'task-art'; }).artifacts = ${JSON.stringify([
        { url: FIRST, name: 'First page', source: 'user', added_at: '2026-12-01T10:00:00.000Z' },
        { url: SECOND, name: 'Second page', source: 'user', added_at: '2026-12-01T10:00:00.000Z' },
      ])};
    });`;

    async function openLinkedTask(seed: Record<string, unknown> = {}, extraScript = ''): Promise<Page> {
      const page = await openTaskWindow(seed, LINKS_SCRIPT + extraScript);
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(overview(page)).toBeVisible();
      return page;
    }

    test('a click opens the link at once, and a copy that ends late moves nothing on screen', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask({}, designAgentSeed('thinking', true));

      await test.step('the link shows its name, the way back and a spinner, and nothing that needs a copy', async () => {
        await hold(page, FIRST);
        await linkCard(page, FIRST).click();
        await expect(spinner(page)).toBeVisible();
        await expect(page.getByTestId('artifact-link-opening-name')).toHaveText('First page');
        for (const testId of ['artifacts-view-edit', 'artifact-viewer-frame', 'artifact-zoom-value', 'artifacts-view-timeline', 'artifact-publish']) {
          await expect(page.getByTestId(testId)).toHaveCount(0);
        }
        // The way back to the agent needs no copy, so it shows while the link loads (#1489).
        await expect(page.getByTestId('artifacts-view-agent')).toBeVisible();
        // The Designer works while the link opens, and the sign says so (#1526).
        await expect(opening(page).getByTestId('artifacts-designer-dots')).toHaveAttribute('data-working', 'true');
        await expect(opening(page).getByTestId('artifacts-designer-edge')).toHaveAttribute('data-working', 'true');
      });

      await test.step('Back works while it loads, its card spins, and New canvas stays usable', async () => {
        await page.getByTestId('artifacts-view-back').click();
        await expect(overview(page)).toBeVisible();
        await expect(linkCard(page, FIRST).getByTestId('artifacts-view-link-card-busy')).toBeVisible();
        await expect(page.getByTestId('artifacts-view-new-canvas')).toBeEnabled();
      });

      await test.step('the copy that ends now is kept, and the overview stays', async () => {
        await release(page, FIRST);
        await expect(linkCard(page, FIRST).getByTestId('artifact-card-age')).toBeVisible();
        await expect(linkCard(page, FIRST).getByTestId('artifacts-view-link-card-busy')).toHaveCount(0);
        await expect(overview(page)).toBeVisible();
        await expect(opening(page)).toHaveCount(0);
      });
    });

    test('a second link opens while the first is still copied, and the first ending leaves it on screen', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask();
      await hold(page, FIRST);
      await linkCard(page, FIRST).click();
      await expect(spinner(page)).toBeVisible();
      await page.getByTestId('artifacts-view-back').click();

      await test.step('the second opens its own view, then its copy in the same place', async () => {
        await hold(page, SECOND);
        await linkCard(page, SECOND).click();
        await expect(page.getByTestId('artifact-link-opening-name')).toHaveText('Second page');
        await release(page, SECOND);
        await expect(page.getByTestId('artifacts-view-name')).toContainText('Second page');
        await expect(opening(page)).toHaveCount(0);
      });

      await test.step('the first is saved, and the second stays', async () => {
        await release(page, FIRST);
        await expect.poll(() => listed(page)).toBe(2);
        // The list the save asked for has landed, so a jump would have shown by now.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(page.getByTestId('artifacts-view-name')).toContainText('Second page');
      });
    });

    test('a link that can\'t be opened shows its live page, and leaving it copies again only once the page has moved', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask({}, designAgentSeed('thinking', true));
      await plan(page, FIRST, { unopened: true });
      // The cover's 3 s cap is held back, so only the page's own events can lift the cover until a step lets it run.
      await holdCoverCap(page);

      await test.step('the live page comes up and nothing is saved', async () => {
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await expect(page.getByTestId('artifact-live-link-webview')).toHaveAttribute('src', FIRST);
        await expect(page.getByTestId('artifact-live-link-webview')).toHaveAttribute('partition', 'persist:kng-projartifactsview-taskart');
        expect(await listed(page)).toBe(0);
        // The live page covers the view's edge, so it draws one of its own (#1526).
        await expect(live(page).getByTestId('artifacts-designer-edge')).toHaveAttribute('data-working', 'true');
      });

      await test.step('the app\'s own surface covers the page until it has loaded, so no white box shows', async () => {
        const covering = page.getByTestId('artifact-live-link-loading');
        await expect(covering).toBeVisible();
        // The link itself, then a router rewriting its address and a frame loading, all before the page has
        // loaded. None of them lifts the cover, and none of them counts as the person moving the page.
        await dispatchPageEvents(page, [
          { name: 'did-navigate' },
          { name: 'did-navigate-in-page', isMainFrame: true },
          { name: 'did-frame-navigate', isMainFrame: false },
        ]);
        await expect(covering).toBeVisible();
        // Only the page finishing loading lifts it here, since the cap is held.
        await dispatchPageEvents(page, [{ name: 'did-stop-loading' }]);
        await expect(covering).toHaveCount(0);
        // A frame inside the page that moves is not the page moving.
        await dispatchPageEvents(page, [{ name: 'did-navigate-in-page', isMainFrame: false }]);
      });

      await test.step('Escape from a page only looked at goes straight to the overview, with no second copy', async () => {
        // Held, so a copy asked for here would keep its spinner up.
        await hold(page, FIRST);
        await page.keyboard.press('Escape');
        await expect(overview(page)).toBeVisible();
        expect(await copiesAsked(page)).toEqual([FIRST]);
        await expect(live(page)).toHaveCount(0);
        await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
        await expect(linkCard(page, FIRST).getByTestId('artifact-card-age')).toHaveCount(0);
        expect(await listed(page)).toBe(0);
      });

      await test.step('leaving one that moved copies once more, and one still not opened ends on the overview', async () => {
        await plan(page, FIRST, { unopened: true });
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await livePageEvents(page, [{ name: 'did-navigate-in-page', isMainFrame: true }]);
        await page.keyboard.press('Escape');
        await expect(overview(page)).toBeVisible();
        await expect(live(page)).toHaveCount(0);
        expect(await copiesAsked(page)).toEqual([FIRST, FIRST, FIRST]);
        expect(await listed(page)).toBe(0);
      });

      await test.step('a sign-in form in a frame of the page counts as moving it, once the page has loaded', async () => {
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await livePageEvents(page, [{ name: 'did-frame-navigate', isMainFrame: false }]);
        await page.keyboard.press('Escape');
        await expect(overview(page)).toBeVisible();
        await expect(live(page)).toHaveCount(0);
        // The click copied once, and so did leaving a page that moved.
        expect(await copiesAsked(page)).toEqual([FIRST, FIRST, FIRST, FIRST, FIRST]);
      });

      await test.step('the cover lifts after its cap even when the page never reports it has loaded', async () => {
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await expect(page.getByTestId('artifact-live-link-loading')).toBeVisible();
        // Only the link itself arrived: no did-stop-loading, as for a page that keeps loading.
        await dispatchPageEvents(page, [{ name: 'did-navigate' }]);
        await expect(page.getByTestId('artifact-live-link-loading')).toBeVisible();
        expect(await releaseCoverCap(page)).toBeGreaterThan(0);
        await expect(page.getByTestId('artifact-live-link-loading')).toHaveCount(0);
        // The cap uncovered it without any move, so leaving asks for no copy beyond the click's own.
        await page.keyboard.press('Escape');
        await expect(overview(page)).toBeVisible();
        expect(await copiesAsked(page)).toEqual([FIRST, FIRST, FIRST, FIRST, FIRST, FIRST]);
      });

      await test.step('leaving it after a sign-in shows the spinner, then the copied artifact', async () => {
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await livePageEvents(page, SIGN_IN);
        await hold(page, FIRST);
        await page.getByTestId('artifact-live-link-chip').click();
        await expect(live(page)).toHaveCount(0);
        await expect(spinner(page)).toBeVisible();
        await release(page, FIRST);
        await expect(page.getByTestId('artifacts-view-name')).toContainText('First page');
        expect(await listed(page)).toBe(1);
      });
    });

    test('the live page takes the keyboard only while the person has not moved it since the click', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask();
      const loadLivePage = () => page.getByTestId('artifact-live-link-webview').evaluate((element) => {
        const guest = element as HTMLElement & { getWebContentsId: () => number; focus: () => void };
        const host = window as unknown as { __liveFocuses: number };
        host.__liveFocuses = 0;
        guest.getWebContentsId = () => 77;
        guest.focus = () => { host.__liveFocuses += 1; };
        guest.dispatchEvent(new Event('dom-ready'));
        return host.__liveFocuses;
      });

      await plan(page, FIRST, { unopened: true });
      await linkCard(page, FIRST).click();
      await expect(live(page)).toBeVisible();
      expect(await loadLivePage()).toBe(1);
      await page.getByTestId('artifact-live-link-chip').click();
      await expect(overview(page)).toBeVisible();

      await hold(page, SECOND);
      await linkCard(page, SECOND).click();
      await expect(spinner(page)).toBeVisible();
      await page.evaluate(() => {
        const field = document.createElement('textarea');
        document.body.append(field);
        field.focus();
      });
      await release(page, SECOND, { unopened: true });
      await expect(live(page)).toBeVisible();
      expect(await loadLivePage()).toBe(0);
    });

    test('a copy that fails says why in place and can be tried again, and says it in a toast once left', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask();
      const REASON = 'claude.ai did not show this canvas\'s boards in time.';

      await test.step('the reason is in the view, with no toast', async () => {
        await plan(page, FIRST, { failure: REASON });
        await linkCard(page, FIRST).click();
        await expect(page.getByTestId('artifact-link-failure')).toContainText(REASON);
        expect(await toastCountRightNow(page)).toBe(0);
      });

      await test.step('trying again copies and shows it', async () => {
        await hold(page, FIRST);
        await page.getByTestId('artifact-link-retry').click();
        await expect(spinner(page)).toBeVisible();
        await release(page, FIRST);
        await expect(page.getByTestId('artifacts-view-name')).toContainText('First page');
      });

      await test.step('a failure after the person went back is a toast, and the overview stays', async () => {
        await page.getByTestId('artifacts-view-back').click();
        await hold(page, SECOND);
        await linkCard(page, SECOND).click();
        await expect(spinner(page)).toBeVisible();
        await page.getByTestId('artifacts-view-back').click();
        await release(page, SECOND, { failure: REASON });
        await expect(page.getByText("Couldn't bring it in")).toBeVisible();
        await expect(overview(page)).toBeVisible();
      });
    });

    test('popped out: a late copy moves nothing, and Escape leaves the live page without closing the window', async () => {
      test.setTimeout(45_000);
      await waitForViteReady(VITE_URL);
      const browser = await chromium.launch({ headless: true });
      browsers.push(browser);
      const page = await (await browser.newContext({ viewport: { width: 1200, height: 820 } })).newPage();
      await page.addInitScript({ path: MOCK_SCRIPT });
      await page.addInitScript(preConfigScript({}));
      await page.addInitScript(`${LINKS_SCRIPT}
        window.electronAPI.popOut.descriptor = { kind: 'task-detail', params: {
          taskId: 'task-art', projectId: '${PROJECT_ID}', taskDisplayId: 1, taskTitle: 'Artifacts task', artifactsView: true,
        } };
        window.__windowCloses = 0;
        window.electronAPI.window.close = function () { window.__windowCloses += 1; };`);
      await gotoVite(page, VITE_URL);
      await expect(overview(page)).toBeVisible();

      await test.step('a link opens at once, Back works, and the second stays as the first ends', async () => {
        await hold(page, FIRST);
        await linkCard(page, FIRST).click();
        await expect(spinner(page)).toBeVisible();
        await page.getByTestId('artifacts-view-back').click();
        await linkCard(page, SECOND).click();
        await expect(page.getByTestId('artifacts-view-name')).toContainText('Second page');
        await release(page, FIRST, { unopened: true });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(page.getByTestId('artifacts-view-name')).toContainText('Second page');
      });

      await test.step('the live page, Escape with no sign-in, then a sign-in', async () => {
        await page.getByTestId('artifacts-view-back').click();
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(overview(page)).toBeVisible();
        expect(await page.evaluate(() => (window as unknown as { __windowCloses: number }).__windowCloses)).toBe(0);
        await linkCard(page, FIRST).click();
        await expect(live(page)).toBeVisible();
        await livePageEvents(page, SIGN_IN);
        await plan(page, FIRST, {});
        await page.getByTestId('artifact-live-link-chip').click();
        await expect(page.getByTestId('artifacts-view-name')).toContainText('First page');
      });
    });

    test('a link pasted while a file is being brought in still opens, and the file that lands later stays a card', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask();
      // A file with a path on disk is held by the mock until __mockFinishArtifactImport() is called.
      await page.evaluate(() => { (window as unknown as { __mockArtifactImportToHost: { totalBytes: number } }).__mockArtifactImportToHost = { totalBytes: 1000 }; });
      await hold(page, FIRST);

      await test.step('a dropped file is being brought in, and a pasted link opens beside it', async () => {
        await overview(page).evaluate((element) => {
          const transfer = new DataTransfer();
          transfer.items.add(new File(['x'], 'brief.txt', { type: 'text/plain' }));
          element.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
        });
        await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __mockFinishArtifactImport?: unknown }).__mockFinishArtifactImport)).toBe('function');
        await page.evaluate((link) => {
          const transfer = new DataTransfer();
          transfer.setData('text/plain', link);
          document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
        }, FIRST);
        await expect(spinner(page)).toBeVisible();
        await expect(page.getByTestId('artifact-link-opening-name')).toHaveText('First page');
      });

      await test.step('the file lands after the person moved on: the link stays open and the file is a card', async () => {
        await page.evaluate(() => (window as unknown as { __mockFinishArtifactImport: () => void }).__mockFinishArtifactImport());
        await expect.poll(() => listed(page)).toBe(1);
        // The list the import asked for has landed, so a jump to the file would have shown by now.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(spinner(page)).toBeVisible();
        await expect(page.getByTestId('artifacts-view-name')).toHaveCount(0);
        await page.getByTestId('artifacts-view-back').click();
        await expect(overview(page)).toBeVisible();
        await expect(page.getByTestId('artifacts-view-card')).toHaveCount(1);
        await expect(page.getByTestId('artifacts-view-card')).toContainText('brief');
      });
    });

    test('the mouse back button leaves a link being opened, and the forward button does not jump to the artifact left before', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask(LOCAL_ARTIFACTS);
      // Leave an artifact first, so the forward button has somewhere to go.
      await page.getByTestId('artifacts-view-card').first().click();
      await expect(page.getByTestId('artifact-version-chip')).toBeVisible();
      await page.getByTestId('artifacts-view-back').click();
      await expect(overview(page)).toBeVisible();

      await hold(page, FIRST);
      await linkCard(page, FIRST).click();
      await expect(spinner(page)).toBeVisible();

      await test.step('forward does nothing while the link is open', async () => {
        // Playwright's mouse has no back or forward button, so the press is dispatched as the browser sends it.
        await opening(page).dispatchEvent('mouseup', { button: 4, bubbles: true });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(spinner(page)).toBeVisible();
        await expect(page.getByTestId('artifact-version-chip')).toHaveCount(0);
      });

      await test.step('back returns to the overview', async () => {
        await opening(page).dispatchEvent('mouseup', { button: 3, bubbles: true });
        await expect(overview(page)).toBeVisible();
        await expect(opening(page)).toHaveCount(0);
      });

      await test.step('the link did not take the place of the artifact left before it, which forward opens', async () => {
        await overview(page).dispatchEvent('mouseup', { button: 4, bubbles: true });
        await expect(page.getByTestId('artifact-version-chip')).toBeVisible();
      });
    });

    test('a live page that goes with its window is not loaded again when the window reopens', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask();
      await plan(page, FIRST, { unopened: true });
      await linkCard(page, FIRST).click();
      await expect(live(page)).toBeVisible();

      // The window closing is not a way of leaving the page: it goes with its window. A pointer press
      // outside the page would leave it first, so the close button is pressed from the keyboard.
      await page.getByTestId('task-detail-close').focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('task-detail-dialog')).toHaveCount(0);

      await page.locator('[data-task-id="task-art"]').getByText('Artifacts task').first().click();
      await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
      await expect(overview(page)).toBeVisible();
      await expect(live(page)).toHaveCount(0);
      await expect(opening(page)).toHaveCount(0);
    });

    test('a page an older build saved in a link\'s place has no picture, loads nothing, and a click tries the link', async () => {
      test.setTimeout(45_000);
      const page = await openLinkedTask({
        'task-art': [{
          id: 'art-old', taskId: 'task-art', name: 'Page not found', kind: 'page',
          original: { kind: 'web', url: FIRST, file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z', standIn: true },
          versions: [], nextVersion: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
        }, {
          id: 'art-good', taskId: 'task-art', name: 'Second page', kind: 'page',
          original: { kind: 'web', url: SECOND, file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z' },
          versions: [], nextVersion: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
        }, {
          // A link the person pasted, so no task link carries it: its record has a card of its own.
          id: 'art-pasted', taskId: 'task-art', name: 'Sign in', kind: 'page',
          original: { kind: 'web', url: PASTED, file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z', standIn: true },
          versions: [], nextVersion: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
        }],
      });
      const ownCard = page.getByTestId('artifacts-view-card');

      // The good copy is taken again as before, so once it is, the old one had its turn and was passed over.
      await expect.poll(() => page.evaluate(() => ((window as unknown as { __mockRetakeOriginalCalls?: { artifactId: string }[] }).__mockRetakeOriginalCalls ?? []).map((call) => call.artifactId))).toEqual(['art-good']);
      await expect(linkCard(page, SECOND).getByTestId('artifacts-view-link-card-busy')).toHaveCount(0);
      expect(await copiesAsked(page)).toEqual([]);
      await expect(linkCard(page, FIRST).getByTestId('artifact-card-age')).toHaveCount(0);
      await expect(linkCard(page, FIRST).getByTestId('artifact-card-still')).toHaveCount(0);

      await linkCard(page, FIRST).click();
      await expect(page.getByTestId('artifacts-view-name')).toBeVisible();
      expect(await copiesAsked(page)).toEqual([FIRST]);
      // It is filled in where it was: no second card, no second record.
      expect(await listed(page)).toBe(3);

      await test.step('one with a card of its own shows no picture or age either, and its click tries the link', async () => {
        await page.getByTestId('artifacts-view-back').click();
        await expect(ownCard).toContainText('Sign in');
        await expect(ownCard.getByTestId('artifact-card-age')).toHaveCount(0);
        await expect(ownCard.getByTestId('artifact-card-still')).toHaveCount(0);
        await ownCard.click();
        await expect(page.getByTestId('artifacts-view-name')).toContainText('Sign in');
        expect(await copiesAsked(page)).toEqual([FIRST, PASTED]);
        expect(await listed(page)).toBe(3);
      });
    });
  });

  test('an artifact opens on its newest version, and a version delete is confirmed', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Pricing page');
    await expect(cards.first()).toContainText('v3');

    const chip = page.getByTestId('artifact-version-chip');
    // Nothing has been left yet, so the mouse's forward button opens nothing.
    await page.getByTestId('artifacts-view-overview').dispatchEvent('mouseup', { button: 4, bubbles: true });
    await cards.first().click();
    await expect(chip).toHaveText('v3');

    await test.step('the menu portals out of the window and Escape closes only the menu', async () => {
      await chip.click();
      const menu = page.getByTestId('artifact-version-menu');
      await expect(menu).toBeVisible();
      await expect(menu.getByTestId('artifact-version-row')).toHaveCount(3);
      const insideWindow = await menu.evaluate((element) => Boolean(element.closest('[data-testid="task-detail-dialog"]')));
      expect(insideWindow).toBe(false);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });

    await test.step('the version shown has the tick and the full fill, and hover on another is weaker', async () => {
      await chip.click();
      const menu = page.getByTestId('artifact-version-menu');
      const rows = menu.getByTestId('artifact-version-row');
      const shownRow = rows.filter({ hasText: 'v3' });
      const otherRow = rows.filter({ hasText: 'v1' });
      // One tick, on the version shown, in a slot every row keeps so the labels line up.
      await expect(menu.getByTestId('artifact-version-tick')).toHaveCount(1);
      await expect(shownRow.getByTestId('artifact-version-tick')).toHaveCount(1);
      await expect(shownRow).toHaveAttribute('data-current', 'true');
      await expect(shownRow.getByTestId('artifact-version-age')).toBeVisible();
      const labelLefts = await rows.evaluateAll((elements) => elements.map((element) => {
        const label = Array.from(element.querySelectorAll('span')).find((span) => /^v\d+$/.test(span.textContent ?? ''));
        return label ? Math.round(label.getBoundingClientRect().left) : Number.NaN;
      }));
      expect(new Set(labelLefts).size).toBe(1);

      const fillOf = (locator: typeof shownRow) => locator.evaluate((element) => getComputedStyle(element).backgroundColor);
      const shownFill = await fillOf(shownRow);
      expect(shownFill).not.toBe('rgba(0, 0, 0, 0)');
      await otherRow.getByRole('menuitem').hover();
      // Wait out the colour transition before reading the hovered fill.
      await expect.poll(() => fillOf(otherRow)).not.toBe('rgba(0, 0, 0, 0)');
      await expect.poll(async () => {
        // rgb(), rgba(), or a space form with "/ alpha" (oklab, color()).
        const alphaOf = (color: string) => {
          const slash = /\/\s*([\d.]+)\s*\)$/.exec(color);
          if (slash) return Number(slash[1]);
          const parts = color.slice(color.indexOf('(') + 1, -1).split(',');
          return parts.length === 4 ? Number(parts[3]) : 1;
        };
        return alphaOf(await fillOf(otherRow)) < alphaOf(shownFill);
      }).toBe(true);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    });

    await test.step('picking v1 shows it, and its delete asks first', async () => {
      await chip.click();
      const rows = page.getByTestId('artifact-version-row');
      await rows.filter({ hasText: 'v1' }).getByRole('menuitem').click();
      await expect(chip).toHaveText('v1');
      await expect(page.getByTestId('artifact-delete-previous')).toHaveCount(0);

      await chip.click();
      const menu = page.getByTestId('artifact-version-menu');
      const confirm = page.getByTestId('artifact-delete-confirm');
      await rows.filter({ hasText: 'v2' }).getByTestId('artifact-version-delete').click();
      await expect(confirm).toContainText('Delete v2?');
      // The menu waits behind the confirm, inert, and a cancel lands back on it.
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('inert', '');
      // Behind the dialog, but still in front of the task window it belongs to.
      const stacking = await page.evaluate(() => {
        const zOf = (selector: string) => Number(getComputedStyle(document.querySelector(selector) as Element).zIndex);
        const dialogRoot = document.querySelector('[data-testid="artifact-delete-confirm"]')?.closest('.fixed');
        return {
          menu: zOf('[data-testid="artifact-version-menu"]'),
          windows: zOf('[data-testid="window-overlay"]'),
          dialog: dialogRoot ? Number(getComputedStyle(dialogRoot).zIndex) : Number.NaN,
        };
      });
      expect(stacking.menu).toBeGreaterThan(stacking.windows);
      expect(stacking.menu).toBeLessThan(stacking.dialog);
      await page.getByTestId('artifact-delete-confirm-cancel').click();
      await expect(confirm).toHaveCount(0);
      await expect(menu).not.toHaveAttribute('inert', '');
      await expect(rows).toHaveCount(3);

      await rows.filter({ hasText: 'v2' }).getByTestId('artifact-version-delete').click();
      await page.getByTestId('artifact-delete-confirm-confirm').click();
      await expect(confirm).toHaveCount(0);
      await expect(menu).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'v2' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });

    await test.step('the back button returns to the overview', async () => {
      await page.getByTestId('artifacts-view-back').click();
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
    });

    await test.step('so does the mouse back button over the bar, and the right button does not', async () => {
      await page.getByTestId('artifacts-view-card').first().click();
      const chip = page.getByTestId('artifact-version-chip');
      await expect(chip).toBeVisible();
      // Playwright's mouse has no back button, so the press is dispatched as the browser sends it.
      await chip.dispatchEvent('mouseup', { button: 2, bubbles: true });
      await expect(chip).toBeVisible();
      await chip.dispatchEvent('mouseup', { button: 3, bubbles: true });
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
    });

    await test.step('the mouse forward button goes back into the artifact just left, whichever way it was left', async () => {
      const overview = page.getByTestId('artifacts-view-overview');
      const chip = page.getByTestId('artifact-version-chip');
      for (const leave of [null, () => page.getByTestId('artifacts-view-back').click()]) {
        await leave?.();
        await expect(overview).toBeVisible();
        await overview.dispatchEvent('mouseup', { button: 4, bubbles: true });
        await expect(chip).toBeVisible();
      }
      // In an open artifact there is nothing to go forward to.
      await chip.dispatchEvent('mouseup', { button: 4, bubbles: true });
      await expect(chip).toBeVisible();
    });
  });

  test('images: a paste or a drop on the message box becomes a row with a thumbnail, sent by its path', async () => {
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    const box = page.getByTestId('artifact-notes');
    const field = page.getByTestId('artifact-notes-input');
    const notes = page.getByTestId('artifact-note');
    const sends = () => page.evaluate(() => (window as unknown as { __mockArtifactSends?: Array<{ input: { notes: Array<{ number: number; text: string }>; images: Array<{ number: number; path: string }> } }> }).__mockArtifactSends ?? []);
    /**
     * One event carrying a file, as a browser makes it for a paste or a drag over `testId`, with
     * `text` beside it on the clipboard when given. Answers whether the app took the event.
     */
    const carry = (testId: string, type: string, mediaType: string, text?: string) => page.evaluate(async ({ target, eventType, fileType, beside }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 300;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob as Blob], 'shot', { type: fileType }));
      if (beside !== null) transfer.setData('text/plain', beside);
      const init = { bubbles: true, cancelable: true };
      const event = eventType === 'paste'
        ? new ClipboardEvent(eventType, { ...init, clipboardData: transfer })
        : new DragEvent(eventType, { ...init, dataTransfer: transfer });
      document.querySelector(`[data-testid="${target}"]`)?.dispatchEvent(event);
      return event.defaultPrevented;
    }, { target: testId, eventType: type, fileType: mediaType, beside: text ?? null });

    await test.step('a paste adds Image 1, whose tip shows the whole image', async () => {
      await field.fill('Like this');
      expect(await carry('artifact-notes-input', 'paste', 'image/png')).toBe(true);
      await expect(notes).toHaveCount(1);
      await expect(notes.nth(0)).toContainText('Image 1');
      await expect(field).toHaveValue('Like this');
      await notes.nth(0).getByTestId('artifact-note-image').hover();
      await expect(page.getByTestId('artifact-note-image-whole')).toBeVisible();
    });

    await test.step('text beside a picture on the clipboard, as a copied spreadsheet cell is, pastes as text', async () => {
      // Left to the browser, which pastes the text. A paste the box takes is prevented at once.
      expect(await carry('artifact-notes-input', 'paste', 'image/png', 'A1')).toBe(false);
      await expect(notes).toHaveCount(1);
    });

    await test.step('an image held over the box lights it, and any other file does not', async () => {
      await carry('artifact-notes', 'dragover', 'text/plain');
      await expect(box).not.toHaveAttribute('data-image-over');
      await carry('artifact-notes', 'dragover', 'image/png');
      await expect(page.getByTestId('artifact-notes-drop-hint')).toHaveText('Drop to add it as a note');
      await carry('artifact-notes', 'drop', 'image/png');
      await expect(box).not.toHaveAttribute('data-image-over');
      await expect(notes).toHaveCount(2);
      await expect(notes.nth(1)).toContainText('Image 2');
    });

    await test.step('four notes fit, and a fifth scrolls with the app\'s own scrollbar', async () => {
      const list = page.getByTestId('artifact-notes-list');
      const overflow = () => list.evaluate((element) => element.scrollHeight - element.clientHeight);
      await carry('artifact-notes', 'drop', 'image/png');
      await carry('artifact-notes', 'drop', 'image/png');
      await expect(notes).toHaveCount(4);
      expect(await overflow()).toBe(0);
      await carry('artifact-notes', 'drop', 'image/png');
      await expect(notes).toHaveCount(5);
      expect(await overflow()).toBeGreaterThan(0);
      // scrollbar-width turns every ::-webkit-scrollbar style off, which left a white system scrollbar.
      expect(await list.evaluate((element) => getComputedStyle(element).scrollbarWidth)).toBe('auto');
      for (let count = 4; count >= 2; count -= 1) {
        await notes.nth(count).getByRole('button').last().click();
        await expect(notes).toHaveCount(count);
      }
    });

    await test.step('a drop beside the box does nothing', async () => {
      await carry('artifacts-view', 'drop', 'image/png');
      await carry('artifact-notes', 'drop', 'text/plain');
      await expect(notes).toHaveCount(2);
    });

    await test.step('a send held for the next agent keeps the images, and one an agent takes clears them', async () => {
      await page.evaluate(() => { (window as unknown as { __mockArtifactSendResult: unknown }).__mockArtifactSendResult = { outcome: 'held', sessionId: null, imagesNotSent: [1, 2] }; });
      await field.press('Enter');
      await expect.poll(async () => (await sends()).length).toBe(1);
      const [first] = await sends();
      // The message is the third row, after the two images.
      expect(first.input.notes.map((note) => [note.number, note.text])).toEqual([[3, 'Like this']]);
      expect(first.input.images.map((image) => image.number)).toEqual([1, 2]);
      await expect(notes).toHaveCount(2);
      await page.evaluate(() => { (window as unknown as { __mockArtifactSendResult: unknown }).__mockArtifactSendResult = { outcome: 'sent', sessionId: 'session-1' }; });
      await field.press('Enter');
      await expect(notes).toHaveCount(0);
      await page.evaluate(() => { delete (window as unknown as { __mockArtifactSendResult?: unknown }).__mockArtifactSendResult; });
    });
  });

  test('notes: a mark opens a field beside it, Enter adds the note, Escape drops only the mark, and Enter in the message field sends all', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v3');

    const field = page.getByTestId('artifact-notes-input');
    const notes = page.getByTestId('artifact-note');
    const markField = page.getByTestId('artifact-mark-note-input');
    const taskWindow = page.getByTestId('task-detail-dialog');
    await expect(field).toHaveAttribute('placeholder', "Send a message to the task's agent");

    const push = (event: unknown) => page.evaluate((pushed) => (window as unknown as ViewerStubWindow).__pushViewerEvent(pushed), event);
    /** A click on a still board, which main answers with the element under it. Each element has
     * a place of its own, since a pick nested in another mark's element joins that mark. */
    let picks = 0;
    const pick = async (selector: string) => {
      const top = 10 + picks * 40;
      picks += 1;
      await page.evaluate(({ picked, y }) => {
        (window as unknown as ViewerStubWindow).__mockArtifactPick = { selector: picked, text: picked, rect: { x: 10, y, width: 80, height: 20 } };
      }, { picked: selector, y: top });
      await push({ type: 'pick', board: 0, boardTitle: 'Pricing', x: 20, y: 20, frameUrl: 'about:blank' });
      await expect(markField).toBeFocused();
    };

    await stubViewer(page);

    await test.step('a click on a board opens a field at the mark, and Enter adds what was typed as the next note', async () => {
      await pick('h1');
      // Blank text is no note, and a held key is one press that started before the text did.
      await markField.press('Enter');
      await expect(notes).toHaveCount(0);
      await markField.fill('Make the header blue');
      await page.keyboard.down('Enter');
      await expect(notes).toHaveCount(1);
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(1);
      await pick('.plan-3');
      await markField.fill('Drop the third plan');
      await markField.press('Enter');
      await expect(notes).toHaveCount(2);
      await expect(notes.nth(0)).toContainText('Make the header blue');
      await expect(notes.nth(1)).toContainText('Drop the third plan');
      // Each added note hands the canvas the keyboard back, so its zoom keys work.
      expect(await page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.focuses)).toBe(2);
      await expect(field).toHaveAttribute('placeholder', 'Add a message');
    });

    await test.step('Escape drops only the mark being written: the notes and the task window stay', async () => {
      await pick('footer');
      await markField.fill('Never mind');
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(2);
      await expect(taskWindow).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.focuses)).toBe(3);
    });

    await test.step('a click that picks nothing drops an empty mark, as Escape does, and keeps one with a note typed', async () => {
      await pick('aside');
      await push({ type: 'pickMissed' });
      await expect(markField).toHaveCount(0);
      // A board's empty page names no element, which is a miss too.
      await pick('aside');
      await page.evaluate(() => { (window as unknown as ViewerStubWindow).__mockArtifactPick = null; });
      await push({ type: 'pick', board: 0, boardTitle: 'Pricing', x: 5, y: 5, frameUrl: 'about:blank' });
      await expect(markField).toHaveCount(0);
      await pick('aside');
      await markField.fill('Keep me');
      await push({ type: 'pickMissed' });
      await expect(markField).toHaveValue('Keep me');
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(2);
    });

    await test.step('a double click takes back only the pick its first click added', async () => {
      // How many elements the waiting mark holds, as the canvas was last told.
      const pendingSelectors = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks
        .filter((mark) => mark.pending)
        .flatMap((mark) => mark.rects ?? []).length);
      await page.evaluate(() => {
        (window as unknown as ViewerStubWindow).__mockArtifactPick = { selector: 'nav', text: 'nav', rect: { x: 10, y: 400, width: 80, height: 20 } };
      });
      await push({ type: 'pick', pickId: 7, board: 0, boardTitle: 'Pricing', x: 20, y: 20, frameUrl: 'about:blank' });
      await expect(markField).toBeFocused();
      await page.evaluate(() => {
        (window as unknown as ViewerStubWindow).__mockArtifactPick = { selector: 'main', text: 'main', rect: { x: 10, y: 450, width: 80, height: 20 } };
      });
      await push({ type: 'pick', pickId: 8, board: 0, boardTitle: 'Pricing', x: 20, y: 70, frameUrl: 'about:blank' });
      await expect.poll(pendingSelectors).toBe(2);
      await push({ type: 'pickWithdrawn', pickId: 8 });
      await expect.poll(pendingSelectors).toBe(1);
      await expect(markField).toHaveCount(1);
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
    });

    await test.step('a click on a mark opens its note to rewrite, and a row moves the canvas to its mark', async () => {
      await push({ type: 'mark', number: 2 });
      await expect(markField).toHaveValue('Drop the third plan');
      await markField.fill('Drop the fourth plan');
      await markField.press('Enter');
      await expect(notes.nth(1)).toContainText('Drop the fourth plan');
      await notes.nth(1).getByTestId('artifact-note-glide').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.glides.length)).toBe(1);
    });

    await test.step('a row removes its note', async () => {
      await notes.nth(0).getByTestId('artifact-note-remove').click();
      await expect(notes).toHaveCount(1);
      await expect(notes.nth(0)).toContainText('Drop the fourth plan');
    });

    await test.step('the toolbar: Draw is lit first, the lit one turns off, its keys work it, and the canvas hears each choice', async () => {
      const draw = page.getByTestId('artifact-tool-draw');
      const select = page.getByTestId('artifact-tool-select');
      const sentTool = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.tools.at(-1));
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await expect(select).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(sentTool).toBe('draw');
      // Each tip is the button's word and its key (#1523), and only the key is read out after the name.
      await expect(draw).toHaveAccessibleDescription('1');
      await expect(select).toHaveAccessibleDescription('2');
      // Select took Box's drag, so there is no third tool.
      await expect(page.getByTestId('artifact-tool-box')).toHaveCount(0);
      await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(sentTool).toBe('none');
      await select.click();
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(sentTool).toBe('select');
      // 2 turns Select off, and 2 again turns it on. With the keyboard in the canvas, the canvas passes them on.
      await page.getByTestId('artifacts-view').press('2');
      await expect(select).toHaveAttribute('aria-pressed', 'false');
      await page.getByTestId('artifacts-view').press('2');
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('artifacts-view').press('1');
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'tool', tool: 'select' }));
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      // A digit typed into a field is text, not a tool key.
      await field.press('1');
      await expect(field).toHaveValue('1');
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await field.fill('');
      await field.blur();
      // Left on Draw, as later tests expect a canvas to open.
      await page.getByTestId('artifacts-view').press('1');
      await expect.poll(sentTool).toBe('draw');
    });

    await test.step('turning a tool off, or swapping it, drops a waiting mark with nothing typed, and keeps one with a note (#1508)', async () => {
      const draw = page.getByTestId('artifact-tool-draw');
      const select = page.getByTestId('artifact-tool-select');
      const pendingMarks = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks.filter((mark) => mark.pending).length);
      // A stroke, then Select: the stroke goes with its empty field, and nobody is asked.
      await push({ type: 'stroke', board: 0, boardTitle: 'Pricing', points: [{ x: 10, y: 300 }, { x: 110, y: 340 }], boardWidth: 1280, boardHeight: 800 });
      await expect(markField).toBeFocused();
      await select.click();
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await expect(markField).toHaveCount(0);
      await expect.poll(pendingMarks).toBe(0);
      // A pick, then Select off.
      await pick('nav');
      await select.click();
      await expect(select).toHaveAttribute('aria-pressed', 'false');
      await expect(markField).toHaveCount(0);
      await expect.poll(pendingMarks).toBe(0);
      // A pick with a note typed stays across a swap to Draw.
      await select.click();
      await pick('header');
      await markField.fill('Keep me');
      await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await expect(markField).toHaveValue('Keep me');
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(1);
    });

    await test.step('a tool hotkey, and Play, drop a waiting mark with nothing typed, as the toolbar buttons do (#1508)', async () => {
      const draw = page.getByTestId('artifact-tool-draw');
      const select = page.getByTestId('artifact-tool-select');
      const pendingMarks = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks.filter((mark) => mark.pending).length);
      const stroke = () => push({ type: 'stroke', board: 0, boardTitle: 'Pricing', points: [{ x: 10, y: 300 }, { x: 110, y: 340 }], boardWidth: 1280, boardHeight: 800 });
      await expect(draw).toHaveAttribute('aria-pressed', 'true');

      // The hotkey for the other tool, pressed with the keyboard out of the field.
      await stroke();
      await expect(markField).toBeFocused();
      await markField.blur();
      await page.getByTestId('artifacts-view').press('2');
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await expect(markField).toHaveCount(0);
      await expect.poll(pendingMarks).toBe(0);
      await page.getByTestId('artifacts-view').press('1');
      await expect(draw).toHaveAttribute('aria-pressed', 'true');

      // Play hands the page its input, so the lit tool goes off and the empty field goes with it.
      await stroke();
      await expect(markField).toBeFocused();
      await push({ type: 'live', board: 0 });
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      await expect(markField).toHaveCount(0);
      await expect.poll(pendingMarks).toBe(0);
      await push({ type: 'live', board: null });
      await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
    });

    await test.step('the zoom control: the percentage goes to 100%, and one fit at a time stays lit until a drag or a second click', async () => {
      const percent = page.getByTestId('artifact-zoom-value');
      const fitView = page.getByTestId('artifact-fit-view');
      const fitWidth = page.getByTestId('artifact-fit-width');
      const size = async () => {
        const box = await page.getByTestId('artifact-zoom').boundingBox();
        return [box?.x, box?.width];
      };
      // No number until the canvas says where it opened.
      await expect(percent).toHaveText('');
      const atFull = await size();
      await push({ type: 'view', x: 0, y: 0, zoom: 1 });
      await expect(percent).toHaveText('100%');
      expect(await size()).toEqual(atFull);
      await push({ type: 'view', x: 0, y: 0, zoom: 1.4 });
      await expect(percent).toHaveText('140%');
      expect(await size()).toEqual(atFull);
      await page.getByTestId('artifact-zoom-percent').click();
      await expect(percent).toHaveText('100%');

      await fitView.click();
      await expect(percent).toHaveText('80%');
      await expect(fitView).toHaveAttribute('aria-pressed', 'true');
      expect(await size()).toEqual(atFull);
      await push({ type: 'view', x: 0, y: 40, zoom: 0.8 });
      await expect(fitView).toHaveAttribute('aria-pressed', 'false');
      await push({ type: 'view', x: 0, y: 0, zoom: 0.8, fit: 'view' });
      await expect(fitView).toHaveAttribute('aria-pressed', 'true');
      await fitWidth.click();
      await expect(percent).toHaveText('90%');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'true');
      await expect(fitView).toHaveAttribute('aria-pressed', 'false');
      expect(await size()).toEqual(atFull);
      await fitView.click();
      await expect(fitView).toHaveAttribute('aria-pressed', 'true');
      await fitView.click();
      await expect(percent).toHaveText('100%');
      await expect(fitView).toHaveAttribute('aria-pressed', 'false');
      expect(await page.evaluate(() => {
        const { resets, widthFits, fits } = (window as unknown as ViewerStubWindow).__viewerStub;
        return { resets, widthFits, fits };
      })).toEqual({ resets: 2, widthFits: 1, fits: 2 });
    });

    await test.step('3, 4 and 5 press the zoom control, from the view and from the canvas, and a digit typed in the field is text (#1523)', async () => {
      const percent = page.getByTestId('artifact-zoom-value');
      const fitWidth = page.getByTestId('artifact-fit-width');
      const fitView = page.getByTestId('artifact-fit-view');
      const view = page.getByTestId('artifacts-view');
      const pressCounts = () => page.evaluate(() => {
        const { resets, widthFits, fits } = (window as unknown as ViewerStubWindow).__viewerStub;
        return { resets, widthFits, fits };
      });
      await expect(page.getByTestId('artifact-zoom-percent')).toHaveAccessibleDescription('Reset zoom to 100% (3)');
      // The fits' tips repeat their names, so only the key is read out.
      await expect(fitWidth).toHaveAccessibleDescription('4');
      await expect(fitView).toHaveAccessibleDescription('5');

      await view.press('4');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'true');
      await view.press('5');
      await expect(fitView).toHaveAttribute('aria-pressed', 'true');
      await view.press('3');
      await expect(percent).toHaveText('100%');
      await expect(fitView).toHaveAttribute('aria-pressed', 'false');

      // Ctrl+0 resets with the keyboard in the app too, not only inside the canvas's page.
      await view.press('4');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'true');
      await view.press('ControlOrMeta+0');
      await expect(percent).toHaveText('100%');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'false');

      // A key pressed in the canvas's own page comes back as an event. A lit fit turns off.
      await push({ type: 'zoomKey', zoom: 'width' });
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'true');
      await push({ type: 'zoomKey', zoom: 'width' });
      await expect(percent).toHaveText('100%');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'false');

      const before = await pressCounts();
      await field.press('5');
      await expect(field).toHaveValue('5');
      expect(await pressCounts()).toEqual(before);
      await field.fill('');
      await field.blur();

      // A held key acts once: the second press of a pair is a repeat.
      await view.focus();
      await page.keyboard.down('5');
      await page.keyboard.down('5');
      await page.keyboard.up('5');
      await expect(fitView).toHaveAttribute('aria-pressed', 'true');
      expect(await pressCounts()).toEqual({ ...before, fits: before.fits + 1 });
      await view.press('3');
      await expect(percent).toHaveText('100%');
    });

    await test.step('a stroke takes the keyboard, and a save landing while the person types moves no key (#1482)', async () => {
      // A save reloads the page, which clears its marks until the view sends them again: a place
      // read in between finds no mark, as the real viewer's did in /preview.
      const saveLands = async () => {
        await page.evaluate(() => {
          (window as unknown as ViewerStubWindow).__viewerStub.marks = [];
          (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x: 0, y: 0, zoom: 1 });
        });
        await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks.length)).toBe(0);
        await push({ type: 'loaded', version: 3, kind: 'canvas', boards: 1 });
        await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks.some((mark) => mark.pending))).toBe(true);
      };
      await push({ type: 'stroke', board: 0, boardTitle: 'Pricing', points: [{ x: 10, y: 300 }, { x: 110, y: 340 }], boardWidth: 1280, boardHeight: 800 });
      await expect(markField).toBeFocused();
      await page.keyboard.type('Wider');
      await markField.evaluate((element) => { element.dataset.probe = 'kept'; });
      await saveLands();
      await page.keyboard.type(' gap');
      await expect(markField).toHaveValue('Wider gap');
      await expect(markField).toBeFocused();
      await expect(markField).toHaveAttribute('data-probe', 'kept');

      // The message box keeps the keyboard too: the mark's field coming back takes nothing.
      await field.click();
      await page.keyboard.type('Overall');
      await saveLands();
      await page.keyboard.type(' too');
      await expect(field).toHaveValue('Overall too');
      await expect(field).toBeFocused();
      await expect(markField).toHaveValue('Wider gap');
      await field.fill('');
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(1);
    });

    await test.step('the draft is still there after the overview and back', async () => {
      await page.getByTestId('artifacts-view-back').click();
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
      await page.getByTestId('artifacts-view-card').first().click();
      await expect(notes).toHaveCount(1);
    });

    await test.step('Escape clears a typed message and keeps the notes, the view and the window', async () => {
      await field.fill('Never mind');
      await field.press('Escape');
      await expect(field).toHaveValue('');
      await expect(field).toBeFocused();
      await expect(notes).toHaveCount(1);
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(taskWindow).toBeVisible();
    });

    await test.step('a message typed and not sent is still there after the view is put away and shown again', async () => {
      await field.fill('Half a thought');
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(field).toHaveValue('Half a thought');
      await stubViewer(page);
    });

    await test.step('text typed at a mark is still there after the view is put away and shown again', async () => {
      await pick('h3');
      await markField.fill('Half a note');
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await page.getByTestId('artifacts-view-toggle').click();
      await stubViewer(page);
      await expect(markField).toHaveValue('Half a note');
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(1);
    });

    await test.step('a note being rewritten keeps the rewrite after the view is put away and shown again', async () => {
      await push({ type: 'mark', number: 1 });
      await expect(markField).toHaveValue('Drop the fourth plan');
      await markField.fill('Drop the fifth plan');
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await page.getByTestId('artifacts-view-toggle').click();
      await stubViewer(page);
      await expect(markField).toHaveValue('Drop the fifth plan');
      await markField.press('Enter');
      await expect(notes.nth(0)).toContainText('Drop the fifth plan');
      await expect(markField).toHaveCount(0);
    });

    await test.step('Enter in the message field sends every note with the message as the last, then clears', async () => {
      await field.fill('Say the total on the button');
      await field.press('Enter');
      await expect(notes).toHaveCount(0);
      await expect(field).toHaveValue('');
      const sends = await page.evaluate(() => (window as unknown as { __mockArtifactSends?: Array<{ taskId: string; input: { kind: string; artifactId: string; version: unknown; notes: Array<{ number: number; text: string }> } }> }).__mockArtifactSends ?? []);
      expect(sends).toHaveLength(1);
      expect(sends[0].taskId).toBe('task-art');
      expect(sends[0].input.kind).toBe('notes');
      expect(sends[0].input.artifactId).toBe('art-pricing');
      expect(sends[0].input.version).toBe(3);
      expect(sends[0].input.notes.map((note) => [note.number, note.text])).toEqual([
        [1, 'Drop the fifth plan'],
        [2, 'Say the total on the button'],
      ]);
      // The canvas moved so the picture holds every mark, and went back to where the user left it.
      await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.picture)).toEqual(['showMarks', 'returnFromMarks']);
    });

    const sendCount = () => page.evaluate(() => ((window as unknown as { __mockArtifactSends?: unknown[] }).__mockArtifactSends ?? []).length);

    await test.step('Ctrl+Enter sends with no field focused, and with the canvas focused, which passes it on', async () => {
      await stubViewer(page);
      await pick('h2');
      await markField.fill('A note sent from the window');
      await markField.press('Enter');
      await expect(notes).toHaveCount(1);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Control+Enter');
      await expect.poll(sendCount).toBe(2);
      await expect(notes).toHaveCount(0);

      await pick('h3');
      await markField.fill('A note sent from the canvas');
      await markField.press('Enter');
      await expect(notes).toHaveCount(1);
      await push({ type: 'send' });
      await expect.poll(sendCount).toBe(3);
      await expect(notes).toHaveCount(0);
    });

    await test.step('a send clears the fields at once, and the next one can be written and sent while it is on its way', async () => {
      await page.evaluate(() => {
        const target = window as unknown as { __mockArtifactSendGate: Promise<void> | null; __openArtifactSendGate: () => void };
        target.__mockArtifactSendGate = new Promise((resolve) => { target.__openArtifactSendGate = resolve; });
      });
      await pick('.plan-1');
      await markField.fill('Held while the agent starts');
      await markField.press('Control+Enter');
      await expect(markField).toHaveCount(0);
      await expect(notes).toHaveCount(0);
      await expect(field).toHaveAttribute('placeholder', 'Sending');
      await expect(page.getByTestId('artifact-notes-sending')).toBeVisible();

      await pick('.plan-2');
      await markField.fill('Written meanwhile');
      await markField.press('Enter');
      await expect(notes).toHaveCount(1);
      await field.fill('And a message');
      await field.press('Enter');
      await expect(notes).toHaveCount(0);
      await expect(field).toHaveValue('');
      await expect.poll(sendCount).toBe(5);

      await field.fill('Still typing');
      await page.evaluate(() => {
        const target = window as unknown as { __mockArtifactSendGate: Promise<void> | null; __openArtifactSendGate: () => void };
        target.__openArtifactSendGate();
        target.__mockArtifactSendGate = null;
      });
      await field.fill('');
      await expect(field).toHaveAttribute('placeholder', "Send a message to the task's agent");
      await expect(notes).toHaveCount(0);
      const sends = await page.evaluate(() => (window as unknown as { __mockArtifactSends: Array<{ input: { notes: Array<{ text: string }> } }> }).__mockArtifactSends);
      expect(sends.slice(3).map((send) => send.input.notes.map((note) => note.text))).toEqual([
        ['Held while the agent starts'],
        ['Written meanwhile', 'And a message'],
      ]);
    });

    await test.step('a send that fails brings its notes back', async () => {
      await page.evaluate(() => {
        const gate = Promise.reject(new Error('The agent could not start.'));
        gate.catch(() => undefined);
        (window as unknown as { __mockArtifactSendGate: Promise<void> | null }).__mockArtifactSendGate = gate;
      });
      await field.fill('Try this');
      await field.press('Enter');
      await expect(notes).toHaveCount(1);
      await expect(notes.nth(0)).toContainText('Try this');
      await expect(page.getByText("Couldn't send the notes")).toBeVisible();
      await page.evaluate(() => { (window as unknown as { __mockArtifactSendGate: Promise<void> | null }).__mockArtifactSendGate = null; });
      await notes.nth(0).getByTestId('artifact-note-remove').click();
      await expect(notes).toHaveCount(0);
    });

    await test.step('one kept for an agent that is not running says so', async () => {
      await page.evaluate(() => {
        const target = window as unknown as { __realSend: typeof window.electronAPI.localArtifacts.send };
        target.__realSend = window.electronAPI.localArtifacts.send;
        window.electronAPI.localArtifacts.send = async () => ({ outcome: 'held', sessionId: null });
      });
      await field.fill('For later');
      await field.press('Enter');
      await expect(page.getByText('Held for the next agent').last()).toBeVisible();
      await expect(notes).toHaveCount(0);
      await page.evaluate(() => {
        window.electronAPI.localArtifacts.send = (window as unknown as { __realSend: typeof window.electronAPI.localArtifacts.send }).__realSend;
      });
    });

    await test.step('a menu over the view keeps Ctrl+Enter', async () => {
      await field.fill('Not yet');
      await page.getByTestId('artifact-version-chip').click();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Control+Enter');
      await expect(field).toHaveValue('Not yet');
      expect(await sendCount()).toBe(6);
      await page.keyboard.press('Escape');
    });

    await test.step('selecting all the text never takes in the canvas, which would stay tinted', async () => {
      expect(await page.getByTestId('artifact-viewer-webview').evaluate((element) => getComputedStyle(element).userSelect)).toBe('none');
    });
  });

  test('the overview: a card shows its picture, its version and its age, New canvas opens a blank one, and a pasted link comes in', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(true, `window.__mockArtifactStills = { 'art-pricing': 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' };`);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    await expect(cards).toHaveCount(1);
    await expect(cards.first().getByTestId('artifact-card-still')).toBeVisible();
    await expect(cards.first().getByTestId('artifact-card-kind')).toHaveText('v3');
    // The version sits beside the name on a soft tint, so "v3" does not read as part of the name.
    expect(await cards.first().getByTestId('artifact-card-kind').evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await expect(cards.first().getByTestId('artifact-card-age')).toContainText('Updated');

    // New canvas comes before every artifact, so a long list never pushes it out of view.
    const overviewTiles = page.locator('[data-testid="artifacts-view-new-canvas"], [data-testid="artifacts-view-card"]');
    await expect(overviewTiles.first()).toHaveAttribute('data-testid', 'artifacts-view-new-canvas');
    await page.getByTestId('artifacts-view-new-canvas').click();
    await expect(page.getByTestId('artifact-pill')).toContainText('Untitled canvas');
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1');
    await page.getByTestId('artifacts-view-back').click();
    await expect(cards).toHaveCount(2);

    const paste = (text: string) => page.evaluate((pasted) => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', pasted);
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, text);
    // Text that is no link brings nothing in.
    await paste('just some words');
    await paste('https://example.com/pricing');
    await expect(page.getByTestId('artifact-pill')).toContainText('example.com');
    await page.getByTestId('artifacts-view-back').click();
    await expect(cards).toHaveCount(3);
  });

  test('the overview is a canvas: it opens fitted, zooms, pans, and a drag opens no card', async () => {
    test.setTimeout(45_000);
    const many = Array.from({ length: 10 }, (_, index) => ({
      ...LOCAL_ARTIFACTS['task-art'][0], id: `art-${index}`, name: `Sample ${index}`,
    }));
    const page = await openTaskWindow({ 'task-art': many });
    await page.getByTestId('artifacts-view-toggle').click();
    const canvas = page.getByTestId('artifacts-overview-canvas');
    const cards = page.getByTestId('artifacts-view-card');
    await expect(cards).toHaveCount(10);
    // Measured once the view has risen into place.
    await expect(page.getByTestId('artifacts-view')).not.toHaveAttribute('data-motion', /./);
    const zoomOf = async () => Number(await canvas.getAttribute('data-zoom'));
    const boxOf = async (card: ReturnType<Page['locator']>) => {
      const box = await card.boundingBox();
      if (!box) throw new Error('not drawn');
      return box;
    };
    const insideCanvas = async (card: ReturnType<Page['locator']>) => {
      const [view, box] = [await boxOf(canvas), await boxOf(card)];
      return box.x >= view.x - 1 && box.y >= view.y - 1 && box.x + box.width <= view.x + view.width + 1 && box.y + box.height <= view.y + view.height + 1;
    };
    const middleOf = async (card: ReturnType<Page['locator']>) => {
      const box = await boxOf(card);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    let fittedZoom = 1;

    await test.step('it opens in Fit view, every card whole', async () => {
      await expect(canvas).toHaveAttribute('data-fitted', 'true');
      fittedZoom = await zoomOf();
      expect(fittedZoom).toBeGreaterThanOrEqual(0.75);
      expect(fittedZoom).toBeLessThan(1);
      expect(await insideCanvas(page.getByTestId('artifacts-view-new-canvas'))).toBe(true);
      expect(await insideCanvas(cards.last())).toBe(true);
      await expect(page.getByTestId('artifact-fit-view')).toHaveAttribute('aria-pressed', 'true');
      // The cards wrap to the width by themselves.
      await expect(page.getByTestId('artifact-fit-width')).toHaveCount(0);
      await expect(page.getByTestId('artifact-zoom-value')).toHaveText(`${Math.round(fittedZoom * 100)}%`);
    });

    await test.step('with everything showing, the wheel moves nothing and Fit view stays on', async () => {
      const before = await boxOf(cards.first());
      const middle = await middleOf(cards.first());
      await page.mouse.move(middle.x, middle.y);
      await page.mouse.wheel(0, 300);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect((await boxOf(cards.first())).y).toBeCloseTo(before.y, 0);
      await expect(canvas).toHaveAttribute('data-fitted', 'true');
    });

    await test.step('Ctrl+wheel zooms at the pointer and Fit view goes off', async () => {
      const middle = await middleOf(cards.nth(8));
      await page.mouse.move(middle.x, middle.y);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -500);
      await page.keyboard.up('Control');
      await expect.poll(zoomOf).toBeGreaterThan(fittedZoom * 1.5);
      await expect(canvas).toHaveAttribute('data-fitted', 'false');
      await expect(page.getByTestId('artifact-fit-view')).toHaveAttribute('aria-pressed', 'false');
    });

    await test.step('a drag that starts on a card pans and opens nothing', async () => {
      const before = await boxOf(cards.nth(8));
      const middle = await middleOf(cards.nth(8));
      await page.mouse.move(middle.x, middle.y);
      await page.mouse.down();
      await page.mouse.move(middle.x + 60, middle.y + 40, { steps: 6 });
      await page.mouse.up();
      const after = await boxOf(cards.nth(8));
      expect(after.x - before.x).toBeGreaterThan(40);
      expect(after.y - before.y).toBeGreaterThan(20);
      await expect(page.getByTestId('artifact-pill')).toHaveCount(0);
      await expect(canvas).toBeVisible();
    });

    await test.step('the wheel pans, and stops at the first row', async () => {
      const view = await boxOf(canvas);
      await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
      const topOf = async () => Math.round((await boxOf(page.getByTestId('artifacts-view-new-canvas'))).y - view.y);
      await page.mouse.wheel(0, 5000);
      await expect.poll(topOf).toBeLessThan(0);
      await page.mouse.wheel(0, -5000);
      await expect.poll(topOf).toBe(12);
    });

    await test.step('a card the keyboard reaches comes into view', async () => {
      expect(await insideCanvas(cards.last())).toBe(false);
      // The last input was a key, so the focus is the keyboard's.
      await page.keyboard.press('Shift');
      await cards.last().focus();
      const view = await boxOf(canvas);
      await expect.poll(async () => (await boxOf(cards.last())).y).toBeLessThan(view.y + view.height);
      // Moved by the canvas itself, never by a scroll that would leave the cards out of place.
      expect(await canvas.evaluate((element) => [element.scrollTop, element.scrollLeft])).toEqual([0, 0]);
    });

    await test.step('Fit view brings every card back, Ctrl+0 goes to 100%, and Ctrl+Plus zooms in', async () => {
      // Each card glides there, from where it was drawn.
      const before = await boxOf(cards.last());
      const started = await page.evaluate(() => {
        (document.querySelector('[data-testid="artifact-fit-view"]') as HTMLElement).click();
        const all = [...document.querySelectorAll('[data-testid="artifacts-view-card"]')];
        const last = all[all.length - 1].getBoundingClientRect();
        // The canvas animates its grid cells, and a card may sit in a cell of its own (a published one's share button beside it).
        const layer = document.querySelector('[data-testid="artifacts-overview-canvas"]')?.firstElementChild;
        const cellOf = (card: Element): Element => {
          let node = card;
          while (node.parentElement && node.parentElement !== layer) node = node.parentElement;
          return node;
        };
        return { gliding: all.filter((card) => cellOf(card).getAnimations().some((animation) => !(animation instanceof CSSTransition))).length, x: last.x, y: last.y };
      });
      expect(started.gliding).toBe(10);
      expect(Math.abs(started.x - before.x)).toBeLessThan(2);
      expect(Math.abs(started.y - before.y)).toBeLessThan(2);
      await expect(canvas).toHaveAttribute('data-fitted', 'true');
      expect(await zoomOf()).toBeCloseTo(fittedZoom, 2);
      await expect.poll(() => insideCanvas(cards.last())).toBe(true);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Control+0');
      await expect(page.getByTestId('artifact-zoom-value')).toHaveText('100%');
      await expect(canvas).toHaveAttribute('data-fitted', 'false');
      await page.keyboard.press('Control+=');
      await expect(page.getByTestId('artifact-zoom-value')).toHaveText('120%');
    });

    await test.step('5 fits every card and turns a lit fit off, and 3 goes to 100% (#1523)', async () => {
      const zoomValue = page.getByTestId('artifact-zoom-value');
      await page.keyboard.press('5');
      await expect(canvas).toHaveAttribute('data-fitted', 'true');
      await page.keyboard.press('5');
      await expect(canvas).toHaveAttribute('data-fitted', 'false');
      await expect(zoomValue).toHaveText('100%');
      await page.keyboard.press('Control+=');
      await expect(zoomValue).toHaveText('120%');
      await page.keyboard.press('3');
      await expect(zoomValue).toHaveText('100%');
      // A held 5 acts once: the second keydown is a repeat. One repeat, since a second would flip the fit back.
      await page.keyboard.down('5');
      await expect(canvas).toHaveAttribute('data-fitted', 'true');
      await page.keyboard.down('5');
      await page.keyboard.up('5');
      // Read once: the canvas writes this as it handles the key.
      expect(await canvas.getAttribute('data-fitted')).toBe('true');
      await page.keyboard.press('5');
      await expect(canvas).toHaveAttribute('data-fitted', 'false');
      await expect(zoomValue).toHaveText('100%');
    });

    await test.step('a click opens the card', async () => {
      await page.getByTestId('artifact-fit-view').click();
      await cards.nth(5).click();
      await expect(page.getByTestId('artifact-pill')).toContainText('Sample 5');
    });
  });

  test('the agent bar and the button\'s Designer badge: its state on the button with the view closed and in the bar with it open, a slide open, a drag that every task remembers, then the task agent, then no agent', async () => {
    test.setTimeout(60_000);
    const page = await openTaskWindow(true, designAgentSeed());
    const endSession = (sessionId: string) => page.evaluate((endedId) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessions: Array<{ id: string; status: string }> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({
        sessions: state.sessions.map((session) => (session.id === endedId ? { ...session, status: 'exited' } : session)),
      }));
    }, sessionId);
    const toggle = page.getByTestId('artifacts-view-toggle');
    const badge = page.getByTestId('artifacts-designer-state');
    const handle = page.getByTestId('artifact-agent-drawer-handle');
    const body = page.getByTestId('artifact-agent-drawer-body');
    const runsOn = page.getByTestId('artifact-agent-drawer-runs-on').locator('span');
    const setActivity = (sessionId: string, activity: string) => page.evaluate(([id, value]) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({ sessionActivity: { ...state.sessionActivity, [id]: value } }));
    }, [sessionId, activity]);
    const setDesignAgent = (designAgent: object | null) => page.evaluate((chosen) => {
      const stores = (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: { artifacts?: object } }) => object) => void } } }).__zustandStores;
      stores.config.setState((state) => ({ config: { ...state.config, artifacts: { ...state.config.artifacts, designAgent: chosen } } }));
    }, designAgent);

    const patchDesignSession = (patch: object) => page.evaluate((fields) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessions: Array<{ id: string }> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({
        sessions: state.sessions.map((session) => (session.id === 'sess-design' ? { ...session, ...fields } : session)),
      }));
    }, patch);

    await test.step('with the view closed, the button says whether the Designer works or waits, and its tip does not change', async () => {
      // Nobody has messaged this one yet.
      await expect(badge).toHaveAttribute('data-badge', 'attention');
      await expect(toggle).toHaveAccessibleName('Toggle artifacts, Designer waiting');
      // The tip keeps to the action and its hotkey, the same with a Designer and without one.
      await expect(toggle).toHaveAccessibleDescription(/^Show artifacts/);
      const tip = await toggle.getAttribute('aria-description') ?? '';
      await setActivity('sess-design', 'thinking');
      await expect(badge).toHaveAttribute('data-badge', 'running');
      await expect(toggle).toHaveAccessibleName('Toggle artifacts, Designer working');
      await expect(toggle).toHaveAccessibleDescription(tip);
      // Motion means something works, on this badge as on the Browser button's (#1518).
      const runningAnimations = () => badge.evaluate((element) => element.getAnimations({ subtree: true }).length);
      await expect.poll(runningAnimations).toBe(1);
      await setActivity('sess-design', 'idle');
      await expect(badge).toHaveAttribute('data-badge', 'attention');
      await expect.poll(runningAnimations).toBe(0);
      await patchDesignSession({ status: 'exited' });
      await expect(badge).toHaveCount(0);
      await expect(toggle).toHaveAccessibleName('Toggle artifacts');
      await expect(toggle).toHaveAccessibleDescription(tip);
      await patchDesignSession({ status: 'running' });
      await expect(badge).toHaveAttribute('data-badge', 'attention');
    });

    await test.step('the edit form\'s bar has its own button, with the same badge and name', async () => {
      const dialog = page.getByTestId('task-detail-dialog');
      await dialog.getByRole('button', { name: 'Actions', exact: true }).click();
      await page.getByRole('menu').getByRole('button', { name: 'Edit' }).click();
      // Only the form's bar has this divider, so what is read below is the form's button.
      const formBar = page.getByTestId('task-detail-titlebar').filter({ has: page.getByTestId('edit-titlebar-divider') });
      const formToggle = formBar.getByTestId('artifacts-view-toggle');
      const formBadge = formBar.getByTestId('artifacts-designer-state');
      await expect(formBadge).toHaveAttribute('data-badge', 'attention');
      await expect(formToggle).toHaveAccessibleName('Toggle artifacts, Designer waiting');
      await setActivity('sess-design', 'thinking');
      await expect(formBadge).toHaveAttribute('data-badge', 'running');
      await expect(formToggle).toHaveAccessibleName('Toggle artifacts, Designer working');
      await setActivity('sess-design', 'idle');
      await expect(formBadge).toHaveAttribute('data-badge', 'attention');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(formBar).toHaveCount(0);
      await expect(badge).toHaveAttribute('data-badge', 'attention');
    });

    const mark = handle.locator('[data-mark]');
    const designerSays = (state: 'waiting' | 'working') => expect(toggle).toHaveAccessibleName(`Toggle artifacts, Designer ${state}`);
    await toggle.click();
    await page.getByTestId('artifacts-view-card').first().click();

    await test.step('a Design agent nobody messaged shows no bar, unless it waits on a person, and the button says it waits', async () => {
      await setDesignAgent({ agent: 'claude', model: 'haiku', effort: 'low' });
      await expect(page.getByTestId('artifact-notes-input')).toHaveAttribute('placeholder', 'Send a message to the Designer');
      await expect(handle).toHaveCount(0);
      await designerSays('waiting');
      // It was asked for as the canvas opened, before any message, and again once the task has its worktree.
      const warmsAskedFor = () => page.evaluate(() => (window as unknown as { __mockArtifactWarms?: string[] }).__mockArtifactWarms);
      await expect.poll(warmsAskedFor).toEqual(['task-art']);
      await page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { board: { setState: (update: (state: { tasks: Array<{ id: string }> }) => object) => void } } }).__zustandStores;
        stores.board.setState((state) => ({
          tasks: state.tasks.map((task) => (task.id === 'task-art' ? { ...task, worktree_path: '/mock/worktrees/1' } : task)),
        }));
      });
      await expect.poll(warmsAskedFor).toEqual(['task-art', 'task-art']);
      await setActivity('sess-design', 'permission');
      await expect(handle).toBeVisible();
      await designerSays('waiting');
      await setActivity('sess-design', 'idle');
      await expect(handle).toHaveCount(0);
      await patchDesignSession({ startStalled: true });
      await expect(handle).toBeVisible();
      await patchDesignSession({ startStalled: false });
      await expect(handle).toHaveCount(0);
    });

    await test.step('once messaged, the handle names the agent behind its mark, and the button has no badge while the view is open', async () => {
      await patchDesignSession({ hasUserInput: true });
      await setActivity('sess-design', 'thinking');
      await expect(handle).toContainText('Designer');
      await expect(handle).toHaveAttribute('aria-expanded', 'false');
      await designerSays('working');
      await expect(badge).toHaveCount(0);
      await expect(mark).toHaveAttribute('data-mark', 'agent-working');
      await expect(mark).toHaveClass(/text-active/);
      await setActivity('sess-design', 'permission');
      await expect(mark).toHaveAttribute('data-mark', 'agent-question');
      await expect(mark).toHaveClass(/text-attention/);
      await setActivity('sess-design', 'idle');
      await expect(mark).toHaveAttribute('data-mark', 'agent-idle');
      await setActivity('sess-design', 'thinking');
      await expect(mark).toHaveAttribute('data-mark', 'agent-working');
      await expect(body).toHaveCount(0);
    });

    await test.step('a pill each for what it runs on: what it was started with, then what it reports', async () => {
      await expect(runsOn).toHaveText(['Claude', 'haiku', 'low', 'Bypass']);
      await page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionUsage: object }) => object) => void } } }).__zustandStores;
        stores.session.setState((state) => ({
          sessionUsage: { ...state.sessionUsage, 'sess-design': { model: { id: 'claude-haiku-5-5', displayName: 'Haiku 5.5', effort: 'medium', reportedByAgent: true } } },
        }));
      });
      await expect(runsOn).toHaveText(['Claude', 'Haiku 5.5', 'medium', 'Bypass']);
    });

    const turnTime = page.getByTestId('artifact-agent-drawer-turn-time');
    const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

    await test.step('how long its turn takes: nothing before the first, a count while one runs, then its length until the next', async () => {
      await expect(turnTime).toHaveCount(0);
      // Read loosely: the count goes on while the test looks at it.
      await patchDesignSession({ designAgentTurnStartedAt: secondsAgo(125) });
      await expect(turnTime).toHaveText(/^2m \d+s$/);
      await expect(turnTime).toHaveAccessibleDescription('This turn');
      const first = await turnTime.textContent() ?? '';
      await expect(turnTime).not.toHaveText(first);

      await patchDesignSession({ designAgentTurnStartedAt: undefined, designAgentLastTurnMs: 760_000 });
      await expect(turnTime).toHaveText('12m 40s');
      await expect(turnTime).toHaveAccessibleDescription('Last turn');

      await patchDesignSession({ designAgentTurnStartedAt: secondsAgo(0), designAgentLastTurnMs: undefined });
      await expect(turnTime).toHaveText(/^\d+s$/);
      await expect(turnTime).toHaveAccessibleDescription('This turn');
      await patchDesignSession({ designAgentTurnStartedAt: undefined, designAgentLastTurnMs: 760_000 });
    });

    await test.step('the time sits right after the pills, and in a narrow bar they give way and it stays whole', async () => {
      const measure = () => handle.evaluate((element) => {
        const box = (testId: string) => {
          const found = element.querySelector(`[data-testid="${testId}"]`);
          if (!found) throw new Error(`no ${testId}`);
          return found.getBoundingClientRect();
        };
        const pills = box('artifact-agent-drawer-runs-on');
        const time = box('artifact-agent-drawer-turn-time');
        return { pillsWidth: pills.width, gap: time.left - pills.right, timeWidth: time.width, roomAfter: element.getBoundingClientRect().right - time.right };
      });
      const wide = await measure();
      expect(wide.gap).toBeGreaterThan(4);
      expect(wide.gap).toBeLessThan(8);
      await handle.evaluate((element) => { element.style.width = '300px'; });
      const narrow = await measure();
      expect(narrow.pillsWidth).toBeLessThan(wide.pillsWidth - 1);
      expect(Math.abs(narrow.timeWidth - wide.timeWidth)).toBeLessThan(1);
      expect(narrow.roomAfter).toBeGreaterThan(0);
      await handle.evaluate((element) => { element.style.width = ''; });
    });

    await test.step('it works from the moment the first message is sent, with no wait on the person before it starts', async () => {
      await setActivity('sess-design', 'idle');
      await designerSays('waiting');
      await patchDesignSession({ hasUserInput: false });
      await expect(handle).toHaveCount(0);
      await page.evaluate(() => {
        const target = window as unknown as { __openSendGate: () => void; __sentArtifact: { artifactId: string; projectId: string } };
        const gate = new Promise<void>((resolve) => { target.__openSendGate = resolve; });
        window.electronAPI.localArtifacts.send = async (_taskId, input, projectId) => {
          target.__sentArtifact = { artifactId: input.artifactId, projectId };
          await gate;
          return { outcome: 'sent', sessionId: 'sess-design' };
        };
      });
      await page.getByTestId('artifact-notes-input').fill('Bigger title');
      await page.getByTestId('artifact-notes-input').press('Enter');
      await expect(handle).toBeVisible();
      await designerSays('working');
      // Its activity still reads as idle here, and the mark says it works all the same.
      await expect(mark).toHaveAttribute('data-mark', 'agent-working');
      await expect(mark).toHaveAccessibleName('Working');
      // A question of its own still shows.
      await setActivity('sess-design', 'permission');
      await designerSays('waiting');
      await setActivity('sess-design', 'idle');
      await designerSays('working');
      // Every state it draws from here, so one frame of amber between the send landing and the turn starting fails.
      // The button's name is watched, since it stays when the badge is taken down and drawn again.
      await toggle.evaluate((element) => {
        const target = window as unknown as { __namesSeen: string[] };
        target.__namesSeen = [];
        new MutationObserver(() => target.__namesSeen.push(element.getAttribute('aria-label') ?? '')).observe(element, { attributes: true, attributeFilter: ['aria-label'] });
      });
      // Main marks the session messaged as the paste goes in, before the send answers.
      await patchDesignSession({ hasUserInput: true });
      await page.evaluate(() => (window as unknown as { __openSendGate: () => void }).__openSendGate());
      await expect(page.getByTestId('artifact-notes-sending')).toHaveCount(0);
      await setActivity('sess-design', 'thinking');
      await designerSays('working');
      expect(await page.evaluate(() => (window as unknown as { __namesSeen: string[] }).__namesSeen)).toEqual([]);
      await setActivity('sess-design', 'idle');
      // Main says the turn that read the message ended, so nothing is on its way to the agent.
      await page.evaluate(() => {
        const target = window as unknown as {
          __sentArtifact: { artifactId: string; projectId: string };
          __mockEndArtifactBuild: (event: object) => void;
        };
        target.__mockEndArtifactBuild({ ...target.__sentArtifact, taskId: 'task-art', sessionId: 'sess-design' });
      });
      await designerSays('waiting');
      await setActivity('sess-design', 'thinking');
      await setDesignAgent(null);
    });

    await test.step('with the setting cleared, a message goes to the task\'s agent and the Designer still waits', async () => {
      await setActivity('sess-design', 'idle');
      await designerSays('waiting');
      await page.evaluate(() => {
        const target = window as unknown as { __openSendGate: () => void; __sentArtifact: { artifactId: string; projectId: string } | null; __namesSeen: string[] };
        const gate = new Promise<void>((resolve) => { target.__openSendGate = resolve; });
        target.__sentArtifact = null;
        // The observer from the step above is still on the button.
        target.__namesSeen = [];
        window.electronAPI.localArtifacts.send = async (_taskId, input, projectId) => {
          target.__sentArtifact = { artifactId: input.artifactId, projectId };
          await gate;
          return { outcome: 'sent', sessionId: 'sess-art' };
        };
      });
      await page.getByTestId('artifact-notes-input').fill('Smaller title');
      await page.getByTestId('artifact-notes-input').press('Enter');
      // In flight, so the badge below is read while a message is on its way.
      await expect(page.getByTestId('artifact-notes-sending')).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __sentArtifact: object | null }).__sentArtifact)).not.toBeNull();
      await designerSays('waiting');
      await expect(toggle).toHaveAccessibleName('Toggle artifacts, Designer waiting');
      await expect(page.getByTestId('artifact-notes-sending')).toBeVisible();
      await page.evaluate(() => (window as unknown as { __openSendGate: () => void }).__openSendGate());
      await expect(page.getByTestId('artifact-notes-sending')).toHaveCount(0);
      await designerSays('waiting');
      expect(await page.evaluate(() => (window as unknown as { __namesSeen: string[] }).__namesSeen)).toEqual([]);
      await page.evaluate(() => {
        const target = window as unknown as {
          __sentArtifact: { artifactId: string; projectId: string };
          __mockEndArtifactBuild: (event: object) => void;
        };
        target.__mockEndArtifactBuild({ ...target.__sentArtifact, taskId: 'task-art', sessionId: 'sess-art' });
      });
      await setActivity('sess-design', 'thinking');
      await designerSays('working');
      // The box names who takes the message, so a Designer at work that does not take it is not in it.
      await expect(page.getByTestId('artifact-notes-input')).toHaveAttribute('placeholder', 'Send a message to the task\'s agent');
    });

    const bodyHeight = () => body.evaluate((element) => Math.round(element.getBoundingClientRect().height));

    await test.step('a click opens the terminal to the default height', async () => {
      await handle.click();
      await expect(handle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('artifact-agent-terminal-pane')).toHaveAttribute('data-session-id', 'sess-design');
      await expect.poll(bodyHeight).toBe(280);
    });

    await test.step('dragging the top edge up makes it taller and saves one global height', async () => {
      const edge = page.getByTestId('artifact-agent-drawer-resize');
      const box = await edge.boundingBox();
      if (!box) throw new Error('the resize edge has no box');
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y - 60, { steps: 4 });
      // In the app the canvas is a page of its own, which takes a mouse that is over it. Here it
      // is a plain element, so this asks what is under the pointer instead.
      const underPointer = () => page.evaluate(([pointX, pointY]) => document.elementFromPoint(pointX, pointY)?.getAttribute('data-testid') ?? null, [x, y - 60]);
      await expect.poll(underPointer).toBe('artifact-agent-drawer-resize-shield');
      await page.mouse.move(x, y - 100, { steps: 4 });
      await page.mouse.up();
      await expect(page.getByTestId('artifact-agent-drawer-resize-shield')).toHaveCount(0);
      await expect.poll(bodyHeight).toBe(380);
      await expect.poll(() => page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { config: { getState: () => { config: { artifacts?: { drawerHeight?: number | null } } } } } }).__zustandStores;
        return stores.config.getState().config.artifacts?.drawerHeight ?? null;
      })).toBe(380);
    });

    await test.step('a click closes it, and it opens again at the saved height', async () => {
      await handle.click();
      await expect(body).toHaveCount(0);
      await expect(handle).toHaveAttribute('aria-expanded', 'false');
      await handle.click();
      await expect.poll(bodyHeight).toBe(380);
    });

    await test.step('above a tall terminal the Timeline leaves its pictures out, takes the keyboard, and its prompt can be selected', async () => {
      const slider = page.getByTestId('artifact-timeline-slider');
      await stubViewer(page);
      await page.getByTestId('artifacts-view-timeline').click();
      await expect(slider).toHaveAttribute('aria-valuetext', 'v3');
      await expect(page.getByTestId('artifact-timeline-card')).toHaveCount(0);
      await page.getByTestId('artifact-agent-terminal-pane').locator('.xterm-helper-textarea').focus();
      await slider.click();
      await expect(slider).toHaveAttribute('aria-valuetext', 'v2');
      await page.keyboard.press('ArrowLeft');
      await expect(slider).toHaveAttribute('aria-valuetext', 'v1');
      await page.getByTestId('artifact-timeline-prompt-text').dblclick({ position: { x: 20, y: 12 } });
      expect(await page.evaluate(() => window.getSelection()?.toString().trim())).not.toBe('');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('artifact-timeline')).toHaveCount(0);
    });

    await test.step('when the Design agent ends, the bar is the task agent, closed and with no mark, and the button names no Designer', async () => {
      await designerSays('working');
      await endSession('sess-design');
      await expect(toggle).toHaveAccessibleName('Toggle artifacts');
      await expect(mark).toHaveCount(0);
      await expect(handle).toContainText("Task's agent");
      await expect(turnTime).toHaveCount(0);
      await expect(runsOn).toHaveText(['Claude']);
      await expect(handle).toHaveAttribute('aria-expanded', 'false');
      await expect(body).toHaveCount(0);
      await handle.click();
      await expect(page.getByTestId('artifact-agent-terminal-pane')).toHaveAttribute('data-session-id', 'sess-art');
    });

    await test.step('with no agent left, the field gives way to Choose agent, which opens Settings > Artifacts', async () => {
      await endSession('sess-art');
      await expect(page.getByTestId('artifact-agent-drawer')).toHaveCount(0);
      await expect(page.getByTestId('artifact-no-agent')).toContainText('Set up an agent to draw or send notes');
      // Nothing to mark, but the zoom keys still work (#1523).
      const fitWidth = page.getByTestId('artifact-fit-width');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'false');
      await page.getByTestId('artifacts-view').press('4');
      await expect(fitWidth).toHaveAttribute('aria-pressed', 'true');
      // With the keyboard in the canvas they work too: it is sent the zoom combos and no tool's.
      await expect.poll(() => page.evaluate(() => {
        const sent = (window as unknown as ViewerStubWindow).__viewerStub.toolKeys.at(-1);
        if (sent === undefined) return 'none sent';
        const { combos, zoom } = JSON.parse(sent) as { combos: object; zoom: object };
        return { combos, zoom };
      })).toEqual({ combos: {}, zoom: { reset: '3', width: '4', view: '5' } });
      await page.getByTestId('artifact-choose-agent').click();
      await expect.poll(() => page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { config: { getState: () => { settingsOpen: boolean; lastSettingsTab: string | null } } } }).__zustandStores;
        const { settingsOpen, lastSettingsTab } = stores.config.getState();
        return { settingsOpen, lastSettingsTab };
      })).toEqual({ settingsOpen: true, lastSettingsTab: 'artifacts' });
    });
  });

  test('while the Designer works the canvas has an edge and accent dots, and nothing of it is left once its turn ends (#1526)', async () => {
    test.setTimeout(60_000);
    const page = await openTaskWindow(TWO_ARTIFACTS, designAgentSeed('thinking', true));
    const edge = page.getByTestId('artifacts-designer-edge');
    const dots = page.getByTestId('artifacts-designer-dots');
    const field = page.getByTestId('artifact-notes-input');
    const pauseMark = page.getByTestId('header-toggle-session-btn').locator('[data-mark]');
    const setActivity = (sessionId: string, activity: string) => page.evaluate(([id, value]) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({ sessionActivity: { ...state.sessionActivity, [id]: value } }));
    }, [sessionId, activity]);
    /** Every layer of the sign on screen: how opaque it is, and what moves in it. */
    const sign = () => page.evaluate(() => [...document.querySelectorAll('.kng-designer-sign')].map((element) => ({
      opacity: Number(getComputedStyle(element).opacity),
      moving: element.getAnimations({ subtree: true }).map((animation) => animation.constructor.name),
    })));
    const layers = (count: number, opacity: number, moving: string[]) => Array.from({ length: count }, () => ({ opacity, moving }));
    await page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: { artifacts?: object } }) => object) => void } } }).__zustandStores;
      stores.config.setState((state) => ({ config: { ...state.config, artifacts: { ...state.config.artifacts, designAgent: { agent: 'claude', model: null, effort: null } } } }));
    });
    await setActivity('sess-art', 'idle');

    await test.step('a view opened with the Designer at work has the sign at once, on the overview too, with no fade in', async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(edge).toBeAttached();
      await expect(dots).toBeAttached();
      // The breath moves in its ::before, so the layers themselves stay at 1.
      expect(await sign()).toEqual(layers(3, 1, ['CSSAnimation']));
    });

    await test.step('the overview\'s accent dots move with its gray ones', async () => {
      const placeOf = (pseudo?: string) => dots.evaluate((element, name) => getComputedStyle(element, name).backgroundPosition, pseudo);
      const before = await placeOf('::before');
      await page.getByTestId('artifacts-overview-canvas').hover({ position: { x: 400, y: 400 } });
      // The cards fit at 100%, so there is nowhere to pan to until they are bigger than the view.
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -200);
      await page.keyboard.up('Control');
      await expect.poll(() => placeOf('::before')).not.toBe(before);
      const surface = await page.getByTestId('artifacts-overview-canvas').evaluate((element) => getComputedStyle(element).backgroundPosition);
      expect(await placeOf('::before')).toBe(surface);
    });

    await test.step('an open artifact has the edge, and the message box says it in words', async () => {
      await page.getByTestId('artifacts-view-card').first().click();
      await expect(field).toHaveAttribute('placeholder', 'Designer is working. Send a message');
      expect(await sign()).toEqual(layers(2, 1, ['CSSAnimation']));
    });

    await test.step('the edge covers the canvas and takes no pointer, and the floating controls are over it', async () => {
      const hits = await edge.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const at = (x: number, y: number) => document.elementFromPoint(x, y);
        const isSign = (hit: Element | null) => hit === null || hit.closest('.kng-designer-sign') !== null;
        const frame = document.querySelector('[data-testid="artifact-viewer-frame"]')?.getBoundingClientRect();
        const drawer = document.querySelector('[data-testid="artifact-agent-drawer-handle"]')?.getBoundingClientRect();
        return {
          onSign: [at(box.left + 1, box.top + box.height / 2), at(box.left + box.width / 2, box.top + box.height / 2)].some(isSign),
          coversCanvas: frame !== undefined && Math.abs(frame.width - box.width) < 1 && Math.abs(frame.height - box.height) < 1,
          abovesDrawer: drawer !== undefined && box.bottom <= drawer.top + 1,
        };
      });
      expect(hits).toEqual({ onSign: false, coversCanvas: true, abovesDrawer: true });
      await field.click();
      await expect(field).toBeFocused();
    });

    await test.step('the edge ends above the open terminal, and the Timeline sits inside it, on top', async () => {
      const handle = page.getByTestId('artifact-agent-drawer-handle');
      const boxOf = async (testId: string) => {
        const box = await page.getByTestId(testId).boundingBox();
        if (!box) throw new Error(`no box for ${testId}`);
        return box;
      };
      await handle.click();
      await expect(handle).toHaveAttribute('aria-expanded', 'true');
      // How far the edge's bottom is from the bar's top, once the slide has ended.
      const gapToBar = async () => {
        const around = await boxOf('artifacts-designer-edge');
        return Math.abs(around.y + around.height - (await boxOf('artifact-agent-drawer-handle')).y);
      };
      await expect.poll(gapToBar).toBeLessThan(6);
      await handle.click();
      await expect(handle).toHaveAttribute('aria-expanded', 'false');
      // The gap is as small before the slide starts, so wait for the drawer to be gone.
      await expect(page.getByTestId('artifact-agent-drawer-body')).toHaveCount(0);
      await expect.poll(gapToBar).toBeLessThan(6);
      // The one with three versions to step through.
      await page.evaluate(() => (window as unknown as { __zustandStores: { session: { getState: () => { setArtifactsSelected: (taskId: string, artifactId: string) => void } } } })
        .__zustandStores.session.getState().setArtifactsSelected('task-art', 'art-pricing'));
      await stubViewer(page);
      await page.getByTestId('artifacts-view-timeline').click();
      await expect(page.getByTestId('artifact-timeline')).toBeVisible();
      const around = await boxOf('artifacts-designer-edge');
      const timeline = await boxOf('artifact-timeline');
      expect(timeline.y + timeline.height).toBeLessThan(around.y + around.height);
      expect(timeline.x).toBeGreaterThan(around.x);
      const onTop = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="artifact-timeline"]') !== null, [timeline.x + timeline.width / 2, timeline.y + timeline.height / 2]);
      expect(onTop).toBe(true);
      expect(await sign()).toEqual(layers(2, 1, ['CSSAnimation']));
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('artifact-timeline')).toHaveCount(0);
    });

    await test.step('the Pause button is quiet while only the Designer works, and amber for the task agent\'s own prompt', async () => {
      await expect(pauseMark).toHaveAttribute('data-mark', 'control-pause-idle');
      await expect(pauseMark).toHaveClass(/text-fg-muted/);
      await setActivity('sess-design', 'permission');
      await expect(pauseMark).toHaveClass(/text-fg-muted/);
      await setActivity('sess-design', 'thinking');
      await setActivity('sess-art', 'permission');
      await expect(pauseMark).toHaveClass(/text-attention/);
      await setActivity('sess-art', 'thinking');
      await expect(pauseMark).toHaveClass(/text-active/);
      // Before the task's agent has reported anything, it reads as a turn that ended, with its ring.
      await page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
        stores.session.setState((state) => ({
          sessionActivity: Object.fromEntries(Object.entries(state.sessionActivity).filter(([sessionId]) => sessionId !== 'sess-art')),
        }));
      });
      await expect(pauseMark).toHaveAttribute('data-mark', 'control-pause-idle');
      await expect(pauseMark).toHaveClass(/text-fg-muted/);
      await setActivity('sess-art', 'idle');
      await expect(pauseMark).toHaveClass(/text-fg-muted/);
    });

    /** What the viewer page was told each time, as `<working>, <motion reduced>`. */
    const told = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.designerCalls);
    const lastTold = async () => (await told()).at(-1);
    const setAnimations = (enabled: boolean) => page.evaluate((value) => {
      const stores = (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: object }) => object) => void } } }).__zustandStores;
      stores.config.setState((state) => ({ config: { ...state.config, animationsEnabled: value } }));
    }, enabled);

    await test.step('the viewer page is told when the Designer stops or starts, and again after it loads again', async () => {
      await expect.poll(lastTold).toBe('true, false');
      await setActivity('sess-design', 'idle');
      await expect.poll(lastTold).toBe('false, false');
      await setActivity('sess-design', 'thinking');
      await expect.poll(lastTold).toBe('true, false');
      // Nothing changes but the page itself, as after a crash.
      const before = (await told()).length;
      await page.getByTestId('artifact-viewer-webview').evaluate((element) => element.dispatchEvent(new Event('dom-ready')));
      await expect.poll(async () => (await told()).slice(before)).toEqual(['true, false']);
    });

    await test.step('the app\'s accent reaches the viewer page, in its address and with its theme', async () => {
      const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim());
      expect(accent).not.toBe('');
      const address = await page.getByTestId('artifact-viewer-webview').getAttribute('src');
      expect(new URL(address ?? '').searchParams.get('accent')).toBe(accent);
      await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.themeCalls.at(-1) ?? ''))
        .toContain(`"accent":${JSON.stringify(accent)}`);
    });

    /** Set the Designer's activity and read what moves as soon as the sign has heard, all in the page. */
    const flipAndRead = (activity: string) => page.evaluate(async (value) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({ sessionActivity: { ...state.sessionActivity, 'sess-design': value } }));
      const signLayers = () => [...document.querySelectorAll('.kng-designer-sign')];
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const expected = value === 'thinking' ? 'true' : 'false';
      for (let frame = 0; frame < 20 && signLayers().some((layer) => layer.getAttribute('data-working') !== expected); frame += 1) await nextFrame();
      await nextFrame();
      return signLayers().map((layer) => {
        const animations = layer.getAnimations({ subtree: true });
        return {
          working: layer.getAttribute('data-working'),
          breathing: animations.some((animation) => animation instanceof CSSAnimation),
          fading: animations.some((animation) => animation instanceof CSSTransition),
        };
      });
    }, activity);

    await test.step('the breath runs on under the fade out, then stops', async () => {
      const goingOut = { working: 'false', breathing: true, fading: true };
      expect(await flipAndRead('idle')).toEqual([goingOut, goingOut]);
      await expect.poll(sign).toEqual(layers(2, 0, []));
      await setActivity('sess-design', 'thinking');
      await expect.poll(sign).toEqual(layers(2, 1, ['CSSAnimation']));
    });

    await test.step('Animations off: the same sign, still, and the viewer page is told', async () => {
      await setAnimations(false);
      await expect.poll(sign).toEqual(layers(2, 1, []));
      await expect.poll(lastTold).toBe('true, true');
    });

    await test.step('a Designer that started with Animations off breathes in step once they are on', async () => {
      await setActivity('sess-design', 'idle');
      // Gone altogether, so the breath below is a new one that nothing has put in step yet.
      await expect(page.locator('.kng-designer-sign[data-breathes]')).toHaveCount(0);
      await setActivity('sess-design', 'thinking');
      await expect.poll(sign).toEqual(layers(2, 1, []));
      await setAnimations(true);
      await expect.poll(lastTold).toBe('true, false');
      // How far each layer's breath starts from a whole number of 5000ms breaths on the wall clock.
      const offBeat = () => page.evaluate(() => [...document.querySelectorAll('.kng-designer-sign')].map((layer) => {
        const startTime = layer.getAnimations({ subtree: true }).find((animation) => animation instanceof CSSAnimation)?.startTime;
        if (typeof startTime !== 'number') return Number.POSITIVE_INFINITY;
        const past = (performance.timeOrigin + startTime) % 5000;
        return Math.min(past, 5000 - past);
      }));
      await expect.poll(async () => Math.max(...await offBeat())).toBeLessThan(5);
      expect(await offBeat()).toHaveLength(2);
    });

    await test.step('reduced motion, as the web build hears it: still, and it goes at once', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect.poll(sign).toEqual(layers(2, 1, []));
      const gone = { working: 'false', breathing: false, fading: false };
      expect(await flipAndRead('idle')).toEqual([gone, gone]);
      await setActivity('sess-design', 'thinking');
      await page.emulateMedia({ reducedMotion: null });
      await expect.poll(sign).toEqual(layers(2, 1, ['CSSAnimation']));
    });

    await test.step('a question ends it, as a finished turn does, and then nothing moves', async () => {
      for (const activity of ['permission', 'idle']) {
        await setActivity('sess-design', 'thinking');
        await expect(field).toHaveAttribute('placeholder', 'Designer is working. Send a message');
        await expect.poll(async () => (await sign()).map((layer) => layer.opacity)).toEqual([1, 1]);
        await setActivity('sess-design', activity);
        await expect(field).toHaveAttribute('placeholder', 'Send a message to the Designer');
        await expect.poll(sign, { message: activity }).toEqual(layers(2, 0, []));
      }
      await expect(pauseMark).toHaveClass(/text-attention/);
    });

    await test.step('the task\'s own agent never draws it', async () => {
      await setActivity('sess-art', 'thinking');
      await expect(pauseMark).toHaveClass(/text-active/);
      expect(await sign()).toEqual(layers(2, 0, []));
      await expect(field).toHaveAttribute('placeholder', 'Send a message to the Designer');
    });
  });

  test('a task in a window of its own has the sign too (#1526)', async () => {
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const page = await (await browser.newContext({ viewport: { width: 1200, height: 820 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(preConfigScript(TWO_ARTIFACTS));
    await page.addInitScript(designAgentSeed('thinking', true));
    await page.addInitScript(`
      window.electronAPI.popOut.descriptor = { kind: 'task-detail', params: {
        taskId: 'task-art', projectId: '${PROJECT_ID}', taskDisplayId: 1, taskTitle: 'Artifacts task', artifactsView: true,
      } };
    `);
    await gotoVite(page, VITE_URL);
    await expect(page.getByTestId('artifacts-designer-edge')).toHaveAttribute('data-working', 'true');
    await expect(page.getByTestId('artifact-agent-drawer-handle').locator('[data-mark]')).toHaveAttribute('data-mark', 'agent-working');
    await expect(page.getByTestId('artifacts-designer-state')).toHaveCount(0);
  });

  test('an empty overview has the sign too (#1526)', async () => {
    const page = await openTaskWindow(false, designAgentSeed('thinking', true));
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
    await expect(page.getByTestId('artifacts-designer-dots')).toHaveAttribute('data-working', 'true');
    await expect(page.getByTestId('artifacts-designer-edge')).toHaveAttribute('data-working', 'true');
  });

  test('a project switched away from and back to mid-turn has the sign at once, and never fades it in (#1526)', async () => {
    const page = await openTaskWindow(true, designAgentSeed('thinking', true) + OTHER_PROJECT);
    const switchTo = (projectId: string) => switchProject(page, projectId);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    const edge = page.getByTestId('artifacts-designer-edge');
    await expect(edge).toHaveAttribute('data-working', 'true');
    await switchTo('proj-other');
    await expect(edge).toHaveCount(0);
    await watchSign(page);
    await switchTo(PROJECT_ID);
    await expect(edge).toHaveAttribute('data-working', 'true');
    await expectSignAtOnce(page);

    await test.step('a window kept mounted out of sight has neither the edge nor the dots, and both are back at once', async () => {
      const dots = page.getByTestId('artifacts-designer-dots');
      await keepWindowOnSwitch(page);
      const hideAndShow = async (shown: Locator[]) => {
        await switchTo('proj-other');
        await expect(page.getByTestId('artifacts-view')).toBeAttached();
        await expect(edge).toHaveCount(0);
        await expect(dots).toHaveCount(0);
        await watchSign(page);
        await switchTo(PROJECT_ID);
        for (const layer of shown) await expect(layer).toHaveAttribute('data-working', 'true');
        await expectSignAtOnce(page);
      };
      // An open artifact has the edge alone. The overview has the dots as well.
      await hideAndShow([edge]);
      await page.getByTestId('artifacts-view-back').click();
      await expect(dots).toHaveAttribute('data-working', 'true');
      await hideAndShow([edge, dots]);
    });
  });

  test('a window kept out of sight and shown again opens its canvas at the last place, not where the artifact was opened', async () => {
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    // Where the canvas came to rest after the artifact was opened.
    await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x: 12, y: -340, zoom: 0.7 }));
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } } }).__zustandStores;
      return stores.session.getState().artifactsPlace['task-art']?.zoom ?? null;
    })).toBe(0.7);
    /** Closed the way a window with a live Browser pane closes: mounted, hidden, and its canvas taken down. */
    const setParked = (parked: boolean) => page.evaluate((value) => {
      type WindowStore = { windows: Record<string, { id: string }>; parkWindow: (id: string) => void; unparkWindow: (id: string) => void };
      const store = (window as unknown as { __zustandStores: { window: { getState: () => WindowStore } } }).__zustandStores.window.getState();
      for (const id of Object.keys(store.windows)) (value ? store.parkWindow : store.unparkWindow)(id);
    }, parked);
    await keepWindowOnSwitch(page);
    // A window is only kept for a page that has loaded in its Browser pane.
    await page.evaluate(() => (window as unknown as { __zustandStores: { session: { setState: (state: object) => void } } }).__zustandStores.session.setState({ browserGuestTasks: new Map([['task-art', 4242]]) }));
    // The mark is gone if the artifact mounts again, which would read the last place by itself.
    await page.locator('[data-artifact-detail]').evaluate((element) => element.setAttribute('data-kept', ''));
    await setParked(true);
    await expect(page.getByTestId('artifact-viewer-webview')).toHaveCount(0);
    await setParked(false);
    await expect(page.locator('[data-artifact-detail][data-kept]')).toBeAttached();
    await stubViewer(page);
    await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.shown)).toContain('"view":{"x":12,"y":-340,"zoom":0.7}');

    // Fitted to one board, it comes back fitted to that board, and once that fit is off it still names
    // the board, or a place past the canvas's edge would be pulled back (#1538).
    for (const [index, field] of (['fitBoard', 'restBoard'] as const).entries()) {
      await page.evaluate(({ name, x }) => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x, y: -90, zoom: 1.5, [name]: 'boards/cart.html' }), { name: field, x: 5 + index });
      await expect.poll(() => page.evaluate((name) => {
        const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { fitBoard?: string; restBoard?: string }> } } } }).__zustandStores;
        return stores.session.getState().artifactsPlace['task-art']?.[name] ?? null;
      }, field)).toBe('boards/cart.html');
      await setParked(true);
      await expect(page.getByTestId('artifact-viewer-webview')).toHaveCount(0);
      await setParked(false);
      await stubViewer(page);
      await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.shown)).toContain(`"${field}":"boards/cart.html"`);
    }
  });

  test('only the first show and a reload of the viewer page carry a place, a later save or Timeline pick carries none', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    const chip = page.getByTestId('artifact-version-chip');
    await expect(chip).toHaveText('v3');
    await stubViewer(page);
    const shownCodes = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.shownAll);
    await expect.poll(async () => (await shownCodes()).length).toBeGreaterThan(0);
    await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x: 12, y: -340, zoom: 0.7 }));
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } } }).__zustandStores;
      return stores.session.getState().artifactsPlace['task-art']?.zoom ?? null;
    })).toBe(0.7);

    await test.step('a new save of the artifact shows with no place, so the viewer keeps its own', async () => {
      const before = (await shownCodes()).length;
      // The mock has no save call: the list answers with a v4 the next time it is read, and a delete announces the change.
      await page.evaluate(() => {
        const api = window.electronAPI.localArtifacts;
        const readList = api.list.bind(api);
        api.list = async (taskId, projectId) => {
          const artifacts = await readList(taskId, projectId);
          return artifacts.map((artifact) => artifact.id !== 'art-pricing' ? artifact : {
            ...artifact,
            versions: [...artifact.versions, { number: 4, savedAt: '2026-12-05T10:00:00.000Z', bytes: 512 }],
            nextVersion: 5,
          });
        };
        return api.deleteVersion('task-art', 'art-pricing', 2, 'proj-artifacts-view');
      });
      await expect(chip).toHaveText('v4');
      await expect.poll(async () => (await shownCodes()).length).toBeGreaterThan(before);
      const later = (await shownCodes()).slice(before);
      expect(later.some((code) => code.includes('"version":4'))).toBe(true);
      for (const code of later) expect(code).not.toContain('"view":');
    });

    await test.step('a version picked in the Timeline shows with no place', async () => {
      const before = (await shownCodes()).length;
      await page.getByTestId('artifacts-view-timeline').click();
      await expect(page.getByTestId('artifact-timeline')).toBeVisible();
      await page.keyboard.press('ArrowLeft');
      await expect(chip).toHaveText('v3');
      await expect.poll(async () => (await shownCodes()).length).toBeGreaterThan(before);
      for (const code of (await shownCodes()).slice(before)) expect(code).not.toContain('"view":');
    });

    await test.step('a reload of the viewer page shows with the last kept place', async () => {
      const before = (await shownCodes()).length;
      await page.getByTestId('artifact-viewer-webview').evaluate((element) => element.dispatchEvent(new Event('dom-ready')));
      await expect.poll(async () => (await shownCodes()).length).toBeGreaterThan(before);
      const reloaded = (await shownCodes()).at(-1) ?? '';
      expect(reloaded).toContain('"view":{"x":12,"y":-340,"zoom":0.7}');
    });
  });

  test('a send that takes a picture keeps the place the viewer returns, and a send whose view did not move has nothing to return', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v3');
    await stubViewer(page);
    const field = page.getByTestId('artifact-notes-input');
    const place = () => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { x: number; y: number; zoom: number }> } } } }).__zustandStores;
      return stores.session.getState().artifactsPlace['task-art'] ?? null;
    });
    const picture = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.picture);
    await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x: 12, y: -340, zoom: 0.7 }));
    await expect.poll(async () => (await place())?.zoom).toBe(0.7);

    await test.step('the view the viewer returns after the picture is the place the renderer keeps', async () => {
      await page.evaluate(() => { (window as unknown as ViewerStubWindow).__viewerStub.returnedView = { x: 7, y: -55, zoom: 0.42 }; });
      await field.fill('Say the total on the button');
      await field.press('Enter');
      await expect.poll(picture).toEqual(['showMarks', 'returnFromMarks']);
      await expect.poll(place).toMatchObject({ x: 7, y: -55, zoom: 0.42 });
    });

    await test.step('a canvas that did not move for the picture is not put back, and keeps its place', async () => {
      await page.evaluate(() => {
        const stub = (window as unknown as ViewerStubWindow).__viewerStub;
        stub.picture.length = 0;
        stub.marksMoved = false;
        stub.returnedView = { x: 1, y: 1, zoom: 0.11 };
      });
      await field.fill('A second note');
      await field.press('Enter');
      await expect.poll(picture).toEqual(['showMarks']);
      await expect(field).toHaveValue('');
      expect(await place()).toMatchObject({ x: 7, y: -55, zoom: 0.42 });
    });
  });

  test('Open in new window takes the whole task, on the artifact, version and place on screen, and closing it reads the view back', async () => {
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    // In the task header beside Maximize, in every view, and never on the canvas.
    const popOut = page.getByTestId('task-detail-titlebar').getByTestId('pop-out-button-task-detail');
    await expect(page.getByTestId('artifacts-view-card').first()).toBeVisible();
    await expect(popOut).toBeVisible();
    await page.getByTestId('artifacts-view-card').first().click();
    await expect(page.getByTestId('artifacts-view').getByTestId('pop-out-button-task-detail')).toHaveCount(0);
    expect(await popOut.evaluate((button) => button.nextElementSibling?.getAttribute('data-testid'))).toBe('task-detail-maximize');
    await stubViewer(page);
    await page.getByTestId('artifact-version-chip').click();
    await page.getByTestId('artifact-version-row').filter({ hasText: 'v2' }).click();
    await expect(page.getByTestId('artifact-version-chip')).toContainText('v2');
    await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'view', x: 12, y: 34, zoom: 0.5 }));

    const opened = () => page.evaluate(() => (window as unknown as { __mockPopOut: { getCalls: () => { type: string; kind: string; params: unknown }[] } }).__mockPopOut.getCalls().filter((call) => call.type === 'open'));
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } } }).__zustandStores;
      return stores.session.getState().artifactsPlace['task-art']?.zoom ?? null;
    })).toBe(0.5);
    await popOut.click();
    await expect.poll(async () => (await opened()).length).toBe(1);
    expect((await opened())[0]).toMatchObject({
      kind: 'task-detail',
      params: {
        taskId: 'task-art', projectId: PROJECT_ID, taskDisplayId: 1, taskTitle: 'Artifacts task',
        artifactsView: true, artifactId: LOCAL_ARTIFACTS['task-art'][0].id, version: 2, place: { x: 12, y: 34, zoom: 0.5 },
      },
    });

    // From the terminal it names the task alone, so the window opens on the terminal.
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await popOut.click();
    await expect.poll(async () => (await opened()).length).toBe(2);
    expect((await opened())[1].params).toEqual({ taskId: 'task-art', projectId: PROJECT_ID, taskDisplayId: 1, taskTitle: 'Artifacts task' });
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toBeVisible();

    // The window saved its own view, so the board reads the task's again once it closes.
    const firePopOuts = (keys: string[]) => page.evaluate((openKeys) => {
      (window as unknown as { __mockFirePopOutChanged: (keys: string[]) => void }).__mockFirePopOutChanged(openKeys);
    }, keys);
    const artifactsOpen = () => page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { getState: () => { artifactsOpenTasks: Set<string> } } } }).__zustandStores;
      return stores.session.getState().artifactsOpenTasks.has('task-art');
    });
    const card = page.locator('[data-task-id="task-art"]');
    // The panel's selected session outlines its card too, so nothing is selected here.
    await page.evaluate(() => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (patch: { activeSessionId: null }) => void } } }).__zustandStores;
      stores.session.setState({ activeSessionId: null });
    });
    await expect(card).not.toHaveClass(/border-fg-faint/);
    await firePopOuts([`task-detail:${PROJECT_ID}:task-art`]);
    await expect(card, 'the card keeps the open-window outline').toHaveClass(/border-fg-faint/);
    await page.evaluate(([projectId, taskId]) => window.electronAPI.tasks.setDetailViewState(taskId, JSON.stringify({ artifactsOpen: false }), projectId), [PROJECT_ID, 'task-art']);
    expect(await artifactsOpen()).toBe(true);
    await firePopOuts([]);
    await expect.poll(artifactsOpen).toBe(false);
    await expect(card).not.toHaveClass(/border-fg-faint/);
  });

  test('popped out on macOS: the header ends in no divider, since the system draws the window buttons', async () => {
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    // A running task has the session header, and an unstarted one the edit form's title bar.
    for (const [taskId, divider] of [['task-art', 'task-detail-controls-divider'], ['task-todo', 'edit-titlebar-divider']]) {
      for (const platform of ['darwin', 'win32'] as const) {
        await test.step(`${taskId} on ${platform}`, async () => {
          const page = await (await browser.newContext({ viewport: { width: 1200, height: 820 } })).newPage();
          await page.addInitScript((shown) => { window.__mockPlatform = shown; }, platform);
          await page.addInitScript({ path: MOCK_SCRIPT });
          await page.addInitScript(preConfigScript(TWO_ARTIFACTS));
          await page.addInitScript(`window.electronAPI.popOut.descriptor = { kind: 'task-detail', params: {
            taskId: '${taskId}', projectId: '${PROJECT_ID}', taskDisplayId: 1, taskTitle: 'Sample task',
          } };`);
          await gotoVite(page, VITE_URL);
          await expect(page.getByTestId('artifacts-view-toggle')).toBeVisible();
          const drawn = platform === 'darwin' ? 0 : 1;
          await expect(page.getByTestId('popout-close')).toHaveCount(drawn);
          await expect(page.getByTestId(divider)).toHaveCount(drawn);
          await page.close();
        });
      }
    }
  });

  test('popped out: the whole task opens on its Artifacts view, the button shows its agent and comes back, and Escape yields to the terminal', async () => {
    test.setTimeout(45_000);
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const page = await (await browser.newContext({ viewport: { width: 1200, height: 820 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(preConfigScript(TWO_ARTIFACTS));
    await page.addInitScript(`
      window.electronAPI.popOut.descriptor = { kind: 'task-detail', params: {
        taskId: 'task-art', projectId: '${PROJECT_ID}', taskDisplayId: 1, taskTitle: 'Artifacts task',
        artifactsView: true, artifactId: '${LOCAL_ARTIFACTS['task-art'][0].id}', version: 2,
      } };
      window.__windowCloses = 0;
      window.__windowMaximizes = 0;
      window.__windowMinimizes = 0;
      window.electronAPI.window.close = function () { window.__windowCloses += 1; };
      window.electronAPI.window.maximize = function () { window.__windowMaximizes += 1; };
      window.electronAPI.window.minimize = function () { window.__windowMinimizes += 1; };
    `);
    await gotoVite(page, VITE_URL);
    const closes = () => page.evaluate(() => (window as unknown as { __windowCloses: number }).__windowCloses);
    const chip = page.getByTestId('artifact-version-chip');

    await test.step('it opens on the artifact and version, under the task\'s own header', async () => {
      await stubViewer(page);
      await expect(chip).toContainText('v2');
      await expect(page.getByTestId('task-detail-titlebar')).toHaveCount(1);
      await expect(page.getByTestId('task-detail-titlebar')).toContainText('Artifacts task');
      await expect(page.getByTestId('pop-out-button-task-detail')).toHaveCount(0);
      await expect(page.getByTestId('task-detail-maximize')).toHaveCount(0);
      await expect(page.getByTestId('task-detail-close')).toHaveCount(0);
      const [bar, frame] = await Promise.all([page.getByTestId('task-detail-titlebar').boundingBox(), page.getByTestId('task-detail-dialog').boundingBox()]);
      expect(bar?.y ?? 99).toBeLessThan(4);
      expect(frame?.width ?? 0).toBeGreaterThan(1190);
      expect(frame?.height ?? 0).toBeGreaterThan(810);
    });

    await test.step('this window reports the task as its own', async () => {
      await expect.poll(() => page.evaluate((key) => {
        const api = window.electronAPI.taskDetailOwnership as unknown as { __owners: Record<string, { host: string }> };
        return api.__owners[key]?.host ?? null;
      }, `${PROJECT_ID}:task-art`)).toBe('task-pop-out');
    });

    await test.step('the header\'s minimize, maximize and close act on the OS window', async () => {
      await page.getByTestId('task-detail-titlebar').getByRole('button', { name: 'Minimize' }).click();
      expect(await page.evaluate(() => (window as unknown as { __windowMinimizes: number }).__windowMinimizes)).toBe(1);
      await page.getByTestId('task-detail-titlebar').getByRole('button', { name: 'Maximize' }).click();
      expect(await page.evaluate(() => (window as unknown as { __windowMaximizes: number }).__windowMaximizes)).toBe(1);
      await page.getByTestId('popout-close').click();
      await expect.poll(closes).toBe(1);
      await page.evaluate(() => { (window as unknown as { __windowCloses: number }).__windowCloses = 0; });
    });

    await test.step('an agent\'s kangentic_artifact_open lands in this window', async () => {
      const show = (artifactId: string) => page.evaluate(([projectId, shown]) => {
        (window as unknown as { __mockAgentShowsArtifact: (projectId: string, taskId: string, artifactId: string, version: number | null) => void }).__mockAgentShowsArtifact(projectId, 'task-art', shown, null);
      }, [PROJECT_ID, artifactId]);
      await show('art-notes');
      await expect(page.getByTestId('artifacts-view')).toContainText('Release notes');
      await show('art-pricing');
      await expect(page.getByTestId('artifacts-view')).toContainText('Pricing page');
      await stubViewer(page);
      await page.getByTestId('artifact-version-chip').click();
      await page.getByTestId('artifact-version-row').filter({ hasText: 'v2' }).click();
      await expect(chip).toContainText('v2');
      await expect(page.getByTestId('artifact-version-row')).toHaveCount(0);
    });

    await test.step('the keys step the Timeline, and Escape closes it but not the window', async () => {
      const slider = page.getByTestId('artifact-timeline-slider');
      await page.getByTestId('artifacts-view-timeline').click();
      await expect(slider).toHaveAttribute('aria-valuetext', 'v2');
      await page.keyboard.press('ArrowLeft');
      await expect(slider).toHaveAttribute('aria-valuetext', 'v1');
      // The zoom keys work while versions are looked through (#1523).
      await page.keyboard.press('4');
      await expect(page.getByTestId('artifact-fit-width')).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('artifact-timeline')).toHaveCount(0);
      expect(await closes()).toBe(0);
    });

    await test.step("the Artifacts button shows the task's agent, whose terminal keeps Escape", async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      const terminal = page.getByTestId('task-detail-dialog').locator('.xterm');
      await expect(terminal).toHaveCount(1);
      await terminal.locator('.xterm-helper-textarea').focus();
      await page.keyboard.press('Escape');
      expect(await closes()).toBe(0);
      await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    });

    await test.step('an agent\'s browser pane opens and closes in this window, and another task\'s is left alone', async () => {
      // The main window leaves this task's pane requests to this window.
      const openPane = (taskId: string) => page.evaluate(([projectId, shown]) => {
        (window as unknown as { __mockBrowser: { emitPaneOpenRequest: (projectId: string, taskId: string) => void } }).__mockBrowser.emitPaneOpenRequest(projectId, shown);
      }, [PROJECT_ID, taskId]);
      const openPanes = () => page.evaluate(() => {
        const stores = (window as unknown as { __zustandStores: { session: { getState: () => { browserOpenTasks: Set<string> } } } }).__zustandStores;
        return [...stores.session.getState().browserOpenTasks];
      });
      // A task with no URL yet shows the pane's empty state.
      const pane = page.getByTestId('task-detail-dialog').getByTestId('browser-empty-state');
      await openPane('task-todo');
      expect(await openPanes()).toEqual([]);
      await openPane('task-art');
      await expect(pane).toBeVisible();
      await page.evaluate(([projectId]) => {
        (window as unknown as { __mockBrowser: { emitPaneCloseRequest: (projectId: string, taskIds: string[]) => void } }).__mockBrowser.emitPaneCloseRequest(projectId, ['task-art']);
      }, [PROJECT_ID]);
      await expect(pane).toHaveCount(0);
    });

    await test.step('a second press comes back to the same artifact', async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(chip).toBeVisible();
    });

    await test.step('a move between two agent columns shows the terminal in this window too', async () => {
      await moveTask(page, 'task-art', 'lane-executing');
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await expect(page.getByTestId('task-detail-dialog').locator('.xterm')).toHaveCount(1);
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(chip).toBeVisible();
    });

    await test.step('a view change still on its debounce is saved to the task\'s project as the window is closed from outside', async () => {
      await stubViewer(page);
      // One evaluate, so the debounce cannot fire between the change and the unload.
      const written = await page.evaluate(async () => {
        const host = window as unknown as {
          __pushViewerEvent: (event: unknown) => void;
          __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } };
        };
        const calls: unknown[][] = [];
        const save = window.electronAPI.tasks.setDetailViewState;
        window.electronAPI.tasks.setDetailViewState = (...args: Parameters<typeof save>) => {
          calls.push(args);
          return save(...args);
        };
        host.__pushViewerEvent({ type: 'view', x: 5, y: 6, zoom: 0.3 });
        const deadline = Date.now() + 2000;
        while (host.__zustandStores.session.getState().artifactsPlace['task-art']?.zoom !== 0.3) {
          if (Date.now() > deadline) throw new Error('The view change never reached the store.');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const before = calls.length;
        window.dispatchEvent(new Event('beforeunload'));
        const atUnload = calls.slice(before);
        window.electronAPI.tasks.setDetailViewState = save;
        return atUnload.map(([taskId, state, projectId]) => ({ taskId, state: JSON.stringify(state), projectId }));
      });
      expect(written).toEqual([{ taskId: 'task-art', state: expect.stringContaining('"zoom":0.3'), projectId: PROJECT_ID }]);
    });

    await test.step('Escape turns the lit tool off first, and only the next press closes the window (#1539)', async () => {
      const draw = page.getByTestId('artifact-tool-draw');
      // From the app, held down: one press.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      expect(await closes()).toBe(0);
      await page.keyboard.press('Escape');
      await expect.poll(closes).toBe(1);

      // From the canvas, which passes its presses on. The live board takes one of its own.
      const pressOnCanvas = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'escape' }));
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'live', board: 0 }));
      await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await pressOnCanvas();
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      const setLiveCalls = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.setLiveCalls);
      const before = await setLiveCalls();
      await pressOnCanvas();
      await expect.poll(setLiveCalls).toBe(before + 1);
      expect(await closes()).toBe(1);
      await pressOnCanvas();
      await expect.poll(closes).toBe(2);
    });

    await test.step('a board\'s forged presses never close the window, and the canvas\'s own asks about unsaved edits (#1539)', async () => {
      const dialog = page.getByTestId('task-detail-dialog');
      const draw = page.getByTestId('artifact-tool-draw');
      const confirm = page.getByTestId('task-detail-unsaved-confirm');
      await dialog.getByRole('button', { name: 'Actions', exact: true }).click();
      await page.getByRole('menu').getByRole('button', { name: 'Edit' }).click();
      await expect(page.getByTestId('task-detail-edit-scroll')).toBeVisible();
      await dialog.getByRole('textbox').first().fill('Renamed task');
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(chip).toBeVisible();
      await stubViewer(page);

      // Live first, since Play turns a lit tool off.
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'live', board: 0 }));
      if (await draw.getAttribute('aria-pressed') !== 'true') await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const setLiveCalls = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.setLiveCalls);
      const stilled = await setLiveCalls();
      const closed = await closes();

      // One press for the tool, one for the board, and two more with nothing left to undo.
      await page.evaluate(() => {
        const host = window as unknown as ViewerStubWindow;
        host.__pushViewerEvent({ type: 'moving' });
        for (let press = 0; press < 4; press += 1) host.__pushViewerEvent({ type: 'escape', fromBoard: true });
      });
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(setLiveCalls).toBe(stilled + 1);
      // A close that got through would ask about the edits in the same render that turned the tool off.
      await expect(confirm).toHaveCount(0);

      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'escape' }));
      await expect(confirm).toBeVisible();
      expect(await closes()).toBe(closed);
    });
  });

  test('Delete previous versions and Delete artifact are confirmed and update the view', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(TWO_ARTIFACTS);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    await expect(cards).toHaveCount(2);
    await cards.filter({ hasText: 'Pricing page' }).click();
    const chip = page.getByTestId('artifact-version-chip');
    await expect(chip).toHaveText('v3');
    const menu = page.getByTestId('artifact-version-menu');
    const rows = page.getByTestId('artifact-version-row');
    const confirm = page.getByTestId('artifact-delete-confirm');

    await test.step('the confirm says how many versions go, and a cancel keeps them', async () => {
      await chip.click();
      await page.getByTestId('artifact-delete-previous').click();
      await expect(confirm).toContainText('Delete v1 through v2?');
      await expect(confirm).toContainText('Removes every version before v3');
      await page.getByTestId('artifact-delete-confirm-cancel').click();
      await expect(confirm).toHaveCount(0);
      await expect(rows).toHaveCount(3);
    });

    await test.step('confirming removes the older versions and the item goes away', async () => {
      await page.getByTestId('artifact-delete-previous').click();
      await page.getByTestId('artifact-delete-confirm-confirm').click();
      await expect(confirm).toHaveCount(0);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('v3');
      await expect(chip).toHaveText('v3');
      // Nothing is older than the only version left, so the menu offers no such delete.
      await expect(page.getByTestId('artifact-delete-previous')).toHaveCount(0);
    });

    await test.step('Delete in the name menu asks by name, then the overview keeps the other artifact', async () => {
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await page.getByTestId('artifacts-view-name').click();
      await expect(page.getByTestId('artifact-name-menu')).toBeVisible();
      await page.getByTestId('artifact-delete').click();
      await expect(confirm).toContainText('Delete Pricing page?');
      // An artifact with no Original has none to remove, so the message names only its versions.
      await expect(confirm).toContainText('Removes every version (');
      await expect(confirm).not.toContainText('original');
      await page.getByTestId('artifact-delete-confirm-confirm').click();
      await expect(confirm).toHaveCount(0);
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
      await expect(cards).toHaveCount(1);
      await expect(cards.first()).toContainText('Release notes');
    });
  });

  test('Publish: the button names the version on screen, the button is the news, a failure toasts with Retry, and the card opens the page', async () => {
    test.setTimeout(60_000);
    const page = await openTaskWindow(true);
    const PAGE = 'https://claude.ai/artifact/AbCdEf123456';
    type PublishWindow = Window & {
      __mockArtifactPublishes?: Array<{ version: number }>;
      __mockEndArtifactPublish: (end: object) => void;
      __openedExternalUrls?: string[];
      __zustandStores: { config: { setState: (update: (state: { config: { artifacts?: object } }) => object) => void } };
    };
    const publishesAskedFor = () => page.evaluate(() => ((window as unknown as PublishWindow).__mockArtifactPublishes ?? []).map((entry) => entry.version));
    const endPublish = (end: object) => page.evaluate((fields) => (window as unknown as PublishWindow).__mockEndArtifactPublish({ artifactId: 'art-pricing', ...fields }), end);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').filter({ hasText: 'Pricing page' }).click();
    const button = page.getByTestId('artifact-publish');
    const toasts = page.getByTestId('toast');

    await test.step('no button until the Design agent can publish, then it names the version on screen', async () => {
      await expect(page.getByTestId('artifact-version-chip')).toHaveText('v3');
      await expect(button).toHaveCount(0);
      await page.evaluate(() => {
        (window as unknown as PublishWindow).__zustandStores.config.setState((state) => ({
          config: { ...state.config, artifacts: { ...state.config.artifacts, designAgent: { agent: 'claude', model: 'haiku', effort: 'low' } } },
        }));
      });
      await expect(button).toHaveAttribute('data-publish-state', 'publish');
      await expect(button).toHaveText('Publishv3');
    });

    await test.step('a press publishes that version, and a page that lands while the button shows it raises no toast', async () => {
      await button.click();
      await expect(button).toHaveAttribute('data-publish-state', 'publishing');
      await expect.poll(publishesAskedFor).toEqual([3]);
      await endPublish({ outcome: 'published', url: PAGE });
      await expect(button).toHaveAttribute('data-publish-state', 'published');
      await expect(button).toHaveText('Publishedv3');
      expect(await toastCountRightNow(page)).toBe(0);
      await page.getByTestId('artifact-version-chip').click();
      const rows = page.getByTestId('artifact-version-row');
      await expect(rows.filter({ hasText: 'v3' }).getByTestId('artifact-version-published')).toHaveCount(1);
      await expect(page.getByTestId('artifact-version-published')).toHaveCount(1);
      await rows.filter({ hasText: 'v2' }).getByRole('menuitem').click();
      await expect(button).toHaveAttribute('data-publish-state', 'publish');
      await expect(button).toHaveText('Publishv2');
    });

    await test.step('a failure toasts its reason with the version, the button goes back, and Retry asks again', async () => {
      await button.click();
      await expect.poll(publishesAskedFor).toEqual([3, 2]);
      await endPublish({ outcome: 'failed', failure: 'no-link' });
      await expect(button).toHaveAttribute('data-publish-state', 'publish');
      const failure = toasts.filter({ hasText: "Couldn't publish Pricing page" });
      await expect(failure.getByTestId('toast-title-tag')).toHaveText('v2');
      await expect(failure.getByTestId('toast-body')).toContainText('"Artifacts task". The Designer finished without a link.');
      await failure.getByTestId('toast-action').click();
      await expect.poll(publishesAskedFor).toEqual([3, 2, 2]);
      await expect(button).toHaveAttribute('data-publish-state', 'publishing');
    });

    await test.step('a page that lands while the button is not on screen toasts, and the card opens the page', async () => {
      await page.getByTestId('artifacts-view-back').click();
      const card = page.getByTestId('artifacts-view-card').filter({ hasText: 'Pricing page' });
      await expect(card).toBeVisible();
      await endPublish({ outcome: 'published', url: PAGE });
      const success = toasts.filter({ hasText: 'Published Pricing page' });
      await expect(success.getByTestId('toast-title-tag')).toHaveText('v2');
      const share = page.getByTestId('artifact-card-published');
      await expect(share).toHaveCount(1);
      await share.click();
      await expect.poll(() => page.evaluate(() => (window as unknown as PublishWindow).__openedExternalUrls ?? [])).toEqual([PAGE]);
      // The icon is its own button: its click opened the page, not the artifact.
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
    });
  });

  test('a change that arrives by push moves the open view: a save, a picked delete, and a gone artifact', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(TWO_ARTIFACTS);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    await cards.filter({ hasText: 'Pricing page' }).click();
    const chip = page.getByTestId('artifact-version-chip');
    const rows = page.getByTestId('artifact-version-row');
    await expect(chip).toHaveText('v3');

    await test.step('a new save moves the view to it even when an older version was picked', async () => {
      await chip.click();
      await rows.filter({ hasText: 'v1' }).getByRole('menuitem').click();
      await expect(chip).toHaveText('v1');

      // The mock has no save call, so an agent's save is played by the list answering
      // with a v4 the next time it is read. Deleting v2 is what makes main announce a
      // change for this artifact, as the push a save arrives by does.
      await page.evaluate(() => {
        const api = window.electronAPI.localArtifacts;
        const readList = api.list.bind(api);
        api.list = async (taskId, projectId) => {
          const artifacts = await readList(taskId, projectId);
          return artifacts.map((artifact) => artifact.id !== 'art-pricing' ? artifact : {
            ...artifact,
            versions: [...artifact.versions, { number: 4, savedAt: '2026-12-05T10:00:00.000Z', bytes: 512 }],
            nextVersion: 5,
          });
        };
        return api.deleteVersion('task-art', 'art-pricing', 2, 'proj-artifacts-view');
      });
      await expect(chip).toHaveText('v4');
    });

    await test.step('deleting the version being shown clears the pick, so the newest remaining shows', async () => {
      await chip.click();
      await rows.filter({ hasText: 'v3' }).getByRole('menuitem').click();
      await expect(chip).toHaveText('v3');
      await chip.click();
      await rows.filter({ hasText: 'v3' }).getByTestId('artifact-version-delete').click();
      await page.getByTestId('artifact-delete-confirm-confirm').click();
      await expect(page.getByTestId('artifact-delete-confirm')).toHaveCount(0);
      await expect(chip).toHaveText('v4');
      await expect(rows.filter({ hasText: 'v3' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('artifact-version-menu')).toHaveCount(0);
    });

    await test.step('an artifact deleted elsewhere sends the view back to the overview', async () => {
      await page.evaluate(() => window.electronAPI.localArtifacts.delete('task-art', 'art-pricing', 'proj-artifacts-view'));
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
      await expect(page.getByTestId('artifact-version-chip')).toHaveCount(0);
      await expect(cards).toHaveCount(1);
      await expect(cards.first()).toContainText('Release notes');
    });
  });

  test('a turn that ends with no save returns the chip to the newest version and says nothing', async () => {
    const page = await openTaskWindow(LOCAL_ARTIFACTS);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').click();
    const chip = page.getByTestId('artifact-version-chip');
    await expect(chip).toHaveText('v3');

    const setActivity = (activity: string) => page.evaluate((value) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({ sessionActivity: { ...state.sessionActivity, 'sess-art': value } }));
    }, activity);

    await page.evaluate(() => {
      window.electronAPI.localArtifacts.send = async () => ({ outcome: 'sent', sessionId: 'sess-art' });
    });
    await setActivity('thinking');
    await page.getByTestId('artifact-notes-input').fill('Bigger title');
    await page.getByTestId('artifact-notes-input').press('Enter');
    await expect(chip).toContainText('v4');

    await test.step('the end of the turn that was running when the notes arrived ends no build', async () => {
      // kangentic.com #188, 04:45: the notes landed as the turn wrote its last text, it stopped,
      // and Claude ran them as the next turn. Main sends no build end for that Stop.
      await setActivity('idle');
      await setActivity('thinking');
      await expect(chip).toContainText('v4');
    });

    await test.step('the end of the turn that read them, with no save, ends the build quietly', async () => {
      // The agent may have been asked a question, so no save is no failure (#1518).
      await setActivity('idle');
      await page.evaluate(() => {
        (window as unknown as { __mockEndArtifactBuild: (event: object) => void }).__mockEndArtifactBuild({
          projectId: 'proj-artifacts-view', taskId: 'task-art', artifactId: 'art-pricing', sessionId: 'sess-art',
        });
      });
      await expect(chip).toHaveText('v3');
      await expect(page.getByTestId('artifacts-view').getByText('without saving')).toHaveCount(0);
    });

    // An agent's save, played as the push test above plays it.
    await page.evaluate(() => {
      const api = window.electronAPI.localArtifacts;
      const readList = api.list.bind(api);
      api.list = async (taskId, projectId) => (await readList(taskId, projectId)).map((artifact) => ({
        ...artifact,
        versions: [...artifact.versions, { number: 4, savedAt: '2026-12-05T10:00:00.000Z', bytes: 512 }],
        nextVersion: 5,
      }));
      return api.deleteVersion('task-art', 'art-pricing', 2, 'proj-artifacts-view');
    });
    await expect(chip).toHaveText('v4');
  });

  const agentSavesFirst = (page: Page) => page.evaluate(({ projectId, artifact }) => {
    (window as unknown as { __mockAgentSavesArtifact: (projectId: string, artifact: unknown) => void }).__mockAgentSavesArtifact(projectId, artifact);
  }, { projectId: PROJECT_ID, artifact: TWO_ARTIFACTS['task-art'][1] });

  test('a move between two agent columns shows the terminal, and no other move switches', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(true);
    const view = page.getByTestId('artifacts-view');
    const terminal = page.getByTestId('task-detail-dialog').locator('.xterm');
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);

    await moveTask(page, 'task-art', 'lane-executing');
    await expect(view).toHaveCount(0);
    await expect(terminal).toHaveCount(1);
    await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    // The view opens again on the artifact it had.
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v3');

    // A place in the same column is not a move to another agent column.
    await moveTask(page, 'task-art', 'lane-executing');
    await expect(view).toBeVisible();
  });

  test('a pop-out from a form with unsaved edits asks first, and Save opens the window only after the save', async () => {
    const page = await bootBoard({});
    await page.locator('[data-task-id="task-todo"]').getByText('Unstarted task').first().click();
    const form = page.getByTestId('task-detail-edit-scroll');
    const popOut = page.getByTestId('pop-out-button-task-detail');
    const confirm = page.getByTestId('task-detail-unsaved-confirm');
    const opened = () => page.evaluate(() => (window as unknown as { __mockPopOut: { getCalls: () => { type: string; params: { taskTitle?: string } }[] } }).__mockPopOut.getCalls().filter((call) => call.type === 'open').map((call) => call.params.taskTitle));
    await expect(form).toBeVisible();
    await page.getByTestId('task-detail-dialog').getByRole('textbox').first().fill('Renamed task');

    await popOut.click();
    await expect(confirm).toBeVisible();
    expect(await opened()).toEqual([]);
    await confirm.getByRole('button', { name: 'Keep editing' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(form).toBeVisible();
    expect(await opened()).toEqual([]);

    // Count every write to the task, and let a test make the next one fail.
    await page.evaluate(() => {
      const host = window as unknown as { __updateCalls: number; __failUpdates: boolean };
      host.__updateCalls = 0;
      host.__failUpdates = false;
      const tasksApi = window.electronAPI.tasks;
      const realUpdate = tasksApi.update.bind(tasksApi);
      tasksApi.update = (...updateArguments: Parameters<typeof tasksApi.update>) => {
        host.__updateCalls += 1;
        if (host.__failUpdates) return Promise.reject(new Error('mock save failure'));
        return realUpdate(...updateArguments);
      };
    });
    const updateCalls = () => page.evaluate(() => (window as unknown as { __updateCalls: number }).__updateCalls);
    const savedTitle = () => page.evaluate(async () => (await window.electronAPI.tasks.list()).find((task) => task.id === 'task-todo')?.title);
    const titleField = page.getByTestId('task-detail-dialog').getByRole('textbox').first();

    await popOut.click();
    await page.getByTestId('task-detail-unsaved-discard').click();
    await expect(confirm).toHaveCount(0);
    // Discard opens the window on the SAVED title and writes nothing to the task.
    await expect.poll(opened).toEqual(['Unstarted task']);
    expect(await updateCalls()).toBe(0);
    expect(await savedTitle()).toBe('Unstarted task');

    // A save that fails opens no window, and the form keeps what was typed.
    await expect(titleField).toHaveValue('Renamed task');
    await page.evaluate(() => { (window as unknown as { __failUpdates: boolean }).__failUpdates = true; });
    await popOut.click();
    await page.getByTestId('task-detail-unsaved-confirm-confirm').click();
    await expect.poll(updateCalls).toBe(1);
    await expect(confirm).toHaveCount(0);
    await expect(form).toBeVisible();
    await expect(titleField).toHaveValue('Renamed task');
    expect(await opened()).toEqual(['Unstarted task']);
    expect(await savedTitle()).toBe('Unstarted task');

    await page.evaluate(() => { (window as unknown as { __failUpdates: boolean }).__failUpdates = false; });
    await popOut.click();
    await page.getByTestId('task-detail-unsaved-confirm-confirm').click();
    await expect.poll(opened).toEqual(['Unstarted task', 'Renamed task']);
    expect(await savedTitle()).toBe('Renamed task');
  });

  test('an agent\'s first save opens an open task on it once typing stops, and the terminal keeps the keyboard', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(false);
    const windowTerminal = page.getByTestId('task-detail-dialog').locator('.xterm-helper-textarea');
    await expect(windowTerminal).toBeFocused({ timeout: 10_000 });

    await page.keyboard.press('a');
    await agentSavesFirst(page);
    // Typing goes on past the three seconds a pause takes.
    for (let press = 0; press < 5; press += 1) {
      await page.keyboard.press('b', { delay: 700 });
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    }
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1', { timeout: 10_000 });
    await expect(page.getByTestId('artifact-agent-drawer-body').locator('.xterm-helper-textarea')).toBeFocused({ timeout: 10_000 });

    // Hidden once, it stays hidden: the next artifact opens nothing.
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await agentSavesFirst(page);
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
  });

  test('an agent\'s first save opens over a view left on its empty overview', async () => {
    const page = await openTaskWindow(false);
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
    await agentSavesFirst(page);
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1');
  });

  test('an agent\'s first save in a closed task opens no window, and the task opens on it', async () => {
    const page = await bootBoard({});
    const card = page.locator('[data-task-id="task-art"]').getByText('Artifacts task').first();
    await card.waitFor();
    await agentSavesFirst(page);
    await expect(page.getByTestId('task-detail-dialog')).toHaveCount(0);

    await card.click();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1');
    // Nothing had the keyboard, so the agent's terminal stays behind its bar.
    await expect(page.getByTestId('artifact-agent-drawer-handle')).toHaveAttribute('aria-expanded', 'false');
  });

  test('an agent\'s open moves a view already open to the artifact and version it names', async () => {
    const page = await openTaskWindow(TWO_ARTIFACTS);
    await page.getByTestId('artifacts-view-toggle').click();
    const [pricing, second] = TWO_ARTIFACTS['task-art'];
    const shows = (artifactId: string, version: number | null) => page.evaluate(({ projectId, artifactId: id, version: number }) => {
      (window as unknown as { __mockAgentShowsArtifact: (projectId: string, taskId: string, artifactId: string, version: number | null) => void })
        .__mockAgentShowsArtifact(projectId, 'task-art', id, number);
    }, { projectId: PROJECT_ID, artifactId, version });

    const view = page.getByTestId('artifacts-view');
    // A first save never moves an open view; an open does, to the newest version when none is named.
    await shows(second.id, null);
    await expect(view.getByText(second.name).first()).toBeVisible();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1');
    // From one artifact to another, at a version older than its newest.
    await shows(pricing.id, 2);
    await expect(view.getByText(pricing.name).first()).toBeVisible();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v2');
    await expect(page.getByTestId('task-detail-dialog')).toHaveCount(1);
  });

  test('a version that is a PDF is handed to the PDF viewer, with nothing to mark it with', async () => {
    const [pricing] = LOCAL_ARTIFACTS['task-art'];
    const page = await openTaskWindow({
      'task-art': [{ ...pricing, versions: pricing.versions.map((version) => (version.number === 3 ? { ...version, pdf: 'Project brief.pdf' } : version)) }],
    });
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    await page.evaluate(() => (window as unknown as { __pushViewerEvent: (event: unknown) => void }).__pushViewerEvent({ type: 'ready' }));
    await expect.poll(() => page.evaluate(() => (window as unknown as { __viewerStub: { shown: string } }).__viewerStub.shown)).toContain('"pdf":"Project brief.pdf"');
    await expect(page.getByTestId('artifact-notes-input')).toBeVisible();
    await expect(page.getByTestId('artifact-tool-draw')).toHaveCount(0);
    // No tool shows here, so Escape has none to turn off (#1539). The canvas version below reads it.
    await page.getByTestId('artifacts-view').press('Escape');

    await test.step('the zoom keys do nothing on a PDF, and work again on a version that is not one (#1523)', async () => {
      const view = page.getByTestId('artifacts-view');
      const pressCounts = () => page.evaluate(() => {
        const { resets, widthFits, fits } = (window as unknown as ViewerStubWindow).__viewerStub;
        return { resets, widthFits, fits };
      });
      for (const key of ['3', '4', '5', 'ControlOrMeta+0']) await view.press(key);
      // A handled key calls the viewer before its press returns, so one read is enough.
      expect(await pressCounts()).toEqual({ resets: 0, widthFits: 0, fits: 0 });

      await page.getByTestId('artifact-version-chip').click();
      await page.getByTestId('artifact-version-row').filter({ hasText: 'v2' }).click();
      await expect(page.getByTestId('artifact-version-row')).toHaveCount(0);
      await expect(page.getByTestId('artifact-fit-width')).toBeVisible();
      await expect(page.getByTestId('artifact-tool-draw')).toHaveAttribute('aria-pressed', 'true');
      await view.press('4');
      await expect(page.getByTestId('artifact-fit-width')).toHaveAttribute('aria-pressed', 'true');
      expect(await pressCounts()).toEqual({ resets: 0, widthFits: 1, fits: 0 });
    });
  });

  test('the Timeline: the keys step through versions, Escape goes back, Enter and the canvas keep, and a new save waits', async () => {
    test.setTimeout(60_000);
    const [pricing] = LOCAL_ARTIFACTS['task-art'];
    const page = await openTaskWindow({
      'task-art': [{
        ...pricing,
        original: { kind: 'image', file: 'sketch.png', bytes: 10, savedAt: '2026-11-30T10:00:00.000Z' },
        versions: pricing.versions.map((version) => ({
          ...version,
          ...(version.number === 2 ? { prompt: ['Make the header blue'] } : {}),
          // The second note was relayed by the task's agent (kangentic_artifact_notes, #1495).
          ...(version.number === 3 ? { prompt: ['Larger type', 'Drop the third plan'], promptFrom: ['owner' as const, 'task_agent' as const] } : {}),
        })),
      }],
    });
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    const chip = page.getByTestId('artifact-version-chip');
    const field = page.getByTestId('artifact-notes-input');
    const toggle = page.getByTestId('artifacts-view-timeline');
    const panel = page.getByTestId('artifact-timeline');
    const cards = page.getByTestId('artifact-timeline-card');
    const chosen = page.locator('[data-testid="artifact-timeline-card"][aria-pressed="true"]');
    const prompt = page.getByTestId('artifact-timeline-prompt-text');
    const taskWindow = page.getByTestId('task-detail-dialog');
    await field.fill('Half a thought');

    await test.step('it opens on the version on the canvas, in the message field\'s place', async () => {
      await toggle.click();
      await expect(panel).toBeVisible();
      await expect(field).toBeHidden();
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await expect(cards).toHaveCount(4);
      await expect(chosen).toContainText('v3');
      await expect(prompt).toHaveText('Larger type Drop the third plan');
    });

    await test.step('with Animations off a step moves nothing on its way', async () => {
      const sliding = () => panel.evaluate((element) => [...element.querySelectorAll('*')]
        .filter((child) => /left|width|transform/.test(getComputedStyle(child).transitionProperty)).length);
      await expect.poll(sliding).toBeGreaterThan(0);
      await page.evaluate(() => document.documentElement.classList.add('no-motion'));
      expect(await sliding()).toBe(0);
      await page.evaluate(() => document.documentElement.classList.remove('no-motion'));
    });

    await test.step('Left steps back to the Original, and the canvas follows', async () => {
      await page.keyboard.press('ArrowLeft');
      await expect(chosen).toContainText('v2');
      await expect(prompt).toHaveText('Make the header blue');
      await expect(chip).toHaveText('v2');
      await page.keyboard.press('ArrowLeft');
      await expect(prompt).toHaveText('No prompt');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await expect(chosen).toContainText('Original');
      await expect(prompt).toHaveText('Added from sketch.png');
    });

    await test.step('two presses before a render are two steps', async () => {
      await page.evaluate(() => {
        for (let press = 0; press < 2; press += 1) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        }
      });
      await expect(chosen).toContainText('v2');
    });

    await test.step('Escape closes an open prompt first, then goes back to the version it started on', async () => {
      await page.getByTestId('artifact-timeline-prompt-toggle').click();
      for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowRight');
      await expect(prompt.getByRole('listitem')).toHaveCount(2);
      // Only the relayed note says who sent it.
      await expect(prompt.getByTestId('artifact-timeline-prompt-relayed')).toHaveCount(1);
      await expect(prompt.getByRole('listitem').nth(1).getByTestId('artifact-timeline-prompt-relayed')).toHaveText('Sent by the task\'s agent');
      await cards.filter({ hasText: 'v1' }).click();
      await expect(chip).toHaveText('v1');
      await page.keyboard.press('Escape');
      await expect(prompt).toHaveText('No prompt');
      await expect(panel).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      await expect(chip).toHaveText('v3');
      await expect(taskWindow).toBeVisible();
      await expect(field).toHaveValue('Half a thought');
    });

    await test.step('Enter keeps the version and sends nothing', async () => {
      await toggle.click();
      await cards.filter({ hasText: 'v1' }).click();
      await page.keyboard.press('Enter');
      await expect(panel).toHaveCount(0);
      await expect(chip).toHaveText('v1');
      await expect(field).toHaveValue('Half a thought');
    });

    await test.step('a version that arrives joins the end and moves nothing, and a click on the canvas keeps', async () => {
      await toggle.click();
      await page.evaluate(() => {
        const api = window.electronAPI.localArtifacts;
        const readList = api.list.bind(api);
        api.list = async (taskId, projectId) => (await readList(taskId, projectId)).map((artifact) => ({
          ...artifact,
          versions: [...artifact.versions, { number: 4, savedAt: '2026-12-05T10:00:00.000Z', bytes: 512 }],
          nextVersion: 5,
        }));
        return api.deleteVersion('task-art', 'art-pricing', 3, 'proj-artifacts-view');
      });
      await expect(cards.last()).toContainText('v4');
      await expect(chosen).toContainText('v1');
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'viewClick' }));
      await expect(panel).toHaveCount(0);
      await expect(chip).toHaveText('v1');
    });
  });

  test('Copy image: a card, a Timeline card and a board on the canvas each copy their own board, and Escape closes only the menu', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true, `window.__mockArtifactStills = { 'art-pricing': 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' };`);
    const menu = page.getByTestId('artifact-picture-menu');
    const copies = () => page.evaluate(() => (window as unknown as { __mockArtifactCopies?: unknown[] }).__mockArtifactCopies ?? []);
    await page.getByTestId('artifacts-view-toggle').click();
    const card = page.getByTestId('artifacts-view-card').first();
    await expect(card.getByTestId('artifact-card-still')).toBeVisible();

    await test.step('a card copies its newest version, and the toast says so', async () => {
      await card.click({ button: 'right' });
      await expect(menu).toBeVisible();
      await page.getByTestId('artifact-picture-menu-copy').click();
      await expect(menu).toHaveCount(0);
      await expect(page.getByText('Image copied')).toBeVisible();
      expect(await copies()).toEqual([{ taskId: 'task-art', artifactId: 'art-pricing', version: 3, board: 0 }]);
    });

    await card.click();
    await stubViewer(page);

    await test.step('a selection copies its part of the board, Copy the whole board, and a press in the canvas closes the menu', async () => {
      const pushEvent = (event: unknown) => page.evaluate((pushed) => (window as unknown as ViewerStubWindow).__pushViewerEvent(pushed), event);
      // A mark on board 1, waiting for its note: number 1.
      await pushEvent({ type: 'stroke', board: 1, boardTitle: 'Plans', points: [{ x: 10, y: 20 }, { x: 110, y: 70 }], boardWidth: 1280, boardHeight: 800 });
      await pushEvent({ type: 'boardMenu', board: 1, mark: 1, x: 40, y: 60 });
      await expect(menu).toBeVisible();
      await pushEvent({ type: 'boardMenuDismiss' });
      await expect(menu).toHaveCount(0);
      // A mark the canvas does not draw opens no menu.
      await pushEvent({ type: 'boardMenu', board: 0, mark: 1, x: 40, y: 60 });
      await pushEvent({ type: 'boardMenu', board: 1, mark: 1, x: 40, y: 60 });
      await expect(menu).toBeVisible();
      await page.getByTestId('artifact-picture-menu-copy').click();
      await expect.poll(async () => (await copies()).at(-1)).toEqual({
        taskId: 'task-art', artifactId: 'art-pricing', version: 3, board: 1, crop: { x: 10, y: 20, width: 100, height: 50 },
      });
      await pushEvent({ type: 'copyBoard', board: 0 });
      await expect.poll(async () => (await copies()).at(-1)).toEqual({ taskId: 'task-art', artifactId: 'art-pricing', version: 3, board: 0 });
    });

    await test.step('a Timeline card copies its version, and Escape closes the menu before the Timeline', async () => {
      await page.getByTestId('artifacts-view-timeline').click();
      const timelineCard = page.locator('[data-testid="artifact-timeline-card"][data-version="2"]');
      await expect(timelineCard.locator('img')).toBeVisible();
      await timelineCard.click({ button: 'right' });
      await expect(menu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.getByTestId('artifact-timeline')).toBeVisible();
      await timelineCard.click({ button: 'right' });
      await page.getByTestId('artifact-picture-menu-copy').click();
      await expect.poll(async () => (await copies()).at(-1)).toEqual({ taskId: 'task-art', artifactId: 'art-pricing', version: 2, board: 0 });
    });

    await test.step('a copy that draws nothing says it failed', async () => {
      await page.evaluate(() => { (window as unknown as { __mockArtifactCopyFails: boolean }).__mockArtifactCopyFails = true; });
      await page.locator('[data-testid="artifact-timeline-card"][data-version="2"]').click({ button: 'right' });
      await page.getByTestId('artifact-picture-menu-copy').click();
      await expect(page.getByText('Couldn\'t copy image')).toBeVisible();
    });
  });

  test('a To Do task opens its artifacts over the edit form, and the form keeps what was typed', async () => {
    test.setTimeout(30_000);
    const page = await bootBoard({});
    await page.locator('[data-task-id="task-todo"]').getByText('Unstarted task').first().click();
    const form = page.getByTestId('task-detail-edit-scroll');
    const view = page.getByTestId('artifacts-view');
    const toggle = page.getByTestId('artifacts-view-toggle');
    const title = form.locator('input').first();
    await title.fill('Unstarted task, renamed');

    await test.step('the button opens the view over the form', async () => {
      await toggle.click();
      await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
      await expect(view).toBeVisible();
      await expect(form).toHaveAttribute('inert', '');
    });

    await test.step('Escape leaves the view and the window open', async () => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Escape');
      await expect(view).toBeVisible();
    });

    await test.step('the button puts it away, and the form has what was typed', async () => {
      await toggle.click();
      await expect(view).toHaveCount(0);
      await expect(form).not.toHaveAttribute('inert', '');
      await expect(title).toHaveValue('Unstarted task, renamed');
    });
  });

  test('a To Do task opens on its edit form whatever its saved view says, and only the chip or the button shows its artifacts', async () => {
    test.setTimeout(45_000);
    const page = await bootBoard({ 'task-todo': [TODO_ARTIFACT] }, { todoPatch: TODO_VIEW_LEFT_OPEN });
    const taskWindow = page.getByTestId('task-detail-dialog');
    const form = page.getByTestId('task-detail-edit-scroll');
    const view = page.getByTestId('artifacts-view');
    const toggle = page.getByTestId('artifacts-view-toggle');
    const card = page.locator('[data-task-id="task-todo"]');
    const expectOnForm = async () => {
      await expect(form).toBeVisible();
      await expect(form).not.toHaveAttribute('inert', '');
      await expect(view).toHaveCount(0);
      // The tip carries the shortcut's chips (#1489).
      await expect(toggle).toHaveAccessibleDescription(/^Show artifacts/);
    };
    const closeFromForm = async () => {
      await taskWindow.getByRole('button', { name: 'Cancel' }).click();
      await expect(taskWindow).toHaveCount(0);
    };

    // Main sends no first-save open for a To Do task (artifact-commands.test.ts), so what is
    // left to prove here is a flag already saved, which no agent push can now set.
    await test.step('a plain click on the card lands on the form, not on the view left open', async () => {
      await card.getByText('Unstarted task').first().click();
      await expectOnForm();
      await closeFromForm();
    });

    await test.step('an open with no edit intent, as search, the Agent Monitor and a notification make, lands on the form', async () => {
      await page.evaluate(() => {
        (window as unknown as { __zustandStores: { session: { getState: () => { setDetailTaskId: (id: string) => void } } } })
          .__zustandStores.session.getState().setDetailTaskId('task-todo');
      });
      await expectOnForm();
    });

    await test.step('the chip pressed while the window is already open on its form switches it to the view', async () => {
      // The window is open on the form, so this is the subscription branch, not a mount. The chip
      // sits under the window, which a click outside closes, so this makes the chip's own two calls
      // (openArtifactsView in artifacts-focus.ts): set the open flag, then ask for the view.
      await page.evaluate(() => {
        const session = (window as unknown as { __zustandStores: { session: { getState: () => {
          artifactsOpenTasks: Set<string>;
          toggleArtifactsOpen: (id: string) => void;
          setDetailTaskId: (id: string, options: { artifactsView: boolean }) => void;
        } } } }).__zustandStores.session.getState();
        if (!session.artifactsOpenTasks.has('task-todo')) session.toggleArtifactsOpen('task-todo');
        session.setDetailTaskId('task-todo', { artifactsView: true });
      });
      await expect(view).toBeVisible();
      await expect(form).toHaveAttribute('inert', '');
    });

    await test.step('a plain open after a chip open lands on the form again, the one-shot request does not linger', async () => {
      await taskWindow.getByTestId('task-detail-close').click();
      await expect(taskWindow).toHaveCount(0);
      await page.evaluate(() => {
        (window as unknown as { __zustandStores: { session: { getState: () => { setDetailTaskId: (id: string) => void } } } })
          .__zustandStores.session.getState().setDetailTaskId('task-todo');
      });
      await expectOnForm();
    });

    await test.step('with the saved flag set, the window\'s Artifacts button shows the view in one press', async () => {
      // The chip open above left the saved flag on, and the plain open kept the form in front of it.
      await toggle.click();
      await expect(view).toBeVisible();
      await expect(form).toHaveAttribute('inert', '');
    });

    await taskWindow.getByTestId('task-detail-close').click();
    await expect(taskWindow).toHaveCount(0);

    await test.step('the card\'s Artifacts chip opens the view over the form, the button puts it away, and Cancel closes the window', async () => {
      await card.getByTestId('task-card-artifacts').click();
      await expect(view).toBeVisible();
      await expect(form).toHaveAttribute('inert', '');
      await toggle.click();
      await expectOnForm();
      // This open carried no edit intent. The window opened on its form all the same, so Cancel
      // closes it and does not drop to a body the task does not have.
      await closeFromForm();
    });
  });

  // A live running session on a To Do task (opensOnEditForm false for a live kind) is not covered here:
  // the shared seed has no way to give the To Do task a session row without a second preConfigure.

  test('an agent\'s first save for a To Do task leaves its open window on the form', async () => {
    test.setTimeout(45_000);
    // Main sends no `opens` for a To Do task (artifact-commands.test.ts). This
    // pushes one anyway, the way a save raced by a move would, to prove the
    // window keeps its form in front even once the open flag is set.
    const page = await bootBoard({});
    const form = page.getByTestId('task-detail-edit-scroll');
    await page.locator('[data-task-id="task-todo"]').getByText('Unstarted task').first().click();
    await expect(form).toBeVisible();

    await page.evaluate(({ projectId, artifact }) => {
      (window as unknown as { __mockAgentSavesArtifact: (projectId: string, artifact: unknown, options: { forceOpens: boolean }) => void })
        .__mockAgentSavesArtifact(projectId, artifact, { forceOpens: true });
    }, { projectId: PROJECT_ID, artifact: { ...TWO_ARTIFACTS['task-art'][1], taskId: 'task-todo', id: 'art-todo-first' } });
    // The push acted: past the typing pause, the view's open flag is set.
    await expect.poll(() => page.evaluate(() => (window as unknown as {
      __zustandStores: { session: { getState: () => { artifactsOpenTasks: Set<string> } } };
    }).__zustandStores.session.getState().artifactsOpenTasks.has('task-todo')), { timeout: 10_000 }).toBe(true);

    await expect(form).not.toHaveAttribute('inert', '');
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(page.getByTestId('artifacts-view-toggle')).toHaveAccessibleDescription(/^Show artifacts/);
  });

  test('Escape turns the lit tool off as its hotkey does, one thing a press, and keeps the task window (#1539)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    const draw = page.getByTestId('artifact-tool-draw');
    const select = page.getByTestId('artifact-tool-select');
    const markField = page.getByTestId('artifact-mark-note-input');
    const push = (event: unknown) => page.evaluate((sent) => (window as unknown as ViewerStubWindow).__pushViewerEvent(sent), event);
    const pressOnCanvas = () => push({ type: 'escape' });
    const pressInApp = () => page.keyboard.press('Escape');
    const stroke = () => push({ type: 'stroke', board: 0, boardTitle: 'Pricing', points: [{ x: 10, y: 300 }, { x: 110, y: 340 }], boardWidth: 1280, boardHeight: 800 });
    const pendingMarks = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.marks.filter((mark) => mark.pending).length);
    const setLiveCalls = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.setLiveCalls);
    const light = async (tool: typeof draw) => {
      if (await tool.getAttribute('aria-pressed') !== 'true') await tool.click();
      await expect(tool).toHaveAttribute('aria-pressed', 'true');
      // Off the button, so its tip does not take the key.
      await page.mouse.move(5, 5);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    };

    for (const [from, press] of [['the canvas', pressOnCanvas], ['the app', pressInApp]] as const) {
      await test.step(`from ${from}: Draw and Select each turn off, and the choice is remembered`, async () => {
        for (const tool of [draw, select]) {
          await light(tool);
          await press();
          await expect(tool).toHaveAttribute('aria-pressed', 'false');
          await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.tools.at(-1))).toBe('none');
        }
        expect(await page.evaluate(() => Object.values(localStorage))).toContain('none');
      });

      await test.step(`from ${from}: a waiting mark with nothing typed goes with the tool, and a typed note goes first`, async () => {
        await light(draw);
        await stroke();
        await expect(markField).toBeFocused();
        await markField.blur();
        await press();
        await expect(draw).toHaveAttribute('aria-pressed', 'false');
        await expect(markField).toHaveCount(0);
        await expect.poll(pendingMarks).toBe(0);

        await light(draw);
        await stroke();
        await markField.fill('Make this bigger');
        await markField.blur();
        await press();
        await expect(markField).toHaveValue('');
        await expect(draw).toHaveAttribute('aria-pressed', 'true');
        expect(await pendingMarks()).toBe(1);
        await press();
        await expect(markField).toHaveCount(0);
        await expect(draw).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(pendingMarks).toBe(0);
      });

      await test.step(`from ${from}: a live board keeps playing on the press that turns the tool off`, async () => {
        await push({ type: 'live', board: 0 });
        await light(draw);
        const before = await setLiveCalls();
        await press();
        await expect(draw).toHaveAttribute('aria-pressed', 'false');
        expect(await setLiveCalls()).toBe(before);
        await press();
        await expect.poll(setLiveCalls).toBe(before + 1);
        await press();
        await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
        expect(await setLiveCalls()).toBe(before + 1);
      });
    }

    await test.step('held down in the app, it turns the tool off and leaves the board playing', async () => {
      await push({ type: 'live', board: 0 });
      await light(draw);
      const before = await setLiveCalls();
      await page.keyboard.down('Escape');
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      expect(await setLiveCalls()).toBe(before);
      await push({ type: 'live', board: null });
    });

    await test.step('two presses that arrive together take one step each', async () => {
      await light(draw);
      await stroke();
      await markField.fill('Make this bigger');
      await page.evaluate(() => {
        const host = window as unknown as ViewerStubWindow;
        // The first wakes the poll and the rest wait for the next, which takes them as one batch.
        host.__pushViewerEvent({ type: 'moving' });
        host.__pushViewerEvent({ type: 'escape' });
        host.__pushViewerEvent({ type: 'escape' });
      });
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      await expect(markField).toHaveCount(0);
      await expect.poll(pendingMarks).toBe(0);

      // Escape and then the tool's own key: off, then on again.
      await light(draw);
      await page.evaluate(() => {
        const host = window as unknown as ViewerStubWindow;
        host.__pushViewerEvent({ type: 'moving' });
        host.__pushViewerEvent({ type: 'escape' });
        host.__pushViewerEvent({ type: 'tool', tool: 'draw' });
        host.__pushViewerEvent({ type: 'send' });
      });
      await expect.poll(() => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.tools.at(-1))).toBe('draw');
      await expect(draw).toHaveAttribute('aria-pressed', 'true');

      // A board made live by the same batch, before any render, is stilled by the press after it.
      await draw.click();
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      const before = await setLiveCalls();
      await page.evaluate(() => {
        const host = window as unknown as ViewerStubWindow;
        host.__pushViewerEvent({ type: 'moving' });
        host.__pushViewerEvent({ type: 'live', board: 0 });
        host.__pushViewerEvent({ type: 'escape' });
      });
      await expect.poll(setLiveCalls).toBe(before + 1);
    });

    await test.step('a board\'s Escape leaves a note being typed alone', async () => {
      await light(draw);
      await stroke();
      await markField.fill('Make this bigger');
      await expect(markField).toBeFocused();
      // The view event is read after the press, so its zoom in the store says the press was taken.
      await page.evaluate(() => {
        const host = window as unknown as ViewerStubWindow;
        host.__pushViewerEvent({ type: 'escape', fromBoard: true });
        host.__pushViewerEvent({ type: 'view', x: 0, y: 0, zoom: 0.42 });
      });
      await expect.poll(() => page.evaluate(() => (window as unknown as {
        __zustandStores: { session: { getState: () => { artifactsPlace: Record<string, { zoom: number }> } } };
      }).__zustandStores.session.getState().artifactsPlace['task-art']?.zoom)).toBe(0.42);
      await expect(markField).toHaveValue('Make this bigger');
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      expect(await pendingMarks()).toBe(1);
      await markField.press('Escape');
      await expect(markField).toHaveCount(0);
    });

    await test.step('the message box, a mark\'s field, an open menu and the Timeline keep their Escape, and the tool stays lit', async () => {
      await light(draw);
      const field = page.getByTestId('artifact-notes-input');
      await field.fill('Hello');
      await field.press('Escape');
      await expect(field).toHaveValue('');
      await field.press('Escape');
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      await field.blur();

      await stroke();
      await expect(markField).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(markField).toHaveCount(0);
      await expect(draw).toHaveAttribute('aria-pressed', 'true');

      // A press on the canvas leaves the menu up, so the canvas's Escape closes that first too.
      const menuRow = page.getByTestId('artifact-version-row');
      for (const press of [pressInApp, pressOnCanvas]) {
        await page.getByTestId('artifact-version-chip').click();
        await expect(menuRow.first()).toBeVisible();
        await press();
        await expect(menuRow).toHaveCount(0);
        await expect(draw).toHaveAttribute('aria-pressed', 'true');
      }

      await page.getByTestId('artifacts-view-timeline').click();
      await expect(page.getByTestId('artifact-timeline')).toBeVisible();
      await pressInApp();
      await expect(page.getByTestId('artifact-timeline')).toHaveCount(0);
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
    });
  });

  test('the intro card over a lit tool takes the first Escape alone (#1539)', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    const draw = page.getByTestId('artifact-tool-draw');
    await expect(draw).toHaveAttribute('aria-pressed', 'true');
    // The card over an open canvas, as it is when an agent's first save opens the view.
    await page.evaluate(() => {
      (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: object }) => object) => void } } }).__zustandStores.config.setState((state) => ({ config: { ...state.config, artifactsIntroSeen: false } }));
    });
    await expect(page.getByTestId('artifacts-intro-card')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('artifacts-intro')).toHaveCount(0);
    await expect(draw).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(draw).toHaveAttribute('aria-pressed', 'false');
  });

  test('Escape with the focus on nothing leaves the Artifacts view and its task window open, and closes the window without it', async () => {
    test.setTimeout(30_000);
    const page = await openTaskWindow(false);
    const taskWindow = page.getByTestId('task-detail-dialog');
    const pressOnNothing = async () => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Escape');
    };
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view-empty')).toBeVisible();
    await pressOnNothing();
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(taskWindow).toBeVisible();
    await pressOnNothing();
    await expect(taskWindow).toHaveCount(0);
  });

  test('the way back to the agent: Agent leads the corner pill and the overview, Ctrl+Shift+O toggles, a user toggle slides, and Play turns a lit tool off (#1489)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    const view = page.getByTestId('artifacts-view');
    const agent = page.getByTestId('artifacts-view-agent');

    // The slide's marker lives only as long as the animation, so a poll that starts late on a loaded
    // runner never sees it. Every value the view wears is kept as it is set, and read back after.
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { artifactsViewMotionSeen: seen });
      new MutationObserver(() => {
        const motion = document.querySelector('[data-testid="artifacts-view"]')?.getAttribute('data-motion');
        if (motion && seen[seen.length - 1] !== motion) seen.push(motion);
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-motion'] });
    });
    const motionSeen = () => page.evaluate(() => (window as unknown as { artifactsViewMotionSeen: string[] }).artifactsViewMotionSeen);

    await test.step('the shortcut opens the view, which rises in, and the overview shows Agent', async () => {
      await page.getByTestId('task-detail-dialog').click({ position: { x: 20, y: 10 } });
      await page.keyboard.press('Control+Shift+O');
      await expect(view).toBeVisible();
      await expect.poll(motionSeen).toContain('enter');
      await expect(view).not.toHaveAttribute('data-motion', /./);
      await expect(agent).toBeVisible();
      await expect(agent).toHaveText('Agent');
      // The task's own session is running in the mock, and the mark follows it in grey.
      await expect(agent).toHaveAttribute('data-agent-state', /working|needs-you|idle/);
      await expect(agent).toHaveAccessibleDescription(/Working|Needs you|Idle/);
    });

    await test.step('on an artifact Agent leads the corner pill, before Timeline and Publish', async () => {
      await page.getByTestId('artifacts-view-card').first().click();
      await stubViewer(page);
      // Publish shows once a Designer can publish.
      await page.evaluate(() => {
        (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: { artifacts?: object } }) => object) => void } } }).__zustandStores.config.setState((state) => ({
          config: { ...state.config, artifacts: { ...state.config.artifacts, designAgent: { agent: 'claude', model: 'haiku', effort: 'low' } } },
        }));
      });
      await expect(page.getByTestId('artifact-publish')).toBeVisible();
      const order = await page.evaluate(() => ['artifacts-view-agent', 'artifacts-view-timeline', 'artifact-publish']
        .map((testId) => document.querySelector(`[data-testid="${testId}"]`)?.getBoundingClientRect().left ?? -1));
      expect(order.every((left) => left >= 0), JSON.stringify(order)).toBe(true);
      expect(order[0]).toBeLessThan(order[1]);
      expect(order[1]).toBeLessThan(order[2]);
    });

    await test.step('Play turns a lit tool off', async () => {
      const select = page.getByTestId('artifact-tool-select');
      await select.click();
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'live', board: 0 }));
      await expect(select).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('artifact-tool-draw')).toHaveAttribute('aria-pressed', 'false');
    });

    await test.step('the canvas page passes the toggle on, and the view slides away to the terminal', async () => {
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'toggleView' }));
      await expect.poll(motionSeen).toContain('exit');
      await expect(view).toHaveCount(0);
      await expect(page.getByTestId('task-detail-body-slot')).not.toHaveAttribute('inert', '');
    });

    await test.step('Agent closes it too', async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(agent).toBeVisible();
      await agent.click();
      await expect(view).toHaveCount(0);
    });
  });

  test('a view left open in the saved state opens flat, with no slide (#1489)', async () => {
    test.setTimeout(30_000);
    const page = await bootBoard({ 'task-todo': [TODO_ARTIFACT] }, { todoPatch: { ...TODO_VIEW_LEFT_OPEN, swimlane_id: 'lane-planning' } });
    await page.locator('[data-task-id="task-todo"]').getByText('Unstarted task').first().click();
    const view = page.getByTestId('artifacts-view');
    await expect(view).toBeVisible();
    await expect(view).not.toHaveAttribute('data-motion', /./);
  });

  const setDesigner = (page: Page) => page.evaluate(() => {
    (window as unknown as { __zustandStores: { config: { setState: (update: (state: { config: { artifacts?: object } }) => object) => void } } }).__zustandStores.config.setState((state) => ({
      config: { ...state.config, artifacts: { ...state.config.artifacts, designAgent: { agent: 'claude', model: 'haiku', effort: 'low' } } },
    }));
  });

  test('a press during the exit slide keeps the view, and a slide whose animationend never fires still closes on the fallback (#1489)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    const view = page.getByTestId('artifacts-view');
    await page.getByTestId('task-detail-dialog').click({ position: { x: 20, y: 10 } });
    await page.keyboard.press('Control+Shift+O');
    await expect(view).toBeVisible();
    await expect(view).not.toHaveAttribute('data-motion', /./);

    await test.step('a second press during the slide away cancels the close', async () => {
      // Paused, the slide never ends by itself, so the press lands well inside the 400ms fallback.
      await page.addStyleTag({ content: '.artifacts-view-out { animation-play-state: paused !important; }' });
      await page.keyboard.press('Control+Shift+O');
      await expect(view).toHaveAttribute('data-motion', 'exit');
      await page.keyboard.press('Control+Shift+O');
      await expect(view).not.toHaveAttribute('data-motion', /./);
      // Not a poll: a close that must not happen is watched for past the 400ms fallback that would have run it.
      const stayedMounted = await page.evaluate(() => new Promise<boolean>((resolve) => {
        const node = document.querySelector('[data-testid="artifacts-view"]');
        const startedAt = performance.now();
        const look = () => {
          if (!node || !node.isConnected) { resolve(false); return; }
          if (performance.now() - startedAt > 900) { resolve(true); return; }
          requestAnimationFrame(look);
        };
        look();
      }));
      expect(stayedMounted).toBe(true);
      await expect(view).toBeVisible();
    });

    await test.step('with no animationend the fallback timer closes the view', async () => {
      await page.addStyleTag({ content: '.artifacts-view-out { animation: none !important; }' });
      await page.keyboard.press('Control+Shift+O');
      await expect(view).toHaveAttribute('data-motion', 'exit');
      await expect(view).toHaveCount(0, { timeout: 3000 });
    });
  });

  test('the window\'s terminal stays mounted under the view unless the view\'s drawer can hold the same session (#1489)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    const windowTerminal = page.locator('[data-testid="task-detail-terminal-dim"] .xterm');
    await expect(windowTerminal).toHaveCount(1, { timeout: 10_000 });

    await test.step('no Designer and the task\'s own session running: the drawer may hold it, so the window\'s xterm comes down', async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(windowTerminal).toHaveCount(0);
    });

    await test.step('a Designer is set: the window\'s terminal is up again under the view', async () => {
      await setDesigner(page);
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(windowTerminal).toHaveCount(1, { timeout: 10_000 });
      await expect(page.getByTestId('task-detail-body-slot')).toHaveAttribute('inert', '');
    });
  });

  test('the person\'s close of the view hands the keyboard to the agent terminal, by shortcut and by Agent (#1489)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    const terminalInput = '[data-testid="task-detail-terminal-dim"] .xterm-helper-textarea';
    const terminalHasFocus = () => page.evaluate((selector) => document.activeElement?.matches(selector) ?? false, terminalInput);
    // A Designer keeps the window's terminal mounted under the view, which is what takes the keys back.
    await setDesigner(page);
    await expect(page.locator(terminalInput)).toHaveCount(1, { timeout: 10_000 });
    await page.getByTestId('task-detail-dialog').click({ position: { x: 20, y: 10 } });

    await test.step('the shortcut', async () => {
      await page.keyboard.press('Control+Shift+O');
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(await terminalHasFocus()).toBe(false);
      await page.keyboard.press('Control+Shift+O');
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await expect.poll(terminalHasFocus).toBe(true);
    });

    await test.step('the Agent button', async () => {
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.getByTestId('artifacts-view-agent').click();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await expect.poll(terminalHasFocus).toBe(true);
    });
  });

  test('the canvas is sent the toggle and zoom combos: the effective ones, and none when the window does not hold the keys (#1489, #1523)', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(true);
    await page.getByTestId('task-detail-dialog').click({ position: { x: 20, y: 10 } });
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();
    await stubViewer(page);
    const sentToggle = () => page.evaluate(() => {
      const sent = (window as unknown as ViewerStubWindow).__viewerStub.toolKeys;
      return sent.length === 0 ? 'none sent' : (JSON.parse(sent[sent.length - 1]) as { toggleView?: string }).toggleView ?? null;
    });
    // A zoom key pressed in the canvas's own page works only when the canvas was sent its combo.
    const sentZoom = () => page.evaluate(() => {
      const sent = (window as unknown as ViewerStubWindow).__viewerStub.toolKeys;
      return sent.length === 0 ? 'none sent' : (JSON.parse(sent[sent.length - 1]) as { zoom?: object }).zoom ?? null;
    });

    await expect.poll(sentToggle).toBe('Mod+Shift+O');
    await expect.poll(sentZoom).toEqual({ reset: '3', width: '4', view: '5' });

    await page.evaluate(() => {
      (window as unknown as { __zustandStores: { config: { setState: (update: (state: { globalConfig: { hotkeyOverrides?: object } }) => object) => void } } }).__zustandStores.config.setState((state) => ({
        globalConfig: { ...state.globalConfig, hotkeyOverrides: { ...state.globalConfig.hotkeyOverrides, 'taskDetail.toggleArtifacts': 'Mod+Shift+K', 'artifacts.fitView': '7' } },
      }));
    });
    await expect.poll(sentToggle).toBe('Mod+Shift+K');
    await expect.poll(sentZoom).toEqual({ reset: '3', width: '4', view: '7' });

    // A live board under a lit tool, for the press below. Live first, since Play turns a tool off.
    const draw = page.getByTestId('artifact-tool-draw');
    await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'live', board: 0 }));
    await expect(draw).toHaveAttribute('aria-pressed', 'false');
    await draw.click();
    await expect(draw).toHaveAttribute('aria-pressed', 'true');

    // Another window takes the keyboard, so this one no longer owns the keys and the canvas is sent none.
    await page.evaluate(() => {
      (window as unknown as { __zustandStores: { session: { getState: () => { setDetailTaskId: (id: string) => void } } } }).__zustandStores.session.getState().setDetailTaskId('task-todo');
    });
    await expect(page.getByTestId('task-detail-dialog')).toHaveCount(2);
    await expect.poll(sentToggle).toBeNull();
    await expect.poll(sentZoom).toEqual({});

    await test.step('Escape on that canvas still turns its lit tool off, and leaves its board playing (#1539)', async () => {
      const setLiveCalls = () => page.evaluate(() => (window as unknown as ViewerStubWindow).__viewerStub.setLiveCalls);
      const before = await setLiveCalls();
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'escape' }));
      await expect(draw).toHaveAttribute('aria-pressed', 'false');
      expect(await setLiveCalls()).toBe(before);
    });

    await test.step('pressed in the app, Escape is the other window\'s, and that canvas keeps its lit tool (#1539)', async () => {
      // The canvas's own tool key relights it without taking the keyboard back.
      await page.evaluate(() => (window as unknown as ViewerStubWindow).__pushViewerEvent({ type: 'tool', tool: 'draw' }));
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
      // A focused field or an open tip would take the key before either window.
      await page.mouse.move(5, 5);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('task-detail-dialog')).toHaveCount(1);
      await expect(draw).toHaveAttribute('aria-pressed', 'true');
    });
  });

  test('the person\'s open from under the edit form slides in, and an agent\'s first-save open does not (#1489)', async () => {
    test.setTimeout(60_000);
    await test.step('from under the form', async () => {
      const page = await bootBoard({ 'task-todo': [TODO_ARTIFACT] }, { todoPatch: TODO_VIEW_LEFT_OPEN });
      await page.locator('[data-task-id="task-todo"]').getByText('Unstarted task').first().click();
      await expect(page.getByTestId('task-detail-edit-scroll')).toBeVisible();
      await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
      await page.getByTestId('artifacts-view-toggle').click();
      await expect(page.getByTestId('artifacts-view')).toHaveAttribute('data-motion', 'enter');
      await expect(page.getByTestId('artifacts-view')).not.toHaveAttribute('data-motion', /./);
    });

    await test.step('an agent\'s first save', async () => {
      const page = await openTaskWindow(false);
      // Every frame of the view's life is read, since the motion attribute is gone again in 180ms.
      await page.evaluate(() => {
        const seen = { mounted: false, motion: false };
        (window as unknown as { __viewMotionSeen: typeof seen }).__viewMotionSeen = seen;
        const look = () => {
          const node = document.querySelector('[data-testid="artifacts-view"]');
          if (!node) return;
          seen.mounted = true;
          if (node.hasAttribute('data-motion') || /artifacts-view-(in|out)/.test(node.className)) seen.motion = true;
        };
        new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true });
      });
      await agentSavesFirst(page);
      await expect(page.getByTestId('artifact-version-chip')).toHaveText('v1', { timeout: 15_000 });
      expect(await page.evaluate(() => (window as unknown as { __viewMotionSeen: { mounted: boolean; motion: boolean } }).__viewMotionSeen))
        .toEqual({ mounted: true, motion: false });
    });
  });

  test('the right-hand views are exclusive: Artifacts closes Changes and the shell, and they close it', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(false);
    const openState = () => page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { changesOpenTasks: Set<string>; artifactsOpenTasks: Set<string> } } };
      }).__zustandStores;
      const state = stores.session.getState();
      return { changes: state.changesOpenTasks.has('task-art'), artifacts: state.artifactsOpenTasks.has('task-art') };
    });

    await page.getByTestId('changes-toggle').click();
    await expect.poll(openState).toEqual({ changes: true, artifacts: false });

    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toBeVisible();
    await expect.poll(openState).toEqual({ changes: false, artifacts: true });

    await page.getByTestId('changes-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect.poll(openState).toEqual({ changes: true, artifacts: false });

    // The shell pane is the other side of the same rule, in both directions.
    await page.getByTestId('shell-toggle').click();
    await expect(page.getByTestId('shell-pane')).toBeVisible();
    await page.getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toBeVisible();
    await expect(page.getByTestId('shell-pane')).toHaveCount(0);

    await page.getByTestId('shell-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(page.getByTestId('shell-pane')).toBeVisible();
  });

  test('Settings > Artifacts keeps the on Done choice across a reopen', async () => {
    test.setTimeout(45_000);
    const page = await bootBoard({});
    const choice = page.getByTestId('artifacts-on-done-choice');
    const openArtifactsTab = async () => {
      await page.getByTestId('settings-button').click();
      await page.getByTestId('settings-tab-artifacts').click();
      await expect(choice).toBeVisible();
    };

    await openArtifactsTab();
    await expect(choice.getByRole('radio', { name: 'Keep' })).toBeChecked();
    await choice.getByRole('radio', { name: 'Delete' }).click();
    await expect(choice.getByRole('radio', { name: 'Delete' })).toBeChecked();
    await expect.poll(() => page.evaluate(async () => {
      const globalConfig = await window.electronAPI.config.getGlobal();
      return globalConfig.artifacts?.onDone;
    })).toBe('delete');

    // Close with a document-level Escape, as the settings panel listens there.
    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await expect(page.getByTestId('settings-panel')).toHaveCount(0);

    await openArtifactsTab();
    await expect(choice.getByRole('radio', { name: 'Delete' })).toBeChecked();
  });

  test('main\'s ask to open Artifacts settings opens Settings on the Artifacts tab', async () => {
    test.setTimeout(30_000);
    const page = await bootBoard({});
    // The renderer subscribes once it mounts: ask until it hears.
    await expect.poll(() => page.evaluate(() => {
      const ask = (window as unknown as { __mockArtifactsSettingsRequested?: () => void }).__mockArtifactsSettingsRequested;
      if (!ask) return false;
      ask();
      const stores = (window as unknown as { __zustandStores: { config: { getState: () => { settingsOpen: boolean; lastSettingsTab: string | null } } } }).__zustandStores;
      const { settingsOpen, lastSettingsTab } = stores.config.getState();
      return settingsOpen && lastSettingsTab === 'artifacts';
    })).toBe(true);
    await expect(page.getByTestId('artifacts-on-done-choice')).toBeVisible();
  });

  // An Original and no version yet: the Edit button's case, drawn from the Original.
  const ORIGINAL_ONLY = {
    'task-art': [{
      id: 'art-source', taskId: 'task-art', name: 'Source page', kind: 'page',
      original: { kind: 'page', file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z' },
      versions: [], nextVersion: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
    }],
  };

  test('Edit starts a build from the Original, v1 is drawn beside it, and the turn ending takes it away', async () => {
    test.setTimeout(45_000);
    const page = await openTaskWindow(ORIGINAL_ONLY);
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').click();
    await stubViewer(page);
    const edit = page.getByTestId('artifacts-view-edit');
    const chip = page.getByTestId('artifact-version-chip');
    await expect(edit).toBeVisible();
    await expect(chip).toHaveCount(0);

    // The show requests the view sends the page from here on.
    await page.evaluate(() => {
      const element = document.querySelector('[data-testid="artifact-viewer-webview"]') as HTMLElement & { executeJavaScript: (code: string) => Promise<unknown> };
      const previous = element.executeJavaScript;
      const shows: string[] = [];
      (window as unknown as { __showRequests: string[] }).__showRequests = shows;
      element.executeJavaScript = (code) => {
        if (code.includes('.show(')) shows.push(code);
        return previous(code);
      };
    });
    const showRequests = () => page.evaluate(() => (window as unknown as { __showRequests: string[] }).__showRequests);
    const setActivity = (activity: string) => page.evaluate((value) => {
      const stores = (window as unknown as { __zustandStores: { session: { setState: (update: (state: { sessionActivity: Record<string, string> }) => object) => void } } }).__zustandStores;
      stores.session.setState((state) => ({ sessionActivity: { ...state.sessionActivity, 'sess-art': value } }));
    }, activity);

    await test.step('Edit sends the agent to work and gives way to the building chip', async () => {
      await page.evaluate(() => {
        window.electronAPI.localArtifacts.send = async () => ({ outcome: 'sent', sessionId: 'sess-art' });
      });
      await setActivity('thinking');
      await edit.click();
      await expect(edit).toHaveCount(0);
      await expect(chip).toHaveAttribute('data-building', 'true');
      // Nothing is drawn beside the Original until v1 has a first save.
      expect((await showRequests()).some((code) => code.includes('"beside"'))).toBe(false);
    });

    await test.step('the first save is drawn beside the Original', async () => {
      await page.evaluate(({ projectId }) => {
        const api = window.electronAPI.localArtifacts;
        const readList = api.list.bind(api);
        api.list = async (taskId, listProjectId) => (await readList(taskId, listProjectId)).map((artifact) => ({
          ...artifact,
          versions: [{ number: 1, savedAt: '2026-12-05T10:00:00.000Z', bytes: 512 }],
          nextVersion: 2,
        }));
        (window as unknown as { __mockAgentShowsArtifact: (projectId: string, taskId: string, artifactId: string, version: number | null) => void })
          .__mockAgentShowsArtifact(projectId, 'task-art', 'art-source', null);
      }, { projectId: PROJECT_ID });
      await expect.poll(async () => (await showRequests()).some((code) => code.includes('"beside":"original"'))).toBe(true);
    });

    await test.step('when the turn ends the Original is no longer drawn beside it', async () => {
      const shownBefore = (await showRequests()).length;
      await setActivity('idle');
      await page.evaluate(({ projectId }) => {
        (window as unknown as { __mockEndArtifactBuild: (event: object) => void }).__mockEndArtifactBuild({
          projectId, taskId: 'task-art', artifactId: 'art-source', sessionId: 'sess-art',
        });
      }, { projectId: PROJECT_ID });
      await expect(chip).not.toHaveAttribute('data-building', 'true');
      await expect.poll(async () => {
        const requests = await showRequests();
        return requests.length > shownBefore && !requests[requests.length - 1].includes('"beside"');
      }).toBe(true);
    });
  });

  test('the artifact name menu: open in the browser, Ctrl+click, a tip only while cut, dismissal, and a delete confirmed under it', async () => {
    test.setTimeout(60_000);
    const longName = 'Quarterly plan redesign with every regional tier, each billing cycle and the legacy plans';
    const seed = {
      'task-art': [
        ...LOCAL_ARTIFACTS['task-art'],
        {
          id: 'art-long', taskId: 'task-art', name: longName, kind: 'page', original: null,
          versions: [{ number: 1, savedAt: '2026-12-04T10:00:00.000Z', bytes: 1024 }],
          nextVersion: 2, createdAt: '2026-12-04T10:00:00.000Z', updatedAt: '2026-12-04T10:00:00.000Z',
        },
        {
          id: 'art-source', taskId: 'task-art', name: 'Source page', kind: 'page',
          original: { kind: 'page', file: 'index.html', bytes: 10, savedAt: '2026-12-01T10:00:00.000Z' },
          versions: [{ number: 1, savedAt: '2026-12-05T10:00:00.000Z', bytes: 2048 }],
          nextVersion: 2, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-05T10:00:00.000Z',
        },
      ],
    };
    const page = await openTaskWindow(seed);
    await page.getByTestId('artifacts-view-toggle').click();
    const cards = page.getByTestId('artifacts-view-card');
    const name = page.getByTestId('artifacts-view-name');
    const nameMenu = page.getByTestId('artifact-name-menu');
    const versionMenu = page.getByTestId('artifact-version-menu');
    const confirm = page.getByTestId('artifact-delete-confirm');
    const taskWindow = page.getByTestId('task-detail-dialog');
    await page.evaluate(() => {
      (window as unknown as { __openedUrls: string[] }).__openedUrls = [];
      window.electronAPI.shell.openExternal = async (url: string) => {
        (window as unknown as { __openedUrls: string[] }).__openedUrls.push(url);
      };
    });
    const openedUrls = () => page.evaluate(() => (window as unknown as { __openedUrls: string[] }).__openedUrls);
    await cards.filter({ hasText: 'Pricing page' }).click();

    await test.step('a name that fits has no tip, and a long one in a narrow window has its whole name', async () => {
      await expect(name).toContainText('Pricing page');
      await expect(name).toHaveAccessibleDescription('');
      await page.getByTestId('artifacts-view-back').click();
      await page.setViewportSize({ width: 964, height: 700 });
      await cards.filter({ hasText: 'Quarterly plan' }).click();
      await expect(name).toHaveAccessibleDescription(longName);
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.getByTestId('artifacts-view-back').click();
      await cards.filter({ hasText: 'Pricing page' }).click();
      await expect(name).toHaveAccessibleDescription('');
    });

    await test.step('Open in default browser opens the version on screen, and Ctrl+click on the name does the same with no menu', async () => {
      await name.click();
      await expect(nameMenu).toBeVisible();
      await page.getByTestId('artifact-open-in-browser').click();
      await expect(nameMenu).toHaveCount(0);
      await expect.poll(openedUrls).toHaveLength(1);
      expect((await openedUrls())[0]).toContain('v=3');
      await name.click({ modifiers: ['ControlOrMeta'] });
      await expect.poll(openedUrls).toHaveLength(2);
      expect((await openedUrls())[1]).toContain('v=3');
      await expect(nameMenu).toHaveCount(0);
    });

    await test.step('Escape and a press outside close each menu and leave the task window', async () => {
      await name.click();
      await expect(nameMenu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(nameMenu).toHaveCount(0);
      await expect(taskWindow).toBeVisible();
      await name.click();
      await expect(nameMenu).toBeVisible();
      await page.getByTestId('artifacts-view').click({ position: { x: 600, y: 300 } });
      await expect(nameMenu).toHaveCount(0);
      await expect(taskWindow).toBeVisible();

      const chip = page.getByTestId('artifact-version-chip');
      await chip.click();
      await expect(versionMenu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(versionMenu).toHaveCount(0);
      await expect(taskWindow).toBeVisible();
      await chip.click();
      await expect(versionMenu).toBeVisible();
      await page.getByTestId('artifacts-view').click({ position: { x: 600, y: 300 } });
      await expect(versionMenu).toHaveCount(0);
      await expect(taskWindow).toBeVisible();
    });

    await test.step('Delete opens a confirm on its Delete button, the menu waits under it, and a cancel lands back on the menu', async () => {
      await name.click();
      await page.getByTestId('artifact-delete').click();
      await expect(confirm).toContainText('Delete Pricing page?');
      await expect(confirm).toContainText('Removes every version (');
      await expect(confirm).not.toContainText('original');
      // Opened for a destructive ask, it still holds the focus on Delete, which is the point of the option.
      await expect(page.getByTestId('artifact-delete-confirm-confirm')).toBeFocused();
      await expect(nameMenu).toBeVisible();
      await page.getByTestId('artifact-delete-confirm-cancel').click();
      await expect(confirm).toHaveCount(0);
      await expect(nameMenu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(nameMenu).toHaveCount(0);
    });

    await test.step('an artifact with an Original says the Original goes too', async () => {
      await page.getByTestId('artifacts-view-back').click();
      await cards.filter({ hasText: 'Source page' }).click();
      await name.click();
      await page.getByTestId('artifact-delete').click();
      await expect(confirm).toContainText('Removes the original and every version (');
      await page.getByTestId('artifact-delete-confirm-cancel').click();
      await expect(confirm).toHaveCount(0);
    });
  });
});
