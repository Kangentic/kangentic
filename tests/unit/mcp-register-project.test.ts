/**
 * `kangentic_register_project`: an agent registers an existing git folder as a
 * project and uses it in the same session.
 *
 * What a user loses if it breaks: an agent that set up a repository has to stop
 * and ask for it to be added; a folder registered twice (another case on
 * Windows); a second project of one name, which no selector can reach; tasks
 * moved onto a new board hidden as a ghost column at its first open; and a fork
 * whose worktrees branch from another project's base branch.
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
}));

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
import { ProjectRepository } from '../../src/main/db/repositories/project-repository';
import { SshHostRepository } from '../../src/main/db/repositories/ssh-host-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { registerProjectForAgent } from '../../src/main/agent/mcp-http/register-project';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { registerProjectTools } from '../../src/main/agent/mcp-http/project-tools';
import { runHandler } from '../../src/main/agent/mcp-http/handler-helpers';
import { mcpCommandReporter } from '../../src/main/agent/mcp-http/tool-reporting';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { CommandContext } from '../../src/main/agent/commands';
import type { AppConfig, Project } from '../../src/shared/types';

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
    getProjectOverridableDefaults: () => ({}),
    getEffectiveConfig: (projectPath?: string) => ({
      mcpServer: { enabled: false },
      git: { defaultBaseBranch: (projectPath ? overrides.get(projectPath)?.git?.defaultBaseBranch : undefined) ?? 'main' },
    }),
    load: () => ({ agent: { cliPaths: {} } }),
  };
  return {
    projectRepo,
    configManager,
    boardConfigManager: new BoardConfigManager({ ephemeral: false }),
    mainWindow: { isDestroyed: () => false, webContents: { send: (channel: string) => sent.push(channel) } },
    currentProjectId: 'the-open-project',
    currentProjectPath: null,
    mcpServerHandle: null,
    remoteHosting,
  } as unknown as IpcContext;
}

function lanesOf(project: Project) {
  return new SwimlaneRepository(holder.projectDbs.get(project.id) as Database.Database).list();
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
  context = makeContext();
  vi.mocked(mcpCommandReporter.report).mockClear();
});

afterEach(() => {
  (holder.globalDb as Database.Database).close();
  for (const database of holder.projectDbs.values()) (database as Database.Database).close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('registering a folder on this computer', () => {
  it('registers it without opening it, tells the sidebar, and keeps .kangentic out of git', async () => {
    const folder = makeRepo('analytics');

    const outcome = await registerProjectForAgent(context, undefined, { path: folder });

    expect(outcome.project.name).toBe('analytics');
    expect(projectRepo.getById(outcome.project.id)?.path).toBe(folder);
    expect(outcome).toMatchObject({ agentPath: folder, location: 'local' });
    expect(context.currentProjectId).toBe('the-open-project');
    expect(sent).toEqual([IPC.PROJECT_LIST_CHANGED]);
    expect(fs.readFileSync(path.join(folder, '.gitignore'), 'utf-8')).toContain('.kangentic/');
    expect(git(folder, 'status', '--porcelain', '--', '.kangentic')).toBe('');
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
    overrides.set(older.path, { git: { defaultBaseBranch: 'develop' } as AppConfig['git'] });

    const outcome = await registerProjectForAgent(context, undefined, { path: makeRepo('new', { branch: 'main' }) });

    expect(outcome.baseBranch).toMatchObject({ effective: 'main', source: 'checked-out branch', warnings: [] });
    expect(overrides.get(outcome.project.path)?.git?.defaultBaseBranch).toBe('main');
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

describe('registering on an SSH host', () => {
  const HOST_ROOT = '/home/dev';

  function hostWith(files: Record<string, string>) {
    const hosts = new SshHostRepository();
    const host = hosts.create({ name: 'Lab', destination: 'lab' });
    const shellFolders: string[] = [];
    const remoteHosting = {
      hosts,
      hostService: {
        readFile: vi.fn(async (_hostId: string, filePath: string) => (
          filePath in files ? { exists: true, content: files[filePath] } : { exists: false, content: '' }
        )),
      },
      admin: {
        probeRemoteFolder: vi.fn(async (_hostId: string, folderPath: string) => {
          const resolved = folderPath.replace(/^~/, HOST_ROOT);
          return { exists: resolved.startsWith(`${HOST_ROOT}/`), path: resolved, isGitRepo: !resolved.endsWith('/not-git') };
        }),
        prepareRemoteProject: vi.fn(async (input: { name: string; remote: { hostId: string; path: string } }) => {
          const shellFolder = path.join(tempRoot, 'shells', String(shellFolders.length));
          fs.mkdirSync(shellFolder, { recursive: true });
          shellFolders.push(shellFolder);
          return { ...input, path: shellFolder };
        }),
        removeShellFolder: vi.fn(async () => undefined),
      },
    } as unknown as IpcContext['remoteHosting'];
    return { host, remoteHosting };
  }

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
