import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { READ_ONLY_ANNOTATIONS } from './annotations';
import type { McpToolResult } from './handler-helpers';
import type { McpCaller } from './caller-task';
import { stripAnsiControlCodes } from '../../../shared/terminal/ansi-strip';
import type { ShellPaneOwner } from '../../../shared/types';

/**
 * The agent's read of the shell pane beside it (#1302).
 *
 * A task window and a Command Terminal can show a plain shell next to the
 * agent, where the user runs their own commands. The agent reads what that
 * shell printed, so "look at the error in my shell" needs no copy and paste.
 * It never types into the shell: the shell is the user's, and an agent that
 * wants to run a command has its own tools for that.
 *
 * The caller reads only its OWN shell: the owner comes from the session in the
 * MCP URL (`resolveMcpCaller`), never from a parameter.
 */

/** The `SessionManager` calls this tool needs. */
export interface ShellPaneOutputReader {
  findLiveShellPane(projectId: string, owner: ShellPaneOwner): { id: string } | undefined;
  getRawScrollback(sessionId: string, options?: { tailChars?: number }): Promise<string>;
}

export interface ShellPaneToolDependencies {
  projectId: string;
  sessions: ShellPaneOutputReader;
}

export const SHELL_OUTPUT_DEFAULT_LINES = 200;
export const SHELL_OUTPUT_MAX_LINES = 1000;
/** Raw characters read per requested line: escape sequences and redraws take room the text does not. */
const RAW_CHARS_PER_LINE = 400;

function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: 'text' as const, text }], isError: true }
    : { content: [{ type: 'text' as const, text }] };
}

/** The shell owner of the calling session: its board task, or its Command Terminal's slot. */
export function shellOwnerOfCaller(caller: McpCaller): ShellPaneOwner | null {
  if (caller.commandTerminalSlot) return { kind: 'command-terminal', slot: caller.commandTerminalSlot };
  if (caller.taskId) return { kind: 'task', taskId: caller.taskId };
  return null;
}

/**
 * What a line showed once its carriage-return redraws were drawn: each `\r`
 * returns to the line's start and the text after it writes over what is there,
 * so `abc\rde` shows `dec`, as a terminal draws it.
 */
function drawRedraws(line: string): string {
  let shown = '';
  for (const segment of line.split('\r')) shown = segment + shown.slice(segment.length);
  return shown;
}

/**
 * The last `lineCount` lines of a shell's raw output, as plain text: escape
 * sequences stripped, carriage-return redraws drawn the way the terminal drew
 * them, and trailing blank lines dropped. `truncated` says the read was cut at
 * its limit, so the first line may start mid-line or mid-escape-sequence and
 * is dropped.
 */
export function tailShellOutput(rawOutput: string, lineCount: number, options: { truncated?: boolean } = {}): string {
  const lines = stripAnsiControlCodes(rawOutput)
    .split('\n')
    .map((line) => drawRedraws(line.endsWith('\r') ? line.slice(0, -1) : line).trimEnd());
  if (options.truncated && lines.length > 1) lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-lineCount).join('\n');
}

export function registerShellPaneTools(
  server: McpServer,
  dependencies: ShellPaneToolDependencies,
  caller: McpCaller,
): void {
  const { projectId, sessions } = dependencies;

  server.registerTool(
    'kangentic_get_shell_output',
    {
      description:
        'Read the recent output of the shell pane beside you: the plain terminal the user opens next to your session in a task window or a Command Terminal, where they run their own commands. '
        + 'Use it when the user points you at something in their shell, such as an error or a test run. '
        + 'You can only read it; you cannot type into it.',
      inputSchema: z.object({
        lines: z
          .number()
          .int()
          .min(1)
          .max(SHELL_OUTPUT_MAX_LINES)
          .optional()
          .describe(`How many of the last lines to return. Default ${SHELL_OUTPUT_DEFAULT_LINES}, at most ${SHELL_OUTPUT_MAX_LINES}.`),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ lines }) => {
      const owner = shellOwnerOfCaller(caller);
      if (!owner) {
        return textResult(
          'This tool reads the shell pane of the Kangentic task or Command Terminal that calls it, and this connection does not come from one.',
          true,
        );
      }
      const shell = sessions.findLiveShellPane(projectId, owner);
      if (!shell) {
        return textResult(
          'No shell pane is open beside this session. The user opens one with the Shell button in the window header.',
          true,
        );
      }
      const lineCount = lines ?? SHELL_OUTPUT_DEFAULT_LINES;
      const tailChars = lineCount * RAW_CHARS_PER_LINE;
      const rawOutput = await sessions.getRawScrollback(shell.id, { tailChars });
      const output = tailShellOutput(rawOutput, lineCount, { truncated: rawOutput.length >= tailChars });
      if (output === '') return textResult('The shell pane is open but has printed nothing yet.');
      return textResult(output);
    },
  );
}
