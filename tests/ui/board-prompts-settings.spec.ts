/**
 * Settings > Prompts in a browser (#1403). The four starters are listed and tagged Built in, a
 * row opens its editor in place, an edit commits on blur and moves a starter to Team or Personal,
 * a removed starter comes back from Presets, Add prompt and Duplicate make your own, and a remove
 * of your own asks first. Reordering is a pointer drag from the grip, and a write that fails
 * leaves the list and the typed draft as they were.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PROMPT_STARTERS, starterPromptId } from '../../src/shared/board/board-prompts';
import { createProject, launchPage } from './helpers';

const STARTER_IDS = PROMPT_STARTERS.map((starter) => starterPromptId(starter.id));
const REVIEW_BOARD = starterPromptId('review-board');
const RIGHT_SIZE_MODELS = starterPromptId('right-size-models');
const REVIEW_BACKLOG = starterPromptId('review-backlog');

/** Open Settings on the Prompts tab of the project just created and return its card. */
async function openPromptsTab(page: Page): Promise<Locator> {
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Prompts', exact: true }).click();
  const library = page.getByTestId('settings-card-boardPrompts');
  await expect(library).toBeVisible();
  return library;
}

/** The ids of the rows in the list, top to bottom. */
function rowIdsOf(library: Locator): Promise<string[]> {
  return library.locator('[data-testid^="board-prompt-row-"]').evaluateAll(
    (rows) => rows.map((row) => (row.getAttribute('data-testid') ?? '').slice('board-prompt-row-'.length)),
  );
}

function changesOf(page: Page) {
  return page.evaluate(() => window.__mockPromptChanges ?? []);
}

function savedFilesOf(page: Page, projectPath: string) {
  return page.evaluate((target) => window.electronAPI.boardConfig.getPrompts(target), projectPath);
}

test('Prompts lists the starters, and Add prompt, Duplicate and Remove work on your own', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Alpha');
    const library = await openPromptsTab(page);
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    const name = library.getByTestId('board-prompt-name');
    const body = library.getByTestId('board-prompt-body');
    const tagOf = (promptId: string) => library.getByTestId(`board-prompt-tag-${promptId}`);

    await test.step('the four starters are listed, tagged Built in, with no Restore row or empty line', async () => {
      await expect(rows).toHaveCount(4);
      expect(await rowIdsOf(library)).toEqual(STARTER_IDS);
      for (const promptId of STARTER_IDS) await expect(tagOf(promptId)).toHaveAttribute('data-tag', 'built-in');
      await expect(rows.first()).toContainText('Review my board');
      await expect(library.getByText('Plan a workflow')).toHaveCount(0);
      await expect(library.getByTestId('board-prompt-restore')).toHaveCount(0);
    });

    await test.step('Add prompt opens a new editor, saves once it has a name and a message, and Duplicate copies it', async () => {
      await library.getByTestId('board-prompt-new').click();
      await expect(library.getByTestId('board-prompt-editor-new')).toBeVisible();
      await expect(name).toBeFocused();
      await name.fill('Weekly review');
      // The name alone is not a prompt yet: nothing is written until the message is there too.
      await body.fill('Look at the week.');
      await name.click();
      await expect(library.getByTestId('board-prompt-editor-new')).toHaveCount(0);
      const ownRow = rows.filter({ hasText: 'Weekly review' });
      await expect(ownRow).toHaveCount(1);
      const ownId = ((await ownRow.getAttribute('data-testid')) ?? '').slice('board-prompt-row-'.length);
      await expect(tagOf(ownId)).toHaveAttribute('data-tag', 'team');
      const created = (await changesOf(page)).at(-1);
      expect(created?.change).toMatchObject({ kind: 'create', scope: 'team', prompt: { name: 'Weekly review', body: 'Look at the week.' } });

      await library.getByTestId(`board-prompt-duplicate-${ownId}`).click();
      await expect(rows).toHaveCount(6);
      await expect(name).toHaveValue('Weekly review copy');
      await expect(body).toHaveValue('Look at the week.');
      const ids = await rowIdsOf(library);
      const copyId = ids[ids.indexOf(ownId) + 1];
      expect(copyId).toBeTruthy();
      await expect(library.getByTestId(`board-prompt-row-${copyId}`)).toContainText('Weekly review copy');

      // A remove of your own asks first: Cancel keeps it, Remove removes it.
      await library.getByTestId(`board-prompt-delete-${copyId}`).click();
      await page.getByTestId('board-prompt-delete-confirm-cancel').click();
      await expect(library.getByTestId(`board-prompt-row-${copyId}`)).toBeVisible();
      await library.getByTestId(`board-prompt-delete-${copyId}`).click();
      await page.getByTestId('board-prompt-delete-confirm-confirm').click();
      await expect(library.getByTestId(`board-prompt-row-${copyId}`)).toHaveCount(0);
      await library.getByTestId(`board-prompt-delete-${ownId}`).click();
      await page.getByTestId('board-prompt-delete-confirm-confirm').click();
      await expect(rows).toHaveCount(4);
    });
  } finally {
    await browser.close();
  }
});

