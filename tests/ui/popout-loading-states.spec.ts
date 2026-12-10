/**
 * What a detached window draws while its first read is out (#1423): one centered spinner after a
 * 200 ms wait, never a skeleton, and a Usage window that pulses its tiles in place and sends one
 * first read for the range and scope it will show.
 *
 * What a user loses if these go: a window that flashes a spinner on every fast open, a blank
 * window with no sign of work, a Knowledge Graph skeleton that jumps when the graph lands, Usage
 * figures that pulse a value change on the first paint, and a detached Usage window that first
 * asks for All Projects over Live and makes the read it needs wait behind the most expensive
 * one there is.
 *
 * A case holds one mock call open and reads a MutationObserver's record of the DOM, so it does not
 * depend on wall-clock timing. That a fast open draws no spinner at all does depend on it, so the
 * 200 ms clock is pinned in tests/unit/spinner-wait.test.ts. The Command Terminal window's
 * spinner is asserted in command-terminal.spec.ts, next to the restore gate it holds.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, settleFrames } from './helpers';

test.describe.configure({ mode: 'parallel', timeout: 30_000 });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'popout-loading-project';

/**
 * Records, from before the app boots, what the DOM ever showed. Read as `window.__domRecord`.
 * Each batch of mutations checks every flag, so a state that existed for one task is kept.
 */
const DOM_RECORDER = `
  (function () {
    var record = {
      spinnerLessWrapper: {},
      spinnerInsideWrapper: {},
      sawPulsingBar: false,
      sawValueUpdateClass: false,
    };
    window.__domRecord = record;
    var wrapperIds = ['workflows-loading', 'command-terminal-window-loading'];
    function scan() {
      wrapperIds.forEach(function (id) {
        var wrapper = document.querySelector('[data-testid="' + id + '"]');
        if (!wrapper) return;
        if (wrapper.querySelector('svg.animate-spin')) record.spinnerInsideWrapper[id] = true;
        else if (!record.spinnerInsideWrapper[id]) record.spinnerLessWrapper[id] = true;
      });
      if (document.querySelector('[class*="animate-pulse"]')) record.sawPulsingBar = true;
      if (document.querySelector('[data-testid$="-value"].animate-value-update')) record.sawValueUpdateClass = true;
    }
    new MutationObserver(function () { scan(); }).observe(document, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['class'],
    });
  })();
`;

interface DomRecord {
  spinnerLessWrapper: Record<string, boolean>;
  spinnerInsideWrapper: Record<string, boolean>;
  sawPulsingBar: boolean;
  sawValueUpdateClass: boolean;
}

const readRecord = (page: Page) => page.evaluate(() => (window as unknown as { __domRecord: DomRecord }).__domRecord);

