/**
 * What stands between an agent and deleting a project (#1075). The user's own
 * delete, in the left panel, asks its own question and has none of these.
 *
 * A project delete ends every agent in it and removes `.kangentic/` whole, the
 * worktrees included, and nothing brings those back. So each check here refuses,
 * and a check that cannot be answered refuses too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { Project, Task } from '../../../shared/types';
import { getProjectDb, projectDbPath } from '../../db/database';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { BoardRepository } from '../../db/repositories/board-repository';
import { TaskRepository } from '../../db/repositories/task-repository';
import { WorkflowRepository } from '../../db/repositories/workflow-repository';
import { isSpareWorktreeFolder } from '../../git/spare-worktree';
import { readCheckoutLoss } from '../../git/worktree-head';
import type { IpcContext } from '../../ipc/ipc-context';
import { isFolderOfAnotherInstall } from '../../project-ownership/project-ownership';
import { setAsideRootFor } from '../../project-ownership/set-aside';
import { agentPathsForProject } from '../../remote/host-paths';
import type { ApprovalDeed } from '../../running-work-approval/owner-approval';
import { counted } from '../../shared/counted';
import { isSamePath } from '../../shared/paths';
import { workflowOfTask } from '../../workflows/workflow-home';
import { draftsPlannedInProject } from '../../workflows/workflow-tasks';
import { IN_THE_LEFT_PANEL } from './owner-deed';

export interface ProjectDeleteDeed extends ApprovalDeed {
  projectName: string;
}

function refusal(reason: string): RefusalError {
  return new RefusalError(`Nothing was deleted. ${reason}`);
}

/**
 * The question to ask before a project goes, or a refusal when an agent may not
 * delete it now. Asked before the user is, and again after their yes.
 *
 * The slow reads come first. What can change in a moment (a started agent, a
 * new task) is read last with no await after it, so the delete that follows
 * acts on what is true then.
 */
export async function describeProjectDelete(
  context: IpcContext,
  projectId: string,
  callerProjectIds: ReadonlySet<string>,
): Promise<ProjectDeleteDeed> {
  const before = context.projectRepo.getById(projectId);
  if (!before) throw refusal('That project is no longer there.');
  if (callerProjectIds.has(projectId)) {
    throw refusal(`You work in "${before.name}", and an agent cannot delete the project it works in. ${IN_THE_LEFT_PANEL}`);
  }
  const db = getProjectDb(projectId);
  if (await isFolderOfAnotherInstall(before.path, projectDbPath(projectId), db)) { // host-value-ok: the marker is in this computer's folder for the project
    throw refusal(`The folder of "${before.name}" belongs to another Kangentic install, and deleting the project would remove that one's files.`);
  }
  const tasks = new TaskRepository(db);
  const worktrees = await requireNothingToLose(before, [...tasks.list(), ...tasks.listArchived()]);

  // No await below this line.
  const project = context.projectRepo.getById(projectId);
  if (!project) throw refusal('That project is no longer there.');
  if (context.currentProjectId === projectId) {
    throw refusal(`"${project.name}" is the project open in Kangentic. Ask the user to open another one first, or to delete it in the left panel.`);
  }
  if (context.sessionManager.hasLiveOrStartingSessionInProject(projectId)) {
    throw refusal(`An agent or a terminal is running in "${project.name}". It has to be stopped first.`);
  }
  const workflows = unfinishedWorkflowsUsing(context, projectId);
  if (workflows.length > 0) {
    throw refusal(`"${project.name}" is used by ${counted(workflows.length, 'unfinished workflow')}: ${workflows.map((title) => `"${title}"`).join(', ')}. Each has to finish or be deleted first.`);
  }

  const boardIds = new BoardRepository(db).list().map((board) => board.id);
  const taskIds = [...tasks.list(), ...tasks.listArchived()].map((task) => task.id);
  const backlogIds = new BacklogRepository(db).list().map((item) => item.id);
  const paths = agentPathsForProject(project);
  const counts = [
    counted(boardIds.length, 'board'),
    counted(taskIds.length, 'task'),
    ...(backlogIds.length > 0 ? [counted(backlogIds.length, 'backlog item')] : []),
  ];
  const worktreeCount = counted(worktrees.length, 'worktree');
  // A delete touches nothing on a host.
  const what = paths.location === 'host'
    ? `with its ${counts.join(', ')}. On the host, the repository, its branches and ${worktreeCount} stay.`
    : `with its ${[...counts, worktreeCount].join(', ')}. The repository and its branches stay.`;
  const subject = `project:${projectId}`;
  return {
    verb: 'delete',
    subject,
    key: [subject, project.name, paths.projectFolder, ...boardIds.sort(), ...taskIds.sort(), ...backlogIds.sort(), ...[...worktrees].sort()].join('\n'),
    names: [{ kind: 'project', name: project.name }, { kind: 'folder', path: paths.projectFolder }],
    question: `This deletes the project "${project.name}" at ${paths.projectFolder}, ${what}\nDo you want to delete it?`,
    projectName: project.name,
  };
}

