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
 * It starts when a canvas opens (`warmDesignAgent`), or on the first send where
 * that was skipped, and it starts with no prompt: every message, the first
 * included, is pasted once it is at its input box, the way a message
 * reaches the task's running agent. What it may do is its system prompt
 * (`design-agent-prompt.ts`), and what it may write is its drawing folder
 * (`design-edit-hook.ts`). A set Design agent that cannot start is
 * refused with its reason, never routed to the task's agent. One started by
 * opening a canvas and never messaged never waits in the queue, and ends when
 * its task closes or another agent wants its slot.
 *
 * It carries its conversation on. Once it has had a message, the conversation
 * it is in is kept on the task (`design-agent-conversation.ts`), and the next
 * one for that task resumes it when the same agent, in the same place, still
 * has it. So a quit, a host loss, a crash or a hide costs its process and not
 * what it knows. A conversation its CLI cannot find starts fresh, once. Done
 * and the task's reset or delete end it for good and forget the conversation.
 *
 * With no Design agent set, this answers null and the view's sends go to the
 * task's own agent (`artifact-delivery.ts`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { IpcContext } from '../ipc/ipc-context';
import type { Project, Session, SpawnSessionInput, Task } from '../../shared/types';
import type { SpawnCommandOptions } from '../agent/agent-adapter';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { reportDesignAgentResumeRejected, type DesignAgentResumeCause } from './design-agent-resume-report';
import { resolveProjectRoot } from '../../shared/git/git-utils';
import { storedWorktreeChoice, taskUsesWorktree } from '../../shared/git/worktree-choice';
import { requiresUserInteraction } from '../../shared/activity-engine/activity-state';
import { isLiveSessionStatus } from '../../shared/sessions/session-liveness';
import { designAgentChoice, designAgentPermission } from '../../shared/artifacts/design-agent-choice';
import { agentRegistry } from '../agent/agent-registry';
import { resolveShimLaunch } from '../agent/shared/shim-launch';
import { serializeCliTarget, shellForTarget, toStoredCliTarget } from '../agent/shared/cli-target';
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
import { worktreeSkipBeforeBase } from '../git/worktree-manager';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { workflowMemoryGate } from '../workflows/workflow-memory-gate';
import { drawingFolderFor } from './drawing-folder';
import {
  canResumeDesignAgentConversation,
  designAgentReporter,
  parseDesignAgentConversation,
  storeDesignAgentConversation,
  type DesignAgentConversation,
} from './design-agent-conversation';
import { briefInFirstMessage, DESIGN_AGENT_PROMPT, forgetBriefing } from './design-agent-prompt';
import { forgetGuide } from './design-guide-delivery';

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
/**
 * Sessions a message was handed, whose conversation is recorded. Not one still
 * starting, whose resume may yet fail, and not one ending: its kill announces
 * the row once more, which must not bring back a record just cleared.
 */
const handedOver = new Set<string>();
/** The end of each task's last Design agent: its process is still exiting, and the next one waits for it. */
const ending = new Map<string, Promise<unknown>>();
/**
 * Tasks whose Design agents are being ended for good (Done, a reset, a delete, a
 * project closing), each to how many such ends run. No start begins meanwhile: one
 * begun while the end waits on an exit would outlive it, since the end has looked.
 */
const stopping = new Map<string, number>();
/** The record last written for each of those, since 'session-changed' fires all the time. */
const recordedConversations = new Map<string, string>();
/**
 * The tasks whose Design agent was started by opening a canvas and has had no
 * message, each to the choice it runs on. A send takes its task out before
 * anything else, so one with a message on its way is never ended as unused.
 */
const warmed = new Map<string, string>();
/** How often an unused Design agent's task is checked for being closed. */
const UNUSED_CHECK_MS = 60_000;
let unusedCheck: NodeJS.Timeout | null = null;
let makingRoom = false;
const ENDED_WHILE_STARTING = 'The task moved on before its Design agent started.';
const EXITED_AS_IT_STARTED = 'The Design agent exited as it started.';
const START_WAITS_ON_YOU = 'The Design agent is waiting for an answer in its terminal.';

