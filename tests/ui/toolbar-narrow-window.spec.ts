/**
 * UI tests for the persistent chrome rows at the app's own minimum window size (964x600).
 *
 * `src/main/index.ts` sets `minWidth: 964`, and nothing clamps the sidebar to the
 * window (`useSidebarResize.ts` clamps only to [200, 400]), so at the floor with a
 * saved 400px sidebar the board toolbar gets
 * `964 - 64 (app rail) - 400 = 500px` against an
 * intrinsic row of 975. With the project panel closed (width 0) it gets
 * `964 - 64 = 900`. Both are in scope here.
 *
 * Assertions are read inside `page.evaluate`, never through `boundingBox()` or
 * `toBeVisible()`: both ignore overflow clipping, so a geometry-only check passes
 * against a fully clipped row (see .claude/rules/popover-escapes-clipping.md).
 * They are also relative rather than absolute, per
 * .claude/rules/cross-platform-parity.md:
 *
 *   1. Control-height invariance. The row's tallest control, on the same machine,
 *      measured wide and then narrow. Any label that wraps to a second line grows
 *      its control, so this catches the reported defect with no font-metric
 *      dependence at all. The row itself is held to 51px, so its own height
 *      cannot show a wrap.
 *   2. Right-edge containment. Each control's right edge against the row's own
 *      content edge, rounded, with 1px of slack (the tolerance
 *      combobox-portal-clipping.spec.ts uses).
 *
 * Three shapes that look right and are not, so none of them is used here:
 *   - `offsetLeft + offsetWidth` mixes coordinate spaces. `offsetLeft` is relative
 *     to `offsetParent`, and the toolbar row is not positioned, so controls inside
 *     ToolbarSearchFilter's `relative` wrapper measure against that wrapper while
 *     the rest measure against <body>.
 *   - `getClientRects().length` cannot see wrapping. A label span inside a
 *     `display: flex` button is blockified and returns one rect however many lines
 *     its text takes, and three of these controls have a bare text node with no
 *     span to query.
 *   - `scrollWidth > clientWidth` is not a dependable overflow signal on a row with
 *     no `overflow` property.
 *
 * Sidebar WIDTH is seedable through the mock config; COLLAPSE is not (the hook's
 * `open` is a useState frozen at mount), so the closed-panel cases click the
 * sidebar's own hide button. Each test puts the sidebar
 * in its target state BEFORE the wide baseline measurement, so the only variable
 * between the two measurements is the viewport.
 *
 * The row picks its collapse step by measuring its own labels
 * (toolbar-collapse.ts), so the cases run in English and again in Russian, whose
 * labels ran longest when the layout pass measured de, ru and hu. The Russian
 * cases find everything by test id and never by its English name, and prove the
 * catalog loaded without naming a Russian string, so a reviewer's later
 * correction of a translation cannot break them.
 *
 * Each test launches and tears down its own browser, so the file fans out across
 * the UI workers safely.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, APP_WINDOW_FLOOR } from './helpers';
import { TOOLTIP_DWELL_MS } from '../../src/renderer/utils/tooltip';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'narrow-proj';
/** The shipped language whose toolbar labels ran longest. */
const LONG_LOCALE = 'ru';

/** The app's own floor, from `minWidth` / `minHeight` in src/main/index.ts. */
const FLOOR = APP_WINDOW_FLOOR;
/**
 * Wide enough that every control is at its natural size, for the baseline read, with the 400px
 * project panel and the 64px app rail taken out of it.
 */
const WIDE = { width: 1920, height: 900 };

/**
 * A project long enough in the name to exercise the title bar, a full set of
 * swimlanes, labelled tasks so the Labels filter has content, backlog items so
 * the Backlog segment carries its count pill. Workflows is an app rail page now, so
 * the switcher is two options and no workflow is seeded.
 */
