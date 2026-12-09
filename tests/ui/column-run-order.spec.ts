/**
 * A column that runs one agent at a time draws its cards in the order they will
 * run: the running card, the line, then the paused cards and those with no
 * agent. What a browser proves here is the drawn order, the drags that change
 * it, the drop gap, and the slide. The order's own rules are unit tests
 * (column-run-order.test.ts, column-run-groups.test.ts).
 *
 * The board has no main process behind it, so a spec pushes the session change
 * main would push (`pushSession`).
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { launchPage } from './helpers';

const PROJECT_ID = 'proj-run-order';
const OTHER_PROJECT_ID = 'proj-run-order-other';

/** Merge's cards, the limited column, named by what their agents are doing. */
const RUNNING = 'task-running';
const NEXT = 'task-next';
const SECOND = 'task-second';
const PAUSED = 'task-paused';
const IDLE = 'task-no-agent';

/** Planning's cards: it has no limit, so it keeps today's order. */
const PLAIN = 'task-plain';
const MOVERS = ['task-mover-0', 'task-mover-1', 'task-mover-2'];

// The running card is stored third, so a column drawn by position alone fails every case below.
const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    ['${PROJECT_ID}', '${OTHER_PROJECT_ID}'].forEach(function (id, index) {
      state.projects.push({ id: id, name: index === 0 ? 'Sample app' : 'Docs site', path: '/mock/' + id, github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts });
    });
    // Short cards and no terminal panel, so the whole column is on screen.
    state.config.cardDensity = 'compact';
    state.config.terminalPanelVisible = false;
    var laneIds = {};
    state.DEFAULT_SWIMLANES
      .filter(function (lane) { return ['To Do', 'Planning', 'Merge', 'Done'].indexOf(lane.name) >= 0; })
      .forEach(function (lane, index) {
        laneIds[lane.name] = 'lane-' + index;
        state.swimlanes.push(Object.assign({}, lane, { id: 'lane-' + index, position: index, created_at: ts, max_agents: lane.name === 'Merge' ? 1 : null }));
      });
    function add(id, title, lane, position, status) {
      var sessionId = status ? 'sess-' + id : null;
      if (status) {
        state.sessions.push({ id: sessionId, taskId: id, projectId: '${PROJECT_ID}', pid: null, status: status, suspendedBy: status === 'suspended' ? 'user' : null, shell: 'bash', cwd: '/mock/sample-app', startedAt: ts, exitCode: null });
      }
      state.tasks.push({ id: id, display_id: state.tasks.length + 1, title: title, description: '', swimlane_id: laneIds[lane], position: position, agent: 'claude', session_id: sessionId, worktree_path: null, branch_name: null, pr_number: null, pr_url: null, base_branch: 'main', archived_at: null, created_at: ts, updated_at: ts });
    }
    add('${NEXT}', 'Add CSV export', 'Merge', 0, 'queued');
    add('${SECOND}', 'Fix login redirect', 'Merge', 1, 'queued');
    add('${RUNNING}', 'Migrate settings', 'Merge', 2, 'running');
    add('${PAUSED}', 'Update the onboarding', 'Merge', 3, 'suspended');
    add('${IDLE}', 'Write release notes', 'Merge', 4, null);
    add('${PLAIN}', 'Tidy imports', 'Planning', 0, null);
    add('${MOVERS[0]}', 'Rename the palette', 'Planning', 1, 'running');
    add('${MOVERS[1]}', 'Cache the avatars', 'Planning', 2, 'running');
    add('${MOVERS[2]}', 'Trim the bundle', 'Planning', 3, 'running');
    window.__runOrderSessions = state.sessions;
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

/** Counts the slides of the board's own cards, by task id. dnd-kit animates its overlay, which is not one of them. */
const recordSlides = `
  window.__slides = [];
  var originalAnimate = Element.prototype.animate;
  Element.prototype.animate = function (keyframes, options) {
    if (this.matches('[data-swimlane-task-list] > [data-task-id]')) {
      window.__slides.push({ taskId: this.getAttribute('data-task-id'), duration: options && options.duration });
    }
    return originalAnimate.call(this, keyframes, options);
  };
`;

