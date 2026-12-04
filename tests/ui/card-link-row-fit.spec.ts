/**
 * UI tests for how a board card's issue and PR pills fill the link row (#1330).
 *
 * Without an artifact the issue and PR split the row in equal halves, or one of them takes it all
 * with its content centered. Beside an artifact they keep their own width and the artifact takes
 * the rest, and the PR pill never shows its state word there. Which form the PR pill shows is
 * measured in the browser (`choosePrPillForm` is unit-tested in pr-pill-fit.test.ts), so only a
 * real layout proves the slots, the halves and that no form overflows its pill.
 *
 * What a user loses if this goes: pills that bunch on the right of an empty row, halves that drift
 * apart, or a state word cut off mid-letter at a narrow column.
 *
 * One boot; each Column width is a step, set through the config store. Geometry is asserted with a
 * tolerance: font metrics and rounding differ between Windows and CI's Linux.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-link-row-fit';
const FIGMA = 'https://www.figma.com/design/AbC123xyz/My-File';

interface SeedTask {
  id: string;
  artifacts?: string[];
  issueNumber?: number;
  prNumber?: number;
  prState?: string;
  readiness?: string;
}

const TASKS: SeedTask[] = [
  { id: 'task-halves', issueNumber: 7, prNumber: 301, prState: 'open', readiness: 'ready' },
  { id: 'task-pr-only', prNumber: 302, prState: 'open', readiness: 'failing' },
  { id: 'task-issue-only', issueNumber: 8 },
  { id: 'task-art-pr', artifacts: [FIGMA], prNumber: 303, prState: 'open', readiness: 'conflicting' },
  { id: 'task-art-all', artifacts: [FIGMA], issueNumber: 9, prNumber: 304, prState: 'open', readiness: 'running' },
];

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var tasks = ${JSON.stringify(TASKS)};
    var figma = ${JSON.stringify(FIGMA)};
    var timestamp = new Date().toISOString();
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
          return { url: url, name: null, source: 'user', added_at: timestamp };
        }),
        issue_links: entry.issueNumber ? [{
          url: 'https://github.com/acme/web/issues/' + entry.issueNumber, tracker: 'github',
          issue_id: String(entry.issueNumber), display_id: '#' + entry.issueNumber, repository: 'acme/web', title: null,
        }] : [],
      });
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let browser: Browser;
let page: Page;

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
});

test.afterAll(async () => {
  await browser?.close();
});

type ConfigWindow = Window & {
  __zustandStores: { config: { getState: () => { updateConfig: (partial: Record<string, string>) => Promise<void> } } };
};

async function setColumnWidth(columnWidth: string): Promise<void> {
  await page.evaluate((width) => (window as unknown as ConfigWindow).__zustandStores.config.getState().updateConfig({ columnWidth: width }), columnWidth);
}

interface Box { left: number; right: number; width: number }

/** The row and each pill on a card, read in one pass, with whether any pill's content overflows it. */
function measureCard(taskId: string) {
  return page.evaluate((id) => {
    const cardElement = document.querySelector(`[data-task-id="${id}"]`) as HTMLElement;
    const box = (element: Element | null): Box | null => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width };
    };
    const pill = (testId: string) => cardElement.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
    const pills = ['task-card-artifacts', 'task-card-issues', 'task-card-pr-link'].map(pill).filter((element): element is HTMLElement => element !== null);
    // How far the pill's content sits from each of its edges, for the centering check.
    const contentInset = (element: HTMLElement | null) => {
      if (!element) return null;
      const children = [...element.children].filter((child) => child.getBoundingClientRect().width > 0);
      const outer = element.getBoundingClientRect();
      const first = children[0].getBoundingClientRect();
      const last = children[children.length - 1].getBoundingClientRect();
      return { left: first.left - outer.left, right: outer.right - last.right };
    };
    const artifactPill = pill('task-card-artifacts');
    const artifactStyle = artifactPill ? getComputedStyle(artifactPill) : null;
    const artifactLogo = artifactPill?.querySelector('svg');
    // The lane's scroller: the measuring copies must add no horizontal overflow to it.
    let scroller: HTMLElement | null = cardElement.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return {
      laneOverflowsSideways: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
      row: box(cardElement.querySelector('[data-testid="task-card-links"]')),
      artifactLogoOnly: artifactStyle && artifactLogo
        ? parseFloat(artifactStyle.paddingLeft) + parseFloat(artifactStyle.paddingRight) + Number(artifactLogo.getAttribute('width'))
        : null,
      artifacts: box(pill('task-card-artifacts')),
      issue: box(pill('task-card-issues')),
      pullRequest: box(pill('task-card-pr-link')),
      pullRequestForm: pill('task-card-pr-link')?.getAttribute('data-pr-form') ?? null,
      pullRequestInset: contentInset(pill('task-card-pr-link')),
      issueInset: contentInset(pill('task-card-issues')),
      overflowing: pills.filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.dataset.testid),
    };
  }, taskId);
}

