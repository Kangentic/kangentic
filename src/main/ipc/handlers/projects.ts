import path from 'node:path';
import fs from '../../git/original-fs';
import { ipcMain } from 'electron';
import type Database from 'better-sqlite3';
import { IPC, PROJECT_PATH_MISSING_PREFIX, PROJECT_NOT_FOUND_PREFIX, PROJECT_FOLDER_NOT_WRITABLE_PREFIX } from '../../../shared/ipc-channels';
import { relocateProject } from './project-relocate';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { resumeSuspendedSessions, autoSpawnTasks, type ResumeSuspendedOptions, type FirstAgentStarter } from '../../transition-engine/session-startup';
import {
  claimCommandTerminalRestore,
  forgetCommandTerminalRestore,
  restoreLostCommandTerminals,
  skipCommandTerminalRestore,
  startCommandTerminalRestore,
  type LostCommandTerminal,
} from './command-terminal-restore';
import { cleanupStaleResourcesAsync, sweepAutomationRuns } from '../../transition-engine/resource-cleanup';
import { verifyProjectOwnership, type ProjectStanding } from '../../project-ownership/project-ownership';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { AutomationRunRepository } from '../../db/repositories/automation-run-repository';
import { TaskMoveRepository } from '../../db/repositories/task-move-repository';
import { AttachmentRepository } from '../../db/repositories/attachment-repository';
import { BacklogAttachmentRepository } from '../../db/repositories/backlog-attachment-repository';
import { WorktreeManager, prepareWorktreeForRemoval } from '../../git/worktree-manager';
import { clearWorktreeLinks } from '../../git/worktree-links';
import { deleteRemovedWorktreesNow } from '../../git/removed-worktrees';
import { isGitRepo, isInsideWorktree, isKangenticWorktree, ensureGitRepo, hasCommits } from '../../git/git-checks';
import { readWorktreeHeadUnqueued } from '../../git/worktree-head';
import { remoteGitRunnerFor } from '../../git/remote-git';
import { probeGitOnHost } from '../../git/remote-git-probe';
import type { HelperSessionRecord } from '../../remote/protocol/messages';
import { agentRegistry } from '../../agent/agent-registry';
import { getProjectDb, getExistingProjectDb, closeProjectDb, projectDbPath } from '../../db/database';
import { timeSyncWork } from '../../diagnostics/event-loop-lag';
import { softly } from '../../db/soft-db';
import { PATHS } from '../../config/paths';
import { applyRuntimeConfig } from '../../config/apply-runtime-config';
import { autoSpawnForTask, ensureGitignore, leftoverSweepOptions, reapTaskLeftovers } from '../helpers';
import { closeProjectTaskWindows, closeTaskWindows } from '../helpers/task-windows';
import { endWorkflowAgentsOfProject } from '../../workflows/workflow-agent';
import { detachProjectFromWorkflows } from '../../workflows/workflow-project-delete';
import { searchProjectEntries } from '../helpers/project-entry-search';
import { discardProjectSpares, sweepSpareWorktreesAtOpen } from '../helpers/spare-worktrees';
import { notifyConversationExpired } from '../helpers/task-git';
import { rideHeldCarriedByReplay } from '../../held-messages/held-messages';
import { clearConversationExpired } from '../helpers/pending-conversation-expired';
import { trackEvent } from '../../analytics/analytics';
import { trackMilestone, bucketTaskCount } from '../../analytics/usage';
import { DEFAULT_SWIMLANES } from '../../db/migrations/default-data';
import { isShuttingDown } from '../../shutdown-state';
import { trackBootWork } from '../../boot-settle';
import { runWithProjectLogContext } from '../../diagnostics/project-log-context';
import { prRefreshScheduler } from '../../pr/pr-refresh-scheduler';
import { gitFetchScheduler } from '../../git/git-fetch-scheduler';
import { retrievalService } from '../../retrieval/retrieval-service';
import { retrievalClient } from '../../retrieval/retrieval-client';
import { repairToolBreakdownDurations } from '../helpers/tool-breakdown-repair';
import { DEFAULT_AGENT } from '../../../shared/types';
import type { Project, ProjectCreateInput, ProjectGroup, Task, AppConfig, ProjectSearchEntriesInput, ProjectRelocateOptions, ProjectPathProbe, ProjectEnsureGitResult, ProjectOpenByPathOverrides } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import type { ProjectRepository } from '../../db/repositories/project-repository';
import type { ConfigManager } from '../../config/config-manager';
import { pickOverridableSubset } from '../../config/config-manager';
import { RefusalError } from '../../../shared/refusal';
import { reportRecoveryPassFailure } from '../helpers/recovery-report';
import { announceTaskWrite } from '../helpers/task-write-announce';
import { refreshIssueLinkTitles } from '../../issue-links/issue-link-refresh';
import { handlerStepReporter } from '../helpers/handler-step-report';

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
    } catch (err) {
      // ENOENT is the common case (toggle was already off, no file to
      // delete). Anything else (EACCES, EBUSY from a transient antivirus
      // lock on Windows) means the stale file is still on disk and could
      // still grant access -- log so the user can investigate.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        // The file that names the server's address and token outlives the switch that
        // turned the server off for this project.
        handlerStepReporter.report(err, { tags: { area: 'projects', step: 'mcp_config_remove' } });
        console.error('[syncProjectMcpConfig] Failed to delete mcp-config.json:', err);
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
  } catch (err) {
    // A Claude session started with this file gets no Kangentic tools, or last launch's
    // token, which the server refuses.
    handlerStepReporter.report(err, { tags: { area: 'projects', step: 'mcp_config_write' } });
    console.error('[syncProjectMcpConfig] Failed to write mcp-config.json:', err);
  }
}

/**
 * End a project's task sessions from the session registry, then close the
 * task windows its open pop-outs name. For a delete with no task list to go
 * by: its folder is gone, or reading its tasks failed. The sessions go first:
 * a Browser pop-out that closes while its agent runs is handed off to an
 * offscreen lane. Nothing is reaped here, since no task's directories are
 * known.
 */
async function closeUnlistedTaskWindows(context: IpcContext, projectId: string): Promise<void> {
  const taskIds = new Set<string>();
  for (const session of context.sessionManager.listSessions()) {
    // A transient session (a Command Terminal, a workflow's own agent) is no task's.
    if (session.projectId === projectId && !session.transient && session.taskId) taskIds.add(session.taskId);
  }
  await Promise.all([...taskIds].map((taskId) => context.sessionManager.removeByTaskId(taskId)));
  closeProjectTaskWindows(projectId);
}

/**
 * Detach Kangentic from a project: kill PTY sessions, cleanly remove git
 * worktrees (branches with user code are preserved), strip our injected
 * activity hooks from `.claude/settings.local.json`, remove `.kangentic/`,
 * and delete the per-project database file from app data.
 *
 * Does NOT touch the `.claude/` directory, git branches, or any user data.
 */
