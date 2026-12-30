/**
 * The first message's Condition over the real registered column tools (#1303).
 *
 * `firstMessageFilter` was a strict-looking zod object, which strips an unknown
 * key before the handler runs, so a typo such as `{ label: [...] }` was saved as
 * no filter at all and reported as success. It is now an open record, so the
 * key reaches `handleUpdateColumn`, which refuses it. These tests drive the
 * live zod objects and handlers captured off `registerTaskTools` (the pattern
 * of `mcp-column-field-parity.test.ts`) and then the real command handler.
 */
import { describe, it, expect, vi } from 'vitest';
import type { z } from 'zod/v4';

const { callHandlerMock } = vi.hoisted(() => ({ callHandlerMock: vi.fn() }));

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/agent/mcp-http/handler-helpers', () => ({
  callHandler: callHandlerMock,
  runHandler: vi.fn(),
  withProject: vi.fn((_resolver: unknown, _project: unknown, run: (context: unknown) => unknown) => run({})),
  appendNoticeLine: vi.fn(),
  detectCrossProjectMention: vi.fn(),
  sanitizeProjectName: vi.fn(),
  BOARD_SELECTOR_DESCRIPTION: 'optional board selector',
  PROJECT_SELECTOR_DESCRIPTION: 'optional project selector',
}));

import { registerTaskTools } from '../../src/main/agent/mcp-http/task-tools';
import { handleUpdateColumn } from '../../src/main/agent/commands/column-commands';
import { AGENT_CONDITION_MAX_LENGTH } from '../../src/shared/automations/final-line-match';
import type { CommandContext } from '../../src/main/agent/commands/types';

interface CapturedTool {
  inputSchema: z.ZodType;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

function captureTools(): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const server = {
    registerTool: vi.fn((toolName: string, toolConfig: { inputSchema: z.ZodType }, handler: CapturedTool['handler']) => {
      tools.set(toolName, { inputSchema: toolConfig.inputSchema, handler });
    }),
  };
  registerTaskTools(server as never, {} as never, {} as never);
  return tools;
}

const COLUMN_TOOLS = ['kangentic_update_column', 'kangentic_create_column'];

function planningRow() {
  return {
    id: 'lane-planning', name: 'Planning', description: null, role: null, position: 1, color: '#3b82f6', icon: null,
    is_archived: 0, is_ghost: 0, permission_mode: null, auto_spawn: 1, auto_command: null, auto_command_mode: 'immediate',
    board_id: 'board-home', plan_exit_target_id: null, agent_override: null, model_override: null, effort_override: null, handoff_context: 0,
    session_target: 'main', session_spawn_strategy: 'create_or_resume', created_at: '2026-01-01T00:00:00.000Z',
  };
}

function contextOver(rows: ReturnType<typeof planningRow>[]): CommandContext {
  const db = {
    transaction: <Args extends unknown[], Result>(run: (...args: Args) => Result) => (...args: Args): Result => run(...args),
    prepare: vi.fn((sql: string) => {
      if (sql.includes('FROM swimlanes')) {
        return { all: vi.fn(() => rows), get: vi.fn((rowId: string) => rows.find((row) => row.id === rowId)), run: vi.fn() };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined), run: vi.fn(() => ({ changes: 0 })) };
    }),
  };
  return {
    getProjectDb: () => db as never,
    getProjectPath: () => 'C:/Users/dev/project',
    onSwimlaneUpdated: vi.fn(),
  } as unknown as CommandContext;
}

describe('firstMessageFilter over the registered column tools', () => {
  it.each(COLUMN_TOOLS)('%s keeps an unknown top-level key so the handler can refuse it', (toolName) => {
    const tool = captureTools().get(toolName);
    if (!tool) throw new Error(`${toolName} was not registered`);
    const base = toolName === 'kangentic_create_column' ? { name: 'Planning' } : { column: 'Planning' };

    const parsed = tool.inputSchema.safeParse({ ...base, firstMessageFilter: { label: ['bug'] } });

    expect(parsed.success).toBe(true);
    expect((parsed.data as Record<string, unknown>).firstMessageFilter).toEqual({ label: ['bug'] });
  });

  it('forwards the unknown key to the handler, which refuses it instead of saving no filter', async () => {
    callHandlerMock.mockClear();
    const tool = captureTools().get('kangentic_update_column');
    if (!tool) throw new Error('kangentic_update_column was not registered');
    const parsed = tool.inputSchema.safeParse({ column: 'Planning', firstMessageFilter: { label: ['bug'] } });
    expect(parsed.success).toBe(true);

    await tool.handler(parsed.data as Record<string, unknown>);

    expect(callHandlerMock).toHaveBeenCalledOnce();
    const [commandName, forwardedParams] = callHandlerMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(commandName).toBe('update_column');
    expect(forwardedParams.firstMessageFilter).toEqual({ label: ['bug'] });

    const result = handleUpdateColumn(forwardedParams, contextOver([planningRow()]));
    expect(result.success).toBe(false);
    expect(result.error).toContain('Nothing was saved');
  });

  it.each(COLUMN_TOOLS)('%s caps firstMessageCondition at the Evaluation limit', (toolName) => {
    const tool = captureTools().get(toolName);
    if (!tool) throw new Error(`${toolName} was not registered`);
    const base = toolName === 'kangentic_create_column' ? { name: 'Planning' } : { column: 'Planning' };

    expect(tool.inputSchema.safeParse({ ...base, firstMessageCondition: 'a'.repeat(AGENT_CONDITION_MAX_LENGTH) }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ ...base, firstMessageCondition: 'a'.repeat(AGENT_CONDITION_MAX_LENGTH + 1) }).success).toBe(false);
  });
});
