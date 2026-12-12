/**
 * UI tests for BrowserPaneActive keyboard shortcuts.
 *
 * BrowserPane binds, through the keybinding registry:
 *   Ctrl+Shift+C / Meta+Shift+C  -- Toggle Mark (a click on the page picks, a drag draws)
 *   Esc (while Mark is on)       -- End Mark WITHOUT closing the window
 *
 * The form-field guard skips Mark's key when the target is an INPUT or TEXTAREA
 * other than one of the pane's own notes.
 *
 * Headless caveats: <webview> mounts as an unknown HTML element with none of
 * Electron's methods. Turning Mark on sends the page nothing (the hover outline
 * waits for the pointer to move over the page), so the toggle itself is safe
 * here. Send calls the guest, so the Enter cases are NEGATIVES whose pane would
 * fall over if the guard let Send run.
 *
 * Every Enter case here is a NEGATIVE. The affirmative one lives in
 * tests/ui/browser-pane-agent-input-focus.spec.ts, beside the intercepted-Enter
 * case: openPaneWithGuest stubs a guest on the webview, so a plain Enter drives
 * handleSend far enough to fail for want of a real guest and report it in the
 * error strip, and the strip appearing is what proves Send ran. Read it before
 * changing the note input's onKeyDown.
 *
 * Each test gets fresh React and mock state via page.goto() in beforeEach, on
 * one browser shared through beforeAll/afterAll.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

// Each describe is isolated per worker (separate process; page.goto() in beforeEach resets
// state), so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-browser-shortcuts';
const TASK_ID = 'task-browser-shortcuts';
const SESSION_ID = 'sess-browser-shortcuts';
const PROJECT_PATH = '/mock/browser-shortcuts-test';

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();

    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'Browser Shortcuts Test',
      path: '${PROJECT_PATH}',
      github_url: null,
      default_agent: 'claude',
      last_opened: ts,
      created_at: ts,
    });

    state.projectConfigs['${PROJECT_PATH}'] = {
      browser: { enabled: true },
    };

    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-sc-' + s.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });

    state.sessions.push({
      id: '${SESSION_ID}',
      taskId: '${TASK_ID}',
      projectId: '${PROJECT_ID}',
      pid: 9998,
      status: 'running',
      shell: 'bash',
      cwd: '${PROJECT_PATH}',
      startedAt: ts,
      exitCode: null,
    });

    state.tasks.push({
      id: '${TASK_ID}',
      title: 'Shortcuts Browser Task',
      description: 'Used to drive BrowserPaneActive keyboard shortcut tests',
      swimlane_id: laneIds['Code Review'],
      position: 0,
      agent: 'claude',
      session_id: '${SESSION_ID}',
      worktree_path: null,
      branch_name: null,
      pr_number: null,
      pr_url: null,
      base_branch: 'main',
      archived_at: null,
      created_at: ts,
      updated_at: ts,
    });

    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let sharedBrowser: Browser;
let sharedPage: Page;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  sharedBrowser = await chromium.launch({ headless: true });
  const context = await sharedBrowser.newContext({ viewport: { width: 1920, height: 1080 } });
  sharedPage = await context.newPage();

  await sharedPage.addInitScript({ path: MOCK_SCRIPT });
  await sharedPage.addInitScript(preConfig);

  await gotoVite(sharedPage, VITE_URL);
  await sharedPage.waitForLoadState('load');
  await sharedPage.waitForSelector('text=Kangentic', { timeout: 15000 });
  await sharedPage.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
});

test.afterAll(async () => {
  await sharedBrowser?.close();
});

test.beforeEach(async () => {
  // Full page navigation resets both mock API state (init scripts re-run) and
  // React component state (app re-mounts). This is faster than a new browser
  // launch while providing the same isolation guarantee.
  await gotoVite(sharedPage, VITE_URL);
  await sharedPage.waitForLoadState('load');
  await sharedPage.waitForSelector('text=Kangentic', { timeout: 15000 });
  await sharedPage.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 10000 });
});

/** Seed task URL and open the browser pane. */
async function openBrowserPane(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__mockBrowser?.reset();
    window.__mockBrowser?.seedTaskUrl('task-browser-shortcuts', 'http://localhost:5173/');
  });

  const card = page.locator('[data-swimlane-name="Code Review"]').locator('text=Shortcuts Browser Task').first();
  await card.click();
  const dialog = page.locator('[data-testid="task-detail-dialog"]');
  await dialog.waitFor({ state: 'visible', timeout: 5000 });

  const browserPane = page.locator('[data-testid="browser-pane"]');
  if (!(await browserPane.isVisible().catch(() => false))) {
    await page.locator('[data-testid="browser-toggle"]').click();
  }
  await browserPane.waitFor({ state: 'visible', timeout: 5000 });
}

