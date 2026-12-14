/**
 * UI tests for the Workflows page: its list of workflows and an open workflow.
 * The open workflow's header (Rename, the lifecycle button, Delete, progress)
 * in every state and at every width, the inspector (run order, route rail,
 * links, Add blocker, Remove) with the guards it draws, the confirms, the
 * canvas tools, and the board's search applied to the canvas.
 *
 * Every refusal a control shows is the sentence main refuses with
 * (`src/shared/workflows/workflow-refusals.ts`), so the disabled reasons asserted here
 * are main's words too.
 *
 * Assertions read state (aria attributes, data attributes, counts), never
 * pixel geometry, except the width sweep, which reads relative edges inside
 * one `page.evaluate` (.claude/rules/cross-platform-parity.md).
 */
import { test, expect, chromium, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, computedColor, pressPortToStartLink, settleFrames } from './helpers';
import { openWorkflowOnPage, closeWorkflowsPage, workflowRow } from './helpers/workflows-page';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'workflows-view-proj';

/** Board 1's running workflow: two tasks done, one in Merge, one in Executing, five in To Do. */
const RUNNING_TASKS: Array<[number, string, number]> = [
  [411, 'Budgets table and repository', 6],
  [412, 'Budget settings tab', 6],
  [413, 'Roll session cost up to its task', 5],
  [414, 'Refuse to spawn past the hard cap', 2],
  [419, 'Phone alert at 80 percent', 0],
  [415, 'Budget in the card footer', 0],
  [416, 'MCP budgets in board summary', 0],
  [417, 'Suspend a task past its cap', 0],
  [418, 'Docs for budgets', 0],
];
const RUNNING_LINKS: Array<[number, number]> = [[411, 413], [412, 414], [413, 415], [413, 416], [414, 417], [415, 418], [416, 418], [417, 418], [419, 418]];

/** Three started tasks on board 1, each planned to wait for a task the workflow creates. */
const WAITING_TASKS: Array<[number, string, number]> = [
  [212, 'Import CSV files', 2],
  [214, 'Map the columns', 2],
  [215, 'Show import errors', 3],
];

function plannedTask(key: string, title: string, existingTaskId: string | null = null): Record<string, unknown> {
  return {
    key, title, description: `${title}, planned by the workflow agent.`, project_id: null, existing_task_id: existingTaskId,
    route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [],
    labels: [], priority: 0, canvas_x: null, canvas_y: null,
  };
}

/** The other board in `across-boards`, whose Done column has its own color. */
const OTHER_PROJECT_ID = 'workflows-view-mobile';
const OTHER_DONE_COLOR = '#a855f7';

/** The project of a blocker no board here has: see `SeedExtras.missingBlocker`. */
const MISSING_PROJECT_ID = 'workflows-view-missing';

/**
 * `paused`: board 11's pair, the running workflow paused yesterday at 18:20
 * beside the draft. `across-boards`: the running workflow with one more task,
 * #420, in Done on another board. `all-done`: the running workflow with every
 * task in Done, which has nothing left to run and is still listed.
 * `waiting-draft`: the draft makes three started tasks wait.
 */
type Seed = 'running' | 'draft' | 'empty-draft' | 'one-task-draft' | 'waiting-draft' | 'two' | 'paused' | 'across-boards' | 'all-done';

/** What a test adds to a seed beyond its workflows; each is off unless asked for. */
interface SeedExtras {
  /** A running agent session on this task of the running workflow, as a started task has. */
  sessionTaskId?: string;
  /** The "Delete task" confirm is skipped, as after its "Don't ask again". */
  skipDeleteConfirm?: boolean;
  /**
   * #419 also waits for a task no board here has, on a project that is either
   * unreadable (its link holds) or gone (the engine drops its link).
   */
  missingBlocker?: 'unreadable' | 'gone';
  /**
   * Three ordinary tasks on board 1, in no workflow: #1208 in Code Review,
   * #1209 in Done, and #1212 in To Do.
   */
  outsideTasks?: boolean;
  /** This column's only turn-end row sends a task back to Executing, so a person moves a card out of it (a Board Wait). */
  sendBackOnlyLane?: string;
  /** A paused agent session on each of these tasks, with who paused it, as a card's Pause or the idle timeout leaves one. */
  pausedSessions?: Array<{ taskId: string; suspendedBy: 'user' | 'auto' }>;
  /** The open project's name, which the breadcrumb's first crumb shows. Defaults to kangentic. */
  projectName?: string;
  /**
   * A running agent on each of these tasks with its activity, as main's
   * activity engine reports it: `thinking` works, `permission` waits on a
   * question asked an hour and a half ago (well inside "1h", so the shared
   * minute clock's rounding cannot move it).
   */
  liveSessions?: Array<{ taskId: string; activity: 'thinking' | 'permission' }>;
}

