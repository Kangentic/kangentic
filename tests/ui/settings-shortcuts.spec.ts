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
  /** A hand-written entry may leave it out. */
  command?: string;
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
    await page.getByTestId('shortcut-label').fill('Open editor');
    await page.getByTestId('shortcut-command').fill('code .');
    await page.getByTestId('shortcut-command').press('Enter');
    await expect.poll(async () => labelsOf((await readFiles(page)).team)).toEqual(['Open editor']);
    // The reload is still held, so the store does not know the Team file holds a shortcut.
    await page.getByTestId(/^shortcut-delete-/).click();
    await expect.poll(async () => labelsOf((await readFiles(page)).team)).toEqual([]);

    await page.evaluate(() => (window as unknown as ShortcutGateWindow).__releaseShortcutReads?.());
    await expect.poll(() => page.evaluate(() => (window as unknown as ShortcutGateWindow).__shortcutReadsLanded ?? 0)).toBeGreaterThan(1);
    await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(0);
    expect((await readFiles(page)).team).toEqual([]);
  } finally {
    await browser.close();
  }
});

type ShortcutWriteWindow = Window & { __shortcutWrites?: number };

/**
 * Count the calls that reach `setShortcuts`. The store above keeps `[]` for both an emptied list
 * and an untouched file, so "nothing was written" is only visible as a count. Call it after
 * `seedShortcuts`, which installs the writer this wraps.
 */
async function countShortcutWrites(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const writeWindow = window as unknown as ShortcutWriteWindow;
    const boardConfig = window.electronAPI.boardConfig as unknown as { setShortcuts: (...args: unknown[]) => Promise<void> };
    const original = boardConfig.setShortcuts;
    writeWindow.__shortcutWrites = 0;
    boardConfig.setShortcuts = (...args) => {
      writeWindow.__shortcutWrites = (writeWindow.__shortcutWrites ?? 0) + 1;
      return original(...args);
    };
  });
  return () => page.evaluate(() => (window as unknown as ShortcutWriteWindow).__shortcutWrites ?? 0);
}

