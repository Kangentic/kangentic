/**
 * How a toast behaves, app-wide.
 *
 * - Every toast has a title over its body. A timed toast draws a 2px
 *   countdown line along its bottom edge; a persistent one draws none and is
 *   the only kind with a button.
 * - Hovering a timed toast holds its countdown until the pointer leaves, even
 *   a click-through card: the hold comes from the container tracking the
 *   pointer, never from the card taking it.
 * - A card about one thing (a task, a list, a workflow, a folder) opens it on
 *   a click and closes, unless it also has a button: then it stays, so the
 *   button is still there. A card that opens nothing stays click-through.
 * - While a dialog, the settings panel or the search palette is open, a toast's
 *   X and Copy still work and leave focus where it was. Its card and its action
 *   button do not, including under a panel opened by keyboard with the pointer
 *   resting on a toast.
 * - A press on a toast never closes the overlay whose backdrop is under it.
 * - With Animations off the line steps once a second instead of moving.
 * - A pop-out window shows toasts too.
 *
 * Toasts are raised straight through the store (`__zustandStores.toast` in the
 * app, the module itself in a pop-out), so these cases pin the toast and not
 * any one call site.
 *
 * Tier: UI (headless Chromium). Every case owns its page.
 */
import { test, expect, chromium } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { createProject, launchPage, toastCountRightNow, waitForBoard, waitForViteReady, gotoVite } from './helpers';
import type { ToastInput } from '../../src/renderer/stores/toast-store';

test.describe.configure({ mode: 'parallel' });

interface ToastStoreHandle {
  getState: () => {
    addToast: (input: ToastInput) => string;
    toasts: Array<{ id: string; runningSince: number | null }>;
  };
}

/** Raise a toast in the app. `opensFlag` gives it an onOpen that sets a window flag. */
async function raiseToast(page: Page, input: Omit<ToastInput, 'onOpen'>, opensFlag?: string): Promise<string> {
  return page.evaluate(({ toastInput, flag }) => {
    const store = (window as unknown as { __zustandStores: { toast: ToastStoreHandle } }).__zustandStores.toast;
    const onOpen = flag
      ? () => { (window as unknown as Record<string, boolean>)[flag] = true; }
      : undefined;
    return store.getState().addToast({ ...toastInput, onOpen } as ToastInput);
  }, { toastInput: input, flag: opensFlag });
}

async function readFlag(page: Page, flag: string): Promise<boolean> {
  return page.evaluate((name) => (window as unknown as Record<string, boolean | undefined>)[name] === true, flag);
}

async function heldStateOf(page: Page, id: string): Promise<boolean | null> {
  return page.evaluate((toastId) => {
    const store = (window as unknown as { __zustandStores: { toast: ToastStoreHandle } }).__zustandStores.toast;
    const toast = store.getState().toasts.find((candidate) => candidate.id === toastId);
    return toast ? toast.runningSince === null : null;
  }, id);
}

/** Whether a click at an element's centre lands on it (occlusion-aware, unlike boundingBox). */
async function hitTestable(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    if (!element) return false;
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2));
    return !!hit && element.contains(hit);
  }, selector);
}

