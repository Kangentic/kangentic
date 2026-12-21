/**
 * Registering a project, apart from opening it: the create halves of the Add
 * project flow (`openProjectByPath`, `PROJECT_CREATE`) and the
 * `kangentic_register_project` MCP tool share these, so all of them refuse the
 * same folders and seed a new project the same way. Kept out of
 * `handlers/projects.ts` so the MCP resolver can reach them without the open
 * path's graph (session startup, schedulers, the retrieval worker).
 */
import path from 'node:path';
import fs from '../../git/original-fs';
import { PROJECT_FOLDER_NOT_WRITABLE_PREFIX } from '../../../shared/ipc-channels';
import { getProjectDb } from '../../db/database';
import { trackEvent } from '../../analytics/analytics';
import { trackMilestone } from '../../analytics/usage';
import { DEFAULT_AGENT } from '../../../shared/types';
import { settleProjectDeletion } from './project-folder-removal';
import type { Project, ProjectCreateInput, AppConfig, ProjectOpenByPathOverrides } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import type { ProjectRepository } from '../../db/repositories/project-repository';
import type { ConfigManager } from '../../config/config-manager';
import { pickOverridableSubset } from '../../config/config-manager';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { handlerStepReporter } from './handler-step-report';
import { isSamePath } from '../../shared/paths';
import { chooseFirstDesignAgent } from '../../artifacts/first-design-agent';

/**
 * Sync the project-level MCP config file with the current settings.
 * Honors the global Settings → MCP Server → Kangentic MCP Server toggle:
 *
 * - When enabled: writes `<project>/.kangentic/mcp-config.json` with the
 *   in-process HTTP MCP server URL + per-launch token. External Claude
 *   sessions launched via `claude --mcp-config <path>` pick up this file
 *   and gain the kangentic_* tools.
 *
 * - When disabled: deletes any existing file so external Claude sessions
 *   stop seeing the tools. The HTTP server itself stays bound (it costs
 *   nothing) -- without a config file, no client knows the URL or token.
 *
 * Called from PROJECT_OPEN and from the global config save handler when
 * the user flips the MCP Server toggle in Settings.
 */
export function syncProjectMcpConfig(context: IpcContext, projectId: string, projectPath: string): void {
  const config = context.configManager.getEffectiveConfig(projectPath);
  const mcpConfigPath = path.join(projectPath, '.kangentic', 'mcp-config.json');
  const enabled = config.mcpServer?.enabled ?? true;

  if (!enabled || !context.mcpServerHandle) {
    try {
      fs.unlinkSync(mcpConfigPath);
    } catch (error) {
      // ENOENT is the common case (toggle was already off, no file to
      // delete). Anything else (EACCES, EBUSY from a transient antivirus
      // lock on Windows) means the stale file is still on disk and could
      // still grant access, so it is logged for the user to investigate.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        // The file that names the server's address and token outlives the switch that
        // turned the server off for this project.
        handlerStepReporter.report(error, { tags: { area: 'projects', step: 'mcp_config_remove' } });
        console.error('[syncProjectMcpConfig] Failed to delete mcp-config.json:', error);
      }
    }
    return;
  }

  try {
    fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
    const mcpConfig = {
      mcpServers: {
        kangentic: {
          type: 'http' as const,
          url: context.mcpServerHandle.urlForProject(projectId),
          headers: { 'X-Kangentic-Token': context.mcpServerHandle.token },
        },
      },
    };
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2));
  } catch (error) {
    // A Claude session started with this file gets no Kangentic tools, or last launch's
    // token, which the server refuses.
    handlerStepReporter.report(error, { tags: { area: 'projects', step: 'mcp_config_write' } });
    console.error('[syncProjectMcpConfig] Failed to write mcp-config.json:', error);
  }
}

/**
 * Find the project-overridable settings from the most recently opened
 * project that has overrides. Used to seed new projects so they inherit
 * settings from the last configured project rather than from global defaults.
 * Falls back to getProjectOverridableDefaults() if no projects have overrides.
 *
 * Only the project-overridable subset (theme/git/permissionMode - terminal.* is
 * global-only, see pickOverridableSubset) is returned - never project-specific
 * data that also lives in config.json such as
 * `importSources` or `browser.defaultUrl`. Cloning the raw config.json here is
 * what previously leaked one project's import sources into every project created
 * after it.
 */