// Its own page: the first one spends its time budget on the steps above.
test('Prompts edits a starter in place, moves its scope, and restores a removed starter from Presets', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Beta');
    const beta = '/mock/projects/Prompt Beta';
    const library = await openPromptsTab(page);
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    const name = library.getByTestId('board-prompt-name');
    const body = library.getByTestId('board-prompt-body');
    const tagOf = (promptId: string) => library.getByTestId(`board-prompt-tag-${promptId}`);
    await expect(rows).toHaveCount(4);

    await test.step('editing a starter message saves it and the tag becomes Team', async () => {
      await library.getByTestId(`board-prompt-summary-${REVIEW_BOARD}`).click();
      await body.fill('Check the board for stuck cards.');
      await name.click();
      await expect(tagOf(REVIEW_BOARD)).toHaveAttribute('data-tag', 'team');
      const saved = (await changesOf(page)).at(-1);
      expect(saved?.change).toMatchObject({
        kind: 'update',
        prompt: { id: REVIEW_BOARD, body: 'Check the board for stuck cards.' },
      });
      await expect.poll(async () => (await savedFilesOf(page, beta)).team.some(
        (entry) => entry.starter === 'review-board' && entry.message === 'Check the board for stuck cards.',
      )).toBe(true);
    });

    await test.step('the Scope switch moves it to Personal', async () => {
      await library.getByTestId('board-prompt-scope').getByRole('radio', { name: 'Personal' }).click();
      await expect(tagOf(REVIEW_BOARD)).toHaveAttribute('data-tag', 'personal');
      await expect.poll(async () => {
        const files = await savedFilesOf(page, beta);
        return files.local.some((entry) => entry.starter === 'review-board') && !files.team.some((entry) => entry.starter === 'review-board');
      }).toBe(true);
      // The summary closes the editor in place.
      await library.getByTestId(`board-prompt-summary-${REVIEW_BOARD}`).click();
      await expect(body).toHaveCount(0);
    });

    await test.step('removing a starter asks nothing, Presets shows it unchecked, and a pick brings it back', async () => {
      await library.getByTestId(`board-prompt-delete-${RIGHT_SIZE_MODELS}`).click();
      await expect(library.getByTestId(`board-prompt-row-${RIGHT_SIZE_MODELS}`)).toHaveCount(0);
      await expect(page.getByTestId('board-prompt-delete-confirm-confirm')).toHaveCount(0);

      await library.getByTestId('board-prompt-presets').click();
      const menu = page.getByTestId('board-prompt-presets-menu');
      await expect(menu).toBeVisible();
      await expect(menu.getByTestId('board-prompt-preset-right-size-models')).toHaveAttribute('data-listed', 'false');
      await expect(menu.getByTestId('board-prompt-preset-review-backlog')).toHaveAttribute('data-listed', 'true');

      // A listed starter is already on the list: picking it does nothing and leaves the menu open.
      const writesBefore = (await changesOf(page)).length;
      // force: a listed starter is aria-disabled, which Playwright's actionability would wait on forever.
      await menu.getByTestId('board-prompt-preset-review-backlog').click({ force: true });
      await expect(menu).toBeVisible();
      expect((await changesOf(page)).length).toBe(writesBefore);

      await menu.getByTestId('board-prompt-preset-right-size-models').click();
      await expect(menu).toHaveCount(0);
      await expect(library.getByTestId(`board-prompt-row-${RIGHT_SIZE_MODELS}`)).toBeVisible();
      await expect(tagOf(RIGHT_SIZE_MODELS)).toHaveAttribute('data-tag', 'built-in');
      expect((await changesOf(page)).at(-1)?.change).toMatchObject({ kind: 'add-starter', starterId: 'right-size-models' });
    });
  } finally {
    await browser.close();
  }
});

