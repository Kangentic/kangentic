/**
 * Dictation into the Browser pane's note input, driven through the REAL
 * push-to-talk flow.
 *
 * The reported bug is that dictation always went to a terminal: the note input
 * ("What should the agent do with this?") is the natural place to describe what
 * the agent should do with a capture, and it was the one place in that workflow
 * where speaking was most useful and least available.
 *
 * Why this drives the whole hook rather than poking the store the way
 * `dictation-live-chip.spec.ts` does: the two things that can break here are
 * both invisible to a store write. The target is resolved inside the
 * capture-phase press handler from `document.activeElement`, and the transcript
 * is written with the native value setter plus a dispatched `input` event -
 * assigning `.value` directly would update the DOM and leave React's state
 * stale, which looks correct for exactly one frame and then reverts. Only a real
 * press against a real controlled input tests either.
 *
 * That needs a microphone, which is why this file launches its own browser with
 * Chromium's fake media device rather than using the tier's usual one. Probed
 * before it was written: `getUserMedia`,
 * an `AudioContext` at 16 kHz, and an `AudioWorklet` registered from a Blob URL
 * all work headless, and `mediaDevices` exists because the Vite dev server is on
 * localhost (a secure context). No assertion depends on the audio CONTENT - the
 * mock's `dictation.stop()` returns a fixed transcript - only on the capture
 * starting without throwing, which is what the real hook awaits.
 *
 * The hotkey is rebound to `Alt+Shift+Q`, an unused combo. The default is
 * `Mouse:Back`, which Playwright cannot press, and `Mod+Shift+D` (the obvious
 * keyboard stand-in) is the Browser pane's Mark mode.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type CDPSession, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

// ONE browser for the file, a fresh CONTEXT and page per test. The isolation
// that matters is the page: the dictation store is a module singleton, so a
// shared page would carry `status` and `targetKind` across tests, while a fresh
// page gets a fresh JS context. The browser itself carries nothing.
//
// Note the deliberate ABSENCE of `test.describe.configure({ mode: 'parallel' })`,
// which most UI specs opt into. Playwright's default already runs a file's tests
// sequentially in one worker, and here that is a correctness choice rather than
// a speed one: every page in this file holds a fake capture device and a real
// AudioContext + AudioWorklet, and fanning those out across workers crashed one
// outright (Windows 0xC0000409) on one run out of a handful. The whole file is
// under ten seconds, so there is nothing to buy by racing it. `mode: 'serial'`
// would also be wrong - it skips the remaining tests after a failure, which
// hides everything behind the first thing to break.

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-dictate-note';
const PROJECT_PATH = '/mock/dictate-note-test';
const TASK_ID = 'task-dictate-note';
const SESSION_ID = 'sess-dictate-note';
const SEEDED_URL = 'http://localhost:5173/';
/** The running workflow the task joins when a test asks for one. */
const WORKFLOW_ID = 'wf-dictate-note';

/** What the mock's `dictation.stop()` resolves with. */
const FINAL_TRANSCRIPT = 'This is a test of dictation.';
/** The streaming engine emits uppercase, unpunctuated tokens; `toPreviewCase`
 *  lowercases and capitalizes the first letter so the preview already reads like
 *  the final text. */
const PARTIAL_RAW = 'FIX THE SPACING';
const PARTIAL_SHOWN = 'Fix the spacing';
/** A final in the all-caps shape the Zipformer commits on its own, and what the
 *  hook types for it once main asks for sentence casing. */
const ALL_CAPS_FINAL = 'FIX THE SPACING';
const ALL_CAPS_FINAL_SENTENCE_CASED = 'Fix the spacing';
/** A final a model cased itself. Recasing it would type "Gpu". */
const ACRONYM_FINAL = 'GPU';

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PROJECT_ID}', name: 'Dictate Note Test', path: '${PROJECT_PATH}',
      github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts,
    });
    state.projectConfigs['${PROJECT_PATH}'] = { browser: { enabled: true } };

    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-dn-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });

    state.sessions.push({
      id: '${SESSION_ID}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}',
      pid: 9300, status: 'running', shell: 'bash',
      cwd: '${PROJECT_PATH}', startedAt: ts, exitCode: null,
    });
    state.tasks.push({
      id: '${TASK_ID}', title: 'Dictate Note Task', description: 'Dictation target fixture',
      swimlane_id: laneIds['Code Review'], position: 0, agent: 'claude',
      session_id: '${SESSION_ID}', worktree_path: null, branch_name: null,
      pr_number: null, pr_url: null, base_branch: 'main',
      archived_at: null, created_at: ts, updated_at: ts,
    });
    // The workflow tests put the task in a running workflow (see launch's \`workflow\`).
    if (window.__dictateNoteWorkflow) {
      var task = state.tasks[state.tasks.length - 1];
      task.workflow_id = '${WORKFLOW_ID}';
      task.workflow_project_id = '${PROJECT_ID}';
    }

    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let sharedBrowser: Browser;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  sharedBrowser = await chromium.launch({
    headless: true,
    args: [
      // A silent synthetic mic, so `startAudioCapture` resolves instead of
      // throwing and the hook reaches its recording state.
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
});

test.afterAll(async () => {
  await sharedBrowser?.close();
});

interface LaunchOptions {
  autoSubmit: boolean;
  /** The push-to-talk binding. Defaults to a keyboard combo Playwright can
   *  actually press; the guest-button tests bind `Mouse:Back` instead, because
   *  those presses arrive over IPC rather than as key events. */
  hotkey?: string;
  /** The saved dictation Mode. Left out, the config saves none, as before. */
  mode?: 'accurate' | 'balanced' | 'fast' | 'custom';
  /** Whether dictation is turned on. Defaults to true. */
  dictationEnabled?: boolean;
  /** The task is in a running workflow, so its card menu offers Open workflow. */
  workflow?: boolean;
}

/** A fresh context and page on the shared browser. `autoSubmit` has to be
 *  per-context because it is seeded by an init script, which is why this returns
 *  a page rather than reusing one. */
async function launch({ autoSubmit, hotkey = 'Alt+Shift+Q', mode, dictationEnabled = true, workflow = false }: LaunchOptions): Promise<Page> {
  const context = await sharedBrowser.newContext({
    viewport: { width: 1600, height: 1000 },
    permissions: ['microphone'],
  });
  const page = await context.newPage();
  await page.addInitScript((config: Record<string, unknown>) => {
    (window as unknown as { __mockConfigOverrides: Record<string, unknown> }).__mockConfigOverrides = config;
  }, {
    dictation: {
      enabled: dictationEnabled,
      autoSubmit,
      // The trailing-capture buffer keeps the mic open a beat past release so a
      // half-voiced last word is not clipped. There is no real speech here, so
      // it is only latency.
      releaseBufferMs: 0,
      ...(mode ? { mode } : {}),
    },
    hotkeyOverrides: { 'dictation.pushToTalk': hotkey },
  });
  await page.addInitScript({ path: MOCK_SCRIPT });
  if (workflow) {
    // No agent recorded, so opening the workflow starts no workflow agent.
    await page.addInitScript((workflowId: string) => {
      const seededWindow = window as unknown as { __dictateNoteWorkflow: boolean; __mockWorkflows: unknown[] };
      seededWindow.__dictateNoteWorkflow = true;
      seededWindow.__mockWorkflows = [{
        workflow: { id: workflowId, title: 'Dictation plan', state: 'running', draft: null, color_slot: 1, agent_name: null },
      }];
    }, WORKFLOW_ID);
  }
  await page.addInitScript(preConfig);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
  await page.evaluate((url) => {
    window.__mockBrowser?.reset();
    window.__mockBrowser?.seedTaskUrl('task-dictate-note', url);
  }, SEEDED_URL);
  return page;
}

/** A 1x1 transparent PNG, so `compositeCapture` has something real to decode. */
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function openBrowserPane(page: Page): Promise<void> {
  const card = page.locator('[data-swimlane-name="Code Review"]').locator('text=Dictate Note Task').first();
  await card.click();
  await page.locator('[data-testid="task-detail-dialog"]').waitFor({ state: 'visible', timeout: 10000 });
  const pane = page.locator('[data-testid="browser-pane"]');
  if (!(await pane.isVisible().catch(() => false))) {
    await page.locator('[data-testid="browser-toggle"]').click();
  }
  await pane.waitFor({ state: 'visible', timeout: 10000 });

  // Give the `<webview>` stub the Electron-only surface `handleSend` and the
  // guest dictation path need, so both actually COMPLETE here instead of
  // throwing into the error strip or silently doing nothing.
  //
  // This is what makes the auto-submit assertion mean anything. Without it,
  // `compositeCapture` throws before `handleSend` ever reads `note`, so the error
  // strip appears identically whether the transcript reached the payload or an
  // empty string did - and the empty string is a live risk, because `submit()`
  // dispatches `input` (React schedules `setNote`) and then Enter synchronously,
  // and `handleSend` is a callback closed over `note`. Asserting on the recorded
  // capture payload is the only thing that separates those two outcomes.
  //
  // `executeJavaScript` DISPATCHES ON THE SCRIPT it receives rather than
  // returning one constant, so a test can choose what the guest reports.
  // `guest-text-target.ts` sends two distinct scripts: the write script is
  // matched FIRST, on its unmistakable parameter list (`value, caret,
  // previousLength`) - it has to be checked before the probe pattern below,
  // because the write script's own body also reads `document.activeElement`.
  // Everything else (Inspect mode, the selection read in `handleSend`, the
  // clear-pick script) falls through to the original '' default.
  //
  // `tabIndex = -1` makes the stub focusable in headless Chromium, where
  // `<webview>` is an unrecognized custom element and not natively
  // focusable - the same technique `browser-pane-agent-input-focus.spec.ts`
  // uses to stand in for a guest taking focus.
  await page.evaluate((pngDataUrl) => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      (HTMLElement & {
        __guestProbeResult: unknown;
        __executeJavaScriptCalls: string[];
        __canGoBack: boolean;
        __canGoForward: boolean;
        __navigationCalls: string[];
      }) | null;
    if (!webview) throw new Error('no webview stub');
    webview.__guestProbeResult = null;
    webview.__executeJavaScriptCalls = [];
    webview.__canGoBack = false;
    webview.__canGoForward = false;
    webview.__navigationCalls = [];
    Object.assign(webview, {
      capturePage: async () => ({
        toDataURL: () => pngDataUrl,
        getSize: () => ({ width: 1, height: 1 }),
      }),
      executeJavaScript: async (script: string) => {
        webview.__executeJavaScriptCalls.push(script);
        if (script.indexOf('value, caret, previousLength') !== -1) return true;
        if (script.indexOf('document.activeElement') !== -1) return webview.__guestProbeResult ?? '';
        return '';
      },
      getURL: () => 'http://localhost:5173/',
      canGoBack: () => webview.__canGoBack,
      canGoForward: () => webview.__canGoForward,
      goBack: () => { webview.__navigationCalls.push('goBack'); },
      goForward: () => { webview.__navigationCalls.push('goForward'); },
    });
    webview.tabIndex = -1;
  }, TINY_PNG);
}

