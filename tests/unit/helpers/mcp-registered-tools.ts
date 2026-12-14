/**
 * The MCP tools the server registers, read from source. Shared by the tool-list
 * parity test and the test that checks every tool name agent-facing text uses.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MCP_HTTP_DIR = path.join(REPO_ROOT, 'src/main/agent/mcp-http');
const DEVTOOLS_DIR = path.join(REPO_ROOT, 'src/devtools');

/** A `registerTool('<name>'` call. The name literal may sit on the line after the paren. */
export const REGISTER_TOOL_NAME_PATTERN = /registerTool\(\s*(['"])([^'"]+)\1/g;

/** The shipped registration files. Globbed by suffix, so a new `<x>-tools.ts` is covered. */
export function collectMcpToolFiles(): string[] {
  return fs
    .readdirSync(MCP_HTTP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('-tools.ts'))
    .map((entry) => path.join(MCP_HTTP_DIR, entry.name));
}

function typeScriptFilesUnder(folder: string): string[] {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory()) return typeScriptFilesUnder(entryPath);
    return entry.isFile() && entry.name.endsWith('.ts') ? [entryPath] : [];
  });
}

function namesRegisteredIn(files: readonly string[]): string[] {
  return files.flatMap((filePath) => (
    Array.from(fs.readFileSync(filePath, 'utf-8').matchAll(REGISTER_TOOL_NAME_PATTERN), (match) => match[2])
  ));
}

/** Every tool the shipped server registers. */
export function registeredMcpToolNames(): Set<string> {
  return new Set(namesRegisteredIn(collectMcpToolFiles()));
}

/** The dev-only `kangentic_devtools_*` tools, registered under `src/devtools/`. */
export function registeredDevtoolsToolNames(): Set<string> {
  return new Set(namesRegisteredIn(typeScriptFilesUnder(DEVTOOLS_DIR)));
}
