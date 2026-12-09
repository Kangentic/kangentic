/**
 * Settings > Prompts in a browser: the editor opens in place, a failed save
 * keeps the draft, each save lands in the project Settings is editing, the
 * built-in is customized in place and restored, and a remove asks first.
 */
import { expect, test } from '@playwright/test';
import { BUILT_IN_BOARD_PROMPT_ID } from '../../src/shared/board/board-prompts';
import { createProject, launchPage } from './helpers';

test('Prompts keeps failed drafts, edits in place and saves to the selected Settings project', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Alpha');
    await createProject(page, 'Prompt Beta');
    const alpha = '/mock/projects/Prompt Alpha';
    const beta = '/mock/projects/Prompt Beta';
    await page.evaluate((projectPath) => window.electronAPI.config.setProjectOverridesByPath(projectPath, {
      git: { prAutoRefresh: false },
    }), alpha);
    const overridesOf = (projectPath: string) => page.evaluate((target) => window.electronAPI.config.getProjectOverridesByPath(target), projectPath);

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Prompts', exact: true }).click();
    const library = page.getByTestId('settings-card-boardPrompts');
    const editor = library.getByTestId('board-prompt-editor');
    const name = editor.getByTestId('board-prompt-name');
    const body = editor.getByTestId('board-prompt-body');
    const save = editor.getByTestId('board-prompt-save');
    const project = page.getByTestId('settings-project-switcher');
    const betaMessage = '  Draft message\n\nこんにちは 🌻 $item\t';
    const alphaMessage = 'A different message\nIn a different board.';

    await expect(project).toHaveValue(beta);
    await library.getByTestId('board-prompt-new').click();
    await expect(name).toBeFocused();
    await expect(library.getByTestId('board-prompt-new')).toBeDisabled();
    await save.click();
    await expect(editor.getByRole('alert')).toContainText('Enter a name');
    await name.fill('Daily workflow');
    await body.fill(betaMessage);

    await page.evaluate(() => { window.__mockConfigSetPersisted = false; });
    await save.click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Setting not saved' })).toBeVisible();
    await expect(name).toHaveValue('Daily workflow');
    await expect(body).toHaveValue(betaMessage);
    expect((await overridesOf(beta))?.boardPrompts).toBeUndefined();

    await page.evaluate(() => { window.__mockConfigSetPersisted = true; });
    await save.click();
    await expect(editor).toHaveCount(0);
    const betaRows = library.locator('[data-testid^="board-prompt-row-"]');
    await expect(betaRows).toHaveCount(2);
    await expect(betaRows.nth(1)).toContainText('Daily workflow');

    // A different project in Settings gets its own list.
    await project.selectOption(alpha);
    await expect(library.getByText('Daily workflow')).toHaveCount(0);
    await library.getByTestId(`board-prompt-duplicate-${BUILT_IN_BOARD_PROMPT_ID}`).click();
    await expect(name).toHaveValue('Plan a workflow copy');
    await expect(body).toHaveValue(/wait for my approval before saving it/);
    await name.fill('Daily workflow');
    await body.fill(alphaMessage);
    await save.click();
    await expect(editor).toHaveCount(0);

    const [alphaConfig, betaConfig] = await Promise.all([overridesOf(alpha), overridesOf(beta)]);
    expect(alphaConfig?.git?.prAutoRefresh).toBe(false);
    expect(alphaConfig?.boardPrompts?.custom).toMatchObject([{ name: 'Daily workflow', body: alphaMessage }]);
    expect(betaConfig?.boardPrompts?.custom).toMatchObject([{ name: 'Daily workflow', body: betaMessage }]);
    expect(alphaConfig?.boardPrompts?.custom?.[0].id).not.toBe(betaConfig?.boardPrompts?.custom?.[0].id);

    // The built-in is customized in the place of its row, then restored.
    await library.getByTestId(`board-prompt-edit-${BUILT_IN_BOARD_PROMPT_ID}`).click();
    await expect(library.locator('[data-testid^="board-prompt-row-"], [data-testid="board-prompt-editor"]').first())
      .toHaveAttribute('data-testid', 'board-prompt-editor');
    await expect(editor.getByTestId('board-prompt-restore')).toHaveCount(0);
    await name.fill('Plan the week');
    await save.click();
    await expect(library.getByTestId(`board-prompt-row-${BUILT_IN_BOARD_PROMPT_ID}`)).toContainText('Plan the week');
    await expect(library.getByTestId(`board-prompt-delete-${BUILT_IN_BOARD_PROMPT_ID}`)).toHaveCount(0);
    await library.getByTestId(`board-prompt-edit-${BUILT_IN_BOARD_PROMPT_ID}`).click();
    await editor.getByTestId('board-prompt-restore').click();
    await expect(library.getByTestId(`board-prompt-row-${BUILT_IN_BOARD_PROMPT_ID}`)).toContainText('Plan a workflow');
    expect((await overridesOf(alpha))?.boardPrompts?.builtIn).toBeUndefined();

    // A draft left open is dropped when Settings moves to another project.
    const alphaPromptId = alphaConfig?.boardPrompts?.custom?.[0].id ?? '';
    await library.getByTestId(`board-prompt-edit-${alphaPromptId}`).click();
    await name.fill('Unfinished draft');
    await project.selectOption(beta);
    await expect(editor).toHaveCount(0);

    // A remove asks first: Cancel keeps the prompt, Remove removes it.
    const betaPromptId = betaConfig?.boardPrompts?.custom?.[0].id ?? '';
    await library.getByTestId(`board-prompt-delete-${betaPromptId}`).click();
    await page.getByTestId('board-prompt-delete-confirm-cancel').click();
    await expect(library.getByTestId(`board-prompt-row-${betaPromptId}`)).toBeVisible();
    expect((await overridesOf(beta))?.boardPrompts?.custom).toHaveLength(1);
    await library.getByTestId(`board-prompt-delete-${betaPromptId}`).click();
    await page.getByTestId('board-prompt-delete-confirm-confirm').click();
    await expect(library.getByTestId(`board-prompt-row-${betaPromptId}`)).toHaveCount(0);
    await project.selectOption(alpha);
    await expect(library.getByTestId(`board-prompt-row-${alphaPromptId}`)).toContainText('Daily workflow');
  } finally {
    await browser.close();
  }
});