function seedScript(backlogCount: number, locale: string): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      // The session's language, which the mock boots in.
      state.config.displayLanguage = ${JSON.stringify(locale)};
      state.config.hasAnsweredLanguageSuggestion = true;

      // The sidebar hook re-syncs this on load, but only inside its [200, 400]
      // clamp. 400 is its own DEFAULT_WIDTH and the worst case for the toolbar.
      state.config.sidebar = { width: 400 };
      state.config.sidebarVisible = true;

      state.projects.push({
        id: '${PROJECT_ID}',
        // Long on purpose. The title bar's centered name truncates against a
        // max-width of half the WINDOW, not against the space left between the two
        // icon clusters, so the overlap needs a name that actually reaches that
        // cap. That is the documented trigger: a long name, the (worktree) badge,
        // or the extra "New terminal" button.
        name: 'kangentic-platform-services-integration-workspace',
        path: '/mock/kangentic-platform-services-integration-workspace',
        github_url: null,
        default_agent: 'claude',
        group_id: null,
        position: 0,
        last_opened: ts,
        created_at: ts,
      });

      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        var id = 'narrow-lane-' + index;
        laneIds[swimlane.name] = id;
        state.swimlanes.push(Object.assign({}, swimlane, {
          id: id,
          position: index,
          created_at: ts,
        }));
      });

      ['authentication', 'telemetry', 'regression'].forEach(function (label, index) {
        state.tasks.push({
          id: 'narrow-task-' + index,
          title: 'Task ' + index,
          description: '',
          swimlane_id: laneIds['To Do'],
          position: index,
          agent: 'claude',
          session_id: null,
          worktree_path: null,
          branch_name: null,
          pr_number: null,
          pr_url: null,
          pr_state: null,
          base_branch: null,
          use_worktree: 0,
          labels: [label],
          priority: index,
          attachment_count: 0,
          archived_at: null,
          created_at: ts,
          updated_at: ts,
        });
      });

      for (var index = 0; index < ${backlogCount}; index += 1) {
        state.backlogTasks.push({
          id: 'narrow-backlog-' + index,
          title: 'Backlog item ' + index,
          description: '',
          priority: index,
          labels: ['telemetry'],
          position: index,
          assignee: null,
          due_date: null,
          item_type: null,
          external_id: null,
          external_source: null,
          external_url: null,
          sync_status: null,
          external_metadata: null,
          attachment_count: 0,
          created_at: ts,
          updated_at: ts,
        });
      }

      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

async function launch(backlogCount = 3, locale = 'en'): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: WIDE });
  const page = await context.newPage();

  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript(backlogCount, locale));

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(locale);

  return { browser, page };
}

/** Close the project panel (width 0) through the control that owns the state. */
async function collapseSidebar(page: Page): Promise<void> {
  const sidebar = page.locator('[data-testid="sidebar-area"]');
  await page.locator('[data-testid="sidebar-collapse-button"]').click();
  await expect(sidebar).toHaveAttribute('data-open', 'false');
  // Its width transition has run, so the toolbar is not still re-measuring its labels
  // under the next click.
  await expect.poll(() => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
    .toBeLessThanOrEqual(1);
}

/**
 * A click that lands while the toolbar re-renders can be dropped, and a single
 * click then waits out its whole timeout on a view that was never asked for. So
 * the click is retried until the view shows.
 */
async function switchToBacklog(page: Page): Promise<void> {
  const backlogView = page.locator('[data-testid="backlog-view"]');
  await expect(async () => {
    await page.locator('[data-testid="view-toggle-backlog"]').click();
    await expect(backlogView).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 10000 });
}

interface RowReading {
  height: number;
  /** Right edge of each control, and of the row's own content box, rounded. */
  rowContentRight: number;
  controls: Array<{ testId: string; right: number }>;
}

/**
 * One layout read of the toolbar row. Everything comes back as integers from a
 * single `page.evaluate`, so the comparison never crosses a coordinate space and
 * never depends on Playwright's clipping-blind geometry helpers.
 */
async function readRow(page: Page, controlTestIds: string[]): Promise<RowReading> {
  return page.evaluate((testIds) => {
    const row = document.querySelector('[data-testid="view-toggle"]');
    if (!row) throw new Error('board toolbar row not found');
    const rowRect = row.getBoundingClientRect();
    // The row's content edge: its border box minus its own `px-4`.
    const paddingRight = parseFloat(getComputedStyle(row).paddingRight) || 0;

    const controls = testIds.map((testId) => {
      const element = document.querySelector(`[data-testid="${testId}"]`);
      if (!element) throw new Error(`control not found: ${testId}`);
      return { testId, right: Math.round(element.getBoundingClientRect().right) };
    });

    return {
      height: rowRect.height,
      rowContentRight: Math.round(rowRect.right - paddingRight),
      controls,
    };
  }, controlTestIds);
}

/**
 * A coarse lower bound on the search field, not a pixel-exact one. The narrowest
 * the ladder produces is at the absolute floor on the backlog branch, where there
 * is nothing left to give; `toolbar-collapse.ts` derives that width and is the one
 * place it is written down. 102 leaves room for headless Linux's font metrics
 * while still failing the 92px squeeze this guards against.
 */
const SEARCH_FLOOR_PX = 102;

/**
 * The same bound for the one accepted exception, a four-digit backlog count at the
 * absolute floor, where the search measured 95px on Windows' fonts.
 */
const FOUR_DIGIT_SEARCH_FLOOR_PX = 90;

/**
 * The same bound for an active filter on the board at the absolute floor. The
 * Filter button sheds its label there, and the count pill after the icon widens
 * it about 18px, which the search gives up: 136px on Windows' fonts. Held to its
 * own floor, with the same room for headless Linux's metrics.
 */
const FILTERED_SEARCH_FLOOR_PX = 126;

/** The same trade on the backlog, whose row has one more button: 90px on Windows' fonts. */
const FILTERED_BACKLOG_SEARCH_FLOOR_PX = 84;

/** The toolbar's OWN search field. The sidebar has one too, earlier in the document. */
async function readSearchWidth(page: Page): Promise<number> {
  return page.evaluate(() => {
    const input = document.querySelector('[data-testid="view-toggle"] input[type="text"]');
    return input ? Math.round(input.getBoundingClientRect().width) : 0;
  });
}

/**
 * The height of the row's tallest control, re-read until it stops moving, so no
 * fixed wait is needed. Not the row's own height: the row is held to the toolbar
 * line's 51px, so a wrapped label overflows it rather than growing it, and only
 * the control that holds the label gets taller (34px to 52px measured with "Add
 * column" forced to wrap).
 */
async function settledHeight(page: Page): Promise<number> {
  let previous = -1;
  await expect.poll(async () => {
    const current = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="view-toggle"]')!;
      return Math.max(0, ...Array.from(row.children, (child) => child.getBoundingClientRect().height));
    });
    const stable = current === previous;
    previous = current;
    return stable;
  }, { timeout: 10000 }).toBe(true);
  return previous;
}