// Its own page: both writes fail, and each failure toasts.
test('Prompts reorder from the grip, and a write that fails returns the list to its saved order', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Epsilon');
    const library = await openPromptsTab(page);
    expect(await rowIdsOf(library)).toEqual(STARTER_IDS);

    // A pointer drag, not the keyboard: dnd-kit's arrow move lifts the row here but a Playwright
    // Space drop never reorders it (board-keyboard-drag-intent.spec.ts makes the same call).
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

    await moveUp(REVIEW_BACKLOG, RIGHT_SIZE_MODELS);
    const reordered = [STARTER_IDS[0], REVIEW_BACKLOG, RIGHT_SIZE_MODELS, STARTER_IDS[3]];
    await expect.poll(() => rowIdsOf(library)).toEqual(reordered);
    await expect.poll(async () => (await changesOf(page)).at(-1)?.change).toMatchObject({ kind: 'reorder', ids: reordered });

    // A write that fails leaves the saved order, and the list goes back to it.
    await page.evaluate(() => { window.__mockPromptChangeRejects = 'The board file is not writable.'; });
    await moveUp(RIGHT_SIZE_MODELS, REVIEW_BACKLOG);
    await expect(page.getByTestId('toast').filter({ hasText: 'Setting not saved' })).toBeVisible();
    await expect.poll(() => rowIdsOf(library)).toEqual(reordered);
  } finally {
    await browser.close();
  }
});

// Its own page: a second failed write would be a second toast beside the one above.
test('Prompts keeps a typed draft when its write fails, and saves it once the write works', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Gamma');
    const library = await openPromptsTab(page);
    const body = library.getByTestId('board-prompt-body');
    const name = library.getByTestId('board-prompt-name');

    await library.getByTestId(`board-prompt-summary-${REVIEW_BOARD}`).click();
    await page.evaluate(() => { window.__mockPromptChangeRejects = 'The board file is not writable.'; });
    await body.fill('A draft the file refused.');
    await name.click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Setting not saved' })).toBeVisible();
    await expect(body).toHaveValue('A draft the file refused.');
    await expect(library.getByTestId(`board-prompt-tag-${REVIEW_BOARD}`)).toHaveAttribute('data-tag', 'built-in');

    await page.evaluate(() => { window.__mockPromptChangeRejects = undefined; });
    await body.focus();
    await name.click();
    await expect(library.getByTestId(`board-prompt-tag-${REVIEW_BOARD}`)).toHaveAttribute('data-tag', 'team');
    await expect(body).toHaveValue('A draft the file refused.');
  } finally {
    await browser.close();
  }
});

type PromptGateWindow = Window & {
  __promptReads?: string[];
  __holdPromptReads?: boolean;
  __releasePromptReads?: () => void;
};

type LooseBoardConfig = { getPrompts: (projectPath: string) => Promise<unknown> };

/**
 * Wrap getPrompts so each call is logged on `__promptReads`, and, while `hold` is true, answers
 * only once `__releasePromptReads` runs. The answer is read first, so a held read still reports
 * what was saved when it was asked for.
 */
async function watchPromptReads(page: Page, hold: boolean): Promise<void> {
  await page.evaluate((holdReads) => {
    const gateWindow = window as unknown as PromptGateWindow;
    const boardConfig = window.electronAPI.boardConfig as unknown as LooseBoardConfig;
    const original = boardConfig.getPrompts.bind(boardConfig);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    gateWindow.__promptReads = [];
    gateWindow.__holdPromptReads = holdReads;
    gateWindow.__releasePromptReads = () => { gateWindow.__holdPromptReads = false; release(); };
    boardConfig.getPrompts = async (projectPath: string) => {
      gateWindow.__promptReads?.push(projectPath);
      const result = await original(projectPath);
      if (gateWindow.__holdPromptReads) await gate;
      return result;
    };
  }, hold);
}

function releasePromptReads(page: Page): Promise<void> {
  return page.evaluate(() => { (window as unknown as PromptGateWindow).__releasePromptReads?.(); });
}

function promptReadsOf(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as PromptGateWindow).__promptReads ?? []);
}

// Its own page: the list's re-read is held, which no other case wants.
test('Prompts shows a dragged order at once and keeps it until the list reads the write back', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Theta');
    const library = await openPromptsTab(page);
    expect(await rowIdsOf(library)).toEqual(STARTER_IDS);
    await watchPromptReads(page, true);

    const grip = await library.getByTestId(`board-prompt-grip-${REVIEW_BACKLOG}`).boundingBox();
    const above = await library.getByTestId(`board-prompt-row-${RIGHT_SIZE_MODELS}`).boundingBox();
    if (!grip || !above) throw new Error('A prompt row is not laid out');
    const startX = grip.x + grip.width / 2;
    const startY = grip.y + grip.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 12, { steps: 4 });
    await page.mouse.move(startX, above.y + above.height / 2 - 4, { steps: 10 });
    await page.mouse.up();

    const reordered = [STARTER_IDS[0], REVIEW_BACKLOG, RIGHT_SIZE_MODELS, STARTER_IDS[3]];
    await expect.poll(() => rowIdsOf(library)).toEqual(reordered);
    // The write has been applied and announced, and the list's re-read is still held: the new
    // order must not fall back to the old one while the read is out.
    await expect.poll(async () => (await changesOf(page)).at(-1)?.change).toMatchObject({ kind: 'reorder', ids: reordered });
    await expect.poll(async () => (await promptReadsOf(page)).length).toBeGreaterThan(0);
    expect(await rowIdsOf(library)).toEqual(reordered);

    await releasePromptReads(page);
    await expect.poll(() => rowIdsOf(library)).toEqual(reordered);
  } finally {
    await browser.close();
  }
});