export function getLastProjectOverrides(
  projectRepo: ProjectRepository,
  configManager: ConfigManager,
  excludePath?: string,
): Partial<AppConfig> {
  const projects = projectRepo.list()
    .sort((left, right) => (right.last_opened || '').localeCompare(left.last_opened || ''));
  for (const project of projects) {
    if (project.path === excludePath) continue;
    const overrides = configManager.loadProjectOverrides(project.path);
    if (!overrides) continue;
    const subset = pickOverridableSubset(overrides);
    if (Object.keys(subset).length > 0) return subset;
  }
  return configManager.getProjectOverridableDefaults();
}

/**
 * The model / effort defaults a NEW project should start with, taken from the
 * most recently opened project that has either set.
 *
 * These live on the `projects` row, not in `.kangentic/config.json`, so
 * `getLastProjectOverrides` above never covered them and a new project always
 * started at "Agent default" - visibly different from every existing project
 * even when the user had configured the same preference everywhere. It shows up
 * most sharply in an ephemeral `/preview` project, where the placeholders in the
 * New Task dialog read differently than in the instance being previewed.
 *
 * Same inheritance rule as the config subset: prefer the last configured
 * project, fall back to nothing (which resolves to the agent's own default).
 * `default_agent` is deliberately NOT inherited here - it is resolved by
 * detection (`resolveDefaultAgent`), so an installed-agent change is picked up
 * rather than a stale name being copied forward.
 */
export function getLastProjectAgentDefaults(
  projectRepo: Pick<ProjectRepository, 'list'>,
  excludePath?: string,
): { default_model: string | null; default_effort: string | null } {
  const projects = projectRepo.list()
    .sort((left, right) => (right.last_opened || '').localeCompare(left.last_opened || ''));
  for (const project of projects) {
    if (project.path === excludePath) continue;
    if (project.default_model || project.default_effort) {
      return {
        default_model: project.default_model ?? null,
        default_effort: project.default_effort ?? null,
      };
    }
  }
  return { default_model: null, default_effort: null };
}

/**
 * Detect installed agents and return the first one found.
 * Falls back to DEFAULT_AGENT ('claude') if none are detected.
 */
export async function resolveDefaultAgent(configManager: ConfigManager): Promise<string> {
  const { agentRegistry } = await import('../../agent/agent-registry');
  const config = configManager.load();
  const cliPaths = config.agent.cliPaths;
  for (const name of agentRegistry.list()) {
    try {
      const adapter = agentRegistry.getOrThrow(name);
      const info = await adapter.detect(cliPaths[name] ?? null);
      if (info.found) return name;
    } catch {
      // report-ok: an agent whose CLI cannot be detected (a corrupt binary, no permission) is
      // skipped, and the next agent or the default is the new project's agent.
    }
  }
  return DEFAULT_AGENT;
}

/**
 * The registered project at a folder on this computer, or undefined. Compared with
 * `isSamePath`, so a path typed in another case on Windows, or with a trailing
 * separator, still finds its project instead of registering it a second time.
 */
export function findProjectAtPath(projects: readonly Project[], folderPath: string): Project | undefined {
  return projects.find((candidate) => isSamePath(candidate.path, folderPath));
}

/**
 * Register a folder on this computer as a new project, without opening it: the
 * create half of `openProjectByPath`, which the Add project flow and the
 * `kangentic_register_project` MCP tool share, so both refuse the same folders.
 *
 * Refuses a hidden remote project's stand-in folder, a path that does not exist,
 * and a folder that will not take `.kangentic`. It does not check for a project
 * already at the path: each caller does, because one opens it and the other
 * refuses. The caller passes an absolute path.
 */