test.describe('BrowserPaneActive keyboard shortcuts - form-field guards', () => {
  test('Ctrl+Enter outside the note input does NOT trigger send', async () => {
    // Regression: previously the document-level capture-phase listener fired
    // handleSend() on Ctrl+Enter from anywhere, hijacking the terminal's newline
    // shortcut. The send shortcut is now scoped to the note input's own
    // onKeyDown, so dispatching Ctrl+Enter at document level (i.e. from outside
    // the note input) must be a no-op. If handleSend ran, webview.executeJavaScript
    // would throw in headless and the ErrorBoundary would tear down the pane.
    // We assert the pane stays mounted to confirm send was NOT triggered.
    await openBrowserPane(sharedPage);

    // Move focus away from the note input by clicking the URL bar.
    await sharedPage.locator('[data-testid="browser-url-input"]').click();

    // Dispatch Ctrl+Enter at document level (bypasses xterm capture).
    await sharedPage.evaluate(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    // Pane stays mounted (handleSend was NOT called -> no executeJavaScript crash).
    await expect(sharedPage.locator('[data-testid="browser-pane"]')).toBeVisible();
    await expect(sharedPage.locator('[data-testid="task-detail-dialog"]')).toBeVisible();
  });

  test('Shift+Enter in the note input does NOT trigger send', async () => {
    // The note input onKeyDown bails when event.shiftKey is true:
    //   if (event.key !== 'Enter' || event.shiftKey || sending) return;
    // This guard preserves Shift+Enter as a literal newline shortcut and
    // prevents the browser send path from firing. If the guard had NOT fired,
    // handleSend() would call webview.executeJavaScript() -> crash in headless.
    // We assert the pane stays mounted as an implicit no-crash assertion.
    await openBrowserPane(sharedPage);

    const noteInput = sharedPage.locator('[data-testid="browser-note-input"]');

    // Type something so the note is non-empty (send guard also checks sending
    // state, but the shiftKey guard fires before the webview call regardless).
    await noteInput.fill('test note');

    // Focus the note input, then press Shift+Enter.
    await noteInput.click();
    await sharedPage.keyboard.press('Shift+Enter');

    // Dialog and pane must still be visible (handleSend was NOT called).
    await expect(sharedPage.locator('[data-testid="browser-pane"]')).toBeVisible();
    await expect(sharedPage.locator('[data-testid="task-detail-dialog"]')).toBeVisible();
  });

  test('Ctrl+Shift+C in the URL bar (INPUT) does NOT turn Mark on', async () => {
    // The form-field guard keeps Mark's key out of the URL bar. (A note of the
    // pane is the one field it answers in, so the key that turned the mode on
    // can turn it off while the user writes.)
    await openBrowserPane(sharedPage);

    const urlInput = sharedPage.locator('[data-testid="browser-url-input"]');
    const inspectButton = sharedPage.locator('[data-testid="browser-inspect-toggle"]');

    // Mark is initially off.
    await expect(inspectButton).toHaveAttribute('aria-pressed', 'false');

    // Focus the URL bar and fire the shortcut.
    await urlInput.click();
    await sharedPage.keyboard.press('Control+Shift+c');

    // Mark must remain off (guard fired).
    await expect(inspectButton).toHaveAttribute('aria-pressed', 'false');
    // Dialog and pane must still be visible.
    await expect(sharedPage.locator('[data-testid="task-detail-dialog"]')).toBeVisible();
    await expect(sharedPage.locator('[data-testid="browser-pane"]')).toBeVisible();
  });
});

test.describe('BrowserPaneActive keyboard shortcuts - Esc handling', () => {
  test('Esc at document level reaches the window close when Mark is NOT on', async () => {
    // BrowserPane's capture-phase Esc handler only acts while Mark is on. With
    // it off, Esc propagates to the window's bubble-phase handler, which closes
    // the window.
    //
    // The fixture's task has a RUNNING session and the pane is open, so the
    // close PARKS the window (hidden in place so its guest survives for the
    // agent) rather than removing it - and an opacity-0 frame never reads as
    // hidden to Playwright. So the close is observed through the store: the
    // window becomes parked. browser-pane-park-on-close.spec.ts owns parking
    // itself; this only needs "the Escape got through".
    //
    // We use document.dispatchEvent (anti-pattern 10) to bypass xterm capture.
    await openBrowserPane(sharedPage);

    // Dispatch Esc at document level - should propagate to the window's handler.
    await sharedPage.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });

    await expect.poll(
      () => sharedPage.evaluate((taskId: string) => {
        type StoreWindow = { kind: string; anchor: string; parked?: true };
        const stores = (window as unknown as {
          __zustandStores: { window: { getState: () => { windows: Record<string, StoreWindow> } } };
        }).__zustandStores;
        const match = Object.values(stores.window.getState().windows).find(
          (candidate) => candidate.kind === 'task-detail' && candidate.anchor === taskId,
        );
        // Gone entirely (an unparked close) or parked: either way the Escape got through.
        return !match || match.parked === true;
      }, TASK_ID),
      { timeout: 3000 },
    ).toBe(true);
  });
});

