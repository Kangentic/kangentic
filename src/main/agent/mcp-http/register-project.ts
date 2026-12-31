/**
 * What `kangentic_register_project` does: register an existing git folder as a
 * Kangentic project from an agent's call, without opening it, so an agent that
 * set up a new repository can move tasks onto its board in the same session.
 *
 * The folder is looked for where the calling agent works. A project on this
 * computer registers a folder here; a project on an SSH host registers a folder
 * on that host, as a remote project on the same host (#913), because Kangentic
 * copies no code between the two: a remote project's repository lives on its host.
 * `host` names a host explicitly.
 *
 * Registration never changes the project the user has open. It creates the
 * project the way the Add project flow does (`registerLocalProject`,
 * `createProjectFromInput`), so both refuse the same folders, then:
 *   - applies the folder's `kangentic.json` to the new board now, never at the
 *     first open: a task the agent moves in would otherwise sit in a seeded lane
 *     that the first open's apply hides as a ghost;
 *   - writes the base branch the caller chose, or the team file's, or the
 *     checked-out branch, over the one a new project copies from the last project;
 *   - tells the sidebar.
 *
 * Every refusal is a `RefusalError` with the fix in its text, so the agent can
 * correct its call. The MCP server rebuilds its resolver per request, so the
 * new project resolves by name or id on the very next call.
 */
import path from 'node:path';
import fs from 'node:fs';
import type { IpcContext } from '../../ipc/ipc-context';
import type { AppConfig, Project, ValueLocation } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { englishText } from '../../../shared/i18n/english';
import { isGitRepo } from '../../git/git-checks';
import { isKangenticWorktree } from '../../git/kangentic-worktree-path';
import { runGitWithTimeout } from '../../git/git-spawn';
import { ensureLocalIgnores } from '../../ipc/helpers/project-setup';
import { notifyProjectListChanged } from '../../ipc/helpers/project-list-changed';
import { resolveProjectDefaultBaseBranch } from '../../ipc/helpers/default-base-branch';
import {
  createProjectFromInput,
  findProjectAtPath,
  registerLocalProject,
  syncProjectMcpConfig,
} from '../../ipc/helpers/project-create';
import { LOCAL_FILE, TEAM_FILE, isJsonObject, parseConfigJson } from '../../config/board-config/config-helpers';
import { atomicWriteJson } from '../../config/board-config/atomic-write';
import { getProjectDb } from '../../db/database';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { agentPathsForProject } from '../../remote/host-paths';
import {
  HOST_TEAM_FILE_MAX_BYTES,
  HOST_TEAM_TOO_LARGE_REASON,
  classifyHostTeamRead,
  hostTeamFilePath,
} from '../../remote/remote-board-config';
import { BoardRepository } from '../../db/repositories/board-repository';
import { boardNameOf } from '../../../shared/board/project-boards';
import { requireGroup } from './left-panel-order';
import { mcpCommandReporter } from './tool-reporting';

/** A git read here or on a host. Each is one short command, so a slow one is a host that cannot answer. */
const GIT_READ_TIMEOUT_MS = 15_000;

export interface RegisterProjectInput {
  /** The folder: an absolute path on this computer, or on the host the project is registered on. */
  path: string;
  name?: string;
  baseBranch?: string;
  /** An SSH host's id or name. Omitted, the folder is where the calling project is. */
  host?: string;
  /** The left panel group to put it in, by name or id. */
  group?: string;
}

/** Why a base branch was chosen, in the order the choice is made. */
export type BaseBranchSource = 'argument' | 'kangentic.json' | 'checked-out branch' | 'default';

export interface RegisterProjectOutcome {
  project: Project;
  /** The folder as the agent names it: the host's path for a remote project. */
  agentPath: string;
  location: ValueLocation;
  /** A remote project only: this computer's stand-in folder and the host. */
  shellFolder?: string;
  hostId?: string;
  hostName?: string;
  /** The group it was put in, when the caller named one. */
  groupName?: string;
  /** The group the caller named, when it was deleted while the project was registered. */
  goneGroupName?: string;
  board: {
    source: 'kangentic.json' | 'default columns';
    /** The home board's columns. */
    columns: string[];
    /** Every board's name, when kangentic.json sets up several. */
    names?: string[];
    warnings: string[];
  };
  baseBranch: {
    /** What new worktrees branch from, as the project now resolves it. */
    effective: string;
    source: BaseBranchSource;
    /** The caller's branch overrode a different `kangentic.json` value, in `kangentic.local.json`. */
    overrodeTeamFile: string | null;
    warnings: string[];
  };
}