test('A new shortcut writes nothing until it has a label and a command', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts new ${Date.now()}`);
    await seedShortcuts(page, { team: [], local: [] });
    const writes = await countShortcutWrites(page);
    const settings = page.locator('h2:has-text("Settings")');
    const label = page.getByTestId('shortcut-label');
    const command = page.getByTestId('shortcut-command');

    await test.step('Add opens an empty editor at its label', async () => {
      await openShortcutsTab(page);
      await page.getByTestId('add-shortcut').click();
      await expect(label).toBeVisible();
      await settleFrames(page);
      expect(await writes()).toBe(0);
      await expect(label).toHaveValue('');
      await expect(command).toHaveValue('');
      await expect(label).toBeFocused();
    });

    await test.step('Escape with only a label typed writes neither file', async () => {
      await label.fill('Half done');
      await page.keyboard.press('Escape');
      await expect(settings).toBeHidden();
      await settleFrames(page);
      expect(await writes()).toBe(0);
    });

    await test.step('Leaving the tab writes neither file, for a Personal shortcut too', async () => {
      await openShortcutsTab(page);
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(0);
      await page.getByTestId('add-shortcut').click();
      await page.getByTestId('shortcut-scope').getByText('Personal', { exact: true }).click();
      await label.fill('Half done');
      await page.getByTestId('settings-tab-boardPrompts').click();
      await expect(label).toHaveCount(0);
      await settleFrames(page);
      expect(await writes()).toBe(0);
    });

    await test.step('Add again keeps the typed label, Remove discards the row, and an unsaved row cannot be duplicated', async () => {
      await page.getByTestId('settings-tab-shortcuts').click();
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(0);
      await page.getByTestId('add-shortcut').click();
      await expect(page.getByTestId(/^shortcut-name-/)).toHaveText('New shortcut');
      await expect(page.getByTestId(/^shortcut-duplicate-/)).toBeDisabled();

      await label.fill('Half done');
      await command.click();
      await expect(label).not.toBeFocused();
      await page.getByTestId('add-shortcut').click();
      await expect(label).toBeFocused();
      await expect(label).toHaveValue('Half done');
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(1);

      await page.getByTestId(/^shortcut-delete-/).click();
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(0);
      await settleFrames(page);
      expect(await writes()).toBe(0);
    });

    await test.step('The command saves it, to the file its scope names', async () => {
      await page.getByTestId('settings-tab-shortcuts').click();
      await page.getByTestId('add-shortcut').click();
      await page.getByTestId('shortcut-scope').getByText('Personal', { exact: true }).click();
      await label.fill('Mine');
      await command.fill('wt');
      await command.press('Enter');
      await expect.poll(async () => labelsOf((await readFiles(page)).local)).toEqual(['Mine']);

      await page.getByTestId('add-shortcut').click();
      await expect(label).toBeFocused();
      await label.fill('Ours');
      await command.fill('code .');
      // The press on Personal leaves Command, which saves to Team and reloads the list while the
      // button is still down. The row must not move or mount again, or the click is lost.
      await page.getByTestId('shortcut-scope').getByText('Personal', { exact: true }).click({ delay: 200 });
      // The file that gains a shortcut is written first, so Personal lands before Team is emptied.
      // Both are polled together: neither order of the two writes is a state to assert on alone.
      await expect.poll(async () => {
        const files = await readFiles(page);
        return { team: labelsOf(files.team), local: labelsOf(files.local) };
      }).toEqual({ team: [], local: ['Ours', 'Mine'] });

      // Team shortcuts list ahead of Personal ones, and the open editor follows its own row.
      await page.getByTestId('shortcut-scope').getByText('Team', { exact: true }).click();
      await expect.poll(async () => {
        const files = await readFiles(page);
        return { team: labelsOf(files.team), local: labelsOf(files.local) };
      }).toEqual({ team: ['Ours'], local: ['Mine'] });
      await expect(page.getByTestId(/^shortcut-name-/)).toHaveText(['Ours', 'Mine']);
      await expect(label).toHaveValue('Ours');
    });
  } finally {
    await browser.close();
  }
});

test('Clearing a saved command is refused, and a blank shortcut already in the file survives other saves', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts clear ${Date.now()}`);
    await seedShortcuts(page, {
      team: [
        { id: 'alpha', label: 'Alpha', command: 'echo' },
        { id: 'blank', label: 'New Action', icon: 'hammer', command: '' },
        { id: 'omega', label: 'Omega', command: 'ls' },
      ],
      local: [],
    });
    const writes = await countShortcutWrites(page);
    await openShortcutsTab(page);
    const command = page.getByTestId('shortcut-command');
    const error = page.getByTestId('shortcut-error');

    await page.getByTestId('shortcut-summary-alpha').click();
    await command.fill('');
    await command.press('Enter');
    await expect(error).toBeVisible();
    // Closing the row keeps it open until it is fixed.
    await page.getByTestId('shortcut-summary-alpha').click();
    await expect(error).toBeVisible();
    expect(await writes()).toBe(0);

    // Opening another row drops the edit, and saving that one writes the first as it was.
    await page.getByTestId('shortcut-summary-omega').click();
    await expect(error).toHaveCount(0);
    await command.fill('ls -la');
    await command.press('Enter');
    await expect.poll(async () => (await readFiles(page)).team.map((shortcut) => shortcut.command)).toEqual(['echo', '', 'ls -la']);

    await page.getByTestId('shortcut-summary-alpha').click();
    await expect(command).toHaveValue('echo');
  } finally {
    await browser.close();
  }
});

const HAND_WRITTEN: ShortcutFiles = {
  team: [
    { id: 'dup', label: 'First', command: 'echo first' },
    { id: 'dup', label: 'Second', command: 'echo second' },
    { label: 'Loose', command: 'echo loose' },
    { id: 'nocmd', label: 'No command' },
  ],
  local: [],
};

