/**
 * Cross-project Agent Monitor aggregator.
 *
 * Assembles one snapshot of every live (and recently finished) agent session
 * across EVERY registered project, not just the one whose board is open.
 *
 * Why this can be cheap, and why there is no polling:
 *
 *   - The session registry (`SessionManager`) and the activity / event / usage
 *     caches are already PROCESS-GLOBAL and session-keyed. They are not scoped to
 *     the open project, so reading all of them is a handful of in-memory Map reads.
 *   - The only genuinely per-project data is DB-resident (task title, ticket
 *     number, labels, PR, column name, and the model the session was spawned
 *     with). Those come from `getProjectDb`, whose handle cache never evicts, so a
 *     background project's DB is already warm.
 *   - Live state therefore does NOT flow through here. `SESSION_ACTIVITY` is
 *     already broadcast unbuffered with its projectId, and the renderer patches it
 *     onto the matching row in place. This snapshot only needs to be rebuilt when
 *     the DB-resident half changes (session spawned/exited, task retitled/moved).
 *
 * Per-project repositories are resolved ONCE per snapshot rather than once per
 * session, which is the guard against N-projects x M-sessions blowing up.
 */
import type { IpcContext } from '../ipc/ipc-context';
import type {
  MonitorLastEvent,
  MonitorRowTrack,
  MonitorRowWorkflow,
  MonitorSessionRow,
  MonitorSnapshot,
  SessionEvent,
  SessionUsage,
  Swimlane,
  Task,
} from '../../shared/types';
import { translateText } from '../i18n/main-i18n';
import { commandTerminalDisplayName } from '../../shared/command-terminal/command-terminal-name';
import { commandTerminalBrowserOwner } from '../../shared/browser/browser-owner';
import { isContextOccupancyKnown } from '../../shared/sessions/context-occupancy';
import { canTaskRunAutomations } from '../../shared/automations/automation-manifest';
import { columnsOnSameBoard } from '../../shared/board/columns-on-board';
import { boardEnds, routeSteps, taskPlace } from '../../shared/workflows/workflow-route';
import { getProjectDb } from '../db/database';
import { SessionRepository } from '../db/repositories/session-repository';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import type { MonitorSnapshotSources } from './monitor-snapshot-sources';
import { isDesignAgentSession, isShellPaneSession } from '../../shared/sessions/session-owner';

/**
 * How long an exited session stays visible as "recently finished". Exited entries
 * live in the registry until the app quits (only project deletion removes them),
 * so without a window the monitor would accumulate every session of the session.
 */
export const RECENTLY_FINISHED_WINDOW_MS = 30 * 60 * 1000;

/** Hard cap on recently-finished rows, so a long-running app cannot grow the list without bound. */
export const RECENTLY_FINISHED_CAP = 50;

/**
 * Longest task description carried on a row. The card clamps it to at most four
 * 16px lines on a wide card, about 400 characters after markdown is stripped;
 * the slack covers the markup the renderer strips. A raw description can run
 * to many KB, and the snapshot is fanned to every monitor window on every
 * change.
 */
export const MONITOR_ROW_DESCRIPTION_MAX_CHARS = 600;

interface ProjectLookup {
  projectName: string;
  tasks: ReturnType<typeof getProjectRepos>['tasks'];
  swimlaneNames: Map<string, string>;
  /** Every board's columns. A card's step track is drawn from its own board's. */
  swimlanes: Swimlane[];
  sessions: SessionRepository;
}

/**
 * Resolve (and memoize for this snapshot) the per-project reads the rows need.
 * Returns null when the project row is gone, which realistically only happens on
 * a race with project deletion; the caller drops those sessions rather than
 * inventing a placeholder project.
 */
