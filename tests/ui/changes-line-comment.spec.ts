/**
 * UI test for commenting on picked Changes panel diff lines (#288).
 *
 * A click on a line number picks that line, a shift-click or a drag picks a
 * range, and a removed line in the inline view (drawn in a view zone, with no
 * number of its own) is picked through its gutter. The picked lines get a tint
 * and a field floats under them. Enter sends the comment through
 * `tasks.sendChangesComment` (recorded in window.__mockChangesCommentCalls),
 * Shift+Enter adds a line, Escape closes the field without closing the task
 * window, and a click away closes an empty field. A held send shows a toast.
 * The field is a plain textarea, so dictation's typing and its auto-submit
 * Enter reach it with nothing built for them: the dictation case types into
 * the focused field and presses Enter the way the dictation pipeline does.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, waitForDiffToSettle } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-line-comment';
const TASK_ID = 'task-line-comment';
const SESSION_ID = 'sess-line-comment';

// Line 2 rewritten, old line 4 removed, new line 5 ("six") added.
const ORIGINAL = 'one\ntwo\nthree\nfour\nfive\n';
const MODIFIED = 'one\nTWO\nthree\nfive\nsix\n';

const preConfig = `
  window.__mockConfigOverrides = Object.assign({}, window.__mockConfigOverrides, { diffViewMode: 'inline' });
  window.__mockGitDiff = {
    files: [
      { path: 'src/picked.ts', status: 'M', insertions: 2, deletions: 2, original: ${JSON.stringify(ORIGINAL)}, modified: ${JSON.stringify(MODIFIED)}, language: 'typescript' },
    ],
  };
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.projects.push({ id: '${PROJECT_ID}', name: 'Line Comment Test', path: '/mock/line-comment-test', github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts });
    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });
    state.sessions.push({ id: '${SESSION_ID}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}', pid: 9999, status: 'running', shell: 'bash', cwd: '/mock/line-comment-test', startedAt: ts, exitCode: null });
    state.tasks.push({
      id: '${TASK_ID}', title: 'Line Comment Task', description: '', swimlane_id: laneIds['Code Review'], position: 0,
      agent: 'claude', session_id: '${SESSION_ID}', worktree_path: '/mock/worktrees/line-comment', branch_name: 'feature/line-comment',
      pr_number: null, pr_url: null, base_branch: 'main', archived_at: null, created_at: ts, updated_at: ts,
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig);
  await gotoVite(page, VITE_URL);
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
});

test.afterAll(async () => {
  await browser?.close();
});

interface RecordedComment {
  taskId: string;
  projectId: string | null;
  input: { file: string; lines: string; view: string; commit: string | null; diff: string; comment: string };
}

function readCommentCalls(): Promise<RecordedComment[]> {
  return page.evaluate(() => (window as unknown as { __mockChangesCommentCalls?: RecordedComment[] }).__mockChangesCommentCalls ?? []);
}

async function openPickedFile(): Promise<void> {
  const dialog = page.locator('[data-testid="task-detail-dialog"]');
  if (!(await dialog.isVisible())) {
    await page.locator('[data-swimlane-name="Code Review"]').locator('text=Line Comment Task').first().click();
    await dialog.waitFor({ state: 'visible', timeout: 8000 });
  }
  const fileTree = page.locator('[data-testid="changes-file-tree"]');
  if (!(await fileTree.isVisible())) await page.locator('[data-testid="changes-toggle"]').click();
  await fileTree.locator('text=picked.ts').click();
  await waitForDiffToSettle(page);
}

/** The new side's line number cell for `lineNumber`. */
function lineNumberCell(lineNumber: number) {
  return page.locator('.editor.modified .margin-view-overlays .line-numbers').getByText(String(lineNumber), { exact: true });
}

