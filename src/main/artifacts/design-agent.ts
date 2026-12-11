/**
 * The Design agent (#1370 [35]): when Settings > Artifacts names one, notes and
 * messages from the Artifacts view go to a separate session of that agent in
 * the task's folder, and the task's own agent keeps coding.
 *
 * It runs in the background, its terminal in the Artifacts view's drawer
 * (`ArtifactAgentDrawer.tsx`) for reading and answering it: a
 * transient session under a made-up `taskId` of its own, so a respawn of the
 * task's agent never drains it (the sibling drain in `session-spawn-flow.ts`
 * kills rows by task id), with `designAgentFor` naming its task
 * (`src/shared/sessions/session-owner.ts`). Its processes carry the task's own
 * `KANGENTIC_TASK_ID`, so the task's reap covers what it started. Its MCP URL
 * names its session, and the MCP server answers as the task it designs for.
 *
 * It starts on the first send and starts with no prompt: every message, the
 * first included, is pasted once it is at its input box, the way a message
 * reaches the task's running agent. What it may do is its system prompt
 * (`design-agent-prompt.ts`), and what it may write is its drawing folder
 * (`design-edit-hook.ts`). A set Design agent that cannot start is
 * refused with its reason, never routed to the task's agent. Nothing resumes it:
 * a quit, a host loss or a crash leaves an exited row the next send replaces.
 * Done, the task's reset or delete, and the project's hide, relocate or delete
 * end it for good.
 *
 * With no Design agent set, this answers null and the view's sends go to the
 * task's own agent (`artifact-delivery.ts`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { IpcContext } from '../ipc/ipc-context';
import type { Session, SpawnSessionInput } from '../../shared/types';
import type { SpawnCommandOptions } from '../agent/agent-adapter';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { resolveProjectRoot } from '../../shared/git/git-utils';
import { isLiveSessionStatus } from '../../shared/sessions/session-liveness';
import { designAgentChoice, designAgentPermission } from '../../shared/artifacts/design-agent-choice';
import { agentRegistry } from '../agent/agent-registry';
import { resolveShimLaunch } from '../agent/shared/shim-launch';
import { shellForTarget, toStoredCliTarget } from '../agent/shared/cli-target';
import { resolveFreshAgentSessionId } from '../agent/shared/fresh-agent-session-id';
import { appendCallerSession } from '../agent/mcp-http/caller-url';
import { resolveBrowserAutomationConfig } from '../browser/browser-automation-config';
import { resolveSpawnAccount } from '../accounts/account-service';
import { buildSessionEnv } from '../accounts/account-env';
import { resolveSpawnCli } from '../remote/remote-launch';
import { pullHostFilesFor, pushHostFilesForSpawn, type HostFileSync } from '../remote/host-file-sync';
import { releaseCommandHold } from '../pty/lifecycle/adapter-lifecycle';
import { reportPreflightFailure } from '../pty/agent-launch-report';
import { AGENT_READY_CEILING_MS } from '../pty/lifecycle/agent-output-tracker';
import { awaitQueuedSessionStart, OPENING_INPUT_WAIT_MS } from '../automations/turn-end/agent-message-delivery';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { drawingFolderFor } from './drawing-folder';
import { briefInFirstMessage, DESIGN_AGENT_PROMPT, forgetBriefing } from './design-agent-prompt';

/** A start on its way, per task: a second send waits for it rather than starting another. */
const starting = new Map<string, Promise<string>>();
/**
 * Every task a Design agent was started for in this run, to its project, until
 * its end. A Design agent never outlives the app, so this is complete, and a
 * reset, a Done move or a delete of any other task ends nothing and reads no
 * session list. It also finds a start on its way that has no session yet.
 */
const designedTasks = new Map<string, string>();
/**
 * The abort for each start on its way. An end fires it, and every wait in the
 * start (a queue that can run for hours, the agent's boot) gives up at once, so
 * a Done move never waits on a slot freeing up. The start ends what it made.
 */
const startAborts = new Map<string, AbortController>();
const ENDED_WHILE_STARTING = 'The task moved on before its Design agent started.';
const START_WAITS_ON_YOU = 'The Design agent is waiting for an answer in its terminal.';