function resolveProject(
  context: IpcContext,
  projectId: string,
  cache: Map<string, ProjectLookup | null>,
): ProjectLookup | null {
  const cached = cache.get(projectId);
  if (cached !== undefined) return cached;

  let resolved: ProjectLookup | null = null;
  try {
    const project = context.projectRepo.getById(projectId);
    if (project) {
      const repos = getProjectRepos(context, projectId);
      const swimlanes = repos.swimlanes.listAll();
      const swimlaneNames = new Map<string, string>();
      for (const swimlane of swimlanes) {
        swimlaneNames.set(swimlane.id, swimlane.name);
      }
      resolved = {
        projectName: project.name,
        tasks: repos.tasks,
        swimlaneNames,
        swimlanes,
        sessions: new SessionRepository(getProjectDb(projectId)),
      };
    }
  } catch (error) {
    // A project whose DB cannot be opened (moved on disk, corrupt) must not take
    // the whole cross-project snapshot down with it.
    console.error(`[monitor] Failed to resolve project ${projectId}:`, error);
    resolved = null;
  }

  cache.set(projectId, resolved);
  return resolved;
}

/**
 * Whole-number percentage 0-100, or null when the agent has not reported a usable
 * context window yet.
 *
 * Rounded here rather than at render time so the DTO carries the same clean value
 * the board card shows. The raw `usedPercentage` is a float (9.1948), and passing
 * it through produced a "9.1948%" label next to the board's "63%" - the one place
 * the shared footer would otherwise have looked different.
 */
function resolveContextPercent(usage: SessionUsage | undefined): number | null {
  if (!usage) return null;
  const { usedPercentage, usedTokens, contextWindowSize } = usage.contextWindow;
  if (!Number.isFinite(usedPercentage)) return null;
  // A known window, or percentage-only occupancy (Cursor's interactive TUI: a
  // percent, no window, no token counts): the rule the board card draws by.
  if (!isContextOccupancyKnown(contextWindowSize, usedTokens, usedPercentage)) return null;
  return Math.min(100, Math.max(0, Math.round(usedPercentage)));
}

/** A task's track, on the columns of its own board. */
function trackOf(columns: Swimlane[], task: Task): MonitorRowTrack {
  return { steps: routeSteps(columns, task), ends: boardEnds(columns), place: taskPlace(columns, task) };
}

/**
 * The most recent telemetry event, which becomes the row's "doing now" line.
 *
 * Projected down to the two fields the row needs. The full `SessionEvent` also
 * carries correlation ids and per-tool telemetry, none of which the monitor
 * renders, and this row is re-sent to every subscriber on every push.
 */
function lastEventOf(events: SessionEvent[] | undefined): MonitorLastEvent | null {
  if (!events || events.length === 0) return null;
  const event = events[events.length - 1];
  return { type: event.type, detail: event.detail ?? null };
}

/**
 * Build the full cross-project snapshot. The rows are built synchronously from
 * in-memory caches and indexed lookups against already-open DB handles, so no
 * await splits them against a concurrent board mutation. Only the output peeks
 * are awaited, after: they are read from the pty host, which holds the grids.
 *
 * `sources` carries the two reads outside the registry and the project repos
 * (`monitorSnapshotSources` in production; fakes in the unit tests).
 */