// Its own page: the failed write toasts through the per-setting cooldown, which the page above spends.
// A pointer drag, not the keyboard: dnd-kit's arrow move lifts the row here but a Playwright
// Space drop never reorders it (board-keyboard-drag-intent.spec.ts makes the same call).
test('Prompts reorder from the grip, persist the order, and return to it when the write fails', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Epsilon');
    const epsilon = '/mock/projects/Prompt Epsilon';
    const orderOf = () => page.evaluate(
      async (target) => (await window.electronAPI.config.getProjectOverridesByPath(target))?.boardPrompts?.order,
      epsilon,
    );

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Prompts', exact: true }).click();
    const library = page.getByTestId('settings-card-boardPrompts');
    const editor = library.getByTestId('board-prompt-editor');
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    for (const name of ['Second prompt', 'Third prompt']) {
      await library.getByTestId('board-prompt-new').click();
      await editor.getByTestId('board-prompt-name').fill(name);
      await editor.getByTestId('board-prompt-body').fill(`${name} message`);
      await editor.getByTestId('board-prompt-save').click();
      await expect(editor).toHaveCount(0);
    }
    await expect(rows).toHaveText(['Plan a workflow', 'Second prompt', 'Third prompt']);
    expect(await orderOf()).toBeUndefined();
    const customIds = await page.evaluate(
      async (target) => ((await window.electronAPI.config.getProjectOverridesByPath(target))?.boardPrompts?.custom ?? []).map((prompt) => prompt.id),
      epsilon,
    );
    const [secondId, thirdId] = customIds;

    // Drag a row's grip onto the row above it, with the pointer, from live geometry.
    const moveUp = async (promptId: string, aboveId: string) => {
      const grip = await library.getByTestId(`board-prompt-grip-${promptId}`).boundingBox();
      const above = await library.getByTestId(`board-prompt-row-${aboveId}`).boundingBox();
      if (!grip || !above) throw new Error('A prompt row is not laid out');
      const startX = grip.x + grip.width / 2;
      const startY = grip.y + grip.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX, startY - 12, { steps: 4 });
      await page.mouse.move(startX, above.y + above.height / 2 - 4, { steps: 10 });
      await page.mouse.up();
    };

    await moveUp(thirdId, secondId);
    await expect(rows).toHaveText(['Plan a workflow', 'Third prompt', 'Second prompt']);
    await expect.poll(orderOf).toEqual([BUILT_IN_BOARD_PROMPT_ID, thirdId, secondId]);

    // A write that fails leaves the saved order, and the list goes back to it.
    await page.evaluate(() => { window.__mockConfigSetRejects = 'Unknown project path'; });
    await moveUp(secondId, thirdId);
    await expect(page.getByTestId('toast').filter({ hasText: 'Setting not saved' })).toBeVisible();
    await expect(rows).toHaveText(['Plan a workflow', 'Third prompt', 'Second prompt']);
    expect(await orderOf()).toEqual([BUILT_IN_BOARD_PROMPT_ID, thirdId, secondId]);
  } finally {
    await browser.close();
  }
});

// Its own page: a refused save toasts through the same per-setting cooldown the failed save
// above spends, so the duplicate message can only show on a page that has not toasted yet.
test('Prompts refuses a name another prompt holds, case and space ignored, and leaves the list unchanged', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Gamma');
    const gamma = '/mock/projects/Prompt Gamma';
    const overridesOf = () => page.evaluate((target) => window.electronAPI.config.getProjectOverridesByPath(target), gamma);

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Prompts', exact: true }).click();
    const library = page.getByTestId('settings-card-boardPrompts');
    const editor = library.getByTestId('board-prompt-editor');
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    await expect(rows).toHaveCount(1);
    const before = await overridesOf();

    await library.getByTestId('board-prompt-new').click();
    await editor.getByTestId('board-prompt-name').fill('  plan A workflow ');
    await editor.getByTestId('board-prompt-body').fill('Another message');
    await editor.getByTestId('board-prompt-save').click();

    await expect(page.getByTestId('toast').filter({ hasText: 'Another prompt already has that name.' })).toBeVisible();
    await expect(editor.getByTestId('board-prompt-name')).toHaveValue('  plan A workflow ');
    await expect(rows).toHaveCount(1);
    expect(await overridesOf()).toEqual(before);
  } finally {
    await browser.close();
  }
});

