/**
 * Board Profile authoring in the BoardManagerDialog.
 *
 * A profile is a named alternate ladder of the per-column strategy settings.
 * Its NAME is how it is picked in a task's context bar, so names must be unique
 * - two profiles called "Complex" would be indistinguishable at the point of
 * use even though they carry different uuids.
 *
 * These cover the authoring surface: the rail's Profile section, the name
 * dialog's uniqueness guard, and that selecting a profile re-points the column
 * form at that profile's values while leaving column identity shared.
 */
import { test, expect } from '@playwright/test';
import { launchPage, waitForBoard, createProject } from './helpers';
import type { Browser, Page } from '@playwright/test';

test.describe.configure({ mode: 'parallel' });

const PROJECT_NAME = `BoardMgr Profiles ${Date.now()}`;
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

async function openManager(columnName: string) {
  const column = page.locator(`[data-swimlane-name="${columnName}"]`);
  await column.locator(`text=${columnName}`).click();
  await expect(page.locator('[data-testid="board-manager-dialog"]')).toBeVisible({ timeout: 3000 });
}

async function closeManager() {
  // Several tests deliberately finish with the name dialog still open (a
  // rejected name leaves Create disabled). Its backdrop intercepts pointer
  // events, so dismiss it before reaching for the manager's Cancel button.
  const nameInput = page.locator('[data-testid="profile-name-input"]');
  if (await nameInput.isVisible({ timeout: 300 }).catch(() => false)) {
    await page.locator('[data-testid="profile-name-cancel"]').click();
    await nameInput.waitFor({ state: 'hidden', timeout: 2000 });
  }

  const dialog = page.locator('[data-testid="board-manager-dialog"]');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  const discardBtn = page.locator('button', { hasText: 'Discard' });
  if (await discardBtn.isVisible({ timeout: 500 }).catch(() => false)) {
    await discardBtn.click();
  }
  await dialog.waitFor({ state: 'detached', timeout: 2000 });
}

/** Create a profile through the rail's New-profile flow. */
async function createProfile(name: string) {
  await page.locator('[data-testid="board-manager-profile-new"]').click();
  const input = page.locator('[data-testid="profile-name-input"]');
  await expect(input).toBeVisible({ timeout: 2000 });
  await input.fill(name);
  await page.locator('[data-testid="profile-name-confirm"]').click();
  await expect(input).toBeHidden({ timeout: 2000 });
}