/** A resumed agent that ended, or said it has no such conversation, before it took a message. */
class ResumeFailedError extends RefusalError {
  constructor(readonly agentName: string, readonly resumeCause: DesignAgentResumeCause, readonly place: string) {
    super(EXITED_AS_IT_STARTED);
  }
}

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

function liveDesignAgentOf(context: IpcContext, taskId: string): Session | undefined {
  return designAgentSessionsOf(context, taskId).find((session) => isLiveSessionStatus(session.status));
}

/** The Design agent set in Settings, as one key; null when none is. */
function chosenDesignAgent(context: IpcContext, projectId: string): string | null {
  const project = context.projectRepo.getById(projectId);
  if (!project) return null;
  const choice = designAgentChoice(context.configManager.getEffectiveConfig(resolveProjectRoot(project.path)).artifacts);
  return choice.agent ? JSON.stringify(choice) : null;
}

/** The publish tool of the Design agent Settings names, or null when none is set or it cannot publish. */
export function designAgentPublishTool(context: IpcContext, projectId: string): string | null {
  const project = context.projectRepo.getById(projectId);
  if (!project) return null;
  const choice = designAgentChoice(context.configManager.getEffectiveConfig(resolveProjectRoot(project.path)).artifacts);
  if (!choice.agent) return null;
  return agentRegistry.get(choice.agent)?.artifactPublishTool ?? null;
}

/**
 * The running Design agent session for a task, started when there is none;
 * null when no Design agent is set. Throws a `RefusalError` with the reason
 * when one is set and cannot run.
 */
export async function designAgentSessionFor(context: IpcContext, projectId: string, taskId: string): Promise<string | null> {
  const startedOn = warmed.get(taskId);
  warmed.delete(taskId);
  const chosen = chosenDesignAgent(context, projectId);
  if (!chosen) return null;
  if (stopping.has(taskId)) throw new RefusalError(ENDED_WHILE_STARTING);

  const pending = starting.get(taskId);
  if (pending) return pending;

  const live = liveDesignAgentOf(context, taskId);
  // One nobody messaged, started on a choice changed since, is replaced.
  const replaced = live !== undefined && startedOn !== undefined && startedOn !== chosen && !live.hasUserInput;
  // One that exited and left its shell open is started again, on its conversation.
  if (live && !replaced && !await context.sessionManager.hasAgentLeft(live.id)) {
    if (live.startStalled) {
      // Never pasted into the screen it is stuck on: the paste's Enter would answer it.
      if (!await context.sessionManager.awaitInputReady(live.id, 0)) throw new RefusalError(START_WAITS_ON_YOU);
      context.sessionManager.setStartStalled(live.id, false);
    }
    return handOver(context, live.id);
  }
  // Another start may have begun during the read above.
  return starting.get(taskId) ?? beginStart(context, projectId, taskId);
}