function seedScript(seed: Seed, sidebarWidth: number, iconlessColumn: string | null = null, extras: SeedExtras = {}): string {
  // Both planned by their own workflow agent, so the pane starts it on open: a
  // plan with no agent recorded opens with nothing started.
  const draft = {
    workflow: {
      id: 'wf-draft', title: 'Theme tokens', state: 'draft', color_slot: 2, agent_name: 'claude',
      draft: seed === 'empty-draft'
        ? { tasks: [], links: [] }
        : seed === 'one-task-draft'
        ? { tasks: [plannedTask('task-1', 'Token table')], links: [] }
        : seed === 'waiting-draft'
        ? {
          tasks: [plannedTask('task-1', 'Token table'), ...WAITING_TASKS.map(([number, title]) => plannedTask(`w${number}`, title, `t${number}`))],
          links: WAITING_TASKS.map(([number]) => ({ blocker: 'task-1', blocked: `w${number}` })),
        }
        : {
          tasks: [plannedTask('task-1', 'Token table'), plannedTask('task-2', 'Token picker'), plannedTask('task-3', 'Token docs')],
          links: [{ blocker: 'task-1', blocked: 'task-2' }, { blocker: 'task-2', blocked: 'task-3' }],
        },
    },
  };
  const running = { workflow: { id: 'wf-usage', title: 'Usage budgets', state: seed === 'paused' ? 'paused' : 'running', draft: null, color_slot: 5, agent_name: 'claude' } };
  const hasRunning = seed === 'running' || seed === 'two' || seed === 'paused' || seed === 'across-boards' || seed === 'all-done';
  const workflows = seed === 'running' || seed === 'across-boards' || seed === 'all-done' ? [running] : seed === 'two' || seed === 'paused' ? [running, draft] : [draft];
  // A task row and a Done column tagged with the other project are on its board.
  const otherBoard = seed === 'across-boards'
    ? `state.projects.push({ id: '${OTHER_PROJECT_ID}', name: 'kangentic-mobile', path: '/mock/kangentic-mobile', github_url: null, default_agent: 'claude', group_id: null, position: 1, last_opened: seededAt, created_at: seededAt });
       state.swimlanes.push(Object.assign({}, state.DEFAULT_SWIMLANES[6], { id: 'mobile-done', position: 6, color: '${OTHER_DONE_COLOR}', projectId: '${OTHER_PROJECT_ID}', created_at: seededAt }));
       state.tasks.push({
         id: 't420', display_id: 420, title: 'Budgets on the phone', description: 'Planned by the workflow agent.',
         swimlane_id: 'mobile-done', position: 0, agent: 'claude', session_id: null, worktree_path: null, branch_name: null,
         pr_number: null, pr_url: null, pr_state: null, base_branch: null, use_worktree: 0, labels: [], priority: 0,
         attachment_count: 0, archived_at: seededAt, workflow_id: 'wf-usage', workflow_project_id: '${PROJECT_ID}', projectId: '${OTHER_PROJECT_ID}',
         route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], canvas_x: null, canvas_y: null,
         created_at: seededAt, updated_at: seededAt,
       });`
    : '';
  const links: Array<Record<string, string>> = hasRunning
    ? RUNNING_LINKS.map(([blocker, blocked]) => ({ workflow_id: 'wf-usage', blocker_task_id: `t${blocker}`, blocked_task_id: `t${blocked}` }))
    : [];
  if (extras.missingBlocker) {
    links.push({ workflow_id: 'wf-usage', blocker_task_id: 't900', blocked_task_id: 't419', blocker_project_id: MISSING_PROJECT_ID });
  }
  const unreadable = extras.missingBlocker === 'unreadable' ? `window.__mockUnreadableProjects = ['${MISSING_PROJECT_ID}'];` : '';
  const sendBackOnly = extras.sendBackOnlyLane
    ? `window.__mockAutomations = ${JSON.stringify([{
      swimlane_id: extras.sendBackOnlyLane, name: 'Back to Executing', type: 'move_to_column', trigger: 'turn_end',
      config: { targetColumn: 'Executing' }, final_line: 'Changes requested',
    }])};`
    : '';
  // Lane 6 is Done: `all-done` puts every one of the running workflow's tasks there.
  const tasks = seed === 'all-done' ? RUNNING_TASKS.map(([number, title]) => [number, title, 6]) : hasRunning ? RUNNING_TASKS : [];
  const sessionSeed = extras.sessionTaskId
    ? `state.tasks.find(function (task) { return task.id === '${extras.sessionTaskId}'; }).session_id = 'sess-${extras.sessionTaskId}';
       state.sessions.push({
         id: 'sess-${extras.sessionTaskId}', taskId: '${extras.sessionTaskId}', projectId: '${PROJECT_ID}',
         pid: 9414, status: 'running', shell: 'bash', cwd: '/mock/kangentic', startedAt: seededAt, exitCode: null,
       });`
    : '';
  const pausedSessions = (extras.pausedSessions ?? []).map(({ taskId, suspendedBy }) =>
    `state.sessions.push({
       id: 'paused-${taskId}', taskId: '${taskId}', projectId: '${PROJECT_ID}',
       pid: null, status: 'suspended', suspendedBy: '${suspendedBy}', shell: 'bash', cwd: '/mock/kangentic', startedAt: seededAt, exitCode: null,
     });`).join('\n');
  const liveSessions = (extras.liveSessions ?? []).map(({ taskId, activity }) =>
    `state.sessions.push({
       id: 'live-${taskId}', taskId: '${taskId}', projectId: '${PROJECT_ID}',
       pid: 9500, status: 'running', shell: 'bash', cwd: '/mock/kangentic', startedAt: seededAt, exitCode: null,
     });
     state.activityCache['live-${taskId}'] = '${activity}';
     ${activity === 'permission' ? `state.activityReasonCache['live-${taskId}'] = { kind: 'permission', since: Date.now() - 5400000, waitKind: 'question' };` : ''}`).join('\n');
  const outsideRows: Array<[number, string, number]> = [
    ...(extras.outsideTasks ? [[1208, 'Fix the release notes link', 3], [1209, 'Bump the protocol', 6], [1212, 'Tidy the changelog', 0]] satisfies Array<[number, string, number]> : []),
    ...(seed === 'waiting-draft' ? WAITING_TASKS : []),
  ];
  const outsideTasks = outsideRows.length > 0
    ? `${JSON.stringify(outsideRows)}.forEach(function (row, index) {
         state.tasks.push({
           id: 't' + row[0], display_id: row[0], title: row[1], description: '',
           swimlane_id: 'lane-' + row[2], position: 100 + index, agent: 'claude', session_id: null, worktree_path: null, branch_name: null,
           pr_number: null, pr_url: null, pr_state: null, base_branch: null, use_worktree: 0, labels: [], priority: 0,
           attachment_count: 0, archived_at: row[2] === 6 ? seededAt : null, workflow_id: null, workflow_project_id: null,
           route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], canvas_x: null, canvas_y: null,
           created_at: seededAt, updated_at: seededAt,
         });
       });`
    : '';
  // Yesterday at 18:20 in the page's own time zone, so the note's day is the page's.
  const pausedAt = seed === 'paused'
    ? `var pausedAt = new Date(); pausedAt.setDate(pausedAt.getDate() - 1); pausedAt.setHours(18, 20, 0, 0);
       window.__mockWorkflows[0].workflow.paused_at = pausedAt.toISOString();`
    : '';
  return `
    window.__mockWorkflows = ${JSON.stringify(workflows)};
    ${pausedAt}
    window.__mockWorkflowLinks = ${JSON.stringify(links)};
    ${unreadable}
    ${sendBackOnly}
    window.__mockPreConfigure(function (state) {
      var seededAt = new Date().toISOString();
      state.config.sidebar = { width: ${sidebarWidth} };
      state.config.sidebarVisible = true;
      // The Workflow agent, so each workflow's agent starts as in a set-up install.
      state.config.workflows = { agent: 'claude', model: 'haiku', effort: null };
      ${extras.skipDeleteConfirm ? 'state.config.skipDeleteConfirm = true;' : ''}
      state.projects.push({ id: '${PROJECT_ID}', name: ${JSON.stringify(extras.projectName ?? 'kangentic')}, path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: seededAt, created_at: seededAt });
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + index, position: index, created_at: seededAt }));
      });
      ${iconlessColumn ? `state.swimlanes.forEach(function (lane) { if (lane.name === ${JSON.stringify(iconlessColumn)}) lane.icon = null; });` : ''}
      ${JSON.stringify(tasks)}.forEach(function (row, index) {
        state.tasks.push({
          id: 't' + row[0], display_id: row[0], title: row[1], description: 'Planned by the workflow agent.',
          swimlane_id: 'lane-' + row[2], position: index, agent: 'claude', session_id: null, worktree_path: null, branch_name: null,
          pr_number: null, pr_url: null, pr_state: null, base_branch: null, use_worktree: 0, labels: [], priority: 0,
          attachment_count: 0, archived_at: row[2] === 6 ? seededAt : null, workflow_id: 'wf-usage', workflow_project_id: '${PROJECT_ID}',
          route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], canvas_x: null, canvas_y: null,
          created_at: seededAt, updated_at: seededAt,
        });
      });
      ${otherBoard}
      ${outsideTasks}
      ${sessionSeed}
      ${pausedSessions}
      ${liveSessions}
      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

async function launch(seed: Seed, options: { width?: number; sidebarWidth?: number; iconlessColumn?: string } & SeedExtras = {}): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: options.width ?? 1600, height: 950 } })).newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(seedScript(seed, options.sidebarWidth ?? 240, options.iconlessColumn ?? null, {
    sessionTaskId: options.sessionTaskId,
    skipDeleteConfirm: options.skipDeleteConfirm,
    missingBlocker: options.missingBlocker,
    outsideTasks: options.outsideTasks,
    sendBackOnlyLane: options.sendBackOnlyLane,
    pausedSessions: options.pausedSessions,
    projectName: options.projectName,
    liveSessions: options.liveSessions,
  }));
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  // Opened by title: the list is newest first, so a seed with two workflows would otherwise open on either.
  const opensDraft = seed === 'draft' || seed === 'empty-draft' || seed === 'one-task-draft' || seed === 'waiting-draft';
  await openWorkflowOnPage(page, opensDraft ? 'Theme tokens' : 'Usage budgets');
  await page.locator('[data-testid="workflows-view"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

const byTestId = (page: Page, testId: string) => page.locator(`[data-testid="${testId}"]`);
const card = (page: Page, key: string) => page.locator(`[data-testid="workflow-canvas-card"][data-workflow-task-key="${key}"]`);

/** Rename and Delete live in the header name's chevron menu. */
async function openRenameFromMenu(page: Page): Promise<void> {
  await byTestId(page, 'workflow-name').click();
  await byTestId(page, 'workflow-rename').click();
}
async function openDeleteFromMenu(page: Page): Promise<void> {
  await byTestId(page, 'workflow-name').click();
  await byTestId(page, 'workflow-delete').click();
}

/**
 * Presses a canvas card and drags it by hand: a stepped move down and to the
 * right, then release. The pointer is read from the card's live box right
 * before the press (`.claude/rules/cross-platform-parity.md`).
 */
async function dragCardByHand(page: Page, key: string): Promise<void> {
  const box = await card(page, key).boundingBox();
  if (!box || box.width === 0) throw new Error('card not laid out');
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + 120, { steps: 8 });
  await page.mouse.up();
}

/** A card's outgoing port, where a link starts. */
const outgoingPort = (page: Page, key: string) => page.locator(`.react-flow__node[data-id="${key}"] .react-flow__handle.source`).first();

test.describe('Workflows header', () => {
  // The Workflows segment and its count and running mark are gone with the board view. The
  // rail item's mark is what says a workflow runs: working while one does, plain otherwise.
  test('the rail item\'s mark shows working while a workflow runs and goes plain when it pauses', async () => {
    const { browser, page } = await launch('running');
    try {
      const mark = byTestId(page, 'app-rail-workflows-mark');
      await expect(mark).toHaveAttribute('data-tone', 'working');
      expect(await mark.evaluate((element) => getComputedStyle(element).color))
        .toBe(await computedColor(page, 'var(--color-active)'));

      await byTestId(page, 'workflow-pause').click();
      await expect(byTestId(page, 'workflow-resume')).toBeVisible();
      await expect(mark).toHaveAttribute('data-tone', 'quiet');

      await byTestId(page, 'workflow-resume').click();
      await expect(mark).toHaveAttribute('data-tone', 'working');
    } finally {
      await browser.close();
    }
  });

  test('the mark shows working while any one workflow runs, and the list holds every unfinished one', async () => {
    const { browser, page } = await launch('two');
    try {
      await expect(byTestId(page, 'app-rail-workflows-mark')).toHaveAttribute('data-tone', 'working');
      await byTestId(page, 'workflows-back').click();
      await expect(page.locator('[data-testid="workflows-row"]')).toHaveCount(2);
      await expect(byTestId(page, 'workflows-running-count')).toHaveText('1');
      await expect(byTestId(page, 'workflows-draft-count')).toHaveText('1');
    } finally {
      await browser.close();
    }
  });

  // Trimmed (test-suite audit): "a project with no workflows puts neither a count
  // nor a mark" moved into workflows-canvas.spec.ts 'a project with no workflows
  // shows the empty state'; "a workflow not started yet shows the count and no
  // mark" is asserted by workflows-canvas.spec.ts 'draws a workflow's cards'.

  test('a running workflow shows Running, its progress, and pauses and resumes in place', async () => {
    // #414 (Executing) has an agent working and #413 (Merge) one asking a question.
    const { browser, page } = await launch('running', {
      liveSessions: [{ taskId: 't414', activity: 'thinking' }, { taskId: 't413', activity: 'permission' }],
    });
    try {
      await expect(byTestId(page, 'workflow-name')).toContainText('Usage budgets');
      await expect(byTestId(page, 'workflow-pause')).toHaveAttribute('aria-label', 'Running. Pause workflow');
      // A tip cannot follow the width ladder, so each is named, and tipped, with the floor's text.
      await expect(byTestId(page, 'workflow-pause')).toHaveAccessibleName('Running. Pause workflow');
      // Rename and Delete moved into the name's menu.
      await byTestId(page, 'workflow-name').click();
      await expect(byTestId(page, 'workflow-rename')).toHaveAccessibleName('Rename');
      await expect(byTestId(page, 'workflow-delete')).toHaveAccessibleName('Delete workflow');
      await page.keyboard.press('Escape');
      await expect(byTestId(page, 'workflow-name-menu')).toHaveCount(0);
      // Two done, one agent working, one waiting on you, five with nothing
      // running: one dot per task, each from its task's live session.
      const pill = byTestId(page, 'workflow-progress-pill');
      await expect(byTestId(page, 'workflow-progress-count')).toHaveText('2/9');
      await expect(pill).toHaveAccessibleName('2 of 9 tasks done, 1 working, 1 waiting on you');
      await expect(pill.locator('i[data-bar="done"]')).toHaveCount(2);
      await expect(pill.locator('i[data-bar="working"]')).toHaveCount(1);
      await expect(pill.locator('i[data-bar="needs-you"]')).toHaveCount(1);
      await expect(pill.locator('i[data-bar="idle"]')).toHaveCount(5);
      // Done is the active (green) token and a wait the attention (amber) one, as the list row draws them.
      expect(await pill.locator('i[data-bar="done"]').first().evaluate((element) => getComputedStyle(element).backgroundColor))
        .toBe(await computedColor(page, 'var(--color-active)'));
      expect(await pill.locator('i[data-bar="needs-you"]').evaluate((element) => getComputedStyle(element).backgroundColor))
        .toBe(await computedColor(page, 'var(--color-attention)'));
      // The working dot breathes, anchored to the document timeline so every one is in phase.
      expect(await pill.locator('i[data-bar="working"]').evaluate((element) => element.getAnimations().map((animation) => animation.startTime)))
        .toEqual([0]);

      const lifecycleBox = await byTestId(page, 'workflow-pause').boundingBox();
      const pillBox = await pill.boundingBox();
      await byTestId(page, 'workflow-pause').click();
      await expect(byTestId(page, 'workflow-resume')).toBeVisible();
      // The lifecycle button swaps in place at one width, so the progress pill
      // beside it holds still through Pause and Resume.
      const resumeBox = await byTestId(page, 'workflow-resume').boundingBox();
      expect(Math.abs((resumeBox?.x ?? 0) - (lifecycleBox?.x ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs((resumeBox?.width ?? 0) - (lifecycleBox?.width ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs(((await pill.boundingBox())?.x ?? 0) - (pillBox?.x ?? 0))).toBeLessThanOrEqual(1);
      // The hidden word is not part of Resume's name.
      await expect(byTestId(page, 'workflow-resume')).toHaveAccessibleName('Resume');
      await byTestId(page, 'workflow-resume').click();
      await expect(byTestId(page, 'workflow-pause')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('the list row\'s Activity names the task waiting on you, with every running task in its tip', async () => {
    const { browser, page } = await launch('running', {
      liveSessions: [{ taskId: 't414', activity: 'thinking' }, { taskId: 't413', activity: 'permission' }],
    });
    try {
      await byTestId(page, 'workflows-back').click();
      const activity = workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-activity"]');
      // The wait comes before the working task, in amber, with its clock chip in whole hours.
      await expect(activity).toHaveAttribute('data-activity-state', 'needs-you');
      await expect(activity).toContainText('Asking you a question');
      await expect(activity.locator('[data-testid="activity-wait-chip"]')).toHaveText('1h');
      // The tip lists both running tasks, the wait first.
      await expect(activity).toHaveAccessibleDescription(/2 tasks running/);
      await activity.hover();
      const tipRows = page.locator('[data-tooltip-row]');
      await expect(tipRows).toHaveCount(2);
      await expect(tipRows.nth(0)).toContainText('#413 Asking you a question for 1h');
      await expect(tipRows.nth(1)).toContainText('#414 Thinking');
    } finally {
      await browser.close();
    }
  });

  test('Start confirms with what it creates, then the workflow runs', async () => {
    const { browser, page } = await launch('draft');
    try {
      await expect(byTestId(page, 'workflow-start')).toBeEnabled();
      // Before Start nothing is done and nothing works.
      await expect(byTestId(page, 'workflow-progress-pill')).toHaveAccessibleName('0 of 3 tasks done, 0 working');
      await byTestId(page, 'workflow-start').click();
      const confirm = byTestId(page, 'workflow-start-confirm');
      await expect(confirm).toContainText('Start Theme tokens?');
      await expect(confirm).toContainText('Creates 3 tasks. They start automatically in the order this workflow sets.');
      // The confirm button leads with the header's own Play mark (board J5).
      const startButton = confirm.getByRole('button', { name: 'Start workflow' });
      await expect(startButton.locator('[data-testid="workflow-start-confirm-icon"]')).toHaveCount(1);
      // The other confirms keep a label alone.
      await expect(confirm.getByRole('button', { name: 'Cancel' }).locator('svg')).toHaveCount(0);
      await startButton.click();
      await expect(byTestId(page, 'workflow-pause')).toBeVisible();
      await expect(byTestId(page, 'workflow-progress-count')).toHaveText('0/3');
    } finally {
      await browser.close();
    }
  });

  test('Start\'s confirm reads right for a workflow of one task', async () => {
    const { browser, page } = await launch('one-task-draft');
    try {
      await byTestId(page, 'workflow-start').click();
      await expect(byTestId(page, 'workflow-start-confirm')).toContainText('Creates 1 task. It starts automatically.');
    } finally {
      await browser.close();
    }
  });

  test('Start names the running tasks it resets, and resets them', async () => {
    const { browser, page } = await launch('waiting-draft');
    try {
      await byTestId(page, 'workflow-start').click();
      const confirm = byTestId(page, 'workflow-start-confirm');
      await expect(confirm).toContainText('Resets 3 running tasks. Any progress will be lost.');
      await expect(confirm.getByRole('listitem')).toHaveText(['Task #212', 'Task #214', 'Task #215']);
      await expect(confirm).not.toContainText('Creates');

      await confirm.getByRole('button', { name: 'Start workflow' }).click();
      await expect(byTestId(page, 'workflow-pause')).toBeVisible();
      const columns = await page.evaluate(async () => {
        const rows = await window.electronAPI.tasks.list();
        return rows.filter((row) => [212, 214, 215].includes(row.display_id)).map((row) => row.swimlane_id);
      });
      expect(columns).toEqual(['lane-0', 'lane-0', 'lane-0']);
    } finally {
      await browser.close();
    }
  });

  test('Start stays disabled, with the reason, on a workflow with no tasks', async () => {
    const { browser, page } = await launch('empty-draft');
    try {
      await expect(byTestId(page, 'workflow-start')).toBeDisabled();
      await expect(byTestId(page, 'workflow-start')).toHaveAccessibleDescription('This workflow has no tasks yet.');
      // Nothing to select: the inspector shows the empty run order, with no prompt.
      await expect(byTestId(page, 'workflow-run-order')).toContainText('No tasks yet.');
      await expect(byTestId(page, 'workflow-inspector-title')).toHaveCount(0);
      await expect(byTestId(page, 'workflow-inspector-prompt')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('an empty workflow\'s canvas shows the three steps until its first cards land, selected from the run order', async () => {
    const { browser, page } = await launch('empty-draft');
    try {
      const welcome = byTestId(page, 'workflow-canvas-welcome');
      await expect(welcome).toBeVisible();
      await expect(welcome.locator('[data-testid="workflows-empty-illustration"]')).toHaveCount(1);
      await expect(byTestId(page, 'workflow-canvas-welcome-title')).toHaveText('Nothing planned yet');
      const steps = welcome.locator('[data-testid="workflow-canvas-welcome-step"]');
      await expect(steps.locator(':scope > span:first-child')).toHaveText(['1', '2', '3']);
      await expect(steps.locator(':scope > span:last-child')).toHaveText([
        'Tell the workflow agent what to build, and it plans the tasks.',
        'Review the plan, and click a task to change its route or blockers.',
        'Press Start and the tasks run automatically in order until complete.',
      ]);
      // No button: Add task stays in the canvas tools, and the inspector keeps the empty run order.
      await expect(welcome.locator('button, [role="button"], a')).toHaveCount(0);
      await expect(byTestId(page, 'workflow-add-task')).toBeVisible();
      await expect(byTestId(page, 'workflow-run-order')).toContainText('No tasks yet.');

      // The workflow agent's first draft lands while the user watches: two
      // tasks in one change, the second added blocking the first.
      await page.evaluate(async (projectId) => {
        const workflows = window.electronAPI.workflows;
        await workflows.addTask(projectId, 'wf-draft', { title: 'Token docs' });
        await workflows.addTask(projectId, 'wf-draft', { title: 'Token table' });
        await workflows.setLink(projectId, 'wf-draft', 'task-2', 'task-1', true);
      }, PROJECT_ID);
      await expect(welcome).toHaveCount(0);
      // The first in the run order is selected, not the first added.
      await expect(card(page, 'task-2')).toHaveAttribute('data-selected', 'true');
      await expect(card(page, 'task-1')).toHaveAttribute('data-selected', 'false');
      await expect(byTestId(page, 'workflow-inspector-title')).toContainText('Token table');

      // Cleared with tasks present, the selection stays cleared as more land.
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await expect(page.locator('[data-testid="workflow-canvas-card"][data-selected="true"]')).toHaveCount(0);
      await page.evaluate(async (projectId) => {
        await window.electronAPI.workflows.addTask(projectId, 'wf-draft', { title: 'Token picker' });
      }, PROJECT_ID);
      await expect(page.locator('[data-testid="workflow-canvas-card"]')).toHaveCount(3);
      await expect(page.locator('[data-testid="workflow-canvas-card"][data-selected="true"]')).toHaveCount(0);
      await expect(welcome).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('Rename opens with the name selected and renames on Enter', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openRenameFromMenu(page);
      // The dialog's pencil leads the title, as on the other titled dialogs (Final 8).
      const pencil = byTestId(page, 'workflow-rename-icon');
      await expect(pencil).toHaveCount(1);
      expect(await pencil.evaluate((element) => getComputedStyle(element).color)).toBe(await computedColor(page, 'var(--color-fg-muted)'));
      const input = byTestId(page, 'workflow-rename-input');
      await expect(input).toHaveValue('Theme tokens');
      await expect.poll(() => input.evaluate((element) => {
        const field = element as HTMLInputElement;
        return [field.selectionStart, field.selectionEnd];
      })).toEqual([0, 'Theme tokens'.length]);
      // Rename is enabled from the start (board 12).
      await expect(byTestId(page, 'workflow-rename-confirm')).toBeEnabled();
      await page.keyboard.type('Design tokens');
      await page.keyboard.press('Enter');
      await expect(byTestId(page, 'workflow-name')).toContainText('Design tokens');
    } finally {
      await browser.close();
    }
  });

  test('Ctrl+S renames as the Rename button does', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openRenameFromMenu(page);
      const input = byTestId(page, 'workflow-rename-input');
      await expect(input).toHaveValue('Theme tokens');
      await input.fill('Design tokens');

      await page.keyboard.press('Control+S');

      await expect(byTestId(page, 'workflow-rename-dialog')).toHaveCount(0);
      await expect(byTestId(page, 'workflow-name')).toContainText('Design tokens');
    } finally {
      await browser.close();
    }
  });

  test('Ctrl+S with the name unchanged closes the dialog and renames nothing, as Rename does', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openRenameFromMenu(page);
      await expect(byTestId(page, 'workflow-rename-input')).toHaveValue('Theme tokens');

      await page.keyboard.press('Control+S');

      await expect(byTestId(page, 'workflow-rename-dialog')).toHaveCount(0);
      await expect(byTestId(page, 'workflow-name')).toContainText('Theme tokens');
    } finally {
      await browser.close();
    }
  });

  test('Ctrl+S with an empty name is consumed and renames nothing; a name lifts that', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openRenameFromMenu(page);
      const dialog = byTestId(page, 'workflow-rename-dialog');
      const input = byTestId(page, 'workflow-rename-input');
      await input.fill('   ');
      await expect(byTestId(page, 'workflow-rename-confirm')).toBeDisabled();

      // Returns false when a listener called preventDefault, which is what keeps
      // the press from reaching the browser's Save Page in the web build.
      const notConsumed = await input.evaluate((element) => element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }),
      ));
      expect(notConsumed).toBe(false);
      await settleFrames(page);

      await expect(dialog).toBeVisible();
      await expect(byTestId(page, 'workflow-name')).toContainText('Theme tokens');

      // Positive control: with a name the same key renames.
      await input.fill('Design tokens');
      await page.keyboard.press('Control+S');
      await expect(dialog).toHaveCount(0);
      await expect(byTestId(page, 'workflow-name')).toContainText('Design tokens');
    } finally {
      await browser.close();
    }
  });

  test('Rename\'s footer is the confirms\' own: a bordered Cancel, and Rename in the accent\'s text color', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openRenameFromMenu(page);
      const dialog = byTestId(page, 'workflow-rename-dialog');
      await expect(dialog).toBeVisible();
      const cancel = byTestId(page, 'workflow-rename-cancel');
      // Read the border WIDTH: Tailwind's preflight gives every element
      // `border-style: solid` at 0px, so the style alone reads solid with no
      // border drawn.
      expect(await cancel.evaluate((element) => parseFloat(getComputedStyle(element).borderTopWidth))).toBeGreaterThan(0);
      // The footer sits under a rule, as every confirm's does.
      expect(await cancel.evaluate((element) => {
        const footer = element.closest('.border-t');
        return footer ? parseFloat(getComputedStyle(footer).borderTopWidth) : 0;
      })).toBeGreaterThan(0);
      // `accent-on` is the token: the label is not left at the body's color.
      const confirm = byTestId(page, 'workflow-rename-confirm');
      expect(await confirm.evaluate((element) => getComputedStyle(element).color))
        .toBe(await computedColor(page, 'var(--color-accent-on)'));

      // The same name renames nothing: the dialog closes and the name stands.
      await confirm.click();
      await expect(dialog).toHaveCount(0);
      await expect(byTestId(page, 'workflow-name')).toContainText('Theme tokens');

      // An empty name cannot rename.
      await openRenameFromMenu(page);
      await byTestId(page, 'workflow-rename-input').fill('   ');
      await expect(byTestId(page, 'workflow-rename-confirm')).toBeDisabled();
    } finally {
      await browser.close();
    }
  });

  test('Delete confirms with what goes, and the page falls back to its list', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openDeleteFromMenu(page);
      const confirm = byTestId(page, 'workflow-delete-confirm');
      await expect(confirm).toContainText('Delete Theme tokens?');
      await expect(confirm).toContainText('Deletes its 3 planned tasks and the agent conversation. Nothing else changes.');
      await confirm.getByRole('button', { name: 'Delete' }).click();
      // The only workflow is gone, so the list shows its empty state, with the way to make one.
      await expect(byTestId(page, 'workflows-empty')).toBeVisible();
      await expect(byTestId(page, 'workflows-create-first')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('Delete on a running workflow offers its tasks that never started, off by default, and deletes only those when ticked', async () => {
    // Five tasks in To Do, and #415 among them has a session: four never started.
    const { browser, page } = await launch('running', { sessionTaskId: 't415' });
    try {
      await openDeleteFromMenu(page);
      const confirm = byTestId(page, 'workflow-delete-confirm');
      const neverStarted = byTestId(page, 'workflow-delete-never-started');
      await expect(confirm).toContainText('Also delete its 4 tasks that never started');
      await expect(neverStarted).not.toBeChecked();
      await expect(confirm).toContainText('Its 7 unfinished tasks stay where they are, as ordinary tasks.');

      // Ticked, the first line counts only what stays.
      await neverStarted.check();
      await expect(confirm).toContainText('Its 3 other unfinished tasks stay where they are, as ordinary tasks. The agent conversation is deleted.');
      await confirm.getByRole('button', { name: 'Delete' }).click();
      await expect(byTestId(page, 'workflows-empty')).toBeVisible();

      await closeWorkflowsPage(page);
      const todo = page.locator('[data-swimlane-name="To Do"]');
      await expect(todo).toBeVisible();
      for (const gone of [419, 416, 417, 418]) await expect(page.locator(`[data-task-id="t${gone}"]`)).toHaveCount(0);
      // The task that has run stays, as do the ones past To Do.
      for (const stays of [415, 414, 413]) await expect(page.locator(`[data-task-id="t${stays}"]`).first()).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('Delete on a running workflow that leaves the offered box unticked deletes no task', async () => {
    // The same fixture: four tasks never started, so the box is offered.
    const { browser, page } = await launch('running', { sessionTaskId: 't415' });
    try {
      await openDeleteFromMenu(page);
      const confirm = byTestId(page, 'workflow-delete-confirm');
      const neverStarted = byTestId(page, 'workflow-delete-never-started');
      await expect(confirm).toContainText('Also delete its 4 tasks that never started');
      await expect(neverStarted).not.toBeChecked();

      // Confirmed as offered, with the box left off: the workflow goes, no task does.
      await confirm.getByRole('button', { name: 'Delete' }).click();
      await expect(byTestId(page, 'workflows-empty')).toBeVisible();

      await closeWorkflowsPage(page);
      const todo = page.locator('[data-swimlane-name="To Do"]');
      await expect(todo).toBeVisible();
      // A wrongly deleted task leaves the board a beat AFTER the delete resolves
      // (the board repaints from main on its own), so a "still visible" check made
      // right here passes against the old frame and can never go red. Await a
      // board reload first: the cards read below are then main's settled answer.
      await page.evaluate(async () => {
        const stores = (window as unknown as {
          __zustandStores?: { board: { getState: () => { loadBoard: () => Promise<void> } } };
        }).__zustandStores;
        if (!stores) throw new Error('the dev stores handle is missing, so the board cannot be reloaded');
        await stores.board.getState().loadBoard();
      });
      // The four that never started stay, as do the one that ran and the ones past To Do.
      for (const stays of [419, 416, 417, 418, 415, 414, 413]) await expect(page.locator(`[data-task-id="t${stays}"]`).first()).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('Delete on a workflow not started offers no task deletion of its own', async () => {
    const { browser, page } = await launch('draft');
    try {
      await openDeleteFromMenu(page);
      await expect(byTestId(page, 'workflow-delete-confirm')).toBeVisible();
      await expect(byTestId(page, 'workflow-delete-never-started')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('Delete on a workflow whose tasks are all done says they stay, and counts no unfinished tasks', async () => {
    const { browser, page } = await launch('all-done');
    try {
      // The premise: every task is done and the workflow is still listed, with Delete live.
      await expect(byTestId(page, 'workflow-progress-count')).toHaveText('9/9');
      await openDeleteFromMenu(page);
      const confirm = byTestId(page, 'workflow-delete-confirm');
      await expect(confirm).toContainText('Delete Usage budgets?');
      await expect(confirm).toContainText('Its tasks are done and stay where they are. The agent conversation is deleted.');
      await expect(confirm).not.toContainText('unfinished');
      // Nothing is left that never started.
      await expect(byTestId(page, 'workflow-delete-never-started')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('the list holds each unfinished workflow with its state, and a row switches the canvas', async () => {
    const { browser, page } = await launch('two');
    try {
      await byTestId(page, 'workflows-back').click();
      const rows = page.locator('[data-testid="workflows-row"]');
      await expect(rows).toHaveCount(2);
      // Workflows draw two linked cards, on the rail item and on every row.
      await expect(byTestId(page, 'app-rail-workflows').locator('svg')).toHaveCount(1);
      await expect(rows.filter({ hasText: 'Usage budgets' }).locator('[data-testid="workflow-state-chip"]')).toHaveAttribute('data-state', 'running');
      await expect(rows.filter({ hasText: 'Theme tokens' }).locator('[data-testid="workflow-state-chip"]')).toHaveAttribute('data-state', 'draft');
      await workflowRow(page, 'Theme tokens').locator('[data-testid="workflows-row-name"]').click();
      await expect(page.locator('[data-testid="workflow-canvas-card"]')).toHaveCount(3);
      await expect(byTestId(page, 'workflow-name')).toContainText('Theme tokens');
      // Another workflow opens on its own first task (Final 4).
      await expect(card(page, 'task-1')).toHaveAttribute('data-selected', 'true');
      await expect(page.locator('[data-testid="workflow-canvas-card"][data-selected="true"]')).toHaveCount(1);
    } finally {
      await browser.close();
    }
  });

  test('a paused workflow reads paused on the list, and Resume and Pause move its row', async () => {
    const { browser, page } = await launch('paused');
    try {
      const pausedChip = (): Locator => workflowRow(page, 'Usage budgets').locator('[data-testid="workflow-state-chip"]');
      const draftChip = (): Locator => workflowRow(page, 'Theme tokens').locator('[data-testid="workflow-state-chip"]');
      await byTestId(page, 'workflows-back').click();
      await expect(pausedChip()).toHaveAttribute('data-state', 'paused');
      await expect(draftChip()).toHaveAttribute('data-state', 'draft');
      // Paused and Not started: a grey tint inside a ring, as Running's is green.
      for (const chip of [pausedChip(), draftChip()]) {
        const style = await chip.evaluate((element) => {
          const computed = getComputedStyle(element);
          return { background: computed.backgroundColor, ring: computed.boxShadow, color: computed.color };
        });
        expect(style.ring).toContain('inset');
        expect(style.background).not.toBe('rgba(0, 0, 0, 0)');
        expect(style.color).toBe(await computedColor(page, 'var(--color-fg-muted)'));
      }

      await workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-name"]').click();
      await byTestId(page, 'workflow-resume').click();
      await expect(byTestId(page, 'workflow-pause')).toBeVisible();
      await byTestId(page, 'workflows-back').click();
      await expect(pausedChip()).toHaveAttribute('data-state', 'running');
      await workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-name"]').click();
      await byTestId(page, 'workflow-pause').click();
      await expect(byTestId(page, 'workflow-resume')).toBeVisible();
      await byTestId(page, 'workflows-back').click();
      await expect(pausedChip()).toHaveAttribute('data-state', 'paused');
    } finally {
      await browser.close();
    }
  });

  test('a running workflow whose every working task is paused reads Paused, and Resume wakes them', async () => {
    // #413 (Code Review) and #414 (Executing) are the running workflow's two
    // working tasks: one paused from its card, one by the idle timeout.
    const { browser, page } = await launch('running', {
      pausedSessions: [{ taskId: 't413', suspendedBy: 'user' }, { taskId: 't414', suspendedBy: 'auto' }],
    });
    try {
      await test.step('the header offers Resume, and its tip says what is paused', async () => {
        const resume = byTestId(page, 'workflow-resume');
        await expect(resume).toBeVisible();
        await expect(byTestId(page, 'workflow-pause')).toHaveCount(0);
        await expect(resume).toHaveAccessibleDescription('2 tasks are paused. Resume starts them again.');
        // Nothing works, so the pill counts no task working and draws no blue bar.
        await expect(byTestId(page, 'workflow-progress-pill')).toHaveAccessibleName('2 of 9 tasks done, 0 working');
        await expect(byTestId(page, 'workflow-progress-pill').locator('[data-bar="working"]')).toHaveCount(0);
      });
      await test.step('the rail mark is plain, not working', async () => {
        await expect(byTestId(page, 'app-rail-workflows-mark')).toHaveAttribute('data-tone', 'quiet');
      });
      await test.step('the list puts it under Paused', async () => {
        await byTestId(page, 'workflows-back').click();
        await expect(page.locator('[data-testid="workflows-paused"] [data-testid="workflows-row-name"]')).toHaveText(['Usage budgets']);
        await expect(byTestId(page, 'workflows-running')).toHaveCount(0);
        await expect(workflowRow(page, 'Usage budgets').locator('[data-testid="workflow-state-chip"]')).toHaveAttribute('data-state', 'paused');
        // Shown Paused, the row is not shown running, so its Activity is the faint dash and no line.
        const activity = workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-activity"]');
        await expect(activity).toHaveAttribute('data-activity-state', 'none');
        await expect(activity).toHaveText('-');
        await expect(activity.locator('svg')).toHaveCount(0);
      });
      await test.step('Resume wakes both agents, and the workflow reads Running again', async () => {
        await workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-name"]').click();
        await byTestId(page, 'workflow-resume').click();
        await expect(byTestId(page, 'workflow-pause')).toBeVisible();
        await expect(byTestId(page, 'app-rail-workflows-mark')).toHaveAttribute('data-tone', 'working');
        await byTestId(page, 'workflows-back').click();
        await expect(page.locator('[data-testid="workflows-running"] [data-testid="workflows-row-name"]')).toHaveText(['Usage budgets']);
        await expect(byTestId(page, 'workflows-paused')).toHaveCount(0);
      });
    } finally {
      await browser.close();
    }
  });

  test('the header holds at every width from the floor up: nothing past its edge, one height', async () => {
    const { browser, page } = await launch('running', { width: 1700, sidebarWidth: 400 });
    try {
      const wideText = await byTestId(page, 'workflow-header').innerText();
      for (const label of ['Workflows', 'Running', '2/9']) {
        expect(wideText, `"${label}" is missing from the header at full width`).toContain(label);
      }
      // The name chip's own width at full width. While the breadcrumb still has
      // a word to shed, nothing may squeeze the name under that or 120px,
      // whichever is less (#1401). Past the last step the row is out of room.
      const nameWidth = () => page.evaluate(() => (document.querySelector('[data-testid="workflow-name"]') as HTMLElement).getBoundingClientRect().width);
      const nameFloor = Math.min(await nameWidth(), 120);
      const broken: string[] = [];
      let baseline = -1;
      for (let width = 964; width <= 1700; width += 20) {
        await page.setViewportSize({ width, height: 700 });
        // The step is picked on the resize, a frame after it.
        await settleFrames(page, 3);
        const reading = await page.evaluate(() => {
          const header = document.querySelector('[data-testid="workflow-header"]') as HTMLElement;
          const headerRight = Math.round(header.getBoundingClientRect().right);
          const ids = ['workflow-crumb-origin', 'workflows-back', 'workflow-name', 'workflow-pause', 'workflow-progress-pill', 'workflow-find'];
          const overflow = ids.filter((id) => {
            const element = document.querySelector(`[data-testid="${id}"]`);
            return element !== null && Math.round(element.getBoundingClientRect().right) > headerRight + 1;
          });
          const name = (document.querySelector('[data-testid="workflow-name"]') as HTMLElement).getBoundingClientRect().width;
          const step = Number(document.querySelector('[data-testid="workflow-breadcrumb"]')?.getAttribute('data-crumb-step') ?? '-1');
          return { height: Math.round(header.getBoundingClientRect().height), overflow, name, step };
        });
        if (baseline < 0) baseline = reading.height;
        if (Math.abs(reading.height - baseline) > 1) broken.push(`${width}px: header is ${reading.height}px, baseline ${baseline}px`);
        for (const id of reading.overflow) broken.push(`${width}px: ${id} ends past the header's edge`);
        if (reading.step < 2 && reading.name < nameFloor - 1) {
          broken.push(`${width}px: the name is ${Math.round(reading.name)}px at step ${reading.step}, under ${Math.round(nameFloor)}px`);
        }
      }
      expect(broken, 'the header breaks between its steps').toEqual([]);
    } finally {
      await browser.close();
    }
  });

  // #1401. What a user loses if this goes: a breadcrumb that pushes the
  // workflow's name off the row at the floor, or a crumb that lost its word
  // with nothing left to say what it is.
  test('the breadcrumb sheds the project word, then Workflows, and a hidden word moves to its tip', async () => {
    const longName = 'kangentic-platform-services-monorepo';
    const { browser, page } = await launch('running', { width: 1700, sidebarWidth: 400, projectName: longName });
    try {
      const crumbs = byTestId(page, 'workflow-breadcrumb');
      const origin = byTestId(page, 'workflow-crumb-origin');
      const workflows = byTestId(page, 'workflows-back');
      const originWord = origin.locator('[data-crumb-origin-word]');

      // A tip that only repeats its trigger's aria-label adds no description,
      // so each tip is read by hovering it.
      const tip = page.getByRole('tooltip');

      await test.step('wide: both words show, and the long project word is cut at 220px with its name in the tip', async () => {
        await expect(crumbs).toHaveAttribute('data-crumb-step', '0');
        await expect(originWord).toBeVisible();
        const cut = await originWord.evaluate((element) => ({ width: element.getBoundingClientRect().width, cut: element.scrollWidth > element.clientWidth }));
        expect(cut.width).toBeLessThanOrEqual(221);
        expect(cut.cut, 'the long name is cut').toBe(true);
        await origin.hover();
        await expect(tip).toHaveText(longName);
      });

      await test.step('at the 964px floor both words go, each crumb keeps its name and tip, and the name gives ground last', async () => {
        await page.mouse.move(1, 1);
        await page.setViewportSize({ width: 964, height: 700 });
        await expect(crumbs).toHaveAttribute('data-crumb-step', '2');
        await expect(originWord).toBeHidden();
        await expect(workflows.locator('span')).toBeHidden();
        await expect(origin).toHaveAccessibleName(longName);
        await expect(workflows).toHaveAccessibleName('Workflows');
        await workflows.hover();
        await expect(tip).toHaveText('Workflows');
        // With both words gone the crumbs have nothing left to give, and the row
        // (Running, progress, Find, Open in new window, none of which shrink)
        // leaves the name 108px of its 159px, measured, under the 120px name floor.
        // This pins that it gets no narrower than that.
        const name = await byTestId(page, 'workflow-name').evaluate((element) => element.getBoundingClientRect().width);
        expect(name).toBeGreaterThanOrEqual(104);
      });

      await test.step('widening again brings the words back', async () => {
        await page.setViewportSize({ width: 1700, height: 700 });
        await expect(crumbs).toHaveAttribute('data-crumb-step', '0');
        await expect(originWord).toBeVisible();
      });
    } finally {
      await browser.close();
    }
  });

  test('opened from the list, the first crumb is the open board\'s project: it leaves for the board, and Workflows goes to the list', async () => {
    const { browser, page } = await launch('running');
    try {
      const origin = byTestId(page, 'workflow-crumb-origin');
      // No origin: nothing opened it from a board, and the workflow has tasks on the open one.
      await expect(origin).toHaveAttribute('data-crumb-kind', 'project');
      await expect(origin).toHaveAccessibleName('kangentic');
      await expect(byTestId(page, 'workflow-name')).toHaveAttribute('aria-current', 'page');

      await byTestId(page, 'workflows-back').click();
      await expect(page.locator('[data-testid="workflows-row"]')).toHaveCount(1);
      await workflowRow(page, 'Usage budgets').locator('[data-testid="workflows-row-name"]').click();
      await expect(origin).toHaveAccessibleName('kangentic');

      await origin.click();
      await expect(byTestId(page, 'workflows-view')).toHaveCount(0);
      await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
    } finally {
      await browser.close();
    }
  });
});

