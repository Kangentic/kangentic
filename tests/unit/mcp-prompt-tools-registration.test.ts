/**
 * The saved prompt tools' MCP registration (src/main/agent/mcp-http/prompt-tools.ts).
 *
 * What an agent loses without this: a tool the Settings panel lists that the
 * server never registered (or the reverse), a tool wired to the wrong handler
 * (a "delete" that updates), or a name or message cap enforced only inside the
 * handler, so an oversized prompt gets past the boundary and into
 * `.kangentic/config.json`.
 *
 * Only `handler-helpers` is faked: `withProject` hands the tool body a context
 * and `callHandler` records which command key the body chose. The registration,
 * the zod schemas, the manifest and the real command map are the production ones.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { z } from 'zod/v4';

const calls = vi.hoisted(() => [] as Array<{ key: string; params: Record<string, unknown> }>);

vi.mock('../../src/main/agent/mcp-http/handler-helpers', () => ({
  BOARD_SELECTOR_DESCRIPTION: 'optional board selector',
  PROJECT_SELECTOR_DESCRIPTION: 'optional project selector',
  withProject: vi.fn(async (_resolver: unknown, _selector: unknown, run: (context: unknown) => Promise<unknown>) => run({})),
  callHandler: vi.fn(async (key: string, params: Record<string, unknown>) => {
    calls.push({ key, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  }),
}));

import { registerPromptTools } from '../../src/main/agent/mcp-http/prompt-tools';
import { commandHandlers } from '../../src/main/agent/commands';
import { MCP_TOOL_MANIFEST } from '../../src/renderer/components/settings/mcp-tool-manifest';
import { BOARD_PROMPT_MESSAGE_MAX_CHARS, BOARD_PROMPT_NAME_MAX_CHARS } from '../../src/shared/board/board-prompts';

interface RegisteredTool {
  config: { inputSchema: z.ZodType };
  handler: (input: Record<string, unknown>) => Promise<unknown>;
}

function registerAll(): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool: (name: string, config: RegisteredTool['config'], handler: RegisteredTool['handler']) => {
      tools.set(name, { config, handler });
    },
  };
  registerPromptTools(server as never, {} as never);
  return tools;
}

const PROMPT_TOOL_NAMES = [
  'kangentic_list_prompts',
  'kangentic_create_prompt',
  'kangentic_update_prompt',
  'kangentic_delete_prompt',
];

describe('prompt tool registration', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('registers exactly the prompt tools the manifest lists', () => {
    const registered = [...registerAll().keys()].sort();
    const listed = MCP_TOOL_MANIFEST
      .map((entry) => entry.name)
      .filter((name) => /^kangentic_[a-z]+_prompts?$/.test(name))
      .sort();

    expect(registered).toEqual([...PROMPT_TOOL_NAMES].sort());
    expect(listed).toEqual(registered);
  });

  it.each(PROMPT_TOOL_NAMES)('%s calls the command handler of the same name, and that handler exists', async (toolName) => {
    const tool = registerAll().get(toolName);
    if (!tool) throw new Error(`${toolName} was not registered`);

    await tool.handler({ prompt: 'x', name: 'x', message: 'x' });

    const expectedKey = toolName.replace(/^kangentic_/, '');
    expect(calls).toHaveLength(1);
    expect(calls[0].key).toBe(expectedKey);
    expect(Object.keys(commandHandlers)).toContain(expectedKey);
  });

  it('passes the tool arguments through to the handler', async () => {
    const tools = registerAll();

    await tools.get('kangentic_create_prompt')!.handler({ name: 'Ship', message: 'go', icon: 'rocket', position: 2, project: 'other' });
    await tools.get('kangentic_update_prompt')!.handler({ prompt: 'Ship', message: 'now' });

    expect(calls[0]).toEqual({ key: 'create_prompt', params: { name: 'Ship', message: 'go', icon: 'rocket', position: 2 } });
    expect(calls[1].params).toMatchObject({ prompt: 'Ship', message: 'now' });
  });
});

describe('prompt tool input limits at the boundary', () => {
  const tools = registerAll();
  const schemaOf = (toolName: string) => tools.get(toolName)!.config.inputSchema;

  it('uses the limits Settings enforces (80 and 20000 characters)', () => {
    expect(BOARD_PROMPT_NAME_MAX_CHARS).toBe(80);
    expect(BOARD_PROMPT_MESSAGE_MAX_CHARS).toBe(20_000);
  });

  it.each(['kangentic_create_prompt', 'kangentic_update_prompt'])('%s accepts an 80 character name and refuses 81', (toolName) => {
    const base = toolName === 'kangentic_create_prompt' ? { message: 'go' } : { prompt: 'Ship' };

    expect(schemaOf(toolName).safeParse({ ...base, name: 'n'.repeat(80) }).success).toBe(true);
    expect(schemaOf(toolName).safeParse({ ...base, name: 'n'.repeat(81) }).success).toBe(false);
  });

  it.each(['kangentic_create_prompt', 'kangentic_update_prompt'])('%s accepts a 20000 character message and refuses 20001', (toolName) => {
    const base = toolName === 'kangentic_create_prompt' ? { name: 'Ship' } : { prompt: 'Ship' };

    expect(schemaOf(toolName).safeParse({ ...base, message: 'm'.repeat(20_000) }).success).toBe(true);
    expect(schemaOf(toolName).safeParse({ ...base, message: 'm'.repeat(20_001) }).success).toBe(false);
  });

  it('refuses a position below 1 or a fractional one', () => {
    const base = { name: 'Ship', message: 'go' };

    expect(schemaOf('kangentic_create_prompt').safeParse({ ...base, position: 1 }).success).toBe(true);
    expect(schemaOf('kangentic_create_prompt').safeParse({ ...base, position: 0 }).success).toBe(false);
    expect(schemaOf('kangentic_create_prompt').safeParse({ ...base, position: 1.5 }).success).toBe(false);
  });
});
