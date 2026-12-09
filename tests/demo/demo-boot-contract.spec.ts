/**
 * Six contracts of the web demo that static-demo.spec.ts does not reach:
 *
 *  1. demo/boot.js validateSessionPatch refuses a state= blob's session patch for five reasons.
 *     static-demo.spec.ts covers "resumes a session it also stops"; this file covers the other
 *     four: an unknown key, an activity outside its set, a status outside its set, and resuming
 *     set to false.
 *  2. demo/boot.js rectOf(selector) unions every element a selector list matches, not just the
 *     first. static-demo.spec.ts calls the real function only on a single-selector scene.
 *  3. The seed's sessions.resume override (tests/captures/helpers/demo-dataset.ts) returns a
 *     task's own session when it is already running, as main's self-heal does, instead of
 *     starting a fresh one.
 *  4. demo/boot.js pressCombo refuses a mouse combo it cannot press (`Mouse:Left`, or a chord the
 *     registry allows) with an error naming the combo, instead of dispatching a keydown nothing
 *     listens for. A boot step's `press` goes through it, and `__demoBoot.pressCombo` exposes it
 *     here; a listed button (`Mouse:Back`) still goes out as a pointerdown.
 *  5. demo/boot.js validates a state= blob's `rows` (the scene-only task ids a frame adds) and
 *     mergeStates keeps each id once across sources. A `rows` that is not an array, an id the build
 *     does not carry, and a non-string id are each refused by name. A scene and a state= blob that
 *     both name the same row boot normally and carry its card, session, and Monitor row once.
 *  6. demo/boot.js posts its kangentic-demo-error message to any origin, so a refusal that names a
 *     session (a state= session patch, a recorded Send's missing rest frame, a failed boot step)
 *     names it on the error card and leaves it out of the posted `reason` (CodeQL
 *     js/cross-window-information-leak). A refusal that names no session posts the card's text.
 *
 * The harness is a small copy of static-demo.spec.ts's (server boot, demoUrl, gotoScene,
 * encodeState, readyMessageFor). Importing that file instead would register its tests here too.
 */
import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { startDemoServer } from '../../demo/static-server.mjs';
import { isBenignRendererError } from '../ui/helpers';
import { SCENES } from '../captures/scenes';
import { DEMO_SCENE_TASKS, SESSION_VALIDATE, SESSION_WEBSOCKET, TASK_MIDDLEWARE, TASK_VALIDATE, SESSION_MIDDLEWARE } from '../captures/helpers/demo-dataset';

const DIST_DIR = path.resolve(__dirname, '..', '..', 'dist', 'demo');

/** demo/boot.js gives itself 20s to reach the reveal; the cold module load rides on top of that. */
const READY_TIMEOUT_MS = 25_000;

type DemoServer = Awaited<ReturnType<typeof startDemoServer>>;

let server: DemoServer;

test.beforeAll(async () => {
  server = await startDemoServer({ distDir: DIST_DIR, port: 0 });
});

test.afterAll(async () => {
  if (server) await server.close();
});

