/**
 * UI tests for how a board card's issue, artifact and PR pills fill the link row (#1330, #1342).
 *
 * The order is issue, artifact, PR. The pills on a row share it equally, at most two to a row, so
 * a card with all three puts the PR on a second row of its own. A pill centers its content when it
 * fits and starts it at the left, cut at the right edge, when it does not. Which form the PR pill
 * shows is measured in the browser (`choosePrPillForm` is unit-tested in pr-pill-fit.test.ts), so
 * only a real layout proves the shares, the wrap, the alignment and that no form overflows its pill.
 *
 * What a user loses if this goes: halves that drift apart, a PR squeezed beside an artifact, a
 * short name stuck at the left of an empty pill, a long one cut in the middle of the pill, the PR's
 * number sitting higher than the text beside it, or a state word cut off mid-letter at a narrow
 * column or in a longer language.
 *
 * Two boots, English and Russian (the longest language measured for the toolbar), since the
 * language is set at boot. Each Column width is a step, set through the config store. Geometry is
 * asserted with a tolerance: font metrics and rounding differ between Windows and CI's Linux.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-link-row-fit';
const FIGMA = 'https://www.figma.com/design/AbC123xyz/My-File';
const LONG_TITLE = 'The Knowledge Graph index kept restarting on a Mac while Kangentic was in the background';

interface SeedTask {
  id: string;
  artifacts?: string[];
  /** The name every artifact on the task carries; unset leaves it for the pill to derive from the URL. */
  artifactName?: string;
  issueNumber?: number;
  issueTitle?: string;
  prNumber?: number;
  prState?: string;
  readiness?: string;
}

const TASKS: SeedTask[] = [
  { id: 'task-halves', issueNumber: 7, issueTitle: 'Login', prNumber: 301, prState: 'open', readiness: 'ready' },
  { id: 'task-pr-only', prNumber: 302, prState: 'open', readiness: 'failing' },
  // No title yet: the pill shows the id, which fits, so it centers.
  { id: 'task-issue-only', issueNumber: 8 },
  { id: 'task-issue-long', issueNumber: 11, issueTitle: LONG_TITLE },
  { id: 'task-art-pr', artifacts: [FIGMA], prNumber: 303, prState: 'open', readiness: 'conflicting' },
  { id: 'task-art-all', artifacts: [FIGMA], issueNumber: 9, issueTitle: 'Login', prNumber: 304, prState: 'open', readiness: 'running' },
  { id: 'task-halves-long', issueNumber: 10, prNumber: 306, prState: 'open', readiness: 'conflicting' },
  // A PR linked before state tracking: a number, no state, so no icon and no word to show.
  { id: 'task-untracked', prNumber: 305 },
  // A short artifact name fits its pill and centers; a very long one is cut at the right.
  { id: 'task-art-short', artifacts: [FIGMA], artifactName: 'Spec' },
  { id: 'task-art-long', artifacts: [FIGMA], artifactName: `${LONG_TITLE} ${LONG_TITLE}` },
  // An EMPTY title (not a missing one) falls back to the id too.
  { id: 'task-issue-empty-title', issueNumber: 13, issueTitle: '' },
];