// Its own page, for the same cooldown: Restore default has its own refusal copy.
test('Restore default refuses while another prompt holds the default name, and keeps the customized built-in', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Delta');

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Prompts', exact: true }).click();
    const library = page.getByTestId('settings-card-boardPrompts');
    const editor = library.getByTestId('board-prompt-editor');
    const builtInRow = library.getByTestId(`board-prompt-row-${BUILT_IN_BOARD_PROMPT_ID}`);

    // Customize the built-in away from its default name, then take that name with a custom prompt.
    await library.getByTestId(`board-prompt-edit-${BUILT_IN_BOARD_PROMPT_ID}`).click();
    await editor.getByTestId('board-prompt-name').fill('Plan the week');
    await editor.getByTestId('board-prompt-save').click();
    await expect(builtInRow).toContainText('Plan the week');
    await library.getByTestId('board-prompt-new').click();
    await editor.getByTestId('board-prompt-name').fill('Plan a workflow');
    await editor.getByTestId('board-prompt-body').fill('Mine now.');
    await editor.getByTestId('board-prompt-save').click();
    await expect(editor).toHaveCount(0);

    await library.getByTestId(`board-prompt-edit-${BUILT_IN_BOARD_PROMPT_ID}`).click();
    await editor.getByTestId('board-prompt-restore').click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Another prompt has the default name. Rename it first.' })).toBeVisible();
    // The editor stays open on the customized built-in, and nothing was restored.
    await expect(editor.getByTestId('board-prompt-name')).toHaveValue('Plan the week');
    await expect(editor.getByTestId('board-prompt-restore')).toBeVisible();
  } finally {
    await browser.close();
  }
});

type ConfigStoreHandle = {
  getState: () => { lastSettingsTab: string | null; setLastSettingsTab: (tabId: string) => void };
  setState: (partial: { lastSettingsTab?: string; setLastSettingsTab?: (tabId: string) => void }) => void;
};

test('Settings keeps the tab the user clicked when a delayed echo of the last tab arrives', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Zeta');
    await page.getByTestId('settings-button').click();
    const promptsCard = page.getByTestId('settings-card-boardPrompts');
    const readLastTab = () => page.evaluate(() => (window as unknown as {
      __zustandStores: { config: ConfigStoreHandle };
    }).__zustandStores.config.getState().lastSettingsTab);
    const setLastTab = (tabId: string) => page.evaluate((target) => {
      (window as unknown as { __zustandStores: { config: ConfigStoreHandle } }).__zustandStores.config.setState({ lastSettingsTab: target });
    }, tabId);
    await expect(page.getByTestId('settings-tab-boardPrompts')).toBeVisible();
    await expect.poll(readLastTab).not.toBeNull();

    // The panel's own write of the shown tab is what echoes the field. Hold it back, so the field
    // lags the tab the click selects, the shape a click that beats the lazy panel's first effect makes.
    await page.evaluate(() => {
      const configStore = (window as unknown as { __zustandStores: { config: ConfigStoreHandle } }).__zustandStores.config;
      (window as unknown as { __originalSetLastSettingsTab: (tabId: string) => void }).__originalSetLastSettingsTab =
        configStore.getState().setLastSettingsTab;
      configStore.setState({ setLastSettingsTab: () => {} });
    });
    const fieldBeforeClick = await readLastTab();
    expect(fieldBeforeClick).not.toBe('boardPrompts');
    await page.getByTestId('settings-tab-boardPrompts').click();
    await expect(promptsCard).toBeVisible();
    expect(await readLastTab()).toBe(fieldBeforeClick);

    // The stale echo arrives: the field held a tab that is no longer on screen, so it is not a request.
    await setLastTab('agent');
    // A refusal cannot be polled for: let two frames render the change it did not make.
    await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
    await expect(promptsCard).toBeVisible();

    // Control: with the field matching the shown tab again, a caller's request is followed.
    await page.evaluate(() => {
      const original = (window as unknown as { __originalSetLastSettingsTab: (tabId: string) => void }).__originalSetLastSettingsTab;
      (window as unknown as { __zustandStores: { config: ConfigStoreHandle } }).__zustandStores.config.setState({ setLastSettingsTab: original });
    });
    await expect.poll(readLastTab).toBe('boardPrompts');
    await setLastTab('agent');
    await expect(promptsCard).toHaveCount(0);
  } finally {
    await browser.close();
  }
});
