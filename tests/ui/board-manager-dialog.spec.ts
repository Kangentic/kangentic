/**
 * UI tests for the BoardManagerDialog (V3 Focused design).
 *
 * Covers:
 * - Open from swimlane header preselects that column tab
 * - Tab switching preserves drafts (dirty dot survives swap)
 * - Save fires update IPC once per dirty column
 * - Cancel-with-dirty triggers the Discard confirm modal
 * - Conditional "After Plan Mode" row only renders for plan permission
 * - Delete hidden for role-pinned (To Do, Done) columns
 * - Add column inserts a new draft tab inline; validation blocks empty save
 */
import { test, expect } from '@playwright/test';
import { launchPage, waitForBoard, createProject } from './helpers';
import type { Browser, Page } from '@playwright/test';

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

const PROJECT_NAME = `BoardMgr Test ${Date.now()}`;
let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  const result = await launchPage();
  browser = result.browser;
  page = result.page;
  await createProject(page, PROJECT_NAME);
  await waitForBoard(page);
});

test.afterAll(async () => {
  await browser?.close();
});

async function openManagerByHeader(columnName: string) {
  const column = page.locator(`[data-swimlane-name="${columnName}"]`);
  await column.locator(`text=${columnName}`).click();
  await expect(page.locator('[data-testid="board-manager-dialog"]')).toBeVisible({ timeout: 3000 });
  await expect(page.locator('h3', { hasText: 'Column Manager' })).toBeVisible();
}

/** Re-read the board after a direct mock write, so the next dialog drafts from it. */
async function reloadBoard() {
  await page.evaluate(async () => {
    const stores = (window as unknown as {
      __zustandStores?: { board: { getState: () => { loadBoard: () => Promise<void> } } };
    }).__zustandStores;
    await stores?.board.getState().loadBoard();
  });
}

async function closeManager() {
  const cancelBtn = page.locator('[data-testid="board-manager-dialog"]').getByRole('button', { name: 'Cancel' });
  await cancelBtn.click();
  // If discard confirm appears, accept it
  const discard = page.locator('button', { hasText: 'Discard' });
  if (await discard.isVisible({ timeout: 500 }).catch(() => false)) {
    await discard.click();
  }
  await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 2000 });
}

