/**
 * UI tests for the writes a task makes from a window of its own (#1457), where
 * closing the window ends the page.
 *
 * In the app a write that closes its detail closes it first and then awaits. In
 * a task's own OS window that would drop a failure's toast with the page, and a
 * write that follows another await (a delete, after the session ends) might
 * never be sent. So the window stays until the write lands: a rejection leaves
 * it open with a toast, and a success closes it only once the write settled.
 *
 * The window is the page booted with the `task-detail` pop-out descriptor, and
 * "closed" is the mock's record of `window.close`, so the DOM outlives it here.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, toastCountRightNow } from './helpers';
import { PROJECT_ID, seedScript, byTestId, deleteCallCount, demoteCalls, moveProjectIds, sessionIdOf, type TaskSeed } from './monitor-writes-seed';

test.describe.configure({ mode: 'parallel' });

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const TASK_ID = 'task-own-window';
const TASK_TITLE = 'Task in its own window';
const LIVE_TASK: TaskSeed = { id: TASK_ID, displayId: 71, title: TASK_TITLE, lane: 'Executing', session: true, worktree: true };
const ARCHIVED_TASK: TaskSeed = {
  id: TASK_ID, displayId: 71, title: TASK_TITLE, lane: 'Done',
  session: true, sessionStatus: 'suspended', worktree: true, archived: true,
};

/** The writes a test holds, as `namespace.method` of the bridge. */
type HeldWrite = 'tasks.move' | 'tasks.delete' | 'tasks.unarchive' | 'backlog.demote' | 'sessions.kill';

interface HeldWindow {
  /** Writes that have been called and are waiting, by name. */
  __heldWrites?: Partial<Record<HeldWrite, (failure?: string) => void>>;
}

async function launchTaskWindow(
  task: TaskSeed,
  { skipDeleteConfirm = true }: { skipDeleteConfirm?: boolean } = {},
): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1200, height: 820 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    // By default Delete and Backlog run without their confirm, so each is one menu click.
    await page.addInitScript(seedScript({ tasks: [task], skipDeleteConfirm }));
    // The seed leaves an archived row in the task list; main keeps it in the archive.
    await page.addInitScript(`
      window.__mockPreConfigure(function (state) {
        for (var index = state.tasks.length - 1; index >= 0; index -= 1) {
          if (state.tasks[index].archived_at) state.archivedTasks.push(state.tasks.splice(index, 1)[0]);
        }
      });
    `);
    const params = { taskId: task.id, projectId: PROJECT_ID, taskDisplayId: task.displayId, taskTitle: task.title };
    await page.addInitScript(`window.electronAPI.popOut.descriptor = ${JSON.stringify({ kind: 'task-detail', params })};`);
    await gotoVite(page, VITE_URL);
    await byTestId(page, 'task-detail-dialog').waitFor({ state: 'visible', timeout: 15000 });
    return { browser, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Make the next call of a write wait until `releaseWrite` lets it run or rejects it. */
async function holdNextWrite(page: Page, write: HeldWrite): Promise<void> {
  await page.evaluate((name) => {
    const [namespace, method] = name.split('.');
    const bridge = (window as unknown as {
      electronAPI: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;
    }).electronAPI[namespace];
    const holder = window as unknown as HeldWindow;
    const original = bridge[method];
    bridge[method] = (...args: unknown[]) => {
      bridge[method] = original;
      return new Promise((resolve, reject) => {
        holder.__heldWrites = {
          ...holder.__heldWrites,
          [name]: (failure?: string) => {
            if (failure) reject(new Error(failure));
            else resolve(original(...args));
          },
        };
      });
    };
  }, write);
}

async function expectWriteHeld(page: Page, write: HeldWrite): Promise<void> {
  await expect.poll(() => page.evaluate(
    (name) => typeof (window as unknown as HeldWindow).__heldWrites?.[name] === 'function',
    write,
  )).toBe(true);
}

async function releaseWrite(page: Page, write: HeldWrite, failure?: string): Promise<void> {
  await page.evaluate(({ name, reason }) => {
    (window as unknown as HeldWindow).__heldWrites?.[name]?.(reason);
  }, { name: write, reason: failure });
}

/** How many times the window asked to close, as of now. */
function closeCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as {
    __mockWindowControls: { getCalls: () => string[] };
  }).__mockWindowControls.getCalls().filter((call) => call === 'close').length);
}

