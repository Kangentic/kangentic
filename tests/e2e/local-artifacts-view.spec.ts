/**
 * E2E coverage: an agent saves a canvas through MCP, and the task window's
 * Artifacts view shows it; a note sent from the view reaches the agent's PTY,
 * and the agent's next save moves the view to v2 (#1370).
 *
 * The wiring only this tier has, all of it at once: `kangentic_artifact_save`
 * called over the app's real MCP server as the task's own agent (no taskId, so
 * the caller segment names the task), the `ARTIFACTS_CHANGED` push to an open
 * view, and a real `<webview>` guest on the real loopback server. The server's
 * policies, the built viewer page and its sandboxed board frame only meet in a
 * real Chromium: `artifact-server.test.ts` reads the headers as strings, and
 * `artifact-viewer-page.spec.ts` answers the viewer from routed fixtures.
 *
 * The board is read from main through `WebFrameMain`, since its frame has an
 * opaque origin. The test never calls `__kngViewer.show()` or `next()`: a
 * second poll answers the product's own with nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from './shared-app';
import { createTask, getSwimlaneIds, getTaskIdByTitle, moveTaskIpc, waitForTaskScrollback } from './helpers';
import { ARTIFACT_VIEWER_PARTITION } from '../../src/shared/artifacts/artifact-viewer-protocol';
import type { Session } from '../../src/shared/types';

const runId = Date.now();
const BOARD_FILE = 'boards/pricing.html';
/** Far past the height a board starts at, so only the board's own report reaches it. */
const BOARD_CONTENT_HEIGHT = 1600;

function writeCanvas(folder: string, heading: string): void {
  fs.mkdirSync(path.join(folder, 'boards'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'canvas.json'), JSON.stringify({ boards: [{ file: BOARD_FILE, title: 'Pricing', width: 800 }] }));
  fs.writeFileSync(
    path.join(folder, BOARD_FILE),
    `<!doctype html><html><body style="margin:0"><h1>${heading}</h1><div style="height:${BOARD_CONTENT_HEIGHT}px"></div></body></html>`,
  );
}

async function runningSessionIdFor(page: Page, taskId: string): Promise<string> {
  let sessionId: string | null = null;
  await expect.poll(async () => {
    sessionId = await page.evaluate(async (id: string) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.find((session) => session.taskId === id && session.status === 'running')?.id ?? null;
    }, taskId);
    return sessionId;
  }, { timeout: 15_000 }).not.toBeNull();
  if (!sessionId) throw new Error(`No running session for task ${taskId}`);
  return sessionId;
}

