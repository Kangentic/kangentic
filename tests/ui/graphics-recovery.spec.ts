/**
 * UI tests for the graphics recovery surfaces (Sentry DESKTOP-18 / DESKTOP-W):
 * the one-time toast App.tsx raises from `gpuHealth.readStatus()`, and the
 * Settings > Performance row that is the standing record and the way back.
 *
 * Why the toast is PULLED and not pushed is the thing these tests protect. Both
 * facts are decided in main during boot, when a `webContents.send` can land
 * before the renderer has registered any listener and be dropped silently, and
 * the escalation record behind them is already cleared by then - so a dropped
 * push would lose the notice permanently. The mock mirrors main's consume-on-
 * read, so "fires exactly once" is a real assertion here rather than a
 * coincidence of test ordering.
 *
 * Every "no toast" case counts through `toastCountRightNow` rather than
 * `toHaveCount(0)`, for the same reason it does in idle-toast.spec.ts: a toast
 * that auto-dismisses inside the retry window makes a negative case pass
 * against code that raised one. That file also pushes `durationSeconds` out to
 * a minute; this one cannot, because the notice fires during bootstrap and a
 * post-load config patch arrives too late to reach it. The auto-dismiss case
 * below calibrates against a control toast instead.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, toastCountRightNow, gotoVite } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-graphics-recovery';

/** How long to let a toast that should NOT exist have to show up. */
const NEGATIVE_ASSERTION_BUDGET_MS = 300;

interface LaunchOptions {
  /** Arms main's one-shot notice for this launch. */
  noticePending?: boolean;
  /** Whether this launch is actually running without acceleration. */
  softwareRendering?: boolean;
  /** Seeds the persisted setting the Performance tab reads. */
  graphicsAccelerationEnabled?: boolean;
  graphicsAccelerationOffBy?: 'app' | 'user' | null;
  /**
   * Simulates main's whenReady write landing AFTER this renderer's first
   * config read: the mock's first config.get()/getGlobal() call reports the
   * seeded (stale) `graphicsAccelerationEnabled`, and every call after that
   * reports main's real write instead.
   */
  accelerationWriteLandsAfterBoot?: boolean;
  /** Makes the mock's gpuHealth.readStatus() invoke reject instead of resolving. */
  readStatusRejects?: boolean;
  /**
   * Skips seeding a current project, so `currentProject` stays null through
   * boot. `useProjectSwitchEffect` re-reads config as a side effect of ITS
   * OWN cold-path project switch, entirely independent of the GPU notice -
   * with a project seeded, that incidental re-read races the notice's own
   * re-read and can mask the very bug accelerationWriteLandsAfterBoot exists
   * to catch. Settings > Performance is a `category: 'system'` tab (see
   * settings-tab-scope.md) and renders with no project open, so this is safe
   * for a Performance-tab-only assertion.
   */
  omitProject?: boolean;
  /** Makes the mock's gpuHealth.setAccelerationAndRestart() reject. */
  restartRejects?: boolean;
}

async function launchWithState(
  options: LaunchOptions = {},
): Promise<{ browser: Browser; page: Page; pageErrors: Error[] }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();

  const pageErrors: Error[] = [];
  page.on('pageerror', (error) => pageErrors.push(error));

  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(`
    window.__mockGpuNoticePending = ${options.noticePending === true};
    window.__mockGpuSoftwareRendering = ${options.softwareRendering === true};
    window.__mockGraphicsAccelerationWriteLandsAfterBoot = ${options.accelerationWriteLandsAfterBoot === true};
    window.__mockGpuHealthReadStatusRejects = ${options.readStatusRejects === true};
    window.__mockGraphicsRestartRejects = ${options.restartRejects === true};
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Graphics Recovery Test',
        path: '/mock/graphics-recovery-test',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      state.DEFAULT_SWIMLANES.forEach(function (s, i) {
        state.swimlanes.push(Object.assign({}, s, {
          id: 'lane-gfx-' + s.name.toLowerCase().replace(/\\s+/g, '-'),
          position: i,
          created_at: ts,
        }));
      });

      state.config.graphicsAccelerationEnabled = ${options.graphicsAccelerationEnabled ?? true};
      state.config.graphicsAccelerationOffBy = ${
        options.graphicsAccelerationOffBy ? `'${options.graphicsAccelerationOffBy}'` : 'null'
      };
      // Seeded (not left undefined) so App.tsx's one-time onboardedProjectIds
      // backfill never fires an incidental updateConfig() during boot. That
      // call is otherwise a config-read confound for the re-read test below.
      state.config.onboardedProjectIds = [];

      return ${options.omitProject ? '{}' : `{ currentProjectId: '${PROJECT_ID}' }`};
    });
  `);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });

  return { browser, page, pageErrors };
}

