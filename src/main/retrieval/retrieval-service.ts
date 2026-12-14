/**
 * Singleton orchestrator for conversation-memory indexing and the semantic
 * layer. Mirrors `prRefreshScheduler`'s lifecycle contract (deferred off the IPC
 * critical path, project-switch guarded, explicitly torn down on
 * switch/delete/shutdown, all timers `.unref()`'d). Owns:
 *  - the live finalize hooks (SessionManager 'exit' + suspended 'session-changed'),
 *  - a live turn-boundary hook (SessionManager 'activity' -> idle/permission) that
 *    re-indexes the active session so an in-progress conversation is searchable,
 *  - the per-open backfill sweep,
 *  - local model-file download orchestration,
 *  - a serial job chain (one indexing job in flight at a time - INDEXING only;
 *    embedding is owned entirely by `embedEngine`, see embedder/embed-engine.ts),
 *  - config gating and synchronous shutdown (also disposes the embed worker,
 *    via embedEngine.dispose()).
 *
 * Indexing (this file) and embedding (embed-engine.ts) are deliberately split:
 * lifecycle/navigation events here only INDEX (a cheap diff-upsert) and flag a
 * project dirty via `embedEngine.markDirty()`. They never embed inline, so a
 * project switch performs zero synchronous embedding work - the felt hardware
 * spike on switching back to a churning project is impossible by construction.
 * The central engine alone drains pending embeddings, duty-cycle throttled.
 *
 * It reuses the existing SessionManager events rather than patching the four
 * PTY-layer finalize call sites, keeping all agent knowledge behind the adapter
 * boundary.
 */

import fs from 'node:fs';
import { retrievalClient } from './retrieval-client';
import { searchCommandTerminalConversationsIn } from './retrieval-queries';
import type { CommandTerminalHistorySearchResult } from '../../shared/types';
import type { IndexAllStatus, ProjectIndexRead } from './worker/index-status';
import type { IndexSweepResult, IndexSweepSteps } from './worker/index-methods';
import { collectRemoteTargets } from './remote-targets';
import { agentRegistry } from '../agent/agent-registry';
import { codeStatus, createBranchSizes } from './code/code-status';
import { resolveProjectDefaultBaseBranch } from '../ipc/helpers/default-base-branch';
import { graphService } from './graph-facade';
import {
  NO_SOURCE, sourceStatusOf, sumIndexCounts, summaryStatusOf, waitingCorporaOf, type SummaryActivity,
} from '../../shared/retrieval/index-summary';
import { createSummaryScheduler } from './summary/summary-scheduler';
import { resolveAnswerRun } from './answer-run';
import { codeSweepPlan, taskSummariesOn, type CodeSweepPlan } from '../../shared/retrieval/answer-agent';
import { withAnswerRunDirectory } from '../agent/shared/answer-run-directory';
import { startRecordedCall } from '../background-calls/record-background-call';
import { backgroundCallSink } from '../ipc/helpers/background-call-sink';
import { embedEngine } from './embedder/embed-engine';
import { resolveEmbeddingModel, type EmbeddingModelDef } from './embedder/embedding-config';
import { isEmbeddingModelPresent, downloadEmbeddingModel } from './embedder/embedding-model';
import { isLocalEmbeddingSupported } from './embedder/embedding-runtime-support';
import { requiresUserInteraction } from '../../shared/activity-engine/activity-state';
import { isRuntimeDefect } from '../../shared/error-reporting/handled-error-copy';
import { createChokepointReporter } from '../analytics/handled-report';
import type { IpcContext } from '../ipc/ipc-context';
import type { Embedder } from './types';
import type {
  KnowledgeGraphStatus, KnowledgeGraphSemanticState, KnowledgeGraphModelState, KnowledgeGraphSummaryStatus, KnowledgeGraphCodeStatus, SummaryChoice, Project, ActivityState,
  KnowledgeGraphRebuildPlan, KnowledgeGraphSourcesStatus, KnowledgeGraphIndexCounts, KnowledgeGraphIndexCorpus,
} from '../../shared/types';

/**
 * A failure in main's own indexing code that reached only the log: an indexing job on the
 * serial chain (`job`), and the embedding model's download (`model_download`). What the
 * retrieval worker answers is reported where its reply lands (`reportFailedCall`).
 */
export const retrievalServiceReporter = createChokepointReporter('retrieval_service');

/** Grace period after a finalize event before indexing, so the agent CLI has
 *  flushed its native history file.
 *
 *  Must also OUTLAST one suspend's two reports, or the per-session debounce
 *  below cannot coalesce them. `SessionManager.suspend` emits `session-changed`
 *  immediately and again after `gracefulPtyShutdown`, which is up to
 *  `gracePeriodMs` (1500) + `killPropagationMs` (1500) = 3000ms later when the
 *  agent needs a force-kill. At 2000ms the first timer fired and cleared itself
 *  before the trailing report arrived, so the slow path - the one that most
 *  needs the later, fuller read of the transcript - was the one that still
 *  indexed twice. Kept above that worst case with a margin. */
const FINALIZE_DEBOUNCE_MS = 3500;
/** Grace period after a turn completes (session goes idle / awaits permission)
 *  before a live re-index, so a burst of activity transitions within a turn
 *  coalesces into one index and the CLI has flushed the new turn to disk. */
const LIVE_INDEX_DEBOUNCE_MS = 1500;
/** Grace after a Command Terminal conversation ends before its text is read. A
 *  Stop removes the terminal's row before the agent has finished exiting, which
 *  was measured at 0.3 to 2 s after the close and once at 4 s, so this outlasts
 *  that. An agent slower still is caught by the next project-open sweep. */
const COMMAND_TERMINAL_INDEX_DEBOUNCE_MS = 5000;
/** Grace after a board change before its task records are re-read, so a drag
 *  or a burst of agent edits settles into one sweep. */
const TASK_RECORD_DEBOUNCE_MS = 2000;
/** How long after launch a read of a project's WHOLE default branch waits
 *  (`CommitSweepOptions.allowFullRead`, and a first code fill): past the
 *  startup's own disk and CPU load, where the same commit read stalled main
 *  for up to 1.5 s. */
const BRANCH_FULL_READ_DELAY_MS = 60_000;
/** When whole-branch reads may start. This module loads at launch. */
const branchFullReadsFrom = Date.now() + BRANCH_FULL_READ_DELAY_MS;

let attached = false;
let disposed = false;
let activeSweepProjectId: string | null = null;
/** The project-open sweep running in the worker, so a switch can stop it. */
let activeSweepJobId: string | null = null;
let sweepJobCounter = 0;
/** Serial job chain: one INDEXING job runs at a time. Embedding is no longer
 *  chained here - it is owned entirely by embedEngine's own drain loop. */
let jobChain: Promise<void> = Promise.resolve();
const pendingTimers = new Set<NodeJS.Timeout>();
/** Per-session trailing-debounce timers for live (turn-boundary) re-indexing. */
const liveIndexTimers = new Map<string, NodeJS.Timeout>();
/** Per-session trailing-debounce timers for finalize (suspend / exit) indexing. */
const finalizeIndexTimers = new Map<string, NodeJS.Timeout>();
/** Per-conversation trailing-debounce timers for Command Terminal text. */
const commandTerminalIndexTimers = new Map<string, NodeJS.Timeout>();
/** Per-session trailing-debounce timers for the transcript archive. */
const archiveTimers = new Map<string, NodeJS.Timeout>();
/** Per-project trailing-debounce timers for task-record re-reads. */
const taskRecordTimers = new Map<string, NodeJS.Timeout>();
/** Per-project timers for a whole-branch commit read put off past startup. */
const deferredBranchTimers = new Map<string, NodeJS.Timeout>();

// Model-file download state (downloading the local embedding model to disk).
// The embed WORKER and its warm-hold / crash / device state live in
// embedEngine, not here.
let modelDownloadState: 'idle' | 'downloading' | 'error' = 'idle';
let modelDownloadProgress = 0;
/** Which model id is currently downloading (a switch mid-download retriggers). */
let downloadingModelId: string | null = null;

function isIndexingEnabled(context: IpcContext): boolean {
  try {
    return context.configManager.load().knowledgeGraph?.indexingEnabled !== false;
  } catch {
    return true;
  }
}

