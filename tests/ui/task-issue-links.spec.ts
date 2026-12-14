/**
 * UI tests for a task's linked issues (#1317): the pill on a board card's link row, the stacked
 * pill and its menu, the three Cards switches, the edit form's Issues field, and the task
 * window's issue items.
 *
 * The rules (what a link parses to, what a save does to the list, which titles get filled in)
 * are unit tests: issue-reference, issue-link-draft, issue-link-repository, resolve-issue-link
 * and issue-link-refresh. These pin what only a browser proves: the row's order and geometry, a
 * click on the pill opening a link and not the task, a menu that portals out of the card, a
 * refusal that keeps the typed text, and a Save that sends `issueLinkChanges`.
 *
 * What a user loses if this goes: a card whose links wander out of order or stack on top of each
 * other, a switch that hides the wrong kind, an issue lookup that eats what was typed, or an edit
 * that saves nothing.
 *
 * Each test launches its own page with its own seed, so none leans on another. A test that boots
 * a seed once and only reads or closes what it opens holds one test.step per case. Geometry is
 * asserted with a tolerance: font metrics and rounding differ between Windows and CI's Linux.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-issue-links';
const FIGMA = 'https://www.figma.com/design/AbC123xyz/My-File';

function issueLink(number: number, title: string | null = null) {
  return {
    url: `https://github.com/acme/web/issues/${number}`,
    tracker: 'github',
    issue_id: String(number),
    display_id: `#${number}`,
    repository: 'acme/web',
    title,
  };
}

interface SeedTask {
  id: string;
  title: string;
  lane: string;
  artifacts?: string[];
  issues?: Array<ReturnType<typeof issueLink>>;
  /** A running session, so the task window opens on its header and not the edit form. */
  running?: boolean;
  prNumber?: number;
  /** The task's own pull request URL, when it is not on github.com. Wins over prNumber's URL. */
  prUrl?: string;
  description?: string;
}

interface Seed {
  tasks: SeedTask[];
  config?: Record<string, unknown>;
  viewport?: { width: number; height: number };
}