test.describe('BoardManagerDialog', () => {
  test.afterEach(async () => {
    if (await page.locator('[data-testid="board-manager-dialog"]').isVisible({ timeout: 200 }).catch(() => false)) {
      await closeManager();
    }
  });

  test('opens with the clicked column preselected as active tab', async () => {
    await openManagerByHeader('Code Review');
    const tab = page.locator('[data-testid="board-manager-tab"][data-tab-name="Code Review"]');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  });

  test('tab switch preserves drafts; dirty dot survives swap', async () => {
    await openManagerByHeader('Code Review');

    const nameInput = page.locator('[data-testid="board-manager-name"]');
    await nameInput.fill('Reviews');

    // Switching to a different tab keeps Code Review's name change.
    await page.locator('[data-testid="board-manager-tab"][data-tab-name="Testing"]').click();
    await expect(nameInput).toHaveValue('Testing');

    await page.locator('[data-testid="board-manager-tab"][data-tab-name="Code Review"]').click();
    await expect(nameInput).toHaveValue('Reviews');

    // Dirty dot is present on the Code Review tab.
    const codeReviewTab = page.locator('[data-testid="board-manager-tab"][data-tab-name="Code Review"]');
    const dirtyDot = codeReviewTab.locator('[data-testid="board-manager-tab-dirty"]');
    await expect(dirtyDot).toBeVisible();
  });

  test('Save fires updateSwimlane IPC once per dirty column', async () => {
    // Wire a spy onto window.electronAPI.swimlanes.update from the page side.
    await page.evaluate(() => {
      (window as unknown as { __updateSpy?: unknown[] }).__updateSpy = [];
      const original = window.electronAPI.swimlanes.update;
      window.electronAPI.swimlanes.update = async (input) => {
        ((window as unknown as { __updateSpy: unknown[] }).__updateSpy).push(input);
        return original(input);
      };
    });

    await openManagerByHeader('Code Review');
    await page.locator('[data-testid="board-manager-name"]').fill('Reviews');

    await page.locator('[data-testid="board-manager-tab"][data-tab-name="Testing"]').click();
    await page.locator('[data-testid="board-manager-name"]').fill('QA');

    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    const calls = await page.evaluate(() => (window as unknown as { __updateSpy: { name: string }[] }).__updateSpy);
    const names = calls.map((entry) => entry.name).sort();
    expect(names).toEqual(['QA', 'Reviews']);

    // Reset names by re-opening the manager (so the store stays in sync with IPC).
    await page.locator('[data-swimlane-name="Reviews"]').locator('text=Reviews').click();
    await page.locator('[data-testid="board-manager-name"]').fill('Code Review');
    // Tab name on reopen is the current store name ("QA"), not the original.
    await page.locator('[data-testid="board-manager-tab"][data-tab-name="QA"]').click();
    await page.locator('[data-testid="board-manager-name"]').fill('Testing');
    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });
  });

  test('Description is one row for a short line, two rows once the text fills two, and never taller', async () => {
    // The field was one fixed row, so a description that ran to a second line
    // showed half of it under the Icon label.
    await openManagerByHeader('Code Review');
    const field = page.locator('[data-testid="board-manager-description"]');
    // `offsetHeight`, the laid-out height. A bounding box is scaled by the
    // dialog's entrance animation, so a first read taken while it was still
    // growing came back about a pixel short, and the next read looked like a
    // second row.
    const measure = () => field.evaluate((element: HTMLTextAreaElement) => ({
      height: element.offsetHeight,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
      scrolls: element.scrollHeight > element.clientHeight + 1,
    }));

    await field.fill('Reviews the diff.');
    const oneRow = await measure();
    expect(oneRow.scrolls).toBe(false);

    // Grow the text until it wraps: the field's width is the dialog's, so the
    // word count that fills a row is read, not assumed.
    let wrapped = oneRow;
    for (let words = 10; words <= 400 && wrapped.height < oneRow.height + 1; words += 10) {
      await field.fill('word '.repeat(words).trim());
      wrapped = await measure();
    }
    expect(Math.abs(wrapped.height - (oneRow.height + oneRow.lineHeight))).toBeLessThan(2);
    expect(wrapped.scrolls).toBe(false);

    // Far more than two rows of text: still two rows, and it scrolls.
    await field.fill('word '.repeat(190).trim());
    const full = await measure();
    expect(Math.abs(full.height - wrapped.height)).toBeLessThan(2);
    expect(full.scrolls).toBe(true);

    await field.fill('');
    expect(Math.abs((await measure()).height - oneRow.height)).toBeLessThan(2);
    await closeManager();
  });

  test('Description edits persist and round-trip back into the dialog', async () => {
    const description = 'Agents run /code-review here in an isolated session.';

    await openManagerByHeader('Code Review');
    const descriptionInput = page.locator('[data-testid="board-manager-description"]');
    await descriptionInput.fill(description);
    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    // Persisted to the store/main process.
    const stored = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      return lanes.find((lane) => lane.name === 'Code Review')?.description ?? null;
    });
    expect(stored).toBe(description);

    // Reopening rehydrates the textarea from the persisted value.
    await openManagerByHeader('Code Review');
    await expect(page.locator('[data-testid="board-manager-description"]')).toHaveValue(description);

    // Reset to empty so the shared page stays clean for later tests; a blank
    // textarea must clear the field back to null.
    await page.locator('[data-testid="board-manager-description"]').fill('');
    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    const cleared = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      return lanes.find((lane) => lane.name === 'Code Review')?.description ?? null;
    });
    expect(cleared).toBeNull();
  });

  test('Cancel with dirty drafts opens the discard confirm modal', async () => {
    await openManagerByHeader('Code Review');
    await page.locator('[data-testid="board-manager-name"]').fill('Reviews-temp');

    await page.locator('[data-testid="board-manager-dialog"]').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('h3', { hasText: 'Discard unsaved changes?' })).toBeVisible({ timeout: 1500 });

    // Keep editing returns to the manager, drafts intact.
    await page.locator('button', { hasText: 'Keep editing' }).click();
    await expect(page.locator('[data-testid="board-manager-name"]')).toHaveValue('Reviews-temp');

    // Now discard.
    await page.locator('[data-testid="board-manager-dialog"]').getByRole('button', { name: 'Cancel' }).click();
    await page.locator('button', { hasText: 'Discard' }).click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 2000 });
  });

  // Plan approval comes first, then where the task goes; both only on a plan
  // column, and both explained by an info tip rather than a description line.
  test('a plan column shows Plan approval then After Plan Mode, starting on Manual, and saves Automatic', async () => {
    await openManagerByHeader('Code Review');
    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    await expect(dialog.locator('[data-testid="column-plan-approval"]')).toHaveCount(0);
    // Code Review has no permission override, so After Plan Mode is hidden too
    // (the Agent section renders inline in the one-scroll form).
    await expect(dialog.locator('[data-testid="plan-exit-target"]')).toBeHidden();

    await dialog.locator('[data-testid="board-manager-tab"][data-tab-name="Planning"]').click();
    const planApproval = dialog.locator('[data-testid="column-plan-approval"]');
    const afterPlanMode = dialog.locator('[data-testid="plan-exit-target"]');
    await expect(planApproval).toBeVisible();
    const planApprovalFirst = await page.evaluate(() => {
      const approval = document.querySelector('[data-testid="column-plan-approval"]');
      const target = document.querySelector('[data-testid="plan-exit-target"]');
      return !!approval && !!target && (approval.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    });
    expect(planApprovalFirst).toBe(true);
    await expect(afterPlanMode).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'About Plan approval' })).toHaveAccessibleDescription(
      'Whether you approve each plan or Kangentic does. A workflow task can override it for itself.',
    );
    await expect(dialog.getByRole('button', { name: 'About After Plan Mode' })).toHaveAccessibleDescription(
      'Where the task goes when the agent exits Plan mode.',
    );

    const automatic = dialog.locator('[data-testid="column-plan-approval-automatic"]');
    const manual = dialog.locator('[data-testid="column-plan-approval-manual"]');
    await expect(manual).toHaveAttribute('aria-checked', 'true');
    await expect(automatic).toHaveAccessibleDescription('Approve each plan for you. Questions the agent asks still wait.');

    await automatic.click();
    await dialog.locator('[data-testid="board-manager-save"]').click();
    await dialog.waitFor({ state: 'detached', timeout: 3000 });
    const saved = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      return lanes.find((lane) => lane.name === 'Planning')?.plan_approval;
    });
    expect(saved).toBe('automatic');

    // Cleanup: back to the default.
    await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      const lane = lanes.find((candidate) => candidate.name === 'Planning');
      if (lane) await window.electronAPI.swimlanes.update({ id: lane.id, plan_approval: 'manual' });
    });
    await reloadBoard();
  });

  test('Automatic is disabled, with the reason, for an agent that cannot approve plans', async () => {
    // Codex declares no plan auto-approval in the mock, as in its adapter.
    await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      const lane = lanes.find((candidate) => candidate.name === 'Planning');
      if (lane) await window.electronAPI.swimlanes.update({ id: lane.id, agent_override: 'codex', plan_approval: 'automatic' });
    });
    await reloadBoard();
    try {
      await openManagerByHeader('Planning');
      const dialog = page.locator('[data-testid="board-manager-dialog"]');
      const automatic = dialog.locator('[data-testid="column-plan-approval-automatic"]');
      // A teammate's stored Automatic still reads as Manual: the plans wait.
      await expect(dialog.locator('[data-testid="column-plan-approval-manual"]')).toHaveAttribute('aria-checked', 'true');
      await expect(automatic).toBeDisabled();
      await expect(automatic).toHaveAccessibleDescription("Kangentic can't approve Codex CLI's plans, so they wait for you.");
    } finally {
      await page.evaluate(async () => {
        const lanes = await window.electronAPI.swimlanes.list();
        const lane = lanes.find((candidate) => candidate.name === 'Planning');
        if (lane) await window.electronAPI.swimlanes.update({ id: lane.id, agent_override: null, plan_approval: 'manual' });
      });
      await reloadBoard();
    }
  });

  test('After Plan Mode lists the column itself to stay, each column with its glyph, and saves the pick', async () => {
    await openManagerByHeader('Planning');
    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    const target = dialog.locator('[data-testid="plan-exit-target"]');
    // The mock seeds Planning to exit into Executing.
    await expect(target).toHaveText('Executing');
    await expect(target.locator('[data-testid="column-picker-glyph"]')).toHaveCount(1);

    await target.click();
    const options = page.locator('[data-testid="plan-exit-target-option"]');
    const names = await options.allTextContents();
    // No "Nowhere" entry, no Next column, no To Do or Done: the board's columns,
    // the column itself among them.
    expect(names).toEqual(['Planning', 'Executing', 'Code Review', 'Testing', 'Merge']);
    await expect(page.locator('[data-testid="plan-exit-target-option"] [data-testid="column-picker-glyph"]')).toHaveCount(5);
    await expect(page.locator('[data-testid="column-picker-leading-glyph"]')).toHaveCount(0);

    // Picking the column itself means stay, stored as no target.
    await options.filter({ hasText: 'Planning' }).click();
    await expect(target).toHaveText('Planning');
    await dialog.locator('[data-testid="board-manager-save"]').click();
    await dialog.waitFor({ state: 'detached', timeout: 3000 });
    const saved = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      const planning = lanes.find((lane) => lane.name === 'Planning');
      const executing = lanes.find((lane) => lane.name === 'Executing');
      return { target: planning?.plan_exit_target_id ?? null, executingId: executing?.id ?? null, planningId: planning?.id ?? null };
    });
    expect(saved.target).toBeNull();

    // Cleanup: back to Executing.
    await page.evaluate(async ({ planningId, executingId }) => {
      if (planningId) await window.electronAPI.swimlanes.update({ id: planningId, plan_exit_target_id: executingId });
    }, saved);
    await reloadBoard();
  });

  test('Delete column is hidden for To Do and Done', async () => {
    await openManagerByHeader('To Do');
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeHidden();
    await closeManager();

    await openManagerByHeader('Done');
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeHidden();
  });

  // The task guard used to run AFTER the confirm: a column with tasks made the
  // user confirm and then refused. It now runs on the click, so the confirm
  // never opens for a column that cannot be removed.
  test('Remove column on a column with tasks refuses on the click, without a confirm', async () => {
    const taskId = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      const lane = lanes.find((candidate) => candidate.name === 'Merge');
      if (!lane) throw new Error('Merge lane not found');
      // Named so `openManagerByHeader`'s `text=Merge` header locator does not
      // also match the card.
      const created = await window.electronAPI.tasks.create({
        title: 'Column occupant',
        description: '',
        swimlane_id: lane.id,
        agent: 'claude',
        labels: [],
        priority: 0,
      });
      const stores = (window as unknown as {
        __zustandStores?: { board: { getState: () => { loadBoard: () => Promise<void> } } };
      }).__zustandStores;
      await stores?.board.getState().loadBoard();
      return created.id;
    });

    try {
      await openManagerByHeader('Merge');
      await page.locator('[data-testid="board-manager-delete"]').click();

      const toast = page.locator('[data-testid="toast"]', { hasText: 'Can\'t remove "Merge"' });
      await expect(toast).toBeVisible({ timeout: 3000 });
      await expect(toast.getByTestId('toast-title')).toHaveText('Can\'t remove "Merge"');
      await expect(toast.getByTestId('toast-body')).toHaveText('Move or delete its task first.');
      await expect(page.locator('h3', { hasText: 'Remove column' })).toHaveCount(0);
      // Nothing was staged: Save stays disabled and the column stays in the rail.
      await expect(page.locator('[data-testid="board-manager-save"]')).toBeDisabled();
      await expect(page.locator('[data-testid="board-manager-tab"][data-tab-name="Merge"]')).toBeVisible();
    } finally {
      await page.evaluate(async (id) => {
        await window.electronAPI.tasks.delete(id);
      }, taskId);
    }
  });

  // The click-path guard above only proves the refusal that happens BEFORE the
  // confirm opens. `handleDeletePersisted` re-runs the same check when Remove
  // is actually clicked, because the store's task list can change while the
  // confirm sits open - a task can land in the column from another window, an
  // automation, or MCP while the user is still looking at the confirm. Drive
  // that directly: open the confirm on an empty column, seed a task into it
  // WHILE the confirm is still on screen, then click Remove.
  test('Remove column on a column with tasks refuses on confirm too, when the task arrives after the confirm opens', async () => {
    await openManagerByHeader('Executing');
    const dialog = page.locator('[data-testid="board-manager-dialog"]');

    await dialog.locator('[data-testid="board-manager-delete"]').click();
    const confirmTitle = page.locator('h3', { hasText: 'Remove column' });
    await expect(confirmTitle).toBeVisible({ timeout: 1500 });

    const taskId = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      const lane = lanes.find((candidate) => candidate.name === 'Executing');
      if (!lane) throw new Error('Executing lane not found');
      const created = await window.electronAPI.tasks.create({
        title: 'Landed mid-confirm',
        description: '',
        swimlane_id: lane.id,
        agent: 'claude',
        labels: [],
        priority: 0,
      });
      const stores = (window as unknown as {
        __zustandStores?: { board: { getState: () => { loadBoard: () => Promise<void> } } };
      }).__zustandStores;
      await stores?.board.getState().loadBoard();
      return created.id;
    });

    try {
      await page.getByRole('button', { name: 'Remove', exact: true }).click();

      const toast = page.locator('[data-testid="toast"]', { hasText: 'Can\'t remove "Executing"' });
      await expect(toast).toBeVisible({ timeout: 3000 });
      await expect(toast.getByTestId('toast-title')).toHaveText('Can\'t remove "Executing"');
      await expect(toast.getByTestId('toast-body')).toHaveText('Move or delete its task first.');
      // The confirm always closes on Remove (it is not the authority, the
      // refusal is), and nothing was staged.
      await expect(confirmTitle).toBeHidden({ timeout: 1500 });
      await expect(page.locator('[data-testid="board-manager-save"]')).toBeDisabled();
      await expect(dialog.locator('[data-testid="board-manager-tab"][data-tab-name="Executing"]')).toBeVisible();
    } finally {
      await page.evaluate(async (id) => {
        await window.electronAPI.tasks.delete(id);
      }, taskId);
    }
  });

  // The windowed height is sized to the TALLEST column page, so on a display
  // with room nothing scrolls by default; the 88vh cap keeps the scroll on a
  // display that cannot fit it. Planning is the tallest page: its plan
  // permission adds the After Plan Mode row. Both halves are asserted, so a
  // cap that merely grew past every viewport would still fail the second.
  test('the settings column does not scroll at the default size on a tall display, and does on a short one', async () => {
    const viewport = page.viewportSize();
    const overflowOfSettingsColumn = () => page.evaluate(() => {
      const general = document.querySelector('[data-testid="board-manager-section-general"]');
      let node = general?.parentElement ?? null;
      while (node && getComputedStyle(node).overflowY !== 'auto') node = node.parentElement;
      if (!node) throw new Error('No scroller above the General card');
      return node.scrollHeight - node.clientHeight;
    });

    try {
      await page.setViewportSize({ width: 2200, height: 1400 });
      await openManagerByHeader('Planning');
      await expect(page.locator('[data-testid="plan-exit-target"]')).toBeVisible();
      expect(await overflowOfSettingsColumn()).toBe(0);
      await closeManager();

      await page.setViewportSize({ width: 1280, height: 800 });
      await openManagerByHeader('Planning');
      await expect(page.locator('[data-testid="plan-exit-target"]')).toBeVisible();
      expect(await overflowOfSettingsColumn()).toBeGreaterThan(0);
    } finally {
      if (viewport) await page.setViewportSize(viewport);
    }
  });

  test('Cancel and dirty-enabled Save render pointer cursor; disabled Save does not', async () => {
    // Regression guard for the Tailwind v4 Preflight fix (src/renderer/index.css
    // @layer base). Complements tests/unit/button-cursor-base-rule.test.ts (which
    // scans the CSS source text) by asserting the COMPUTED cursor in a real
    // browser, so a Tailwind v4 layer-ordering or specificity mistake that still
    // contains the right source text but fails to actually apply would be caught
    // here even though the static scan would stay green.
    await openManagerByHeader('Code Review');

    // Save starts disabled (no dirty edits yet): the `:not(:disabled)` rule must
    // NOT apply, so the button keeps the browser's non-pointer disabled cursor.
    const saveBtn = page.locator('[data-testid="board-manager-save"]');
    await expect(saveBtn).toBeDisabled();
    await expect(saveBtn).not.toHaveCSS('cursor', 'pointer');

    // Cancel is always enabled and has no cursor-* utility of its own, so it
    // depends entirely on the restored base-layer rule.
    const cancelBtn = page.locator('[data-testid="board-manager-dialog"]').getByRole('button', { name: 'Cancel' });
    await expect(cancelBtn).toHaveCSS('cursor', 'pointer');

    // Dirty the form so Save becomes enabled, and confirm the rule now applies.
    await page.locator('[data-testid="board-manager-name"]').fill('Reviews-cursor-check');
    await expect(saveBtn).toBeEnabled();
    await expect(saveBtn).toHaveCSS('cursor', 'pointer');

    // afterEach discards the dirty edit via closeManager()'s Cancel+Discard path.
  });

  test('Add column inserts a new draft tab inline; empty name blocks save', async () => {
    await openManagerByHeader('Code Review');

    await page.locator('[data-testid="board-manager-add-column"]').click();

    const nameInput = page.locator('[data-testid="board-manager-name"]');
    await expect(nameInput).toHaveValue('New column');

    // Delete column button is visible for unsaved drafts (same as for persisted columns).
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeVisible();

    // Validation: empty name blocks save and stays focused.
    await nameInput.fill('   ');
    await page.locator('[data-testid="board-manager-save"]').click();
    await expect(page.locator('[data-testid="board-manager-dialog"]')).toBeVisible();

    // Set a valid name and save.
    await nameInput.fill('Triage');
    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    // The new column should now exist in the store/board.
    const swimlanes = await page.evaluate(async () => window.electronAPI.swimlanes.list());
    expect(swimlanes.some((lane) => lane.name === 'Triage')).toBe(true);

    // Cleanup so subsequent tests start clean.
    await page.evaluate(async () => {
      const remaining = await window.electronAPI.swimlanes.list();
      const triage = remaining.find((lane) => lane.name === 'Triage');
      if (triage) await window.electronAPI.swimlanes.delete(triage.id);
    });
  });

  // --- Staged column removal -----------------------------------------------
  // Removal used to fire its IPC the instant the confirm was accepted, which
  // made it the one structural edit Save and Cancel did not govern: the form
  // never went dirty (both sides of the comparison lost the id at once) so Save
  // stayed disabled, and Cancel could not undo the deletion. Nothing exercised
  // a CONFIRMED delete, so neither behavior had a guard. These two do.

  /** Create a persisted column through the dialog's own add-and-save flow. */
  async function addColumnAndSave(name: string) {
    await openManagerByHeader('Code Review');
    await page.locator('[data-testid="board-manager-add-column"]').click();
    await page.locator('[data-testid="board-manager-name"]').fill(name);
    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });
  }

  async function confirmDeleteActiveColumn() {
    await page.locator('[data-testid="board-manager-delete"]').click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
  }

  async function columnExists(name: string): Promise<boolean> {
    return page.evaluate(async (target) => {
      const lanes = await window.electronAPI.swimlanes.list();
      return lanes.some((lane) => lane.name === target);
    }, name);
  }

  // Failure-safe teardown. The tests in this file share one `page` and one
  // project, so a spec that throws PART WAY through leaves its column persisted
  // and poisons every later spec that counts columns - the exact cascade
  // cross-platform-parity.md names as this repo's historical CI breakage. Doing
  // it here rather than at the end of each test body means it runs whether the
  // body finished or not. Scoped to these three fixture names, and to the two
  // profiles the third spec creates, so it cannot disturb the other specs.
  const STAGED_REMOVAL_FIXTURES = ['Retire Me', 'Keep Me', 'Profiled Column', 'Last Sortable'];
  const STAGED_REMOVAL_PROFILES = ['Heavy', 'Extra'];

  test.afterEach(async () => {
    // Data-only. Dismissing a left-open dialog is already handled by the
    // describe's first afterEach, which runs before this one and gates on the
    // dialog actually being visible.
    await page.evaluate(async ([columnNames, profileNames]) => {
      const lanes = await window.electronAPI.swimlanes.list();
      for (const lane of lanes) {
        if (columnNames.includes(lane.name)) {
          await window.electronAPI.swimlanes.delete(lane.id).catch(() => {});
        }
      }
      const profiles = await window.electronAPI.boardConfig.getBoardProfiles();
      const survivors = profiles.filter((profile) => !profileNames.includes(profile.name));
      if (survivors.length !== profiles.length) {
        await window.electronAPI.boardConfig.setBoardProfiles(survivors);
      }
    }, [STAGED_REMOVAL_FIXTURES, STAGED_REMOVAL_PROFILES]).catch(() => {});
  });

  test('removing a column enables Save and persists only once saved', async () => {
    await addColumnAndSave('Retire Me');
    await openManagerByHeader('Retire Me');

    const saveBtn = page.locator('[data-testid="board-manager-save"]');
    await expect(saveBtn).toBeDisabled();

    await confirmDeleteActiveColumn();

    // The removal marks the form dirty, exactly like editing any other field.
    await expect(saveBtn).toBeEnabled();
    // ...and the row leaves the rail immediately, so the pending state is visible.
    await expect(page.locator('[data-testid="board-manager-tab"][data-tab-name="Retire Me"]')).toHaveCount(0);
    // The confirm says nothing about Save, so this toast is what tells the user
    // the removal is staged. Asserted before the DB check, since the toast
    // lives only a few seconds.
    await expect(page.locator('[data-testid="toast"]', { hasText: '"Retire Me" will be removed when you save.' }))
      .toBeVisible({ timeout: 3000 });
    // Selection lands on the neighbour that took the removed column's place
    // (Add column inserts just before Done, so that is Done), not on the first
    // column in the rail.
    await expect(page.locator('[data-testid="board-manager-tab"][aria-selected="true"]'))
      .toHaveAttribute('data-tab-name', 'Done');
    // The load-bearing assertion: nothing is persisted yet. Before staging, the
    // column was already gone from the DB at this point.
    expect(await columnExists('Retire Me')).toBe(true);

    await saveBtn.click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    await expect.poll(() => columnExists('Retire Me'), { timeout: 3000 }).toBe(false);
  });

  // The test above removes a column with something AFTER it in `laneOrder`
  // (Done), so the neighbour it lands on is the column that slides into the
  // removed one's slot. `removeDraftLocally` clamps the other way too, for
  // the column that IS the last slot: the neighbour there is the one BEFORE
  // it, not `remaining[0]`. Only To Do is pinned outside the rail's sortable
  // set, so Done can be dragged above another column to reach that slot -
  // done here through the store's own `reorderSwimlanes` action (the same
  // one a real drag ends in) rather than a raw IPC call, so the store and the
  // persisted order move together and the dialog's mount-time snapshot sees it.
  test('removing the last sortable column selects the new last column, not the first', async () => {
    await addColumnAndSave('Last Sortable');

    await page.evaluate(async () => {
      const stores = (window as unknown as {
        __zustandStores?: {
          board: {
            getState: () => {
              swimlanes: { id: string; position: number }[];
              reorderSwimlanes: (ids: string[]) => Promise<void>;
            };
          };
        };
      }).__zustandStores;
      const state = stores?.board.getState();
      if (!state) throw new Error('No board store');
      const sortedIds = [...state.swimlanes]
        .sort((left, right) => left.position - right.position)
        .map((lane) => lane.id);
      const lastIndex = sortedIds.length - 1;
      // Swap the last two: "Last Sortable" (just inserted right before Done)
      // and Done itself, so "Last Sortable" becomes the true last entry.
      [sortedIds[lastIndex - 1], sortedIds[lastIndex]] = [sortedIds[lastIndex], sortedIds[lastIndex - 1]];
      await state.reorderSwimlanes(sortedIds);
    });

    await openManagerByHeader('Last Sortable');
    const dialog = page.locator('[data-testid="board-manager-dialog"]');

    const railNamesBefore = await dialog.locator('[data-testid="board-manager-tab"]').evaluateAll(
      (tabs) => tabs.map((tab) => tab.getAttribute('data-tab-name')),
    );
    expect(railNamesBefore[railNamesBefore.length - 1]).toBe('Last Sortable');
    const expectedNeighbour = railNamesBefore[railNamesBefore.length - 2];

    await confirmDeleteActiveColumn();

    // Lands on the column that is now last, not on the first remaining tab
    // (the pre-fix `remaining[0]` behavior would have selected "To Do").
    const selectedTab = dialog.locator('[data-testid="board-manager-tab"][aria-selected="true"]');
    await expect(selectedTab).toHaveAttribute('data-tab-name', expectedNeighbour);
    await expect(selectedTab).not.toHaveAttribute('data-tab-name', 'To Do');

    await dialog.locator('[data-testid="board-manager-save"]').click();
    await dialog.waitFor({ state: 'detached', timeout: 3000 });
    await expect.poll(() => columnExists('Last Sortable'), { timeout: 3000 }).toBe(false);
  });

  test('discarding after removing a column keeps the column', async () => {
    await addColumnAndSave('Keep Me');
    await openManagerByHeader('Keep Me');

    await confirmDeleteActiveColumn();

    // Cancel must raise the discard confirm (proof the staged delete counts as
    // dirty), and discarding must leave the column alone.
    await page.locator('[data-testid="board-manager-dialog"]').getByRole('button', { name: 'Cancel' }).click();
    const discard = page.getByRole('button', { name: 'Discard' });
    await expect(discard).toBeVisible({ timeout: 2000 });

    // The confirm must SAY what it is discarding. Its bullet list is built from
    // `dirtyIds`, which a staged delete is not part of, so a delete-only cancel
    // used to render an empty body under the "Discard unsaved changes?" title.
    await expect(page.getByText('These columns are staged for removal. Discarding keeps them:')).toBeVisible();
    // Scope to the confirm's own bullet list by testid: "Keep Me" also labels the
    // column header still on the board behind the modal, and a page-wide `ul li`
    // would silently start counting any other list that happens to be mounted.
    const bullets = page.locator('[data-testid="board-manager-staged-removals"] li');
    await expect.poll(async () => bullets.count(), { timeout: 2000 }).toBe(1);
    await expect(bullets.first()).toContainText('Keep Me');

    await discard.click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    expect(await columnExists('Keep Me')).toBe(true);
    // Teardown is the shared afterEach, so it also runs if any assertion above throws.
  });

  test('saving a staged delete alongside a profile edit does not restore the profile entry', async () => {
    // `profileDrafts` stops following the store at the first profile edit and is
    // written back WHOLE at the end of handleSave. The main process prunes the
    // deleted column out of the on-disk profiles during the delete IPC, so
    // without pruning the drafts too, this trailing write puts the dangling
    // entry straight back.
    //
    // The profile edit is load-bearing: with no profile change there is no
    // trailing write at all, and main's own pruning stands unopposed. This is
    // specifically the both-at-once case.
    await addColumnAndSave('Profiled Column');

    const laneId = await page.evaluate(async () => {
      const lanes = await window.electronAPI.swimlanes.list();
      return lanes.find((lane) => lane.name === 'Profiled Column')?.id ?? '';
    });
    expect(laneId).not.toBe('');

    // Give a profile a real delta keyed to that column.
    await openManagerByHeader('Profiled Column');
    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    await page.locator('[data-testid="board-manager-profile-new"]').click();
    await page.locator('[data-testid="profile-name-input"]').fill('Heavy');
    await page.locator('[data-testid="profile-name-confirm"]').click();
    await expect(page.locator('[data-testid="profile-name-input"]')).toBeHidden({ timeout: 2000 });
    await dialog.locator('[role="switch"][aria-label="Start an agent here"]').click();
    await page.locator('[data-testid="board-manager-save"]').click();
    await dialog.waitFor({ state: 'detached', timeout: 3000 });

    const seeded = await page.evaluate(async () => window.electronAPI.boardConfig.getBoardProfiles());
    expect(seeded.find((profile) => profile.name === 'Heavy')?.columns).toHaveProperty(laneId);

    // Now delete that column AND touch the profiles in the same save. Structure
    // edits are suppressed under a profile, so stage the delete under Default
    // first, then make the profile change.
    await openManagerByHeader('Profiled Column');
    await confirmDeleteActiveColumn();
    await page.locator('[data-testid="board-manager-profile-new"]').click();
    await page.locator('[data-testid="profile-name-input"]').fill('Extra');
    await page.locator('[data-testid="profile-name-confirm"]').click();
    await expect(page.locator('[data-testid="profile-name-input"]')).toBeHidden({ timeout: 2000 });

    await page.locator('[data-testid="board-manager-save"]').click();
    await page.locator('[data-testid="board-manager-dialog"]').waitFor({ state: 'detached', timeout: 3000 });

    const after = await page.evaluate(async () => window.electronAPI.boardConfig.getBoardProfiles());
    expect(after.find((profile) => profile.name === 'Heavy')?.columns ?? {}).not.toHaveProperty(laneId);
    // Teardown is the shared afterEach, which removes only the "Heavy"/"Extra"
    // profiles this spec created rather than resetting the whole list to [].
  });
});