function preConfigScript(locale: string): string {
  return `
    window.__mockPreConfigure(function (state) {
      var tasks = ${JSON.stringify(TASKS)};
      var timestamp = new Date().toISOString();
      state.config.displayLanguage = ${JSON.stringify(locale)};
      state.config.hasAnsweredLanguageSuggestion = true;
      state.projects.push({
        id: '${PROJECT_ID}', name: 'Link Row Fit', path: '/mock/link-row-fit', github_url: null,
        default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
      });
      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
      });
      tasks.forEach(function (entry, index) {
        state.tasks.push({
          id: entry.id, display_id: index + 1, title: 'Card ' + entry.id, description: '',
          swimlane_id: laneIds['To Do'], position: index, agent: 'claude', session_id: null,
          worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
          created_at: timestamp, updated_at: timestamp,
          pr_number: entry.prNumber || null,
          pr_url: entry.prNumber ? 'https://github.com/owner/repo/pull/' + entry.prNumber : null,
          pr_state: entry.prState || null,
          pr_merge_readiness: entry.readiness || null,
          artifacts: (entry.artifacts || []).map(function (url) {
            return { url: url, name: entry.artifactName || null, source: 'user', added_at: timestamp };
          }),
          issue_links: entry.issueNumber ? [{
            url: 'https://github.com/acme/web/issues/' + entry.issueNumber, tracker: 'github',
            issue_id: String(entry.issueNumber), display_id: '#' + entry.issueNumber, repository: 'acme/web',
            title: entry.issueTitle === undefined ? null : entry.issueTitle,
          }] : [],
        });
      });
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

const browsers: Browser[] = [];

async function openBoard(locale: string): Promise<Page> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript(locale));
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(locale);
  await expect(page.locator('[data-task-id="task-art-all"] [data-testid="task-card-pr-link"]')).toBeVisible({ timeout: 10000 });
  return page;
}

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

type ConfigWindow = Window & {
  __zustandStores: { config: { getState: () => { updateConfig: (partial: Record<string, string>) => Promise<void> } } };
};

async function setColumnWidth(page: Page, columnWidth: string): Promise<void> {
  await page.evaluate((width) => (window as unknown as ConfigWindow).__zustandStores.config.getState().updateConfig({ columnWidth: width }), columnWidth);
}

interface Box { left: number; right: number; top: number; bottom: number; width: number }

/** The row and each pill on a card, read in one pass, with whether any pill's content overflows it. */
function measureCard(page: Page, taskId: string) {
  return page.evaluate((id) => {
    const cardElement = document.querySelector(`[data-task-id="${id}"]`) as HTMLElement;
    const box = (element: Element | null): Box | null => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
    };
    const pill = (testId: string) => cardElement.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
    const pills = ['task-card-issues', 'task-card-artifacts', 'task-card-pr-link'].map(pill).filter((element): element is HTMLElement => element !== null);
    // How far the pill's content sits from each of its edges, and whether its name is cut.
    const content = (element: HTMLElement | null) => {
      if (!element) return null;
      const children = [...element.children].filter((child) => child.getBoundingClientRect().width > 0);
      const outer = element.getBoundingClientRect();
      const first = children[0].getBoundingClientRect();
      const last = children[children.length - 1].getBoundingClientRect();
      const name = element.querySelector<HTMLElement>(':scope > span.truncate');
      return {
        left: first.left - outer.left,
        right: outer.right - last.right,
        paddingLeft: parseFloat(getComputedStyle(element).paddingLeft),
        cut: name ? name.scrollWidth > name.clientWidth + 1 : false,
      };
    };
    // The text a pill leads with: the issue's or artifact's name, the PR's number.
    const leadText = (element: HTMLElement | null) => box(element?.querySelector(':scope > span') ?? null);
    // The lane's scroller: the measuring copies must add no horizontal overflow to it.
    let scroller: HTMLElement | null = cardElement.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return {
      laneOverflowsSideways: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
      row: box(cardElement.querySelector('[data-testid="task-card-links"]')),
      artifacts: box(pill('task-card-artifacts')),
      issue: box(pill('task-card-issues')),
      pullRequest: box(pill('task-card-pr-link')),
      pullRequestContent: content(pill('task-card-pr-link')),
      issueContent: content(pill('task-card-issues')),
      artifactsContent: content(pill('task-card-artifacts')),
      // The PR state word's own box, when the pill shows it: the 11px span after the rule.
      pullRequestWord: box(pill('task-card-pr-link')?.querySelector(':scope > span.text-\\[11px\\]') ?? null),
      issueText: leadText(pill('task-card-issues')),
      pullRequestText: leadText(pill('task-card-pr-link')),
      overflowing: pills.filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.dataset.testid),
    };
  }, taskId);
}

/**
 * What is wrong with the fit across every card: a pill whose content overflows
 * it, or a lane that scrolls sideways. Empty once the layout has settled.
 */
async function fitProblems(page: Page): Promise<string[]> {
  const problems: string[] = [];
  for (const { id } of TASKS) {
    const measured = await measureCard(page, id);
    for (const testId of measured.overflowing) problems.push(`${id}: ${testId} overflows`);
    if (measured.laneOverflowsSideways) problems.push(`${id}: lane scrolls sideways`);
  }
  return problems;
}

const WIDTH_CASES: Array<{ columnWidth: string; viewport?: { width: number; height: number } }> = [
  { columnWidth: 'narrow' },
  { columnWidth: 'default' },
  { columnWidth: 'wide' },
  // 10 columns at 900px: Fill cannot share the row, so each sits at its 200px floor.
  { columnWidth: 'fill', viewport: { width: 900, height: 700 } },
];

/** Sets a Column width and waits for every card to settle: the PR pill re-chooses its form in a ResizeObserver callback, a frame or more after the column resizes. */
async function settleAt(page: Page, columnWidth: string, viewport?: { width: number; height: number }): Promise<void> {
  if (viewport) await page.setViewportSize(viewport);
  await setColumnWidth(page, columnWidth);
  await expect.poll(() => fitProblems(page), { message: 'every pill fits its row' }).toEqual([]);
}

/** Two boxes split their row: equal widths, end to end. */
function expectHalves(first: Box | null, second: Box | null, row: Box | null, label: string): void {
  expect(Math.abs((first?.width ?? 0) - (second?.width ?? -10)), `${label}: equal halves`).toBeLessThan(2);
  expect(Math.abs((second?.right ?? 0) - (first?.left ?? 0) - (row?.width ?? 0)), `${label}: halves span the row`).toBeLessThan(2);
}

test('the link row shares its width equally, centers what fits and cuts what does not, at every column width', async () => {
  test.setTimeout(60_000);
  const page = await openBoard('en');

  const rowWidths = new Map<string, number>();
  for (const { columnWidth, viewport } of WIDTH_CASES) {
    await test.step(`${columnWidth} columns`, async () => {
      await settleAt(page, columnWidth, viewport);

      const halves = await measureCard(page, 'task-halves');
      expectHalves(halves.issue, halves.pullRequest, halves.row, 'issue and PR');
      // The PR's number sits on the same lines as the issue's title beside it: the
      // number is not trimmed to its cap height while the title is not.
      expect(Math.abs((halves.issueText?.top ?? 0) - (halves.pullRequestText?.top ?? 99))).toBeLessThan(1);
      expect(Math.abs((halves.issueText?.bottom ?? 0) - (halves.pullRequestText?.bottom ?? 99))).toBeLessThan(1);

      const besideArtifact = await measureCard(page, 'task-art-pr');
      expectHalves(besideArtifact.artifacts, besideArtifact.pullRequest, besideArtifact.row, 'artifact and PR');

      // All three: issue then artifact on the first line, the PR alone on the second.
      const all = await measureCard(page, 'task-art-all');
      expect(all.issue?.right ?? 0).toBeLessThanOrEqual((all.artifacts?.left ?? 0) + 1);
      expectHalves(all.issue, all.artifacts, all.row, 'issue and artifact');
      expect(all.pullRequest?.top ?? 0).toBeGreaterThan(all.issue?.bottom ?? 0);
      expect(Math.abs((all.pullRequest?.width ?? 0) - (all.row?.width ?? 0))).toBeLessThan(2);

      const pullRequestOnly = await measureCard(page, 'task-pr-only');
      rowWidths.set(columnWidth, pullRequestOnly.row?.width ?? 0);
      expect(Math.abs((pullRequestOnly.pullRequest?.width ?? 0) - (pullRequestOnly.row?.width ?? 0))).toBeLessThan(2);
      const pullRequestContent = pullRequestOnly.pullRequestContent;
      expect(Math.abs((pullRequestContent?.left ?? 0) - (pullRequestContent?.right ?? 99))).toBeLessThan(3);

      // An id that fits is centered.
      const issueOnly = await measureCard(page, 'task-issue-only');
      expect(Math.abs((issueOnly.issue?.width ?? 0) - (issueOnly.row?.width ?? 0))).toBeLessThan(2);
      expect(issueOnly.issueContent?.cut).toBe(false);
      expect(Math.abs((issueOnly.issueContent?.left ?? 0) - (issueOnly.issueContent?.right ?? 99))).toBeLessThan(3);
      await expect(page.locator('[data-task-id="task-issue-only"] [data-testid="task-card-issues"]')).toHaveText('#8');

      // A title too long for the row is cut at the right and starts at the pill's left padding.
      const issueLong = await measureCard(page, 'task-issue-long');
      expect(issueLong.issueContent?.cut).toBe(true);
      expect(Math.abs((issueLong.issueContent?.left ?? 99) - (issueLong.issueContent?.paddingLeft ?? 0))).toBeLessThan(1);

      // An empty title falls back to the id, as a missing one does.
      await expect(page.locator('[data-task-id="task-issue-empty-title"] [data-testid="task-card-issues"]')).toHaveText('#13');

      // An artifact name that fits is centered; one too long is cut at the right from the pill's left padding.
      const artifactShort = await measureCard(page, 'task-art-short');
      expect(artifactShort.artifactsContent?.cut).toBe(false);
      expect(Math.abs((artifactShort.artifactsContent?.left ?? 0) - (artifactShort.artifactsContent?.right ?? 99))).toBeLessThan(3);
      const artifactLong = await measureCard(page, 'task-art-long');
      expect(artifactLong.artifactsContent?.cut).toBe(true);
      expect(Math.abs((artifactLong.artifactsContent?.left ?? 99) - (artifactLong.artifactsContent?.paddingLeft ?? 0))).toBeLessThan(1);

      // A PR whose state was never tracked has no icon and no word: the number alone, no rule.
      const untracked = page.locator('[data-task-id="task-untracked"] [data-testid="task-card-pr-link"]');
      await expect(untracked).toHaveAttribute('data-pr-form', 'bare');
      await expect(untracked).toHaveText('#305');
      await expect(untracked.locator('svg')).toHaveCount(1);
    });
  }

  // The steps really changed the column: a vacuous step would measure one width four times.
  expect(rowWidths.get('wide') ?? 0).toBeGreaterThan((rowWidths.get('narrow') ?? 0) + 50);

  await test.step('an issue joining a card with an artifact and a PR moves the PR to its own row, and leaving gives the halves back', async () => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await settleAt(page, 'narrow');
    const setIssue = (withIssue: boolean) => page.evaluate((add) => {
      type BoardWindow = Window & { __zustandStores: { board: { getState: () => { tasks: Array<{ id: string; issue_links?: unknown[] }> }; setState: (partial: { tasks: unknown[] }) => void } } };
      const board = (window as unknown as BoardWindow).__zustandStores.board;
      const issue = { url: 'https://github.com/acme/web/issues/12', tracker: 'github', issue_id: '12', display_id: '#12', repository: 'acme/web', title: 'Joined' };
      board.setState({
        tasks: board.getState().tasks.map((task) => (task.id === 'task-art-pr' ? { ...task, issue_links: add ? [issue] : [] } : task)),
      });
    }, withIssue);

    await setIssue(true);
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-issues"]')).toBeVisible();
    await expect.poll(async () => {
      const measured = await measureCard(page, 'task-art-pr');
      return (measured.pullRequest?.top ?? 0) > (measured.artifacts?.bottom ?? 0);
    }, { message: 'the PR wrapped to its own row' }).toBe(true);
    // From the full width the PR has room for more than it had in a half.
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-pr-link"]')).not.toHaveAttribute('data-pr-form', 'bare');

    await setIssue(false);
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-issues"]')).toHaveCount(0);
    await expect.poll(async () => {
      const measured = await measureCard(page, 'task-art-pr');
      return Math.abs((measured.pullRequest?.top ?? 0) - (measured.artifacts?.top ?? 99)) < 1;
    }, { message: 'the PR is back beside the artifact' }).toBe(true);
  });

  await test.step('on a wide card a PR shows its state word, alone or beside an artifact', async () => {
    await settleAt(page, 'wide');
    await expect(page.locator('[data-task-id="task-pr-only"] [data-testid="task-card-pr-link"]')).toHaveAttribute('data-pr-form', 'word');
    await expect(page.locator('[data-task-id="task-pr-only"] [data-testid="task-card-pr-link"]')).toHaveText(/Checks$/);
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-pr-link"]')).toHaveAttribute('data-pr-form', 'word');

    // The state word is not trimmed to its cap height. A trim shrinks the box about its own center, so the
    // centers line up either way (measured: no signal there). The box height shows it: a trimmed 11px word
    // is a cap height tall (about 8px), an untrimmed one a full line, at least its font size.
    const withWord = await measureCard(page, 'task-pr-only');
    expect(withWord.pullRequestWord, 'the word span was found').not.toBeNull();
    const wordHeight = (withWord.pullRequestWord?.bottom ?? 0) - (withWord.pullRequestWord?.top ?? 0);
    expect(wordHeight).toBeGreaterThanOrEqual(11);
  });
});

test('in Russian, a longer state word falls back to the icon instead of overflowing its pill', async () => {
  test.setTimeout(60_000);
  const page = await openBoard('ru');
  const pullRequestOnly = page.locator('[data-task-id="task-pr-only"] [data-testid="task-card-pr-link"]');

  for (const { columnWidth, viewport } of WIDTH_CASES) {
    await test.step(`${columnWidth} columns`, async () => {
      await settleAt(page, columnWidth, viewport);
      // Whatever form fits, a word that shows is the translated one, whole.
      if (await pullRequestOnly.getAttribute('data-pr-form') === 'word') {
        await expect(pullRequestOnly).not.toHaveText(/Checks$/);
      }
      // Half a row holds the longest Russian word ("Конфликты") only at Wide. Measured
      // at 1920px: the word form is 139px, the half slot 98 (Narrow), 122 (Default)
      // and 170 (Wide), and the icon form is 72px. So the word falls back to the icon
      // below Wide, with about 17px or more to spare either way.
      const halvesLong = page.locator('[data-task-id="task-halves-long"] [data-testid="task-card-pr-link"]');
      if (columnWidth === 'wide') {
        await expect(halvesLong).toHaveAttribute('data-pr-form', 'word');
        await expect(halvesLong).toHaveText(/Конфликты$/);
      } else {
        await expect(halvesLong).toHaveAttribute('data-pr-form', 'icon');
        await expect(halvesLong).not.toHaveText(/Конфликты/);
      }
    });
  }

  await test.step('a PR alone on a wide card still shows its word, in Russian', async () => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await settleAt(page, 'wide');
    await expect(pullRequestOnly).toHaveAttribute('data-pr-form', 'word');
    await expect(pullRequestOnly).not.toHaveText(/Checks$/);
  });
});
