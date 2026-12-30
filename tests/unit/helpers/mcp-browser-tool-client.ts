/**
 * Calls one `kangentic_browser_*` tool through a real MCP client against the
 * real server, over an in-memory transport, so a test pins the text the agent
 * receives.
 *
 * The caller's test file still owns its `vi.mock` calls (electron, the command
 * handlers, the pane opener): vitest hoists them above every import, this
 * helper's included, so the server built here sees the caller's stand-ins.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildConfiguredMcpServer } from '../../../src/main/agent/mcp-http-server';
import type { TaskCounter } from '../../../src/main/agent/mcp-http/handler-helpers';
import type { RequestResolver } from '../../../src/main/agent/mcp-http/project-resolver';
import type { ResolvedBrowserAutomationConfig } from '../../../src/main/browser/browser-automation-config';

export const BROWSER_TOOL_PROJECT_ID = 'p1';

function makeResolver(): RequestResolver {
  return {
    setCallerTask: () => undefined,
    listProjects: () => [
      { id: BROWSER_TOOL_PROJECT_ID, name: 'Alpha', path: '/p1', lastOpened: '2026-01-01T00:00:00.000Z', isActive: true },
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

export async function callBrowserTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const server = buildConfiguredMcpServer(makeResolver(), taskCounter, automationConfig, null, {
    projectId: BROWSER_TOOL_PROJECT_ID,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'browser-tool-test', version: '1.0.0' });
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