/**
 * Registrations run one at a time. Each checks the folder and the name against
 * the project list and creates the project after awaits (agent detection, the
 * host's answers), so two calls for one folder, from two agents or a retry,
 * would otherwise both pass the checks and register it twice.
 */
let registrationQueue: Promise<unknown> = Promise.resolve();

/**
 * Register a folder as a project for an agent. `caller` is the project the
 * agent's MCP URL names: its host, if any, is where the folder is looked for.
 */
export function registerProjectForAgent(
  context: IpcContext,
  caller: Project | undefined,
  input: RegisterProjectInput,
): Promise<RegisterProjectOutcome> {
  const registration = registrationQueue.then(() => registerOnce(context, caller, input));
  // report-ok: the caller awaits `registration` and gets its rejection; the queue only waits for it to settle.
  registrationQueue = registration.catch(() => undefined);
  return registration;
}

async function registerOnce(
  context: IpcContext,
  caller: Project | undefined,
  input: RegisterProjectInput,
): Promise<RegisterProjectOutcome> {
  const requestedName = input.name?.trim();
  if (input.name !== undefined && !requestedName) {
    throw new RefusalError('name is empty. Omit it to use the folder\'s name, or pass the name the project should have.');
  }
  const requestedBranch = input.baseBranch?.trim();
  if (input.baseBranch !== undefined && !isPlainBranchName(requestedBranch ?? '')) {
    throw new RefusalError(`"${input.baseBranch}" is not a branch name. Pass a branch such as main, or omit baseBranch.`);
  }
  // Refused before anything is registered, not after.
  const requestedGroup = input.group === undefined ? null : requireGroup(context, input.group);
  const hostId = resolveTargetHost(context, caller, input.host);
  const outcome = await (hostId
    ? registerOnHost(context, hostId, input.path, requestedName, requestedBranch)
    : registerHere(context, input.path, requestedName, requestedBranch));
  const group = requestedGroup && context.projectGroupRepo.list().find((candidate) => candidate.id === requestedGroup.id);
  if (group) {
    context.projectRepo.setGroup(outcome.project.id, group.id);
    notifyProjectListChanged(context);
  }
  const boards = new BoardRepository(getProjectDb(outcome.project.id)).list();
  return {
    ...outcome,
    ...(group ? { groupName: group.name } : {}),
    ...(requestedGroup && !group ? { goneGroupName: requestedGroup.name } : {}),
    ...(boards.length > 1 ? { board: { ...outcome.board, names: boards.map(boardNameOf) } } : {}),
  };
}

async function registerHere(
  context: IpcContext,
  requestedPath: string,
  requestedName: string | undefined,
  requestedBranch: string | undefined,
): Promise<RegisterProjectOutcome> {
  if (!path.isAbsolute(requestedPath)) {
    throw new RefusalError(`${requestedPath} is not an absolute path. Pass the folder's full path.`);
  }
  // Windows reads `/home/dev/repo` or Git Bash's `/c/repo` as a folder on the current drive.
  if (process.platform === 'win32' && /^[\\/](?![\\/])/.test(requestedPath)) {
    throw new RefusalError(`${requestedPath} has no drive letter. Pass a Windows path such as C:\\repos\\app, or pass host for a folder on an SSH host.`);
  }
  const folder = path.resolve(requestedPath);
  const existing = findProjectAtPath(context.projectRepo.list(), folder);
  if (existing) throw alreadyRegistered(existing);
  let isDirectory: boolean;
  try {
    isDirectory = fs.statSync(folder).isDirectory();
  } catch {
    // report-ok: a path that cannot be read is the answer the refusal gives.
    throw new RefusalError(`${folder} does not exist. Create the repository first, then register it.`);
  }
  if (!isDirectory) throw new RefusalError(`${folder} is a file, not a folder.`);
  if (!isGitRepo(folder)) {
    throw new RefusalError(`${folder} is not a git repository. Run git init there (and make a first commit), then register it.`);
  }
  refuseKangenticWorktree(folder);
  const name = nameFor(requestedName, path.basename(folder), folder);
  refuseTakenName(context, name);

  const project = await registerLocalProject(context, folder, { name });
  // The project exists from here, so the sidebar hears of it even when a later step throws.
  try {
    // After the create's refusals, so a refused folder's git exclude file is not
    // edited, and before the MCP config and the local board file are written:
    // `.kangentic/` holds the MCP token (`mcp-config.json`) and must never show in
    // the new repository's git status. It never touches the tracked .gitignore,
    // and it never rejects.
    await ensureLocalIgnores(folder);

    const boardWarnings: string[] = [];
    let boardSource: RegisterProjectOutcome['board']['source'] = 'default columns';
    if (fs.existsSync(path.join(folder, TEAM_FILE))) {
      const applied = context.boardConfigManager.applyConfig(project.id, folder, englishText);
      boardWarnings.push(...applied.warnings);
      if (applied.applied) boardSource = 'kangentic.json';
    }
    const teamBranch = context.boardConfigManager.getDefaultBaseBranchForPath(folder);

    const branch = await chooseBaseBranch(context, project, requestedBranch, teamBranch);
    let overrodeTeamFile: string | null = null;
    if (requestedBranch && teamBranch && teamBranch !== requestedBranch) {
      // The team file outranks the project config (`resolveProjectDefaultBaseBranch`),
      // so the caller's choice goes in the gitignored local file, never the committed one.
      const warning = writeLocalBaseBranch(folder, requestedBranch);
      if (warning) branch.warnings.push(warning);
      else overrodeTeamFile = teamBranch;
    }

    syncProjectMcpConfig(context, project.id, folder);
    return {
      project,
      agentPath: folder,
      location: 'local',
      board: { source: boardSource, columns: boardColumns(project.id), warnings: boardWarnings },
      baseBranch: {
        effective: resolveProjectDefaultBaseBranch(context, folder),
        source: branch.source,
        overrodeTeamFile,
        warnings: branch.warnings,
      },
    };
  } finally {
    notifyProjectListChanged(context);
  }
}