interface Slide { taskId: string; duration: number }
interface RunOrderWindow {
  __slides: Slide[];
  __runOrderSessions: Array<Record<string, unknown> & { id: string }>;
  __mockFireStatus: (sessionId: string, session: unknown) => void;
  __mockMoveProjectIds?: unknown[];
  __zustandStores: {
    session: { getState: () => { _sessionByTaskId: Map<string, { status: string }> } };
    config: { setState: (update: (state: { config: object }) => object) => void };
    project: { getState: () => { currentProject: { id: string } | null } };
  };
}

interface Box { x: number; y: number; width: number; height: number }

/** A drag in progress: how far the ghost's center sits from the pointer. */
interface Drag { offsetX: number; offsetY: number }

let browser: Browser;
let page: Page;

async function open(options: { useClock?: boolean } = {}): Promise<void> {
  const launched = await launchPage({
    beforeLoad: async (target) => {
      if (options.useClock) await target.clock.install();
      await target.addInitScript(preConfig);
      await target.addInitScript(recordSlides);
    },
  });
  browser = launched.browser;
  page = launched.page;
  await page.locator(card(IDLE)).waitFor({ state: 'visible', timeout: 15000 });
}

test.afterEach(async () => {
  await browser?.close();
});

function card(taskId: string): string {
  return `[data-swimlane-task-list] > [data-task-id="${taskId}"]`;
}

/** A column's cards as drawn, top to bottom. */
function drawn(laneName = 'Merge'): Promise<Array<string | null>> {
  return page.locator(`[data-swimlane-name="${laneName}"] [data-swimlane-task-list] > [data-task-id]`)
    .evaluateAll((cards) => cards.map((element) => element.getAttribute('data-task-id')));
}

/** Merge's tasks in main's copy of the board, by position. This is the order main starts them in. */
function stored(): Promise<string[]> {
  return page.evaluate(async (runningId) => {
    const tasks = await window.electronAPI.tasks.list();
    const laneId = tasks.find((task) => task.id === runningId)?.swimlane_id;
    return tasks
      .filter((task) => task.swimlane_id === laneId)
      .sort((left, right) => left.position - right.position)
      .map((task) => task.id);
  }, RUNNING);
}

/** Sessions change state, all in one commit, as one push from main each. */
async function pushSessions(changes: Array<{ taskId: string; patch: Record<string, unknown> }>): Promise<void> {
  await page.evaluate((sessionChanges) => {
    const target = window as unknown as RunOrderWindow;
    for (const { taskId, patch } of sessionChanges) {
      const session = target.__runOrderSessions.find((candidate) => candidate.id === `sess-${taskId}`);
      if (!session) throw new Error(`no session for ${taskId}`);
      Object.assign(session, patch);
      target.__mockFireStatus(session.id, { ...session });
    }
  }, changes);
}

const PAUSE = { status: 'suspended', suspendedBy: 'user' };
const QUEUE = { status: 'queued', suspendedBy: null };
const START = { status: 'running', suspendedBy: null };
const FINISH = { status: 'exited', exitCode: 0 };

/** The slides since the last call, as the cards that moved. */
async function takeSlides(): Promise<Slide[]> {
  return page.evaluate(() => (window as unknown as RunOrderWindow).__slides.splice(0));
}

/** Waits out the moment after an arrival when nothing slides (`ARRIVAL_QUIET_MS`). */
async function waitOutArrival(): Promise<void> {
  const quietEnds = await page.evaluate(() => performance.now()) + 1500;
  await expect.poll(() => page.evaluate(() => performance.now()), { timeout: 5000 }).toBeGreaterThan(quietEnds);
}

async function box(selector: string): Promise<Box> {
  const measured = await page.locator(selector).first().boundingBox();
  if (!measured) throw new Error(`no box for ${selector}`);
  return measured;
}

/** Press on a card and move far enough for dnd-kit's 5px activation. */
async function pickUp(taskId: string): Promise<Drag> {
  const source = await box(card(taskId));
  const startX = source.x + source.width / 2;
  const startY = source.y + source.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 10, startY, { steps: 3 });
  await expect(page.locator('.drag-overlay')).toHaveCount(1);
  const ghost = await box('.drag-overlay');
  return { offsetX: ghost.x + ghost.width / 2 - (startX + 10), offsetY: ghost.y + ghost.height / 2 - startY };
}

