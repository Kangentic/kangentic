/**
 * UI tests for the per-file diff pop-out affordance ('changes-file' PopOutKind).
 *
 * Double-clicking a file row in the Changes file tree (and the context menu's
 * "Open in new window" item) opens that ONE file's diff in its own OS window.
 * The pop-out window itself never opens in this tier - assertions ride the
 * mock's popOut call log (window.__mockPopOut.getCalls()): the right kind and
 * params (taskId / projectId / filePath / scope / commitOid), single-click
 * staying selection-only, the cap-refusal toast, and the command-terminal
 * embed (no task identity) not offering the affordance at all.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-file-popout';
const TASK_ID = 'task-file-popout';
const SESSION_ID = 'sess-file-popout';
const COMMIT_OID = 'c0ffee0000000000000000000000000000000001';

interface PopOutCall {
  type: string;
  kind: string;
  params: {
    taskId?: string;
    projectId?: string;
    filePath?: string;
    scope?: string | null;
    commitOid?: string | null;
    projectPath?: string;
    worktreePath?: string;
    baseBranch?: string;
    status?: string;
    oldPath?: string;
    binary?: boolean;
    taskDisplayId?: number;
    taskTitle?: string;
  };
  /** The content the opener handed over for the window to draw first. */
  seed?: unknown;
}