/** Resolve with `work`, or reject with a refusal the moment `signal` fires. */
function untilEnded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RefusalError(ENDED_WHILE_STARTING));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RefusalError(ENDED_WHILE_STARTING));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function designAgentSessionsOf(context: IpcContext, taskId: string): Session[] {
  return context.sessionManager.listSessions().filter((session) => session.designAgentFor === taskId);
}

/**
 * The running Design agent session for a task, started when there is none;
 * null when no Design agent is set. Throws a `RefusalError` with the reason
 * when one is set and cannot run.
 */
export async function designAgentSessionFor(context: IpcContext, projectId: string, taskId: string): Promise<string | null> {
  const project = context.projectRepo.getById(projectId);
  if (!project) return null;
  const config = context.configManager.getEffectiveConfig(resolveProjectRoot(project.path));
  if (!designAgentChoice(config.artifacts).agent) return null;

  const pending = starting.get(taskId);
  if (pending) return pending;

  const live = designAgentSessionsOf(context, taskId).find((session) => isLiveSessionStatus(session.status));
  if (live) {
    if (live.startStalled) {
      // Never pasted into the screen it is stuck on: the paste's Enter would answer it.
      if (!await context.sessionManager.awaitInputReady(live.id, 0)) throw new RefusalError(START_WAITS_ON_YOU);
      context.sessionManager.setStartStalled(live.id, false);
    }
    return live.id;
  }

  const abort = new AbortController();
  startAborts.set(taskId, abort);
  const started = startDesignAgent(context, projectId, taskId, abort.signal)
    .catch((error: unknown) => {
      // A refusal is the answer the view shows; what lands here otherwise is a real failure.
      reportPreflightFailure({ cause: 'design_agent', error, startPath: 'design_agent' });
      throw error;
    })
    .finally(() => {
      starting.delete(taskId);
      startAborts.delete(taskId);
    });
  starting.set(taskId, started);
  designedTasks.set(taskId, projectId);
  return started;
}

