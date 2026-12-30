/**
 * Guards the cross-project isolation of the kangentic_browser_* family.
 *
 * The bug this exists to prevent: an agent in one project drove the Browser
 * pane belonging to a task in ANOTHER project, because `selectorFrom` built a
 * selector out of the agent's own arguments only and `resolveTarget` fell back
 * to "the single open pane" across a process-wide registry. Caller identity
 * (the `/mcp/<projectId>/<callerSessionId>` URL path) already existed and was
 * simply never handed to this tool family.
 *
 * The load-bearing case is the FIRST one: it enumerates the registered tools at
 * runtime and fails when a tool has no entry in MINIMAL_ARGS, so a newly added
 * browser tool cannot ship without a deliberate decision about its scoping. A
 * static scan over browser-tools.ts would drift; this cannot.
 *
 * withGuest is stubbed as a capturing spy so the selector each tool builds is
 * observable without any CDP, guest, or Electron involvement.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: () => null },
  app: { getPath: () => '/tmp', isPackaged: false },
}));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: {} }));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: vi.fn(() => null),
}));
vi.mock('../../src/main/search/search-core', () => ({ runSearchEverything: vi.fn() }));
vi.mock('../../src/main/diagnostics/process-metrics', () => ({ getProcessMetrics: vi.fn() }));
vi.mock('../../src/main/git/worktree-list', () => ({ enumerateWorktrees: vi.fn() }));
// Every tool is driven through a stubbed withGuest that returns a benign error
// envelope. The envelope shape is uniform across all 13 tools (a success
// payload is not: screenshots, DOM reads and clicks each shape their own), and
// what these tests assert is the SELECTOR withGuest was handed, not the body.
vi.mock('../../src/main/browser/browser-pane-driver', () => ({
  withGuest: vi.fn(async () => ({ ok: false, error: { kind: 'stubbed', detail: 'stubbed' } })),
  validateNavigationUrl: vi.fn((url: string) => ({ ok: true, url })),
}));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    list: vi.fn(() => []),
    listForProject: vi.fn(() => ({
      panes: [],
      otherProjectPaneCount: 0,
      unknownProjectPaneCount: 0,
    })),
  },
}));
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  clickAtCenterOfSelector: vi.fn(),
  dispatchMouseEvent: vi.fn(),
  dispatchKeyEvent: vi.fn(),
  dispatchKeypress: vi.fn(),
  dragFromTo: vi.fn(),
  getOuterHtml: vi.fn(),
  getBoundingBox: vi.fn(),
  getConsoleEntries: vi.fn(),
  getLayoutMetrics: vi.fn(),
  queryAllElements: vi.fn(),
  runtimeEvaluate: vi.fn(),
  typeText: vi.fn(),
}));
vi.mock('../../src/main/browser/cdp/screenshot', () => ({
  captureScreenshotWithBudget: vi.fn(),
  captureElementClip: vi.fn(),
}));
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildConfiguredMcpServer } from '../../src/main/agent/mcp-http-server';
import { withGuest } from '../../src/main/browser/browser-pane-driver';
import { browserPaneRegistry } from '../../src/main/browser/browser-pane-registry';
import type { TaskCounter } from '../../src/main/agent/mcp-http/handler-helpers';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import type { ResolvedBrowserAutomationConfig } from '../../src/main/browser/browser-automation-config';
import type {
  BrowserToolDependencies,
  BrowserSessionLookup,
} from '../../src/main/agent/mcp-http/browser-tools';
import type { ResolveTargetSelector } from '../../src/main/browser/browser-pane-registry';
import { commandTerminalBrowserOwner, designAgentBrowserOwner } from '../../src/shared/browser/browser-owner';

const CALLER_PROJECT = 'p1';

function makeResolver(): RequestResolver {
  return {
    setCallerTask: () => undefined,
    listProjects: () => [
      { id: CALLER_PROJECT, name: 'Alpha', path: '/p1', lastOpened: '2026-01-01T00:00:00.000Z', isActive: true },
    ],
    resolveProject: () => ({ error: 'unused in this test' }),
  } as unknown as RequestResolver;
}

const fakeTaskCounter: TaskCounter = { tryReserve: () => true, limit: () => 100 };

function automationConfig(): ResolvedBrowserAutomationConfig {
  return {
    enabled: true,
    allowInteraction: true,
    allowNavigation: true,
    allowEval: true,
    restrictNavigationToLocalhost: false,
  };
}

/**
 * Minimal valid arguments per tool, so every registered tool can actually be
 * invoked. `null` marks a tool that legitimately does not route a target
 * through withGuest here (see .claude/rules/browser-automation-driver.md):
 * `list_panes` is a pure registry read, `close_pane` mutates renderer pane
 * state and attaches no CDP, and `open_pane` refuses before any target
 * resolution when the caller has no task - which is the case in this harness,
 * so it never reaches the withGuest spy either. `open_pane`'s own scoping is
 * covered by tests/unit/browser-pane-opener.test.ts.
 *
 * `pop_out` and `dock` are `null` for the same reason as `open_pane`, and it is
 * the same guarantee rather than a weaker one: they take no target argument at
 * all, so the only task they can name is the caller's own, and both refuse with
 * `no-caller-task` before touching a window when there is none. Their scoping
 * is covered by tests/unit/browser-pane-detach.test.ts.
 */