/** Connect as the task's own agent, whose URL names its session (`/mcp/<projectId>/<sessionId>`). */
async function connectAsSession(projectDir: string, sessionId: string): Promise<Client> {
  const configPath = path.join(projectDir, '.kangentic', 'mcp-config.json');
  await expect.poll(() => fs.existsSync(configPath), { timeout: 10_000 }).toBe(true);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    mcpServers: { kangentic: { url: string; headers: Record<string, string> } };
  };
  const server = config.mcpServers.kangentic;
  const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/${sessionId}`), {
    requestInit: { headers: server.headers },
  });
  const client = new Client({ name: 'e2e-local-artifacts', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

interface DrawnBoard {
  /** The version folder the board's frame was loaded from. */
  version: string;
  heading: string;
  /** The height the viewer gave the frame, in pixels. */
  frameHeight: number;
}

/**
 * The canvas's one board as the viewer's guest draws it, or null while it is not up. It reads the
 * board the viewer has mounted, never the version before it that the viewer keeps drawn
 * (`data-leaving`) until the next one has loaded, which a first-URL match could return.
 */
async function drawnBoard(electronApp: ElectronApplication): Promise<DrawnBoard | null> {
  return electronApp.evaluate(async ({ webContents, session }, { partition, boardFile }) => {
    const viewerSession = session.fromPartition(partition);
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview' && contents.session === viewerSession);
    if (!guest) return null;
    try {
      const mountedUrl: string | null = await guest.mainFrame.executeJavaScript('document.querySelector(".board:not([data-leaving]) iframe")?.src ?? null');
      if (!mountedUrl || !mountedUrl.endsWith(`/${boardFile}`)) return null;
      const frame = guest.mainFrame.framesInSubtree.find((candidate) => candidate.url === mountedUrl);
      if (!frame) return null;
      const heading: string = await frame.executeJavaScript('document.querySelector("h1")?.textContent ?? ""');
      const height: string = await guest.mainFrame.executeJavaScript('document.querySelector(".board iframe")?.style.height ?? ""');
      const segments = new URL(frame.url).pathname.split('/');
      // The segment is `v<N>.<revision>`: a save in the same turn replaces v<N> under a new revision.
      return { version: segments[3].split('.')[0], heading, frameHeight: Number.parseFloat(height) };
    } catch {
      // The frame went away under the read, as a load replaces it. The poll asks again.
      return null;
    }
  }, { partition: ARTIFACT_VIEWER_PARTITION, boardFile: BOARD_FILE });
}

/** What the viewer's guests hold, for a failure message: each guest's load state and every board frame with whether it is the version being left. */
async function viewerGuestsReport(electronApp: ElectronApplication): Promise<string> {
  return electronApp.evaluate(async ({ webContents, session }, { partition }) => {
    const viewerSession = session.fromPartition(partition);
    const guests = webContents.getAllWebContents().filter((contents) => contents.getType() === 'webview' && contents.session === viewerSession);
    const reports: string[] = [];
    for (const guest of guests) {
      try {
        const report: string = await guest.mainFrame.executeJavaScript(
          'JSON.stringify({ state: document.documentElement.dataset.viewerState ?? null, boards: [...document.querySelectorAll(".board iframe")].map((frame) => ({ src: frame.src, leaving: frame.closest(".board")?.hasAttribute("data-leaving") ?? false })) })',
        );
        reports.push(report);
      } catch (error) {
        reports.push(`unreadable: ${String(error)}`);
      }
    }
    return `${guests.length} guest(s): ${reports.join(' | ')}`;
  }, { partition: ARTIFACT_VIEWER_PARTITION });
}

test.describe('Local artifacts', () => {
  test('a canvas an agent saves shows in the open Artifacts view as v1, and a note brings v2', async ({ freshProject, sharedApp }) => {
    const { page, tmpDir } = freshProject;
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-e2e-artifact-'));
    let client: Client | null = null;
    try {
      const title = `Local Artifacts ${runId}`;
      await createTask(page, title, 'saves a canvas');
      const taskId = await getTaskIdByTitle(page, title);
      const swimlanes = await getSwimlaneIds(page);
      await moveTaskIpc(page, taskId, swimlanes.planning);
      const sessionId = await runningSessionIdFor(page, taskId);

      // The view is opened before anything is saved, so the canvas can only arrive on the push.
      await page.locator('[data-testid="swimlane"]').locator(`text=${title}`).first().click();
      const dialog = page.locator('[data-testid="task-detail-dialog"]');
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      // A narrow header folds the Artifacts button into the menu, so the window takes the full width.
      await dialog.locator('[data-testid="task-detail-maximize"]').click();
      await dialog.locator('[data-testid="artifacts-view-toggle"]').click();
      await expect(dialog.locator('[data-testid="artifacts-view-empty"]')).toBeVisible();

      client = await connectAsSession(tmpDir, sessionId);
      writeCanvas(sourceDir, 'First draft');
      const result = await client.callTool({ name: 'kangentic_artifact_save', arguments: { path: sourceDir, name: 'Pricing canvas' } });
      expect(result.isError === true, JSON.stringify(result.content)).toBe(false);

      // The open view follows the save into the new canvas, with no card to click.
      await expect(dialog.locator('[data-testid="artifacts-view-name"]')).toContainText('Pricing canvas');
      await expect(dialog.locator('[data-testid="artifact-version-chip"]')).toContainText('v1');
      // The first-run card dims the view until it is dismissed.
      await dialog.locator('[data-testid="artifacts-intro-dismiss"]').click();
      await expect(dialog.locator('[data-testid="artifacts-intro"]')).toHaveCount(0);
      // The board's text and the height it reported, read from the guest's own frames.
      await expect.poll(async () => {
        const board = await drawnBoard(sharedApp.app);
        return board && { version: board.version, heading: board.heading, grown: board.frameHeight >= BOARD_CONTENT_HEIGHT };
      }, { timeout: 15_000, intervals: [100, 250, 500] }).toEqual({ version: 'v1', heading: 'First draft', grown: true });
      await expect(dialog.locator('[data-testid="artifact-viewer-failure"]')).toHaveCount(0);

      // A note sent from the view reaches the task's own agent through its PTY, which echoes it.
      const note = `Make the header blue ${runId}`;
      const field = dialog.locator('[data-testid="artifact-notes-input"]');
      await field.fill(note);
      await field.press('Control+Enter');
      await expect(field).toHaveValue('');
      const saved = JSON.stringify(result.content).match(/artifact ([A-Za-z0-9_-]+)\)/);
      expect(saved, JSON.stringify(result.content)).not.toBeNull();
      // The field clears at the press. Main has taken the send once it kept the note for the next version.
      const recordPath = path.join(tmpDir, '.kangentic', 'artifacts', taskId, saved?.[1] ?? '', 'artifact.json');
      await expect.poll(() => fs.readFileSync(recordPath, 'utf8'), { timeout: 15_000 }).toContain(note);
      // The mock agent may still be starting. ConPTY does not echo pasted text into scrollback
      // (as browser-send-roundtrip.spec.ts notes).
      if (process.platform !== 'win32') await waitForTaskScrollback(page, taskId, note, 30_000);

      // The agent answers with its next save, and the open view moves to v2 on the push.
      writeCanvas(sourceDir, 'Second draft');
      const second = await client.callTool({ name: 'kangentic_artifact_save', arguments: { path: sourceDir, artifactId: saved?.[1] } });
      expect(second.isError === true, JSON.stringify(second.content)).toBe(false);
      // The version chip is no evidence the canvas moved: after the note reaches a running agent it
      // reads "v2" for the build in progress, before any v2 exists. The board the guest has mounted is.
      try {
        await expect.poll(async () => {
          const board = await drawnBoard(sharedApp.app);
          return board && { version: board.version, heading: board.heading };
        }, { timeout: 15_000, intervals: [100, 250, 500] }).toEqual({ version: 'v2', heading: 'Second draft' });
      } catch (error) {
        // Name what the view held, so a stuck canvas says whether the show failed or never ran.
        const failureStrip = await dialog.locator('[data-testid="artifact-viewer-failure"]').allTextContents();
        const chip = await dialog.locator('[data-testid="artifact-version-chip"]').textContent();
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nchip: ${chip}\nfailure strip: ${JSON.stringify(failureStrip)}\nviewer: ${await viewerGuestsReport(sharedApp.app)}`);
      }
      await expect(dialog.locator('[data-testid="artifact-viewer-failure"]')).toHaveCount(0);
    } finally {
      await client?.close();
      fs.rmSync(sourceDir, { recursive: true, force: true });
    }
  });
});