function beginStart(context: IpcContext, projectId: string, taskId: string): Promise<string> {
  const abort = new AbortController();
  startAborts.set(taskId, abort);
  const started = startDesignAgent(context, projectId, taskId, abort.signal)
    .then((sessionId) => handOver(context, sessionId))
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

/**
 * Whether a task is still to get its worktree, which a move makes after the card
 * has changed column. An agent keeps the folder it starts in, so one started
 * before that would draw against the project's own checkout.
 */
function awaitsWorktree(context: IpcContext, project: Project, task: Task): boolean {
  if (task.worktree_path) return false;
  const projectRoot = resolveProjectRoot(project.path);
  const { worktreesEnabled } = context.configManager.getEffectiveConfig(projectRoot).git;
  // A remote project's folder here is an empty stand-in, so only the settings say.
  if (project.remote) return taskUsesWorktree(worktreesEnabled, storedWorktreeChoice(task.use_worktree));
  return worktreeSkipBeforeBase(task, projectRoot, worktreesEnabled) === null;
}

/**
 * Start a task's Design agent ahead of its first message, as a canvas opens.
 * Skipped with no free agent slot or low memory, and for a task in To Do or Done
 * or one whose worktree is not made yet. The first send starts it instead.
 */
export function warmDesignAgent(context: IpcContext, projectId: string, taskId: string): void {
  const chosen = chosenDesignAgent(context, projectId);
  if (!chosen || starting.has(taskId) || stopping.has(taskId)) return;
  const live = liveDesignAgentOf(context, taskId);
  const startedOn = warmed.get(taskId);
  if (live && (live.hasUserInput || !startedOn || startedOn === chosen)) return;
  const project = context.projectRepo.getById(projectId);
  const repos = getProjectRepos(context, projectId);
  const task = repos.tasks.getById(taskId);
  if (!project || !task) return;
  const laneRole = repos.swimlanes.getById(task.swimlane_id)?.role;
  if (laneRole === 'todo' || laneRole === 'done' || awaitsWorktree(context, project, task)) return;
  if (context.sessionManager.getFreeAgentSlots() <= 0 || workflowMemoryGate.reading().low) return;

  warmed.set(taskId, chosen);
  unusedCheck ??= setInterval(() => endClosedUnused(context), UNUSED_CHECK_MS);
  unusedCheck.unref?.();
  beginStart(context, projectId, taskId).then(
    // One that asked for a slot while this was starting found nothing to end.
    () => makeRoom(context),
    () => {
      // report-ok: beginStart's own catch reported it, and the first send says why to the person.
    },
  );
}

/** A task's Design agent nobody has messaged, once it can be ended: running, or still in the queue. */
function endableUnused(context: IpcContext, taskId: string): Session | null {
  const session = liveDesignAgentOf(context, taskId);
  if (!session || session.hasUserInput) return null;
  return starting.has(taskId) && session.status !== 'queued' ? null : session;
}

function endUnused(context: IpcContext, taskId: string, sessionId: string): void {
  warmed.delete(taskId);
  endDesignAgentSession(context, sessionId).catch((error: unknown) => {
    designAgentReporter.report(error, { tags: { stage: 'unused_end' } });
  });
}

/** End every unused Design agent whose task has closed, or that Settings no longer names. */
function endClosedUnused(context: IpcContext): void {
  for (const taskId of [...warmed.keys()]) {
    const session = endableUnused(context, taskId);
    const wanted = session && context.sessionManager.isTaskOpen(session.id)
      && warmed.get(taskId) === chosenDesignAgent(context, session.projectId);
    if (session && !wanted) endUnused(context, taskId, session.id);
    // Ended, messaged, or never came up: nothing left to watch.
    else if (!session && !starting.has(taskId)) warmed.delete(taskId);
  }
  makeRoom(context);
  if (warmed.size > 0 || !unusedCheck) return;
  clearInterval(unusedCheck);
  unusedCheck = null;
}

/** End an unused Design agent for each session waiting on an agent slot, one whose task is closed first. */
function makeRoom(context: IpcContext): void {
  // Ending one announces a change of its own.
  if (warmed.size === 0 || makingRoom) return;
  const { sessionManager } = context;
  const needed = sessionManager.waitingForSlotCount - ending.size;
  if (needed <= 0) return;
  const unused = [...warmed.keys()].flatMap((taskId) => {
    const session = endableUnused(context, taskId);
    return session ? [{ taskId, sessionId: session.id, open: sessionManager.isTaskOpen(session.id) }] : [];
  });
  unused.sort((left, right) => Number(left.open) - Number(right.open));
  makingRoom = true;
  try {
    for (const { taskId, sessionId } of unused.slice(0, needed)) endUnused(context, taskId, sessionId);
  } finally {
    makingRoom = false;
  }
}

/** Keep a task's Design agent conversation up to date, and end the ones nobody uses. Registered once per run. */
export function registerDesignAgentLifecycle(context: IpcContext): void {
  const record = (sessionId: string): void => recordConversation(context, sessionId);
  // Its first message, and an id it reports later or moves to (a `/clear`).
  context.sessionManager.on('session-changed', record);
  context.sessionManager.on('agent-session-id', record);
  // Something joined the queue, or a place in it changed.
  context.sessionManager.on('session-changed', () => makeRoom(context));
  context.sessionManager.on('queue-changed', () => makeRoom(context));
  // Idle too long, with its task closed. It has no task row to pause, so it
  // ends, and the next one carries its conversation on.
  context.sessionManager.on('idle-timeout', (sessionId: string) => {
    if (!context.sessionManager.getSession(sessionId)?.designAgentFor || !mayEndIdle(context, sessionId)) return;
    endDesignAgentSession(context, sessionId).catch((error: unknown) => {
      designAgentReporter.report(error, { tags: { stage: 'idle_end' } });
    });
  });
}

/** What holds a task's idle pause off holds this end off (the 'idle-timeout' listener in `ipc/handlers/sessions.ts`). */
function mayEndIdle(context: IpcContext, sessionId: string): boolean {
  const { sessionManager } = context;
  return !sessionManager.isTaskOpen(sessionId)
    && requiresUserInteraction(sessionManager.getActivityCache()[sessionId])
    && (sessionManager.getPendingDraft(sessionId) ?? '').trim() === ''
    && sessionManager.getOpenWork(sessionId).backgroundShells.length === 0;
}

function handOver(context: IpcContext, sessionId: string): string {
  handedOver.add(sessionId);
  // It may have been typed to already, on a screen it was stuck on.
  recordConversation(context, sessionId);
  return sessionId;
}

/** Keep the conversation a Design agent is in on its task, once it has had a message. */
function recordConversation(context: IpcContext, sessionId: string): void {
  if (!handedOver.has(sessionId)) return;
  const session = context.sessionManager.getSession(sessionId);
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  if (!session?.designAgentFor || !session.hasUserInput || !session.agentSessionId || !agentName) return;
  const conversation: DesignAgentConversation = {
    agentName,
    agentSessionId: session.agentSessionId,
    sessionId,
    cwd: session.cwd,
    cliTarget: serializeCliTarget(context.sessionManager.getSessionCliTarget(sessionId)),
    accountId: session.accountId ?? null,
  };
  const written = JSON.stringify(conversation);
  if (recordedConversations.get(sessionId) === written) return;
  if (storeDesignAgentConversation(session.projectId, session.designAgentFor, conversation)) recordedConversations.set(sessionId, written);
}

async function startDesignAgent(context: IpcContext, projectId: string, taskId: string, signal: AbortSignal): Promise<string> {
  try {
    return await launchDesignAgent(context, projectId, taskId, signal, { fresh: false });
  } catch (error) {
    if (!(error instanceof ResumeFailedError)) throw error;
    console.warn(`[DESIGN-AGENT] Resume for task ${taskId.slice(0, 8)} found no conversation; starting a new one.`);
    reportDesignAgentResumeRejected({ agent: error.agentName, cause: error.resumeCause, place: error.place });
    storeDesignAgentConversation(projectId, taskId, null);
    return launchDesignAgent(context, projectId, taskId, signal, { fresh: true });
  }
}

async function launchDesignAgent(
  context: IpcContext,
  projectId: string,
  taskId: string,
  signal: AbortSignal,
  { fresh }: { fresh: boolean },
): Promise<string> {
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError('That project is no longer open.');
  const repos = getProjectRepos(context, projectId);
  const task = repos.tasks.getById(taskId);
  if (!task) throw new RefusalError('That task is gone.');
  const lane = repos.swimlanes.getById(task.swimlane_id);
  if (lane?.role === 'done') throw new RefusalError('This task is done. Move it out of Done to send the Design agent notes.');
  // A To Do task has no worktree, so the agent would draw against the project's own checkout.
  if (lane?.role === 'todo') throw new RefusalError('This task is in To Do. Move it out of To Do to send the Design agent notes.');

  // An exited row from an earlier run (it exited on its own, or a host was lost) is replaced.
  for (const stale of designAgentSessionsOf(context, taskId)) await endDesignAgentSession(context, stale.id);
  // One just ended may still be writing the conversation this one carries on.
  await untilEnded(ending.get(taskId) ?? Promise.resolve(), signal);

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

  const stored = fresh ? null : parseDesignAgentConversation(repos.tasks.getDesignAgentConversation(taskId));
  const resumed = stored && await canResumeDesignAgentConversation(stored, adapter, cwd, cliTarget) ? stored : null;
  // A quit leaves an agent running on its host, and two may not share a conversation.
  if (resumed && project.remote && context.remoteHosting) {
    await context.remoteHosting.hostService.endSessionsLeftRunning(project.remote.hostId, new Set([projectId]), { onlySessionIds: new Set([resumed.sessionId]) });
  }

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
  let spawnCalled = false;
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
      // Unset, the adapter's own pick for drawing (Claude: Opus), else the CLI's default.
      model: choice.model ?? adapter.designModel ?? undefined,
      effort: choice.effort ?? undefined,
      ...(adapter.takesSystemPrompt ? { systemPrompt: DESIGN_AGENT_PROMPT } : {}),
      editFolders: [drawingFolderFor(task, project.path)],
      cliTarget,
      account: cliTarget ? null : await resolveSpawnAccount(adapter.name, undefined, resumed?.accountId, resumed ? { agentSessionId: resumed.agentSessionId, cwd } : undefined),
    };
    const freshId = resumed
      ? null
      : await resolveFreshAgentSessionId(adapter, { cliPath, workingDirectory: cwd, permissionMode, prompt: undefined, place: cliTarget });
    const agentSessionId = resumed?.agentSessionId ?? freshId?.agentSessionId ?? null;
    if (agentSessionId) {
      commandOptions.sessionId = agentSessionId;
      commandOptions.resume = resumed !== null;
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
      agentSessionId: agentSessionId ?? undefined,
      // A resumed one has had a message, so its bar shows and its conversation stays recorded.
      ...(resumed ? { resuming: true, hasUserInput: true } : {}),
      shell,
      cliTarget: toStoredCliTarget(cliTarget),
    };
    spawnCalled = true;
    const session = await context.sessionManager.spawn(spawnInput);
    hostFiles = null;
    // A resumed one was briefed in the conversation it carries on.
    if (!adapter.takesSystemPrompt && !resumed) briefInFirstMessage(session.id);
    // A resumed conversation keeps the design guide it had: its next message
    // carries the guide only when the text changed or it compacted since
    // (`design-guide-delivery.ts`).
    // It reloads its conversation with nothing to do, which can read as work.
    if (resumed) context.sessionManager.markIdleAuthoritative(session.id);
    if (session.status === 'exited') {
      await endDesignAgentSession(context, session.id);
      throw new RefusalError(`The Design agent's shell "${shell}" did not start. Check it in Settings, Terminal.`);
    }
    let stalled = false;
    /** Why the resume found no conversation: the agent is gone, or its shell shows its refusal. */
    const resumeFailure = async (): Promise<DesignAgentResumeCause | null> => {
      if (!resumed) return null;
      const status = context.sessionManager.getSession(session.id)?.status;
      if (!status || status === 'exited') return 'exited';
      if (!adapter.namesMissingConversation) return null;
      const refused = adapter.namesMissingConversation(await context.sessionManager.getRawScrollback(session.id), resumed.agentSessionId);
      return refused ? 'no_conversation' : null;
    };
    const failResume = async (): Promise<void> => {
      const cause = await untilEnded(resumeFailure(), signal);
      if (cause) throw new ResumeFailedError(adapter.name, cause, cliTarget?.kind ?? 'local');
    };
    try {
      if (signal.aborted) throw new RefusalError(ENDED_WHILE_STARTING);
      // Its first message is pasted, so it waits until the agent is at its input box. A queue
      // waits for a free slot, and an end gives up on it.
      if (session.status === 'queued' && !await awaitQueuedSessionStart(context, session.id, signal)) {
        throw new RefusalError(signal.aborted ? ENDED_WHILE_STARTING : 'The Design agent exited before it started.');
      }
      await untilEnded(context.sessionManager.awaitAgentReady(session.id, AGENT_READY_CEILING_MS), signal);
      await failResume();
      const atInput = await untilEnded(context.sessionManager.awaitInputReady(session.id, OPENING_INPUT_WAIT_MS), signal);
      await failResume();
      const current = context.sessionManager.getSession(session.id);
      if (!current || current.status === 'exited') throw new RefusalError(EXITED_AS_IT_STARTED);
      // An agent that exited and left its shell open, as a resume another adapter's CLI refuses does
      // (only some can name the refusal), would take the first message as a shell command.
      if (await untilEnded(context.sessionManager.hasAgentLeft(session.id), signal)) {
        if (resumed) throw new ResumeFailedError(adapter.name, 'exited', cliTarget?.kind ?? 'local');
        throw new RefusalError(EXITED_AS_IT_STARTED);
      }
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
    // No agent ran in it. Once a spawn was asked for, a PTY may still be writing there, so
    // that folder waits for endDesignAgentSession or the prune.
    if (!spawnCalled) removeSessionFolder(sessionDirectory);
    throw error;
  }
}

