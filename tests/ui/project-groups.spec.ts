import { test, expect, type Locator, type Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

let page: Page;

test.beforeEach(async () => {
  const launched = await launchPage();
  page = launched.page;
  await createProject(page, 'Alpha');
  await createProject(page, 'Beta');
});

test.afterEach(async () => {
  await page.context().browser()?.close();
});

/** The footer menu's Add group, which opens the name dialog. */
async function openNewGroupDialog(page: Page): Promise<Locator> {
  await page.getByTestId('sidebar-footer-more-button').click();
  await page.getByTestId('sidebar-new-group-button').click();
  // The popover stays mounted through its exit animation. Later assertions in
  // this file locate context menus by `.fixed.bg-surface-raised`, which the
  // closing footer menu also matches, so wait it out rather than leaving a
  // second match behind for whichever test runs next.
  await page.getByTestId('sidebar-footer-menu').waitFor({ state: 'detached', timeout: 5000 });
  const dialog = page.getByTestId('sidebar-name-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function createGroup(page: Page, name: string): Promise<void> {
  const dialog = await openNewGroupDialog(page);
  const input = page.getByTestId('sidebar-name-input');
  await expect(input).toBeFocused();
  await input.fill(name);
  await input.press('Enter');
  await expect(dialog).toHaveCount(0);
}

/** The project menu's Move to group flyout. */
async function moveToGroup(page: Page, projectName: string, groupName: string): Promise<void> {
  await page.locator('[data-testid^="project-name-"]', { hasText: projectName }).click({ button: 'right' });
  const menu = page.getByTestId('project-context-menu');
  await menu.getByText('Move to group').hover();
  await page.getByTestId('project-move-to-group-list').getByText(groupName).click();
  await expect(menu).toHaveCount(0);
}

test.describe('Project Groups', () => {
  test('right-clicking the list background offers the create actions', async () => {
    // That area used to fall through to Electron's native Copy / Paste menu,
    // which offers nothing a project list can act on.
    const projectList = page.getByTestId('sidebar-project-list');
    const box = await projectList.boundingBox();
    if (!box) throw new Error('Sidebar project list has no layout');
    // Derived from the scrolling list container's OWN layout, not the
    // sidebar's total height minus a hardcoded footer offset - the footer
    // lives outside this container, so a footer height change can never move
    // this point onto the footer or a project row.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 20, { button: 'right' });

    const menu = page.getByTestId('sidebar-background-menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('sidebar-background-add-project')).toBeVisible();

    await menu.getByTestId('sidebar-background-new-group').click();
    const input = page.getByTestId('sidebar-name-input');
    await expect(input).toBeFocused();
    await input.fill('FromBackgroundMenu');
    await input.press('Enter');
    await expect(page.locator('text=FromBackgroundMenu').first()).toBeVisible();
  });

  test('background menu "Add project" reaches the add-project flow and closes the menu', async () => {
    // Neutralize the add-project pipeline the same way the footer-menu test
    // does below, so it toasts-and-returns instead of opening a real project.
    // The resulting error toast is the only externally-observable proof that
    // this specific entry's onClick actually invoked onAddProject rather than
    // just closing the menu - "New group" above already covers the sibling
    // entry, so this test is scoped to the wiring the background menu adds.
    await page.evaluate(() => {
      (window as unknown as { __mockProbePathOverrides: Record<string, unknown> })
        .__mockProbePathOverrides = { exists: false };
    });

    const projectList = page.getByTestId('sidebar-project-list');
    const box = await projectList.boundingBox();
    if (!box) throw new Error('Sidebar project list has no layout');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 20, { button: 'right' });

    const menu = page.getByTestId('sidebar-background-menu');
    await expect(menu).toBeVisible();
    await menu.getByTestId('sidebar-background-add-project').click();

    await expect(page.getByTestId('sidebar-background-menu')).toHaveCount(0);
    const errorToast = page.locator('[data-testid="toast"]').filter({ hasText: "Couldn't open that folder" });
    await expect(errorToast).toBeVisible({ timeout: 5000 });
    await expect(errorToast.getByTestId('toast-body')).toHaveText('It may have been moved or renamed.');
  });

  test('right-clicking a project row does not open the background menu', async () => {
    // Rows stopPropagation their own context-menu event; the list container's
    // onContextMenu handler underneath must never also fire for a row click.
    await page.locator('[data-testid^="project-name-"]:text("Alpha")').click({ button: 'right' });

    // Scoped by an item only ProjectContextMenu renders - both menus share
    // the ".fixed.bg-surface-raised" shell, so a bare selector on that class
    // would also match SidebarBackgroundMenu.
    const projectMenu = page.locator('.fixed.bg-surface-raised').filter({ hasText: 'Open in Explorer' });
    await expect(projectMenu).toBeVisible();
    await expect(page.getByTestId('sidebar-background-menu')).toHaveCount(0);
  });

  test('the group dialog creates nothing until it has a name, and Escape leaves', async () => {
    const dialog = await openNewGroupDialog(page);
    await expect(page.getByTestId('sidebar-name-confirm')).toBeDisabled();
    await page.getByTestId('sidebar-name-input').fill('   ');
    await expect(page.getByTestId('sidebar-name-confirm')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-testid^="project-group-"]')).toHaveCount(0);
  });

  test('collapse hides the group\'s projects', async () => {
    await test.step('shows project count badge in header when projects exist', async () => {
      // The "Projects" header renders a CountBadge next to the label when projects.length > 0.
      await expect(page.getByTestId('sidebar-projects-count')).toHaveText('2');
    });

    const sidebar = page.locator('.bg-surface-raised').first();
    await createGroup(page, 'MyGroup');

    await moveToGroup(page, 'Alpha', 'MyGroup');
    await moveToGroup(page, 'Beta', 'MyGroup');

    // Both projects should be visible under the group
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Alpha")')).toBeVisible();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Beta")')).toBeVisible();

    // Click the group header's text area to collapse (avoid action buttons)
    const groupHeader = page.locator('[data-testid^="project-group-"]');
    const groupName = groupHeader.locator('text=MyGroup');
    await groupName.click();

    // Projects should be hidden in sidebar
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Alpha")')).toBeHidden();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Beta")')).toBeHidden();

    // A folded group counts what is going on in it, and nothing is.
    await expect(groupHeader).toHaveText('MyGroup');

    // Click again to expand
    await groupName.click();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Alpha")')).toBeVisible();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("Beta")')).toBeVisible();
  });

  test('can rename a group via context menu', async () => {
    await createGroup(page, 'OldName');
    await expect(page.locator('text=OldName').first()).toBeVisible();

    // Right-click the group header to open the context menu
    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Rename').click();

    // Type new name and confirm
    const renameInput = groupHeader.locator('input');
    await renameInput.fill('NewName');
    await renameInput.press('Enter');

    await expect(page.locator('text=NewName').first()).toBeVisible();
  });

  test('can rename a group via overflow button', async () => {
    await createGroup(page, 'OverflowRename');

    // Click the always-visible overflow button
    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.locator('[data-testid^="group-menu-"]').click();
    await page.locator('.fixed.bg-surface-raised').locator('text=Rename').click();

    const renameInput = groupHeader.locator('input');
    await renameInput.fill('RenamedViaOverflow');
    await renameInput.press('Enter');

    await expect(page.locator('text=RenamedViaOverflow').first()).toBeVisible();
  });

  test('can delete a group and projects become ungrouped', async () => {
    await createGroup(page, 'Temp');

    await moveToGroup(page, 'Alpha', 'Temp');

    // Delete the group via right-click menu
    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Delete').click();

    // Confirm dialog
    await expect(page.getByRole('heading', { name: 'Delete Group' })).toBeVisible();
    await page.locator('button:has-text("Delete")').last().click();

    // Group header should be gone
    await expect(page.locator('[data-testid^="project-group-"]')).toBeHidden();

    // Alpha should still be visible (ungrouped)
    await expect(page.locator('text=Alpha').first()).toBeVisible();
  });

  test('context menu removes project from group', async () => {
    await createGroup(page, 'Team');

    await moveToGroup(page, 'Alpha', 'Team');

    // Right-click Alpha again to remove from group
    await page.locator('text=Alpha').first().click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await expect(contextMenu).toBeVisible();
    await contextMenu.locator('text=Remove from group').click();

    // Alpha is still visible (now ungrouped)
    await expect(page.locator('text=Alpha').first()).toBeVisible();
  });
});