// Its own page: the list's re-read is held between the create and the edit that follows it.
test('Prompts creates a new prompt once when it is saved twice before the list reloads', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Iota');
    const iota = '/mock/projects/Prompt Iota';
    const library = await openPromptsTab(page);
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    const name = library.getByTestId('board-prompt-name');
    const body = library.getByTestId('board-prompt-body');
    await expect(rows).toHaveCount(4);
    await watchPromptReads(page, true);

    await library.getByTestId('board-prompt-new').click();
    await name.fill('Double check');
    await body.fill('First message.');
    await name.click();
    await expect.poll(async () => (await changesOf(page)).map((entry) => entry.change.kind)).toEqual(['create']);

    // The list has not read the create back, so the editor is still the new prompt's.
    await body.fill('Second message.');
    await name.click();
    await expect.poll(async () => (await changesOf(page)).at(-1)?.change).toMatchObject({
      kind: 'update',
      prompt: { name: 'Double check', body: 'Second message.' },
    });
    // The first save created it, and nothing after it created it again.
    expect((await changesOf(page)).filter((entry) => entry.change.kind === 'create')).toHaveLength(1);

    await releasePromptReads(page);
    await expect(rows.filter({ hasText: 'Double check' })).toHaveCount(1);
    await expect(rows).toHaveCount(5);
    const files = await savedFilesOf(page, iota);
    const saved = files.team.filter((entry) => entry.name === 'Double check');
    expect(saved).toHaveLength(1);
    expect(saved[0].message).toBe('Second message.');
  } finally {
    await browser.close();
  }
});

// Its own page: it counts the reads a push causes.
test('Prompts ignores a change pushed for another project and follows one for its own', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Kappa');
    const kappa = '/mock/projects/Prompt Kappa';
    const library = await openPromptsTab(page);
    const rows = library.locator('[data-testid^="board-prompt-row-"]');
    await expect(rows).toHaveCount(4);
    await watchPromptReads(page, false);

    const createFor = (projectPath: string, promptId: string, promptName: string) => page.evaluate(async (target) => {
      await window.electronAPI.boardConfig.applyPromptChange(target.projectPath, {
        kind: 'create',
        prompt: { id: target.promptId, name: target.promptName, body: 'A message.', icon: 'feather' },
        scope: 'team',
      });
    }, { projectPath, promptId, promptName });

    // The mock tells its listeners before the call returns, and a read starts inside the
    // listener, so every read the push causes is logged by the time this resolves.
    await createFor('/mock/projects/Another Project', 'other-project-prompt', 'Elsewhere');
    expect(await promptReadsOf(page)).toEqual([]);
    await expect(rows).toHaveCount(4);
    await expect(library.getByText('Elsewhere')).toHaveCount(0);

    // Control: the same push for the open project reads again and lists the prompt.
    await createFor(kappa, 'own-project-prompt', 'Right here');
    await expect(library.getByText('Right here')).toBeVisible();
    expect((await promptReadsOf(page)).every((projectPath) => projectPath === kappa)).toBe(true);
    expect((await promptReadsOf(page)).length).toBeGreaterThan(0);
  } finally {
    await browser.close();
  }
});

test('Prompts rows open from the keyboard: Tab reaches the name, Enter opens the editor', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, 'Prompt Lambda');
    const library = await openPromptsTab(page);
    const nameButton = library.getByTestId(`board-prompt-name-${REVIEW_BOARD}`);
    await expect(nameButton).toHaveAttribute('aria-expanded', 'false');

    await library.getByTestId(`board-prompt-grip-${REVIEW_BOARD}`).focus();
    await page.keyboard.press('Tab');
    await expect(nameButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(nameButton).toHaveAttribute('aria-expanded', 'true');
    await expect(library.getByTestId('board-prompt-body')).toBeVisible();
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