async function startDesignAgent(context: IpcContext, projectId: string, taskId: string, signal: AbortSignal): Promise<string> {
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError('That project is no longer open.');
  const repos = getProjectRepos(context, projectId);
  const task = repos.tasks.getById(taskId);
  if (!task) throw new RefusalError('That task is gone.');
  const lane = repos.swimlanes.getById(task.swimlane_id);
  if (lane?.role === 'done') throw new RefusalError('This task is done. Move it out of Done to send the Design agent notes.');

  // An exited row from an earlier run (it exited on its own, or a host was lost) is replaced.
  for (const stale of designAgentSessionsOf(context, taskId)) await endDesignAgentSession(context, stale.id);

  const projectRoot = resolveProjectRoot(project.path);
  const config = context.configManager.getEffectiveConfig(projectRoot);
  const choice = designAgentChoice(config.artifacts);
  const agentName = choice.agent;
  if (!agentName) throw new RefusalError('No Design agent is set. Choose one in Settings, Artifacts.');
  const adapter = agentRegistry.get(agentName);
  if (!adapter) throw new RefusalError(`Kangentic does not know the agent "${agentName}". Choose another Design agent in Settings, Artifacts.`);
  if (!config.mcpServer.enabled || !context.mcpServerHandle) {
    throw new RefusalError('The Design agent saves its pages through Kangentic\'s MCP server, which is off. Turn it on in Settings, MCP Server.');
  }

  // The task's own folder, so its pages are drawn against the task's code.
  const cwd = task.worktree_path ?? projectRoot;
  const spawnCli = await resolveSpawnCli({
    projectPath: project.path,
    cwd,
    adapter,
    cliPathOverride: config.agent.cliPaths[agentName] ?? null,
    requireRemote: Boolean(project.remote),
  });
  if (!spawnCli) throw new RefusalError(`Kangentic cannot find ${adapter.displayName} on this machine. Choose another Design agent in Settings, Artifacts.`);
  const { cliPath, cliTarget, remoteLaunch } = spawnCli;
  const mcpBlocked = adapter.kangenticMcpBlockedReason?.(cwd, cliTarget) ?? null;
  if (mcpBlocked) throw new RefusalError(mcpBlocked);

  const shell = shellForTarget(cliTarget) ?? await context.sessionManager.getShell();
  const permissionMode = designAgentPermission(choice.permissionMode, adapter.permissions, adapter.defaultPermission);
  const designTaskId = uuidv4();
  const sessionId = uuidv4();
  const sessionDirectory = path.join(projectRoot, '.kangentic', 'sessions', sessionId);
  // sync-write-ok: the agent's status and events bridges write into this folder from the
  // moment it starts; a failure throws to the ARTIFACTS_SEND handler, which rejects, and the
  // Artifacts view shows the reason.
  fs.mkdirSync(sessionDirectory, { recursive: true });
  const statusOutputPath = path.join(sessionDirectory, 'status.json');
  const eventsOutputPath = path.join(sessionDirectory, 'activity.json');

  let hostFiles: HostFileSync | null = null;
  try {
    hostFiles = await pullHostFilesFor(adapter, cwd, cliTarget);
    await adapter.ensureTrust(cwd, cliTarget);
    const launch = await resolveShimLaunch({ agentPath: cliPath, shell, prompt: undefined });
    const commandOptions: SpawnCommandOptions = {
      agentPath: launch.agentPath,
      taskId: designTaskId,
      cwd,
      permissionMode,
      projectRoot,
      statusOutputPath,
      eventsOutputPath,
      // The task's own tag, so the task's reap ends what its Design agent started.
      taskProcessTag: task.id,
      ptySessionId: sessionId,
      shell,
      mcpServerEnabled: true,
      browserAutomationEnabled: resolveBrowserAutomationConfig(config.browserAutomation).enabled,
      // Names its session, which the MCP server answers as the task it designs for.
      mcpServerUrl: appendCallerSession(context.mcpServerHandle.urlForProject(projectId), sessionId),
      mcpServerToken: context.mcpServerHandle.token,
      model: choice.model ?? undefined,
      effort: choice.effort ?? undefined,
      ...(adapter.takesSystemPrompt ? { systemPrompt: DESIGN_AGENT_PROMPT } : {}),
      editFolders: [drawingFolderFor(task, project.path)],
      cliTarget,
      account: cliTarget ? null : await resolveSpawnAccount(adapter.name),
    };
    const freshId = adapter.supportsCallerSessionId && !remoteLaunch
      ? null
      : await resolveFreshAgentSessionId(adapter, { cliPath, workingDirectory: cwd, permissionMode, prompt: undefined, place: cliTarget });
    const createdAgentSessionId = freshId?.agentSessionId ?? null;
    if (createdAgentSessionId) {
      commandOptions.sessionId = createdAgentSessionId;
      commandOptions.resume = false;
    }
    const command = adapter.buildCommand(commandOptions);
    let extraEnv: Record<string, string> | null;
    try {
      extraEnv = buildSessionEnv(adapter, commandOptions);
      // Read again after the awaits above: a Done move or an end may have come meanwhile.
      if (signal.aborted) throw new RefusalError(ENDED_WHILE_STARTING);
    } catch (error) {
      releaseCommandHold(adapter, cwd, sessionId);
      throw error;
    }
    await pushHostFilesForSpawn(hostFiles, sessionId, () => releaseCommandHold(adapter, cwd, sessionId));
    const spawnInput: SpawnSessionInput = {
      id: sessionId,
      taskId: designTaskId,
      projectId,
      command,
      cwd,
      ...(remoteLaunch ? { remote: remoteLaunch.remote } : {}),
      startPath: 'design_agent',
      openingPrompt: 'none',
      sessionIdCreation: freshId?.sessionIdCreation ?? 'not_asked',
      agentCliVersion: spawnCli.version,
      agentCliPath: launch.agentPath,
      env: extraEnv ?? undefined,
      statusOutputPath,
      eventsOutputPath,
      transient: true,
      processTag: task.id,
      designAgentFor: task.id,
      agentParser: adapter,
      agentName: adapter.name,
      accountId: commandOptions.account?.id ?? null,
      accountKind: commandOptions.account?.kind ?? null,
      permissionMode,
      inputInAlternateScreen: adapter.firstPromptMayBeTyped?.(commandOptions) === true,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      agentSessionId: createdAgentSessionId ?? undefined,
      shell,
      cliTarget: toStoredCliTarget(cliTarget),
    };
    const session = await context.sessionManager.spawn(spawnInput);
    hostFiles = null;
    if (!adapter.takesSystemPrompt) briefInFirstMessage(session.id);
    if (session.status === 'exited') {
      await endDesignAgentSession(context, session.id);
      throw new RefusalError(`The Design agent's shell "${shell}" did not start. Check it in Settings, Terminal.`);
    }
    let stalled = false;
    try {
      if (signal.aborted) throw new RefusalError(ENDED_WHILE_STARTING);
      // Its first message is pasted, so it waits until the agent is at its input box. A queue
      // waits for a free slot, and an end gives up on it.
      if (session.status === 'queued' && !await awaitQueuedSessionStart(context, session.id, signal)) {
        throw new RefusalError(signal.aborted ? ENDED_WHILE_STARTING : 'The Design agent exited before it started.');
      }
      await untilEnded(context.sessionManager.awaitAgentReady(session.id, AGENT_READY_CEILING_MS), signal);
      const atInput = await untilEnded(context.sessionManager.awaitInputReady(session.id, OPENING_INPUT_WAIT_MS), signal);
      const current = context.sessionManager.getSession(session.id);
      if (!current || current.status === 'exited') throw new RefusalError('The Design agent exited as it started.');
      if (!atInput) {
        // A sign-in or a trust prompt, most often. It stays up, and its bar shows, for the person to answer.
        stalled = true;
        context.sessionManager.setStartStalled(session.id, true);
        throw new RefusalError(START_WAITS_ON_YOU);
      }
      return session.id;
    } catch (error) {
      // A start that does not hand its session over ends it, so no hidden agent is left running.
      if (!stalled) await endDesignAgentSession(context, session.id);
      throw error;
    }
  } catch (error) {
    hostFiles?.abandon();
    throw error;
  }
}