async function registerOnHost(
  context: IpcContext,
  hostId: string,
  requestedPath: string,
  requestedName: string | undefined,
  requestedBranch: string | undefined,
): Promise<RegisterProjectOutcome> {
  const hosting = context.remoteHosting;
  const admin = hosting?.admin;
  if (!hosting || !admin) throw new RefusalError('Remote projects are not available.');
  // Refuses an unknown or removed host, a relative path, and a path outside the
  // host's home. A host that cannot answer rejects with its own error, never "absent".
  const probe = await admin.probeRemoteFolder(hostId, requestedPath);
  const hostName = hosting.hosts.getById(hostId)?.name ?? hostId;
  const existing = context.projectRepo.listOnHost(hostId).find((candidate) => candidate.remote?.path === probe.path);
  if (existing) throw alreadyRegistered(existing);
  if (!probe.exists) throw new RefusalError(`${probe.path} does not exist on ${hostName}. Create the repository there first, then register it.`);
  if (!probe.isGitRepo) {
    throw new RefusalError(`${probe.path} on ${hostName} is not a git repository. Run git init there (and make a first commit), then register it.`);
  }
  refuseKangenticWorktree(probe.path);
  const name = nameFor(requestedName, path.posix.basename(probe.path), probe.path);
  refuseTakenName(context, name);

  // The board config is read once from the host, before anything is created,
  // so a read that fails leaves a warning and the default columns, never half a project.
  const boardWarnings: string[] = [];
  const teamFile = await readHostBoardFile(context, hostId, hostTeamFilePath(probe.path), boardWarnings);

  const project = await createProjectFromInput(context, { name, path: '', remote: { hostId, path: probe.path } });
  // The project exists from here, so the sidebar hears of it even when a later step throws.
  try {
    if (teamFile.status === 'present' || teamFile.status === 'missing') {
      context.boardConfigManager.rememberHostTeamFile(
        // host-value-ok: the board config manager keys its host-file cache by the shell folder, the path attach() gets; it maps to the host itself
        project.path,
        teamFile.status === 'present' ? teamFile.content : null,
      );
    }
    let boardSource: RegisterProjectOutcome['board']['source'] = 'default columns';
    let teamBranch: string | undefined;
    if (teamFile.status === 'present') {
      const applied = context.boardConfigManager.applyConfigFromContent(project.id, teamFile.content);
      boardWarnings.push(...applied.warnings);
      if (applied.applied) boardSource = 'kangentic.json';
      teamBranch = applied.defaultBaseBranch;
    }

    const branch = await chooseBaseBranch(context, project, requestedBranch, teamBranch);
    let overrodeTeamFile: string | null = null;
    if (requestedBranch && teamBranch && teamBranch !== requestedBranch) {
      // kangentic.local.json is this computer's, so a remote project keeps it in its shell folder.
      // host-value-ok: the local override file lives under the stand-in here, never on the host
      const warning = writeLocalBaseBranch(project.path, requestedBranch);
      if (warning) branch.warnings.push(warning);
      else overrodeTeamFile = teamBranch;
    }

    const paths = agentPathsForProject(project);
    return {
      project,
      agentPath: paths.projectFolder,
      location: paths.location,
      // host-value-ok: a remote project's path is its stand-in here, returned as the labeled shellFolder
      shellFolder: project.path,
      hostId,
      hostName,
      board: { source: boardSource, columns: boardColumns(project.id), warnings: boardWarnings },
      baseBranch: {
        // host-value-ok: the shell folder keys the project's config here; only the branch name is returned
        effective: resolveProjectDefaultBaseBranch(context, project.path),
        source: branch.source,
        overrodeTeamFile,
        warnings: branch.warnings,
      },
    };
  } finally {
    notifyProjectListChanged(context);
  }
}