test.describe('BrowserPaneActive keyboard shortcuts - URL input Enter', () => {
  test('pressing Enter in the URL input with an unparseable URL surfaces an error', async () => {
    // Exercises the handleUrlSubmit -> navigate() path when called from inside
    // an INPUT element (the form's onSubmit fires, not the document listener).
    // `:bad` is not a valid hostname so new URL('http://:bad') throws, setting
    // the error state WITHOUT calling loadURL -- safe in headless.
    await openBrowserPane(sharedPage);
    const urlInput = sharedPage.locator('[data-testid="browser-url-input"]');
    await urlInput.fill(':bad');
    await urlInput.press('Enter');
    await expect(sharedPage.getByText(/Invalid URL:/)).toBeVisible({ timeout: 3000 });
    // Pane must still be mounted (the error branch returns before loadURL).
    await expect(sharedPage.locator('[data-testid="browser-pane"]')).toBeVisible();
  });
});

test.describe('BrowserPaneActive zoom controls', () => {
  test('toolbar buttons step zoom and the % button resets to 100%', async () => {
    // applyZoom uses `if (typeof webview.setZoomFactor === 'function')` so the
    // missing method on the headless HTMLElement does not crash -- the React
    // state still updates and the toolbar % reflects it.
    await openBrowserPane(sharedPage);

    const zoomReset = sharedPage.locator('[data-testid="browser-zoom-reset"]');
    const zoomIn = sharedPage.locator('[data-testid="browser-zoom-in"]');
    const zoomOut = sharedPage.locator('[data-testid="browser-zoom-out"]');

    // Initial state: 100%.
    await expect(zoomReset).toHaveText('100%');

    // Step up once -> 110% (next rung on the Chrome ladder).
    await zoomIn.click();
    await expect(zoomReset).toHaveText('110%');

    // Step up again -> 125%.
    await zoomIn.click();
    await expect(zoomReset).toHaveText('125%');

    // Reset via the % button.
    await zoomReset.click();
    await expect(zoomReset).toHaveText('100%');

    // Step down -> 90%.
    await zoomOut.click();
    await expect(zoomReset).toHaveText('90%');
  });

  test('Ctrl+= and Ctrl+0 work when focus is inside the pane', async () => {
    // The keydown handler gates zoom shortcuts on hovered OR focus-within.
    // Focusing the % button (which is inside paneRef) is the most reliable
    // way to set focus-within in a headless test, and doesn't mutate state.
    await openBrowserPane(sharedPage);
    const zoomReset = sharedPage.locator('[data-testid="browser-zoom-reset"]');
    await expect(zoomReset).toHaveText('100%');

    // Focus the % button so paneRef.current.contains(document.activeElement)
    // becomes true; the gate then admits the zoom shortcuts.
    await zoomReset.focus();

    await sharedPage.keyboard.press('Control+=');
    await expect(zoomReset).toHaveText('110%');

    await sharedPage.keyboard.press('Control+0');
    await expect(zoomReset).toHaveText('100%');
  });

  test('Ctrl+= does NOT fire when the pane is neither hovered nor focused', async () => {
    // Same principle as task #139: global Ctrl+0 should not reset browser
    // zoom while the user is interacting elsewhere. We move the mouse away
    // from the pane (onto the page body well outside the pane) and ensure
    // no input inside the pane is focused.
    await openBrowserPane(sharedPage);
    const zoomReset = sharedPage.locator('[data-testid="browser-zoom-reset"]');

    // Prime the zoom to a non-default so a missed reset would be visible.
    await sharedPage.locator('[data-testid="browser-zoom-in"]').click();
    await expect(zoomReset).toHaveText('110%');

    // First move INTO the pane center so onMouseEnter fires and sets
    // hoveredRef = true. This ensures that the subsequent move OUT
    // provably triggers onMouseLeave (not assumed to be starting outside).
    const paneBox = await sharedPage.locator('[data-testid="browser-pane"]').boundingBox();
    if (paneBox) {
      await sharedPage.mouse.move(
        paneBox.x + paneBox.width / 2,
        paneBox.y + paneBox.height / 2,
      );
    }

    // Now blur and move to (0,0) so onMouseLeave fires and hoveredRef = false.
    await sharedPage.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await sharedPage.mouse.move(0, 0);

    // hoveredRef is now false and nothing inside the pane has focus.
    // Ctrl+0 at the document level must not reset zoom.
    await sharedPage.keyboard.press('Control+0');

    // The gate should have prevented reset.
    await expect(zoomReset).toHaveText('110%');
  });

  test('Ctrl+= fires when pane is hovered but no element inside has focus', async () => {
    // Positive path for the hover branch of the zoom gate.
    // hoveredRef.current === true (via onMouseEnter) lets zoom shortcuts fire
    // even when document.activeElement is completely outside the pane.
    //
    // Approach: Hover the zoom-reset button (inside pane, real DOM element,
    // not covered by the webview overlay) using Playwright's element.hover()
    // which reliably dispatches pointer events on the target. Then blur focus
    // and verify the keyboard shortcut fires via the hover path.
    //
    // The zoom-reset button is in the URL bar row which sits ABOVE the
    // webview/canvas overlay, so pointer events reach the element without
    // being intercepted by absolute-positioned children.
    await openBrowserPane(sharedPage);
    const zoomReset = sharedPage.locator('[data-testid="browser-zoom-reset"]');
    await expect(zoomReset).toHaveText('100%');

    // Hover the zoom-reset button. Playwright's .hover() moves the mouse
    // and waits for the element to be actionable, then dispatches mouse
    // events ending with mouseenter on the element and its ancestors -
    // including the [data-testid="browser-pane"] root which owns
    // onMouseEnter -> hoveredRef.current = true.
    await zoomReset.hover();

    // Blur everything. zoomReset.hover() may have left focus on the button
    // (browsers sometimes focus buttons on hover). We need focusInside to
    // be false so only the hover branch admits the shortcut.
    await sharedPage.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });

    // Fire Ctrl+= at the document level. hoveredRef.current should be true
    // (the hover event chain sets it) so the gate admits the shortcut even
    // though nothing inside the pane is focused.
    await sharedPage.keyboard.press('Control+=');

    // hoveredRef was true -> shortcut fires -> zoomFactor steps from 1.0 to 1.1.
    await expect(zoomReset).toHaveText('110%');
  });
});

