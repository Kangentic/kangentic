/**
 * kangentic_get_shell_output (#1302): the agent reads the shell pane beside it,
 * read-only. Pins that the caller reads only its OWN shell (task or Command
 * Terminal, from the URL's session, never a parameter), the recoverable errors
 * for no caller and no shell, the line cap, and the text cleanup (escape
 * sequences, carriage-return redraws, trailing blank lines).
 */
import { describe, it, expect, vi } from 'vitest';
import {
  registerShellPaneTools,
  tailShellOutput,
  SHELL_OUTPUT_DEFAULT_LINES,
  type ShellPaneOutputReader,
} from '../../src/main/agent/mcp-http/shell-pane-tools';
import { READ_ONLY_ANNOTATIONS } from '../../src/main/agent/mcp-http/annotations';
import type { McpCaller } from '../../src/main/agent/mcp-http/caller-task';
import type { ShellPaneOwner } from '../../src/shared/types';

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type ToolHandler = (args: { lines?: number }) => Promise<ToolResult>;

function captureTool(sessions: ShellPaneOutputReader, caller: McpCaller): { handler: ToolHandler; name: string; annotations: unknown } {
  let captured: { handler: ToolHandler; name: string; annotations: unknown } | null = null;
  const server = {
    registerTool: (name: string, config: { annotations?: unknown }, handler: ToolHandler) => {
      captured = { handler, name, annotations: config.annotations };
    },
  };
  registerShellPaneTools(server as unknown as Parameters<typeof registerShellPaneTools>[0], { projectId: 'project-1', sessions }, caller);
  if (!captured) throw new Error('registerShellPaneTools registered nothing');
  return captured;
}

function makeReader(shells: Array<{ owner: ShellPaneOwner; id: string; output: string }>) {
  return {
    findLiveShellPane: vi.fn((projectId: string, owner: ShellPaneOwner) => {
      if (projectId !== 'project-1') return undefined;
      const match = shells.find((shell) => JSON.stringify(shell.owner) === JSON.stringify(owner));
      return match ? { id: match.id } : undefined;
    }),
    getRawScrollback: vi.fn(async (sessionId: string) => shells.find((shell) => shell.id === sessionId)?.output ?? ''),
  };
}

describe('kangentic_get_shell_output', () => {
  it('is read-only', () => {
    const { name, annotations } = captureTool(makeReader([]), { taskId: 'task-1' });
    expect(name).toBe('kangentic_get_shell_output');
    expect(annotations).toBe(READ_ONLY_ANNOTATIONS);
  });

  it('reads the calling task\'s own shell, not another task\'s', async () => {
    const reader = makeReader([
      { owner: { kind: 'task', taskId: 'task-1' }, id: 'shell-a', output: 'mine\r\n' },
      { owner: { kind: 'task', taskId: 'task-2' }, id: 'shell-b', output: 'theirs\r\n' },
    ]);
    const { handler } = captureTool(reader, { taskId: 'task-1' });
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe('mine');
    expect(reader.getRawScrollback).toHaveBeenCalledWith('shell-a', expect.objectContaining({ tailChars: expect.any(Number) }));
  });

  it('reads a Command Terminal\'s shell by its slot', async () => {
    const reader = makeReader([{ owner: { kind: 'command-terminal', slot: 'slot-2' }, id: 'shell-c', output: 'from the terminal\n' }]);
    const { handler } = captureTool(reader, { commandTerminalSlot: 'slot-2' });
    expect((await handler({})).content[0].text).toBe('from the terminal');
  });

  it('says how the user opens a shell when none is open', async () => {
    const { handler } = captureTool(makeReader([]), { taskId: 'task-1' });
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No shell pane is open');
  });

  it('refuses a connection that names no task or Command Terminal', async () => {
    const reader = makeReader([]);
    const { handler } = captureTool(reader, {});
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(reader.findLiveShellPane).not.toHaveBeenCalled();
  });

  it('returns the last N lines, defaulting to the documented count', async () => {
    const output = Array.from({ length: 300 }, (_unused, index) => `line ${index}`).join('\r\n');
    const reader = makeReader([{ owner: { kind: 'task', taskId: 'task-1' }, id: 'shell-a', output }]);
    const { handler } = captureTool(reader, { taskId: 'task-1' });
    const defaultLines = (await handler({})).content[0].text.split('\n');
    expect(defaultLines).toHaveLength(SHELL_OUTPUT_DEFAULT_LINES);
    expect(defaultLines.at(-1)).toBe('line 299');
    expect((await handler({ lines: 3 })).content[0].text).toBe('line 297\nline 298\nline 299');
  });
});

describe('tailShellOutput', () => {
  it('strips colors, keeps what a carriage-return redraw finally showed, and drops trailing blank lines', () => {
    const raw = '\x1b[32mPASS\x1b[0m test one\r\n'
      + 'progress 10%\rprogress 100%\r\n'
      + '$ \r\n\r\n';
    expect(tailShellOutput(raw, 10)).toBe('PASS test one\nprogress 100%\n$');
  });

  it('draws a shorter redraw over the longer text it returned to', () => {
    expect(tailShellOutput('abcdef\rXY\r\n', 10)).toBe('XYcdef');
  });

  it('drops the first line of a read cut at its limit, which may start mid-line', () => {
    expect(tailShellOutput('ial line\r\nfull one\r\nfull two\r\n', 10, { truncated: true })).toBe('full one\nfull two');
    expect(tailShellOutput('ial line\r\nfull one\r\n', 10)).toBe('ial line\nfull one');
    // A single cut line is all there is, so it stays.
    expect(tailShellOutput('only line', 10, { truncated: true })).toBe('only line');
  });
});