/** The `BrowserCaptureInput` payloads Send would have shipped to the agent. */
function captureCalls(page: Page): Promise<{ note: string }[]> {
  return page.evaluate(() => (window.__mockBrowser?.getCaptureCalls() ?? []) as { note: string }[]);
}

/** Configure what the guest reports the next time its focused field is
 *  probed (`probeGuestField` in `guest-text-target.ts`). Matches the
 *  `GuestFieldProbe` discriminated union exactly - callers pass either an
 *  eligible or a refused shape. */
function setGuestProbeResult(page: Page, result: unknown): Promise<void> {
  return page.evaluate((value) => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      { __guestProbeResult: unknown } | null;
    if (!webview) throw new Error('no webview stub');
    webview.__guestProbeResult = value;
  }, result);
}

/** Move DOM focus onto the `<webview>` stub itself, which is what
 *  `resolveDictationTarget` reads to identify a guest target - from the
 *  host, `document.activeElement` is only ever the `<webview>` element,
 *  never a field inside it. */
function focusGuestWebview(page: Page): Promise<void> {
  return page.evaluate(() => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as HTMLElement | null;
    if (!webview) throw new Error('no webview stub');
    webview.focus();
  });
}

/** Every script the guest stub's `executeJavaScript` was called with, in
 *  call order - the probe (once, at press time) and every write. */
function guestExecuteJavaScriptCalls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      { __executeJavaScriptCalls?: string[] } | null;
    return webview?.__executeJavaScriptCalls ?? [];
  });
}

/** Just the WRITE calls, matched the same way the stub itself dispatches on
 *  them: by the write script's unmistakable parameter list. */
function guestWriteScripts(page: Page): Promise<string[]> {
  return guestExecuteJavaScriptCalls(page).then((calls) =>
    calls.filter((script) => script.indexOf('value, caret, previousLength') !== -1));
}

/** Configure the pane's stubbed navigation capability, read by
 *  `registerBrowserNavigationTarget`'s `canGoBack` / `canGoForward`. */
function setGuestNavigable(page: Page, canGoBack: boolean, canGoForward: boolean): Promise<void> {
  return page.evaluate((flags) => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      { __canGoBack: boolean; __canGoForward: boolean } | null;
    if (!webview) throw new Error('no webview stub');
    webview.__canGoBack = flags.canGoBack;
    webview.__canGoForward = flags.canGoForward;
  }, { canGoBack, canGoForward });
}

/** Attach a guest id to the `<webview>` stub and fire `dom-ready`, as Electron
 *  does once the guest loads, so the pane registers that id. */
async function attachGuest(page: Page, webContentsId: number): Promise<void> {
  await page.evaluate((guestWebContentsId) => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      (HTMLElement & { getWebContentsId: () => number }) | null;
    if (!webview) throw new Error('no webview stub');
    webview.getWebContentsId = () => guestWebContentsId;
    webview.dispatchEvent(new Event('dom-ready'));
  }, webContentsId);
  await expect.poll(() => page.evaluate((guestWebContentsId) => {
    const calls = window.__mockBrowser?.getPaneCalls() ?? [];
    return calls.some((call) => call.type === 'register' && call.input.webContentsId === guestWebContentsId);
  }, webContentsId), { timeout: 5000 }).toBe(true);
}

/** `goBack` / `goForward` calls the stub recorded, in order. */
function navigationCalls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
      { __navigationCalls?: string[] } | null;
    return webview?.__navigationCalls ?? [];
  });
}

/** The hold trace log, reduced to phase and reason. */
function holdTraces(page: Page): Promise<{ phase: string; reason: string | null }[]> {
  return page.evaluate(() =>
    (window.electronAPI.dictation as unknown as { __holdTraces: { phase: string; reason: string | null }[] })
      .__holdTraces.map((trace) => ({ phase: trace.phase, reason: trace.reason })));
}

/** The reasons holds ended with, in order. */
async function holdEnds(page: Page): Promise<(string | null)[]> {
  return (await holdTraces(page)).filter((trace) => trace.phase === 'end').map((trace) => trace.reason);
}

/** The middle of the Browser pane: the pointer has to be over it for the pane to
 *  be the one a Back gesture belongs to. */
async function paneCenter(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.locator('[data-testid="browser-pane"]').boundingBox();
  if (!box) throw new Error('no browser pane');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

type CdpMouseType = 'mouseMoved' | 'mousePressed' | 'mouseReleased';
type CdpMouseButton = 'none' | 'left' | 'back';

/** Real mouse input through CDP, at a point. */
function cdpMouse(
  cdp: CDPSession,
  point: { x: number; y: number },
  type: CdpMouseType,
  button: CdpMouseButton,
  buttons: number,
): Promise<unknown> {
  return cdp.send('Input.dispatchMouseEvent', {
    type, button, buttons, x: point.x, y: point.y, clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

/**
 * Queue a chord of CDP mouse events, then wait for all of them. Awaiting each
 * send on a loaded CI runner can put more than 200ms (the navigation tap
 * window) between press and release, and a tap becomes a hold.
 */
function cdpMouseBurst(
  cdp: CDPSession,
  point: { x: number; y: number },
  events: ReadonlyArray<{ type: CdpMouseType; button: CdpMouseButton; buttons: number }>,
): Promise<unknown[]> {
  return Promise.all(events.map((event) => cdpMouse(cdp, point, event.type, event.button, event.buttons)));
}

/** A Back button press or lift as the window sees it, dispatched on `document.body`. */
function backPointer(page: Page, type: 'pointerdown' | 'pointerup'): Promise<void> {
  return page.evaluate((eventType) => {
    document.body.dispatchEvent(new PointerEvent(eventType, {
      button: 3, buttons: eventType === 'pointerdown' ? 8 : 0, pointerType: 'mouse', bubbles: true, cancelable: true,
    }));
  }, type);
}

/** Hold the push-to-talk combo and wait until the hook is actually recording.
 *  Everything downstream is gated on that status, so emitting a partial earlier
 *  would be silently dropped. */
async function pressAndHold(page: Page): Promise<void> {
  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.keyboard.down('Q');
  await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
}

/** Hold without waiting for `recording` - for the cases where the press is
 *  expected to be REFUSED, and polling for a status it will never reach would
 *  just time out. */
async function holdOnly(page: Page): Promise<void> {
  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.keyboard.down('Q');
}

/** Release in reverse order: the keyup that ends the hold is matched against the
 *  full combo, so the modifiers must still be down when Q comes up. */
async function release(page: Page): Promise<void> {
  await page.keyboard.up('Q');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Alt');
}

interface DictationStoreHandle {
  getState: () => { status: string; targetKind: string | null; finalText: string };
}

function dictationStatus(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores?: { dictation: DictationStoreHandle } }).__zustandStores;
    return stores?.dictation?.getState().status ?? null;
  });
}

function dictationTargetKind(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores?: { dictation: DictationStoreHandle } }).__zustandStores;
    return stores?.dictation?.getState().targetKind ?? null;
  });
}

function dictationFinalText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const stores = (window as unknown as { __zustandStores?: { dictation: DictationStoreHandle } }).__zustandStores;
    return stores?.dictation?.getState().finalText ?? null;
  });
}

function emitPartial(page: Page, text: string): Promise<void> {
  return page.evaluate((value) => {
    (window as unknown as { __emitDictationPartial: (id: string, text: string) => void })
      .__emitDictationPartial('mock-dictation-1', value);
  }, text);
}

/** Push a committed final through the mock's `onFinal` fan-out, the way main
 *  pushes the refined text to the renderer. */
function emitFinal(page: Page, text: string): Promise<void> {
  return page.evaluate((value) => {
    (window as unknown as { __emitDictationFinal: (id: string, text: string) => void })
      .__emitDictationFinal('mock-dictation-1', value);
  }, text);
}

/** What the mock reports for the next utterance: whether `start` says the
 *  committed text is an all-caps live model's own (`sentenceCaseFinal`), and what
 *  `stop` resolves with. Set before the press, because the hook reads `start`'s
 *  result at press time. Every page here is fresh, so nothing leaks between tests. */
function setMockFinal(page: Page, options: { sentenceCaseFinal: boolean; stopText: string }): Promise<void> {
  return page.evaluate((value) => {
    const mockWindow = window as unknown as {
      __mockDictationSentenceCaseFinal: boolean;
      __mockDictationStopText: string;
    };
    mockWindow.__mockDictationSentenceCaseFinal = value.sentenceCaseFinal;
    mockWindow.__mockDictationStopText = value.stopText;
  }, options);
}

/** Every `dictation.liveWrite` payload sent to a PTY. Empty means nothing was
 *  routed to a terminal, which is the point of most of these tests. */
function liveWritePayloads(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (window.electronAPI.dictation as unknown as { __liveWriteCalls: { payload: string }[] })
      .__liveWriteCalls.map((entry) => entry.payload));
}

