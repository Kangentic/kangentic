import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { callHandler, withProject, PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';
import { BOARD_PROMPT_MESSAGE_MAX_CHARS, BOARD_PROMPT_NAME_MAX_CHARS } from '../../../shared/board/board-prompts';
import { ICON_NAME_MAX_CHARS } from '../../board-prompts/prompt-icons';

const PROMPT_SELECTOR_DESCRIPTION = 'The prompt\'s name (case-insensitive) or id. Use kangentic_list_prompts to see them.';
const ICON_DESCRIPTION = 'A Lucide icon name in kebab-case (e.g. "rocket", "bug", "git-pull-request"), from lucide.dev/icons. An unknown name is refused with the closest names.';
const POSITION_DESCRIPTION = 'The prompt\'s 1-based place in the Prompts menu (1 is first).';
const SCOPE_DESCRIPTION = 'Where the prompt is saved: "team" in kangentic.json, shared with the team through git, or "personal" in kangentic.local.json on this computer.';

/**
 * Register the saved prompt tools.
 *
 * A saved prompt is a named message the user sends often. The Prompts menu
 * offers it on the board toolbar (a new Command Terminal opens with it), a
 * task's header and menu (it goes to the task's agent, or is held for its next
 * one), and a Command Terminal's menu. These tools let an agent save one when
 * the user says "I type this a lot, save it as a prompt", and keep them tidy.
 *
 * Prompts live in the project's board files, `kangentic.json` (team) and
 * `kangentic.local.json` (personal), so every tool takes `project`. The
 * starters Kangentic ships are listed with scope `built-in` until changed: an
 * update saves the change, a delete hides the starter until Settings > Prompts >
 * Presets puts it back.
 */
export function registerPromptTools(server: McpServer, resolver: RequestResolver): void {
  // --- kangentic_list_prompts ---
  server.registerTool(
    'kangentic_list_prompts',
    {
      description: 'List the project\'s saved prompts in Prompts menu order, the built-in starters included. Returns each prompt\'s position, id, name, icon, scope ("built-in", "team" or "personal"), and its full message. Check here before saving a prompt, so you update one that already says the same thing instead of adding a near duplicate.',
      inputSchema: z.object({
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ project }) => withProject(resolver, project, (ctx) => callHandler('list_prompts', {}, ctx, 'Failed to list prompts')),
  );

  // --- kangentic_create_prompt ---
  server.registerTool(
    'kangentic_create_prompt',
    {
      description: 'Save a new prompt to the project\'s Prompts menu: a named message the user can send to a new Command Terminal, a task\'s agent, or a running Command Terminal in one click. Use it when the user asks to save something they type often. Names are unique in a project, case-insensitive; a clash is refused with the existing prompt\'s id so you can update it instead. Write the message as the user would type it to an agent. It may use task template variables such as {{title}} or {{branchName}}, filled in when it is sent to a task.',
      inputSchema: z.object({
        name: z.string().max(BOARD_PROMPT_NAME_MAX_CHARS).describe('The menu label, short and unique in this project (e.g. "Review this PR").'),
        message: z.string().max(BOARD_PROMPT_MESSAGE_MAX_CHARS).describe('The message the prompt sends. Newlines are kept.'),
        icon: z.string().max(ICON_NAME_MAX_CHARS).optional().describe(`${ICON_DESCRIPTION} Omit for the default message icon.`),
        position: z.number().int().min(1).optional().describe(`${POSITION_DESCRIPTION} Omit to put it last.`),
        scope: z.enum(['team', 'personal']).optional().describe(`${SCOPE_DESCRIPTION} Omit for team.`),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ name, message, icon, position, scope, project }) => withProject(resolver, project, (ctx) => callHandler('create_prompt', {
      name, message, icon, position, scope,
    }, ctx, 'Failed to save prompt'), { alwaysAnnotate: true }),
  );

  // --- kangentic_update_prompt ---
  server.registerTool(
    'kangentic_update_prompt',
    {
      description: 'Change a saved prompt: rename it, rewrite its message, change its icon, move it in the menu, or move it between team and personal. Fields you omit stay as they are. On a built-in starter this saves only what you changed, in the scope you name (team by default).',
      inputSchema: z.object({
        prompt: z.string().describe(PROMPT_SELECTOR_DESCRIPTION),
        name: z.string().max(BOARD_PROMPT_NAME_MAX_CHARS).optional().describe('New menu label, unique in this project.'),
        message: z.string().max(BOARD_PROMPT_MESSAGE_MAX_CHARS).optional().describe('New message. Replaces the whole message.'),
        icon: z.string().max(ICON_NAME_MAX_CHARS).optional().describe(ICON_DESCRIPTION),
        position: z.number().int().min(1).optional().describe(`${POSITION_DESCRIPTION} Omit to leave it where it is.`),
        scope: z.enum(['team', 'personal']).optional().describe(`${SCOPE_DESCRIPTION} Omit to leave it where it is.`),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ prompt, name, message, icon, position, scope, project }) => withProject(resolver, project, (ctx) => callHandler('update_prompt', {
      prompt, name, message, icon, position, scope,
    }, ctx, 'Failed to update prompt'), { alwaysAnnotate: true }),
  );

  // --- kangentic_delete_prompt ---
  server.registerTool(
    'kangentic_delete_prompt',
    {
      description: 'Delete a saved prompt from the project\'s Prompts menu. Deleting a built-in starter hides it; Settings > Prompts > Presets puts it back.',
      inputSchema: z.object({
        prompt: z.string().describe(PROMPT_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ prompt, project }) => withProject(resolver, project, (ctx) => callHandler('delete_prompt', {
      prompt,
    }, ctx, 'Failed to delete prompt'), { alwaysAnnotate: true }),
  );
}