/** The Knowledge Graph is on: enabled in config, on a platform its local model
 *  can load on (`isLocalEmbeddingSupported`). Off on Intel macOS whatever the
 *  config says, so the model is never downloaded there. */
function isSemanticEnabled(context: IpcContext): boolean {
  if (!isLocalEmbeddingSupported()) return false;
  try {
    return context.configManager.load().knowledgeGraph?.enabled === true;
  } catch {
    return false;
  }
}

/** The user-selected embedding model (or the default). */
function selectedModel(context: IpcContext): EmbeddingModelDef {
  try {
    return resolveEmbeddingModel(context.configManager.load().knowledgeGraph?.localModel);
  } catch {
    return resolveEmbeddingModel(undefined);
  }
}

/** Human-readable name for the execution provider the worker reported ready on. */
function humanizeBackend(device: string | null | undefined): string | undefined {
  switch (device) {
    case 'dml': return 'DirectML (GPU)';
    case 'webgpu': return 'WebGPU (GPU)';
    case 'cpu': return 'CPU';
    default: return device ?? undefined;
  }
}

function chain(job: () => Promise<unknown>): void {
  jobChain = jobChain.then(() => job()).then(
    () => undefined,
    (error) => {
      // The index stops updating for whatever this job covered, with only the log line below
      // to say so. What the worker answered was judged where its reply landed
      // (reportFailedCall), and a worker that is down is an expected class. So only a runtime
      // defect is sent here: the worker's own are already marked reported, which leaves a
      // throw from main's job code.
      if (isRuntimeDefect(error)) retrievalServiceReporter.report(error, { tags: { stage: 'job' } });
      console.warn('[retrieval] job failed:', error);
    },
  );
}

/** `chain`, for a caller that waits on the job and handles its failure. */
function onChain(job: () => Promise<unknown>): Promise<void> {
  const run = jobChain.then(() => job()).then(() => undefined);
  jobChain = run.catch(() => undefined);
  return run;
}

/**
 * Some of a project's sweeps, run by the retrieval worker (`index.sweep`).
 * Always awaited on the job chain, so two sweeps of one project never
 * interleave: a commit sweep that did would delete what a newer one wrote.
 * A background job, so it has no call budget.
 */
function sweepInWorker(projectId: string, steps: IndexSweepSteps, jobId?: string): Promise<IndexSweepResult> {
  return retrievalClient.call(
    'index.sweep',
    { ...steps, projectId, jobId, remoteTargets: collectRemoteTargets(agentRegistry) },
    { timeoutMs: null },
  );
}

/** One session's conversation re-read by the worker (`index.session`). */
function indexSessionInWorker(
  context: IpcContext,
  projectId: string,
  sessionId: string,
  finished: boolean,
): Promise<unknown> {
  return retrievalClient.call('index.session', {
    projectId,
    sessionId,
    subagents: finished,
    changes: finished ? { projectPath: projectPathFor(context, projectId) } : null,
    remoteTargets: collectRemoteTargets(agentRegistry),
  }, { timeoutMs: null });
}

/** Stop the project-open sweep the worker is running, if any. */
function cancelActiveSweep(): void {
  if (!activeSweepJobId) return;
  retrievalClient.notifyRunning('job.cancel', { jobId: activeSweepJobId });
  activeSweepJobId = null;
}

/** The storage upkeep running in the worker, if any, and its current job. */
let storageUpkeep: { projectId: string; jobId: string } | null = null;

/**
 * Stop the storage upkeep, when it is this project's (or any, with no id): its
 * current step in the worker, and the steps after it, which its chain skips
 * once `storageUpkeep` is no longer its own. A delete calls this before the
 * worker closes the database, so no later step asks for a project being
 * deleted (Sentry DESKTOP-61). The next open carries on where it stopped.
 */
function cancelStorageUpkeep(projectId?: string): void {
  if (!storageUpkeep) return;
  if (projectId != null && storageUpkeep.projectId !== projectId) return;
  retrievalClient.notifyRunning('job.cancel', { jobId: storageUpkeep.jobId });
  storageUpkeep = null;
}

/**
 * One-time storage work for databases older releases wrote, in the worker:
 * legacy raw transcripts into pieces, misfiled ones into their own project
 * (`transcripts.convertLegacy`), the conversation vectors into a vec0 table at
 * chunk size 128 (`vec.migrateLayout`), then the index's own indexes, each in
 * a quiet moment (`index.buildWhenQuiet`). Off the job chain: they touch only
 * their own tables, and on a large install they run for minutes the indexing
 * should not wait behind. One project at a time; a project switch stops it,
 * and the next open carries on where it stopped.
 *
 * This is the permanent upgrade path, not a temporary one: an install can skip
 * releases, and a project can stay unopened for any length of time, so a
 * database older releases wrote can arrive at any later version. Once a
 * project is upgraded every step finds nothing to do and returns at once.
 */
function upgradeProjectStorage(context: IpcContext, projectId: string): void {
  if (storageUpkeep?.projectId === projectId) return;
  cancelStorageUpkeep();
  sweepJobCounter += 1;
  const upkeep = { projectId, jobId: `upkeep-${sweepJobCounter}` };
  storageUpkeep = upkeep;
  let otherProjectIds: string[] = [];
  try {
    otherProjectIds = context.projectRepo.list().map((project) => project.id).filter((id) => id !== projectId);
  } catch {
    // Converted in place, then: a misfiled transcript stays where it is.
  }
  void (async () => {
    const converted = await retrievalClient.call(
      'transcripts.convertLegacy',
      { projectId, otherProjectIds, jobId: upkeep.jobId },
      { timeoutMs: null },
    );
    if (converted.converted > 0) {
      console.log(`[retrieval] converted ${converted.converted} legacy transcripts (${Math.round(converted.bytes / 1024 / 1024)} MB), ${converted.moved} moved to their own project`);
    }
    if (storageUpkeep !== upkeep) return;
    sweepJobCounter += 1;
    upkeep.jobId = `upkeep-${sweepJobCounter}`;
    await retrievalClient.call('vec.migrateLayout', { projectId, jobId: upkeep.jobId }, { timeoutMs: null });
    if (storageUpkeep !== upkeep) return;
    sweepJobCounter += 1;
    upkeep.jobId = `upkeep-${sweepJobCounter}`;
    await retrievalClient.call('index.buildWhenQuiet', { projectId, jobId: upkeep.jobId }, { timeoutMs: null });
  })().catch((error) => {
    console.warn('[retrieval] storage upkeep stopped:', error instanceof Error ? error.message : error);
  }).finally(() => {
    if (storageUpkeep === upkeep) storageUpkeep = null;
  });
}

function scheduleFinalizeIndex(context: IpcContext, sessionId: string): void {
  if (disposed || !isIndexingEnabled(context)) return;
  // Per-session TRAILING debounce, like scheduleLiveIndex below. One suspend
  // now reports twice - once when the status is marked, once after the graceful
  // PTY shutdown, so the UI does not wait seconds to drop the session - and a
  // suspend followed by an exit already reported twice before that. Without a
  // per-session timer each report booked its own indexing pass over the same
  // transcript. Keeping only the LAST one is also the more correct read: the
  // later a finalize runs, the more of the agent's final flush it sees.
  const existing = finalizeIndexTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(existing);
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    finalizeIndexTimers.delete(sessionId);
    if (disposed || !isIndexingEnabled(context)) return;
    // Transient (command-terminal) sessions have no DB row; skip them.
    if (context.sessionManager.getSession(sessionId)?.transient) return;
    const projectId = context.sessionManager.getSessionProjectId(sessionId);
    if (!projectId) return;
    const indexFinished = (): void => chain(async () => {
      // Finished: the worker also walks the subagents' token usage, which
      // happens HERE and in the project-open sweep, never on the live
      // turn-boundary path (a running fan-out rewrites its subagent directory
      // on every driver turn, so doing it there would re-walk on each one),
      // and reads the files the session changed from what it just indexed.
      await indexSessionInWorker(context, projectId, sessionId, true);
      // Flag the project dirty; embedEngine's own drain loop embeds the
      // freshly indexed chunks in the background, duty-cycle throttled. This
      // does NOT embed inline - that is the whole point of the split.
      embedEngine.markDirty(projectId);
    });
    // A session on a host whose transcript is an export has its last one on the
    // way. Waited for outside the chain, which is one queue for every project:
    // inside it, a release held up on a dropped link would hold all indexing.
    const settled = context.sessionManager.remoteTranscriptSettled(sessionId);
    if (settled) {
      void settled.then(() => {
        if (!disposed) indexFinished();
      });
    } else {
      indexFinished();
    }
  }, FINALIZE_DEBOUNCE_MS);
  timer.unref();
  pendingTimers.add(timer);
  finalizeIndexTimers.set(sessionId, timer);
}