export async function registerLocalProject(
  context: IpcContext,
  projectPath: string,
  overrides?: ProjectOpenByPathOverrides,
): Promise<Project> {
  const normalized = path.resolve(projectPath);

  // The rest of a delete still running here would take the new project's files with it.
  await settleProjectDeletion(normalized);

  // A hidden project's stand-in folder is no folder to add: a local row at its path would run every start as the
  // hidden remote project, which `remoteOfProjectPath` finds first, and be refused.
  if (findProjectAtPath(context.projectRepo.listHidden(), normalized)) {
    throw new RefusalError(`${normalized} belongs to a project whose SSH host was removed. Add the host again to bring it back.`);
  }

  // Guard BEFORE any directory-creating side effect (saveProjectOverrides,
  // ensureLocalIgnores, syncProjectMcpConfig all mkdir under the project path).
  if (!fs.existsSync(normalized)) {
    throw new RefusalError(`Project path does not exist: ${normalized}`);
  }

  // Sessions, config and logs all live under .kangentic, so a folder that
  // refuses it would register a project no agent can start in (Sentry
  // DESKTOP-28). Refuse before the project is registered. This is the user's
  // folder and not an app defect, so it rejects to the renderer's toast and
  // reports nothing. The mkdir is recursive because a folder removed from the
  // list keeps its .kangentic and must stay addable, so it proves nothing
  // about a .kangentic already there, and a file is written as well. A folder
  // that takes the mkdir and refuses the file keeps an empty .kangentic, which
  // git never sees and a later add reuses.
  const writeProbePath = path.join(normalized, '.kangentic', `.write-probe.${process.pid}`);
  try {
    fs.mkdirSync(path.dirname(writeProbePath), { recursive: true });
    fs.writeFileSync(writeProbePath, '');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    // refusal-wrap-ok: the try is a write probe of the user's folder, so its failure is that
    // folder refusing the write, and the errno goes to the user in the message.
    throw new RefusalError(`${PROJECT_FOLDER_NOT_WRITABLE_PREFIX}${code}: ${normalized}`, { cause: error });
  }
  try {
    fs.unlinkSync(writeProbePath);
  } catch (error) {
    // report-ok: the write worked, so the folder is good. A scanner holding the new file
    // leaves an empty file in a gitignored folder, not a reason to refuse.
    console.warn('[PROJECT_OPEN] Could not remove the write probe:', error);
  }
  // overrides comes from the Add project dialog (editable name, chosen default
  // agent) or the MCP tool; falls back to the folder's basename and
  // detection-order resolution when absent (e.g. the sidebar's direct-open
  // flow, which skips the dialog).
  const name = overrides?.name?.trim() || path.basename(normalized);
  const defaultAgent = overrides?.defaultAgent ?? await resolveDefaultAgent(context.configManager);
  await chooseFirstDesignAgent(context);
  const project = context.projectRepo.create({
    name,
    path: normalized,
    default_agent: defaultAgent,
    ...getLastProjectAgentDefaults(context.projectRepo, normalized),
  });
  // Initialize the project database (creates tables + default swimlanes)
  getProjectDb(project.id);
  // Clone settings from the last modified project (or global defaults if none).
  const defaults = getLastProjectOverrides(context.projectRepo, context.configManager, normalized);
  context.configManager.saveProjectOverrides(normalized, defaults);
  // Adding a folder from the sidebar or the Welcome screen lands here, not
  // in PROJECT_CREATE, so without these two calls the most common way to
  // create a project counted nothing and the onboarding funnel's first
  // step under-reported.
  trackEvent('project_create');
  trackMilestone('first_project');
  return project;
}

/**
 * Create a project from explicit input, without opening it: the `PROJECT_CREATE`
 * body, which the remote Add project dialog and the `kangentic_register_project`
 * MCP tool share.
 *
 * A project on a host (#913): its folder is checked there, its shell folder is
 * made here, and `.kangentic/` is kept out of the host repository's git status.
 * The input then goes on as any other.
 */
export async function createProjectFromInput(context: IpcContext, requested: ProjectCreateInput): Promise<Project> {
  let input = requested;
  if (requested.remote) {
    const hosting = context.remoteHosting;
    if (!hosting?.admin) throw new RefusalError('Remote projects are not available.');
    input = await hosting.admin.prepareRemoteProject(requested);
    const { hostId } = requested.remote;
    await chooseFirstDesignAgent(context, async (cliName) => (await hosting.probeAgent(hostId, cliName)).status === 'found');
  } else {
    await settleProjectDeletion(requested.path);
    await chooseFirstDesignAgent(context);
  }
  // Explicit input wins; the inherited defaults only fill what it left unset.
  let project: Project;
  try {
    project = context.projectRepo.create({
      ...getLastProjectAgentDefaults(context.projectRepo, input.path),
      ...input,
    });
  } catch (error) {
    // report-ok: the shell folder the remote branch just made belongs to no project now, so
    // one that stays costs an unused folder. The create's own error is rethrown below.
    if (requested.remote) await context.remoteHosting?.admin?.removeShellFolder(input.path).catch(() => undefined);
    throw error;
  }
  // Initialize the project database (creates tables + default swimlanes)
  getProjectDb(project.id);
  // Clone settings from the last modified project (or global defaults if none).
  const defaults = getLastProjectOverrides(context.projectRepo, context.configManager, project.path);
  context.configManager.saveProjectOverrides(project.path, defaults);
  trackEvent('project_create');
  trackMilestone('first_project');
  return project;
}
