import { commandHandlers } from '../commands';
import type { CommandContext, CommandResponse } from '../commands';
import type { RequestResolver, ResolvedProject } from './project-resolver';
import { mcpCommandReporter } from './tool-reporting';
import { findProjectMentions, type ProjectMention } from './project-mention';

/**
 * Shape of an MCP tool result: JSON-serialisable content blocks plus an
 * optional error flag. The SDK's own tool-result type has an
 * `[x: string]: unknown` index signature, so we mirror that here to
 * stay structurally compatible with `server.registerTool` return
 * signatures.
 */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * Shared description for the `project` argument that every
 * cross-project-aware MCP tool accepts. Lives here so task-tools and
 * session-tools import one source of truth.
 */
// Kept deliberately concise: the full cross-project routing rule (including
// how project mentions are phrased) lives once in the server `instructions`
// string (server-instructions.ts, "PROJECT ROUTING RULE"), which is in every
// agent's system prompt, and create_task carries its own routing guidance plus
// a runtime routing check (a notice, or a refusal for a destination a move
// cannot fix). This description is repeated on all 62 project-aware tools, so
// every character here costs 62 times over for an agent that loads every
// schema (docs/integrations/mcp-server/how-it-works.md, "What the tool list
// costs an agent"). The pointer keeps the behavioral trigger without the
// duplication.
export const PROJECT_SELECTOR_DESCRIPTION =
  'Project name (case-insensitive) or id. Set it whenever the request names another registered project; omit for the active one. Phrasings: PROJECT ROUTING RULE in the server instructions. Names: kangentic_list_projects.';

/** The `board` parameter of every tool that takes one (#1075). Short for the same reason. */
export const BOARD_SELECTOR_DESCRIPTION =
  'Board name or id, in a project with several boards. Names: kangentic_list_projects.';

/**
 * Internal runaway-loop safeguard: the maximum number of tasks one MCP
 * server launch will create before `kangentic_create_task` starts refusing.
 * This is a circuit breaker against a misbehaving agent looping on task
 * creation, NOT a user-tunable quota. It is intentionally high (a heavy
 * dogfooding day stays well under it) and resets on app restart.
 */
const MAX_TASK_CREATE_PER_LAUNCH = 500;

/**
 * Atomic create_task rate-limit counter shared across all requests served
 * by one server-launch. Encapsulated as a getter+mutator pair so the
 * check-and-increment is impossible to race in the JS event loop.
 */
export interface TaskCounter {
  /** Reserve one slot. Returns false if the runaway-loop ceiling is reached. */
  tryReserve(): boolean;
  /** The ceiling. Used to build the limit-reached error message. */
  limit(): number;
}

/**
 * Build an in-memory TaskCounter enforcing the `MAX_TASK_CREATE_PER_LAUNCH`
 * runaway-loop safeguard. The accumulated count persists for the app launch
 * and resets on restart. `maxPerLaunch` exists only so unit tests can drive a
 * small ceiling without looping 500 times; production always uses the default.
 */
export function makeTaskCounter(maxPerLaunch: number = MAX_TASK_CREATE_PER_LAUNCH): TaskCounter {
  let count = 0;
  return {
    tryReserve: () => {
      if (count >= maxPerLaunch) return false;
      count++;
      return true;
    },
    limit: () => maxPerLaunch,
  };
}

/**
 * Invoke a `commandHandlers` entry (which may be sync or async) and
 * return the raw CommandResponse, converting any thrown error into a
 * failure response. Tools that need to apply custom result formatting
 * use this directly instead of `callHandler`.
 */
