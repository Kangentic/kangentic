/**
 * Import Tasks' saved sources and their Label, in the browser: a saved row's
 * menu (Edit source, Remove) that neither opens the source nor closes the
 * popover, the Label a link's form fills in until it is typed in, the Script
 * source's required Name and blank Label, and the Import dialog's rows for a
 * Script source. Driven against the headless mock
 * (`__mockImportSourcesPreset`, `__mockImportReconcile`).
 */
import { test, expect, type Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

test.describe.configure({ mode: 'parallel' });

interface ImportMockWindow {
  __mockImportSourcesPreset?: unknown;
  __mockImportSourcesAddCalls?: unknown[];
  __mockImportSourcesUpdateCalls?: unknown[];
  __mockImportSourcesRemoved?: string[];
  __mockImportReconcile?: unknown;
  __lastImportExecuteInput?: { sourceId?: string; source: string };
}

const GITHUB_SOURCE = {
  id: 'github-src',
  source: 'github_issues',
  label: 'example-org/example-repo',
  repository: 'example-org/example-repo',
  url: 'https://github.com/example-org/example-repo',
  createdAt: new Date().toISOString(),
};

const SCRIPT_SOURCE = {
  id: 'script-src',
  source: 'script',
  label: 'OpenSpec changes',
  repository: 'node scripts/list-changes.js',
  url: 'node scripts/list-changes.js',
  createdAt: new Date().toISOString(),
  taskLabel: 'openspec',
};

async function readMock<Key extends keyof ImportMockWindow>(page: Page, key: Key): Promise<ImportMockWindow[Key]> {
  return page.evaluate((name) => (window as unknown as ImportMockWindow)[name], key);
}

async function openPopover(page: Page): Promise<void> {
  await page.locator('[data-testid="view-toggle-backlog"]').click();
  await page.locator('[data-testid="import-sources-btn"]').first().click();
  await expect(page.locator('[data-testid="import-popover"]')).toBeVisible();
}

test.describe('A saved source row', () => {
  test('its menu edits the Label and removes the source, and never opens it or closes the popover', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-source-menu');
    await page.evaluate((source) => {
      (window as unknown as ImportMockWindow).__mockImportSourcesPreset = [source];
    }, GITHUB_SOURCE);
    await openPopover(page);

    const menuButton = page.locator('[data-testid="import-source-menu-btn-github-src"]');
    const menu = page.locator('[data-testid="import-source-menu"]');

    await test.step('the menu is always on the row, and Escape closes only the menu', async () => {
      await expect(menuButton).toBeVisible();
      await menuButton.click();
      await expect(menu).toBeVisible();
      // Reconnect is offered only by a provider that declares it (GitLab), never on a GitHub row.
      await expect(menu.locator('button')).toHaveText(['Edit source', 'Remove']);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(page.locator('[data-testid="import-popover"]')).toBeVisible();
      await expect(page.locator('[data-testid="import-dialog"]')).toHaveCount(0);
    });

    await test.step('Edit source shows the link read-only and saves the Label', async () => {
      await menuButton.click();
      await page.locator('[data-testid="edit-source-github-src"]').click();
      await expect(page.locator('[data-testid="import-popover"]')).toBeVisible();
      await expect(page.locator('[data-testid="import-dialog"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="import-source-url-readonly"]')).toHaveText(GITHUB_SOURCE.url);
      await expect(page.locator('[data-testid="import-source-url-input"]')).toHaveCount(0);
      const labelInput = page.locator('[data-testid="import-source-label-input"]');
      await expect(labelInput).toHaveValue('');
      await labelInput.fill('web');
      await page.locator('[data-testid="import-source-save-btn"]').click();

      await expect(page.locator('[data-testid="import-source-github-src"]')).toBeVisible();
      expect(await readMock(page, '__mockImportSourcesUpdateCalls')).toEqual([{ id: 'github-src', taskLabel: 'web' }]);
    });

    await test.step('Edit source opens with the saved Label, and Back saves nothing', async () => {
      await menuButton.click();
      await page.locator('[data-testid="edit-source-github-src"]').click();
      await expect(page.locator('[data-testid="import-source-label-input"]')).toHaveValue('web');
      await page.locator('[data-testid="import-submenu-back-btn"]').click();
      await expect(page.locator('[data-testid="import-source-github-src"]')).toBeVisible();
      expect(await readMock(page, '__mockImportSourcesUpdateCalls')).toHaveLength(1);
    });

    await test.step('Remove removes the row and leaves the popover open', async () => {
      await menuButton.click();
      await page.locator('[data-testid="remove-source-github-src"]').click();
      await expect(page.locator('[data-testid="import-source-github-src"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="import-popover"]')).toBeVisible();
      await expect(page.locator('[data-testid="import-dialog"]')).toHaveCount(0);
      expect(await readMock(page, '__mockImportSourcesRemoved')).toEqual(['github-src']);
    });

    await browser.close();
  });
});

