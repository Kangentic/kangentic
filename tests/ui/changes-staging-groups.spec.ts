/**
 * Whole-file staging in the Changes panel's Working view: Staged Changes above
 * Changes, the Stage file button beside Commit, picking several rows, the
 * right-click menu, and Discard behind its confirm. The mock's stageFiles moves
 * files between the seeded `working` and `staged` lists the way git's index
 * would; what git itself does is unit-tested on real repositories
 * (stage-files.test.ts).
 */
import { test, expect, type Page, type Locator } from '@playwright/test';
import { chromium, type Browser } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, waitForDiffToSettle, VITE_URL, openCommandTerminal } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const PROJECT_ID = 'proj-staging';
const SESSION_ID = 'sess-staging';

const file = (filePath: string, status: string) => ({ path: filePath, status, insertions: 2, deletions: 1, original: 'one\ntwo\n', modified: 'one\nthree\n', language: 'typescript' });

interface Seed {
  detailViewState?: Record<string, unknown>;
  stagedFiles?: Array<ReturnType<typeof file> & { oldPath?: string }>;
}

function preConfig(seed: Seed): string {
  return `
    window.__mockGitDiffByScope = {
      working: { files: ${JSON.stringify([file('src/routes.ts', 'M'), file('src/util.ts', 'M')])} },
      staged: { files: ${JSON.stringify(seed.stagedFiles ?? [file('src/auth.ts', 'A')])} },
      branch: { files: ${JSON.stringify([file('src/auth.ts', 'A'), file('src/routes.ts', 'M'), file('src/util.ts', 'M')])} },
    };
    window.__mockGitWorkState = { uncommittedFileCount: 3, stagedFileCount: 1 };
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({ id: '${PROJECT_ID}', name: 'Staging', path: '/mock/staging', github_url: null, default_agent: 'claude', default_model: null, default_effort: null, group_id: null, position: 0, last_opened: ts, created_at: ts });
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + swimlane.name.toLowerCase().replace(/\\s+/g, '-'), position: index, created_at: ts }));
      });
      var lane = state.swimlanes.find(function (candidateLane) { return candidateLane.name === 'Executing'; }) || state.swimlanes[2];
      state.tasks.push({
        id: 'task-staging', title: 'Stage some files', description: 'Body', swimlane_id: lane.id, position: 0, agent: 'claude', session_id: '${SESSION_ID}',
        worktree_path: '/mock/staging/.kangentic/worktrees/9', branch_name: 'task-branch', base_branch: null, use_worktree: 1, pushed_branch: null,
        pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, labels: [], priority: 0, attachment_count: 0, archived_at: null, created_at: ts, updated_at: ts, display_id: 9,
        detail_view_state: ${JSON.stringify(JSON.stringify({ changesOpen: true, ...seed.detailViewState }))},
      });
      state.sessions.push({ id: '${SESSION_ID}', taskId: 'task-staging', projectId: '${PROJECT_ID}', pid: 1, status: 'running', shell: 'bash', cwd: '/mock/staging/.kangentic/worktrees/9', startedAt: ts, exitCode: null, resuming: false });
      state.activityCache['${SESSION_ID}'] = 'thinking';
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

let browser: Browser;
test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  browser = await chromium.launch({ headless: true });
});
test.afterAll(async () => { await browser.close(); });

async function openChanges(seed: Seed = {}): Promise<{ page: Page; dialog: Locator }> {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig(seed));
  await gotoVite(page, VITE_URL);
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('text=Stage some files').first().click();
  const dialog = page.getByTestId('task-detail-dialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.getByTestId('changes-file-tree').waitFor({ state: 'visible' });
  return { page, dialog };
}

const row = (scope: Locator, filePath: string, group: 'staged' | 'changes'): Locator =>
  scope.locator(`[data-testid="changes-file-row"][data-path="${filePath}"][data-group="${group}"]`);
const rowButton = (scope: Locator, filePath: string, group: 'staged' | 'changes'): Locator =>
  row(scope, filePath, group).locator('> button').first();

interface StageCall { input: { paths: string[] | 'all'; staged: boolean }; projectId: string | null }
const stageCalls = (page: Page) => page.evaluate(() => (window as unknown as { __mockGitStageCalls?: StageCall[] }).__mockGitStageCalls ?? []);

test.describe('Changes panel: staging in the Working view', () => {
  test('Staged Changes sits above Changes, and the button stages or unstages the open file', async () => {
    const { page, dialog } = await openChanges();
    const sections = dialog.getByTestId('changes-section-row');
    await expect(sections).toHaveCount(2);
    await expect(sections.nth(0)).toHaveAttribute('data-group', 'staged');
    await expect(sections.nth(0).getByTestId('changes-section-count')).toHaveText('1');
    await expect(sections.nth(1)).toHaveAttribute('data-group', 'changes');
    await expect(sections.nth(1).getByTestId('changes-section-count')).toHaveText('2');
    await expect(dialog.getByTestId('changes-next-step-text')).toHaveText('1 of 3 files staged');

    // The first file on screen opens: the staged one, so the button unstages it.
    await expect(row(dialog, 'src/auth.ts', 'staged')).toHaveAttribute('data-selected', 'true');
    const stageButton = dialog.getByTestId('changes-stage-button');
    await expect(stageButton).toHaveText('Unstage file');

    // Works while the agent is mid-turn (the session is thinking), and the open
    // file follows itself into Changes.
    await stageButton.click();
    await expect.poll(() => stageCalls(page)).toEqual([{ target: { kind: 'task', taskId: 'task-staging' }, input: { paths: ['src/auth.ts'], staged: false }, projectId: PROJECT_ID }]);
    await expect(row(dialog, 'src/auth.ts', 'changes')).toHaveAttribute('data-selected', 'true');
    await expect(sections).toHaveCount(1);
    await expect(stageButton).toHaveText('Stage file');

    // Opening another file points the button at it.
    await rowButton(dialog, 'src/routes.ts', 'changes').click();
    await stageButton.click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)?.input).toEqual({ paths: ['src/routes.ts'], staged: true });
    await expect(row(dialog, 'src/routes.ts', 'staged')).toHaveAttribute('data-selected', 'true');
    await page.context().close();
  });

  test('Ctrl-click and Shift-click pick rows in one group, and the button stages them together', async () => {
    const { page, dialog } = await openChanges();
    await rowButton(dialog, 'src/routes.ts', 'changes').click();
    await rowButton(dialog, 'src/util.ts', 'changes').click({ modifiers: ['ControlOrMeta'] });
    await expect(row(dialog, 'src/routes.ts', 'changes')).toHaveAttribute('data-picked', 'true');
    await expect(row(dialog, 'src/util.ts', 'changes')).toHaveAttribute('data-picked', 'true');
    // A modified click in the other group starts a pick there instead.
    await expect(row(dialog, 'src/auth.ts', 'staged')).toHaveAttribute('data-picked', 'false');

    const stageButton = dialog.getByTestId('changes-stage-button');
    await expect(stageButton).toHaveText('Stage 2 files');
    await stageButton.click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)?.input).toEqual({ paths: ['src/routes.ts', 'src/util.ts'], staged: true });
    await expect(dialog.getByTestId('changes-section-row')).toHaveCount(1);
    await expect(dialog.getByTestId('changes-next-step-text')).toHaveText('3 of 3 files staged');

    // Shift-click picks the run between the anchor and the clicked row.
    await rowButton(dialog, 'src/auth.ts', 'staged').click();
    await rowButton(dialog, 'src/util.ts', 'staged').click({ modifiers: ['Shift'] });
    await expect(stageButton).toHaveText('Unstage 3 files');

    // Unstage all on the header moves every file back.
    await dialog.getByTestId('changes-unstage-all').click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)?.input).toEqual({ paths: 'all', staged: false });
    await expect(dialog.getByTestId('changes-section-row')).toHaveCount(1);
    await expect(dialog.getByTestId('changes-section-row')).toHaveAttribute('data-group', 'changes');
    await page.context().close();
  });

  // A staged rename is one row but two index entries. Unstaging only the new
  // path left the old path's deletion staged (found in /preview).
  test('unstaging a renamed file names its old path too', async () => {
    const rename = { ...file('src/new-name.ts', 'R'), oldPath: 'src/old-name.ts' };
    const { page, dialog } = await openChanges({ stagedFiles: [file('src/auth.ts', 'A'), rename] });
    await rowButton(dialog, 'src/new-name.ts', 'staged').click();
    const stageButton = dialog.getByTestId('changes-stage-button');
    await expect(stageButton).toHaveText('Unstage file');
    await stageButton.click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)?.input).toEqual({ paths: ['src/new-name.ts', 'src/old-name.ts'], staged: false });

    // The right-click Unstage goes the same way.
    await rowButton(dialog, 'src/new-name.ts', 'changes').click();
    await stageButton.click();
    await rowButton(dialog, 'src/new-name.ts', 'staged').click({ button: 'right' });
    await page.getByTestId('context-unstage').click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)?.input).toEqual({ paths: ['src/new-name.ts', 'src/old-name.ts'], staged: false });
    await page.context().close();
  });

  test('the right-click menu groups its items, names the file manager, and asks before a discard', async () => {
    const { page, dialog } = await openChanges();
    await rowButton(dialog, 'src/routes.ts', 'changes').click({ button: 'right' });
    const menu = page.getByTestId('changes-file-context-menu');
    await expect(menu).toBeVisible();
    const order = await menu.locator('button').evaluateAll((buttons) => buttons.map((button) => (button as HTMLElement).dataset.testid));
    const known = ['context-open-file', 'context-open-new-window', 'context-stage', 'context-file-history', 'context-copy-path', 'context-reveal-file', 'context-discard'];
    expect(order.filter((id) => id && known.includes(id))).toEqual(known.filter((id) => order.includes(id)));
    expect(order.at(-1)).toBe('context-discard');
    await expect(menu.getByTestId('context-reveal-file')).toHaveText('Show in Explorer');

    // Discard asks first, and names where the file goes back to.
    await menu.getByTestId('context-discard').click();
    const confirm = page.getByTestId('changes-discard-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('Discard changes to routes.ts?');
    await expect(confirm).toContainText('routes.ts goes back to the last commit.');

    // A file that changed since the confirm opened is refused, and says so.
    await page.evaluate(() => { (window as unknown as { __mockGitDiscardError: string }).__mockGitDiscardError = 'routes.ts changed since it was shown. Look again before discarding.'; });
    await page.getByTestId('changes-discard-confirm-confirm').click();
    await expect(page.getByText("Couldn't discard changes")).toBeVisible();
    await expect(row(dialog, 'src/routes.ts', 'changes')).toBeVisible();

    // The next try goes through with the snapshot the confirm took.
    await rowButton(dialog, 'src/routes.ts', 'changes').click({ button: 'right' });
    await page.getByTestId('context-discard').click();
    await page.getByTestId('changes-discard-confirm-confirm').click();
    await expect(row(dialog, 'src/routes.ts', 'changes')).toHaveCount(0);
    const discards = await page.evaluate(() => (window as unknown as { __mockGitDiscardCalls: Array<{ input: unknown }> }).__mockGitDiscardCalls);
    expect(discards.at(-1)?.input).toEqual({ path: 'src/routes.ts', expectedObjectId: 'mock-src/routes.ts' });

    // A staged row offers Unstage and no Discard.
    await rowButton(dialog, 'src/auth.ts', 'staged').click({ button: 'right' });
    await expect(page.getByTestId('context-unstage')).toHaveText('Unstage');
    await expect(page.getByTestId('context-discard')).toHaveCount(0);
    await page.context().close();
  });

  test('a task saved on the retired Staged scope opens on Working with its staged file', async () => {
    const { page, dialog } = await openChanges({ detailViewState: { changesScope: 'staged', changesSelectedFile: 'src/auth.ts', changesSelectedGroup: 'staged' } });
    await expect(dialog.getByTestId('changes-scope-working')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('changes-scope-staged')).toHaveCount(0);
    await expect(row(dialog, 'src/auth.ts', 'staged')).toHaveAttribute('data-selected', 'true');

    // Branch has no groups and no staging.
    await dialog.getByTestId('changes-scope-branch').click();
    await expect(dialog.getByTestId('changes-section-row')).toHaveCount(0);
    await expect(dialog.getByTestId('changes-stage-button')).toHaveCount(0);
    await page.context().close();
  });

  test('a Command Terminal stages its checkout, and its diff takes no line comments', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(preConfig({}));
    await gotoVite(page, VITE_URL);
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
    await openCommandTerminal(page);
    await expect(page.getByTestId('command-terminal-window')).toBeVisible();
    await page.getByTestId('command-bar-changes-toggle').click();
    const tree = page.getByTestId('changes-file-tree');
    await tree.waitFor({ state: 'visible' });

    await expect(page.getByTestId('changes-section-row')).toHaveCount(2);
    await rowButton(page.locator('body'), 'src/routes.ts', 'changes').click();
    await page.getByTestId('changes-stage-button').click();
    await expect.poll(async () => (await stageCalls(page)).at(-1)).toMatchObject({ target: { kind: 'terminal' }, input: { paths: ['src/routes.ts'], staged: true } });

    // The diff is read only to the pointer: a line number opens no comment field.
    await waitForDiffToSettle(page);
    await page.locator('.editor.modified .margin-view-overlays .line-numbers').first().click();
    await expect(page.getByTestId('line-comment-field')).toHaveCount(0);
    await page.context().close();
  });
});