test.describe('Workflows inspector plan approval', () => {
  /** The task's own stored value, read through the bridge the view uses. */
  const storedPlanApproval = (page: Page, key: string) => page.evaluate(async (wanted) => {
    const detail = await window.electronAPI.workflows.get('workflows-view-proj', 'wf-usage');
    return detail.tasks.find((task) => task.key === wanted)?.task?.plan_approval ?? null;
  }, key);

  // #1352: the plan step's Wait checkbox is the task's plan approval.
  test('a plan step\'s Wait is the plan approval: checked is Manual, clearing it stores Automatic, and checking it goes back', async () => {
    const { browser, page } = await launch('running');
    try {
      // No Plan approval section anywhere, with or without a task.
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await expect(byTestId(page, 'workflow-run-order')).toBeVisible();
      await expect(byTestId(page, 'workflow-task-plan-approval-section')).toHaveCount(0);

      // #419 waits in To Do, so Planning (lane-1, the mock's plan column) is still ahead of it.
      await page.locator('[data-testid="workflow-run-order-row"][data-task-key="t419"]').click();
      await expect(byTestId(page, 'workflow-task-plan-approval-section')).toHaveCount(0);
      // ROUTE heads the Run / Wait row, with no heading line of its own.
      await expect(byTestId(page, 'workflow-route-heading')).toHaveText(/route/i);
      await expect(byTestId(page, 'workflow-route-columns')).toContainText('Run');

      const planning = byTestId(page, 'workflow-route-wait-lane-1');
      await expect(planning).toHaveAttribute('data-plan-step', 'true');
      // The mock's Planning column is Manual.
      await expect(planning).toBeChecked();
      await expect(planning.locator('..')).toHaveAccessibleDescription('You approve the plan. Approving moves the card on.');

      await planning.click();
      await expect(planning).not.toBeChecked();
      await expect(planning.locator('..')).toHaveAccessibleDescription('Kangentic approves the plan, and the card moves on.');
      expect(await storedPlanApproval(page, 't419')).toBe('automatic');
      // Its Run stays on: a Wait never flips the row.
      await expect(page.locator('[data-testid="workflow-route-row"]', { hasText: 'Planning' })).not.toHaveAttribute('data-step-state', 'skipped');

      // The column's own value is stored as nothing.
      await planning.click();
      await expect(planning).toBeChecked();
      expect(await storedPlanApproval(page, 't419')).toBeNull();
    } finally {
      await browser.close();
    }
  });

  test('Run off clears and locks a plan step\'s Wait with nothing below moving; past it and in Done it locks', async () => {
    const { browser, page } = await launch('running');
    try {
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await page.locator('[data-testid="workflow-run-order-row"][data-task-key="t419"]').click();
      const planning = byTestId(page, 'workflow-route-wait-lane-1');
      await expect(planning).toBeChecked();
      const executingRow = page.locator('[data-testid="workflow-route-row"]', { hasText: 'Executing' });
      const before = await executingRow.boundingBox();

      await byTestId(page, 'workflow-route-switch-lane-1').click();
      await expect(page.locator('[data-testid="workflow-route-row"]', { hasText: 'Planning' })).toHaveAttribute('data-step-state', 'skipped');
      await expect(planning).not.toBeChecked();
      await expect(planning).toBeDisabled();
      await expect(planning.locator('..')).toHaveAccessibleDescription('Turn on Run for Planning to wait there.');
      const after = await executingRow.boundingBox();
      expect(before).not.toBeNull();
      expect(after).not.toBeNull();
      // A shift would be a whole row (34px); 2px absorbs sub-pixel rounding across platforms.
      expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(2);

      // #414 is in Executing, past Planning; #411 is in Done.
      for (const key of ['t414', 't411']) {
        await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
        await page.locator(`[data-testid="workflow-run-order-row"][data-task-key="${key}"]`).click();
        await expect(card(page, key)).toHaveAttribute('data-selected', 'true');
        await expect(planning, key).toBeDisabled();
        await expect(planning.locator('..'), key).toHaveAccessibleDescription('It has passed Planning, so it can no longer change.');
      }
    } finally {
      await browser.close();
    }
  });
});