const MINIMAL_ARGS: Record<string, Record<string, unknown> | null> = {
  kangentic_browser_list_panes: null,
  kangentic_browser_open_pane: null,
  kangentic_browser_close_pane: null,
  kangentic_browser_pop_out: null,
  kangentic_browser_dock: null,
  kangentic_browser_set_viewport: { width: 1920, height: 1080 },
  kangentic_browser_throttle: { cpuSlowdown: 4 },
  kangentic_browser_navigate: { url: 'http://localhost:1' },
  kangentic_browser_screenshot: {},
  kangentic_browser_screenshot_element: { selector: 'body' },
  kangentic_browser_query_dom: {},
  kangentic_browser_query_all: { selector: 'body' },
  kangentic_browser_bounding_box: { selector: 'body' },
  kangentic_browser_console: {},
  kangentic_browser_wait: { selector: 'body', timeoutMs: 1, intervalMs: 1 },
  kangentic_browser_click: {},
  kangentic_browser_type: { text: 'x' },
  kangentic_browser_keypress: { keys: 'Enter' },
  kangentic_browser_hover: { selector: 'body' },
  kangentic_browser_scroll: { deltaY: 100 },
  kangentic_browser_select_option: { selector: 'select', value: 'x' },
  kangentic_browser_drop_files: { selector: 'body', paths: ['/tmp/x.txt'] },
  kangentic_browser_history: { direction: 'back' },
  kangentic_browser_network: {},
  kangentic_browser_handle_dialog: { accept: true },
  kangentic_browser_drag: { fromSelector: 'a', toSelector: 'b' },
  kangentic_browser_eval: { expression: '1' },
};