test.describe('dictation into the Browser pane note input', () => {
  test('successive partials REPLACE rather than append, and keep surrounding text', async () => {
    // The anchor is captured once, at press time, and every partial rewrites
    // that one span. Appending instead would leave three copies of a revised
    // sentence in the field.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      const noteInput = page.locator('[data-testid="browser-note-input"]');
      await noteInput.click();
      await noteInput.fill('note: ');

      await pressAndHold(page);
      await emitPartial(page, 'FIX');
      await expect(noteInput).toHaveValue('note: Fix');
      await emitPartial(page, 'FIX THE');
      await expect(noteInput).toHaveValue('note: Fix the');
      await emitPartial(page, PARTIAL_RAW);
      await expect(noteInput).toHaveValue(`note: ${PARTIAL_SHOWN}`);

      await release(page);
      await expect(noteInput).toHaveValue(`note: ${FINAL_TRANSCRIPT}`);
    } finally {
      await page.context().close();
    }
  });

  // One press cycle on one page, with the reads of three tests: where the chip sits while the note
  // input is the target, that a streaming partial lands in it and reaches no PTY, and what a release
  // with auto-submit off does. Each step keeps the title of the test it came from. The page stays
  // fresh per test, so the dictation store carries nothing in.
  test('release with auto-submit OFF inserts the final transcript and does not send', async () => {
    test.slow();
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      const noteInput = page.locator('[data-testid="browser-note-input"]');
      await noteInput.click();

      await pressAndHold(page);

      await test.step('the chip sits against the NOTE INPUT, inside the Browser pane', async () => {
        // The chip used to anchor to the focused WINDOW and centre horizontally, and in a split
        // task-detail window the window's centre IS the split seam, so it straddled the divider.
        const chip = page.locator('[data-testid="dictation-live-chip"]');
        await expect(chip).toBeVisible();
        // The note field is the last row of its pane, so below does not fit and
        // the chip flips above it.
        await expect(chip).toHaveAttribute('data-placement', 'above');

        const boxes = await page.evaluate(() => {
          const read = (selector: string) => {
            const element = document.querySelector(selector);
            if (!element) return null;
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return { left, right, top, bottom };
          };
          return {
            chip: read('[data-testid="dictation-live-chip"]'),
            note: read('[data-testid="browser-note-input"]'),
            pane: read('[data-testid="browser-pane"]'),
          };
        });
        if (!boxes.chip || !boxes.note || !boxes.pane) throw new Error('missing box');

        // Clear of the field, so it never covers what is being dictated.
        expect(boxes.chip.bottom).toBeLessThanOrEqual(boxes.note.top);
        // And inside the pane it belongs to, which is the seam bug in one line.
        expect(boxes.chip.left).toBeGreaterThanOrEqual(boxes.pane.left - 1);
        expect(boxes.chip.right).toBeLessThanOrEqual(boxes.pane.right + 1);
      });

      await test.step('a streaming partial lands in the note input, and nothing reaches a PTY', async () => {
        // The red-green case. Before this change `resolveDictationTarget` could only
        // ever return a terminal session id, so the transcript went to the task's
        // shell (or nowhere) while the user watched an empty note field.
        expect(await dictationTargetKind(page)).toBe('input');

        await emitPartial(page, PARTIAL_RAW);

        await expect(noteInput).toHaveValue(PARTIAL_SHOWN);
        expect(await liveWritePayloads(page)).toEqual([]);
      });

      await emitPartial(page, PARTIAL_RAW);
      await expect(noteInput).toHaveValue(PARTIAL_SHOWN);

      await release(page);

      await expect(noteInput).toHaveValue(FINAL_TRANSCRIPT);
      // A fixed budget, not a poll: this asserts a NON-occurrence, and a poll
      // returns on its first success. Send is fully wired in this file (see
      // `openBrowserPane`), so an accidental send would record a capture call
      // rather than fail into the error strip.
      await page.waitForTimeout(500);
      expect(await captureCalls(page)).toEqual([]);
      await expect(page.locator('[data-testid="browser-send-error"]')).not.toBeVisible();
      expect(await liveWritePayloads(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('release with auto-submit ON sends the transcript to the agent', async () => {
    // "The commit behavior works the same in both places": in a terminal,
    // release pastes and presses Enter. Here it writes the field and presses
    // Enter on it, which is what the note input already maps to Send.
    //
    // The assertion is the SEND PAYLOAD, not the field's value, and that is the
    // point. `submit()` dispatches `input` - which only SCHEDULES React's
    // `setNote` - and then dispatches Enter synchronously, while `handleSend` is
    // a callback closed over `note`. If React had not committed in between, Send
    // would fire carrying the PREVIOUS note, empty on a fresh field: the field
    // would still read correctly, the send would still happen, and the user's
    // words would silently never reach the agent. Only the payload separates
    // those.
    //
    // The chip's reads from "the chip reports an input target as a real target, not as no target"
    // ride the same press, between the press and the first partial.
    test.slow();
    const page = await launch({ autoSubmit: true });
    try {
      await openBrowserPane(page);
      const noteInput = page.locator('[data-testid="browser-note-input"]');
      await noteInput.click();

      await pressAndHold(page);

      await test.step('the chip reports an input target as a real target, not as "no target"', async () => {
        // `noTarget` used to be `!targetSessionId`, and an input target has no
        // session behind it - so without the kind, dictating into the note input
        // would have shown "no target" while the words were visibly landing.
        //
        // Assert the kind explicitly: a terminal target ALSO reads "Listening",
        // so without this the copy assertions below would pass even if the note
        // input had never won the resolve.
        expect(await dictationTargetKind(page)).toBe('input');

        const chip = page.locator('[data-testid="dictation-live-chip"]');
        await expect(chip.getByText('Listening', { exact: true })).toBeVisible();
        await expect(chip.getByText('Release to send', { exact: true })).toBeVisible();
        await expect(chip.locator('[data-testid="dictation-recording-dot"]'))
          .toHaveAttribute('data-tone', 'active');
      });

      await emitPartial(page, PARTIAL_RAW);
      await release(page);

      await expect.poll(() => captureCalls(page), { timeout: 5000 }).toHaveLength(1);
      expect((await captureCalls(page))[0].note).toBe(FINAL_TRANSCRIPT);
      // A completed Send clears the field, exactly as it does when the user
      // presses Enter themselves.
      await expect(noteInput).toHaveValue('');
      await expect(page.locator('[data-testid="browser-send-error"]')).not.toBeVisible();
      expect(await liveWritePayloads(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('with focus in a TERMINAL the transcript still goes to the PTY, untouched', async () => {
    // The converse. A change that merely stopped routing to terminals would pass
    // every test above and break the feature for everyone else.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      // Click into the task's own terminal, which lives in the same window.
      const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
      await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
      await terminalTextarea.focus();

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('terminal');

      await emitPartial(page, PARTIAL_RAW);

      await expect.poll(() => liveWritePayloads(page), { timeout: 5000 }).toContain(PARTIAL_SHOWN);
      await expect(page.locator('[data-testid="browser-note-input"]')).toHaveValue('');

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  /**
   * Where the chip SITS. The unit tier pins the placement arithmetic against
   * rects measured from a real window; what it cannot reach is the DOM half -
   * that `resolveDictationAnchor` finds the right elements at all (the input's
   * own node, and the terminal's container via the anchor registry). These are
   * that half.
   *
   * The bug they guard: the chip used to anchor to the focused WINDOW and centre
   * horizontally, and in a split task-detail window the window's centre IS the
   * split seam - so it straddled the divider whichever side was being dictated
   * into, and covered the Browser pane's own controls.
   */
  test('the chip sits inside the TERMINAL pane, never crossing into the Browser pane', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
      await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
      await terminalTextarea.focus();
      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('terminal');

      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip).toBeVisible();

      const boxes = await page.evaluate(() => {
        const read = (element: Element | null) => {
          if (!element) return null;
          const { left, right, top, bottom } = element.getBoundingClientRect();
          return { left, right, top, bottom };
        };
        const dialog = document.querySelector('[data-testid="task-detail-dialog"]');
        return {
          chip: read(document.querySelector('[data-testid="dictation-live-chip"]')),
          terminal: read(dialog?.querySelector('.xterm') ?? null),
          pane: read(document.querySelector('[data-testid="browser-pane"]')),
        };
      });
      if (!boxes.chip || !boxes.terminal || !boxes.pane) throw new Error('missing box');

      // Inside the terminal pane...
      expect(boxes.chip.left).toBeGreaterThanOrEqual(boxes.terminal.left - 1);
      expect(boxes.chip.right).toBeLessThanOrEqual(boxes.terminal.right + 1);
      // ...and therefore never over the Browser pane's controls, which is what
      // the window-centred version did on every single dictation.
      expect(boxes.chip.right).toBeLessThanOrEqual(boxes.pane.left + 1);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  test('the terminal chip does NOT move when the xterm caret does', async () => {
    // The reported bug, in one assertion. The anchor used to be the caret, read
    // off `.xterm-helper-textarea` - which xterm keeps on the caret for IME
    // composition, but only while the cursor is SHOWN. An agent TUI hides it,
    // and with it hidden xterm parks that element elsewhere and then snaps it
    // onto the real caret the moment input arrives, so the chip slid across the
    // pane at the start of every utterance.
    //
    // Moving that element is therefore the sharpest available probe: it is the
    // exact input the old anchor consumed, and the chip must now ignore it.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
      await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
      await terminalTextarea.focus();
      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('terminal');

      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip).toBeVisible();
      const before = await chip.boundingBox();

      const moved = await page.evaluate(() => {
        const dialog = document.querySelector('[data-testid="task-detail-dialog"]');
        const helper = dialog?.querySelector('.xterm-helper-textarea');
        if (!(helper instanceof HTMLElement)) return null;
        const was = helper.getBoundingClientRect();
        // Sized as well as moved: the old anchor ignored a zero-area caret and
        // fell through to the pane, so a move alone would prove nothing.
        helper.style.top = '4px';
        helper.style.left = '4px';
        helper.style.width = '7px';
        helper.style.height = '17px';
        const now = helper.getBoundingClientRect();
        return {
          was: { top: was.top, width: was.width, height: was.height },
          now: { top: now.top, width: now.width, height: now.height },
        };
      });
      if (!moved) throw new Error('no helper textarea');
      // The probe has to land a rect the old anchor would have USED, or it
      // proves nothing: a real position and a real area.
      expect(moved.now.top).not.toBe(moved.was.top);
      expect(moved.now.width).toBeGreaterThan(0);
      expect(moved.now.height).toBeGreaterThan(0);

      // Two animation frames, so the chip's rAF loop has had every chance to
      // react before we claim it did not.
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));

      const after = await chip.boundingBox();
      expect(after).toEqual(before);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  /**
   * The auto-submit paste window.
   *
   * A terminal auto-submit is not instant: `terminal-submit.ts` waits for the
   * TUI to settle rather than sleeping a fixed amount, so it is fast on an idle
   * machine and patient on a loaded one - measured at 2.1 SECONDS of in-flight
   * paste on a busy box. Dictation has to refuse a press during that window,
   * because fresh bytes would split the bracketed paste.
   *
   * The bug was the shape of that refusal: one global boolean, checked before
   * the target was even resolved, applied to every possible destination and said
   * nothing. Push-to-talk simply went dead for a couple of seconds after each
   * terminal dictation, which is how it was reported - "works sometimes, seems
   * to need a reset". Captured live: two consecutive presses logged
   * `startDictation {active:false, submitting:true}` and did nothing at all.
   */
  test('a terminal paste still landing does not block dictation ELSEWHERE', async () => {
    const page = await launch({ autoSubmit: true });
    try {
      await openBrowserPane(page);
      // Hold the paste open, so the in-flight window is observable at all. The
      // mock otherwise resolves instantly and this whole class of bug is
      // invisible to the test tier.
      await page.evaluate(() => window.electronAPI.dictation.__blockSubmit());

      const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
      await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
      await terminalTextarea.focus();
      await pressAndHold(page);
      await release(page);
      await expect
        .poll(() => page.evaluate(() => window.electronAPI.dictation.__submits.length), { timeout: 10000 })
        .toBe(1);

      // THE REGRESSION. The note input cannot corrupt a PTY's bracketed paste,
      // so a paste into the terminal is none of its business.
      await page.locator('[data-testid="browser-note-input"]').click();
      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');
      await release(page);

      await page.evaluate(() => window.electronAPI.dictation.__releaseSubmit());
    } finally {
      await page.context().close();
    }
  });

  test('a press into the SAME terminal is refused in WORDS, not silently', async () => {
    // Where the guard is legitimate, it still has to say so. A button that does
    // nothing for two seconds reads as broken, not as busy.
    const page = await launch({ autoSubmit: true });
    try {
      await openBrowserPane(page);
      await page.evaluate(() => window.electronAPI.dictation.__blockSubmit());

      const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
      await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
      await terminalTextarea.focus();
      await pressAndHold(page);
      await release(page);
      await expect
        .poll(() => page.evaluate(() => window.electronAPI.dictation.__submits.length), { timeout: 10000 })
        .toBe(1);

      await terminalTextarea.focus();
      await holdOnly(page);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('busy');
      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip).toBeVisible();
      await expect(chip).toContainText('Still sending the last one');
      // No second capture was started, so nothing was recorded into the paste.
      expect(await page.evaluate(() => window.electronAPI.dictation.__startCalls.length)).toBe(1);
      await release(page);

      // And it clears itself, because no release will ever end a refusal.
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      await page.evaluate(() => window.electronAPI.dictation.__releaseSubmit());
    } finally {
      await page.context().close();
    }
  });

  test('works in an ORDINARY app field that nothing opted in - the board search box', async () => {
    // The whole point of allow-by-default. This field is nowhere near the
    // Browser pane, carries no marker, and nobody wired it up: dictation works
    // there because the user can type there. Under the original opt-in rule it
    // silently did nothing, which is the failure mode that made the marker the
    // wrong default.
    const page = await launch({ autoSubmit: false });
    try {
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');

      await emitPartial(page, PARTIAL_RAW);
      await expect(search).toHaveValue(PARTIAL_SHOWN);

      await release(page);
      await expect(search).toHaveValue(FINAL_TRANSCRIPT);
      // Still nothing routed to a PTY, even with running sessions on the board.
      expect(await liveWritePayloads(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  /**
   * Which committed finals are recased.
   *
   * `toPreviewCase` lowercases text that has no lowercase letter and no sentence
   * punctuation, then capitalizes its first letter. That is right for the
   * Zipformer, which writes all caps, and wrong for a model that cases its own
   * text: a bare "GPU" from Nemotron was typed "Gpu". Main now says through
   * `dictation.start`'s `sentenceCaseFinal` whether the live model writes all
   * caps, and the hook recases a final only when it is true. It stays true with
   * a refinement model behind the Zipformer, because the engine falls back to
   * the live text when the refinement is late, so a refined final has to pass
   * the shape guard unchanged.
   *
   * The two release tests stream NO partial on purpose. A partial of the same
   * words is recased for the preview whatever the flag says, so with one the
   * field would already read "Fix the spacing" before release and the assertion
   * could not tell a recased final from a final left alone.
   */
  test('a final from an all-caps live model is sentence-cased when main asks for it', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await setMockFinal(page, { sentenceCaseFinal: true, stopText: ALL_CAPS_FINAL });
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');
      await release(page);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      await expect(search).toHaveValue(ALL_CAPS_FINAL_SENTENCE_CASED);
    } finally {
      await page.context().close();
    }
  });

  test('a final another model cased itself is typed as written, so an acronym stays one', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await setMockFinal(page, { sentenceCaseFinal: false, stopText: ACRONYM_FINAL });
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');
      await release(page);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      await expect(search).toHaveValue(ACRONYM_FINAL);
    } finally {
      await page.context().close();
    }
  });

  // Trimmed (test-suite audit): "a refined final behind an all-caps live model
  // is typed as written" is toPreviewCase's keep-punctuated-text cases in
  // tests/unit/dictation-preview-case.test.ts; the final path calls the same
  // function, and the test above proves it is wired in.
  test('a pushed final is recased only when main asks for it', async () => {
    // The `onFinal` push is the second place a final is committed from. It lands
    // in the store's `finalText`, which the popup's Send button commits, so the
    // store is what is read here. Pushed mid-recording, so release has not yet
    // replaced `finalText` with `stop`'s result.
    const page = await launch({ autoSubmit: false });
    try {
      await setMockFinal(page, { sentenceCaseFinal: true, stopText: ALL_CAPS_FINAL });
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      await emitFinal(page, ALL_CAPS_FINAL);
      await expect.poll(() => dictationFinalText(page), { timeout: 5000 }).toBe(ALL_CAPS_FINAL_SENTENCE_CASED);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  test('a pushed final another model cased itself is stored as written', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await setMockFinal(page, { sentenceCaseFinal: false, stopText: ACRONYM_FINAL });
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      await emitFinal(page, ACRONYM_FINAL);
      await expect.poll(() => dictationFinalText(page), { timeout: 5000 }).toBe(ACRONYM_FINAL);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  test('the saved Mode rides dictation.start with the press', async () => {
    // Main resolves a Balanced or Light user's models from `mode`. If the press
    // stopped sending it, main would resolve them to the machine's default preset.
    const page = await launch({ autoSubmit: false, mode: 'balanced' });
    try {
      const search = page.locator('input[placeholder="Search board..."]');
      await search.click();

      await pressAndHold(page);
      await expect
        .poll(() => page.evaluate(() => window.electronAPI.dictation.__startCalls.length))
        .toBe(1);
      expect(await page.evaluate(() => window.electronAPI.dictation.__startCalls[0]))
        .toMatchObject({ mode: 'balanced', engineMode: 'auto', language: 'en' });

      await release(page);
      await expect(search).toHaveValue(FINAL_TRANSCRIPT);
    } finally {
      await page.context().close();
    }
  });

  test('a MULTI-FIELD form never auto-submits, even with the setting on', async () => {
    // Auto-submit means pressing Enter, and in a multi-field form Enter commits
    // EVERY field. Dictating a title into the New Task dialog would otherwise
    // create the task the instant the user let go of the key, with the rest of
    // the form still empty. The text still lands; only the commit is withheld.
    const page = await launch({ autoSubmit: true });
    try {
      await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('[data-testid="swimlane-add-task"]').first().click();
      const dialog = page.locator('[data-testid="new-task-dialog"]');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });

      const title = dialog.locator('input[type="text"]').first();
      await title.click();

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');
      // The chip must not promise a send it will refuse to perform.
      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip.getByText('Release to insert', { exact: true })).toBeVisible();
      await expect(chip.getByText('Release to send', { exact: true })).toHaveCount(0);

      await emitPartial(page, PARTIAL_RAW);
      await expect(title).toHaveValue(PARTIAL_SHOWN);

      await release(page);

      // The transcript landed...
      await expect(title).toHaveValue(FINAL_TRANSCRIPT);
      // ...and the dialog is still open, because Enter was never pressed. A
      // fixed budget, not a poll: this is a non-occurrence.
      await page.waitForTimeout(600);
      await expect(dialog).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  /**
   * The guest mouse-button channel.
   *
   * A Browser pane's guest is an out-of-process frame and consumes the mouse
   * outright: measured on a live guest, one real back-button press produced 31
   * events inside the page and ZERO on the host window. So while the page has
   * focus there is NO DOM event to simulate - push-to-talk and back-navigation
   * both live on that button and both were simply dead there. Main forwards the
   * presses over `browser:guestMouseButton` instead, and these drive that push
   * directly because it is the only path that exists.
   *
   * `at` is supplied explicitly so a hold can be modelled without waiting: it is
   * MAIN's clock, and the renderer measures tap-vs-hold from it precisely
   * because its own clock is congested by the work a press starts.
   */
  test('a guest HOLD on the back button starts dictation and does not navigate', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      // Navigable in both directions, so a bug that mis-fired the tap path on
      // a hold would have somewhere real to go rather than silently no-op'ing
      // against a stub that always refuses.
      await setGuestNavigable(page, true, true);
      // The pane must be the active navigation target, or a tap would have
      // nowhere to go and the hold/tap distinction would be untestable.
      await page.locator('[data-testid="browser-note-input"]').click();

      const pressedAt = Date.now();
      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', at);
      }, pressedAt);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');

      // Release well past the tap threshold: a hold dictates, never navigates.
      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', at);
      }, pressedAt + 1500);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      // The EFFECT, not just the end status: `status === 'idle'` is also what
      // a plain `finalizeOnRelease()` lands on, so without this a hold and a
      // tap are indistinguishable from here - the whole point of the split.
      expect(await navigationCalls(page)).toEqual([]);
      expect(await holdEnds(page)).toEqual(['guest-up']);
    } finally {
      await page.context().close();
    }
  });

  test('a guest TAP on the back button never leaves dictation recording', async () => {
    // The tap is the navigation gesture. What matters here is the half that is
    // observable without a real guest history: the optimistically-started
    // dictation is cancelled rather than left holding the microphone open.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await page.locator('[data-testid="browser-note-input"]').click();

      const pressedAt = Date.now();
      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', at);
      }, pressedAt);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');

      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', at);
      }, pressedAt + 40);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      // The EFFECT of the tap: it actually navigated, exactly once. Before
      // the webview's navigation methods were stubbed, `canGoBack()` always
      // threw into the pane's try/catch and returned false, so this call
      // never fired and a deleted tap-navigates feature would have left this
      // test (and the HOLD test above) equally green.
      expect(await navigationCalls(page)).toEqual(['goBack']);
    } finally {
      await page.context().close();
    }
  });

  test('a guest release with no matching press cannot strand the microphone', async () => {
    // Main synthesises a release from `mouseLeave`, because a press whose
    // pointer left the webview reported its DOWN and never an UP - measured on a
    // live guest. Without that, dictation would record forever. An unmatched
    // release must therefore be harmless rather than throwing or hanging.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.evaluate(() => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', Date.now());
      });
      await page.waitForTimeout(400);
      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('a guest press while recording finishes the hold, and its tap does not navigate', async () => {
    // A hold whose release never arrived: the next press has to end it. A quick
    // release of that press is the shape of a navigation tap, and it must not
    // cancel the words and move the page.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await page.locator('[data-testid="browser-note-input"]').click();

      const pressedAt = Date.now();
      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', at);
      }, pressedAt);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');

      await page.evaluate((at) => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', at);
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', at + 40);
      }, pressedAt + 5000);

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      expect(await navigationCalls(page)).toEqual([]);
      // One start, ended by the second press, and the trailing up added nothing.
      expect(await page.evaluate(() => window.electronAPI.dictation.__startCalls.length)).toBe(1);
      expect(await holdTraces(page)).toEqual([
        { phase: 'press', reason: null },
        { phase: 'end', reason: 'guest-second-press' },
      ]);
      await expect(page.locator('[data-testid="browser-note-input"]')).toHaveValue('This is a test of dictation.');
    } finally {
      await page.context().close();
    }
  });

  test('a window press while recording finishes the hold, and its tap does not navigate', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await page.locator('[data-testid="browser-note-input"]').click();

      const backButton = (type: 'pointerdown' | 'pointerup'): Promise<void> => backPointer(page, type);
      await backButton('pointerdown');
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');

      await backButton('pointerdown');
      await backButton('pointerup');

      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      expect(await navigationCalls(page)).toEqual([]);
      await expect(page.locator('[data-testid="browser-note-input"]')).toHaveValue('This is a test of dictation.');
    } finally {
      await page.context().close();
    }
  });

  test('a release during the guest probe cancels the session it started', async () => {
    // The chip must not sit on Listening with nothing left to end it.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await focusGuestWebview(page);
      await page.evaluate(() => {
        const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as
          { executeJavaScript: (script: string) => Promise<unknown>; __releaseProbe?: () => void };
        const original = webview.executeJavaScript;
        webview.executeJavaScript = async (script: string) => {
          await new Promise<void>((resolve) => { webview.__releaseProbe = resolve; });
          return original(script);
        };
      });

      await page.evaluate(() => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', Date.now());
      });
      await expect.poll(() => page.evaluate(() => {
        const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as { __releaseProbe?: () => void };
        return typeof webview.__releaseProbe;
      }), { timeout: 10000 }).toBe('function');

      await page.evaluate(() => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'up', Date.now() + 1000);
        const webview = document.querySelector('[data-testid="browser-webview"]') as unknown as { __releaseProbe?: () => void };
        webview.__releaseProbe?.();
      });

      await expect.poll(() => page.evaluate(() =>
        (window.electronAPI.dictation as unknown as { __cancelCalls: string[] }).__cancelCalls), { timeout: 10000 })
        .toEqual(['mock-dictation-1']);
      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('a hold whose release was missed recovers on a move, and does not navigate', async () => {
    // A missed release is not a tap, however quickly it is noticed: the move that
    // ends it has no button of its own to have lifted. Back to back with the press
    // so it lands inside the tap window, where a wrong reading would navigate.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await page.locator('[data-testid="browser-note-input"]').click();
      const cdp = await page.context().newCDPSession(page);
      const point = await paneCenter(page);
      await cdpMouse(cdp, point, 'mouseMoved', 'none', 0);
      await cdpMouse(cdp, point, 'mousePressed', 'back', 8);
      await cdpMouse(cdp, point, 'mouseMoved', 'none', 0);

      await expect.poll(() => holdEnds(page), { timeout: 10000 }).toEqual(['missed-release']);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      expect(await navigationCalls(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('a quick Back tap with Left held, Back lifted first, navigates the pane', async () => {
    // Back lifting while Left stays down arrives as a pointermove, not a pointerup.
    // It is still the bound button's own lift, so a quick one is a tap.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await page.locator('[data-testid="browser-note-input"]').click();
      const cdp = await page.context().newCDPSession(page);
      const point = await paneCenter(page);
      await cdpMouse(cdp, point, 'mouseMoved', 'none', 0);
      await cdpMouseBurst(cdp, point, [
        { type: 'mousePressed', button: 'back', buttons: 8 },
        { type: 'mousePressed', button: 'left', buttons: 9 },
        { type: 'mouseReleased', button: 'back', buttons: 1 },
      ]);

      await expect.poll(() => navigationCalls(page), { timeout: 10000 }).toEqual(['goBack']);
      expect(await holdEnds(page)).toEqual(['navigation-tap']);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      await cdpMouse(cdp, point, 'mouseReleased', 'left', 0);
    } finally {
      await page.context().close();
    }
  });

  test('a stroke drawn during a Back hold becomes an annotation, and Back alone draws nothing', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      const box = await page.locator('[data-testid="browser-overlay"]').boundingBox();
      if (!box) throw new Error('no drawing canvas');
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const cdp = await page.context().newCDPSession(page);
      const send = (type: CdpMouseType, button: CdpMouseButton, buttons: number, offset: number): Promise<unknown> =>
        cdpMouse(cdp, { x: x + offset, y: y + offset }, type, button, buttons);
      const inkedPixels = (): Promise<number> => page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="browser-overlay"]') as HTMLCanvasElement;
        const context = canvas.getContext('2d');
        if (!context) return 0;
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        let inked = 0;
        for (let index = 3; index < data.length; index += 4) if (data[index] > 0) inked += 1;
        return inked;
      });

      await send('mouseMoved', 'none', 0, 0);
      await send('mousePressed', 'back', 8, 0);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await inkedPixels()).toBe(0);

      await send('mousePressed', 'left', 9, 0);
      await send('mouseMoved', 'none', 9, 40);
      await send('mouseMoved', 'none', 9, 80);
      await send('mouseReleased', 'left', 8, 80);
      // The finished stroke is annotation 1's drawing; the page draws it from here.
      const drawings = page.locator('[data-testid="annotation-items-1"]');
      await expect(drawings).toHaveText('1');

      // The canvas lets the stroke go once the page layer has it.
      await expect.poll(inkedPixels).toBe(0);

      // The stroke ended with Back still down, so this move adds nothing to it.
      await send('mouseMoved', 'none', 8, 20);
      expect(await dictationStatus(page)).toBe('recording');
      expect(await inkedPixels()).toBe(0);
      await expect(page.locator('[data-testid="annotation-row-2"]')).toHaveCount(0);
      await expect(drawings).toHaveText('1');

      await send('mouseReleased', 'back', 0, 20);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  /**
   * Drawing holds focus on the note, so what the user says while annotating goes
   * with the strokes. A press on the window's chrome focuses the terminal, and the
   * canvas used to count as chrome: the first stroke after a Send took focus there,
   * and the next hold went to the agent as a plain message with the strokes left
   * behind. These drive a real press, because only that reaches `WindowFrame`.
   */
  async function focusTerminal(page: Page): Promise<void> {
    const terminalTextarea = page.locator('[data-testid="task-detail-dialog"] .xterm-helper-textarea').first();
    await terminalTextarea.waitFor({ state: 'attached', timeout: 10000 });
    await terminalTextarea.focus();
  }

  async function strokeOnCanvas(page: Page): Promise<void> {
    const box = await page.locator('[data-testid="browser-overlay"]').boundingBox();
    if (!box) throw new Error('no drawing canvas');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 40);
    await page.mouse.up();
  }

  test('a stroke puts focus on the note, and a hold then dictates into it', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      const note = page.locator('[data-testid="browser-note-input"]');
      await expect(note).toBeFocused();

      await focusTerminal(page);
      await strokeOnCanvas(page);
      // The stroke made annotation 1, and its note took the single row's place.
      const annotationNote = page.locator('[data-testid="annotation-note-1"]');
      await expect(annotationNote).toBeFocused();

      await backPointer(page, 'pointerdown');
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await dictationTargetKind(page)).toBe('input');

      await emitPartial(page, PARTIAL_RAW);
      await expect(annotationNote).toHaveValue(PARTIAL_SHOWN);
      expect(await liveWritePayloads(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('the floating bar keeps focus on the note while Mark is on, and its clicks still land', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      await strokeOnCanvas(page);
      await expect(page.locator('[data-testid="annotation-note-1"]')).toBeFocused();

      await page.locator('[data-testid="annotation-undo"]').click();
      await expect(page.locator('[data-testid="annotation-row-1"]')).toHaveCount(0);
      // Mark is still on, so the single row that came back takes the focus.
      await expect(page.locator('[data-testid="browser-note-input"]')).toBeFocused();
    } finally {
      await page.context().close();
    }
  });

  test('a click into the terminal still wins over Mark, so a hold goes there', async () => {
    // The converse. The note holds focus for a drawing, but a person who clicks
    // the terminal has said where they are working.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      await focusTerminal(page);

      await backPointer(page, 'pointerdown');
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await dictationTargetKind(page)).toBe('terminal');
    } finally {
      await page.context().close();
    }
  });

  test('a hold that started in the terminal moves to the note when the drawing starts', async () => {
    // Speak first, then draw: the words belong with the strokes. The live text
    // the terminal already took is erased there.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      const canvasBox = await page.locator('[data-testid="browser-overlay"]').boundingBox();
      const toggleBox = await page.locator('[data-testid="browser-inspect-toggle"]').boundingBox();
      if (!canvasBox || !toggleBox) throw new Error('no drawing canvas or Mark button');
      const canvas = { x: canvasBox.x + canvasBox.width / 2, y: canvasBox.y + canvasBox.height / 2 };
      const toggle = { x: toggleBox.x + toggleBox.width / 2, y: toggleBox.y + toggleBox.height / 2 };
      const cdp = await page.context().newCDPSession(page);
      const send = (type: CdpMouseType, button: CdpMouseButton, buttons: number, at: { x: number; y: number }): Promise<unknown> =>
        cdpMouse(cdp, at, type, button, buttons);
      await send('mouseMoved', 'none', 0, toggle);
      await focusTerminal(page);

      await send('mousePressed', 'back', 8, toggle);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await dictationTargetKind(page)).toBe('terminal');
      await emitPartial(page, PARTIAL_RAW);
      await expect.poll(() => liveWritePayloads(page), { timeout: 5000 }).toContain(PARTIAL_SHOWN);

      // Click Mark with Back held, the gesture as it was reported.
      await send('mousePressed', 'left', 9, toggle);
      await send('mouseReleased', 'left', 8, toggle);
      const note = page.locator('[data-testid="browser-note-input"]');
      await expect(note).toBeFocused();
      expect(await dictationStatus(page)).toBe('recording');
      expect(await dictationTargetKind(page)).toBe('input');
      await expect(note).toHaveValue(PARTIAL_SHOWN);
      const payloads = await liveWritePayloads(page);
      expect(payloads[payloads.length - 1]).toBe('\x7f'.repeat(PARTIAL_SHOWN.length));

      // A stroke with the hold still on keeps it in the note.
      await send('mouseMoved', 'none', 8, canvas);
      await send('mousePressed', 'left', 9, canvas);
      await send('mouseMoved', 'none', 9, { x: canvas.x + 40, y: canvas.y + 40 });
      await send('mouseReleased', 'left', 8, { x: canvas.x + 40, y: canvas.y + 40 });
      // The stroke made annotation 1: the hold followed the note into it, and
      // its words were neither carried as typed text nor written twice.
      const annotationNote = page.locator('[data-testid="annotation-note-1"]');
      await expect(annotationNote).toBeFocused();
      expect(await dictationTargetKind(page)).toBe('input');
      await expect(annotationNote).toHaveValue(PARTIAL_SHOWN);

      await send('mouseReleased', 'back', 0, { x: canvas.x + 40, y: canvas.y + 40 });
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      await expect(annotationNote).toHaveValue('This is a test of dictation.');
    } finally {
      await page.context().close();
    }
  });

  test('a stroke during a hold moves it from the terminal to the note', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      await focusTerminal(page);
      const box = await page.locator('[data-testid="browser-overlay"]').boundingBox();
      if (!box) throw new Error('no drawing canvas');
      const cdp = await page.context().newCDPSession(page);
      const send = (type: CdpMouseType, button: CdpMouseButton, buttons: number, offset: number): Promise<unknown> =>
        cdpMouse(cdp, { x: box.x + box.width / 2 + offset, y: box.y + box.height / 2 + offset }, type, button, buttons);
      await send('mouseMoved', 'none', 0, 0);
      await send('mousePressed', 'back', 8, 0);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await dictationTargetKind(page)).toBe('terminal');

      await send('mousePressed', 'left', 9, 0);
      await send('mouseMoved', 'none', 9, 40);
      await send('mouseReleased', 'left', 8, 40);
      expect(await dictationTargetKind(page)).toBe('input');
      await emitPartial(page, PARTIAL_RAW);
      await expect(page.locator('[data-testid="annotation-note-1"]')).toHaveValue(PARTIAL_SHOWN);

      await send('mouseReleased', 'back', 0, 40);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('the Mark shortcut turns Mark off from the note it put focus on', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      const note = page.locator('[data-testid="browser-note-input"]');
      await expect(note).toBeFocused();

      await page.keyboard.press('Control+Shift+C');
      await expect(page.locator('[data-testid="browser-overlay"]')).toHaveCSS('pointer-events', 'none');
    } finally {
      await page.context().close();
    }
  });

  test('a start overtaken by a second press cancels its own engine session and starts no capture', async () => {
    // Press, release while `dictation.start` is still pending (the store has no
    // session yet, so the release resets at once), press again before the first
    // start resolves. The first start used to resume, find the hold active again,
    // and begin recording and capturing for its own engine session as well.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      await page.locator('[data-testid="browser-note-input"]').click();
      await page.evaluate(() => {
        (window.electronAPI.dictation as unknown as { __holdStarts: () => void }).__holdStarts();
      });
      const heldStartCount = (): Promise<number> => page.evaluate(() =>
        (window.electronAPI.dictation as unknown as { __heldStarts: unknown[] }).__heldStarts.length);
      const releaseStart = (index: number, sessionId: string): Promise<void> => page.evaluate(
        ({ startIndex, id }) => {
          (window.electronAPI.dictation as unknown as { __releaseStart: (index: number, id: string) => void })
            .__releaseStart(startIndex, id);
        },
        { startIndex: index, id: sessionId },
      );

      await holdOnly(page);
      await expect.poll(heldStartCount, { timeout: 10000 }).toBe(1);
      await release(page);
      await holdOnly(page);
      await expect.poll(heldStartCount, { timeout: 10000 }).toBe(2);

      await releaseStart(0, 'first-start');
      await expect.poll(() => page.evaluate(() =>
        (window.electronAPI.dictation as unknown as { __cancelCalls: string[] }).__cancelCalls), { timeout: 10000 })
        .toEqual(['first-start']);
      // The superseded start touched nothing else: no recording yet.
      expect(await dictationStatus(page)).not.toBe('recording');

      await releaseStart(1, 'second-start');
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores?: { dictation: { getState: () => { dictationSessionId: string | null } } };
        }).__zustandStores;
        return stores?.dictation.getState().dictationSessionId ?? null;
      })).toBe('second-start');
      // Only the live press's session was ever cancelled.
      expect(await page.evaluate(() =>
        (window.electronAPI.dictation as unknown as { __cancelCalls: string[] }).__cancelCalls)).toEqual(['first-start']);

      await release(page);
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('a refused hold does not move to the note when Mark starts a stroke', async () => {
    // A hold begun in a password field writes nowhere. Turning Mark on and
    // stroking asks the hold to move to the note, and it has to stay refused.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      await setGuestProbeResult(page, {
        eligible: false,
        reason: 'password',
        rect: { left: 40, top: 40, width: 200, height: 24 },
      });
      await focusGuestWebview(page);
      await pressAndHold(page);
      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip.getByText('Dictation is off in password fields', { exact: true })).toBeVisible();

      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      const note = page.locator('[data-testid="browser-note-input"]');
      // Mark put focus on the note, which is what asks the hold to move.
      await expect(note).toBeFocused();
      await strokeOnCanvas(page);
      const annotationNote = page.locator('[data-testid="annotation-note-1"]');
      await expect(annotationNote).toBeVisible();

      await emitPartial(page, PARTIAL_RAW);
      // A fixed budget: nothing becomes true to poll for when a refusal holds.
      await page.waitForTimeout(500);
      await expect(annotationNote).toHaveValue('');
      expect(await dictationTargetKind(page)).not.toBe('input');
      expect(await liveWritePayloads(page)).toEqual([]);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  test('clicking into the note while Mark is on still places the caret there', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      const note = page.locator('[data-testid="browser-note-input"]');
      await note.fill('abcdefghij');
      await page.locator('[data-testid="browser-inspect-toggle"]').click();
      await expect(note).toBeFocused();

      const box = await note.boundingBox();
      if (!box) throw new Error('no note input');
      // The left edge of the input, where the first character sits.
      await page.mouse.click(box.x + 4, box.y + box.height / 2);
      await page.keyboard.type('X');
      await expect(note).toHaveValue('Xabcdefghij');
    } finally {
      await page.context().close();
    }
  });

  test('a guest back press is IGNORED when push-to-talk is bound to a key', async () => {
    // The gate that keeps the button honest: someone who rebound dictation to a
    // keyboard combo must not have the back button start recording at them. This
    // page uses the file's default keyboard binding, so the same push that
    // starts dictation above must do nothing here.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      await page.evaluate(() => {
        window.__mockBrowser?.emitGuestMouseButton(4242, 'back', 'down', Date.now());
      });
      // A fixed budget, not a poll: this asserts a non-occurrence.
      await page.waitForTimeout(600);
      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('rebinding push-to-talk to Mouse:Forward starts dictation without also navigating', async () => {
    // `Mouse:Forward` is a first-class rebindable token, and the window-level
    // navigation pointerdown listener (`useBrowserMouseNavigation`) and
    // useKeybinding's press handler both sit on `window` in the capture phase,
    // where `stopPropagation` does not stop a sibling listener on the SAME node.
    // Without the shared `pushToTalkMouseButtons` gate, a user who rebound
    // push-to-talk to Forward got BOTH on every press: dictation started AND the
    // pane navigated forward out from under it.
    //
    // No release is dispatched here on purpose: the bug is a PRESS-time
    // double-fire, and a release would additionally exercise the legitimate
    // tap-navigate mechanism (covered by the guest HOLD/TAP tests above),
    // which calls `goForward` through a different, correct path and would
    // defeat this assertion.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Forward' });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, false, true);
      // The pane must be the active navigation target, or the old bug's
      // `goForward` call would have had nowhere to land and this would pass
      // for the wrong reason.
      await page.locator('[data-testid="browser-note-input"]').click();

      // Dispatched on `document.body`, not `window`, so `event.target` is a
      // real Node - both window-level listeners see it either way, since the
      // CAPTURE phase always travels window-down-to-target regardless of
      // `bubbles`, but an event targeted at `window` itself makes an
      // unrelated capture-phase `when` predicate elsewhere in the app throw
      // on `.contains(window)`, which a real mouse press could never do.
      await page.evaluate(() => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', {
          button: 4,
          buttons: 16,
          bubbles: true,
          cancelable: true,
        }));
      });

      // Positive control: the press was recognized as push-to-talk at all, so
      // a dispatch that was silently swallowed could not make this pass for
      // free.
      await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
      expect(await navigationCalls(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('with dictation off, mouse back and forward still navigate the pane', async () => {
    // Every navigation path for these buttons used to sit inside useDictation
    // behind the dictation setting, so with dictation off neither button did
    // anything. Push-to-talk stays bound to Mouse:Back: off, it holds nothing.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back', dictationEnabled: false });
    const guestId = 4343;
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await attachGuest(page, guestId);

      await test.step('a guest tap navigates, found by the guest that sent it', async () => {
        // Pointer off the pane and focus out of it, so only the event's guest id
        // can name the pane.
        await page.mouse.move(1, 1);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.evaluate((guestWebContentsId) => {
          const at = Date.now();
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'down', at);
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'up', at + 40);
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'forward', 'down', at + 100);
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'forward', 'up', at + 140);
        }, guestId);
        await expect.poll(() => navigationCalls(page), { timeout: 10000 }).toEqual(['goBack', 'goForward']);
      });

      await test.step('a window press over the pane navigates', async () => {
        const center = await paneCenter(page);
        await page.mouse.move(center.x, center.y);
        await page.evaluate(() => {
          for (const [button, buttons] of [[3, 8], [4, 16]]) {
            document.body.dispatchEvent(new PointerEvent('pointerdown', {
              button, buttons, pointerType: 'mouse', bubbles: true, cancelable: true,
            }));
          }
        });
        await expect.poll(() => navigationCalls(page), { timeout: 10000 })
          .toEqual(['goBack', 'goForward', 'goBack', 'goForward']);
      });

      await test.step('with no page to go to, a tap does nothing', async () => {
        await setGuestNavigable(page, false, false);
        // Both paths run synchronously inside this evaluate, so the read after
        // it is already the final answer.
        await page.evaluate((guestWebContentsId) => {
          const at = Date.now();
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'down', at);
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'up', at + 40);
          document.body.dispatchEvent(new PointerEvent('pointerdown', {
            button: 3, buttons: 8, pointerType: 'mouse', bubbles: true, cancelable: true,
          }));
        }, guestId);
        expect(await navigationCalls(page)).toEqual(['goBack', 'goForward', 'goBack', 'goForward']);
      });

      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('with dictation on and push-to-talk on Mouse:Back, forward navigates and a back tap navigates by guest id', async () => {
    // The most common real setup. Forward is not held by push-to-talk, so
    // useBrowserMouseNavigation owns it and useDictation ignores it. Back is
    // held, so useDictation starts dictation on the press and, on a short release,
    // cancels it and navigates, finding the pane by the guest id the event names.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back' });
    const guestId = 4545;
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      await attachGuest(page, guestId);

      await test.step('a guest forward tap navigates once and leaves dictation idle', async () => {
        await page.mouse.move(1, 1);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.evaluate((guestWebContentsId) => {
          const at = Date.now();
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'forward', 'down', at);
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'forward', 'up', at + 40);
        }, guestId);
        await expect.poll(() => navigationCalls(page), { timeout: 10000 }).toEqual(['goForward']);
        expect(await dictationStatus(page)).toBe('idle');
      });

      await test.step('a window forward press over the pane navigates once more', async () => {
        const center = await paneCenter(page);
        await page.mouse.move(center.x, center.y);
        await page.evaluate(() => {
          document.body.dispatchEvent(new PointerEvent('pointerdown', {
            button: 4, buttons: 16, pointerType: 'mouse', bubbles: true, cancelable: true,
          }));
        });
        await expect.poll(() => navigationCalls(page), { timeout: 10000 })
          .toEqual(['goForward', 'goForward']);
      });

      await test.step('a guest back tap starts dictation, then navigates back by guest id', async () => {
        // Pointer and focus off the pane: only the event's guest id can name it.
        await page.mouse.move(1, 1);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        const pressedAt = Date.now();
        await page.evaluate(({ guestWebContentsId, at }) => {
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'down', at);
        }, { guestWebContentsId: guestId, at: pressedAt });
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
        await page.evaluate(({ guestWebContentsId, at }) => {
          window.__mockBrowser?.emitGuestMouseButton(guestWebContentsId, 'back', 'up', at);
        }, { guestWebContentsId: guestId, at: pressedAt + 40 });
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
        expect(await navigationCalls(page)).toEqual(['goForward', 'goForward', 'goBack']);
      });
    } finally {
      await page.context().close();
    }
  });

  test('while a hotkey rebind capture is open, a back or forward press does not navigate the active pane', async () => {
    // useBrowserMouseNavigation listens on window in the capture phase and stops
    // propagation on a press it navigates. Without its rebind guard, that press
    // never reaches the Hotkeys capture widget on document, so Mouse:Back and
    // Mouse:Forward could not be recorded while a pane was hovered or focused.
    const page = await launch({ autoSubmit: false, hotkey: 'Alt+Shift+Q', dictationEnabled: false });
    try {
      await openBrowserPane(page);
      await setGuestNavigable(page, true, true);
      // Mark the pane hovered without moving the real pointer: the settings panel
      // opened below covers it, so a real hover would not hold.
      await page.evaluate(() => {
        document.querySelector('[data-testid="browser-pane"]')
          ?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }));
      });
      const pressNavigationButtons = (): Promise<void> => page.evaluate(() => {
        for (const [button, buttons] of [[3, 8], [4, 16]]) {
          document.body.dispatchEvent(new PointerEvent('pointerdown', {
            button, buttons, pointerType: 'mouse', bubbles: true, cancelable: true,
          }));
        }
      });

      await test.step('control: with no capture open, the active pane navigates', async () => {
        await pressNavigationButtons();
        expect(await navigationCalls(page)).toEqual(['goBack', 'goForward']);
      });

      await test.step('with a capture open, neither press navigates', async () => {
        await page.locator('[data-testid="settings-button"]').click();
        await page.getByRole('button', { name: 'Hotkeys', exact: true }).click();
        await page.getByTestId('hotkey-row-view.toggleSidebar').getByTestId('key-capture-input').click();
        await page.getByTestId('key-capture-box').waitFor({ state: 'visible', timeout: 5000 });
        await page.evaluate(() => {
          document.querySelector('[data-testid="browser-pane"]')
            ?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }));
        });
        await pressNavigationButtons();
        // Both presses ran synchronously inside the evaluate, so this is final.
        expect(await navigationCalls(page)).toEqual(['goBack', 'goForward']);
      });
    } finally {
      await page.context().close();
    }
  });

  test('dictates into a CONTENTEDITABLE, replacing revisions in place', async () => {
    // Rich-text hosts take a different write route entirely: no `.value`, so the
    // native-setter trick does nothing and the text goes in via Selection +
    // `execCommand('insertText')` - the route a real keystroke takes, which is
    // what makes it fire real input events and land in the undo stack. None of
    // that is unit-testable, so it is pinned here against a real one.
    //
    // Kangentic renders no contenteditable today (checked: every occurrence in
    // the renderer is a defensive selector list), so the surface that matters is
    // a rich-text editor inside someone's dev page. One is injected here rather
    // than pretending an app surface exists.
    const page = await launch({ autoSubmit: true });
    try {
      await page.evaluate(() => {
        const editor = document.createElement('div');
        editor.id = 'rich-text-probe';
        editor.contentEditable = 'true';
        editor.textContent = '';
        Object.assign(editor.style, {
          position: 'fixed', top: '200px', left: '200px',
          width: '400px', height: '80px', border: '1px solid #444',
        });
        document.body.appendChild(editor);
        editor.focus();
        // Put the caret inside it, which is what a real click would do.
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');

      const read = () => page.evaluate(
        () => document.getElementById('rich-text-probe')?.textContent ?? '',
      );

      await emitPartial(page, 'FIX');
      await expect.poll(read, { timeout: 5000 }).toBe('Fix');
      // The revision must REPLACE, not stack - the whole reason the sink tracks
      // how much it last inserted.
      await emitPartial(page, PARTIAL_RAW);
      await expect.poll(read, { timeout: 5000 }).toBe(PARTIAL_SHOWN);

      await release(page);
      await expect.poll(read, { timeout: 5000 }).toBe(FINAL_TRANSCRIPT);

      // Auto-submit is ON, but Enter in a rich-text editor is a NEWLINE rather
      // than a commit, so it is deliberately never pressed: the text must be
      // exactly the transcript, with no trailing break.
      expect(await read()).toBe(FINAL_TRANSCRIPT);
    } finally {
      await page.context().close();
    }
  });

  /**
   * Dictating into a field INSIDE the guest page.
   *
   * Before the webview stub dispatched on the script it received (it always
   * returned '' for every call, including the probe), `probeGuestField`
   * resolved to `''`, so `guestProbe?.eligible` was always falsy and
   * `createDictationSink`'s guest branch was NEVER constructed - the whole
   * guest-field path, including the password refusal, was unreachable from
   * any test.
   */
  test('a guest field WRITES the transcript via executeJavaScript, and nothing reaches a PTY', async () => {
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      await setGuestProbeResult(page, {
        eligible: true,
        reason: 'ok',
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        richText: false,
        rect: { left: 40, top: 40, width: 200, height: 24 },
      });
      await focusGuestWebview(page);

      await pressAndHold(page);
      // Reports as 'input', same as the host-side case: the chip only asks
      // "is there somewhere to type", and a guest field answers yes. The sink
      // built underneath still holds the real (guest) target.
      expect(await dictationTargetKind(page)).toBe('input');

      await emitPartial(page, PARTIAL_RAW);
      await expect.poll(() => guestWriteScripts(page), { timeout: 5000 }).toHaveLength(1);
      expect((await guestWriteScripts(page))[0]).toContain(JSON.stringify(PARTIAL_SHOWN));
      expect(await liveWritePayloads(page)).toEqual([]);

      await release(page);
      await expect.poll(() => guestWriteScripts(page), { timeout: 5000 }).toHaveLength(2);
      expect((await guestWriteScripts(page))[1]).toContain(JSON.stringify(FINAL_TRANSCRIPT));
      expect(await liveWritePayloads(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test('a guest PASSWORD field refuses in words, and nothing is written or sent to a PTY', async () => {
    // The security-relevant case: dictation's Cloud engine POSTs raw audio to
    // a configured endpoint, so a refusal regression here would route a
    // spoken password into a page - or, falling through silently, into a
    // terminal shell instead.
    const page = await launch({ autoSubmit: false });
    try {
      await openBrowserPane(page);
      await setGuestProbeResult(page, {
        eligible: false,
        reason: 'password',
        rect: { left: 40, top: 40, width: 200, height: 24 },
      });
      await focusGuestWebview(page);

      await pressAndHold(page);
      // No target: a refused guest field resolves to null, exactly like a
      // structural "nothing focused" - except the reason travels with it, so
      // the chip can say what actually happened.
      expect(await dictationTargetKind(page)).toBe(null);

      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip).toBeVisible();
      await expect(chip.getByText('Dictation is off in password fields', { exact: true })).toBeVisible();

      await emitPartial(page, PARTIAL_RAW);
      // A fixed budget, not a poll: a refusal has no target to write into, so
      // there is nothing that becomes true to poll for.
      await page.waitForTimeout(500);
      expect(await guestWriteScripts(page)).toEqual([]);
      expect(await liveWritePayloads(page)).toEqual([]);

      await release(page);
    } finally {
      await page.context().close();
    }
  });

  test('release with auto-submit ON only FILLS a guest field - it never submits', async () => {
    // DICTATION NEVER SUBMITS IN A GUEST (see the header of
    // guest-text-target.ts and decision 24 in docs/architecture/embedded-browser/decision-log.md):
    // pressing Enter in someone else's page commits a form we know nothing
    // about. `createGuestSink`'s `submit` does not even read its `autoSubmit`
    // argument, so the call sequence [probe, write, write] must hold exactly
    // however release finalizes - a submit/Enter path would add a fourth
    // `executeJavaScript` call, which the exact-length assertions below would
    // catch regardless of what that call's script looked like.
    const page = await launch({ autoSubmit: true });
    try {
      await openBrowserPane(page);
      await setGuestProbeResult(page, {
        eligible: true,
        reason: 'ok',
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        richText: false,
        rect: { left: 40, top: 40, width: 200, height: 24 },
      });
      await focusGuestWebview(page);

      await pressAndHold(page);
      expect(await dictationTargetKind(page)).toBe('input');
      // The chip must not promise a send it will refuse to perform.
      const chip = page.locator('[data-testid="dictation-live-chip"]');
      await expect(chip.getByText('Release to insert', { exact: true })).toBeVisible();
      await expect(chip.getByText('Release to send', { exact: true })).toHaveCount(0);

      await emitPartial(page, PARTIAL_RAW);
      // probe (1) + the partial's write (1).
      await expect.poll(() => guestExecuteJavaScriptCalls(page), { timeout: 5000 }).toHaveLength(2);

      await release(page);
      // + the final write on release. No fourth call, whatever it would be.
      await expect.poll(() => guestExecuteJavaScriptCalls(page), { timeout: 5000 }).toHaveLength(3);
      const calls = await guestExecuteJavaScriptCalls(page);
      expect(calls[2]).toContain(JSON.stringify(FINAL_TRANSCRIPT));
      expect(await liveWritePayloads(page)).toEqual([]);
      expect(await captureCalls(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
});

/**
 * #1401. A single tap of the mouse back button goes back, and only a hold
 * dictates. What a user loses if these go: a tap that flashed the dictation chip
 * and typed nothing, or that left an open workflow where it was with no pane
 * to go back in.
 */
test.describe('mouse back tap on the Workflows page', () => {
  interface StoreMap { [name: string]: { getState: () => Record<string, unknown> } }

  /** Opens the task's workflow from its card menu, so the board is where it came from. */
  async function openWorkflowFromCard(page: Page): Promise<void> {
    await page.locator(`[data-board-lanes] [data-task-id="${TASK_ID}"]`).click({ button: 'right' });
    await page.locator('[data-testid="context-open-workflow"]').click();
    await page.locator('[data-testid="workflows-view"]').waitFor({ state: 'visible', timeout: 15000 });
    await expect(page.getByTestId('workflow-crumb-origin')).toHaveAttribute('data-crumb-kind', 'project');
  }

  function workflowsPageOpen(page: Page): Promise<boolean> {
    return page.evaluate(() => (window as unknown as { __zustandStores: StoreMap })
      .__zustandStores.workflowsPage.getState().pageOpen === true);
  }

  /** Records whether the live chip ever mounts from here on. */
  function watchForChip(page: Page): Promise<void> {
    return page.evaluate(() => {
      const watched = window as unknown as { __chipSeen: boolean };
      watched.__chipSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="dictation-live-chip"]')) watched.__chipSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    });
  }

  function chipSeen(page: Page): Promise<boolean> {
    return page.evaluate(() => (window as unknown as { __chipSeen: boolean }).__chipSeen);
  }

  function cancelCalls(page: Page): Promise<string[]> {
    return page.evaluate(() => (window.electronAPI.dictation as unknown as { __cancelCalls: string[] }).__cancelCalls);
  }

  function stopCallCount(page: Page): Promise<number> {
    return page.evaluate(() => (window.electronAPI.dictation as unknown as { __stopCalls: unknown[] }).__stopCalls.length);
  }

  /** Press and lift Back 30ms apart, in one evaluate so a loaded runner cannot stretch it into a hold. */
  function backTap(page: Page): Promise<void> {
    return page.evaluate(async () => {
      const fire = (type: 'pointerdown' | 'pointerup', buttons: number): void => {
        document.body.dispatchEvent(new PointerEvent(type, { button: 3, buttons, pointerType: 'mouse', bubbles: true, cancelable: true }));
      };
      fire('pointerdown', 8);
      await new Promise((resolve) => setTimeout(resolve, 30));
      fire('pointerup', 0);
    });
  }

  test('a tap with no pane cancels with no chip, and goes back to the board the workflow came from', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back', workflow: true });
    try {
      await openWorkflowFromCard(page);
      await watchForChip(page);
      await backTap(page);

      await expect.poll(() => workflowsPageOpen(page), { timeout: 10000 }).toBe(false);
      await expect(page.locator('[data-swimlane-name="Code Review"]')).toBeVisible();
      await expect.poll(() => cancelCalls(page), { timeout: 10000 }).toEqual(['mock-dictation-1']);
      expect(await holdEnds(page)).toEqual(['navigation-tap']);
      expect(await stopCallCount(page), 'a tap finalizes nothing').toBe(0);
      expect(await chipSeen(page), 'a tap never shows the chip').toBe(false);
      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });

  test('a tap with the Delete confirm open over the workflow cancels and leaves the page where it is', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back', workflow: true });
    try {
      await openWorkflowFromCard(page);
      await page.getByTestId('workflow-name').click();
      await page.getByTestId('workflow-delete').click();
      await expect(page.getByTestId('workflow-delete-confirm')).toBeVisible();

      await backTap(page);

      await expect.poll(() => cancelCalls(page), { timeout: 10000 }).toEqual(['mock-dictation-1']);
      expect(await workflowsPageOpen(page)).toBe(true);
      await expect(page.getByTestId('workflow-delete-confirm')).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  test('a hold shows the chip, and a start that lands after the tap window shows it at once', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back', workflow: true });
    try {
      await openWorkflowFromCard(page);
      const chip = page.getByTestId('dictation-live-chip');

      await test.step('a hold dictates and shows the chip, and its release does not go back', async () => {
        await backPointer(page, 'pointerdown');
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
        await expect(chip).toBeVisible();
        await backPointer(page, 'pointerup');
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
        expect(await stopCallCount(page)).toBe(1);
        expect(await workflowsPageOpen(page)).toBe(true);
      });

      await test.step('a slow start that resolves past the tap window shows the chip on arrival', async () => {
        await page.evaluate(() => (window.electronAPI.dictation as unknown as { __holdStarts: () => void }).__holdStarts());
        await backPointer(page, 'pointerdown');
        // Past the 200ms tap window, with the engine start still pending.
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 400)));
        await page.evaluate(() => (window.electronAPI.dictation as unknown as {
          __releaseStart: (index: number, id: string) => void;
        }).__releaseStart(0, 'mock-dictation-2'));
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('recording');
        await expect(chip).toBeVisible();
        await backPointer(page, 'pointerup');
        await expect.poll(() => dictationStatus(page), { timeout: 10000 }).toBe('idle');
      });
    } finally {
      await page.context().close();
    }
  });

  test('push-to-talk on Mouse:Middle: a short middle press cancels and leaves the workflow open', async () => {
    // Middle is no navigation button, so its tap must not take a back step.
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Middle', workflow: true });
    try {
      await openWorkflowFromCard(page);
      await page.evaluate(async () => {
        const fire = (type: 'pointerdown' | 'pointerup', buttons: number): void => {
          document.body.dispatchEvent(new PointerEvent(type, { button: 1, buttons, pointerType: 'mouse', bubbles: true, cancelable: true }));
        };
        fire('pointerdown', 4);
        await new Promise((resolve) => setTimeout(resolve, 30));
        fire('pointerup', 0);
      });
      await expect.poll(() => cancelCalls(page), { timeout: 10000 }).toEqual(['mock-dictation-1']);
      expect(await workflowsPageOpen(page)).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  test('with dictation off, a back press on an open workflow goes back to its board', async () => {
    const page = await launch({ autoSubmit: false, hotkey: 'Mouse:Back', dictationEnabled: false, workflow: true });
    try {
      await openWorkflowFromCard(page);
      await backPointer(page, 'pointerdown');
      await expect.poll(() => workflowsPageOpen(page), { timeout: 10000 }).toBe(false);
      expect(await dictationStatus(page)).toBe('idle');
    } finally {
      await page.context().close();
    }
  });
});
