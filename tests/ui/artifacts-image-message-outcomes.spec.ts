/**
 * What the Artifacts view does with the images of a message once main has answered, and when it
 * takes one in (ArtifactsView `reportSendOutcome`, `idsTaken`, `onImages`).
 *
 * artifacts-view.spec.ts ("images: a paste or a drop ...") pins that a paste or a drop makes a row,
 * that a held send with every image unsent keeps both rows and that a plain send clears them. This
 * pins the rest: a send that carried only some images keeps exactly the others and says so, a held
 * send says what waits, a send that went whole clears the rows and says nothing about images, and
 * an eleventh image is refused with a toast. What a user loses: an image dropped from the message
 * box that never reached the agent, or a message box that silently ignores a paste.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, toastCountRightNow } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'proj-artifacts-images';

const ARTIFACT = {
  id: 'art-img', taskId: 'task-img', name: 'Pricing page', kind: 'canvas', original: null,
  versions: [{ number: 1, savedAt: '2026-12-01T10:00:00.000Z', bytes: 2048 }],
  nextVersion: 2, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
};

const preConfig = `
  window.__mockLocalArtifacts = ${JSON.stringify({ 'task-img': [ARTIFACT] })};
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    state.projects.push({
      id: '${PROJECT_ID}', name: 'Artifact Images', path: '/mock/artifact-images', github_url: null,
      default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
    });
    var laneIds = {};
    state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
      var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
      laneIds[lane.name] = id;
      state.swimlanes.push(Object.assign({}, lane, { id: id, position: index, created_at: timestamp }));
    });
    state.sessions.push({
      id: 'sess-img', taskId: 'task-img', projectId: '${PROJECT_ID}', pid: 9300, status: 'running',
      shell: 'bash', cwd: '/mock/artifact-images', startedAt: timestamp, exitCode: null,
    });
    state.tasks.push({
      id: 'task-img', display_id: 1, title: 'Image task', description: '',
      swimlane_id: laneIds['Planning'], position: 0, agent: 'claude', session_id: 'sess-img',
      worktree_path: null, branch_name: null, base_branch: 'main', archived_at: null,
      created_at: timestamp, updated_at: timestamp, pr_number: null, pr_url: null, artifacts: [],
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

const browsers: Browser[] = [];

test.afterEach(async () => {
  while (browsers.length > 0) await browsers.pop()?.close();
});

interface SentInput { images: Array<{ number: number }>; notes: Array<{ number: number; text: string }> }

test.describe('Artifacts view image messages', () => {
  test('a send keeps exactly the images main could not carry and says so, and the eleventh image is refused', async () => {
    test.setTimeout(60_000);
    await waitForViteReady(VITE_URL);
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const page: Page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(preConfig);
    await gotoVite(page, VITE_URL);
    await page.waitForSelector('text=Kangentic', { timeout: 15000 });
    await page.locator('[data-task-id="task-img"]').getByText('Image task').first().click();
    await page.getByTestId('task-detail-dialog').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('artifacts-view-toggle').click();
    await page.getByTestId('artifacts-view-card').first().click();

    const field = page.getByTestId('artifact-notes-input');
    const notes = page.getByTestId('artifact-note');
    const toastTitle = (text: string) => page.getByTestId('toast-title').filter({ hasText: text });
    const sends = () => page.evaluate(() => ((window as unknown as { __mockArtifactSends?: Array<{ input: unknown }> }).__mockArtifactSends ?? []).map((entry) => entry.input as SentInput));
    const answerWith = (result: unknown) => page.evaluate((answer) => {
      (window as unknown as { __mockArtifactSendResult: unknown }).__mockArtifactSendResult = answer;
    }, result);
    const pasteImage = (type: string) => page.evaluate(async (mediaType) => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 300;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob as Blob], 'shot', { type: mediaType }));
      document.querySelector('[data-testid="artifact-notes-input"]')?.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
      );
    }, type);

    await test.step('a send that took only image 2 keeps images 1 and 3, renumbered, and says so', async () => {
      for (let count = 1; count <= 3; count += 1) {
        await pasteImage('image/png');
        await expect(notes).toHaveCount(count);
      }
      await answerWith({ outcome: 'sent', sessionId: 'session-1', imagesNotSent: [1, 3] });
      await field.click();
      await field.press('Enter');
      await expect.poll(async () => (await sends()).length).toBe(1);
      expect((await sends())[0].images.map((image) => image.number)).toEqual([1, 2, 3]);
      await expect(toastTitle("Couldn't send 2 images")).toBeVisible();
      await expect(page.getByText('Still in the message box to send again.')).toBeVisible();
      await expect(notes).toHaveCount(2);
      await expect(notes.nth(0)).toContainText('Image 1');
      await expect(notes.nth(1)).toContainText('Image 2');
    });

    await test.step('a held send keeps the images it could not carry and says they wait', async () => {
      await answerWith({ outcome: 'held', sessionId: null, imagesNotSent: [1, 2] });
      await field.click();
      await field.press('Enter');
      await expect.poll(async () => (await sends()).length).toBe(2);
      expect((await sends())[1].images.map((image) => image.number)).toEqual([1, 2]);
      await expect(toastTitle('Held for the next agent')).toBeVisible();
      await expect(page.getByText('Your images wait in the message box until an agent runs.')).toBeVisible();
      await expect(notes).toHaveCount(2);
    });

    await test.step('a send that went whole clears every row and raises no image toast', async () => {
      await answerWith({ outcome: 'sent', sessionId: 'session-1' });
      await field.click();
      await field.press('Enter');
      await expect.poll(async () => (await sends()).length).toBe(3);
      await expect(notes).toHaveCount(0);
      expect(await toastCountRightNow(page, "Couldn't send 1 image")).toBe(0);
    });

    await test.step('an eleventh image adds no row and a toast names the limit', async () => {
      for (let count = 1; count <= 10; count += 1) {
        await pasteImage('image/png');
        await expect(notes).toHaveCount(count);
      }
      await pasteImage('image/png');
      await expect(toastTitle("Couldn't add 1 image")).toBeVisible();
      await expect(page.getByText('A message takes up to 10 images that can be read.')).toBeVisible();
      await expect(notes).toHaveCount(10);
    });
  });
});