export async function cleanupProject(context: IpcContext, projectId: string, projectPath: string): Promise<void> {
  // Detach board config manager. The MCP HTTP server is global to main
  // and shared across projects -- it has no per-project state to tear
  // down. Once the project row is removed below, the server's per-request
  // factory stops resolving CommandContexts for this project.
  context.boardConfigManager.detach();

  // Stop this project's background PR-refresh and remote-fetch timers (no-op if
  // it is not the active one). Before the path-exists guard so both cleanup
  // paths tear them down.
  prRefreshScheduler.stop(projectId);
  gitFetchScheduler.stop(projectId);
  retrievalService.stop(projectId);
  // Its toasts would name tasks of a board that no longer exists.
  clearConversationExpired(projectId);

  // Out of every workflow first, while its database is open: its tasks stop
  // counting in workflows homed elsewhere, its own workflows' tasks on other
  // boards become ordinary, and no engine pass starts one of its tasks while
  // the sessions below are killed. Synchronous, and before the guard, so a
  // missing folder runs it too.
  try {
    detachProjectFromWorkflows(context, projectId);
  } catch (error) {
    // Workflows homed elsewhere keep counting this board's tasks, and its own workflows'
    // tasks on other boards stay members of a workflow that is gone.
    handlerStepReporter.report(error, { tags: { area: 'projects', step: 'workflow_detach' } });
    console.error('[PROJECT_DELETE] Failed to detach the project from its workflows:', error);
  }

  // Guard: project path must exist
  if (!fs.existsSync(projectPath)) {
    console.warn(`[PROJECT_DELETE] Project path does not exist: ${projectPath} -- skipping filesystem cleanup`);
    // An agent started before the folder went still runs.
    await endWorkflowAgentsOfProject(context, projectId);
    // Its tasks' agents too, and then their pop-outs, which would otherwise
    // outlive the project.
    await closeUnlistedTaskWindows(context, projectId);
    // The retrieval worker and the pty host each hold their own connection,
    // and Windows will not unlink a file another process has open.
    await retrievalClient.closeProject(projectId);
    await context.sessionManager.closeProjectInPtyHost(projectId);
    closeProjectDb(projectId);
    const dbPath = PATHS.projectDb(projectId);
    try { fs.unlinkSync(dbPath); } catch {
      // report-ok: ENOENT when the project never made its database. A file another process
      // still holds stays in app data, where nothing names it once the project row is gone.
    }
    try { fs.unlinkSync(dbPath + '-wal'); } catch { /* report-ok: ENOENT after a clean close. */ }
    try { fs.unlinkSync(dbPath + '-shm'); } catch { /* report-ok: ENOENT after a clean close. */ }
    WorktreeManager.clearQueue(projectPath);
    if (context.currentProjectId === projectId) {
      context.currentProjectId = null;
      context.currentProjectPath = null;
      retrievalService.reconcileEmbedWorker(context);
    }
    context.recoveredProjects.delete(projectId);
    context.snapshottedProjects.delete(projectId);
    forgetCommandTerminalRestore(context, projectId);
    return;
  }

  // 1. Kill all active PTY sessions belonging to this project's tasks
  let allTasks: Task[] = [];
  let archivedTasks: Task[] = [];
  let tasksRead = false;
  try {
    const db = getProjectDb(projectId);
    const taskRepo = new TaskRepository(db);
    allTasks = taskRepo.list();
    archivedTasks = taskRepo.listArchived();
    tasksRead = true;
  } catch (err) {
    // With no task list, the delete goes by the session registry and the open pop-outs
    // (closeUnlistedTaskWindows below). It reaps nothing and detaches no worktree through
    // git, since no task's folders are known, so the project's processes and git worktree
    // records outlive it.
    handlerStepReporter.report(err, { tags: { area: 'projects', step: 'delete_tasks_read' } });
    console.error('[PROJECT_DELETE] Failed to read tasks:', err);
  }

  // Kill every session first, then wait for the exits together before the
  // rows go: a young session's kill waits out its exit-sequence grace
  // (SessionManager.kill), the worktree removal below needs the process gone,
  // and awaitExit resolves at once for a row remove() has already deleted.
  const sessionExits: Promise<void>[] = [];
  for (const task of allTasks) {
    if (task.session_id) {
      try {
        context.sessionManager.kill(task.session_id);
        sessionExits.push(context.sessionManager.awaitExit(task.session_id));
      } catch {
        // report-ok: kill is a no-op for a session that already ended, and removeByTaskId
        // below ends the task's rows again with no catch, so a real failure surfaces there.
      }
    }
  }
  await Promise.all(sessionExits);
  for (const task of allTasks) {
    if (task.session_id) {
      try { context.sessionManager.remove(task.session_id); } catch {
        // report-ok: remove is a no-op for a session that is already gone, and removeByTaskId
        // below removes the task's rows again with no catch, so a real failure surfaces there.
      }
    }
  }
  // Every other session of a task, and a spawn still in flight that no
  // `session_id` names yet: cancelled and waited for, as every terminal
  // transition does before its reap, so no PTY starts in a worktree about to go.
  await Promise.all(allTasks.map((task) => context.sessionManager.removeByTaskId(task.id)));
  // Every task's pop-out windows and offscreen lane, now that no session is
  // left to hand a lane to. A closed Changes window makes the renderer save its
  // task's view on a debounce that lands after step 5 removed the database;
  // TASK_SET_DETAIL_VIEW_STATE opens only an existing one, so it cannot
  // recreate it.
  for (const task of [...allTasks, ...archivedTasks]) closeTaskWindows(projectId, task.id);
  // A failed read listed no task, so the registry and the open pop-outs name them.
  if (!tasksRead) await closeUnlistedTaskWindows(context, projectId);
  // Its workflows' own agents run in the project root, which goes below.
  await endWorkflowAgentsOfProject(context, projectId);

  // Kill whatever every task of the project left running, archived ones too,
  // once their sessions have exited and before the worktrees go: a live
  // process holding a worktree as its cwd blocks the removal on Windows.
  const reapVerdict = await reapTaskLeftovers(context, projectPath, [...allTasks, ...archivedTasks]);

  // 2. Cleanly detach git worktrees (keeps branches with user code intact)
  if (isGitRepo(projectPath)) {
    const worktreeManager = new WorktreeManager(projectPath);
    for (const task of allTasks) {
      if (task.worktree_path && fs.existsSync(task.worktree_path)) {
        try {
          // Outside the queue: waits for a creation still setting the path up,
          // which the removal inside the queue would refuse.
          await prepareWorktreeForRemoval(task.worktree_path, 'thorough');
          await worktreeManager.withLock(
            () => worktreeManager.removeWorktree(task.worktree_path!, {
              caller: 'project_delete',
              reapLeftRunning: reapVerdict.tasksLeftRunningInWorktree.has(task.id),
            }),
            { label: 'project-delete-worktree' },
          );
        } catch (err) {
          // The repository keeps a worktree record for a folder the delete then removes.
          // A removal that fails returns false and is reported inside removeWorktree.
          handlerStepReporter.report(err, { tags: { area: 'projects', step: 'worktree_detach' } });
          console.error(`[PROJECT_DELETE] Failed to detach worktree for task ${task.id.slice(0, 8)}:`, err);
        }
      }
    }
    // The spare worktree, and a build still making one: moved aside for the
    // link-safe deleter in step 7. The rmSync there follows links, and a
    // spare's pnpm junctions would take it out of the project.
    await discardProjectSpares(context, projectPath, null);
  }

  // 3. Strip injected hooks from all registered agents (legacy cleanup --
  //    new sessions use --settings and don't write to settings.local.json,
  //    but existing worktrees from before the change may still have our hooks)
  const directories = [projectPath];
  const worktreesDir = path.join(projectPath, '.kangentic', 'worktrees');
  // False when the worktree folders could not be listed. Step 7 clears each one's links
  // before it deletes `.kangentic/` recursively, and that delete follows a link it was
  // never told about, so an unlisted folder means the recursive delete does not run.
  let worktreeFoldersListed = true;
  if (fs.existsSync(worktreesDir)) {
    try {
      for (const entry of fs.readdirSync(worktreesDir)) {
        directories.push(path.join(worktreesDir, entry));
      }
    } catch (error) {
      // ENOENT: the folder went between the check and the read, so it holds no worktree.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        worktreeFoldersListed = false;
        handlerStepReporter.report(error, { tags: { area: 'projects', step: 'delete_links_unreadable' } });
        console.error(`[PROJECT_DELETE] Could not list ${worktreesDir}, so .kangentic stays on disk:`, error);
      }
    }
  }
  for (const directory of directories) {
    for (const adapterName of agentRegistry.list()) {
      const adapter = agentRegistry.get(adapterName);
      if (adapter) adapter.removeHooks(directory);
    }
  }

  // 4. Remove empty .claude/ directory if it only contained our hooks file.
  const claudeDir = path.join(projectPath, '.claude');
  try {
    const entries = fs.readdirSync(claudeDir);
    const isOnlyOurs = entries.every((e) => e === 'settings.local.json');
    if (entries.length === 0 || isOnlyOurs) {
      fs.rmSync(claudeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  } catch {
    // report-ok: ENOENT when the project has no .claude folder. One that cannot be read or
    // removed stays as it is, with the hooks step 3 already stripped from its settings file.
  }

  // 5. Close the project DB connections before deleting files: the retrieval
  // worker's and the pty host's, then main's.
  await retrievalClient.closeProject(projectId);
  await context.sessionManager.closeProjectInPtyHost(projectId);
  closeProjectDb(projectId);

  // Steps 6-7 modify the project's .gitignore and .kangentic/ directory.
  // Skip for worktrees -- their .gitignore is inherited from the parent branch
  // and should not be modified by ephemeral cleanup.
  const isWorktree = isInsideWorktree(projectPath);

  // 6. Remove our `.kangentic/` entry from .gitignore (delete file if it becomes empty)
  if (!isWorktree) {
    try {
      const gitignorePath = path.join(projectPath, '.gitignore');
      if (fs.existsSync(gitignorePath)) {
        const content = fs.readFileSync(gitignorePath, 'utf-8');
        const filtered = content.split('\n').filter(
          (l) => l.trim() !== '.kangentic' && l.trim() !== '.kangentic/'
            && l.trim() !== '.claude/settings.local.json'
            && l.trim() !== 'kangentic.local.json',
        );
        const newContent = filtered.join('\n');
        if (newContent.replace(/\s/g, '').length === 0) {
          fs.unlinkSync(gitignorePath);
        } else {
          fs.writeFileSync(gitignorePath, newContent);
        }
      }
    } catch {
      // report-ok: a .gitignore that cannot be read or rewritten (a read-only folder) keeps
      // the ignore lines Kangentic added, which hide no file the user tracks.
    }
  }

  // 6b. Remove kangentic.json and kangentic.local.json from project root
  if (!isWorktree) {
    try { fs.unlinkSync(path.join(projectPath, 'kangentic.json')); } catch {
      // report-ok: ENOENT when the project never wrote a board config file.
    }
    try { fs.unlinkSync(path.join(projectPath, 'kangentic.local.json')); } catch {
      // report-ok: ENOENT when the project has no local board overrides file.
    }
  }

  // 7. Remove .kangentic/ directory (ours entirely)
  if (!isWorktree) {
    // Worktrees a Done move set aside go first, through the deleter that
    // never enters a link, and without waiting for init scripts. The rmSync
    // below would block main for the length of a whole node_modules.
    const removedCopyHoldsLink = await deleteRemovedWorktreesNow(projectPath);
    // Step 2 reached the worktrees a task on the board named. An archived
    // task's or an unrecorded one still holds its links, and this rmSync
    // follows a junction into the main checkout (measured on Electron 45).
    // A set-aside copy left on disk with a link in it is followed the same way.
    let linksCleared = worktreeFoldersListed;
    if (removedCopyHoldsLink) linksCleared = false;
    for (const worktreePath of directories.slice(1)) {
      if (!(await clearWorktreeLinks(worktreePath))) linksCleared = false;
    }
    const kangenticDir = path.join(projectPath, '.kangentic');
    if (!linksCleared) {
      console.error(`[PROJECT_DELETE] Left ${kangenticDir}: a linked folder would not come out`);
    } else if (fs.existsSync(kangenticDir)) {
      try {
        fs.rmSync(kangenticDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch (err) {
        // The project is gone from the list while its `.kangentic` folder, worktrees
        // included, stays on disk with nothing left to sweep it.
        handlerStepReporter.report(err, { tags: { area: 'projects', step: 'delete_kangentic_folder' } });
        console.error(`[PROJECT_DELETE] Failed to remove ${kangenticDir}:`, err);
      }
    }
  }

  // 8. Delete the per-project database file from app data
  const dbPath = PATHS.projectDb(projectId);
  try { fs.unlinkSync(dbPath); } catch {
    // report-ok: ENOENT when the project never made its database. A file another process
    // still holds stays in app data, where nothing names it once the project row is gone.
  }
  try { fs.unlinkSync(dbPath + '-wal'); } catch { /* report-ok: ENOENT after a clean close. */ }
  try { fs.unlinkSync(dbPath + '-shm'); } catch { /* report-ok: ENOENT after a clean close. */ }

  // 9. Clear git queue and current project state
  WorktreeManager.clearQueue(projectPath);
  if (context.currentProjectId === projectId) {
    context.currentProjectId = null;
    context.currentProjectPath = null;
    retrievalService.reconcileEmbedWorker(context);
  }
  context.recoveredProjects.delete(projectId);
  context.snapshottedProjects.delete(projectId);
  forgetCommandTerminalRestore(context, projectId);

  console.log(`[PROJECT_DELETE] Cleaned up project at ${projectPath}`);
}

/**
 * Delete a project record from the global index DB.
 *
 * Called only from the ephemeral (`/preview`) shutdown path, during THIS
 * process's own quit. Deliberately does not send `IPC.PROJECT_LIST_CHANGED`:
 * this process's window is going away, and a stale sidebar row this deletion
 * could cause belongs to a different process's renderer, which this send
 * cannot reach.
 */
export function deleteProjectFromIndex(context: IpcContext, id: string): void {
  context.projectRepo.delete(id);
}

/**
 * Prune all worktree-based preview projects from the global index.
 * Any project whose path contains `.kangentic/worktrees/` is ephemeral --
 * created by `/preview` and should not persist across app restarts.
 */
export async function pruneStaleWorktreeProjects(context: IpcContext): Promise<void> {
  const projects = context.projectRepo.list();
  let prunedAny = false;
  for (const project of projects) {
    if (!isKangenticWorktree(project.path)) continue;

    console.log(`[PRUNE] Removing ephemeral preview project: ${project.name} (${project.path})`);

    // Lightweight cleanup: only delete DB records, not worktree filesystem.
    await retrievalClient.closeProject(project.id);
    await context.sessionManager.closeProjectInPtyHost(project.id);
    closeProjectDb(project.id);
    const dbPath = PATHS.projectDb(project.id);
    try { fs.unlinkSync(dbPath); } catch {
      // report-ok: ENOENT when the preview project never made its database. A file another
      // process still holds stays in app data, where nothing names it once its row is gone.
    }
    try { fs.unlinkSync(dbPath + '-wal'); } catch { /* report-ok: ENOENT after a clean close. */ }
    try { fs.unlinkSync(dbPath + '-shm'); } catch { /* report-ok: ENOENT after a clean close. */ }

    context.projectRepo.delete(project.id);
    prunedAny = true;
  }
  // Dev-only (this function only runs when !app.isPackaged, see index.ts), but a
  // renderer that already hydrated its list before this fires would otherwise
  // show rows main can no longer resolve (Sentry DESKTOP-V's failure mode).
  if (prunedAny && context.mainWindow && !context.mainWindow.isDestroyed()) {
    context.mainWindow.webContents.send(IPC.PROJECT_LIST_CHANGED);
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
function getLastProjectOverrides(
  projectRepo: ProjectRepository,
  configManager: ConfigManager,
  excludePath?: string,
): Partial<AppConfig> {
  const projects = projectRepo.list()
    .sort((a, b) => (b.last_opened || '').localeCompare(a.last_opened || ''));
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
    .sort((a, b) => (b.last_opened || '').localeCompare(a.last_opened || ''));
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
async function resolveDefaultAgent(configManager: ConfigManager): Promise<string> {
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

/** What a cold open's startup passes read, opened once per open. */
interface ColdOpenRepositories {
  db: Database.Database;
  taskRepo: TaskRepository;
  sessionRepo: SessionRepository;
  swimlaneRepo: SwimlaneRepository;
  automationRunRepo: AutomationRunRepository;
  taskMoveRepo: TaskMoveRepository;
}

function coldOpenRepositories(db: Database.Database): ColdOpenRepositories {
  return {
    db,
    taskRepo: new TaskRepository(db),
    sessionRepo: new SessionRepository(db),
    swimlaneRepo: new SwimlaneRepository(db),
    automationRunRepo: new AutomationRunRepository(db),
    taskMoveRepo: new TaskMoveRepository(db),
  };
}

/**
 * This instance's standing on the project's folder, read once per cold open
 * before anything sweeps or starts (`project-folder-ownership.md`). Never rejects.
 */
async function verifyOwnershipAtOpen(project: Project, repositories: ColdOpenRepositories): Promise<ProjectStanding> {
  const standing = await verifyProjectOwnership(
    project.path,
    projectDbPath(project.id),
    repositories.db,
    repositories.taskRepo,
    repositories.sessionRepo,
  );
  if (standing.kind === 'foreign') {
    console.warn(`[PROJECT_OPEN] ${project.name} belongs to another database (${standing.ownerDatabase}), so nothing is swept or started in it`);
  } else if (standing.kind === 'unclaimed') {
    console.log(`[PROJECT_OPEN] Nothing in ${project.name} is swept this open: this database has shown no claim to its folder`);
  }
  return standing;
}

/**
 * Point attachment rows a relocation left at the old folder at the same file
 * here (Sentry DESKTOP-5S). Relocate rewrites them now, so this heals rows
 * written before it did. It rewrites a row only to a file it found with the
 * row's own id in its name, and removes nothing, so it needs no ownership proof.
 * `project.path` is the base attachments are written under, which for a remote
 * project is the local shell folder.
 */
function healMovedAttachments(project: Project, db: Database.Database): void {
  try {
    const healed = new AttachmentRepository(db).healMovedFiles(project.path)
      + new BacklogAttachmentRepository(db).healMovedFiles(project.path);
    if (healed > 0) console.log(`[PROJECT_OPEN] Pointed ${healed} attachment(s) at the project's current folder`);
  } catch (error) {
    // The rows keep their old paths, so those attachments show no preview until the next open tries again.
    reportRecoveryPassFailure('attachment_heal', error);
  }
}

/**
 * The fire-and-forget half of a cold open. Only an owner sweeps. Without the
 * proof, the one thing left to do is close out this database's own automation
 * runs, which reads no folder.
 */
function runStartupCleanup(
  context: IpcContext,
  project: Project,
  standing: ProjectStanding,
  repositories: ColdOpenRepositories,
): void {
  const { taskRepo, taskMoveRepo, swimlaneRepo, sessionRepo, automationRunRepo } = repositories;
  const onRunsInterrupted = notifyRunsInterrupted(context, project.id);
  if (standing.kind !== 'owned') {
    const interrupted = sweepAutomationRuns(automationRunRepo);
    if (interrupted > 0) onRunsInterrupted(interrupted);
    return;
  }
  cleanupStaleResourcesAsync(standing.ownership, taskRepo, taskMoveRepo, swimlaneRepo, sessionRepo, context.sessionManager, automationRunRepo, onRunsInterrupted, leftoverSweepOptions(context, project.path))
    .catch((error) => {
      console.error(`[PROJECT_OPEN] Resource cleanup failed for ${project.name}:`, error);
      reportRecoveryPassFailure('resource_cleanup', error);
    });
  sweepSpareWorktreesAtOpen(context, standing.ownership, taskRepo);
}

/**
 * What a cold open does once its database is open: verify ownership, sweep, bring
 * back what the database says was running, then start what its spawning columns
 * are missing. A foreign folder gets no recovery: its database may be a copy, and
 * its agents are already running in the instance that owns it.
 *
 * On a failure a user's open logs it and carries on. `stopOnFailure` rejects
 * instead, for a background activation, which must stay cold so the user's next
 * open retries recovery.
 */
async function runColdOpenPasses(
  context: IpcContext,
  project: Project,
  repositories: ColdOpenRepositories,
  { stopOnFailure }: { stopOnFailure: boolean },
): Promise<void> {
  // Before anything awaits, so the sessions resumed below list healed paths.
  healMovedAttachments(project, repositories.db);
  const standing = await verifyOwnershipAtOpen(project, repositories);
  const recovers = standing.kind !== 'foreign';
  const boardProfiles = (): ReturnType<IpcContext['boardConfigManager']['getBoardProfiles']> => context.boardConfigManager.getBoardProfiles(project.path);
  // Issue links saved without a title get one now, in the background: it reads
  // trackers, not the folder, so the standing does not gate it.
  void refreshIssueLinkTitles(project.id, repositories.db)
    .then((taskIds) => {
      if (taskIds.length > 0) announceTaskWrite(context, null, project.id, { change: 'task-updated', ids: taskIds });
    })
    .catch((error) => {
      // The links keep no title until the next open tries again.
      console.error(`[PROJECT_OPEN] Issue title refresh failed for ${project.name}:`, error);
      reportRecoveryPassFailure('issue_titles', error);
    });
  try {
    runStartupCleanup(context, project, standing, repositories);
    if (recovers) {
      await resumeProjectSessions(context, project, recoveryOptions(context, project.path));
      // Agents a quit left on this project's host that nothing owns (see `endUnownedHostSessions`).
      if (project.remote) {
        const hostId = project.remote.hostId;
        // Then the program update looks again: a first look before this open found its agents running and not yet held.
        void endUnownedHostSessions(context, hostId, { onlyIfConnected: true }).then(() => {
          if (context.remoteHosting?.status.get(hostId)?.state === 'connected') context.remoteHosting.considerProgramUpdate(hostId);
        });
      }
    }
  } catch (error) {
    if (stopOnFailure) throw error;
    console.error('[PROJECT_OPEN] Session recovery failed:', error);
    reportRecoveryPassFailure('session_recovery', error);
  } finally {
    // After the resume, so tasks keep first claim on the session cap, and not
    // awaited: it never rejects, and a task's first agent need not wait on it.
    // In a `finally`, so a chain that throws settles its claims.
    if (recovers) void startCommandTerminalRestore(context, project.id);
    else skipCommandTerminalRestore(context, project.id);
  }
  if (!recovers) return;
  try {
    await autoSpawnTasks(project.id, project.path, context.sessionManager, context.configManager, project.default_agent, context.mcpServerHandle, project.default_model, project.default_effort, boardProfiles(), { startFirstAgent: firstAgentStarter(context, project.id) });
  } catch (error) {
    if (stopOnFailure) throw error;
    console.error('[PROJECT_OPEN] Session reconciliation failed:', error);
    reportRecoveryPassFailure('session_reconcile', error);
  }
}

/**
 * Startup recovery for the remote projects on a host whose link has just come up for the first
 * time this run. The hosts connect after the window, so a project opened at launch can run its
 * recovery while its host is still dialing. With the link down the pass keeps every paused remote
 * task resumable and touches nothing (`remote-link-down-no-mutation.test.ts`), and nothing asked
 * again once the link arrived, so a task a quit had paused waited for a manual Resume.
 *
 * Only a project whose cold open already ran is recovered here: a project opened later runs its
 * own recovery with the link up. The sweep is not repeated, only the resume and the spawn of tasks
 * that never had an agent. This pass can overlap the cold open's own, and neither pass sees the
 * other's take-back of an agent until the host answers it. So both skip more than a task with a
 * live session. The resume skips every record of a task whose running remote record its step 0
 * kept, pending or taken back. The spawn skips a task whose latest record is still running on a
 * host. Neither starts a second agent beside one the other is taking back (Sentry DESKTOP-6S).
 */
export async function recoverRemoteProjectsOnHost(context: IpcContext, hostId: string): Promise<void> {
  // Each project's own catch does not cover the passes around it (the reveal,
  // the unowned-session sweep), and the caller is a host-connected callback with
  // no one to hand a rejection to, so the whole pass reports here and resolves.
  try {
    await recoverRemoteProjectsOnHostPasses(context, hostId);
  } catch (error) {
    console.error('[remote] recovering the projects on a host that connected failed:', error);
    reportRecoveryPassFailure('remote_projects', error);
  }
}

async function recoverRemoteProjectsOnHostPasses(context: IpcContext, hostId: string): Promise<void> {
  if (isRevealPending(context, hostId)) {
    await startRevealedProjects(context, hostId);
    return;
  }
  const remoteProjects = context.projectRepo.list().filter((project) => project.remote?.hostId === hostId && context.recoveredProjects.has(project.id));
  for (const project of remoteProjects) {
    try {
      await runWithProjectLogContext(project.name, async () => {
        const repositories = coldOpenRepositories(getProjectDb(project.id));
        const standing = await verifyOwnershipAtOpen(project, repositories);
        if (standing.kind === 'foreign') return;
        const boardProfiles = (): ReturnType<IpcContext['boardConfigManager']['getBoardProfiles']> => context.boardConfigManager.getBoardProfiles(project.path);
        await resumeProjectSessions(context, project, recoveryOptions(context, project.path));
        await autoSpawnTasks(project.id, project.path, context.sessionManager, context.configManager, project.default_agent, context.mcpServerHandle, project.default_model, project.default_effort, boardProfiles(), { startFirstAgent: firstAgentStarter(context, project.id) });
      });
    } catch (error) {
      console.error(`[remote] Recovery for ${project.name} after its host connected failed:`, error);
      reportRecoveryPassFailure('host_connected', error);
    }
  }
  await endUnownedHostSessions(context, hostId);
}

/**
 * A quit leaves a remote agent running (#913), and an agent left that way can end up with no owner: its task was
 * moved to Done or To Do or deleted while its host was out of reach, so nothing took it back or ended it, or it was a
 * workflow's own agent, which has no record to be taken back by. Once recovery has run for a connected host, anything
 * alive there for this app's projects that the app neither holds nor has a `running` record for is such an agent, and
 * is hung up. A record still `running` is an agent waiting to be taken back, and is left. If the host cannot say,
 * nothing is ended and the next connection tries again.
 */
async function endUnownedHostSessions(context: IpcContext, hostId: string, options: { onlyIfConnected?: boolean } = {}): Promise<void> {
  const hosting = context.remoteHosting;
  if (!hosting || hostsSweeping.has(hostId)) return;
  // A cold open asks only a host that is up: a request to a link that is down would wait out its whole timeout.
  if (options.onlyIfConnected && hosting.status.get(hostId)?.state !== 'connected') return;
  hostsSweeping.add(hostId);
  try {
    const projects = context.projectRepo.listOnHost(hostId);
    const waitingToBeTakenBack = new Set<string>();
    for (const project of projects) {
      const database = getExistingProjectDb(project.id);
      if (!database) continue;
      for (const record of new SessionRepository(database).getRunningRemote()) waitingToBeTakenBack.add(record.id);
    }
    const ended = await hosting.hostService.endSessionsLeftRunning(hostId, new Set(projects.map((project) => project.id)), { keepSessionIds: waitingToBeTakenBack });
    if (ended > 0) console.log(`[remote] ended ${ended} agent(s) on host ${hostId.slice(0, 8)} that nothing owned`);
  } catch (error) {
    // report-ok: a host that cannot answer ends nothing, and its next connection checks again.
    console.warn(`[remote] could not check host ${hostId.slice(0, 8)} for agents nothing owns:`, error);
  } finally {
    hostsSweeping.delete(hostId);
  }
}

/** Hosts being checked for agents nothing owns now, so two projects opening together do it once. */
const hostsSweeping = new Set<string>();

/**
 * What a host's helper holds, asked only of a host that is connected. A host that is not rejects at once:
 * a request to a link that is down waits out its whole timeout, and a project's open would wait with it.
 * The rejection reads as "could not ask", which leaves a running record alone (`rejoin-sessions.ts`).
 */
async function snapshotWhenConnected(context: IpcContext, hostId: string): Promise<{ sessions: HelperSessionRecord[] }> {
  const hosting = context.remoteHosting;
  if (!hosting || hosting.status.get(hostId)?.state !== 'connected') {
    throw new RefusalError('the host is not connected');
  }
  return hosting.hostService.snapshot(hostId);
}

/**
 * What every recovery pass passes `resumeSuspendedSessions` beyond its
 * positional inputs: the expired-conversation notice, the held messages an owed
 * column message already carries, and the project's own
 * team-shared default base branch for the recap (read by path, since a pass
 * also runs for projects not on screen).
 */
function recoveryOptions(
  context: IpcContext,
  projectPath: string,
  onlySessionIds?: ReadonlySet<string>,
): ResumeSuspendedOptions {
  return {
    onlySessionIds,
    onConversationExpired: (notice) => notifyConversationExpired(context, notice),
    // The owed message holds any held messages that rode the queued command.
    onOwedPromptReplayed: (replay) => rideHeldCarriedByReplay(context, replay),
    boardDefaultBaseBranch: context.boardConfigManager.getDefaultBaseBranchForPath(projectPath) ?? null,
    ...(context.remoteHosting ? { rejoinRemote: { snapshot: (hostId: string) => snapshotWhenConnected(context, hostId) } } : {}),
  };
}

/**
 * Where a project open's `autoSpawnTasks` sends a task that never had an agent:
 * the board path, which makes its worktree before it starts the agent with the
 * column's prompt and enter automations, as the move into the column would
 * have. One helper for the three open paths, so none of them drifts back to a
 * spawn in the project root. The crash's scoped pass passes none.
 */
function firstAgentStarter(context: IpcContext, projectId: string): FirstAgentStarter {
  return (task, swimlaneId) => autoSpawnForTask(context, projectId, task, swimlaneId, { startPath: 'startup_recovery' });
}

/**
 * Tell the renderer that a quit left automation runs mid-flight.
 *
 * ONE notice for the whole project open, never one per row: the shutdown path
 * is synchronous by rule, so this is the expected state after any quit during a
 * move, and a per-row storm would turn an honest signal into noise. The run
 * rows themselves already say `interrupted`, which is the durable half.
 *
 * Built as a callback per call site rather than read off a return value because
 * the sweep runs inside a fire-and-forget tail; there is nothing to await.
 */
function notifyRunsInterrupted(context: IpcContext, projectId: string): (count: number) => void {
  return (count) => {
    if (!context.mainWindow || context.mainWindow.isDestroyed()) return;
    context.mainWindow.webContents.send(IPC.AUTOMATION_RUNS_INTERRUPTED, { projectId, count });
  };
}

/**
 * Defer the board-config reconcile + kangentic.json export off the open/switch
 * critical path. Guarded against rapid project switching: if the user has
 * already switched again by the time the deferred tick runs, the
 * boardConfigManager singleton is attached to the newer project, so the work
 * is skipped to avoid exporting the wrong project's state. Safe to skip: the
 * DB is the source of truth and the next open of that project re-runs this.
 */
function deferBoardConfigReconcile(context: IpcContext, projectId: string, projectName: string): void {
  setImmediate(() => {
    if (context.currentProjectId !== projectId) return;
    runWithProjectLogContext(projectName, () => {
      let configWarnings: string[] = [];
      try {
        if (context.boardConfigManager.exists()) {
          configWarnings = context.boardConfigManager.applyConfigOnOpen();
          for (const warning of configWarnings) {
            console.warn('[BOARD_CONFIG] Initial reconcile:', warning);
          }
        }
        // Always export DB state to kangentic.json so teams can commit it
        context.boardConfigManager.exportFromDb();
      } catch (error) {
        console.error('[PROJECT_OPEN] Deferred board config work failed:', error);
        reportRecoveryPassFailure('deferred_board_config', error);
        // The error itself goes to the log above, not to the banner: its message
        // can carry an absolute path, and the banner is on screen in demos and
        // screen shares.
        configWarnings = [
          ...configWarnings,
          'kangentic.json could not be applied, so the board loaded from the local database. The log has the details.',
        ];
      }
      // These used to reach only the log, so a broken file left the board on
      // stale data with nothing on screen saying why. Sent even when empty, so
      // the previous project's banner does not stay up.
      context.boardConfigManager.sendOpenWarnings(projectId, configWarnings);
    });
  });
}

/**
 * Find an existing project by path, or create one and open it.
 * Returns the project object.
 */
export async function openProjectByPath(context: IpcContext, projectPath: string, overrides?: ProjectOpenByPathOverrides) {
  // Normalize the path for comparison
  const normalized = path.resolve(projectPath);

  // Check if a project with this path already exists
  const projects = context.projectRepo.list();
  let project = projects.find((p) => path.resolve(p.path) === normalized);

  // A hidden project's stand-in folder is no folder to add: a local row at its path would run every start as the
  // hidden remote project, which `remoteOfProjectPath` finds first, and be refused.
  if (!project && context.projectRepo.listHidden().some((hidden) => path.resolve(hidden.path) === normalized)) {
    throw new RefusalError(`${normalized} belongs to a project whose SSH host was removed. Add the host again to bring it back.`);
  }

  // Guard BEFORE any directory-creating side effect (saveProjectOverrides,
  // ensureGitignore, syncProjectMcpConfig all mkdir under the project path).
  // A registered project whose folder vanished means it was moved or renamed
  // on disk: silently recreating an empty folder there loses the project.
  // The sentinel lets the renderer offer the "Locate Folder..." flow.
  if (!fs.existsSync(normalized)) {
    if (project) {
      throw new RefusalError(PROJECT_PATH_MISSING_PREFIX + normalized);
    }
    throw new RefusalError(`Project path does not exist: ${normalized}`);
  }

  let created = false;
  if (!project) {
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
    created = true;
    // Create a new project. overrides comes from the Add project dialog
    // (editable name, chosen default agent); falls back to the folder's
    // basename and detection-order resolution when absent (e.g. the
    // sidebar's direct-open flow, which skips the dialog).
    const name = overrides?.name?.trim() || path.basename(normalized);
    const defaultAgent = overrides?.defaultAgent ?? await resolveDefaultAgent(context.configManager);
    project = context.projectRepo.create({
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
  }

  // Skip full recovery on warm reopens: any project we've already recovered
  // this process lifetime has live PTYs in the registry and DB rows that
  // cannot drift without going through our handlers. App restart clears
  // the set (new IpcContext); PROJECT_DELETE clears the project's entry.
  const isWarmReopen = context.recoveredProjects.has(project.id);

  // Open the project
  context.currentProjectId = project.id;
  context.currentProjectPath = project.path;
  context.projectRepo.updateLastOpened(project.id);
  // Fire-and-forget: nothing downstream reads its effect, it never rejects,
  // and its git tracked-file probe must not block the open critical path.
  void ensureGitignore(project.path);

  // Attach board config manager for file watching (must be synchronous -
  // wires the watcher the renderer needs).
  context.boardConfigManager.attach(project.id, project.path, context.mainWindow);

  deferBoardConfigReconcile(context, project.id, project.name);

  // Sync the project-level MCP config file with the current settings.
  // Honors the global Settings → MCP Server → Kangentic MCP Server toggle:
  // when enabled, writes <project>/.kangentic/mcp-config.json with the
  // in-process HTTP server URL + per-launch token; when disabled, deletes
  // any existing file so external Claude sessions stop seeing the tools.
  syncProjectMcpConfig(context, project.id, project.path);

  applyRuntimeConfig(context.sessionManager, context.configManager, project.path);

  // The background PR refresh and remote fetch, as PROJECT_OPEN starts them.
  // This path is the boot auto-open and the add-project flow, and the renderer
  // calls no PROJECT_OPEN after either, so without these the project a launch
  // restores never refreshed a PR or fetched until the user switched away and back.
  prRefreshScheduler.startForProject(context, project);
  gitFetchScheduler.startForProject(context, project);

  // A project seeded milliseconds ago reads as a constant (the default lanes,
  // no tasks, no profiles) and project_create already counts it, so its first
  // real view snapshots instead: nothing is marked, so a later switch back or
  // the next launch's auto-open sends it.
  if (!created) scheduleBoardSnapshot(context, project);

  if (!isWarmReopen) {
    // Stays synchronous: guards a rapid double-open from re-running recovery.
    context.recoveredProjects.add(project.id);

    const repositories = coldOpenRepositories(getProjectDb(project.id));

    // Before anything can list Earlier, which would end the rows it restores from.
    claimCommandTerminalRestore(context, project.id);

    // The whole chain runs off the awaited open path. The cleanup passes (backlog
    // cleanup + orphan directory removal) run hundreds of filesystem ops on repos
    // with leftover worktrees and previously blocked recovery for minutes, so
    // they are fired without awaiting.
    const openedProject = project;
    // Tracked for the launch's settle signal: at boot this is the pass that
    // resumes the open project's agents. A no-op once the launch has settled.
    trackBootWork(runWithProjectLogContext(project.name, async () => {
      await runColdOpenPasses(context, openedProject, repositories, { stopOnFailure: false });
      startToolBreakdownRepair(openedProject);
    }).catch((error) => {
      console.error('[PROJECT_OPEN] Cold open failed:', error);
      reportRecoveryPassFailure('cold_open', error);
    }));
  }

  return project;
}

/** Project ids whose duration repair is running (see `startToolBreakdownRepair`). */
const toolBreakdownRepairsInFlight = new Set<string>();

/**
 * Fire the one-time repair of per-tool durations saved before tool events were
 * paired by id, once a cold open has finished its own recovery. Background
 * and best-effort: the event logs are read in the retrieval worker, only
 * durations are ever patched, and a run that cannot finish leaves the
 * `schema_meta` flag unset so the next open tries again
 * (`helpers/tool-breakdown-repair.ts`, which returns at once once the flag is
 * set). The flag is written only when a run ends, so a second open path that
 * fires while one runs would replay every log again;
 * `toolBreakdownRepairsInFlight` skips it.
 */
function startToolBreakdownRepair(project: Project): void {
  if (toolBreakdownRepairsInFlight.has(project.id)) return;
  try {
    const db = getProjectDb(project.id);
    toolBreakdownRepairsInFlight.add(project.id);
    void repairToolBreakdownDurations(
      db,
      path.join(project.path, '.kangentic', 'sessions'),
      (sessionsDir, sessionIds) => retrievalClient.call(
        'sessions.replayToolBreakdowns',
        { sessionsDir, sessionIds },
        { timeoutMs: null },
      ),
    )
      .then((result) => {
        if (result.repaired > 0) {
          console.log(`[TOOL-BREAKDOWN-REPAIR] ${project.name}: corrected tool durations on ${result.repaired} of ${result.scanned} session records`);
        }
        if (result.unreadable > 0) {
          console.warn(`[TOOL-BREAKDOWN-REPAIR] ${project.name}: ${result.unreadable} event logs could not be read; the next open retries them`);
        }
      })
      .catch((error) => {
        // The per-tool durations saved before tool events were paired stay wrong in Stats.
        handlerStepReporter.report(error, { tags: { area: 'projects', step: 'tool_breakdown_repair' } });
        console.error(`[TOOL-BREAKDOWN-REPAIR] ${project.name} failed:`, error);
      })
      .finally(() => toolBreakdownRepairsInFlight.delete(project.id));
  } catch (error) {
    // The repair never started, so those durations stay wrong until a later open.
    handlerStepReporter.report(error, { tags: { area: 'projects', step: 'tool_breakdown_repair' } });
    toolBreakdownRepairsInFlight.delete(project.id);
    console.error(`[TOOL-BREAKDOWN-REPAIR] ${project.name} could not start:`, error);
  }
}

/**
 * Fire the board_snapshot analytics event once per project per app run, the
 * first time the user VIEWS that project: the boot auto-open (openProjectByPath)
 * or a sidebar switch (PROJECT_OPEN). Keyed on its own set rather than
 * `recoveredProjects`, because recovery is also marked by the background
 * activation of every other project: keyed on it, the boot project never
 * snapshotted (already warm from openProjectByPath by the time the renderer
 * could open it) and a later sidebar switch never did either (already warm
 * from activateAllProjects), which is why the event sat far below app_launch.
 * activateAllProjects deliberately does not call this: background activation
 * is not the user looking at a board, and snapshotting every registered
 * project per launch would cost more budget than the signal is worth.
 *
 * Counts only: names and content never leave the machine, and the task count
 * is bucketed so no exact figure is sent. Deferred off the open path. The id
 * stays marked when the read fails, so a broken DB is tried once per run and
 * warns rather than being retried, silently, on every switch.
 */
function scheduleBoardSnapshot(context: IpcContext, project: Project): void {
  if (context.snapshottedProjects.has(project.id)) return;
  context.snapshottedProjects.add(project.id);
  setImmediate(() => {
    if (isShuttingDown()) return;
    runWithProjectLogContext(project.name, () => {
      try {
        const db = getProjectDb(project.id);
        const lanes = new SwimlaneRepository(db).list();
        const defaultNames = new Set<string>(DEFAULT_SWIMLANES.map((lane) => lane.name));
        const taskCount = new TaskRepository(db).countAll();
        trackEvent('board_snapshot', {
          columns: lanes.length,
          customColumns:
            lanes.length !== DEFAULT_SWIMLANES.length ||
            lanes.some((lane) => !defaultNames.has(lane.name)),
          taskBucket: bucketTaskCount(taskCount),
          profiles: context.boardConfigManager.getBoardProfiles(project.path).length,
        });
      } catch (error) {
        // report-ok: this feeds only the board_snapshot analytics event, so a miss loses one
        // count. A database that will not open is reported by the open-failure notifier.
        console.warn('[ANALYTICS] board_snapshot failed:', error);
      }
    });
  });
}

/**
 * The pty host died and a new one is up: resume the agent sessions it took
 * down, and only those. Each lost PTY was reported exited with a non-zero
 * code, so its record is an interrupted one and the startup recovery path
 * resumes it (`--resume`), honouring the auto-resume setting as it does after
 * a hard shutdown. Then, as startup does, a fresh agent for each lost task the
 * resume could not bring back (its session had no agent session id yet, so
 * there was nothing to resume) when its column starts one. Scoped to the lost
 * ids and their tasks, so a session that exited or was suspended earlier this
 * run is not woken with them. The Command Terminals it took down come back after
 * every task has, by the conversations their removals claimed.
 */
export async function recoverSessionsAfterPtyHostLoss(
  context: IpcContext,
  lostSessionIdsByProject: ReadonlyMap<string, ReadonlySet<string>>,
  lostTerminalsByProject: ReadonlyMap<string, readonly LostCommandTerminal[]> = new Map(),
): Promise<void> {
  try {
    await recoverTasksAfterPtyHostLoss(context, lostSessionIdsByProject);
  } finally {
    // In a `finally`, so a task recovery that throws still settles their claims.
    for (const [projectId, lostTerminals] of lostTerminalsByProject) {
      await restoreLostCommandTerminals(context, projectId, lostTerminals);
    }
  }
}

/**
 * Bring back the task agents an update of an SSH host's program suspended (`remote/program-update.ts`),
 * and only those, through the startup recovery path as a restart does (`--resume`). Kangentic stopped them
 * itself, so they resume whatever "resume sessions on restart" and the column's auto-spawn say
 * (`resumeRegardless`). Rejects when a project's pass throws, so the caller can report its stage; the
 * projects after it are still tried.
 */
export async function resumeSessionsAfterProgramUpdate(
  context: IpcContext,
  sessionIdsByProject: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  let firstFailure: unknown = null;
  for (const [projectId, sessionIds] of sessionIdsByProject) {
    if (isShuttingDown()) return;
    const project = context.projectRepo.getById(projectId);
    if (!project) continue;
    try {
      await runWithProjectLogContext(project.name, async () => {
        await resumeProjectSessions(context, project, { ...recoveryOptions(context, project.path, sessionIds), resumeRegardless: true });
      });
    } catch (error) {
      // report-ok: thrown after the loop, so the other projects still resume, and the updater reports it
      // under its `resume` stage.
      console.error(`[remote] resuming the agents of project ${project.id.slice(0, 8)} after the host program's update failed:`, error);
      firstFailure ??= error;
    }
  }
  if (firstFailure !== null) throw firstFailure;
}

/** Startup recovery for one project, with this context's managers and the project's own defaults and boards. */
function resumeProjectSessions(context: IpcContext, project: Project, options: ResumeSuspendedOptions): Promise<void> {
  return resumeSuspendedSessions(
    project.id,
    project.path,
    context.sessionManager,
    context.configManager,
    project.default_agent,
    context.mcpServerHandle,
    project.default_model,
    project.default_effort,
    context.boardConfigManager.getBoardProfiles(project.path),
    options,
  );
}

async function recoverTasksAfterPtyHostLoss(
  context: IpcContext,
  lostSessionIdsByProject: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  for (const [projectId, lostSessionIds] of lostSessionIdsByProject) {
    if (isShuttingDown()) return;
    const project = context.projectRepo.getById(projectId);
    if (!project || !fs.existsSync(project.path)) continue;
    // Read before the resume, which replaces the rows it brings back.
    const lostTaskIds = new Set(
      context.sessionManager.listSessions()
        .filter((session) => lostSessionIds.has(session.id) && session.taskId)
        .map((session) => session.taskId),
    );
    try {
      // Inside the try: a board config that fails to read skips this project,
      // not every project after it.
      const boardProfiles = context.boardConfigManager.getBoardProfiles(project.path);
      await runWithProjectLogContext(project.name, async () => {
        await resumeSuspendedSessions(
          project.id,
          project.path,
          context.sessionManager,
          context.configManager,
          project.default_agent,
          context.mcpServerHandle,
          project.default_model,
          project.default_effort,
          boardProfiles,
          recoveryOptions(context, project.path, lostSessionIds),
        );
        await autoSpawnTasks(
          project.id,
          project.path,
          context.sessionManager,
          context.configManager,
          project.default_agent,
          context.mcpServerHandle,
          project.default_model,
          project.default_effort,
          boardProfiles,
          { lostScope: { taskIds: lostTaskIds, lostSessionIds } },
        );
      });
    } catch (error) {
      console.error(`[pty-host] recovering sessions in project ${project.id} after the host restarted failed:`, error);
      reportRecoveryPassFailure('pty_host_loss', error);
    }
  }
}

/** One project's startup recovery, shared by the startup pass and a host's projects shown again. */
async function activateProject(context: IpcContext, project: Project): Promise<void> {
  if (isShuttingDown()) return;
  // A missing folder means the project was moved or renamed on disk.
  // Skip activation entirely: ensureGitignore would recreate an empty
  // folder at the stale path, and session recovery would retire the
  // suspended session records because their cwds no longer exist.
  if (!fs.existsSync(project.path)) {
    console.warn(`[PROJECT_OPEN] Skipping activation, path missing: ${project.path}`);
    // Its database is still migrated, never created: the retrieval worker
    // opens every registered project's database with migrations off (the
    // usage reader does not skip a missing folder), so it relies on this.
    timeSyncWork('project:activate-open-db', () => getExistingProjectDb(project.id));
    return;
  }
  // Awaited (not fire-and-forget) to keep per-project sequencing
  // deterministic; this whole closure already runs in the background.
  await ensureGitignore(project.path);
  const repositories = coldOpenRepositories(timeSyncWork('project:activate-open-db', () => getProjectDb(project.id)));

  // See openProjectByPath: before anything can list Earlier.
  claimCommandTerminalRestore(context, project.id);
  // See openProjectByPath for rationale: the slow async passes run in the
  // background and may still be in flight when activateAllProjects resolves.
  await runColdOpenPasses(context, project, repositories, { stopOnFailure: true });
  // Deliberately AFTER the chain (unlike the open paths, which mark up
  // front to guard rapid double-opens): a failed background activation
  // stays cold, so the user's next explicit open retries recovery.
  context.recoveredProjects.add(project.id);
  startToolBreakdownRepair(project);
}

/** Hosts whose leftovers are being ended now, so the two ways in cannot both do it. */
const hostsRevealing = new Set<string>();

function isRevealPending(context: IpcContext, hostId: string): boolean {
  return context.remoteHosting?.hosts.getById(hostId)?.reveal_pending === true;
}

/**
 * A removed host was added back, so its projects start as soon as its link is up, which may be now, on the host's
 * first connection, or on a Reconnect long after. The row says so, which a restart in between does not lose.
 * Starts them only once, whichever comes first.
 */
export async function revealHostProjects(context: IpcContext, hostId: string): Promise<void> {
  if (context.remoteHosting?.status.get(hostId)?.state === 'connected') await startRevealedProjects(context, hostId);
}

/**
 * End what the host still runs for these projects, then recover them. In that order: a Remove with the link down
 * could not stop its agents, and a resume beside one would run two agents on one conversation. If the host cannot
 * say, nothing starts, and the next connection tries again.
 */
async function startRevealedProjects(context: IpcContext, hostId: string): Promise<void> {
  if (!isRevealPending(context, hostId) || hostsRevealing.has(hostId)) return;
  hostsRevealing.add(hostId);
  const projects = context.projectRepo.listOnHost(hostId);
  try {
    await context.remoteHosting?.hostService.endSessionsLeftRunning(hostId, new Set(projects.map((project) => project.id)));
  } catch (error) {
    // report-ok: a host that cannot say what it still runs starts nothing, and its next
    // connection tries again (expectFirstConnect).
    console.warn(`[remote] waiting for host ${hostId.slice(0, 8)} before starting its projects again:`, error);
    context.remoteHosting?.expectFirstConnect(hostId);
    return;
  } finally {
    hostsRevealing.delete(hostId);
  }
  context.remoteHosting?.hosts.clearRevealPending(hostId);
  await activateProjects(context, projects);
}

/**
 * Start recovery for projects that were hidden (their host was removed) and are shown again: they were
 * never activated this run, or were taken back out of the recovered set when they were hidden, so a task
 * a removal had suspended starts again with its host. Never rejects; one project's failure is logged.
 */
export async function activateProjects(context: IpcContext, projects: Project[]): Promise<void> {
  const results = await Promise.allSettled(
    projects.map((project) => runWithProjectLogContext(project.name, () => activateProject(context, project))),
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`[PROJECT_OPEN] Failed to activate project ${projects[index].name}:`, result.reason);
      reportRecoveryPassFailure('activate_project', result.reason);
    }
  });
}

/**
 * Activate all projects on startup: run session recovery/reconciliation
 * for every project so agent sessions start immediately, not just when
 * the user navigates to a project board.
 *
 * It is also what migrates every registered project's database, within a few
 * seconds of launch. A project whose folder is missing is migrated and not
 * recovered, and its database is not created when the file is gone too. The
 * retrieval worker opens databases with migrations off and relies on this. The
 * workflow engine opens only the databases a running workflow touches.
 *
 * Post-condition: resolves once every project's suspended sessions have
 * been resumed and auto-spawns have been dispatched. The slow resource
 * cleanup passes (backlog cleanup + orphan directory removal) run in the
 * background and may still be in flight when this resolves. Callers
 * that need cleanup-complete must not rely on this function's resolution.
 */
export async function activateAllProjects(context: IpcContext): Promise<void> {
  if (isShuttingDown()) return;

  const projects = context.projectRepo.list();
  // A host added back and not connected since: its first connection starts these, after ending what it still runs.
  const otherProjects = projects.filter((project) => project.id !== context.currentProjectId && !(project.remote && isRevealPending(context, project.remote.hostId)));
  if (otherProjects.length === 0) return;

  const results = await Promise.allSettled(
    // Each project gets its own ALS log-tag context so the concurrently
    // emitted recovery/auto-spawn lines (resumeSuspendedSessions /
    // autoSpawnTasks fired in parallel across all projects) are each tagged
    // with the project that produced them, not the focused project.
    otherProjects.map((project) => runWithProjectLogContext(project.name, () => activateProject(context, project))),
  );

  for (let index = 0; index < results.length; index++) {
    if (results[index].status === 'rejected') {
      const reason = (results[index] as PromiseRejectedResult).reason;
      console.error(`[PROJECT_OPEN] Failed to activate project ${otherProjects[index].name}:`, reason);
      reportRecoveryPassFailure('activate_project', reason);
    }
  }
}

export function getLastOpenedProject(context: IpcContext): Project | undefined {
  return context.projectRepo.getLastOpened();
}

export function registerProjectHandlers(context: IpcContext): void {
  // The three global-database READS below are softened; every write in this
  // file still throws. Sentry DESKTOP-A/B: these were bare one-liners, so a
  // SQLITE_IOERR on index.db crossed IPC as
  // "Error invoking remote method 'project:list'" and the renderer got a stack
  // trace where a message belonged. `notify` is set on the two list reads
  // because an app with no project list is not usable and the user has earned
  // an explanation. See src/main/db/soft-db.ts for why it is opt-in.
  //
  // Writes deliberately keep throwing: .claude/rules/project-scoped-ipc.md
  // says a failed mutation must not report success.
  ipcMain.handle(IPC.PROJECT_LIST, () => softly(
    'project:list',
    [] as Project[],
    () => context.projectRepo.list(),
    { notify: true },
  ));

  ipcMain.handle(IPC.PROJECT_CREATE, async (_, requested: ProjectCreateInput) => {
    // A project on a host (#913): its folder is checked there, its shell folder is made here, and
    // `.kangentic/` is kept out of the host repository's git status. The input then goes on as any other.
    let input = requested;
    if (requested.remote) {
      const admin = context.remoteHosting?.admin;
      if (!admin) throw new RefusalError('Remote projects are not available.');
      input = await admin.prepareRemoteProject(requested);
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
  });

  ipcMain.handle(IPC.PROJECT_DELETE, async (_, id) => {
    const project = context.projectRepo.getById(id);
    if (project) {
      await cleanupProject(context, id, project.path);
    }
    context.projectRepo.delete(id);
    // A remote project's local folder is Kangentic's own shell folder, never the user's: it goes too.
    // Nothing on the host is touched.
    if (project?.remote) {
      await context.remoteHosting?.admin?.removeShellFolder(project.path).catch((error: unknown) => {
        // The deleted remote project's shell folder stays on this computer.
        handlerStepReporter.report(error, { tags: { area: 'projects', step: 'shell_folder_remove' } });
      });
    }
  });

  ipcMain.handle(IPC.PROJECT_OPEN, async (_, id) => {
    const project = context.projectRepo.getById(id);
    // Sentry DESKTOP-V: a renderer whose project list outlived the row
    // behind it (a global-DB recovery that reopened onto a different file,
    // or a dev-only boot prune) hit this and had no way to tell "gone" from
    // any other failure. The sentinel lets the renderer refetch its list
    // instead of surfacing a raw error with nothing to do about it.
    if (!project) throw new RefusalError(PROJECT_NOT_FOUND_PREFIX + id);

    // The project folder was moved or renamed on disk. Bail before any
    // directory-creating side effect below recreates an empty folder at the
    // stale path; the sentinel triggers the renderer's "Locate Folder..." flow.
    if (!fs.existsSync(project.path)) {
      throw new RefusalError(PROJECT_PATH_MISSING_PREFIX + project.path);
    }

    // Skip full recovery on warm reopens: any project we've already recovered
    // this process lifetime has live PTYs in the registry and DB rows that
    // cannot drift without going through our handlers. App restart clears
    // the set (new IpcContext); PROJECT_DELETE clears the project's entry.
    const isWarmReopen = context.recoveredProjects.has(id);

    context.currentProjectId = id;
    context.currentProjectPath = project.path;
    context.projectRepo.updateLastOpened(id);
    // Fire-and-forget: nothing downstream reads its effect, it never rejects,
    // and its git tracked-file probe must not block the switch critical path.
    void ensureGitignore(project.path);

    // Attach board config manager for file watching (must be synchronous -
    // wires the watcher the renderer needs).
    context.boardConfigManager.attach(id, project.path, context.mainWindow);

    deferBoardConfigReconcile(context, id, project.name);

    // Apply project config overrides (always -- config may have changed)
    applyRuntimeConfig(context.sessionManager, context.configManager, project.path);

    // Background PR-state refresh: an immediate (deferred) sweep, then the
    // per-PR queue. Runs on EVERY open (cold restart AND warm switch-back) so a
    // PR merged off-app while away is reflected on return; the sweep is deferred
    // off the IPC critical path and the queue is torn down on switch/delete/shutdown.
    prRefreshScheduler.startForProject(context, project);

    // Background remote-tracking refresh, same lifecycle: an immediate deferred
    // `git fetch --all --prune` so every "behind" count is measured against
    // current refs the moment a project opens, then one 5 minutes after each
    // full fetch. Fetch only; nothing is pulled, merged, or rebased.
    gitFetchScheduler.startForProject(context, project);

    // Background conversation-memory indexing: a deferred, switch-guarded
    // backfill sweep of unindexed sessions. Live sessions are indexed via the
    // finalize hooks attached here on first open.
    retrievalService.startForProject(context, project);

    // Before the recovery block so its deferred read is queued ahead of the
    // recovery one; independent of isWarmReopen (see scheduleBoardSnapshot).
    scheduleBoardSnapshot(context, project);

    if (!isWarmReopen) {
      // Stays synchronous: guards a rapid double-open from re-running recovery.
      context.recoveredProjects.add(id);

      // The whole cold-open block is deferred off the awaited IPC body: the
      // SQLite open + migrations, the orphan prune, and session recovery are
      // all main-thread-heavy and nothing in the PROJECT_OPEN response
      // depends on them. Deliberately NO currentProjectId switch guard here:
      // recovery for a project the user immediately left must still run
      // (matching the previous fire-and-forget behavior); the guard belongs
      // only on the board-config block above, which is tied to the singleton
      // attach.
      setImmediate(() => {
        runWithProjectLogContext(project.name, async () => {
          const repositories = coldOpenRepositories(getProjectDb(id));

          // See openProjectByPath: before anything can list Earlier.
          claimCommandTerminalRestore(context, id);
          await runColdOpenPasses(context, project, repositories, { stopOnFailure: false });
          startToolBreakdownRepair(project);
        });
      });
    }
  });

  ipcMain.handle(IPC.PROJECT_GET_CURRENT, () => {
    const currentProjectId = context.currentProjectId;
    if (!currentProjectId) return null;
    // No `notify`: project:list speaks for the pair, and this one already
    // answers null on the cold-boot path, so a second dialog would add nothing.
    return softly<Project | null>(
      'project:getCurrent',
      null,
      () => context.projectRepo.getById(currentProjectId) || null,
    );
  });

  ipcMain.handle(IPC.PROJECT_REORDER, (_, ids: string[]) => {
    context.projectRepo.reorder(ids);
  });

  ipcMain.handle(IPC.PROJECT_SET_GROUP, (_, projectId: string, groupId: string | null) => {
    context.projectRepo.setGroup(projectId, groupId);
  });

  ipcMain.handle(IPC.PROJECT_RENAME, (_, id: string, name: string) => {
    return context.projectRepo.rename(id, name);
  });

  ipcMain.handle(IPC.PROJECT_RELOCATE, async (_, id: string, newPath: string, options?: ProjectRelocateOptions) => {
    return relocateProject(context, id, newPath, options);
  });

  ipcMain.handle(IPC.PROJECT_SET_DEFAULT_AGENT, async (_, id: string, agentName: string) => {
    const { agentRegistry } = await import('../../agent/agent-registry');
    if (!agentRegistry.has(agentName)) {
      throw new RefusalError(`Unknown agent: "${agentName}"`);
    }
    return context.projectRepo.setDefaultAgent(id, agentName);
  });

  ipcMain.handle(IPC.PROJECT_SET_DEFAULT_MODEL, (_, id: string, model: string | null) => {
    return context.projectRepo.setDefaultModel(id, model);
  });

  ipcMain.handle(IPC.PROJECT_SET_DEFAULT_EFFORT, (_, id: string, effort: string | null) => {
    return context.projectRepo.setDefaultEffort(id, effort);
  });

  ipcMain.handle(IPC.PROJECT_OPEN_BY_PATH, async (_, projectPath: string, overrides?: ProjectOpenByPathOverrides) => {
    return openProjectByPath(context, projectPath, overrides);
  });

  const probeFolder = async (folderPath: string): Promise<ProjectPathProbe> => {
    const normalized = path.resolve(folderPath);
    const existingProject = context.projectRepo.list().find((candidate) => path.resolve(candidate.path) === normalized);
    // A remote project's folder here is an empty stand-in, so its git is read on the host. A host that cannot
    // answer rejects, which the caller reads as "unknown", never as "not a repository".
    const hostRunner = remoteGitRunnerFor(normalized);
    if (hostRunner) {
      const onHost = await probeGitOnHost(hostRunner);
      return {
        exists: true,
        isDirectory: true,
        isGitRepo: onHost.isGitRepo,
        isInsideWorktree: onHost.isInsideWorktree,
        hasCommits: onHost.hasCommits,
        currentBranch: onHost.currentBranch,
        suggestedName: path.basename(normalized),
        alreadyRegisteredProjectId: existingProject?.id ?? null,
      };
    }
    const exists = fs.existsSync(normalized);
    const isDirectory = exists && fs.statSync(normalized).isDirectory();
    const isGit = isDirectory && isGitRepo(normalized);
    const insideWorktree = isDirectory && isInsideWorktree(normalized);
    const { branch } = isGit ? await readWorktreeHeadUnqueued(normalized) : { branch: null };
    // Same gate as the branch read: only a repo can have commits, and the
    // check shells out, so a non-repo folder never pays for it.
    const commits = isGit ? await hasCommits(normalized) : false;
    return {
      exists,
      isDirectory,
      isGitRepo: isGit,
      isInsideWorktree: insideWorktree,
      hasCommits: commits,
      currentBranch: branch,
      suggestedName: path.basename(normalized),
      alreadyRegisteredProjectId: existingProject?.id ?? null,
    };
  };

  ipcMain.handle(IPC.PROJECT_PROBE_PATH, async (_, folderPath: string): Promise<ProjectPathProbe> => {
    return probeFolder(folderPath);
  });

  ipcMain.handle(IPC.PROJECT_ENSURE_GIT, async (_, folderPath: string): Promise<ProjectEnsureGitResult> => {
    return ensureGitRepo(path.resolve(folderPath));
  });

  ipcMain.handle(IPC.PROJECT_SEARCH_ENTRIES, async (_, input: ProjectSearchEntriesInput) => {
    const resolvedCwd = path.resolve(input.cwd);
    // report-ok: a path that cannot be read is not a directory, and the refusal below says so.
    const stat = await fs.promises.stat(resolvedCwd).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new RefusalError(`Project search path is not a directory: ${resolvedCwd}`);
    }
    return searchProjectEntries({ ...input, cwd: resolvedCwd });
  });

  // Project Groups
  ipcMain.handle(IPC.PROJECT_GROUP_LIST, () => softly(
    'projectGroup:list',
    [] as ProjectGroup[],
    () => context.projectGroupRepo.list(),
    { notify: true },
  ));

  ipcMain.handle(IPC.PROJECT_GROUP_CREATE, (_, input: { name: string }) => {
    return context.projectGroupRepo.create(input);
  });

  ipcMain.handle(IPC.PROJECT_GROUP_UPDATE, (_, id: string, name: string) => {
    return context.projectGroupRepo.update(id, name);
  });

  ipcMain.handle(IPC.PROJECT_GROUP_DELETE, (_, id: string) => {
    context.projectGroupRepo.delete(id);
  });

  ipcMain.handle(IPC.PROJECT_GROUP_REORDER, (_, ids: string[]) => {
    context.projectGroupRepo.reorder(ids);
  });

  ipcMain.handle(IPC.PROJECT_GROUP_SET_COLLAPSED, (_, id: string, collapsed: boolean) => {
    context.projectGroupRepo.setCollapsed(id, collapsed);
  });
}