/** Put the ghost's center where a card rested before the drag. */
async function carryTo(drag: Drag, resting: Box): Promise<void> {
  await page.mouse.move(
    resting.x + resting.width / 2 - drag.offsetX,
    resting.y + resting.height / 2 - drag.offsetY,
    { steps: 12 },
  );
}

async function release(): Promise<void> {
  await page.mouse.up();
  await expect(page.locator('.drag-overlay')).toHaveCount(0);
}

/** Drag one of Merge's cards onto the place another rests at. */
async function dragOnto(taskId: string, overId: string): Promise<void> {
  const target = await box(card(overId));
  const drag = await pickUp(taskId);
  await carryTo(drag, target);
  await release();
}

test('the running card is on top, then the line, then the rest, and each change slides only what moved', async () => {
  await open();

  await test.step('the column reads top to bottom as it will run', async () => {
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  });

  await test.step('a column with no limit keeps its own order, its running cards included', async () => {
    expect(await drawn('Planning')).toEqual([PLAIN, ...MOVERS]);
  });

  await waitOutArrival();
  expect(await takeSlides()).toEqual([]);

  await test.step('a paused task leaves the line for the cards below it', async () => {
    await pushSessions([{ taskId: NEXT, patch: PAUSE }]);
    await expect.poll(() => drawn()).toEqual([RUNNING, SECOND, NEXT, PAUSED, IDLE]);
    const slides = await takeSlides();
    expect(slides.map((slide) => slide.taskId).sort()).toEqual([NEXT, SECOND].sort());
    expect(slides.every((slide) => slide.duration === 200)).toBe(true);
  });

  await test.step('a resume puts it back in its own place in line', async () => {
    await pushSessions([{ taskId: NEXT, patch: QUEUE }]);
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
    expect((await takeSlides()).map((slide) => slide.taskId).sort()).toEqual([NEXT, SECOND].sort());
    // The place is the task's stored position, which neither change wrote.
    expect(await stored()).toEqual([NEXT, SECOND, RUNNING, PAUSED, IDLE]);
  });

  await test.step('with Animations off the order still changes, and nothing slides', async () => {
    await page.evaluate(() => {
      (window as unknown as RunOrderWindow).__zustandStores.config
        .setState((state) => ({ config: { ...state.config, animationsEnabled: false } }));
    });
    await expect(page.locator('html')).toHaveClass(/no-motion/);
    await pushSessions([{ taskId: RUNNING, patch: FINISH }, { taskId: NEXT, patch: START }]);
    await expect.poll(() => drawn()).toEqual([NEXT, SECOND, RUNNING, PAUSED, IDLE]);
    expect(await takeSlides()).toEqual([]);
  });
});

test('a drag inside the column changes the line and nothing else', async () => {
  await open();
  await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  const moveCount = () => page.evaluate(() => (window as unknown as RunOrderWindow).__mockMoveProjectIds?.length ?? 0);

  await test.step('a waiting card dragged up starts sooner', async () => {
    await dragOnto(SECOND, NEXT);
    await expect.poll(() => drawn()).toEqual([RUNNING, SECOND, NEXT, PAUSED, IDLE]);
    await expect.poll(() => stored()).toEqual([SECOND, NEXT, RUNNING, PAUSED, IDLE]);
  });

  await test.step('one dropped above the running card lands first in line', async () => {
    await dragOnto(NEXT, RUNNING);
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
    await expect.poll(() => stored()).toEqual([NEXT, SECOND, RUNNING, PAUSED, IDLE]);
  });

  await test.step('the running card dragged down returns to the top, and no move is sent', async () => {
    const movesBefore = await moveCount();
    await dragOnto(RUNNING, SECOND);
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
    expect(await moveCount()).toBe(movesBefore);
  });

  await test.step('a card with no agent moves among the cards below the line, and never into it', async () => {
    await dragOnto(IDLE, NEXT);
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, IDLE, PAUSED]);
  });

  await test.step('the order holds still while a card is held, then catches up', async () => {
    const drag = await pickUp(SECOND);
    await carryTo(drag, await box(card(SECOND)));
    await pushSessions([{ taskId: RUNNING, patch: FINISH }, { taskId: NEXT, patch: START }]);
    // The push has reached the board's store, so an order that followed it would have moved by now.
    await expect.poll(() => page.evaluate((taskId) => (
      (window as unknown as RunOrderWindow).__zustandStores.session.getState()._sessionByTaskId.get(taskId)?.status
    ), NEXT)).toBe('running');
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await drawn()).toEqual([RUNNING, NEXT, SECOND, IDLE, PAUSED]);

    await page.keyboard.press('Escape');
    await expect(page.locator('.drag-overlay')).toHaveCount(0);
    await page.mouse.up();
    await expect.poll(() => drawn()).toEqual([NEXT, SECOND, RUNNING, IDLE, PAUSED]);
  });
});