async function openActions(page: Page): Promise<void> {
  await byTestId(page, 'task-detail-dialog').getByRole('button', { name: 'Actions' }).click();
}

async function chooseMenuItem(page: Page, label: 'Archive' | 'Delete'): Promise<void> {
  await openActions(page);
  await page.getByRole('menu').getByText(label, { exact: true }).click();
}

async function sendToBacklog(page: Page): Promise<void> {
  await openActions(page);
  await byTestId(page, 'send-to-backlog-btn').click();
}

async function moveTo(page: Page, columnName: string): Promise<void> {
  await openActions(page);
  const menu = page.getByRole('menu');
  await menu.locator('button', { hasText: 'Move to' }).hover();
  await menu.locator('button', { hasText: columnName }).click();
}

/** A rejected write: its toast shows, no success is claimed, and the window stays. */
async function expectFailureKeepsWindow(page: Page, title: string, successTitle: string): Promise<void> {
  const failure = byTestId(page, 'toast').filter({ hasText: title });
  await expect(failure).toHaveCount(1);
  await expect(failure.getByTestId('toast-title')).toHaveText(title);
  expect(await toastCountRightNow(page, successTitle)).toBe(0);
  expect(await closeCount(page)).toBe(0);
  await expect(byTestId(page, 'task-detail-dialog')).toBeVisible();
}

