/**
 * A label with no saved color stays listed once every card that has it is in
 * Done (#1521): in the Labels popover, in a card's label suggestions and in an
 * automation's Labels condition. It used to leave all three.
 *
 * The board holds only the newest 15 Done cards, so every check runs for a label
 * inside that preview and for one on older cards alone.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PREVIEW_LABEL = 'in-preview';
const OLDER_LABEL = 'older-only';
/** The default label color, #6b7280. */
const DEFAULT_COLOR = 'rgb(107, 114, 128)';

/** Boot a board whose Done column holds 20 cards, newest first, with `labelsByIndex` on some of them. */
async function launchWithDoneCards(labelsByIndex: Record<number, string[]>): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(`
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      ['alpha', 'beta'].forEach(function (name) {
        state.projects.push({
          id: 'proj-' + name, name: 'Project ' + name, path: '/mock/' + name, github_url: null,
          default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
        });
      });
      var doneLaneId = null;
      state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
        var id = 'lane-' + index;
        if (swimlane.name === 'Done') doneLaneId = id;
        state.swimlanes.push(Object.assign({}, swimlane, { id: id, position: index, created_at: timestamp }));
      });
      var labelsByIndex = ${JSON.stringify(labelsByIndex)};
      for (var index = 0; index < 20; index += 1) {
        state.archivedTasks.push({
          id: 'done-' + index, projectId: 'proj-alpha', title: 'Done card ' + index, description: '',
          swimlane_id: doneLaneId, position: 0, agent: 'claude', session_id: null, worktree_path: null,
          branch_name: null, pr_number: null, pr_url: null, base_branch: 'main', use_worktree: 0,
          labels: labelsByIndex[index] || [], priority: 0, attachment_count: 0,
          archived_at: new Date(Date.now() - index * 1000).toISOString(), created_at: timestamp, updated_at: timestamp,
        });
      }
      return { currentProjectId: 'proj-alpha' };
    });
  `);
  await gotoVite(page, VITE_URL);
  await page.locator('[data-swimlane-name="Done"]').waitFor({ state: 'visible', timeout: 15000 });
  return { browser, page };
}

/** The Labels popover's row for one label. */
function labelRow(page: Page, label: string): Locator {
  return page.locator('[data-testid="label-row"]').filter({ has: page.getByText(label, { exact: true }) });
}

async function openLabelsPopover(page: Page): Promise<void> {
  await page.locator('[data-testid="manage-labels-btn"]').click();
  await expect(page.getByRole('button', { name: 'Add Label' })).toBeVisible();
}

async function closeLabelsPopover(page: Page): Promise<void> {
  await page.locator('[data-testid="manage-labels-btn"]').click();
  await expect(page.getByRole('button', { name: 'Add Label' })).toHaveCount(0);
}

/** A new card's Labels field suggests exactly these. */
async function expectCardSuggestions(page: Page, labels: string[]): Promise<void> {
  await page.locator('[data-swimlane-name="To Do"]').locator('text=Add task').click();
  const dialog = page.locator('.fixed.inset-0');
  await dialog.locator('input[placeholder="Task title"]').waitFor({ state: 'visible' });
  await expectSuggestions(page, dialog.locator('[data-testid="task-labels"]'), labels);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}

/** The Labels condition of a new automation suggests exactly these. */
async function expectConditionSuggestions(page: Page, labels: string[]): Promise<void> {
  await page.locator('[data-swimlane-name="Planning"]').locator('text=Planning').first().click();
  const manager = page.locator('[data-testid="board-manager-dialog"]');
  await manager.locator('[data-testid="column-automation-add"][data-trigger="enter"]').click();
  await page.locator('[data-testid="column-automation-picker-type"][data-type="notify"]').click();
  const condition = page.locator('[data-testid="edit-automation-card-condition"]');
  if ((await condition.getAttribute('data-open')) !== 'true') {
    await condition.locator('[data-testid="edit-automation-card-condition-header"]').click();
  }
  const conditionSwitch = condition.locator('[data-testid="edit-automation-card-condition-switch"]');
  if ((await conditionSwitch.getAttribute('aria-checked')) !== 'true') await conditionSwitch.click();
  await condition.locator('[data-testid="edit-automation-add-condition"]').click();
  await page.locator('[data-testid="edit-automation-add-condition-labels"]').click();
  await expectSuggestions(page, condition.locator('[data-testid="edit-automation-condition-labels"]'), labels);
}