async function cardCentre(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId('toast').first().boundingBox();
  if (!box) throw new Error('the toast has no bounding box');
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

/** A real click at an element's centre, whatever is on top there. `locator.click()` would wait for a covered or disabled one instead. */
async function clickCentre(page: Page, selector: string): Promise<void> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} has no bounding box`);
  await page.mouse.click(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
}

/** Open New Task on the To Do column and return its title field, focused. */
async function openNewTask(page: Page): Promise<Locator> {
  await page.locator('[data-swimlane-name="To Do"]').locator('text=Add task').click();
  const title = page.locator('input[placeholder="Task title"]');
  await expect(title).toBeVisible();
  await title.click();
  return title;
}

/** Whether a press at a point lands on the backdrop itself: an element around the overlay's content, or beside it, and no part of it. */
async function backdropIsAt(page: Page, contentSelector: string, point: { x: number; y: number }): Promise<boolean> {
  return page.evaluate(({ selector, x, y }) => {
    const content = document.querySelector(selector);
    const hit = document.elementFromPoint(x, y);
    if (!content || !hit || content.contains(hit)) return false;
    return hit.contains(content) || hit.matches('[data-testid="command-window-backdrop"]');
  }, { selector: contentSelector, x: point.x, y: point.y });
}

/** Every overlay that closes on a click on its own backdrop. */
const BACKDROP_OVERLAYS: Array<{ name: string; content: string; open: (page: Page) => Promise<void> }> = [
  {
    name: 'a dialog',
    content: '[data-testid="new-task-dialog"]',
    open: async (page) => { await openNewTask(page); },
  },
  {
    name: 'the settings panel',
    content: '[data-testid="settings-panel"]',
    open: async (page) => {
      await page.locator('[data-testid="settings-button"]').click();
      await expect(page.getByTestId('settings-panel')).toBeVisible();
    },
  },
  {
    name: 'the search palette',
    content: '[data-testid="search-palette-card"]',
    open: async (page) => {
      await page.getByTestId('open-search-button').click();
      await expect(page.getByTestId('search-palette-card')).toBeVisible();
    },
  },
  {
    name: 'the Command Terminal',
    content: '[data-testid="command-terminal-panel"]',
    open: async (page) => {
      await page.keyboard.press('Control+Shift+P');
      await expect(page.getByTestId('command-terminal-panel')).toBeVisible();
    },
  },
];

test.describe('toast behavior', () => {
  test('a timed toast shows its title, its body and a countdown line, and no button', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Task moved', message: '"Fix login redirect" is now in Code Review.', durationMs: 30_000 });
      const toast = page.getByTestId('toast');
      await expect(toast).toHaveCount(1);
      await expect(toast.getByTestId('toast-title')).toHaveText('Task moved');
      await expect(toast.getByTestId('toast-body')).toHaveText('"Fix login redirect" is now in Code Review.');
      await expect(toast.getByTestId('toast-countdown')).toHaveCount(1);
      // toast-count-ok: a part of a toast still on screen (its countdown is 30s), not whether a toast appeared.
      await expect(toast.getByTestId('toast-action')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  // #1188: a failure main reported to Sentry says so in one fixed line under the
  // body; a failure it did not report (a refusal, reporting off) says nothing.
  test('a reported failure draws its line on one line under the body, and an unreported one draws none', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, {
        title: "Couldn't resume session",
        message: "Cannot read properties of undefined (reading 'cwd').",
        variant: 'warning',
        reported: true,
        durationMs: 30_000,
      });
      const toast = page.getByTestId('toast');
      await expect(toast).toHaveCount(1);
      const line = toast.getByTestId('toast-reported');
      await expect(line).toHaveText('This issue has been automatically reported to Kangentic');
      const geometry = await page.evaluate(() => {
        const body = document.querySelector('[data-testid="toast-body"]')!.getBoundingClientRect();
        const reported = document.querySelector('[data-testid="toast-reported"] span')!.getBoundingClientRect();
        return { bodyBottom: body.bottom, lineTop: reported.top, lineHeight: reported.height };
      });
      expect(geometry.lineTop).toBeGreaterThanOrEqual(geometry.bodyBottom);
      // One line of 12px text at a 16px line height; a wrap would double it.
      expect(geometry.lineHeight).toBeLessThan(24);

      await raiseToast(page, { title: "Couldn't resume session", message: 'The task is in Done.', variant: 'warning', durationMs: 30_000 });
      await expect(toast).toHaveCount(2);
      // toast-count-ok: a part of a toast still on screen (both count down 30s), not whether a toast appeared.
      await expect(page.getByTestId('toast-reported')).toHaveCount(1);
    } finally {
      await browser.close();
    }
  });

  // #1188: the Copy button on an error toast copies title, body and, for a
  // reported failure, the reported line; an unreported one copies no such line.
  test('the Copy button copies the title and body, and the reported line only for a reported failure', async () => {
    const { browser, page } = await launchPage();
    try {
      await page.evaluate(() => {
        const copied: string[] = [];
        (window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { copied.push(text); } },
        });
      });
      const copiedTexts = () => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);

      await test.step('a reported error copies the reported line under the body', async () => {
        await raiseToast(page, {
          title: "Couldn't resume session",
          message: "Cannot read properties of undefined (reading 'cwd').",
          variant: 'error',
          reported: true,
          durationMs: 30_000,
        });
        const reportedToast = page.getByTestId('toast').filter({ hasText: "Couldn't resume session" });
        await expect(reportedToast).toHaveCount(1);
        await reportedToast.getByTestId('toast-copy').click();
        await expect.poll(copiedTexts).toEqual([
          "Couldn't resume session\nCannot read properties of undefined (reading 'cwd').\nThis issue has been automatically reported to Kangentic",
        ]);
      });

      await test.step('an unreported error copies only the title and body', async () => {
        await raiseToast(page, { title: "Couldn't reset session", message: 'The task is in Done.', variant: 'error', durationMs: 30_000 });
        const plainToast = page.getByTestId('toast').filter({ hasText: "Couldn't reset session" });
        await expect(plainToast).toHaveCount(1);
        await plainToast.getByTestId('toast-copy').click();
        await expect.poll(async () => (await copiedTexts()).length).toBe(2);
        expect((await copiedTexts())[1]).toBe("Couldn't reset session\nThe task is in Done.");
      });
    } finally {
      await browser.close();
    }
  });

  // #1188: the one notice after a crash whose report Sentry accepted. Main holds
  // it until the main window takes it, on mount and on each ping.
  test('the crash notice shows on mount and again when main pings with a new one, each with the reported line', async () => {
    const { browser, page } = await launchPage({
      beforeLoad: (target) => target.addInitScript(() => {
        (window as unknown as { __mockCrashNoticePending: unknown }).__mockCrashNoticePending = { kind: 'app', crashedAt: null };
      }),
    });
    try {
      const appCrash = page.getByTestId('toast').filter({ hasText: 'Kangentic crashed' });
      await expect(appCrash).toHaveCount(1);
      await expect(appCrash.getByTestId('toast-body')).toHaveText('The last run ended in a crash.');
      await expect(appCrash.getByTestId('toast-reported')).toHaveText('This issue has been automatically reported to Kangentic');

      await page.evaluate(() => {
        (window as unknown as { __mockFireCrashNotice: (notice: unknown) => void }).__mockFireCrashNotice({ kind: 'window', crashedAt: null });
      });
      const windowCrash = page.getByTestId('toast').filter({ hasText: 'The window crashed and reloaded' });
      await expect(windowCrash).toHaveCount(1);
      await expect(windowCrash.getByTestId('toast-body')).toHaveText('Your agents kept running.');
      await expect(windowCrash.getByTestId('toast-reported')).toHaveCount(1);
    } finally {
      await browser.close();
    }
  });

  test('a persistent toast shows its button and its age, and draws no countdown', async () => {
    const { browser, page } = await launchPage();
    try {
      await page.evaluate(() => {
        const store = (window as unknown as { __zustandStores: { toast: ToastStoreHandle } }).__zustandStores.toast;
        store.getState().addToast({
          title: '2 idle agents paused',
          message: 'Kangentic paused them to free memory.',
          persistent: true,
          since: new Date().toISOString(),
          action: { label: 'Review', icon: 'review', onClick: () => { (window as unknown as Record<string, boolean>).__reviewed = true; } },
        });
      });
      const toast = page.getByTestId('toast');
      await expect(toast).toHaveAttribute('data-persistent', 'true');
      // toast-count-ok: a part of a persistent toast, which never dismisses itself, not whether a toast appeared.
      await expect(toast.getByTestId('toast-countdown')).toHaveCount(0);
      await expect(toast.getByTestId('toast-age')).toBeVisible();
      await toast.getByTestId('toast-action').click();
      await expect.poll(() => readFlag(page, '__reviewed')).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('hovering a click-through toast holds its countdown until the pointer leaves', async () => {
    // The hold and the countdown after it take 8.5 seconds on their own, over half
    // of the tier's 15s limit before the page has booted.
    test.slow();
    const { browser, page } = await launchPage();
    try {
      // Long enough that a starved CI worker still reaches the card before the
      // countdown ends; the hold has to land on a toast that is still up.
      const id = await raiseToast(page, { title: 'Saved', message: 'Column order saved.', durationMs: 4000 });
      await expect(page.getByTestId('toast')).toHaveCount(1);
      const centre = await cardCentre(page);

      await page.mouse.move(centre.x - 5, centre.y);
      await page.mouse.move(centre.x, centre.y);
      await expect.poll(() => heldStateOf(page, id)).toBe(true);

      // Longer than the whole countdown: a toast whose hold did not take would
      // be gone by now. A fixed wait, because what is asserted is that nothing
      // happens.
      await page.waitForTimeout(4500);
      expect(await toastCountRightNow(page)).toBe(1);

      await page.mouse.move(5, 5);
      await expect.poll(() => toastCountRightNow(page), { timeout: 8000 }).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test('a card that opens nothing lets a click through to what is under it', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Saved', message: 'Column order saved.', durationMs: 30_000 });
      await expect(page.getByTestId('toast')).toHaveCount(1);

      expect(await hitTestable(page, '[data-testid="toast-body"]'), 'the body ate the click').toBe(false);
      expect(await hitTestable(page, '[data-testid="toast-countdown"]'), 'the countdown line ate the click').toBe(false);
      expect(await hitTestable(page, '[data-testid="toast-dismiss"]'), 'the dismiss X is not clickable').toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('a card that opens something opens it on a click, then closes', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Agent finished', message: '"Fix login redirect" is waiting on you.', durationMs: 30_000 }, '__opened');
      await expect(page.getByTestId('toast')).toHaveCount(1);
      expect(await hitTestable(page, '[data-testid="toast-body"]')).toBe(true);

      await page.getByTestId('toast-body').click();

      await expect.poll(() => readFlag(page, '__opened')).toBe(true);
      await expect.poll(() => toastCountRightNow(page), { timeout: 5000 }).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test('a card that opens something and has a button opens on a click and stays, so the button is still there', async () => {
    const { browser, page } = await launchPage();
    try {
      await page.evaluate(() => {
        const store = (window as unknown as { __zustandStores: { toast: ToastStoreHandle } }).__zustandStores.toast;
        const flags = window as unknown as Record<string, boolean>;
        store.getState().addToast({
          title: 'Automation failed',
          message: '"Fix login redirect": "Notify the channel" failed on Code Review.',
          persistent: true,
          onOpen: () => { flags.__opened = true; },
          action: { label: 'Run again', icon: 'retry', onClick: () => { flags.__ranAgain = true; } },
        });
      });
      await expect(page.getByTestId('toast')).toHaveCount(1);

      await page.getByTestId('toast-body').click();
      await expect.poll(() => readFlag(page, '__opened')).toBe(true);

      // Longer than the card's exit fallback (1s): a card that started to close
      // on the click would be gone by now. A fixed wait, because what is
      // asserted is that nothing happens.
      await page.waitForTimeout(1500);
      expect(await toastCountRightNow(page)).toBe(1);
      expect(await readFlag(page, '__ranAgain')).toBe(false);

      // The button still works after the card opened its subject.
      await page.getByTestId('toast-action').click();
      await expect.poll(() => readFlag(page, '__ranAgain')).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('the dismiss X on a card that opens something closes it without opening', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Agent finished', message: '"Fix login redirect" is waiting on you.', durationMs: 30_000 }, '__opened');
      await page.getByTestId('toast-dismiss').click();

      await expect.poll(() => toastCountRightNow(page), { timeout: 5000 }).toBe(0);
      expect(await readFlag(page, '__opened')).toBe(false);
    } finally {
      await browser.close();
    }
  });

  test('a card takes no click while the settings panel is open, its X does, and the card does again once it closes', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Agent finished', message: '"Fix login redirect" is waiting on you.', durationMs: 60_000 }, '__opened');
      await expect(page.getByTestId('toast')).toHaveCount(1);

      await page.locator('[data-testid="settings-button"]').click();
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });

      await expect(page.locator('[data-toast-gate]')).toHaveAttribute('data-toast-gate', 'closed');
      expect(await hitTestable(page, '[data-testid="toast-body"]'), 'the card took a click under the settings panel').toBe(false);
      expect(await hitTestable(page, '[data-testid="toast-dismiss"]'), 'the X took no click under the settings panel').toBe(true);

      await page.keyboard.press('Escape');
      await expect(page.locator('h2:has-text("Settings")')).toHaveCount(0);
      await expect(page.locator('[data-toast-gate]')).toHaveAttribute('data-toast-gate', 'open');
      expect(await hitTestable(page, '[data-testid="toast-body"]')).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('the X and Copy work over a New Task with typed text, and typing carries on in the same field', async () => {
    const { browser, page } = await launchPage();
    try {
      await page.evaluate(() => {
        const copied: string[] = [];
        (window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { copied.push(text); } },
        });
      });
      await createProject(page, `Toast X ${Date.now()}`);
      await waitForBoard(page);
      const title = await openNewTask(page);
      await page.keyboard.type('Fix login');
      await raiseToast(page, { title: 'Update failed', message: 'The download stopped.', variant: 'error', persistent: true });
      await expect(page.getByTestId('toast')).toHaveCount(1);

      await clickCentre(page, '[data-testid="toast-copy"]');
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts))
        .toEqual(['Update failed\nThe download stopped.']);
      await page.keyboard.type(' redirect');

      // A near miss on the X lands on the backdrop, and costs the field nothing.
      const nearMiss = await cardCentre(page);
      expect(await backdropIsAt(page, '[data-testid="new-task-dialog"]', nearMiss)).toBe(true);
      await page.mouse.click(nearMiss.x, nearMiss.y);
      await expect(title).toBeFocused();

      await clickCentre(page, '[data-testid="toast-dismiss"]');
      await expect.poll(() => toastCountRightNow(page), { timeout: 5000 }).toBe(0);
      await page.keyboard.type(' loop');

      await expect(title).toHaveValue('Fix login redirect loop');
      await expect(title).toBeFocused();
      await expect(page.getByText('Discard unsaved changes?')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  // Each overlay reads a click on its backdrop as a click outside. A toast's
  // text lets the press through to that backdrop, so without a check on the
  // toast's own rect, a near miss on the X closed the dialog.
  test("a click on a toast's text leaves the overlay under it open, and a click beside the toast closes it", async () => {
    // Four overlays, each with its enter, a fixed 600ms wait and its exit: measured at
    // 7 to 10 seconds, which leaves too little of the tier's 15s limit for a busy machine.
    test.slow();
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `Toast Backdrop ${Date.now()}`);
      await waitForBoard(page);
      await raiseToast(page, { title: 'Update ready', message: 'Version 9.9.9 is ready.', persistent: true });
      await expect(page.getByTestId('toast')).toHaveCount(1);

      for (const overlay of BACKDROP_OVERLAYS) {
        await test.step(overlay.name, async () => {
          await overlay.open(page);

          const onToast = await cardCentre(page);
          // The overlay's fade has to end before its backdrop is what a click meets.
          await expect.poll(() => backdropIsAt(page, overlay.content, onToast), { timeout: 5000 }).toBe(true);
          await page.mouse.click(onToast.x, onToast.y);

          // A close plays an exit animation first, so wait one out before reading
          // that nothing happened. A fixed wait, because what is asserted is a
          // non-event.
          await page.waitForTimeout(600);
          await expect(page.locator(overlay.content), `the click on the toast closed ${overlay.name}`).toBeVisible();

          // The same backdrop, clear of the toast. It has to close now, or the
          // click above proved nothing.
          const besideToast = { x: onToast.x, y: 90 };
          expect(await backdropIsAt(page, overlay.content, besideToast)).toBe(true);
          await page.mouse.click(besideToast.x, besideToast.y);
          await expect(page.locator(overlay.content)).toHaveCount(0, { timeout: 5000 });
          expect(await toastCountRightNow(page)).toBe(1);
        });
      }
    } finally {
      await browser.close();
    }
  });

  // The preview is no BaseDialog: any click beside its image closes it.
  test("a click on a toast's text leaves a full-size image preview open, and a click beside the toast closes it", async () => {
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `Toast Preview ${Date.now()}`);
      await waitForBoard(page);
      await openNewTask(page);
      await page.getByTestId('task-description').evaluate((element) => {
        const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
        const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
        element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      });
      await page.getByTestId('attachment-open').click();
      const preview = page.getByTestId('attachment-preview-overlay');
      await expect(preview).toBeVisible();
      await raiseToast(page, { title: 'Update ready', message: 'Version 9.9.9 is ready.', persistent: true });
      await expect(page.getByTestId('toast')).toHaveCount(1);

      const onToast = await cardCentre(page);
      await page.mouse.click(onToast.x, onToast.y);
      // The preview closes with no animation, so a click that closed it already has.
      await expect(preview).toBeVisible();

      // A press that starts on the toast and slips off it before the release.
      await page.mouse.move(onToast.x, onToast.y);
      await page.mouse.down();
      await page.mouse.move(onToast.x, 200);
      await page.mouse.up();
      await expect(preview).toBeVisible();

      await page.mouse.click(onToast.x, 200);
      await expect(preview).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });

  test('the action button and the card do nothing while a dialog is open, by mouse or keyboard, and work again once it closes', async () => {
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `Toast Action ${Date.now()}`);
      await waitForBoard(page);
      await page.evaluate(() => {
        const store = (window as unknown as { __zustandStores: { toast: ToastStoreHandle } }).__zustandStores.toast;
        const flags = window as unknown as Record<string, boolean>;
        store.getState().addToast({
          title: 'Automation failed',
          message: '"Fix login redirect": "Notify the channel" failed on Code Review.',
          persistent: true,
          onOpen: () => { flags.__opened = true; },
          action: { label: 'Run again', icon: 'retry', onClick: () => { flags.__ranAgain = true; } },
        });
      });
      const action = page.getByTestId('toast-action');
      await expect(action).toBeVisible();
      const restingOpacity = await action.evaluate((element) => Number(getComputedStyle(element).opacity));
      expect(restingOpacity).toBe(1);

      const title = await openNewTask(page);
      await clickCentre(page, '[data-testid="toast-action"]');
      await clickCentre(page, '[data-testid="toast-body"]');
      await expect(title).toBeVisible();

      const takesFocus = await action.evaluate((element) => {
        (element as HTMLElement).focus();
        return document.activeElement === element;
      });
      expect(takesFocus, 'the action button took focus under a dialog').toBe(false);
      await expect.poll(() => action.evaluate((element) => Number(getComputedStyle(element).opacity))).toBeLessThan(1);
      expect(await readFlag(page, '__ranAgain')).toBe(false);
      expect(await readFlag(page, '__opened')).toBe(false);

      await page.keyboard.press('Escape');
      await expect(title).toHaveCount(0);
      await page.getByTestId('toast-body').click();
      await expect.poll(() => readFlag(page, '__opened')).toBe(true);
      await action.click();
      await expect.poll(() => readFlag(page, '__ranAgain')).toBe(true);
    } finally {
      await browser.close();
    }
  });

  // A dialog a Settings tab opens is portaled to the body, so it comes after
  // the toast stack in the DOM. At an equal z-index its backdrop covered the X.
  test('the X works over a dialog portaled to the body', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Update ready', message: 'Version 9.9.9 is ready.', persistent: true });
      await page.locator('[data-testid="settings-button"]').click();
      await page.getByTestId('settings-tab-workflows').click();
      await page.getByTestId('workflow-agent-prompt-expand').click();
      const dialog = page.getByTestId('workflow-agent-prompt-dialog');
      await expect(dialog).toBeVisible();

      expect(await hitTestable(page, '[data-testid="toast-dismiss"]'), "the dialog's backdrop covers the X").toBe(true);
      await clickCentre(page, '[data-testid="toast-dismiss"]');
      await expect.poll(() => toastCountRightNow(page), { timeout: 5000 }).toBe(0);
      await expect(dialog).toBeVisible();
    } finally {
      await browser.close();
    }
  });

  test('the gate closes at once for a panel opened by keyboard with the pointer resting on a toast', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Agent finished', message: '"Fix login redirect" is waiting on you.', durationMs: 60_000 }, '__opened');
      const centre = await cardCentre(page);
      await page.mouse.move(centre.x, centre.y);

      // No pointer movement from here: the gate must not wait for one.
      await page.keyboard.press('Control+Shift+S');
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });
      await page.mouse.click(centre.x, centre.y);

      expect(await readFlag(page, '__opened'), 'the click opened the toast through the settings panel').toBe(false);
      expect(await toastCountRightNow(page)).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('with Animations off the countdown line steps once a second instead of moving', async () => {
    const { browser, page } = await launchPage();
    try {
      await raiseToast(page, { title: 'Moving', message: 'The line moves smoothly.', durationMs: 30_000 });
      const easingOf = (index: number) => page.evaluate((nth) => {
        const fill = document.querySelectorAll('[data-testid="toast-countdown"] > div')[nth];
        const animation = fill?.getAnimations()[0];
        return animation ? String(animation.effect?.getTiming().easing) : null;
      }, index);
      await expect.poll(() => easingOf(0)).toBe('linear');

      await page.evaluate(() => document.documentElement.classList.add('no-motion'));
      await raiseToast(page, { title: 'Stepping', message: 'The line steps.', durationMs: 30_000 });
      await expect.poll(() => easingOf(1)).toMatch(/^steps\(30/);
    } finally {
      await browser.close();
    }
  });
});

test.describe('toasts in a pop-out window', () => {
  test('a toast raised in the detached Agent Monitor shows there', async () => {
    await waitForViteReady();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const page = await context.newPage();
      await page.addInitScript({ path: path.join(__dirname, 'mock-electron-api.js') });
      await page.addInitScript(`window.electronAPI.popOut.descriptor = { kind: 'monitor', params: {} };`);
      await gotoVite(page);
      await page.locator('[data-testid="popout-close"]').waitFor({ state: 'visible', timeout: 15000 });

      // A pop-out mounts no <App />, but index.tsx imports App.tsx in every window, so the
      // store handle it sets is here too, and it is the store this surface renders from.
      await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores?: { toast: { getState: () => { addToast: (toast: Record<string, unknown>) => void } } };
        }).__zustandStores;
        if (!stores) throw new Error('window.__zustandStores not exposed');
        stores.toast.getState().addToast({ title: 'Couldn\'t reset session', message: 'The task is in Done.', variant: 'error', durationMs: 30_000 });
      });

      const toast = page.getByTestId('toast');
      await expect(toast).toBeVisible({ timeout: 5000 });
      await expect(toast.getByTestId('toast-title')).toHaveText('Couldn\'t reset session');
    } finally {
      await browser.close();
    }
  });
});