// The toolbar's computed tips. Each control states its own tip while it works and the reason once it
// cannot (`tipLabel`), and the zoom pair drops its key chips and its wheel line with the reason. A
// tip's text is the trigger's accessible description (`aria-description`), so these read it there.
// Strings are exact: a leftover shortcut or detail line on a disabled control must fail.
test.describe('BrowserPaneActive toolbar tips', () => {
  /** What Tooltip reads for a `Mod+<key>` combo: Ctrl+ on this mock's default platform, the Command glyph on a Mac. */
  async function modifierPrefix(page: Page): Promise<string> {
    const isMac = await page.evaluate(() => window.electronAPI.platform === 'darwin');
    return isMac ? '⌘' : 'Ctrl+';
  }

  test('zoom tips carry the shortcut and the wheel line until a limit, then give the reason', async () => {
    await openBrowserPane(sharedPage);
    const zoomReset = sharedPage.locator('[data-testid="browser-zoom-reset"]');
    const zoomIn = sharedPage.locator('[data-testid="browser-zoom-in"]');
    const zoomOut = sharedPage.locator('[data-testid="browser-zoom-out"]');
    const prefix = await modifierPrefix(sharedPage);
    // Each label repeats its button's own name ("Zoom out"), so the description is the shortcut
    // and the detail line alone.
    const zoomOutTip = `${prefix}-\nOr Ctrl+scroll wheel`;
    const zoomInTip = `${prefix}=\nOr Ctrl+scroll wheel`;

    await expect(zoomReset).toHaveText('100%');
    await expect(zoomOut).toHaveAccessibleDescription(zoomOutTip);
    await expect(zoomIn).toHaveAccessibleDescription(zoomInTip);

    // Down the Chrome ladder to the floor: 7 steps from 100%.
    for (const percent of ['90%', '80%', '75%', '67%', '50%', '33%', '25%']) {
      await zoomOut.click();
      await expect(zoomReset).toHaveText(percent);
    }
    // No eighth click: a disabled button never becomes actionable.
    await expect(zoomOut).toBeDisabled();
    await expect(zoomOut).toHaveAccessibleDescription('Already at the smallest zoom');
    // The other direction is untouched by the floor.
    await expect(zoomIn).toHaveAccessibleDescription(zoomInTip);

    // Leaving the floor brings the shortcut and the wheel line back.
    await zoomReset.click();
    await expect(zoomReset).toHaveText('100%');
    await expect(zoomOut).toBeEnabled();
    await expect(zoomOut).toHaveAccessibleDescription(zoomOutTip);

    // Up the ladder to the ceiling: 9 steps from 100%.
    for (const percent of ['110%', '125%', '150%', '175%', '200%', '250%', '300%', '400%', '500%']) {
      await zoomIn.click();
      await expect(zoomReset).toHaveText(percent);
    }
    await expect(zoomIn).toBeDisabled();
    await expect(zoomIn).toHaveAccessibleDescription('Already at the largest zoom');
    await expect(zoomOut).toHaveAccessibleDescription(zoomOutTip);
  });

  test('back and forward say why they are off, and describe nothing once there is history', async () => {
    await openBrowserPane(sharedPage);
    const back = sharedPage.getByRole('button', { name: 'Back', exact: true });
    const forward = sharedPage.getByRole('button', { name: 'Forward', exact: true });

    // A fresh pane has no history in either direction.
    await expect(back).toBeDisabled();
    await expect(back).toHaveAccessibleDescription('No earlier page');
    await expect(forward).toBeDisabled();
    await expect(forward).toHaveAccessibleDescription('No forward page');

    // Give the stand-in guest a history and tell the pane it navigated, as the real guest's
    // did-navigate does. about:blank is not http(s), so the pane records nothing for it.
    await sharedPage.evaluate(() => {
      const webview = document.querySelector('[data-testid="browser-webview"]');
      if (!webview) throw new Error('no webview stub');
      Object.assign(webview, {
        getURL: () => 'about:blank',
        canGoBack: () => true,
        canGoForward: () => true,
      });
      webview.dispatchEvent(new Event('did-navigate'));
    });

    // Enabled, "Back" only repeats the button's own name, so there is nothing left to describe.
    await expect(back).toBeEnabled();
    await expect(back).toHaveAccessibleDescription('');
    await expect(forward).toBeEnabled();
    await expect(forward).toHaveAccessibleDescription('');
  });

  test('the bar\'s Undo is off until a mark exists, and a stroke\'s Undo puts the single row back', async () => {
    await openBrowserPane(sharedPage);
    const undo = sharedPage.locator('[data-testid="annotation-undo"]');

    await expect(undo).toBeDisabled();
    await expect(sharedPage.locator('[data-testid="browser-note-input"]')).toBeVisible();

    // A drag in Mark mode moves the hover outline in the page, which the headless <webview>
    // stub cannot run. A resolved promise is all those calls need.
    await sharedPage.evaluate(() => {
      const webview = document.querySelector('[data-testid="browser-webview"]');
      if (!webview) throw new Error('no webview stub');
      Object.assign(webview, { executeJavaScript: () => Promise.resolve() });
    });
    await sharedPage.locator('[data-testid="browser-inspect-toggle"]').click();
    const canvasBox = await sharedPage.locator('[data-testid="browser-overlay"]').boundingBox();
    if (!canvasBox) throw new Error('the mark canvas has no geometry');
    await sharedPage.mouse.move(canvasBox.x + 40, canvasBox.y + 140);
    await sharedPage.mouse.down();
    await sharedPage.mouse.move(canvasBox.x + 120, canvasBox.y + 190, { steps: 4 });
    await sharedPage.mouse.up();

    // The stroke is annotation 1, and the composer replaced the single row.
    await expect(sharedPage.locator('[data-testid="annotation-row-1"]')).toBeVisible();
    await expect(sharedPage.locator('[data-testid="browser-note-input"]')).toHaveCount(0);
    await expect(undo).toBeEnabled();

    await undo.click();
    await expect(sharedPage.locator('[data-testid="annotation-composer"]')).toHaveCount(0);
    await expect(sharedPage.locator('[data-testid="browser-note-input"]')).toBeVisible();
    await expect(undo).toBeDisabled();
  });
});

