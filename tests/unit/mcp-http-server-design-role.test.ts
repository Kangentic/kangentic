/**
 * Task #1449: `resolveSteering` in src/main/agent/mcp-http-server.ts reads the caller's design
 * role (the session is a Design agent's, and the project has one set) and hands it to the
 * artifact and send tool registrations. `designRoleOf` and each tool's wording are pinned
 * elsewhere (design-roles.test.ts, mcp-steering-tools.test.ts); these cover the wiring between
 * them through a real server launch: what an agent's `tools/list` says for each role.
 *
 * Heavy leaf modules are stubbed as in mcp-http-server-steering-lifecycle.test.ts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import { noDesignAgent, fakeDesignAgent } from './helpers/design-agent-gateway';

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
vi.mock('../../src/main/browser/browser-pane-driver', () => ({
  withGuest: vi.fn(),
  validateNavigationUrl: vi.fn(),
}));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: { list: () => [] },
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

import { startMcpHttpServer, type McpHttpServerHandle, type McpSteeringContext } from '../../src/main/agent/mcp-http-server';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { ORCHESTRATOR_SAVE_DESCRIPTION, sendAgentParameter, sendDescriptionLead } from '../../src/main/artifacts/design-roles';
import type { DesignAgentGateway } from '../../src/main/artifacts/design-agent-send';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { CommandContext } from '../../src/main/agent/commands/types';

const DESIGN_AGENT_SESSION = 'design-agent-session';
const TASK_AGENT_SESSION = 'task-agent-session';

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { description?: string }> };
}

function makeResolver(): RequestResolver {
  return new RequestResolver({
    ipcContext: { projectRepo: { list: () => [] } } as unknown as IpcContext,
    defaultContext: {} as unknown as CommandContext,
    defaultProjectId: 'proj-1',
    defaultProjectName: 'Test Project',
  });
}

function makeSteeringContext(designAgent: DesignAgentGateway): McpSteeringContext {
  return {
    sessionManager: {
      markBackgroundShellsAsServices: vi.fn(() => []),
      reportsBackgroundCommands: vi.fn(() => true),
      isWritable: () => false,
      getActivityCache: () => ({}),
      findLiveSessionByTaskId: () => undefined,
      getSessionTaskId: () => undefined,
      getSessionProjectId: () => undefined,
      // Only the Design agent's own session names a task it draws for.
      getDesignAgentFor: (sessionId: string) => (sessionId === DESIGN_AGENT_SESSION ? 'task-1' : undefined),
      on() { return this; },
      off() { return this; },
    } as unknown as McpSteeringContext['sessionManager'],
    terminalSubmit: { submitContent: vi.fn(() => Promise.resolve()) },
    designAgent,
  };
}

function postJsonRpc(port: number, pathname: string, token: string): Promise<{ tools: ListedTool[] }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'X-Kangentic-Token': token,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { result?: { tools?: ListedTool[] } };
          resolve({ tools: body.result?.tools ?? [] });
        });
      },
    );
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}

describe('startMcpHttpServer - design role wiring (#1449)', () => {
  let handle: McpHttpServerHandle | undefined;

  afterEach(() => {
    handle?.close();
    handle = undefined;
  });

  /** What the caller on `sessionId` reads of the save tool and the send tool, in a project with or without a Design agent. */
  async function readTools(designAgent: DesignAgentGateway, sessionId: string) {
    const resolver = makeResolver();
    const steeringContext = makeSteeringContext(designAgent);
    handle = await startMcpHttpServer(
      (projectId) => (projectId === 'proj-1' ? resolver : null),
      () => ({ enabled: false, allowInteraction: false, allowNavigation: false, allowEval: false, restrictNavigationToLocalhost: false }),
      { bindAddress: '127.0.0.1' },
      () => steeringContext,
    );
    const { tools } = await postJsonRpc(Number(new URL(handle.baseUrl).port), `/mcp/proj-1/${sessionId}`, handle.token);
    const save = tools.find((tool) => tool.name === 'kangentic_artifact_save');
    const send = tools.find((tool) => tool.name === 'kangentic_send_session_message');
    expect(save, 'save tool listed').toBeDefined();
    expect(send, 'send tool listed').toBeDefined();
    return {
      saveDescription: save?.description ?? '',
      sendDescription: send?.description ?? '',
      agentParameter: send?.inputSchema?.properties?.agent?.description ?? '',
    };
  }

  it('tells a task\'s agent, in a project with a Design agent, to send its designs', async () => {
    const seen = await readTools(fakeDesignAgent().gateway, TASK_AGENT_SESSION);

    // Red: passing a constant 'unset' or 'drawer' to the registrations, or reading
    // isSet from the wrong project, leaves the plain save text.
    expect(seen.saveDescription).toBe(ORCHESTRATOR_SAVE_DESCRIPTION);
    expect(seen.sendDescription).toContain(sendDescriptionLead('orchestrator'));
    expect(seen.agentParameter).toBe(sendAgentParameter('orchestrator'));
  });

  it('tells a Design agent its own session draws, and that sending is not for it', async () => {
    const seen = await readTools(fakeDesignAgent().gateway, DESIGN_AGENT_SESSION);

    // Red: ignoring getDesignAgentFor in resolveSteering reads this caller as an orchestrator.
    expect(seen.saveDescription).not.toBe(ORCHESTRATOR_SAVE_DESCRIPTION);
    expect(seen.saveDescription).toContain('Save an HTML page or a design canvas');
    expect(seen.sendDescription).toContain(sendDescriptionLead('drawer'));
    expect(seen.agentParameter).toBe(sendAgentParameter('drawer'));
  });

  it('leaves every agent to draw its own designs when no Design agent is set', async () => {
    const seen = await readTools(noDesignAgent, TASK_AGENT_SESSION);

    expect(seen.saveDescription).not.toBe(ORCHESTRATOR_SAVE_DESCRIPTION);
    expect(seen.saveDescription).toContain('Save an HTML page or a design canvas');
    expect(seen.sendDescription).not.toContain('Design agent');
    expect(seen.agentParameter).toBe(sendAgentParameter('unset'));
  });
});
