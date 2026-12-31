/**
 * `kangentic_register_project`: an agent registers an existing git folder as a
 * project and uses it in the same session.
 *
 * What a user loses if it breaks: an agent that set up a repository has to stop
 * and ask for it to be added; a folder registered twice (another case on
 * Windows); a second project of one name, which no selector can reach; tasks
 * moved onto a new board hidden as a ghost column at its first open; and a fork
 * whose worktrees branch from another project's base branch; the same folder
 * registered twice by two calls at once; a sidebar that never hears of a
 * project a failed registration still created; a user's own kangentic.local.json
 * overwritten; an MCP config (with its token) that shows in git status; the
 * settings a new project inherits (worktrees off, the permission mode) dropped
 * when its base branch is written; and an agent on an SSH host registering a
 * folder here instead of there, or branching its worktrees from main when the
 * host has another branch checked out.
 *
 * Runs the real module on a real global database, real per-project databases
 * and real git repositories under the temp folder. A host is a fake: the
 * helper's own checks are covered where it lives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';

const holder = vi.hoisted(() => ({
  globalDb: null as unknown,
  projectDbs: new Map<string, unknown>(),
  /** While true, writing kangentic.local.json fails, as a read-only folder would. */
  failLocalWrite: false,
}));

vi.mock('../../src/main/config/board-config/atomic-write', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/config/board-config/atomic-write')>();
  return {
    ...original,
    atomicWriteJson: (...args: Parameters<typeof original.atomicWriteJson>) => {
      if (holder.failLocalWrite && String(args[0]).endsWith('kangentic.local.json')) throw new Error('EACCES: simulated write failure');
      return original.atomicWriteJson(...args);
    },
  };
});

vi.mock('../../src/main/db/database', async () => {
  const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
  const BetterSqlite = (await import('better-sqlite3')).default;
  const getProjectDb = (projectId: string) => {
    let database = holder.projectDbs.get(projectId);
    if (!database) {
      const created = new BetterSqlite(':memory:');
      created.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(created);
      holder.projectDbs.set(projectId, created);
      database = created;
    }
    return database;
  };
  return {
    getGlobalDb: () => holder.globalDb,
    getProjectDb,
    getExistingProjectDb: (projectId: string) => holder.projectDbs.get(projectId) ?? null,
    closeProjectDb: vi.fn(),
    projectDbPath: (projectId: string) => `${projectId}.db`,
  };
});

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/usage')>()),
  trackMilestone: vi.fn(),
}));
// No agent detection: a registration with no default agent would otherwise run every CLI's `--version`.
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { list: () => [], get: vi.fn(), getOrThrow: vi.fn() },
}));
vi.mock('../../src/main/agent/mcp-http/tool-reporting', () => ({
  mcpCommandReporter: { report: vi.fn() },
}));
// A resolved project's command context, over the same real databases.
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: (_ipcContext: unknown, projectId: string, projectPath: string) => ({
    getProjectDb: () => holder.projectDbs.get(projectId),
    getProjectPath: () => projectPath,
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn(),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
  }),
}));

import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { ProjectGroupRepository } from '../../src/main/db/repositories/project-group-repository';
import { ProjectRepository } from '../../src/main/db/repositories/project-repository';
import { SshHostRepository } from '../../src/main/db/repositories/ssh-host-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { registerProjectForAgent } from '../../src/main/agent/mcp-http/register-project';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { describeRegistration, registerProjectTools } from '../../src/main/agent/mcp-http/project-tools';
import type { RegisterProjectOutcome } from '../../src/main/agent/mcp-http/register-project';
import { runHandler } from '../../src/main/agent/mcp-http/handler-helpers';
import { mcpCommandReporter } from '../../src/main/agent/mcp-http/tool-reporting';
import { setRemoteGitResolver, type RemoteGitRunner } from '../../src/main/git/remote-git';
import { HOST_TEAM_FILE_MAX_BYTES, HOST_TEAM_TOO_LARGE_REASON, setRemoteTeamFileHost } from '../../src/main/remote/remote-board-config';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { CommandContext } from '../../src/main/agent/commands';
import type { AppConfig, Project } from '../../src/shared/types';
import { AUTOMATIONS_DISABLED_REASON } from '../../src/shared/automations/automation-manifest';
import { translateText } from '../../src/main/i18n/main-i18n';
import { englishText } from '../../src/shared/i18n/english';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

// Real git, several repositories in some tests: give the file room under a loaded run.
vi.setConfig({ testTimeout: 60_000 });

const TEAM_BOARD = {
  version: 1,
  _modifiedBy: 'another-machine',
  defaultBaseBranch: 'trunk',
  columns: [
    { id: '7f8d1c0a-1111-4111-8111-000000000001', name: 'To Do', role: 'todo' },
    { id: '7f8d1c0a-1111-4111-8111-000000000002', name: 'Build', color: '#3b82f6' },
    { id: '7f8d1c0a-1111-4111-8111-000000000003', name: 'Ship' },
    { id: '7f8d1c0a-1111-4111-8111-000000000004', name: 'Done', role: 'done' },
  ],
};

let tempRoot: string;
let projectRepo: ProjectRepository;
let overrides: Map<string, Partial<AppConfig>>;
let sent: string[];
let context: IpcContext;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf-8',
  });
}