/**
 * Debounced live re-index at a turn boundary. Fired when a session transitions
 * to "requires user interaction" (idle / permission) - i.e. the agent finished a
 * message and paused - so the current conversation becomes searchable within
 * ~1.5s instead of only after the session finalizes. This is a per-session
 * TRAILING debounce: rapid transitions within one turn reset the timer, so an
 * active session is indexed once per settled turn, never per event. It stays
 * cheap because `indexSession` diff-upserts (an unchanged transcript is a
 * no-op) and embedding the new chunks happens later, in the background, via
 * embedEngine's own duty-cycle-throttled drain loop - never inline here.
 *
 * Deliberately does NOT walk subagent usage. That no-op property is what makes
 * this path cheap, and it does not hold for a live fan-out: the subagents write
 * to their own files continuously, so their directory signature changes on every
 * driver turn and each one would pay a full re-walk. Finalize and the sweep own
 * that walk.
 */
function scheduleLiveIndex(context: IpcContext, sessionId: string): void {
  if (disposed || !isIndexingEnabled(context)) return;
  const existing = liveIndexTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    liveIndexTimers.delete(sessionId);
    if (disposed || !isIndexingEnabled(context)) return;
    // Transient (command-terminal) sessions have no DB row; skip them.
    if (context.sessionManager.getSession(sessionId)?.transient) return;
    const projectId = context.sessionManager.getSessionProjectId(sessionId);
    if (!projectId) return;
    chain(async () => {
      await indexSessionInWorker(context, projectId, sessionId, false);
      embedEngine.markDirty(projectId);
    });
  }, LIVE_INDEX_DEBOUNCE_MS);
  timer.unref();
  liveIndexTimers.set(sessionId, timer);
}

/**
 * Archive a session's conversation (`archive.session`, the worker's
 * `transcript-archive.ts`) once a turn has settled, or it was suspended or
 * exited. NOT gated on the indexing switch: the archive keeps a conversation
 * readable after the agent CLI deletes its file, which is not search, and it
 * needs no model. A per-session trailing debounce, like the index's: the later
 * read sees more of the agent's flush, and a burst of reports is one walk.
 *
 * The project is read when it is scheduled, since an exited session can leave
 * the registry before the timer fires.
 */
function scheduleArchive(context: IpcContext, sessionId: string, delayMs: number): void {
  if (disposed) return;
  const session = context.sessionManager.getSession(sessionId);
  // A Command Terminal and a workflow's own agent have no session record.
  if (session?.transient || session?.workflowId) return;
  const projectId = context.sessionManager.getSessionProjectId(sessionId);
  if (!projectId) return;
  const existing = archiveTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(existing);
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    archiveTimers.delete(sessionId);
    if (disposed) return;
    chain(() => retrievalClient.call(
      'archive.session',
      { projectId, sessionId, remoteTargets: collectRemoteTargets(agentRegistry) },
      { timeoutMs: null },
    ));
  }, delayMs);
  timer.unref();
  pendingTimers.add(timer);
  archiveTimers.set(sessionId, timer);
}

/**
 * The project-open archive pass (`archive.sweep`): purge archives no session
 * names, then archive every conversation whose file changed, oldest first. On
 * the job chain, so it never runs beside the index sweep, and cancellable by a
 * project switch like it. Whatever the indexing switch says.
 */
function scheduleArchiveSweep(context: IpcContext, projectId: string): void {
  chain(async () => {
    if (disposed || context.currentProjectId !== projectId || activeSweepProjectId !== projectId) return;
    sweepJobCounter += 1;
    const jobId = `archive-${sweepJobCounter}`;
    activeSweepJobId = jobId;
    try {
      const result = await retrievalClient.call(
        'archive.sweep',
        { projectId, jobId, remoteTargets: collectRemoteTargets(agentRegistry) },
        { timeoutMs: null },
      );
      if (result.archived > 0 || result.purged > 0) {
        console.log(`[retrieval] archived ${result.archived} conversations, purged ${result.purged}`);
      }
    } finally {
      if (activeSweepJobId === jobId) activeSweepJobId = null;
    }
  });
}

/** False once a project is deleted, or hidden because its host was removed: a
 *  hidden one's index waits for it to come back. A context that cannot say
 *  counts it as present, so a missing repository never silently stops indexing. */
function projectStillExists(context: IpcContext, projectId: string): boolean {
  try {
    return context.projectRepo.getById(projectId) != null;
  } catch {
    return true;
  }
}

/** A project's root, so a changed file in its main checkout reads repo-relative. */
function projectPathFor(context: IpcContext, projectId: string): string | null {
  try {
    return context.projectRepo.getById(projectId)?.path ?? null;
  } catch {
    return null;
  }
}

/**
 * The commit sweep's step: a project's commits on its default branch, brought
 * up to date. The branch is the one a task's worktree branches from (board
 * default, config default, `main`). One `git rev-parse` when the branch has
 * not moved. A read of the whole branch waits until a minute after launch
 * (decided here, since a restarted worker would start that minute again),
 * then runs on its own (`afterSweep`).
 */
function commitStep(context: IpcContext, projectPath: string | null): IndexSweepSteps['commits'] {
  if (!projectPath) return undefined;
  return { projectPath, baseBranch: baseBranchFor(context, projectPath), allowFullRead: Date.now() >= branchFullReadsFrom };
}

/** What a sweep does with the source code index (`codeSweepPlan`). */
function codePlan(context: IpcContext): CodeSweepPlan {
  return codeSweepPlan(() => {
    const config = context.configManager.load().knowledgeGraph;
    // Code is found by meaning only, so with no model to embed it the index
    // would chunk thousands of passages that never get a vector.
    return config && !isLocalEmbeddingSupported() ? { ...config, enabled: false } : config;
  });
}

/**
 * The source code sweep's step: brought up to date with the default branch
 * while source code is switched on, and cleared when it is switched off. One
 * `git rev-parse` when the branch has not moved; the first fill waits until a
 * minute after launch, like a whole-branch commit read.
 */
function codeStep(context: IpcContext, projectPath: string | null): IndexSweepSteps['code'] {
  const plan = codePlan(context);
  return {
    plan,
    projectPath,
    baseBranch: plan === 'index' && projectPath ? baseBranchFor(context, projectPath) : 'main',
    allowFullRead: Date.now() >= branchFullReadsFrom,
  };
}

/** A whole-branch read the sweep put off runs once it may. */
function afterSweep(context: IpcContext, projectId: string, result: IndexSweepResult): void {
  if (result.commits?.deferred || result.code?.deferred) sweepAgainAfterStartup(context, projectId);
}

/** The branch a project's commits and code are read from: the one a task's
 *  worktree branches from (board default, config default, `main`). */
function baseBranchFor(context: IpcContext, projectPath: string): string {
  try {
    return resolveProjectDefaultBaseBranch(context, projectPath);
  } catch {
    // An unreadable config keeps the `main` default, as a worktree would.
    return 'main';
  }
}

/** Queue the record sweeps again once whole-branch reads may run: a read put
 *  off at startup then happens on its own. */
function sweepAgainAfterStartup(context: IpcContext, projectId: string): void {
  if (deferredBranchTimers.has(projectId) || disposed) return;
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    deferredBranchTimers.delete(projectId);
    queueRecordSweeps(context, projectId);
  }, Math.max(0, branchFullReadsFrom - Date.now()));
  timer.unref();
  pendingTimers.add(timer);
  deferredBranchTimers.set(projectId, timer);
}

/** Resolves once whole-branch reads may run. The summary pass waits on it, so
 *  the first summaries after launch are written with their commits rather than
 *  written without and rewritten a minute later. */