const BOARD_CONTROLS = [
  'view-toggle-group',
  'manage-labels-btn',
  'manage-priorities-btn',
  'board-search',
  'board-filter-btn',
  'column-manager-button',
  'board-command-terminal',
  'board-prompts-picker',
];

const BACKLOG_CONTROLS = [
  'view-toggle-group',
  'manage-labels-btn',
  'manage-priorities-btn',
  'backlog-search',
  'backlog-filter-btn',
  'new-backlog-task-btn',
  'import-sources-btn',
  'board-command-terminal',
  'board-prompts-picker',
];

/** Every label that must still be text at the wide baseline. */
const BOARD_LABELS = ['Board', 'Backlog', 'Labels', 'Priorities', 'Filter', 'Column Manager', 'Command Terminal'];
const BACKLOG_LABELS = ['Board', 'Backlog', 'Labels', 'Priorities', 'Filter', 'New Task', 'Import Tasks', 'Command Terminal'];

/** A control whose tip is its own name, and that name. */
interface NamedControl {
  testId: string;
  name: string;
}

/** The board branch's controls that carry a name tip: the switcher, then the row's actions. */
const BOARD_TIPPED_CONTROLS: NamedControl[] = [
  { testId: 'view-toggle-board', name: 'Board' },
  { testId: 'view-toggle-backlog', name: 'Backlog' },
  { testId: 'manage-labels-btn', name: 'Labels' },
  { testId: 'manage-priorities-btn', name: 'Priorities' },
  { testId: 'board-filter-btn', name: 'Filter' },
  { testId: 'column-manager-button', name: 'Column Manager' },
];

/** The backlog branch's controls that carry a name tip. The switcher is the board test's. */
const BACKLOG_TIPPED_CONTROLS: NamedControl[] = [
  { testId: 'manage-labels-btn', name: 'Labels' },
  { testId: 'manage-priorities-btn', name: 'Priorities' },
  { testId: 'backlog-filter-btn', name: 'Filter' },
  { testId: 'new-backlog-task-btn', name: 'New Task' },
  { testId: 'import-sources-btn', name: 'Import Tasks' },
];

const TIP = '[data-tooltip]';

/** Wait on the PAGE's clock, for a window in which something must not happen. */
async function waitPageMs(page: Page, milliseconds: number): Promise<void> {
  const until = await page.evaluate((span) => performance.now() + span, milliseconds);
  await page.waitForFunction((deadline) => performance.now() >= deadline, until);
}

/**
 * Take the pointer off whatever it is on and wait for the tip it held to go, so the next hover
 * starts with no tip open and a stray tip cannot be mistaken for the next control's.
 */
async function parkPointer(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await expect(page.locator(TIP)).toHaveCount(0);
}

/**
 * One control's tip against its collapse step. While the step leaves the label showing, a tip
 * would only repeat it, so hovering must open nothing: the count is read once, after the page's
 * own clock has passed the hover dwell (a negative cannot be polled for), and it is soft so a
 * run that breaks several controls names every one of them.
 */
async function expectNoTipOnHover(page: Page, control: NamedControl): Promise<void> {
  await page.locator(`[data-testid="${control.testId}"]`).hover();
  await waitPageMs(page, TOOLTIP_DWELL_MS + 200);
  expect.soft(await page.locator(TIP).count(), `${control.testId} opened a tip while its "${control.name}" label shows`).toBe(0);
  await parkPointer(page);
}