test.describe('Changes panel: comments on picked lines', () => {
  test('a line number click opens the field, a drag or shift-click widens it, and Enter sends the picked diff', async () => {
    await openPickedFile();
    await page.evaluate(() => { (window as unknown as { __mockChangesCommentCalls?: unknown[] }).__mockChangesCommentCalls = []; });

    await lineNumberCell(1).click();
    const field = page.locator('[data-testid="line-comment-field"]');
    await expect(field).toBeVisible();
    await expect(page.locator('[data-testid="line-comment-input"]')).toBeFocused();
    await expect(page.locator('.line-pick-line')).not.toHaveCount(0);

    // A shift-click on a line the field does not cover widens the pick from its anchor.
    await lineNumberCell(5).click({ modifiers: ['Shift'] });
    await expect(field).toBeVisible();

    // A drag from line 2 to line 3 picks just those two. The field waits while the
    // pointer is down, so it covers nothing the drag reaches for.
    const fromBox = await lineNumberCell(2).boundingBox();
    if (!fromBox) throw new Error('line 2 has no number cell');
    await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
    await page.mouse.down();
    await expect(field).toHaveCount(0);
    const toBox = await lineNumberCell(3).boundingBox();
    if (!toBox) throw new Error('line 3 has no number cell');
    await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator('[data-testid="line-comment-input"]')).toBeFocused();
    await page.locator('[data-testid="line-comment-input"]').fill('Keep the old casing');
    await page.locator('[data-testid="line-comment-input"]').press('Enter');

    await expect.poll(async () => (await readCommentCalls()).length).toBe(1);
    const [call] = await readCommentCalls();
    expect(call.taskId).toBe(TASK_ID);
    expect(call.input).toMatchObject({ file: 'src/picked.ts', lines: '2-3', view: 'working', comment: 'Keep the old casing' });
    expect(call.input.diff).toBe('-two\n+TWO\n three');
    await expect(field).toHaveCount(0);
  });

  test('a removed line in the inline view is picked through its gutter', async () => {
    await openPickedFile();
    await page.evaluate(() => { (window as unknown as { __mockChangesCommentCalls?: unknown[] }).__mockChangesCommentCalls = []; });

    // Old line 4 ("four") sits in a view zone after new line 3.
    const zones = page.locator('.editor.modified .inline-deleted-margin-view-zone');
    await expect(zones).not.toHaveCount(0);
    const fourZone = zones.nth(1);
    const box = await fourZone.boundingBox();
    if (!box) throw new Error('the removed-lines zone has no box');
    await page.mouse.click(box.x + 4, box.y + box.height / 2);

    await expect(page.locator('[data-testid="line-comment-field"]')).toBeVisible();
    await expect(page.locator('.line-pick-deleted')).toHaveCount(1);
    await page.locator('[data-testid="line-comment-input"]').fill('Why remove this?');
    await page.locator('[data-testid="line-comment-input"]').press('Enter');

    await expect.poll(async () => (await readCommentCalls()).length).toBe(1);
    const [call] = await readCommentCalls();
    expect(call.input).toMatchObject({ lines: 'old 4', diff: '-four' });
  });

  test('Shift+Enter adds a line, the field stacks once it wraps, and Escape closes it while the window stays', async () => {
    await openPickedFile();
    await lineNumberCell(5).click();
    const input = page.locator('[data-testid="line-comment-input"]');
    await expect(input).toBeFocused();
    await expect(page.locator('[data-testid="line-comment-field"]')).toHaveAttribute('data-stacked', 'false');
    await input.press('Shift+Enter');
    await input.pressSequentially('second line');
    await expect(input).toHaveValue('\nsecond line');
    await expect(page.locator('[data-testid="line-comment-field"]')).toHaveAttribute('data-stacked', 'true');

    await input.press('Escape');
    await expect(page.locator('[data-testid="line-comment-field"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="task-detail-dialog"]')).toBeVisible();
  });

  test('a click away closes an empty field', async () => {
    await openPickedFile();
    await lineNumberCell(1).click();
    await expect(page.locator('[data-testid="line-comment-field"]')).toBeVisible();
    await page.locator('[data-testid="changes-file-row"]').filter({ hasText: 'picked.ts' }).click();
    await expect(page.locator('[data-testid="line-comment-field"]')).toHaveCount(0);
  });

  test('an agent rewriting the open file keeps the pick and the unsent text', async () => {
    await openPickedFile();
    await lineNumberCell(1).click();
    const input = page.locator('[data-testid="line-comment-input"]');
    await input.fill('half a thought');
    await page.evaluate((nextModified) => {
      const pageWindow = window as unknown as { __mockGitDiff: { files: Array<{ modified: string }> }; __mockFireDiffChanged: () => void };
      pageWindow.__mockGitDiff.files[0].modified = nextModified;
      pageWindow.__mockFireDiffChanged();
    }, `${MODIFIED}seven\n`);
    await expect(page.locator('.editor.modified .line-numbers').getByText('7', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('half a thought');
    await expect(page.locator('.line-pick-line')).not.toHaveCount(0);
    await input.press('Escape');
    await page.evaluate((originalModified) => {
      const pageWindow = window as unknown as { __mockGitDiff: { files: Array<{ modified: string }> }; __mockFireDiffChanged: () => void };
      pageWindow.__mockGitDiff.files[0].modified = originalModified;
      pageWindow.__mockFireDiffChanged();
    }, MODIFIED);
    await expect(page.locator('.editor.modified .line-numbers').getByText('7', { exact: true })).toHaveCount(0);
  });

  test('a held comment says so', async () => {
    await openPickedFile();
    await page.evaluate(() => {
      const pageWindow = window as unknown as { __mockChangesCommentCalls?: unknown[]; __mockChangesCommentResult?: unknown };
      pageWindow.__mockChangesCommentCalls = [];
      pageWindow.__mockChangesCommentResult = { outcome: 'held' };
    });
    try {
      await lineNumberCell(5).click();
      const input = page.locator('[data-testid="line-comment-input"]');
      await input.fill('add a test for six');
      await input.press('Enter');
      await expect.poll(async () => (await readCommentCalls()).length).toBe(1);
      const [call] = await readCommentCalls();
      expect(call.input).toMatchObject({ lines: '5', diff: '+six' });
      await expect(page.getByText('Held for the next agent')).toBeVisible();
    } finally {
      await page.evaluate(() => { delete (window as unknown as { __mockChangesCommentResult?: unknown }).__mockChangesCommentResult; });
    }
  });
});

// Dictation through the real push-to-talk hook, on its own browser with a fake
// microphone (as dictation-note-input.spec.ts does): the focused field is the
// target the hook resolves, the transcript lands in it, and auto-submit's Enter
// sends the comment. The mock's dictation.stop() returns a fixed transcript.
test.describe('Changes panel: dictating a comment', () => {
  test('push-to-talk fills the focused field and auto-submit sends it', async () => {
    test.slow();
    const dictationBrowser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    });
    try {
      const context = await dictationBrowser.newContext({ viewport: { width: 1600, height: 1000 }, permissions: ['microphone'] });
      const dictationPage = await context.newPage();
      await dictationPage.addInitScript((config: Record<string, unknown>) => {
        (window as unknown as { __mockConfigOverrides: Record<string, unknown> }).__mockConfigOverrides = config;
      }, {
        dictation: { enabled: true, autoSubmit: true, releaseBufferMs: 0 },
        hotkeyOverrides: { 'dictation.pushToTalk': 'Alt+Shift+Q' },
      });
      await dictationPage.addInitScript({ path: MOCK_SCRIPT });
      await dictationPage.addInitScript(preConfig);
      await gotoVite(dictationPage, VITE_URL);
      await dictationPage.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 15000 });
      await dictationPage.locator('[data-swimlane-name="Code Review"]').locator('text=Line Comment Task').first().click();
      const fileTree = dictationPage.locator('[data-testid="changes-file-tree"]');
      if (!(await fileTree.isVisible())) await dictationPage.locator('[data-testid="changes-toggle"]').click();
      await fileTree.locator('text=picked.ts').click();
      await waitForDiffToSettle(dictationPage);

      await dictationPage.locator('.editor.modified .margin-view-overlays .line-numbers').getByText('2', { exact: true }).click();
      await expect(dictationPage.locator('[data-testid="line-comment-input"]')).toBeFocused();

      await dictationPage.keyboard.down('Alt');
      await dictationPage.keyboard.down('Shift');
      await dictationPage.keyboard.down('Q');
      const dictationState = () => dictationPage.evaluate(() => {
        const stores = (window as unknown as { __zustandStores?: { dictation: { getState: () => { status: string; targetKind: string | null } } } }).__zustandStores;
        const state = stores?.dictation?.getState();
        return state ? `${state.status}:${state.targetKind}` : null;
      });
      await expect.poll(dictationState, { timeout: 10000 }).toBe('recording:input');
      await dictationPage.keyboard.up('Q');
      await dictationPage.keyboard.up('Shift');
      await dictationPage.keyboard.up('Alt');

      const calls = () => dictationPage.evaluate(() => (window as unknown as { __mockChangesCommentCalls?: RecordedComment[] }).__mockChangesCommentCalls ?? []);
      await expect.poll(async () => (await calls()).length, { timeout: 10000 }).toBe(1);
      const [call] = await calls();
      expect(call.input.comment).toBe('This is a test of dictation.');
      expect(call.input.lines).toBe('2');
    } finally {
      await dictationBrowser.close();
    }
  });
});