const preConfig = `
  window.__mockGitDiff = {
    files: [
      { path: 'docs/database.md', status: 'M', insertions: 3, deletions: 1, original: 'old doc', modified: 'new doc', language: 'markdown' },
      { path: 'src/index.ts', status: 'M', insertions: 4, deletions: 2, original: 'old', modified: 'new', language: 'typescript' },
    ],
    totalInsertions: 7,
    totalDeletions: 3,
  };

  window.__mockGitDiffByCommit = {
    '${COMMIT_OID}': {
      files: [
        { path: 'docs/commit-file.md', status: 'M', insertions: 2, deletions: 2, original: 'was', modified: 'is', language: 'markdown' },
      ],
    },
  };

  window.__mockCommitGraph = {
    commits: [
      { hash: '${COMMIT_OID}', shortHash: 'c0ffee0', parents: [], authorName: 'Dev', authorTimestamp: '2026-01-01T00:00:00.000Z', subject: 'feat: commit-scoped fixture' },
    ],
    tipHash: '${COMMIT_OID}',
    baseHash: null,
    mergeBaseHash: null,
    currentBranch: 'feature/file-popout',
    truncated: false,
  };

  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'File Popout Test',
      path: '/mock/file-popout-test',
      github_url: null,
      default_agent: 'claude',
      last_opened: ts,
      created_at: ts,
    });

    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-fp-' + s.name.toLowerCase().replace(/\\s+/g, '-');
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
      cwd: '/mock/file-popout-test',
      startedAt: ts,
      exitCode: null,
    });

    state.tasks.push({
      id: '${TASK_ID}',
      display_id: 77,
      title: 'File Popout Task',
      description: 'Task used for the per-file diff pop-out tests',
      swimlane_id: laneIds['Code Review'],
      position: 0,
      agent: 'claude',
      session_id: '${SESSION_ID}',
      worktree_path: '/mock/worktrees/file-popout',
      branch_name: 'feature/file-popout',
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

async function getPopOutCalls(): Promise<PopOutCall[]> {
  return page.evaluate(() => {
    const mockPopOut = (window as unknown as { __mockPopOut: { getCalls: () => PopOutCall[] } }).__mockPopOut;
    return mockPopOut.getCalls();
  }) as Promise<PopOutCall[]>;
}

async function resetPopOutMock(): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __mockPopOut: { reset: () => void } }).__mockPopOut.reset();
  });
}

/** Open the task detail and its Changes panel, tolerant of a prior test (or a
 *  retry) having left either open already. */
async function ensureChangesPanelOpen(): Promise<void> {
  const dialog = page.locator('[data-testid="task-detail-dialog"]');
  if (!(await dialog.isVisible())) {
    await page
      .locator('[data-swimlane-name="Code Review"]')
      .locator('text=File Popout Task')
      .first()
      .click();
    await dialog.waitFor({ state: 'visible', timeout: 8000 });
  }
  const fileTree = page.locator('[data-testid="changes-file-tree"]');
  if (!(await fileTree.isVisible())) {
    await page.locator('[data-testid="changes-toggle"]').click();
  }
  await fileTree.waitFor({ state: 'visible', timeout: 8000 });
  // Re-establish the working scope: a failed or retried earlier test can
  // leave the file list pinned to the fixture commit, and every test here that
  // needs the working rows would then fail for that unrelated reason. The
  // selection bar's x is the always-visible way back.
  const workingRow = page.locator('[data-testid="changes-file-row"][data-path="docs/database.md"]');
  if (!(await workingRow.isVisible())) {
    await page.locator('[data-testid="commit-selection-close"]').click();
    await workingRow.waitFor({ state: 'visible', timeout: 8000 });
  }
}

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
});

test.afterAll(async () => {
  await browser?.close();
});

interface PrewarmCall {
  kind: string;
  wanted: boolean;
}

/** How many asks for a warm 'changes-file' window are outstanding: asks made less asks withdrawn. */
async function outstandingPrewarmAsks(): Promise<number> {
  const calls = await page.evaluate(() => (
    window as unknown as { __mockPopOut: { getPrewarmCalls: () => PrewarmCall[] } }
  ).__mockPopOut.getPrewarmCalls());
  return calls
    .filter((call) => call.kind === 'changes-file')
    .reduce((outstanding, call) => outstanding + (call.wanted ? 1 : -1), 0);
}

test.describe('Changes panel: per-file diff pop-out', () => {
  // Main keeps one hidden file window booted only while a page asks for it
  // (GitHub #1087). The ask has to follow the panel the double-click lives in:
  // never made, a file window opens cold as before; never withdrawn, a hidden
  // renderer stays alive for a panel nobody has open.
  test('asks main to keep a file window warm while the Changes panel shows, and stops when it closes', async () => {
    await ensureChangesPanelOpen();
    const fileTree = page.locator('[data-testid="changes-file-tree"]');
    await page.locator('[data-testid="changes-toggle"]').click();
    await expect(fileTree).toBeHidden({ timeout: 8000 });
    await resetPopOutMock();

    await page.locator('[data-testid="changes-toggle"]').click();
    await fileTree.waitFor({ state: 'visible', timeout: 8000 });
    await expect.poll(outstandingPrewarmAsks, { timeout: 5000 }).toBe(1);

    await page.locator('[data-testid="changes-toggle"]').click();
    await expect(fileTree).toBeHidden({ timeout: 8000 });
    await expect.poll(outstandingPrewarmAsks, { timeout: 5000 }).toBe(0);
  });

  test('double-click opens a changes-file pop-out with scope params; single-click only selects', async () => {
    await ensureChangesPanelOpen();
    await resetPopOutMock();

    const row = page.locator('[data-testid="changes-file-row"][data-path="docs/database.md"]');
    const rowButton = row.getByRole('button', { name: /database\.md/ });
    await rowButton.waitFor({ state: 'visible', timeout: 8000 });

    // Single click selects the row into the inline pane - and nothing else.
    await rowButton.click();
    await expect(row).toHaveAttribute('data-selected', 'true', { timeout: 5000 });
    // The panel holds the file's content once its own diff has drawn.
    await expect(page.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]').first()).toBeVisible({ timeout: 15000 });

    await rowButton.dblclick();

    await expect
      .poll(async () => (await getPopOutCalls()).filter((call) => call.type === 'open').length, { timeout: 5000 })
      .toBe(1);
    const calls = await getPopOutCalls();
    const openCall = calls.find((call) => call.type === 'open');
    expect(openCall?.kind).toBe('changes-file');
    expect(openCall?.params.taskId).toBe(TASK_ID);
    expect(openCall?.params.projectId).toBe(PROJECT_ID);
    expect(openCall?.params.filePath).toBe('docs/database.md');
    expect(openCall?.params.scope).toBe('working');
    expect(openCall?.params.commitOid ?? null).toBeNull();
    // The boot seed: paths, the file's list-entry fields, and the task label,
    // so the window fetches and titles itself without store hydration.
    expect(openCall?.params.projectPath).toBe('/mock/file-popout-test');
    expect(openCall?.params.worktreePath).toBe('/mock/worktrees/file-popout');
    expect(openCall?.params.baseBranch).toBe('main');
    expect(openCall?.params.status).toBe('M');
    expect(openCall?.params.binary).toBe(false);
    expect(openCall?.params.taskDisplayId).toBe(77);
    expect(openCall?.params.taskTitle).toBe('File Popout Task');
    // The text the panel is already showing goes with the open, so a window
    // main had ready draws it without waiting for its own read (GitHub #1087).
    expect(openCall?.seed).toEqual({ filePath: 'docs/database.md', original: 'old doc', modified: 'new doc', language: 'markdown' });
  });

  // The seed is the text the panel already holds, and only a current copy of
  // it. The first double-click test above covers a loaded file's seed.
  test('opens without a seed for a file the panel has not read, and for one whose cached read is stale', async () => {
    await ensureChangesPanelOpen();
    const dbRowButton = page
      .locator('[data-testid="changes-file-row"][data-path="docs/database.md"]')
      .getByRole('button', { name: /database\.md/ });
    const indexRowButton = page
      .locator('[data-testid="changes-file-row"][data-path="src/index.ts"]')
      .getByRole('button', { name: /index\.ts/ });
    const openCalls = async () => (await getPopOutCalls()).filter((call) => call.type === 'open');

    // Hold EVERY read (a selection can read a file more than once, and the
    // mock own hold is one-shot) until released.
    const holdReads = () => page.evaluate(() => {
      const gitApi = window.electronAPI.git as unknown as { fileContent: (request: unknown) => Promise<unknown> };
      const readFileContent = gitApi.fileContent;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      (window as unknown as { __releaseHeldReads: () => void }).__releaseHeldReads = () => {
        release();
        gitApi.fileContent = readFileContent;
      };
      gitApi.fileContent = (request) => gate.then(() => readFileContent(request));
    });
    const releaseReads = () => page.evaluate(() => {
      (window as unknown as { __releaseHeldReads: () => void }).__releaseHeldReads();
    });

    // Uncached: the first click's read is held, so the panel has no entry for
    // src/index.ts when the second click of the double-click opens the window.
    await dbRowButton.click();
    await expect(page.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]').first()).toBeVisible({ timeout: 15000 });
    await resetPopOutMock();
    await holdReads();
    await indexRowButton.dblclick();
    await expect.poll(async () => (await openCalls()).length, { timeout: 5000 }).toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __releaseHeldReads: () => void }).__releaseHeldReads();
    });
    const uncachedCall = (await openCalls())[0];
    expect(uncachedCall.params.filePath).toBe('src/index.ts');
    expect(uncachedCall.seed).toBeUndefined();

    // Stale: database.md is read and cached, then a diff-changed push advances
    // the generation while the corrective refetch is held, so the entry stays
    // behind the current generation.
    await dbRowButton.click();
    await expect(page.locator('[data-testid="changes-file-row"][data-path="docs/database.md"]')).toHaveAttribute('data-selected', 'true', { timeout: 5000 });
    await expect(page.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]').first()).toBeVisible({ timeout: 15000 });
    await resetPopOutMock();
    await holdReads();
    await page.evaluate(() => {
      (window as unknown as { __mockFireDiffChanged: (worktreePath: string) => void }).__mockFireDiffChanged('/mock/worktrees/file-popout');
    });
    await dbRowButton.dblclick();
    await expect.poll(async () => (await openCalls()).length, { timeout: 5000 }).toBe(1);
    const staleCall = (await openCalls())[0];
    expect(staleCall.params.filePath).toBe('docs/database.md');
    expect(staleCall.seed).toBeUndefined();
    await releaseReads();
  });

  test('double-click in a commit-scoped file list carries the commitOid instead of a scope', async () => {
    await ensureChangesPanelOpen();
    await resetPopOutMock();

    // History arrives open: select the fixture commit, and the file list
    // swaps to the commit's diff.
    const historyToggle = page.locator('[data-testid="changes-history-toggle"]');
    if ((await historyToggle.getAttribute('aria-expanded')) !== 'true') {
      await historyToggle.click();
    }
    await page.locator('[data-testid="commit-graph-row"]', { hasText: 'commit-scoped fixture' }).locator('[data-testid="commit-graph-row-select"]').click();
    const commitRow = page.locator('[data-testid="changes-file-row"][data-path="docs/commit-file.md"]');
    const commitRowButton = commitRow.getByRole('button', { name: /commit-file\.md/ });
    await commitRowButton.waitFor({ state: 'visible', timeout: 8000 });

    await commitRowButton.dblclick();

    await expect
      .poll(async () => (await getPopOutCalls()).filter((call) => call.type === 'open').length, { timeout: 5000 })
      .toBe(1);
    const openCall = (await getPopOutCalls()).find((call) => call.type === 'open');
    expect(openCall?.kind).toBe('changes-file');
    expect(openCall?.params.filePath).toBe('docs/commit-file.md');
    expect(openCall?.params.commitOid).toBe(COMMIT_OID);
    expect(openCall?.params.scope ?? null).toBeNull();

    // Restore the working diff for the tests that follow.
    await page.locator('[data-testid="commit-selection-close"]').click();
    await page
      .locator('[data-testid="changes-file-row"][data-path="docs/database.md"]')
      .waitFor({ state: 'visible', timeout: 8000 });
  });

  test('the context menu offers "Open in new window" and it opens the pop-out', async () => {
    await ensureChangesPanelOpen();
    await resetPopOutMock();

    const rowButton = page
      .locator('[data-testid="changes-file-row"][data-path="src/index.ts"]')
      .getByRole('button', { name: /index\.ts/ });
    await rowButton.waitFor({ state: 'visible', timeout: 8000 });
    await rowButton.click({ button: 'right' });

    const menu = page.locator('[data-testid="changes-file-context-menu"]');
    await expect(menu).toBeVisible({ timeout: 8000 });
    const item = menu.locator('[data-testid="context-open-new-window"]');
    await expect(item).toBeVisible({ timeout: 3000 });
    await item.click();
    await expect(menu).toBeHidden({ timeout: 5000 });

    await expect
      .poll(async () => (await getPopOutCalls()).filter((call) => call.type === 'open').length, { timeout: 5000 })
      .toBe(1);
    const openCall = (await getPopOutCalls()).find((call) => call.type === 'open');
    expect(openCall?.kind).toBe('changes-file');
    expect(openCall?.params.filePath).toBe('src/index.ts');
  });

  test('a cap-refused open (popOut.open resolves false) surfaces the limit toast', async () => {
    await ensureChangesPanelOpen();
    await resetPopOutMock();
    await page.evaluate(() => {
      (window as unknown as { __mockPopOut: { setOpenResult: (value: boolean) => void } }).__mockPopOut.setOpenResult(false);
    });

    const rowButton = page
      .locator('[data-testid="changes-file-row"][data-path="docs/database.md"]')
      .getByRole('button', { name: /database\.md/ });
    await rowButton.dblclick();

    const limitToast = page.locator('[data-testid="toast"]', { hasText: 'Window limit reached' });
    await expect(limitToast).toBeVisible({ timeout: 8000 });
    await expect(limitToast.getByTestId('toast-body')).toHaveText('8 file diff windows are open. Close one to open another.');

    await page.evaluate(() => {
      (window as unknown as { __mockPopOut: { setOpenResult: (value: boolean) => void } }).__mockPopOut.setOpenResult(true);
    });
  });

  test('the command-terminal Changes embed (no task identity) offers no per-file pop-out', async () => {
    // Close the task detail so the command terminal's file tree is the only one.
    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    if (await dialog.isVisible()) {
      await page.keyboard.press('Control+Shift+W');
      await expect(dialog).not.toBeVisible({ timeout: 8000 });
    }
    await resetPopOutMock();

    await page.keyboard.press('Control+Shift+P');
    const changesToggle = page.locator('[data-testid="command-bar-changes-toggle"]');
    await changesToggle.waitFor({ state: 'visible', timeout: 8000 });
    await changesToggle.click();

    const fileTree = page.locator('[data-testid="changes-file-tree"]');
    await fileTree.waitFor({ state: 'visible', timeout: 8000 });
    const rowButton = fileTree
      .locator('[data-testid="changes-file-row"][data-path="docs/database.md"]')
      .getByRole('button', { name: /database\.md/ });
    await rowButton.waitFor({ state: 'visible', timeout: 8000 });

    // The double-click must be a no-op here. The context-menu open that follows
    // doubles as the settle point proving the dblclick was processed.
    await rowButton.dblclick();
    await rowButton.click({ button: 'right' });
    const menu = page.locator('[data-testid="changes-file-context-menu"]');
    await expect(menu).toBeVisible({ timeout: 8000 });
    await expect(menu.locator('[data-testid="context-copy-path"]')).toBeVisible({ timeout: 3000 });
    await expect(menu.locator('[data-testid="context-open-new-window"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden({ timeout: 5000 });

    const calls = await getPopOutCalls();
    expect(calls.filter((call) => call.type === 'open' && call.kind === 'changes-file')).toEqual([]);
    // With no file window to open from here, there is none to keep warm either.
    const prewarmCalls = await page.evaluate(() => (
      window as unknown as { __mockPopOut: { getPrewarmCalls: () => PrewarmCall[] } }
    ).__mockPopOut.getPrewarmCalls());
    expect(prewarmCalls.filter((call) => call.wanted)).toEqual([]);
  });
});

/**
 * A warm file window: the page main builds hidden, before anyone has picked a
 * file. It boots knowing only its kind, waits, and becomes that file's window
 * when an open adopts it. Booted here in its own page the way the window engine
 * boots it, with the mock standing in for main's answer.
 */
test.describe('changes-file window adopted from a warm page', () => {
  test('shows an empty frame until it is adopted, then the diff of the file it was adopted for', async () => {
    const warmPage = await page.context().newPage();
    await warmPage.addInitScript({ path: MOCK_SCRIPT });
    await warmPage.addInitScript(preConfig);
    await warmPage.addInitScript(`window.electronAPI.popOut.warmKind = 'changes-file';`);
    await gotoVite(warmPage, VITE_URL);

    // Its own frame, with nothing in it: no board (it is not the main window) and no diff yet.
    await expect(warmPage.locator('[data-testid="popout-warm-shell"]')).toBeVisible({ timeout: 15000 });
    await expect(warmPage.locator('[data-testid="popout-close"]')).toBeVisible();
    await expect(warmPage.locator('[data-swimlane-name]')).toHaveCount(0);
    await expect(warmPage.locator('[data-testid="diff-editor-area"]')).toHaveCount(0);

    await warmPage.evaluate(({ taskId, projectId }) => {
      (window as unknown as { __mockPopOut: { adopt: (descriptor: unknown) => void } }).__mockPopOut.adopt({
        kind: 'changes-file',
        params: {
          taskId,
          projectId,
          filePath: 'src/index.ts',
          scope: 'working',
          projectPath: '/mock/file-popout-test',
          worktreePath: '/mock/worktrees/file-popout',
          baseBranch: 'main',
          status: 'M',
          binary: false,
          taskDisplayId: 77,
          taskTitle: 'File Popout Task',
        },
      });
    }, { taskId: TASK_ID, projectId: PROJECT_ID });

    await expect(warmPage.locator('[data-testid="popout-warm-shell"]')).toHaveCount(0, { timeout: 8000 });
    await expect(warmPage.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]')).toBeVisible({ timeout: 15000 });
    await expect(warmPage.locator('[data-testid="changes-file-popout-empty"]')).toHaveCount(0);

    await warmPage.close();
  });

  // The open that adopts a window can hand it the file's text. The window
  // draws that at once, and its own read still decides what it ends up
  // showing. The read is held here, so the first diff can only be the seed.
  test('draws the content its open carried before its own read answers, then what the read returns', async () => {
    const warmPage = await page.context().newPage();
    await warmPage.addInitScript({ path: MOCK_SCRIPT });
    await warmPage.addInitScript(preConfig);
    // Every read of the file's content waits for the test. The mock's own
    // one-shot hold is not enough: StrictMode runs the first fetch twice.
    await warmPage.addInitScript(`
      window.electronAPI.popOut.warmKind = 'changes-file';
      (function () {
        var readFileContent = window.electronAPI.git.fileContent;
        var release;
        var released = new Promise(function (resolve) { release = resolve; });
        window.__heldFileContentReads = 0;
        window.__releaseFileContentReads = release;
        window.electronAPI.git.fileContent = function (request) {
          window.__heldFileContentReads += 1;
          return released.then(function () { return readFileContent(request); });
        };
      })();
    `);
    await gotoVite(warmPage, VITE_URL);
    await expect(warmPage.locator('[data-testid="popout-warm-shell"]')).toBeVisible({ timeout: 15000 });

    // The state a real warm window is adopted in: its pane chunk has loaded.
    // From here on, any commit of the loading spinner is recorded.
    await warmPage.evaluate(async () => {
      const testWindow = window as unknown as {
        __kangenticTestModules: { changesFileDiffPaneLoader: { loadChangesFileDiffPane: () => Promise<unknown> } };
        __loadingSpinnerSeen: boolean;
      };
      await testWindow.__kangenticTestModules.changesFileDiffPaneLoader.loadChangesFileDiffPane();
      testWindow.__loadingSpinnerSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="changes-file-popout-loading"]')) testWindow.__loadingSpinnerSeen = true;
      }).observe(document, { subtree: true, childList: true });
    });

    await warmPage.evaluate(({ taskId, projectId }) => {
      (window as unknown as { __mockPopOut: { adopt: (descriptor: unknown, seed: unknown) => void } }).__mockPopOut.adopt({
        kind: 'changes-file',
        params: {
          taskId,
          projectId,
          filePath: 'src/index.ts',
          scope: 'working',
          projectPath: '/mock/file-popout-test',
          worktreePath: '/mock/worktrees/file-popout',
          baseBranch: 'main',
          status: 'M',
          binary: false,
          taskDisplayId: 77,
          taskTitle: 'File Popout Task',
        },
      }, { filePath: 'src/index.ts', original: 'seededOriginal', modified: 'seededModified', language: 'typescript' });
    }, { taskId: TASK_ID, projectId: PROJECT_ID });

    const diffArea = warmPage.locator('[data-testid="diff-editor-area"]');
    await expect(diffArea).toContainText('seededModified', { timeout: 15000 });
    // The pane was the window's first commit. A spinner first means the pane
    // waited behind a loading fallback, which React then holds on screen: in a
    // packaged build that cost every adopted open about 70 ms.
    expect(await warmPage.evaluate(() => (window as unknown as { __loadingSpinnerSeen: boolean }).__loadingSpinnerSeen)).toBe(false);
    // The window did ask for the file, and that read is still waiting: what is
    // drawn came from the seed, and the seed did not stand in for the read.
    await expect
      .poll(() => warmPage.evaluate(() => (window as unknown as { __heldFileContentReads: number }).__heldFileContentReads), { timeout: 8000 })
      .toBeGreaterThan(0);

    await warmPage.evaluate(() => {
      (window as unknown as { __releaseFileContentReads: () => void }).__releaseFileContentReads();
    });
    // The fixture's text for the file, which is not what the seed said.
    await expect(diffArea).not.toContainText('seededModified', { timeout: 15000 });
    await expect(warmPage.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]')).toBeVisible({ timeout: 15000 });

    await warmPage.close();
  });

  const ADOPTED_DESCRIPTOR = {
    kind: 'changes-file',
    params: {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      filePath: 'src/index.ts',
      scope: 'working',
      projectPath: '/mock/file-popout-test',
      worktreePath: '/mock/worktrees/file-popout',
      baseBranch: 'main',
      status: 'M',
      binary: false,
      taskDisplayId: 77,
      taskTitle: 'File Popout Task',
    },
  };

  async function adoptWithSeed(warmPage: Page, seed: unknown): Promise<void> {
    await warmPage.evaluate(({ descriptor, adoptedSeed }) => {
      (window as unknown as { __mockPopOut: { adopt: (descriptor: unknown, seed: unknown) => void } }).__mockPopOut.adopt(descriptor, adoptedSeed);
    }, { descriptor: ADOPTED_DESCRIPTOR, adoptedSeed: seed });
  }

  // A read that returns what the seed already drew is the common adopted open
  // (the panel's copy was current). The window must not swap its content: the
  // pane's laid-out stamp goes back to pending on a swap, so one flip is the tell.
  test('a seed equal to the first read stays on screen with no error, no spinner and no content swap', async () => {
    const warmPage = await page.context().newPage();
    await warmPage.addInitScript({ path: MOCK_SCRIPT });
    await warmPage.addInitScript(preConfig);
    await warmPage.addInitScript(`
      window.electronAPI.popOut.warmKind = 'changes-file';
      (function () {
        var readFileContent = window.electronAPI.git.fileContent;
        var release;
        var released = new Promise(function (resolve) { release = resolve; });
        window.__fileContentReadsDone = 0;
        window.__releaseFileContentReads = release;
        window.electronAPI.git.fileContent = function (request) {
          return released.then(function () { return readFileContent(request); }).then(function (result) {
            window.__fileContentReadsDone += 1;
            return result;
          });
        };
      })();
    `);
    await gotoVite(warmPage, VITE_URL);
    await expect(warmPage.locator('[data-testid="popout-warm-shell"]')).toBeVisible({ timeout: 15000 });
    await warmPage.evaluate(async () => {
      const testWindow = window as unknown as {
        __kangenticTestModules: { changesFileDiffPaneLoader: { loadChangesFileDiffPane: () => Promise<unknown> } };
      };
      await testWindow.__kangenticTestModules.changesFileDiffPaneLoader.loadChangesFileDiffPane();
    });

    // The fixture's own text for src/index.ts (preConfig), so the read agrees with the seed.
    await adoptWithSeed(warmPage, { filePath: 'src/index.ts', original: 'old', modified: 'new', language: 'typescript' });
    const diffArea = warmPage.locator('[data-testid="diff-editor-area"]');
    await expect(warmPage.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]')).toBeVisible({ timeout: 15000 });
    await expect(diffArea).toContainText('new');

    // From here, any commit of the spinner or of a pending stamp is recorded.
    await warmPage.evaluate(() => {
      const testWindow = window as unknown as { __swapOrSpinnerSeen: boolean };
      testWindow.__swapOrSpinnerSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="changes-file-popout-loading"]')
          || document.querySelector('[data-testid="diff-editor-area"][data-diff-state="pending"]')
          || document.querySelector('[data-testid="changes-file-popout-empty"]')) {
          testWindow.__swapOrSpinnerSeen = true;
        }
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });
    await warmPage.evaluate(() => {
      (window as unknown as { __releaseFileContentReads: () => void }).__releaseFileContentReads();
    });
    await expect
      .poll(() => warmPage.evaluate(() => (window as unknown as { __fileContentReadsDone: number }).__fileContentReadsDone), { timeout: 8000 })
      .toBeGreaterThan(0);
    // One round trip further, so the read's commit has landed.
    await expect(diffArea).toContainText('new');
    expect(await warmPage.evaluate(() => (window as unknown as { __swapOrSpinnerSeen: boolean }).__swapOrSpinnerSeen)).toBe(false);
    await expect(warmPage.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]')).toBeVisible();
    await expect(warmPage.getByText('read-failed')).toHaveCount(0);

    await warmPage.close();
  });

  // A seed no read has answered is not the file. When the first read fails,
  // the window shows the error line, not the opener's text as if it were read.
  test('a failed first read drops the seed for the error line, and a later good read replaces the error', async () => {
    const warmPage = await page.context().newPage();
    await warmPage.addInitScript({ path: MOCK_SCRIPT });
    await warmPage.addInitScript(preConfig);
    await warmPage.addInitScript(`
      window.electronAPI.popOut.warmKind = 'changes-file';
      (function () {
        var readFileContent = window.electronAPI.git.fileContent;
        window.__failFileContentReads = true;
        window.electronAPI.git.fileContent = function (request) {
          if (window.__failFileContentReads) return Promise.reject(new Error('read-failed: worktree unavailable'));
          return readFileContent(request);
        };
      })();
    `);
    await gotoVite(warmPage, VITE_URL);
    await expect(warmPage.locator('[data-testid="popout-warm-shell"]')).toBeVisible({ timeout: 15000 });

    await adoptWithSeed(warmPage, { filePath: 'src/index.ts', original: 'seededOriginal', modified: 'seededModified', language: 'typescript' });

    await expect(warmPage.getByText('worktree unavailable')).toBeVisible({ timeout: 15000 });
    await expect(warmPage.locator('[data-testid="diff-editor-area"]')).toHaveCount(0);
    await expect(warmPage.getByText('seededModified')).toHaveCount(0);

    // The file reads fine now; the live diff push the window subscribes to refetches it.
    await warmPage.evaluate(() => {
      const testWindow = window as unknown as {
        __failFileContentReads: boolean;
        __mockFireDiffChanged: (worktreePath: string) => void;
      };
      testWindow.__failFileContentReads = false;
      testWindow.__mockFireDiffChanged('/mock/worktrees/file-popout');
    });
    await expect(warmPage.locator('[data-testid="diff-editor-area"][data-diff-state="laid-out"]')).toBeVisible({ timeout: 15000 });
    await expect(warmPage.locator('[data-testid="diff-editor-area"]')).toContainText('new');
    await expect(warmPage.getByText('worktree unavailable')).toHaveCount(0);

    await warmPage.close();
  });
});