/** The project's worktree folders, once none holds work that is nowhere else. */
async function requireNothingToLose(project: Project, tasks: readonly Task[]): Promise<string[]> {
  const folders = await worktreeFoldersIn(project, tasks);
  // Deleting a project leaves everything on its host where it is.
  if (project.remote) return folders;
  const read = await Promise.all(folders.map(async (folder) => ({ name: path.basename(folder), loss: await readCheckoutLoss(folder) })));
  const named = (loss: (typeof read)[number]['loss']): string => read.filter((entry) => entry.loss === loss).map((entry) => entry.name).join(', ');
  const reasons = [
    { names: named('uncommitted'), text: 'have uncommitted files' },
    { names: named('commits-on-no-branch'), text: 'have commits that are on no branch' },
    { names: named('own-repository'), text: 'are repositories of their own' },
    { names: named('unreadable'), text: 'could not be read' },
  ].filter((reason) => reason.names);
  if (reasons.length > 0) {
    throw refusal(
      `Worktrees of "${project.name}" may hold work that is nowhere else. ${reasons.map((reason) => `These ${reason.text}: ${reason.names}.`).join(' ')} ${IN_THE_LEFT_PANEL}`,
    );
  }
  return folders;
}

/**
 * Every folder a delete would take a checkout from: the ones tasks name, and
 * the ones on disk that no task does, such as one an agent made by hand or one
 * the orphan sweep set aside. A spare holds nobody's work.
 *
 * A project on a host has only stand-ins here, so its tasks name its worktrees.
 */
async function worktreeFoldersIn(project: Project, tasks: readonly Task[]): Promise<string[]> {
  const recorded = tasks.flatMap((task) => (task.worktree_path ? [task.worktree_path] : [])); // host-value-ok: a remote project's are only counted
  // A folder that is gone may be on a drive that is not plugged in, so its worktrees are unread, not absent.
  if (project.remote || !fs.existsSync(project.path)) return recorded; // host-value-ok: tested only for a project on this computer
  const roots = [path.join(project.path, '.kangentic', 'worktrees'), setAsideRootFor(project.path, 'worktrees')]; // host-value-ok: a project on this computer
  const onDisk = (await Promise.all(roots.map(foldersWithContent))).flat();
  const elsewhere = recorded.filter((folder) => fs.existsSync(folder) && !onDisk.some((known) => isSamePath(known, folder)));
  return [...onDisk, ...await withContent(elsewhere)];
}

/** The folders in a folder that hold anything. A missing folder has none, and one that cannot be listed throws. */
async function foldersWithContent(root: string): Promise<string[]> {
  let names: string[];
  try {
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    names = entries.filter((entry) => entry.isDirectory() && !isSpareWorktreeFolder(entry.name)).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return withContent(names.map((name) => path.join(root, name)));
}

/** An empty folder is what a removal leaves while a program still holds it, and is no checkout. */
async function withContent(folders: string[]): Promise<string[]> {
  const contents = await Promise.all(folders.map((folder) => fs.promises.readdir(folder)));
  return folders.filter((_folder, index) => contents[index].length > 0);
}

/**
 * The titles of the unfinished workflows a delete would break: the project's
 * own, the ones its tasks are in, and the ones that plan a task in it.
 */
function unfinishedWorkflowsUsing(context: IpcContext, projectId: string): string[] {
  const db = getProjectDb(projectId);
  const titleById = new Map(new WorkflowRepository(db).listOpen().map((workflow) => [workflow.id, workflow.title]));
  // One that cannot be read throws out of here, as for a board's delete.
  for (const membership of new TaskRepository(db).listWorkflowMemberships()) {
    const workflow = workflowOfTask(membership, projectId);
    if (workflow && workflow.state !== 'done') titleById.set(workflow.id, workflow.title);
  }
  for (const workflow of draftsPlannedInProject(context, projectId)) titleById.set(workflow.id, workflow.title);
  return [...titleById.values()];
}