export async function buildMonitorSnapshot(context: IpcContext, sources: MonitorSnapshotSources): Promise<MonitorSnapshot> {
  const { sessionManager } = context;
  // Read once: a set lookup per row instead of a registry scan per row.
  const browserTaskIds = sources.browserTaskIds();
  // Several tasks of one workflow share a lookup, keyed by home project and id.
  const workflowCache = new Map<string, MonitorRowWorkflow | null>();
  const readWorkflow = (homeProjectId: string, workflowId: string): MonitorRowWorkflow | null => {
    const key = `${homeProjectId}:${workflowId}`;
    const cached = workflowCache.get(key);
    if (cached !== undefined) return cached;
    let workflow: MonitorRowWorkflow | null = null;
    try {
      workflow = sources.readWorkflow(homeProjectId, workflowId);
    } catch (error) {
      // A home database that fails to open costs the row its workflow, never the row.
      console.error(`[monitor] Failed to read workflow ${workflowId} from project ${homeProjectId}:`, error);
    }
    workflowCache.set(key, workflow);
    return workflow;
  };
  const activityCache = sessionManager.getActivityCache();
  const reasonCache = sessionManager.getActivityReasonsCache();
  // Both caches below are unscoped by design. `getUsageCache()` is safe to read
  // for a background session: the 2s BACKGROUND_FLUSH_MS buffering in the
  // sessions handler wraps only the BROADCAST to the renderer, while telemetry
  // updates this cache at ingest, so it is current even for an unfocused session.
  const eventsCache = sessionManager.getEventsCache();
  const usageCache = sessionManager.getUsageCache();

  const projectCache = new Map<string, ProjectLookup | null>();
  const rows: MonitorSessionRow[] = [];
  const finishedCutoff = Date.now() - RECENTLY_FINISHED_WINDOW_MS;

  for (const managed of sessionManager.listManagedSummaries()) {
    const project = resolveProject(context, managed.projectId, projectCache);
    if (!project) continue;

    // Per-SESSION guard, matching the per-PROJECT one in `resolveProject`. That
    // one covers only the DB open; the two row reads below run against an
    // already-open handle and can still throw (a transient SQLITE_IOERR, a row
    // that fails to parse). Without this, one bad session anywhere blanks the
    // cross-project view for every project, because the caller can only discard
    // the whole snapshot.
    try {

    // A workflow's own agent lives only in the Workflows view (the design's
    // call): it is no task and no Command Terminal, so it has no row here.
    if (managed.workflowId) continue;
    // A Design agent (#1370) runs with no terminal shown; its task's card is what the user sees.
    if (isDesignAgentSession(managed)) continue;
    // A shell pane (#1302) runs no agent: it lives in its owner's window only.
    if (isShellPaneSession(managed)) continue;

    // Command Terminals ARE included, and the monitor is the only place they can
    // appear: they have no task and therefore no board card, and the Command
    // Terminal layer only ever shows the currently-open project. They carry a
    // synthetic taskId, so the task lookup is skipped rather than failed.
    const isCommandTerminal = managed.transient;
    const task = isCommandTerminal ? undefined : project.tasks.getById(managed.taskId);
    if (!isCommandTerminal && !task) continue;

    // One indexed primary-key lookup per monitored session. This is where both
    // `applied_model` (the model actually spawned/resumed/switched with) and
    // `exited_at` come from, so recently-finished needs no extra query.
    const record = project.sessions.findByAnyId(managed.id);
    const exitedAt = record?.exited_at ?? null;

    if (managed.status === 'exited') {
      // Drop long-finished sessions. A missing exited_at means we cannot date it,
      // so keep it rather than silently hiding a session the user may care about.
      if (exitedAt && Date.parse(exitedAt) < finishedCutoff) continue;
    }

    const usage = usageCache[managed.id];

    rows.push({
      sessionId: managed.id,
      projectId: managed.projectId,
      projectName: project.projectName,
      taskId: managed.taskId,
      taskTitle: task?.title ?? commandTerminalDisplayName(managed.commandTerminalLabel, managed.commandTerminalSlot, translateText),
      // Seeded on every snapshot (below, from the pty host) so the row is
      // self-consistent and an idle session that never emits still shows
      // something. Live updates between snapshots ride MONITOR_PEEK.
      outputPeek: [],
      // Capped: the card clamps this to at most four short lines, and the
      // snapshot is fanned to every monitor window on every change, so a
      // multi-KB description would ride each push for nothing.
      description: task?.description ? task.description.slice(0, MONITOR_ROW_DESCRIPTION_MAX_CHARS) : null,
      displayId: task?.display_id ?? null,
      columnName: task ? project.swimlaneNames.get(task.swimlane_id) ?? '' : '',
      commandTerminalBranch: managed.commandTerminalBranch,
      // The shared gate, so the card and the engine never disagree. On a
      // workflow task it is also the task's own hold out of its workflow.
      automationsDisabled: task ? !canTaskRunAutomations(task).ok : false,
      workflow: task?.workflow_id
        ? readWorkflow(task.workflow_project_id ?? managed.projectId, task.workflow_id)
        : null,
      // A workflow task's route, or for any other task every on-board column
      // between its To Do and Done: `routeSteps` reads a null route as the
      // whole board.
      track: task
        ? trackOf(columnsOnSameBoard(project.swimlanes, task.swimlane_id), task)
        : null,
      // Distinct from `modelDisplayName`, which falls back to the spawn-time
      // `applied_model` id: the card says "Starting agent..." until this is true.
      modelReported: Boolean(usage?.model.displayName),
      startSlow: managed.startSlow === true,
      startBlockedReason: managed.startBlockedReason ?? null,
      suspendedBy: managed.suspendedBy ?? null,
      // A Command Terminal's surface is keyed by its slot's owner key, never its
      // synthetic task id, so its globe reads that key.
      browserRunning: isCommandTerminal
        ? !!managed.commandTerminalSlot && browserTaskIds.has(commandTerminalBrowserOwner(managed.projectId, managed.commandTerminalSlot))
        : browserTaskIds.has(managed.taskId),
      priority: task?.priority ?? 0,
      labels: task?.labels ?? [],
      prUrl: task?.pr_url ?? null,
      prNumber: task?.pr_number ?? null,
      prState: task?.pr_state ?? null,
      prMergeReadiness: task?.pr_merge_readiness ?? null,
      agentName: managed.agentName,
      // Prefer the agent-reported live model (what the card shows); fall back to
      // the persisted applied model, which is all we have before first output
      // and after exit. Null means "the agent's own default".
      //
      // `|| undefined` before the `??` chain, not a second `??`: UsageAccumulator
      // seeds `displayName: ''` (emptyUsage) and status.json can omit
      // `display_name` (status-parser.ts uses `?? ''`), so an empty string is a
      // real, reachable value here - and `??` treats '' as present, never falling
      // through to `applied_model`. `||` is deliberately safe on this field: a
      // model display name is never legitimately falsy other than ''.
      modelDisplayName: (usage?.model.displayName || undefined) ?? record?.applied_model ?? null,
      // Prefer the agent-reported live effort (status.json) over the value the
      // session was spawned with, mirroring how model is resolved above.
      effort: usage?.model.effort ?? record?.applied_effort ?? null,
      permissionMode: record?.permission_mode ?? null,
      startedAt: managed.startedAt,
      exitedAt,
      status: managed.status,
      activity: activityCache[managed.id] ?? null,
      activityReason: reasonCache[managed.id] ?? null,
      lastEvent: lastEventOf(eventsCache[managed.id]),
      contextPercent: resolveContextPercent(usage),
      isolated: managed.isolatedSwimlaneId !== null,
      isCommandTerminal,
    });

    } catch (error) {
      console.error(`[monitor] Failed to build row for session ${managed.id}:`, error);
    }
  }

  capRecentlyFinished(rows);

  const peeks = await Promise.all(rows.map((row) => Promise.resolve(sessionManager.getOutputPeek(row.sessionId)).catch(() => [])));
  rows.forEach((row, index) => {
    row.outputPeek = peeks[index];
  });

  return { rows, generatedAt: new Date().toISOString() };
}

/**
 * Trim the oldest finished rows past the cap, in place. Live rows are never
 * dropped: the whole point of the monitor is that nothing running is hidden.
 *
 * A row with no `exited_at` sorts as the NEWEST, not the oldest. That matches the
 * window filter above, which deliberately keeps an undateable exited row rather
 * than hiding it - sorting it as oldest here would have made the cap cull exactly
 * the rows the filter just chose to preserve.
 */
function capRecentlyFinished(rows: MonitorSessionRow[]): void {
  const finished = rows.filter((row) => row.status === 'exited');
  if (finished.length <= RECENTLY_FINISHED_CAP) return;

  const exitedMs = (row: MonitorSessionRow): number => {
    if (!row.exitedAt) return Number.POSITIVE_INFINITY;
    const parsed = Date.parse(row.exitedAt);
    return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
  };

  finished.sort((left, right) => exitedMs(right) - exitedMs(left));
  const doomed = new Set(finished.slice(RECENTLY_FINISHED_CAP).map((row) => row.sessionId));
  for (let index = rows.length - 1; index >= 0; index--) {
    if (doomed.has(rows[index].sessionId)) rows.splice(index, 1);
  }
}