test('a card from another column lands where the gap opened, below the running card and inside the line', async () => {
  await open();
  await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  /** The cards parted to make the gap: everything below the slot. */
  const parted = () => page.locator('[data-swimlane-name="Merge"] [data-task-id][data-drop-shift]')
    .evaluateAll((cards) => cards.map((element) => element.getAttribute('data-task-id')));

  await test.step('dropped between two waiting cards, it lands between them', async () => {
    const target = await box(card(SECOND));
    const drag = await pickUp(MOVERS[0]);
    await carryTo(drag, target);
    await expect.poll(parted).toEqual([SECOND, PAUSED, IDLE]);
    await release();
    await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, MOVERS[0], SECOND, PAUSED, IDLE]);
    await expect.poll(() => stored()).toEqual([NEXT, MOVERS[0], SECOND, RUNNING, PAUSED, IDLE]);
  });

  await test.step('over the running card, the gap opens below it and it lands first in line', async () => {
    const target = await box(card(RUNNING));
    const drag = await pickUp(MOVERS[1]);
    await carryTo(drag, target);
    await expect.poll(parted).toEqual([NEXT, MOVERS[0], SECOND, PAUSED, IDLE]);
    await release();
    await expect.poll(() => drawn()).toEqual([RUNNING, MOVERS[1], NEXT, MOVERS[0], SECOND, PAUSED, IDLE]);
    await expect.poll(() => stored()).toEqual([MOVERS[1], NEXT, MOVERS[0], SECOND, RUNNING, PAUSED, IDLE]);
  });

  await test.step('among the paused cards, the gap opens at the end of the line and it joins the end', async () => {
    const target = await box(card(IDLE));
    const drag = await pickUp(MOVERS[2]);
    await carryTo(drag, target);
    await expect.poll(parted).toEqual([PAUSED, IDLE]);
    await release();
    await expect.poll(() => drawn()).toEqual([RUNNING, MOVERS[1], NEXT, MOVERS[0], SECOND, MOVERS[2], PAUSED, IDLE]);
    await expect.poll(() => stored()).toEqual([MOVERS[1], NEXT, MOVERS[0], SECOND, RUNNING, PAUSED, IDLE, MOVERS[2]]);
  });
});

test('nothing slides as a project switch settles, and a later change still does', async () => {
  await open({ useClock: true });
  await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  await waitOutArrival();
  await takeSlides();

  // Page time is held, so the change below always lands inside the quiet moment.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  await page.getByTestId(`project-row-${OTHER_PROJECT_ID}`).click();
  await expect.poll(() => page.evaluate(() => (
    (window as unknown as RunOrderWindow).__zustandStores.project.getState().currentProject?.id
  ))).toBe(OTHER_PROJECT_ID);
  await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  await pushSessions([{ taskId: NEXT, patch: PAUSE }]);
  await expect.poll(() => drawn()).toEqual([RUNNING, SECOND, NEXT, PAUSED, IDLE]);
  expect(await takeSlides()).toEqual([]);

  await page.clock.resume();
  await waitOutArrival();
  await pushSessions([{ taskId: NEXT, patch: QUEUE }]);
  await expect.poll(() => drawn()).toEqual([RUNNING, NEXT, SECOND, PAUSED, IDLE]);
  expect((await takeSlides()).map((slide) => slide.taskId).sort()).toEqual([NEXT, SECOND].sort());
});