/** A repository with one commit on `branch`, and the files given. */
function makeRepo(name: string, options: { branch?: string; files?: Record<string, string> } = {}): string {
  const folder = path.join(tempRoot, name);
  fs.mkdirSync(folder, { recursive: true });
  git(folder, 'init', '-q', '-b', options.branch ?? 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# repo\n');
  for (const [file, content] of Object.entries(options.files ?? {})) fs.writeFileSync(path.join(folder, file), content);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', 'first');
  return folder;
}

function makeContext(remoteHosting?: IpcContext['remoteHosting']): IpcContext {
  const configManager = {
    loadProjectOverrides: (projectPath: string) => overrides.get(projectPath) ?? null,
    saveProjectOverrides: (projectPath: string, value: Partial<AppConfig>) => {
      overrides.set(projectPath, structuredClone(value));
      return true;
    },
    projectOverridesWritten: async () => true,
    getProjectOverridableDefaults: () => ({}),
    getEffectiveConfig: (projectPath?: string) => ({
      mcpServer: { enabled: false },
      git: { defaultBaseBranch: (projectPath ? overrides.get(projectPath)?.git?.defaultBaseBranch : undefined) ?? 'main' },
    }),
    load: () => ({ agent: { cliPaths: {} } }),
  };
  return {
    projectRepo,
    projectGroupRepo: new ProjectGroupRepository(),
    configManager,
    boardConfigManager: new BoardConfigManager({ ephemeral: false }),
    mainWindow: { isDestroyed: () => false, webContents: { send: (channel: string) => sent.push(channel) } },
    currentProjectId: 'the-open-project',
    currentProjectPath: null,
    mcpServerHandle: null,
    remoteHosting,
  } as unknown as IpcContext;
}

/** Replace pieces of this test's config manager, the way a user's settings would differ. */
function patchConfigManager(patch: Record<string, unknown>): void {
  Object.assign(context.configManager, patch);
}

function lanesOf(project: Project) {
  return new SwimlaneRepository(holder.projectDbs.get(project.id) as Database.Database).listAll();
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-register-'));
  const globalDb = new Database(':memory:');
  runGlobalMigrations(globalDb);
  holder.globalDb = globalDb;
  holder.projectDbs.clear();
  projectRepo = new ProjectRepository();
  overrides = new Map();
  sent = [];
  holder.failLocalWrite = false;
  context = makeContext();
  vi.mocked(mcpCommandReporter.report).mockClear();
});