/** The other half: once the step hides the label, hovering the icon opens a tip that names it. */
async function expectNameTipOnHover(page: Page, control: NamedControl): Promise<void> {
  await page.locator(`[data-testid="${control.testId}"]`).hover();
  await expect(page.locator(TIP), `${control.testId} shows no "${control.name}" tip while its label is hidden`).toHaveText(control.name);
  await parkPointer(page);
}

/**
 * A toolbar control's tip is its own name, so it shows only while the collapse step hides the
 * label (one-tooltip.md). Every one of these tips equals the control's `aria-label`, so the
 * accessible description is empty in both states and cannot tell them apart: the test hovers and
 * reads the tip element instead. The step thresholds themselves are pinned by
 * `toolbar-collapse.test.ts`, so this checks the two ends, step 0 and the floor.
 */
async function expectNameTipsOnlyWhileLabelsHidden(page: Page, controls: NamedControl[], lastToCollapse: string): Promise<void> {
  const row = page.locator('[data-testid="view-toggle"]');

  // Full width: every label shows, so hovering any control opens nothing. The labels are
  // asserted as text first, or an icon-only row would pass the negatives for the wrong reason.
  await expect(row).toHaveAttribute('data-collapse-step', '0');
  const wideText = await row.innerText();
  for (const control of controls) {
    expect(wideText, `"${control.name}" is missing from the toolbar at ${WIDE.width}px wide`).toContain(control.name);
  }
  for (const control of controls) await expectNoTipOnHover(page, control);

  // At the floor beside the 400px sidebar the row reaches its last step, so every label is
  // hidden and each tip is the only name its icon shows.
  await page.setViewportSize(FLOOR);
  await expect(row).toHaveAttribute('data-collapse-step', '4');
  await expect.poll(() => page.locator(`[data-testid="${lastToCollapse}"]`).innerText()).toBe('');
  for (const control of controls) await expectNameTipOnHover(page, control);
}

/**
 * Every control in `controlTestIds` that carries a label (the inputs do not),
 * paired with its visible text, digits removed so a count pill alone does not
 * read as a label. The switcher stands for its two options.
 */