async function connect(browser: BrowserToolDependencies) {
  const server = buildConfiguredMcpServer(
    makeResolver(),
    fakeTaskCounter,
    automationConfig,
    null,
    browser,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'scope-guard', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** The selector the most recent withGuest call was given. */
function lastSelector(): ResolveTargetSelector {
  const calls = vi.mocked(withGuest).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][0].selector;
}

describe('kangentic_browser_* caller scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(withGuest).mockImplementation(async () => ({
      ok: false,
      error: { kind: 'stubbed', detail: 'stubbed' },
    }));
    vi.mocked(browserPaneRegistry.list).mockReturnValue([]);
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [],
      otherProjectPaneCount: 0,
      unknownProjectPaneCount: 0,
    });
  });

  it('scopes EVERY registered driving tool to the caller project', async () => {
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    const { tools } = await client.listTools();
    const browserTools = tools.filter((tool) => tool.name.startsWith('kangentic_browser_'));
    expect(browserTools.length).toBeGreaterThan(0);

    for (const tool of browserTools) {
      // A new browser tool with no entry here fails the suite rather than
      // silently shipping unscoped. Add it to MINIMAL_ARGS deliberately.
      expect(
        Object.prototype.hasOwnProperty.call(MINIMAL_ARGS, tool.name),
        `${tool.name} has no MINIMAL_ARGS entry: decide its caller scoping before it ships`,
      ).toBe(true);
      const args = MINIMAL_ARGS[tool.name];
      if (args === null) continue; // no withGuest target here; see MINIMAL_ARGS
      vi.mocked(withGuest).mockClear();
      await client.callTool({ name: tool.name, arguments: args });
      expect(lastSelector().projectId, `${tool.name} did not scope its selector`).toBe(
        CALLER_PROJECT,
      );
    }
    await close();
  });

  it('exposes no `project` argument, so no tool can opt out of its scope', async () => {
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    const { tools } = await client.listTools();
    for (const tool of tools.filter((candidate) => candidate.name.startsWith('kangentic_browser_'))) {
      const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(Object.keys(properties), `${tool.name} must not take a project selector`).not.toContain(
        'project',
      );
    }
    await close();
  });

  // A user loses the agent's warning that a passkey sign-in fails with NotAllowedError, so it
  // retries a dead end instead of signing in another way.
  it('tells the agent about passkeys on the two tools that load a page', async () => {
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    const { tools } = await client.listTools();
    for (const name of ['kangentic_browser_open_pane', 'kangentic_browser_navigate']) {
      const description = tools.find((tool) => tool.name === name)?.description ?? '';
      expect(description, `${name} description`).toContain('passkey');
      expect(description, `${name} description`).toContain('NotAllowedError');
    }
    await close();
  });

  it('keeps the caller scope when an explicit taskId is passed', async () => {
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    await client.callTool({
      name: 'kangentic_browser_screenshot',
      arguments: { taskId: 'someone-elses-task' },
    });
    expect(lastSelector()).toMatchObject({
      projectId: CALLER_PROJECT,
      taskId: 'someone-elses-task',
    });
    await close();
  });

  it("threads the caller's own session and task into the selector", async () => {
    const sessions: BrowserSessionLookup = { getSessionTaskId: vi.fn(() => 'task-caller') };
    const { client, close } = await connect({
      projectId: CALLER_PROJECT,
      callerSessionId: 'sess-caller',
      sessions,
    });
    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
    expect(lastSelector()).toMatchObject({
      projectId: CALLER_PROJECT,
      callerSessionId: 'sess-caller',
      callerTaskId: 'task-caller',
    });
    await close();
  });

  it('resolves the caller task once per request, not once per tool call', async () => {
    const getSessionTaskId = vi.fn(() => 'task-caller');
    const { client, close } = await connect({
      projectId: CALLER_PROJECT,
      callerSessionId: 'sess-caller',
      sessions: { getSessionTaskId },
    });
    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
    await client.callTool({ name: 'kangentic_browser_console', arguments: {} });
    expect(getSessionTaskId).toHaveBeenCalledTimes(1);
    await close();
  });

  it('degrades rather than refusing when the caller has no session segment', async () => {
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    // The call still reaches the driver (no pre-resolution refusal) and simply
    // carries no caller preference, so resolution falls back to the single pane
    // open in this project.
    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
    expect(vi.mocked(withGuest)).toHaveBeenCalled();
    expect(lastSelector()).toMatchObject({ projectId: CALLER_PROJECT });
    expect(lastSelector().callerSessionId).toBeUndefined();
    expect(lastSelector().callerTaskId).toBeUndefined();
    await close();
  });

  it('degrades when the session lookup is unavailable but the URL segment is not', async () => {
    const { client, close } = await connect({
      projectId: CALLER_PROJECT,
      callerSessionId: 'sess-caller',
      sessions: null,
    });
    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
    expect(lastSelector().callerSessionId).toBe('sess-caller');
    expect(lastSelector().callerTaskId).toBeUndefined();
    await close();
  });

  it('lists only the caller project by default, and reports what it withheld', async () => {
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [{ sessionId: 'pane_aaaaaaaa', ownerSessionId: 'sess-a', taskId: 'task-1', projectId: CALLER_PROJECT, webContentsId: 11, url: 'http://localhost:4200', registeredAt: 0, kind: 'pane', handoff: false, alive: true, debuggerAttached: false }],
      otherProjectPaneCount: 2,
      unknownProjectPaneCount: 1,
    });
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    // buildServerInstructions reads the registry too, so clear that call before
    // asserting the tool itself never reaches the unscoped list().
    vi.mocked(browserPaneRegistry.list).mockClear();
    const result = await client.callTool({ name: 'kangentic_browser_list_panes', arguments: {} });
    const payload = result.structuredContent as {
      projectId: string;
      panes: { sessionId: string; sameProject: boolean; driveable: boolean }[];
      otherProjectPaneCount: number;
      unknownProjectPaneCount: number;
    };
    expect(payload.projectId).toBe(CALLER_PROJECT);
    expect(payload.panes.map((pane) => pane.sessionId)).toEqual(['pane_aaaaaaaa']);
    expect(payload.panes[0]).toMatchObject({ sameProject: true, driveable: true, ownerSessionId: 'sess-a', kind: 'pane' });
    expect(payload.otherProjectPaneCount).toBe(2);
    expect(payload.unknownProjectPaneCount).toBe(1);
    expect(vi.mocked(browserPaneRegistry.list)).not.toHaveBeenCalled();
    await close();
  });

  // A Command Terminal's session carries a synthetic task id. The selector must
  // carry the terminal's own owner key instead, or a bare drive would resolve
  // to a task that does not exist (or, before this, to the one task pane open).
  it("threads a Command Terminal caller's owner key, never its synthetic task id", async () => {
    const sessions: BrowserSessionLookup = {
      getSessionTaskId: vi.fn(() => 'synthetic-process-tag'),
      getCommandTerminalSlot: vi.fn(() => 'slot-2'),
    };
    const { client, close } = await connect({ projectId: CALLER_PROJECT, callerSessionId: 'sess-terminal', sessions });
    await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
    expect(lastSelector()).toMatchObject({
      projectId: CALLER_PROJECT,
      callerSessionId: 'sess-terminal',
      callerTaskId: commandTerminalBrowserOwner(CALLER_PROJECT, 'slot-2'),
    });
    await close();
  });

  it("names a Command Terminal's pane by the terminal's own name", async () => {
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [{ sessionId: 'pane_77777777', ownerSessionId: 'sess-terminal', taskId: commandTerminalBrowserOwner(CALLER_PROJECT, 'slot-2'), projectId: CALLER_PROJECT, webContentsId: 77, url: null, registeredAt: 0, kind: 'pane', alive: true, debuggerAttached: false, owner: 'command-terminal', commandTerminalSlot: 'slot-2' }],
      otherProjectPaneCount: 0,
      unknownProjectPaneCount: 0,
    } as never);
    const getCommandTerminalName = vi.fn(() => 'Verify checkout flow');
    const { client, close } = await connect({
      projectId: CALLER_PROJECT,
      sessions: { getSessionTaskId: () => undefined, getCommandTerminalName },
    });
    const result = await client.callTool({ name: 'kangentic_browser_list_panes', arguments: {} });
    const payload = result.structuredContent as { panes: { commandTerminalName: string | null; owner: string }[] };
    expect(payload.panes[0]).toMatchObject({ owner: 'command-terminal', commandTerminalName: 'Verify checkout flow' });
    expect(getCommandTerminalName).toHaveBeenCalledWith(CALLER_PROJECT, 'slot-2');
    await close();
  });

  /**
   * A task's Design agent has a hidden page of its own (#1517). Its calls carry
   * its own owner key, and the listing keeps its page and everyone else's apart.
   */
  describe("a Design agent's hidden page", () => {
    const DESIGNER = designAgentBrowserOwner('task-1');
    const taskPane = { sessionId: 'pane_aaaaaaaa', ownerSessionId: 'sess-a', taskId: 'task-1', projectId: CALLER_PROJECT, webContentsId: 11, url: 'http://localhost:4200', registeredAt: 0, kind: 'pane', handoff: false, alive: true, debuggerAttached: false };
    const designerPage = { sessionId: 'lane_dddddddd', ownerSessionId: 'sess-design', taskId: DESIGNER, projectId: CALLER_PROJECT, webContentsId: 66, url: 'http://127.0.0.1:7123/', registeredAt: 0, kind: 'lane', handoff: false, alive: true, debuggerAttached: false, owner: 'design-agent' };
    const designerSessions: BrowserSessionLookup = {
      // A Design agent's own row carries a made-up task id of its own.
      getSessionTaskId: () => 'design-own-task-id',
      getDesignAgentFor: () => 'task-1',
    };

    beforeEach(() => {
      vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
        panes: [taskPane, designerPage],
        otherProjectPaneCount: 0,
        unknownProjectPaneCount: 0,
      } as never);
    });

    async function listedBy(browser: BrowserToolDependencies) {
      const { client, close } = await connect(browser);
      const result = await client.callTool({ name: 'kangentic_browser_list_panes', arguments: {} });
      await close();
      return (result.structuredContent as { panes: { sessionId: string; driveable: boolean }[] }).panes;
    }

    it("threads the Designer's own owner key, never the task it designs for", async () => {
      // Red before: this was 'task-1', so a bare drive resolved to the task's pane.
      const { client, close } = await connect({ projectId: CALLER_PROJECT, callerSessionId: 'sess-design', sessions: designerSessions });
      await client.callTool({ name: 'kangentic_browser_screenshot', arguments: {} });
      expect(lastSelector()).toMatchObject({ callerSessionId: 'sess-design', callerTaskId: DESIGNER });
      await close();
    });

    it('sends the hidden-page instructions to the Designer and not to the task agent', async () => {
      async function instructionsFor(browser: BrowserToolDependencies) {
        const { client, close } = await connect(browser);
        const instructions = client.getInstructions();
        await close();
        return instructions;
      }

      const forDesigner = await instructionsFor({ projectId: CALLER_PROJECT, callerSessionId: 'sess-design', sessions: designerSessions });
      const forTaskAgent = await instructionsFor({ projectId: CALLER_PROJECT, callerSessionId: 'sess-a', sessions: { getSessionTaskId: () => 'task-1' } });

      expect(forDesigner).toContain('YOUR BROWSER IS A HIDDEN PAGE');
      expect(forTaskAgent).toContain('OPEN THE PANE');
      expect(forTaskAgent).not.toContain('YOUR BROWSER IS A HIDDEN PAGE');
    });

    it("never lists the page to the task's own agent, or to a connection with no session", async () => {
      const forTaskAgent = await listedBy({ projectId: CALLER_PROJECT, callerSessionId: 'sess-a', sessions: { getSessionTaskId: () => 'task-1' } });
      const forNoSession = await listedBy({ projectId: CALLER_PROJECT });

      expect(forTaskAgent).toEqual([expect.objectContaining({ sessionId: 'pane_aaaaaaaa', driveable: true })]);
      expect(forNoSession.map((pane) => pane.sessionId)).toEqual(['pane_aaaaaaaa']);
    });

    it("never lists the page to the task's agent when it asks for other projects too", async () => {
      // This branch reads every registered surface, so the tool's own filter is all that hides the page.
      vi.mocked(browserPaneRegistry.list).mockReturnValue([taskPane, designerPage] as never);
      const { client, close } = await connect({ projectId: CALLER_PROJECT, callerSessionId: 'sess-a', sessions: { getSessionTaskId: () => 'task-1' } });

      const result = await client.callTool({ name: 'kangentic_browser_list_panes', arguments: { includeOtherProjects: true } });

      const { panes } = result.structuredContent as { panes: { sessionId: string }[] };
      expect(panes.map((pane) => pane.sessionId)).toEqual(['pane_aaaaaaaa']);
      await close();
    });

    it("lists the Designer its own page as the only one it can drive", async () => {
      const panes = await listedBy({ projectId: CALLER_PROJECT, callerSessionId: 'sess-design', sessions: designerSessions });

      expect(panes).toEqual([
        expect.objectContaining({ sessionId: 'pane_aaaaaaaa', driveable: false }),
        expect.objectContaining({ sessionId: 'lane_dddddddd', driveable: true }),
      ]);
    });

    it("never lists another task's Designer page to this task's Designer", async () => {
      vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
        panes: [{ ...designerPage, sessionId: 'lane_eeeeeeee', taskId: designAgentBrowserOwner('task-2') }],
        otherProjectPaneCount: 0,
        unknownProjectPaneCount: 0,
      } as never);

      expect(await listedBy({ projectId: CALLER_PROJECT, callerSessionId: 'sess-design', sessions: designerSessions })).toEqual([]);
    });
  });

  it('lists other projects on request, tagged as not driveable', async () => {
    vi.mocked(browserPaneRegistry.list).mockReturnValue([
      { sessionId: 'pane_aaaaaaaa', ownerSessionId: 'sess-a', taskId: 'task-1', projectId: CALLER_PROJECT, webContentsId: 11, url: null, registeredAt: 0, kind: 'pane', handoff: false, alive: true, debuggerAttached: false },
      { sessionId: 'pane_cccccccc', ownerSessionId: 'sess-c', taskId: 'task-3', projectId: 'p2', webContentsId: 33, url: null, registeredAt: 0, kind: 'pane', handoff: false, alive: true, debuggerAttached: false },
    ]);
    const { client, close } = await connect({ projectId: CALLER_PROJECT });
    const result = await client.callTool({
      name: 'kangentic_browser_list_panes',
      arguments: { includeOtherProjects: true },
    });
    const payload = result.structuredContent as {
      panes: { sessionId: string; sameProject: boolean; driveable: boolean }[];
    };
    expect(payload.panes.map((pane) => pane.sessionId)).toEqual(['pane_aaaaaaaa', 'pane_cccccccc']);
    expect(payload.panes[1]).toMatchObject({ sameProject: false, driveable: false });
    await close();
  });
});
