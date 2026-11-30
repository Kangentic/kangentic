/**
 * E2E coverage: a Browser pane whose page closes itself (`window.close()`).
 *
 * An agent drove a pane to a mail site's compose window, which closes itself
 * after Send (decision 49). Measured on Electron 45.4.1, the guest emits
 * `close` and `destroyed` in one tick, and the `<webview>` element is dead
 * from then on. It keeps
 * answering `getWebContentsId()` with the dead id. The pane stayed up on a
 * page that no longer existed, re-sent the dead id on every project switch,
 * and the agent's `open_pane` timed out waiting for a pane that would never
 * register. The hand-off also reopened the compose URL in an offscreen lane.
 *
 * The wiring only this tier has: a live guest really closing itself, the
 * guest's own `close` reaching main, and the `<webview>` DOM events reaching
 * the renderer. The unit tier pins the hand-off policy for `page-closed`, and
 * the UI tier pins the renderer's reaction against a stub element.
 *
 * Network-free: the pages are served from a loopback server the test owns.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from './shared-app';
import { createTask, getTaskIdByTitle } from './helpers';
import type { Session } from '../../src/shared/types';

const runId = Date.now();

const COMPOSE_PAGE = `<!doctype html><html><body>
<h1>Compose</h1><button id="send" onclick="window.close()">Send</button>
</body></html>`;
const HOME_PAGE = '<!doctype html><html><body><h1 id="home">Home</h1></body></html>';

async function startPageServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(request.url?.startsWith('/compose') ? COMPOSE_PAGE : HOME_PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function dragTaskToColumn(page: Page, taskTitle: string, targetColumn: string): Promise<void> {
  const card = page.locator('[data-testid="swimlane"]').locator(`text=${taskTitle}`).first();
  await card.waitFor({ state: 'visible', timeout: 5000 });
  const target = page.locator(`[data-swimlane-name="${targetColumn}"]`);
  await target.waitFor({ state: 'visible', timeout: 5000 });

  const cardBox = await card.boundingBox();
  const targetBox = await target.boundingBox();
  if (!cardBox || !targetBox) throw new Error('Could not get bounding boxes');

  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(cardBox.x + 10, cardBox.y, { steps: 3 });
  await page.waitForTimeout(100);
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 80, { steps: 15 });
  await page.waitForTimeout(200);
  // No settle wait after the drop. The caller polls for the session the move starts.
  await page.mouse.up();
}

async function runningSessionIdFor(page: Page, taskId: string): Promise<string> {
  let sessionId: string | null = null;
  await expect.poll(async () => {
    sessionId = await page.evaluate(async (id: string) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.find((session) => session.taskId === id && session.status === 'running')?.id ?? null;
    }, taskId);
    return sessionId;
  }, { timeout: 15000 }).not.toBeNull();
  if (!sessionId) throw new Error(`No running session for task ${taskId}`);
  return sessionId;
}

/** Connect as the task's own agent (`/mcp/<projectId>/<sessionId>`). */
async function connectAsSession(projectDir: string, sessionId: string): Promise<Client> {
  const configPath = path.join(projectDir, '.kangentic', 'mcp-config.json');
  await expect.poll(() => fs.existsSync(configPath), { timeout: 10000 }).toBe(true);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    mcpServers: { kangentic: { url: string; headers: Record<string, string> } };
  };
  const server = config.mcpServers.kangentic;
  const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/${sessionId}`), {
    requestInit: { headers: server.headers },
  });
  const client = new Client({ name: 'e2e-page-self-close', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return {
    isError: result.isError === true,
    text: content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' '),
  };
}

interface ListedPane {
  sessionId: string;
  taskId: string;
  kind: string;
  alive: boolean;
  webContentsId: number;
}

type CloseProbe = typeof globalThis & { __closedGuestIds?: number[] };

/** Record, in the main process, whether a guest emits `close`. */
async function watchGuestClose(app: ElectronApplication, webContentsId: number): Promise<void> {
  await app.evaluate(({ webContents }, guestId) => {
    const probe = globalThis as CloseProbe;
    const closed = (probe.__closedGuestIds ??= []);
    const guest = webContents.fromId(guestId);
    if (!guest) throw new Error(`no guest ${guestId}`);
    (guest as NodeJS.EventEmitter).on('close', () => closed.push(guestId));
  }, webContentsId);
}

async function guestState(app: ElectronApplication, webContentsId: number): Promise<{ gone: boolean; closed: boolean }> {
  return app.evaluate(({ webContents }, guestId) => {
    const guest = webContents.fromId(guestId);
    return {
      gone: !guest || guest.isDestroyed(),
      closed: ((globalThis as CloseProbe).__closedGuestIds ?? []).includes(guestId),
    };
  }, webContentsId);
}

async function panesFor(client: Client, taskId: string): Promise<ListedPane[]> {
  const listed = await callTool(client, 'kangentic_browser_list_panes', {});
  const payload = JSON.parse(listed.text) as { panes: ListedPane[] };
  return payload.panes.filter((pane) => pane.taskId === taskId);
}

test.describe('A Browser pane whose page closes itself', () => {
  test('closes like a tab, forgets the URL, and the next open_pane drives a live pane', async ({ sharedApp, freshProject }) => {
    const { page, tmpDir } = freshProject;
    const pageServer = await startPageServer();
    const title = `Self Close ${runId}`;
    await createTask(page, title, 'page closes itself');
    await dragTaskToColumn(page, title, 'Code Review');
    const taskId = await getTaskIdByTitle(page, title);
    const sessionId = await runningSessionIdFor(page, taskId);

    const client = await connectAsSession(tmpDir, sessionId);
    try {
      // The converse first: an ordinary unmount destroys the guest with no
      // `close`. Main reads `close` as the page ending itself, so an Electron
      // that emitted it here would forget the URL and skip the hand-off lane of
      // every pane that unmounts.
      const plain = await callTool(client, 'kangentic_browser_open_pane', {
        url: `${pageServer.origin}/`,
        purpose: 'for-user',
        reason: 'reading the home page',
      });
      expect(plain.isError, plain.text).toBe(false);
      const [plainPane] = await panesFor(client, taskId);
      await watchGuestClose(sharedApp.app, plainPane.webContentsId);
      const put = await callTool(client, 'kangentic_browser_close_pane', {});
      expect(put.isError, put.text).toBe(false);
      await expect.poll(async () => (await guestState(sharedApp.app, plainPane.webContentsId)).gone, { timeout: 10000 }).toBe(true);
      expect((await guestState(sharedApp.app, plainPane.webContentsId)).closed).toBe(false);

      const opened = await callTool(client, 'kangentic_browser_open_pane', {
        url: `${pageServer.origin}/compose?to=someone`,
        purpose: 'for-user',
        reason: 'sending a message',
      });
      expect(opened.isError, opened.text).toBe(false);
      const [composePane] = await panesFor(client, taskId);
      expect(composePane?.kind).toBe('pane');
      await watchGuestClose(sharedApp.app, composePane.webContentsId);

      // Send. The page calls window.close() from the click. The click's own
      // answer is not asserted, because the guest can be gone before the call
      // returns.
      await callTool(client, 'kangentic_browser_click', { selector: '#send' });
      // The probe sees this one, so its silence on the unmount above means something.
      await expect.poll(async () => (await guestState(sharedApp.app, composePane.webContentsId)).closed, { timeout: 10000 }).toBe(true);

      // Main retired the surface as a page that closed itself. That reason
      // stands up no lane (pinned in browser-lane-handoff.test.ts), so the
      // compose URL is never loaded again offscreen.
      await expect.poll(async () => {
        const drive = await callTool(client, 'kangentic_browser_query_dom', { sessionId: composePane.sessionId, selector: 'body' });
        return drive.text;
      }, { timeout: 10000 }).toContain('the page closed itself');

      // The pane closed like a tab, and the task's saved URL is forgotten.
      await page.locator('[data-testid="browser-webview"]').waitFor({ state: 'detached', timeout: 10000 });
      await expect.poll(
        () => page.evaluate(async (id: string) => (await window.electronAPI.browser.getUrls(id)).taskOverride, taskId),
        { timeout: 5000 },
      ).toBeNull();
      expect(await panesFor(client, taskId)).toEqual([]);

      // The next open mounts a fresh guest that registers as the task's pane,
      // and a drive call reaches it.
      const reopened = await callTool(client, 'kangentic_browser_open_pane', {
        url: `${pageServer.origin}/`,
        purpose: 'for-user',
        reason: 'checking the inbox',
      });
      expect(reopened.isError, reopened.text).toBe(false);
      const [livePane] = await panesFor(client, taskId);
      expect(livePane).toMatchObject({ kind: 'pane', alive: true });
      expect(livePane.sessionId).not.toBe(composePane.sessionId);
      const drive = await callTool(client, 'kangentic_browser_query_dom', { selector: '#home' });
      expect(drive.isError, drive.text).toBe(false);
      expect(drive.text).toContain('Home');
    } finally {
      await client.close();
      await pageServer.close();
    }
  });
});