/** One project with the default columns, as every other pop-out spec seeds. */
function projectSeed(configLines: string): string {
  return `
    window.__mockPreConfigure(function (state) {
      var nowIso = new Date().toISOString();
      state.projects.push({ id: '${PROJECT_ID}', name: 'Popout Loading', path: '/mock/popout-loading', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: nowIso, created_at: nowIso });
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-popout-' + index, position: index, created_at: nowIso }));
      });
      ${configLines}
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

/** A page booted as a detached window of `kind`, with `extraScript` run after the mock installs. */
async function launchPopOut(
  kind: string,
  params: Record<string, unknown>,
  seedScript: string,
  extraScript = '',
): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  await page.addInitScript(DOM_RECORDER);
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(`${seedScript}
    ${extraScript}
    window.electronAPI.popOut.descriptor = { kind: ${JSON.stringify(kind)}, params: ${JSON.stringify(params)} };`);
  await gotoVite(page, VITE_URL);
  return { browser, page };
}

const WORKFLOW_SEED = `
  window.__mockWorkflows = [
    { projectId: '${PROJECT_ID}', workflow: { id: 'wf-loading', title: 'Harden the API', state: 'running', color_slot: 3, created_at: new Date().toISOString(), started_at: new Date().toISOString() } },
  ];
`;

const HOLD_WORKFLOWS_LIST = `
  (function () {
    var original = window.electronAPI.workflows.listAll.bind(window.electronAPI.workflows);
    window.__releaseWorkflows = null;
    window.electronAPI.workflows.listAll = function () {
      return new Promise(function (resolve) {
        window.__releaseWorkflows = function () { resolve(original()); };
      });
    };
  })();
`;

test('the Workflows window draws no toolbar over a list not yet read, and its spinner arrives after the wait', async () => {
  const { browser, page } = await launchPopOut('workflows', { homeProjectId: PROJECT_ID }, projectSeed('') + WORKFLOW_SEED, HOLD_WORKFLOWS_LIST);
  try {
    await test.step('held: the header and one spinner stand where the list goes, with no toolbar or column headers', async () => {
      await expect(page.getByTestId('workflows-list')).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('workflows-loading')).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('workflows-toolbar')).toHaveCount(0);
      await expect(page.getByTestId('workflows-column-headers')).toHaveCount(0);
      // The wait is the component's own: the spinner arrives after the wrapper did.
      await expect(page.getByTestId('workflows-loading').locator('svg.animate-spin')).toBeVisible();
      const record = await readRecord(page);
      expect(record.spinnerLessWrapper['workflows-loading']).toBe(true);
      expect(record.spinnerInsideWrapper['workflows-loading']).toBe(true);
    });

    await test.step('released: the toolbar shows and the loading block is gone', async () => {
      await page.evaluate(() => (window as unknown as { __releaseWorkflows: () => void }).__releaseWorkflows());
      await expect(page.getByTestId('workflows-toolbar')).toBeVisible();
      await expect(page.getByTestId('workflows-loading')).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

// The list read answers as the test says: 'fail' rejects every read (StrictMode can run the first
// load twice and the store reruns a pending read, so a single failure would not hold), 'hold'
// leaves a read open until released, 'pass' answers with the seeded list.
const SCRIPTED_WORKFLOWS_LIST = `
  (function () {
    var original = window.electronAPI.workflows.listAll.bind(window.electronAPI.workflows);
    window.__workflowsMode = 'fail';
    window.__workflowsHeld = [];
    window.__releaseWorkflows = function () {
      var held = window.__workflowsHeld;
      window.__workflowsHeld = [];
      held.forEach(function (release) { release(); });
    };
    window.electronAPI.workflows.listAll = function () {
      if (window.__workflowsMode === 'fail') return Promise.reject(new Error('every project is busy'));
      if (window.__workflowsMode === 'hold') {
        return new Promise(function (resolve) {
          window.__workflowsHeld.push(function () { resolve(original()); });
        });
      }
      return original();
    };
  })();
`;

test('a Workflows window whose first read failed says so with Retry, and Retry brings the spinner back, then the list', async () => {
  const { browser, page } = await launchPopOut('workflows', { homeProjectId: PROJECT_ID }, projectSeed('') + WORKFLOW_SEED, SCRIPTED_WORKFLOWS_LIST);
  const setMode = (mode: string) => page.evaluate((next) => { (window as unknown as { __workflowsMode: string }).__workflowsMode = next; }, mode);
  try {
    await test.step('failed: the failure line and Retry stand where the list goes, with no toolbar, headers or spinner block', async () => {
      await expect(page.getByTestId('workflows-load-failed')).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('workflows-load-retry')).toBeVisible();
      await settleFrames(page, 10);
      await expect(page.getByTestId('workflows-load-failed')).toBeVisible();
      await expect(page.getByTestId('workflows-toolbar')).toHaveCount(0);
      await expect(page.getByTestId('workflows-column-headers')).toHaveCount(0);
      await expect(page.getByTestId('workflows-loading')).toHaveCount(0);
    });

    await test.step('Retry: while the read is out the loading block is back and the failure line is gone', async () => {
      await setMode('hold');
      await page.getByTestId('workflows-load-retry').click();
      await expect(page.getByTestId('workflows-loading')).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('workflows-load-failed')).toHaveCount(0);
      await expect(page.getByTestId('workflows-toolbar')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __workflowsHeld: unknown[] }).__workflowsHeld.length)).toBeGreaterThan(0);
    });

    await test.step('answered: the toolbar shows, with no loading block and no failure line', async () => {
      await setMode('pass');
      await page.evaluate(() => (window as unknown as { __releaseWorkflows: () => void }).__releaseWorkflows());
      await expect(page.getByTestId('workflows-toolbar')).toBeVisible();
      await expect(page.getByTestId('workflows-loading')).toHaveCount(0);
      await expect(page.getByTestId('workflows-load-failed')).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

test('the Knowledge Graph window names the read, draws no pulsing bar, and lets the notice go', async () => {
  const hold = `
    (function () {
      var original = window.electronAPI.knowledgeGraph.graphSnapshot.bind(window.electronAPI.knowledgeGraph);
      window.electronAPI.knowledgeGraph.graphSnapshot = function () {
        var args = arguments;
        return new Promise(function (resolve) {
          window.__releaseSnapshot = function () { resolve(original.apply(null, args)); };
        });
      };
    })();
  `;
  const seed = projectSeed(`state.config.knowledgeGraph = Object.assign({}, state.config.knowledgeGraph, { enabled: true });`);
  const { browser, page } = await launchPopOut('knowledge-graph', {}, seed, hold);
  try {
    const notice = page.getByTestId('knowledge-graph-reading');
    await expect(notice).toBeVisible({ timeout: 15000 });
    await expect(notice).toContainText('Reading the index');
    await expect(notice).toContainText('Loading what this project has indexed.');
    expect((await readRecord(page)).sawPulsingBar).toBe(false);

    await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __releaseSnapshot?: unknown }).__releaseSnapshot)).toBe('function');
    await page.evaluate(() => (window as unknown as { __releaseSnapshot: () => void }).__releaseSnapshot());
    await expect(notice).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

const TILE_IDS = [
  'kpi-tokens', 'kpi-cost', 'kpi-burn-rate', 'kpi-sessions', 'kpi-tool-calls', 'kpi-lines',
  'kpi-files', 'kpi-cache', 'kpi-subagents', 'kpi-compactions', 'kpi-avg-session',
];

const HOLD_USAGE_STATS = `
  (function () {
    var usage = window.electronAPI.usage;
    // Holds the next read. Called again from a test to hold a later one.
    window.__holdNextStats = function () {
      window.__releaseStats = null;
      usage.__dashboardStatsFixture = function () {
        var args = arguments;
        return new Promise(function (resolve) {
          window.__releaseStats = function () {
            usage.__dashboardStatsFixture = null;
            resolve(usage.getDashboardStats.apply(usage, args));
          };
        });
      };
    };
    window.__holdNextStats();
  })();
`;

/** Where the range buttons start, which is what moves when the switch beside them comes or goes. */
async function periodGroupLeft(page: Page): Promise<number> {
  const box = await page.getByTestId('stats-period-group').boundingBox();
  if (!box || box.width === 0) throw new Error('the range buttons are not laid out');
  return box.x;
}

test('the Usage window pulses its tiles in place while the read is out, and lands without a value pulse', async () => {
  const { browser, page } = await launchPopOut('stats', {}, projectSeed(''), HOLD_USAGE_STATS);
  try {
    let heldStripHeight = 0;
    let heldPeriodLeft = 0;
    await test.step('held: every tile is busy with an empty value, the Background row and charts hold their place', async () => {
      await expect(page.getByTestId('kpi-compact-strip')).toBeVisible({ timeout: 15000 });
      // Nothing is read, so whether there is a cost is not known: the switch's place pulses.
      await expect(page.getByTestId('stats-metric-loading')).toBeVisible();
      await expect(page.getByTestId('stats-metric-group')).toHaveCount(0);
      heldPeriodLeft = await periodGroupLeft(page);
      for (const tileId of TILE_IDS) {
        await expect(page.getByTestId(tileId)).toHaveAttribute('aria-busy', 'true');
        await expect(page.getByTestId(`${tileId}-value`)).toHaveText('');
      }
      await expect(page.getByTestId('background-card-loading')).toBeVisible();
      await expect(page.getByTestId('background-card-empty')).toHaveCount(0);
      const chartCards = page.getByTestId('chart-card-loading');
      expect(await chartCards.count()).toBeGreaterThan(0);
      await expect(chartCards.locator('svg')).toHaveCount(0);
      heldStripHeight = (await page.getByTestId('kpi-compact-strip').boundingBox())?.height ?? 0;
      expect(heldStripHeight).toBeGreaterThan(0);
    });

    await test.step('released: figures show, nothing is busy, and no value pulsed', async () => {
      await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __releaseStats?: unknown }).__releaseStats)).toBe('function');
      await page.evaluate(() => (window as unknown as { __releaseStats: () => void }).__releaseStats());
      await expect(page.getByTestId('kpi-cost-value')).toContainText('$');
      for (const tileId of TILE_IDS) {
        await expect(page.getByTestId(tileId)).not.toHaveAttribute('aria-busy', 'true');
      }
      await expect(page.getByTestId('background-card-loading')).toHaveCount(0);
      await settleFrames(page, 10);
      expect((await readRecord(page)).sawValueUpdateClass).toBe(false);
      const releasedStripHeight = (await page.getByTestId('kpi-compact-strip').boundingBox())?.height ?? 0;
      // A real tolerance, not a pixel match: the loading tile keeps the landed tile's size.
      expect(Math.abs(releasedStripHeight - heldStripHeight)).toBeLessThanOrEqual(3);
      // The switch took the place its bar held, so the range buttons did not move.
      await expect(page.getByTestId('stats-metric-group')).toBeVisible();
      await expect(page.getByTestId('stats-metric-loading')).toHaveCount(0);
      expect(Math.abs((await periodGroupLeft(page)) - heldPeriodLeft)).toBeLessThanOrEqual(3);
    });

    await test.step('a range not read yet keeps the switch, and the range buttons stay under the pointer', async () => {
      const landedPeriodLeft = await periodGroupLeft(page);
      await page.evaluate(() => (window as unknown as { __holdNextStats: () => void }).__holdNextStats());
      await page.getByTestId('stats-period-group').getByRole('button', { name: 'This Week' }).click();
      // The new range's read is out: its tiles pulse again.
      await expect(page.getByTestId('kpi-cost')).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('stats-metric-group')).toBeVisible();
      await expect(page.getByTestId('stats-metric-loading')).toHaveCount(0);
      expect(Math.abs((await periodGroupLeft(page)) - landedPeriodLeft)).toBeLessThanOrEqual(3);

      await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __releaseStats?: unknown }).__releaseStats)).toBe('function');
      await page.evaluate(() => (window as unknown as { __releaseStats: () => void }).__releaseStats());
      await expect(page.getByTestId('kpi-cost')).not.toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('stats-metric-group')).toBeVisible();
    });
  } finally {
    await browser.close();
  }
});

test('the Usage window sends one first read, for the saved range and the current project', async () => {
  const seed = projectSeed(`state.config.usageStatsPeriod = 'week'; state.config.usageStatsScope = 'project';`);
  const { browser, page } = await launchPopOut('stats', {}, seed);
  try {
    await expect(page.getByTestId('kpi-cost-value')).toContainText('$', { timeout: 15000 });
    await settleFrames(page, 10);
    const calls = await page.evaluate(() => (window as unknown as {
      electronAPI: { usage: { __getDashboardStatsCalls: Array<{ scope: unknown; period: string }> } };
    }).electronAPI.usage.__getDashboardStatsCalls.map((call) => ({ scope: call.scope, period: call.period })));
    expect(calls).toEqual([{ scope: { kind: 'project', projectId: PROJECT_ID }, period: 'week' }]);
  } finally {
    await browser.close();
  }
});