function removeSessionFolder(sessionDirectory: string): void {
  try {
    fs.rmSync(sessionDirectory, { recursive: true, force: true });
  } catch {
    // report-ok: a session folder this cannot remove is left for pruneOrphanedDirectories,
    // which clears unreferenced session folders at a cold open.
  }
}

/**
 * End one Design agent session: kill, capture the exit, remove (the row must
 * still exist when the exit is awaited), then delete its session folder once
 * the process is gone. Its conversation stays recorded for the next one.
 */
export async function endDesignAgentSession(context: IpcContext, sessionId: string): Promise<void> {
  const session = context.sessionManager.getSession(sessionId);
  const taskId = session?.designAgentFor;
  if (!taskId) return;
  handedOver.delete(sessionId);
  recordedConversations.delete(sessionId);
  forgetBriefing(sessionId);
  forgetGuide(sessionId);
  context.sessionManager.kill(sessionId);
  const exited = context.sessionManager.awaitExit(sessionId);
  context.sessionManager.remove(sessionId);
  ending.set(taskId, exited);
  try {
    await exited;
  } finally {
    if (ending.get(taskId) === exited) ending.delete(taskId);
  }
  const project = context.projectRepo.getById(session.projectId);
  if (!project) return;
  removeSessionFolder(path.join(resolveProjectRoot(project.path), '.kangentic', 'sessions', sessionId));
}