test.describe('A link source form', () => {
  test('fills the Label from the link until it is typed in, and a cleared Label is not sent', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-link-label');
    await openPopover(page);
    await page.locator('[data-testid="add-import-source-btn"]').click();
    await page.locator('[data-testid="import-provider-github"]').click();
    await page.locator('[data-testid="import-source-type-github_issues"]').click();

    const urlInput = page.locator('[data-testid="import-source-url-input"]');
    const labelInput = page.locator('[data-testid="import-source-label-input"]');
    // The old hint line is the field's tip now.
    await expect(page.locator('[data-testid="import-source-field-info"]')).toHaveAccessibleDescription('Paste the full URL to your GitHub repository');

    await urlInput.fill('https://github.com/acme/web.git');
    await expect(labelInput).toHaveValue('web');

    await labelInput.fill('frontend');
    await urlInput.fill('https://github.com/acme/api');
    await expect(labelInput).toHaveValue('frontend');

    await labelInput.fill('');
    await page.locator('[data-testid="import-source-connect-btn"]').click();
    await expect(page.locator('[data-testid="import-dialog"]')).toBeVisible();
    expect(await readMock(page, '__mockImportSourcesAddCalls')).toEqual([{ source: 'github_issues', url: 'https://github.com/acme/api' }]);

    await browser.close();
  });

  test('Escape steps back from the form to the source types', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-link-escape');
    await openPopover(page);
    await page.locator('[data-testid="add-import-source-btn"]').click();
    await page.locator('[data-testid="import-provider-github"]').click();
    await page.locator('[data-testid="import-source-type-github_issues"]').click();
    await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="import-source-type-github_issues"]')).toBeVisible();
    await expect(page.locator('[data-testid="import-popover"]')).toBeVisible();

    await browser.close();
  });
});

