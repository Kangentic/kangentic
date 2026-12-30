import { test, expect, type Page } from '@playwright/test';
import { launchPage, createProject, toastCountRightNow } from './helpers';

// Each describe is isolated per worker (separate process; per-test page launch / goto reset),
// so the file's tests can fan out across the UI workers safely.
test.describe.configure({ mode: 'parallel' });

let page: Page;

test.beforeEach(async () => {
  const launched = await launchPage();
  page = launched.page;
  await createProject(page, 'TestProject');
});

test.afterEach(async () => {
  await page.context().browser()?.close();
});

test.describe('Project Sidebar Actions', () => {
  test('active project row is a lit tile with no accent strip and no inline action buttons', async () => {
    const sidebar = page.locator('.bg-surface-raised').first();
    const row = sidebar.locator('[role="button"]:has-text("TestProject")').first();

    // The selected row is an inset tile lit with the rail's fill. The accent strip
    // it used to carry sat on the rail's border (#1251, 1C).
    await expect(row).toHaveAttribute('data-active', 'true');
    await expect(row).toHaveClass(/bg-surface-hover/);
    await expect(row).not.toHaveClass(/border-accent/);

    // The "Quiet" redesign removed all per-row hover icons. All actions live
    // on the right-click context menu only.
    await expect(sidebar.locator('button[aria-label="Open in file explorer"]')).toHaveCount(0);
    await expect(sidebar.locator('button[aria-label="Project settings"]')).toHaveCount(0);
    await expect(sidebar.locator('button[aria-label="Delete project"]')).toHaveCount(0);
  });

  test('context menu shows core actions without groups', async () => {
    // Right-click project (no groups exist)
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });

    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await expect(contextMenu).toBeVisible();

    // Core actions should be present
    await expect(contextMenu.locator('text=Rename')).toBeVisible();
    await expect(contextMenu.locator('text=Open in Explorer')).toBeVisible();
    await expect(contextMenu.locator('text=Project settings')).toBeVisible();
    await expect(contextMenu.locator('text=Delete')).toBeVisible();

    // Group actions should NOT be present (no groups)
    await expect(contextMenu.locator('text=Move to group')).toBeHidden();
  });

  test('context menu Rename triggers inline editing', async () => {
    // Right-click and select Rename
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await contextMenu.locator('text=Rename').click();

    // Context menu should close
    await expect(contextMenu).toBeHidden();

    // Inline rename input should appear with current name
    const sidebar = page.locator('.bg-surface-raised').first();
    const renameInput = sidebar.locator('input.border-accent');
    await expect(renameInput).toBeVisible();
    await expect(renameInput).toHaveValue('TestProject');
  });

  test('inline rename saves on Enter', async () => {
    // Trigger rename
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Rename').click();

    const sidebar = page.locator('.bg-surface-raised').first();
    const renameInput = sidebar.locator('input.border-accent');
    await renameInput.fill('RenamedProject');
    await renameInput.press('Enter');

    // Input should be gone, new name should be visible
    await expect(renameInput).toBeHidden();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("RenamedProject")')).toBeVisible();
  });

  test('inline rename cancels on Escape', async () => {
    // Trigger rename
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Rename').click();

    const sidebar = page.locator('.bg-surface-raised').first();
    const renameInput = sidebar.locator('input.border-accent');
    await renameInput.fill('ShouldNotSave');
    await renameInput.press('Escape');

    // Input should be gone, original name should remain
    await expect(renameInput).toBeHidden();
    await expect(sidebar.locator('[data-testid^="project-name-"]:text("TestProject")')).toBeVisible();
  });

  test('context menu Delete opens confirmation dialog', async () => {
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Delete').click();

    await expect(page.getByRole('heading', { name: 'Delete Project' })).toBeVisible();

    // Cancel to preserve the project
    await page.locator('button:has-text("Cancel")').click();
    await expect(page.locator('[data-testid^="project-name-"]:text("TestProject")').first()).toBeVisible();
  });

  test('a delete answers in one toast, which names the folder when it stayed on disk', async () => {
    const folderPath = '/mock/projects/HeldProject/.kangentic';
    const toasts = page.getByTestId('toast');
    const row = (name: string) => page.locator(`[data-testid^="project-name-"]:text("${name}")`);
    const confirmDelete = async (name: string) => {
      await row(name).first().click({ button: 'right' });
      await page.locator('.fixed.bg-surface-raised').locator('text=Delete').click();
      const heading = page.getByRole('heading', { name: 'Delete Project' });
      await expect(heading).toBeVisible();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(heading).toBeHidden();
      await expect(row(name)).toHaveCount(0);
    };
    const setHook = (hooks: Record<string, unknown>) => page.evaluate((values) => { Object.assign(window, values); }, hooks);

    await test.step('a held folder: the dialog and the row go at once, and the toast comes with the answer', async () => {
      await createProject(page, 'HeldProject');
      await setHook({ __mockProjectDeleteDeferred: true, __mockProjectFolderLeft: { path: folderPath, reported: true } });
      await confirmDelete('HeldProject');
      expect(await toastCountRightNow(page)).toBe(0);

      await page.evaluate(() => (window as unknown as { __mockProjectDeleteResolve: () => void }).__mockProjectDeleteResolve());
      await expect(toasts).toHaveCount(1);
      await expect(toasts.getByTestId('toast-title')).toHaveText("Couldn't delete project folder");
      await expect(toasts.getByTestId('toast-body')).toHaveText(`${folderPath} is still on disk.`);
      await expect(toasts.getByTestId('toast-reported')).toBeVisible();
      // It waits for the user: 30 seconds may have passed since the click.
      expect(await toasts.getByTestId('toast-countdown').count()).toBe(0);
    });

    await test.step('a click on the toast shows the folder', async () => {
      await toasts.getByTestId('toast-body').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockShowItemInFolderCalls?: string[] }).__mockShowItemInFolderCalls ?? []))
        .toEqual([folderPath]);
      // toast-count-ok: a persistent toast never times out, so the retry waits for the click to close it, not for a timer
      await expect(toasts).toHaveCount(0);
    });

    await test.step('one entry kept it: the toast names that entry, and a click shows it', async () => {
      const blockedPath = `${folderPath}/worktrees/42/cache`;
      await createProject(page, 'DeniedProject');
      await setHook({ __mockShowItemInFolderCalls: [], __mockProjectFolderLeft: { path: folderPath, blockedPath, reported: true } });
      await confirmDelete('DeniedProject');
      await expect(toasts.getByTestId('toast-title')).toHaveText("Couldn't delete project folder");
      await expect(toasts.getByTestId('toast-body')).toHaveText("cache inside it can't be deleted.");
      await toasts.getByTestId('toast-body').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockShowItemInFolderCalls?: string[] }).__mockShowItemInFolderCalls ?? []))
        .toEqual([blockedPath]);
      // toast-count-ok: a persistent toast never times out, so the retry waits for the click to close it, not for a timer
      await expect(toasts).toHaveCount(0);
    });

    await test.step("a Done task's worktree that stayed gets the same toast from main's push", async () => {
      // Windows separators: the body names the entry alone, not its whole path.
      const worktreePath = 'C:\\Users\\dev\\project\\.kangentic\\removed-worktrees\\42';
      const blockedPath = `${worktreePath}\\out\\locked`;
      await setHook({ __mockShowItemInFolderCalls: [] });
      await page.evaluate((folderLeft) => window.__mockFireWorktreeFolderLeft?.(folderLeft), { path: worktreePath, blockedPath, reported: true });
      await expect(toasts.getByTestId('toast-title')).toHaveText("Couldn't delete worktree folder");
      await expect(toasts.getByTestId('toast-body')).toHaveText("locked inside it can't be deleted.");
      await toasts.getByTestId('toast-body').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __mockShowItemInFolderCalls?: string[] }).__mockShowItemInFolderCalls ?? []))
        .toEqual([blockedPath]);
      // toast-count-ok: a persistent toast never times out, so the retry waits for the click to close it, not for a timer
      await expect(toasts).toHaveCount(0);
    });

    await test.step('a failed delete says why, and the project is back', async () => {
      await createProject(page, 'LockedProject');
      await setHook({ __mockProjectDeleteThrow: 'database is locked' });
      await row('LockedProject').first().click({ button: 'right' });
      await page.locator('.fixed.bg-surface-raised').locator('text=Delete').click();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      const failed = toasts.filter({ hasText: "Couldn't delete project" });
      await expect(failed.getByTestId('toast-body')).toHaveText('Database is locked.');
      await expect(row('LockedProject').first()).toBeVisible();
    });

    await test.step('a folder that went: only the usual toast', async () => {
      await confirmDelete('LockedProject');
      await expect(toasts.filter({ hasText: 'Project deleted' })).toBeVisible();
      expect(await toastCountRightNow(page, 'still on disk')).toBe(0);
    });
  });

  test('deleting the open project opens the most recently opened project left, and only that one', async () => {
    const row = (name: string) => page.locator('[role="button"]').filter({ has: page.locator(`[data-testid^="project-name-"]:text("${name}")`) }).first();
    // Created in this order, so RecentProject is the newest and OpenProject (open) the newest of all.
    await createProject(page, 'RecentProject');
    await createProject(page, 'OpenProject');
    await expect(row('OpenProject')).toHaveAttribute('data-active', 'true');

    // The list's first row is the oldest project, so "first in the list" and "most recent" differ.
    const recentId = await page.evaluate(async () => {
      const projects = window.electronAPI.projects;
      const all = await projects.list();
      const idOf = (name: string) => {
        const found = all.find((project) => project.name === name);
        if (!found) throw new Error(`${name} is not in the list`);
        return found.id;
      };
      await projects.reorder([idOf('TestProject'), idOf('RecentProject'), idOf('OpenProject')]);
      (window as unknown as { __mockFireProjectListChanged: () => void }).__mockFireProjectListChanged();
      return idOf('RecentProject');
    });
    await expect(page.locator('[role="button"][data-active]').first()).toContainText('TestProject');

    await page.evaluate(() => {
      (window.electronAPI.projects as unknown as { __openCalls: string[] }).__openCalls.length = 0;
    });
    await row('OpenProject').click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Delete').click();
    await expect(page.getByRole('heading', { name: 'Delete Project' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();

    await expect(row('OpenProject')).toHaveCount(0);
    await expect(row('RecentProject')).toHaveAttribute('data-active', 'true');
    // The toast is the delete's last step, so by now both opens a regression could make have happened.
    await expect(page.getByTestId('toast').filter({ hasText: 'Project deleted' })).toBeVisible();
    const openCalls = await page.evaluate(() => (window.electronAPI.projects as unknown as { __openCalls: string[] }).__openCalls);
    expect(openCalls).toEqual([recentId]);
  });

  test('the open project removed by main: the next project opens in its place', async () => {
    await createProject(page, 'RemovedProject');
    const row = (name: string) => page.locator('[role="button"]').filter({ has: page.locator(`[data-testid^="project-name-"]:text("${name}")`) }).first();
    await expect(row('RemovedProject')).toHaveAttribute('data-active', 'true');

    // Main drops the row itself, as Clear data for a host does, and only then says the list changed.
    await page.evaluate(async () => {
      const projects = window.electronAPI.projects;
      const removed = (await projects.list()).find((project) => project.name === 'RemovedProject');
      if (!removed) throw new Error('RemovedProject is not in the list');
      await projects.delete(removed.id);
      (window as unknown as { __mockFireProjectListChanged: () => void }).__mockFireProjectListChanged();
    });

    await expect(row('RemovedProject')).toHaveCount(0);
    await expect(row('TestProject')).toHaveAttribute('data-active', 'true');
    await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible();
  });

  test('overflow button on the active project row has opacity-100 class (always visible)', async () => {
    const sidebar = page.locator('.bg-surface-raised').first();
    // TestProject is the active project after creation.
    const activeRow = sidebar.locator('[role="button"]:has-text("TestProject")').first();
    await activeRow.waitFor({ state: 'visible', timeout: 5000 });

    // Confirm the row is actually the selected one
    await expect(activeRow).toHaveAttribute('data-active', 'true');

    const overflowButton = activeRow.locator('[data-testid^="project-menu-"]');
    // Source: isActive ? 'opacity-100 ...' : 'opacity-0 group-hover:opacity-100 ...'
    // The active-row button carries opacity-100 explicitly in its className.
    await expect(overflowButton).toHaveClass(/opacity-100/);
    // And the inactive-row fallback opacity-0 class is NOT present
    await expect(overflowButton).not.toHaveClass(/opacity-0/);
  });

  test('overflow button on the active row opens the same context menu as right-click', async () => {
    const sidebar = page.locator('.bg-surface-raised').first();
    const row = sidebar.locator('[role="button"]:has-text("TestProject")').first();
    await row.waitFor({ state: 'visible', timeout: 5000 });

    // Click the overflow button (testid from active row)
    const overflowButton = row.locator('[data-testid^="project-menu-"]');
    await overflowButton.click();

    const contextMenu = page.locator('.fixed.bg-surface-raised');
    await expect(contextMenu).toBeVisible();

    // Same items as right-click context menu
    await expect(contextMenu.locator('text=Rename')).toBeVisible();
    await expect(contextMenu.locator('text=Open in Explorer')).toBeVisible();
    await expect(contextMenu.locator('text=Project settings')).toBeVisible();
    await expect(contextMenu.locator('text=Delete')).toBeVisible();
  });
});

test.describe('Project Relocation', () => {
  test('settings General tab Move confirms and updates the project path', async () => {
    // The folder picker returns the destination PARENT (consume-once
    // override); the project folder keeps its name and moves into it.
    await page.evaluate(() => {
      (window as Record<string, unknown>).__mockFolderPath = '/mock/new-location';
    });

    // Relocation lives in Project Settings > General (the context-menu entry
    // was removed). Open it from the right-click menu.
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Project settings').click();
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });
    await page.getByRole('button', { name: 'General', exact: true }).click();
    await page.getByTestId('project-location-move').click();

    // Confirm dialog shows both the old and the computed new path. Scope to the
    // dialog's From/To lines: the General tab behind it also renders the old
    // path, so a bare getByText would match two elements.
    await expect(page.getByRole('heading', { name: 'Move Project Folder' })).toBeVisible();
    await expect(page.locator('p', { hasText: 'From:' })).toContainText('/mock/projects/TestProject');
    await expect(page.locator('p', { hasText: 'To:' })).toContainText('/mock/new-location/TestProject');

    await page.getByRole('button', { name: 'Move Folder', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Move Project Folder' })).toBeHidden();

    // Sidebar search matches project.path: the project must now be found by
    // the new location and no longer by the old one.
    const searchInput = page.locator('[data-testid="project-sidebar-search"]');
    await searchInput.fill('new-location');
    await expect(page.locator('[data-testid^="project-name-"]:text("TestProject")').first()).toBeVisible();
    await searchInput.fill('/mock/projects/');
    await expect(page.locator('[data-testid^="project-name-"]:text("TestProject")')).toHaveCount(0);
  });

  test('settings General tab shows the location and a Move button', async () => {
    await page.locator('[data-testid^="project-name-"]:text("TestProject")').first().click({ button: 'right' });
    await page.locator('.fixed.bg-surface-raised').locator('text=Project settings').click();
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 3000 });

    await page.getByRole('button', { name: 'General', exact: true }).click();

    await expect(page.getByTestId('project-location-path')).toHaveText('/mock/projects/TestProject');
    await expect(page.getByTestId('project-location-move')).toBeVisible();
  });

  test('missing-path push shows the Project Folder Not Found dialog', async () => {
    await page.evaluate(async () => {
      const projects = await window.electronAPI.projects.list();
      (window as unknown as {
        __mockFireProjectPathMissing?: (id: string) => void;
      }).__mockFireProjectPathMissing?.(projects[0].id);
    });

    await expect(page.getByRole('heading', { name: 'Project Folder Not Found' })).toBeVisible();
    await expect(page.getByTestId('project-path-missing-dialog')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Locate Folder...' })).toBeVisible();

    // Cancel dismisses without changing anything
    await page.locator('button:has-text("Cancel")').click();
    await expect(page.getByRole('heading', { name: 'Project Folder Not Found' })).toBeHidden();
  });

  test('Locate Folder toasts success only when the guarded re-open actually lands', async () => {
    // ProjectPathMissingDialog's handleLocate only calls openProject itself
    // when the missing-path project differs from the one already current
    // (relocateProject's own internal re-open only fires for the CURRENT
    // project) - so a second project has to be current to exercise that
    // guard branch at all.
    const testProjectId = await page.evaluate(async () => {
      const projects = await window.electronAPI.projects.list();
      return projects.find((p) => p.name === 'TestProject')?.id ?? null;
    });
    expect(testProjectId).not.toBeNull();
    await createProject(page, 'relocate-guard-landed-current');

    await page.evaluate((id) => {
      (window as unknown as { __mockFireProjectPathMissing: (projectId: string) => void })
        .__mockFireProjectPathMissing(id as string);
    }, testProjectId);
    await expect(page.getByRole('heading', { name: 'Project Folder Not Found' })).toBeVisible();

    await page.evaluate(() => {
      (window as Record<string, unknown>).__mockFolderPath = '/mock/relocate-guard-landed';
    });
    await page.getByRole('button', { name: 'Locate Folder...' }).click();

    const relocatedToast = page.locator('[data-testid="toast"]').filter({ hasText: 'Project relocated' });
    await expect(relocatedToast).toBeVisible({ timeout: 5000 });
    await expect(relocatedToast.getByTestId('toast-body')).toHaveText('"TestProject" now points at /mock/relocate-guard-landed.');
  });

  test('Locate Folder does not toast success when the guarded re-open fails', async () => {
    const testProjectId = await page.evaluate(async () => {
      const projects = await window.electronAPI.projects.list();
      return projects.find((p) => p.name === 'TestProject')?.id ?? null;
    });
    expect(testProjectId).not.toBeNull();
    await createProject(page, 'relocate-guard-failed-current');

    // Main can no longer resolve the guarded re-open. A generic failure (not
    // the path-missing/not-found sentinels) hits openProject's plain
    // 'failed' branch, which reports itself with a toast.
    await page.evaluate(() => {
      window.electronAPI.projects.open = async function () {
        throw new Error('Simulated reopen failure');
      };
    });

    await page.evaluate((id) => {
      (window as unknown as { __mockFireProjectPathMissing: (projectId: string) => void })
        .__mockFireProjectPathMissing(id as string);
    }, testProjectId);
    await expect(page.getByRole('heading', { name: 'Project Folder Not Found' })).toBeVisible();

    await page.evaluate(() => {
      (window as Record<string, unknown>).__mockFolderPath = '/mock/relocate-guard-failed';
    });
    await page.getByRole('button', { name: 'Locate Folder...' }).click();

    // Positive signal the guarded re-open actually ran and failed, rather
    // than the click doing nothing: openProject's own failure toast.
    const reopenFailedToast = page.locator('[data-testid="toast"]').filter({ hasText: "Couldn't open project" });
    await expect(reopenFailedToast).toBeVisible({ timeout: 5000 });
    await expect(reopenFailedToast.getByTestId('toast-body')).toHaveText('Simulated reopen failure.');

    // A one-shot count, not expect(...).toHaveCount(0): toasts auto-dismiss
    // after their configured duration, so a retrying assertion would keep
    // polling past that window and report "0" once the (wrongly shown)
    // success toast had already expired on its own, masking the bug this
    // test exists to catch.
    expect(await toastCountRightNow(page, 'Project relocated')).toBe(0);
    expect(await toastCountRightNow(page, 'now points at')).toBe(0);
  });
});
