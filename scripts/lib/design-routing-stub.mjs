/**
 * A stand-in for Kangentic's MCP server, for `scripts/eval-design-routing.mjs`.
 *
 * It serves a tool list and server instructions read from a spec file, over stdio, and answers
 * every call with canned text from the same file. Nothing is saved and no agent starts, so an
 * agent under test can be asked to draw, save and message at no risk to a real board. Which tool
 * the agent picked is read from the CLI's own output, not from here.
 *
 * The spec file (`ROUTING_STUB_SPEC`):
 *   { instructions, tools: [{ name, description, inputSchema, annotations }],
 *     replies: { <tool name>: <reply> }, defaultReply: <reply> }
 * A reply is a string, `{ text, isError }`, or a list of cases, each `{ text, isError?, match?,
 * pathKind? }`, where the first case whose `match` arguments and `pathKind` all hold answers.
 */
import fs from 'node:fs';
import { isEntrypoint } from './is-entrypoint.mjs';

/**
 * What a path handed to `kangentic_artifact_save` holds, from its name alone: a folder is a canvas
 * (or a page folder), an `.html` file is a page, and any other file is filed as it is.
 * @param {unknown} sourcePath
 * @returns {'canvas' | 'page' | 'file' | 'none'}
 */
export function pathKindOf(sourcePath) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') return 'none';
  const lastSegment = sourcePath.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const extension = /\.([a-z0-9]+)$/i.exec(lastSegment)?.[1]?.toLowerCase() ?? '';
  if (extension === '') return 'canvas';
  if (extension === 'html' || extension === 'htm') return 'page';
  return 'file';
}

function caseHolds(replyCase, toolArguments) {
  if (replyCase.pathKind !== undefined && pathKindOf(toolArguments.path) !== replyCase.pathKind) return false;
  return Object.entries(replyCase.match ?? {}).every(([key, value]) => toolArguments[key] === value);
}

/**
 * The answer the spec gives one call.
 * @returns {{ text: string, isError: boolean }}
 */
export function replyFor(spec, toolName, toolArguments = {}) {
  const entry = spec.replies?.[toolName] ?? spec.defaultReply ?? 'Done.';
  // `{{arg:name}}` in a reply is the call's own argument, so an answer can name what was saved.
  const filled = (text) => text.replace(/\{\{arg:(\w+)\}\}/g, (whole, key) => (typeof toolArguments[key] === 'string' ? toolArguments[key] : 'Untitled'));
  if (typeof entry === 'string') return { text: filled(entry), isError: false };
  if (Array.isArray(entry)) {
    const found = entry.find((replyCase) => caseHolds(replyCase, toolArguments));
    return found ? { text: filled(found.text), isError: found.isError === true } : { text: 'Done.', isError: false };
  }
  return { text: filled(entry.text), isError: entry.isError === true };
}

async function serve() {
  const specPath = process.env.ROUTING_STUB_SPEC;
  if (!specPath) throw new Error('ROUTING_STUB_SPEC names no spec file.');
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

  const server = new Server(
    { name: 'kangentic', version: '0.0.0-eval' },
    { capabilities: { tools: {} }, instructions: spec.instructions ?? undefined },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: spec.tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const reply = replyFor(spec, request.params.name, request.params.arguments ?? {});
    return { content: [{ type: 'text', text: reply.text }], isError: reply.isError };
  });
  await server.connect(new StdioServerTransport());
}

if (isEntrypoint(import.meta.url)) {
  serve().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