/**
 * Main's SESSION_ACTIVITY push for the session `sessionTaskId` seeds on a task,
 * carrying the reason the engine reports: the state's own kind, started two
 * seconds ago, and the kind of a permission wait when the agent reported one.
 */
async function fireTaskActivity(page: Page, taskId: string, state: 'idle' | 'permission', waitKind?: 'question' | 'approval'): Promise<void> {
  await page.evaluate(({ sessionId, ownerTaskId, projectId, activityState, reportedKind }) => {
    const fire = (window as unknown as {
      __mockFireActivity?: (session: string, activity: string, reason: unknown, project: string, task: string) => void;
    }).__mockFireActivity;
    if (!fire) throw new Error('__mockFireActivity not installed - is sessions.onActivity subscribed?');
    fire(sessionId, activityState, { kind: activityState, since: Date.now() - 2000, ...(reportedKind ? { waitKind: reportedKind } : {}) }, projectId, ownerTaskId);
  }, { sessionId: `sess-${taskId}`, ownerTaskId: taskId, projectId: PROJECT_ID, activityState: state, reportedKind: waitKind });
}

/**
 * The three waits an agent can be in on the user, with the mark each draws
 * (`agentActivityMark`) and the name the inspector's title chip gives it
 * (`formatActivityReasonText`). A wait with no reported kind takes the bubble,
 * the general "waiting on your answer", which is why the shield is the case that
 * fails when the reason stops reaching the mark: an unknown kind and a question
 * draw the same shape.
 */
