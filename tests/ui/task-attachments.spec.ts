import { test, expect } from '@playwright/test';
import { launchPage, waitForBoard, createProject } from './helpers';
import type { Browser, Page } from '@playwright/test';

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

const PROJECT_NAME = `Attachment Test ${Date.now()}`;
let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  const result = await launchPage();
  browser = result.browser;
  page = result.page;
  await createProject(page, PROJECT_NAME);
});

test.afterAll(async () => {
  await browser?.close();
});

/**
 * Wait for all dialog backdrops (fixed inset-0 overlays) to fully unmount.
 * BaseDialog animates close over 150ms and only unmounts on `animationend`.
 * Without this wait, a backdrop from the prior test intercepts clicks on "Add
 * task" in the next test, causing deterministic timeouts in a shared-page suite.
 */
async function waitForNoBackdrop(): Promise<void> {
  await expect(page.locator('.fixed.inset-0')).toHaveCount(0, { timeout: 2000 });
}

/** Open the New Task dialog in the To Do column */
async function openNewTaskDialog() {
  // Ensure any dialog/backdrop from a prior test is fully gone before clicking.
  await waitForNoBackdrop();
  const column = page.locator('[data-swimlane-name="To Do"]');
  const addButton = column.locator('text=Add task');
  await addButton.click();
  await page.locator('input[placeholder="Task title"]').waitFor({ state: 'visible' });
}