test.describe('Sidebar Footer Actions', () => {
  test('clicking Add project from the footer menu closes it', async () => {
    // Neutralize the add-project flow so it toasts-and-returns instead of
    // opening or creating a project. A real project open re-renders the
    // sidebar for reasons unrelated to the fix under test, which could close
    // the menu (or not) independent of the setMenuOpen(false) call this test
    // is pinning.
    await page.evaluate(() => {
      (window as unknown as { __mockProbePathOverrides: Record<string, unknown> })
        .__mockProbePathOverrides = { exists: false };
    });

    await page.getByTestId('sidebar-footer-more-button').click();
    const menu = page.getByTestId('sidebar-footer-menu');
    await expect(menu).toBeVisible();

    await page.getByTestId('sidebar-new-project-button').click();

    // The popover stays mounted through its exit animation (see openNewGroupDialog above).
    await menu.waitFor({ state: 'detached', timeout: 5000 });
  });

  test('Escape closes the footer caret menu', async () => {
    const sidebar = page.locator('.bg-surface-raised').first();
    const sidebarBox = await sidebar.boundingBox();
    if (!sidebarBox) throw new Error('Sidebar has no layout');

    await page.getByTestId('sidebar-footer-more-button').click();
    const menu = page.getByTestId('sidebar-footer-menu');
    await expect(menu).toBeVisible();

    await test.step('footer caret menu stays inside the sidebar', async () => {
      const menuBox = await menu.boundingBox();
      if (!menuBox) throw new Error('Footer menu has no layout');

      // Before the fix, the default auto alignment left-aligned the menu to the caret, so the
      // menu hung off the sidebar's right edge and floated over the board. A couple of pixels
      // of tolerance for cross-platform sub-pixel rounding; not an exact-equality check.
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(sidebarBox.x + sidebarBox.width + 2);
    });

    await page.keyboard.press('Escape');

    // The popover stays mounted through its exit animation (see openNewGroupDialog above).
    await menu.waitFor({ state: 'detached', timeout: 5000 });
  });

  test('clicking outside the footer caret menu closes it', async () => {
    await page.getByTestId('sidebar-footer-more-button').click();
    const menu = page.getByTestId('sidebar-footer-menu');
    await expect(menu).toBeVisible();

    // Far from both the portaled menu and the split-button container, mirroring
    // the outside-click point the group context menu test below uses.
    await page.mouse.click(900, 300);

    // The popover stays mounted through its exit animation (see openNewGroupDialog above).
    await menu.waitFor({ state: 'detached', timeout: 5000 });
  });
});