/**
 * End a task's Design agent for good, and forget its conversation: Done, the
 * task's reset or delete. Before the task's reap, so the reap finds its
 * processes gone.
 */
export async function endDesignAgentFor(context: IpcContext, projectId: string | null, taskId: string): Promise<void> {
  await stopDesignAgentsOf(context, taskId);
  // Whether or not one ran in this run, since the record outlives the app.
  if (projectId) storeDesignAgentConversation(projectId, taskId, null);
}

/** End a task's Design agent, and stop a start on its way. */
async function stopDesignAgentsOf(context: IpcContext, taskId: string): Promise<void> {
  stopping.set(taskId, (stopping.get(taskId) ?? 0) + 1);
  try {
    if (!designedTasks.has(taskId)) return;
    const inFlight = starting.get(taskId);
    if (inFlight) {
      startAborts.get(taskId)?.abort();
      // report-ok: designAgentSessionFor reports a failed start; this only waits for it to settle.
      await inFlight.catch(() => undefined);
    }
    await Promise.all(designAgentSessionsOf(context, taskId).map((session) => endDesignAgentSession(context, session.id)));
    if (!starting.has(taskId)) designedTasks.delete(taskId);
  } finally {
    const remaining = (stopping.get(taskId) ?? 1) - 1;
    if (remaining > 0) stopping.set(taskId, remaining);
    else stopping.delete(taskId);
  }
}

/** Every Design agent of a project, for its delete, hide or relocate. Each task keeps its conversation. */
export async function endDesignAgentsOfProject(context: IpcContext, projectId: string): Promise<void> {
  const taskIds = [...designedTasks].filter(([, designedProjectId]) => designedProjectId === projectId).map(([taskId]) => taskId);
  await Promise.all(taskIds.map((taskId) => stopDesignAgentsOf(context, taskId)));
}