test('Hand-written entries (a repeated id, no id, no command) each save as their own row', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts hand ${Date.now()}`);
    await seedShortcuts(page, HAND_WRITTEN);
    await openShortcutsTab(page);
    // Rows have generated ids here, so each is found by the text of its name.
    const rowNamed = (name: string) => page.getByTestId(/^shortcut-row-/).filter({ hasText: name });
    const summaryNamed = (name: string) => page.getByTestId(/^shortcut-summary-/).filter({ hasText: name });
    const label = page.getByTestId('shortcut-label');
    const command = page.getByTestId('shortcut-command');
    await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(4);

    await test.step('Editing one of two entries that share an id leaves the other as it was', async () => {
      await summaryNamed('First').click();
      await label.fill('First edited');
      await label.press('Enter');
      await expect.poll(async () => (await readFiles(page)).team.map((shortcut) => [shortcut.label, shortcut.command]))
        .toEqual([['First edited', 'echo first'], ['Second', 'echo second'], ['Loose', 'echo loose'], ['No command', '']]);
      const ids = (await readFiles(page)).team.map((shortcut) => shortcut.id);
      expect(new Set(ids).size).toBe(4);
    });

    await test.step('Removing one of two entries that share an id leaves the other', async () => {
      await seedShortcuts(page, HAND_WRITTEN);
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(4);
      await rowNamed('Second').getByTestId(/^shortcut-delete-/).click();
      await expect.poll(async () => (await readFiles(page)).team.map((shortcut) => [shortcut.label, shortcut.command]))
        .toEqual([['First', 'echo first'], ['Loose', 'echo loose'], ['No command', '']]);
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(3);
    });

    await test.step('An entry with no id stays open through its own save and reload, and is written with an id', async () => {
      await seedShortcuts(page, HAND_WRITTEN);
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(4);
      await holdShortcutReads(page);
      await summaryNamed('Loose').click();
      await command.fill('echo loose two');
      await command.press('Enter');
      await expect.poll(async () => (await readFiles(page)).team.find((shortcut) => shortcut.label === 'Loose')?.command)
        .toBe('echo loose two');
      expect((await readFiles(page)).team.every((shortcut) => Boolean(shortcut.id))).toBe(true);

      await page.evaluate(() => (window as unknown as ShortcutGateWindow).__releaseShortcutReads?.());
      await expect.poll(() => page.evaluate(() => (window as unknown as ShortcutGateWindow).__shortcutReadsLanded ?? 0)).toBeGreaterThan(0);
      await settleFrames(page);
      await expect(command).toBeVisible();
      await expect(command).toHaveValue('echo loose two');
      await expect(label).toHaveValue('Loose');
    });

    await test.step('An entry with no command shows the error on leaving its label, and saves once it has one', async () => {
      await seedShortcuts(page, HAND_WRITTEN);
      await expect(page.getByTestId(/^shortcut-row-/)).toHaveCount(4);
      await summaryNamed('No command').click();
      await expect(command).toHaveValue('');
      await label.fill('No command two');
      await label.press('Enter');
      await expect(page.getByTestId('shortcut-error')).toBeVisible();

      await command.fill('echo set');
      await command.press('Enter');
      await expect.poll(async () => (await readFiles(page)).team.find((shortcut) => shortcut.label === 'No command two')?.command)
        .toBe('echo set');
      await expect(page.getByTestId('shortcut-error')).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

test('A refused move to Personal keeps the shortcut in the Team file, and leaving a field sends it again', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `Shortcuts refused ${Date.now()}`);
    await seedShortcuts(page, { team: [{ id: 'alpha', label: 'Alpha', command: 'echo' }], local: [] });
    const refusal = 'kangentic.local.json could not be read, so this change was not saved to it. Fix the file and try again.';
    await page.evaluate((message) => {
      const boardConfig = window.electronAPI.boardConfig as unknown as {
        setShortcuts: (actions: StoredShortcut[], target: 'team' | 'local') => Promise<void>;
      };
      const original = boardConfig.setShortcuts;
      (window as unknown as { __refuseLocalShortcuts: boolean }).__refuseLocalShortcuts = true;
      boardConfig.setShortcuts = async (actions, target) => {
        if (target === 'local' && (window as unknown as { __refuseLocalShortcuts: boolean }).__refuseLocalShortcuts) {
          throw new Error(message);
        }
        return original(actions, target);
      };
    }, refusal);
    // The reload after a save stays held, so the row's copy is what a retry compares against.
    await holdShortcutReads(page);
    await openShortcutsTab(page);

    await test.step('The refused Personal write leaves the shortcut in the Team file and toasts', async () => {
      await page.getByTestId('shortcut-summary-alpha').click();
      await page.getByTestId('shortcut-scope').getByText('Personal', { exact: true }).click();
      const toast = page.getByTestId('toast').filter({ hasText: "Couldn't save shortcuts" });
      await expect(toast).toBeVisible({ timeout: 5000 });
      await expect(toast.getByTestId('toast-body')).toHaveText(refusal);
      const files = await readFiles(page);
      expect({ team: labelsOf(files.team), local: labelsOf(files.local) }).toEqual({ team: ['Alpha'], local: [] });
    });

    await test.step('Leaving a field with nothing changed sends the row again, and it lands in Personal', async () => {
      await page.evaluate(() => { (window as unknown as { __refuseLocalShortcuts: boolean }).__refuseLocalShortcuts = false; });
      const label = page.getByTestId('shortcut-label');
      await label.focus();
      await label.blur();
      await expect.poll(async () => {
        const files = await readFiles(page);
        return { team: labelsOf(files.team), local: labelsOf(files.local) };
      }).toEqual({ team: [], local: ['Alpha'] });
    });
  } finally {
    await browser.close();
  }
});

// Not pinned here: the unmount flush (type in an open row, close Settings without a blur).
// With the flush disabled this still saved under both Escape and the settings shortcut, because
// Chromium blurs a focused field it removes and the field's onBlur commits, so a UI test cannot
// fail for the flush's reason. It is a review-only guard.
