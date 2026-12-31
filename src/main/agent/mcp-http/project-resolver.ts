/**
 * Per-request project resolver for the MCP HTTP server.
 *
 * Each HTTP request binds to a default project via the URL path
 * (`/mcp/<projectId>`). A `RequestResolver` wraps that default plus an
 * on-demand lookup path that lets individual tool calls target a
 * *different* project by passing the optional `project` argument.
 *
 * Resolution rules (see resolveProject):
 *   - null / undefined / empty -> use the default project (URL-path scoped).
 *   - Exact UUID match (case-insensitive) -> that project.
 *   - Exact name match (case-insensitive) -> that project.
 *   - Ambiguous name -> error with candidate IDs so the agent can retry.
 *   - No match -> error listing available projects.
 *
 * UUID lookup takes priority over name lookup, so a project literally
 * named like a UUID is still reachable via its real id.
 */
import type { IpcContext } from '../../ipc/ipc-context';
import type { Project, Task, ValueLocation } from '../../../shared/types';
import type { CommandContext } from '../commands';
import { buildCommandContextForProject } from '../mcp-project-context';
import { boardsElsewhereHint } from '../commands/board-resolver';
import { findBoardsNamed, isNameShared, namedBoardsOf } from '../../project-boards/boards-by-name';
import { agentPathsForProject } from '../../remote/host-paths';
import { retrievalService } from '../../retrieval/retrieval-service';
import type { Embedder } from '../../retrieval/types';
import { getProjectDb } from '../../db/database';
import { TaskRepository } from '../../db/repositories/task-repository';
import { resolveProjectDefaultBaseBranch } from '../../ipc/helpers/default-base-branch';
import { isSamePath } from '../../shared/paths';
import type { WorktreeBaseRefInput } from '../../git/worktree-list';
import { registerProjectForAgent, type RegisterProjectInput, type RegisterProjectOutcome } from './register-project';

export interface ResolvedProject {
  context: CommandContext;
  projectId: string;
  projectName: string;
  /** True when the caller did NOT pass a `project` argument and we fell back to the URL-path project. */
  isDefault: boolean;
  /** The project's folder, set only when another project has its name, for a question that has to tell them apart. */
  folderIfNameShared?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** The project's folder as `location` names it: on a remote project, the host's path. */
  path: string;
  location: ValueLocation;
  /** This computer's folder for a remote project, and its host. Only on a remote project. */
  shellFolder?: string;
  hostId?: string;
  lastOpened: string;
  isActive: boolean;
}

function findTaskByWorktreePath(tasks: readonly Task[], worktreePath: string): Task | undefined {
  // host-value-ok: compares the row with a path enumerateWorktrees mapped to this computer's form
  return tasks.find((task) => task.worktree_path != null && isSamePath(task.worktree_path, worktreePath));
}