async function readControlLabels(page: Page, controlTestIds: string[]): Promise<Array<{ testId: string; text: string }>> {
  return page.evaluate((testIds) => {
    const expanded = testIds.flatMap((testId) => (
      testId === 'view-toggle-group' ? ['view-toggle-board', 'view-toggle-backlog'] : [testId]
    ));
    return expanded
      .map((testId) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`))
      .filter((element): element is HTMLElement => element !== null && element.tagName !== 'INPUT')
      .map((element) => ({ testId: element.getAttribute('data-testid') ?? '', text: element.innerText.replace(/\d+/g, '').trim() }));
  }, controlTestIds);
}

/**
 * The shared body of the toolbar cases: measure the row wide, narrow the
 * viewport to the app's floor with the sidebar untouched, and assert the row
 * neither grew nor pushed a control past its own content edge. `wideLabels` is
 * the English each control shows at full width, or `'translated'` for a session
 * in another language, where every control must show some label and none of
 * them the English.
 */
async function expectRowSurvivesTheFloor(
  page: Page,
  controlTestIds: string[],
  wideLabels: string[] | 'translated',
): Promise<void> {
  // Anti-vacuity, and the reason this is not optional. An icon-only row trivially
  // passes both assertions below, so a collapse step that never lets go (a
  // measurement that overshoots, a variant Tailwind never generated) would turn
  // this whole spec green against a toolbar that has permanently lost its text.
  // Assert the labels are actually there when the row is wide.
  const wideText = await page.locator('[data-testid="view-toggle"]').innerText();
  if (wideLabels === 'translated') {
    // The catalog loaded: a missing one falls back to English silently.
    expect(wideText, 'the toolbar still reads its English action, so the catalog did not load').not.toContain('Column Manager');
    // The Prompts chevron has no word at any width: its tip and its menu's heading name it.
    const labeledControls = controlTestIds.filter((testId) => testId !== 'board-prompts-picker');
    for (const control of await readControlLabels(page, labeledControls)) {
      expect(control.text, `${control.testId} shows no label at ${WIDE.width}px wide`).not.toBe('');
    }
  } else {
    for (const label of wideLabels) {
      expect(wideText, `"${label}" is missing from the toolbar at ${WIDE.width}px wide`).toContain(label);
    }
  }
  // The backlog count pill is what makes this the widest switcher; without it the
  // floor case below is not the one the ladder was sized for.
  await expect(page.locator('[data-testid="view-toggle-backlog-count"]')).toHaveText('3');
  if (wideLabels !== 'translated') {
    await expect(page.locator('[data-testid="view-toggle-backlog"]')).toHaveAttribute('aria-label', 'Backlog, 3 items');
  }

  const wideHeight = await settledHeight(page);
  expect(wideHeight).toBeGreaterThan(0);

  await page.setViewportSize(FLOOR);
  const narrowHeight = await settledHeight(page);

  // 1. Control-height invariance. A wrapped label is the only thing that can grow
  //    a control in this row, so this is the reported defect stated directly.
  expect(
    Math.abs(narrowHeight - wideHeight),
    `the tallest toolbar control grew from ${wideHeight}px to ${narrowHeight}px at ${FLOOR.width}x${FLOOR.height}, which means a label wrapped`,
  ).toBeLessThanOrEqual(1);

  // 2. The search still has to be a search box. It is the only child that flexes
  //    and it has a max but no min, so it silently absorbs everything the row is
  //    short: before the ladder's thresholds were tuned, the backlog search was
  //    92px across at a collapsed sidebar with every label still showing, and the
  //    row "fit" perfectly the whole way down. A clipping check cannot see that.
  const searchWidth = await readSearchWidth(page);
  expect(
    searchWidth,
    `the search field is ${searchWidth}px at ${FLOOR.width}x${FLOOR.height}; the row is squeezing it instead of shedding a label`,
  ).toBeGreaterThanOrEqual(SEARCH_FLOOR_PX);

  // 3. Right-edge containment, with the 1px slack the portal-clipping spec uses.
  const reading = await readRow(page, controlTestIds);
  for (const control of reading.controls) {
    expect(
      control.right,
      `${control.testId} ends at ${control.right}, past the row's content edge at ${reading.rowContentRight}`,
    ).toBeLessThanOrEqual(reading.rowContentRight + 1);
  }
}

test.describe('Chrome rows at the 964x600 floor', () => {
  test('board toolbar survives the floor with the sidebar at its 400px default', async () => {
    const { browser, page } = await launch();
    try {
      await expectRowSurvivesTheFloor(page, BOARD_CONTROLS, BOARD_LABELS);
    } finally {
      await browser.close();
    }
  });

  test('board toolbar survives the floor with the sidebar collapsed', async () => {
    const { browser, page } = await launch();
    try {
      await collapseSidebar(page);
      await expectRowSurvivesTheFloor(page, BOARD_CONTROLS, BOARD_LABELS);
    } finally {
      await browser.close();
    }
  });

  test('backlog toolbar survives the floor with the sidebar at its 400px default', async () => {
    const { browser, page } = await launch();
    try {
      await switchToBacklog(page);
      await expectRowSurvivesTheFloor(page, BACKLOG_CONTROLS, BACKLOG_LABELS);
    } finally {
      await browser.close();
    }
  });

  test('backlog toolbar survives the floor with the sidebar collapsed', async () => {
    const { browser, page } = await launch();
    try {
      await collapseSidebar(page);
      await switchToBacklog(page);
      await expectRowSurvivesTheFloor(page, BACKLOG_CONTROLS, BACKLOG_LABELS);
    } finally {
      await browser.close();
    }
  });

  // The same four floor cases in the longest language. A ladder fixed at English
  // widths passed every English case here while Russian squeezed the search to
  // 44px between two steps.
  for (const [view, controls] of [['board', BOARD_CONTROLS], ['backlog', BACKLOG_CONTROLS]] as const) {
    for (const sidebar of ['400px default', 'collapsed'] as const) {
      test(`${view} toolbar survives the floor in ${LONG_LOCALE} with the sidebar ${sidebar === 'collapsed' ? 'collapsed' : 'at its 400px default'}`, async () => {
        const { browser, page } = await launch(3, LONG_LOCALE);
        try {
          if (sidebar === 'collapsed') await collapseSidebar(page);
          if (view === 'backlog') await switchToBacklog(page);
          await expectRowSurvivesTheFloor(page, [...controls], 'translated');
        } finally {
          await browser.close();
        }
      });
    }
  }

  /**
   * A 1000+ item backlog keeps every digit at the floor rather than shortening to
   * "1.2k", which would hide the exact count the pill exists to show. That was a
   * signed-off trade: the four digits leave the backlog search 95px there on
   * Windows' fonts, under the 102 the cases above hold a 3-item backlog to. This
   * holds the trade to its own floor, with room for headless Linux's metrics, so a
   * pill that grows any further still fails.
   */
  test('a 1000+ item backlog keeps every digit of its count at the floor', async () => {
    const { browser, page } = await launch(1204);
    try {
      await switchToBacklog(page);
      const pill = page.locator('[data-testid="view-toggle-backlog-count"]');
      await expect(pill).toHaveText('1204');
      const wideHeight = await settledHeight(page);

      await page.setViewportSize(FLOOR);
      const narrowHeight = await settledHeight(page);
      expect(Math.abs(narrowHeight - wideHeight), 'a label wrapped at the floor').toBeLessThanOrEqual(1);

      const fit = await pill.evaluate((element) => {
        const option = element.closest('[data-testid="view-toggle-backlog"]');
        if (!option) throw new Error('the Backlog option is not around its count');
        return {
          clipped: element.scrollWidth > element.clientWidth,
          pillRight: element.getBoundingClientRect().right,
          optionRight: option.getBoundingClientRect().right,
        };
      });
      expect(fit.clipped, 'the count pill clips its own digits').toBe(false);
      expect(fit.pillRight, 'the count pill runs past its option').toBeLessThanOrEqual(fit.optionRight + 0.5);

      const searchWidth = await readSearchWidth(page);
      expect(searchWidth, `the search field is ${searchWidth}px with a four-digit backlog count`).toBeGreaterThanOrEqual(FOUR_DIGIT_SEARCH_FLOOR_PX);
      const reading = await readRow(page, BACKLOG_CONTROLS);
      for (const control of reading.controls) {
        expect(control.right, `${control.testId} ends past the row's content edge`).toBeLessThanOrEqual(reading.rowContentRight + 1);
      }
    } finally {
      await browser.close();
    }
  });

  /**
   * The two-width checks above would both pass with a step chosen so badly that
   * the row breaks somewhere in between. With a 400px sidebar the toolbar's own
   * width is the viewport minus 469 (rail 64 plus the panel's 405). The
   * sweeps start on the narrowest row and end past each branch's widest step,
   * the one where the filter controls and Command Terminal keep their words. The
   * backlog has one control more than the board, and Russian labels are wider, so
   * each branch has a ceiling of its own, with room for headless Linux's metrics.
   * Stopping short would leave the widest step covered only by the two fixed-width
   * tests on either side of it, so the sweep asserts that it saw both ends.
   */
  for (const [view, controls, locale, ceiling] of [
    ['board', BOARD_CONTROLS, 'en', 1714],
    ['backlog', BACKLOG_CONTROLS, 'en', 1864],
    ['board', BOARD_CONTROLS, LONG_LOCALE, 1864],
  ] as const) {
    test(`the ${view} toolbar holds at every width across the ladder${locale === 'en' ? '' : ` in ${locale}`}`, async () => {
      const { browser, page } = await launch(3, locale);
      try {
        if (view === 'backlog') await switchToBacklog(page);

        const baseline = await settledHeight(page);
        const broken: string[] = [];
        const steps = new Set<string | null>();

        for (let width = FLOOR.width; width <= ceiling; width += 25) {
          await page.setViewportSize({ width, height: FLOOR.height });
          const height = await settledHeight(page);
          if (Math.abs(height - baseline) > 1) {
            broken.push(`${width}px: tallest control is ${height}px, baseline ${baseline}px`);
            continue;
          }
          const searchWidth = await readSearchWidth(page);
          if (searchWidth < SEARCH_FLOOR_PX) {
            broken.push(`${width}px: search squeezed to ${searchWidth}px instead of shedding a label`);
          }
          steps.add(await page.locator('[data-testid="view-toggle"]').getAttribute('data-collapse-step'));
          const reading = await readRow(page, [...controls]);
          for (const control of reading.controls) {
            if (control.right > reading.rowContentRight + 1) {
              broken.push(`${width}px: ${control.testId} ends at ${control.right}, edge at ${reading.rowContentRight}`);
            }
          }
        }

        expect(broken, `the ${view} toolbar breaks between the ladder's steps`).toEqual([]);
        // Both ends were reached, so the sweep really crossed the ladder.
        expect(steps.has('0') && steps.has('4'), `the sweep saw steps ${[...steps].join(', ')}`).toBe(true);
      } finally {
        await browser.close();
      }
    });
  }

  /**
   * The toolbar row is an `@container`, which makes it a containing block for
   * positioned descendants AND gives it its own stacking context. Its three
   * popovers are in-flow `absolute ... z-50` and open downward over the board well
   * below, so that `z-50` is now scoped to the row rather than to the app root.
   * Containment here is layout and size, never paint, so nothing is clipped - but
   * both halves of that are quiet enough to regress unnoticed.
   */
  test('the filter popover still opens over the board at the floor', async () => {
    const { browser, page } = await launch();
    try {
      await page.setViewportSize(FLOOR);
      await page.locator('[data-testid="board-filter-btn"]').click();
      const popover = page.locator('[data-testid="board-filter-btn-popover"]');
      await popover.waitFor({ state: 'visible', timeout: 5000 });

      const reading = await page.evaluate(() => {
        const element = document.querySelector('[data-testid="board-filter-btn-popover"]')!;
        const rect = element.getBoundingClientRect();
        // Probe a point well inside the menu. If anything in the board well below
        // now paints over it, the hit test lands outside the menu's subtree.
        const probe = document.elementFromPoint(
          Math.round(rect.left + rect.width / 2),
          Math.round(rect.top + 20),
        );
        return {
          height: Math.round(rect.height),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          topmostIsInsidePopover: !!probe && element.contains(probe),
        };
      });

      expect(reading.height, 'the filter popover rendered with no height').toBeGreaterThan(40);
      expect(reading.topmostIsInsidePopover, 'something paints over the filter popover').toBe(true);
      expect(reading.left).toBeGreaterThanOrEqual(0);
      expect(reading.right).toBeLessThanOrEqual(FLOOR.width + 1);

      // The load-bearing half: the menu still ACTS. Clicking a priority pill sets
      // a filter, and the count pill after the Filter button's label is what
      // reports it. The label is hidden at this width, so the button's text
      // going from empty to "1" is exactly the pill appearing. A menu that is
      // painted over or pointer-dead fails here; the hit-test probe above is
      // only a tripwire.
      await popover.locator('text=High').first().click();
      await expect
        .poll(async () => page.locator('[data-testid="board-filter-btn"]').innerText(), { timeout: 5000 })
        .toBe('1');

      // The icon-only square is too narrow for the icon and the pill, so the
      // button widens to hold it: the pill stays inside the button's border, and
      // the button keeps the height of its icon-only neighbour.
      const fit = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="board-filter-btn"]')!.getBoundingClientRect();
        const pill = document.querySelector('[data-testid="board-filter-btn-count"]')!.getBoundingClientRect();
        const neighbour = document.querySelector('[data-testid="manage-labels-btn"]')!.getBoundingClientRect();
        return {
          buttonLeft: button.left,
          buttonRight: button.right,
          buttonHeight: button.height,
          pillLeft: pill.left,
          pillRight: pill.right,
          neighbourHeight: neighbour.height,
        };
      });
      expect(fit.pillRight, 'the count pill spills past the Filter button').toBeLessThanOrEqual(fit.buttonRight - 1);
      expect(fit.pillLeft, 'the count pill spills past the Filter button').toBeGreaterThanOrEqual(fit.buttonLeft + 1);
      expect(Math.abs(fit.buttonHeight - fit.neighbourHeight), 'the Filter button changed height').toBeLessThanOrEqual(1);
      // The search pays for the wider button, down to the trade's own floor and no further.
      const filteredSearchWidth = await readSearchWidth(page);
      expect(filteredSearchWidth, `the search field is ${filteredSearchWidth}px with a filter active`).toBeGreaterThanOrEqual(FILTERED_SEARCH_FLOOR_PX);
    } finally {
      await browser.close();
    }
  });

  /** The backlog has one more button than the board, so an active filter leaves its search the least room. */
  test('an active filter on the backlog keeps the search usable at the floor', async () => {
    const { browser, page } = await launch();
    try {
      await switchToBacklog(page);
      await page.setViewportSize(FLOOR);
      const filterButton = page.locator('[data-testid="backlog-filter-btn"]');
      await filterButton.click();
      await page.locator('[data-testid="backlog-filter-btn-popover"]').locator('text=High').first().click();
      await expect.poll(async () => filterButton.innerText(), { timeout: 5000 }).toBe('1');

      const searchWidth = await readSearchWidth(page);
      expect(searchWidth, `the search field is ${searchWidth}px on the backlog with a filter active`).toBeGreaterThanOrEqual(FILTERED_BACKLOG_SEARCH_FLOOR_PX);
      const reading = await readRow(page, BACKLOG_CONTROLS);
      for (const control of reading.controls) {
        expect(control.right, `${control.testId} ends past the row's content edge`).toBeLessThanOrEqual(reading.rowContentRight + 1);
      }
    } finally {
      await browser.close();
    }
  });

  /**
   * Command Terminal's tip says what the terminals are doing while its name shows, so it is not
   * one of the name-tip controls below. It and the Prompts chevron joined to it never leave the
   * row: the last step tightens the pair instead (#1523 D3).
   */
  for (const view of ['board', 'backlog'] as const) {
    test(`on the ${view}, Command Terminal drops its word, then tightens beside a 400px panel and stays`, async () => {
      const { browser, page } = await launch();
      try {
        if (view === 'backlog') await switchToBacklog(page);
        const button = page.locator('[data-testid="board-command-terminal"]');
        const group = page.locator('[data-testid="board-command-terminal-group"]');
        const prompts = page.locator('[data-testid="board-prompts-picker"]');
        const groupWidth = () => group.evaluate((element) => element.getBoundingClientRect().width);
        await expect(button).toContainText('Command Terminal');
        await expect(button).toHaveAccessibleDescription(/^No terminals running/);

        // Beside the 400px panel at the floor both halves stay, as icons whose tips name them.
        await page.setViewportSize(FLOOR);
        await expect(page.locator('[data-testid="view-toggle"]')).toHaveAttribute('data-collapse-step', '4');
        await expect.poll(async () => (await button.innerText()).trim()).toBe('');
        await expect(button).toBeVisible();
        await button.hover();
        await expect(page.locator(TIP)).toContainText('Command Terminal');
        await parkPointer(page);
        await prompts.hover();
        await expect(page.locator(TIP)).toHaveText('Prompts');
        await parkPointer(page);
        const tightened = await groupWidth();

        // With the panel closed the same window has room, and the pair is wider again.
        await collapseSidebar(page);
        await expect.poll(groupWidth).toBeGreaterThan(tightened + 4);
        expect((await button.innerText()).trim()).toBe('');

        // The chevron opens the prompts at this width too.
        await prompts.click();
        await expect(page.locator('[data-testid="board-prompts-menu"]')).toBeVisible();
      } finally {
        await browser.close();
      }
    });
  }

  /**
   * The board branch: the Board / Backlog switcher, Priorities, Labels, Filter and Column Manager.
   */
  test('on the board, a toolbar control shows its name as a tip only while its label is hidden', async () => {
    // Intentional: every negative hover waits out the 400ms dwell on the page's clock, one control
    // after another, so the run is long by construction and no poll can shorten it.
    test.slow();
    const { browser, page } = await launch();
    try {
      await expectNameTipsOnlyWhileLabelsHidden(page, BOARD_TIPPED_CONTROLS, 'column-manager-button');
    } finally {
      await browser.close();
    }
  });

  /** The backlog branch: Priorities, Labels, Filter, New Task and Import Tasks. */
  test('on the backlog, a toolbar control shows its name as a tip only while its label is hidden', async () => {
    // Same reason as the board branch above.
    test.slow();
    const { browser, page } = await launch();
    try {
      await switchToBacklog(page);
      await expectNameTipsOnlyWhileLabelsHidden(page, BACKLOG_TIPPED_CONTROLS, 'new-backlog-task-btn');
    } finally {
      await browser.close();
    }
  });

  /**
   * The third persistent chrome row. It has no shrink strategy either, but its
   * content is two short counts and a version pill, so it does not clip today.
   * The rule this spec enforces covers every chrome row, so assert it rather than
   * assuming it stays short.
   */
  test('the status bar holds at the floor', async () => {
    const { browser, page } = await launch();
    try {
      const bar = '[data-testid="app-status-bar"]';
      await page.locator(bar).waitFor({ state: 'visible', timeout: 10000 });
      const wideHeight = await page.evaluate(
        (selector) => document.querySelector(selector)!.getBoundingClientRect().height,
        bar,
      );

      await page.setViewportSize(FLOOR);
      const narrow = await page.evaluate((selector) => {
        const element = document.querySelector(selector)!;
        const rect = element.getBoundingClientRect();
        const paddingRight = parseFloat(getComputedStyle(element).paddingRight) || 0;
        const children = [...element.children] as HTMLElement[];
        const last = children[children.length - 1];
        return {
          height: rect.height,
          contentRight: Math.round(rect.right - paddingRight),
          lastRight: Math.round(last.getBoundingClientRect().right),
        };
      }, bar);

      expect(
        Math.abs(narrow.height - wideHeight),
        `the status bar grew from ${wideHeight}px to ${narrow.height}px, which means something wrapped`,
      ).toBeLessThanOrEqual(1);
      expect(
        narrow.lastRight,
        `the status bar's trailing group ends at ${narrow.lastRight}, past its content edge at ${narrow.contentRight}`,
      ).toBeLessThanOrEqual(narrow.contentRight + 1);
    } finally {
      await browser.close();
    }
  });

  test('the title bar project name never reaches the right-hand icon cluster', async () => {
    const { browser, page } = await launch();
    try {
      await page.setViewportSize(FLOOR);
      await page.locator('[data-testid="titlebar-project-name"]').waitFor({ state: 'visible', timeout: 10000 });

      const overlap = await page.evaluate(() => {
        const name = document.querySelector('[data-testid="titlebar-project-name"]');
        const actions = document.querySelector('[data-testid="titlebar-actions"]');
        if (!name || !actions) throw new Error('title bar landmarks not found');
        return {
          nameRight: Math.round(name.getBoundingClientRect().right),
          actionsLeft: Math.round(actions.getBoundingClientRect().left),
        };
      });

      expect(
        overlap.nameRight,
        `the project name ends at ${overlap.nameRight}, past the icon cluster's left edge at ${overlap.actionsLeft}`,
      ).toBeLessThanOrEqual(overlap.actionsLeft + 1);
    } finally {
      await browser.close();
    }
  });
});
