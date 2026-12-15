/**
 * A terminal whose session runs on an SSH host never receives a path from this computer. The
 * pasted clipboard image (terminal-clipboard.ts) and a dropped file (useTerminalFileDrop.ts) go
 * through `terminalFilePlace(sessionId, ...)`, which has main copy the file to the host and
 * returns the HOST's path, and that path is what gets typed. A copy that fails types nothing and
 * says so in a toast. The local-session case (the local path is typed) is pinned in
 * terminal-image-paste-reference.spec.ts, which runs the same flow with no host answer.
 *
 * The mock answers `sessions.copyFileToHost` from `window.__mockHostFiles` (a function of the
 * local path), and records nothing itself, so the init script records each call.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { TERMINAL_TEXT_LAUNCH_ARGS, waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const PROJECT_ID = 'proj-host-file-place';
const TASK_ID = 'task-host-file-place';
const SESSION_ID = 'sess-host-file-place';
const LOCAL_CLIPBOARD_IMAGE = '/tmp/kangentic-clipboard/pasted-image-host.png';
const HOST_DIRECTORY = '/srv/host-work/.kangentic/uploads';

const preConfig = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Host File Place Test', path: '/mock/host-file-place',
      github_url: null, default_agent: 'claude', last_opened: ts, created_at: ts,
    });
    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (s, i) {
      var id = 'lane-hfp-' + i;
      laneIds[s.name] = id;
      state.swimlanes.push(Object.assign({}, s, { id: id, position: i, created_at: ts }));
    });
    state.sessions.push({
      id: '${SESSION_ID}', taskId: '${TASK_ID}', projectId: '${PROJECT_ID}', pid: 9999,
      status: 'running', shell: 'bash', cwd: '/mock/host-file-place', startedAt: ts, exitCode: null,
    });
    state.tasks.push({
      id: '${TASK_ID}', display_id: 1, title: 'Host File Place Task', description: 'd',
      swimlane_id: laneIds['Code Review'], position: 0, agent: 'claude', session_id: '${SESSION_ID}',
      worktree_path: null, branch_name: null, pr_number: null, pr_url: null, base_branch: null,
      archived_at: null, created_at: ts, updated_at: ts,
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
  try { navigator.clipboard.readText = function () { return Promise.resolve(''); }; } catch (e) {}
  window.__hostCopyCalls = [];
  window.__mockHostFiles = function (localPath) {
    window.__hostCopyCalls.push(localPath);
    return { path: '${HOST_DIRECTORY}/' + localPath.split('/').pop(), shellName: 'bash' };
  };
`;

async function launch(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true, args: TERMINAL_TEXT_LAUNCH_ARGS });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(preConfig);
  // The mock installs electronAPI after this runs, so the image read is set once the page is up.
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.evaluate((imagePath) => {
    window.electronAPI.clipboard.readImage = function () { return Promise.resolve(imagePath); };
  }, LOCAL_CLIPBOARD_IMAGE);
  return { browser, page };
}

async function openTaskTerminal(page: Page): Promise<void> {
  await page.locator('[data-swimlane-name="Code Review"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('[data-swimlane-name="Code Review"]').locator('text=Host File Place Task').first().click();
  const dialog = page.locator('[data-testid="task-detail-dialog"]');
  await dialog.waitFor({ state: 'visible', timeout: 5000 });
  await page.evaluate((sessionId) => {
    const stores = (window as unknown as {
      __zustandStores?: { session?: { getState: () => { markFirstOutput: (id: string) => void } } };
    }).__zustandStores;
    stores?.session?.getState().markFirstOutput(sessionId);
  }, SESSION_ID);
  const textarea = dialog.locator('.xterm-helper-textarea').first();
  await textarea.waitFor({ state: 'attached', timeout: 8000 });
  await textarea.focus();
}

async function dropFile(page: Page, name: string, type: string): Promise<void> {
  await page.evaluate(({ fileName, fileType }) => {
    window.electronAPI.webUtils.getPathForFile = function (file: File) { return '/mock/dropped/' + file.name; };
    const textarea = document.querySelector('.xterm-helper-textarea');
    const overlay = textarea?.closest('[data-testid="terminal-tab-container"]')?.querySelector('.z-20');
    if (!overlay) throw new Error('file-drop overlay not found');
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['fake-bytes'], fileName, { type: fileType }));
    overlay.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, { fileName: name, fileType: type });
}

async function writes(page: Page): Promise<string[]> {
  return page.evaluate(() => window.electronAPI.sessions.__writeCalls.map((call: { payload: string }) => call.payload));
}

async function resetWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.electronAPI.sessions.__writeCalls.length = 0;
    (window as unknown as { __hostCopyCalls: string[] }).__hostCopyCalls.length = 0;
  });
}

test.describe('Files for a terminal on an SSH host', () => {
  test('a pasted image and a dropped file type the host path, and a failed copy types nothing', async () => {
    const { browser, page } = await launch();
    try {
      await openTaskTerminal(page);

      await test.step('Ctrl+V types the host path of the clipboard image', async () => {
        await resetWrites(page);
        await page.keyboard.press('Control+v');
        await expect.poll(() => writes(page), { timeout: 3000 }).toEqual([`${HOST_DIRECTORY}/pasted-image-host.png`]);
        const copied = await page.evaluate(() => (window as unknown as { __hostCopyCalls: string[] }).__hostCopyCalls);
        expect(copied).toEqual([LOCAL_CLIPBOARD_IMAGE]);
      });

      await test.step('a dropped file types the host path, not the dropped path', async () => {
        await resetWrites(page);
        await dropFile(page, 'notes.txt', 'text/plain');
        await expect.poll(() => writes(page), { timeout: 3000 }).toEqual([`${HOST_DIRECTORY}/notes.txt`]);
        const copied = await page.evaluate(() => (window as unknown as { __hostCopyCalls: string[] }).__hostCopyCalls);
        expect(copied).toEqual(['/mock/dropped/notes.txt']);
      });

      await test.step('a copy that fails types nothing and a toast says so', async () => {
        await resetWrites(page);
        await page.evaluate(() => {
          (window as unknown as { __mockHostFiles: () => never }).__mockHostFiles = () => {
            throw new Error('The host is not connected.');
          };
        });
        await dropFile(page, 'late.txt', 'text/plain');
        await expect(page.getByTestId('toast-title').filter({ hasText: "Couldn't send the file to the host" })).toBeVisible({ timeout: 3000 });
        expect(await writes(page)).toEqual([]);
      });
    } finally {
      await browser.close();
    }
  });
});
