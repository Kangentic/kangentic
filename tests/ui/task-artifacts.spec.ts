/**
 * UI tests for a task's artifacts (#1056): the chip on a board card, the edit
 * form's Artifacts field, and the task window's links, which the Artifacts view
 * lists since it replaced the card's link menu and the header's (#1370).
 *
 * The rules (what a name is, what a save does to the list) are unit tests in
 * artifact-draft.test.ts and task-artifacts.test.ts. These pin what only a
 * browser proves: a click on a card's link opens it in the default browser with no tip, a local
 * artifact opens the task's Artifacts view (#1452), a chip with several opens a menu whose rows
 * each open their own artifact, a name keeps its space
 * as it is typed, a paste adds a link, and a save changes the card.
 *
 * What a user loses if this goes: a card click that opens a link or nothing
 * when they meant the task's artifacts, a name typed as "Filterchips", or an
 * edit that saves nothing.
 *
 * Each test launches its own page with its own seed, so none leans on another. A test that
 * boots a seed once and only reads or closes what it opens holds one test.step per case.
 */
import { test, expect, chromium, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-artifacts';
const FIGMA = 'https://www.figma.com/design/AbC123xyz/My-File';
const MIRO = 'https://miro.com/app/board/uXjVabc123=/';
const WIKI = 'https://wiki.example.com/spec';
const PASTED = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit';
const NOT_A_LINK_ERROR = 'That is not a link. Paste one that starts with http or https.';

interface SeedTask {
  id: string;
  title: string;
  lane: string;
  artifacts: string[];
  /** A running session, so the task window opens on its header and not the edit form. */
  running?: boolean;
  /** A linked pull request, so the card draws its PR pill beside the chip. */
  prNumber?: number;
  /** The task's own branch, as a started task has. */
  branchName?: string;
  /** A completed task: it sits in the Done column's archive, with a report to open. */
  archived?: boolean;
  /** Stored rows in place of `artifacts`, for a row with a name, a source, a time or an account. */
  artifactRows?: Array<{ url: string; name: string | null; source: string; added_at: string; name_from?: string; account_id?: string }>;
  /** Artifacts kept in the project: the card lists them, and the Artifacts view opens them. */
  localArtifacts?: Array<{ id: string; name: string; versions: number; updatedAt: string; originalUrl?: string }>;
}

interface Seed {
  tasks: SeedTask[];
  /** The Settings > Accounts cards the mock lists (`window.__mockAccountCards`). */
  accountCards?: Array<{ agent: string; accounts: Array<{ id: string; email: string }> }>;
  /** The names removed accounts had, by id (`window.__mockRemovedAccountNames`). */
  removedAccountNames?: Record<string, string>;
  config?: Record<string, unknown>;
  /** The window size; the default is wide enough that nothing folds. */
  viewport?: { width: number; height: number };
}

function preConfigScript(seed: Seed): string {
  // The view reads each local artifact whole; the card reads the summary main keeps on the task row.
  const localArtifacts = Object.fromEntries(seed.tasks.map((entry) => [entry.id, (entry.localArtifacts ?? []).map((artifact) => ({
    id: artifact.id, taskId: entry.id, name: artifact.name, kind: 'canvas',
    original: artifact.originalUrl ? { kind: 'web', url: artifact.originalUrl, file: 'index.html', bytes: 10, savedAt: artifact.updatedAt } : null,
    versions: Array.from({ length: artifact.versions }, (_, index) => ({ number: index + 1, savedAt: artifact.updatedAt, bytes: 1024 })),
    nextVersion: artifact.versions + 1, createdAt: artifact.updatedAt, updatedAt: artifact.updatedAt,
  }))]));
  return `
    window.__mockLocalArtifacts = ${JSON.stringify(localArtifacts)};
    if (${JSON.stringify(seed.accountCards ?? null)}) window.__mockAccountCards = ${JSON.stringify(seed.accountCards ?? null)};
    if (${JSON.stringify(seed.removedAccountNames ?? null)}) window.__mockRemovedAccountNames = ${JSON.stringify(seed.removedAccountNames ?? null)};
    window.__mockPreConfigure(function (state) {
      var seed =${JSON.stringify(seed)};
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Artifacts Test', path: '/mock/artifacts-test', github_url: null,
        default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
      });
      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
      });
      if (seed.config) Object.assign(state.config, seed.config);
      seed.tasks.forEach(function (entry, index) {
        var sessionId = entry.running ? 'sess-' + entry.id : null;
        if (sessionId) {
          state.sessions.push({
            id: sessionId, taskId: entry.id, projectId: '${PROJECT_ID}', pid: 9000 + index, status: 'running',
            shell: 'bash', cwd: '/mock/artifacts-test', startedAt: timestamp, exitCode: null,
          });
        }
        var row = {
          id: entry.id, display_id: index + 1, title: entry.title, description: '',
          swimlane_id: laneIds[entry.archived ? 'Done' : entry.lane], position: index, agent: 'claude', session_id: sessionId,
          worktree_path: null, branch_name: entry.branchName || null, base_branch: 'main',
          archived_at: entry.archived ? timestamp : null,
          created_at: timestamp, updated_at: timestamp,
          pr_number: entry.prNumber || null,
          pr_url: entry.prNumber ? 'https://github.com/owner/repo/pull/' + entry.prNumber : null,
          artifacts: entry.artifactRows || entry.artifacts.map(function (url) {
            return { url: url, name: null, source: 'user', added_at: timestamp };
          }),
          local_artifacts: (entry.localArtifacts || []).map(function (artifact) {
            return {
              id: artifact.id, name: artifact.name, kind: 'canvas', latestVersion: artifact.versions,
              originalKind: artifact.originalUrl ? 'web' : null, originalUrl: artifact.originalUrl || null, createdAt: artifact.updatedAt, updatedAt: artifact.updatedAt,
              published: artifact.published || null,
            };
          }),
        };
        if (entry.archived) {
          state.archivedTasks.push(row);
          state.summaryCache[entry.id] = {
            sessionId: state.uuid(), totalCostUsd: 0.08, totalInputTokens: 12500, totalOutputTokens: 545,
            modelDisplayName: 'Opus 4.6', durationMs: 17000, toolCallCount: 5, compactionCount: 0,
            linesAdded: 469, linesRemoved: 181, filesChanged: 18,
            taskCreatedAt: '2026-03-13T15:40:00.000Z', startedAt: '2026-03-13T15:44:00.000Z',
            exitedAt: '2026-03-13T15:45:00.000Z', exitCode: 0, toolBreakdown: [],
          };
        } else {
          state.tasks.push(row);
        }
      });
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

const browsers: Browser[] = [];

async function openBoard(seed: Seed): Promise<Page> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const context = await browser.newContext({ viewport: seed.viewport ?? { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript(seed));
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  return page;
}

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

type OpenedWindow = Window & { __openedUrls?: string[] };

/** Record what the app hands to the default browser. */
async function trackOpenExternal(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as OpenedWindow).__openedUrls = [];
    window.electronAPI.shell.openExternal = async (url: string) => {
      (window as OpenedWindow).__openedUrls?.push(url);
    };
  });
}

function openedUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as OpenedWindow).__openedUrls ?? []);
}

const card = (page: Page, taskId: string) => page.locator(`[data-task-id="${taskId}"]`);
const chip = (page: Page, taskId: string) => card(page, taskId).getByTestId('task-card-artifacts');
const dialog = (page: Page) => page.getByTestId('task-detail-dialog');
const linkCards = (page: Page) => page.getByTestId('artifacts-view-link-card');

/** Close the task window with its X: Escape never closes one that shows the Artifacts view. */
async function closeWindow(page: Page): Promise<void> {
  await dialog(page).getByTestId('task-detail-close').click();
  await dialog(page).waitFor({ state: 'hidden', timeout: 5000 });
}

/** Open the edit form's add field, which rests as a dashed row under the links. */
async function openAddField(page: Page): Promise<void> {
  await page.getByTestId('artifact-add').click();
  await expect(page.getByTestId('artifact-add-input')).toBeFocused();
}

test.describe('Artifacts on a board card', () => {
  // One page for the one-artifact card: its row fill is a read, and the click that opens
  // its link changes nothing the read depends on, so the read runs first.
  test('one link fills the row, shows its name, carries no tip and a click opens it in the default browser', async () => {
    test.setTimeout(30_000);
    const page = await openBoard({ tasks: [{ id: 'task-one', title: 'One link', lane: 'To Do', artifacts: [FIGMA] }] });
    await trackOpenExternal(page);
    const one = chip(page, 'task-one');

    await test.step('alone, one artifact fills the row', async () => {
      // It stopped after its name and left the rest of the row empty.
      await expect(one).toBeVisible();
      const measured = await measureLinkRow(page, 'task-one');
      expect(measured.chip / measured.row).toBeGreaterThan(0.98);
    });

    await test.step('one link shows its name, has no tip, and a click opens it in the default browser (#1452)', async () => {
      await expect(one).toContainText('My File');
      // There are no count steps any more: one artifact's name just cuts off.
      await expect(one).not.toHaveAttribute('data-count-step');
      await expect(one.locator('[data-stacked-pill]')).toHaveCount(0);
      await expect(one).toHaveAccessibleDescription('');

      // The task is not open yet, so the link opens in the default browser and no window opens.
      await one.click();
      await expect.poll(() => openedUrls(page)).toEqual([FIGMA]);
      await expect(dialog(page)).toHaveCount(0);
    });
  });

  // One page for the To Do card with three artifacts. The steps read the card, then its click
  // opens the Artifacts view, which the last two steps read.
  test('a card with three artifacts: the row fill, the stacked pill, the view a click opens, an unrecognised link and a link card opened both ways', async () => {
    test.setTimeout(45_000);
    const page = await openBoard({ tasks: [{ id: 'task-many', title: 'Many links', lane: 'To Do', artifacts: [FIGMA, MIRO, WIKI] }] });
    const many = chip(page, 'task-many');

    await test.step('alone, the stacked pill fills the row', async () => {
      // It stopped after its name and left the rest of the row empty. Its chevron sits
      // inside it (#1349), so it keeps no room past its edge the way the old sheet did.
      await expect(many).toBeVisible();
      const measured = await measureLinkRow(page, 'task-many');
      expect(measured.chip / measured.row).toBeGreaterThan(0.98);
    });

    await test.step('several artifacts show one pill with the first name, a chevron and no count; a click opens a menu of them', async () => {
      await expect(many).toHaveText('My File');
      // The chevron is inside the pill: the stack marker is part of the one control.
      await expect(many.locator('[data-stacked-pill]')).toHaveCount(1);
      await expect(many).toHaveAttribute('data-artifact-count', '3');
      await expect(many).not.toContainText('3');
      await expect(many).toHaveAccessibleDescription('3 artifacts');

      await trackOpenExternal(page);
      await many.click();
      // The click opens a menu on the card, not the task's window.
      const menu = page.getByTestId('task-card-artifacts-menu');
      await expect(menu).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);
      await expect(many).toHaveAttribute('aria-expanded', 'true');
      const rows = menu.getByTestId('task-card-artifacts-menu-row');
      await expect(rows).toHaveCount(3);
      // A link row opens in the default browser on a plain click, with no tip, and the menu closes (#1452).
      const wikiRow = rows.filter({ hasText: 'wiki.example.com' });
      await expect(wikiRow).toHaveAccessibleDescription('');
      await wikiRow.click();
      await expect.poll(() => openedUrls(page)).toEqual([WIKI]);
      await expect(menu).toHaveCount(0);
      await expect(dialog(page)).toHaveCount(0);
    });

    await test.step('Edit artifacts, the menu\'s last row, opens the Artifacts view', async () => {
      await many.click();
      await page.getByTestId('task-card-artifacts-menu-edit').click();
      await expect(dialog(page)).toBeVisible();
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(linkCards(page)).toHaveCount(3);
      // The steps below count their own opens.
      await trackOpenExternal(page);
    });

    // Read on the same open view: its cards are the card's links.
    await test.step('a link Kangentic does not recognise shows its host as the tool', async () => {
      const wiki = page.locator(`[data-testid="artifacts-view-link-card"][data-artifact-url="${WIKI}"]`);
      await expect(wiki).toContainText('wiki.example.com');
      await expect(page.locator(`[data-testid="artifacts-view-link-card"][data-artifact-url="${FIGMA}"]`)).toContainText('My File');
    });

    await test.step('Ctrl+click on a link card opens the link in the default browser', async () => {
      await linkCards(page).nth(1).click({ modifiers: ['ControlOrMeta'] });
      await expect.poll(() => openedUrls(page)).toEqual([MIRO]);
      await expect(page.getByTestId('artifacts-view-back')).toHaveCount(0);
    });

    // Decision [20]: the view opens every artifact, links included, as the link's Original.
    await test.step('a click opens the link here, and its copy takes no second card', async () => {
      const miro = page.locator(`[data-testid="artifacts-view-link-card"][data-artifact-url="${MIRO}"]`);
      await miro.click();
      await expect(page.getByTestId('artifacts-view-back')).toBeVisible();
      expect(await openedUrls(page)).toEqual([MIRO]);

      await page.getByTestId('artifacts-view-back').click();
      await expect(linkCards(page)).toHaveCount(3);
      await expect(page.getByTestId('artifacts-view-card')).toHaveCount(0);
      const copyId = await miro.getAttribute('data-artifact-id');
      expect(copyId).toBeTruthy();

      // A second click opens the same copy rather than copying the link again.
      await miro.click();
      await expect(page.getByTestId('artifacts-view-back')).toBeVisible();
      await page.getByTestId('artifacts-view-back').click();
      await expect(page.getByTestId('artifacts-view-card')).toHaveCount(0);
      await expect(miro).toHaveAttribute('data-artifact-id', copyId ?? '');
    });
  });

  test('the card menu lists each artifact newest first with its version and age, and a row opens its own artifact', async () => {
    test.setTimeout(45_000);
    const longName = 'Release notes for the checkout redesign and every pricing tier it touches';
    const page = await openBoard({
      tasks: [{
        id: 'task-mixed', title: 'Mixed artifacts', lane: 'Planning', running: true, artifacts: [],
        artifactRows: [{ url: FIGMA, name: null, source: 'user', added_at: '2026-11-01T10:00:00.000Z' }],
        localArtifacts: [
          { id: 'art-pricing', name: 'Pricing page', versions: 3, updatedAt: '2026-12-03T10:00:00.000Z' },
          {
            id: 'art-notes', name: longName, versions: 1, updatedAt: '2026-12-04T10:00:00.000Z',
            published: { url: 'https://claude.ai/artifact/AbCdEf123456', version: 1, publishedAt: '2026-12-04T11:00:00.000Z' },
          },
        ],
      }],
    });
    const menu = page.getByTestId('task-card-artifacts-menu');
    const rows = menu.getByTestId('task-card-artifacts-menu-row');

    await test.step('newest first, each local one with its latest version on a tint, the link with none', async () => {
      await chip(page, 'task-mixed').click();
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0)).toHaveAttribute('data-artifact-id', 'art-notes');
      await expect(rows.nth(1)).toHaveAttribute('data-artifact-id', 'art-pricing');
      await expect(rows.nth(2)).toHaveAttribute('data-artifact-url', FIGMA);
      await expect(rows.nth(1).getByTestId('artifact-menu-version')).toHaveText('v3');
      await expect(rows.nth(2).getByTestId('artifact-menu-version')).toHaveCount(0);
      // A local artifact carries Kangentic's one-color mark (a branding asset, not a lucide glyph).
      await expect(rows.nth(1).locator('svg:not(.lucide)')).toHaveCount(1);
      await expect(rows.nth(1).locator('svg.lucide')).toHaveCount(0);
    });

    await test.step('a share icon marks the one on the web, beside its age, even when its name is cut', async () => {
      const share = rows.nth(0).getByTestId('artifact-menu-published');
      await expect(share).toBeVisible();
      const shareBox = await share.boundingBox();
      const rowBox = await rows.nth(0).boundingBox();
      expect((shareBox?.x ?? 0) + (shareBox?.width ?? 0)).toBeLessThanOrEqual((rowBox?.x ?? 0) + (rowBox?.width ?? 0));
      await expect(rows.nth(1).getByTestId('artifact-menu-published')).toHaveCount(0);
      await expect(rows.nth(2).getByTestId('artifact-menu-published')).toHaveCount(0);
    });

    await test.step('the menu grows to 400px at most, and a name it cuts shows whole in its tip', async () => {
      const box = await menu.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThan(299);
      expect(box?.width ?? 0).toBeLessThan(401);
      const name = rows.nth(0).getByTestId('artifact-menu-name');
      await name.hover();
      await expect(page.locator('[role="tooltip"]')).toHaveText(longName, { timeout: 5000 });
      // The cut name's tip above opened after its dwell, so the same dwell waited out over a name
      // that fits tells "no tip" from "not yet". A tip that repeats its trigger's text adds no
      // description, so there is no attribute to read in place of the wait.
      await rows.nth(1).getByTestId('artifact-menu-name').hover();
      await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
      // Intentional fixed wait: a negative assertion cannot be polled.
      await page.waitForFunction(() => new Promise<boolean>((resolve) => { setTimeout(() => resolve(true), 800); }));
      await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
    });

    await test.step('a row opens the task window on that artifact', async () => {
      await rows.nth(1).click();
      await expect(menu).toHaveCount(0);
      await expect(dialog(page)).toBeVisible();
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(page.getByTestId('artifact-version-chip')).toHaveText('v3');
    });
  });

  // #1452: a link with a copy here opened the Artifacts view, so the owner could not reach the page.
  test('a card whose one link has a local copy opens the link, not the copy', async () => {
    test.setTimeout(30_000);
    const page = await openBoard({
      tasks: [{
        id: 'task-copy', title: 'Copied link', lane: 'To Do', artifacts: [FIGMA],
        localArtifacts: [{ id: 'art-copy', name: 'My File copy', versions: 1, updatedAt: '2026-12-04T10:00:00.000Z', originalUrl: FIGMA }],
      }],
    });
    await trackOpenExternal(page);
    // The link and its copy are one artifact: the chip counts one and opens no menu.
    await expect(chip(page, 'task-copy')).toBeVisible();
    await expect(chip(page, 'task-copy')).not.toHaveAttribute('data-artifact-count', '2');
    await expect(chip(page, 'task-copy')).toHaveAccessibleDescription('');
    await chip(page, 'task-copy').click();
    await expect.poll(() => openedUrls(page)).toEqual([FIGMA]);
    await expect(dialog(page)).toHaveCount(0);
  });

  // #1452: only a local artifact on the card (no link) is the one case a click still opens the view.
  test('a card whose only artifact is a local one opens the Artifacts view on it, and describes the chip as showing artifacts', async () => {
    test.setTimeout(30_000);
    const page = await openBoard({
      tasks: [{
        id: 'task-local', title: 'Local only', lane: 'To Do', artifacts: [],
        localArtifacts: [{ id: 'art-local', name: 'Checkout options', versions: 2, updatedAt: '2026-12-04T10:00:00.000Z' }],
      }],
    });
    await trackOpenExternal(page);
    await expect(chip(page, 'task-local')).toBeVisible();
    await expect(chip(page, 'task-local')).toHaveAccessibleDescription('Show artifacts');
    await chip(page, 'task-local').click();
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByTestId('artifacts-view')).toBeVisible();
    await expect(page.getByTestId('artifact-version-chip')).toHaveText('v2');
    expect(await openedUrls(page)).toEqual([]);
  });

  test('with links set to open in the Kangentic browser, a card link still opens the default browser, and a canvas row opens the view', async () => {
    test.setTimeout(45_000);
    const page = await openBoard({
      config: { linkClickTarget: 'kangentic' },
      tasks: [
        // Running, so the task has a Kangentic browser a link could have opened in.
        { id: 'task-running-one', title: 'One running link', lane: 'Planning', running: true, artifacts: [FIGMA] },
        {
          id: 'task-running-mixed', title: 'Link and canvas', lane: 'Planning', running: true, artifacts: [],
          artifactRows: [{ url: MIRO, name: null, source: 'user', added_at: '2026-11-01T10:00:00.000Z' }],
          localArtifacts: [
            { id: 'art-canvas', name: 'Checkout options', versions: 2, updatedAt: '2026-12-04T10:00:00.000Z' },
            // The link has a copy here, and its row still opens the link (#1452). The two are one row.
            { id: 'art-miro-copy', name: 'Miro copy', versions: 1, updatedAt: '2026-12-02T10:00:00.000Z', originalUrl: MIRO },
          ],
        },
      ],
    });
    await trackOpenExternal(page);

    await test.step('the single link chip opens the default browser and opens no task window', async () => {
      await chip(page, 'task-running-one').click();
      await expect.poll(() => openedUrls(page)).toEqual([FIGMA]);
      await expect(dialog(page)).toHaveCount(0);
    });

    const menu = page.getByTestId('task-card-artifacts-menu');
    const rows = menu.getByTestId('task-card-artifacts-menu-row');

    await test.step('a menu link row with a copy here has no tip after the hover dwell, and opens the default browser', async () => {
      await chip(page, 'task-running-mixed').click();
      await expect(rows).toHaveCount(2);
      const linkRow = menu.locator(`[data-artifact-url="${MIRO}"]`);
      await linkRow.hover();
      // Intentional fixed wait: a tip that never opens cannot be polled for.
      await page.waitForFunction(() => new Promise<boolean>((resolve) => { setTimeout(() => resolve(true), 800); }));
      await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
      await expect(linkRow).toHaveAccessibleDescription('');
      await linkRow.click();
      await expect.poll(() => openedUrls(page)).toEqual([FIGMA, MIRO]);
      await expect(menu).toHaveCount(0);
      await expect(dialog(page)).toHaveCount(0);
    });

    await test.step('a canvas row opens the task window on that canvas in the Artifacts view', async () => {
      await chip(page, 'task-running-mixed').click();
      await menu.locator('[data-artifact-id="art-canvas"]').click();
      await expect(dialog(page)).toBeVisible();
      await expect(page.getByTestId('artifacts-view')).toBeVisible();
      await expect(page.getByTestId('artifact-version-chip')).toHaveText('v2');
      expect(await openedUrls(page)).toEqual([FIGMA, MIRO]);
    });
  });

  test('a task with no artifacts renders no chip', async () => {
    const page = await openBoard({
      tasks: [
        { id: 'task-none', title: 'No links', lane: 'To Do', artifacts: [] },
        { id: 'task-some', title: 'Some links', lane: 'To Do', artifacts: [FIGMA] },
      ],
    });
    await expect(card(page, 'task-none')).toBeVisible();
    await expect(chip(page, 'task-some')).toBeVisible();
    await expect(card(page, 'task-none').getByTestId('task-card-artifacts')).toHaveCount(0);
  });

  /** The stacked artifacts pill beside a PR pill: one line, the first name and no count, inside the card, and clear of the PR. */
  async function expectStackedPillBesidePr(page: Page): Promise<void> {
    const many = chip(page, 'task-pr');
    await expect(many).toBeVisible();
    // Several artifacts show the first one's name. The old "3 artifacts" count and its steps are gone.
    await expect(many).toHaveText('My File');
    await expect(many).not.toHaveAttribute('data-count-step');
    await expect(many).toHaveAccessibleDescription('3 artifacts');
    await expect(many.locator('[data-stacked-pill]')).toHaveCount(1);

    const measured = await page.evaluate(() => {
      const cardElement = document.querySelector('[data-task-id="task-pr"]') as HTMLElement;
      const pill = cardElement.querySelector('[data-testid="task-card-pr-link"]') as HTMLElement;
      const chipElement = cardElement.querySelector('[data-testid="task-card-artifacts"]') as HTMLElement;
      const rowElement = cardElement.querySelector('[data-testid="task-card-links"]') as HTMLElement;
      const pillBox = pill.getBoundingClientRect();
      const chipBox = chipElement.getBoundingClientRect();
      return {
        pillHeight: pillBox.height,
        chipHeight: chipBox.height,
        chipRight: chipBox.right,
        chipWidth: chipBox.width,
        pillWidth: pillBox.width,
        pillLeft: pillBox.left,
        pillRight: pillBox.right,
        rowRight: rowElement.getBoundingClientRect().right,
        cardRight: cardElement.getBoundingClientRect().right,
        pillClipped: pill.scrollWidth > pill.clientWidth + 1,
        pillText: pill.innerText.trim(),
      };
    });
    expect(Math.abs(measured.chipHeight - measured.pillHeight)).toBeLessThan(3);
    expect(measured.chipHeight).toBeGreaterThan(20);
    expect(measured.chipHeight).toBeLessThan(25);
    expect(measured.chipRight).toBeLessThanOrEqual(measured.cardRight);
    // The PR ends on the row's right edge and keeps its whole label, "#1071" with no "PR" word.
    expect(Math.abs(measured.pillRight - measured.rowRight)).toBeLessThan(2.5);
    expect(measured.pillClipped).toBe(false);
    expect(measured.pillText).toBe('#1071');
    // Only the row's 6px gap sits between the two, and the halves are equal (#1349): the
    // old sheet kept 4px past the stack, so its half drew 4px narrower than the PR's.
    const between = measured.pillLeft - measured.chipRight;
    expect(Math.abs(between - 6)).toBeLessThan(2.5);
    expect(Math.abs(measured.chipWidth - measured.pillWidth)).toBeLessThan(2);
  }

  /** The link row's box and its pills' widths, read in one pass. */
  async function measureLinkRow(page: Page, taskId: string) {
    return page.evaluate((id) => {
      const cardElement = document.querySelector(`[data-task-id="${id}"]`) as HTMLElement;
      const row = cardElement.querySelector('[data-testid="task-card-links"]') as HTMLElement;
      const pill = cardElement.querySelector('[data-testid="task-card-pr-link"]') as HTMLElement | null;
      const chipElement = cardElement.querySelector('[data-testid="task-card-artifacts"]') as HTMLElement;
      return {
        row: row.getBoundingClientRect().width,
        gap: parseFloat(getComputedStyle(row).columnGap) || 0,
        chip: chipElement.getBoundingClientRect().width,
        pill: pill ? pill.getBoundingClientRect().width : 0,
      };
    }, taskId);
  }

  // One page per column width: the stacked pill and the PR share one row at each, and the PR keeps its label.
  for (const columnWidth of ['narrow', 'default'] as const) {
    test(`beside a PR pill at ${columnWidth} width, the stacked artifacts pill stays one line and the PR keeps its label`, async () => {
      test.setTimeout(30_000);
      const page = await openBoard({
        tasks: [{ id: 'task-pr', title: 'Pill and chip', lane: 'To Do', artifacts: [FIGMA, MIRO, WIKI], prNumber: 1071 }],
        config: { columnWidth },
      });
      await expectStackedPillBesidePr(page);
    });
  }

  test('a stacked artifacts pill whose first name is cut keeps its chevron whole and inside the pill (#1349)', async () => {
    test.setTimeout(30_000);
    const added = '2026-11-29T17:08:20.000Z';
    const page = await openBoard({
      tasks: [{
        id: 'task-long', title: 'Long name', lane: 'To Do', artifacts: [],
        artifactRows: [
          { url: FIGMA, name: 'A design file name so long that it can never fit in the card link row '.repeat(4), source: 'user', added_at: added },
          { url: MIRO, name: 'Second', source: 'user', added_at: added },
        ],
      }],
      config: { columnWidth: 'narrow' },
    });
    const stack = chip(page, 'task-long');
    await expect(stack.locator('[data-stacked-pill]')).toHaveCount(1);
    const measured = await stack.evaluate((pillElement) => {
      const nameElement = pillElement.querySelector('span.truncate') as HTMLElement;
      const chevron = pillElement.querySelector('[data-stacked-pill]') as SVGElement;
      const pillBox = pillElement.getBoundingClientRect();
      const chevronBox = chevron.getBoundingClientRect();
      return {
        nameCut: nameElement.scrollWidth > nameElement.clientWidth + 1,
        chevronWidth: chevronBox.width,
        insideLeft: chevronBox.left - pillBox.left,
        insideRight: pillBox.right - chevronBox.right,
      };
    });
    expect(measured.nameCut).toBe(true);
    expect(measured.chevronWidth).toBeGreaterThan(0);
    expect(measured.insideLeft).toBeGreaterThanOrEqual(-0.5);
    expect(measured.insideRight).toBeGreaterThanOrEqual(-0.5);
  });

  test('hovering the stacked artifacts pill names how many artifacts it stands for', async () => {
    test.setTimeout(30_000);
    const page = await openBoard({
      tasks: [{ id: 'task-pr', title: 'Pill and chip', lane: 'To Do', artifacts: [FIGMA, MIRO, WIKI], prNumber: 1071 }],
      config: { columnWidth: 'default' },
    });
    await chip(page, 'task-pr').hover();
    await expect(page.locator('[role="tooltip"]')).toContainText('3 artifacts', { timeout: 5000 });
  });

  test('beside a PR pill at the Fill floor, the stacked artifacts pill keeps one line and the first name', async () => {
    // 10 columns at 900px wide: Fill cannot share the row, so each sits at its 200px floor.
    const page = await openBoard({
      tasks: [{ id: 'task-pr', title: 'Floor', lane: 'To Do', artifacts: [FIGMA, MIRO, WIKI], prNumber: 1071 }],
      config: { columnWidth: 'fill' },
      viewport: { width: 900, height: 700 },
    });
    const many = chip(page, 'task-pr');
    await expect(many).toBeVisible();
    await expect(many).not.toHaveAttribute('data-count-step');
    await expect(many).not.toContainText('3');
    await expect(many).toHaveAccessibleDescription('3 artifacts');
    const heights = await page.evaluate(() => {
      const cardElement = document.querySelector('[data-task-id="task-pr"]') as HTMLElement;
      return {
        chip: (cardElement.querySelector('[data-testid="task-card-artifacts"]') as HTMLElement).getBoundingClientRect().height,
        pill: (cardElement.querySelector('[data-testid="task-card-pr-link"]') as HTMLElement).getBoundingClientRect().height,
      };
    });
    expect(Math.abs(heights.chip - heights.pill)).toBeLessThan(3);
  });

  test('beside a PR pill, one artifact and the PR split the row in halves', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-halves', title: 'Halves', lane: 'To Do', artifacts: [FIGMA], prNumber: 718 }],
      config: { columnWidth: 'default' },
    });
    await expect(chip(page, 'task-halves')).toBeVisible();
    const measured = await measureLinkRow(page, 'task-halves');
    expect(Math.abs(measured.chip - measured.pill)).toBeLessThan(2);
    expect(Math.abs((measured.pill + measured.gap + measured.chip) / measured.row - 1)).toBeLessThan(0.02);
  });

  test('compact density hides the chip', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-compact', title: 'Compact card', lane: 'To Do', artifacts: [FIGMA, MIRO] }],
      config: { cardDensity: 'compact' },
    });
    await expect(card(page, 'task-compact')).toBeVisible();
    await expect(card(page, 'task-compact').getByTestId('task-card-artifacts')).toHaveCount(0);
  });
});

test.describe('Editing artifacts', () => {
  test('renaming, removing, pasting and saving in the edit form change the card', async () => {
    const page = await openBoard({ tasks: [{ id: 'task-edit', title: 'Edit links', lane: 'To Do', artifacts: [FIGMA, MIRO, WIKI] }] });
    await openForm(page, 'task-edit', 'Edit links');

    const rows = page.getByTestId('artifact-row');
    await expect(rows).toHaveCount(3);
    const addInput = page.getByTestId('artifact-add-input');

    // A row is text, not a field: the name the link gives, then the link. One
    // with no name of its own shows its link once.
    await expect(rows.nth(0).getByTestId('artifact-name')).toHaveText('My File');
    await expect(rows.nth(0).getByTestId('artifact-name-input')).toHaveCount(0);
    await expect(rows.nth(2).getByTestId('artifact-name')).toHaveCount(0);
    await expect(rows.nth(2).getByTestId('artifact-link')).toContainText('wiki.example.com');

    // The pencil turns the name into a field in place. A name keeps the space
    // between its words as it is typed, and Enter keeps it.
    await rows.nth(0).getByTestId('artifact-rename').click();
    const firstName = rows.nth(0).getByTestId('artifact-name-input');
    await expect(firstName).toBeFocused();
    await firstName.pressSequentially('Filter chips');
    await expect(firstName).toHaveValue('Filter chips');
    await firstName.press('Enter');
    await expect(rows.nth(0).getByTestId('artifact-name')).toHaveText('Filter chips');
    await expect(dialog(page)).toBeVisible();

    // Escape puts a name back as it was, and closes the field, not the task window.
    await rows.nth(0).getByTestId('artifact-rename').click();
    await firstName.pressSequentially(' v2');
    await firstName.press('Escape');
    await expect(rows.nth(0).getByTestId('artifact-name')).toHaveText('Filter chips');
    await expect(dialog(page)).toBeVisible();

    // Remove the other two, then paste a link: a bare link is added at once.
    await rows.nth(2).getByTestId('artifact-remove').click();
    await rows.nth(1).getByTestId('artifact-remove').click();
    await expect(rows).toHaveCount(1);
    await openAddField(page);
    await addInput.evaluate((element, text) => {
      const transfer = new DataTransfer();
      transfer.setData('text', text);
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, PASTED);
    await expect(rows).toHaveCount(2);
    await expect(addInput).toHaveValue('');

    await dialog(page).getByRole('button', { name: 'Save' }).click();

    // Two artifacts show one stacked pill with the first name ("Filter chips") and no count.
    await expect(chip(page, 'task-edit')).toHaveText('Filter chips');
    await expect(chip(page, 'task-edit')).toHaveAttribute('data-artifact-count', '2');
    // A save closes the window. The card's menu then shows the saved links in the Artifacts view.
    await dialog(page).waitFor({ state: 'hidden', timeout: 5000 });
    await chip(page, 'task-edit').click();
    await page.getByTestId('task-card-artifacts-menu-edit').click();
    await expect(linkCards(page)).toHaveCount(2);
    await expect(linkCards(page).nth(0)).toContainText('Filter chips');
    await expect(linkCards(page).nth(1)).toHaveAttribute('data-artifact-url', PASTED);
  });

  test('text that is not a link shows the error and adds nothing', async () => {
    const page = await openBoard({ tasks: [{ id: 'task-bad', title: 'Bad link', lane: 'To Do', artifacts: [FIGMA, MIRO] }] });
    await openForm(page, 'task-bad', 'Bad link');

    const addInput = page.getByTestId('artifact-add-input');
    await openAddField(page);
    await addInput.pressSequentially('the spec is in the wiki');
    await addInput.press('Enter');

    await expect(dialog(page).getByText(NOT_A_LINK_ERROR)).toBeVisible();
    await expect(page.getByTestId('artifact-row')).toHaveCount(2);
  });

  test('past To Do, Branch and Pull request share one row, and Branch shows the task branch as text', async () => {
    // The form stacked a full-width Pull Request field, the artifacts, then a
    // base-branch pill alone on a row. It now keeps New Task's Branch field.
    const page = await openBoard({
      tasks: [{
        id: 'task-git', title: 'Git row', lane: 'Code Review', artifacts: [FIGMA],
        prNumber: 1071, branchName: 'git-row-ab12cd34',
      }],
    });
    await page.locator('[data-task-id="task-git"]').getByText('Git row').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });

    const gitRow = dialog(page).getByTestId('task-git-row');
    await expect(gitRow.getByTestId('task-branch-name')).toHaveText('git-row-ab12cd34');
    // The name is fixed: it is text, with the base picker still beside it.
    await expect(gitRow.getByTestId('custom-branch-name-input')).toHaveCount(0);
    await expect(gitRow.getByTestId('task-branch-shell').getByRole('button')).toBeVisible();
    await expect(gitRow.getByTestId('pr-url-input')).toHaveValue('https://github.com/owner/repo/pull/1071');

    const boxes = await gitRow.evaluate((row) => {
      const shell = row.querySelector('[data-testid="task-branch-shell"]') as HTMLElement;
      const pullRequest = row.querySelector('[data-testid="pr-url-input"]') as HTMLElement;
      const artifacts = document.querySelector('[data-testid="artifacts-field"]') as HTMLElement;
      return {
        shellTop: shell.getBoundingClientRect().top,
        shellRight: shell.getBoundingClientRect().right,
        pullRequestTop: pullRequest.getBoundingClientRect().top,
        pullRequestLeft: pullRequest.getBoundingClientRect().left,
        rowBottom: row.getBoundingClientRect().bottom,
        artifactsTop: artifacts.getBoundingClientRect().top,
      };
    });
    // Side by side, Branch first, and Artifacts under the row.
    expect(Math.abs(boxes.shellTop - boxes.pullRequestTop)).toBeLessThan(3);
    expect(boxes.shellRight).toBeLessThan(boxes.pullRequestLeft);
    expect(boxes.artifactsTop).toBeGreaterThanOrEqual(boxes.rowBottom - 1);
  });
});

/** Open a To Do task, which opens straight on its edit form. */
async function openForm(page: Page, taskId: string, title: string): Promise<void> {
  await card(page, taskId).getByText(title).first().click();
  await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
  await expect(page.getByTestId('artifacts-field')).toBeVisible();
}

/** Paste a link into the add field the way a clipboard does. */
async function pasteInto(addInput: Locator, text: string): Promise<void> {
  await addInput.evaluate((element, pasted) => {
    const transfer = new DataTransfer();
    transfer.setData('text', pasted);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, text);
}

/** Escape at the document, which an xterm in the window cannot eat. */
async function pressEscapeAtDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
}

test.describe('Artifacts edit form: the add field', () => {
  test('a link pasted again can still be removed', async () => {
    const page = await openBoard({ tasks: [{ id: 'task-dup', title: 'Dup link', lane: 'To Do', artifacts: [FIGMA] }] });
    await openForm(page, 'task-dup', 'Dup link');

    const rows = page.getByTestId('artifact-row');
    await expect(rows).toHaveCount(1);
    await page.getByTestId('artifact-add').click();
    const addInput = page.getByTestId('artifact-add-input');
    await expect(addInput).toBeFocused();
    await addInput.pressSequentially(FIGMA);
    await addInput.press('Enter');
    // The same link is the same artifact: still one row.
    await expect(rows).toHaveCount(1);

    await rows.nth(0).getByTestId('artifact-remove').click();
    await expect(rows).toHaveCount(0);
  });

  test('the 50 artifact limit says so, adds no row and keeps the text', async () => {
    test.setTimeout(30_000);
    const almostFull = Array.from({ length: 49 }, (_, index) => `https://wiki.example.com/spec/${index}`);
    const page = await openBoard({ tasks: [{ id: 'task-full', title: 'Full list', lane: 'To Do', artifacts: almostFull }] });
    await openForm(page, 'task-full', 'Full list');

    const rows = page.getByTestId('artifact-row');
    await expect(rows).toHaveCount(49);
    const addInput = page.getByTestId('artifact-add-input');
    await openAddField(page);
    // The 50th goes in, and the field stays open for a 51st.
    await pasteInto(addInput, WIKI);
    await expect(rows).toHaveCount(50);
    await addInput.pressSequentially(PASTED);
    await addInput.press('Enter');

    await expect(dialog(page).getByText(/A task keeps at most 50 artifacts/)).toBeVisible();
    await expect(rows).toHaveCount(50);
    await expect(addInput).toHaveValue(PASTED);

    // With the field closed, the dashed row cannot open it again.
    await addInput.fill('');
    await addInput.press('Escape');
    await expect(addInput).toHaveCount(0);
    await expect(page.getByTestId('artifact-add')).toBeDisabled();
  });

  test('Escape throws a typed link away and leaves the task window open', async () => {
    const page = await openBoard({ tasks: [{ id: 'task-esc', title: 'Escape link', lane: 'To Do', artifacts: [FIGMA] }] });
    await openForm(page, 'task-esc', 'Escape link');

    await page.getByTestId('artifact-add').click();
    const addInput = page.getByTestId('artifact-add-input');
    await expect(addInput).toBeFocused();
    await addInput.pressSequentially(PASTED);
    await addInput.press('Escape');

    await expect(addInput).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    // A blur after the discard must not add the link it held.
    await expect(page.getByTestId('artifact-add')).toBeVisible();
    await expect(page.getByTestId('artifact-row')).toHaveCount(1);
  });
});