afterEach(() => {
  setRemoteGitResolver(null);
  (holder.globalDb as Database.Database).close();
  for (const database of holder.projectDbs.values()) (database as Database.Database).close();
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('registering a folder on this computer', () => {
  it('registers it without opening it, tells the sidebar, and keeps .kangentic out of git without touching .gitignore', async () => {
    const folder = makeRepo('analytics', { files: { '.gitignore': 'node_modules/\n' } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(outcome.project.name).toBe('analytics');
    expect(projectRepo.getById(outcome.project.id)?.path).toBe(folder);
    expect(outcome).toMatchObject({ agentPath: folder, location: 'local' });
    expect(context.currentProjectId).toBe('the-open-project');
    expect(sent).toEqual([IPC.PROJECT_LIST_CHANGED]);
    // A clone that exists to open pull requests elsewhere must stay clean: the
    // tracked .gitignore is the team's, and Kangentic's lines go in the local exclude.
    expect(fs.readFileSync(path.join(folder, '.gitignore'), 'utf-8')).toBe('node_modules/\n');
    expect(fs.readFileSync(path.join(folder, '.git', 'info', 'exclude'), 'utf-8')).toContain('.kangentic/');
    expect(git(folder, 'status', '--porcelain')).toBe('');
  });

  it('gives the default columns without a kangentic.json, and says so', async () => {
    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('plain'), name: 'Plain board' });

    expect(outcome.project.name).toBe('Plain board');
    expect(outcome.board.source).toBe('default columns');
    expect(outcome.board.columns).toContain('To Do');
  });

  it('applies kangentic.json now, with its ids, and leaves the file as it was', async () => {
    const teamText = `${JSON.stringify(TEAM_BOARD, null, 2)}\n`;
    const folder = makeRepo('fork', { files: { 'kangentic.json': teamText } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(outcome.board.source).toBe('kangentic.json');
    expect(outcome.board.columns).toEqual(['To Do', 'Build', 'Ship', 'Done']);
    const visible = lanesOf(outcome.project).filter((lane) => !lane.is_ghost);
    expect(visible.map((lane) => lane.id)).toEqual(TEAM_BOARD.columns.map((column) => column.id));
    expect(fs.readFileSync(path.join(folder, 'kangentic.json'), 'utf-8')).toBe(teamText);
  });

  it('keeps tasks moved in before the first open on visible columns when that open applies the file again', async () => {
    const folder = makeRepo('fork', { files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });
    const { project } = await registerProjectForAgent(context, undefined, { path: folder });
    const database = holder.projectDbs.get(project.id) as Database.Database;
    const tasks = new TaskRepository(database);
    for (const lane of lanesOf(project)) tasks.create({ title: `In ${lane.name}`, description: '', swimlane_id: lane.id });

    // The first open applies the file as `applyConfigOnOpen` does.
    context.boardConfigManager.applyConfig(project.id, folder);

    const lanes = lanesOf(project);
    expect(lanes.filter((lane) => lane.is_ghost)).toEqual([]);
    for (const task of tasks.list()) {
      expect(lanes.find((lane) => lane.id === task.swimlane_id)?.is_ghost).toBe(false);
    }
  });

  it('puts the project in the group named, and registers nothing when there is no such group', async () => {
    const folder = makeRepo('analytics');
    await expect(registerProjectForAgent(context, undefined, { path: folder, group: 'Clients' })).rejects.toThrow('There are no groups.');
    expect(projectRepo.list()).toEqual([]);

    const group = context.projectGroupRepo.create({ name: 'Clients' });
    const outcome = await registerProjectForAgent(context, undefined, { path: folder, group: 'clients' });

    expect(outcome.groupName).toBe('Clients');
    expect(projectRepo.getById(outcome.project.id)?.group_id).toBe(group.id);
    expect(sent).toContain(IPC.PROJECT_LIST_CHANGED);
  });

  it('leaves the project in no group, and says so, when the group went while it was registered', async () => {
    const group = context.projectGroupRepo.create({ name: 'Clients' });
    const create = projectRepo.create.bind(projectRepo);
    vi.spyOn(projectRepo, 'create').mockImplementationOnce((input) => {
      context.projectGroupRepo.delete(group.id);
      return create(input);
    });
    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('billing'), group: 'Clients' });

    expect(outcome.goneGroupName).toBe('Clients');
    expect(outcome.groupName).toBeUndefined();
    expect(projectRepo.getById(outcome.project.id)?.group_id).toBeNull();
  });

  it('refuses each folder it cannot register, with the fix in the message', async () => {
    const notGit = path.join(tempRoot, 'not-git');
    fs.mkdirSync(notGit);
    const file = path.join(tempRoot, 'file.txt');
    fs.writeFileSync(file, 'x');
    const worktree = makeRepo(path.join('host-repo', '.kangentic', 'worktrees', 'task-1'));

    await expect(registerProjectForAgent(context, undefined, { path: 'relative/folder' })).rejects.toThrow(/not an absolute path/);
    await expect(registerProjectForAgent(context, undefined, { path: path.join(tempRoot, 'missing') })).rejects.toThrow(/does not exist/);
    await expect(registerProjectForAgent(context, undefined, { path: file })).rejects.toThrow(/is a file/);
    await expect(registerProjectForAgent(context, undefined, { path: notGit })).rejects.toThrow(/not a git repository. Run git init/);
    await expect(registerProjectForAgent(context, undefined, { path: worktree })).rejects.toThrow(/task worktree/);
    await expect(registerProjectForAgent(context, undefined, { path: makeRepo('blank-name'), name: '  ' })).rejects.toThrow(/name is empty/);
    expect(projectRepo.list()).toEqual([]);
    expect(fs.existsSync(path.join(notGit, '.gitignore'))).toBe(false);
    expect(mcpCommandReporter.report).not.toHaveBeenCalled();
  });

  it('refuses a folder already registered, however its path is written, and names the project', async () => {
    const folder = makeRepo('twice');
    const first = await registerProjectForAgent(context, undefined, { path: folder });

    const spellings = [folder, `${folder}${path.sep}`];
    if (process.platform === 'win32') spellings.push(folder.toUpperCase());
    for (const spelling of spellings) {
      await expect(registerProjectForAgent(context, undefined, { path: spelling, name: 'Other name' }))
        .rejects.toThrow(`already registered as "twice" (id: ${first.project.id})`);
    }
    expect(projectRepo.list()).toHaveLength(1);
  });

  it('refuses a name another project has, ignoring case, since no selector could reach both', async () => {
    await registerProjectForAgent(context, undefined, { path: makeRepo('relay') });

    await expect(registerProjectForAgent(context, undefined, { path: makeRepo(path.join('copy', 'Relay')) }))
      .rejects.toThrow(/A project named "relay" already exists.*Pass name/);
  });
});

describe('the base branch', () => {
  it('replaces the base branch a new project copies from the last one opened', async () => {
    const older = projectRepo.create({ name: 'older', path: makeRepo('older') });
    overrides.set(older.path, {
      git: { defaultBaseBranch: 'develop', worktreesEnabled: false } as AppConfig['git'],
      agent: { permissionMode: 'plan' } as AppConfig['agent'],
    });

    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('new', { branch: 'main' }) });

    expect(outcome.baseBranch).toMatchObject({ effective: 'main', source: 'checked-out branch', warnings: [] });
    // Only the branch is replaced: everything else the new project inherited stays.
    expect(overrides.get(outcome.project.path)).toEqual({
      git: { defaultBaseBranch: 'main', worktreesEnabled: false },
      agent: { permissionMode: 'plan' },
    });
  });

  it('takes the argument first, and warns when the repository has no such branch yet', async () => {
    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('argued'), baseBranch: 'release' });

    expect(outcome.baseBranch.effective).toBe('release');
    expect(outcome.baseBranch.source).toBe('argument');
    expect(outcome.baseBranch.warnings.join(' ')).toMatch(/no branch named release/);
  });

  it('takes kangentic.json next', async () => {
    const folder = makeRepo('teamed', { files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(outcome.baseBranch).toMatchObject({ effective: 'trunk', source: 'kangentic.json', overrodeTeamFile: null });
  });

  it('puts an argument that differs from kangentic.json in kangentic.local.json, never the committed file', async () => {
    const teamText = JSON.stringify(TEAM_BOARD);
    const folder = makeRepo('overridden', { branch: 'main', files: { 'kangentic.json': teamText } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'main' });

    expect(outcome.baseBranch).toMatchObject({ effective: 'main', source: 'argument', overrodeTeamFile: 'trunk', warnings: [] });
    expect(JSON.parse(fs.readFileSync(path.join(folder, 'kangentic.local.json'), 'utf-8'))).toEqual({ defaultBaseBranch: 'main' });
    expect(fs.readFileSync(path.join(folder, 'kangentic.json'), 'utf-8')).toBe(teamText);
    expect(git(folder, 'status', '--porcelain', '--', 'kangentic.local.json')).toBe('');
  });

  it('falls back to main on a detached HEAD', async () => {
    const folder = makeRepo('detached', { branch: 'work' });
    git(folder, 'checkout', '-q', '--detach');

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(outcome.baseBranch).toMatchObject({ effective: 'main', source: 'default' });
  });

  it('refuses a value git would read as an option', async () => {
    await expect(registerProjectForAgent(context, undefined, { path: makeRepo('opt'), baseBranch: '--upload-pack=x' }))
      .rejects.toThrow(/not a branch name/);
  });
});

