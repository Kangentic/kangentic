/**
 * Settings > Shortcuts, rebuilt on the saved-list rows Prompts uses (#1403).
 *
 * What a user loses if this goes: a Duplicate that lands the copy at the end of the list instead
 * of under its source, a Scope switch that writes the shortcut to the wrong board file (Personal
 * must leave kangentic.json for kangentic.local.json), and an Enter in the one-line Command field
 * that writes a newline into a shell command.
 *
 * The mock's boardConfig shortcuts store nothing, so this spec swaps in a small store with main's
 * read order (team, then personal) and main's id assignment on write. The tab reads
 * `window.electronAPI` at call time, so a method replaced after load is what the next call sees.
 */
import { test, expect, type Page } from '@playwright/test';
import { launchPage, createProject, settleFrames } from './helpers';

interface StoredShortcut {
  id?: string;
  label: string;
  icon?: string;
  command: string;
}

interface ShortcutFiles {
  team: StoredShortcut[];
  local: StoredShortcut[];
}

type ShortcutWindow = Window & {
  __shortcutFiles: ShortcutFiles;
  __zustandStores: { board: { getState: () => { loadShortcuts: () => Promise<void> } } };
};

async function seedShortcuts(page: Page, files: ShortcutFiles): Promise<void> {
  await page.evaluate(async (seed) => {
    const shortcutWindow = window as unknown as ShortcutWindow;
    shortcutWindow.__shortcutFiles = seed;
    let nextId = 1;
    const boardConfig = window.electronAPI.boardConfig as unknown as {
      getShortcuts: () => Promise<Array<StoredShortcut & { source: 'team' | 'local' }>>;
      setShortcuts: (actions: StoredShortcut[], target: 'team' | 'local') => Promise<void>;
    };
    boardConfig.getShortcuts = async () => [
      ...shortcutWindow.__shortcutFiles.team.map((shortcut) => ({ ...shortcut, source: 'team' as const })),
      ...shortcutWindow.__shortcutFiles.local.map((shortcut) => ({ ...shortcut, source: 'local' as const })),
    ];
    boardConfig.setShortcuts = async (actions, target) => {
      // As main does: every saved shortcut gets an id.
      shortcutWindow.__shortcutFiles[target] = actions.map((action) => ({ ...action, id: action.id ?? `written-${nextId++}` }));
    };
    await shortcutWindow.__zustandStores.board.getState().loadShortcuts();
  }, files);
}

function readFiles(page: Page): Promise<ShortcutFiles> {
  return page.evaluate(() => (window as unknown as ShortcutWindow).__shortcutFiles);
}

async function openShortcutsTab(page: Page): Promise<void> {
  await page.locator('[data-testid="settings-button"]').click();
  await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });
  await page.getByRole('button', { name: 'Shortcuts', exact: true }).click();
}

const labelsOf = (shortcuts: StoredShortcut[]): string[] => shortcuts.map((shortcut) => shortcut.label);