test.describe('Artifacts edit form: unsaved edits', () => {
  test('an unsaved artifact edit raises the same discard prompt a title edit does', async () => {
    const page = await openBoard({ tasks: [{ id: 'task-dirty', title: 'Dirty links', lane: 'To Do', artifacts: [FIGMA] }] });
    await openForm(page, 'task-dirty', 'Dirty links');

    await page.getByTestId('artifact-add').click();
    const addInput = page.getByTestId('artifact-add-input');
    await expect(addInput).toBeFocused();
    await pasteInto(addInput, PASTED);
    await expect(page.getByTestId('artifact-row')).toHaveCount(2);

    await pressEscapeAtDocument(page);
    const prompt = page.getByTestId('task-detail-unsaved-confirm');
    await expect(prompt).toBeVisible({ timeout: 5000 });
    // A saveable form asks to save first; a title edit raises this same prompt.
    await expect(prompt.locator('h3')).toHaveText('Save changes before closing?');

    // Keep editing leaves the added row in the form.
    await prompt.getByRole('button', { name: 'Keep editing' }).click();
    await expect(prompt).toBeHidden();
    await expect(page.getByTestId('artifact-row')).toHaveCount(2);

    // Discard closes the window and saves nothing.
    await pressEscapeAtDocument(page);
    await prompt.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(dialog(page)).toHaveCount(0, { timeout: 8000 });
    await expect(chip(page, 'task-dirty')).toBeVisible();
  });

  test('Cancel discards an added artifact, so re-entering the form shows the saved list', async () => {
    // A running task opens on its header, so Cancel returns to the header and
    // the form can be entered again in the same window.
    const page = await openBoard({
      tasks: [{ id: 'task-cancel', title: 'Cancel links', lane: 'Code Review', artifacts: [FIGMA, MIRO], running: true }],
    });
    await card(page, 'task-cancel').getByText('Cancel links').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });

    await dialog(page).getByTestId('artifacts-view-toggle').click();
    const openEdit = async () => {
      await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
      await page.getByRole('menu').getByRole('button', { name: 'Edit' }).click();
      await expect(page.getByTestId('artifacts-field')).toBeVisible();
    };
    await openEdit();

    const rows = page.getByTestId('artifact-row');
    await expect(rows).toHaveCount(2);
    await openAddField(page);
    await pasteInto(page.getByTestId('artifact-add-input'), PASTED);
    await expect(rows).toHaveCount(3);

    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('artifacts-field')).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    // The view comes back over the body, and the unsaved row never reached the task.
    await expect(page.getByTestId('artifacts-view-link-card')).toHaveCount(2);

    await openEdit();
    // Over the form too, from its own title bar, and away again.
    await dialog(page).getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view-link-card')).toHaveCount(2);
    await dialog(page).getByTestId('artifacts-view-toggle').click();
    await expect(rows).toHaveCount(2);
  });
});