const HOST_ROOT = '/home/dev';

/** A fake SSH host named Lab holding `files` (keyed by their host path), with its mocks returned for a test to bend. */
function hostWith(files: Record<string, string>) {
  const hosts = new SshHostRepository();
  const host = hosts.create({ name: 'Lab', destination: 'lab' });
  const shellFolders: string[] = [];
  const readFile = vi.fn(async (_hostId: string, filePath: string) => (
    filePath in files ? { exists: true, content: files[filePath] } : { exists: false, content: '' }
  ));
  const probeRemoteFolder = vi.fn(async (_hostId: string, folderPath: string) => {
    const resolved = folderPath.replace(/^~/, HOST_ROOT);
    return { exists: resolved.startsWith(`${HOST_ROOT}/`), path: resolved, isGitRepo: !resolved.endsWith('/not-git') };
  });
  const remoteHosting = {
    hosts,
    hostService: { readFile },
    admin: {
      probeRemoteFolder,
      prepareRemoteProject: vi.fn(async (input: { name: string; remote: { hostId: string; path: string } }) => {
        const shellFolder = path.join(tempRoot, 'shells', String(shellFolders.length));
        fs.mkdirSync(shellFolder, { recursive: true });
        shellFolders.push(shellFolder);
        return { ...input, path: shellFolder };
      }),
      removeShellFolder: vi.fn(async () => undefined),
    },
  } as unknown as IpcContext['remoteHosting'];
  return { host, hosts, remoteHosting, readFile, probeRemoteFolder };
}

describe('registering on an SSH host', () => {
  it('registers a folder on the caller\'s host, imports the host\'s kangentic.json once, and answers with host paths', async () => {
    const { host, remoteHosting } = hostWith({ [`${HOST_ROOT}/analytics/kangentic.json`]: JSON.stringify(TEAM_BOARD) });
    context = makeContext(remoteHosting);
    const caller = projectRepo.create({ name: 'api', path: path.join(tempRoot, 'api-shell'), remote: { hostId: host.id, path: `${HOST_ROOT}/api` } });

    const outcome = await registerProjectForAgent(context, caller, { path: '~/analytics' });

    expect(outcome).toMatchObject({ agentPath: `${HOST_ROOT}/analytics`, location: 'host', hostId: host.id, hostName: 'Lab' });
    expect(projectRepo.getById(outcome.project.id)?.remote).toEqual({ hostId: host.id, path: `${HOST_ROOT}/analytics` });
    expect(outcome.board.source).toBe('kangentic.json');
    expect(outcome.board.columns).toEqual(['To Do', 'Build', 'Ship', 'Done']);
    expect(outcome.baseBranch).toMatchObject({ effective: 'trunk', source: 'kangentic.json' });
    expect(sent).toEqual([IPC.PROJECT_LIST_CHANGED]);
  });

  it('sends a path to the host `host` names, from a local project', async () => {
    const { remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });

    expect(outcome.location).toBe('host');
    expect(outcome.board.source).toBe('default columns');
    await expect(registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/x`, host: 'nowhere' }))
      .rejects.toThrow(/No SSH host matching "nowhere". Hosts: "Lab"/);
  });

  it('refuses a host folder that is missing, not git, or already a project there', async () => {
    const { host, remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);
    const caller = projectRepo.create({ name: 'api', path: path.join(tempRoot, 'api-shell'), remote: { hostId: host.id, path: `${HOST_ROOT}/api` } });

    await expect(registerProjectForAgent(context, caller, { path: '/srv/app' })).rejects.toThrow(/does not exist on Lab/);
    await expect(registerProjectForAgent(context, caller, { path: `${HOST_ROOT}/not-git` })).rejects.toThrow(/not a git repository/);
    await expect(registerProjectForAgent(context, caller, { path: `${HOST_ROOT}/api`, name: 'other' })).rejects.toThrow(/already registered as "api"/);
    await expect(registerProjectForAgent(context, caller, { path: `${HOST_ROOT}/web`, name: 'API' })).rejects.toThrow(/A project named "api" already exists/);
    expect(projectRepo.listOnHost(host.id)).toHaveLength(1);
  });

  it('takes the branch checked out on the host, and looks for a named branch there too', async () => {
    const { remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);
    // The host's git answers for the shell folders only, as the remote resolver does: `develop`
    // is checked out and is the one branch it has.
    const run = vi.fn(async (args: readonly string[]) => {
      let answer = '';
      if (args[0] === 'symbolic-ref') answer = 'develop\n';
      else if (args.includes('refs/heads/develop')) answer = 'refs/heads/develop\n';
      return { code: 0, stdout: Buffer.from(answer), stderr: '' };
    });
    setRemoteGitResolver((directory) => (
      directory.startsWith(path.join(tempRoot, 'shells')) ? ({ run } as unknown as RemoteGitRunner) : null
    ));

    const checkedOut = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });
    const named = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/docs`, host: 'lab', baseBranch: 'release' });

    expect(checkedOut.baseBranch).toMatchObject({ effective: 'develop', source: 'checked-out branch', warnings: [] });
    expect(named.baseBranch.warnings.join(' ')).toMatch(/no branch named release/);
  });
});