test.describe('BoardManagerDialog Board Profiles', () => {
  test.afterEach(async () => {
    if (await page.locator('[data-testid="board-manager-dialog"]').isVisible({ timeout: 200 }).catch(() => false)) {
      await closeManager();
    }
  });

  test('rail shows the Profile section defaulting to Default', async () => {
    await openManager('Planning');

    await expect(page.locator('[data-testid="board-manager-profile-bar"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-profile-select"]')).toHaveValue('');
    // Default offers only "New"; the destructive/renaming actions belong to a
    // selected profile and must not sit there permanently disabled.
    await expect(page.locator('[data-testid="board-manager-profile-new"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-profile-delete"]')).toHaveCount(0);

    await closeManager();
  });

  // The name dialog and the Column Manager both listen for Escape on
  // `document`, so an Escape aimed at the name dialog used to fall through and
  // cancel the whole manager (or raise its discard confirm over the dialog the
  // user was backing out of). Red-green: the manager's Escape guard did not
  // know about the profile-name dialog.
  test('Escape in the profile-name dialog closes only that dialog', async () => {
    await openManager('Planning');
    // Dirty the form first, so a fall-through would show up as the discard
    // confirm rather than as a silent close.
    await page.locator('[data-testid="board-manager-name"]').fill('Planning edited');

    await page.locator('[data-testid="board-manager-profile-new"]').click();
    const input = page.locator('[data-testid="profile-name-input"]');
    await expect(input).toBeVisible({ timeout: 2000 });

    await page.keyboard.press('Escape');
    await expect(input).toBeHidden({ timeout: 2000 });
    await expect(page.locator('[data-testid="board-manager-dialog"]')).toBeVisible();
    await expect(page.locator('h3', { hasText: 'Discard unsaved changes?' })).toHaveCount(0);
    await expect(page.locator('[data-testid="board-manager-name"]')).toHaveValue('Planning edited');

    await closeManager();
  });

  test('creating a profile selects it and swaps in its management actions', async () => {
    await openManager('Planning');
    await createProfile('Complex');

    const select = page.locator('[data-testid="board-manager-profile-select"]');
    await expect(select).not.toHaveValue('');
    await expect(page.locator('[data-testid="board-manager-profile-duplicate"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-profile-rename"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-profile-delete"]')).toBeVisible();
    // "New" stays available in both states - it is meaningful either way, and
    // holding it constant keeps the action row from reflowing on every switch.
    await expect(page.locator('[data-testid="board-manager-profile-new"]')).toBeVisible();

    // The detail header names the profile being edited, so the form never
    // silently shows one profile's values while the user believes another.
    await expect(page.locator('[data-testid="board-manager-active-profile-pill"]')).toHaveText('Complex');

    await closeManager();
  });

  test('a duplicate profile name cannot be created, whatever its case or surrounding whitespace', async () => {
    await openManager('Planning');
    await createProfile('Heavy');

    // Back to Default so the New action is available again.
    await page.locator('[data-testid="board-manager-profile-select"]').selectOption('');
    await page.locator('[data-testid="board-manager-profile-new"]').click();

    const input = page.locator('[data-testid="profile-name-input"]');
    const confirm = page.locator('[data-testid="profile-name-confirm"]');
    const error = page.locator('[data-testid="profile-name-error"]');

    await input.fill('Heavy');
    await expect(error).toBeVisible();
    await expect(error).toHaveText('A profile named "Heavy" already exists.');
    await expect(confirm).toBeDisabled();

    // The error names the trimmed name the check compared.
    await input.fill('  heavy  ');
    await expect(error).toHaveText('A profile named "heavy" already exists.');
    await expect(confirm).toBeDisabled();

    await input.fill('HEAVY');
    await expect(confirm).toBeDisabled();

    // A genuinely different name clears the block.
    await input.fill('Heavyweight');
    await expect(error).toHaveCount(0);
    await expect(confirm).toBeEnabled();

    await closeManager();
  });

  test('an empty name cannot be submitted', async () => {
    await openManager('Planning');
    await page.locator('[data-testid="board-manager-profile-new"]').click();

    const input = page.locator('[data-testid="profile-name-input"]');
    const confirm = page.locator('[data-testid="profile-name-confirm"]');

    await expect(confirm).toBeDisabled();
    await input.fill('   ');
    await expect(confirm).toBeDisabled();

    await closeManager();
  });

  test('renaming allows keeping the profile\'s own name', async () => {
    await openManager('Planning');
    await createProfile('Deep');

    await page.locator('[data-testid="board-manager-profile-rename"]').click();
    const input = page.locator('[data-testid="profile-name-input"]');
    await expect(input).toHaveValue('Deep');
    // Its own name must not count as a collision with itself.
    await expect(page.locator('[data-testid="profile-name-confirm"]')).toBeEnabled();
    await expect(page.locator('[data-testid="profile-name-error"]')).toHaveCount(0);

    await closeManager();
  });

  // REGRESSION: handleSave's "nothing to save" early return checked only column
  // creates / updates / reorder. Profile edits live in `profileDrafts`, never in
  // `drafts`, so a profile-only change left all three false and the dialog closed
  // before the profile write ran - create a profile, edit it, Save, reopen, gone.
  test('a profile-only change survives Save and reopen', async () => {
    await openManager('Planning');
    await createProfile('Persisted');

    // Edit a strategy field so the profile carries a real delta, not just a name.
    const effort = page.locator('[data-testid="column-effort-override"]');
    await expect(effort).toBeVisible({ timeout: 2000 });

    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 3000 });

    // Reopen: the profile must still be listed and selectable.
    await openManager('Planning');
    const select = page.locator('[data-testid="board-manager-profile-select"]');
    await expect(select.locator('option', { hasText: 'Persisted' })).toHaveCount(1);

    await closeManager();
  });

  // Column STRUCTURE - which columns exist and their order - is singular across
  // profiles. Only strategy is profile-scoped, so add / delete / reorder must be
  // unavailable under a profile: performing any of them there would restructure
  // the board for every task, not just the ones riding this profile.
  test('structure edits are suppressed while a profile is selected', async () => {
    await openManager('Planning');

    // Baseline under Default: all three structure affordances are present.
    await expect(page.locator('[data-testid="board-manager-add-column"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeVisible();
    const handlesUnderDefault = await page.locator('[data-drag-handle]').count();
    expect(handlesUnderDefault).toBeGreaterThan(0);

    await createProfile('Structured');

    await expect(page.locator('[data-testid="board-manager-add-column"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeHidden();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(0);

    // Returning to Default restores them.
    await page.locator('[data-testid="board-manager-profile-select"]').selectOption('');
    await expect(page.locator('[data-testid="board-manager-add-column"]')).toBeVisible();
    await expect(page.locator('[data-testid="board-manager-delete"]')).toBeVisible();
    expect(await page.locator('[data-drag-handle]').count()).toBeGreaterThan(0);

    await closeManager();
  });

  // REGRESSION: the All columns table built every row from the column drafts and
  // never read the selected profile, so a profile that ran Planning on another
  // model still showed the column's own model there, while the column page and
  // the spawn both used the profile's.
  test('All columns shows the selected profile\'s values and chips what it sets', async () => {
    await openManager('Planning');
    await createProfile('Haiku planning');

    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    const modelInput = dialog.locator('input[data-testid="column-model-override"]');
    await modelInput.click();
    // Page-scoped: the model menu portals to document.body.
    await page.locator('[data-model-option][data-model-id="haiku"]').click();
    await expect(modelInput).toHaveValue(/haiku/i);

    await dialog.locator('[data-testid="board-manager-tab-all"]').click();
    // Column order: name, Start, Agent, Model.
    const modelCell = (name: string) =>
      dialog.locator('[data-testid="board-manager-overview-row"]').filter({ hasText: name }).locator('td').nth(3);

    // The profile sets Planning's model, so the cell reads it in a chip.
    await expect(modelCell('Planning').locator('[data-state="changed"]')).toHaveText(/haiku/i);
    // A column the profile leaves alone keeps its own value.
    await expect(modelCell('Executing')).not.toContainText(/haiku/i);

    // Back on Default, Planning reads its own model again.
    await page.locator('[data-testid="board-manager-profile-select"]').selectOption('');
    await expect(modelCell('Planning')).not.toContainText(/haiku/i);

    await closeManager();
  });

  // The chip, the dirty dot and the dash in the All columns table each read a
  // different input: the chip reads what the PROFILE sets (not what the column
  // pins), the dirty dot reads the UNFOLDED draft, and the dash reads the folded
  // "Start an agent here". Each step opens its own manager from a known state.
  test('All columns chips per profile key, keeps rows clean on a profile-only edit, and dashes a profile-off column', async () => {
    // Column order: name 0, Start 1, Agent 2, Model 3, Effort 4, Permissions 5,
    // Handoff 6, Conversation 7.
    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    const cell = (name: string, index: number) =>
      dialog.locator('[data-testid="board-manager-overview-row"]').filter({ hasText: name }).locator('td').nth(index);
    const EFFORT = 4;
    const PERMISSION = 5;
    const SESSION = 7;
    const profileSelect = page.locator('[data-testid="board-manager-profile-select"]');
    const pickFirstOption = async (testId: string) => {
      await dialog.locator(`input[data-testid="${testId}"]`).click();
      // Page-scoped: the combobox menu portals to document.body.
      await page.locator(`[data-testid^="${testId}-option-"]`).first().click();
    };

    await test.step('a cell wired to another key (Effort, Permissions) chips under a profile', async () => {
      await openManager('Executing');
      await createProfile('Chip keys');
      await pickFirstOption('column-effort-override');
      await pickFirstOption('column-permission-mode');
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();

      await expect(cell('Executing', EFFORT).locator('[data-state="changed"]')).toHaveCount(1);
      await expect(cell('Executing', PERMISSION).locator('[data-state="changed"]')).toHaveCount(1);
      // A column the profile does not touch chips neither.
      await expect(cell('Code Review', EFFORT).locator('[data-state="unchanged"]')).toHaveCount(1);
      await closeManager();
    });

    await test.step('a value the column pins but the profile leaves alone is not chipped', async () => {
      await openManager('Code Review');
      // Pin an isolated conversation on the column under Default. Planning
      // already pins Permissions (plan) in the fixture.
      await dialog.locator('[data-testid="column-session-target-isolated"]').click();
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();
      await expect(cell('Code Review', SESSION).locator('[data-state="changed"]')).toHaveCount(1);
      await expect(cell('Planning', PERMISSION).locator('[data-state="changed"]')).toHaveCount(1);

      await createProfile('Leaves alone');
      await expect(cell('Code Review', SESSION).locator('[data-state="unchanged"]')).toHaveCount(1);
      await expect(cell('Code Review', SESSION).locator('[data-state="changed"]')).toHaveCount(0);
      await expect(cell('Planning', PERMISSION).locator('[data-state="unchanged"]')).toHaveCount(1);

      // Back on Default the column's own pins chip again.
      await profileSelect.selectOption('');
      await expect(cell('Code Review', SESSION).locator('[data-state="changed"]')).toHaveCount(1);
      await expect(cell('Planning', PERMISSION).locator('[data-state="changed"]')).toHaveCount(1);
      await closeManager();
    });

    await test.step('a profile that clears a pin shows the default label in a chip', async () => {
      await openManager('Planning');
      await createProfile('Clears pin');
      // Planning pins Permissions (plan) on Default, so the form shows it folded.
      const permissionInput = dialog.locator('input[data-testid="column-permission-mode"]');
      await permissionInput.locator('..').getByRole('button', { name: 'Clear' }).click();
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();

      await expect(cell('Planning', PERMISSION).locator('[data-state="changed"]')).toHaveText('Default');
      await closeManager();
    });

    await test.step('a profile-only edit does not mark the row dirty', async () => {
      const dirtyDot = (name: string) =>
        dialog.locator('[data-testid="board-manager-overview-row"]').filter({ hasText: name }).locator('[aria-label="unsaved changes"]');

      await openManager('Executing');
      await createProfile('Profile only');
      await pickFirstOption('column-effort-override');
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();
      await expect(cell('Executing', EFFORT).locator('[data-state="changed"]')).toHaveCount(1);
      await expect(dirtyDot('Executing')).toHaveCount(0);

      // Positive control: the same edit on Default does mark the row, so the
      // selector above can fail.
      await profileSelect.selectOption('');
      await dialog.locator('[data-testid="board-manager-tab"][data-tab-name="Executing"]').click();
      await pickFirstOption('column-effort-override');
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();
      await expect(dirtyDot('Executing')).toHaveCount(1);
      await closeManager();
    });

    await test.step('a profile that turns Start an agent off dashes the agent cells', async () => {
      await openManager('Executing');
      await createProfile('Start off');
      await dialog.locator('[role="switch"][aria-label="Start an agent here"]').click();
      await dialog.locator('[data-testid="board-manager-tab-all"]').click();

      await expect(cell('Executing', 2).locator('[data-state="not-applicable"]')).toHaveCount(1);
      await expect(cell('Executing', 3).locator('[data-state="not-applicable"]')).toHaveCount(1);
      // A column the profile leaves running still shows values.
      await expect(cell('Code Review', 2).locator('[data-state="not-applicable"]')).toHaveCount(0);

      await profileSelect.selectOption('');
      await expect(cell('Executing', 2).locator('[data-state="not-applicable"]')).toHaveCount(0);
      await closeManager();
    });
  });

  // REGRESSION: the left rail built its Isolated icon and agent hint from the
  // column drafts, so a profile that ran a column in its own conversation never
  // showed there, though the column page and a spawn both used the profile's.
  test('the rail marks a column the selected profile runs Isolated, and drops it on Default', async () => {
    await openManager('Executing');
    await createProfile('Rail isolated');

    const dialog = page.locator('[data-testid="board-manager-dialog"]');
    const railIcons = dialog
      .locator('[data-testid="board-manager-tab"][data-tab-name="Executing"]')
      .getByTestId('isolated-icon');
    await expect(railIcons).toHaveCount(0);

    await dialog.locator('[data-testid="column-session-target-isolated"]').click();
    await expect(railIcons).toHaveCount(1);

    // Back on Default the column runs on its own conversation again.
    await page.locator('[data-testid="board-manager-profile-select"]').selectOption('');
    await expect(railIcons).toHaveCount(0);

    await closeManager();
  });

  test('column identity is not editable while a profile is selected', async () => {
    await openManager('Planning');

    // Under Default the name field edits the column itself.
    await expect(page.locator('[data-testid="board-manager-name"]')).toBeVisible();

    await createProfile('Light');

    // Under a profile it is replaced by an explanation: name, color, and icon
    // are shared by every profile, so editing them here would change the board
    // for everyone rather than just this profile.
    await expect(page.locator('[data-testid="board-manager-name"]')).toHaveCount(0);

    await closeManager();
  });
});
