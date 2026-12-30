/**
 * The registered log tools apply their `since` bound as a time (task #1278): `kangentic_tail_logs`,
 * `kangentic_get_recent_crashes` (`sinceTs`) and `kangentic_get_ipc_log` each keep an entry at
 * `16:45:40.859Z` for a bound of `16:45:40Z`, and answer a bound that is not a time with an error
 * instead of an empty list. The pure helpers are pinned in `diagnostics-since-filter.test.ts`; this
 * file runs the tool handlers, so a handler that went back to comparing text fails here.
 *
 * Rig as in `mcp-tail-logs-fallback.test.ts`: a fake McpServer captures each handler. Writes stay
 * under os.tmpdir().
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/main/agent/mcp-http/handler-helpers', () => ({
  BOARD_SELECTOR_DESCRIPTION: 'optional board selector',
  PROJECT_SELECTOR_DESCRIPTION: 'Optional project selector (test stub).',
}));
vi.mock('../../src/main/diagnostics/process-metrics', () => ({ getProcessMetrics: vi.fn() }));
vi.mock('../../src/main/git/worktree-list', () => ({ enumerateWorktrees: vi.fn(async () => []) }));

const configDirHolder = vi.hoisted(() => ({ value: '' }));
vi.mock('../../src/main/config/paths', () => ({
  PATHS: { get configDir() { return configDirHolder.value; } },
}));

import { registerDiagnosticsTools } from '../../src/main/agent/mcp-http/diagnostics-tools';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: { items: Array<{ ts: string }> };
  isError?: boolean;
}
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

const DATE = '2026-12-01';
const LATER_IN_THE_SAME_SECOND = '2026-12-01T16:45:40.859Z';
const EARLIER_SECOND = '2026-12-01T16:45:39.999Z';

let projectPath: string;
const handlers: Record<string, ToolHandler> = {};

beforeAll(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-diagnostics-since-project-'));
  configDirHolder.value = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-diagnostics-since-config-'));
  const logsDirectory = path.join(projectPath, '.kangentic', 'logs');
  fs.mkdirSync(path.join(logsDirectory, 'crashes'), { recursive: true });
  fs.writeFileSync(
    path.join(logsDirectory, `${DATE}.log`),
    [EARLIER_SECOND, LATER_IN_THE_SAME_SECOND].map((ts) => JSON.stringify({ ts, level: 'info', source: 'main', args: ['entry'] })).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(logsDirectory, `ipc-${DATE}.jsonl`),
    [EARLIER_SECOND, LATER_IN_THE_SAME_SECOND].map((ts) => JSON.stringify({ ts, channel: 'accounts:checkPlan', durationMs: 1 })).join('\n') + '\n',
  );
  for (const ts of [EARLIER_SECOND, LATER_IN_THE_SAME_SECOND]) {
    fs.writeFileSync(
      path.join(logsDirectory, 'crashes', `${ts.replace(/[:.]/g, '-')}.json`),
      JSON.stringify({ ts, kind: 'main-uncaught-exception' }),
    );
  }
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => { handlers[name] = handler; },
  };
  const resolver = {
    resolveProject: () => ({
      context: { getProjectPath: () => projectPath },
      projectId: 'proj-1',
      projectName: 'test-project',
      isDefault: true,
    }),
  } as unknown as RequestResolver;
  registerDiagnosticsTools(server as never, resolver);
});

afterAll(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
  fs.rmSync(configDirHolder.value, { recursive: true, force: true });
});

const TOOLS = [
  { tool: 'kangentic_tail_logs', boundName: 'since', extra: { date: DATE } },
  { tool: 'kangentic_get_recent_crashes', boundName: 'sinceTs', extra: {} },
  { tool: 'kangentic_get_ipc_log', boundName: 'since', extra: { date: DATE } },
];

describe('the log tools\' since bound, through each registered handler', () => {
  for (const { tool, boundName, extra } of TOOLS) {
    it(`${tool} keeps the entry later in the bound's second and drops the one before it`, async () => {
      const result = await handlers[tool]({ ...extra, [boundName]: '2026-12-01T16:45:40Z' });
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent?.items ?? []).map((entry) => entry.ts)).toEqual([LATER_IN_THE_SAME_SECOND]);
    });

    it(`${tool} answers a bound that is not a time with an error`, async () => {
      const result = await handlers[tool]({ ...extra, [boundName]: 'yesterday' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('is not a time');
    });
  }
});
