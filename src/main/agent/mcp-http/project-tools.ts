/**
 * Cross-project tools. `kangentic_list_projects` lets an agent enumerate
 * every known Kangentic project (read from the global DB) without guessing
 * project names or IDs. The list is the only way an agent bound to project A
 * can discover that project B exists so it can pass `project: "B"` to the
 * other MCP tools.
 *
 * `kangentic_register_project` adds a project: an existing git folder, where
 * the calling agent works (`register-project.ts`). `kangentic_update_project`
 * changes its name, its group and its place in the left panel, and
 * `kangentic_delete_project` deletes one after the user's yes
 * (`delete-project.ts`). None is a `commandHandlers` entry, so none is on a
 * paired phone's allowlist.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { MUTATING_ANNOTATIONS, READ_ONLY_ANNOTATIONS } from './annotations';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { notifyProjectListChanged } from '../../ipc/helpers/project-list-changed';
import { answer } from './board-tools';
import { describeProjectDelete } from './delete-project';
import { projectOrderWith, requireGroup } from './left-panel-order';
import { IN_THE_LEFT_PANEL, withOwnersYes } from './owner-deed';
import type { RequestResolver } from './project-resolver';
import { refuseTakenName, type RegisterProjectOutcome } from './register-project';
import { mcpCommandReporter } from './tool-reporting';
import { PROJECT_SELECTOR_DESCRIPTION, type McpToolResult } from './handler-helpers';

export function registerProjectTools(server: McpServer, resolver: RequestResolver, callerSessionId: string | null = null): void {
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
        group: z.string().optional().describe('Name or id of the left panel group to put the project in. Omit to leave it ungrouped.'),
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

  server.registerTool(
    'kangentic_update_project',
    {
      description: 'Rename a project, put it in a left panel group or take it out of one, or move it to another place there. The folder, the repository and the boards do not change. Groups: kangentic_list_projects.',
      inputSchema: z.object({
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
        name: z.string().optional().describe('New name. Must differ from every other project\'s name. The folder keeps its name.'),
        group: z.string().nullable().optional().describe('Name or id of the group to put it in. null takes it out of its group.'),
        position: z.number().int().min(1).optional().describe('New place among the projects of its group, or among the ungrouped ones, 1 for the first.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    ({ project: selector, name, group: groupSelector, position }): Promise<McpToolResult> => resolver.changePlaces(async (context) => {
      if (name === undefined && groupSelector === undefined && position === undefined) {
        throw new RefusalError('Pass name, group, position, or several of them. The project was not changed.');
      }
      const resolved = resolver.resolveProject(selector);
      if ('error' in resolved) throw new RefusalError(resolved.error);
      const { projectId, projectName } = resolved;
      // Everything is checked before the first write, so a refusal changes nothing.
      const newName = name?.trim();
      if (newName !== undefined) {
        if (!newName) throw new RefusalError('A project needs a name. The project was not changed.');
        refuseTakenName(context, newName, projectId);
      }
      const group = typeof groupSelector === 'string' ? requireGroup(context, groupSelector) : null;

      const { projectRepo } = context;
      if (newName !== undefined) projectRepo.rename(projectId, newName);
      if (groupSelector !== undefined) projectRepo.setGroup(projectId, group?.id ?? null);
      if (position !== undefined) {
        projectRepo.reorder(projectOrderWith(projectRepo.listIncludingHidden(), projectId, position, (project) => !projectRepo.isHidden(project.id)));
      }
      notifyProjectListChanged(context);
      const changes = [
        ...(newName === undefined ? [] : [`it is now called "${newName}"`]),
        ...(groupSelector === undefined ? [] : [group ? `it is in the group "${group.name}"` : 'it is in no group']),
        ...(position === undefined ? [] : ['it moved in the left panel']),
      ];
      return answer([`Updated project "${projectName}": ${changes.join(', ')}.`]);
    }),
  );

  server.registerTool(
    'kangentic_delete_project',
    {
      description: 'Delete a project from Kangentic with its boards, tasks, backlog and worktrees. The repository and its branches stay. Refused for the project you work in or the one open in Kangentic, while anything runs in it or an unfinished workflow uses it, and when a worktree has uncommitted files or cannot be read. The user has to say yes first: the first call changes nothing and returns the question to ask them, and the same call after their yes deletes it.',
      inputSchema: z.object({
        project: z.string().min(1).describe('Name or id of the project to delete. There is no default.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    ({ project: selector }): Promise<McpToolResult> => resolver.changePlaces(async (context) => {
      // A blank selector would resolve to the caller's own project.
      if (!selector.trim()) throw new RefusalError('Nothing was deleted. Pass the project to delete.');
      const resolved = resolver.resolveProject(selector);
      if ('error' in resolved) throw new RefusalError(resolved.error);
      const { projectId } = resolved;
      const connection = resolver.resolveProject(undefined);
      // The project the connection names, and the one the caller's session runs in. A caller
      // whose session is not found cannot be answered for, so `withOwnersYes` refuses it.
      const callerSession = callerSessionId ? context.sessionManager.getSession(callerSessionId) : undefined;
      const callerProjectIds = new Set([
        ...('error' in connection ? [] : [connection.projectId]),
        ...(callerSession ? [callerSession.projectId] : []),
      ]);
      // Loaded here, not at the top: it reaches most of main, this server included. And before the
      // checks, since a wait between the last of them and the delete would let something start.
      const { deleteProject } = await import('../../ipc/handlers/projects');
      return withOwnersYes(
        context, callerSessionId, IN_THE_LEFT_PANEL,
        () => describeProjectDelete(context, projectId, callerProjectIds),
        async ({ projectName }) => {
          try {
            const { folderLeft } = await deleteProject(context, projectId, () => notifyProjectListChanged(context));
            return answer([
              `Deleted project "${projectName}".`,
              ...(folderLeft ? [`Another program holds files in ${folderLeft.path} on the user's computer, so that folder is still there. Tell them.`] : []),
            ]);
          } catch (error) {
            // The delete can stop partway, so the panel reads what is left.
            notifyProjectListChanged(context);
            throw error;
          }
        },
      );
    }),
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
    ...(board.names ? [`Those are the home board's. The project's boards: ${board.names.map((name) => `"${name}"`).join(', ')}.`] : []),
    ...(outcome.groupName ? [`Group: "${outcome.groupName}".`] : []),
    ...(outcome.goneGroupName ? [`The group "${outcome.goneGroupName}" was deleted meanwhile, so the project is in no group.`] : []),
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