describe('a host project\'s base branch and team file', () => {
  afterEach(() => {
    setRemoteProjectLookup(null);
    setRemoteTeamFileHost(null);
  });

  // What a user loses if this breaks: the branch an agent asks for is dropped, because the host's
  // kangentic.json outranks the project's settings, and every new worktree branches from the team's.
  it('puts an argument that differs from the host\'s kangentic.json in the local file here, never on the host', async () => {
    const hostFiles = { [`${HOST_ROOT}/web/kangentic.json`]: JSON.stringify(TEAM_BOARD) };
    const before = { ...hostFiles };
    const { remoteHosting, readFile } = hostWith(hostFiles);
    context = makeContext(remoteHosting);
    // Wired as the app wires it, so the board config manager reads the team file from the host.
    setRemoteProjectLookup((projectPath) => (
      projectRepo.listIncludingHidden().find((project) => project.path === projectPath)?.remote ?? null
    ));
    const writeFiles = vi.fn(async () => ({ written: 1 }));
    setRemoteTeamFileHost({ readFile, writeFiles });

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab', baseBranch: 'release' });

    expect(outcome.baseBranch).toMatchObject({ effective: 'release', source: 'argument', overrodeTeamFile: 'trunk' });
    const shellFolder = outcome.shellFolder ?? '';
    expect(JSON.parse(fs.readFileSync(path.join(shellFolder, 'kangentic.local.json'), 'utf-8'))).toEqual({ defaultBaseBranch: 'release' });
    expect(fs.existsSync(path.join(shellFolder, 'kangentic.json'))).toBe(false);
    expect(writeFiles).not.toHaveBeenCalled();
    expect(hostFiles).toEqual(before);
  });

  // What a user loses if this breaks: the first board edit after a registration is pushed expecting the
  // wrong host text, so it conflicts, or is built on a file that was never read.
  it('hands the board config manager the host file it read, so a later write knows what the host holds', async () => {
    const teamText = JSON.stringify(TEAM_BOARD);
    const { remoteHosting, readFile } = hostWith({ [`${HOST_ROOT}/web/kangentic.json`]: teamText });
    context = makeContext(remoteHosting);
    const remember = vi.spyOn(context.boardConfigManager, 'rememberHostTeamFile');

    const present = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });
    expect(remember.mock.calls).toEqual([[present.shellFolder, teamText]]);

    remember.mockClear();
    const missing = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/docs`, host: 'lab' });
    expect(remember.mock.calls).toEqual([[missing.shellFolder, null]]);

    remember.mockClear();
    readFile.mockRejectedValue(new Error('link is down'));
    await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/api`, host: 'lab' });
    expect(remember).not.toHaveBeenCalled();
  });
});

describe('the new project in the same session', () => {
  function makeResolver(caller: Project): RequestResolver {
    return new RequestResolver({
      ipcContext: context,
      defaultContext: {} as CommandContext,
      defaultProjectId: caller.id,
      defaultProjectName: caller.name,
    });
  }

  it('resolves by name right after it is registered, and its columns list from its own board', async () => {
    const caller = projectRepo.create({ name: 'relay', path: makeRepo('relay') });
    const resolver = makeResolver(caller);
    expect('error' in resolver.resolveProject('analytics')).toBe(true);

    await resolver.registerProject({ path: makeRepo('analytics', { files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } }) });

    const resolved = resolver.resolveProject('ANALYTICS');
    if ('error' in resolved) throw new Error(resolved.error);
    const columns = await runHandler('list_columns', {}, resolved.context);
    expect(columns.success).toBe(true);
    expect(JSON.stringify(columns)).toContain('Ship');
  });

  it('answers the tool call with the name, id and what was decided, and a refusal as an error', async () => {
    const caller = projectRepo.create({ name: 'relay', path: makeRepo('relay') });
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }>>();
    const server = { registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler) };
    registerProjectTools(server as never, makeResolver(caller));
    const register = handlers.get('kangentic_register_project');
    if (!register) throw new Error('kangentic_register_project was not registered');

    const result = await register({ path: makeRepo('web', { branch: 'main' }) });
    const project = projectRepo.list().find((candidate) => candidate.name === 'web');

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`Registered "web" (id: ${project?.id})`);
    expect(result.content[0].text).toContain('pass project: "web"');
    expect(result.content[0].text).toContain('Base branch: main (from checked-out branch)');
    expect(result.structuredContent).toMatchObject({ name: 'web', location: 'local', board: { source: 'default columns' } });

    const refused = await register({ path: 'relative' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/not an absolute path/);
  });
});