test.describe('GroupContextMenu - move up/down', () => {
  test('Move down reorders the group one position later', async () => {
    // Create two groups so we can move First down
    await createGroup(page, 'First');
    await createGroup(page, 'Second');

    // Right-click First group header and choose Move down
    const groupHeaders = page.locator('[data-testid^="project-group-"]');
    const firstHeader = groupHeaders.first();
    await firstHeader.click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await contextMenu.locator('text=Move down').click();

    // After moving down, Second should appear before First in the DOM
    const allHeaders = page.locator('[data-testid^="project-group-"]');
    await expect.poll(async () => {
      const texts = await allHeaders.allTextContents();
      const secondIndex = texts.findIndex((t) => t.includes('Second'));
      const firstIndex = texts.findIndex((t) => t.includes('First'));
      return secondIndex < firstIndex;
    }, { timeout: 5000 }).toBe(true);
  });

  test('Move up reorders the group one position earlier', async () => {
    await createGroup(page, 'GroupA');
    await createGroup(page, 'GroupB');

    // Right-click GroupB (second/last) and choose Move up
    const groupHeaders = page.locator('[data-testid^="project-group-"]');
    const lastHeader = groupHeaders.last();
    await lastHeader.click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await contextMenu.locator('text=Move up').click();

    // After moving up, GroupB should appear before GroupA in the DOM
    const allHeaders = page.locator('[data-testid^="project-group-"]');
    await expect.poll(async () => {
      const texts = await allHeaders.allTextContents();
      const groupBIndex = texts.findIndex((t) => t.includes('GroupB'));
      const groupAIndex = texts.findIndex((t) => t.includes('GroupA'));
      return groupBIndex < groupAIndex;
    }, { timeout: 5000 }).toBe(true);
  });

  test('right-clicking a group header does not open the background menu', async () => {
    await createGroup(page, 'NoBackgroundLeak');
    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.click({ button: 'right' });

    // Scoped by an item only GroupContextMenu renders, for the same reason as above.
    const groupMenu = page.locator('.fixed.bg-surface-raised').filter({ hasText: 'Move up' });
    await expect(groupMenu).toBeVisible();
    await expect(page.getByTestId('sidebar-background-menu')).toHaveCount(0);

    // Same createGroup and right-click, read only: a lone group is both first and last.
    await test.step('Move up is disabled when group is first', async () => {
      await expect(groupMenu.locator('button:has-text("Move up")')).toBeDisabled();
    });
    await test.step('Move down is disabled when group is last', async () => {
      await expect(groupMenu.locator('button:has-text("Move down")')).toBeDisabled();
    });
  });

  test('clicking outside the open group context menu closes it', async () => {
    await createGroup(page, 'ClickOutside');

    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await expect(contextMenu).toBeVisible();

    // Click somewhere far from the menu (the body)
    await page.mouse.click(900, 600);

    await expect(contextMenu).toBeHidden();
  });

  test('Escape closes the open group context menu', async () => {
    await createGroup(page, 'EscapeGroup');

    const groupHeader = page.locator('[data-testid^="project-group-"]');
    await groupHeader.click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await expect(contextMenu).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(contextMenu).toBeHidden();
  });
});

