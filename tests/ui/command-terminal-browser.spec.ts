/**
 * UI tests for a Command Terminal's Browser pane (parity with the task window's).
 *
 * The pane is NOT inside the Command Terminal window: `CommandTerminalBrowserHost`
 * keeps it mounted in a body portal and lays it over the empty slot the window
 * draws, so hiding the panel never unmounts the page. A DOM-presence check cannot
 * tell "survived" from "silently replaced by a new <webview>", so the identity
 * test reads the registered webContentsId and the unregister log instead (the
 * pattern from browser-pane-registration.spec.ts).
 *
 * Headless behaviour: <webview> is an unknown element here, so a guest is faked by
 * stubbing getWebContentsId/getURL on the element and dispatching 'dom-ready'.
 *
 * Each test owns its own context and page (state is never shared between tests),
 * so the file fans out across the UI workers.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, openCommandTerminal } from './helpers';
import { guestOwnerPreference } from '../../src/shared/browser/browser-guest-owner';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-ct-browser';
const SLOT = 'slot-1';
const OWNER_KEY = `command-terminal::${PROJECT_ID}::${SLOT}`;
const PAGE_URL = 'http://localhost:5173/';
const GUEST_ID = 4343;

// Wide enough that the header never folds the Browser/Changes pills into the kebab.
const VIEWPORT = { width: 2560, height: 1440 };

// How long the Browser badge stays on Play after a drive ends: AGENT_DRIVE_VEIL_LINK_MS in
// useAgentDriveVeil.ts, which a spec cannot import (its stores use import.meta).
const DRIVE_HOLD_MS = 5000;

const PRECONFIG = `
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}',
      name: 'Command Browser Project',
      path: '/mock/command-browser',
      github_url: null,
      default_agent: 'claude',
      last_opened: timestamp,
      created_at: timestamp,
    });
    state.projectConfigs['/mock/command-browser'] = { browser: { enabled: true } };
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      state.swimlanes.push(Object.assign({}, s, { id: 'lane-ctb-' + i, position: i, created_at: timestamp }));
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

let sharedBrowser: Browser;

test.beforeAll(async () => {
  await waitForViteReady(VITE_URL);
  sharedBrowser = await chromium.launch({ headless: true });
});

test.afterAll(async () => {
  await sharedBrowser?.close();
});

let activeContext: BrowserContext | null = null;

test.afterEach(async () => {
  await activeContext?.close();
  activeContext = null;
});

/**
 * A fresh page on the mock, with extra init-script source run after the mock loads. A test that
 * moves page time (`page.clock.fastForward`) passes `useClock`, so the app's own timers are the
 * fake ones from boot. Time still runs on its own.
 */
async function openFreshPage(extraInitScript = '', options: { useClock?: boolean } = {}): Promise<Page> {
  activeContext = await sharedBrowser.newContext({ viewport: VIEWPORT });
  const page = await activeContext.newPage();
  if (options.useClock) await page.clock.install();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(PRECONFIG);
  if (extraInitScript) await page.addInitScript(extraInitScript);
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  return page;
}

async function openPanel(page: Page): Promise<void> {
  await openCommandTerminal(page);
  await expect(page.getByTestId('command-terminal-window')).toBeVisible({ timeout: 10000 });
}

function seedUrl(page: Page): Promise<void> {
  return page.evaluate(({ ownerKey, url }) => {
    window.__mockBrowser?.seedTaskUrl(ownerKey, url);
  }, { ownerKey: OWNER_KEY, url: PAGE_URL });
}

/** Fake the guest attaching: stub the Electron-only methods and fire dom-ready. */
async function registerGuest(page: Page): Promise<void> {
  const webview = page.locator('[data-testid="browser-webview"]');
  await webview.waitFor({ state: 'attached', timeout: 10000 });
  await page.evaluate((webContentsId: number) => {
    const element = document.querySelector('[data-testid="browser-webview"]');
    if (!element) throw new Error('browser-webview element not found');
    const stub = element as HTMLElement & { getWebContentsId: () => number; getURL: () => string };
    stub.getWebContentsId = () => webContentsId;
    stub.getURL = () => 'http://localhost:5173/';
    element.dispatchEvent(new Event('dom-ready'));
  }, GUEST_ID);
  await expect.poll(() => page.evaluate((expectedId: number) =>
    (window.__mockBrowser?.getPaneCalls() ?? []).some((call) =>
      call.type === 'register' && call.input.webContentsId === expectedId), GUEST_ID),
  { timeout: 5000 }).toBe(true);
}

function unregisterCountForGuest(page: Page): Promise<number> {
  return page.evaluate((expectedId: number) =>
    (window.__mockBrowser?.getPaneCalls() ?? []).filter((call) =>
      call.type === 'unregister' && call.webContentsId === expectedId).length, GUEST_ID);
}