test.describe('BrowserPaneActive keyboard shortcuts - pane-active gating (Mark)', () => {
  // Regression guard for the multi-pane collision fix: Mark requires
  // `paneActive` (hover OR focus-within), the same gate zoom has, not just the
  // form-field guard covered above. With more than one BrowserPane mounted (a
  // second task's pane, a retained backgrounded-project pane), a bare
  // form-field gate fired the key on every mounted pane at once.

  test('Ctrl+Shift+C does NOT turn Mark on when the pane is neither hovered nor focused', async () => {
    // Mark is a plain toggle, so the button staying off proves the callback did not run.
    await openBrowserPane(sharedPage);
    const inspectButton = sharedPage.locator('[data-testid="browser-inspect-toggle"]');
    await expect(inspectButton).toHaveAttribute('aria-pressed', 'false');

    const paneBox = await sharedPage.locator('[data-testid="browser-pane"]').boundingBox();
    if (paneBox) {
      await sharedPage.mouse.move(paneBox.x + paneBox.width / 2, paneBox.y + paneBox.height / 2);
    }
    await sharedPage.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await sharedPage.mouse.move(0, 0);

    await sharedPage.keyboard.press('Control+Shift+c');

    await expect(inspectButton).toHaveAttribute('aria-pressed', 'false');
    await expect(sharedPage.locator('[data-testid="browser-pane"]')).toBeVisible();
  });
});