/** Leave the automation editor and the Column Manager without saving either. */
async function discardColumnManager(page: Page): Promise<void> {
  const manager = page.locator('[data-testid="board-manager-dialog"]');
  await page.locator('[data-testid="edit-automation-cancel"]').click();
  await manager.getByRole('button', { name: 'Cancel' }).click();
  await manager.waitFor({ state: 'detached' });
}

/** Focus a label field, check the list that opens under it, and close the list again. */
async function expectSuggestions(page: Page, field: Locator, labels: string[]): Promise<void> {
  await field.click();
  const list = page.locator('[data-testid="label-suggestions"]');
  await expect(list.locator('[data-testid="label-suggestion"]')).toHaveText(labels);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
}

test('a label only on Done cards stays listed until it is deleted', async () => {
  const { browser, page } = await launchWithDoneCards({
    0: [PREVIEW_LABEL], 18: [OLDER_LABEL], 19: [OLDER_LABEL],
  });
  try {
    await test.step('the Labels popover lists both in the default color', async () => {
      await openLabelsPopover(page);
      for (const label of [PREVIEW_LABEL, OLDER_LABEL]) {
        await expect(labelRow(page, label).getByText(label, { exact: true })).toHaveCSS('color', DEFAULT_COLOR);
      }
      await closeLabelsPopover(page);
    });

    await test.step('a new card suggests both', async () => {
      await expectCardSuggestions(page, [PREVIEW_LABEL, OLDER_LABEL]);
    });

    await test.step('an automation condition suggests both', async () => {
      await expectConditionSuggestions(page, [PREVIEW_LABEL, OLDER_LABEL]);
      await discardColumnManager(page);
    });

    await test.step('another project lists neither, and coming back lists both', async () => {
      await page.locator('[role="button"]:has-text("Project beta")').click();
      await expect(page.locator('[data-swimlane-name="Done"] [data-testid="compact-title"]')).toHaveCount(0);
      await openLabelsPopover(page);
      await expect(page.getByText('No labels yet')).toBeVisible();
      await closeLabelsPopover(page);

      await page.locator('[role="button"]:has-text("Project alpha")').click();
      await expect(page.locator('[data-swimlane-name="Done"] [data-testid="compact-title"]')).toHaveCount(15);
      await openLabelsPopover(page);
      await expect(labelRow(page, PREVIEW_LABEL)).toBeVisible();
      await expect(labelRow(page, OLDER_LABEL)).toBeVisible();
    });

    await test.step('the delete confirm counts the Done cards, and the label is gone after it', async () => {
      await labelRow(page, OLDER_LABEL).getByRole('button', { name: 'Delete label' }).click();
      await expect(page.getByText('This will remove the label from 2 items.')).toBeVisible();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      // The press on the confirm closes the popover under it, so read it again from a fresh open.
      await expect(page.getByRole('button', { name: 'Add Label' })).toHaveCount(0);
      await openLabelsPopover(page);
      await expect(labelRow(page, PREVIEW_LABEL)).toBeVisible();
      await expect(labelRow(page, OLDER_LABEL)).toHaveCount(0);
      await closeLabelsPopover(page);
      await expectCardSuggestions(page, [PREVIEW_LABEL]);
    });
  } finally {
    await browser.close();
  }
});

test('Add Label stays in view under 200 labels', async () => {
  const manyLabels = Array.from({ length: 200 }, (_unused, index) => `label-${String(index).padStart(3, '0')}`);
  const { browser, page } = await launchWithDoneCards({ 19: manyLabels });
  try {
    await openLabelsPopover(page);
    await expect(page.getByText('label-199', { exact: true })).toBeAttached();
    const footer = page.locator('[data-testid="labels-popover-footer"]');
    await expect(footer).toBeInViewport({ ratio: 0.9 });

    await footer.getByRole('button', { name: 'Add Label' }).click();
    await expect(footer.getByPlaceholder('Label name')).toBeInViewport({ ratio: 0.9 });
  } finally {
    await browser.close();
  }
});