test('Duplicate puts the copy under its source, Scope moves a shortcut between the board files, and Command stays one line', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts ${Date.now()}`);
    await seedShortcuts(page, {
      team: [
        { id: 'editor', label: 'Open editor', icon: 'code', command: 'code .' },
        { id: 'terminal', label: 'Open terminal', icon: 'terminal', command: 'wt' },
      ],
      local: [],
    });
    await openShortcutsTab(page);
    await expect(page.getByTestId('shortcut-row-editor')).toBeVisible();

    await test.step('Duplicate saves the copy right after its source, in the same file', async () => {
      await page.getByTestId('shortcut-duplicate-editor').click();
      await expect.poll(async () => labelsOf((await readFiles(page)).team))
        .toEqual(['Open editor', 'Open editor copy', 'Open terminal']);
      const copy = (await readFiles(page)).team[1];
      expect(copy.command).toBe('code .');
      expect(copy.id).not.toBe('editor');
    });

    await test.step('Personal moves a team shortcut into the personal file', async () => {
      await page.getByTestId('shortcut-summary-terminal').click();
      await page.getByTestId('shortcut-scope').getByText('Personal', { exact: true }).click();
      await expect.poll(async () => {
        const files = await readFiles(page);
        return { team: labelsOf(files.team), local: labelsOf(files.local) };
      }).toEqual({ team: ['Open editor', 'Open editor copy'], local: ['Open terminal'] });
      await expect(page.getByTestId('shortcut-tag-terminal')).toHaveAttribute('data-tag', 'personal');
    });

    await test.step('Enter in the Command field saves it without a new line', async () => {
      await page.getByTestId('shortcut-summary-editor').click();
      const command = page.getByTestId('shortcut-command');
      await command.click();
      await command.press('End');
      await command.pressSequentially(' --wait');
      await command.press('Enter');
      await expect.poll(async () => (await readFiles(page)).team.find((shortcut) => shortcut.id === 'editor')?.command)
        .toBe('code . --wait');
      await expect(command).not.toBeFocused();
    });
  } finally {
    await browser.close();
  }
});

type ShortcutGateWindow = Window & {
  __shortcutReadsLanded?: number;
  __releaseShortcutReads?: () => void;
};

/**
 * Hold every shortcut list read until `__releaseShortcutReads` runs. The tab reloads its list
 * after each save, so a held read keeps that reload from landing while a spec acts. Call it
 * after `seedShortcuts`, which installs the reader this wraps.
 */
async function holdShortcutReads(page: Page): Promise<void> {
  await page.evaluate(() => {
    const gateWindow = window as unknown as ShortcutGateWindow;
    const boardConfig = window.electronAPI.boardConfig as unknown as { getShortcuts: () => Promise<unknown> };
    const original = boardConfig.getShortcuts;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    gateWindow.__shortcutReadsLanded = 0;
    gateWindow.__releaseShortcutReads = release;
    boardConfig.getShortcuts = async () => {
      const result = await original();
      await gate;
      gateWindow.__shortcutReadsLanded = (gateWindow.__shortcutReadsLanded ?? 0) + 1;
      return result;
    };
  });
}

test('Typing in Command right after Label saves keeps every character once the reload lands', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts keep ${Date.now()}`);
    await seedShortcuts(page, { team: [{ id: 'alpha', label: 'Alpha', command: 'echo' }], local: [] });
    await openShortcutsTab(page);
    await page.getByTestId('shortcut-summary-alpha').click();
    const label = page.getByTestId('shortcut-label');
    const command = page.getByTestId('shortcut-command');
    await expect(label).toBeVisible();
    await holdShortcutReads(page);

    await label.fill('Alpha two');
    // The click moves focus off Label, which saves it; the reload that follows is held.
    await command.click();
    await command.press('End');
    await command.pressSequentially(' one two');
    await expect.poll(async () => (await readFiles(page)).team[0]?.label).toBe('Alpha two');

    await page.evaluate(() => (window as unknown as ShortcutGateWindow).__releaseShortcutReads?.());
    await expect.poll(() => page.evaluate(() => (window as unknown as ShortcutGateWindow).__shortcutReadsLanded ?? 0)).toBeGreaterThan(0);
    await settleFrames(page);

    await command.pressSequentially(' three');
    await command.press('Enter');
    await expect.poll(async () => (await readFiles(page)).team[0]?.command).toBe('echo one two three');
    expect((await readFiles(page)).team[0]?.label).toBe('Alpha two');
  } finally {
    await browser.close();
  }
});

test('A shortcut added and removed before the list reloads leaves the Team file empty', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts empty ${Date.now()}`);
    await seedShortcuts(page, { team: [], local: [] });
    await openShortcutsTab(page);
    await holdShortcutReads(page);

    await page.getByTestId('add-shortcut').click();
    await expect.poll(async () => labelsOf((await readFiles(page)).team)).toEqual(['New Action']);
    // The reload is still held, so the row has no id yet and sits under its position.
    await page.getByTestId('shortcut-delete-__new_0').click();
    await expect.poll(async () => labelsOf((await readFiles(page)).team)).toEqual([]);

    await page.evaluate(() => (window as unknown as ShortcutGateWindow).__releaseShortcutReads?.());
    await expect(page.getByTestId('shortcut-row-__new_0')).toHaveCount(0);
    expect((await readFiles(page)).team).toEqual([]);
  } finally {
    await browser.close();
  }
});

// Not pinned here: the unmount flush (type in an open row, close Settings without a blur).
// With the flush disabled this still saved under both Escape and the settings shortcut, because
// Chromium blurs a focused field it removes and the field's onBlur commits, so a UI test cannot
// fail for the flush's reason. It is a review-only guard.