describe('what a registration leaves behind on this computer', () => {
  it('writes the MCP config with this server\'s URL and token, and keeps it out of git status', async () => {
    patchConfigManager({
      getEffectiveConfig: (projectPath?: string) => ({
        mcpServer: { enabled: true },
        git: { defaultBaseBranch: (projectPath ? overrides.get(projectPath)?.git?.defaultBaseBranch : undefined) ?? 'main' },
      }),
    });
    Object.assign(context, {
      mcpServerHandle: { urlForProject: (projectId: string) => `http://127.0.0.1:4321/mcp/${projectId}`, token: 'secret-token' },
    });
    const folder = makeRepo('with-mcp');

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    const config = JSON.parse(fs.readFileSync(path.join(folder, '.kangentic', 'mcp-config.json'), 'utf-8'));
    expect(config.mcpServers.kangentic.url).toBe(`http://127.0.0.1:4321/mcp/${outcome.project.id}`);
    expect(config.mcpServers.kangentic.headers['X-Kangentic-Token']).toBe('secret-token');
    expect(git(folder, 'status', '--porcelain', '--', '.kangentic')).toBe('');
  });

  it('applies a kangentic.json that does not parse as nothing: the project is registered on default columns with a warning, and the file is untouched', async () => {
    const brokenText = '{ "version": 1, "columns": [ ';
    const folder = makeRepo('broken-team', { files: { 'kangentic.json': brokenText } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(projectRepo.getById(outcome.project.id)).toBeDefined();
    expect(outcome.board.source).toBe('default columns');
    expect(outcome.board.warnings.length).toBeGreaterThan(0);
    expect(outcome.board.columns).toContain('To Do');
    expect(fs.readFileSync(path.join(folder, 'kangentic.json'), 'utf-8')).toBe(brokenText);
  });
});

describe('the local base branch override', () => {
  it('keeps the other keys of an existing kangentic.local.json when it adds the base branch', async () => {
    const folder = makeRepo('local-merge', { branch: 'main', files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });
    fs.writeFileSync(path.join(folder, 'kangentic.local.json'), JSON.stringify({ someKey: 'kept' }));

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'main' });

    expect(outcome.baseBranch.overrodeTeamFile).toBe('trunk');
    expect(JSON.parse(fs.readFileSync(path.join(folder, 'kangentic.local.json'), 'utf-8'))).toEqual({ someKey: 'kept', defaultBaseBranch: 'main' });
  });

  it('writes no kangentic.local.json when the argument is the branch kangentic.json already names', async () => {
    const folder = makeRepo('agreeing', { branch: 'trunk', files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'trunk' });

    expect(outcome.baseBranch).toMatchObject({ effective: 'trunk', source: 'argument', overrodeTeamFile: null });
    expect(fs.existsSync(path.join(folder, 'kangentic.local.json'))).toBe(false);
  });

  it.each([
    ['invalid JSON', '{ not json', /could not be read/],
    ['a JSON array', '[]', /not a JSON object/],
  ])('leaves a kangentic.local.json holding %s byte for byte, and warns', async (_label, content, warningPattern) => {
    const folder = makeRepo('local-bad', { branch: 'main', files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });
    fs.writeFileSync(path.join(folder, 'kangentic.local.json'), content);

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'main' });

    expect(fs.readFileSync(path.join(folder, 'kangentic.local.json'), 'utf-8')).toBe(content);
    expect(outcome.baseBranch.overrodeTeamFile).toBeNull();
    const warning = outcome.baseBranch.warnings.find((candidate) => candidate.includes('kangentic.local.json'));
    expect(warning).toMatch(warningPattern);
  });

  it('warns, reports the failure and names no override when the local file cannot be written', async () => {
    const folder = makeRepo('local-unwritable', { branch: 'main', files: { 'kangentic.json': JSON.stringify(TEAM_BOARD) } });
    holder.failLocalWrite = true;

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'main' });

    expect(outcome.baseBranch.overrodeTeamFile).toBeNull();
    expect(outcome.baseBranch.warnings.join(' ')).toMatch(/kangentic\.local\.json could not be written/);
    expect(fs.existsSync(path.join(folder, 'kangentic.local.json'))).toBe(false);
    expect(mcpCommandReporter.report).toHaveBeenCalledWith(expect.any(Error), { tags: { command: 'register_project', step: 'local_board_write' } });
    expect(projectRepo.list()).toHaveLength(1);
  });
});

describe('refusing a name or a branch', () => {
  it('counts a hidden project\'s name as taken, since its host may come back', async () => {
    const { host, hosts } = hostWith({});
    projectRepo.create({ name: 'Shared', path: path.join(tempRoot, 'hidden-shell'), remote: { hostId: host.id, path: `${HOST_ROOT}/shared` } });
    hosts.markRemoved(host.id);
    expect(projectRepo.list()).toEqual([]);
    expect(projectRepo.listIncludingHidden()).toHaveLength(1);

    await expect(registerProjectForAgent(context, undefined, { path: makeRepo('Shared') }))
      .rejects.toThrow(/A project named "Shared" already exists/);
    expect(projectRepo.listIncludingHidden()).toHaveLength(1);
  });

  it.each(['a b', 'x..y', 'a:b', 'a~1', '  '])('refuses %j as a base branch', async (baseBranch) => {
    await expect(registerProjectForAgent(context, undefined, { path: makeRepo('bad-branch'), baseBranch }))
      .rejects.toThrow(/not a branch name/);
    expect(projectRepo.list()).toEqual([]);
  });

  it('does not warn about a base branch that exists only as a remote-tracking ref', async () => {
    const folder = makeRepo('tracking');
    git(folder, 'update-ref', 'refs/remotes/origin/feature', 'HEAD');

    const outcome = await registerProjectForAgent(context, undefined, { path: folder, baseBranch: 'feature' });

    expect(outcome.baseBranch.warnings).toEqual([]);
  });

  it('registers the project and warns when its base branch could not be saved to the project settings', async () => {
    patchConfigManager({ projectOverridesWritten: async () => false });

    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('unsaved') });

    expect(projectRepo.getById(outcome.project.id)).toBeDefined();
    expect(outcome.baseBranch.warnings.join(' ')).toMatch(/could not be saved/);
  });
});