function untilBranchFullReads(): Promise<void> {
  const waitMs = branchFullReadsFrom - Date.now();
  if (waitMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    timer.unref();
  });
}

/**
 * Re-read a project's task records, session changes, commits and source code
 * on the serial job chain, and flag the project for the embedding drain when
 * anything changed. A sweep with nothing to do reads a few small tables and
 * writes nothing (the commits and code cost a `git rev-parse` each), so this
 * is safe to ask for whenever the board or a conversation may have moved.
 */
function queueRecordSweeps(context: IpcContext, projectId: string): void {
  if (disposed || !isIndexingEnabled(context)) return;
  chain(async () => {
    // Checked when the job runs, not when it was queued: a board-change or
    // startup timer can fire after the project was deleted, and opening its
    // database would create an empty one again.
    if (!projectStillExists(context, projectId)) return;
    const projectPath = projectPathFor(context, projectId);
    const result = await sweepInWorker(projectId, {
      // A deleted task or session leaves its documents in the index until
      // here; the delete itself touches no index row.
      purge: 'state',
      tasks: true,
      changes: { projectPath },
      commits: commitStep(context, projectPath),
      code: codeStep(context, projectPath),
    });
    afterSweep(context, projectId, result);
    const { purged, tasks, changes, commits, code } = result;
    if ((tasks?.indexed ?? 0) > 0 || (tasks?.removed ?? 0) > 0 || (changes?.indexed ?? 0) > 0 || (code?.indexed ?? 0) > 0) {
      embedEngine.markDirty(projectId);
    }
    if (purged > 0 || (tasks?.indexed ?? 0) > 0 || (tasks?.removed ?? 0) > 0 || (changes?.indexed ?? 0) > 0
      || (commits?.indexed ?? 0) > 0 || (commits?.removed ?? 0) > 0 || (commits?.relinked ?? 0) > 0
      || (code?.indexed ?? 0) > 0 || (code?.removed ?? 0) > 0) {
      // An open Knowledge Graph re-reads its snapshot, so the Index panel
      // counts what was just indexed. The map itself does not move.
      graphService.notifyChanged(projectId);
    }
  });
}

/** Task summaries are wanted: switched on (the default, `taskSummariesOn`),
 *  with indexing and semantic search on, since the Knowledge Graph needs both.
 *  With no agent chosen the pass resolves no writer, so nothing is spent. Never
 *  where the local model cannot load, so no agent call is spent on summaries
 *  for a Knowledge Graph that cannot run. */
function summariesEnabled(context: IpcContext): boolean {
  if (!isLocalEmbeddingSupported()) return false;
  try {
    const config = context.configManager.load().knowledgeGraph;
    return config?.indexingEnabled !== false && config?.enabled === true && taskSummariesOn(config);
  } catch {
    return false;
  }
}

/**
 * Writes task summaries in the background with the Knowledge Graph's agent and its model,
 * at the adapter's recommended effort whatever the chosen one (`agentJobChoice`).
 * With no agent chosen it resolves no writer and does nothing. A summary batch
 * runs with no tool at all; it summarizes what it is handed.
 */
const summaryScheduler = createSummaryScheduler<IpcContext>({
  isEnabled: summariesEnabled,
  // A deleted project reads no fingerprint and gets no writer, so its pass does
  // nothing: a board-change timer or a retry can fire after the delete, and
  // opening its database would create an empty one again.
  readFingerprint: (context, projectId) => (
    projectStillExists(context, projectId)
      ? retrievalClient.call('summary.fingerprint', { projectId }, { timeoutMs: null })
      : null
  ),
  resolveWriter: async (context, projectId) => {
    if (!projectStillExists(context, projectId)) return null;
    const resolved = await resolveAnswerRun(context, projectId, 'summary', { withSearch: false, job: 'summary' });
    summaryChoice = resolved.ok ? { agent: resolved.run.agentName, model: resolved.run.model, effort: resolved.run.effort } : null;
    if (!resolved.ok) return null;
    const run = resolved.run;
    return {
      agent: run.agentName,
      model: run.model,
      effort: run.effort,
      // Each batch is one background call in the project's ledger. A batch
      // covers about ten tasks, so the call names none.
      write: (prompt) => startRecordedCall(backgroundCallSink(context), {
        projectId,
        job: 'task_summary',
        taskId: null,
        swimlaneId: null,
        agent: run.agentName,
        requestedModel: run.model,
        effort: run.effort,
      }, (onUsage) => withAnswerRunDirectory((runDirectory) => (
        run.answerFromContext(prompt, run.cliPath, run.answerHome, run.model, {
          effort: run.effort,
          runDirectory,
          onUsage,
          accountEnv: run.account?.env,
        })
      ))).done,
    };
  },
  // A summary is part of its task's record, so the record re-reads, and the
  // map's region names read summaries. Renamed at once when the backfill has
  // caught up, and otherwise at most every few minutes.
  onWritten: (context, projectId, caughtUp) => {
    queueRecordSweeps(context, projectId);
    graphService.requestRegionNames(projectId, caughtUp);
  },
  // An open Knowledge Graph re-reads the project's snapshot, which carries what
  // the scheduler is doing, so its Index panel never shows a pass that ended.
  onStatusChanged: (projectId) => pushSummaryActivity(projectId),
  // The files a task changed and its commits are part of what its summary is
  // written from. Cheap once caught up; on a cold start (which skips the
  // project-open sweep) it is what keeps the first summaries from being written
  // without them.
  //
  // On the job chain, like every other sweep: two commit sweeps of one project
  // interleaving at their awaits let the older one delete what the newer one
  // wrote. The startup wait sits between the two, off the chain, so it holds
  // up no other indexing.
  beforePass: async (context, projectId) => {
    const projectPath = projectPathFor(context, projectId);
    await onChain(() => sweepInWorker(projectId, { changes: { projectPath } }));
    await untilBranchFullReads();
    await onChain(async () => afterSweep(context, projectId, await sweepInWorker(projectId, { commits: commitStep(context, projectPath) })));
  },
});

/**
 * What a summary would be written with now: the Knowledge Graph's agent, its model and the
 * recommended effort main resolves for a summary, or null while summaries are off
 * or wait for a choice. Kept
 * here because a caught-up board never resolves a writer (the fingerprint skip),
 * so a settings change refreshes it (`refreshSummaryChoice`) rather than waiting
 * for a pass. The status poll reads it without resolving anything.
 */
let summaryChoice: SummaryChoice | null = null;
let summaryChoiceRefresh: Promise<void> | null = null;
/** Bumped by each refresh, so one started under older settings cannot land
 *  after a newer one and leave its stale choice in place. */
let summaryChoiceGeneration = 0;
/** The writer a refresh last resolved, by project: what a settings change is
 *  compared with to decide whether it may end a failure backoff. Not
 *  `summaryChoice`, which a reconcile nulls before its refresh lands, and which
 *  holds whichever project was open last. Only a writer is kept: summaries
 *  switched off or a resolve that failed says nothing about which one runs next. */
const resolvedSummaryChoices = new Map<string, SummaryChoice>();

/**
 * What a summary would be written with now, for Rebuild and its plan, or null
 * while summaries are off or wait for a choice (nothing to rewrite then).
 * Resolved through the writer's own rule so the two can never disagree.
 */
async function resolveRewriteChoice(context: IpcContext): Promise<SummaryChoice | null> {
  if (disposed || !summariesEnabled(context)) return null;
  const homeProjectId = context.currentProjectId ?? context.projectRepo.list()[0]?.id;
  if (!homeProjectId) return null;
  const resolved = await resolveAnswerRun(context, homeProjectId, 'summary', { withSearch: false, job: 'summary' }).catch(() => null);
  if (!resolved?.ok) return null;
  const choice = { agent: resolved.run.agentName, model: resolved.run.model, effort: resolved.run.effort };
  summaryChoice = choice;
  return choice;
}

function sameSummaryChoice(left: SummaryChoice | null, right: SummaryChoice | null): boolean {
  if (left === null || right === null) return left === right;
  return left.agent === right.agent && left.model === right.model && left.effort === right.effort;
}

/**
 * Re-resolve `summaryChoice` from the current settings. One at a time, except
 * after a settings change (`force`): a refresh already in flight read the old
 * settings, so a new one starts and the old one's result is dropped.
 */