test.describe('Artifacts on the other surfaces', () => {
  test('a completed task shows its artifacts as a count in the header strip, and the count opens the Artifacts view', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-done', title: 'Finished links', lane: 'Done', artifacts: [FIGMA, MIRO, WIKI], archived: true }],
    });
    await page.locator('[data-swimlane-name="Done"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('Finished links').first().click();
    await expect(page.getByTestId('completed-task-view')).toBeVisible({ timeout: 5000 });

    const metric = page.getByTestId('completed-artifacts');
    await expect(metric).toBeVisible();
    await expect(metric).toHaveText('3');
    await expect(metric).toHaveAccessibleName('Artifacts');

    await metric.click();
    await expect(page.getByTestId('artifacts-view-link-card')).toHaveCount(3);
    // The view covers the strip that opened it, so the header holds the way back.
    await dialog(page).getByTestId('artifacts-view-toggle').click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(page.getByTestId('completed-task-view')).toBeVisible();

    // A narrow strip drops the count, so the actions menu's Show artifacts is the
    // way to the links that is always there.
    await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByTestId('kebab-toggle-artifacts').click();
    await expect(page.getByTestId('artifacts-view-link-card')).toHaveCount(3);
  });

  test('at the narrowest window the actions menu opens the Artifacts view, which lists the links', async () => {
    const longTitle = 'A task whose title is long enough to claim the header at the narrowest window the app allows';
    const page = await openBoard({
      tasks: [{ id: 'task-fold', title: longTitle, lane: 'Code Review', artifacts: [FIGMA, MIRO, WIKI], running: true }],
      viewport: { width: 900, height: 700 },
    });
    await card(page, 'task-fold').getByText(longTitle).first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });

    await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByTestId('kebab-toggle-artifacts').click();
    const links = page.getByTestId('artifacts-view-link-card');
    await expect(links).toHaveCount(3);
    await expect(page.locator(`[data-testid="artifacts-view-link-card"][data-artifact-url="${WIKI}"]`)).toBeVisible();
  });
});