/** The caller's name, else the folder's own. A folder at a drive or filesystem root has none. */
function nameFor(requestedName: string | undefined, folderName: string, folder: string): string {
  const name = requestedName || folderName;
  if (!name) throw new RefusalError(`${folder} has no folder name to use as the project name. Pass name.`);
  return name;
}

/**
 * Where the folder is looked for: the host `host` names, else the calling
 * project's host, else this computer (null).
 */
function resolveTargetHost(context: IpcContext, caller: Project | undefined, hostSelector: string | undefined): string | null {
  const selector = hostSelector?.trim();
  if (!selector) return caller?.remote?.hostId ?? null;
  const hosts = context.remoteHosting?.hosts.list() ?? [];
  const lower = selector.toLowerCase();
  const match = hosts.find((host) => host.id === selector)
    ?? hosts.find((host) => host.name.toLowerCase() === lower);
  if (!match) {
    const known = hosts.map((host) => `"${host.name}" (id: ${host.id})`).join(', ');
    throw new RefusalError(`No SSH host matching "${selector}". Hosts: ${known || '(none)'}. Omit host to register a folder where this project is.`);
  }
  return match.id;
}

function alreadyRegistered(project: Project): RefusalError {
  return new RefusalError(
    `That folder is already registered as "${project.name}" (id: ${project.id}). Pass project: "${project.name}" to the other kangentic_* tools.`,
  );
}

function refuseKangenticWorktree(folder: string): void {
  if (isKangenticWorktree(folder)) {
    throw new RefusalError(`${folder} is a Kangentic task worktree. Register the repository it belongs to instead.`);
  }
}

/**
 * Refuse a name another project already has. A project selector matches names
 * case-insensitively and refuses one that matches twice, so a second project of
 * the same name could never be reached by name. Hidden projects count: their
 * host may come back.
 */
export function refuseTakenName(context: IpcContext, name: string, exceptProjectId?: string): void {
  const lower = name.toLowerCase();
  const taken = context.projectRepo.listIncludingHidden()
    .find((project) => project.id !== exceptProjectId && project.name.toLowerCase() === lower);
  if (taken) {
    throw new RefusalError(`A project named "${taken.name}" already exists (id: ${taken.id}). Pass name with a different project name.`);
  }
}