test.describe('The Script source', () => {
  test('asks for a Name first, starts its Label blank, and saves the command with both', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-script');
    await openPopover(page);
    await page.locator('[data-testid="add-import-source-btn"]').click();
    await page.locator('[data-testid="import-provider-script"]').click();

    const nameInput = page.locator('[data-testid="import-source-name-input"]');
    const scriptInput = page.locator('[data-testid="import-source-url-input"]');
    const labelInput = page.locator('[data-testid="import-source-label-input"]');
    const connect = page.locator('[data-testid="import-source-connect-btn"]');

    await test.step('the Name is the first field, and focused', async () => {
      await expect(nameInput).toBeFocused();
      const nameTop = (await nameInput.boundingBox())?.y ?? 0;
      const scriptTop = (await scriptInput.boundingBox())?.y ?? 0;
      expect(nameTop).toBeLessThan(scriptTop);
      await expect(scriptInput).toHaveJSProperty('tagName', 'TEXTAREA');
    });

    // Red trigger: fill the Label from the command, as a link's form does.
    await test.step('the Label stays blank while the command is typed', async () => {
      await scriptInput.fill('node scripts/list-changes.js');
      await expect(labelInput).toHaveValue('');
    });

    await test.step('Connect waits for a Name', async () => {
      await expect(connect).toBeDisabled();
      await nameInput.fill('   ');
      await expect(connect).toBeDisabled();
      await nameInput.fill('OpenSpec changes');
      await expect(connect).toBeEnabled();
    });

    await test.step('Connect saves the command, its Name and its Label', async () => {
      await labelInput.fill('openspec');
      await connect.click();
      await expect(page.locator('[data-testid="import-dialog"]')).toBeVisible();
      expect(await readMock(page, '__mockImportSourcesAddCalls')).toEqual([
        { source: 'script', url: 'node scripts/list-changes.js', taskLabel: 'openspec', name: 'OpenSpec changes' },
      ]);
    });

    await browser.close();
  });

  test('Edit source renames it and keeps the command read-only', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-script-edit');
    await page.evaluate((source) => {
      (window as unknown as ImportMockWindow).__mockImportSourcesPreset = [source];
    }, SCRIPT_SOURCE);
    await openPopover(page);

    await page.locator('[data-testid="import-source-menu-btn-script-src"]').click();
    await page.locator('[data-testid="edit-source-script-src"]').click();
    await expect(page.locator('[data-testid="import-source-url-readonly"]')).toHaveText(SCRIPT_SOURCE.url);
    const nameInput = page.locator('[data-testid="import-source-name-input"]');
    await expect(nameInput).toHaveValue('OpenSpec changes');
    await nameInput.fill('Changes');
    await page.locator('[data-testid="import-source-save-btn"]').click();

    await expect(page.locator('[data-testid="import-source-script-src"]')).toContainText('Changes');
    expect(await readMock(page, '__mockImportSourcesUpdateCalls')).toEqual([{ id: 'script-src', taskLabel: 'openspec', name: 'Changes' }]);

    await browser.close();
  });

  test('its Import dialog has no Open/Closed toggle, shows the item\'s own labels, and no date it was not given', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-script-dialog');
    await page.evaluate((sources) => {
      const mock = window as unknown as ImportMockWindow;
      mock.__mockImportSourcesPreset = sources;
      mock.__mockImportReconcile = [{
        externalId: 'add-login',
        externalSource: 'script',
        externalUrl: '',
        title: 'Add login',
        displayId: 'add-login',
        body: 'Why: nobody can sign in.',
        labels: ['ui'],
        assignee: null,
        state: '',
        stateCategory: 'open',
        createdAt: '',
        updatedAt: new Date('2025-01-01').toISOString(),
        alreadyImported: false,
        attachmentCount: 0,
      }];
    }, [SCRIPT_SOURCE, GITHUB_SOURCE]);
    await openPopover(page);

    await test.step('a GitHub source has the toggle', async () => {
      await page.locator('[data-testid="import-source-github-src"]').click();
      const dialog = page.locator('[data-testid="import-dialog"]');
      await expect(dialog.getByRole('button', { name: 'Closed', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    });

    await test.step('the Script source does not, and its row carries its labels and no date', async () => {
      await page.locator('[data-testid="import-sources-btn"]').first().click();
      await page.locator('[data-testid="import-source-script-src"]').click();
      const dialog = page.locator('[data-testid="import-dialog"]');
      const row = page.locator('[data-testid="import-issue-add-login"]');
      await expect(row).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Closed', exact: true })).toHaveCount(0);
      await expect(row).toContainText('openspec');
      await expect(row).toContainText('ui');
      await expect(row).not.toContainText('ago');
    });

    await test.step('the import names the saved source, whose Label main adds', async () => {
      await page.locator('[data-testid="import-issue-add-login"]').click();
      await page.locator('[data-testid="import-execute-btn"]').click();
      await expect.poll(() => readMock(page, '__lastImportExecuteInput')).toMatchObject({
        source: 'script',
        sourceId: 'script-src',
        taskLabel: 'openspec',
      });
    });

    await browser.close();
  });

  test('Edit source refuses a cleared Name and sends nothing', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-script-clear-name');
    await page.evaluate((source) => {
      (window as unknown as ImportMockWindow).__mockImportSourcesPreset = [source];
    }, SCRIPT_SOURCE);
    await openPopover(page);

    await page.locator('[data-testid="import-source-menu-btn-script-src"]').click();
    await page.locator('[data-testid="edit-source-script-src"]').click();
    const nameInput = page.getByRole('textbox', { name: 'Name' });
    await expect(nameInput).toHaveValue('OpenSpec changes');
    await nameInput.fill('');
    const save = page.locator('[data-testid="import-source-save-btn"]');
    // Save is disabled with no Name, and Enter in the field is refused the same way.
    await expect(save).toBeDisabled();
    await nameInput.press('Enter');
    await expect(nameInput).toBeVisible();
    // A whitespace-only Name is no Name either.
    await nameInput.fill('   ');
    await expect(save).toBeDisabled();
    await nameInput.press('Enter');
    await expect(nameInput).toBeVisible();

    // A real Name goes through, and exactly one update arrived: the refused attempts
    // above sent none (a negative cannot be polled, so the single call is the proof).
    await nameInput.fill('Changes');
    await expect(save).toBeEnabled();
    await save.click();
    await expect.poll(() => readMock(page, '__mockImportSourcesUpdateCalls'))
      .toEqual([{ id: 'script-src', taskLabel: 'openspec', name: 'Changes' }]);

    await browser.close();
  });

  test('its Import dialog lists dated items newest first, then the undated one', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-script-sort');
    const makeItem = (externalId: string, createdAt: string) => ({
      externalId,
      externalSource: 'script',
      externalUrl: '',
      title: `Item ${externalId}`,
      displayId: externalId,
      body: '',
      labels: [],
      assignee: null,
      state: '',
      stateCategory: 'open',
      createdAt,
      updatedAt: createdAt,
      alreadyImported: false,
      attachmentCount: 0,
    });
    // Source order is undated, oldest, newest: the sort has to reorder all three.
    await page.evaluate(({ source, items }) => {
      const mock = window as unknown as ImportMockWindow;
      mock.__mockImportSourcesPreset = [source];
      mock.__mockImportReconcile = items;
    }, {
      source: SCRIPT_SOURCE,
      items: [
        makeItem('undated', ''),
        makeItem('older', '2025-01-01T00:00:00.000Z'),
        makeItem('newer', '2025-06-01T00:00:00.000Z'),
      ],
    });
    await openPopover(page);
    await page.locator('[data-testid="import-source-script-src"]').click();

    const rows = page.locator('[data-testid^="import-issue-"]');
    await expect(rows).toHaveCount(3);
    await expect.poll(() => rows.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-testid'))))
      .toEqual(['import-issue-newer', 'import-issue-older', 'import-issue-undated']);

    await browser.close();
  });

  test('Add Source no longer offers a Repository folder', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-no-repo-folder');
    await openPopover(page);
    await page.locator('[data-testid="add-import-source-btn"]').click();
    await expect(page.locator('[data-testid="import-provider-script"]')).toBeVisible();
    await expect(page.locator('[data-testid="import-provider-repo-folder"]')).toHaveCount(0);
    await browser.close();
  });
});