const WAIT_MARKS: Array<{ label: string; waitKind?: 'question' | 'approval'; mark: string; name: RegExp }> = [
  { label: 'a question', waitKind: 'question', mark: 'agent-question', name: /^Asking you a question for \d+s$/ },
  { label: 'an approval', waitKind: 'approval', mark: 'agent-approval', name: /^Waiting for your approval for \d+s$/ },
  { label: 'a wait of unknown kind', mark: 'agent-question', name: /^Waiting on you for \d+s$/ },
];

test.describe('Workflows inspector wait marks', () => {
  test('the title chip draws the selected task\'s wait and names it, and a finished turn stays the envelope named Idle', async () => {
    const { browser, page } = await launch('running', { sessionTaskId: 't414' });
    try {
      await card(page, 't414').click();
      const title = byTestId(page, 'workflow-inspector-title');
      await expect(title).toContainText('Refuse to spawn past the hard cap');
      const chip = title.locator('span[role="img"]');
      const mark = chip.locator('svg[data-mark]');
      // A session nothing has pushed activity for rests as a finished turn, so every wait below is the push's.
      await expect(mark).toHaveAttribute('data-mark', 'agent-idle');
      await expect(chip).toHaveAccessibleName('Idle');

      for (const wait of WAIT_MARKS) {
        await fireTaskActivity(page, 't414', 'permission', wait.waitKind);
        await expect(mark, wait.label).toHaveAttribute('data-mark', wait.mark);
        await expect(chip, wait.label).toHaveAccessibleName(wait.name);
      }

      // The control: a finished turn is the envelope, and its name is the plain label.
      await fireTaskActivity(page, 't414', 'idle');
      await expect(mark).toHaveAttribute('data-mark', 'agent-idle');
      await expect(chip).toHaveAccessibleName('Idle');
    } finally {
      await browser.close();
    }
  });

  test('the run-order row draws the task\'s wait mark under Waiting for you, and a finished turn stays the envelope', async () => {
    const { browser, page } = await launch('running', { sessionTaskId: 't414' });
    try {
      // Cleared of a selection, the inspector lists the run order.
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await expect(page.locator('[data-testid="workflow-run-order-row"]')).toHaveCount(9);
      const row = page.locator('[data-testid="workflow-run-order-row"][data-task-key="t414"]');
      const mark = row.locator('svg[data-mark]');

      // The row's title truncates, so hovering it opens a tip with the whole title. The tip is read
      // off the tip element: one that repeats the title's own text is not exposed as a description.
      const taskTitle = RUNNING_TASKS.find(([ticketNumber]) => ticketNumber === 414)?.[1] ?? '';
      expect(taskTitle, 'ticket 414 is missing from the fixture').not.toBe('');
      await row.getByText(taskTitle, { exact: true }).hover();
      await expect(page.locator('[data-tooltip]')).toHaveText(taskTitle);
      // Off the title, and wait for its tip to go, so the wait marks below start with none open.
      await page.mouse.move(0, 0);
      await expect(page.locator('[data-tooltip]')).toHaveCount(0);

      // A session nothing has pushed activity for rests as a finished turn, so every wait below is the push's.
      await expect(mark).toHaveAttribute('data-mark', 'agent-idle');

      for (const wait of WAIT_MARKS) {
        await fireTaskActivity(page, 't414', 'permission', wait.waitKind);
        await expect(mark, wait.label).toHaveAttribute('data-mark', wait.mark);
        await expect(row.locator('span[role="img"]'), wait.label).toHaveAccessibleName('Waiting for you');
      }

      await fireTaskActivity(page, 't414', 'idle');
      await expect(mark).toHaveAttribute('data-mark', 'agent-idle');
      await expect(row.locator('span[role="img"]')).toHaveAccessibleName('Waiting for you');
    } finally {
      await browser.close();
    }
  });
});