/** A branch name a git command can take as an argument: not empty, no option dash, no whitespace or ref syntax. */
function isPlainBranchName(name: string): boolean {
  return name.length > 0
    && !name.startsWith('-')
    && !name.includes('..')
    && !/[\s~^:?*[\\]/.test(name);
}

type HostBoardRead =
  | { status: 'present'; content: string }
  | { status: 'missing' }
  | { status: 'failed' };

async function readHostBoardFile(context: IpcContext, hostId: string, filePath: string, warnings: string[]): Promise<HostBoardRead> {
  const hostService = context.remoteHosting?.hostService;
  if (!hostService) return { status: 'failed' };
  try {
    const snapshot = classifyHostTeamRead(await hostService.readFile(hostId, filePath, HOST_TEAM_FILE_MAX_BYTES));
    if (snapshot.status === 'too-large') {
      warnings.push(`${englishText(HOST_TEAM_TOO_LARGE_REASON)} The default columns were kept.`);
      return { status: 'failed' };
    }
    if (snapshot.status === 'present') return { status: 'present', content: snapshot.content };
    if (snapshot.status === 'missing') return { status: 'missing' };
    return { status: 'failed' };
  } catch (error) {
    mcpCommandReporter.report(error, { tags: { command: 'register_project', step: 'host_board_read' } });
    const reason = error instanceof Error ? error.message : String(error);
    warnings.push(`${path.posix.basename(filePath)} could not be read from the host, so the default columns were kept. ${reason}`);
    return { status: 'failed' };
  }
}

/**
 * Pick the base branch and write it to the project's `.kangentic/config.json`,
 * replacing the one a new project copies from the last project opened. Order:
 * the caller's argument, the team file's, the checked-out branch, then `main`.
 * A branch that the repository does not have yet is a warning, not a refusal:
 * a fresh fork may not have its working branch.
 */
async function chooseBaseBranch(
  context: IpcContext,
  project: Project,
  requested: string | undefined,
  teamBranch: string | undefined,
): Promise<{ value: string; source: BaseBranchSource; warnings: string[] }> {
  const warnings: string[] = [];
  // host-value-ok: the config key and git cwd, never an answer: a remote project's shell folder routes git to its host
  const projectFolder = project.path;
  let value: string;
  let source: BaseBranchSource;
  if (requested) {
    value = requested;
    source = 'argument';
  } else if (teamBranch) {
    value = teamBranch;
    source = 'kangentic.json';
  } else {
    const checkedOut = await readCheckedOutBranch(projectFolder);
    value = checkedOut ?? 'main';
    source = checkedOut ? 'checked-out branch' : 'default';
  }

  const overrides = context.configManager.loadProjectOverrides(projectFolder) ?? {};
  const git = { ...(overrides.git ?? {}), defaultBaseBranch: value } as AppConfig['git'];
  context.configManager.saveProjectOverrides(projectFolder, { ...overrides, git });
  if (!await context.configManager.projectOverridesWritten(projectFolder)) {
    warnings.push(`The base branch could not be saved to the project's settings. Set it in Settings > Git.`);
  }

  if (await branchExists(projectFolder, value) === false) {
    warnings.push(`The repository has no branch named ${value} yet, locally or on a remote. New task worktrees need it.`);
  }
  return { value, source, warnings };
}

/** The checked-out branch, or null on a detached HEAD or a git that cannot answer. */
async function readCheckedOutBranch(gitDirectory: string): Promise<string | null> {
  try {
    const { stdout } = await runGitWithTimeout(gitDirectory, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: GIT_READ_TIMEOUT_MS });
    return stdout.trim() || null;
  } catch {
    // report-ok: a detached HEAD exits 1, and a git that cannot answer leaves the default, which the reply names.
    return null;
  }
}

/** Whether a local or remote-tracking branch of that name exists, or null when git cannot answer. */
async function branchExists(gitDirectory: string, branch: string): Promise<boolean | null> {
  try {
    const { stdout } = await runGitWithTimeout(
      gitDirectory,
      ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`, `refs/remotes/*/${branch}`],
      { timeoutMs: GIT_READ_TIMEOUT_MS },
    );
    return stdout.trim().length > 0;
  } catch {
    // report-ok: the check only adds a warning, and a git that cannot answer adds none.
    return null;
  }
}

/**
 * Put the caller's base branch in `kangentic.local.json`, which outranks the team
 * file on this machine and which `ensureLocalIgnores` keeps out of git through the
 * repository's local exclude file. A local file that exists and does not parse is
 * left alone: its text is the user's.
 * Returns a warning when the branch could not be written, else null.
 */
function writeLocalBaseBranch(folder: string, branch: string): string | null {
  const filePath = path.join(folder, LOCAL_FILE);
  let existing: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (raw.trim() !== '') {
      const parsed = parseConfigJson(raw);
      if (!isJsonObject(parsed)) return `${LOCAL_FILE} is not a JSON object, so the base branch was not written to it. ${TEAM_FILE}'s branch applies.`;
      existing = parsed;
    }
  } catch (error) {
    // report-ok: ENOENT is no local file yet, and the write below creates it. Anything else is the
    // user's own file, unreadable or mid-edit: the warning names it and nothing is written.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `${LOCAL_FILE} could not be read, so the base branch was not written to it. ${TEAM_FILE}'s branch applies.`;
    }
  }
  try {
    atomicWriteJson(filePath, { ...existing, defaultBaseBranch: branch });
    return null;
  } catch (error) {
    mcpCommandReporter.report(error, { tags: { command: 'register_project', step: 'local_board_write' } });
    return `${LOCAL_FILE} could not be written, so ${TEAM_FILE}'s base branch applies.`;
  }
}

/** The home board's visible column names, in order. */
function boardColumns(projectId: string): string[] {
  return new SwimlaneRepository(getProjectDb(projectId)).listHome()
    .filter((lane) => !lane.is_ghost)
    .map((lane) => lane.name);
}