function refreshSummaryChoice(context: IpcContext, options: { force?: boolean } = {}): void {
  if (disposed || (summaryChoiceRefresh && !options.force)) return;
  summaryChoiceGeneration += 1;
  const generation = summaryChoiceGeneration;
  const projectId = context.currentProjectId;
  const enabled = summariesEnabled(context);
  if (!projectId || !enabled) {
    summaryChoice = null;
    summaryChoiceRefresh = null;
    if (!enabled) refreshFoundWriter = false;
    return;
  }
  summaryChoiceRefresh = resolveAnswerRun(context, projectId, 'summary', { withSearch: false, job: 'summary' })
    .then((resolved) => {
      if (generation !== summaryChoiceGeneration) return;
      summaryChoice = resolved.ok ? { agent: resolved.run.agentName, model: resolved.run.model, effort: resolved.run.effort } : null;
      if (summaryChoice) resolvedSummaryChoices.set(projectId, summaryChoice);
      noteRefreshedWriter(context, summaryChoice !== null);
    })
    .catch(() => {
      if (generation !== summaryChoiceGeneration) return;
      summaryChoice = null;
      // Read as a refresh that found no writer, so the next one that finds a
      // writer asks every project.
      noteRefreshedWriter(context, false);
    })
    .finally(() => {
      if (generation === summaryChoiceGeneration) summaryChoiceRefresh = null;
    });
}

/**
 * What the summary scheduler is doing for a project, as the map's Index panel
 * (through its snapshot, `graph-facade.ts`) and the Settings card read it.
 */
function summaryActivityFor(projectId: string): SummaryActivity {
  const scheduler = summaryScheduler.status(projectId);
  return {
    skipped: summaryScheduler.skipped(projectId),
    state: scheduler.state,
    retryInMs: scheduler.retryAtMs === null ? null : Math.max(0, scheduler.retryAtMs - Date.now()),
    choice: summaryChoice,
  };
}

/**
 * How long a project's summary state must hold before an open Knowledge Graph
 * is told. Every board change asks for a pass, and on a caught-up board that
 * pass is writing for about 5 ms before the fingerprint skips it: without the
 * wait, each drag would push two snapshot re-reads for nothing.
 */
const SUMMARY_PUSH_DEBOUNCE_MS = 250;
/** Projects with a push timer armed; `pendingTimers` holds the timers. */
const summaryPushTimers = new Set<string>();
/**
 * What each project's last snapshot carried, as the Index line reads it. Set on
 * every snapshot read, not only on a push: a map read mid-pass shows `writing`,
 * and a pass that ends before the push timer must still be pushed to clear it.
 * A project with no entry is on no map, so nothing is pushed for it: the
 * launch's ask of every project would otherwise push twice per project, and
 * an open map re-reads its own snapshot on a push for any project.
 */
const shownSummaryActivity = new Map<string, string>();

/** What the map's line changes on. The retry time is left out: the line's
 *  countdown is read with each snapshot, and a new time alone is no reason to
 *  push one, unlike the scheduler's own change report. */
function summaryActivityKey(activity: SummaryActivity): string {
  return `${activity.state}|${activity.skipped}`;
}

/** Tell an open Knowledge Graph that a project's summary state settled on something new. */
function pushSummaryActivity(projectId: string): void {
  if (disposed || summaryPushTimers.has(projectId)) return;
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    summaryPushTimers.delete(projectId);
    const shown = shownSummaryActivity.get(projectId);
    // No snapshot has read it, so no map shows it.
    if (shown === undefined) return;
    const key = summaryActivityKey(summaryActivityFor(projectId));
    if (shown === key) return;
    shownSummaryActivity.set(projectId, key);
    graphService.notifyChanged(projectId);
  }, SUMMARY_PUSH_DEBOUNCE_MS);
  timer.unref();
  pendingTimers.add(timer);
  summaryPushTimers.add(projectId);
}

/** One indexed project as the map's panel counts it: the worker's counts, and
 *  what the summary scheduler is doing. */
function indexCountsOf(read: ProjectIndexRead): KnowledgeGraphIndexCounts {
  return {
    corpora: read.corpora,
    summaries: { ...read.summaries, ...summaryActivityFor(read.projectId) },
  };
}

/**
 * Every indexed project's summaries for the Index card's Task summaries line,
 * the time left at the app's measured rate. Read on the Knowledge Graph tab's
 * status poll while semantic search is on, with the switch off too: switching
 * summaries on starts writing at once, so the line gives the backfill's size
 * before it is on.
 */
function summaryStatusFor(context: IpcContext, summed: KnowledgeGraphIndexCounts): KnowledgeGraphSummaryStatus {
  // Never resolved yet this run (or waiting on a choice): resolve it for the
  // next poll. A settings change refreshes it too.
  if (summaryChoice === null) refreshSummaryChoice(context);
  return summaryStatusOf(summed.summaries, summaryScheduler.writtenPerMinute());
}

/**
 * Every indexed project's always-indexed sources for their lines in the Index
 * card: conversations, tasks, commits, the time left at the embed engine's rate.
 * An embedded source waits while any passage lacks a vector for the selected
 * model; a keyword-only one never does.
 */
function sourcesStatusFor(summed: KnowledgeGraphIndexCounts, semanticAvailable: boolean): KnowledgeGraphSourcesStatus {
  const sourceOf = (corpus: KnowledgeGraphIndexCorpus) => (
    sourceStatusOf(summed, corpus, semanticAvailable, embedEngine.chunksPerMinute) ?? NO_SOURCE
  );
  return { conversations: sourceOf('conversation'), tasks: sourceOf('task'), commits: sourceOf('commit') };
}

/** Default branch sizes for the Index card's Source code line, read in the background. */
const codeBranchSizes = createBranchSizes();

/**
 * The Index card's Source code line. On, how far every indexed project's code
 * index has got. While no project holds code (or code is off), the open
 * project's default branch size and how long embedding it would take here: one
 * background branch reading at most once a minute, for the open project only,
 * never a git read across every project on each poll. Read on the Knowledge
 * Graph tab's status poll, only while semantic search is on and the worker
 * answered: a worker that is down has no line, as the other sources do.
 */
function codeStatusFor(context: IpcContext, summed: KnowledgeGraphIndexCounts): KnowledgeGraphCodeStatus | undefined {
  try {
    const on = codePlan(context) === 'index';
    const code = on ? summed.corpora.find((entry) => entry.corpus === 'code') : undefined;
    const progress = code
      ? { documents: code.documents, chunks: code.chunks, embedded: code.embeddedChunks }
      : { documents: 0, chunks: 0, embedded: 0 };
    const projectId = context.currentProjectId;
    const projectPath = projectId ? projectPathFor(context, projectId) : null;
    // With no project open there is no branch to size, and nothing to say yet.
    if (progress.documents === 0 && (!projectId || !projectPath)) return undefined;
    // Git only while nothing is indexed: the index knows its own size after.
    const branchSize = progress.documents === 0 && projectId && projectPath
      ? codeBranchSizes.get(projectId, projectPath, baseBranchFor(context, projectPath))
      : undefined;
    return codeStatus({ on, progress, branchSize, chunksPerMinute: embedEngine.chunksPerMinute });
  } catch {
    return undefined;
  }
}

/** Every registered project, or none while the registry cannot be read. */
function registeredProjects(context: IpcContext): Project[] {
  try {
    return context.projectRepo.list();
  } catch {
    return [];
  }
}

function registeredProjectIds(context: IpcContext): string[] {
  return registeredProjects(context).map((project) => project.id);
}

/**
 * Whether any of these waiting corpora is worth draining now. Source code only
 * while it is switched on: off, a project's code index is cleared on its next
 * open, and embedding it first would spend the drain on code the user turned off.
 */
function worthDraining(context: IpcContext, waitingCorpora: ReadonlyArray<KnowledgeGraphIndexCorpus>): boolean {
  return waitingCorpora.some((corpus) => corpus !== 'code' || codePlan(context) === 'index');
}