test.describe('Workflows inspector', () => {
  test('opens on the first task in the run order; cleared, it shows the run order, and a row selects its card', async () => {
    const { browser, page } = await launch('running');
    try {
      // The first stop's first row is #411, so the inspector opens on it (Final 4).
      await expect(card(page, 't411')).toHaveAttribute('data-selected', 'true');
      await expect(byTestId(page, 'workflow-inspector-title')).toContainText('Budgets table and repository');
      await expect(byTestId(page, 'workflow-inspector-prompt')).toHaveCount(0);

      // A click on empty canvas clears it, and nothing selects it again.
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await expect(page.locator('[data-testid="workflow-canvas-card"][data-selected="true"]')).toHaveCount(0);
      await expect(byTestId(page, 'workflow-inspector-prompt')).toHaveCount(0);
      // Five tasks with nothing left to wait for start together; then each later step.
      await expect(page.locator('[data-testid="workflow-run-order-row"]')).toHaveCount(9);
      await page.locator('[data-testid="workflow-run-order-row"][data-task-key="t417"]').click();
      await expect(card(page, 't417')).toHaveAttribute('data-selected', 'true');
      await expect(byTestId(page, 'workflow-inspector-title')).toContainText('Suspend a task past its cap');
    } finally {
      await browser.close();
    }
  });

  test('a started task locks what it has reached and says why', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't414').click();
      // #414 is in Executing: Planning and Executing are reached, the rest can change.
      await expect(byTestId(page, 'workflow-route-switch-lane-1')).toBeDisabled();
      await expect(byTestId(page, 'workflow-route-switch-lane-1')).toHaveAccessibleDescription('#414 has reached Executing. Only the columns after it can change.');
      await expect(byTestId(page, 'workflow-route-switch-lane-3')).toBeEnabled();
      await expect(byTestId(page, 'workflow-add-blocker')).toBeDisabled();
      await expect(byTestId(page, 'workflow-add-blocker')).toHaveAccessibleDescription('#414 has started. Only a task in To Do can wait for another.');
      // Its blocker #412 is done: removing the link changes nothing.
      const blockedBy = page.locator('[data-testid="workflow-link-row"][data-task-key="t412"] [data-testid="workflow-unlink"]');
      await expect(blockedBy).toBeDisabled();
      await expect(blockedBy).toHaveAccessibleDescription('#412 is done. Removing the link changes nothing.');
      // #417 still waits in To Do: removing that link changes something.
      await expect(page.locator('[data-testid="workflow-link-row"][data-task-key="t417"] [data-testid="workflow-unlink"]')).toBeEnabled();

      // A step still ahead switches off.
      await byTestId(page, 'workflow-route-switch-lane-3').click();
      await expect(page.locator('[data-testid="workflow-route-row"]').nth(2)).toHaveAttribute('data-step-state', 'skipped');
    } finally {
      await browser.close();
    }
  });

  // #1333: each step's Wait checkbox, beside its Run switch.
  test('a step\'s Wait checkbox waits apart from Run, locks where Run or the board decides, and says why', async () => {
    // Merge (lane-5) only sends a task back, so a person moves a card out of it.
    const { browser, page } = await launch('running', { sendBackOnlyLane: 'lane-5' });
    try {
      await card(page, 't414').click();
      await expect(byTestId(page, 'workflow-route-columns')).toContainText('Run');
      await expect(byTestId(page, 'workflow-route-columns')).toContainText('Wait');
      // To Do and Done carry no checkbox: one per route step.
      const stepCount = await page.locator('[data-testid="workflow-route-row"]').count();
      await expect(page.locator('input[data-testid^="workflow-route-wait-"]')).toHaveCount(stepCount);

      // #414 is in Executing: a reached step's Wait is locked for the route's reason.
      const executing = byTestId(page, 'workflow-route-wait-lane-2');
      await expect(executing).toBeDisabled();
      await expect(executing.locator('..')).toHaveAccessibleDescription('#414 has reached Executing. Only the columns after it can change.');
      // Planning runs in plan mode, so its Wait is the plan approval it has passed (#1352).
      const planning = byTestId(page, 'workflow-route-wait-lane-1');
      await expect(planning).toBeDisabled();
      await expect(planning.locator('..')).toHaveAccessibleDescription('It has passed Planning, so it can no longer change.');

      // The Board Wait: on, locked, and the reason is the board's.
      const merge = byTestId(page, 'workflow-route-wait-lane-5');
      await expect(merge).toBeChecked();
      await expect(merge).toBeDisabled();
      await expect(merge.locator('..')).toHaveAccessibleDescription('Only a person moves a card out of Merge.');

      // A step ahead waits on a click, and its Run stays on.
      const review = byTestId(page, 'workflow-route-wait-lane-3');
      await expect(review).not.toBeChecked();
      await review.click();
      await expect(review).toBeChecked();
      await expect(page.locator('[data-testid="workflow-route-row"]').nth(2)).not.toHaveAttribute('data-step-state', 'skipped');

      // Run off clears its Wait and locks the checkbox, saying how to get it back.
      const testing = byTestId(page, 'workflow-route-wait-lane-4');
      await testing.click();
      await expect(testing).toBeChecked();
      await byTestId(page, 'workflow-route-switch-lane-4').click();
      await expect(testing).not.toBeChecked();
      await expect(testing).toBeDisabled();
      await expect(testing.locator('..')).toHaveAccessibleDescription('Turn on Run for Testing to wait there.');
      // The other Wait stands.
      await expect(review).toBeChecked();
    } finally {
      await browser.close();
    }
  });

  test('a link row names its task at weight 500 and its number in monospace, over a footer with no rule', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't414').click();
      // #412 is done (the check-mark row); #417 waits in To Do (the two-line row).
      for (const [key, title, number] of [['t412', 'Budget settings tab', '#412'], ['t417', 'Suspend a task past its cap', '#417']]) {
        const row = page.locator(`[data-testid="workflow-link-row"][data-task-key="${key}"]`);
        const titleElement = row.locator('[data-testid="workflow-link-title"]');
        const numberElement = row.locator('[data-testid="workflow-link-number"]');
        await expect(titleElement).toHaveText(title);
        await expect(numberElement).toHaveText(number);
        expect(await titleElement.evaluate((element) => getComputedStyle(element).fontWeight)).toBe('500');
        expect(await numberElement.evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(/mono/i);
      }
      expect(await byTestId(page, 'workflow-inspector-footer').evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe('0px');
    } finally {
      await browser.close();
    }
  });

  test('a card\'s right-click menu is the board\'s, with Open on board and the locked rows disabled', async () => {
    const { browser, page } = await launch('running');
    try {
      // A card in To Do: only the engine starts it, so a person's hand stays locked out.
      await card(page, 't419').click({ button: 'right' });
      const menu = byTestId(page, 'workflow-card-menu');
      await expect(menu).toBeVisible();
      await expect(menu.locator('[data-testid="workflow-card-menu-open-on-board"]')).toBeVisible();
      // The canvas draws every link, so the menu does not offer to show them.
      await expect(menu.locator('[data-testid="context-show-workflow-links"]')).toHaveCount(0);
      await expect(menu.locator('[data-testid="context-move-to"]').filter({ hasText: 'Code Review' }))
        .toHaveAccessibleDescription('Pause the workflow to move tasks.');
      await expect(menu.locator('[data-testid="context-archive-task"]')).toHaveAttribute('aria-disabled', 'true');

      // Open on board: the page closes, and the board shows the task's window,
      // on its edit form since the task is in To Do.
      await menu.locator('[data-testid="workflow-card-menu-open-on-board"]').click();
      await expect(byTestId(page, 'workflows-page')).toHaveCount(0);
      await expect(page.locator('[data-swimlane-name="To Do"]').first()).toBeVisible();
      await expect(page.locator('[data-testid="task-detail-dialog"] input[placeholder="Task title"]')).toHaveValue('Phone alert at 80 percent');
    } finally {
      await browser.close();
    }
  });

  test('a stopped card\'s menu on the canvas is unlocked: Move to rows enabled, Backlog and Archive say to remove it first', async () => {
    // #414 works in Executing with no agent running, so it has stopped and is the person's.
    const { browser, page } = await launch('running');
    try {
      await card(page, 't414').click({ button: 'right' });
      const menu = byTestId(page, 'workflow-card-menu');
      await expect(menu).toBeVisible();
      const rows = menu.locator('[data-testid="context-move-to"]');
      await expect(rows.filter({ hasText: 'Code Review' })).not.toHaveAttribute('aria-disabled', 'true');
      await expect(rows.filter({ hasText: 'Testing' })).not.toHaveAttribute('aria-disabled', 'true');
      // To Do stays refused while it runs, with the sentence that says to pause it.
      await expect(rows.filter({ hasText: 'To Do' })).toHaveAccessibleDescription('Pause the workflow to move tasks.');
      await expect(menu.locator('[data-testid="context-send-to-backlog"]')).toHaveAccessibleDescription('Remove #414 from Usage budgets first.');
      await expect(menu.locator('[data-testid="context-archive-task"]')).toHaveAccessibleDescription('Remove #414 from Usage budgets first.');
    } finally {
      await browser.close();
    }
  });

  test('Delete from a card whose session will not stop warns, keeps the task, and raises no unhandled rejection', async () => {
    // #414 works in Executing with a running session, so Delete must stop that
    // session first. The confirm is skipped: this is about the kill that fails,
    // and both confirm paths reach the same delete.
    const { browser, page } = await launch('running', { sessionTaskId: 't414', skipDeleteConfirm: true });
    try {
      // A rejection that nothing catches is a promise event, not a window error:
      // count both where the page raises them.
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.evaluate(() => {
        const rejectionWindow = window as unknown as { __unhandledRejections: string[]; __killCalls: string[] };
        rejectionWindow.__unhandledRejections = [];
        rejectionWindow.__killCalls = [];
        window.addEventListener('unhandledrejection', (event) => { rejectionWindow.__unhandledRejections.push(String(event.reason)); });
        // Armed here, after boot, so nothing else can spend the refusal: the next
        // kill fails, the way a PTY that is already gone does.
        const kill = window.electronAPI.sessions.kill;
        let refused = false;
        window.electronAPI.sessions.kill = async (sessionId: string): Promise<void> => {
          rejectionWindow.__killCalls.push(sessionId);
          if (!refused) {
            refused = true;
            throw new Error('The session did not stop');
          }
          return kill(sessionId);
        };
      });

      await card(page, 't414').click({ button: 'right' });
      await expect(byTestId(page, 'workflow-card-menu')).toBeVisible();
      await byTestId(page, 'workflow-card-menu').locator('[data-testid="context-delete-task"]').click();

      const toast = page.locator('[data-testid="toast"]').filter({ hasText: "Couldn't delete task" });
      await expect(toast.getByTestId('toast-title')).toHaveText("Couldn't delete task");
      await expect(toast.getByTestId('toast-body')).toHaveText('"Refuse to spawn past the hard cap": The session did not stop.');
      // The refusal is the kill the delete asked for, and the delete went no further.
      expect(await page.evaluate(() => (window as unknown as { __killCalls: string[] }).__killCalls)).toEqual(['sess-t414']);
      expect(await page.evaluate(() => (window as unknown as { __mockTaskDeleteCallCount?: Record<string, number> }).__mockTaskDeleteCallCount?.t414 ?? 0)).toBe(0);
      expect(await page.evaluate(async () => (await window.electronAPI.tasks.list()).some((task) => task.id === 't414'))).toBe(true);
      await expect(card(page, 't414')).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { __unhandledRejections: string[] }).__unhandledRejections)).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('a planned card has no board menu', async () => {
    const { browser, page } = await launch('draft');
    try {
      await card(page, 'task-1').click({ button: 'right' });
      await expect(card(page, 'task-1')).toHaveAttribute('data-selected', 'true');
      await expect(byTestId(page, 'workflow-card-menu')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('a task in Done cannot be removed, and says why', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't411').click();
      await expect(byTestId(page, 'workflow-remove-task')).toBeDisabled();
      await expect(byTestId(page, 'workflow-remove-task')).toHaveAccessibleDescription('#411 is done and stays with its workflow.');
    } finally {
      await browser.close();
    }
  });

  test('the route list is the card\'s whole journey: To Do first and Done last, both locked on', async () => {
    // Sign-off T2: the list and the card's track draw the same stops.
    const { browser, page } = await launch('running');
    try {
      // #414 works in Executing: it has left To Do.
      await card(page, 't414').click();
      const todoRow = page.locator('[data-testid="workflow-route-todo"]');
      await expect(todoRow).toContainText('To Do');
      await expect(todoRow).toHaveAttribute('data-step-state', 'done');
      await expect(todoRow.getByRole('switch')).toBeDisabled();
      const doneRow = page.locator('[data-testid="workflow-route-done"]');
      await expect(doneRow).toHaveAttribute('data-step-state', 'ahead');
      await expect(doneRow.getByRole('switch')).toBeDisabled();
      // To Do sits above the route's own rows, Done below them.
      const rows = page.locator('[data-testid="workflow-route-todo"], [data-testid="workflow-route-row"], [data-testid="workflow-route-done"]');
      await expect(rows.first()).toHaveAttribute('data-testid', 'workflow-route-todo');
      await expect(rows.last()).toHaveAttribute('data-testid', 'workflow-route-done');

      // #415 waits in To Do: there it is the current stop.
      await card(page, 't415').click();
      await expect(page.locator('[data-testid="workflow-route-todo"]')).toHaveAttribute('data-step-state', 'current');
    } finally {
      await browser.close();
    }
  });

  test('a Done card wears the Done column\'s color, and every card the accent border when selected', async () => {
    const { browser, page } = await launch('running');
    try {
      const doneLaneColor = await page.evaluate(async () => (
        (await window.electronAPI.swimlanes.list()).find((lane) => lane.role === 'done')?.color ?? ''
      ));
      expect(doneLaneColor).not.toBe('');
      const doneColor = await computedColor(page, doneLaneColor);
      // The selected border every card shares (sign-off S3): the theme's accent, at the border's own 1px.
      const selectedBorder = await computedColor(page, 'var(--color-accent)');

      // #411 is done and opens selected (the run order's first row): the
      // accent border, 1px as every card's, and no halo or ring outside it.
      await expect(card(page, 't411')).toHaveAttribute('data-selected', 'true');
      await expect(card(page, 't411')).toHaveCSS('border-top-width', '1px');
      await expect(card(page, 't411')).toHaveCSS('border-top-color', selectedBorder);
      await expect(card(page, 't411')).toHaveCSS('box-shadow', 'none');
      // #412, done and not selected: 1px in the board's Done column color (Final 1).
      await expect(card(page, 't412')).toHaveCSS('border-top-width', '1px');
      await expect(card(page, 't412')).toHaveCSS('border-top-color', doneColor);
      // A card that is not done keeps its grey edge.
      await expect(card(page, 't415')).toHaveCSS('border-top-color', await computedColor(page, 'var(--color-edge)'));

      // Selecting a card that is not done moves the same border there, and #411 wears the Done color again.
      await card(page, 't414').click();
      await expect(card(page, 't414')).toHaveAttribute('data-selected', 'true');
      await expect(card(page, 't414')).toHaveCSS('border-top-color', selectedBorder);
      await expect(card(page, 't414')).toHaveCSS('border-top-width', '1px');
      await expect(card(page, 't414')).toHaveCSS('box-shadow', 'none');
      await expect(card(page, 't411')).toHaveCSS('border-top-width', '1px');
      await expect(card(page, 't411')).toHaveCSS('border-top-color', doneColor);
    } finally {
      await browser.close();
    }
  });

  test('Add blocker lists only what the task can wait for, and links it', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't419').click();
      await byTestId(page, 'workflow-add-blocker').click();
      const options = page.locator('[data-testid="workflow-add-blocker-option"]');
      // Not the done tasks, not itself, and not #418, which waits for #419 (a loop).
      await expect(options).toHaveCount(5);
      await expect(page.locator('[data-testid="workflow-add-blocker-option"][data-task-key="t418"]')).toHaveCount(0);
      await page.locator('[data-testid="workflow-add-blocker-option"][data-task-key="t414"]').click();
      await expect(page.locator('[data-testid="workflow-link-row"][data-task-key="t414"]')).toBeVisible();
      await expect(card(page, 't419')).toContainText('Blocked by #414...');
    } finally {
      await browser.close();
    }
  });

  // A link can outlive its blocker. One whose project will not open still holds
  // its task, and the card says so in its plain words; one whose task is gone
  // is dropped by the engine, so the card reads as if it never was.
  test('a blocker whose project cannot be read holds its task, in the card\'s plain words', async () => {
    const { browser, page } = await launch('running', { missingBlocker: 'unreadable' });
    try {
      await expect(card(page, 't419')).toContainText('Blocked by a task...');
      await card(page, 't419').click();
      // Nothing to open or remove: the inspector lists only what it can name.
      await expect(page.locator('[data-testid="workflow-link-row"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="workflow-link-row"][data-task-key="t418"]')).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('a blocker that is gone holds nothing: its task reads as queued', async () => {
    const { browser, page } = await launch('running', { missingBlocker: 'gone' });
    try {
      await expect(card(page, 't419')).toContainText('Queued...');
    } finally {
      await browser.close();
    }
  });

  // The board's own tasks outside the workflow can still be picked, so the
  // button stays live; the menu says so when neither list has a task.
  test('Add blocker says no task is left once neither list has one', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't419').click();
      const addBlocker = byTestId(page, 'workflow-add-blocker');
      const options = page.locator('[data-testid="workflow-add-blocker-option"]');
      for (let remaining = 5; remaining > 0; remaining -= 1) {
        await addBlocker.click();
        await expect(options).toHaveCount(remaining);
        await options.first().click();
        await expect(options).toHaveCount(0);
      }
      await expect(addBlocker).toBeEnabled();
      await addBlocker.click();
      await expect(byTestId(page, 'workflow-add-blocker-empty')).toHaveText('No task it can wait for.');
      await expect(options).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  // #1211: a workflow task can wait on work already in flight. Add blocker
  // lists the board's tasks outside the workflow under a divider, Find narrows
  // both lists, and picking one takes it into the workflow where it is.
  test('Add blocker takes in a task on the board that is already started', async () => {
    const { browser, page } = await launch('running', { outsideTasks: true });
    try {
      await card(page, 't419').click();
      await byTestId(page, 'workflow-add-blocker').click();
      const boardTasks = page.locator('[data-testid="workflow-add-blocker-board-task"]');
      const options = page.locator('[data-testid="workflow-add-blocker-option"]');
      await test.step('lists the board tasks not in Done, newest first, under a divider', async () => {
        await expect(boardTasks).toHaveCount(2);
        await expect(boardTasks.nth(0)).toHaveAttribute('data-task-id', 't1212');
        await expect(boardTasks.nth(1)).toHaveAttribute('data-task-id', 't1208');
        await expect(options).toHaveCount(5);
        await expect(byTestId(page, 'workflow-add-blocker-divider')).toBeVisible();
      });
      await test.step('Find narrows both lists by number', async () => {
        await byTestId(page, 'workflow-add-blocker-find').fill('#1208');
        await expect(boardTasks).toHaveCount(1);
        await expect(options).toHaveCount(0);
        await expect(byTestId(page, 'workflow-add-blocker-divider')).toHaveCount(0);
      });
      await test.step('picking it takes it in, and the task waits for it', async () => {
        await boardTasks.first().click();
        await expect(card(page, 't1208')).toBeVisible();
        await expect(page.locator('[data-testid="workflow-link-row"][data-task-key="t1208"]')).toBeVisible();
      });
    } finally {
      await browser.close();
    }
  });

  // The Find box of the same menu: it matches a title in any case or a number
  // with no '#', says so when nothing matches, starts empty on each open, and
  // each board row names its column.
  test('Add blocker Find matches by title or bare number, reports no match, and resets on reopen', async () => {
    const { browser, page } = await launch('running', { outsideTasks: true });
    try {
      await card(page, 't419').click();
      const addBlocker = byTestId(page, 'workflow-add-blocker');
      const find = byTestId(page, 'workflow-add-blocker-find');
      const boardTasks = page.locator('[data-testid="workflow-add-blocker-board-task"]');
      const options = page.locator('[data-testid="workflow-add-blocker-option"]');
      await addBlocker.click();
      await expect(boardTasks).toHaveCount(2);
      await expect(options).toHaveCount(5);

      await test.step('each board task row shows its column', async () => {
        await expect(page.locator('[data-testid="workflow-add-blocker-board-task"][data-task-id="t1208"]')).toContainText('Code Review');
        await expect(page.locator('[data-testid="workflow-add-blocker-board-task"][data-task-id="t1212"]')).toContainText('To Do');
      });

      await test.step('a title in another case leaves the matching board task', async () => {
        await find.fill('RELEASE NOTES');
        await expect(boardTasks).toHaveCount(1);
        await expect(boardTasks.first()).toHaveAttribute('data-task-id', 't1208');
        await expect(options).toHaveCount(0);
      });

      await test.step('a number without # shows that board task', async () => {
        await find.fill('1208');
        await expect(boardTasks).toHaveCount(1);
        await expect(boardTasks.first()).toHaveAttribute('data-task-id', 't1208');
      });

      await test.step('nothing matching says No task matches.', async () => {
        await find.fill('zzz no such task');
        await expect(boardTasks).toHaveCount(0);
        await expect(options).toHaveCount(0);
        await expect(byTestId(page, 'workflow-add-blocker-empty')).toHaveText('No task matches.');
      });

      await test.step('reopening clears Find and restores both lists', async () => {
        await addBlocker.click();
        await expect(byTestId(page, 'workflow-add-blocker-menu')).toHaveCount(0);
        await addBlocker.click();
        await expect(find).toHaveValue('');
        await expect(boardTasks).toHaveCount(2);
        await expect(options).toHaveCount(5);
        // Escape closes it too, and the next open is clean again.
        await find.fill('1212');
        await expect(boardTasks).toHaveCount(1);
        await page.keyboard.press('Escape');
        await expect(byTestId(page, 'workflow-add-blocker-menu')).toHaveCount(0);
        await addBlocker.click();
        await expect(find).toHaveValue('');
        await expect(boardTasks).toHaveCount(2);
        await expect(options).toHaveCount(5);
      });
    } finally {
      await browser.close();
    }
  });

  // The board's column header resolves a column's glyph as icon, then its To Do
  // or Done default, then a dot in its color, and the phone's strip does the
  // same. So a column with no icon is a dot here too, never a stand-in square.
  test('a column with no icon is a dot in its color on the card strip and the route rail; a column with one keeps it', async () => {
    const { browser, page } = await launch('running', { iconlessColumn: 'Executing' });
    try {
      const executingColor = await computedColor(page, '#3b82f6');

      // #414 works in Executing, which has no icon: its marker holds the dot.
      const executingStrip = card(page, 't414').locator('[data-testid="workflow-card-strip"]');
      const stripDot = executingStrip.locator('[data-testid="workflow-step-marker"] [data-testid="column-glyph-dot"]');
      await expect(stripDot).toHaveCount(1);
      // The dot is 8px, centered in the marker's 12px glyph box, as the phone draws it.
      await expect(stripDot).toHaveCSS('width', '12px');
      await expect(stripDot.locator('span')).toHaveCSS('width', '8px');
      await expect(stripDot.locator('span')).toHaveCSS('background-color', executingColor);

      // #413 works in Merge, which has an icon: its strip keeps it.
      const mergeStrip = card(page, 't413').locator('[data-testid="workflow-card-strip"]');
      await expect(mergeStrip.locator('[data-testid="column-glyph-dot"]')).toHaveCount(0);
      await expect(mergeStrip.locator('svg').first()).toBeVisible();

      // The inspector's route rail draws Executing the same way.
      await card(page, 't414').click();
      const executingRow = page.locator('[data-testid="workflow-route-row"]').filter({ hasText: 'Executing' });
      await expect(executingRow.locator('[data-testid="column-glyph-dot"]')).toHaveCount(1);
      const mergeRow = page.locator('[data-testid="workflow-route-row"]').filter({ hasText: 'Merge' });
      await expect(mergeRow.locator('[data-testid="column-glyph-dot"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  // The track is the task's whole journey (sign-off R2 and T2): To Do, the
  // route, Done, the same length for a task's whole life. Where it is, is its
  // column's own marker, so the strip names no column; the stops it passed are
  // grey and the ones ahead carry their columns' colors.
  test('a canvas card draws its whole journey, To Do to Done, with its column as the marker', async () => {
    const { browser, page } = await launch('running');
    try {
      const laneColor = (role: 'todo' | 'done') => page.evaluate(async (wanted) => (
        (await window.electronAPI.swimlanes.list()).find((lane) => lane.role === wanted)?.color ?? ''
      ), role);
      const faint = await computedColor(page, 'var(--color-fg-faint)');

      // #414 works in Executing: no column name on the strip, the name on the marker.
      const strip = card(page, 't414').locator('[data-testid="workflow-card-strip"]');
      await expect(strip).not.toContainText('Executing');
      const marker = strip.locator('[data-testid="workflow-step-marker"]');
      await expect(marker).toHaveAttribute('data-step-state', 'current');
      await expect(marker).toHaveAttribute('aria-label', 'Executing: now');
      await expect(marker).toHaveCSS('background-color', await computedColor(page, 'color-mix(in srgb, #3b82f6 18%, transparent)'));
      await expect(marker.locator('svg')).toHaveCSS('color', await computedColor(page, '#3b82f6'));
      // To Do and Planning are behind it, the faint grey; what is ahead keeps its color.
      const passed = strip.locator('[data-step-state="done"]');
      await expect(passed).toHaveCount(2);
      await expect(passed.first()).toHaveAttribute('data-step-end', 'todo');
      for (const stop of await passed.all()) {
        await expect(stop).toHaveCSS('background-color', faint);
        await expect(stop).toHaveCSS('opacity', '0.55');
      }
      const ahead = strip.locator('[data-step-state="ahead"]');
      await expect(ahead.last()).toHaveAttribute('data-step-end', 'done');
      await expect(ahead.last()).toHaveCSS('background-color', await computedColor(page, `color-mix(in srgb, ${await laneColor('done')} 45%, transparent)`));

      // #415 waits in To Do: To Do's marker, in its column's color, then its route and Done ahead.
      const toDoTrack = card(page, 't415').locator('[data-testid="workflow-step-track"]');
      const toDoMarker = toDoTrack.locator('[data-testid="workflow-step-marker"]');
      await expect(toDoMarker).toHaveAttribute('data-step-end', 'todo');
      await expect(toDoMarker).toHaveAttribute('aria-label', 'To Do: now');
      await expect(toDoMarker.locator('svg')).toHaveCSS('color', await computedColor(page, await laneColor('todo')));
      await expect(toDoTrack.locator('[data-step-state="done"]')).toHaveCount(0);
      await expect(toDoTrack.locator('[data-step-state]').last()).toHaveAttribute('data-step-end', 'done');
      await expect(card(page, 't415').locator('[data-testid="workflow-card-strip"]')).not.toContainText('To Do');

      // #411 is done: everything behind it, and Done's marker in Done's color.
      const doneTrack = card(page, 't411').locator('[data-testid="workflow-step-track"]');
      const doneMarker = doneTrack.locator('[data-testid="workflow-step-marker"]');
      await expect(doneMarker).toHaveAttribute('data-step-end', 'done');
      await expect(doneMarker).toHaveAttribute('aria-label', 'Done: now');
      await expect(doneMarker.locator('svg')).toHaveCSS('color', await computedColor(page, await laneColor('done')));
      await expect(doneTrack.locator('[data-step-state="ahead"]')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('Remove confirms with the outcome, and the card leaves the canvas', async () => {
    const { browser, page } = await launch('running');
    try {
      await card(page, 't417').click();
      await byTestId(page, 'workflow-remove-task').click();
      const confirm = byTestId(page, 'workflow-remove-confirm');
      await expect(confirm).toContainText('Remove #417 from Usage budgets?');
      await expect(confirm).toContainText('It stays where it is, as an ordinary task.');
      await confirm.getByRole('button', { name: 'Remove' }).click();
      await expect(card(page, 't417')).toHaveCount(0);
      // The selection moves to the run order's first task, not to a prompt (Final 4).
      await expect(card(page, 't411')).toHaveAttribute('data-selected', 'true');
      await expect(byTestId(page, 'workflow-inspector-title')).toContainText('Budgets table and repository');
      await expect(byTestId(page, 'workflow-inspector-prompt')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});

test.describe('Workflows across boards', () => {
  test('a Done card on another board wears that board\'s Done color, and the open board\'s keep its own', async () => {
    const { browser, page } = await launch('across-boards');
    try {
      const homeDoneColor = await page.evaluate(async () => (
        (await window.electronAPI.swimlanes.list()).find((lane) => lane.role === 'done')?.color ?? ''
      ));
      expect(homeDoneColor).not.toBe(OTHER_DONE_COLOR);
      const otherDone = await computedColor(page, OTHER_DONE_COLOR);
      const homeDone = await computedColor(page, homeDoneColor);
      // #411 opens selected; #412 (this board) and #420 (the other) are Done and not.
      await expect(card(page, 't411')).toHaveAttribute('data-selected', 'true');
      await expect(card(page, 't420')).toHaveCSS('border-top-width', '1px');
      await expect(card(page, 't420')).toHaveCSS('border-top-color', otherDone);
      await expect(card(page, 't412')).toHaveCSS('border-top-color', homeDone);

      // The inspector's route ends in that board's Done too.
      const doneMark = byTestId(page, 'workflow-route-done').locator('.lucide-circle-check-big');
      await card(page, 't420').click();
      await expect(doneMark).toHaveCSS('color', otherDone);
      await card(page, 't412').click();
      await expect(doneMark).toHaveCSS('color', homeDone);
    } finally {
      await browser.close();
    }
  });
});

test.describe('Workflows canvas tools and search', () => {
  // Trimmed (test-suite audit): "Add task opens New Task with the board form's
  // rows, and the card lands selected" moved into
  // workflow-planned-task-form.spec.ts 'Add task shows the same rows...'.

  test('a planned task opens in the task form, and Save writes into the workflow', async () => {
    const { browser, page } = await launch('draft');
    try {
      await card(page, 'task-2').dblclick();
      const dialog = byTestId(page, 'new-task-dialog');
      await expect(dialog).toContainText('Edit Task');
      const title = dialog.getByPlaceholder('Task title');
      await expect(title).toHaveValue('Token picker');
      await title.fill('Token picker with search');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card(page, 'task-2')).toContainText('Token picker with search');
    } finally {
      await browser.close();
    }
  });

  test('drawing a link says what a release does over each card, and links on release', async () => {
    // Its own browser plus two drags, slow under a full gate's load.
    test.setTimeout(30_000);
    const { browser, page } = await launch('draft');
    try {
      // Each target box is read once the link is under way, right before the move to it.
      await pressPortToStartLink(page, outgoingPort(page, 'task-1'));
      const target = await card(page, 'task-3').boundingBox();
      if (!target) throw new Error('canvas not laid out');
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
      const hint = byTestId(page, 'workflow-link-hint');
      await expect(hint).toHaveText('Release to make "Token docs" wait for "Token table"', { timeout: 15_000 });
      await page.mouse.up();
      // The task that now waits is selected, with both of its blockers.
      await expect(card(page, 'task-3')).toHaveAttribute('data-selected', 'true');
      await expect(page.locator('[data-testid="workflow-link-row"]')).toHaveCount(2);

      // From the last task back onto the first closes a loop: refused, and said so.
      await pressPortToStartLink(page, outgoingPort(page, 'task-3'));
      const loopTarget = await card(page, 'task-1').boundingBox();
      if (!loopTarget) throw new Error('canvas not laid out');
      await page.mouse.move(loopTarget.x + loopTarget.width / 2, loopTarget.y + loopTarget.height / 2, { steps: 12 });
      await expect(byTestId(page, 'workflow-link-hint')).toHaveText('That link closes a loop. A workflow\'s links cannot go in a circle.', { timeout: 15_000 });
      await page.mouse.up();
      await expect(byTestId(page, 'workflow-link-hint')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('a task that waits for nothing sits in the column just before the task that waits on it', async () => {
    const { browser, page } = await launch('running');
    try {
      // The column a node sits in, from the translate React Flow writes on it: state, not a measured box.
      const columnOf = (key: string) => page.locator(`.react-flow__node[data-id="${key}"]`).evaluate((element) => (
        /translate\(\s*(-?[\d.]+)px/.exec((element as HTMLElement).style.transform)?.[1] ?? ''
      ));
      await expect(card(page, 't419')).toBeVisible();
      // #419 waits for nothing and only #418 waits on it: it sits beside #418's
      // other blockers (#415, #416, #417), not with the first tasks (Final 2).
      const column419 = await columnOf('t419');
      expect(column419).not.toBe('');
      expect(column419).toBe(await columnOf('t415'));
      expect(await columnOf('t411')).toBe(await columnOf('t412'));
      expect(column419).not.toBe(await columnOf('t411'));
    } finally {
      await browser.close();
    }
  });

  test('Auto layout stays disabled until a card is moved by hand', async () => {
    const { browser, page } = await launch('draft');
    try {
      await expect(byTestId(page, 'workflow-auto-layout')).toBeDisabled();
      await expect(byTestId(page, 'workflow-auto-layout')).toHaveAccessibleDescription('No card has been moved');
      await dragCardByHand(page, 'task-3');
      await expect(byTestId(page, 'workflow-auto-layout')).toBeEnabled();
      await byTestId(page, 'workflow-auto-layout').click();
      await expect(byTestId(page, 'workflow-auto-layout')).toBeDisabled();
    } finally {
      await browser.close();
    }
  });

  /** Moves #3 by hand, then records whether the canvas raised `data-arranging` from then on. */
  async function moveByHandAndWatchTheSlide(page: Page): Promise<string> {
    const flowNode = page.locator('.react-flow__node[data-id="task-3"]');
    const home = await flowNode.evaluate((element) => (element as HTMLElement).style.transform);
    await dragCardByHand(page, 'task-3');
    await expect(byTestId(page, 'workflow-auto-layout')).toBeEnabled();
    await byTestId(page, 'workflow-canvas').evaluate((element) => {
      const arrangingWindow = window as unknown as { __arranging: boolean };
      arrangingWindow.__arranging = false;
      new MutationObserver(() => { if (element.hasAttribute('data-arranging')) arrangingWindow.__arranging = true; })
        .observe(element, { attributes: true, attributeFilter: ['data-arranging'] });
    });
    return home;
  }

  test('Auto layout slides a moved card home, then the slide ends', async () => {
    const { browser, page } = await launch('draft');
    try {
      const home = await moveByHandAndWatchTheSlide(page);
      await byTestId(page, 'workflow-auto-layout').click();
      const flowNode = page.locator('.react-flow__node[data-id="task-3"]');
      await expect.poll(() => flowNode.evaluate((element) => (element as HTMLElement).style.transform)).toBe(home);
      // The card slid: the canvas held the slide while it moved, and let go after.
      expect(await page.evaluate(() => (window as unknown as { __arranging: boolean }).__arranging)).toBe(true);
      await expect(byTestId(page, 'workflow-canvas')).not.toHaveAttribute('data-arranging');
    } finally {
      await browser.close();
    }
  });

  test('with reduced motion, Auto layout puts the card home without a slide', async () => {
    const { browser, page } = await launch('draft');
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const home = await moveByHandAndWatchTheSlide(page);
      await byTestId(page, 'workflow-auto-layout').click();
      const flowNode = page.locator('.react-flow__node[data-id="task-3"]');
      await expect.poll(() => flowNode.evaluate((element) => (element as HTMLElement).style.transform)).toBe(home);
      expect(await page.evaluate(() => (window as unknown as { __arranging: boolean }).__arranging)).toBe(false);
    } finally {
      await browser.close();
    }
  });

  // One boot for the two read-only button checks of a draft workflow at 2000px. Each step keeps the
  // title of the test it came from.
  test('the draft workflow\'s buttons: the view tools are one width, and only Start is filled', async () => {
    test.slow();
    // Wide enough that the canvas keeps the tools' words (480px of canvas and up).
    const { browser, page } = await launch('draft', { width: 2000 });
    try {
      await test.step('Fit view, Auto layout and Add task are one width', async () => {
        await expect(byTestId(page, 'workflow-auto-layout')).toContainText('Auto layout');
        const tools = await page.evaluate(() => ['workflow-fit-view', 'workflow-auto-layout', 'workflow-add-task'].map((testId) => {
          const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
          return { testId, width: element?.getBoundingClientRect().width ?? 0, overflows: element ? element.scrollWidth > element.clientWidth : true };
        }));
        // The shared floor is wider than every label, so no platform's font makes one tool wider than the rest.
        expect(tools.filter((tool) => tool.overflows)).toEqual([]);
        const widths = tools.map((tool) => tool.width);
        expect(Math.min(...widths)).toBeGreaterThan(0);
        expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
      });

      await test.step('Start is the one filled button; Add task and Open task wear the accent tint, and Find a task stays plain', async () => {
        // Each region's main action is tinted (the canvas's, the inspector's); the
        // header's is Start, the view's one fill. Find a task, tinted, would be the
        // only blue in a running workflow's header.
        await expect(byTestId(page, 'workflow-open-task')).toBeVisible();
        const accentFg = await computedColor(page, 'var(--color-accent-fg)');
        const accentEmphasis = await computedColor(page, 'var(--color-accent-emphasis)');
        const look = (testId: string) => byTestId(page, testId).evaluate((element) => {
          const style = getComputedStyle(element);
          return { color: style.color, background: style.backgroundColor };
        });
        const raised = await computedColor(page, 'var(--color-surface-raised)', 'backgroundColor');
        expect((await look('workflow-start')).background).toBe(accentEmphasis);
        for (const testId of ['workflow-add-task', 'workflow-open-task']) {
          const tinted = await look(testId);
          expect(tinted.color, testId).toBe(accentFg);
          // A tint, really drawn: not the fill, not the plain raised surface, and
          // not transparent (an arbitrary class that failed to generate).
          expect(tinted.background, testId).not.toBe(accentEmphasis);
          expect(tinted.background, testId).not.toBe(raised);
          expect(tinted.background, testId).not.toBe('rgba(0, 0, 0, 0)');
        }
        expect((await look('workflow-find')).color).not.toBe(accentFg);
      });
    } finally {
      await browser.close();
    }
  });

  // Add task sits in the bottom right corner, across from the view tools at the
  // bottom left, so they meet only on a narrow canvas: the words go below 480px.
  test('at every width the view tools stay clear of Add task, giving up their words below 480px of canvas', async () => {
    const { browser, page } = await launch('draft', { width: 2000 });
    try {
      for (const width of [2000, 1700, 1500, 1340, 1200, 1000, 900]) {
        await page.setViewportSize({ width, height: 950 });
        const read = () => page.evaluate(() => {
          const box = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.getBoundingClientRect();
          const label = document.querySelector<HTMLElement>('[data-testid="workflow-auto-layout"] span');
          return {
            canvas: box('workflow-canvas').width,
            canvasRight: box('workflow-canvas').right,
            autoLayoutRight: box('workflow-auto-layout').right,
            addTaskLeft: box('workflow-add-task').left,
            addTaskRight: box('workflow-add-task').right,
            labelShown: label !== null && getComputedStyle(label).display !== 'none',
          };
        });
        // Settled: the words show exactly when the canvas has the room.
        await expect.poll(async () => { const state = await read(); return state.labelShown === state.canvas >= 480; }).toBe(true);
        const state = await read();
        const at = `at a ${width}px window (canvas ${Math.round(state.canvas)}px)`;
        expect(state.autoLayoutRight, at).toBeLessThan(state.addTaskLeft);
        // In the corner: the panel's margin from the canvas's right edge.
        expect(state.canvasRight - state.addTaskRight, at).toBeLessThan(24);
      }
      // Without its words a tool keeps its name.
      await expect(byTestId(page, 'workflow-fit-view')).toHaveAttribute('aria-label', 'Fit view');
      await expect(byTestId(page, 'workflow-auto-layout')).toHaveAttribute('aria-label', 'Auto layout');
      await expect(byTestId(page, 'workflow-add-task')).toContainText('Add task');
    } finally {
      await browser.close();
    }
  });

  test('Find a task hides the cards that do not match, and the run order lists the rest', async () => {
    const { browser, page } = await launch('running');
    try {
      await expect(page.locator('[data-testid="workflow-canvas-card"]:visible')).toHaveCount(9);
      // The run order shows with nothing selected, and the workflow opens on its first task.
      await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
      await expect(page.locator('[data-testid="workflow-canvas-card"][data-selected="true"]')).toHaveCount(0);
      await byTestId(page, 'workflow-find').fill('budget');
      // Titles with "budget": #411, #412, #415, #416 and #418.
      await expect(page.locator('[data-testid="workflow-run-order-row"]')).toHaveCount(5);
      await expect(page.locator('[data-testid="workflow-canvas-card"]:visible')).toHaveCount(5);
      await byTestId(page, 'workflow-find').fill('#411');
      // A number matches that task alone (Find reads a number whole, not as a prefix).
      await expect(page.locator('[data-testid="workflow-run-order-row"]')).toHaveCount(1);
    } finally {
      await browser.close();
    }
  });
});