function preConfigScript(seed: Seed): string {
  return `
    window.__mockPreConfigure(function (state) {
      var seed =${JSON.stringify(seed)};
      var timestamp = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Issue Links Test', path: '/mock/issue-links-test', github_url: null,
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
            shell: 'bash', cwd: '/mock/issue-links-test', startedAt: timestamp, exitCode: null,
          });
        }
        state.tasks.push({
          id: entry.id, display_id: index + 1, title: entry.title, description: entry.description || '',
          swimlane_id: laneIds[entry.lane], position: index, agent: 'claude', session_id: sessionId,
          worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
          created_at: timestamp, updated_at: timestamp,
          pr_number: entry.prNumber || null,
          pr_url: entry.prUrl || (entry.prNumber ? 'https://github.com/owner/repo/pull/' + entry.prNumber : null),
          artifacts: (entry.artifacts || []).map(function (url) {
            return { url: url, name: null, source: 'user', added_at: timestamp };
          }),
          issue_links: entry.issues || [],
        });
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

type TestWindow = Window & {
  __openedUrls?: string[];
  __mockResolveIssueLinkResult?: unknown;
  electronAPI: Window['electronAPI'] & { tasks: { __updateCalls?: Array<Record<string, unknown>> } };
};

/** Record what the app hands to the default browser. */
async function trackOpenExternal(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as TestWindow).__openedUrls = [];
    window.electronAPI.shell.openExternal = async (url: string) => {
      (window as unknown as TestWindow).__openedUrls?.push(url);
    };
  });
}

function openedUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as TestWindow).__openedUrls ?? []);
}

const card = (page: Page, taskId: string) => page.locator(`[data-task-id="${taskId}"]`);
const links = (page: Page, taskId: string) => card(page, taskId).getByTestId('task-card-links');
const issuePill = (page: Page, taskId: string) => card(page, taskId).getByTestId('task-card-issues');
const dialog = (page: Page) => page.getByTestId('task-detail-dialog');

test.describe('Issues on a board card', () => {
  test('with all three, issue and artifact share a 22px row and the PR takes the next, 6px apart; the issue pill shows its tracker and title', async () => {
    test.setTimeout(45_000);
    const page = await openBoard({
      tasks: [{
        id: 'task-all', title: 'All three kinds', lane: 'To Do',
        artifacts: [FIGMA], issues: [issueLink(7, 'Login fails on Safari')], prNumber: 42,
        description: 'Safari drops the session cookie after the redirect.',
      }],
    });
    const row = links(page, 'task-all');
    const artifacts = card(page, 'task-all').getByTestId('task-card-artifacts');
    const issue = issuePill(page, 'task-all');
    const pullRequest = card(page, 'task-all').getByTestId('task-card-pr-link');
    await expect(row).toBeVisible();
    await expect(artifacts).toBeVisible();
    await expect(issue).toBeVisible();
    await expect(pullRequest).toBeVisible();

    await test.step('issue then artifact on the first line, the PR alone on the second', async () => {
      const boxes = await page.evaluate(() => {
        const read = (testId: string) => {
          const box = (document.querySelector(`[data-task-id="task-all"] [data-testid="${testId}"]`) as HTMLElement).getBoundingClientRect();
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height };
        };
        return { artifacts: read('task-card-artifacts'), issue: read('task-card-issues'), pullRequest: read('task-card-pr-link') };
      });
      expect(boxes.issue.right).toBeLessThanOrEqual(boxes.artifacts.left + 1);
      // The issue and the artifact share a vertical centre.
      expect(Math.abs((boxes.issue.top + boxes.issue.height / 2) - (boxes.artifacts.top + boxes.artifacts.height / 2))).toBeLessThan(3);
      // The PR sits under both, from the issue's left edge to the artifact's right.
      expect(boxes.pullRequest.top).toBeGreaterThan(boxes.issue.bottom);
      expect(Math.abs(boxes.pullRequest.left - boxes.issue.left)).toBeLessThan(2);
      expect(Math.abs(boxes.pullRequest.right - boxes.artifacts.right)).toBeLessThan(2);
    });

    await test.step('every pill is about 22px tall and the gaps are about 6px, across and down', async () => {
      const measured = await page.evaluate(() => {
        const read = (testId: string) => (document.querySelector(`[data-task-id="task-all"] [data-testid="${testId}"]`) as HTMLElement).getBoundingClientRect();
        const artifactsBox = read('task-card-artifacts');
        const issueBox = read('task-card-issues');
        const pullRequestBox = read('task-card-pr-link');
        const rowElement = document.querySelector('[data-task-id="task-all"] [data-testid="task-card-links"]') as HTMLElement;
        return {
          heights: [artifactsBox.height, issueBox.height, pullRequestBox.height],
          issueToArtifact: artifactsBox.left - issueBox.right,
          firstLineToPullRequest: pullRequestBox.top - issueBox.bottom,
          declaredGap: parseFloat(getComputedStyle(rowElement).columnGap),
        };
      });
      for (const height of measured.heights) {
        expect(height).toBeGreaterThan(20);
        expect(height).toBeLessThan(25);
      }
      expect(measured.declaredGap).toBeGreaterThan(5);
      expect(measured.declaredGap).toBeLessThan(7);
      expect(Math.abs(measured.issueToArtifact - 6)).toBeLessThan(2.5);
      expect(Math.abs(measured.firstLineToPullRequest - 6)).toBeLessThan(2.5);
    });

    await test.step('the excerpt sits 6px under the link row, the gap the labels keep (#1349)', async () => {
      const gap = await page.evaluate(() => {
        const cardElement = document.querySelector('[data-task-id="task-all"]') as HTMLElement;
        const rowBottom = (cardElement.querySelector('[data-testid="task-card-links"]') as HTMLElement).getBoundingClientRect().bottom;
        const excerptTop = (cardElement.querySelector('[data-testid="task-card-description"]') as HTMLElement).getBoundingClientRect().top;
        return excerptTop - rowBottom;
      });
      // It was 4px, so the band stops short of it.
      expect(gap).toBeGreaterThan(5);
      expect(gap).toBeLessThan(7.5);
    });

    await test.step('the issue pill shows the tracker mark and the title, its id in the name, and no count', async () => {
      await expect(issue).toHaveText('Login fails on Safari');
      await expect(issue).toHaveAttribute('data-issue-tracker', 'github');
      await expect(issue).toHaveAttribute('data-issue-count', '1');
      await expect(issue.locator('svg')).toHaveCount(1);
      await expect(issue).toHaveAccessibleName('Open issue #7');
      await expect(row.locator('[data-stacked-pill]')).toHaveCount(0);
    });

    await test.step('the PR pill shows the glyph and #42, with no open-link icon', async () => {
      await expect(pullRequest).toHaveText('#42');
      await expect(pullRequest).toHaveAccessibleName('PR #42');
      await expect(pullRequest.locator('svg')).toHaveCount(1);
      await expect(pullRequest.locator('.lucide-external-link')).toHaveCount(0);
    });

    await test.step('the old count layout is gone', async () => {
      await expect(row.locator('[data-count-step]')).toHaveCount(0);
      await expect(artifacts).not.toContainText('artifact');
    });
  });

  test('a click on the issue pill opens the issue, not the task', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-one', title: 'One issue', lane: 'To Do', issues: [issueLink(7)] }],
    });
    await trackOpenExternal(page);
    await issuePill(page, 'task-one').click();
    await expect.poll(() => openedUrls(page)).toEqual([issueLink(7).url]);
    await expect(dialog(page)).toHaveCount(0);
  });

  test('two issues show one stacked pill with no count, and a click opens a menu of two rows', async () => {
    test.setTimeout(45_000);
    const page = await openBoard({
      tasks: [
        { id: 'task-two', title: 'Two issues', lane: 'To Do', artifacts: [FIGMA], issues: [issueLink(7), issueLink(8, 'Second issue')] },
        {
          id: 'task-long', title: 'Long first title', lane: 'To Do',
          issues: [issueLink(9, 'An issue title so long that it can never fit in half of a board card link row '.repeat(4)), issueLink(10, 'Other')],
        },
      ],
    });
    const pill = issuePill(page, 'task-two');
    const menuRows = page.getByTestId('task-card-issues-menu-row');
    await expect(pill).toBeVisible();

    await test.step('the issue stack and the artifact share the row as equal halves, 6px apart (#1349)', async () => {
      const measured = await page.evaluate(() => {
        const read = (testId: string) => (document.querySelector(`[data-task-id="task-two"] [data-testid="${testId}"]`) as HTMLElement).getBoundingClientRect();
        const issueBox = read('task-card-issues');
        const artifactBox = read('task-card-artifacts');
        return { issueWidth: issueBox.width, artifactWidth: artifactBox.width, gap: artifactBox.left - issueBox.right };
      });
      // The old wrapper reserved 4px past the stack: its half drew 4px narrower and the gap read 10px.
      expect(Math.abs(measured.issueWidth - measured.artifactWidth)).toBeLessThan(2);
      expect(Math.abs(measured.gap - 6)).toBeLessThan(2.5);
    });

    await test.step('a cut name keeps the chevron whole and inside the pill', async () => {
      const longPill = issuePill(page, 'task-long');
      await expect(longPill.locator('[data-stacked-pill]')).toHaveCount(1);
      const measured = await longPill.evaluate((pillElement) => {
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

    await test.step('one pill with a chevron inside it, showing the first issue and no count', async () => {
      // The first issue has no title, so the pill shows its id.
      await expect(pill.locator('[data-stacked-pill]')).toHaveCount(1);
      await expect(card(page, 'task-two').getByTestId('task-card-issues')).toHaveCount(1);
      await expect(pill).toHaveText('#7');
      await expect(pill).toHaveAttribute('data-issue-count', '2');
      await expect(pill).toHaveAccessibleName('2 issues');
    });

    await test.step('a click opens a menu outside the card, with a row per issue and the edit item', async () => {
      await pill.click();
      const menu = page.getByTestId('task-card-issues-menu');
      await expect(menu).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);
      // Portaled to the body, so a column or card never clips it.
      await expect(card(page, 'task-two').getByTestId('task-card-issues-menu')).toHaveCount(0);
      await expect(menuRows).toHaveCount(2);
      await expect(menuRows.nth(0)).toContainText('#7');
      await expect(menuRows.nth(1)).toContainText('#8');
      await expect(menuRows.nth(1)).toContainText('Second issue');
      await expect(page.getByTestId('task-card-issues-menu-edit')).toBeVisible();
    });

    await test.step('a menu row opens its issue and closes the menu', async () => {
      await trackOpenExternal(page);
      await menuRows.nth(1).click();
      await expect.poll(() => openedUrls(page)).toEqual([issueLink(8).url]);
      await expect(page.getByTestId('task-card-issues-menu')).toBeHidden();
      await expect(dialog(page)).toHaveCount(0);
    });

    await test.step('Escape closes the menu and leaves the task closed', async () => {
      await pill.click();
      await expect(page.getByTestId('task-card-issues-menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('task-card-issues-menu')).toBeHidden();
      await expect(dialog(page)).toHaveCount(0);
    });

    // The one keyboard check of LinkListMenu, which the completed strip's issues open too.
    await test.step('arrows wrap round the rows, and Enter opens a row, closes the menu and returns focus to the pill', async () => {
      await trackOpenExternal(page);
      await pill.focus();
      await page.keyboard.press('Enter');
      const menu = page.getByTestId('task-card-issues-menu');
      await expect(menu).toBeVisible();
      const items = menu.getByRole('menuitem');
      await expect(items.first()).toBeFocused();
      await page.keyboard.press('ArrowUp');
      await expect(items.last()).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(items.first()).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(items.nth(1)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(() => openedUrls(page)).toEqual([issueLink(8).url]);
      await expect(menu).toBeHidden();
      await expect(pill).toBeFocused();
    });
  });

  test('a task with no issues draws no issue pill, and a card with no links draws no row', async () => {
    const page = await openBoard({
      tasks: [
        { id: 'task-bare', title: 'No links at all', lane: 'To Do' },
        { id: 'task-art', title: 'Artifact only', lane: 'To Do', artifacts: [FIGMA] },
      ],
    });
    await expect(card(page, 'task-art')).toBeVisible();
    await expect(links(page, 'task-art')).toBeVisible();
    await expect(issuePill(page, 'task-art')).toHaveCount(0);
    await expect(card(page, 'task-bare')).toBeVisible();
    await expect(links(page, 'task-bare')).toHaveCount(0);
  });
});

test.describe('Cards switches for links', () => {
  test('each switch hides its own kind, and the row is gone when all three are off', async () => {
    test.setTimeout(60_000);
    const page = await openBoard({
      tasks: [{
        id: 'task-all', title: 'All three kinds', lane: 'To Do',
        artifacts: [FIGMA], issues: [issueLink(7)], prNumber: 42,
      }],
    });
    const artifacts = card(page, 'task-all').getByTestId('task-card-artifacts');
    const pullRequest = card(page, 'task-all').getByTestId('task-card-pr-link');
    await expect(artifacts).toBeVisible();
    await expect(issuePill(page, 'task-all')).toBeVisible();
    await expect(pullRequest).toBeVisible();

    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Task', exact: true }).click();
    const artifactsSwitch = page.getByTestId('setting-row-showTaskArtifacts');
    const issuesSwitch = page.getByTestId('setting-row-showTaskIssues');
    const pullRequestsSwitch = page.getByTestId('setting-row-showTaskPullRequests');
    for (const rowSwitch of [artifactsSwitch, issuesSwitch, pullRequestsSwitch]) {
      await expect(rowSwitch).toHaveAttribute('aria-checked', 'true');
    }

    await test.step('Artifacts off hides the artifact pill and keeps the issue and the PR', async () => {
      await artifactsSwitch.click();
      await expect(artifactsSwitch).toHaveAttribute('aria-checked', 'false');
      await expect(artifacts).toHaveCount(0);
      await expect(issuePill(page, 'task-all')).toBeVisible();
      await expect(pullRequest).toBeVisible();
    });

    await test.step('Issues off hides the issue pill and keeps the PR', async () => {
      await issuesSwitch.click();
      await expect(issuesSwitch).toHaveAttribute('aria-checked', 'false');
      await expect(issuePill(page, 'task-all')).toHaveCount(0);
      await expect(pullRequest).toBeVisible();
      await expect(links(page, 'task-all')).toBeVisible();
    });

    await test.step('Pull requests off removes the last pill, and with it the row', async () => {
      await pullRequestsSwitch.click();
      await expect(pullRequestsSwitch).toHaveAttribute('aria-checked', 'false');
      await expect(pullRequest).toHaveCount(0);
      await expect(links(page, 'task-all')).toHaveCount(0);
    });

    await test.step('turning one back on brings only its kind back', async () => {
      await issuesSwitch.click();
      await expect(issuesSwitch).toHaveAttribute('aria-checked', 'true');
      await expect(issuePill(page, 'task-all')).toBeVisible();
      await expect(artifacts).toHaveCount(0);
      await expect(pullRequest).toHaveCount(0);
    });
  });
});

test.describe('Editing issues', () => {
  test('Link issue refuses text and keeps it, adds a resolved issue, removes one, and Save sends issueLinkChanges', async () => {
    test.setTimeout(60_000);
    const page = await openBoard({
      // A PR of its own, so the field has one to refuse.
      tasks: [{ id: 'task-edit', title: 'Edit issues', lane: 'To Do', issues: [issueLink(7)], prNumber: 9 }],
    });
    await card(page, 'task-edit').getByText('Edit issues').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
    const field = page.getByTestId('issues-field');
    await expect(field).toBeVisible();
    const rows = page.getByTestId('issue-link-row');

    await test.step('the saved issue shows as a row, with its title still pending', async () => {
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('#7');
      await expect(rows.first().getByTestId('issue-link-title-pending')).toBeVisible();
    });

    await test.step('a refusal shows its message inline and keeps the typed text', async () => {
      await page.evaluate(() => {
        (window as unknown as TestWindow).__mockResolveIssueLinkResult = { ok: false, refusal: 'not-found', message: 'No such issue.' };
      });
      await page.getByTestId('issue-link-add').click();
      const addInput = page.getByTestId('issue-link-add-input');
      await expect(addInput).toBeFocused();
      await addInput.pressSequentially('#99');
      await addInput.press('Enter');
      await expect(field.getByText('That issue was not found.')).toBeVisible();
      await expect(addInput).toHaveValue('#99');
      await expect(rows).toHaveCount(1);
    });

    await test.step('a resolved issue is added as a row and the field empties', async () => {
      await page.evaluate(() => {
        (window as unknown as TestWindow).__mockResolveIssueLinkResult = undefined;
      });
      const addInput = page.getByTestId('issue-link-add-input');
      await addInput.fill('#12');
      await addInput.press('Enter');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText('#12');
      await expect(addInput).toHaveValue('');
      await expect(field.getByText('That issue was not found.')).toHaveCount(0);
    });

    await test.step('a pull request from another repository links as a row, like an issue (#1369)', async () => {
      const addInput = page.getByTestId('issue-link-add-input');
      await addInput.fill('https://github.com/microsoft/winget-pkgs/pull/474339');
      await addInput.press('Enter');
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(2)).toContainText('#474339');
      await expect(addInput).toHaveValue('');
      await rows.nth(2).getByTestId('issue-link-remove').click();
      await expect(rows).toHaveCount(2);
    });

    await test.step('the task own pull request is refused, since the card shows it already', async () => {
      const addInput = page.getByTestId('issue-link-add-input');
      // A remove closes the add box, so open it again.
      await page.getByTestId('issue-link-add').click();
      await expect(addInput).toBeFocused();
      await addInput.fill('https://github.com/owner/repo/pull/9');
      await addInput.press('Enter');
      await expect(field.getByText('That is this task\'s own pull request. It is on the card already.')).toBeVisible();
      await expect(addInput).toHaveValue('https://github.com/owner/repo/pull/9');
      await expect(rows).toHaveCount(2);
      await addInput.fill('');
      await addInput.press('Escape');
    });

    await test.step('removing the saved issue takes its row away', async () => {
      await rows.nth(0).getByTestId('issue-link-remove').click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('#12');
    });

    await test.step('Save sends the add and the removal, and the card shows the new issue', async () => {
      await dialog(page).getByRole('button', { name: 'Save' }).click();
      await expect(issuePill(page, 'task-edit')).toHaveText('#12');
      const sent = await page.evaluate(() => (window as unknown as TestWindow).electronAPI.tasks.__updateCalls ?? []);
      const withLinks = sent.filter((call) => call.issueLinkChanges !== undefined);
      expect(withLinks).toHaveLength(1);
      expect(withLinks[0].issueLinkChanges).toEqual({
        add: [expect.objectContaining({ url: issueLink(12).url, tracker: 'github', display_id: '#12' })],
        remove: [issueLink(7).url],
      });
    });
  });

  test('a Bitbucket pull request links as a row, and the task own one is refused in any casing (#1369)', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-bitbucket', title: 'Bitbucket links', lane: 'To Do', prUrl: 'https://bitbucket.org/acme/web/pull-requests/7' }],
    });
    await card(page, 'task-bitbucket').getByText('Bitbucket links').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
    const field = page.getByTestId('issues-field');
    await expect(field).toBeVisible();
    const rows = page.getByTestId('issue-link-row');
    await page.getByTestId('issue-link-add').click();
    const addInput = page.getByTestId('issue-link-add-input');
    await expect(addInput).toBeFocused();

    await test.step('the own pull request, pasted with www, other casing and a sub-page, is refused', async () => {
      const pasted = 'https://www.bitbucket.org/Acme/Web/pull-requests/7/diff';
      await addInput.fill(pasted);
      await addInput.press('Enter');
      await expect(page.getByTestId('issue-link-error')).toContainText('That is this task\'s own pull request. It is on the card already.');
      await expect(addInput).toHaveValue(pasted);
      await expect(rows).toHaveCount(0);
    });

    await test.step('another Bitbucket pull request is added as a row', async () => {
      await addInput.fill('https://bitbucket.org/acme/api/pull-requests/3');
      await addInput.press('Enter');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('#3');
      await expect(addInput).toHaveValue('');
      await expect(page.getByTestId('issue-link-error')).toHaveCount(0);
    });
  });

  test('Save pressed while a lookup is still out waits for it and sends the issue it found', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-pending', title: 'Pending lookup', lane: 'To Do', issues: [] }],
    });
    await card(page, 'task-pending').getByText('Pending lookup').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
    // Hold the lookup open until the test lets it go.
    await page.evaluate(() => {
      const testWindow = window as unknown as TestWindow & { __releaseIssueLookup?: () => void };
      testWindow.__mockResolveIssueLinkResult = () => new Promise((resolve) => {
        testWindow.__releaseIssueLookup = () => resolve({
          ok: true,
          link: {
            url: 'https://github.com/acme/web/issues/12', tracker: 'github', issue_id: '12',
            display_id: '#12', repository: 'acme/web', title: 'Held lookup',
          },
        });
      });
    });
    await page.getByTestId('issue-link-add').click();
    const addInput = page.getByTestId('issue-link-add-input');
    await addInput.fill('#12');
    await addInput.press('Enter');
    await expect(page.getByTestId('issue-link-resolving')).toBeVisible();

    await dialog(page).getByRole('button', { name: 'Save' }).click();
    await page.evaluate(() => {
      (window as unknown as { __releaseIssueLookup?: () => void }).__releaseIssueLookup?.();
    });

    // The lookup found a title, so the pill shows it in place of the id.
    await expect(issuePill(page, 'task-pending')).toHaveText('Held lookup');
    const sent = await page.evaluate(() => (window as unknown as TestWindow).electronAPI.tasks.__updateCalls ?? []);
    const withLinks = sent.filter((call) => call.issueLinkChanges !== undefined);
    expect(withLinks).toHaveLength(1);
    expect(withLinks[0].issueLinkChanges).toEqual({
      add: [expect.objectContaining({ url: 'https://github.com/acme/web/issues/12', display_id: '#12' })],
    });
  });

  test('an unsaved issue edit that is taken back sends no issueLinkChanges', async () => {
    const page = await openBoard({
      tasks: [{ id: 'task-noop', title: 'No change', lane: 'To Do', issues: [issueLink(7)] }],
    });
    await card(page, 'task-noop').getByText('No change').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
    const rows = page.getByTestId('issue-link-row');
    await rows.first().getByTestId('issue-link-remove').click();
    await expect(rows).toHaveCount(0);
    await page.getByTestId('issue-link-add').click();
    const addInput = page.getByTestId('issue-link-add-input');
    await addInput.fill('#7');
    await addInput.press('Enter');
    // Linking the removed issue again undoes the removal instead of adding a second copy.
    await expect(rows).toHaveCount(1);
    await addInput.press('Escape');

    await dialog(page).getByRole('button', { name: 'Save' }).click();
    await expect(dialog(page)).toHaveCount(0, { timeout: 8000 });
    const sent = await page.evaluate(() => (window as unknown as TestWindow).electronAPI.tasks.__updateCalls ?? []);
    for (const call of sent) {
      const changes = call.issueLinkChanges as { add?: unknown[]; remove?: unknown[] } | undefined;
      expect((changes?.add?.length ?? 0) + (changes?.remove?.length ?? 0)).toBe(0);
    }
  });
});

test.describe('Issues in the task window', () => {
  test('the header button and the actions menu offer Link issue... then Open issue #n, and Open issue opens it', async () => {
    test.setTimeout(60_000);
    const page = await openBoard({
      tasks: [{ id: 'task-window', title: 'Window issues', lane: 'Code Review', issues: [issueLink(7)], running: true }],
    });
    await card(page, 'task-window').getByText('Window issues').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });

    await test.step('the header button names the issue', async () => {
      await expect(dialog(page).getByTestId('issues-button')).toBeVisible();
      await expect(dialog(page).getByTestId('issues-button')).toHaveAccessibleName('Open issue #7');
    });

    await test.step('the actions menu lists Link issue... first, then Open issue #7', async () => {
      await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
      const linkItem = page.getByTestId('kebab-link-issue');
      const openItem = page.getByTestId('kebab-open-issue');
      await expect(linkItem).toBeVisible();
      await expect(openItem).toBeVisible();
      await expect(linkItem).toContainText('Link issue...');
      await expect(openItem).toContainText('Open issue #7');
      const [linkBox, openBox] = await Promise.all([linkItem.boundingBox(), openItem.boundingBox()]);
      expect(linkBox && openBox && linkBox.y < openBox.y).toBe(true);

      await trackOpenExternal(page);
      await openItem.click();
      await expect.poll(() => openedUrls(page)).toEqual([issueLink(7).url]);
    });

    await test.step('Link issue... opens the edit form on the Issues field with its input up', async () => {
      await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
      await page.getByTestId('kebab-link-issue').click();
      await expect(page.getByTestId('issues-field')).toBeVisible();
      await expect(page.getByTestId('issue-link-add-input')).toBeFocused();
    });
  });

  test('with several issues the actions menu holds an Issues flyout of rows', async () => {
    test.setTimeout(60_000);
    const page = await openBoard({
      tasks: [{
        id: 'task-many', title: 'Many window issues', lane: 'Code Review',
        issues: [issueLink(7), issueLink(8, 'Second')], running: true,
      }],
    });
    await card(page, 'task-many').getByText('Many window issues').first().click();
    await dialog(page).waitFor({ state: 'visible', timeout: 5000 });
    await dialog(page).getByRole('button', { name: 'Actions', exact: true }).click();
    await expect(page.getByTestId('kebab-link-issue')).toBeVisible();
    await expect(page.getByTestId('kebab-open-issue')).toHaveCount(0);
    // Hover opens the flyout: a click races the pointer's own enter and toggles it shut again.
    await page.getByTestId('kebab-issues-button').hover();
    const flyout = page.getByTestId('kebab-issues-flyout');
    await expect(flyout).toBeVisible();
    await expect(flyout.locator('[data-issue-url]')).toHaveCount(2);
  });
});