function demoUrl(params: Record<string, string>): string {
  const url = new URL(server.url);
  url.searchParams.set('stage', '0');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * Attach console-error and pageerror collectors that drop the known-benign renderer errors.
 * Returns a getter for what remains. Attach BEFORE navigating so the whole boot is covered.
 */
function collectUnexpectedErrors(page: Page): () => string[] {
  const unexpected: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error' || isBenignRendererError(message.text())) return;
    unexpected.push(`console.error: ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    if (isBenignRendererError(error)) return;
    unexpected.push(`pageerror: ${error.message}`);
  });
  return () => unexpected.slice();
}

async function waitForDemoReady(page: Page): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-demo-ready', '1', { timeout: READY_TIMEOUT_MS });
}

async function gotoScene(page: Page, params: Record<string, string>): Promise<void> {
  await page.goto(demoUrl(params));
  await waitForDemoReady(page);
}

function encodeState(state: unknown): string {
  return Buffer.from(JSON.stringify(state)).toString('base64url');
}

/** A message the frame posts to its host page. */
interface DemoHostMessage { type: string }

interface DemoReadyMessage extends DemoHostMessage { scene: string | null; version: string; focus: { x: number; y: number; w: number; h: number } | null }

/**
 * Host a still frame in an iframe the way the site does, collecting every message it posts.
 * boot.js posts to its parent only when it has one, so a top-level visit observes nothing.
 */
async function hostFrame(page: Page, params: Record<string, string>): Promise<void> {
  const frameUrl = demoUrl({ ...params, embed: '1', still: '1' });
  await page.setContent(
    '<script>window.__demoMessages = []; window.addEventListener("message", (event) => { window.__demoMessages.push(event.data); });</script>'
    + `<iframe id="demo" width="1600" height="1000" style="border:0" src="${frameUrl}"></iframe>`,
  );
}

/** The messages of one type the frame hostFrame hosts has posted so far. */
async function readHostMessages<Message extends DemoHostMessage>(page: Page, type: string): Promise<Message[]> {
  const messages = await page.evaluate(() => (window as { __demoMessages?: DemoHostMessage[] }).__demoMessages ?? []);
  return messages.filter((message): message is Message => message.type === type);
}

/** Host the frame and return the ready message it posts. */
async function readyMessageFor(page: Page, sceneName: string): Promise<DemoReadyMessage> {
  await hostFrame(page, { view: sceneName });
  await expect(page.frameLocator('#demo').locator('html')).toHaveAttribute('data-demo-ready', '1', { timeout: READY_TIMEOUT_MS });
  await expect.poll(async () => (await readHostMessages(page, 'kangentic-demo-ready')).length).toBeGreaterThan(0);
  const [message] = await readHostMessages<DemoReadyMessage>(page, 'kangentic-demo-ready');
  return message;
}

// the boot's time budget

test('a Changes scene whose grammar arrives after ten seconds still reports ready, not the error card', async ({ page }) => {
  // A Changes scene is ready only once its diff is coloured, so it waits on a chunk monaco loads
  // late. On a slow machine or link that passed the old 10s boot budget, and a frame that was still
  // loading became the error card for good. The hold below stands in for that machine. It ends 12s
  // after navigation started, not 12s after the request, so a slow runner that asks for the chunk
  // late does not stack its own boot time on top and run past the budget under test.
  test.setTimeout(60_000);
  let grammarHeld = false;
  let releaseAt = 0;
  await page.route('**/assets/typescript-*.js', async (route) => {
    grammarHeld = true;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, releaseAt - Date.now())));
    await route.continue();
  });
  releaseAt = Date.now() + 12_000;
  await gotoScene(page, { view: 'changes-checks', embed: '1', still: '1' });
  expect(grammarHeld, 'the TypeScript grammar chunk was requested, so the hold applied').toBe(true);
  await expect(page.locator('[data-testid="demo-error"]')).toHaveCount(0);
});

// validateSessionPatch refusals

interface SessionPatchRefusalCase {
  readonly title: string;
  readonly patch: Record<string, unknown>;
  /** A substring unique to the branch this case exercises, so a check reading the wrong array or
   *  skipping the unknown-key loop fails on the wrong text rather than passing by accident. */
  readonly expectedText: string;
}

const SESSION_PATCH_REFUSAL_CASES: readonly SessionPatchRefusalCase[] = [
  { title: 'an unknown key', patch: { foo: 1 }, expectedText: 'has an unknown key "foo"' },
  // A valid STATUS, not a valid activity: if the two arrays were ever swapped this would still
  // pass validation instead of being refused, so 'excited' (invalid in both) would not catch it.
  { title: 'an activity outside the allowed set', patch: { activity: 'running' }, expectedText: '.activity must be one of thinking, idle, permission' },
  // A valid ACTIVITY, not a valid status, for the same reason in the other direction.
  { title: 'a status outside the allowed set', patch: { status: 'idle' }, expectedText: '.status must be one of running, suspended, queued' },
  { title: 'resuming set to false', patch: { resuming: false }, expectedText: '.resuming can only be true' },
];

for (const refusalCase of SESSION_PATCH_REFUSAL_CASES) {
  test(`a state= blob whose session patch carries ${refusalCase.title} is refused`, async ({ page }) => {
    const blob = encodeState({ sessions: { [SESSION_WEBSOCKET]: refusalCase.patch } });
    await page.goto(demoUrl({ state: blob, embed: '1', still: '1' }));
    const errorCard = page.locator('[data-testid="demo-error"]');
    await expect(errorCard).toBeVisible();
    await expect(errorCard).toContainText(refusalCase.expectedText);
    await expect(page.locator('[data-swimlane-name]')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-demo-ready');
  });
}

// rectOf over a selector list

interface FractionalRect { x: number; y: number; w: number; h: number }

interface DemoBootGlobal {
  __demoBoot?: {
    focusRectOf(selector: string): FractionalRect | null;
  };
}

/**
 * The union rect of a selector list, measured directly from getBoundingClientRect rather than by
 * calling boot.js's own rectOf, so the comparison below cannot pass by calling the same code twice.
 */
async function measuredUnion(page: Page, selectors: readonly string[]): Promise<FractionalRect> {
  return page.evaluate((selectorList) => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const selector of selectorList) {
      const element = document.querySelector(selector);
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      left = Math.min(left, rect.left);
      top = Math.min(top, rect.top);
      right = Math.max(right, rect.right);
      bottom = Math.max(bottom, rect.bottom);
    }
    return { x: left / width, y: top / height, w: (right - left) / width, h: (bottom - top) / height };
  }, selectors);
}

function focusRectOf(page: Page, selector: string): Promise<FractionalRect | null> {
  return page.evaluate((selectorArg) => (window as DemoBootGlobal).__demoBoot?.focusRectOf(selectorArg) ?? null, selector);
}

test('rectOf unions every element a focus selector list matches, not just the first', async ({ page }) => {
  const focusScene = SCENES['session-resume'];
  expect(focusScene.focus, 'the session-resume scene stopped naming a focus selector list').toBeDefined();
  const unionSelector = focusScene.focus ?? '';
  const individualSelectors = unionSelector.split(',').map((selector) => selector.trim());
  expect(individualSelectors.length, 'the session-resume focus is no longer a two-selector list').toBe(2);

  await gotoScene(page, { view: 'session-resume', embed: '1', still: '1' });

  const functionUnion = await focusRectOf(page, unionSelector);
  if (!functionUnion) throw new Error('focusRectOf returned nothing for the union selector');

  const independentUnion = await measuredUnion(page, individualSelectors);
  expect(functionUnion.x).toBeCloseTo(independentUnion.x, 3);
  expect(functionUnion.y).toBeCloseTo(independentUnion.y, 3);
  expect(functionUnion.w).toBeCloseTo(independentUnion.w, 3);
  expect(functionUnion.h).toBeCloseTo(independentUnion.h, 3);

  // A first-element-only implementation would make the union equal to one of these two rects
  // rather than taller than both, so this is the assertion that pins the union behavior.
  for (const selector of individualSelectors) {
    const singleRect = await focusRectOf(page, selector);
    if (!singleRect) throw new Error(`focusRectOf returned nothing for ${selector}`);
    expect(functionUnion.h, `the union is not taller than the single rect for ${selector}`).toBeGreaterThan(singleRect.h);
  }

  // The ready message a host reads carries the same rect this function measures. Compared with a
  // tolerance, not toEqual: this reading comes from a separate iframe navigation, not the same
  // page as functionUnion, so it is two independent measurements rather than one exact echo.
  const ready = await readyMessageFor(page, 'session-resume');
  if (!ready.focus) throw new Error('the ready message carried no focus rect');
  expect(ready.focus.x).toBeCloseTo(functionUnion.x, 3);
  expect(ready.focus.y).toBeCloseTo(functionUnion.y, 3);
  expect(ready.focus.w).toBeCloseTo(functionUnion.w, 3);
  expect(ready.focus.h).toBeCloseTo(functionUnion.h, 3);
});

// The seed's resume on a live session

interface DemoSessionRow { id: string; taskId: string | null; status: string }
interface DemoElectronWindow {
  electronAPI: {
    sessions: {
      list: () => Promise<DemoSessionRow[]>;
      resume: (taskId: string) => Promise<DemoSessionRow>;
    };
  };
}

function sessionRowsForTask(page: Page, taskId: string): Promise<Array<{ id: string; status: string }>> {
  return page.evaluate(
    (taskIdArg) => (window as unknown as DemoElectronWindow).electronAPI.sessions.list()
      .then((rows) => rows.filter((row) => row.taskId === taskIdArg).map((row) => ({ id: row.id, status: row.status }))),
    taskId,
  );
}

test('resuming a task whose agent is still running returns that same session, not a fresh one', async ({ page }) => {
  const getUnexpectedErrors = collectUnexpectedErrors(page);
  await gotoScene(page, { view: 'board', embed: '1' });

  const before = await sessionRowsForTask(page, TASK_MIDDLEWARE);
  expect(before, 'the middleware task should seed with exactly one running session').toEqual([
    { id: SESSION_MIDDLEWARE, status: 'running' },
  ]);

  const resumed = await page.evaluate(
    (taskId) => (window as unknown as DemoElectronWindow).electronAPI.sessions.resume(taskId),
    TASK_MIDDLEWARE,
  );
  expect(resumed.id, 'a task whose agent is still live should get that same session back').toBe(SESSION_MIDDLEWARE);

  const after = await sessionRowsForTask(page, TASK_MIDDLEWARE);
  expect(after, 'resuming a live task should not add a second row for it').toEqual([
    { id: SESSION_MIDDLEWARE, status: 'running' },
  ]);

  expect(getUnexpectedErrors()).toEqual([]);
});

// pressCombo and a mouse combo it cannot press

/** The part of boot.js's `window.__demoBoot` a test presses a mouse hotkey through. */
interface DemoBootPressWindow {
  __demoBoot: { pressCombo(combo: string): void };
  __pressObservations?: string[];
}

function pressComboInPage(page: Page, combo: string): Promise<void> {
  return page.evaluate((comboArg) => (window as unknown as DemoBootPressWindow).__demoBoot.pressCombo(comboArg), combo);
}

/** Mouse combos in the registry's spelling that boot.js's button table does not carry. */
const UNPRESSABLE_MOUSE_COMBOS = [
  { title: 'a button the table does not list', combo: 'Mouse:Left' },
  // The registry allows a chord of mouse buttons; boot.js sends one pointerdown, so it cannot press one.
  { title: 'a chord of two listed buttons', combo: 'Mouse:Back+Mouse:Forward' },
] as const;

for (const unpressable of UNPRESSABLE_MOUSE_COMBOS) {
  test(`pressCombo refuses ${unpressable.title} (${unpressable.combo}) by name and dispatches nothing`, async ({ page }) => {
    const getUnexpectedErrors = collectUnexpectedErrors(page);
    await gotoScene(page, { view: 'board', embed: '1', still: '1' });

    // Record any keydown or pointerdown that reaches the window from here on. Without the throw the
    // combo fell through to the keyboard branch and went out as a keydown nothing listens for.
    await page.evaluate(() => {
      const observations: string[] = [];
      (window as unknown as DemoBootPressWindow).__pressObservations = observations;
      for (const eventType of ['keydown', 'pointerdown']) {
        window.addEventListener(eventType, (event) => { observations.push(event.type); }, true);
      }
    });

    // The whole message, not just the combo: a missing pressCombo would also reject, with a
    // TypeError that has none of this text.
    await expect(pressComboInPage(page, unpressable.combo)).rejects.toThrow(
      `Cannot press "${unpressable.combo}": a mouse hotkey here is one of Mouse:Middle, Mouse:Back, Mouse:Forward`,
    );

    const observed = await page.evaluate(() => (window as unknown as DemoBootPressWindow).__pressObservations ?? []);
    expect(observed, `${unpressable.combo} still dispatched an event`).toEqual([]);
    // A throw inside page.evaluate comes back to the caller. It is not an uncaught page error.
    expect(getUnexpectedErrors()).toEqual([]);
  });
}

test('pressCombo still presses a listed mouse button (Mouse:Back) as one pointerdown, without throwing', async ({ page }) => {
  await gotoScene(page, { view: 'board', embed: '1', still: '1' });

  // A capture-phase listener on window sees the event whether or not the app's own push-to-talk
  // listener (registered earlier, on the same node) stops it from reaching the document.
  const pressed = await page.evaluate(() => {
    const pointerdowns: Array<{ button: number; pointerType: string }> = [];
    window.addEventListener('pointerdown', (event) => {
      pointerdowns.push({ button: event.button, pointerType: event.pointerType });
    }, true);
    (window as unknown as DemoBootPressWindow).__demoBoot.pressCombo('Mouse:Back');
    return pointerdowns;
  });

  // Button 3 is Mouse:Back (src/shared/keybindings/keybindings.ts). A pressCombo that did nothing would not
  // throw either, so the event itself is what proves the press went out.
  expect(pressed).toEqual([{ button: 3, pointerType: 'mouse' }]);
});

// rows: the scene-only tasks a frame adds

/** The scene-only task ids the build carries, which is the list a refusal prints. */
const CARRIED_SCENE_ROW_IDS = DEMO_SCENE_TASKS.map((task) => task.id);

interface SceneRowsRefusalCase {
  readonly title: string;
  /** What the blob's `rows` holds. Typed unknown because the point is a value the contract refuses. */
  readonly rows: unknown;
  /** Substrings of the one message this case exercises, so a check that refused for another reason fails. */
  readonly expectedTexts: readonly string[];
}

const SCENE_ROWS_REFUSAL_CASES: readonly SceneRowsRefusalCase[] = [
  // A bare string, not a one-element list: without the Array check it would be iterated as text.
  { title: 'is not an array', rows: TASK_VALIDATE, expectedTexts: ['.rows must be an array of task ids'] },
  {
    title: 'names a task the build does not carry',
    rows: ['task-nope'],
    expectedTexts: ['.rows names "task-nope"', `(${CARRIED_SCENE_ROW_IDS.join(', ')})`],
  },
  // 42 is not a string, so no id the build carries could equal it either way. The typeof check is
  // what keeps a non-string from reaching the seed as an id.
  {
    title: 'names a non-string id',
    rows: [42],
    expectedTexts: ['.rows names "42"', `(${CARRIED_SCENE_ROW_IDS.join(', ')})`],
  },
];

for (const refusalCase of SCENE_ROWS_REFUSAL_CASES) {
  test(`a state= blob whose rows ${refusalCase.title} is refused`, async ({ page }) => {
    const blob = encodeState({ rows: refusalCase.rows });
    await page.goto(demoUrl({ state: blob, embed: '1', still: '1' }));
    const errorCard = page.locator('[data-testid="demo-error"]');
    await expect(errorCard).toBeVisible();
    for (const expectedText of refusalCase.expectedTexts) {
      await expect(errorCard).toContainText(expectedText);
    }
    await expect(page.locator('[data-swimlane-name]')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-demo-ready');
  });
}

/** The part of the window the dedup test reads: the bridge's task and session lists and the Monitor rows the mock publishes. */
interface DemoRowsWindow {
  electronAPI: {
    tasks: { list: () => Promise<Array<{ id: string }>> };
    sessions: { list: () => Promise<Array<{ id: string }>> };
  };
  __mockMonitorRows?: Array<{ sessionId: string }>;
}

test('a scene and a state= blob that both name the same scene-only row carry its card, session, and Monitor row once', async ({ page }) => {
  // The scene's own list must still name the row. If it stopped, this would be a single source
  // naming it once and the test would pass without exercising the merge across two sources.
  expect(SCENES['task-mcp'].rows, 'the task-mcp scene stopped naming the scene-only row this test merges a second copy into').toEqual([TASK_VALIDATE]);

  const getUnexpectedErrors = collectUnexpectedErrors(page);
  const rowScriptRequests: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/scene-rows/')) rowScriptRequests.push(request.url()); });
  // view= and state= are merged (mergeStates([scene, urlState])), so this is the cross-source form:
  // the scene's rows and the blob's rows both name TASK_VALIDATE.
  await gotoScene(page, { view: 'task-mcp', embed: '1', still: '1', state: encodeState({ rows: [TASK_VALIDATE] }) });
  await expect(page.locator('[data-testid="task-title-text"]')).toHaveText('Validate request bodies');
  // boot.js writes the row's script once per merged name, so the duplicate loads it once too.
  expect(rowScriptRequests).toHaveLength(1);

  // The seed pushes a row once per name it is given, so a duplicate would show up in the arrays
  // it builds before anything is drawn. The board card is read inside the lanes, since the task
  // window the scene opens carries the same data-task-id on other elements.
  const counts = await page.evaluate(async ({ taskId, sessionId }) => {
    const demoWindow = window as unknown as DemoRowsWindow;
    const tasks = await demoWindow.electronAPI.tasks.list();
    const sessions = await demoWindow.electronAPI.sessions.list();
    return {
      tasks: tasks.filter((row) => row.id === taskId).length,
      sessions: sessions.filter((row) => row.id === sessionId).length,
      monitorRows: (demoWindow.__mockMonitorRows ?? []).filter((row) => row.sessionId === sessionId).length,
      boardCards: document.querySelectorAll(`[data-board-lanes] [data-task-id="${taskId}"]`).length,
    };
  }, { taskId: TASK_VALIDATE, sessionId: SESSION_VALIDATE });
  expect(counts).toEqual({ tasks: 1, sessions: 1, monitorRows: 1, boardCards: 1 });

  expect(getUnexpectedErrors()).toEqual([]);
});

// the error message a host is posted

interface DemoErrorMessage extends DemoHostMessage { reason: string }

interface PostedReasonCase {
  readonly title: string;
  readonly params: Record<string, string>;
  /** The session the refusal names: on the card, never in the posted reason. */
  readonly sessionId: string;
  /** Requests to fail before the frame loads, so the refusal fires. */
  readonly failRoute?: string;
}

const POSTED_REASON_CASES: readonly PostedReasonCase[] = [
  {
    title: 'a state= session patch refusal',
    params: { state: encodeState({ sessions: { [SESSION_WEBSOCKET]: { foo: 1 } } }) },
    sessionId: SESSION_WEBSOCKET,
  },
  {
    title: 'a recorded Send whose rest frame did not load',
    params: { view: 'browser' },
    sessionId: SESSION_MIDDLEWARE,
    failRoute: '**/send-frames/*',
  },
  {
    // The step's selector embeds the id and never mounts, so the step waits out its timeout and
    // the boot-step catch fires with a message that names the selector.
    title: 'a failed boot step',
    params: { state: encodeState({ steps: [{ click: `[data-demo-absent="${SESSION_WEBSOCKET}"]` }] }) },
    sessionId: SESSION_WEBSOCKET,
  },
];

for (const reasonCase of POSTED_REASON_CASES) {
  test(`${reasonCase.title} names its session on the card but not in the message posted to the host`, async ({ page }) => {
    // The frame posts to any origin ('*'), so whatever a refusal names reaches every page that
    // embeds it. The card is the frame's own and keeps the id.
    // The failed boot step waits out boot.js's whole 20s budget before its card shows.
    test.setTimeout(45_000);
    if (reasonCase.failRoute) {
      await page.route(reasonCase.failRoute, (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing' }));
    }
    await hostFrame(page, reasonCase.params);
    const errorCard = page.frameLocator('#demo').locator('[data-testid="demo-error"]');
    await expect(errorCard).toBeVisible({ timeout: READY_TIMEOUT_MS });
    await expect(errorCard).toContainText(reasonCase.sessionId);

    // Waits for the message itself, so an empty list cannot pass the check below.
    await expect.poll(async () => (await readHostMessages(page, 'kangentic-demo-error')).length).toBe(1);
    const [message] = await readHostMessages<DemoErrorMessage>(page, 'kangentic-demo-error');
    expect(typeof message.reason).toBe('string');
    expect(message.reason.length).toBeGreaterThan(0);
    expect(message.reason).not.toContain(reasonCase.sessionId);
  });
}

test('a refusal that names no session posts the card\'s own text to the host', async ({ page }) => {
  // refuse() posts the card's text whole, so a host reads why a frame refused when nothing in the
  // text is private. Only refuseWithFixedLine() swaps in a fixed line.
  await hostFrame(page, { view: 'no-such-scene' });
  const errorCard = page.frameLocator('#demo').locator('[data-testid="demo-error"]');
  await expect(errorCard).toBeVisible({ timeout: READY_TIMEOUT_MS });
  await expect(errorCard).toContainText('Unknown scene "no-such-scene"');

  await expect.poll(async () => (await readHostMessages(page, 'kangentic-demo-error')).length).toBe(1);
  const [message] = await readHostMessages<DemoErrorMessage>(page, 'kangentic-demo-error');
  expect(message.reason).toContain('Unknown scene "no-such-scene"');
});