test.describe('BrowserPaneActive Mark shortcut typed into the page', () => {
  // A key typed into the <webview> guest never reaches the app's document, so
  // main matches Mark's key at the guest and pushes the action
  // (IPC.BROWSER_PANE_SHORTCUT). The pane runs it only for its own guest.
  const GUEST_ID = 4242;

  async function registerGuest(page: Page, webContentsId: number): Promise<void> {
    await page.evaluate((guestId: number) => {
      const element = document.querySelector('[data-testid="browser-webview"]');
      if (!element) throw new Error('browser-webview element not found in DOM');
      const stub = element as HTMLElement & { getWebContentsId: () => number; getURL: () => string };
      stub.getWebContentsId = () => guestId;
      stub.getURL = () => 'http://localhost:5173/';
      element.dispatchEvent(new Event('dom-ready'));
    }, webContentsId);
    await expect.poll(() => page.evaluate((guestId: number) => {
      const calls = window.__mockBrowser?.getPaneCalls() ?? [];
      return calls.filter((call) => call.type === 'register' && call.input.webContentsId === guestId).length;
    }, webContentsId), { timeout: 5000 }).toBeGreaterThan(0);
  }

  test('a Mark shortcut from this pane\'s guest toggles Mark and sends the page nothing, and one from another guest does not', async () => {
    await openBrowserPane(sharedPage);
    await registerGuest(sharedPage, GUEST_ID);
    await sharedPage.evaluate(() => {
      const webview = document.querySelector('[data-testid="browser-webview"]');
      if (!webview) throw new Error('browser-webview element not found in DOM');
      const scripts: string[] = [];
      (window as unknown as { __guestScripts: string[] }).__guestScripts = scripts;
      Object.assign(webview, {
        executeJavaScript: (code: string) => {
          scripts.push(code);
          return Promise.resolve();
        },
      });
    });
    const guestScripts = (): Promise<string[]> =>
      sharedPage.evaluate(() => [...((window as unknown as { __guestScripts: string[] }).__guestScripts)]);
    const markButton = sharedPage.locator('[data-testid="browser-inspect-toggle"]');
    await expect(markButton).toHaveAttribute('aria-pressed', 'false');

    await sharedPage.evaluate(() => window.__mockBrowser?.emitPaneShortcut(9999, 'browser.inspect'));
    await expect(markButton).toHaveAttribute('aria-pressed', 'false');

    await sharedPage.evaluate((guestId: number) => window.__mockBrowser?.emitPaneShortcut(guestId, 'browser.inspect'), GUEST_ID);
    await expect(markButton).toHaveAttribute('aria-pressed', 'true');
    // Nothing armed in the page: a mode that waits on the page could strand it.
    expect(await guestScripts()).toEqual([]);

    await sharedPage.evaluate((guestId: number) => window.__mockBrowser?.emitPaneShortcut(guestId, 'browser.inspect'), GUEST_ID);
    await expect(markButton).toHaveAttribute('aria-pressed', 'false');
  });
});
