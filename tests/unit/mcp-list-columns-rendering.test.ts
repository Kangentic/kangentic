/**
 * What `kangentic_list_columns` actually PRINTS.
 *
 * The handler's `data` is pinned by inventory-commands-list-columns.test.ts, but
 * an agent never sees `data` - it reads the text this registration renders, and
 * that rendering lives above the command layer where a handler test cannot
 * reach. The Done column is the whole reason: its live count is structurally
 * zero, so a uniform `0 task(s)` row reads as an empty column and sends finished
 * work to the last column that looks alive (Merge, which auto-spawns
 * /merge-pull-request - task #642).
 *
 * `handler-helpers` is mocked before importing task-tools.ts, so the rendering
 * is exercised without the command layer and the database behind it.
 * Same fake-McpServer capture pattern as mcp-task-placement-schema.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { z } from 'zod/v4';

const { mockRunHandler } = vi.hoisted(() => ({
  mockRunHandler: vi.fn(),
}));

vi.mock('../../src/main/agent/mcp-http/handler-helpers', () => ({
  callHandler: vi.fn(),
  runHandler: mockRunHandler,
  withProject: vi.fn((_resolver: unknown, _selector: unknown, run: (context: never) => unknown) => run({} as never)),
  detectCrossProjectMention: vi.fn(() => []),
  sanitizeProjectName: vi.fn((name: string) => name),
  BOARD_SELECTOR_DESCRIPTION: 'optional board selector',
  PROJECT_SELECTOR_DESCRIPTION: 'optional project selector',
}));

import { registerTaskTools } from '../../src/main/agent/mcp-http/task-tools';

interface FakeToolConfig {
  description?: string;
  inputSchema: z.ZodType;
}

type FakeToolHandler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

function captureTools() {
  const configs = new Map<string, FakeToolConfig>();
  const handlers = new Map<string, FakeToolHandler>();
  const server = {
    registerTool: vi.fn((toolName: string, toolConfig: FakeToolConfig, handler: FakeToolHandler) => {
      configs.set(toolName, toolConfig);
      handlers.set(toolName, handler);
    }),
  };
  const taskCounter = { tryReserve: () => true, limit: () => 100 };
  registerTaskTools(server as never, {} as never, taskCounter as never);
  return {
    config: configs.get('kangentic_list_columns')!,
    handler: handlers.get('kangentic_list_columns')!,
  };
}

/** The shape the default board produces once the fix is in. */
const DEFAULT_BOARD = [
  { name: 'To Do', role: 'todo', taskCount: 7 },
  { name: 'Merge', role: null, taskCount: 0 },
  { name: 'Done', role: 'done', taskCount: 0, completedCount: 584 },
];

async function render(columns: unknown[]): Promise<string> {
  mockRunHandler.mockResolvedValue({ success: true, data: columns });
  const { handler } = captureTools();
  const result = await handler({});
  return result.content[0].text;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('kangentic_list_columns rendering', () => {
  it('prints the done column with its role tag and completed count', async () => {
    const text = await render(DEFAULT_BOARD);

    expect(text).toBe([
      '- To Do (todo): 7 task(s)',
      '- Merge: 0 task(s)',
      '- Done (done): 584 completed',
    ].join('\n'));
  });

  it('never prints a bare "0 task(s)" for the done column', async () => {
    const text = await render(DEFAULT_BOARD);
    const doneLine = text.split('\n').find((line) => line.startsWith('- Done'));

    // This is the row that made the board look like it ends at Merge.
    expect(doneLine).not.toContain('task(s)');
  });

  it('falls back to the task count for a board whose done column reports none', async () => {
    // A column with no completedCount renders like any other, so a board with no
    // done lane (or an older handler) degrades to the previous output.
    const text = await render([{ name: 'To Do', role: 'todo', taskCount: 2 }]);

    expect(text).toBe('- To Do (todo): 2 task(s)');
  });

  it('tells an agent in its description that the done column is in the list', async () => {
    mockRunHandler.mockResolvedValue({ success: true, data: [] });
    const { config } = captureTools();

    // Deliberately loose. The point is that the description says something about
    // the done role at all, not that it keeps any particular wording.
    expect(config.description).toMatch(/\bdone\b/i);
  });
});

describe('kangentic_list_columns purpose', () => {
  it('prints a column\'s description on a Purpose line below it', async () => {
    // An agent that adds a workflow task over MCP routes by these; before this
    // only get_column_detail, one call per column, printed them.
    const text = await render([
      { name: 'To Do', role: 'todo', taskCount: 7 },
      { name: 'Design', role: null, taskCount: 1, description: 'Draws a design canvas.' },
      { name: 'Code Review', role: null, taskCount: 0, sessionTarget: 'isolated', description: 'Reviews the branch.' },
    ]);

    expect(text).toBe([
      '- To Do (todo): 7 task(s)',
      '- Design: 1 task(s)',
      '  Purpose: Draws a design canvas.',
      '- Code Review: 0 task(s) [isolated session]',
      '  Purpose: Reviews the branch.',
    ].join('\n'));
  });

  it('tells an agent in its description what the Purpose line is', async () => {
    mockRunHandler.mockResolvedValue({ success: true, data: [] });
    const { config } = captureTools();

    expect(config.description).toContain('Purpose:');
  });
});

describe('kangentic_list_columns isolation tag', () => {
  it('marks an isolated column so an agent can see it without a per-column call', async () => {
    const text = await render([
      { name: 'To Do', role: 'todo', taskCount: 7 },
      { name: 'Code Review', role: null, taskCount: 1, sessionTarget: 'isolated' },
    ]);

    expect(text).toBe([
      '- To Do (todo): 7 task(s)',
      '- Code Review: 1 task(s) [isolated session]',
    ].join('\n'));
  });

  it('leaves every main-session column untagged', async () => {
    // Tagging the norm would bury the distinction the tag exists to draw.
    const text = await render(DEFAULT_BOARD);

    expect(text).not.toContain('[isolated session]');
  });

  it('keeps the tag after the done column\'s completed count', async () => {
    const text = await render([
      { name: 'Done', role: 'done', taskCount: 0, completedCount: 12, sessionTarget: 'isolated' },
    ]);

    expect(text).toBe('- Done (done): 12 completed [isolated session]');
  });

  it('tells an agent in its description what the tag means', async () => {
    mockRunHandler.mockResolvedValue({ success: true, data: [] });
    const { config } = captureTools();

    expect(config.description).toMatch(/isolated/i);
  });
});

describe('kangentic_list_columns plan approval tag', () => {
  it('says which plan columns stop for a person and which move on by themselves', async () => {
    // A board ported without planApproval stopped its first card in Planning,
    // and no read short of writing the column said it would.
    const text = await render([
      { name: 'To Do', role: 'todo', taskCount: 7 },
      { name: 'Planning', role: null, taskCount: 1, planApproval: 'manual', description: 'Plans the task.' },
      { name: 'Design', role: null, taskCount: 0, sessionTarget: 'isolated', planApproval: 'automatic' },
      { name: 'Executing', role: null, taskCount: 2 },
    ]);

    expect(text).toBe([
      '- To Do (todo): 7 task(s)',
      '- Planning: 1 task(s) [plan approval: Manual]',
      '  Purpose: Plans the task.',
      '- Design: 0 task(s) [isolated session] [plan approval: Automatic]',
      '- Executing: 2 task(s)',
    ].join('\n'));
  });

  it('tells an agent in its description what the tag means', async () => {
    mockRunHandler.mockResolvedValue({ success: true, data: [] });
    const { config } = captureTools();

    expect(config.description).toContain('[plan approval: Manual]');
  });
});