/** Fake the guest dying while its element is still mounted, as a closing window does to it. */
function destroyGuest(page: Page): Promise<void> {
  return page.evaluate(() => {
    document.querySelector('[data-testid="browser-webview"]')?.dispatchEvent(new Event('destroyed'));
  });
}

/** Each change of the saved `open` fact this page sent to main, in order. */
function savedOpenStates(page: Page): Promise<boolean[]> {
  return page.evaluate(() =>
    (window.__mockBrowser?.getPaneCalls() ?? [])
      .flatMap((call) => (call.type === 'command-terminal-state' ? [call.state.open] : []))
      .filter((open, index, all) => open !== all[index - 1]));
}

const hostedPane = (page: Page) =>
  page.locator(`[data-testid="command-terminal-browser-pane"][data-owner-key="${OWNER_KEY}"]`);

/**
 * Main's open push for the slot's pane, as an agent's `open_pane` sends it. With
 * no purpose it is a `for-user` open, which shows the pane; `own-work` mounts it
 * held behind the terminal (decision 46).
 */
function emitAgentOpen(page: Page, purpose?: 'own-work'): Promise<void> {
  return page.evaluate(({ projectId, ownerKey, openPurpose }) => {
    if (openPurpose) window.__mockBrowser?.emitPaneOpenRequest(projectId, ownerKey, openPurpose);
    else window.__mockBrowser?.emitPaneOpenRequest(projectId, ownerKey);
  }, { projectId: PROJECT_ID, ownerKey: OWNER_KEY, openPurpose: purpose ?? null });
}

/** The slot's pane flags as the session store holds them: showing, or hidden and held. */
function paneFlags(page: Page): Promise<{ open: boolean; held: boolean }> {
  return page.evaluate((ownerKey: string) => {
    const stores = (window as unknown as {
      __zustandStores: { session: { getState: () => { browserOpenTasks: Set<string>; browserHeldTasks: Set<string> } } };
    }).__zustandStores;
    const state = stores.session.getState();
    return { open: state.browserOpenTasks.has(ownerKey), held: state.browserHeldTasks.has(ownerKey) };
  }, OWNER_KEY);
}

/** Every guest id this page registered, so a rebuilt pane shows up as a second id. */
function registeredGuestIds(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const ids = new Set<number>();
    for (const call of window.__mockBrowser?.getPaneCalls() ?? []) {
      if (call.type === 'register') ids.add(call.input.webContentsId);
    }
    return [...ids];
  });
}

