/**
 * Tools for the groups the left panel sorts projects into (#1075). A project
 * goes in or out of one with `kangentic_update_project`. None is a
 * `commandHandlers` entry, so none is on a paired phone's allowlist.
 *
 * A refusal is thrown: the server turns it into a tool error the agent reads.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { notifyProjectListChanged } from '../../ipc/helpers/project-list-changed';
import type { IpcContext } from '../../ipc/ipc-context';
import type { ApprovalDeed } from '../../running-work-approval/owner-approval';
import { counted } from '../../shared/counted';
import { MUTATING_ANNOTATIONS } from './annotations';
import { answer } from './board-tools';
import type { McpToolResult } from './handler-helpers';
import { movedTo, requireFreeGroupName, requireGroup } from './left-panel-order';
import { IN_THE_LEFT_PANEL, withOwnersYes } from './owner-deed';
import type { RequestResolver } from './project-resolver';

export function registerGroupTools(server: McpServer, resolver: RequestResolver, callerSessionId: string | null): void {
  server.registerTool(
    'kangentic_create_group',
    {
      description: 'Add a group to the left panel. A group holds projects, each project holds boards. Put projects in it with kangentic_update_project.',
      inputSchema: z.object({
        name: z.string().describe('Name of the new group. Must differ from the other groups.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    ({ name }): Promise<McpToolResult> => resolver.changePlaces(async (context) => {
      const group = context.projectGroupRepo.create({ name: requireFreeGroupName(context, name) });
      notifyProjectListChanged(context);
      return answer([`Created group "${group.name}" (id: ${group.id}).`], { id: group.id, name: group.name });
    }),
  );

  server.registerTool(
    'kangentic_update_group',
    {
      description: 'Rename a group, or move it to another place among the groups in the left panel.',
      inputSchema: z.object({
        group: z.string().describe('Name or id of the group to change.'),
        name: z.string().optional().describe('New name. Must differ from the other groups.'),
        position: z.number().int().min(1).optional().describe('New place among the groups, 1 for the first.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    ({ group: selector, name, position }): Promise<McpToolResult> => resolver.changePlaces(async (context) => {
      if (name === undefined && position === undefined) throw new RefusalError('Pass name, position, or both. The group was not changed.');
      const group = requireGroup(context, selector);
      if (name !== undefined) context.projectGroupRepo.update(group.id, requireFreeGroupName(context, name, group.id));
      if (position !== undefined) {
        context.projectGroupRepo.reorder(movedTo(context.projectGroupRepo.list().map((candidate) => candidate.id), group.id, position));
      }
      notifyProjectListChanged(context);
      const names = context.projectGroupRepo.list().map((candidate) => `"${candidate.name}"`);
      return answer([`Updated group "${group.name}". Groups, in order: ${names.join(', ')}.`]);
    }),
  );

  server.registerTool(
    'kangentic_delete_group',
    {
      description: 'Delete a group. Its projects stay and become ungrouped. The user has to say yes first: the first call changes nothing and returns the question to ask them, and the same call after their yes deletes it.',
      inputSchema: z.object({
        group: z.string().describe('Name or id of the group to delete.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    ({ group: selector }): Promise<McpToolResult> => resolver.changePlaces((context) => {
      const { id } = requireGroup(context, selector);
      return withOwnersYes(context, callerSessionId, IN_THE_LEFT_PANEL, async () => describeGroupDelete(context, id), async ({ groupName }) => {
        context.projectGroupRepo.delete(id);
        notifyProjectListChanged(context);
        return answer([`Deleted group "${groupName}". Its projects are ungrouped.`]);
      });
    }),
  );
}

function describeGroupDelete(context: IpcContext, groupId: string): ApprovalDeed & { groupName: string } {
  const group = requireGroup(context, groupId);
  const projectIds = context.projectRepo.list().filter((project) => project.group_id === group.id).map((project) => project.id).sort();
  const subject = `group:${group.id}`;
  const stays = projectIds.length > 0 ? ` Its ${counted(projectIds.length, 'project')} will be ungrouped, and nothing in them changes.` : ' It holds no projects.';
  return {
    verb: 'delete',
    subject,
    key: [subject, group.name, ...projectIds].join('\n'),
    names: [{ kind: 'group', name: group.name }],
    question: `This deletes the group "${group.name}".${stays}\nDo you want to delete it?`,
    groupName: group.name,
  };
}