// Task #1248: a session moved to another account published its canvas again under the same title.
// The menu listed two identical rows, the old one first, and the owner opened the one their
// account could not reach. What a user loses if this goes: rows that say nothing about which
// account opens each, or the newer copy listed second.
test.describe('Artifacts published from two accounts', () => {
  const OLD_CANVAS = 'https://claude.ai/artifact/Old0canvasAaaaaaaaaaaa';
  const NEW_CANVAS = 'https://claude.ai/artifact/New0canvasBbbbbbbbbbbb';
  const TITLE = 'PR #965 review: slash opening slot and Script import source';
  const ACCOUNT_CARDS = [{ agent: 'claude', accounts: [{ id: 'account-a', email: 'dev@example.com' }, { id: 'account-b', email: 'dev.second@example.com' }] }];
  const publishRow = (url: string, accountId: string, addedAt: string) => (
    { url, name: TITLE, name_from: 'publish', source: 'publish', added_at: addedAt, account_id: accountId }
  );

  test('the menu names each account under its link, newer publish first, and the edit form puts the link on the second line', async () => {
    test.setTimeout(45_000);
    const page = await openBoard({
      accountCards: ACCOUNT_CARDS,
      tasks: [
        {
          id: 'task-moved',
          title: 'Moved mid-work',
          lane: 'To Do',
          artifacts: [],
          artifactRows: [
            publishRow(OLD_CANVAS, 'account-a', '2026-11-29T17:08:20.000Z'),
            { url: FIGMA, name: null, source: 'user', added_at: '2026-11-29T17:10:00.000Z' },
            publishRow(NEW_CANVAS, 'account-b', '2026-11-29T17:12:16.000Z'),
          ],
        },
        {
          id: 'task-one-account',
          title: 'One account',
          lane: 'To Do',
          artifacts: [],
          artifactRows: [
            publishRow(OLD_CANVAS, 'account-a', '2026-11-29T17:08:20.000Z'),
            publishRow(NEW_CANVAS, 'account-a', '2026-11-29T17:12:16.000Z'),
          ],
        },
      ],
    });

    await test.step('the view lists the newer publish first, each with its account, and no tool column', async () => {
      await chip(page, 'task-moved').click();
      await page.getByTestId('task-card-artifacts-menu-edit').click();
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
      const rows = linkCards(page);
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0)).toHaveAttribute('data-artifact-url', NEW_CANVAS);
      await expect(rows.nth(1)).toHaveAttribute('data-artifact-url', OLD_CANVAS);
      await expect(rows.nth(0).getByTestId('artifact-row-account')).toContainText('dev.second@example.com');
      await expect(rows.nth(1).getByTestId('artifact-row-account')).toContainText('dev@example.com');
      // The link nobody published names no account, and no row spells its tool out or a place suffix.
      await expect(rows.nth(2).getByTestId('artifact-row-account')).toHaveCount(0);
      for (let index = 0; index < 3; index += 1) {
        await expect(rows.nth(index)).not.toContainText('Claude');
        await expect(rows.nth(index)).not.toContainText('(2)');
      }
      await closeWindow(page);
    });

    await test.step('a task whose links came from one account names none', async () => {
      await chip(page, 'task-one-account').click();
      await page.getByTestId('task-card-artifacts-menu-edit').click();
      await expect(linkCards(page)).toHaveCount(2);
      await expect(page.getByTestId('artifacts-view-overview').getByTestId('artifact-row-account')).toHaveCount(0);
      await closeWindow(page);
    });

    await test.step('the edit form shows the account, and the link under the name', async () => {
      await openForm(page, 'task-moved', 'Moved mid-work');
      const rows = page.getByTestId('artifact-row');
      await expect(rows).toHaveCount(3);
      const first = rows.nth(0);
      await expect(first).toHaveAttribute('data-artifact-url', NEW_CANVAS);
      await expect(first.getByTestId('artifact-row-account')).toContainText('dev.second@example.com');
      const nameBox = await first.getByTestId('artifact-name').boundingBox();
      const linkBox = await first.getByTestId('artifact-link').boundingBox();
      expect(nameBox && linkBox && linkBox.y > nameBox.y + nameBox.height / 2).toBe(true);
    });
  });

  // One boot for three reads: the removed-name fallback, a link-only row's account line in the edit
  // form, and the Artifacts view's link cards. Each step leaves nothing open for the next.
  test('a removed account keeps its name, a link-only row keeps its account line, and the Artifacts view names the accounts', async () => {
    test.setTimeout(45_000);
    const longTitle = 'A task whose title is long enough to claim the header at the narrowest window the app allows';
    const page = await openBoard({
      accountCards: ACCOUNT_CARDS,
      removedAccountNames: { 'account-gone': 'former@example.com' },
      tasks: [
        {
          id: 'task-removed',
          title: 'Account removed',
          lane: 'To Do',
          artifacts: [],
          artifactRows: [
            publishRow(OLD_CANVAS, 'account-gone', '2026-11-29T17:08:20.000Z'),
            publishRow(NEW_CANVAS, 'account-b', '2026-11-29T17:12:16.000Z'),
          ],
        },
        {
          id: 'task-link-only',
          title: 'Link only',
          lane: 'To Do',
          artifacts: [],
          artifactRows: [
            publishRow(OLD_CANVAS, 'account-a', '2026-11-29T17:08:20.000Z'),
            // A publish row with no name of its own: the row is its link, and the account line still follows it.
            { url: NEW_CANVAS, name: null, source: 'publish', added_at: '2026-11-29T17:12:16.000Z', account_id: 'account-b' },
          ],
        },
        {
          id: 'task-flyout',
          title: longTitle,
          lane: 'Code Review',
          artifacts: [],
          running: true,
          artifactRows: [
            publishRow(OLD_CANVAS, 'account-a', '2026-11-29T17:08:20.000Z'),
            publishRow(NEW_CANVAS, 'account-b', '2026-11-29T17:12:16.000Z'),
          ],
        },
      ],
    });

    await test.step('the view names an account that was removed from Settings by the name it had', async () => {
      await chip(page, 'task-removed').click();
      await page.getByTestId('task-card-artifacts-menu-edit').click();
      await expect(page.getByTestId('artifacts-view-overview')).toBeVisible();
      const rows = linkCards(page);
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toHaveAttribute('data-artifact-url', NEW_CANVAS);
      await expect(rows.nth(0).getByTestId('artifact-row-account')).toContainText('dev.second@example.com');
      await expect(rows.nth(1).getByTestId('artifact-row-account')).toContainText('former@example.com');
      await closeWindow(page);
    });

    await test.step('the edit form draws the account under a publish row that has no name', async () => {
      await openForm(page, 'task-link-only', 'Link only');
      const rows = page.getByTestId('artifact-row');
      await expect(rows).toHaveCount(2);
      const linkOnlyRow = page.locator(`[data-testid="artifact-row"][data-artifact-url="${NEW_CANVAS}"]`);
      await expect(linkOnlyRow.getByTestId('artifact-name')).toHaveCount(0);
      await expect(linkOnlyRow.getByTestId('artifact-link')).toBeVisible();
      await expect(linkOnlyRow.getByTestId('artifact-row-account')).toContainText('dev.second@example.com');
      // xterm-free edit form, but the dialog dismisses on a document-level Escape either way.
      await page.evaluate(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await dialog(page).waitFor({ state: 'hidden', timeout: 3000 });
    });

    await test.step('the Artifacts view names the account of each link', async () => {
      await card(page, 'task-flyout').getByText(longTitle).first().click();
      await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
      await dialog(page).getByTestId('artifacts-view-toggle').click();
      const rows = page.getByTestId('artifacts-view-link-card');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toHaveAttribute('data-artifact-url', NEW_CANVAS);
      await expect(rows.nth(0).getByTestId('artifact-row-account')).toContainText('dev.second@example.com');
      await expect(rows.nth(1).getByTestId('artifact-row-account')).toContainText('dev@example.com');
    });
  });
});

test.describe('Artifacts in the task window header', () => {
  test('the header has one artifacts control, and its view lists the links and hands the body back', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-header', title: 'Header links', lane: 'Code Review', artifacts: [FIGMA, MIRO, WIKI], running: true }],
    });
    await page.locator('[data-task-id="task-header"]').getByText('Header links').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });

    // The link menu the header used to carry is gone: the view is the one control.
    await expect(dialog(page).getByTestId('artifacts-button')).toHaveCount(0);
    const toggle = dialog(page).getByTestId('artifacts-view-toggle');
    await expect(toggle).toHaveAccessibleName('Toggle artifacts');

    await toggle.click();
    const links = page.getByTestId('artifacts-view-link-card');
    await expect(links).toHaveCount(3);
    await expect(links.nth(0)).toHaveAttribute('data-artifact-url', FIGMA);

    // The same control hands the body back.
    await toggle.click();
    await expect(page.getByTestId('artifacts-view')).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
  });
});
