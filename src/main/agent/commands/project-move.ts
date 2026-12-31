import fs from 'node:fs';
import { boardNameOf } from '../../../shared/board/project-boards';
import type { ProjectBoard, Swimlane, Task } from '../../../shared/types';
import { SessionRepository } from '../../db/repositories/session-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { TaskRepository } from '../../db/repositories/task-repository';
import type { ApprovalDeed } from '../../running-work-approval/owner-approval';
import { isInWorkflow } from '../../workflows/workflow-home';
import { localArtifactsMoveRefusal } from './artifact-commands';
import { requireBoard } from './board-resolver';
import { resolveColumn } from './column-resolver';
import { listOf, workAtRisk } from './running-work-guard';
import { resolveTask } from './task-resolver';
import type { CommandContext } from './types';

/**
 * Whether a task may go to another project, and what the user has to agree to
 * first (#1075). The move makes a new task there and deletes this one, so a
 * task that was started loses its agent, its conversation and its worktree.
 */

export interface ProjectMoveParams {
  taskId: string;
  column?: string | null;
  board?: string | null;
}

export interface ProjectMove {
  task: Task;
  onBoard: { board: ProjectBoard; several: boolean };
  column: Swimlane;
  /** It has an agent, a worktree or a conversation, which do not go with it. */
  started: boolean;
}

/** Where the task would land, or why it may not go. Reads only. */
export function planProjectMove(params: ProjectMoveParams, source: CommandContext, target: CommandContext): ProjectMove | { error: string } {
  if (!params.taskId) return { error: 'taskId is required' };
  const sourceDb = source.getProjectDb();
  const task = resolveTask(new TaskRepository(sourceDb), params.taskId);
  if (!task) return { error: `Task "${params.taskId}" not found` };
  // A relocation makes a NEW task (new id, new number), which would orphan the
  // task's workflow links. A workflow already puts a task on any board it needs.
  if (isInWorkflow(task, source.projectId)) {
    return { error: `Task #${task.display_id} is in a workflow and cannot be moved to another project. Remove it from the workflow first (kangentic_remove_from_workflow).` };
  }
  const sourceColumn = new SwimlaneRepository(sourceDb).getById(task.swimlane_id);
  if (task.archived_at || sourceColumn?.role === 'done') {
    return { error: `Task #${task.display_id} is Done and cannot be moved to another project. Move it to To Do first if it has more work.` };
  }
  // Its local artifacts live in this project's folder, keyed by this task's id, and the move makes a new task.
  if ((task.local_artifacts ?? []).length > 0) {
    return { error: `Task #${task.display_id} has local artifacts, which cannot move to another project. Keep the task here, or ask the owner to delete its artifacts first.` };
  }

  const targetDb = target.getProjectDb();
  const onBoard = requireBoard(targetDb, target, params.board, 'The task did not move.');
  if ('error' in onBoard) return onBoard;
  const resolution = resolveColumn(targetDb, params.column ?? null, onBoard.board.id, 'todo', {
    refuseDone: 'a relocated task cannot land there',
  });
  if ('error' in resolution) return { error: resolution.error };

  const started = Boolean(task.session_id)
    || source.hasLiveOrStartingSession?.(task.id) === true
    // host-value-ok: a stand-in exists exactly while its worktree does on the host
    || Boolean(task.worktree_path && fs.existsSync(task.worktree_path))
    || (sourceColumn?.role !== 'todo' && new SessionRepository(sourceDb).listIdsForTask(task.id).length > 0);
  return { task, onBoard, column: resolution.swimlane, started };
}

interface ProjectInMove {
  context: CommandContext;
  projectName: string;
  /** Set when another project has the same name (`ResolvedProject`). */
  folderIfNameShared?: string;
}

/** A project as the question writes it, with its folder when the name is not enough. */
function projectInWords(project: ProjectInMove): string {
  return `the project "${project.projectName}"${project.folderIfNameShared ? ` at ${project.folderIfNameShared}` : ''}`;
}

function namesOf(project: ProjectInMove): ApprovalDeed['names'] {
  return [
    { kind: 'project', name: project.projectName },
    ...(project.folderIfNameShared ? [{ kind: 'folder' as const, path: project.folderIfNameShared }] : []),
  ];
}

/** Said to the user before the move and to the agent after it. The link is a pull request of the old project's repository. */
export function pullRequestStaysNote(task: Pick<Task, 'pr_url'>): string {
  return task.pr_url ? ` Its link to ${task.pr_url} does not go with it.` : '';
}

/**
 * What the user has to say yes to before a started task goes, null for a task
 * that loses nothing, or why it may not go at all.
 */
export async function describeProjectMove(
  params: ProjectMoveParams,
  source: ProjectInMove,
  target: ProjectInMove,
  callerTaskId: string | null,
): Promise<{ deed: ApprovalDeed | null } | { error: string }> {
  const move = planProjectMove(params, source.context, target.context);
  if ('error' in move) return move;
  const { task, onBoard, column } = move;
  // The disk, since the row's list can lag it.
  const artifactsRefusal = await localArtifactsMoveRefusal(task.id, source.context);
  if (artifactsRefusal) return { error: artifactsRefusal };
  if (!move.started) return { deed: null };
  if (task.id === callerTaskId) {
    return { error: `You are working on task #${task.display_id}, and the move would end your session. Ask the user to have a Command Terminal move it.` };
  }

  const work = await source.context.readTaskRunningWork?.(task, source.context.projectId);
  if (!work) return { error: `Task #${task.display_id}'s running work could not be read, so it was not moved.` };
  const lost = workAtRisk(work, { kind: 'delete' });
  const board = boardNameOf(onBoard.board);
  const place = `${onBoard.several ? `the board "${board}" in ` : ''}${projectInWords(target)}`;
  const subject = `project-move:${source.context.projectId}:${task.id}`;
  return {
    deed: {
      verb: 'move',
      subject,
      key: [subject, target.context.projectId, onBoard.board.id, column.id, ...lost].join('\n'),
      names: [
        { kind: 'task', displayId: task.display_id },
        ...namesOf(source),
        ...namesOf(target),
        ...(onBoard.several ? [{ kind: 'board' as const, name: board }] : []),
      ],
      question: `This moves task #${task.display_id} "${task.title}" from ${projectInWords(source)} to ${place}. `
        + `It becomes a new task there. Its conversation and worktree do not go with it.${pullRequestStaysNote(task)}`
        + (lost.length > 0 ? ` It has ${listOf(lost)}, which would be lost.` : '')
        + '\nDo you want to move it?',
    },
  };
}