describe('remote refusals and the host\'s own files', () => {
  it('refuses a host registration when remote projects are not available at all', async () => {
    const { host } = hostWith({});
    context = makeContext({ hosts: new SshHostRepository(), hostService: {} } as unknown as IpcContext['remoteHosting']);
    expect(host.id).toBeTruthy();

    await expect(registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: host.id }))
      .rejects.toThrow(/Remote projects are not available/);
  });

  it('finds the host by its id, and says no hosts exist when there are none', async () => {
    const { host, remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: host.id });
    expect(outcome.hostId).toBe(host.id);

    context = makeContext({ hosts: { list: () => [], getById: () => undefined } } as unknown as IpcContext['remoteHosting']);
    await expect(registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/x`, host: 'lab' }))
      .rejects.toThrow(/Hosts: \(none\)/);
  });

  it('refuses a host folder that is a task worktree', async () => {
    const { remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);

    await expect(registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/api/.kangentic/worktrees/x`, host: 'lab' }))
      .rejects.toThrow(/task worktree/);
    expect(projectRepo.listIncludingHidden()).toEqual([]);
  });

  it('names a host project after the folder\'s own name, and refuses a folder that has none', async () => {
    const { remoteHosting, probeRemoteFolder } = hostWith({});
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });
    expect(outcome.project.name).toBe('web');

    probeRemoteFolder.mockResolvedValueOnce({ exists: true, path: '/', isGitRepo: true });
    await expect(registerProjectForAgent(context, undefined, { path: '/', host: 'lab' })).rejects.toThrow(/Pass name/);
    expect(projectRepo.listIncludingHidden()).toHaveLength(1);
  });

  it('does not read the host\'s kangentic.local.json, so the team file names the base branch', async () => {
    const { remoteHosting, readFile } = hostWith({
      [`${HOST_ROOT}/web/kangentic.json`]: JSON.stringify(TEAM_BOARD),
      [`${HOST_ROOT}/web/kangentic.local.json`]: JSON.stringify({ defaultBaseBranch: 'dev' }),
    });
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });

    expect(outcome.baseBranch).toMatchObject({ effective: 'trunk', source: 'kangentic.json' });
    expect(readFile.mock.calls.map((call) => call[1])).not.toEqual(
      expect.arrayContaining([expect.stringContaining('kangentic.local.json')]),
    );
  });

  it('registers on default columns with a warning when the host\'s kangentic.json does not parse', async () => {
    const { remoteHosting } = hostWith({ [`${HOST_ROOT}/web/kangentic.json`]: '{ nope' });
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });

    expect(projectRepo.getById(outcome.project.id)).toBeDefined();
    expect(outcome.board.source).toBe('default columns');
    expect(outcome.board.warnings.join(' ')).toMatch(/kangentic\.json could not be read/);
  });

  it('registers on default columns, warns and reports once when reading the host\'s kangentic.json fails', async () => {
    const { remoteHosting, readFile } = hostWith({});
    readFile.mockRejectedValue(new Error('link is down'));
    context = makeContext(remoteHosting);

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });

    expect(projectRepo.getById(outcome.project.id)).toBeDefined();
    expect(outcome.board.source).toBe('default columns');
    expect(outcome.board.warnings.join(' ')).toMatch(/could not be read from the host, so the default columns were kept.*link is down/);
    expect(mcpCommandReporter.report).toHaveBeenCalledTimes(1);
    expect(mcpCommandReporter.report).toHaveBeenCalledWith(expect.any(Error), { tags: { command: 'register_project', step: 'host_board_read' } });
  });
});

// What a user loses if this breaks: a team board file over the helper's read cap arrives cut short with
// no sign. Registering from it would apply a board missing its tail, and remembering it would let the
// next export write that shortened board over the teammates' file on the host.
describe('a host kangentic.json at the read cap', () => {
  it('registers on the default columns with the too-large warning, and remembers nothing of the file', async () => {
    const { remoteHosting } = hostWith({ [`${HOST_ROOT}/web/kangentic.json`]: 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES) });
    context = makeContext(remoteHosting);
    const remember = vi.spyOn(context.boardConfigManager, 'rememberHostTeamFile');

    const outcome = await registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' });

    expect(projectRepo.getById(outcome.project.id)).toBeDefined();
    expect(outcome.board.source).toBe('default columns');
    expect(outcome.board.columns).toContain('To Do');
    expect(outcome.board.warnings.join(' ')).toContain(englishText(HOST_TEAM_TOO_LARGE_REASON));
    expect(remember).not.toHaveBeenCalled();
  });
});