/**
 * Dragging a project in the sidebar. The reported bug: a project dragged up
 * from the group below (or from the ungrouped rows) could never land last in a
 * group, because the drop came from arrayMove's direction and the slot under
 * a group's last row was the next group's header. The drop logic's cases live
 * in `tests/unit/sidebar-drop.test.ts`; these prove the real drag reaches it.
 */
test.describe('Drag and drop', () => {
  interface DragSeed {
    groupA: string;
    groupB: string;
    idByName: Record<string, string>;
  }

  /**
   * Ungrouped, listed first: Epsilon. GroupA: Alpha, Beta. GroupB: Gamma, Delta. Seeded
   * through the project store, the same actions the context menu calls.
   */
  async function seedGroups(): Promise<DragSeed> {
    await createProject(page, 'Gamma');
    await createProject(page, 'Delta');
    await createProject(page, 'Epsilon');
    return page.evaluate(async () => {
      interface SeedStoreState {
        projects: Array<{ id: string; name: string }>;
        createGroup: (input: { name: string }) => Promise<{ id: string }>;
        setProjectGroup: (projectId: string, groupId: string | null) => Promise<void>;
        reorderProjects: (ids: string[]) => Promise<void>;
      }
      const store = (window as unknown as {
        __zustandStores: { project: { getState: () => SeedStoreState } };
      }).__zustandStores.project;
      const idByName: Record<string, string> = {};
      for (const project of store.getState().projects) idByName[project.name] = project.id;
      const groupA = await store.getState().createGroup({ name: 'GroupA' });
      const groupB = await store.getState().createGroup({ name: 'GroupB' });
      await store.getState().setProjectGroup(idByName.Alpha, groupA.id);
      await store.getState().setProjectGroup(idByName.Beta, groupA.id);
      await store.getState().setProjectGroup(idByName.Gamma, groupB.id);
      await store.getState().setProjectGroup(idByName.Delta, groupB.id);
      await store.getState().reorderProjects(
        ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((name) => idByName[name]),
      );
      return { groupA: groupA.id, groupB: groupB.id, idByName };
    });
  }

  /** The project names a group's list shows, top to bottom. The slot row has no row test id. */
  function listedNames(container: string): Promise<string[]> {
    return page
      .locator(`[data-sidebar-group-list="${container}"] [data-testid^="project-name-"]`)
      .allTextContents();
  }

  interface StoreRow {
    name: string;
    group_id: string | null;
    position: number;
  }

  /** The store's projects by position: the order and group the board will save. */
  function storeRows(): Promise<StoreRow[]> {
    return page.evaluate(() => {
      const state = (window as unknown as {
        __zustandStores: { project: { getState: () => { projects: StoreRow[] } } };
      }).__zustandStores.project.getState();
      return [...state.projects]
        .sort((first, second) => first.position - second.position)
        .map((project) => ({ name: project.name, group_id: project.group_id, position: project.position }));
    });
  }

  /**
   * Count the bridge writes a drop makes. The store calls `projects.reorder` and
   * `projects.setGroup` through `window.electronAPI` at call time, so wrapping
   * them here sees every write the drag hook asks for.
   */
  async function countBridgeWrites(): Promise<void> {
    await page.evaluate(() => {
      const bridge = (window as unknown as {
        electronAPI: { projects: Record<string, (...args: unknown[]) => Promise<unknown>> };
        __dragWriteCounts?: { reorder: number; setGroup: number };
      });
      const counts = { reorder: 0, setGroup: 0 };
      bridge.__dragWriteCounts = counts;
      const projectsApi = bridge.electronAPI.projects;
      const originalReorder = projectsApi.reorder;
      const originalSetGroup = projectsApi.setGroup;
      projectsApi.reorder = (...args) => { counts.reorder += 1; return originalReorder.apply(projectsApi, args); };
      projectsApi.setGroup = (...args) => { counts.setGroup += 1; return originalSetGroup.apply(projectsApi, args); };
    });
  }

  function bridgeWrites(): Promise<{ reorder: number; setGroup: number }> {
    return page.evaluate(() => {
      const counts = (window as unknown as { __dragWriteCounts: { reorder: number; setGroup: number } }).__dragWriteCounts;
      return { reorder: counts.reorder, setGroup: counts.setGroup };
    });
  }

  async function rowBox(projectId: string) {
    const box = await page.getByTestId(`project-row-${projectId}`).boundingBox();
    if (!box) throw new Error(`Project row ${projectId} has no layout`);
    return box;
  }

  /**
   * Press on a row's center and pass the pointer sensor's 5px threshold. The
   * drag overlay takes the row's size and follows the pointer, so from here the
   * pointer is the ghost's center.
   */
  async function startDrag(projectId: string): Promise<{ x: number; y: number }> {
    const box = await rowBox(projectId);
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 10, { steps: 3 });
    await expect(page.getByTestId(`project-block-${projectId}`)).toHaveCSS('opacity', '0.4');
    return start;
  }

  /** The group names the panel shows, top to bottom. */
  function shownGroups(): Promise<string[]> {
    return page.locator('[data-testid^="project-group-"]').allTextContents();
  }

  /** Drag a group by its header until the pointer is at `targetY()`, and run `whileHeld` before the drop. */
  async function dragGroup(groupId: string, targetY: () => Promise<number>, whileHeld?: () => Promise<void>): Promise<void> {
    const box = await page.getByTestId(`project-group-${groupId}`).boundingBox();
    if (!box) throw new Error('Group header has no layout');
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 10, { steps: 3 });
    try {
      await expect(page.getByTestId(`group-block-${groupId}`)).toHaveCSS('opacity', '0.4');
      await page.mouse.move(start.x, await targetY(), { steps: 12 });
      await whileHeld?.();
    } finally {
      await page.mouse.up();
    }
  }

  test('a group dragged by its header takes its projects along and does not fold', async () => {
    const seed = await seedGroups();
    await expect.poll(shownGroups).toEqual(['GroupA', 'GroupB']);
    const rowsBefore = await storeRows();
    await countBridgeWrites();

    const lastRow = await rowBox(seed.idByName.Delta);
    await dragGroup(seed.groupA, async () => lastRow.y + lastRow.height, async () => {
      // GroupB, header and rows, slides up as one block to make room.
      await expect(page.getByTestId(`group-block-${seed.groupB}`)).not.toHaveCSS('transform', 'none');
      await expect(page.getByTestId('sidebar-drag-ghost')).toHaveText('GroupA');
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
    });

    await expect.poll(shownGroups).toEqual(['GroupB', 'GroupA']);
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma', 'Delta']);
    // The drag writes the groups' order and nothing about the projects.
    expect(await storeRows()).toEqual(rowsBefore);
    expect(await bridgeWrites()).toEqual({ reorder: 0, setGroup: 0 });

    // And back up, over the ungrouped row, which is no place for a group.
    const ungrouped = await rowBox(seed.idByName.Epsilon);
    await dragGroup(seed.groupA, async () => ungrouped.y + 5);
    await expect.poll(shownGroups).toEqual(['GroupA', 'GroupB']);
    await expect.poll(() => listedNames('ungrouped')).toEqual(['Epsilon']);
  });

  test('a group dragged under a search keeps the groups the search hides', async () => {
    const seed = await seedGroups();
    await page.evaluate(async () => {
      const store = (window as unknown as {
        __zustandStores: { project: { getState: () => { createGroup: (input: { name: string }) => Promise<unknown> } } };
      }).__zustandStores.project;
      await store.getState().createGroup({ name: 'GroupC' });
    });
    await expect.poll(shownGroups).toEqual(['GroupA', 'GroupB', 'GroupC']);
    const search = page.getByTestId('project-sidebar-search');
    await search.fill('ta');
    await expect.poll(shownGroups).toEqual(['GroupA', 'GroupB']);

    const lastRow = await rowBox(seed.idByName.Delta);
    await dragGroup(seed.groupA, async () => lastRow.y + lastRow.height);
    await expect.poll(shownGroups).toEqual(['GroupB', 'GroupA']);
    await search.press('Escape');
    await expect.poll(shownGroups).toEqual(['GroupB', 'GroupA', 'GroupC']);
  });

  test('a project from the group below lands last in the group above', async () => {
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);

    const pointer = await startDrag(seed.idByName.Gamma);
    try {
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height * 0.75, { steps: 12 });
      const slotInGroupA = page.locator(`[data-sidebar-group-list="${seed.groupA}"] [data-testid="sidebar-drop-slot"]`);
      await expect(slotInGroupA).toHaveCount(1);
      // The slot is the whole preview in another group: no row there slides to
      // make room, which would push Beta down across GroupB's header.
      await expect(page.getByTestId(`project-block-${seed.idByName.Beta}`)).toHaveCSS('transform', 'none');

      // Drift onto the slot row itself. It sits where GroupB's header was
      // measured, and the drop must stay last in GroupA rather than hand over
      // to that header and close the slot.
      const slot = await slotInGroupA.boundingBox();
      if (!slot) throw new Error('Drop slot has no layout');
      await page.mouse.move(pointer.x, slot.y + slot.height / 2, { steps: 6 });
      await expect(slotInGroupA).toHaveCount(1);
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(1);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta', 'Gamma']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Delta']);
    await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
  });

  test('an ungrouped project lands last in the last group', async () => {
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma', 'Delta']);

    const pointer = await startDrag(seed.idByName.Epsilon);
    try {
      const slotInGroupB = page.locator(`[data-sidebar-group-list="${seed.groupB}"] [data-testid="sidebar-drop-slot"]`);
      const before = await rowBox(seed.idByName.Delta);
      await page.mouse.move(pointer.x, before.y + before.height * 0.75, { steps: 12 });
      await expect(slotInGroupB).toHaveCount(1);
      // The drag came from above, so the slot it opened on the way sits over
      // Delta and has pushed it down a row.
      const delta = await rowBox(seed.idByName.Delta);
      await page.mouse.move(pointer.x, delta.y + delta.height * 0.75, { steps: 6 });
      await expect.poll(async () => {
        const slot = await slotInGroupB.boundingBox();
        return slot !== null && slot.y > (await rowBox(seed.idByName.Delta)).y;
      }).toBe(true);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma', 'Delta', 'Epsilon']);
    await expect.poll(() => listedNames('ungrouped')).toEqual([]);
  });

  test('from the slot down onto a collapsed header, the project joins that group at the top', async () => {
    // Closing the slot moves the header under it up by the slot's height, past
    // a pointer that was aiming at the header. The header keeps the drop over
    // the band it covered, or the drop lands nowhere.
    const seed = await seedGroups();
    await page.evaluate(async (groupBId) => {
      const store = (window as unknown as {
        __zustandStores: { project: { getState: () => { toggleGroupCollapsed: (id: string) => Promise<void> } } };
      }).__zustandStores.project;
      await store.getState().toggleGroupCollapsed(groupBId);
    }, seed.groupB);
    await expect(page.getByTestId(`project-row-${seed.idByName.Gamma}`)).toHaveCount(0);

    const pointer = await startDrag(seed.idByName.Epsilon);
    try {
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height * 0.75, { steps: 12 });
      await expect(
        page.locator(`[data-sidebar-group-list="${seed.groupA}"] [data-testid="sidebar-drop-slot"]`),
      ).toHaveCount(1);

      // The header's center as drawn with the slot open, below where it sits
      // once the slot closes.
      const header = await page.getByTestId(`project-group-${seed.groupB}`).boundingBox();
      if (!header) throw new Error('GroupB header has no layout');
      await page.mouse.move(pointer.x, header.y + header.height / 2, { steps: 6 });
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => page.evaluate(() => {
      const state = (window as unknown as {
        __zustandStores: { project: { getState: () => {
          projects: Array<{ name: string; group_id: string | null; position: number }>;
        } } };
      }).__zustandStores.project.getState();
      return [...state.projects]
        .sort((first, second) => first.position - second.position)
        .map((project) => project.name);
    })).toEqual(['Alpha', 'Beta', 'Epsilon', 'Gamma', 'Delta']);
    await expect.poll(() => listedNames('ungrouped')).toEqual([]);
    // The group is collapsed, so its rows never show: the store is the only
    // place the move can be read.
    const epsilon = (await storeRows()).find((row) => row.name === 'Epsilon');
    expect(epsilon?.group_id).toBe(seed.groupB);
  });

  test('Escape during a cross-group drag closes the slot and writes nothing', async () => {
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);
    const rowsBefore = await storeRows();
    await countBridgeWrites();

    const pointer = await startDrag(seed.idByName.Gamma);
    try {
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height * 0.75, { steps: 12 });
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(1);

      await page.keyboard.press('Escape');
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
    } finally {
      await page.mouse.up();
    }

    await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
    await expect(page.getByTestId(`project-block-${seed.idByName.Gamma}`)).toHaveCSS('opacity', '1');
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma', 'Delta']);
    await expect.poll(() => listedNames('ungrouped')).toEqual(['Epsilon']);
    expect(await storeRows()).toEqual(rowsBefore);
    expect(await bridgeWrites()).toEqual({ reorder: 0, setGroup: 0 });
  });

  test('releasing a drag over its own row writes nothing', async () => {
    // Over itself the drag has no target, so neither write may run. A drop that
    // does move something writes the order once, and the group once only when
    // the project changed group (the next test).
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);
    const rowsBefore = await storeRows();
    await countBridgeWrites();

    await startDrag(seed.idByName.Alpha);
    await page.mouse.up();

    await expect(page.getByTestId(`project-block-${seed.idByName.Alpha}`)).toHaveCSS('opacity', '1');
    expect(await storeRows()).toEqual(rowsBefore);
    expect(await bridgeWrites()).toEqual({ reorder: 0, setGroup: 0 });
  });

  test('a grouped project dropped on an ungrouped row leaves its group', async () => {
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma', 'Delta']);
    await countBridgeWrites();

    const pointer = await startDrag(seed.idByName.Gamma);
    try {
      const epsilon = await rowBox(seed.idByName.Epsilon);
      // The upper half of Epsilon's row: the slot opens before it, in the
      // ungrouped list.
      await page.mouse.move(pointer.x, epsilon.y + epsilon.height * 0.25, { steps: 14 });
      await expect(
        page.locator('[data-sidebar-group-list="ungrouped"] [data-testid="sidebar-drop-slot"]'),
      ).toHaveCount(1);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames('ungrouped')).toEqual(['Gamma', 'Epsilon']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Delta']);
    const rows = await storeRows();
    expect(rows.find((row) => row.name === 'Gamma')?.group_id).toBeNull();
    expect(rows.map((row) => row.name)).toEqual(['Gamma', 'Epsilon', 'Alpha', 'Beta', 'Delta']);
    // The project changed group, so the group and the order are each written once.
    expect(await bridgeWrites()).toEqual({ reorder: 1, setGroup: 1 });
  });

  test('with every project in a group, one dragged to the top of the list leaves its group', async () => {
    const seed = await seedGroups();
    await page.evaluate(async ({ projectId, groupId }) => {
      const store = (window as unknown as {
        __zustandStores: { project: { getState: () => { setProjectGroup: (id: string, group: string) => Promise<void> } } };
      }).__zustandStores.project;
      await store.getState().setProjectGroup(projectId, groupId);
    }, { projectId: seed.idByName.Epsilon, groupId: seed.groupB });
    await expect(page.locator('[data-sidebar-group-list="ungrouped"]')).toHaveCount(0);
    const firstHeader = await page.getByTestId(`project-group-${seed.groupA}`).boundingBox();
    if (!firstHeader) throw new Error('GroupA header has no layout');

    // Its own group's header is the one in the way, the harder of the two cases.
    const pointer = await startDrag(seed.idByName.Alpha);
    const slot = page.getByTestId('sidebar-drop-slot');
    try {
      await page.mouse.move(pointer.x, firstHeader.y + firstHeader.height * 0.25, { steps: 12 });
      await expect(slot).toHaveCount(1);
      const slotBox = await slot.boundingBox();
      if (!slotBox) throw new Error('Drop slot has no layout');
      expect(Math.abs(slotBox.y - firstHeader.y)).toBeLessThan(3);

      // Back onto the rows closes it, and the list is where it was.
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height / 2, { steps: 8 });
      await expect(slot).toHaveCount(0);

      await page.mouse.move(pointer.x, firstHeader.y - 10, { steps: 12 });
      await expect(slot).toHaveCount(1);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames('ungrouped')).toEqual(['Alpha']);
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Beta']);
    await expect(slot).toHaveCount(0);
    expect((await storeRows()).find((row) => row.name === 'Alpha')?.group_id).toBeNull();
  });

  test('a drag under a search lands beside the visible row and keeps the hidden ones in place', async () => {
    const seed = await seedGroups();
    // "ta" matches Beta and Delta only (names and /mock/projects/<name> paths),
    // so Alpha (above Beta) and Gamma (above Delta) are hidden.
    await page.getByTestId('project-sidebar-search').fill('ta');
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Beta']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Delta']);

    const pointer = await startDrag(seed.idByName.Delta);
    try {
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height * 0.75, { steps: 12 });
      await expect(
        page.locator(`[data-sidebar-group-list="${seed.groupA}"] [data-testid="sidebar-drop-slot"]`),
      ).toHaveCount(1);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Beta', 'Delta']);

    // Escape, not `fill('')`: dnd-kit removes any text selection for 50ms after a
    // drop, and `fill('')` is a select followed by Delete, which then deletes
    // nothing and leaves the search in place.
    const search = page.getByTestId('project-sidebar-search');
    await search.press('Escape');
    await expect(search).toHaveValue('');
    // Alpha still leads GroupA, and Gamma stays in GroupB, which Delta left.
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta', 'Delta']);
    await expect.poll(() => listedNames(seed.groupB)).toEqual(['Gamma']);
    const rows = await storeRows();
    expect(rows.map((row) => row.name)).toEqual(['Epsilon', 'Alpha', 'Beta', 'Delta', 'Gamma']);
    expect(rows.find((row) => row.name === 'Delta')?.group_id).toBe(seed.groupA);
  });

  test('within a group, the top project still moves to the bottom', async () => {
    const seed = await seedGroups();
    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Alpha', 'Beta']);
    await countBridgeWrites();

    const pointer = await startDrag(seed.idByName.Alpha);
    try {
      const beta = await rowBox(seed.idByName.Beta);
      await page.mouse.move(pointer.x, beta.y + beta.height * 0.75, { steps: 12 });
      // Inside its own group the drag is dnd-kit's own parting, not the slot row.
      await expect(page.getByTestId('sidebar-drop-slot')).toHaveCount(0);
    } finally {
      await page.mouse.up();
    }

    await expect.poll(() => listedNames(seed.groupA)).toEqual(['Beta', 'Alpha']);
    // A reorder inside one group writes the order and leaves the group alone.
    await expect.poll(() => bridgeWrites()).toEqual({ reorder: 1, setGroup: 0 });
  });
});