export async function runHandler(
  handlerName: keyof typeof commandHandlers,
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> {
  try {
    const handler = commandHandlers[handlerName];
    if (!handler) {
      return { success: false, error: `Unknown command: ${String(handlerName)}` };
    }
    return await Promise.resolve(handler(params, context));
  } catch (error) {
    // Reported here, while the original error and its stack still exist: the
    // response below keeps only its message (tool-reporting.ts).
    mcpCommandReporter.report(error, { tags: { command: String(handlerName) } });
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Run a handler and wrap its result as a default-shaped MCP tool result
 * (one text content block, then the picture when the handler shows one, and `isError` on failure).
 * Tools that need richer formatting (structured data, multi-block
 * content) use `runHandler` directly.
 */
export async function callHandler(
  handlerName: keyof typeof commandHandlers,
  params: Record<string, unknown>,
  context: CommandContext,
  fallbackText: string,
): Promise<McpToolResult> {
  const response = await runHandler(handlerName, params, context);
  if (!response.success) {
    return {
      content: [{ type: 'text' as const, text: response.error ?? fallbackText }],
      isError: true,
    };
  }
  return {
    content: [
      { type: 'text' as const, text: response.message ?? JSON.stringify(response.data ?? {}) },
      ...(response.picture ? [{ type: 'image' as const, data: response.picture.base64, mimeType: response.picture.mimeType }] : []),
    ],
  };
}

/**
 * Resolve the optional cross-project `project` selector then run the
 * tool body against the resulting context. On resolution failure we
 * return an `isError` MCP result directly so callers don't need to
 * special-case this path. On success we prepend a single
 * `[Project: <name> (<shortId>)]` line to the first text block
 * whenever the caller explicitly crossed projects; omitting the
 * selector produces output byte-identical to today.
 *
 * Pass `{ alwaysAnnotate: true }` to also prefix the default-project
 * path so the resolved target is visible even when no selector was
 * given. create_task uses this so a silent default-to-active create is
 * loud at creation time instead of only catchable after the fact.
 */
export async function withProject(
  resolver: RequestResolver,
  selector: string | null | undefined,
  run: (context: CommandContext, resolved: ResolvedProject) => Promise<McpToolResult>,
  options?: { alwaysAnnotate?: boolean },
): Promise<McpToolResult> {
  const resolved = resolver.resolveProject(selector);
  if ('error' in resolved) {
    return {
      content: [{ type: 'text' as const, text: resolved.error }],
      isError: true,
    };
  }
  const result = await run(resolved.context, resolved);
  if (resolved.isDefault && !options?.alwaysAnnotate) {
    return result;
  }
  return annotateWithProject(result, resolved);
}

/**
 * Append a standalone notice line to the first text block, the mirror of
 * `annotateWithProject`'s prepend. Used for advisory follow-ups that are not
 * errors: the call succeeded, and the line tells the agent what to do next.
 *
 * Left untouched on an `isError` result, so a refusal is never diluted by an
 * advisory note about a write that did not happen.
 */
export function appendNoticeLine(result: McpToolResult, notice: string): McpToolResult {
  if (result.isError) return result;
  const firstBlock = result.content[0];
  if (!firstBlock || firstBlock.type !== 'text') {
    return { ...result, content: [...result.content, { type: 'text' as const, text: notice }] };
  }
  return {
    ...result,
    content: [
      { type: 'text' as const, text: `${firstBlock.text}\n\n${notice}` },
      ...result.content.slice(1),
    ],
  };
}

/**
 * Strip characters that would corrupt a single-line embedding of the
 * project name (newlines, brackets) and cap length so a pathologically
 * long project name can't swamp the tool response or instructions
 * string. Project names are user-controlled at project creation time,
 * so while the realistic blast radius is tiny, this keeps downstream
 * line-based parsing robust.
 *
 * Exported so server-instructions.ts can reuse the same normalisation
 * when embedding names in the top-level MCP `instructions` string.
 */
export function sanitizeProjectName(name: string): string {
  const stripped = name.replace(/[\r\n\]]/g, ' ');
  return stripped.length > 60 ? `${stripped.slice(0, 57)}...` : stripped;
}

/**
 * Return the registered projects, other than the active one, that a task's
 * title or description names, each with how strongly it reads as the task's
 * destination (`project-mention.ts` holds the matching rules). Used by the
 * create_task routing check on a create that defaulted to the active project.
 *
 * This only catches the subset where the other project's name leaks into
 * the task content. The primary defense against misrouting is the
 * server `instructions` and the `project` selector guidance, which the
 * agent reads against the full user prompt.
 */
export function detectCrossProjectMention(
  resolver: RequestResolver,
  title: string,
  description: string,
): ProjectMention[] {
  return findProjectMentions(resolver.listProjects(), title, description);
}

/**
 * Prepend a `[Project: <name> (<shortId>)]` line to the first text
 * content block. Keeps downstream parsers (which already look at the
 * first line of handler output) working since the annotation is
 * visually obvious but doesn't change the shape of `data` or `message`
 * when the handler returned structured data.
 */
function annotateWithProject(result: McpToolResult, resolved: ResolvedProject): McpToolResult {
  const shortId = resolved.projectId.slice(0, 8);
  const safeName = sanitizeProjectName(resolved.projectName);
  const prefix = `[Project: ${safeName} (${shortId})]`;
  const firstBlock = result.content[0];
  if (!firstBlock || firstBlock.type !== 'text') {
    return {
      ...result,
      content: [{ type: 'text' as const, text: prefix }, ...result.content],
    };
  }
  return {
    ...result,
    content: [
      { type: 'text' as const, text: `${prefix}\n${firstBlock.text}` },
      ...result.content.slice(1),
    ],
  };
}