/**
 * End one Design agent session for good: kill, capture the exit, remove (the
 * row must still exist when the exit is awaited), then delete its session
 * folder once the process is gone.
 */
export async function endDesignAgentSession(context: IpcContext, sessionId: string): Promise<void> {
  const session = context.sessionManager.getSession(sessionId);
  if (!session?.designAgentFor) return;
  forgetBriefing(sessionId);
  context.sessionManager.kill(sessionId);
  const exited = context.sessionManager.awaitExit(sessionId);
  context.sessionManager.remove(sessionId);
  await exited;
  const project = context.projectRepo.getById(session.projectId);
  if (!project) return;
  try {
    fs.rmSync(path.join(resolveProjectRoot(project.path), '.kangentic', 'sessions', sessionId), { recursive: true, force: true });
  } catch {
    // report-ok: a session folder this cannot remove is left for pruneOrphanedDirectories,
    // which clears unreferenced session folders at a cold open.
  }
}

/** End a task's Design agent, and stop a start on its way. Before the task's reap, so the reap finds its processes gone. */
export async function endDesignAgentFor(context: IpcContext, taskId: string): Promise<void> {
  if (!designedTasks.has(taskId)) return;
  const inFlight = starting.get(taskId);
  if (inFlight) {
    startAborts.get(taskId)?.abort();
    // report-ok: designAgentSessionFor reports a failed start; this only waits for it to settle.
    await inFlight.catch(() => undefined);
  }
  await Promise.all(designAgentSessionsOf(context, taskId).map((session) => endDesignAgentSession(context, session.id)));
  // A send while this end ran may have started a new one, which keeps the entry.
  if (!starting.has(taskId)) designedTasks.delete(taskId);
}

/** Every Design agent of a project, for its delete, hide or relocate. */
export async function endDesignAgentsOfProject(context: IpcContext, projectId: string): Promise<void> {
  const taskIds = [...designedTasks].filter(([, designedProjectId]) => designedProjectId === projectId).map(([taskId]) => taskId);
  await Promise.all(taskIds.map((taskId) => endDesignAgentFor(context, taskId)));
}