/**
 * Cheap UUID v4 shape check - good enough to distinguish a selector
 * that looks like an id vs. one that looks like a project name. Not a
 * full RFC 4122 validator; the actual DB lookup is the source of truth.
 */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RequestResolver {
  private readonly ipcContext: IpcContext;
  private readonly defaultContext: CommandContext;
  private readonly defaultProjectId: string;
  private readonly defaultProjectName: string;
  private cachedProjects: Project[] | null = null;
  private readonly cachedTasksByProject = new Map<string, Task[]>();
  private ownBoardTaskId: string | null = null;

  constructor(params: {
    ipcContext: IpcContext;
    defaultContext: CommandContext;
    defaultProjectId: string;
    defaultProjectName: string;
  }) {
    this.ipcContext = params.ipcContext;
    this.defaultContext = params.defaultContext;
    this.defaultProjectId = params.defaultProjectId;
    this.defaultProjectName = params.defaultProjectName;
  }

  /**
   * The calling agent's task, so a call that names no project means the board
   * that task is on. Set once the caller is known, which is after this resolver
   * is built. Null for a caller with no task, such as a Command Terminal.
   */
  setCallerTask(taskId: string | null): void {
    this.ownBoardTaskId = taskId;
  }

  /**
   * Resolve a caller-supplied project selector. Returns a resolved
   * context + metadata on success, or `{ error }` on failure. The
   * `isDefault` flag lets the tool layer decide whether to annotate the
   * response with cross-project context (we keep output byte-identical
   * when the caller omitted the selector).
   */
  resolveProject(selector: string | null | undefined): ResolvedProject | { error: string } {
    const trimmed = typeof selector === 'string' ? selector.trim() : '';
    if (!trimmed) {
      const resolved = this.defaultContextResolved();
      if (!this.ownBoardTaskId) return resolved;
      return { ...resolved, context: { ...resolved.context, ownBoardTaskId: this.ownBoardTaskId } };
    }

    const projects = this.loadProjects();

    // UUID shape -> try id lookup first. Case-insensitive to mirror how
    // GitHub, Linear etc. handle UUID references in agent prompts.
    if (UUID_SHAPE.test(trimmed)) {
      const byId = projects.find((project) => project.id.toLowerCase() === trimmed.toLowerCase());
      if (byId) return this.makeResolved(byId, trimmed);
      // Fall through to name lookup in the weird case where the caller
      // typed a UUID but the project is literally named that string.
    }

    const lower = trimmed.toLowerCase();
    const nameMatches = projects.filter((project) => project.name.toLowerCase() === lower);
    if (nameMatches.length === 1) {
      return this.makeResolved(nameMatches[0], trimmed);
    }
    if (nameMatches.length > 1) {
      const candidateList = nameMatches
        .map((project) => `"${project.name}" (id: ${project.id})`)
        .join(', ');
      return {
        error: `Multiple projects match "${trimmed}": ${candidateList}. Re-run with project set to the target project id.`,
      };
    }

    const elsewhere = this.notAProject(trimmed, projects);
    if (elsewhere) return { error: elsewhere };

    const available = projects
      .map((project) => `"${project.name}" (id: ${project.id})`)
      .join(', ');
    return {
      error: `No project matching "${trimmed}". Available projects: ${available || '(none)'}.`,
    };
  }

  /** The project with its folder, for a question that must not be read as one about another project of its name. */
  withFolderIfNameShared(resolved: ResolvedProject): ResolvedProject {
    const projects = this.loadProjects();
    const project = projects.find((candidate) => candidate.id === resolved.projectId);
    if (!project || !isNameShared(project, projects)) return resolved;
    return { ...resolved, folderIfNameShared: agentPathsForProject(project).projectFolder };
  }

  /** What to pass instead, for a selector that names a group or a board. Null when it names neither. */
  private notAProject(selector: string, projects: readonly Project[]): string | null {
    const lower = selector.toLowerCase();
    const boards = findBoardsNamed(projects, selector);
    const group = this.ipcContext.projectGroupRepo?.list()
      .find((candidate) => candidate.id === selector || candidate.name.trim().toLowerCase() === lower);
    if (group) {
      const members = projects.filter((project) => project.group_id === group.id).map((project) => `"${project.name}"`);
      const asGroup = members.length === 0
        ? `"${group.name}" is a group with no projects in it. Pass the name of a project.`
        : `"${group.name}" is a group, not a project. Pass one of its projects: ${members.join(', ')}.`;
      return boards.length === 0 ? asGroup : `${asGroup} It is a board's name too. ${boardsElsewhereHint(boards)}`;
    }
    return boards.length === 0 ? null : `"${selector}" is a board, not a project. ${boardsElsewhereHint(boards)}`;
  }

  /**
   * The user's groups in the left panel's order, and for each project the group
   * it is in and its boards when it has several. Reads every project's file, so
   * only `kangentic_list_projects` asks.
   */
  describePlaces(): { groups: Array<{ id: string; name: string }>; byProjectId: Map<string, { group?: string; boards?: string[] }> } {
    const groups = (this.ipcContext.projectGroupRepo?.list() ?? []).map(({ id, name }) => ({ id, name }));
    const groupName = new Map(groups.map((group) => [group.id, group.name]));
    const byProjectId = new Map(this.loadProjects().map((project) => {
      const group = project.group_id ? groupName.get(project.group_id) : undefined;
      const boards = namedBoardsOf(project.id);
      return [project.id, {
        ...(group !== undefined ? { group } : {}),
        ...(boards.length > 1 ? { boards: boards.map((board) => board.name) } : {}),
      }] as const;
    }));
    return { groups, byProjectId };
  }

  /**
   * List every project in the global DB, flagging the URL-path project
   * as `isActive`. Used by `kangentic_list_projects` and by error
   * messages to surface valid selectors.
   */
  /**
   * Return the default-project context exposed through the URL path.
   * Tools that intentionally don't take a `project` argument (e.g.
   * `kangentic_get_current_task`) use this directly instead of paying
   * for a no-op `resolveProject(undefined)` round-trip.
   */
  defaultContextResolved(): ResolvedProject {
    return {
      context: this.defaultContext,
      projectId: this.defaultProjectId,
      projectName: this.defaultProjectName,
      isDefault: true,
    };
  }

  listProjects(): ProjectSummary[] {
    const projects = this.loadProjects();
    return projects.map((project) => {
      const paths = agentPathsForProject(project);
      return {
        id: project.id,
        name: project.name,
        path: paths.projectFolder,
        location: paths.location,
        ...(paths.hostId ? { shellFolder: paths.shellFolder, hostId: paths.hostId } : {}),
        lastOpened: project.last_opened,
        isActive: project.id === this.defaultProjectId,
      };
    });
  }

  /**
   * Return the raw Project rows for callers that need fields beyond
   * what `listProjects()` exposes (e.g. search-tools needs the full
   * Project shape because runSearchEverything types its input that way).
   * Returns a shallow copy so callers cannot mutate the per-resolver
   * cache (in-place sorts, splices, etc.). The underlying list is
   * cached for the lifetime of the resolver.
   */
  listProjectsRaw(): Project[] {
    return [...this.loadProjects()];
  }

  /**
   * Register a folder as a new project (`kangentic_register_project`). The
   * folder is looked for where the URL-path project lives, so an agent on an
   * SSH host registers a folder on that host. The project list this resolver
   * cached is dropped, so a later lookup in the same request finds the new
   * project; the next request builds a fresh resolver anyway.
   */
  async registerProject(input: RegisterProjectInput): Promise<RegisterProjectOutcome> {
    const caller = this.ipcContext.projectRepo.getById(this.defaultProjectId);
    try {
      return await registerProjectForAgent(this.ipcContext, caller, input);
    } finally {
      this.cachedProjects = null;
    }
  }

  /**
   * Run a change to groups, projects or boards (`board-tools.ts`,
   * `group-tools.ts`, `project-tools.ts`). The cached project list is
   * dropped after it, as for a registration.
   */
  async changePlaces<Result>(change: (context: IpcContext) => Promise<Result>): Promise<Result> {
    try {
      return await change(this.ipcContext);
    } finally {
      this.cachedProjects = null;
    }
  }

  /** Whether conversation-memory indexing (and thus conversation search hits)
   *  is enabled in global config. Default true. */
  isMemoryIndexingEnabled(): boolean {
    try {
      return this.ipcContext.configManager.load().knowledgeGraph?.indexingEnabled !== false;
    } catch {
      return true;
    }
  }

  /** The semantic embedder for hybrid recall, or null for lexical-only. */
  getMemoryEmbedder(): Embedder | null {
    return retrievalService.getEmbedder(this.ipcContext);
  }

  /**
   * A project's `default_agent`, the third rung of the spawn ladder
   * (`agent_override` -> column -> project -> app default). Read off the
   * already-cached project list, so this costs no extra query.
   */
  getProjectDefaultAgent(projectId: string): string | null {
    return this.loadProjects().find((project) => project.id === projectId)?.default_agent ?? null;
  }

  /**
   * The two global-config values `validateSpawnOverrides` needs: the CLI paths
   * capability discovery must probe, and the learned model cache the
   * renderer's own picker unions in. Kept narrow (and failing to an empty
   * shape) so the tool layer never gets a handle on the whole config.
   */
  getAgentValidationConfig(): {
    cliPathOverrides: Record<string, string | null | undefined>;
    discoveredModelsByAgent: Record<string, string[]>;
  } {
    try {
      const config = this.ipcContext.configManager.load();
      return {
        cliPathOverrides: config.agent?.cliPaths ?? {},
        discoveredModelsByAgent: config.discoveredModelsByAgent ?? {},
      };
    } catch {
      // An unreadable config must not block a create; validation degrades to
      // "cannot verify", which is the module's accept-on-empty contract.
      return { cliPathOverrides: {}, discoveredModelsByAgent: {} };
    }
  }

  /**
   * The base branch a worktree's work is based on, for `kangentic_list_worktrees`
   * (the `resolveBaseRef` hook of `enumerateWorktrees`).
   *
   * A task worktree takes its task's own base when one was named, else the base
   * it was actually cut from (`resolved_base_branch`), else the project default.
   * The task is found by `worktree_path` first (it survives an agent renaming
   * the branch; compared as resolved paths, case-folded on Windows, because the
   * porcelain listing prints forward slashes and the column was written by
   * Node), then by branch name. The main checkout and an unmapped worktree get
   * the project default, which is the case that matters most: a Command
   * Terminal sitting on a feature branch of the main checkout must read its
   * distance from the base, not from its own remote.
   *
   * `git config kangentic.baseBranch` is deliberately NOT consulted. New
   * worktrees keep it in their own `config.worktree`, but a worktree created
   * before that, or on git without per-worktree config, reads the SHARED
   * `.git/config` value, which holds whichever worktree wrote it last.
   *
   * Null (never a throw) when the project's state is unreadable, so the caller
   * degrades to the upstream count. Note `getProjectDb` opens, and migrates,
   * the DB of every project the tool enumerates; the same side effect
   * `buildCommandContextForProject` already has for a cross-project call.
   */
  resolveWorktreeBaseRef(input: WorktreeBaseRefInput): string | null {
    try {
      if (!input.isMainCheckout) {
        const tasks = new TaskRepository(getProjectDb(input.projectId));
        const task = findTaskByWorktreePath(this.loadTasks(input.projectId, tasks), input.worktreePath)
          ?? (input.branch ? tasks.getByBranchName(input.branch) : undefined);
        if (task?.base_branch) return task.base_branch;
        if (task?.resolved_base_branch) return task.resolved_base_branch;
      }
      return resolveProjectDefaultBaseBranch(this.ipcContext, input.projectPath);
    } catch {
      return null;
    }
  }

  /**
   * One task-list read per project per request. `enumerateWorktrees` asks
   * once per worktree, and `list()` is a full table scan on the synchronous
   * main thread, so W worktrees would otherwise scan the same table W times.
   * The resolver is built fresh for every MCP call, so the cache cannot
   * outlive the request.
   */
  private loadTasks(projectId: string, tasks: TaskRepository): Task[] {
    let cached = this.cachedTasksByProject.get(projectId);
    if (!cached) {
      cached = tasks.list();
      this.cachedTasksByProject.set(projectId, cached);
    }
    return cached;
  }

  private loadProjects(): Project[] {
    if (this.cachedProjects === null) {
      this.cachedProjects = this.ipcContext.projectRepo.list();
    }
    return this.cachedProjects;
  }

  private makeResolved(project: Project, selector: string): ResolvedProject | { error: string } {
    // Default project short-circuits to the pre-built context so we
    // skip the IPC-wiring overhead for the most common path.
    if (project.id === this.defaultProjectId) {
      return this.defaultContextResolved();
    }
    const context = buildCommandContextForProject(this.ipcContext, project.id);
    if (!context) {
      // projectRepo.list() returned the row but buildCommandContextForProject
      // bailed - realistically only happens on a race with project deletion.
      // Surface it instead of silently redirecting to the default project,
      // otherwise the caller would see an un-annotated "success" response
      // and think the action landed in the wrong place.
      return {
        error: `Project "${selector}" (id ${project.id}) disappeared between lookup and context build. Retry after confirming the project still exists.`,
      };
    }
    return {
      context,
      projectId: project.id,
      projectName: project.name,
      isDefault: false,
    };
  }
}