/**
 * Ask every project for a summary pass, the open one first. The scheduler runs
 * one pass at a time for the whole app, and a project already caught up this
 * launch answers from its fingerprint. A project nobody opens and nothing on
 * its board moves was otherwise never summarized, and the tasks the agent
 * passed over (kept for this launch only) were never asked about again.
 *
 * Not free on the launch's first ask: `caughtUpAt` is kept in memory, so every
 * project runs its writer resolve, its change and commit sweeps, and a read of
 * every Done task's input. One project after another, in the background.
 *
 * A project whose folder is gone is left out, as `activateAllProjects` leaves
 * it out of recovery: the sweeps read its checkout, and a pass that cannot
 * would retry on the failure backoff all launch. A project asked here normally
 * has its database migrated by then: activation migrates every registered one
 * within seconds of launch, and this ask waits a minute. One whose activation
 * failed is asked all the same.
 */
function requestEveryProject(context: IpcContext): void {
  if (disposed || !summariesEnabled(context)) return;
  const projects = registeredProjects(context);
  const openProjectId = context.currentProjectId;
  const ordered = [
    ...projects.filter((project) => project.id === openProjectId),
    ...projects.filter((project) => project.id !== openProjectId),
  ];
  for (const project of ordered) {
    if (!fs.existsSync(project.path)) continue;
    summaryScheduler.request(context, project.id);
  }
}

/**
 * Whether the last refresh resolved a writer. A refresh that resolves one where
 * the last did not (summaries switched on, or the agent or model chosen) asks
 * every project, since every pass before it resolved no writer and wrote nothing.
 */
let refreshFoundWriter = false;

function noteRefreshedWriter(context: IpcContext, found: boolean): void {
  const newlyFound = found && !refreshFoundWriter;
  refreshFoundWriter = found;
  // Before the launch's ask, that ask covers every project.
  if (newlyFound && Date.now() >= branchFullReadsFrom) requestEveryProject(context);
}

/** A board change re-reads its project's records once the burst settles. */
function scheduleTaskRecordSweep(context: IpcContext, projectId: string): void {
  if (disposed) return;
  const existing = taskRecordTimers.get(projectId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(existing);
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    taskRecordTimers.delete(projectId);
    queueRecordSweeps(context, projectId);
    // A task that just reached Done gets its summary.
    summaryScheduler.request(context, projectId);
  }, TASK_RECORD_DEBOUNCE_MS);
  timer.unref();
  pendingTimers.add(timer);
  taskRecordTimers.set(projectId, timer);
}

/** Ensure the selected model is downloaded when semantic is enabled. Runs the
 *  download once per model; progress is exposed via getStatus(). */
function ensureModelDownload(context: IpcContext): void {
  if (disposed || !isSemanticEnabled(context)) return;
  const model = selectedModel(context);
  if (isEmbeddingModelPresent(model)) return;
  if (modelDownloadState === 'downloading' && downloadingModelId === model.id) return;
  modelDownloadState = 'downloading';
  downloadingModelId = model.id;
  modelDownloadProgress = 0;
  downloadEmbeddingModel(model, (progress) => {
    modelDownloadProgress = progress.totalBytes > 0 ? progress.downloadedBytes / progress.totalBytes : 0;
  }).then(
    () => {
      modelDownloadState = 'idle';
      modelDownloadProgress = 1;
      // The model just landed - flag the current project dirty so embedEngine's
      // background drain embeds the already-indexed chunks without waiting for
      // the next project open. This is a markDirty, not an inline embed: the
      // drain is duty-cycle throttled, so even this one-time backfill is paced.
      const projectId = context.currentProjectId;
      if (projectId) embedEngine.markDirty(projectId);
    },
    (error) => {
      // Semantic search stays off until the model is on disk. The reporter skips the network's
      // own errnos and a host that did not serve the file (`ModelDownloadUnavailableError`: a
      // timeout, a busy or failing server). What is left is ours or the disk's: a file the
      // host no longer has at the address this build ships, or a write the disk refused.
      retrievalServiceReporter.report(error, { tags: { stage: 'model_download' } });
      console.warn('[retrieval] embedding model download failed:', error);
      modelDownloadState = 'error';
    },
  );
}

