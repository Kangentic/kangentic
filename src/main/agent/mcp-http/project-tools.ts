/**
 * Cross-project tools. `kangentic_list_projects` lets an agent enumerate
 * every known Kangentic project (read from the global DB) without guessing
 * project names or IDs. The list is the only way an agent bound to project A
 * can discover that project B exists so it can pass `project: "B"` to the
 * other MCP tools.
 *
 * `kangentic_register_project` adds a project: an existing git folder, where
 * the calling agent works (`register-project.ts`). Neither is a
 * `commandHandlers` entry, so neither is on a paired phone's allowlist.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { MUTATING_ANNOTATIONS, READ_ONLY_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';
import type { RegisterProjectOutcome } from './register-project';
import { mcpCommandReporter } from './tool-reporting';
import type { McpToolResult } from './handler-helpers';

export function registerProjectTools(server: McpServer, resolver: RequestResolver): void {
  server.registerTool(
    'kangentic_list_projects',
    {
      description: 'List every Kangentic project registered on this machine. Returns name, id, path, and last-opened timestamp for each project, its group, its boards when it has several, plus an isActive flag marking the project the MCP client is bound to. A project on a remote host shows its path on that host. Use the returned name or id as the `project` argument on any other kangentic_* tool to route that call to a different project.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const projects = resolver.listProjects();
      if (projects.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'No projects registered.' }],
        };
      }
      const { groups, byProjectId } = resolver.describePlaces();
      const lines = projects.map((project) => {
        const { group, boards } = byProjectId.get(project.id) ?? {};
        const placeTag = `${group === undefined ? '' : `, group: "${group}"`}${boards === undefined ? '' : `, boards: ${boards.map((board) => `"${board}"`).join(', ')}`}`;
        const activeTag = project.isActive ? ' [active]' : '';
        const hostTag = project.hostId ? ` on host ${project.hostId}` : '';
        // host-value-ok: listProjects already holds the host path here
        return `- ${project.name}${activeTag} (id: ${project.id}, path: ${project.path}${hostTag}, lastOpened: ${project.lastOpened}${placeTag})`;
      });
      if (groups.length > 0) {
        lines.push(`Groups, in order: ${groups.map((group) => `"${group.name}" (id: ${group.id})`).join(', ')}. A group is not a \`project\` argument.`);
      }
      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
        structuredContent: { items: projects.map((project) => ({ ...project, ...byProjectId.get(project.id) })), ...(groups.length > 0 ? { groups } : {}) },
      };
    },
  );

  server.registerTool(
    'kangentic_register_project',
    {
      description: 'Register an existing git repository folder as a new Kangentic project, without opening it or asking the user. The folder is looked for where you work: on this computer for a local project, on the SSH host for a project on a host (pass `host` to name another host). Refuses a relative or missing path, a folder that is not a git repository, a Kangentic task worktree, a folder already registered, and a name another project has. The folder\'s kangentic.json, when it has one, sets up the board now. Returns the new project\'s name and id: pass either as `project` to any other kangentic_* tool in this same session.',
      inputSchema: z.object({
        path: z.string().describe('Absolute path of the repository folder, on the host for a project on an SSH host.'),
        name: z.string().optional().describe('Project name. Defaults to the folder name. Must differ from every other project\'s name.'),
        baseBranch: z.string().optional().describe('Branch new task worktrees start from. Defaults to kangentic.json\'s defaultBaseBranch, else the checked-out branch, else main.'),
        host: z.string().optional().describe('SSH host id or name the folder is on. Omit to use the host of the project you work in, or this computer.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args): Promise<McpToolResult> => {
      try {
        const outcome = await resolver.registerProject(args);
        return {
          content: [{ type: 'text' as const, text: describeRegistration(outcome) }],
          structuredContent: registrationData(outcome),
        };
      } catch (error) {
        // A refusal (`RefusalError`) is the reporter's expected class and is skipped; anything else is a defect.
        mcpCommandReporter.report(error, { tags: { command: 'register_project' } });
        return {
          content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  );
}

/** The reply an agent reads: what it can call next, then what was decided for it. */
export function describeRegistration(outcome: RegisterProjectOutcome): string {
  const { project, board, baseBranch } = outcome;
  const where = outcome.location === 'host' ? ` on host ${outcome.hostName ?? outcome.hostId}` : '';
  const lines = [
    `Registered "${project.name}" (id: ${project.id}) at ${outcome.agentPath}${where}.`,
    `It is routable now: pass project: "${project.name}" to any kangentic_* tool. The user's open board did not change.`,
    board.source === 'kangentic.json'
      ? `Board: set up from kangentic.json. Columns: ${board.columns.join(', ')}.`
      : `Board: the default columns (${board.columns.join(', ')}).`,
    `Base branch: ${baseBranch.effective} (from ${baseBranch.source}).`,
  ];
  if (baseBranch.overrodeTeamFile) {
    lines.push(`kangentic.json names ${baseBranch.overrodeTeamFile}, so ${baseBranch.effective} was written to kangentic.local.json, which git ignores.`);
  }
  for (const warning of [...board.warnings, ...baseBranch.warnings]) lines.push(`Warning: ${warning}`);
  lines.push('The project list in this session\'s server instructions updates when the MCP client reconnects. kangentic_list_projects shows it now.');
  return lines.join('\n');
}

function registrationData(outcome: RegisterProjectOutcome): Record<string, unknown> {
  return {
    id: outcome.project.id,
    name: outcome.project.name,
    path: outcome.agentPath,
    location: outcome.location,
    ...(outcome.hostId ? { shellFolder: outcome.shellFolder, hostId: outcome.hostId } : {}),
    board: outcome.board,
    baseBranch: outcome.baseBranch,
  };
}
