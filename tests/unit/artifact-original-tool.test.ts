/**
 * The registered `kangentic_artifact_original` tool hands `artifactId` to its command (#1448).
 * The command's own cases are in `artifact-commands.test.ts`, which calls it directly. Lose the
 * argument between the two and an agent asking for one more board gets a new artifact instead.
 */
import { describe, expect, it, vi } from 'vitest';

const artifactOriginal = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'saved' })));
const captured = vi.hoisted(() => ({ name: 'Checkout', files: [] }));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: { artifact_original: artifactOriginal } }));
vi.mock('../../src/main/artifacts/local/pane-original', () => ({ originalFromPane: vi.fn(async () => ({ ok: true, data: captured })) }));

import { registerArtifactTools } from '../../src/main/agent/mcp-http/artifact-tools';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';

interface RegisteredTool {
  /** The SDK parses a call's arguments with this, which drops any it does not name. */
  inputSchema: { parse: (args: unknown) => unknown };
  callback: (args: unknown) => Promise<unknown>;
}

describe('the kangentic_artifact_original tool', () => {
  it('passes artifactId to the command, with the page it read from the Browser pane', async () => {
    const tools = new Map<string, RegisteredTool>();
    const server = {
      registerTool: (name: string, config: Pick<RegisteredTool, 'inputSchema'>, callback: RegisteredTool['callback']) => {
        tools.set(name, { inputSchema: config.inputSchema, callback });
      },
    };
    const resolver = {
      resolveProject: () => ({ context: {}, projectId: 'project-1', projectName: 'Demo', isDefault: true }),
    } as unknown as RequestResolver;
    registerArtifactTools(server as never, resolver, 'task-1', 'session-1', {
      projectId: 'project-1',
      browserOwner: 'task-1',
      getAutomationConfig: () => ({}) as never,
    });
    const tool = tools.get('kangentic_artifact_original');
    if (!tool) throw new Error('kangentic_artifact_original was not registered');

    await tool.callback(tool.inputSchema.parse({ artifactId: 'abcdefghijkl', name: 'Checkout page' }));

    expect(artifactOriginal).toHaveBeenCalledTimes(1);
    const [params, context] = artifactOriginal.mock.calls[0];
    expect(params).toMatchObject({ artifactId: 'abcdefghijkl', name: 'Checkout page' });
    expect(context).toMatchObject({ callerTaskId: 'task-1', capturedOriginal: captured });
  });
});