test.describe('Command Terminal Browser pane', () => {
  test('the Globe pill opens a half-width slot with the hosted pane over it, exclusive with Changes', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);

    const slot = page.getByTestId('command-bar-browser-slot');
    // Converse first: nothing is open until the user asks.
    await expect(slot).toHaveCount(0);
    await expect(hostedPane(page)).toHaveCount(0);

    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(slot).toBeVisible();
    await expect(page.locator(`[data-command-terminal-browser-slot="${OWNER_KEY}"]`)).toBeVisible();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });

    // The webview names this terminal's slot, not the project's shared jar, for main to read.
    const expectedOwner = guestOwnerPreference(PROJECT_ID, OWNER_KEY);
    if (!expectedOwner) throw new Error('no owner preference for a known project');
    await expect(hostedPane(page).locator('[data-testid="browser-webview"]')).toHaveAttribute('webpreferences', expectedOwner);

    // The slot takes about half of the terminal row (seam 50/50 by default).
    await expect.poll(async () => {
      const slotBox = await slot.boundingBox();
      const rowBox = await slot.locator('xpath=..').boundingBox();
      if (!slotBox || !rowBox || rowBox.width === 0) return 0;
      return slotBox.width / rowBox.width;
    }, { timeout: 5000 }).toBeGreaterThan(0.4);
    const slotBox = await slot.boundingBox();
    const rowBox = await slot.locator('xpath=..').boundingBox();
    expect(slotBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    expect(slotBox!.width / rowBox!.width).toBeLessThan(0.6);

    // The portaled pane is laid over the slot, within a few pixels.
    await expect.poll(async () => {
      const paneBox = await hostedPane(page).boundingBox();
      const currentSlot = await slot.boundingBox();
      if (!paneBox || !currentSlot) return false;
      return Math.abs(paneBox.x - currentSlot.x) < 6
        && Math.abs(paneBox.width - currentSlot.width) < 6
        && Math.abs(paneBox.y - currentSlot.y) < 6
        && Math.abs(paneBox.height - currentSlot.height) < 6;
    }, { timeout: 5000 }).toBe(true);

    const changesOpenCount = () => page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { changesOpenTasks: Set<string> } } };
      }).__zustandStores;
      return stores.session.getState().changesOpenTasks.size;
    });

    // Changes opens: Browser leaves the row. That it is held, with its page kept,
    // is the hold-on-hide test's to prove, which attaches a guest first.
    await page.getByTestId('command-bar-changes-toggle').click();
    await expect(slot).toHaveCount(0);
    expect(await changesOpenCount()).toBe(1);

    // And back: Browser opens, Changes closes.
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(slot).toBeVisible();
    expect(await changesOpenCount()).toBe(0);
  });

  test('hiding and reopening the panel keeps the same guest, and the pane stays mounted but hidden', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);

    // Hide the whole panel. The window leaves the DOM; the pane must not.
    await page.keyboard.press('Control+Shift+P');
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });
    await expect(hostedPane(page)).toHaveCount(1);
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    expect(await unregisterCountForGuest(page)).toBe(0);

    // Reopen: the same pane element shows again over a fresh slot.
    await openPanel(page);
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await expect(page.getByTestId('command-bar-browser-slot')).toBeVisible();

    expect(await registeredGuestIds(page)).toEqual([GUEST_ID]);
    // Scoped to this guest's id on purpose: StrictMode's throwaway first mount
    // unregisters `undefined`. What must never appear is an unregister for the live id.
    expect(await unregisterCountForGuest(page)).toBe(0);
    await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(1);
  });

  test('a for-user open_pane leaves a hidden panel hidden, and the user opening it shows the pane', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    // A live terminal behind a hidden panel: what an agent's open_pane has to be
    // running from, since a terminal that is not running is refused in main.
    await openPanel(page);
    await page.keyboard.press('Control+Shift+P');
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });

    // No purpose on the push is a for-user open: the open flag, and no hold.
    await emitAgentOpen(page);

    // The pane mounts, composited and out of sight, and the panel stays away.
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0);
    expect(await paneFlags(page)).toEqual({ open: true, held: false });

    await openPanel(page);
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
  });

  // The held-pane tests below run in the main window on purpose. The parked window
  // reaper is mounted with the board's bridges, so the detached Command Terminal
  // window has none, and the reaper is what used to release a Command Terminal's
  // hold the moment it was set: its sweep asked whether a TASK with that key had
  // a running session, and an owner key names no task.
  test('an own-work open_pane mounts the pane held behind a hidden panel, and the pill shows that same guest', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.keyboard.press('Control+Shift+P');
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });

    await emitAgentOpen(page, 'own-work');

    // Held, not open: mounted for the agent to drive, with nothing shown.
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    expect(await paneFlags(page)).toEqual({ open: false, held: true });
    await registerGuest(page);
    // The guest landing wakes the reaper again, and the hold has to outlast it.
    expect(await paneFlags(page)).toEqual({ open: false, held: true });
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0);

    // The user opening the panel still sees only the terminal: the pane is held.
    await openPanel(page);
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden');

    // The pill shows the page the agent has been using, not a new one.
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    expect(await paneFlags(page)).toEqual({ open: true, held: false });
    expect(await registeredGuestIds(page)).toEqual([GUEST_ID]);
    expect(await unregisterCountForGuest(page)).toBe(0);
    await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(1);
  });

  test('an own-work open_pane with the panel showing mounts the pane held, and the terminal keeps the row', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await expect(hostedPane(page)).toHaveCount(0);

    await emitAgentOpen(page, 'own-work');

    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    expect(await paneFlags(page)).toEqual({ open: false, held: true });
    await registerGuest(page);
    expect(await paneFlags(page)).toEqual({ open: false, held: true });
    // Nothing on screen changed: no slot beside the terminal, and the panel is still up.
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
    await expect(page.getByTestId('command-terminal-window')).toBeVisible();
  });

  test('hiding the pane with the pill, and by opening Changes over it, keeps the same guest', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);

    /** Held: one hosted pane, hidden, off the row, and its guest never let go. */
    const expectHeld = async (): Promise<void> => {
      await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
      await expect(hostedPane(page)).toHaveCount(1);
      await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
      expect(await paneFlags(page)).toEqual({ open: false, held: true });
      expect(await unregisterCountForGuest(page)).toBe(0);
      await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(1);
    };
    /** Showing again: the element that was hidden, with the id it registered once. */
    const expectSameGuestShowing = async (): Promise<void> => {
      await expect(page.getByTestId('command-bar-browser-slot')).toBeVisible();
      await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
      expect(await paneFlags(page)).toEqual({ open: true, held: false });
      expect(await registeredGuestIds(page)).toEqual([GUEST_ID]);
      expect(await unregisterCountForGuest(page)).toBe(0);
      await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(1);
    };

    await test.step('the pill hides it held, and shows the same guest again', async () => {
      await page.getByTestId('command-bar-browser-toggle').click();
      await expectHeld();
      await page.getByTestId('command-bar-browser-toggle').click();
      await expectSameGuestShowing();
    });

    await test.step('Changes opening over it holds it, and the pill brings the same guest back', async () => {
      await page.getByTestId('command-bar-changes-toggle').click();
      await expectHeld();
      await page.getByTestId('command-bar-browser-toggle').click();
      await expectSameGuestShowing();
    });
  });

  test('Stop on the terminal ends a held pane', async () => {
    // The sweep no longer ends a Command Terminal's hold, so main's close push on
    // a final end is the only thing that does. Without it a stopped terminal would
    // leave a page loaded with nothing on screen to close it.
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    expect(await paneFlags(page)).toEqual({ open: false, held: true });

    await page.locator(`[data-testid="command-terminal-running-row"][data-command-slot="${SLOT}"]`)
      .getByTestId('command-terminal-running-stop').click();

    await expect(hostedPane(page)).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(0);
    expect(await paneFlags(page)).toEqual({ open: false, held: false });
    await expect.poll(() => unregisterCountForGuest(page), { timeout: 5000 }).toBeGreaterThan(0);
  });

  test('a start that fails takes with it a pill press made while it was starting', async () => {
    // No terminal ever runs here, so main has no end to close the slot's pane on,
    // and the flags would wait in the store for the next terminal in this slot:
    // it would open with a pane the user never asked it for.
    const page = await openFreshPage(`
      window.electronAPI.sessions.spawnTransient = function () {
        return new Promise(function (_resolve, reject) {
          window.__failCommandTerminalStart = function () { reject(new Error('The shell did not start')); };
        });
      };`);
    await seedUrl(page);
    await openCommandTerminal(page);
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(1, { timeout: 10000 });

    // Show, then hide: the hide holds, which is the flag nothing else would end.
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect.poll(() => paneFlags(page), { timeout: 5000 }).toEqual({ open: true, held: false });
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect.poll(() => paneFlags(page), { timeout: 5000 }).toEqual({ open: false, held: true });

    await page.evaluate(() => {
      (window as unknown as { __failCommandTerminalStart: () => void }).__failCommandTerminalStart();
    });

    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });
    await expect.poll(() => paneFlags(page), { timeout: 5000 }).toEqual({ open: false, held: false });
  });

  test('the Running row globe follows a registered guest and goes away on Close browser', async () => {
    // Both drive ends below sit behind the badge's hold. Waiting them out for real is two thirds
    // of this tier's test timeout, so page time jumps over them.
    const page = await openFreshPage('', { useClock: true });
    await seedUrl(page);
    await openPanel(page);

    const runningGlobe = page.getByTestId('command-terminal-running-browser');
    const aliveDot = page.getByTestId('command-bar-browser-toggle-alive');
    await expect(page.getByTestId('command-terminal-running-row')).toBeVisible();
    // No page yet, no globe.
    await expect(runningGlobe).toHaveCount(0);
    await expect(aliveDot).toHaveCount(0);

    await test.step('an offscreen page shows its drive on the badge and in the button description', async () => {
      const toggle = page.getByTestId('command-bar-browser-toggle');
      const pushOffscreenSurfaces = (surfaces: Array<{ taskId: string; driving: boolean }>) =>
        page.evaluate((pushed) => { window.__mockBrowser?.emitOffscreenSurfaces(pushed); }, surfaces);

      // No pane is mounted, so main's push is the only source of the drive.
      await pushOffscreenSurfaces([{ taskId: OWNER_KEY, driving: false }]);
      await expect(aliveDot).toHaveAttribute('data-badge', 'idle');
      await expect(toggle).toHaveAccessibleDescription(/Page kept/);

      await pushOffscreenSurfaces([{ taskId: OWNER_KEY, driving: true }]);
      await expect(aliveDot).toHaveAttribute('data-badge', 'running');
      await expect(toggle).toHaveAccessibleDescription(/Agent is driving/);

      // The hold's timer is armed as the push commits, so the jump that follows covers it.
      await pushOffscreenSurfaces([{ taskId: OWNER_KEY, driving: false }]);
      await page.clock.fastForward(DRIVE_HOLD_MS);
      await expect(aliveDot).toHaveAttribute('data-badge', 'idle');
      await expect(toggle).toHaveAccessibleDescription(/Page kept/);

      await pushOffscreenSurfaces([]);
      await expect(aliveDot).toHaveCount(0);
    });

    await page.getByTestId('command-bar-browser-toggle').click();
    await registerGuest(page);
    await expect(runningGlobe).toBeVisible({ timeout: 5000 });

    // The task window's badge rule: a still clock, Play while the agent drives, then the clock.
    await expect(aliveDot).toHaveAttribute('data-badge', 'idle');
    await page.evaluate((guestId: number) => { window.__mockBrowser?.emitAgentInput(guestId, true); }, GUEST_ID);
    await expect(aliveDot).toHaveAttribute('data-badge', 'running');
    await page.evaluate((guestId: number) => { window.__mockBrowser?.emitAgentInput(guestId, false); }, GUEST_ID);
    await page.clock.fastForward(DRIVE_HOLD_MS);
    await expect(aliveDot).toHaveAttribute('data-badge', 'idle');

    // Close browser from the kebab discards the guest.
    await page.getByTestId('command-terminal-window').getByRole('button', { name: 'Actions' }).click();
    await page.getByTestId('command-bar-kebab-close-browser').click();
    await expect(runningGlobe).toHaveCount(0, { timeout: 5000 });
    await expect(aliveDot).toHaveCount(0);
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
    await expect.poll(() => savedOpenStates(page), { timeout: 5000 }).toEqual([true, false]);
  });

  test('a branch switch keeps the same guest bound through the respawn', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);

    const sessionIdOf = () => page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { sessions: Array<{ id: string; transient?: boolean; status: string }> } } };
      }).__zustandStores;
      return stores.session.getState().sessions
        .filter((candidate) => candidate.transient && candidate.status === 'running')
        .map((candidate) => candidate.id).join(',');
    });
    const sessionBefore = await sessionIdOf();

    // Sample every frame through the switch, so the gap between the old session
    // dying and the new one arriving is observed rather than raced.
    await page.evaluate((guestId: number) => {
      type Sample = { webviews: number; panes: number; unregisters: number };
      const samples: Sample[] = [];
      const holder = window as unknown as { __respawnSamples: Sample[]; __respawnStop: boolean };
      holder.__respawnSamples = samples;
      holder.__respawnStop = false;
      const tick = (): void => {
        samples.push({
          webviews: document.querySelectorAll('[data-testid="browser-webview"]').length,
          panes: document.querySelectorAll('[data-testid="command-terminal-browser-pane"]').length,
          unregisters: (window.__mockBrowser?.getPaneCalls() ?? [])
            .filter((call) => call.type === 'unregister' && call.webContentsId === guestId).length,
        });
        if (!holder.__respawnStop) requestAnimationFrame(tick);
      };
      tick();
    }, GUEST_ID);

    await page.getByTestId('branch-picker-chip').click();
    const developButton = page.locator('button:has-text("develop")');
    await developButton.waitFor({ state: 'visible' });
    await developButton.click();

    await expect.poll(async () => {
      const current = await sessionIdOf();
      return current !== '' && current !== sessionBefore;
    }, { timeout: 10000 }).toBe(true);
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await page.evaluate(() => { (window as unknown as { __respawnStop: boolean }).__respawnStop = true; });

    const samples = await page.evaluate(() =>
      (window as unknown as { __respawnSamples: Array<{ webviews: number; panes: number; unregisters: number }> }).__respawnSamples);
    expect(samples.length).toBeGreaterThan(0);
    // One pane and one webview at every frame, and the guest never unregistered.
    expect(Math.min(...samples.map((sample) => sample.panes))).toBe(1);
    expect(Math.min(...samples.map((sample) => sample.webviews))).toBe(1);
    expect(Math.max(...samples.map((sample) => sample.webviews))).toBe(1);
    expect(Math.max(...samples.map((sample) => sample.unregisters))).toBe(0);

    // A re-register under the new session is fine; a different guest is not.
    expect(await registeredGuestIds(page)).toEqual([GUEST_ID]);
    expect(await unregisterCountForGuest(page)).toBe(0);
    await expect(page.locator('[data-testid="browser-webview"]')).toHaveCount(1);
  });

  test('Expand on another terminal hides the pane at opacity 0, and Restore shows it over its slot', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-terminal-new').click();
    const firstWindow = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-1"]');
    const secondWindow = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-2"]');
    await expect(secondWindow).toBeVisible({ timeout: 10000 });

    await firstWindow.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await expect(hostedPane(page)).toHaveCSS('opacity', '1');

    await secondWindow.getByTestId('command-bar-expand').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    await expect(hostedPane(page)).toHaveCSS('opacity', '0');
    await expect(hostedPane(page)).toHaveCount(1);

    await secondWindow.getByTestId('command-bar-expand').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await expect(hostedPane(page)).toHaveCSS('opacity', '1');
    const slot = firstWindow.getByTestId('command-bar-browser-slot');
    await expect.poll(async () => {
      const paneBox = await hostedPane(page).boundingBox();
      const slotBox = await slot.boundingBox();
      if (!paneBox || !slotBox) return false;
      return Math.abs(paneBox.x - slotBox.x) < 6 && Math.abs(paneBox.y - slotBox.y) < 6
        && Math.abs(paneBox.width - slotBox.width) < 6 && Math.abs(paneBox.height - slotBox.height) < 6;
    }, { timeout: 5000 }).toBe(true);
  });

  test('a hidden pane takes no clicks, with the panel hidden or behind an Expand', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-terminal-new').click();
    const firstWindow = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-1"]');
    const secondWindow = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-2"]');
    await expect(secondWindow).toBeVisible({ timeout: 10000 });
    await firstWindow.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);

    const paneBox = await hostedPane(page).boundingBox();
    expect(paneBox).not.toBeNull();
    const centerX = paneBox!.x + paneBox!.width / 2;
    const centerY = paneBox!.y + paneBox!.height / 2;
    const hitsPane = () => page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && hit.closest('[data-testid="command-terminal-browser-pane"]') !== null;
    }, { x: centerX, y: centerY });

    // Positive control: while showing, the point does resolve inside the pane.
    await expect.poll(hitsPane, { timeout: 5000 }).toBe(true);

    // Behind an Expand.
    await secondWindow.getByTestId('command-bar-expand').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    await expect(hostedPane(page)).toHaveAttribute('inert', '');
    expect(await hitsPane()).toBe(false);
    await secondWindow.getByTestId('command-bar-expand').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await expect.poll(hitsPane, { timeout: 5000 }).toBe(true);

    // Panel hidden.
    await page.keyboard.press('Control+Shift+P');
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0, { timeout: 5000 });
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'hidden', { timeout: 5000 });
    await expect(hostedPane(page)).toHaveAttribute('inert', '');
    expect(await hitsPane()).toBe(false);
  });

  test('Stop ends the pane: it unmounts, the guest unregisters, and the saved layout is cleared', async () => {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);
    const layoutKey = `${PROJECT_ID}::${SLOT}`;
    // The layout was saved while the terminal ran, so clearing it below is real.
    await expect.poll(() => page.evaluate((key: string) =>
      key in (window.__mockBrowser?.getCommandTerminalStates() ?? {}), layoutKey), { timeout: 5000 }).toBe(true);
    expect(await unregisterCountForGuest(page)).toBe(0);

    await page.getByTestId('command-bar-terminate-button').click();

    await expect(hostedPane(page)).toHaveCount(0, { timeout: 10000 });
    await expect.poll(() => unregisterCountForGuest(page), { timeout: 5000 }).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate((key: string) =>
      key in (window.__mockBrowser?.getCommandTerminalStates() ?? {}), layoutKey), { timeout: 5000 }).toBe(false);
  });

  test('a Browser pop-out of a Command Terminal owner mounts the pane and registers under the owner key', async () => {
    activeContext = await sharedBrowser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await activeContext.newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(PRECONFIG);
    await page.addInitScript(`
      window.__mockPreConfigure(function (state) {
        var timestamp = new Date().toISOString();
        state.sessions.push({
          id: 'ct-popout-session', taskId: 'ct-popout-session', projectId: '${PROJECT_ID}', pid: 4002,
          status: 'running', shell: 'bash', cwd: '/mock/command-browser', startedAt: timestamp, exitCode: null,
          resuming: false, transient: true, commandTerminalSlot: '${SLOT}', commandTerminalBranch: 'main',
          commandTerminalLabel: 'Checkout flow',
        });
        return { currentProjectId: '${PROJECT_ID}' };
      });
      window.__mockBrowser.seedTaskUrl('${OWNER_KEY}', '${PAGE_URL}');
      window.electronAPI.popOut.descriptor = ${JSON.stringify({ kind: 'browser', params: { projectId: PROJECT_ID, taskId: OWNER_KEY } })};
    `);
    await gotoVite(page, VITE_URL);

    await registerGuest(page);
    const registered = await page.evaluate(() => {
      const entry = (window.__mockBrowser?.getPaneCalls() ?? []).find((call) => call.type === 'register');
      return entry && entry.type === 'register'
        ? { taskId: entry.input.taskId, sessionId: entry.input.sessionId, projectId: entry.input.projectId }
        : null;
    });
    expect(registered).toEqual({ taskId: OWNER_KEY, sessionId: 'ct-popout-session', projectId: PROJECT_ID });
    await expect(page.getByText('No active session for this task')).toHaveCount(0);
    // The window is named for its terminal, as a task's is for its task, not
    // the surface's generic "Browser".
    await expect(page).toHaveTitle('Checkout flow');
  });

  /** A page booted as the project's detached Command Terminal window with a live slot-1 terminal. */
  async function openDetachedWindow(extraInitScript = ''): Promise<Page> {
    activeContext = await sharedBrowser.newContext({ viewport: { width: 1600, height: 900 } });
    const page = await activeContext.newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(PRECONFIG);
    await page.addInitScript(`
      window.__mockPreConfigure(function (state) {
        var timestamp = new Date().toISOString();
        state.sessions.push({
          id: 'ct-detached-session', taskId: 'ct-detached-session', projectId: '${PROJECT_ID}', pid: 4003,
          status: 'running', shell: 'bash', cwd: '/mock/command-browser', startedAt: timestamp, exitCode: null,
          resuming: false, transient: true, commandTerminalSlot: '${SLOT}', commandTerminalBranch: 'main',
          commandTerminalLabel: null,
        });
        return { currentProjectId: '${PROJECT_ID}' };
      });
      window.__mockBrowser.seedTaskUrl('${OWNER_KEY}', '${PAGE_URL}');
      window.electronAPI.popOut.descriptor = {
        kind: 'command-terminal',
        params: { projectId: '${PROJECT_ID}', projectName: 'Command Browser Project' },
      };
    `);
    if (extraInitScript) await page.addInitScript(extraInitScript);
    await gotoVite(page, VITE_URL);
    await expect(page.getByTestId('command-terminal-detached')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(1, { timeout: 10000 });
    return page;
  }

  test('the detached window hosts the saved pane over its slot', async () => {
    const page = await openDetachedWindow(
      `window.__mockBrowser.seedCommandTerminalState('${PROJECT_ID}', '${SLOT}', { open: true });`,
    );
    const host = page.getByTestId('command-terminal-browser-host');
    await expect(host.locator(`[data-testid="command-terminal-browser-pane"][data-owner-key="${OWNER_KEY}"]`)).toHaveAttribute('data-visibility', 'showing', { timeout: 10000 });
    const slot = page.locator(`[data-command-terminal-browser-slot="${OWNER_KEY}"]`);
    await expect(slot).toBeVisible();
    await expect.poll(async () => {
      const paneBox = await hostedPane(page).boundingBox();
      const slotBox = await slot.boundingBox();
      if (!paneBox || !slotBox) return false;
      return Math.abs(paneBox.x - slotBox.x) < 6 && Math.abs(paneBox.y - slotBox.y) < 6
        && Math.abs(paneBox.width - slotBox.width) < 6 && Math.abs(paneBox.height - slotBox.height) < 6;
    }, { timeout: 5000 }).toBe(true);
  });

  test('in the detached window an open_pane request opens a closed pane', async () => {
    const page = await openDetachedWindow();
    // Converse of the saved-layout case: nothing is saved, so nothing is open.
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
    await expect(hostedPane(page)).toHaveCount(0);

    await emitAgentOpen(page);

    await expect(page.getByTestId('command-bar-browser-slot')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('command-terminal-browser-host').locator(`[data-owner-key="${OWNER_KEY}"]`))
      .toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
  });

  test('in the detached window an own-work open_pane request mounts the pane behind the terminal', async () => {
    // Decision 46: with the panel showing, an agent using the page itself keeps
    // it out of the user's way. The pane mounts held: hosted, hidden, no slot.
    const page = await openDetachedWindow();
    await expect(hostedPane(page)).toHaveCount(0);

    await emitAgentOpen(page, 'own-work');

    await expect(page.getByTestId('command-terminal-browser-host').locator(`[data-owner-key="${OWNER_KEY}"]`))
      .toHaveAttribute('data-visibility', 'hidden', { timeout: 10000 });
    await expect(page.getByTestId('command-bar-browser-slot')).toHaveCount(0);
  });

  /** Open the detached window on its saved pane, attach a guest, and clear the call logs. */
  async function openDetachedWindowWithGuest(extraInitScript = ''): Promise<Page> {
    const page = await openDetachedWindow(
      `window.__mockBrowser.seedCommandTerminalState('${PROJECT_ID}', '${SLOT}', { open: true });${extraInitScript}`,
    );
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 10000 });
    await registerGuest(page);
    await page.evaluate(() => window.__mockWindowControls.reset());
    return page;
  }

  function waitForWindowClose(page: Page): Promise<void> {
    return expect.poll(() => page.evaluate(() => window.__mockWindowControls.getCalls()), { timeout: 5000 })
      .toContain('close');
  }

  /**
   * What a closing window must not do (Sentry DESKTOP-74): remove its `<webview>`,
   * whose detach throws into a dying embedder, or save the pane as closed, which
   * would stop the main window's panel from bringing it back.
   */
  async function expectPaneKeptThroughClose(
    page: Page,
    savedCallsBefore: number,
    options: { storeStillOpen: boolean } = { storeStillOpen: true },
  ): Promise<void> {
    // The unmount the bug made lands in the commit right after the store change,
    // so two frames are past it.
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const state = await page.evaluate((ownerKey: string) => {
      const webview = document.querySelector('[data-testid="browser-webview"]');
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { browserOpenTasks: Set<string> } } };
      }).__zustandStores;
      return {
        webviewConnected: webview?.isConnected === true,
        open: stores.session.getState().browserOpenTasks.has(ownerKey),
      };
    }, OWNER_KEY);
    expect(state).toEqual({ webviewConnected: true, open: options.storeStillOpen });
    expect(await unregisterCountForGuest(page)).toBe(0);
    const closedSaves = await page.evaluate((before: number) =>
      (window.__mockBrowser?.getPaneCalls() ?? [])
        .slice(before)
        .filter((call) => call.type === 'command-terminal-state' && call.state.open === false).length, savedCallsBefore);
    expect(closedSaves).toBe(0);
  }

  function paneCallCount(page: Page): Promise<number> {
    return page.evaluate(() => (window.__mockBrowser?.getPaneCalls() ?? []).length);
  }

  test('closing the detached window keeps its pane mounted when the guest dies first', async () => {
    const page = await openDetachedWindowWithGuest();
    const callsBefore = await paneCallCount(page);

    await page.getByTestId('popout-close').click();
    await waitForWindowClose(page);
    await destroyGuest(page);

    await expectPaneKeptThroughClose(page, callsBefore);
  });

  test('Stop on the last terminal keeps the pane mounted when main closes it after the window', async () => {
    // Main's close push lands after the window started closing. The mock's own
    // Stop sends it before the close, so hold it back and send it late.
    const page = await openDetachedWindowWithGuest(`
      var originalKillTransient = window.electronAPI.sessions.killTransient;
      window.electronAPI.sessions.killTransient = function (sessionId, options) {
        return originalKillTransient(sessionId, Object.assign({}, options, { respawn: true }));
      };
    `);
    const callsBefore = await paneCallCount(page);

    await page.getByTestId('command-bar-terminate-button').click();
    await waitForWindowClose(page);
    await page.evaluate(({ projectId, ownerKey }) => {
      window.__mockBrowser?.emitPaneCloseRequest(projectId, [ownerKey]);
    }, { projectId: PROJECT_ID, ownerKey: OWNER_KEY });

    await expectPaneKeptThroughClose(page, callsBefore);
  });

  /**
   * Pins the `beforeunload` mark, the host's frozen pane list and the skipped
   * layout save. A close from outside (the OS, main) reaches the renderer only as
   * an unload, so no button or Escape set the flag. Any route that then drops the
   * pane from the store (stood in for by setBrowserOpen false) must neither
   * unmount the `<webview>` nor save the layout as closed.
   */
  test('an unload keeps the pane mounted and unsaved when the store drops it', async () => {
    const page = await openDetachedWindowWithGuest();
    const callsBefore = await paneCallCount(page);

    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await page.evaluate((ownerKey: string) => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { setBrowserOpen: (key: string, open: boolean) => void } } };
      }).__zustandStores;
      stores.session.getState().setBrowserOpen(ownerKey, false);
    }, OWNER_KEY);

    await expectPaneKeptThroughClose(page, callsBefore, { storeStillOpen: false });
  });

  /**
   * Pins the Escape close path marking the window as closing. Escape closes the
   * detached window only when nothing else owns the key, so focus is moved off
   * the terminal first.
   */
  test('Escape closes the detached window and keeps the pane through the guest dying', async () => {
    const page = await openDetachedWindowWithGuest();
    const callsBefore = await paneCallCount(page);

    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await waitForWindowClose(page);
    await destroyGuest(page);

    await expectPaneKeptThroughClose(page, callsBefore);
  });

  /** The main window with its panel up, the pane open on a registered guest, and that layout saved. */
  async function openMainWindowWithGuest(): Promise<Page> {
    const page = await openFreshPage();
    await seedUrl(page);
    await openPanel(page);
    await page.getByTestId('command-bar-browser-toggle').click();
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });
    await registerGuest(page);
    await expect.poll(() => savedOpenStates(page), { timeout: 5000 }).toEqual([true]);
    return page;
  }

  // The title bar, Alt+F4 and the OS all reach the main window as an unload.
  test('closing the main window keeps its pane mounted when the guest dies first', async () => {
    const page = await openMainWindowWithGuest();
    const callsBefore = await paneCallCount(page);

    await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await destroyGuest(page);

    await expectPaneKeptThroughClose(page, callsBefore);
  });

  // The converse: with no close under way, a dead guest still closes its pane and saves that.
  test('a guest that dies while the main window stays open closes its pane and saves it closed', async () => {
    const page = await openMainWindowWithGuest();

    await destroyGuest(page);

    await expect(hostedPane(page)).toHaveCount(0, { timeout: 5000 });
    await expect.poll(() => savedOpenStates(page), { timeout: 5000 }).toEqual([true, false]);
  });

  test('a saved layout reopens the pane on first mount of its slot', async () => {
    const page = await openFreshPage(`
      window.__mockBrowser.seedTaskUrl('${OWNER_KEY}', '${PAGE_URL}');
      window.__mockBrowser.seedCommandTerminalState('${PROJECT_ID}', '${SLOT}', { open: true, ratio: 0.6 });
    `);
    await openPanel(page);

    // Nobody clicked the pill: the saved layout opened it.
    const slot = page.getByTestId('command-bar-browser-slot');
    await expect(slot).toBeVisible({ timeout: 10000 });
    await expect(hostedPane(page)).toHaveAttribute('data-visibility', 'showing', { timeout: 5000 });

    // The terminal keeps 60 percent of the row, so the slot is about 40.
    await expect.poll(async () => {
      const slotBox = await slot.boundingBox();
      const rowBox = await slot.locator('xpath=..').boundingBox();
      if (!slotBox || !rowBox || rowBox.width === 0) return 0;
      return slotBox.width / rowBox.width;
    }, { timeout: 5000 }).toBeLessThan(0.47);
    const slotBox = await slot.boundingBox();
    const rowBox = await slot.locator('xpath=..').boundingBox();
    expect(slotBox!.width / rowBox!.width).toBeGreaterThan(0.3);
  });
});
