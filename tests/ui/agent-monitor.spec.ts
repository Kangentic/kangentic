/**
 * UI tests for the cross-project Agent Monitor: the full-surface overlay opened
 * from the title-bar activity button (Mod+Shift+M).
 *
 * The point of the feature is that it shows sessions from EVERY registered
 * project while only one board is open, so the fixture seeds two projects and
 * asserts rows from both are present at once.
 *
 * Layout is asserted through the container's `data-layout` / `data-columns`
 * attributes rather than geometry: CI runs headless Linux, where font metrics and
 * scrollbar widths differ, and pixel-exact layout assertions are banned.
 *
 * Each test launches its own browser (no cross-test state).
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, computedColor, ensureCommandTerminal } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_A = 'proj-monitor-a';
const PROJECT_B = 'proj-monitor-b';

/**
 * Two projects, each with one live session, plus one paused and one finished so
 * every bucket and the hide-inactive filter have something to act on. Only
 * project A is open, which is exactly the condition the monitor exists for.
 */
function monitorPreConfig(): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      [
        { id: '${PROJECT_A}', name: 'Monitor Alpha', path: '/mock/monitor-a' },
        { id: '${PROJECT_B}', name: 'Monitor Beta', path: '/mock/monitor-b' },
      ].forEach(function (proj) {
        state.projects.push({
          id: proj.id,
          name: proj.name,
          path: proj.path,
          github_url: null,
          default_agent: 'claude',
          last_opened: ts,
          created_at: ts,
        });
      });

      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        state.swimlanes.push({
          id: 'lane-monitor-' + index,
          name: lane.name,
          role: lane.role,
          color: lane.color,
          icon: lane.icon,
          is_archived: lane.is_archived,
          permission_strategy: lane.permission_strategy || null,
          auto_spawn: lane.auto_spawn || false,
          position: index,
          created_at: ts,
        });
      });

      // Real board tasks behind the monitor rows below. The rows themselves are
      // seeded synthetically (they come from main's aggregator, not the board),
      // but opening one mounts the REAL task detail, which resolves the task from
      // the board store - so a row with no task behind it can be listed and never
      // opened. Ids match the rows' taskId.
      [
        { id: 'task-a', title: 'Fix PTY capture race', display_id: 142 },
        { id: 'task-b', title: 'Landing copy pass', display_id: 7 },
        { id: 'task-c', title: 'Paused work', display_id: 9 },
      ].forEach(function (seed, index) {
        state.tasks.push({
          id: seed.id,
          title: seed.title,
          description: '',
          display_id: seed.display_id,
          swimlane_id: 'lane-monitor-0',
          position: index,
          labels: [],
          priority: 0,
          run_mode: 'agent',
          archived_at: null,
          created_at: ts,
          updated_at: ts,
        });
      });

      // Live sessions behind the two openable rows. Without these the detail
      // mounts its no-session description branch, and the terminal-ownership
      // assertions below would pass vacuously.
      [
        { id: 'sess-working', taskId: 'task-a', projectId: '${PROJECT_A}', cwd: '/mock/monitor-a' },
        { id: 'sess-other-project', taskId: 'task-b', projectId: '${PROJECT_B}', cwd: '/mock/monitor-b' },
      ].forEach(function (seed, index) {
        state.sessions.push({
          id: seed.id,
          taskId: seed.taskId,
          projectId: seed.projectId,
          pid: 4200 + index,
          status: 'running',
          shell: 'bash',
          cwd: seed.cwd,
          startedAt: ts,
          exitCode: null,
        });
      });

      return { currentProjectId: '${PROJECT_A}' };
    });

    window.__mockMonitorRows = [
      {
        // The one labelled row in the fixture. Every other row here has
        // labels: [] and priority 0, so the conditional TaskPills block
        // (labels or a priority) went unexercised without it. It also
        // gives the density test a labelled card to compare against an
        // unlabelled one, which is what proves the well no longer sizes itself
        // off label presence. Put on sess-working rather than a new row. A new
        // row would shift every count-based assertion in this file
        // (cards/tableRows/liveOnly counts), while adding a label to an
        // existing row changes nothing any other test checks.
        sessionId: 'sess-working', projectId: '${PROJECT_A}', projectName: 'Monitor Alpha',
        taskId: 'task-a', taskTitle: 'Fix PTY capture race', outputPeek: ['npm run typecheck', 'no errors'], displayId: 142,
        columnName: 'Testing', commandTerminalBranch: null, priority: 0, labels: ['bug'], prUrl: null, prNumber: null, prState: null,
        agentName: 'claude', modelDisplayName: 'Opus 5', effort: 'xhigh', permissionMode: 'plan',
        startedAt: '2026-01-01T00:00:00.000Z', exitedAt: null,
        status: 'running', activity: 'thinking', activityReason: null,
        lastEvent: null, contextPercent: 62, isolated: false, isCommandTerminal: false,
        // The step track the card's strip draws, on an existing row for the
        // reason the label is: a new row would shift every count in this file.
        track: {
          steps: [
            { swimlaneId: 'lane-monitor-1', name: 'Planning', color: '#8b5cf6', icon: 'map', state: 'done', finishedAt: null },
            { swimlaneId: 'lane-monitor-4', name: 'Testing', color: '#06b6d4', icon: 'flask-conical', state: 'current', finishedAt: null },
            { swimlaneId: 'lane-monitor-5', name: 'Merge', color: '#f97316', icon: 'merge', state: 'ahead', finishedAt: null }
          ],
          ends: null, place: 'working'
        }
      },
      {
        sessionId: 'sess-other-project', projectId: '${PROJECT_B}', projectName: 'Monitor Beta',
        taskId: 'task-b', taskTitle: 'Landing copy pass', outputPeek: [], displayId: 7,
        columnName: 'Doing', commandTerminalBranch: null, priority: 0, labels: [], prUrl: null, prNumber: null, prState: null,
        agentName: 'claude', modelDisplayName: 'Sonnet 5', effort: 'medium', permissionMode: 'auto',
        startedAt: '2026-01-01T00:02:00.000Z', exitedAt: null,
        status: 'running', activity: 'thinking', activityReason: null,
        lastEvent: null, contextPercent: null, isolated: false, isCommandTerminal: false,
        // A workflow task, for the strip's workflow label and the table's Workflow column.
        workflow: { id: 'wf-monitor', title: 'Launch week', colorSlot: 2 }
      },
      {
        sessionId: 'sess-paused', projectId: '${PROJECT_A}', projectName: 'Monitor Alpha',
        taskId: 'task-c', taskTitle: 'Paused work', outputPeek: [], displayId: 9,
        columnName: 'To Do', commandTerminalBranch: null, priority: 0, labels: [], prUrl: null, prNumber: null, prState: null,
        agentName: 'claude', modelDisplayName: null, effort: null, permissionMode: null,
        startedAt: '2026-01-01T00:03:00.000Z', exitedAt: null,
        status: 'suspended', activity: null, activityReason: null,
        lastEvent: null, contextPercent: null, isolated: false, isCommandTerminal: false
      },
      {
        // A Command Terminal: no task, so no ticket / column / labels, and its
        // title is the slot-numbered name main assigns. The monitor is the only
        // surface that can show these at all.
        sessionId: 'sess-command-terminal', projectId: '${PROJECT_B}', projectName: 'Monitor Beta',
        taskId: 'transient-1', taskTitle: 'Command Terminal 2',
        outputPeek: ['git status', 'nothing to commit'], displayId: null,
        columnName: '', commandTerminalBranch: 'main', priority: 0, labels: [], prUrl: null, prNumber: null, prState: null,
        agentName: 'claude', modelDisplayName: 'Opus 5', effort: null, permissionMode: null,
        startedAt: '2026-01-01T00:04:00.000Z', exitedAt: null,
        status: 'running', activity: 'thinking', activityReason: null,
        lastEvent: null, contextPercent: null, isolated: false, isCommandTerminal: true
      }
    ];
  `;
}

/**
 * Exactly one project has ever had a session, and its Projects filter is
 * already persisted. Exercises the visibility gate's OR-clause: with a single
 * represented project the "2+ options" half can never fire, so only a
 * persisted `projectFilter` naming that lone project keeps the control (and
 * its Clear) reachable.
 */
function singleProjectMonitorPreConfig(): string {
  return `
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();
      state.projects.push({
        id: '${PROJECT_A}',
        name: 'Monitor Alpha',
        path: '/mock/monitor-a',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
        state.swimlanes.push({
          id: 'lane-monitor-single-' + index,
          name: lane.name,
          role: lane.role,
          color: lane.color,
          icon: lane.icon,
          is_archived: lane.is_archived,
          permission_strategy: lane.permission_strategy || null,
          auto_spawn: lane.auto_spawn || false,
          position: index,
          created_at: ts,
        });
      });

      state.tasks.push({
        id: 'task-single-a',
        title: 'Solo project task',
        description: '',
        display_id: 501,
        swimlane_id: 'lane-monitor-single-0',
        position: 0,
        labels: [],
        priority: 0,
        run_mode: 'agent',
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });

      state.sessions.push({
        id: 'sess-single-a',
        taskId: 'task-single-a',
        projectId: '${PROJECT_A}',
        pid: 5300,
        status: 'running',
        shell: 'bash',
        cwd: '/mock/monitor-a',
        startedAt: ts,
        exitCode: null,
      });

      // Persisted ahead of any snapshot, exactly the boot-order scenario the
      // toolbar's numerator/denominator comment describes.
      state.config.monitor.projectFilter = ['${PROJECT_A}'];

      return { currentProjectId: '${PROJECT_A}' };
    });

    window.__mockMonitorRows = [
      {
        sessionId: 'sess-single-a', projectId: '${PROJECT_A}', projectName: 'Monitor Alpha',
        taskId: 'task-single-a', taskTitle: 'Solo project task', outputPeek: [], displayId: 501,
        columnName: 'To Do', commandTerminalBranch: null, priority: 0, labels: [], prUrl: null, prNumber: null, prState: null,
        agentName: 'claude', modelDisplayName: 'Opus 5', effort: 'medium', permissionMode: 'auto',
        startedAt: '2026-01-01T00:00:00.000Z', exitedAt: null,
        status: 'running', activity: 'thinking', activityReason: null,
        lastEvent: null, contextPercent: null, isolated: false, isCommandTerminal: false
      }
    ];
  `;
}

async function launchWithState(preConfigScript: string, clockTime?: Date): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  // A fake clock that still runs in real time, so the app boots as usual and a spec moves it with fastForward.
  if (clockTime) await page.clock.install({ time: clockTime });

  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfigScript);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });

  return { browser, page };
}

/** Write a global config field through the real path the settings controls use. */
async function setConfig(page: Page, partial: Record<string, string | boolean>): Promise<void> {
  await page.evaluate((value) => {
    const stores = (window as unknown as {
      __zustandStores?: { config: { getState: () => { updateConfig: (partial: Record<string, string | boolean>) => Promise<void> } } };
    }).__zustandStores;
    return stores?.config.getState().updateConfig(value);
  }, partial);
}

/**
 * A card's title truncates, so hovering it opens a tip with the WHOLE title; the card around it
 * has no tip of its own. The tip is read off `[data-tooltip]` because a tip that repeats its
 * trigger's text is not exposed as a description, so the accessible description cannot see it.
 */
async function expectTitleTipOnHover(page: Page, title: Locator, fullTitle: string): Promise<void> {
  await title.hover();
  await expect(page.locator('[data-tooltip]'), `hovering the title of "${fullTitle}" opens no tip with the whole title`).toHaveText(fullTitle);
  // Off the title, and wait for its tip to go, so the next hover starts with none open.
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-tooltip]')).toHaveCount(0);
}

async function openMonitor(page: Page): Promise<void> {
  await page.locator('[data-testid="agent-monitor-button"]').click();
  await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'visible', timeout: 10000 });
  // The body is lazy; wait for real content rather than the skeleton.
  await page.locator('[data-testid="monitor-grid"]').waitFor({ state: 'visible', timeout: 10000 });
}

test.describe('agent monitor', () => {
  // One boot for the read-only checks of the default monitor seed. Each step keeps the title of the
  // test it came from, so a failure still names the case.
  test('the default monitor seed: its cards, strips, peeks, footers and summary tiles', async () => {
    test.slow();
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      await test.step('lists sessions from every project while only one board is open', async () => {
        const cards = page.locator('[data-testid="monitor-card"]');
        await expect(cards).toHaveCount(4);

        // The whole point: a session owned by the project that is NOT open. Its
        // project is named by the SECTION (grouping defaults to project), and the
        // card's strip names it too, as the Workflows canvas card does on every
        // card, so a card has one shape in every grouping.
        await expect(page.locator('[data-session-id="sess-other-project"]')).toBeVisible();
        await expect(page.locator('[data-testid="monitor-group-header"]', { hasText: 'Monitor Beta' }))
          .toBeVisible();
        await expect(
          page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-project"]'),
        ).toContainText('Monitor Beta');

        // Command Terminals appear here and ONLY here: they have no task, so no
        // board card, and the Command Terminal layer only shows the open project.
        // The title carries its slot number so two terminals are tellable apart.
        await expect(
          page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-title"]'),
        ).toHaveText('Command Terminal 2');
      });

      await test.step('every card shows live terminal output, and a terminal reads as a terminal', async () => {
        // The peek replaced the static task-description excerpt, and it applies to
        // BOTH row kinds - that uniformity is the point. A task agent shows it...
        await expect(
          page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-peek"]'),
        ).toContainText('npm run typecheck');
        // ...and so does a Command Terminal, whose card was previously empty
        // because a terminal has no description to show.
        await expect(
          page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-peek"]'),
        ).toContainText('nothing to commit');

        // With both kinds showing terminal text, the state glyph is what separates
        // them. `data-mark` is the branding mark's own test contract.
        await expect(
          page.locator('[data-testid="monitor-page"] [data-session-id="sess-working"] svg[data-mark]'),
        ).toHaveAttribute('data-mark', 'agent-working');
        await expect(
          page.locator('[data-testid="monitor-page"] [data-session-id="sess-command-terminal"] svg[data-mark]'),
        ).toHaveAttribute('data-mark', 'terminal-working');
      });

      await test.step('the strip names the project, then the workflow or a Command Terminal\'s branch, with the column as the track\'s marker', async () => {
        // The strip answers "where is this session working" on every card kind, as
        // the board and Workflows canvas cards do: the project on the left, the
        // column as the step track's own marker on the right. A Command Terminal has
        // no column, so its branch stands in for it.
        const taskStrip = page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-strip"]');
        await expect(taskStrip.locator('[data-testid="monitor-card-project"]')).toContainText('Monitor Alpha');
        const marker = taskStrip.locator('[data-testid="workflow-step-marker"]');
        await expect(marker).toHaveAttribute('data-step-state', 'current');
        await expect(marker).toHaveAccessibleName('Testing: now');
        // A plain task grows neither a workflow nor a branch.
        await expect(taskStrip.locator('[data-testid="monitor-card-workflow"]')).toHaveCount(0);
        await expect(taskStrip.locator('[data-testid="monitor-card-branch"]')).toHaveCount(0);

        const workflowStrip = page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-strip"]');
        await expect(workflowStrip.locator('[data-testid="monitor-card-workflow"]')).toContainText('Launch week');

        const terminalStrip = page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-strip"]');
        await expect(terminalStrip.locator('[data-testid="monitor-card-project"]')).toContainText('Monitor Beta');
        await expect(terminalStrip.locator('[data-testid="monitor-card-branch"]')).toContainText('main');
        await expect(terminalStrip.locator('[data-testid="workflow-step-track"]')).toHaveCount(0);

        // The eyebrow row and its activity pill are gone; the strip replaced them.
        await expect(page.locator('[data-testid="monitor-card-origin"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="monitor-card-activity"]')).toHaveCount(0);
      });

      await test.step('a session with no captured output renders no peek well at all', async () => {
        // `OutputPeek` returns null when `lines.length === 0`. sess-paused and
        // sess-other-project both seed outputPeek: [] and exercise that early
        // return on every run, but nothing asserted its effect - a regression to
        // an empty, visible well would have gone unnoticed.
        await expect(page.locator('[data-session-id="sess-paused"] [data-testid="monitor-card-peek"]')).toHaveCount(0);
        await expect(
          page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-peek"]'),
        ).toHaveCount(0);
      });

      await test.step('the monitor card footer draws the same rule the board card does', async () => {
        // This used to be the opposite assertion. MonitorCard passed divider={false}
        // on the grounds that its peek well already closed the content region, which
        // stopped being true once a card could show a plain description instead and
        // land with nothing between its text and the model line. The two cards are
        // one design, so the footer is the board card's, prop for prop.
        const footer = page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-usage"]');
        await expect(footer).toBeVisible();
        await expect(footer).toHaveClass(/border-t/);
      });

      await test.step('an unknown context window reads "-", never a fabricated 0%', async () => {
        // sess-other-project and sess-command-terminal both carry contextPercent:
        // null (no status.json has arrived for them yet). Before this fix
        // MonitorCard passed `percent={row.contextPercent ?? 0}` straight through,
        // so ContextUsageFooter printed a confident "0%" for a value it never
        // actually had - indistinguishable from a session that is genuinely empty.
        // sess-working's known, nonzero window (62%) proves the known path is
        // untouched. (sess-paused draws the board's Paused footer instead.)
        //
        // Scoped to the percent span (`monitor-card-usage-percent`), not the whole
        // footer: the model-name span can independently render "-", so an
        // assertion against the footer as a whole is satisfied by either half and
        // does not actually pin the percent label.
        const unknownIds = ['sess-other-project', 'sess-command-terminal'];
        for (const id of unknownIds) {
          const footer = page.locator(`[data-session-id="${id}"] [data-testid="monitor-card-usage"]`);
          const percentLabel = footer.locator('[data-testid="monitor-card-usage-percent"]');
          await expect(percentLabel).toHaveText('-');
          await expect(footer).toHaveAttribute('data-context-window', 'unknown');
        }

        const knownFooter = page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-usage"]');
        await expect(knownFooter.locator('[data-testid="monitor-card-usage-percent"]')).toHaveText('62%');
        await expect(knownFooter).not.toHaveAttribute('data-context-window', 'unknown');
      });

      await test.step('each summary tile describes what it counts in one full sentence', async () => {
        // A tile is a plain div with a Tooltip around it, so its hover text lands on the div as its
        // accessible description. A rewrite once cut each tip to a trailing fragment ("on a response
        // from you, ..."), which no other assertion in this file reads. Exact strings, so a fragment,
        // a swapped pair of tiles, or a dropped clause all fail.
        await expect(page.locator('[data-testid="monitor-summary-needs-you"]')).toHaveAccessibleDescription(
          'Agents waiting on a response from you, across every project in view',
        );
        await expect(page.locator('[data-testid="monitor-summary-working"]')).toHaveAccessibleDescription(
          'Agents actively running right now, across every project in view',
        );
        await expect(page.locator('[data-testid="monitor-summary-idle"]')).toHaveAccessibleDescription(
          'Sessions you paused, plus any queued waiting for a free slot',
        );
        await expect(page.locator('[data-testid="monitor-summary-projects"]')).toHaveAccessibleDescription(
          'Projects in view with at least one live session',
        );
      });
    } finally {
      await browser.close();
    }
  });

  test('the state mark carries the engine\'s reason as its tip, on the slot that takes the pointer', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-working'
          ? Object.assign({}, row, { activity: 'permission', activityReason: { kind: 'permission', since: Date.now() - 60000, waitKind: 'approval' } })
          : row
      ))));

      // An approval wears the board card's quartered shield (#452), not the envelope.
      const mark = page.locator('[data-testid="monitor-page"] [data-session-id="sess-working"] svg[data-mark]');
      await expect(mark).toHaveAttribute('data-mark', 'agent-approval');
      // The slot, not the mark: the mark inside an IconSlot takes no pointer.
      const slot = mark.locator('xpath=..');
      await expect(slot).toHaveCSS('pointer-events', 'auto');
      await expect(mark).toHaveCSS('pointer-events', 'none');
      // The mark names itself with the reason, so the tip adds no description
      // that would read the same words twice.
      await expect(mark).toHaveAccessibleName(/^Waiting for your approval for /);
      await expect(slot).toHaveAccessibleDescription('');
      await slot.hover();
      await expect(page.getByRole('tooltip').filter({ hasText: 'Waiting for your approval for' })).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('a stopped card wears the board card\'s pennant here too, and has no tip', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-working'
          ? Object.assign({}, row, { activity: 'idle', activityReason: { kind: 'idle', since: Date.now() - 60000, stopped: true } })
          : row
      ))));

      const mark = page.locator('[data-testid="monitor-page"] [data-session-id="sess-working"] svg[data-mark]');
      await expect(mark).toHaveAttribute('data-mark', 'agent-stopped');
      await expect(mark).toHaveAccessibleName('Stopped');
      await mark.locator('xpath=..').hover();
      await expect(page.getByRole('tooltip')).toHaveCount(0);

      // The table asks the same function, and its cell names the mark too.
      await page.locator('[data-testid="monitor-layout-table"]').click();
      const tableMark = page.locator('[data-testid="monitor-table-row"]', { hasText: 'Fix PTY capture race' }).locator('svg[data-mark]');
      await expect(tableMark).toHaveAttribute('data-mark', 'agent-stopped');
      await expect(tableMark).toHaveAccessibleName('Stopped');
    } finally {
      await browser.close();
    }
  });

  test('the footer says Starting, Queued or Paused as the board card does, and a parked card draws no mark', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      // sess-paused is suspended: no state mark, as the board card draws none,
      // and its footer says Paused rather than a model it is not running.
      const parked = page.locator('[data-session-id="sess-paused"]');
      await expect(parked.locator('[data-testid="monitor-card-status"]')).toHaveText('Paused');
      await expect(parked.getByLabel('Paused', { exact: true })).toHaveCount(0);
      await expect(parked.locator('[data-testid="monitor-card-usage"]')).toHaveCount(0);

      // The idle timeout's pause reads "Paused while idle" here as on the board
      // card (#1104); a user's pause keeps "Paused". Red-green: drop
      // `suspendedBy={row.suspendedBy}` in MonitorCard and the first reads "Paused".
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-paused' ? Object.assign({}, row, { suspendedBy: 'auto' }) : row
      ))));
      await expect(parked.locator('[data-testid="monitor-card-status"]')).toHaveText('Paused while idle');
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-paused' ? Object.assign({}, row, { suspendedBy: 'user' }) : row
      ))));
      await expect(parked.locator('[data-testid="monitor-card-status"]')).toHaveText('Paused');

      // A start that never reached an agent says so here as on the board card.
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-paused' ? Object.assign({}, row, { startBlockedReason: 'never-started' }) : row
      ))));
      await expect(parked.locator('[data-testid="monitor-card-status"]')).toHaveText('Didn\'t start');

      // A running agent that has not named its model yet is still starting, and
      // a queued session is waiting for a slot.
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => {
        if (row.sessionId === 'sess-other-project') return Object.assign({}, row, { modelReported: false });
        if (row.sessionId === 'sess-paused') return Object.assign({}, row, { status: 'queued' });
        return row;
      })));
      await expect(page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-usage"]'))
        .toHaveText('Starting agent...');
      await expect(parked.locator('[data-testid="monitor-card-status"]')).toHaveText('Queued...');
      // A row that has reported keeps its model line.
      await expect(page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-usage-model"]'))
        .toHaveText('Opus 5');

      // So is one whose shell has not run its command yet, whatever model the spawn named (#1424).
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-working' ? Object.assign({}, row, { startSlow: true }) : row
      ))));
      await expect(page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-usage"]'))
        .toHaveText('Starting agent...');

      // An agent with no telemetry channel never reports a model, so its card
      // says so in its adapter's words rather than starting forever.
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-other-project' ? Object.assign({}, row, { agentName: 'droid', modelReported: false }) : row
      ))));
      const droidFooter = page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-usage"]');
      await expect(droidFooter).toContainText('Telemetry: TUI only');
      await expect(droidFooter).not.toContainText('Starting agent...');
    } finally {
      await browser.close();
    }
  });

  test('the card follows compact density, the Ticket Numbers setting and the browser globe, as the board card does', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-working'
          ? Object.assign({}, row, { prUrl: 'https://github.com/owner/repo/pull/7', prNumber: 7, prState: 'open', browserRunning: true })
          : row
      ))));
      // The UI mock starts with Ticket Numbers off; the app's default is on.
      await setConfig(page, { showTaskNumbers: true });
      const card = page.locator('[data-session-id="sess-working"]');
      await expect(card.locator('[data-testid="monitor-card-display-id"]')).toHaveText('#142');
      await expect(card.locator('[data-testid="monitor-card-browser-alive"]')).toBeVisible();
      await expect(card.locator('[data-testid="monitor-card-pr-link"]')).toBeVisible();
      await expect(card.locator('[data-testid="monitor-card-usage"]')).toBeVisible();
      // Only the row whose task has a browser running wears the globe.
      await expect(page.locator('[data-testid="monitor-card-browser-alive"]')).toHaveCount(1);

      await setConfig(page, { cardDensity: 'compact' });
      await expect(card.locator('[data-testid="monitor-card-usage"]')).toHaveCount(0);
      await expect(card.locator('[data-testid="monitor-card-pr-link"]')).toHaveCount(0);

      await setConfig(page, { showTaskNumbers: false });
      await expect(card.locator('[data-testid="monitor-card-display-id"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('the table names the workflow and the automations, and speaks the Column Manager\'s labels', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-paused' ? Object.assign({}, row, { automationsDisabled: true }) : row
      ))));
      await page.locator('[data-testid="monitor-layout-table"]').click();
      await expect(page.locator('[data-testid="monitor-table-row"]')).toHaveCount(4);
      await expect(page.locator('th', { hasText: 'Workflow' }).first()).toBeVisible();
      await expect(page.locator('th', { hasText: 'Automations' }).first()).toBeVisible();

      const rowOf = (taskTitle: string) => page.locator('[data-testid="monitor-table-row"]', { hasText: taskTitle });
      await expect(rowOf('Landing copy pass').locator('[data-testid="monitor-table-workflow"]')).toHaveText('Launch week');
      await expect(rowOf('Fix PTY capture race').locator('[data-testid="monitor-table-workflow"]')).toHaveCount(0);
      // Paused, the non-default value, is the chip; On is plain text.
      await expect(rowOf('Paused work').locator('[data-testid="monitor-table-automations-disabled"]')).toHaveText('Paused');
      await expect(rowOf('Fix PTY capture race').getByText('On', { exact: true })).toBeVisible();
      // The agent's own words, not the raw ids.
      await expect(rowOf('Fix PTY capture race')).toContainText('Claude Code');
      await expect(rowOf('Fix PTY capture race')).toContainText('Plan (Read-Only)');
      await expect(rowOf('Landing copy pass')).toContainText('Auto (Classifier)');
      // Unset reads as the agent's own default.
      await expect(rowOf('Paused work')).toContainText('Default');
    } finally {
      await browser.close();
    }
  });

  test('the table\'s Activity column: the mark in the cell, a clock chip only on a wait, columns that step out as it narrows', async () => {
    // A question asked an hour and a half ago, well inside "1h" whatever the minute clock reads.
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({
        'sess-working': { activity: 'permission', activityReason: { kind: 'permission', since: Date.now() - 5_400_000, waitKind: 'question' } },
      })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();
      const header = (key: string) => page.locator(`th[data-column-key="${key}"]`).first();

      await test.step('one Activity column, with no separate state column', async () => {
        await expect(header('activity')).toHaveText('Activity');
        await expect(page.locator('th[data-column-key="state"]')).toHaveCount(0);
        await expect(page.locator('th[data-column-key="doing"]')).toHaveCount(0);
      });

      await test.step('a wait names what it waits for, with its mark and an amber clock chip in whole units', async () => {
        const waiting = (await tableCellOf(page, 'sess-working', 'activity')).locator('[data-testid="monitor-table-activity"]');
        await expect(waiting).toHaveAttribute('data-activity-state', 'needs-you');
        await expect(waiting).toContainText('Asking you a question');
        await expect(waiting.locator('svg[data-mark]')).toHaveAttribute('data-mark', 'agent-question');
        await expect(waiting.locator('[data-testid="activity-wait-chip"]')).toHaveText('1h');
        expect(await waiting.locator('[data-testid="activity-wait-chip"]').evaluate((element) => getComputedStyle(element).color))
          .toBe(await computedColor(page, 'var(--color-attention)'));
      });

      await test.step('a working agent reads Thinking, and carries no chip', async () => {
        const working = (await tableCellOf(page, 'sess-other-project', 'activity')).locator('[data-testid="monitor-table-activity"]');
        await expect(working).toHaveAttribute('data-activity-state', 'working');
        await expect(working).toContainText('Thinking');
        await expect(working.locator('[data-testid="activity-wait-chip"]')).toHaveCount(0);
      });

      await test.step('at 1440 Agent and Effort step out, and Workflow stays', async () => {
        await page.setViewportSize({ width: 1440, height: 1080 });
        await expect(header('agent')).toBeHidden();
        await expect(header('effort')).toBeHidden();
        await expect(header('workflow')).toBeVisible();
      });

      await test.step('at the 964 floor only Task, Column, Runtime, Context and Activity remain, and no Activity text is cut', async () => {
        await page.setViewportSize({ width: 964, height: 700 });
        for (const key of ['workflow', 'automations', 'model', 'permission']) await expect(header(key)).toBeHidden();
        for (const key of ['task', 'column', 'runtime', 'context', 'activity']) await expect(header(key)).toBeVisible();
        const cut = await page.locator('[data-testid="monitor-table-activity"] .truncate').evaluateAll(
          (spans) => spans.filter((span) => span.scrollWidth > span.clientWidth + 1).map((span) => span.textContent),
        );
        expect(cut).toEqual([]);
      });
    } finally {
      await browser.close();
    }
  });

  test('the detached monitor loads the agent list, so its table speaks each agent\'s own labels', async () => {
    // A pop-out is a renderer of its own, and nothing else in it loads the
    // installed agents. The label below exists only in the agent's own list, so
    // a table reading the built-in fallback cannot pass.
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
      const page = await context.newPage();
      await page.addInitScript({ path: MOCK_SCRIPT });
      await page.addInitScript(`${monitorPreConfig()}
        window.__mockAgentListOverrides = { claude: { permissions: [{ mode: 'plan', label: 'Plan (agent wording)' }] } };
        window.__mockPreConfigure(function (state) { state.config.monitor.layout = 'table'; });
        window.electronAPI.popOut.descriptor = { kind: 'monitor', params: {} };`);
      await gotoVite(page, VITE_URL);

      const workingRow = page.locator('[data-testid="monitor-table-row"]', { hasText: 'Fix PTY capture race' });
      await expect(workingRow).toContainText('Plan (agent wording)', { timeout: 10000 });
    } finally {
      await browser.close();
    }
  });

  test('a live peek push patches one card without refetching the snapshot', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      // Asserts the STATE (currently subscribed), not the call sequence:
      // StrictMode double-invokes the mount effect, so the log legitimately
      // reads [true, false, true] and pinning that would test React, not us.
      const lastSubscribeCall = () => page.evaluate(() => {
        const calls = (window.electronAPI.monitor as unknown as { __peekSubscribeCalls: boolean[] })
          .__peekSubscribeCalls;
        return calls.length === 0 ? null : calls[calls.length - 1];
      });
      await expect.poll(lastSubscribeCall).toBe(true);

      await page.evaluate(() => window.__mockFireMonitorPeek({
        'sess-working': ['npm test', '42 passed'],
      }));

      await expect(
        page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-peek"]'),
      ).toContainText('42 passed');
      // Untouched sessions keep what they had; a batch names only what changed.
      await expect(
        page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-peek"]'),
      ).toContainText('nothing to commit');

      // The cost gate: closing the monitor must unsubscribe, or main keeps a PTY
      // output listener and a sampling timer running for nobody.
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });
      await expect.poll(lastSubscribeCall).toBe(false);
    } finally {
      await browser.close();
    }
  });

  test('the peek keeps a fixed height as output arrives, so cards never resize', async () => {
    // The defect this guards: the well used to size to its content, so every
    // message that landed grew or shrank the card and a grid of streaming
    // sessions visibly jittered. Height must not depend on what the terminal
    // happens to be saying.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      const peek = page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-peek"]');
      const card = page.locator('[data-session-id="sess-command-terminal"]');
      await expect(peek).toBeVisible();
      const before = await peek.boundingBox();
      const cardBefore = await card.boundingBox();

      // One line, then three: the extremes of what a session can report.
      await page.evaluate(() => window.__mockFireMonitorPeek({ 'sess-command-terminal': ['one line only'] }));
      await expect(peek).toContainText('one line only');
      const afterShrink = await peek.boundingBox();

      await page.evaluate(() => window.__mockFireMonitorPeek({
        'sess-command-terminal': ['alpha', 'bravo', 'charlie'],
      }));
      await expect(peek).toContainText('charlie');
      const afterGrow = await peek.boundingBox();
      const cardAfter = await card.boundingBox();

      // A tolerance rather than exact equality: font metrics and sub-pixel
      // rounding differ between local Windows and CI's headless Linux.
      expect(Math.abs((afterShrink?.height ?? 0) - (before?.height ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs((afterGrow?.height ?? 0) - (before?.height ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs((cardAfter?.height ?? 0) - (cardBefore?.height ?? 0))).toBeLessThanOrEqual(1);
    } finally {
      await browser.close();
    }
  });

  test('a peek longer than the card shows keeps the NEWEST lines', async () => {
    // The well is top-aligned, so it cannot rely on clipping to drop the excess:
    // clipping a top-aligned box removes the bottom, which is the newest output.
    // The card trims with `slice(-rows)` instead, dropping the oldest.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      const peek = page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-peek"]');
      await page.evaluate(() => window.__mockFireMonitorPeek({
        'sess-command-terminal': ['oldest line', 'middle line', 'newest line'],
      }));

      await expect(peek).toContainText('newest line');
      // Three at the default density, which is the board card's clamp.
      await expect(peek).toHaveAttribute('data-rows', '3');
      await expect(peek).toContainText('oldest line');
    } finally {
      await browser.close();
    }
  });

  test('the peek follows card density, the same setting the board card uses, not label presence', async () => {
    // This used to be two rows on a labelled card and four on an unlabelled one,
    // so two cards on the same grid showed different amounts for a reason the
    // user never chose. sess-working is the fixture's one labelled row (see the
    // comment on its seed); it must now match its unlabelled neighbour at every
    // density, and its labels must still render beside the well.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      const labelled = page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-peek"]');
      const unlabelled = page.locator('[data-session-id="sess-command-terminal"] [data-testid="monitor-card-peek"]');
      await expect(labelled).toHaveAttribute('data-rows', '3');
      await expect(unlabelled).toHaveAttribute('data-rows', '3');
      await expect(page.locator('[data-session-id="sess-working"]').getByText('bug', { exact: true })).toBeVisible();

      await setConfig(page, { cardDensity: 'comfortable' });
      await expect(labelled).toHaveAttribute('data-rows', '5');
      await expect(unlabelled).toHaveAttribute('data-rows', '5');

      await setConfig(page, { cardDensity: 'compact' });
      await expect(labelled).toHaveAttribute('data-rows', '1');
      await expect(unlabelled).toHaveAttribute('data-rows', '1');
    } finally {
      await browser.close();
    }
  });

  test('the card slot follows Card Preview: the latest message, recent messages, the description, and the peek', async () => {
    // Parity with the board card: the Task tab's Card Preview setting decides
    // what this slot prints. A LIVE row shows what the agent is doing, its trail
    // if it has spoken and the raw terminal peek otherwise; both render in the
    // same well, so a live card always has one.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const card = page.locator('[data-session-id="sess-working"]');
      const terminalCard = page.locator('[data-session-id="sess-command-terminal"]');
      await expect(card.locator('[data-testid="monitor-card-peek"]')).toContainText('npm run typecheck');

      const setCardPreview = (value: string) => page.evaluate((cardPreview) => {
        const stores = (window as unknown as {
          __zustandStores?: { config: { getState: () => { updateConfig: (partial: { cardPreview: string }) => Promise<void> } } };
        }).__zustandStores;
        return stores?.config.getState().updateConfig({ cardPreview });
      }, value);

      // A trail lands for the task agent: the peek gives way to the agent's
      // latest message (the default), wrapped to three rows at the default
      // density, in the SAME well the peek was using. The Command Terminal has
      // no trail, so its peek stays.
      await page.evaluate(() => window.__mockFireMessageTrail?.('sess-working', [
        { uuid: 'm1', ts: 1, text: 'Reading the buffer manager.' },
        { uuid: 'm2', ts: 2, text: 'Found the race in the drain path.' },
        { uuid: 'm3', ts: 3, text: 'Adding the guard now.' },
      ]));
      const trail = card.locator('[data-testid="monitor-card-trail"]');
      // Two levels down: the trail root is the well, whose one child is the
      // fixed-height box the lines sit in.
      const trailLines = trail.locator('> div > div');
      await expect(trail).toHaveAttribute('data-mode', 'latest');
      await expect(trail).toHaveAttribute('data-lines', '3');
      await expect(trailLines).toHaveText(['Adding the guard now.']);
      await expect(trailLines).toHaveClass(/line-clamp-3/);
      await expect(card.locator('[data-testid="monitor-card-peek"]')).toHaveCount(0);
      await expect(terminalCard.locator('[data-testid="monitor-card-peek"]')).toContainText('nothing to commit');

      // The trail and the peek are one container, which is the point: a reader
      // scanning this grid sees one box meaning "the agent", not two.
      await expect(trail).toHaveAttribute('data-terminal', 'true');
      const wellClass = async (locator: ReturnType<Page['locator']>) => (await locator.getAttribute('class')) ?? '';
      expect(await wellClass(trail)).toContain('bg-surface-hover/50');
      expect(await wellClass(terminalCard.locator('[data-testid="monitor-card-peek"]'))).toContain('bg-surface-hover/50');

      // The cost gate follows the slot: once this row draws the trail, the
      // renderer stops asking main to sample its terminal, while the Command
      // Terminal (which still draws a peek) stays named.
      const lastWanted = () => page.evaluate(() => {
        const calls = (window.electronAPI.monitor as unknown as { __peekWantedCalls: Array<string[] | null> })
          .__peekWantedCalls;
        return calls.length === 0 ? null : calls[calls.length - 1];
      });
      await expect.poll(lastWanted).not.toContain('sess-working');
      await expect.poll(lastWanted).toContain('sess-command-terminal');

      // Recent messages: one line each, newest last, in the same three rows.
      await setCardPreview('agent-messages');
      await expect(trail).toHaveAttribute('data-mode', 'lines');
      await expect(trailLines).toHaveText([
        'Reading the buffer manager.',
        'Found the race in the drain path.',
        'Adding the guard now.',
      ]);

      // Task description: the row carries one after this snapshot, so the card
      // prints it in place of the trail; the terminal row has none and keeps
      // its peek.
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-working'
          ? Object.assign({}, row, { description: 'Fix the PTY capture race in the buffer manager.' })
          : row
      ))));
      await setCardPreview('description');
      await expect(card.locator('[data-testid="monitor-card-description"]')).toContainText('Fix the PTY capture race');
      await expect(card.locator('[data-testid="monitor-card-trail"]')).toHaveCount(0);
      await expect(terminalCard.locator('[data-testid="monitor-card-peek"]')).toContainText('nothing to commit');

      // Back to the default: the trail returns.
      await setCardPreview('agent-latest-message');
      await expect(trail).toHaveAttribute('data-mode', 'latest');
    } finally {
      await browser.close();
    }
  });

  // Trimmed (test-suite audit): a stopped row falling back to its description even
  // while it holds a trail is tests/unit/monitor-view-model.test.ts monitorSlotKind
  // ('gives a live row its trail', 'sends a stopped row back to its description').

  test('a suspended row with no description keeps its peek sampled after it gains a trail', async () => {
    // The other half of the live gate, at the wanted-list level rather than the
    // render level. sess-paused has no description, so monitorSlotKind resolves
    // it to 'peek' whether or not it holds a trail, and MonitorBody must keep
    // asking main to sample its terminal output (a Command Terminal is the real
    // case: it can be suspended/exited and never has a description at all). The
    // old wanted-list check (`if (trailMode && trail && trail.length > 0)
    // continue;`) dropped ANY trailed row regardless of live-ness, which is the
    // regression this pins.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      const lastWanted = () => page.evaluate(() => {
        const calls = (window.electronAPI.monitor as unknown as { __peekWantedCalls: Array<string[] | null> })
          .__peekWantedCalls;
        return calls.length === 0 ? null : calls[calls.length - 1];
      });

      await page.evaluate(() => window.__mockFireMessageTrail?.('sess-paused', [
        { uuid: 'sp1', ts: 1, text: 'Should never render: this row is not live.' },
      ]));
      await page.evaluate(() => window.__mockFireMonitorPeek({ 'sess-paused': ['queued build output'] }));

      const card = page.locator('[data-session-id="sess-paused"]');
      await expect(card.locator('[data-testid="monitor-card-peek"]')).toContainText('queued build output');
      await expect(card.locator('[data-testid="monitor-card-trail"]')).toHaveCount(0);
      await expect.poll(lastWanted).toContain('sess-paused');
    } finally {
      await browser.close();
    }
  });

  test('the footer model name falls back to a bare "-", never a derived agent display name', async () => {
    // Guard against `modelName={row.modelDisplayName ?? agentDisplayName(row.agentName)}`
    // returning: a finished session with modelDisplayName: null and agentName: 'claude'
    // rendered "Claude Code" (agent-display-name.ts) under that older fallback instead of
    // the flat "-" MonitorCard now passes for an unresolved model. A finished card is the
    // one that keeps a model footer with no model to name (a paused card says Paused). sess-working's
    // known model name ("Opus 5") is asserted alongside it so the test cannot pass
    // vacuously against an always-"-" implementation.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.evaluate(() => window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => (
        row.sessionId === 'sess-paused'
          ? Object.assign({}, row, { status: 'exited', exitedAt: new Date().toISOString() })
          : row
      ))));

      const finishedModel = page.locator(
        '[data-session-id="sess-paused"] [data-testid="monitor-card-usage-model"]',
      );
      await expect(finishedModel).toHaveText('-');
      await expect(finishedModel).not.toHaveText('Claude Code');

      const workingModel = page.locator(
        '[data-session-id="sess-working"] [data-testid="monitor-card-usage-model"]',
      );
      await expect(workingModel).toHaveText('Opus 5');
    } finally {
      await browser.close();
    }
  });

  test('opens from the keybinding and closes via Projects and Escape', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      const overlay = page.locator('[data-testid="monitor-page"]');

      const subscriptionCounts = () =>
        page.evaluate(() => {
          const monitorMock = (window as unknown as {
            electronAPI: { monitor: { __subscribeCalls: number; __unsubscribeCalls: number } };
          }).electronAPI.monitor;
          return { subscribes: monitorMock.__subscribeCalls, unsubscribes: monitorMock.__unsubscribeCalls };
        });

      await page.keyboard.press('Control+Shift+M');
      await overlay.waitFor({ state: 'visible', timeout: 10000 });
      // Opening registers the renderer as a live monitor consumer; main only
      // builds and pushes snapshots while some renderer is subscribed.
      await expect.poll(async () => (await subscriptionCounts()).subscribes).toBe(1);

      await page.locator('[data-testid="app-rail-projects"]').click();
      await overlay.waitFor({ state: 'hidden', timeout: 10000 });
      await expect.poll(async () => (await subscriptionCounts()).unsubscribes).toBe(1);

      await page.locator('[data-testid="agent-monitor-button"]').click();
      await overlay.waitFor({ state: 'visible', timeout: 10000 });
      await expect.poll(async () => (await subscriptionCounts()).subscribes).toBe(2);
      await page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'hidden', timeout: 10000 });
      await expect.poll(async () => (await subscriptionCounts()).unsubscribes).toBe(2);
    } finally {
      await browser.close();
    }
  });

  test('a state change re-buckets a card under a labelled separator', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      // This is about STATE bucketing, so switch to it: the shipped default is
      // grouping by project. The separators are what make the movement legible,
      // and section labels use the app's own activity vocabulary (Idle / Active),
      // not invented synonyms.
      await page.locator('[data-testid="monitor-toolbar"] button', { hasText: 'Status' }).click();
      const headers = page.locator('[data-testid="monitor-group-header"]');
      await expect(headers.first()).toContainText('Active');

      // Drive the unbuffered SESSION_ACTIVITY path: this is what must re-bucket a
      // row WITHOUT a snapshot refetch.
      await page.evaluate(() => {
        (window as unknown as {
          __mockFireActivity: (
            id: string, state: string, reason: unknown, projectId: string, taskId: string,
          ) => void;
        }).__mockFireActivity(
          'sess-working', 'permission', { kind: 'permission', since: Date.now() - 60000 },
          'proj-monitor-a', 'task-a',
        );
      });

      // Permission counts as needing the user, so the row moves under the "Idle"
      // separator and the summary count picks it up. This is the honesty check:
      // an earlier build froze positions through a bucket change, which left an
      // active agent sitting above one that needed the user.
      await expect(headers.first()).toContainText('Idle');
      await expect(page.locator('[data-testid="monitor-summary-needs-you-value"]')).toHaveText('1');
      await expect(page.locator('[data-testid="monitor-card"]').first())
        .toHaveAttribute('data-session-id', 'sess-working');
    } finally {
      await browser.close();
    }
  });

  test('live only removes paused sessions, and the text filter narrows by title', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const cards = page.locator('[data-testid="monitor-card"]');
      await expect(cards).toHaveCount(4);

      // A toggle pill (aria-pressed), matching the usage dashboard's control
      // vocabulary rather than a bare checkbox.
      const liveOnly = page.locator('[data-testid="monitor-live-only"]');
      await liveOnly.click();
      await expect(liveOnly).toHaveAttribute('aria-pressed', 'true');
      await expect(cards).toHaveCount(3);
      await expect(page.locator('[data-session-id="sess-paused"]')).toHaveCount(0);

      await liveOnly.click();
      await expect(liveOnly).toHaveAttribute('aria-pressed', 'false');
      await expect(cards).toHaveCount(4);

      await page.locator('[data-testid="monitor-text-filter"]').fill('Landing');
      await expect(cards).toHaveCount(1);
      await expect(page.locator('[data-session-id="sess-other-project"]')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('the Projects filter scopes the list and the tiles, and never narrows its own options', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const cards = page.locator('[data-testid="monitor-card"]');
      await expect(cards).toHaveCount(4);
      await expect(page.locator('[data-testid="monitor-summary-projects-value"]')).toHaveText('2');

      // The trigger sits in the secondary tier and reads as live scope state,
      // not a static label ("Projects" beside the Group control's own "Project"
      // option read as more grouping); the menu portals to body.
      const trigger = page.locator('[data-testid="monitor-project-filter"] button');
      await expect(trigger).toHaveText('All projects');
      await trigger.click();
      const menu = page.locator('[data-testid="filter-menu-projects"]');
      await expect(menu).toBeVisible();

      // Left-anchored to the trigger (align="left"), because in this toolbar the
      // LEFT edge is the stable one: the trigger text widens as selections
      // toggle, and the menu's position is computed once at open, so a
      // right-anchored menu visibly detached from the moving edge.
      const triggerBoxAtOpen = await trigger.boundingBox();
      const menuBox = await menu.boundingBox();
      if (!triggerBoxAtOpen || !menuBox) throw new Error('missing geometry for the alignment check');
      expect(Math.abs(menuBox.x - triggerBoxAtOpen.x)).toBeLessThanOrEqual(2);
      // Options are (id, name) pairs: the testid carries the project id, the
      // rendered text the display name.
      const optionAlpha = page.locator(`[data-testid="filter-option-projects-${PROJECT_A}"]`);
      const optionBeta = page.locator(`[data-testid="filter-option-projects-${PROJECT_B}"]`);
      await expect(optionAlpha).toContainText('Monitor Alpha');
      await expect(optionBeta).toContainText('Monitor Beta');

      await optionAlpha.click();
      await expect(cards).toHaveCount(2);
      await expect(trigger).toHaveText('1 of 2 projects');
      // The toggle changed the trigger's text width; the open menu must stay
      // glued to the trigger's (stable) left edge regardless.
      const triggerBoxAfterToggle = await trigger.boundingBox();
      const menuBoxAfterToggle = await menu.boundingBox();
      if (!triggerBoxAfterToggle || !menuBoxAfterToggle) throw new Error('missing geometry for the alignment check');
      expect(Math.abs(menuBoxAfterToggle.x - triggerBoxAfterToggle.x)).toBeLessThanOrEqual(2);
      await expect(page.locator('[data-session-id="sess-other-project"]')).toHaveCount(0);
      // The "N of M" chip is what explains where the missing sessions went.
      const visibleCount = page.locator('[data-testid="monitor-visible-count"]');
      await expect(visibleCount).toBeVisible();
      await expect(visibleCount.locator('span').first()).toHaveText('2');
      // The tiles follow the scope: Alpha alone is one project with one active
      // and one paused session.
      await expect(page.locator('[data-testid="monitor-summary-projects-value"]')).toHaveText('1');
      await expect(page.locator('[data-testid="monitor-summary-working-value"]')).toHaveText('1');
      await expect(page.locator('[data-testid="monitor-summary-idle-value"]')).toHaveText('1');

      // The option list derives from the UNFILTERED rows: scoping to Alpha must
      // not drop Beta from the menu, or the selection could never be widened
      // again. (The menu also stays open across a toggle.)
      await expect(menu).toBeVisible();
      await expect(optionBeta).toBeVisible();
      await expect(optionAlpha.locator('input')).toBeChecked();
      await expect(optionBeta.locator('input')).not.toBeChecked();

      // Clear restores every project, retires the chip, and resets the trigger.
      await menu.getByText('Clear').click();
      await expect(cards).toHaveCount(4);
      await expect(visibleCount).toHaveCount(0);
      await expect(trigger).toHaveText('All projects');
      await expect(page.locator('[data-testid="monitor-summary-projects-value"]')).toHaveText('2');
    } finally {
      await browser.close();
    }
  });

  test('unchecking one of two selected projects removes only that project from the filter', async () => {
    // Drives the REMOVE branch of toggleProject with something ELSE already
    // selected: every other test here either adds a single project to an
    // empty filter or clears the whole thing via Clear, so a toggleProject
    // that always appended (never removed on an already-checked option)
    // would still pass every one of them - only re-checking a box while a
    // sibling stays checked exercises the `.filter(...)` branch at all.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const cards = page.locator('[data-testid="monitor-card"]');
      const trigger = page.locator('[data-testid="monitor-project-filter"] button');
      await trigger.click();

      const optionAlpha = page.locator(`[data-testid="filter-option-projects-${PROJECT_A}"]`);
      const optionBeta = page.locator(`[data-testid="filter-option-projects-${PROJECT_B}"]`);

      await optionAlpha.click();
      await expect(trigger).toHaveText('1 of 2 projects');
      await optionBeta.click();
      await expect(trigger).toHaveText('2 of 2 projects');
      // Both projects selected covers every row in the fixture.
      await expect(cards).toHaveCount(4);

      // Re-click the ALREADY-CHECKED Alpha option: this is the remove branch.
      await optionAlpha.click();
      await expect(trigger).toHaveText('1 of 2 projects');
      await expect(optionAlpha.locator('input')).not.toBeChecked();
      await expect(optionBeta.locator('input')).toBeChecked();

      // Only Beta's rows remain: sess-other-project and sess-command-terminal.
      // A broken remove branch that always appends would still show all 4.
      // Scoped to the card testid, not a bare data-session-id: sess-working is
      // PROJECT_A's live session, and it is ALSO the id on the bottom terminal
      // panel's own tab (see "the bottom panel yields its terminal..." below),
      // which stays mounted regardless of what the monitor's filter hides.
      await expect(cards).toHaveCount(2);
      await expect(page.locator('[data-session-id="sess-other-project"]')).toBeVisible();
      await expect(page.locator('[data-session-id="sess-command-terminal"]')).toBeVisible();
      await expect(page.locator('[data-testid="monitor-card"][data-session-id="sess-working"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="monitor-card"][data-session-id="sess-paused"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('the trigger text intersects the filter with representable projects, not a raw count', async () => {
    // Pins `representableSelectionCount`: the numerator is the filter
    // INTERSECTED with `projectOptions`, not `view.projectFilter.length`
    // directly. Every other test in this file keeps the two counts equal at
    // every assertion point (a fresh toggle, or a boot-time id that has
    // already been reconciled away by the time any assertion runs), so a raw
    // `.length` read would pass them all too. Driving the divergence through
    // `setView` (not `applySnapshot`, which is what reconciles stale ids
    // against rows) lands a steady-state case with no boot-order race: the
    // filter holds 'proj-gone', which projectOptions can never represent,
    // alongside PROJECT_A, which it can.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const trigger = page.locator('[data-testid="monitor-project-filter"] button');
      await expect(trigger).toHaveText('All projects');

      await page.evaluate((projectId) => {
        window.__zustandStores?.monitor?.getState().setView({
          projectFilter: ['proj-gone', projectId],
        });
      }, PROJECT_A);

      // A raw projectFilter.length (2) would read "2 of 2 projects" here; the
      // intersection with the two representable options reads "1 of 2".
      await expect(trigger).toHaveText('1 of 2 projects');
    } finally {
      await browser.close();
    }
  });

  test('the Projects control stays reachable with only one project, reading singular "1 of 1 project"', async () => {
    // With only one project ever represented, `projectOptions.length >= 2` can
    // never be true - only the OR-clause's second half (a persisted filter
    // naming that lone represented project) keeps Clear reachable. Deleting
    // that clause hides the control here without failing any other test,
    // since every other fixture in this file seeds two projects.
    const { browser, page } = await launchWithState(singleProjectMonitorPreConfig());
    try {
      await openMonitor(page);
      await expect(page.locator('[data-testid="monitor-card"]')).toHaveCount(1);

      const control = page.locator('[data-testid="monitor-project-filter"]');
      await expect(control).toBeVisible();
      await expect(control.locator('button')).toHaveText('1 of 1 project');

      // Still fully undoable from here - after Clear there is nothing left to
      // subset (one project, no filter), so the control retires itself.
      await control.locator('button').click();
      await page.locator('[data-testid="filter-menu-projects"]').getByText('Clear').click();
      await expect(page.locator('[data-testid="monitor-project-filter"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('a persisted Projects filter with zero sessions anywhere hides the control entirely', async () => {
    // The other edge of the same gate: with no rows at all, projectOptions is
    // empty, so neither half of the OR-clause can be true - a persisted filter
    // naming a project that currently has no session must not resurrect a
    // control with nothing to show and nothing to undo.
    const preConfig = `${singleProjectMonitorPreConfig()}
      window.__mockMonitorRows = [];
    `;
    const { browser, page } = await launchWithState(preConfig);
    try {
      await openMonitor(page);
      await expect(page.locator('[data-testid="monitor-empty"]')).toBeVisible();
      await expect(page.locator('[data-testid="monitor-project-filter"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('a persisted project filter is honoured on boot, and stale ids reconcile away', async () => {
    // The red-green for removing hydrateView's unconditional wipe: before the
    // Projects control existed, the persisted filter was force-cleared on every
    // launch, which would now read as the control losing its state on restart.
    const preConfig = monitorPreConfig() + `
      window.__mockPreConfigure(function (state) {
        state.config.monitor.projectFilter = ['${PROJECT_A}', 'proj-gone'];
        return {};
      });
    `;
    const { browser, page } = await launchWithState(preConfig);
    try {
      await openMonitor(page);
      const cards = page.locator('[data-testid="monitor-card"]');
      // Only Alpha's two sessions: the persisted scope survived the boot.
      await expect(cards).toHaveCount(2);
      await expect(page.locator('[data-session-id="sess-other-project"]')).toHaveCount(0);

      // The id naming no current project is dropped against the first snapshot
      // and the trim persists through the normal debounced setView path.
      await expect.poll(async () => page.evaluate(async () => {
        const api = (window as unknown as {
          electronAPI: { config: { getGlobal: () => Promise<{ monitor?: { projectFilter?: string[] } }> } };
        }).electronAPI;
        const config = await api.config.getGlobal();
        return config.monitor?.projectFilter ?? [];
      }), { timeout: 10000 }).toEqual([PROJECT_A]);

      // And the surviving scope is still fully undoable from the control.
      await page.locator('[data-testid="monitor-project-filter"] button').click();
      await page.locator('[data-testid="filter-menu-projects"]').getByText('Clear').click();
      await expect(cards).toHaveCount(4);
    } finally {
      await browser.close();
    }
  });

  test('clicking a Projects option leaves an open monitor detail window alone', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const monitorWindows = () => page.evaluate(
        () => document.querySelectorAll('#monitor-detail-layer-root [data-testid^="window-frame-"]').length,
      );
      // An Alpha task's detail, so its row stays listed once the scope narrows
      // to Alpha below.
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);

      // The window spawns over the toolbar, which would block the trigger click
      // (Playwright refuses a click the window would swallow). Drag it to the
      // lower half first - the same title-bar drag window-drag-free-move.spec.ts
      // uses - after polling the entrance animation settled.
      const titleBar = page.locator(
        '#monitor-detail-layer-root [data-testid^="window-frame-"] [data-testid="task-detail-titlebar"]',
      );
      await titleBar.waitFor({ state: 'visible', timeout: 10000 });
      let titleBarBox = await titleBar.boundingBox();
      await expect.poll(async () => {
        const nextBox = await titleBar.boundingBox();
        const settled = !!titleBarBox && !!nextBox
          && Math.abs(nextBox.x - titleBarBox.x) < 1 && Math.abs(nextBox.y - titleBarBox.y) < 1;
        titleBarBox = nextBox;
        return settled;
      }, { timeout: 5000 }).toBe(true);
      const overlayBox = await page.locator('[data-testid="monitor-page"]').boundingBox();
      if (!titleBarBox || !overlayBox) throw new Error('missing geometry for the window drag');
      await page.mouse.move(titleBarBox.x + titleBarBox.width / 2, titleBarBox.y + titleBarBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        overlayBox.x + overlayBox.width * 0.55,
        overlayBox.y + overlayBox.height * 0.8,
        { steps: 12 },
      );
      await page.mouse.up();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);

      // The menu portals to document.body - OUTSIDE the monitor's
      // data-dismiss-layer subtree - and OverlayPopover marks it
      // data-dismissable-layer, so a real click on an option applies the filter
      // and nothing else (.claude/rules/light-dismiss-denylist.md).
      await page.locator('[data-testid="monitor-project-filter"] button').click();
      await page.locator(`[data-testid="filter-option-projects-${PROJECT_A}"]`).click();
      await expect(page.locator('[data-testid="monitor-card"]')).toHaveCount(2);

      // Intentional fixed wait - a wrongly-scheduled dismiss has nothing to poll
      // for; give it time to fire, then assert it did not (the same
      // non-occurrence pattern as window-click-outside-close.spec.ts).
      await page.waitForTimeout(400);
      expect(await monitorWindows()).toBe(1);
    } finally {
      await browser.close();
    }
  });

  /**
   * Asserts each layout actually RENDERS differently, not merely that the
   * `data-layout` attribute flipped. An earlier version of this spec checked only
   * the attribute, and passed while the table and list layouts were inert -
   * the toolbar switched a value that nothing downstream read.
   */
  test('each layout renders its own presentation, not just a changed attribute', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const cards = page.locator('[data-testid="monitor-card"]');
      const tableRows = page.locator('[data-testid="monitor-table-row"]');

      // The session ids the renderer last told main it wants a peek for
      // (MonitorBody's `wantedPeekKey`, keyed on layout + Card Preview + each
      // row's trail/description). None of the fixture's rows carry a trail or
      // a description here, so cards layout wants every row.
      const lastWantedPeek = () => page.evaluate(() => {
        const calls = (window.electronAPI.monitor as unknown as { __peekWantedCalls: Array<string[] | null> })
          .__peekWantedCalls;
        return calls.length === 0 ? null : calls[calls.length - 1];
      });

      // Cards: roomy cards, no table.
      await expect(cards).toHaveCount(4);
      await expect(tableRows).toHaveCount(0);
      await expect(cards.first()).not.toHaveAttribute('data-dense', 'true');
      await expect.poll(lastWantedPeek).toHaveLength(4);

      // The card as a whole has no tip (it used to say "Open <title>", which its own button
      // role already says); only the title, which truncates, carries one with the full title.
      const workingCard = page.locator('[data-testid="monitor-card"][data-session-id="sess-working"]');
      await expect(workingCard).toHaveAccessibleDescription('');
      await expectTitleTipOnHover(page, workingCard.locator('[data-testid="monitor-card-title"]'), 'Fix PTY capture race');

      // Table: real table rows, no cards. Grouping still applies - a <table>
      // cannot interleave section headers, so each group gets its own table
      // rather than grouping being silently disabled here.
      await page.locator('[data-testid="monitor-layout-table"]').click();
      await expect(tableRows).toHaveCount(4);
      await expect(cards).toHaveCount(0);
      // Two buckets in the fixture (Active, Paused) => two headers AND two
      // tables. The duplicated column headers are the tell that each group got
      // its own table rather than everything collapsing into one.
      await expect(page.locator('[data-testid="monitor-group-header"]')).toHaveCount(2);
      await expect(page.locator('table')).toHaveCount(2);
      // Effort and permission mode are surfaced as their own sortable columns.
      await expect(page.locator('th', { hasText: 'Effort' }).first()).toBeVisible();
      await expect(page.locator('th', { hasText: 'Permission' }).first()).toBeVisible();
      // No row in the table layout draws the peek/trail slot at all, so main
      // is told to want nothing: the listener and sampling timer go idle even
      // though the monitor is still open (MonitorBody's `isCardsLayout` gate).
      await expect.poll(lastWantedPeek).toEqual([]);

      // List: cards again, but dense and forced to a single column.
      await page.locator('[data-testid="monitor-layout-list"]').click();
      await expect(tableRows).toHaveCount(0);
      await expect(cards.first()).toHaveAttribute('data-dense', 'true');
      await expect(page.locator('[data-testid="monitor-grid"]')).toHaveAttribute('data-columns', '1');
      // The dense list card has no peek/trail slot either.
      await expect.poll(lastWantedPeek).toEqual([]);
      // The dense row follows the same rule: no tip on the row, the whole title on the title.
      await expect(workingCard).toHaveAttribute('data-dense', 'true');
      await expect(workingCard).toHaveAccessibleDescription('');
      await expectTitleTipOnHover(page, workingCard.getByText('Fix PTY capture race', { exact: true }), 'Fix PTY capture race');

      // Back to cards: the column count must RECOVER. Switching layout does not
      // resize the container, so a resize-observer-only implementation stays
      // stuck at the list layout's single column on a wide screen.
      await page.locator('[data-testid="monitor-layout-cards"]').click();
      await expect(cards.first()).not.toHaveAttribute('data-dense', 'true');
      await expect.poll(
        async () => Number(await page.locator('[data-testid="monitor-grid"]').getAttribute('data-columns')),
        { timeout: 10000 },
      ).toBeGreaterThanOrEqual(2);
      // The wanted set recovers too, so a card back in view draws its peek
      // again rather than staying starved from the table/list detour.
      await expect.poll(lastWantedPeek).toHaveLength(4);
    } finally {
      await browser.close();
    }
  });

  test('the chosen view survives closing and reopening the monitor', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);

      await page.locator('[data-testid="monitor-layout-table"]').click();
      await expect(page.locator('[data-testid="monitor-table-row"]')).toHaveCount(4);
      await expect(page.locator('[data-testid="monitor-grid"]')).toHaveAttribute('data-layout', 'table');

      await page.locator('[data-testid="app-rail-projects"]').click();
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });

      await openMonitor(page);
      await expect(page.locator('[data-testid="monitor-grid"]')).toHaveAttribute('data-layout', 'table');
      await expect(page.locator('[data-testid="monitor-table-row"]')).toHaveCount(4);
    } finally {
      await browser.close();
    }
  });

  /**
   * A row click no longer decides WHERE the detail opens - it asks main, which
   * owns the never-open-twice rule and the board-vs-pop-out placement. The spec
   * asserts the request is made and the monitor steps aside; where main routes it
   * is covered by tests/unit/detail-owner-registry.test.ts, which can exercise
   * the multi-renderer cases a single-page UI test cannot.
   */
  /** Ownership as the mock records it, mirroring main's registry. */
  async function ownerHosts(page: Page): Promise<Record<string, string>> {
    return page.evaluate(() => {
      const owners = (window as unknown as {
        electronAPI: { taskDetailOwnership: { __owners: Record<string, { host: string }> } };
      }).electronAPI.taskDetailOwnership.__owners;
      return Object.fromEntries(Object.entries(owners).map(([key, value]) => [key, value.host]));
    });
  }

  // ── the persisted layout (AppConfig.monitorWorkspace) ──
  //
  // The monitor's window store is a module singleton, so an in-app close/reopen brings
  // its windows back on its own. The BLOB is what carries a detail across the renderer
  // boundary to and from the pop-out, which a UI test cannot open - so these drive the
  // blob directly, which is the half that has no other coverage.

  /** The saved monitor layout, as the renderer has persisted it. */
  const savedMonitorAnchors = (page: Page) => page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: { config: { get: () => Promise<{ monitorWorkspace?: { windows: Array<{ taskId: string }> } | null }> } };
    }).electronAPI;
    const config = await api.config.get();
    return (config.monitorWorkspace?.windows ?? []).map((entry) => entry.taskId);
  });

  test('closing every detail saves an empty layout, so nothing comes back', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(() => savedMonitorAnchors(page), { timeout: 10000 })
        .toEqual([`${PROJECT_A}:task-a`]);

      // A deliberate close must not be undone by the next restore.
      await page.locator('#monitor-detail-layer-root [data-testid="task-detail-close"]').click();
      await expect.poll(() => savedMonitorAnchors(page), { timeout: 10000 }).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('a saved layout restores its detail when the monitor opens with nothing open', async () => {
    // Seeded as if another host (the pop-out) had saved it: this renderer's monitor
    // store starts empty, so the window can only come from the blob.
    const withSavedLayout = `${monitorPreConfig()}
      window.__mockPreConfigure(function (state) {
        state.config.monitorWorkspace = {
          version: 1,
          windows: [{
            taskId: '${PROJECT_A}:task-a',
            kind: 'task-detail',
            title: 'Fix PTY capture race',
            geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.6 },
            restoreGeometry: null,
            state: 'floating',
          }],
          tileTree: null,
          tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
          focusedTaskId: null,
        };
        return {};
      });
    `;
    const { browser, page } = await launchWithState(withSavedLayout);
    try {
      await openMonitor(page);

      const monitorWindows = page.locator('#monitor-detail-layer-root [data-testid^="window-frame-"]');
      await expect.poll(() => monitorWindows.count(), { timeout: 10000 }).toBe(1);
      // Restored windows must be OWNED, or the task could be opened a second time
      // elsewhere - the derived reporter is what announces them.
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'monitor');
    } finally {
      await browser.close();
    }
  });

  test('the restore does NOT steal a task the board already has open', async () => {
    const withSavedLayout = `${monitorPreConfig()}
      window.__mockPreConfigure(function (state) {
        state.config.monitorWorkspace = {
          version: 1,
          windows: [{
            taskId: '${PROJECT_A}:task-a',
            kind: 'task-detail',
            title: 'Fix PTY capture race',
            geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.6 },
            restoreGeometry: null,
            state: 'floating',
          }],
          tileTree: null,
          tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
          focusedTaskId: null,
        };
        return {};
      });
    `;
    const { browser, page } = await launchWithState(withSavedLayout);
    try {
      // Open it on the board FIRST, then open the monitor. Restoring the saved layout
      // would report ownership main has to resolve by displacing the board - so simply
      // opening the monitor would yank the window the user is working in.
      await page.locator('[data-task-id="task-a"]').click();
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'board');

      await openMonitor(page);
      const monitorWindows = page.locator('#monitor-detail-layer-root [data-testid^="window-frame-"]');
      // Give the restore effect room to have run and been wrong.
      await page.waitForTimeout(600);
      expect(await monitorWindows.count()).toBe(0);
      expect(await ownerHosts(page)).toHaveProperty(`${PROJECT_A}:task-a`, 'board');
    } finally {
      await browser.close();
    }
  });

  test('clicking a row opens the detail IN the monitor, which stays open behind it', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-title"]').click();

      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_B}:task-b`, 'monitor');
      // The monitor is the surface you are operating from, so it does not step
      // aside the way it used to when it handed the task to the board.
      await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('the same task cannot be open twice, and the board takes it back', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'monitor');

      // Clicking the same row again focuses rather than mounting a second.
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(async () => page.evaluate(
        () => document.querySelectorAll('[data-testid="task-detail-dialog"]').length,
      ), { timeout: 10000 }).toBe(1);

      // Opening it on the board takes it back - the one exception to "a monitor
      // click keeps it here". Driven the way a user would: close the monitor,
      // click the task's card.
      await page.locator('[data-testid="app-rail-projects"]').click();
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });
      await page.locator('[data-task-id="task-a"]').click();

      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'board');
      await expect.poll(async () => page.evaluate(
        () => document.querySelectorAll('[data-testid="task-detail-dialog"]').length,
      ), { timeout: 10000 }).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('a monitor-hosted detail claims its session, so only one xterm owns the PTY', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'monitor');

      // `dialogSessionIds` is the renderer-GLOBAL "a detail window owns this
      // session" set that the bottom terminal panel reads to decide whether to
      // render its own xterm. It used to be reconciled from the BOARD's windows
      // alone, which made the reconciler authoritative over claims it could not
      // see: it erased the monitor's claim a frame after the monitor made it, the
      // panel re-mounted an xterm for the same PTY, and the two fitters resized
      // one terminal to two different widths - a terminal that looks frozen and
      // overflows until you resize the window by hand.
      //
      // Asserted as programmatic state rather than by counting xterms: the UI
      // tier's mock has no real PTY, so the claim IS the observable behaviour.
      await expect.poll(
        () => page.evaluate(() => window.__zustandStores?.session?.getState().dialogSessionIds ?? []),
        { timeout: 10000 },
      ).toEqual(['sess-working']);

      // Closing the window releases the claim, so the panel can take it back.
      await page.locator('[data-testid="monitor-scroll"]').click({ position: { x: 8, y: 8 } });
      await expect.poll(
        () => page.evaluate(() => window.__zustandStores?.session?.getState().dialogSessionIds ?? []),
        { timeout: 10000 },
      ).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  /**
   * `MonitorTaskDetailHost` refetches its bundle on `snapshotGeneration`, not on
   * the store's `rows` identity - `applyActivity` replaces `rows` on EVERY
   * cross-project activity tick, so keying the effect on `rows` fired a
   * `getTaskDetail` round trip per tick for as long as a detail stayed open.
   * `sess-other-project` is chosen deliberately: it is a session the seeded
   * snapshot already tracks (so `applyActivity` actually replaces `rows`,
   * proving the tick applied), and it belongs to a DIFFERENT task than the one
   * whose detail is open, so this is a genuinely unrelated tick.
   */
  test('a monitor task detail does not refetch its bundle per activity tick', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'monitor');
      await page.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 10000 });

      const getTaskDetailCalls = () => page.evaluate(() => (window as unknown as {
        electronAPI: { monitor: { __getTaskDetailCalls: number } };
      }).electronAPI.monitor.__getTaskDetailCalls);

      // StrictMode double-invokes the mount effect in dev, so the initial fetch
      // can still be settling right after the dialog appears. Poll for the call
      // count to stop growing before recording the baseline (mirrors the
      // scrollback-stability pattern for a settling async count).
      let lastCount = -1;
      await expect.poll(async () => {
        const current = await getTaskDetailCalls();
        const stable = current === lastCount && current > 0;
        lastCount = current;
        return stable;
      }, { timeout: 5000, intervals: [200, 200, 200, 200, 200] }).toBe(true);
      const initialCalls = lastCount;

      // Fire several activity pushes for a DIFFERENT session that IS present in
      // the seeded snapshot. `applyActivity` drops an unknown session id without
      // touching `rows` at all, so a tick for an untracked session would pass
      // vacuously even against the buggy `rows`-keyed effect - `sess-other-project`
      // avoids that.
      for (let tick = 0; tick < 5; tick += 1) {
        await page.evaluate(() => {
          (window as unknown as {
            __mockFireActivity: (
              id: string, state: string, reason: unknown, projectId: string, taskId: string,
            ) => void;
          }).__mockFireActivity(
            'sess-other-project', 'permission', { kind: 'permission', since: Date.now() },
            'proj-monitor-b', 'task-b',
          );
        });
      }

      // Confirm the ticks actually applied (rows array replaced) before trusting
      // the non-occurrence assertion below: sess-other-project moves into the
      // needs-you bucket, which the summary tile counts across every project.
      await expect(page.locator('[data-testid="monitor-summary-needs-you-value"]')).toHaveText('1');

      expect(await getTaskDetailCalls()).toBe(initialCalls);
    } finally {
      await browser.close();
    }
  });

  test('closing the monitor with a detail open releases the claim (no starved panel)', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(
        () => page.evaluate(() => window.__zustandStores?.session?.getState().dialogSessionIds ?? []),
        { timeout: 10000 },
      ).toEqual(['sess-working']);

      // The monitor's layer lives INSIDE MonitorPage, so closing the monitor
      // unmounts it - but the window-manager stores are module singletons that
      // deliberately outlive their subtree, so the window record survives. The
      // claim must not: an unmounted layer has no xterm, so holding the claim
      // would permanently stop the bottom panel from taking the terminal back,
      // with no window anywhere to explain why.
      await page.locator('[data-testid="app-rail-projects"]').click();
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });

      await expect.poll(
        () => page.evaluate(() => window.__zustandStores?.session?.getState().dialogSessionIds ?? []),
        { timeout: 10000 },
      ).toEqual([]);

      // Reopening re-mounts the layer, which still has the window, so the claim
      // comes back. The window survives the toggle; only the claim is transient.
      await openMonitor(page);
      await expect.poll(
        () => page.evaluate(() => window.__zustandStores?.session?.getState().dialogSessionIds ?? []),
        { timeout: 10000 },
      ).toEqual(['sess-working']);
    } finally {
      await browser.close();
    }
  });

  // The page closes at once on Escape, with no exit animation to wait out. A task
  // window open over it closes itself on the same Escape, so without a gate one
  // keypress closed both and the page unmounted the window mid-exit: it stayed in
  // the store and came back on the next open. Escape closes the top thing only.
  test('Escape closes a detail open over the monitor before the monitor', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    const monitorWindows = () => page.evaluate(
      () => document.querySelectorAll('#monitor-detail-layer-root [data-testid^="window-frame-"]').length,
    );
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);
      // Wait for the open window to reach the saved layout. The layout is written
      // 500ms after a change, so without this the two Escapes below would race
      // that save and the test would sometimes pass with nothing ever stored.
      await expect.poll(
        () => page.evaluate(async () => (await window.electronAPI.config.getGlobal()).monitorWorkspace?.windows.length ?? 0),
        { timeout: 10000 },
      ).toBe(1);
      // Escape inside a terminal belongs to the agent; press it on the window's frame.
      await page.locator('#monitor-detail-layer-root [data-testid^="window-frame-"]').first().focus();

      await page.keyboard.press('Escape');
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(0);
      await expect(page.locator('[data-testid="monitor-page"]')).toBeVisible();

      await page.keyboard.press('Escape');
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });

      await openMonitor(page);
      await expect.poll(monitorWindows).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test('a dismissed detail can be reopened, even after the monitor was closed in between', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    const monitorWindows = () => page.evaluate(
      () => document.querySelectorAll('#monitor-detail-layer-root [data-testid^="window-frame-"]').length,
    );
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);

      // Close and reopen the MONITOR with the detail still open. This unmounts the
      // detail layer (it lives inside MonitorPage) while main's ownership record
      // survives - the exact gap that made the claim un-releasable.
      await page.locator('[data-testid="app-rail-projects"]').click();
      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });
      await openMonitor(page);
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);

      // Now dismiss the window. The release must still happen, even though the
      // bridge that opened it is long gone.
      await page.locator('[data-testid="monitor-scroll"]').click({ position: { x: 8, y: 8 } });
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(0);

      // The load-bearing assertion: the task opens again. Before the claim was
      // reconciled from the store, main still answered `focused-existing` here and
      // the click did nothing at all - no window, no error, no way back.
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'monitor');
    } finally {
      await browser.close();
    }
  });

  test('the bottom panel yields its terminal to a detail hosted in another renderer', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    const panelPane = page.locator('[data-testid="terminal-session-pane"]');
    const panelTab = page.locator('[data-testid="terminal-session-tab"][data-session-id="sess-working"]');
    try {
      // The board's panel auto-selects the live session for the open project and
      // mounts its terminal. Nothing else owns it yet.
      await panelPane.waitFor({ state: 'visible', timeout: 10000 });
      await panelTab.waitFor({ state: 'visible', timeout: 10000 });

      // Now the DETACHED monitor takes that task's detail. Main pushes the claim to
      // this renderer (already filtered to "not yours"). Before this existed the
      // push did not exist at all: ownership was renderer-local, so the panel kept
      // its xterm and a second one lived in the pop-out - two fitters on one PTY,
      // each resizing it to a different width, which is why the board's panel went
      // blank or mis-wrapped while the pop-out drove the agent fine.
      await page.evaluate(
        ({ projectId, taskId }) => {
          const setOwners = (window as unknown as {
            __mockSetRemoteDetailOwners?: (owners: Array<{ projectId: string; taskId: string }>) => void;
          }).__mockSetRemoteDetailOwners;
          if (!setOwners) throw new Error('__mockSetRemoteDetailOwners not exposed');
          setOwners([{ projectId, taskId }]);
        },
        { projectId: PROJECT_A, taskId: 'task-a' },
      );

      await panelPane.waitFor({ state: 'hidden', timeout: 10000 });

      // ...and the TAB goes with it. A tab left behind would select a pane that
      // renders nothing: the terminal detached to the surface the user opened it
      // on, which is the same thing that happens for a board task-detail window.
      await panelTab.waitFor({ state: 'hidden', timeout: 10000 });

      // Handing it back (the pop-out closed) returns the terminal to the panel.
      await page.evaluate(() => {
        const setOwners = (window as unknown as {
          __mockSetRemoteDetailOwners?: (owners: Array<{ projectId: string; taskId: string }>) => void;
        }).__mockSetRemoteDetailOwners;
        setOwners?.([]);
      });
      await panelTab.waitFor({ state: 'visible', timeout: 10000 });
      await panelPane.waitFor({ state: 'visible', timeout: 10000 });
    } finally {
      await browser.close();
    }
  });

  test('a click on the monitor dismisses ITS window and leaves the board\'s alone', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      // A board window first, then the monitor stacked over it.
      await page.locator('[data-task-id="task-a"]').click();
      await expect.poll(() => ownerHosts(page), { timeout: 10000 })
        .toHaveProperty(`${PROJECT_A}:task-a`, 'board');

      await openMonitor(page);
      const boardWindows = () => page.evaluate(
        () => document.querySelectorAll('#window-layer-root [data-testid^="window-frame-"]').length,
      );
      const monitorWindows = () => page.evaluate(
        () => document.querySelectorAll('#monitor-detail-layer-root [data-testid^="window-frame-"]').length,
      );
      expect(await boardWindows()).toBe(1);

      // Open a SECOND task in the monitor, so both layers hold one window.
      await page.locator('[data-session-id="sess-other-project"] [data-testid="monitor-card-title"]').click();
      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(1);

      // A click on the monitor's dead space is not a click on the board: the monitor
      // overlay COVERS the board. Before light dismiss was scoped per layer, this reached
      // straight through and closed the board's window. The scope now comes from
      // `data-dismiss-layer="monitor"` on MonitorPage's ROOT (it used to sit on this
      // scroller), so the monitor's header and summary cards are covered too.
      await page.locator('[data-testid="monitor-scroll"]').click({ position: { x: 8, y: 8 } });

      await expect.poll(monitorWindows, { timeout: 10000 }).toBe(0);
      expect(await boardWindows()).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('right-clicking a row offers Open on board as the explicit override', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-session-id="sess-other-project"]').click({ button: 'right' });

      const menu = page.locator('[data-testid="monitor-row-menu"]');
      await expect(menu).toBeVisible();

      // Full parity with the board's card menu: this IS TaskContextMenu, with
      // "Open on board" in its navigation slot, which closes the top group. A
      // thinner lookalike would drift the first time an item is added to the board's.
      await expect(page.locator('[data-testid="monitor-menu-open-on-board"]')).toBeVisible();
      await expect(page.locator('[data-testid="context-copy-task-id"]')).toBeVisible();
      await expect(page.locator('[data-testid="context-edit-task"]')).toBeVisible();
      await expect(menu.getByText('Move to', { exact: false })).toBeVisible();
      await expect(menu.getByText('Archive', { exact: true })).toBeVisible();
      await expect(menu.getByText('Delete', { exact: true })).toBeVisible();

      await page.locator('[data-testid="monitor-menu-open-on-board"]').click();

      await page.locator('[data-testid="monitor-page"]').waitFor({ state: 'hidden', timeout: 10000 });
      // This route deliberately bypasses the arbiter's placement and deep-links
      // to the board, switching project on the way.
      await expect.poll(async () => page.evaluate(() => {
        const api = (window as unknown as {
          electronAPI: { projects: { getCurrent: () => Promise<{ id: string } | null> } };
        }).electronAPI;
        return api.projects.getCurrent().then((project) => project?.id ?? null);
      }), { timeout: 10000 }).toBe(PROJECT_B);
    } finally {
      await browser.close();
    }
  });

  /**
   * The Command Terminal layer sits ABOVE the monitor in the z-ladder (45 vs 42).
   * Opening the monitor with a terminal up therefore put the whole surface behind
   * the terminal and its backdrop - present, but covered and unclickable, which
   * reads as the Command Terminal refusing to go away. The two full-surface layers
   * are mutually exclusive instead. This test fails by TIMING OUT on the row click
   * (the backdrop swallows it), which is exactly the user-visible symptom.
   */
  test('opening the monitor hides the Command Terminal layer rather than opening behind it', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await page.getByTestId('board-command-terminal').click();
      await ensureCommandTerminal(page);
      await expect(page.getByTestId('command-terminal-window')).toBeVisible();

      await openMonitor(page);
      await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });

      // And the monitor is genuinely interactive, not merely painted on top: a
      // row click now opens the detail IN the monitor, so the proof is that the
      // click reached a row at all.
      await page.locator('[data-session-id="sess-working"] [data-testid="monitor-card-title"]').click();
      await expect.poll(async () => page.evaluate(() => {
        const owners = (window as unknown as {
          electronAPI: { taskDetailOwnership: { __owners: Record<string, unknown> } };
        }).electronAPI.taskDetailOwnership.__owners;
        return Object.keys(owners).length;
      }), { timeout: 10000 }).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('the card grid actually adds columns at a wide width and collapses when narrow', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      const grid = page.locator('[data-testid="monitor-grid"]');

      // The whole point of the full-screen layout: a wide window must add
      // COLUMNS, not just stretch one. Asserted via the measured attribute rather
      // than geometry, since CI is headless Linux (no pixel-exact assertions).
      await expect.poll(
        async () => Number(await grid.getAttribute('data-columns')),
        { timeout: 10000 },
      ).toBeGreaterThanOrEqual(2);

      // Narrow past the smallest step (850px on the grid container): it must fall
      // back to a single column rather than overflowing. 900px of viewport leaves
      // the container under that once the surface's own padding is taken out.
      await page.setViewportSize({ width: 700, height: 900 });
      await expect.poll(
        async () => Number(await grid.getAttribute('data-columns')),
        { timeout: 10000 },
      ).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('shows a zero-state when no agents are running anywhere', async () => {
    const { browser, page } = await launchWithState(`
      ${monitorPreConfig()}
      window.__mockMonitorRows = [];
    `);
    try {
      await openMonitor(page);
      await expect(page.locator('[data-testid="monitor-empty"]')).toBeVisible();
      await expect(page.locator('[data-testid="monitor-card"]')).toHaveCount(0);
      // The summary tiles go too. Four tiles reading 0 above a zero-state that
      // already says "no agents running" is the same fact stated five times.
      await expect(page.locator('[data-testid="monitor-summary"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  /**
   * The Active tile freezes its own icon at `counts.working === 0`, so an idle machine's
   * chrome stops moving. The only prior coverage was a source-text scan in
   * tests/unit/activity-mark.test.ts that pins the literal override string, and it stayed
   * green for the entire time the override did nothing at all: the packaged `activity.css`
   * is imported unlayered from node_modules and outranks any Tailwind utility, which live
   * in `@layer utilities`. A string scan cannot see a lost cascade. These two assert the
   * EFFECT - the computed `animation-name` of the real `.kng-spin` node - on both sides of
   * the ternary, so neither a dropped `!important` nor a permanently-frozen tile can ship.
   */
  test('the Active tile freezes its ring when no agent is working', async () => {
    const { browser, page } = await launchWithState(`
      ${monitorPreConfig()}
      window.__mockMonitorRows = [
        {
          // Running but user-blocked, so it routes through requiresUserInteraction() into
          // the needs-you bucket rather than the suspended short-circuit. That keeps the
          // summary row mounted (it unmounts entirely with zero rows) while holding the
          // working count at 0, which is the state under test.
          sessionId: 'sess-idle-only', projectId: '${PROJECT_A}', projectName: 'Monitor Alpha',
          taskId: 'task-a', taskTitle: 'Fix PTY capture race', outputPeek: [], displayId: 142,
          columnName: 'Testing', commandTerminalBranch: null, priority: 0, labels: [], prUrl: null,
          prNumber: null, prState: null, agentName: 'claude', modelDisplayName: 'Opus 5',
          effort: 'xhigh', permissionMode: 'plan', startedAt: '2026-01-01T00:00:00.000Z',
          exitedAt: null, status: 'running', activity: 'idle',
          activityReason: { kind: 'idle', since: 0 }, lastEvent: null, contextPercent: 62,
          isolated: false, isCommandTerminal: false
        }
      ];
    `);
    try {
      // Reduced motion would strip the animation regardless of the override and pass this
      // vacuously. Headless Chromium already defaults to no-preference; pinned so the
      // precondition is explicit rather than incidental.
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await openMonitor(page);
      await expect(page.locator('[data-testid="monitor-summary-working-value"]')).toHaveText('0');

      const workingRing = page.locator(
        '[data-testid="monitor-summary-working"] [data-mark="agent-working"] .kng-spin',
      );
      await workingRing.waitFor({ state: 'attached', timeout: 10000 });
      await expect
        .poll(() => workingRing.evaluate((node) => getComputedStyle(node).animationName), {
          message: 'the Active tile kept rotating at zero: the freeze lost the cascade',
        })
        .toBe('none');
    } finally {
      await browser.close();
    }
  });

  test('the Active tile keeps its ring rotating while an agent is working', async () => {
    // The other branch of the same ternary. Without it, an override that froze the tile
    // unconditionally would still satisfy the zero-state test above.
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await openMonitor(page);
      // The default fixture's three running+thinking rows. An exact count, so a fixture
      // change that dropped it to zero fails here with a clear message instead of timing
      // out confusingly on the animation assertion below.
      await expect(page.locator('[data-testid="monitor-summary-working-value"]')).toHaveText('3');

      const workingRing = page.locator(
        '[data-testid="monitor-summary-working"] [data-mark="agent-working"] .kng-spin',
      );
      await workingRing.waitFor({ state: 'attached', timeout: 10000 });
      await expect
        .poll(() => workingRing.evaluate((node) => getComputedStyle(node).animationName), {
          message: 'the Active tile stopped rotating while agents were working',
        })
        .toBe('kng-activity-spin');
    } finally {
      await browser.close();
    }
  });
});

/**
 * The compact list row's slice and the table's columns, on the default fixture with a
 * field or two patched onto a row. The fixture already holds a workflow row
 * (`sess-other-project`, no track), a row with a track and no workflow
 * (`sess-working`), a plain paused row and a Command Terminal, so a patch is the
 * smallest change that gives each case its row.
 *
 * Assertions read testids, attributes and text, never geometry. The mock seeds Ticket
 * Numbers OFF although the app's default is on, so every case that needs a number
 * turns the setting on itself.
 */

/** A copy of the track `sess-working` carries in the fixture: a done step, the current step the marker names, and one ahead. */
const WORKFLOW_ROW_TRACK = {
  steps: [
    { swimlaneId: 'lane-monitor-1', name: 'Planning', color: '#8b5cf6', icon: 'map', state: 'done', finishedAt: null },
    { swimlaneId: 'lane-monitor-4', name: 'Testing', color: '#06b6d4', icon: 'flask-conical', state: 'current', finishedAt: null },
    { swimlaneId: 'lane-monitor-5', name: 'Merge', color: '#f97316', icon: 'merge', state: 'ahead', finishedAt: null },
  ],
  ends: null,
  place: 'working',
};

/** An init script, run after the fixture's, that merges `patches` into the rows the fixture seeded, by session id. */
function patchMonitorRowsScript(patches: Record<string, Record<string, unknown>>): string {
  return `
    (function () {
      var patches = ${JSON.stringify(patches)};
      window.__mockMonitorRows = (window.__mockMonitorRows || []).map(function (row) {
        return patches[row.sessionId] ? Object.assign({}, row, patches[row.sessionId]) : row;
      });
    })();
  `;
}

const monitorCardOf = (page: Page, sessionId: string): Locator => page.locator(`[data-testid="monitor-card"][data-session-id="${sessionId}"]`);

/**
 * One cell of a table row, found by the column's key from the row's OWN table headers.
 * The index is read, not written down, because the Project column is dropped under
 * project grouping and an index would shift with it.
 */
async function tableCellOf(page: Page, sessionId: string, columnKey: string): Promise<Locator> {
  const row = page.locator(`[data-testid="monitor-table-row"][data-row-id="${sessionId}"]`);
  await row.waitFor({ state: 'visible', timeout: 10000 });
  const columnIndex = await row.evaluate((rowElement, key) => {
    const headers = Array.from(rowElement.closest('table')?.querySelectorAll('th[data-column-key]') ?? []);
    return headers.findIndex((header) => header.getAttribute('data-column-key') === key);
  }, columnKey);
  expect(columnIndex, `no "${columnKey}" column in the table`).toBeGreaterThanOrEqual(0);
  return row.locator('td').nth(columnIndex);
}

test.describe('agent monitor: the list row slice', () => {
  test('the list row slice: a workflow row closes with its workflow name and a plain row closes with none', async () => {
    test.slow();
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({ 'sess-other-project': { track: WORKFLOW_ROW_TRACK } })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-list"]').click();

      await test.step('a workflow row in the list closes with its workflow name and a step track', async () => {
        // The dense row, not the full card: the card's strip uses other testids, so
        // without this every check below could be reading the wrong layout.
        const row = monitorCardOf(page, 'sess-other-project');
        await expect(row).toHaveAttribute('data-dense', 'true');

        const slice = row.locator('[data-testid="monitor-row-workflow"]');
        await expect(slice).toBeVisible();
        await expect(slice.locator('[data-testid="monitor-row-workflow-name"]')).toHaveText('Launch week');
        // The track is inside the slice, and its current step is the column's own marker.
        await expect(slice.locator('[data-testid="workflow-step-track"]')).toBeVisible();
        await expect(slice.locator('[data-testid="workflow-step-marker"]')).toHaveAttribute('aria-label', 'Testing: now');
        // A workflow row is not a held one.
        await expect(row.locator('[data-testid="monitor-row-automations-disabled"]')).toHaveCount(0);
      });

      await test.step('a plain row in the list closes with no slice, even one that carries a track', async () => {
        // The control: in this same list a workflow row DOES close with its slice, so
        // the absences below cannot be a list that never drew one.
        await expect(monitorCardOf(page, 'sess-other-project')).toHaveAttribute('data-dense', 'true');
        await expect(monitorCardOf(page, 'sess-other-project').locator('[data-testid="monitor-row-workflow"]')).toBeVisible();

        // `sess-working` has a track, no workflow and its automations on; `sess-paused`
        // has none of the three. A track alone is not a slice.
        for (const sessionId of ['sess-working', 'sess-paused']) {
          const row = monitorCardOf(page, sessionId);
          await expect(row).toHaveAttribute('data-dense', 'true');
          await expect(row.locator('[data-testid="monitor-row-workflow"]')).toHaveCount(0);
          await expect(row.locator('[data-testid="monitor-row-automations-disabled"]')).toHaveCount(0);
          await expect(row.locator('[data-testid="workflow-step-track"]')).toHaveCount(0);
        }
      });
    } finally {
      await browser.close();
    }
  });

  test('the list row shows its ticket number only while the Ticket Numbers setting is on', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-list"]').click();
      await expect(monitorCardOf(page, 'sess-working')).toHaveAttribute('data-dense', 'true');

      const displayIds = page.locator('[data-testid="monitor-row-display-id"]');
      await setConfig(page, { showTaskNumbers: false });
      await expect(displayIds).toHaveCount(0);

      await setConfig(page, { showTaskNumbers: true });
      await expect(monitorCardOf(page, 'sess-working').locator('[data-testid="monitor-row-display-id"]')).toHaveText('#142');
      // Three of the fixture's four rows have a ticket; the Command Terminal has none to show.
      await expect(displayIds).toHaveCount(3);
      await expect(monitorCardOf(page, 'sess-command-terminal').locator('[data-testid="monitor-row-display-id"]')).toHaveCount(0);

      await setConfig(page, { showTaskNumbers: false });
      await expect(displayIds).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});

test.describe('agent monitor: the table columns', () => {
  test('the table Task cell shows its ticket number only while the Ticket Numbers setting is on', async () => {
    const { browser, page } = await launchWithState(monitorPreConfig());
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();
      await expect(page.locator('[data-testid="monitor-table-row"]')).toHaveCount(4);

      const displayIds = page.locator('[data-testid="monitor-table-display-id"]');
      await setConfig(page, { showTaskNumbers: false });
      await expect(displayIds).toHaveCount(0);

      await setConfig(page, { showTaskNumbers: true });
      const taskCell = await tableCellOf(page, 'sess-working', 'task');
      await expect(taskCell.locator('[data-testid="monitor-table-display-id"]')).toHaveText('#142');
      // Three of the fixture's four rows have a ticket; the Command Terminal has none to show.
      await expect(displayIds).toHaveCount(3);
      const terminalCell = await tableCellOf(page, 'sess-command-terminal', 'task');
      await expect(terminalCell.locator('[data-testid="monitor-table-display-id"]')).toHaveCount(0);

      await setConfig(page, { showTaskNumbers: false });
      await expect(displayIds).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('the table Model column maps a raw id through its own agent display names and leaves any other raw', async () => {
    const mappedId = 'claude-test-model-x';
    const unmappedId = 'claude-test-model-y';
    // The override replaces `capabilities` whole, so it carries the fixture's
    // other fields too. Ids carry no dated suffix, which would append a date.
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      window.__mockAgentListOverrides = {
        claude: {
          capabilities: {
            effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            supportsModelOverride: true,
            models: ['opus', 'sonnet', 'haiku'],
            modelDisplayNames: { '${mappedId}': 'Test Model X' },
          },
        },
      };
      ${patchMonitorRowsScript({
        // Mapped by its own agent.
        'sess-working': { modelDisplayName: mappedId },
        // The same raw id under an agent that maps nothing: another agent's names do not apply.
        'sess-other-project': { agentName: 'gemini', modelDisplayName: mappedId },
        // The mapped agent, an id it does not map: shown as it came.
        'sess-command-terminal': { modelDisplayName: unmappedId },
      })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();

      await expect(await tableCellOf(page, 'sess-working', 'model')).toHaveText('Test Model X');
      await expect(await tableCellOf(page, 'sess-other-project', 'model')).toHaveText(mappedId);
      await expect(await tableCellOf(page, 'sess-command-terminal', 'model')).toHaveText(unmappedId);
    } finally {
      await browser.close();
    }
  });
});

test.describe('agent monitor: held tasks in the list and the table', () => {
  test('a held workflow row in the list shows both slices, the held one first, and a workflow row that is not held shows only its own', async () => {
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({
        // Both facts on one row: the card stacks both strips, so the row closes with both slices.
        'sess-other-project': { automationsDisabled: true, track: WORKFLOW_ROW_TRACK },
        // The control: the same shape with automations on.
        'sess-working': { workflow: { id: 'wf-control', title: 'Control flow', colorSlot: 3 } },
      })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-list"]').click();

      const control = monitorCardOf(page, 'sess-working');
      await expect(control).toHaveAttribute('data-dense', 'true');
      await expect(control.locator('[data-testid="monitor-row-workflow-name"]')).toHaveText('Control flow');
      await expect(control.locator('[data-testid="workflow-step-track"]')).toBeVisible();
      await expect(control.locator('[data-testid="monitor-row-automations-disabled"]')).toHaveCount(0);

      const held = monitorCardOf(page, 'sess-other-project');
      await expect(held).toHaveAttribute('data-dense', 'true');
      await expect(held.locator('[data-testid="monitor-row-automations-disabled"]')).toHaveText('Automations paused');
      // The workflow's own slice stays beside it, with its name and its track.
      await expect(held.locator('[data-testid="monitor-row-workflow"]')).toBeVisible();
      await expect(held.locator('[data-testid="monitor-row-workflow-name"]')).toHaveText('Launch week');
      await expect(held.locator('[data-testid="workflow-step-track"]')).toBeVisible();
      // The held slice comes first, as the card puts its strip over the workflow's.
      const order = await held.evaluate((row) => Array.from(
        row.querySelectorAll('[data-testid="monitor-row-automations-disabled"], [data-testid="monitor-row-workflow"]'),
      ).map((element) => element.getAttribute('data-testid')));
      expect(order).toEqual(['monitor-row-automations-disabled', 'monitor-row-workflow']);
    } finally {
      await browser.close();
    }
  });

  test('a held workflow row\'s card keeps both strips, the held one over the workflow\'s', async () => {
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({
        'sess-other-project': { automationsDisabled: true, track: WORKFLOW_ROW_TRACK },
      })}`);
    try {
      await openMonitor(page);

      const held = monitorCardOf(page, 'sess-other-project');
      const heldStrip = held.locator('[data-testid="monitor-card-automations-disabled"]');
      await expect(heldStrip).toHaveText('Automations paused');
      await expect(heldStrip).toHaveAccessibleDescription("Column automations don't run for this task. Resume them from the card's menu.");
      await expect(held.locator('[data-testid="monitor-card-strip"]')).toBeVisible();
      const order = await held.evaluate((card) => Array.from(
        card.querySelectorAll('[data-testid="monitor-card-automations-disabled"], [data-testid="monitor-card-strip"]'),
      ).map((element) => element.getAttribute('data-testid')));
      expect(order).toEqual(['monitor-card-automations-disabled', 'monitor-card-strip']);
    } finally {
      await browser.close();
    }
  });

  test('the Automations header sorts held tasks first and keeps the Command Terminal last in both directions', async () => {
    // One project, so the table is ONE table with ONE sort state. The monitor lists
    // oldest first, so these start times open the table as [terminal, working,
    // other, paused]: an order the sort has to change, which an order that already
    // matched would not prove.
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({
        'sess-command-terminal': { projectId: PROJECT_A, projectName: 'Monitor Alpha', startedAt: '2026-01-01T00:00:00.000Z' },
        'sess-working': { startedAt: '2026-01-01T00:01:00.000Z', automationsDisabled: false },
        'sess-other-project': { projectId: PROJECT_A, projectName: 'Monitor Alpha', startedAt: '2026-01-01T00:02:00.000Z', automationsDisabled: false },
        'sess-paused': { startedAt: '2026-01-01T00:03:00.000Z', automationsDisabled: true },
      })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();

      const rowOrder = () => page.locator('[data-testid="monitor-table-row"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id')));
      await expect.poll(rowOrder).toEqual(['sess-command-terminal', 'sess-working', 'sess-other-project', 'sess-paused']);

      // First click: ascending. The held task leads, the two enabled tasks keep their
      // order behind it, and the terminal, which has no automations to be held, is last.
      const header = page.locator('th[data-column-key="automations"]');
      await header.click();
      await expect(header).toHaveAttribute('aria-sort', 'ascending');
      await expect.poll(rowOrder).toEqual(['sess-paused', 'sess-working', 'sess-other-project', 'sess-command-terminal']);

      // Second click: descending. Enabled tasks lead and the held one follows, but the
      // terminal is still last, which only holds when it has no sort value at all
      // rather than one that happens to rank last going up.
      await header.click();
      await expect(header).toHaveAttribute('aria-sort', 'descending');
      await expect.poll(rowOrder).toEqual(['sess-working', 'sess-other-project', 'sess-paused', 'sess-command-terminal']);
    } finally {
      await browser.close();
    }
  });

  test('the table Automations cell reads On, a Paused chip and a bare dash for a Command Terminal', async () => {
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({ 'sess-paused': { automationsDisabled: true } })}`);
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();

      await expect(await tableCellOf(page, 'sess-working', 'automations')).toHaveText('On');
      const heldCell = await tableCellOf(page, 'sess-paused', 'automations');
      await expect(heldCell).toHaveText('Paused');
      await expect(heldCell.locator('[data-testid="monitor-table-automations-disabled"]')).toBeVisible();
      // Exact: not "On", which would claim automations run for a task that does not exist.
      const terminalCell = await tableCellOf(page, 'sess-command-terminal', 'automations');
      await expect(terminalCell).toHaveText('-');
      await expect(terminalCell.locator('[data-testid="monitor-table-automations-disabled"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});

test.describe('agent monitor: the Activity line over time and by sort', () => {
  test('the table\'s Activity cell names a tool after the settle time, ticks on the minute, and sorts waits, working, finished', async () => {
    test.slow();
    // One project, so the table is ONE table with ONE sort state. 12:00:05 sits just after a minute
    // boundary, so a 60s fast-forward crosses exactly one and the 11s settle step crosses none.
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      ${patchMonitorRowsScript({
        'sess-other-project': { projectId: PROJECT_A, projectName: 'Monitor Alpha' },
        'sess-command-terminal': { projectId: PROJECT_A, projectName: 'Monitor Alpha' },
      })}`, new Date('2026-06-01T12:00:05.000Z'));
    try {
      await openMonitor(page);
      await page.locator('[data-testid="monitor-layout-table"]').click();
      await expect(page.locator('[data-testid="monitor-table-row"]')).toHaveCount(4);

      // From here on the rows carry times read off the page's own (fake) clock: a question asked
      // 70s before the current minute began, and a session that exited 2 minutes before it (the
      // minute clock reads whole minutes, so the text is measured from the minute's start).
      await page.evaluate(() => {
        const now = Math.floor(Date.now() / 60_000) * 60_000;
        window.__mockFireMonitorChanged?.((window.__mockMonitorRows ?? []).map((row) => {
          if (row.sessionId === 'sess-other-project') {
            return Object.assign({}, row, { activity: 'permission', activityReason: { kind: 'permission', since: now - 70_000, waitKind: 'question' } });
          }
          if (row.sessionId === 'sess-paused') {
            return Object.assign({}, row, { status: 'exited', exitedAt: new Date(now - 120_000).toISOString() });
          }
          return row;
        }));
      });
      const cellText = async (sessionId: string) => (await tableCellOf(page, sessionId, 'activity')).locator('[data-testid="monitor-table-activity"]');

      await test.step('a tool reads Thinking first, then its name once it has lasted the settle time', async () => {
        await page.evaluate(() => (window as unknown as {
          __mockFireActivity: (id: string, state: string, reason: unknown, projectId: string, taskId: string) => void;
        }).__mockFireActivity('sess-working', 'thinking', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' }, 'proj-monitor-a', 'task-a'));
        const working = await cellText('sess-working');
        await expect(working).toContainText('Thinking');
        await expect(working).not.toContainText('Running Bash');
        await page.clock.fastForward(11_000);
        await expect(working).toContainText('Running Bash');
      });

      await test.step('a wait chip and "Finished N minutes ago" advance when the clock crosses a minute', async () => {
        const waiting = await cellText('sess-other-project');
        const finished = await cellText('sess-paused');
        await expect(waiting.locator('[data-testid="activity-wait-chip"]')).toHaveText('1m');
        await expect(finished).toContainText('2 minutes ago');
        await page.clock.fastForward(60_000);
        await expect(waiting.locator('[data-testid="activity-wait-chip"]')).toHaveText('2m');
        await expect(finished).toContainText('3 minutes ago');
      });

      await test.step('the Activity header sorts a wait above working above finished, and the reverse back down', async () => {
        const rowOrder = () => page.locator('[data-testid="monitor-table-row"]')
          .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id') ?? ''));
        // The monitor lists oldest first, so the working row starts above the wait: the sort has to move it.
        await expect.poll(async () => { const order = await rowOrder(); return order.indexOf('sess-working') < order.indexOf('sess-other-project'); }).toBe(true);
        const header = page.locator('th[data-column-key="activity"]');
        await header.click();
        await expect(header).toHaveAttribute('aria-sort', 'ascending');
        await expect.poll(async () => {
          const order = await rowOrder();
          return order.indexOf('sess-other-project') < order.indexOf('sess-working') && order.indexOf('sess-working') < order.indexOf('sess-paused');
        }).toBe(true);
        await header.click();
        await expect(header).toHaveAttribute('aria-sort', 'descending');
        await expect.poll(async () => {
          const order = await rowOrder();
          return order.indexOf('sess-paused') < order.indexOf('sess-working') && order.indexOf('sess-working') < order.indexOf('sess-other-project');
        }).toBe(true);
      });
    } finally {
      await browser.close();
    }
  });

  test('the list row prints the Activity line, and a card with no reason carries the line as its glyph tip', async () => {
    // sess-paused finished five minutes ago: a line only the Activity text can say ("Finished 5
    // minutes ago"), where the card's own glyph name is the bare "Finished".
    const { browser, page } = await launchWithState(`${monitorPreConfig()}
      window.__mockMonitorRows = window.__mockMonitorRows.map(function (row) {
        return row.sessionId === 'sess-paused'
          ? Object.assign({}, row, { status: 'exited', exitedAt: new Date(Math.floor(Date.now() / 60000) * 60000 - 300000).toISOString() })
          : row;
      });`, new Date('2026-06-01T12:00:05.000Z'));
    try {
      await openMonitor(page);

      await test.step('the list row shows the line beside the glyph', async () => {
        await page.locator('[data-testid="monitor-layout-list"]').click();
        await expect(monitorCardOf(page, 'sess-working').locator('[data-testid="monitor-row-activity"]')).toContainText('Thinking');
        await expect(monitorCardOf(page, 'sess-paused').locator('[data-testid="monitor-row-activity"]')).toContainText('Finished 5 minutes ago');
      });

      await test.step('the card glyph\'s tip is the line when the row has no reason', async () => {
        await page.locator('[data-testid="monitor-layout-cards"]').click();
        const glyphSlot = monitorCardOf(page, 'sess-paused').locator('svg[aria-label="Finished"]').locator('xpath=..');
        await glyphSlot.hover();
        await expect(page.getByRole('tooltip').filter({ hasText: 'Finished 5 minutes ago' })).toBeVisible();
      });
    } finally {
      await browser.close();
    }
  });
});