test.describe('New Task Dialog Layout', () => {
  test('dialog renders at wider width (840px)', async () => {
    await openNewTaskDialog();
    const dialog = page.locator('.w-\\[840px\\]');
    await expect(dialog).toBeVisible();
    // Form is clean - Escape closes directly (no ConfirmDialog) and animates out.
    await page.keyboard.press('Escape');
  });

  test('textarea container has a minimum height floor', async () => {
    await openNewTaskDialog();
    const textarea = page.locator('textarea');
    await expect(textarea).toBeVisible();

    // The editor body grows to fill available space (flex-1) but keeps a floor
    // so it never collapses.
    //
    // Asserted as the COMPUTED min-height, not a literal `.min-h-[280px]` class
    // selector. That value is deliberately tuned - it is what decides whether
    // the fields below the editor stay reachable without scrolling - so pinning
    // the exact class breaks on every tune while testing nothing this test's
    // own title claims. A floor that was REMOVED, the regression actually worth
    // catching, still fails here.
    const body = page.locator('[data-testid="description-editor-body"]');
    await expect(body).toBeVisible();
    const floorPx = await body.evaluate((element) => parseFloat(getComputedStyle(element).minHeight));
    expect(floorPx).toBeGreaterThan(0);

    // Form is clean - Escape closes directly (no ConfirmDialog) and animates out.
    await page.keyboard.press('Escape');
  });

  test('shows visual placeholder with image drop hint', async () => {
    await openNewTaskDialog();
    await expect(page.locator('text=Describe the task for the agent...')).toBeVisible();
    await expect(page.locator('text=Paste or drop files here')).toBeVisible();
    // The empty state carries no markdown hint. That line was cut on purpose -
    // the Preview toggle is the affordance, and a standing label restating it in
    // a constantly-opened dialog reads as overbearing. Asserted as an absence so
    // a well-meaning restore fails here rather than shipping.
    await expect(page.locator('text=Markdown supported')).toHaveCount(0);
    // Placeholder disappears when user types
    const textarea = page.locator('textarea');
    await textarea.fill('hello');
    await expect(page.locator('text=Paste or drop files here')).not.toBeVisible();
    // Form is dirty (text typed) - Cancel shows "Discard unsaved changes?" confirm.
    // Dismiss via Discard so the dialog fully closes before the next test opens it.
    await page.locator('button:has-text("Cancel")').click();
    await page.locator('button:has-text("Discard")').click();
  });

  test('names each pasted attachment on its own chip', async () => {
    await openNewTaskDialog();

    // Paste an image to produce a chip
    await page.evaluate(() => {
      const textarea = document.querySelector('textarea');
      if (!textarea) return;
      const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      const file = new File([blob], 'test.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    });

    // There is deliberately no "N attachments" caption - the chips are the
    // count. What must stay visible is each attachment's own filename, since
    // that plus the thumbnail is how a user tells pasted-image-1 from -2.
    const chips = page.locator('[data-testid="attachment-chip"]');
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toContainText('.png');

    // Form is dirty (image attached) - Cancel shows "Discard unsaved changes?" confirm.
    // Dismiss via Discard so the dialog fully closes before the next describe block.
    await page.locator('button:has-text("Cancel")').click();
    await page.locator('button:has-text("Discard")').click();
  });
});

test.describe('Image Attachments', () => {
  test('paste image adds thumbnail', async () => {
    await openNewTaskDialog();

    // Simulate pasting an image by dispatching a paste event with a data transfer
    // containing an image blob
    await page.evaluate(() => {
      const textarea = document.querySelector('textarea');
      if (!textarea) return;

      // Create a 1x1 red PNG as a Blob
      const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      const file = new File([blob], 'test.png', { type: 'image/png' });

      const dt = new DataTransfer();
      dt.items.add(file);

      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      textarea.dispatchEvent(pasteEvent);
    });

    const thumbnails = page.locator('[data-testid="attachment-thumbnails"]');
    await expect(thumbnails).toBeVisible();
    await expect(thumbnails.locator('img').first()).toBeVisible();

    // Form is dirty (image attached) - Cancel shows "Discard unsaved changes?" confirm.
    // Dismiss via Discard so the dialog fully closes before the next test opens it.
    await page.locator('button:has-text("Cancel")').click();
    await page.locator('button:has-text("Discard")').click();
  });

  test('delete thumbnail removes it', async () => {
    await openNewTaskDialog();

    // Paste an image first
    await page.evaluate(() => {
      const textarea = document.querySelector('textarea');
      if (!textarea) return;

      const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      const file = new File([blob], 'test.png', { type: 'image/png' });

      const dt = new DataTransfer();
      dt.items.add(file);

      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      textarea.dispatchEvent(pasteEvent);
    });

    const thumbnails = page.locator('[data-testid="attachment-thumbnails"]');
    await expect(thumbnails).toBeVisible();

    // The remove control is always visible now (no hover reveal), so this
    // clicks it directly rather than hovering the tile first.
    await thumbnails.locator('[data-testid="attachment-remove"]').first().click();

    // Thumbnails container should disappear (no attachments)
    await expect(thumbnails).not.toBeVisible();

    // After deleting the only attachment the form is clean (no title/description/
    // attachments) - Cancel closes directly without a ConfirmDialog.
    await page.locator('button:has-text("Cancel")').click();
  });

  test('two attachments each get their own chip, open independently, and remove independently', async () => {
    await openNewTaskDialog();

    // Two separate pastes, mirroring how a user actually accumulates
    // attachments, so this also covers the pasted-image-N auto-naming that
    // makes the two chips distinguishable.
    for (const _pasteIndex of [0, 1]) {
      await page.evaluate(() => {
        const textarea = document.querySelector('textarea');
        if (!textarea) return;
        const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const file = new File([new Blob([bytes], { type: 'image/png' })], 'shot.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      });
    }

    const chips = page.locator('[data-testid="attachment-chip"]');
    await expect(chips).toHaveCount(2);

    // Each chip carries its own thumbnail, which is what lets a user tell two
    // pasted screenshots apart at a glance.
    await expect(chips.first().locator('img')).toBeVisible();
    await expect(chips.nth(1).locator('img')).toBeVisible();

    // Distinct auto-generated names. This is the end-to-end guard on the paste
    // numbering race: two pastes in quick succession both used to be saved as
    // pasted-image-1.png, because the second read a stale attachment list after
    // the first had already released its in-flight slot.
    const firstName = (await chips.first().innerText()).trim();
    const secondName = (await chips.nth(1).innerText()).trim();
    expect(firstName).not.toBe(secondName);

    // Clicking an image chip opens the full-size preview overlay.
    const overlay = page.locator('[data-testid="attachment-preview-overlay"]');
    await expect(overlay).toHaveCount(0);
    await chips.first().locator('img').click();
    await expect(overlay).toBeVisible();
    await overlay.click();
    await expect(overlay).toHaveCount(0);

    // Removing one chip leaves the other untouched, so the two are independent.
    await chips.first().locator('[data-testid="attachment-remove"]').click();
    await expect(chips).toHaveCount(1);

    await page.locator('button:has-text("Cancel")').click();
    await page.locator('button:has-text("Discard")').click();
  });

  test('create task with attachments passes pendingAttachments', async () => {
    await openNewTaskDialog();

    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Task with image');

    // Paste an image
    await page.evaluate(() => {
      const textarea = document.querySelector('textarea');
      if (!textarea) return;

      const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      const file = new File([blob], 'test.png', { type: 'image/png' });

      const dt = new DataTransfer();
      dt.items.add(file);

      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      textarea.dispatchEvent(pasteEvent);
    });

    // The pasted chip must exist before Create, or the task is created without it.
    await expect(page.locator('[data-testid="attachment-chip"]')).toHaveCount(1);

    // Submit the form (type="submit" distinguishes from dev-only TestHarness buttons)
    const createButton = page.locator('button[type="submit"]:has-text("Create")');
    await createButton.click();

    // Verify the task was created
    const taskCard = page.locator('[data-testid="swimlane"]').locator('text=Task with image').first();
    await expect(taskCard).toBeVisible();
  });

  test('a rejected create keeps the dialog open with the title intact and toasts an error', async () => {
    // Previously unhandled: handleSubmit's try/finally had no catch, so a
    // rejected tasks.create (which also carries any pending attachments)
    // reached only the global unhandledrejection analytics listener -
    // nothing shown to the user, and onClose() never ran either way.
    await openNewTaskDialog();

    await page.evaluate(() => {
      const api = window as unknown as { __originalTasksCreate?: typeof window.electronAPI.tasks.create };
      api.__originalTasksCreate = window.electronAPI.tasks.create;
      window.electronAPI.tasks.create = async () => {
        throw new Error('mock create failure');
      };
    });

    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Create failure task');
    const createButton = page.locator('button[type="submit"]:has-text("Create")');
    await createButton.click();

    const toast = page.locator('[data-testid="toast"]').filter({ hasText: "Couldn't create task" });
    await expect(toast).toBeVisible({ timeout: 5000 });
    await expect(toast.getByTestId('toast-body')).toHaveText('Mock create failure.');
    const dialog = page.locator('.fixed.inset-0');
    await expect(dialog).toBeVisible();
    await expect(titleInput).toHaveValue('Create failure task');

    // Restore the real mock and close cleanly so later tests are unaffected.
    await page.evaluate(() => {
      const api = window as unknown as { __originalTasksCreate?: typeof window.electronAPI.tasks.create };
      if (api.__originalTasksCreate) window.electronAPI.tasks.create = api.__originalTasksCreate;
    });
    await page.locator('button:has-text("Cancel")').click();
    await page.locator('button:has-text("Discard")').click();
    await expect(dialog).not.toBeVisible();
  });

  test('drop zone highlights on drag over', async () => {
    await openNewTaskDialog();

    // Simulate dragover on the form container
    await page.evaluate(() => {
      const container = document.querySelector('.space-y-3.relative');
      if (!container) return;
      const dragEvent = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer: new DataTransfer(),
      });
      container.dispatchEvent(dragEvent);
    });

    // The drop overlay should appear (exact match to avoid hitting the placeholder)
    const dropOverlay = page.locator('text="Drop files here"');
    await expect(dropOverlay).toBeVisible();

    // Simulate dragleave
    await page.evaluate(() => {
      const container = document.querySelector('.space-y-3.relative');
      if (!container) return;
      const leaveEvent = new DragEvent('dragleave', {
        bubbles: true,
        cancelable: true,
        dataTransfer: new DataTransfer(),
      });
      container.dispatchEvent(leaveEvent);
    });

    await expect(dropOverlay).not.toBeVisible();

    // Form is clean - Escape closes directly (no ConfirmDialog) and animates out.
    await page.keyboard.press('Escape');
  });
});

test.describe('Escape Key Protection', () => {
  test('escape on a dirty form prompts to discard; Keep editing stays, Discard closes', async () => {
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Some task title');

    // Escape on a dirty form shows a discard confirmation instead of closing.
    await page.keyboard.press('Escape');
    const confirmHeading = page.locator('h3:has-text("Discard unsaved changes?")');
    await expect(confirmHeading).toBeVisible();

    // "Keep editing" dismisses the confirm and leaves the form open.
    await page.locator('button:has-text("Keep editing")').click();
    await expect(confirmHeading).not.toBeVisible();
    await expect(titleInput).toBeVisible();

    // Escape again, then "Discard" closes the whole dialog.
    await page.keyboard.press('Escape');
    await expect(confirmHeading).toBeVisible();
    await page.locator('button:has-text("Discard")').click();
    await expect(titleInput).not.toBeVisible();
  });

  test('discard confirm traps focus: Tab stays within the confirm, not the background form', async () => {
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Focus trap task');

    await page.keyboard.press('Escape');
    await expect(page.locator('h3:has-text("Discard unsaved changes?")')).toBeVisible();

    // Reads whether focus is inside the confirm dialog and not on the background
    // title input. The confirm content is the nearest shadow-2xl ancestor of its
    // heading.
    const focusState = () => page.evaluate(() => {
      const heading = Array.from(document.querySelectorAll('h3'))
        .find((h) => h.textContent?.includes('Discard unsaved changes?'));
      const container = heading?.closest('.shadow-2xl') ?? null;
      const active = document.activeElement;
      const onBackgroundTitle = active instanceof HTMLInputElement && active.placeholder === 'Task title';
      return { inConfirm: !!container && container.contains(active), onBackgroundTitle };
    });

    // Focus moved into the confirm on open.
    await expect.poll(async () => (await focusState()).inConfirm).toBe(true);

    // Tabbing repeatedly never escapes to the background form.
    for (let pressCount = 0; pressCount < 4; pressCount++) {
      await page.keyboard.press('Tab');
      const state = await focusState();
      expect(state.inConfirm).toBe(true);
      expect(state.onBackgroundTitle).toBe(false);
    }

    await page.locator('button:has-text("Discard")').click();
    await expect(titleInput).not.toBeVisible();
  });

  test('escape closes dialog when form is clean', async () => {
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');
    await expect(titleInput).toBeVisible();

    // Escape should close the dialog because the form is clean
    await page.keyboard.press('Escape');
    await expect(titleInput).not.toBeVisible();
  });

  test('escape closes dialog when description is whitespace-only', async () => {
    await openNewTaskDialog();
    const textarea = page.locator('textarea');
    await textarea.fill('   ');

    // Whitespace-only description is not dirty (isDirty uses trim())
    await page.keyboard.press('Escape');
    await expect(textarea).not.toBeVisible();
  });

  test('backdrop click on dirty form shows the discard confirm, and a drag from the form onto the backdrop does not', async () => {
    // BaseDialog.onCloseRequest precedence: backdrop click on a dirty dialog
    // must route through the consumer's guard, showing the discard confirm
    // instead of closing. This proves the backdrop path of onCloseRequest.
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Backdrop test task');

    // The dialog content box is the shadow-2xl ancestor of the title input.
    // Click outside the content box but inside the backdrop overlay to trigger
    // the backdrop handler.
    const contentBox = await titleInput.evaluate((el) => {
      const container = el.closest('.shadow-2xl');
      return container?.getBoundingClientRect() ?? null;
    });
    if (!contentBox) throw new Error('Content box not found');

    const confirmHeading = page.locator('h3:has-text("Discard unsaved changes?")');
    const backdropPoint = { x: 20, y: contentBox.top + contentBox.height / 2 };

    // A text selection dragged out of the form ends on the backdrop, and is no
    // click on it. The form is dirty, so a wrong close would raise the confirm
    // as the button came up. The click below lands on the same point, so it
    // also shows that the drag was released on the backdrop.
    const titleBox = await titleInput.boundingBox();
    if (!titleBox) throw new Error('Title input has no bounding box');
    await page.mouse.move(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(backdropPoint.x, backdropPoint.y, { steps: 5 });
    await page.mouse.up();
    await expect(confirmHeading).toHaveCount(0);

    // Click well outside the content box (20px from the left edge of the viewport).
    await page.mouse.click(backdropPoint.x, backdropPoint.y);

    // The discard confirm must appear because the form is dirty.
    await expect(confirmHeading).toBeVisible();

    // The backdrop click must NOT have closed the dialog.
    await expect(titleInput).toBeVisible();

    // Discard cleans up.
    await page.locator('button:has-text("Discard")').click();
    await expect(titleInput).not.toBeVisible();
  });

  test('backdrop click on a clean form closes it (no confirm shown)', async () => {
    // When the form is clean, onCloseRequest returns true, so the backdrop click
    // proceeds to close the dialog without a confirm.
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');

    // Form is clean - click the backdrop.
    const contentBox = await titleInput.evaluate((el) => {
      const container = el.closest('.shadow-2xl');
      return container?.getBoundingClientRect() ?? null;
    });
    if (!contentBox) throw new Error('Content box not found');

    await page.mouse.click(20, contentBox.top + contentBox.height / 2);

    // Dialog must close without a confirm.
    await expect(titleInput).not.toBeVisible();
    await expect(page.locator('h3:has-text("Discard unsaved changes?")')).not.toBeVisible();
  });
});

test.describe('Focus Trap - Shift+Tab Wrap', () => {
  test('Shift+Tab from the first focusable in the confirm wraps to the last; never reaches the background form', async () => {
    await openNewTaskDialog();
    const titleInput = page.locator('input[placeholder="Task title"]');
    await titleInput.fill('Shift-Tab focus wrap task');

    await page.keyboard.press('Escape');
    await expect(page.locator('h3:has-text("Discard unsaved changes?")')).toBeVisible();

    // Helper that probes whether focus is inside the confirm dialog and whether
    // it has escaped to the background title input.
    const focusState = () => page.evaluate(() => {
      const heading = Array.from(document.querySelectorAll('h3'))
        .find((h) => h.textContent?.includes('Discard unsaved changes?'));
      const container = heading?.closest('.shadow-2xl') ?? null;
      const active = document.activeElement;
      const onBackgroundTitle =
        active instanceof HTMLInputElement && active.placeholder === 'Task title';
      return {
        inConfirm: !!container && container.contains(active),
        onBackgroundTitle,
        activeTagName: active?.tagName ?? null,
      };
    });

    // Focus should be inside the confirm on open.
    await expect.poll(async () => (await focusState()).inConfirm).toBe(true);

    // Tab forward once to move to a known position (e.g. the last button if
    // focus was on the first). Then Shift+Tab to probe the backward wrap.
    await page.keyboard.press('Tab');
    let state = await focusState();
    expect(state.inConfirm).toBe(true);
    expect(state.onBackgroundTitle).toBe(false);

    // Shift+Tab repeatedly - focus must stay in the confirm and never escape.
    for (let pressCount = 0; pressCount < 4; pressCount++) {
      await page.keyboard.press('Shift+Tab');
      state = await focusState();
      expect(state.inConfirm).toBe(true, `Shift+Tab press ${pressCount + 1} escaped the confirm`);
      expect(state.onBackgroundTitle).toBe(false, `Shift+Tab press ${pressCount + 1} landed on the background title input`);
    }

    // Confirm the "Discard" button by clicking to clean up.
    await page.locator('button:has-text("Discard")').click();
    await expect(titleInput).not.toBeVisible();
  });
});