/** Opens the settings panel straight to Performance, the way the toast's own
 *  action does (setLastSettingsTab + setSettingsOpen). */
async function openPerformanceTab(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores: { config: { getState: () => Record<string, unknown> } };
    }).__zustandStores;
    const state = stores.config.getState();
    (state.setLastSettingsTab as (tab: string) => void)('performance');
    (state.setSettingsOpen as (open: boolean) => void)(true);
  });
}

test.describe('the graphics recovery toast', () => {
  test('fires on the launch that recovered, and carries a Settings button', async () => {
    const { browser, page } = await launchWithState({ noticePending: true, softwareRendering: true });
    try {
      const toast = page.getByTestId('toast');
      await expect(toast).toHaveCount(1);
      await expect(toast.getByTestId('toast-title')).toHaveText('Graphics acceleration off');
      await expect(toast.getByTestId('toast-body')).toHaveText('Repeated failures shut down your last run.');

      // No cause claim and no tally. Both were cut deliberately: we never
      // established what killed the GPU process, and a failure count is
      // evidence for us rather than guidance for the reader.
      await expect(toast).not.toContainText(/driver/i);
      await expect(toast).not.toContainText(/\d/);

      // The action is the only route the toast offers, and the value it leads
      // to IS the undo.
      await expect(toast.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('draws the Settings button below the body, not inside it', async () => {
    // Structural, not pixel-based: cross-platform-parity.md forbids
    // pixel-exact layout assertions (they differ across OS and CI), so this
    // checks DOM order instead of coordinates. A persistent toast's one button
    // sits in its own row after the body, at the card's bottom right, so it
    // never splits the sentence it belongs to.
    const { browser, page } = await launchWithState({ noticePending: true, softwareRendering: true });
    try {
      const toast = page.getByTestId('toast');
      await expect(toast).toHaveCount(1);
      const actionButton = toast.getByTestId('toast-action');
      await expect(actionButton).toHaveText('Settings');

      const placement = await toast.evaluate((card) => {
        const body = card.querySelector('[data-testid="toast-body"]');
        const button = card.querySelector('[data-testid="toast-action"]');
        if (!body || !button) return null;
        return {
          insideBody: body.contains(button),
          afterBody: (body.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        };
      });
      expect(placement, 'the toast has no body or no action button').not.toBeNull();
      expect(placement?.insideBody, 'the action button renders inside the body').toBe(false);
      expect(placement?.afterBody, 'the action button renders before the body').toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('never auto-dismisses, while an ordinary toast raised beside it does', async () => {
    // Calibrated against a CONTROL toast rather than against a wait alone.
    // Seeding the config duration before boot does not reach the store in
    // time (the notice fires during bootstrap), and asserting "still here
    // after N seconds" against an unknown default is how a test like this
    // passes vacuously - it did, on the first version of this case. A control
    // raised with no duration takes whatever the default is, so if it is gone
    // and the notice is not, the difference is the notice's own `persistent: true`.
    const { browser, page } = await launchWithState({ noticePending: true, softwareRendering: true });
    try {
      await expect(page.getByTestId('toast')).toHaveCount(1);

      await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores: { toast: { getState: () => Record<string, unknown> } };
        }).__zustandStores;
        (stores.toast.getState().addToast as (input: Record<string, unknown>) => void)({
          title: 'Control',
          message: 'An ordinary timed toast.',
        });
      });
      await expect(page.getByTestId('toast')).toHaveCount(2);

      // Past the mock's 4s default plus its exit transition and the 1s
      // removal fallback.
      await page.waitForTimeout(6500);

      const toasts = page.getByTestId('toast');
      await expect(
        toasts,
        'the control toast should have auto-dismissed on the configured default; if it is still here the calibration is broken and this test proves nothing',
      ).toHaveCount(1);
      await expect(
        toasts.getByTestId('toast-title'),
        'the recovery notice must outlive an ordinary toast raised beside it, which it can only do by being persistent',
      ).toHaveText('Graphics acceleration off');
    } finally {
      await browser.close();
    }
  });

  test('stays silent on a normal launch', async () => {
    const { browser, page } = await launchWithState();
    try {
      await page.waitForTimeout(NEGATIVE_ASSERTION_BUDGET_MS);
      expect(await toastCountRightNow(page)).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test('stays silent on a later software-rendered launch, once main has consumed the notice', async () => {
    // The standing record from here on is the Settings row, not a toast on
    // every start.
    const { browser, page } = await launchWithState({ noticePending: false, softwareRendering: true });
    try {
      await page.waitForTimeout(NEGATIVE_ASSERTION_BUDGET_MS);
      expect(await toastCountRightNow(page)).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test('boots cleanly with no toast when gpuHealth.readStatus() rejects', async () => {
    // The overwhelming majority of users never have a graphics problem, so
    // this is the one bootstrap invoke every one of them still makes.
    // App.tsx guards it with a `.catch` on the invoke AND a trailing `.catch`
    // on the handler body; this pins that neither leaves a hole a missing or
    // throwing handler could break boot through.
    const { browser, page, pageErrors } = await launchWithState({ readStatusRejects: true });
    try {
      // launchWithState() already waited for `text=Kangentic` to render before
      // returning, which is itself proof the boot effect ran to completion
      // past the rejection - a hung or crashed boot would have timed that out.
      await page.waitForTimeout(NEGATIVE_ASSERTION_BUDGET_MS);
      expect(await toastCountRightNow(page)).toBe(0);
      expect(
        pageErrors.map((error) => error.message),
        'a rejected readStatus() must not surface as an unhandled page error',
      ).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('opens Settings on Performance when the action is clicked', async () => {
    // omitProject: an open project raises the onboarding checklist (this spec
    // seeds an empty onboardedProjectIds), and while any dialog is open a
    // toast's action button is off. Performance is a system tab and renders
    // with no project open.
    const { browser, page } = await launchWithState({ noticePending: true, softwareRendering: true, omitProject: true });
    try {
      await page.getByTestId('toast').getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(page.getByText('Graphics acceleration', { exact: true })).toBeVisible();
      await expect(page.getByText('Animations', { exact: true })).toBeVisible();
    } finally {
      await browser.close();
    }
  });
});

test.describe('Settings > Performance', () => {
  test('re-reads config after the notice fires, so the toggle is not stale', async () => {
    // Main writes graphicsAccelerationEnabled: false during whenReady, which
    // may land AFTER this renderer already read config at boot. App.tsx's
    // notice handler re-reads config before raising the toast for exactly
    // this reason - without it, Settings > Performance would keep showing
    // the toggle ON for the rest of a session that is demonstrably running
    // without acceleration.
    //
    // Seeding graphicsAccelerationEnabled: false into the mock's INITIAL
    // config (as the other cases in this describe block do) cannot tell
    // "the re-read happened" apart from "config was already correct at
    // boot" - deleting the re-read would not fail that case. Seeding the
    // STALE `true` value and arming accelerationWriteLandsAfterBoot makes the
    // mock's config.get()/getGlobal() report the seeded value for their own
    // documented stale-call budget and main's real write after that, so only
    // a genuine extra read beyond that budget can produce the corrected
    // toggle.
    //
    // omitProject: true is load-bearing, not incidental. With a project open,
    // useProjectSwitchEffect's cold-path switch re-reads config a SECOND time
    // once the project resolves - entirely unrelated to the GPU notice - and
    // that incidental read would consume the mock's stale-call budget on its
    // own, making this pass whether or not App.tsx's own re-read exists. With
    // no project, that hook only ever runs its inert null branch once, on
    // mount, and never again (see the mock's comment on the budget for the
    // exact accounting).
    const { browser, page } = await launchWithState({
      noticePending: true,
      softwareRendering: true,
      graphicsAccelerationEnabled: true,
      accelerationWriteLandsAfterBoot: true,
      omitProject: true,
    });
    try {
      await expect(page.getByTestId('toast')).toHaveCount(1);
      await openPerformanceTab(page);
      await expect(page.getByRole('switch', { name: 'Graphics acceleration' })).toHaveAttribute(
        'aria-checked',
        'false',
      );
    } finally {
      await browser.close();
    }
  });

  test('explains the downgrade only when Kangentic was the one that made it', async () => {
    const { browser, page } = await launchWithState({
      softwareRendering: true,
      graphicsAccelerationEnabled: false,
      graphicsAccelerationOffBy: 'app',
    });
    try {
      await openPerformanceTab(page);
      const notice = page.getByTestId('graphics-acceleration-notice');
      await expect(notice).toBeVisible();
      await expect(notice).toContainText('Kangentic turned this off after repeated failures.');
    } finally {
      await browser.close();
    }
  });

  test('turning it off asks to restart, and Cancel leaves the saved value and the switch alone', async () => {
    // The graphics mode is chosen before the app is ready, so a save with no
    // restart would leave the switch disagreeing with how the app renders.
    // Cancel must save nothing, which is what snaps the switch back.
    //
    // omitProject in each restart test: this spec seeds an empty
    // onboardedProjectIds, so an open project raises the onboarding checklist,
    // whose backdrop takes the clicks. Performance is a system tab and renders
    // with no project open.
    const { browser, page } = await launchWithState({ omitProject: true });
    try {
      await openPerformanceTab(page);
      const graphicsSwitch = page.getByRole('switch', { name: 'Graphics acceleration' });
      await expect(graphicsSwitch).toHaveAttribute('aria-checked', 'true');
      await graphicsSwitch.click();

      const dialog = page.getByTestId('graphics-restart-confirm');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Restart without graphics acceleration?');
      await expect(dialog).toContainText('Kangentic restarts to apply this.');
      await dialog.getByRole('button', { name: 'Cancel' }).click();

      await expect(dialog).toHaveCount(0);
      await expect(graphicsSwitch).toHaveAttribute('aria-checked', 'true');
      const requests = await page.evaluate(() => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? []);
      expect(requests).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test('Restart now saves the new value and restarts in one call', async () => {
    const { browser, page } = await launchWithState({ omitProject: true });
    try {
      await openPerformanceTab(page);
      const graphicsSwitch = page.getByRole('switch', { name: 'Graphics acceleration' });
      await graphicsSwitch.click();
      const dialog = page.getByTestId('graphics-restart-confirm');
      await dialog.getByRole('button', { name: 'Restart now' }).click();

      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(
        () => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? [],
      )).toEqual([false]);
      // The mock applied the save the relaunched app would read.
      await expect(graphicsSwitch).toHaveAttribute('aria-checked', 'false');
    } finally {
      await browser.close();
    }
  });

  test('turning it back on after Kangentic turned it off asks to restart with acceleration', async () => {
    const { browser, page } = await launchWithState({
      softwareRendering: true,
      graphicsAccelerationEnabled: false,
      graphicsAccelerationOffBy: 'app',
      omitProject: true,
    });
    try {
      await openPerformanceTab(page);
      await page.getByRole('switch', { name: 'Graphics acceleration' }).click();
      const dialog = page.getByTestId('graphics-restart-confirm');
      await expect(dialog).toContainText('Restart with graphics acceleration?');
      await dialog.getByRole('button', { name: 'Restart now' }).click();

      await expect.poll(() => page.evaluate(
        () => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? [],
      )).toEqual([true]);
      await expect(page.getByTestId('graphics-acceleration-notice')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('says so when the restart fails, and leaves the switch on the saved value', async () => {
    const { browser, page } = await launchWithState({ restartRejects: true, omitProject: true });
    try {
      await openPerformanceTab(page);
      const graphicsSwitch = page.getByRole('switch', { name: 'Graphics acceleration' });
      await graphicsSwitch.click();
      const dialog = page.getByTestId('graphics-restart-confirm');
      await dialog.getByRole('button', { name: 'Restart now' }).click();

      await expect(dialog).toHaveCount(0);
      const failureToast = page.getByTestId('toast').filter({ hasText: "Couldn't restart" });
      await expect(failureToast).toHaveCount(1);
      await expect(failureToast.getByTestId('toast-body')).toHaveText('Restart Kangentic to apply the change.');
      await expect(graphicsSwitch).toHaveAttribute('aria-checked', 'true');
    } finally {
      await browser.close();
    }
  });

  test('a second confirm while the restart is still pending sends only one request', async () => {
    // ConfirmDialog has no debounce of its own (its buttons are never
    // disabled), so PerformanceTab guards confirmGraphicsRestart with
    // restartInFlightRef: a second confirm before the first
    // setAccelerationAndRestart call resolves must return early rather than
    // asking main to save and restart twice. The mock's hold flag keeps the
    // first call pending so the dialog stays open (pendingGraphicsAcceleration
    // is only cleared in confirmGraphicsRestart's finally) long enough to
    // drive a second click at it.
    const { browser, page } = await launchWithState({ omitProject: true });
    try {
      await openPerformanceTab(page);
      await page.evaluate(() => {
        (window as unknown as { __mockGraphicsRestartHold?: boolean }).__mockGraphicsRestartHold = true;
      });

      await page.getByRole('switch', { name: 'Graphics acceleration' }).click();
      const dialog = page.getByTestId('graphics-restart-confirm');
      await expect(dialog).toBeVisible();
      const restartButton = dialog.getByRole('button', { name: 'Restart now' });

      await restartButton.click();
      await expect.poll(() => page.evaluate(
        () => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? [],
      )).toHaveLength(1);

      // The dialog is still open (the first call is held pending), so this is
      // exactly the double confirm the guard exists for.
      await expect(dialog).toBeVisible();
      await restartButton.click();

      // No poll here on purpose: restartInFlightRef's guard is a synchronous
      // early return, with nothing awaited before it. If the guard were
      // deleted, the second click's call would already have pushed a second
      // entry by the time the click's own event dispatch (already awaited
      // above) completed, so checking immediately is deterministic, not a
      // race against a future async write.
      const requestsAfterSecondConfirm = await page.evaluate(
        () => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? [],
      );
      expect(
        requestsAfterSecondConfirm,
        'a second confirm while the first setAccelerationAndRestart call is still pending must not reach main a second time',
      ).toHaveLength(1);

      // Release the held call so the dialog can finish its own close, and
      // leave nothing pending for the browser teardown below.
      await page.evaluate(() => {
        const release = (window as unknown as { __mockGraphicsRestartHoldRelease?: () => void })
          .__mockGraphicsRestartHoldRelease;
        if (release) release();
      });
      await expect(dialog).toHaveCount(0);
      const finalRequests = await page.evaluate(
        () => (window as unknown as { __mockGraphicsRestartRequests?: boolean[] }).__mockGraphicsRestartRequests ?? [],
      );
      expect(finalRequests).toEqual([false]);
    } finally {
      await browser.close();
    }
  });

  test('the restart dialog shows the restart icon, not the warning triangle', async () => {
    // ConfirmDialog falls back to the warning triangle
    // (TriangleExclamationPoint, which still also carries the older
    // triangle-alert classes) unless the caller supplies its own icon.
    // PerformanceTab passes RotateCw for this dialog because a restart
    // is not a warning; this pins that the icon prop is actually rendered
    // instead of ignored.
    const { browser, page } = await launchWithState({ omitProject: true });
    try {
      await openPerformanceTab(page);
      await page.getByRole('switch', { name: 'Graphics acceleration' }).click();

      const dialog = page.getByTestId('graphics-restart-confirm');
      await expect(dialog).toBeVisible();

      await expect(dialog.locator('svg.lucide-rotate-cw')).toHaveCount(1);
      await expect(
        dialog.locator('svg.lucide-triangle-exclamation-point, svg.lucide-triangle-alert, svg.lucide-alert-triangle'),
      ).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('says nothing when the user turned it off themselves', async () => {
    // The whole reason `graphicsAccelerationOffBy` exists. Explaining a choice
    // back to the person who made it is noise, and a later GPU failure must
    // not rewrite it either.
    const { browser, page } = await launchWithState({
      softwareRendering: true,
      graphicsAccelerationEnabled: false,
      graphicsAccelerationOffBy: 'user',
    });
    try {
      await openPerformanceTab(page);
      await expect(page.getByText('Graphics acceleration', { exact: true })).toBeVisible();
      await expect(page.getByTestId('graphics-acceleration-notice')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});
