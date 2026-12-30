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
 * refused with its reason, never routed to the task's agent. It takes no agent
 * slot (`takesNoAgentSlot`): as many run as the owner opens canvases for, and
 * none waits in the queue. Once its task closes it ends
 * (`endClosedDesignAgents`, each minute): one never messaged at the second check
 * that finds the task closed, a messaged one once its turn is over. One at a
 * question or a permission prompt waits for the owner.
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
import { retrievalClient } from '../retrieval/retrieval-client';
import type { MethodParams } from '../retrieval/worker/protocol';
import { collectRemoteTargets } from '../retrieval/remote-targets';
import type { TransientTurnEndedPayload } from '../pty/session-manager';
import type { ArtifactPublishing } from '../agent/shared/artifact-publishing';
import { resolveShimLaunch } from '../agent/shared/shim-launch';
import { serializeCliTarget, shellForTarget, toStoredCliTarget } from '../agent/shared/cli-target';
import { resolveFreshAgentSessionId } from '../agent/shared/fresh-agent-session-id';
import { appendCallerSession } from '../agent/mcp-http/caller-url';
import { resolveBrowserAutomationConfig } from '../browser/browser-automation-config';
import { closeDesignBrowser } from '../browser/design-browser';
import { resolveSpawnAccount } from '../accounts/account-service';
import { buildSessionEnv } from '../accounts/account-env';
import { resolveSpawnCli } from '../remote/remote-launch';
import { pullHostFilesFor, pushHostFilesForSpawn, type HostFileSync } from '../remote/host-file-sync';
import { releaseCommandHold } from '../pty/lifecycle/adapter-lifecycle';
import { reportPreflightFailure } from '../pty/agent-launch-report';
import { AGENT_READY_CEILING_MS } from '../pty/lifecycle/agent-output-tracker';
import { OPENING_INPUT_WAIT_MS } from '../automations/turn-end/agent-message-delivery';
import { ensureDesignServe, registerDesignServe, stopDesignServe, stopDesignServesOfProject } from '../design-serve/design-serve';
import { worktreeSkipBeforeBase } from '../git/worktree-manager';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { AGENT_STARTING_REFUSAL } from '../held-messages/send-target';
import { sessionOutputPaths } from '../transition-engine/session-paths';
import { workflowMemoryGate } from '../workflows/workflow-memory-gate';
import { drawingFolderFor } from './drawing-folder';
import { writeTaskCanvasSheet } from './local/canvas-sheet';
import { artifactPlaceFor } from './local/local-artifact-service';
import {
  canResumeDesignAgentConversation,
  designAgentReporter,
  parseDesignAgentConversation,
  storeDesignAgentConversation,
  type DesignAgentConversation,
} from './design-agent-conversation';
import { briefInFirstMessage, DESIGN_AGENT_PROMPT, forgetBriefing } from './design-agent-prompt';
import { forgetGuide } from './design-guide-delivery';
import { captureDesignAgentUsageInProject, forgetDesignAgentEffort, recordDesignAgentEffort } from './design-agent-usage';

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
 * start (the agent's boot, its input box) gives up at once, so a Done move
 * never waits on a start. The start ends what it made.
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
/**
 * The warmed tasks whose unused Design agent the last check found unwanted. The
 * next check ends it only when it agrees: a canvas moving to a window of its
 * own, a reload or a project switch can read as a closed task for a moment, and
 * ending on one reading costs the owner a start.
 */
const unwantedAtLastCheck = new Set<string>();
/** How often a Design agent's task is checked for being closed. */
const CLOSED_CHECK_MS = 60_000;
let closedCheck: NodeJS.Timeout | null = null;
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

/** The Design agent choice Settings holds for a project; null when the project is gone or none is set. */
function designChoiceFor(context: IpcContext, projectId: string): (ReturnType<typeof designAgentChoice> & { agent: string }) | null {
  const project = context.projectRepo.getById(projectId);
  if (!project) return null;
  const choice = designAgentChoice(context.configManager.getEffectiveConfig(resolveProjectRoot(project.path)).artifacts);
  return choice.agent ? { ...choice, agent: choice.agent } : null;
}

/** The Design agent set in Settings, as one key; null when none is. */
function chosenDesignAgent(context: IpcContext, projectId: string): string | null {
  const choice = designChoiceFor(context, projectId);
  return choice ? JSON.stringify(choice) : null;
}

/** How the Design agent Settings names publishes, or null when none is set or it cannot. */
export function designAgentPublishing(context: IpcContext, projectId: string): ArtifactPublishing | null {
  const choice = designChoiceFor(context, projectId);
  return choice ? agentRegistry.get(choice.agent)?.artifactPublishing ?? null : null;
}

/** Whether Settings names a Design agent for a project. */
export function designAgentIsSet(context: IpcContext, projectId: string): boolean {
  return chosenDesignAgent(context, projectId) !== null;
}

/** Whether a task's Design agent is running and past its start, so a message can go in now. */
export function designAgentIsUp(context: IpcContext, taskId: string): boolean {
  return !starting.has(taskId) && liveDesignAgentOf(context, taskId) !== undefined;
}

/** The task's running Design agent's session id, or null when none runs (#1497). */
export function liveDesignAgentSessionId(context: IpcContext, taskId: string): string | null {
  return liveDesignAgentOf(context, taskId)?.id ?? null;
}

/** Whether a start of the task's Design agent is on its way. */
export function designAgentStarting(taskId: string): boolean {
  return starting.has(taskId);
}

/** What asked for a Design agent's start: a message from the task's agent, or the Artifacts view. */
export type DesignAgentStarter = 'send' | 'view';

/**
 * The running Design agent session for a task, started when there is none;
 * null when no Design agent is set. Throws a `RefusalError` with the reason
 * when one is set and cannot run.
 */
export async function designAgentSessionFor(context: IpcContext, projectId: string, taskId: string, startedBy: DesignAgentStarter = 'view'): Promise<string | null> {
  const startedOn = warmed.get(taskId);
  warmed.delete(taskId);
  unwantedAtLastCheck.delete(taskId);
  const chosen = chosenDesignAgent(context, projectId);
  if (!chosen) return null;
  if (stopping.has(taskId)) throw new RefusalError(ENDED_WHILE_STARTING);

  const pending = starting.get(taskId);
  if (pending) return pending;

  const live = liveDesignAgentOf(context, taskId);
  // One nobody messaged, started on a choice changed since, is replaced.
  const replaced = live !== undefined && startedOn !== undefined && startedOn !== chosen && !live.hasUserInput;
  // One that exited and left its shell open is started again, on its conversation. One whose shell
  // has not run its launch line is not: it is still starting. Read before the look, which the line can run during.
  const lineWasPending = live !== undefined && !replaced && context.sessionManager.isLaunchLinePending(live.id);
  if (live && !replaced && !await context.sessionManager.hasAgentLeft(live.id)) {
    if (live.startStalled) {
      // Never pasted into the screen it is stuck on: the paste's Enter would answer it.
      if (!await context.sessionManager.awaitInputReady(live.id, 0)) throw new RefusalError(START_WAITS_ON_YOU);
      context.sessionManager.setStartStalled(live.id, false);
    }
    // An end for good may have begun during the reads above: its session is going, and nothing starts.
    if (stopping.has(taskId)) throw new RefusalError(ENDED_WHILE_STARTING);
    // A task that left the column its served build started in comes back to one here (#1495).
    void ensureDesignServe(projectId, taskId);
    return handOver(context, live.id);
  }
  if (stopping.has(taskId)) throw new RefusalError(ENDED_WHILE_STARTING);
  if (lineWasPending) throw new RefusalError(AGENT_STARTING_REFUSAL);
  // Another start may have begun during the read above.
  return starting.get(taskId) ?? beginStart(context, projectId, taskId, startedBy);
}

function beginStart(context: IpcContext, projectId: string, taskId: string, startedBy: DesignAgentStarter): Promise<string> {
  const abort = new AbortController();
  startAborts.set(taskId, abort);
  const beganAt = Date.now();
  const started = startDesignAgent(context, projectId, taskId, abort.signal)
    .then((sessionId) => {
      // From the ask to its input box: what a pre-warm would save a first brief (#1449).
      console.log(`[DESIGN-AGENT] started by ${startedBy} in ${Date.now() - beganAt} ms (task ${taskId.slice(0, 8)}, session ${sessionId.slice(0, 8)})`);
      // The project's serve command, in the folder the agent started in, so it draws from the real page (#1495).
      // Not awaited: the server may take minutes, and its line in each brief says where it stands.
      if (!stopping.has(taskId)) void ensureDesignServe(projectId, taskId);
      return handOver(context, sessionId);
    })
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
  closedCheck ??= setInterval(() => endClosedDesignAgents(context), CLOSED_CHECK_MS);
  closedCheck.unref?.();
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
 * Skipped on low memory, and for a task in To Do or Done or one whose worktree
 * is not made yet. The first send starts it instead, except in To Do or Done,
 * where a send is refused.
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
  // An unrequested start never risks the machine. A send still starts one.
  if (workflowMemoryGate.reading().low) return;

  warmed.set(taskId, chosen);
  unwantedAtLastCheck.delete(taskId);
  beginStart(context, projectId, taskId, 'view').catch(() => {
    // report-ok: beginStart's own catch reported it, and the first send says why to the person.
  });
}

/** A task's Design agent nobody has messaged, once its start is over. */
function endableUnused(context: IpcContext, taskId: string): Session | null {
  const session = liveDesignAgentOf(context, taskId);
  if (!session || session.hasUserInput || starting.has(taskId)) return null;
  return session;
}

function endUnused(context: IpcContext, taskId: string, sessionId: string): void {
  warmed.delete(taskId);
  unwantedAtLastCheck.delete(taskId);
  endDesignAgentSession(context, sessionId).catch((error: unknown) => {
    designAgentReporter.report(error, { tags: { stage: 'unused_end' } });
  });
}

/** Why a task's unused Design agent is no longer wanted, or null while it is. */
function unwantedReason(context: IpcContext, taskId: string, session: Session): 'task closed' | 'choice changed' | null {
  if (warmed.get(taskId) !== chosenDesignAgent(context, session.projectId)) return 'choice changed';
  return context.sessionManager.isTaskOpen(session.id) ? null : 'task closed';
}

/**
 * Each minute while a Design agent runs: end every unused one whose task has
 * closed, or that Settings no longer names, at the second check in a row that
 * finds it so, and every messaged one whose task has closed once its turn is
 * over. A messaged one costs nothing to end, since its conversation is kept and
 * the next canvas opened resumes it.
 */
function endClosedDesignAgents(context: IpcContext): void {
  for (const taskId of [...warmed.keys()]) {
    const session = endableUnused(context, taskId);
    if (!session) {
      unwantedAtLastCheck.delete(taskId);
      // Ended, messaged, or never came up: nothing left to watch.
      if (!starting.has(taskId)) warmed.delete(taskId);
      continue;
    }
    const reason = unwantedReason(context, taskId, session);
    if (!reason) {
      unwantedAtLastCheck.delete(taskId);
    } else if (!unwantedAtLastCheck.has(taskId)) {
      unwantedAtLastCheck.add(taskId);
    } else {
      // The reason is what a later "it ended while I was looking" report is read against.
      console.log(`[DESIGN-AGENT] ended unused: ${reason} (task ${taskId.slice(0, 8)}, session ${session.id.slice(0, 8)})`);
      endUnused(context, taskId, session.id);
    }
  }
  for (const taskId of designedTasks.keys()) {
    const session = liveDesignAgentOf(context, taskId);
    if (!session?.hasUserInput || starting.has(taskId) || stopping.has(taskId) || !mayEndClosed(context, session.id)) continue;
    // Said in the log so a briefed agent that is gone a minute after it drew reads as this, not as a crash.
    console.log(`[DESIGN-AGENT] ended after its turn: task closed (task ${taskId.slice(0, 8)}, session ${session.id.slice(0, 8)})`);
    endDesignAgentSession(context, session.id).catch((error: unknown) => {
      designAgentReporter.report(error, { tags: { stage: 'closed_end' } });
    });
  }
  const anyLive = context.sessionManager.listSessions().some((session) => session.designAgentFor && isLiveSessionStatus(session.status));
  if (anyLive || warmed.size > 0 || starting.size > 0 || !closedCheck) return;
  clearInterval(closedCheck);
  closedCheck = null;
}

/**
 * A messaged Design agent whose task is closed and whose turn is over, with its
 * conversation kept, so ending it loses nothing. Not one at a question or a
 * permission prompt, which waits for the owner to come back and answer it.
 */
function mayEndClosed(context: IpcContext, sessionId: string): boolean {
  if (!recordedConversations.has(sessionId)) return false;
  // activity-state-ok: only a finished turn ends here. A permission prompt is waiting on the owner's answer.
  return context.sessionManager.getActivityCache()[sessionId] === 'idle' && mayEndIdle(context, sessionId);
}

/** Keep a task's Design agent conversation up to date, and end the ones nobody uses. Registered once per run. */
export function registerDesignAgentLifecycle(context: IpcContext): void {
  // The served build a Design agent captures from (#1495): its seams, and its session's exit and output.
  registerDesignServe(context);
  const record = (sessionId: string): void => recordConversation(context, sessionId);
  // Its first message, each turn's start and end, and an id it reports later or moves to (a `/clear`).
  context.sessionManager.on('session-changed', record);
  context.sessionManager.on('agent-session-id', record);
  // Idle too long, with its task closed. It has no task row to pause, so it
  // ends, and the next one carries its conversation on.
  context.sessionManager.on('idle-timeout', (sessionId: string) => {
    const taskId = context.sessionManager.getSession(sessionId)?.designAgentFor;
    if (!taskId || !mayEndIdle(context, sessionId)) return;
    console.log(`[DESIGN-AGENT] ended idle: idle timeout (task ${taskId.slice(0, 8)}, session ${sessionId.slice(0, 8)})`);
    endDesignAgentSession(context, sessionId).catch((error: unknown) => {
      designAgentReporter.report(error, { tags: { stage: 'idle_end' } });
    });
  });
  // A session that leaves by another way than endDesignAgentSession (a project's removal, a
  // task's reap) takes its started effort with it.
  context.sessionManager.on('session-removed', (sessionId: string) => forgetDesignAgentEffort(sessionId));
  context.sessionManager.on('transient-turn-ended', (payload: TransientTurnEndedPayload) => {
    const session = context.sessionManager.getSession(payload.sessionId);
    if (session?.designAgentFor) recordDesignAgentTurns(context, session);
  });
  registerDesignBrowserEnds(context);
}

/**
 * A Design agent's hidden browser page is open only while its turn runs (#1517).
 * The page is closed when the turn ends, and when the Designer itself ends by
 * any way: a deliberate end, a natural exit, a sweep, a reap.
 *
 * The turn's end is read from `'activity'`, not `'transient-turn-ended'`, which
 * never fires for a turn the owner interrupted or one that failed, and those
 * leave a page open just the same.
 */
function registerDesignBrowserEnds(context: IpcContext): void {
  context.sessionManager.on('activity', (sessionId: string, activity: string) => {
    // activity-state-ok: only a finished turn closes the page. A permission prompt is mid-turn, and the page is still in use.
    if (activity !== 'idle') return;
    try {
      const taskId = context.sessionManager.getSession(sessionId)?.designAgentFor;
      if (taskId) closeDesignBrowser(taskId);
    } catch (error) {
      // report-warning: the emit that calls this guards nothing, and a page left open shows the user nothing; the Designer's end closes it.
      designAgentReporter.report(error, { tags: { stage: 'browser_turn_end' }, level: 'warning' });
    }
  });
  const designerEnded = (sessionId: string, taskId: string | null | undefined): void => {
    if (!taskId) return;
    try {
      // A Designer that replaced this one (a fresh start after a setting change) may already be using the page.
      const another = designAgentSessionsOf(context, taskId)
        .some((session) => session.id !== sessionId && isLiveSessionStatus(session.status));
      if (!another) closeDesignBrowser(taskId);
    } catch (error) {
      // report-warning: a page left open shows the user nothing, and the task's own ends (a move, Done, delete) close it.
      designAgentReporter.report(error, { tags: { stage: 'browser_agent_end' }, level: 'warning' });
    }
  };
  // The row is gone from the registry by the time a removal's exit lands, so the removal reads its own snapshot.
  context.sessionManager.on('session-removed', (sessionId: string, session: Session | undefined) => {
    designerEnded(sessionId, session?.designAgentFor);
  });
  context.sessionManager.on('exit', (sessionId: string) => {
    designerEnded(sessionId, context.sessionManager.getSession(sessionId)?.designAgentFor);
  });
}

type TurnWriteParams = MethodParams<'index.offTaskAgentTurns'>;

/**
 * The Design agent sessions with a turn write in the worker, by session id, and
 * the write a later turn end asked for meanwhile. Each write walks the whole
 * transcript (over WSL or SSH for a remote project), so a session never has two
 * at once: turn ends that land during one collapse into a single write after it.
 */
const turnWrites = new Map<string, { next: TurnWriteParams | null }>();

/**
 * Its turns' tokens into the ledger the Usage page reads, in the retrieval
 * worker, with no task id: the task's own token figures stay its agent's, and
 * its canvas conversation never becomes a Knowledge Graph document. Fire and
 * forget, at each turn end and as it ends: the ledger upserts by turn, so a
 * missed write is recovered by the next. The parameters are read now, so a
 * write queued as the session ends still runs once it has left the manager.
 */
function recordDesignAgentTurns(context: IpcContext, session: Session): void {
  try {
    const agentName = context.sessionManager.getSessionAgentName(session.id);
    const sessionType = agentName ? agentRegistry.get(agentName)?.sessionType : undefined;
    if (!sessionType || !session.agentSessionId || !session.cwd) return;
    const params: TurnWriteParams = {
      projectId: session.projectId,
      sessionId: session.id,
      agentSessionId: session.agentSessionId,
      sessionType,
      cwd: session.cwd,
      cliTarget: context.sessionManager.getSessionCliTarget(session.id),
      transcriptPath: context.sessionManager.getReportedTranscriptPath(session.id),
      remoteTargets: collectRemoteTargets(agentRegistry),
    };
    const inFlight = turnWrites.get(session.id);
    if (inFlight) {
      inFlight.next = params;
      return;
    }
    sendTurnWrite(params);
  } catch (error) {
    // A throw before the call is a defect that leaves every turn of its out of the Usage page.
    designAgentReporter.report(error, { tags: { stage: 'turn_index' } });
  }
}

function sendTurnWrite(params: TurnWriteParams): void {
  const write: { next: TurnWriteParams | null } = { next: null };
  turnWrites.set(params.sessionId, write);
  retrievalClient.call('index.offTaskAgentTurns', params)
    .catch((error: unknown) => {
      // The client reports a worker defect itself, which this then skips; a worker that is
      // down is expected, and the next turn writes what this one missed.
      designAgentReporter.report(error, { tags: { stage: 'turn_index' } });
    })
    .finally(() => {
      turnWrites.delete(params.sessionId);
      if (write.next) sendTurnWrite(write.next);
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
    lastTurnMs: session.designAgentLastTurnMs ?? null,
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
  if (lane?.role === 'done') throw new RefusalError('The Design agent does not run in Done. Move the task out of Done first.');
  // A To Do task has no worktree, so the agent would draw against the project's own checkout.
  if (lane?.role === 'todo') throw new RefusalError('The Design agent does not run in To Do. Move the task out of To Do first.');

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

  // The canvas framing, in the drawing folder before the agent's first board, so a canvas drawn
  // as wireframes alone finds it too (#1488). Not awaited: a slow host never holds the start.
  writeTaskCanvasSheet(artifactPlaceFor(project.path), task).catch((error: unknown) => {
    // report-warning: the agent still starts, and its first save or picture adds the sheet to what it reads
    designAgentReporter.report(error, { tags: { stage: 'canvas_sheet' }, level: 'warning' });
  });
  const shell = shellForTarget(cliTarget) ?? await context.sessionManager.getShell();
  const permissionMode = designAgentPermission(choice.permissionMode, adapter.permissions, adapter.defaultPermission);
  const designTaskId = uuidv4();
  const sessionId = uuidv4();
  const sessionDirectory = path.join(projectRoot, '.kangentic', 'sessions', sessionId);
  // sync-write-ok: the agent's status and events bridges write into this folder from the
  // moment it starts; a failure throws to the ARTIFACTS_SEND handler, which rejects, and the
  // Artifacts view shows the reason.
  fs.mkdirSync(sessionDirectory, { recursive: true });
  // The names every session's files have, so the tools that read them find these.
  const { statusOutputPath, eventsOutputPath } = sessionOutputPaths(sessionDirectory);

  let hostFiles: HostFileSync | null = null;
  let spawnCalled = false;
  try {
    hostFiles = await pullHostFilesFor(adapter, cwd, cliTarget);
    await adapter.ensureTrust(cwd, cliTarget);
    const launch = await resolveShimLaunch({ agentPath: cliPath, shell, prompt: undefined });
    const startedEffort = choice.effort ?? adapter.designEffort ?? null;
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
      // Unset, the adapter's own picks for drawing (`designModel`, `designEffort`), else the CLI's defaults.
      model: choice.model ?? adapter.designModel ?? undefined,
      effort: startedEffort ?? undefined,
      ...(adapter.takesSystemPrompt ? { systemPrompt: DESIGN_AGENT_PROMPT } : {}),
      editFolders: [drawingFolderFor(task, project.path)],
      // Kangentic picks this agent's mode, so its bypass warning is not the user's to answer (DESKTOP-2J).
      skipBypassWarning: permissionMode === 'bypassPermissions',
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
      rendererFrom: adapter.rendererChoiceSource?.(commandOptions) ?? null,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      agentSessionId: agentSessionId ?? undefined,
      // A resumed one has had a message, so its bar shows and its conversation stays recorded.
      ...(resumed ? { resuming: true, hasUserInput: true, designAgentLastTurnMs: resumed.lastTurnMs } : {}),
      shell,
      cliTarget: toStoredCliTarget(cliTarget),
    };
    spawnCalled = true;
    const session = await context.sessionManager.spawn(spawnInput);
    hostFiles = null;
    recordDesignAgentEffort(session.id, startedEffort);
    // A resumed one was briefed in the conversation it carries on, and keeps the design guide it
    // had: its next message carries the guide only when it compacted since
    // (`design-guide-delivery.ts`).
    if (!adapter.takesSystemPrompt && !resumed) briefInFirstMessage(session.id);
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
    /**
     * A refusal reaches no report, so the launch report is told before the row goes. A row
     * already gone was removed by an end of ours, and nothing is sent for it. A task still in
     * `warmed` has had no message: its agent was started as the view opened, and the next message
     * starts it again.
     */
    const exitedAsItStarted = (): RefusalError => {
      context.sessionManager.noteDesignAgentExitedAtStart(session.id, warmed.has(taskId));
      return new RefusalError(EXITED_AS_IT_STARTED);
    };
    try {
      if (signal.aborted) throw new RefusalError(ENDED_WHILE_STARTING);
      // Its first message is pasted, so it waits until the agent is at its input box. It takes no
      // agent slot, so it never waits in the queue first.
      await untilEnded(context.sessionManager.awaitAgentReady(session.id, AGENT_READY_CEILING_MS), signal);
      await failResume();
      const reachInput = async (): Promise<boolean> => {
        const reached = await untilEnded(context.sessionManager.awaitInputReady(session.id, OPENING_INPUT_WAIT_MS), signal);
        await failResume();
        if (reached) await untilEnded(context.sessionManager.awaitStartupDrawn(session.id, signal), signal);
        return reached;
      };
      let atInput = await reachInput();
      const current = context.sessionManager.getSession(session.id);
      if (!current || current.status === 'exited') throw exitedAsItStarted();
      // An agent that exited and left its shell open, as a resume another adapter's CLI refuses does
      // (only some can name the refusal), would take the first message as a shell command.
      // A slow shell that has not run the launch line yet looks the same (Sentry DESKTOP-4Z). Its
      // agent starts once the line runs, during this look or after it, so everything above is asked
      // again then.
      const lineWasPending = context.sessionManager.isLaunchLinePending(session.id);
      let agentLeft = await untilEnded(context.sessionManager.hasAgentLeft(session.id), signal);
      const lineMayRunLate = lineWasPending && (agentLeft || !context.sessionManager.isLaunchLinePending(session.id));
      if (lineMayRunLate && await untilEnded(context.sessionManager.awaitLateLaunchLine(session.id, signal), signal)) {
        atInput = await reachInput();
        agentLeft = await untilEnded(context.sessionManager.hasAgentLeft(session.id), signal);
      }
      if (agentLeft) {
        if (resumed) throw new ResumeFailedError(adapter.name, 'exited', cliTarget?.kind ?? 'local');
        throw exitedAsItStarted();
      }
      // A shell that ended while that looked answers false there, and is no stall waiting on the person.
      const afterLook = context.sessionManager.getSession(session.id);
      if (!afterLook || afterLook.status === 'exited') throw exitedAsItStarted();
      // Asked again: the person may have answered the screen, and typed a prompt, during the looks
      // above. A stall set after that prompt would outlast the turn it started.
      if (!atInput && !await untilEnded(context.sessionManager.awaitInputReady(session.id, 0), signal)) {
        // A sign-in or a trust prompt, most often. It stays up, and its bar shows, for the person to answer.
        stalled = true;
        context.sessionManager.setStartStalled(session.id, true);
        // A refusal reaches no report, so the stall is judged now, on the screen it stopped at (DESKTOP-2J).
        context.sessionManager.noteDesignAgentStalledAtStart(session.id, warmed.has(taskId));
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
  // Before the session leaves the manager, which clears the readings this writes.
  captureDesignAgentUsageInProject(context.sessionManager, session);
  recordDesignAgentTurns(context, session);
  forgetDesignAgentEffort(sessionId);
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
  // The served build goes with the last Design agent of its task, never with one a new start replaces.
  if (!starting.has(taskId) && !liveDesignAgentOf(context, taskId)) await stopDesignServe(taskId);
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
    if (!designedTasks.has(taskId)) {
      await stopDesignServe(taskId);
      return;
    }
    const inFlight = starting.get(taskId);
    if (inFlight) {
      startAborts.get(taskId)?.abort();
      // report-ok: designAgentSessionFor reports a failed start; this only waits for it to settle.
      await inFlight.catch(() => undefined);
    }
    await Promise.all(designAgentSessionsOf(context, taskId).map((session) => endDesignAgentSession(context, session.id)));
    // After the agents, since a start that settled during the wait may have begun one (#1495).
    await stopDesignServe(taskId);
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
  // Every served build of the project too, whether or not its task is still in `designedTasks`.
  await Promise.all([...taskIds.map((taskId) => stopDesignAgentsOf(context, taskId)), stopDesignServesOfProject(projectId)]);
}