test('the issue and PR pills fill the link row at every column width', async () => {
  test.setTimeout(60_000);
  await expect(page.locator('[data-task-id="task-art-all"] [data-testid="task-card-pr-link"]')).toBeVisible({ timeout: 10000 });

  const cases: Array<{ columnWidth: string; viewport?: { width: number; height: number } }> = [
    { columnWidth: 'narrow' },
    { columnWidth: 'default' },
    { columnWidth: 'wide' },
    // 10 columns at 900px: Fill cannot share the row, so each sits at its 200px floor.
    { columnWidth: 'fill', viewport: { width: 900, height: 700 } },
  ];

  const rowWidths = new Map<string, number>();
  for (const { columnWidth, viewport } of cases) {
    await test.step(`${columnWidth} columns`, async () => {
      if (viewport) await page.setViewportSize(viewport);
      await setColumnWidth(columnWidth);
      // Let the store write and the ResizeObserver settle before measuring.
      await expect.poll(() => page.evaluate(() => document.querySelector('[data-task-id="task-pr-only"]')?.getBoundingClientRect().width ?? 0)).toBeGreaterThan(0);

      await expect.poll(async () => {
        const halves = await measureCard('task-halves');
        return Math.abs((halves.issue?.width ?? 0) - (halves.pullRequest?.width ?? 0));
      }, { message: 'the issue and PR halves are equal' }).toBeLessThan(2);

      const halves = await measureCard('task-halves');
      expect(halves.overflowing).toEqual([]);
      expect(halves.laneOverflowsSideways).toBe(false);
      const halvesSpan = (halves.pullRequest?.right ?? 0) - (halves.issue?.left ?? 0);
      expect(Math.abs(halvesSpan - (halves.row?.width ?? 0))).toBeLessThan(2);

      const pullRequestOnly = await measureCard('task-pr-only');
      rowWidths.set(columnWidth, pullRequestOnly.row?.width ?? 0);
      expect(Math.abs((pullRequestOnly.pullRequest?.width ?? 0) - (pullRequestOnly.row?.width ?? 0))).toBeLessThan(2);
      expect(pullRequestOnly.overflowing).toEqual([]);
      const pullRequestInset = pullRequestOnly.pullRequestInset;
      expect(pullRequestInset).not.toBeNull();
      expect(Math.abs((pullRequestInset?.left ?? 0) - (pullRequestInset?.right ?? 0))).toBeLessThan(3);

      const issueOnly = await measureCard('task-issue-only');
      expect(Math.abs((issueOnly.issue?.width ?? 0) - (issueOnly.row?.width ?? 0))).toBeLessThan(2);
      const issueInset = issueOnly.issueInset;
      expect(Math.abs((issueInset?.left ?? 0) - (issueInset?.right ?? 0))).toBeLessThan(3);

      for (const taskId of ['task-art-pr', 'task-art-all']) {
        const besideArtifact = await measureCard(taskId);
        expect(besideArtifact.pullRequestForm, taskId).not.toBe('word');
        expect(besideArtifact.overflowing, taskId).toEqual([]);
        // The artifact takes the rest, so the row still ends on the PR's right edge.
        expect(Math.abs((besideArtifact.pullRequest?.right ?? 0) - (besideArtifact.row?.right ?? 0)), taskId).toBeLessThan(2);
        // The PR gives up its icon before the artifact goes under its logo.
        expect(besideArtifact.artifacts?.width ?? 0, taskId).toBeGreaterThanOrEqual((besideArtifact.artifactLogoOnly ?? Infinity) - 1);
      }
    });
  }

  // The steps really changed the column: a vacuous step would measure one width four times.
  expect(rowWidths.get('wide') ?? 0).toBeGreaterThan((rowWidths.get('narrow') ?? 0) + 50);

  await test.step('an issue joining a row beside an artifact re-fits the PR, and leaving it gives the room back', async () => {
    await setColumnWidth('narrow');
    const pullRequest = page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-pr-link"]');
    // The row width stays put here: only the artifact pill beside the PR changes width.
    await expect(pullRequest).toHaveAttribute('data-pr-form', 'icon');
    const setIssue = (withIssue: boolean) => page.evaluate((add) => {
      type BoardWindow = Window & { __zustandStores: { board: { getState: () => { tasks: Array<{ id: string; issue_links?: unknown[] }> }; setState: (partial: { tasks: unknown[] }) => void } } };
      const board = (window as unknown as BoardWindow).__zustandStores.board;
      const issue = { url: 'https://github.com/acme/web/issues/1234567', tracker: 'github', issue_id: '1234567', display_id: '#1234567', repository: 'acme/web', title: null };
      board.setState({
        tasks: board.getState().tasks.map((task) => (task.id === 'task-art-pr' ? { ...task, issue_links: add ? [issue] : [] } : task)),
      });
    }, withIssue);

    await setIssue(true);
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-issues"]')).toBeVisible();
    await expect.poll(async () => {
      const measured = await measureCard('task-art-pr');
      return (measured.artifacts?.width ?? 0) - (measured.artifactLogoOnly ?? Infinity);
    }, { message: 'the artifact keeps at least its logo' }).toBeGreaterThanOrEqual(-1);
    expect((await measureCard('task-art-pr')).overflowing).toEqual([]);

    await setIssue(false);
    await expect(page.locator('[data-task-id="task-art-pr"] [data-testid="task-card-issues"]')).toHaveCount(0);
    await expect(pullRequest).toHaveAttribute('data-pr-form', 'icon');
  });

  await test.step('a PR alone on a wide card has room for its state word', async () => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await setColumnWidth('wide');
    await expect(page.locator('[data-task-id="task-pr-only"] [data-testid="task-card-pr-link"]')).toHaveAttribute('data-pr-form', 'word');
    await expect(page.locator('[data-task-id="task-pr-only"] [data-testid="task-card-pr-link"]')).toHaveText(/Checks$/);
  });
});
