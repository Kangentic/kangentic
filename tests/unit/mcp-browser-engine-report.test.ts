/**
 * `kangentic_browser_open_pane` and `kangentic_browser_list_panes` name the
 * pane's engine (kangentic.com #192). The pane's Chromium trailed Chrome
 * stable, so an agent saw a sandboxed frame focus in the pane while it failed
 * for every visitor on current Chrome. Without the engine in the result the
 * agent cannot know its check may not hold, short of running eval.
 *
 * Runs a real MCP client against the real server over an in-memory transport,
 * so it pins the text the agent receives. The opener is stubbed to succeed.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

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
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-opener', () => ({
  openPaneForCallerTask: vi.fn(async () => ({
    ok: true,
    data: { url: 'http://localhost:5173', pane: { sessionId: 'pane_00000000' } },
  })),
  closePanes: vi.fn(),
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildConfiguredMcpServer } from '../../src/main/agent/mcp-http-server';
import type { TaskCounter } from '../../src/main/agent/mcp-http/handler-helpers';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import type { ResolvedBrowserAutomationConfig } from '../../src/main/browser/browser-automation-config';

const PROJECT = 'p1';

function makeResolver(): RequestResolver {
  return {
    listProjects: () => [
      { id: PROJECT, name: 'Alpha', path: '/p1', lastOpened: '2026-01-01T00:00:00.000Z', isActive: true },
    ],
    resolveProject: () => ({ error: 'unused in this test' }),
  } as unknown as RequestResolver;
}

const taskCounter: TaskCounter = { tryReserve: () => true, limit: () => 100 };

function automationConfig(): ResolvedBrowserAutomationConfig {
  return {
    enabled: true,
    allowInteraction: true,
    allowNavigation: true,
    allowEval: false,
    restrictNavigationToLocalhost: false,
  };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const server = buildConfiguredMcpServer(makeResolver(), taskCounter, automationConfig, null, { projectId: PROJECT });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'browser-engine-report', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text?: string }[];
    return { isError: result.isError === true, text: content.map((part) => part.text ?? '').join('\n') };
  } finally {
    await client.close();
    await server.close();
  }
}

/** Vitest runs under Node, which has no `process.versions.chrome`, so the test names one. */
const STAND_IN_CHROMIUM = '156.0.8078.129';

function expectEngine(engine: Record<string, unknown>): void {
  expect(engine.location).toBe('local');
  expect(engine.chromium).toBe(STAND_IN_CHROMIUM);
  expect(engine.chromiumMajor).toBe(156);
  expect(engine.note).toContain('Chromium 156');
  expect(engine.note).toContain('ask the user to confirm in their own browser');
}

describe('browser tools name the pane engine', () => {
  beforeAll(() => {
    Object.defineProperty(process.versions, 'chrome', { value: STAND_IN_CHROMIUM, configurable: true, enumerable: true });
  });
  afterAll(() => {
    Reflect.deleteProperty(process.versions, 'chrome');
  });

  it('kangentic_browser_list_panes carries engine, with no pane open', async () => {
    const result = await callTool('kangentic_browser_list_panes', {});
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.text) as { engine: Record<string, unknown> };
    expectEngine(payload.engine);
  });

  it('kangentic_browser_open_pane carries engine beside the surface it opened', async () => {
    const result = await callTool('kangentic_browser_open_pane', {
      url: 'http://localhost:5173',
      purpose: 'own-work',
      reason: 'checking the engine report',
    });
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.text) as { pane: { sessionId: string }; engine: Record<string, unknown> };
    expect(payload.pane.sessionId).toBe('pane_00000000');
    expectEngine(payload.engine);
  });
});
