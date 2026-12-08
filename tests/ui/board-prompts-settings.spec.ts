import { expect, test } from '@playwright/test';
import { createProject, launchPage } from './helpers';

test('Board Prompts keeps failed drafts and saves to the selected Settings project', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Alpha');
    await createProject(page, 'Prompt Beta');
    const alpha = '/mock/projects/Prompt Alpha';
    const beta = '/mock/projects/Prompt Beta';
    await page.evaluate((projectPath) => window.electronAPI.config.setProjectOverridesByPath(projectPath, {
      git: { prAutoRefresh: false },
    }), alpha);

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Board Prompts', exact: true }).click();
    const library = page.getByTestId('settings-card-boardPrompts');
    const name = library.getByRole('textbox', { name: 'Name', exact: true });
    const body = library.getByRole('textbox', { name: 'Opening message' });
    const save = library.getByRole('button', { name: 'Save', exact: true });
    const project = page.getByTestId('settings-project-switcher');
    const betaMessage = '  Draft opening message\n\nこんにちは 🌻 $item\t';
    const alphaMessage = 'A different opening message\nIn a different board.';

    await expect(project).toHaveValue(beta);
    await library.getByRole('button', { name: 'New prompt' }).click();
    await expect(name).toBeFocused();
    await save.click();
    await expect(library.getByRole('alert')).toContainText('Enter a name');
    await name.fill('Daily workflow');
    await body.fill(betaMessage);
    await library.getByRole('radio', { name: 'Icon and label' }).click();

    await page.evaluate(() => { window.__mockConfigSetPersisted = false; });
    await save.click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Setting not saved' })).toBeVisible();
    await expect(name).toHaveValue('Daily workflow');
    await expect(body).toHaveValue(betaMessage);
    expect((await page.evaluate((projectPath) => window.electronAPI.config.getProjectOverridesByPath(projectPath), beta))?.boardPrompts).toBeUndefined();

    await page.evaluate(() => { window.__mockConfigSetPersisted = true; });
    await save.click();
    await expect(library.getByRole('button', { name: 'Edit Daily workflow' })).toBeEnabled();
    await project.selectOption(alpha);
    await expect(library.getByRole('button', { name: 'Edit Daily workflow' })).toHaveCount(0);
    await library.getByRole('button', { name: 'Duplicate Plan a workflow' }).click();
    await expect(body).toHaveValue(/wait for my approval before saving it/);
    await name.fill('Daily workflow');
    await body.fill(alphaMessage);
    await save.click();

    const [alphaConfig, betaConfig] = await page.evaluate(([alphaPath, betaPath]) => Promise.all([
      window.electronAPI.config.getProjectOverridesByPath(alphaPath),
      window.electronAPI.config.getProjectOverridesByPath(betaPath),
    ]), [alpha, beta]);
    expect(alphaConfig?.git?.prAutoRefresh).toBe(false);
    expect(alphaConfig?.boardPrompts?.custom).toMatchObject([{ name: 'Daily workflow', body: alphaMessage, pin: 'off' }]);
    expect(betaConfig?.boardPrompts?.custom).toMatchObject([{ name: 'Daily workflow', body: betaMessage, pin: 'label' }]);
    expect(alphaConfig?.boardPrompts?.custom?.[0].id).not.toBe(betaConfig?.boardPrompts?.custom?.[0].id);

    await library.getByRole('button', { name: 'Edit Daily workflow' }).click();
    await name.fill('Unfinished draft');
    await project.selectOption(beta);
    await expect(name).toHaveCount(0);
    // A delete asks first: Cancel keeps the prompt, Delete removes it.
    await library.getByRole('button', { name: 'Delete Daily workflow' }).click();
    await page.getByTestId('board-prompt-delete-confirm-cancel').click();
    await expect(library.getByRole('button', { name: 'Edit Daily workflow' })).toBeEnabled();
    expect((await page.evaluate((projectPath) => window.electronAPI.config.getProjectOverridesByPath(projectPath), beta))?.boardPrompts?.custom).toHaveLength(1);
    await library.getByRole('button', { name: 'Delete Daily workflow' }).click();
    await page.getByTestId('board-prompt-delete-confirm-confirm').click();
    await expect(library.getByRole('button', { name: 'Edit Daily workflow' })).toHaveCount(0);
    await project.selectOption(alpha);
    await expect(library.getByRole('button', { name: 'Edit Daily workflow' })).toBeEnabled();
  } finally {
    await browser.close();
  }
});