export const retrievalService = {
  /** Subscribe to session lifecycle + turn-boundary events, and start the
   *  central embedding engine's drain loop. Idempotent; call once at startup. */
  attach(context: IpcContext): void {
    embedEngine.attach(context);
    // Embedded task records move the Index's embedded shares, which an open
    // graph only learns by re-reading its snapshot.
    embedEngine.setOnRecordsEmbedded((projectId) => graphService.notifyChanged(projectId));
    // The Index says what the summary scheduler is doing for each project and
    // how many finished tasks the agent passed over, which only it knows.
    graphService.setSummaryActivity((projectId) => {
      const activity = summaryActivityFor(projectId);
      shownSummaryActivity.set(projectId, summaryActivityKey(activity));
      return activity;
    });
    // A snapshot that finds passages waiting for the selected model's vectors
    // has them drained, so the panel's track moves for a project nobody opens.
    graphService.setOnEmbeddingsWaiting((projectId, waitingCorpora) => {
      if (worthDraining(context, waitingCorpora)) embedEngine.markDirty(projectId);
    });
    // Region names read summaries only while they are switched on; off, the
    // map's names are its titles' alone.
    graphService.setSummaryNamesOn(() => {
      try {
        return taskSummariesOn(context.configManager.load().knowledgeGraph);
      } catch {
        return false;
      }
    });
    // A restarted worker has lost any pass it was running, so every
    // registered project's map is read again.
    graphService.setProjectIds(() => registeredProjectIds(context));
    if (attached) return;
    attached = true;
    // Every project is asked for its summaries once a launch, after the
    // launch's own disk and CPU load, when a pass may read whole branches. Not
    // only the projects opened or moved on: one nothing touches was otherwise
    // never summarized.
    const askEveryProject = setTimeout(() => {
      pendingTimers.delete(askEveryProject);
      requestEveryProject(context);
    }, Math.max(0, branchFullReadsFrom - Date.now()));
    askEveryProject.unref();
    pendingTimers.add(askEveryProject);
    // A restarted retrieval worker lost the job it was running and every
    // index event while it was down: the open project is swept again, which
    // replays from the sources' signatures and writes only what changed.
    retrievalClient.on('respawned', () => {
      if (disposed || !context.currentProjectId) return;
      try {
        const project = context.projectRepo.getById(context.currentProjectId);
        if (project) retrievalService.startForProject(context, project);
      } catch (error) {
        console.warn('[retrieval] could not sweep the open project after a worker restart:', error);
      }
    });
    context.sessionManager.on('exit', (sessionId: string) => {
      scheduleFinalizeIndex(context, sessionId);
      scheduleArchive(context, sessionId, FINALIZE_DEBOUNCE_MS);
    });
    context.sessionManager.on('session-changed', (sessionId: string, session: { status: string }) => {
      // Suspend flushes the agent's native history just like a clean exit.
      if (session.status === 'suspended') {
        scheduleFinalizeIndex(context, sessionId);
        scheduleArchive(context, sessionId, FINALIZE_DEBOUNCE_MS);
      }
    });
    context.sessionManager.on('activity', (sessionId: string, activity: ActivityState) => {
      // A turn just completed: the agent produced a message and is now idle
      // (waiting for the user) or paused for permission. Live-index that session
      // so the ongoing conversation is searchable without waiting for it to end,
      // and archive the turn.
      if (requiresUserInteraction(activity)) {
        scheduleLiveIndex(context, sessionId);
        scheduleArchive(context, sessionId, LIVE_INDEX_DEBOUNCE_MS);
      }
    });
    // Task records follow the board. The bus hears agent and MCP edits, every
    // move, and the desktop task writes that go through `announceTaskWrite`; the
    // refresh a question asks for (`refreshRecords`) stays as the backstop for a
    // write that reaches none of those, such as a label rename.
    context.boardEvents.onBoardChanged((event) => {
      // A column change touches no task record, and a Command Terminal has none.
      if (event.change === 'swimlane-updated' || event.change === 'command-terminals-changed') return;
      scheduleTaskRecordSweep(context, event.projectId);
    });
  },

  /** Run a deferred, project-switch-guarded backfill sweep for a project, then
   *  flag it dirty so embedEngine's background drain embeds its chunks. Called
   *  on every PROJECT_OPEN and after a memory-config change. Never embeds
   *  inline - a project open performs zero synchronous embedding work. */
  startForProject(context: IpcContext, project: Project): void {
    if (disposed) return;
    this.attach(context);
    // Only one project's open sweep runs: another project's stops.
    if (activeSweepProjectId !== project.id) cancelActiveSweep();
    activeSweepProjectId = project.id;
    setImmediate(() => {
      if (disposed) return;
      if (context.currentProjectId !== project.id) return;
      // Storage upkeep (transcripts, vectors, the index's own indexes) and the
      // transcript archive are not indexing: they run whatever the indexing
      // switch says.
      if (!isIndexingEnabled(context)) {
        scheduleArchiveSweep(context, project.id);
        upgradeProjectStorage(context, project.id);
        return;
      }

      if (isSemanticEnabled(context)) ensureModelDownload(context);

      chain(async () => {
        if (disposed || context.currentProjectId !== project.id || activeSweepProjectId !== project.id) return;
        sweepJobCounter += 1;
        const jobId = `open-${sweepJobCounter}`;
        activeSweepJobId = jobId;
        const result = await sweepInWorker(project.id, {
          // Vectors orphaned while the extension was unavailable.
          reconcileVec: true,
          // Deleted sessions' documents, found by their chunks too.
          purge: 'chunks',
          conversations: true,
          // Command Terminal conversations, for the Earlier search.
          commandTerminals: true,
          // The board's own records, the files each conversation changed,
          // the default branch's commits and its code: each cheap once
          // caught up, and complete on the first open.
          tasks: true,
          changes: { projectPath: project.path },
          commits: commitStep(context, project.path),
          code: codeStep(context, project.path),
        }, jobId);
        if (activeSweepJobId === jobId) activeSweepJobId = null;
        afterSweep(context, project.id, result);
        if (!disposed && context.currentProjectId === project.id) upgradeProjectStorage(context, project.id);
        // Covers project open, the startup backlog, AND crash-resume: the
        // sweep re-indexed whatever changed, and this flags it for the
        // background drain regardless of whether anything actually changed
        // (markDirty is cheap and idempotent).
        embedEngine.markDirty(project.id);
        // Summaries read the changes just indexed; the first open backfills.
        summaryScheduler.request(context, project.id);
      });
      // After the index sweep on the same chain: its first run after an
      // upgrade parses every conversation still on disk once.
      scheduleArchiveSweep(context, project.id);
    });
  },

  /** Re-read a project's task records and session changes now (queued behind
   *  any indexing job). Asked for when a question starts, which catches a
   *  desktop edit the board event bus does not carry and a conversation the
   *  turn-boundary index just re-read; nothing waits on it. */
  refreshRecords(context: IpcContext, projectId: string): void {
    queueRecordSweeps(context, projectId);
  },

  /**
   * Read a Command Terminal conversation's text into the Earlier search, or
   * drop it when its row is gone (`index.commandTerminalConversation`). Keyed by
   * the conversation, not the session: a terminal's row is gone by now, and one
   * terminal can hold several conversations.
   */
  scheduleCommandTerminalIndex(context: IpcContext, projectId: string, agentSessionId: string): void {
    if (disposed || !isIndexingEnabled(context)) return;
    const existing = commandTerminalIndexTimers.get(agentSessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      commandTerminalIndexTimers.delete(agentSessionId);
      if (disposed || !isIndexingEnabled(context)) return;
      chain(() => retrievalClient.call(
        'index.commandTerminalConversation',
        { projectId, agentSessionId, remoteTargets: collectRemoteTargets(agentRegistry) },
        { timeoutMs: null },
      ));
    }, COMMAND_TERMINAL_INDEX_DEBOUNCE_MS);
    timer.unref();
    commandTerminalIndexTimers.set(agentSessionId, timer);
  },

  /** Search Command Terminal conversation text, or say why none was searched. */
  async searchCommandTerminalText(
    context: IpcContext,
    projectId: string,
    query: string,
  ): Promise<CommandTerminalHistorySearchResult> {
    if (!isIndexingEnabled(context)) return { indexingOff: true, hits: [] };
    return { indexingOff: false, hits: await searchCommandTerminalConversationsIn(projectId, query) };
  },

  /** The embedder for the search path, or null for lexical-only. Consulted by
   *  the search IPC handler / MCP recall tool when the caller asks for semantic
   *  or hybrid results. Interactive queries through this path always preempt
   *  the background drain in the shared worker. */
  getEmbedder(context: IpcContext): Embedder | null {
    return embedEngine.getEmbedder(context);
  },

  /** Re-evaluate the embed-worker warm-hold, and (when semantic just became
   *  viable) flag the current project dirty. Call after a change to
   *  `knowledgeGraph.enabled`/model/acceleration or to the current project
   *  (open/close), since those paths have no embed() call of their own to
   *  piggyback the gate on. */
  reconcileEmbedWorker(context: IpcContext): void {
    embedEngine.reconcile(context);
    // The same Knowledge Graph settings decide summaries: choosing the Knowledge Graph's agent, or
    // turning summaries on, starts the backfill without a re-open, and what a
    // summary is written with may have changed.
    const projectId = context.currentProjectId;
    // Compared within the project: a first resolve for it (an open or a
    // switch) has nothing to compare with and is not a settings change.
    const hasBaseline = projectId !== null && resolvedSummaryChoices.has(projectId);
    const previousChoice = projectId !== null ? resolvedSummaryChoices.get(projectId) ?? null : null;
    summaryChoice = null;
    refreshSummaryChoice(context, { force: true });
    const generation = summaryChoiceGeneration;
    if (projectId) summaryScheduler.request(context, projectId);
    // A new agent, model or effort may be what fixes a failed call, so that
    // change does not wait out the failure backoff. Anything else that lands
    // here (a project open or switch, another Knowledge Graph setting) does:
    // the same failing call would only run again.
    if (projectId) {
      void (summaryChoiceRefresh ?? Promise.resolve()).then(() => {
        // A later reconcile superseded this refresh, whose result was dropped,
        // and makes the comparison itself.
        if (disposed || generation !== summaryChoiceGeneration) return;
        // No writer now (summaries off, or the resolve failed) is no new writer:
        // switching summaries off and on again would otherwise end the backoff.
        if (!hasBaseline || summaryChoice === null || sameSummaryChoice(previousChoice, summaryChoice)) return;
        summaryScheduler.endBackoff(projectId);
        summaryScheduler.request(context, projectId);
      });
    }
    // Switching source code on fills the code index, and off clears it.
    if (projectId) queueRecordSweeps(context, projectId);
  },

  /**
   * What the Index card's Rebuild would spend: the task summaries in every
   * project written with anything but what a summary would be written with
   * now. Resolved here, as Rebuild resolves it, so the count the confirm names
   * is exactly what Rebuild marks. One small read per project.
   */
  async rebuildPlan(context: IpcContext): Promise<KnowledgeGraphRebuildPlan> {
    const choice = await resolveRewriteChoice(context);
    if (!choice) return { summariesToRewrite: 0 };
    return retrievalClient.call('index.rebuildPlan', {
      projectIds: context.projectRepo.list().map((project) => project.id),
      choice,
    });
  },

  /**
   * The Index card's Rebuild: everything, in every project. Each project
   * forgets what its sources were read from (`resetIndexState`: never the
   * chunks or their vectors, so nothing indexed is lost and unchanged text
   * keeps its vector), and its summaries written with another agent or model
   * are marked for rewriting, each keeping its text until the new one lands.
   *
   * Only the open project is read again now. A sweep runs for the open project
   * alone (`startForProject` stops any other), so the rest are read again on
   * their next open, from the state cleared here. Their rewrites wait for their
   * next summary pass: a board change there, or the next launch's ask of every
   * project. Asking every project now would run each one's change and commit
   * sweeps against the state cleared here, a whole-branch read in each, back to
   * back.
   */
  async rebuildEverything(context: IpcContext): Promise<KnowledgeGraphRebuildPlan> {
    if (disposed) return { summariesToRewrite: 0 };
    const choice = await resolveRewriteChoice(context);
    const projectIds = context.projectRepo.list().map((project) => project.id);
    // On the job chain: a sweep mid-write would put back the state this clears.
    // A running open sweep stops at its next step rather than hold Rebuild up;
    // the open project is swept again below.
    cancelActiveSweep();
    let summariesToRewrite = 0;
    let reset: string[] = [];
    await onChain(async () => {
      ({ summariesToRewrite, reset } = await retrievalClient.call('index.rebuild', { projectIds, choice }, { timeoutMs: null }));
    });
    // Nothing on the board moved, so the fingerprint would call it caught up.
    for (const projectId of reset) summaryScheduler.invalidate(projectId);
    console.log(`[retrieval] rebuild projects=${projectIds.length} summaries marked for rewrite=${summariesToRewrite}`);
    const openProjectId = context.currentProjectId;
    const openProject = openProjectId ? context.projectRepo.getById(openProjectId) : null;
    if (openProject) {
      this.stop(openProject.id);
      this.startForProject(context, openProject);
      summaryScheduler.request(context, openProject.id);
    }
    return { summariesToRewrite };
  },

  /**
   * One task's summary, for the Knowledge Graph's selected conversation. Null
   * while task summaries are switched off, so the panel reads as it did before
   * summaries, and null when the task has none. One indexed read.
   */
  async taskSummary(context: IpcContext, projectId: string, taskId: string): Promise<string | null> {
    try {
      if (!taskSummariesOn(context.configManager.load().knowledgeGraph)) return null;
      return await retrievalClient.call('summary.forTask', { projectId, taskId });
    } catch {
      return null;
    }
  },

  /** Spawn + init the embed worker ahead of a question (Knowledge Graph open),
   *  embedding nothing. A no-op when semantic is off, the model is absent, or
   *  the worker has crashed past its cap. */
  prewarmEmbedWorker(context: IpcContext): void {
    if (disposed) return;
    embedEngine.prewarm(context);
  },

  /** Current conversation-memory status for the Search settings
   *  tab's index progress and model status line. */
  async getStatus(context: IpcContext): Promise<KnowledgeGraphStatus> {
    const indexingEnabled = isIndexingEnabled(context);
    const semanticOn = isSemanticEnabled(context);
    const model = selectedModel(context);

    // Self-heal: when semantic is enabled but the model isn't present, make sure
    // its download is running. This is what actually kicks the download after
    // the user flips the toggle, since the Knowledge Graph tab polls getStatus. Skipped while already downloading (guarded inside) and after an
    // error (no retry spam - the user re-toggles to retry).
    if (indexingEnabled && semanticOn && !isEmbeddingModelPresent(model) && modelDownloadState !== 'error') {
      ensureModelDownload(context);
    } else if (indexingEnabled && semanticOn && isEmbeddingModelPresent(model) && !embedEngine.workerCrashed) {
      // Model already on disk: flag the current project dirty too, so enabling
      // semantic (or switching model / acceleration) drains the already-indexed
      // chunks in the background without waiting for a project re-open or a
      // rebuild. Cheap and idempotent - the engine self-clears a project from
      // its dirty set once nothing remains, so this is a no-op safety net once
      // caught up, continuously re-armed by every getStatus poll.
      const projectId = context.currentProjectId;
      if (projectId) embedEngine.markDirty(projectId);
    }

    const modelPresent = isEmbeddingModelPresent(model);
    const isDownloadingThis = modelDownloadState === 'downloading' && downloadingModelId === model.id;

    // The index's half, read in the retrieval worker: every indexed project,
    // counted as the map's snapshot counts it, so this card and the map's
    // All projects panel read the same figures. Null while the worker is down,
    // which reads as keywords only, with the worker's own reason. A System tab,
    // so it reads with no project open too.
    let index: (IndexAllStatus & { vecError: string | null }) | null = null;
    const projectIds = registeredProjectIds(context);
    if (indexingEnabled && projectIds.length > 0) {
      try {
        index = await retrievalClient.call('status.indexAll', {
          projectIds,
          modelTag: model.modelTag,
          semantic: semanticOn,
          summaries: semanticOn,
        });
      } catch {
        index = null;
      }
    }
    // A project nobody opens after a model change has its passages drained
    // too, so a running line here is one that moves (the same rule the map's
    // snapshot applies).
    if (index && indexingEnabled && semanticOn && modelPresent && !embedEngine.workerCrashed) {
      for (const read of index.projects) {
        if (worthDraining(context, waitingCorporaOf(read.corpora))) embedEngine.markDirty(read.projectId);
      }
    }
    // Summed whenever the worker answered, none indexed included, so an empty
    // index reads "Not yet indexed" and "No Done tasks yet" rather than nothing.
    const summed = index ? sumIndexCounts(index.projects.map(indexCountsOf)) : null;

    let semantic: KnowledgeGraphSemanticState;
    let workerError: string | undefined;
    let workerLoadFailed: boolean | undefined;
    if (!indexingEnabled || !semanticOn) {
      // Genuinely off: the user has not enabled semantic search.
      semantic = 'disabled';
    } else if (modelDownloadState === 'error') {
      semantic = 'error';
    } else if (isDownloadingThis || !modelPresent) {
      // Enabled, but the model is still downloading / not ready yet.
      semantic = 'downloading';
    } else if (embedEngine.workerCrashed) {
      // The restart policy gave up. Carry its reason so the Knowledge Graph tab can say
      // why instead of only that it failed.
      semantic = 'error';
      workerError = embedEngine.workerCrashReason ?? undefined;
      // A native runtime that cannot load does not come back on its own, so the
      // tab says the model is off until a restart rather than that it failed.
      if (embedEngine.workerLoadFailed) workerLoadFailed = true;
    } else if (!index?.hasVec) {
      semantic = 'lexical';
    } else {
      semantic = 'hybrid';
    }

    let modelState: KnowledgeGraphModelState;
    if (modelDownloadState === 'error') modelState = 'error';
    else if (modelPresent) modelState = 'ready';
    else if (isDownloadingThis || semanticOn) modelState = 'downloading';
    else modelState = 'absent';

    const showProgress = isDownloadingThis;
    return {
      indexingEnabled,
      semantic,
      activeBackend: humanizeBackend(embedEngine.activeDevice),
      modelProgress: showProgress ? modelDownloadProgress : undefined,
      vecError: semantic === 'lexical'
        ? (index ? index.vecError : retrievalClient.unavailableReason) ?? undefined
        : undefined,
      workerError,
      workerLoadFailed,
      model: {
        id: model.id,
        displayName: model.displayName,
        tier: model.tier,
        approxSizeMb: model.approxSizeMb,
        dimensions: model.dimensions,
        state: modelState,
        progress: showProgress ? modelDownloadProgress : undefined,
      },
      summaries: semanticOn && summed ? summaryStatusFor(context, summed) : undefined,
      code: indexingEnabled && semanticOn && summed ? codeStatusFor(context, summed) : undefined,
      sources: summed ? sourcesStatusFor(summed, semanticOn && index !== null && index.hasVec) : undefined,
    };
  },

  /** Stop the active sweep and the storage upkeep for a project (or
   *  unconditionally with no arg). The in-flight sweep observes the guard and
   *  returns promptly. */
  stop(projectId?: string): void {
    cancelStorageUpkeep(projectId);
    if (projectId != null && projectId !== activeSweepProjectId) return;
    activeSweepProjectId = null;
    cancelActiveSweep();
  },

  /** Synchronous shutdown: stop scheduling, drop pending timers, dispose the
   *  embedding engine (which synchronously kills the embed worker), mark
   *  disposed. In-flight work is abandoned; the next open recovers it. */
  dispose(): void {
    disposed = true;
    activeSweepProjectId = null;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const timer of liveIndexTimers.values()) clearTimeout(timer);
    liveIndexTimers.clear();
    for (const timer of finalizeIndexTimers.values()) clearTimeout(timer);
    finalizeIndexTimers.clear();
    for (const timer of commandTerminalIndexTimers.values()) clearTimeout(timer);
    commandTerminalIndexTimers.clear();
    for (const timer of archiveTimers.values()) clearTimeout(timer);
    archiveTimers.clear();
    for (const timer of taskRecordTimers.values()) clearTimeout(timer);
    taskRecordTimers.clear();
    deferredBranchTimers.clear();
    summaryPushTimers.clear();
    summaryScheduler.dispose();
    embedEngine.dispose();
  },
};