test.describe('A write from a task\'s own window', () => {
  test('a rejected Move to, Archive, Send to Backlog or Delete leaves the window open with a toast', async () => {
    const { browser, page } = await launchTaskWindow(LIVE_TASK);
    try {
      await test.step('Move to', async () => {
        await holdNextWrite(page, 'tasks.move');
        await moveTo(page, 'Code Review');
        await expectWriteHeld(page, 'tasks.move');
        // The window stays through the write, so an open menu would take a second pick.
        await expect(page.getByRole('menu')).toHaveCount(0);
        await releaseWrite(page, 'tasks.move', 'move refused by the mock');
        await expectFailureKeepsWindow(page, 'Couldn\'t move task', 'Task moved');
        // The window's one toast: nothing else reported on the move.
        expect(await toastCountRightNow(page)).toBe(1);
      });

      await test.step('Archive', async () => {
        await holdNextWrite(page, 'tasks.move');
        await chooseMenuItem(page, 'Archive');
        await expectWriteHeld(page, 'tasks.move');
        expect(await closeCount(page)).toBe(0);
        await releaseWrite(page, 'tasks.move', 'archive refused by the mock');
        await expectFailureKeepsWindow(page, 'Couldn\'t archive task', 'Task archived');
      });

      await test.step('Send to Backlog', async () => {
        await holdNextWrite(page, 'backlog.demote');
        await sendToBacklog(page);
        await expectWriteHeld(page, 'backlog.demote');
        expect(await closeCount(page)).toBe(0);
        await releaseWrite(page, 'backlog.demote', 'demote refused by the mock');
        await expectFailureKeepsWindow(page, 'Couldn\'t send to backlog', 'Sent to backlog');
      });

      // Last: it ends the task's session before the delete is refused.
      await test.step('Delete', async () => {
        await holdNextWrite(page, 'tasks.delete');
        await chooseMenuItem(page, 'Delete');
        await expectWriteHeld(page, 'tasks.delete');
        expect(await closeCount(page)).toBe(0);
        await releaseWrite(page, 'tasks.delete', 'delete refused by the mock');
        await expectFailureKeepsWindow(page, 'Couldn\'t delete task', 'Task deleted');
      });
    } finally {
      await browser.close();
    }
  });

  test('Archive closes the window only once the move lands', async () => {
    const { browser, page } = await launchTaskWindow(LIVE_TASK);
    try {
      await holdNextWrite(page, 'tasks.move');
      await chooseMenuItem(page, 'Archive');
      await expectWriteHeld(page, 'tasks.move');
      expect(await closeCount(page)).toBe(0);

      await releaseWrite(page, 'tasks.move');
      await expect.poll(() => closeCount(page)).toBe(1);
      expect(await moveProjectIds(page)).toEqual([PROJECT_ID]);
    } finally {
      await browser.close();
    }
  });

  test('Send to Backlog closes the window only once the demote lands', async () => {
    const { browser, page } = await launchTaskWindow(LIVE_TASK);
    try {
      await holdNextWrite(page, 'backlog.demote');
      await sendToBacklog(page);
      await expectWriteHeld(page, 'backlog.demote');
      expect(await closeCount(page)).toBe(0);

      await releaseWrite(page, 'backlog.demote');
      await expect.poll(() => closeCount(page)).toBe(1);
      expect(await demoteCalls(page)).toEqual([{ taskId: TASK_ID, projectId: PROJECT_ID }]);
    } finally {
      await browser.close();
    }
  });

  test('a confirmed Delete puts its confirm away, ends the session, then closes the window once the delete lands', async () => {
    const { browser, page } = await launchTaskWindow(LIVE_TASK, { skipDeleteConfirm: false });
    try {
      // The window has read the task's session, so the delete has one to end first.
      await expect.poll(() => page.evaluate((sessionId) => {
        const stores = (window as unknown as {
          __zustandStores?: { session?: { getState: () => { sessions: Array<{ id: string; status: string }> } } };
        }).__zustandStores;
        return stores?.session?.getState().sessions.find((session) => session.id === sessionId)?.status;
      }, sessionIdOf(TASK_ID))).toBe('running');

      await holdNextWrite(page, 'sessions.kill');
      await holdNextWrite(page, 'tasks.delete');
      await chooseMenuItem(page, 'Delete');
      const confirm = page.locator('[data-base-dialog]').filter({ has: page.getByRole('heading', { name: 'Delete task' }) });
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
      await expectWriteHeld(page, 'sessions.kill');
      // The window stays through both writes, so a confirm left up would take a second Delete.
      await expect(confirm).toHaveCount(0);
      expect(await closeCount(page)).toBe(0);
      expect(await deleteCallCount(page, TASK_ID)).toBe(0);

      await releaseWrite(page, 'sessions.kill');
      await expectWriteHeld(page, 'tasks.delete');
      expect(await closeCount(page)).toBe(0);

      await releaseWrite(page, 'tasks.delete');
      await expect.poll(() => closeCount(page)).toBe(1);
      expect(await deleteCallCount(page, TASK_ID)).toBe(1);
    } finally {
      await browser.close();
    }
  });

  test('restoring an archived task keeps the window until the restore lands', async () => {
    const { browser, page } = await launchTaskWindow(ARCHIVED_TASK);
    try {
      await test.step('a rejected restore', async () => {
        await holdNextWrite(page, 'tasks.unarchive');
        await moveTo(page, 'Code Review');
        await expectWriteHeld(page, 'tasks.unarchive');
        expect(await closeCount(page)).toBe(0);
        await releaseWrite(page, 'tasks.unarchive', 'restore refused by the mock');
        // Main's rejection reaches this host as a failed move.
        await expectFailureKeepsWindow(page, 'Couldn\'t move task', 'Task moved');
        expect(await toastCountRightNow(page)).toBe(1);
      });

      await test.step('a restore that lands', async () => {
        await holdNextWrite(page, 'tasks.unarchive');
        await moveTo(page, 'Code Review');
        await expectWriteHeld(page, 'tasks.unarchive');
        expect(await closeCount(page)).toBe(0);
        await releaseWrite(page, 'tasks.unarchive');
        await expect.poll(() => closeCount(page)).toBe(1);
      });
    } finally {
      await browser.close();
    }
  });
});