describe('registrations that overlap or fail halfway', () => {
  it('registers a folder once when two calls arrive together, and refuses the other as already registered', async () => {
    const folder = makeRepo('racy');

    const results = await Promise.allSettled([
      registerProjectForAgent(context, undefined, { path: folder }),
      registerProjectForAgent(context, undefined, { path: folder }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(String(rejected?.reason)).toMatch(/already registered/);
    expect(projectRepo.list()).toHaveLength(1);
  });

  it('still tells the sidebar once when a step after the project was created throws', async () => {
    patchConfigManager({
      saveProjectOverrides: (_projectPath: string, value: Partial<AppConfig>) => {
        if (value.git?.defaultBaseBranch !== undefined) throw new Error('disk full');
        return true;
      },
    });

    await expect(registerProjectForAgent(context, undefined, { path: makeRepo('half-done') })).rejects.toThrow('disk full');

    expect(sent).toEqual([IPC.PROJECT_LIST_CHANGED]);
    expect(projectRepo.list()).toHaveLength(1);
  });

  it('does the same for a project on a host', async () => {
    const { host, remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);
    patchConfigManager({
      saveProjectOverrides: (_projectPath: string, value: Partial<AppConfig>) => {
        if (value.git?.defaultBaseBranch !== undefined) throw new Error('disk full');
        return true;
      },
    });

    await expect(registerProjectForAgent(context, undefined, { path: `${HOST_ROOT}/web`, host: 'lab' })).rejects.toThrow('disk full');

    expect(sent).toEqual([IPC.PROJECT_LIST_CHANGED]);
    expect(projectRepo.listOnHost(host.id)).toHaveLength(1);
  });

  it.skipIf(process.platform !== 'win32')('refuses a path with no drive letter on Windows, however it is written', async () => {
    await expect(registerProjectForAgent(context, undefined, { path: '/home/dev/repo' })).rejects.toThrow(/no drive letter/);
    await expect(registerProjectForAgent(context, undefined, { path: '/c/repo' })).rejects.toThrow(/no drive letter/);
  });
});

describe('the tool\'s reply', () => {
  const baseOutcome = {
    project: { id: 'project-1', name: 'api' } as Project,
    agentPath: '/home/dev/api',
    location: 'host',
    hostName: 'Lab',
    hostId: 'host-1',
    shellFolder: 'stand-in',
    board: { source: 'kangentic.json', columns: ['To Do', 'Done'], warnings: ['board warning'] },
    baseBranch: { effective: 'main', source: 'argument', overrodeTeamFile: 'trunk', warnings: ['branch warning'] },
  } as RegisterProjectOutcome;

  it('says where a host project is, what the board was set up from, the override and each warning', () => {
    const text = describeRegistration(baseOutcome);

    expect(text).toContain('Registered "api" (id: project-1) at /home/dev/api on host Lab.');
    expect(text).toContain('Board: set up from kangentic.json. Columns: To Do, Done.');
    expect(text).toContain('kangentic.json names trunk, so main was written to kangentic.local.json');
    expect(text).toContain('Warning: board warning');
    expect(text).toContain('Warning: branch warning');
  });

  it('says nothing of a host, an override or warnings for a plain local project', () => {
    const text = describeRegistration({
      ...baseOutcome,
      location: 'local',
      board: { source: 'default columns', columns: ['To Do'], warnings: [] },
      baseBranch: { effective: 'main', source: 'default', overrodeTeamFile: null, warnings: [] },
    });

    expect(text).not.toContain(' on host ');
    expect(text).not.toContain('kangentic.local.json');
    expect(text).not.toContain('Warning:');
    expect(text).toContain('Board: the default columns (To Do).');
  });

  type ToolResult = { content: Array<{ text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };

  function registerTool(caller: Project): (args: Record<string, unknown>) => Promise<ToolResult> {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
    const server = { registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler) };
    registerProjectTools(server as never, new RequestResolver({
      ipcContext: context,
      defaultContext: {} as CommandContext,
      defaultProjectId: caller.id,
      defaultProjectName: caller.name,
    }));
    const register = handlers.get('kangentic_register_project');
    if (!register) throw new Error('kangentic_register_project was not registered');
    return register;
  }

  it('carries the shell folder and host id for a host registration, and not for a local one', async () => {
    const { remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);
    const register = registerTool(projectRepo.create({ name: 'relay', path: makeRepo('relay') }));

    const onHost = await register({ path: `${HOST_ROOT}/web`, host: 'lab' });
    const local = await register({ path: makeRepo('local-one') });

    expect(onHost.structuredContent).toMatchObject({ location: 'host', path: `${HOST_ROOT}/web`, hostId: expect.any(String), shellFolder: expect.any(String) });
    expect(local.structuredContent).toMatchObject({ location: 'local' });
    expect(local.structuredContent).not.toHaveProperty('shellFolder');
    expect(local.structuredContent).not.toHaveProperty('hostId');
  });

  it('registers on the calling agent\'s host when the tool is given no host', async () => {
    const { host, remoteHosting } = hostWith({});
    context = makeContext(remoteHosting);
    const register = registerTool(projectRepo.create({ name: 'api', path: path.join(tempRoot, 'api-shell'), remote: { hostId: host.id, path: `${HOST_ROOT}/api` } }));

    const result = await register({ path: `${HOST_ROOT}/web` });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ location: 'host', hostId: host.id, path: `${HOST_ROOT}/web` });
    expect(projectRepo.listOnHost(host.id)).toHaveLength(2);
  });

  it('answers an error that is not a refusal as an error result, and reports it', async () => {
    const register = registerTool(projectRepo.create({ name: 'relay', path: makeRepo('relay') }));
    vi.spyOn(projectRepo, 'listIncludingHidden').mockImplementation(() => { throw new Error('database is locked'); });

    const result = await register({ path: makeRepo('doomed') });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('database is locked');
    expect(mcpCommandReporter.report).toHaveBeenCalledWith(expect.any(Error), { tags: { command: 'register_project' } });
  });
});

describe('the language of the board warnings in the reply (an agent reads it)', () => {
  beforeEach(async () => {
    await activatePseudoLocale();
  });

  afterEach(() => {
    restoreEnglishLocale();
  });

  it('words a kangentic.local.json warning in English while the UI runs in another language', async () => {
    const folder = makeRepo('pseudo', {
      files: { 'kangentic.json': JSON.stringify(TEAM_BOARD), 'kangentic.local.json': '[]' },
    });

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    // Red-green: pass translateText for englishText in register-project.ts and the marker lands here.
    expect(translateText(AUTOMATIONS_DISABLED_REASON)).toContain(PSEUDO_MARKER);
    expect(outcome.board.warnings).toHaveLength(1);
    expect(outcome.board.warnings[0]).toContain('kangentic.local.json could not be read, so its overrides were not applied.');
    expect(outcome.board.warnings[0]).not.toContain(PSEUDO_MARKER);
  });
});
