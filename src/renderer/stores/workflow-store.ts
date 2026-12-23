import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore, sharedModuleState } from './hmr-store-pin';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type {
  PlanApproval,
  Workflow,
  WorkflowAgentFailure,
  WorkflowAgentStatus,
  WorkflowCanvasPosition,
  WorkflowChangedEvent,
  WorkflowDeleteFailure,
  WorkflowDeleteOptions,
  WorkflowDetail,
  WorkflowFinishedTakeIn,
  WorkflowJoinCandidate,
  WorkflowListEntry,
  WorkflowSummary,
  WorkflowSupersession,
  WorkflowTaskInput,
} from '../../shared/types';
import { WORKFLOW_REFUSALS } from '../../shared/workflows/workflow-refusals';
import { describeIpcError, asSentence, ipcFailureToastFields } from '../lib/ipc-error';
import { useProjectStore } from './project-store';
import { useSessionStore } from './session-store';
import { useToastStore } from './toast-store';
import { reportRendererFailure } from '../utils/renderer-failure';
import { openTaskFromNotification } from '../utils/open-task-from-notification';

/** Why a watched workflow's latest read failed (see `watchedDetails`). */
export type WatchedReadFailure = 'gone' | 'unreadable';

/**
 * The workflows' state: every project's workflows (the Workflows page's list and
 * the app rail's mark), the open board's unfinished ones (its cards' strips and
 * locks), the workflow open on the page, and its selected task. Main is the
 * truth; every change comes back as a `workflow:changed` push, whoever made it,
 * and the store reloads the list and the workflow it names. It never refetches on
 * board churn (activity, PR refresh): the canvas cards read their live session
 * data from the session store, as board cards do.
 *
 * The open workflow carries its own home (`viewProjectId`), so it is never the
 * open board's: the page shows a workflow of any project with no project switch.
 * Selection comes only from the page (`workflows-page-store`).
 *
 * Card positions are the one optimistic write: a dragged card must stay where
 * it was dropped while the write round-trips.
 */
interface WorkflowStore {
  /** The open board's project, which `summaries` belongs to. */
  projectId: string | null;
  /** The open board's unfinished workflows, for its cards. */
  summaries: WorkflowSummary[];
  /** Every workflow of every project, finished ones included, home first in each. */
  entries: WorkflowListEntry[];
  /** The first `loadAllWorkflows` has answered, so an empty list means none. */
  entriesLoaded: boolean;
  /** The last `loadAllWorkflows` read failed with no list read before it, so nothing is on its way. */
  entriesLoadFailed: boolean;
  loadAllWorkflows: () => Promise<void>;
  /** The home project of the workflow open on the page. */
  viewProjectId: string | null;
  selectedWorkflowId: string | null;
  detail: WorkflowDetail | null;
  /** The task the inspector shows, by view key; null shows the run order. */
  selectedTaskKey: string | null;

  loadWorkflows: () => Promise<void>;

  /**
   * The current project's tasks a workflow replaced at Start, by task id: what
   * the Done row's "Superseded by" line reads. Finished workflows included,
   * which `summaries` leaves out. Reloaded with the summaries, so every change
   * push refreshes it too.
   */
  supersededBy: Record<string, WorkflowSupersession>;
  loadSupersessions: () => Promise<void>;

  /** Show a workflow on the page, or none. Called by `workflows-page-store` only. */
  selectWorkflow: (homeProjectId: string | null, workflowId: string | null, taskKey?: string | null) => void;
  selectTask: (taskKey: string | null) => void;
  loadDetail: () => Promise<void>;
  handleChanged: (event: WorkflowChangedEvent) => void;

  /** A new draft workflow whose home is `projectId`; the caller opens it. */
  createWorkflow: (projectId: string, sourceTaskId: string | null) => Promise<Workflow | null>;
  renameWorkflow: (title: string) => Promise<boolean>;
  /** With `deleteNeverStarted`, its tasks that never started go with it. */
  deleteWorkflow: (options?: WorkflowDeleteOptions) => Promise<boolean>;
  startWorkflow: (resetTaskIds: string[]) => Promise<boolean>;
  pauseWorkflow: () => Promise<boolean>;
  resumeWorkflow: () => Promise<boolean>;
  addTask: (input: WorkflowTaskInput) => Promise<string | null>;
  updateTask: (key: string, input: Partial<WorkflowTaskInput>) => Promise<boolean>;
  removeTask: (key: string) => Promise<boolean>;
  setLink: (blockerKey: string, blockedKey: string, linked: boolean) => Promise<boolean>;
  setRoute: (key: string, swimlaneIds: string[]) => Promise<boolean>;
  /** The columns where one task's card waits for the user (its Asked Waits) in the selected workflow. */
  setWait: (key: string, swimlaneIds: string[]) => Promise<boolean>;
  /** Who approves one task's plans in the selected workflow; null follows its plan columns. */
  setTaskPlanApproval: (key: string, planApproval: PlanApproval | null) => Promise<boolean>;
  setPositions: (positions: WorkflowCanvasPosition[] | null) => Promise<boolean>;

  /**
   * The same edits addressed to a workflow by its home project and id, for the
   * surfaces that act on a task's OWN workflow whatever the view shows (task
   * detail's workflow panel, the board card's menu). The ids are read when the
   * user acts (project-scoped-ipc.md).
   */
  setLinkIn: (homeProjectId: string, workflowId: string, blockerKey: string, blockedKey: string, linked: boolean) => Promise<boolean>;
  /** A board's tasks that can join the workflow, for Add blocker; none when the read fails. */
  listJoinCandidates: (homeProjectId: string, workflowId: string, boardProjectId: string) => Promise<WorkflowJoinCandidate[]>;
  /** `blockedKey` waits for a board task outside the workflow, which joins it where it is. */
  addCardBlockerIn: (homeProjectId: string, workflowId: string, blockedKey: string, card: Pick<WorkflowJoinCandidate, 'projectId' | 'taskId'>) => Promise<boolean>;
  setRouteIn: (homeProjectId: string, workflowId: string, key: string, swimlaneIds: string[]) => Promise<boolean>;
  setWaitIn: (homeProjectId: string, workflowId: string, key: string, swimlaneIds: string[]) => Promise<boolean>;
  setTaskPlanApprovalIn: (homeProjectId: string, workflowId: string, key: string, planApproval: PlanApproval | null) => Promise<boolean>;
  removeTaskIn: (homeProjectId: string, workflowId: string, key: string) => Promise<boolean>;
  /** Card places for a workflow no longer on the canvas: saved, with nothing drawn. */
  setPositionsIn: (homeProjectId: string, workflowId: string, positions: WorkflowCanvasPosition[]) => Promise<boolean>;

  /**
   * The unfinished workflows of OTHER projects that have a task on this board,
   * by home project, so a card on this board can name and lock by its workflow.
   * The board's own project's workflows are `summaries`.
   */
  homeSummaries: Record<string, WorkflowSummary[]>;
  loadHomeSummaries: (homeProjectIds: string[]) => Promise<void>;

  /**
   * The board's links overlay: the card it is on, that card's workflow, and
   * whether the links are kept (a refused move's, until cleared) or only
   * previewed while the pointer rests on the card.
   */
  linkFocus: { taskId: string; homeProjectId: string; detail: WorkflowDetail; kept: boolean } | null;
  /**
   * A links load is in flight. The overlay listens for Escape
   * and a press on empty board space from here, so a clear made before the
   * first answer lands still cancels it.
   */
  linkFocusLoading: boolean;
  /** Keep a card's links on the board until they are cleared (a refused move). */
  showLinks: (taskId: string, homeProjectId: string, workflowId: string) => Promise<void>;
  /** The pointer rests on a card: show its links until it leaves. Kept links win. */
  previewLinks: (taskId: string, homeProjectId: string, workflowId: string) => Promise<void>;
  /** The pointer left that card: its preview goes, kept links stay. */
  endPreview: (taskId: string) => void;
  clearLinks: () => void;

  /**
   * Workflows a task detail's workflow panel shows, by workflow id, kept
   * current on every change push while at least one panel watches it. Any
   * workflow, whatever the Workflows view has selected. `readFailure` says why
   * the latest read failed, so the panel says so instead of waiting for a read
   * that will never land: `gone` when main answered with the not-found refusal
   * (the workflow was deleted, and its Done tasks keep their membership, or its
   * home project was), `unreadable` for any other failure. A read that lands
   * clears it.
   */
  watchedDetails: Record<string, { homeProjectId: string; watchers: number; detail: WorkflowDetail | null; readFailure: WatchedReadFailure | null }>;
  /** Start watching a workflow; the returned function stops. */
  watchDetail: (homeProjectId: string, workflowId: string) => () => void;
  /** Reload every watched workflow: the re-sync after a Fast Refresh, which can miss a push. */
  loadWatchedDetails: () => Promise<void>;

  /**
   * The workflow agent, in the view's left pane. Its session lives in the
   * session store (it carries `workflowId`); this holds why a workflow's agent
   * cannot run, from its last open, by workflow id.
   */
  agentUnavailable: Record<string, string>;
  /**
   * Workflows whose last open or resume main refused because the Workflow agent
   * setting is not complete (`WorkflowAgentStatus.setupNeeded`), by workflow id.
   * The pane asks for the setting while one is here.
   */
  agentSetupNeeded: Record<string, true>;
  /**
   * Workflows whose last open started nothing because no agent has seen their
   * plan (`WorkflowAgentStatus.startsOnRequest`), by workflow id. The pane offers
   * Ask for changes while one is here.
   */
  agentStartsOnRequest: Record<string, true>;
  /**
   * Forget main's last refusal for one workflow, either kind (`agentUnavailable`,
   * `agentSetupNeeded`): the user opened Settings, where most reasons are fixed
   * (the Workflow agent, the MCP server, the CLI's path), so the pane may try again.
   */
  clearAgentRefusal: (workflowId: string) => void;
  /** The session whose terminal the pane has mounted, so main streams its bytes here. */
  agentPaneSessionId: string | null;
  setAgentPaneSessionId: (sessionId: string | null) => void;
  /** The pane folded to a strip, for the most canvas. Kept across workflows and view switches. */
  agentPaneCollapsed: boolean;
  setAgentPaneCollapsed: (collapsed: boolean) => void;
  /** The pane opened on the selected workflow: its agent as it is, or started when it has none. */
  openAgent: (grid?: { cols: number; rows: number } | null) => Promise<void>;
  /** The pane's Resume. */
  resumeAgent: (grid?: { cols: number; rows: number } | null) => Promise<void>;
  /** The pane's Pause. */
  pauseAgent: () => Promise<void>;
}

/**
 * This module's mutable state, one object every evaluation of the module shares
 * (`sharedModuleState`). The pin refreshes the store's actions on a re-eval, and
 * a generation is only a guard while the old and new actions count on the same
 * number.
 */
interface WorkflowModuleState {
  /** Bumped per detail request, so a slow answer cannot overwrite a newer one. */
  detailGeneration: number;
  /** The same, for the board's list. */
  listGeneration: number;
  /**
   * The read of every project's list in flight, which every caller in the
   * meantime joins, and whether one of them asked for another read after it.
   */
  entriesLoad: Promise<void> | null;
  entriesRerun: boolean;
  /** The same, for other projects' lists. */
  homeGeneration: number;
  /** The same, for the supersessions. */
  supersessionGeneration: number;
  /** The same, for the board's links overlay: a clear outranks a load still in flight. */
  linkGeneration: number;
  /**
   * Whose links the load in flight is for, and whether they land kept. The one
   * record of a load in flight: `linkFocusLoading` mirrors `pendingLinks !== null`
   * for subscribers, and the two are always written together.
   */
  pendingLinks: { taskId: string; kept: boolean } | null;
  /**
   * The same, per watched workflow (a task detail's panel), dropped when its last
   * watcher leaves. The numbers come from one counter, so a dropped workflow that
   * is watched again never reuses a number an older answer still carries.
   */
  watchedGeneration: number;
  watchedGenerations: Map<string, number>;
}

const workflowModuleState = sharedModuleState<WorkflowModuleState>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'workflowModuleState',
  () => ({
    detailGeneration: 0,
    listGeneration: 0,
    entriesLoad: null,
    entriesRerun: false,
    homeGeneration: 0,
    supersessionGeneration: 0,
    linkGeneration: 0,
    pendingLinks: null,
    watchedGeneration: 0,
    watchedGenerations: new Map<string, number>(),
  }),
);

function currentProjectId(): string | null {
  return useProjectStore.getState().currentProject?.id ?? null;
}

/**
 * One toast for every workflow action: the title names the action ("Couldn't
 * start the workflow"), the body is main's reason. The title arrives as a
 * descriptor and is translated here, when the toast is raised.
 *
 * It also reports. A rejection main's handler wrap saw is dropped by the
 * reporter, since main judged it. What reports is a throw from this store's own
 * work around the call (applying an agent's status, upserting its session),
 * which the toast alone would have turned into "Couldn't ..." and nothing else.
 * `operation` is the fixed word the report is keyed on.
 */
function reportWorkflowFailure(
  title: MessageDescriptor,
  error: unknown,
  operation: 'action' | 'agent_open' | 'agent_resume' | 'agent_pause' | 'create' = 'action',
): void {
  reportRendererFailure('workflows', operation, error);
  useToastStore.getState().addToast({ title: i18n._(title), ...ipcFailureToastFields(error), variant: 'error' });
}

/**
 * A Pause that could not stop some of its agents names their tasks: those
 * cards keep working under a header that reads Paused. A failed Resume needs
 * no toast of its own, since each task shows the spawn-blocked notice.
 */
function reportStillRunning(failed: readonly WorkflowAgentFailure[]): void {
  const count = failed.length;
  const tasks = failed.map((failure) => `#${failure.displayId}`).join(', ');
  useToastStore.getState().addToast({
    title: i18n._(plural({ count }, { one: "Couldn't pause # agent", other: "Couldn't pause # agents" })),
    message: i18n._(msg`Still running: ${{ tasks }}.`),
    variant: 'error',
  });
}

/**
 * A Start that took in tasks already in Done names them: their cards arrive in
 * Done on the canvas, and nothing there says why. One task opens on a click.
 */
function reportCountedFinished(finished: readonly WorkflowFinishedTakeIn[]): void {
  const count = finished.length;
  const tasks = finished.map((task) => `#${task.displayId}`).join(', ');
  const singleTask = count === 1 ? finished[0] : null;
  useToastStore.getState().addToast({
    title: i18n._(plural({ count }, { one: 'Counted # task as finished', other: 'Counted # tasks as finished' })),
    message: i18n._(msg`Already in Done: ${{ tasks }}.`),
    variant: 'info',
    ...(singleTask ? { onOpen: () => openTaskFromNotification(singleTask.projectId, singleTask.taskId) } : {}),
  });
}

/**
 * A delete asked to take the tasks that never started names each one it could
 * not delete, with main's reason, and its card opens the task: it stays in To
 * Do as an ordinary task. The workflow itself is gone.
 */
function reportNotDeleted(failed: readonly WorkflowDeleteFailure[]): void {
  for (const failure of failed) {
    const displayId = failure.displayId;
    const reason = asSentence(failure.reason);
    useToastStore.getState().addToast({
      title: i18n._(msg`Couldn't delete task`),
      message: i18n._(msg`#${{ displayId }} stays in To Do. ${{ reason }}`),
      variant: 'error',
      onOpen: () => openTaskFromNotification(failure.projectId, failure.taskId),
    });
  }
}

/**
 * Keep every task and link object a reload did not change, so the canvas
 * re-renders only the cards that did. Every push reloads the whole workflow,
 * and without this one moved card repaints all 100 (measured with
 * `scripts/drag-perf-rig.mjs`, W100). A JSON compare costs about a
 * millisecond for 100 tasks, once per reload.
 */
export function shareUnchanged(previous: WorkflowDetail | null, next: WorkflowDetail): WorkflowDetail {
  if (!previous || previous.workflow.id !== next.workflow.id) return next;
  const previousTasks = new Map(previous.tasks.map((task) => [task.key, task]));
  const tasks = next.tasks.map((task) => {
    const before = previousTasks.get(task.key);
    return before && JSON.stringify(before) === JSON.stringify(task) ? before : task;
  });
  const sameTasks = tasks.length === previous.tasks.length && tasks.every((task, index) => task === previous.tasks[index]);
  const sameLinks = JSON.stringify(previous.links) === JSON.stringify(next.links);
  return {
    ...next,
    tasks: sameTasks ? previous.tasks : tasks,
    links: sameLinks ? previous.links : next.links,
  };
}

/**
 * The same for the summaries: keep each workflow row and each task's board
 * facts that a reload did not change. A board card reads its own facts by
 * reference, so a move in a 100-task workflow re-renders the cards whose
 * footer or lock changed, not every card in the workflow.
 */
export function shareSummaries(previous: readonly WorkflowSummary[], next: WorkflowSummary[]): WorkflowSummary[] {
  if (previous.length === 0) return next;
  const before = new Map(previous.map((summary) => [summary.workflow.id, summary]));
  return next.map((summary) => {
    const old = before.get(summary.workflow.id);
    if (!old) return summary;
    const workflow = JSON.stringify(old.workflow) === JSON.stringify(summary.workflow) ? old.workflow : summary.workflow;
    const boardTasks: WorkflowSummary['boardTasks'] = {};
    for (const [taskId, facts] of Object.entries(summary.boardTasks)) {
      const oldFacts = old.boardTasks[taskId];
      boardTasks[taskId] = oldFacts && JSON.stringify(oldFacts) === JSON.stringify(facts) ? oldFacts : facts;
    }
    return { ...summary, workflow, boardTasks };
  });
}

/**
 * The same for every project's list: keep each row a reload did not change, so a
 * push re-renders only the rows whose workflow changed. Returns `previous` when
 * nothing did.
 */
export function shareEntries(previous: WorkflowListEntry[], next: WorkflowListEntry[]): WorkflowListEntry[] {
  if (previous.length === 0) return next;
  const before = new Map(previous.map((entry) => [entry.summary.workflow.id, entry]));
  const shared = next.map((entry) => {
    const old = before.get(entry.summary.workflow.id);
    return old && JSON.stringify(old) === JSON.stringify(entry) ? old : entry;
  });
  const same = shared.length === previous.length && shared.every((entry, index) => entry === previous[index]);
  return same ? previous : shared;
}

/** One workflow's summary from every project's list, by id. */
export function summaryOf(entries: readonly WorkflowListEntry[], workflowId: string | null): WorkflowSummary | null {
  if (!workflowId) return null;
  return entries.find((entry) => entry.summary.workflow.id === workflowId)?.summary ?? null;
}

/**
 * The supersessions by source task id, keeping each entry a reload did not
 * change. Every Done row subscribes to its own entry by reference, so a reload
 * re-renders only the rows whose line changed.
 */
export function shareSupersessions(
  previous: Readonly<Record<string, WorkflowSupersession>>,
  next: readonly WorkflowSupersession[],
): Record<string, WorkflowSupersession> {
  const bySource: Record<string, WorkflowSupersession> = {};
  for (const supersession of next) {
    const old = previous[supersession.sourceTaskId];
    const unchanged = old
      && old.workflowId === supersession.workflowId
      && old.title === supersession.title
      && old.colorSlot === supersession.colorSlot;
    bySource[supersession.sourceTaskId] = unchanged ? old : supersession;
  }
  const previousKeys = Object.keys(previous);
  const same = previousKeys.length === next.length
    && previousKeys.every((key) => bySource[key] === previous[key]);
  return same ? previous : bySource;
}

const EMPTY_SUPERSESSIONS: Record<string, WorkflowSupersession> = {};

const workflowStoreInitializer: StateCreator<WorkflowStore> = (set, get) => {
  /**
   * Run one change against the workflow on screen. `projectId` is read when the
   * user acted, never after the await, so a project switch mid-call cannot aim
   * it elsewhere.
   */
  async function onSelected<Result>(
    failure: MessageDescriptor,
    run: (projectId: string, workflowId: string) => Promise<Result>,
  ): Promise<{ ok: true; value: Result } | { ok: false }> {
    const { viewProjectId: projectId, selectedWorkflowId } = get();
    if (!projectId || !selectedWorkflowId) return { ok: false };
    try {
      return { ok: true, value: await run(projectId, selectedWorkflowId) };
    } catch (error) {
      reportWorkflowFailure(failure, error);
      return { ok: false };
    }
  }

  /**
   * Load a card's workflow for the links overlay. A clear (Escape, a click on
   * empty board, the pointer leaving a previewed card) or a newer load while
   * this one waits wins: a late answer must not bring the overlay back. A
   * superseded load returns without touching `linkFocusLoading`: whatever
   * superseded it owns the flag now.
   */
  async function loadLinks(taskId: string, homeProjectId: string, workflowId: string, kept: boolean): Promise<void> {
    const generation = ++workflowModuleState.linkGeneration;
    workflowModuleState.pendingLinks = { taskId, kept };
    if (!get().linkFocusLoading) set({ linkFocusLoading: true });
    try {
      const detail = await window.electronAPI.workflows.get(homeProjectId, workflowId);
      if (generation !== workflowModuleState.linkGeneration) return;
      workflowModuleState.pendingLinks = null;
      set({ linkFocus: { taskId, homeProjectId, detail, kept }, linkFocusLoading: false });
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the links overlay clears.
      console.warn('[workflow-store] Failed to load the workflow for its links:', describeIpcError(error));
      if (generation !== workflowModuleState.linkGeneration) return;
      workflowModuleState.pendingLinks = null;
      set({ linkFocus: null, linkFocusLoading: false });
    }
  }

  /** Reload a watched workflow (a task detail's panel), keeping what did not change. */
  async function refreshWatched(workflowId: string): Promise<void> {
    const watched = get().watchedDetails[workflowId];
    if (!watched) return;
    // Two pushes in a row can answer out of order: only the newest read lands.
    const generation = ++workflowModuleState.watchedGeneration;
    workflowModuleState.watchedGenerations.set(workflowId, generation);
    let detail: WorkflowDetail;
    try {
      detail = await window.electronAPI.workflows.get(watched.homeProjectId, workflowId);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the task's workflow panel
      // says the workflow is gone, keeps the detail it has, or says it could not be loaded.
      const message = describeIpcError(error);
      console.warn('[workflow-store] Failed to load a task\'s workflow:', message);
      if (workflowModuleState.watchedGenerations.get(workflowId) !== generation) return;
      const current = get().watchedDetails[workflowId];
      // Only main's not-found refusal means the workflow is gone. Anything else
      // (a locked database, a home that will not open) may pass, so the panel
      // keeps a detail it already has and says the read failed only without one.
      const readFailure: WatchedReadFailure = message.includes(WORKFLOW_REFUSALS.notFound(workflowId)) ? 'gone' : 'unreadable';
      if (!current || current.readFailure === readFailure) return;
      set({ watchedDetails: { ...get().watchedDetails, [workflowId]: { ...current, readFailure } } });
      return;
    }
    if (workflowModuleState.watchedGenerations.get(workflowId) !== generation) return;
    const current = get().watchedDetails[workflowId];
    if (!current) return;
    set({ watchedDetails: { ...get().watchedDetails, [workflowId]: { ...current, detail: shareUnchanged(current.detail, detail), readFailure: null } } });
  }

  /**
   * Show what an open or resume answered. The session arrives in the session
   * store by its own push too; upserting it here saves the pane a frame with
   * nothing in it.
   */
  function applyAgentStatus(workflowId: string, status: WorkflowAgentStatus): void {
    if (status.session) useSessionStore.getState().upsertSession(status.session);
    const { [workflowId]: _previous, ...rest } = get().agentUnavailable;
    const { [workflowId]: _previousSetup, ...restSetup } = get().agentSetupNeeded;
    const { [workflowId]: _previousRequest, ...restRequest } = get().agentStartsOnRequest;
    set({
      agentUnavailable: status.unavailable ? { ...rest, [workflowId]: status.unavailable } : rest,
      agentSetupNeeded: status.setupNeeded ? { ...restSetup, [workflowId]: true } : restSetup,
      agentStartsOnRequest: status.startsOnRequest ? { ...restRequest, [workflowId]: true } : restRequest,
    });
  }

  /** One change against a workflow named by its home and id. */
  async function onWorkflow(failure: MessageDescriptor, run: () => Promise<unknown>): Promise<boolean> {
    try {
      await run();
      return true;
    } catch (error) {
      reportWorkflowFailure(failure, error);
      return false;
    }
  }

  return {
    projectId: null,
    summaries: [],
    entries: [],
    entriesLoaded: false,
    entriesLoadFailed: false,
    supersededBy: EMPTY_SUPERSESSIONS,
    viewProjectId: null,
    selectedWorkflowId: null,
    detail: null,
    selectedTaskKey: null,
    homeSummaries: {},
    linkFocus: null,
    linkFocusLoading: false,
    watchedDetails: {},
    agentUnavailable: {},
    agentSetupNeeded: {},
    agentStartsOnRequest: {},
    agentPaneSessionId: null,
    agentPaneCollapsed: false,

    setAgentPaneSessionId: (sessionId) => {
      if (get().agentPaneSessionId !== sessionId) set({ agentPaneSessionId: sessionId });
    },

    setAgentPaneCollapsed: (collapsed) => set({ agentPaneCollapsed: collapsed }),

    clearAgentRefusal: (workflowId) => {
      const { agentUnavailable, agentSetupNeeded } = get();
      if (!(workflowId in agentUnavailable) && !agentSetupNeeded[workflowId]) return;
      const { [workflowId]: _clearedReason, ...restUnavailable } = agentUnavailable;
      const { [workflowId]: _clearedSetup, ...restSetup } = agentSetupNeeded;
      set({ agentUnavailable: restUnavailable, agentSetupNeeded: restSetup });
    },

    openAgent: async (grid) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return;
      try {
        applyAgentStatus(selectedWorkflowId, await window.electronAPI.workflows.agentOpen(projectId, selectedWorkflowId, grid?.cols, grid?.rows));
      } catch (error) {
        reportWorkflowFailure(msg`Couldn't start the workflow agent`, error, 'agent_open');
      }
    },

    resumeAgent: async (grid) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return;
      try {
        applyAgentStatus(selectedWorkflowId, await window.electronAPI.workflows.agentResume(projectId, selectedWorkflowId, grid?.cols, grid?.rows));
      } catch (error) {
        reportWorkflowFailure(msg`Couldn't resume the workflow agent`, error, 'agent_resume');
      }
    },

    pauseAgent: async () => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return;
      try {
        await window.electronAPI.workflows.agentPause(projectId, selectedWorkflowId);
      } catch (error) {
        reportWorkflowFailure(msg`Couldn't pause the workflow agent`, error, 'agent_pause');
      }
    },

    loadWorkflows: async () => {
      const projectId = currentProjectId();
      const generation = ++workflowModuleState.listGeneration;
      // Alongside, not after: the Done rows' lines need no summary.
      void get().loadSupersessions();
      if (!projectId) {
        set({ projectId: null, summaries: [] });
        return;
      }
      let summaries: WorkflowSummary[];
      try {
        summaries = await window.electronAPI.workflows.list(projectId);
      } catch (error) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the last list stays, or
        // an empty one after a project switch.
        console.error('[workflow-store] Failed to load workflows:', describeIpcError(error));
        // A project switch whose read failed must not leave the old project's
        // workflows on the new project's cards.
        if (generation === workflowModuleState.listGeneration && get().projectId !== projectId) {
          set({ projectId, summaries: [] });
        }
        return;
      }
      if (generation !== workflowModuleState.listGeneration) return;
      const previous = get();
      const sameProject = previous.projectId === projectId;
      set({ projectId, summaries: sameProject ? shareSummaries(previous.summaries, summaries) : summaries });
    },

    loadAllWorkflows: () => {
      // One read at a time: every project's list is a full recompute in main,
      // and a run of pushes would otherwise start one each. A call while a read
      // is in flight asks for one more read after it and waits for that one,
      // so an awaited load always read after the call that asked for it.
      if (workflowModuleState.entriesLoad) {
        workflowModuleState.entriesRerun = true;
        return workflowModuleState.entriesLoad;
      }
      const readUntilCurrent = async (): Promise<void> => {
        try {
          do {
            workflowModuleState.entriesRerun = false;
            // A read is on its way again, so the page waits instead of saying it failed.
            if (get().entriesLoadFailed) set({ entriesLoadFailed: false });
            let entries: WorkflowListEntry[];
            try {
              entries = await window.electronAPI.workflows.listAll();
            } catch (error) {
              // report-ok: main's IPC wrap reports a handler's rejection, and the last list stays.
              console.error('[workflow-store] Failed to load every workflow:', describeIpcError(error));
              // The page stops showing that it is waiting: no read is on its way.
              if (!get().entriesLoaded) set({ entriesLoadFailed: true });
              continue;
            }
            set({ entries: shareEntries(get().entries, entries), entriesLoaded: true, entriesLoadFailed: false });
          } while (workflowModuleState.entriesRerun);
        } finally {
          // Cleared in the same tick the loop ends, so a call after the last
          // read starts a read of its own instead of joining a finished one.
          workflowModuleState.entriesLoad = null;
        }
      };
      workflowModuleState.entriesLoad = readUntilCurrent();
      return workflowModuleState.entriesLoad;
    },

    loadSupersessions: async () => {
      const projectId = currentProjectId();
      const generation = ++workflowModuleState.supersessionGeneration;
      if (!projectId) {
        set({ supersededBy: EMPTY_SUPERSESSIONS });
        return;
      }
      let supersessions: WorkflowSupersession[];
      try {
        supersessions = await window.electronAPI.workflows.listSupersessions(projectId);
      } catch (error) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the Done rows keep the
        // lines they had.
        console.error('[workflow-store] Failed to load superseded tasks:', describeIpcError(error));
        return;
      }
      // A newer load, or a project switch while this one was in flight, wins.
      if (generation !== workflowModuleState.supersessionGeneration || currentProjectId() !== projectId) return;
      const previous = get().supersededBy;
      const next = shareSupersessions(previous, supersessions);
      if (next !== previous) set({ supersededBy: next });
    },

    loadHomeSummaries: async (homeProjectIds) => {
      const own = currentProjectId();
      const wanted = [...new Set(homeProjectIds)].filter((id) => id && id !== own);
      const generation = ++workflowModuleState.homeGeneration;
      const loaded: Record<string, WorkflowSummary[]> = {};
      await Promise.all(wanted.map(async (homeProjectId) => {
        try {
          const list = await window.electronAPI.workflows.list(homeProjectId);
          loaded[homeProjectId] = shareSummaries(get().homeSummaries[homeProjectId] ?? [], list);
        } catch (error) {
          // A home that cannot be read (closed, deleted) names nothing; its cards show no workflow strip.
          // That rejection is main's, and the reporter drops it. A throw from
          // sharing the list is this store's, and it costs the same strip.
          reportRendererFailure('workflows', 'home_summaries', error);
          console.warn('[workflow-store] Failed to load another project\'s workflows:', describeIpcError(error));
        }
      }));
      if (generation !== workflowModuleState.homeGeneration) return;
      set({ homeSummaries: loaded });
    },

    showLinks: (taskId, homeProjectId, workflowId) => loadLinks(taskId, homeProjectId, workflowId, true),

    previewLinks: async (taskId, homeProjectId, workflowId) => {
      const { linkFocus } = get();
      if (linkFocus?.kept || workflowModuleState.pendingLinks?.kept) return;
      if (linkFocus?.taskId === taskId || workflowModuleState.pendingLinks?.taskId === taskId) return;
      await loadLinks(taskId, homeProjectId, workflowId, false);
    },

    endPreview: (taskId) => {
      const { linkFocus } = get();
      if (workflowModuleState.pendingLinks?.taskId === taskId && !workflowModuleState.pendingLinks.kept) {
        get().clearLinks();
        return;
      }
      // A load for another card under way is left to land.
      if (linkFocus?.taskId === taskId && !linkFocus.kept) set({ linkFocus: null });
    },

    clearLinks: () => {
      workflowModuleState.linkGeneration += 1;
      workflowModuleState.pendingLinks = null;
      set({ linkFocus: null, linkFocusLoading: false });
    },

    watchDetail: (homeProjectId, workflowId) => {
      const existing = get().watchedDetails[workflowId];
      set({
        watchedDetails: {
          ...get().watchedDetails,
          [workflowId]: { homeProjectId, watchers: (existing?.watchers ?? 0) + 1, detail: existing?.detail ?? null, readFailure: existing?.readFailure ?? null },
        },
      });
      // A panel opening over a failed read asks again rather than inherit a
      // failure that may have passed.
      if (!existing || existing.readFailure) void refreshWatched(workflowId);
      return () => {
        const current = get().watchedDetails[workflowId];
        if (!current) return;
        const { [workflowId]: _removed, ...rest } = get().watchedDetails;
        if (current.watchers <= 1) workflowModuleState.watchedGenerations.delete(workflowId);
        set({ watchedDetails: current.watchers <= 1 ? rest : { ...rest, [workflowId]: { ...current, watchers: current.watchers - 1 } } });
      };
    },

    loadWatchedDetails: async () => {
      await Promise.all(Object.keys(get().watchedDetails).map(refreshWatched));
    },

    selectWorkflow: (homeProjectId, workflowId, taskKey = null) => {
      const previous = get();
      if (workflowId !== null && workflowId === previous.selectedWorkflowId && homeProjectId === previous.viewProjectId) {
        set({ selectedTaskKey: taskKey });
        if (!previous.detail) void get().loadDetail();
        return;
      }
      set({
        viewProjectId: workflowId ? homeProjectId : null,
        selectedWorkflowId: workflowId,
        detail: null,
        selectedTaskKey: taskKey,
      });
      if (workflowId) void get().loadDetail();
    },

    selectTask: (taskKey) => set({ selectedTaskKey: taskKey }),

    loadDetail: async () => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      const generation = ++workflowModuleState.detailGeneration;
      if (!projectId || !selectedWorkflowId) return;
      let detail: WorkflowDetail;
      try {
        detail = await window.electronAPI.workflows.get(projectId, selectedWorkflowId);
      } catch (error) {
        // report-ok: main's IPC wrap reports a handler's rejection. The usual one is a
        // workflow deleted under the view (by an agent, or another surface): the list reload
        // that follows drops its row, and the open view goes back to the list
        // (WorkflowsView's vanished-workflow effect).
        console.warn('[workflow-store] Failed to load workflow:', describeIpcError(error));
        return;
      }
      if (generation !== workflowModuleState.detailGeneration || get().selectedWorkflowId !== selectedWorkflowId) return;
      const selectedTaskKey = get().selectedTaskKey;
      set({
        detail: shareUnchanged(get().detail, detail),
        // A selected task that left the workflow leaves the inspector.
        selectedTaskKey: selectedTaskKey && detail.tasks.some((task) => task.key === selectedTaskKey) ? selectedTaskKey : null,
      });
    },

    handleChanged: (event) => {
      const { projectId, viewProjectId, selectedWorkflowId, homeSummaries, linkFocus } = get();
      // Every push: the page's list and the rail's mark read every project's workflows.
      void get().loadAllWorkflows();
      if (event.projectId === viewProjectId && event.workflowId === selectedWorkflowId) void get().loadDetail();
      if (event.projectId === projectId) {
        void get().loadWorkflows();
      } else if (homeSummaries[event.projectId]) {
        // Another project's workflow with a task on this board: its name, state and lock.
        void get().loadHomeSummaries(Object.keys(homeSummaries));
      }
      if (linkFocus && linkFocus.detail.workflow.id === event.workflowId) {
        // Reload what is on screen, kept or previewed as it is, unless a load
        // for another card is under way: that one replaces it anyway.
        const loadingAnother = workflowModuleState.pendingLinks !== null && workflowModuleState.pendingLinks.taskId !== linkFocus.taskId;
        if (!loadingAnother) {
          void loadLinks(linkFocus.taskId, linkFocus.homeProjectId, event.workflowId, workflowModuleState.pendingLinks?.kept ?? linkFocus.kept);
        }
      }
      if (get().watchedDetails[event.workflowId]) void refreshWatched(event.workflowId);
    },

    createWorkflow: async (projectId, sourceTaskId) => {
      try {
        const workflow = await window.electronAPI.workflows.create(projectId, sourceTaskId);
        // The push reloads the list too; this one lets the caller open a row that is there.
        await get().loadAllWorkflows();
        return workflow;
      } catch (error) {
        reportWorkflowFailure(msg`Couldn't create the workflow`, error, 'create');
        return null;
      }
    },

    renameWorkflow: async (title) =>
      (await onSelected(msg`Couldn't rename the workflow`, (projectId, workflowId) =>
        window.electronAPI.workflows.rename(projectId, workflowId, title))).ok,

    deleteWorkflow: async (options) => {
      const deletedId = get().selectedWorkflowId;
      const result = await onSelected(msg`Couldn't delete the workflow`, (projectId, workflowId) =>
        window.electronAPI.workflows.delete(projectId, workflowId, options));
      if (result.ok) {
        if (result.value.failed.length > 0) reportNotDeleted(result.value.failed);
        // Another workflow picked while the delete ran keeps its selection.
        if (get().selectedWorkflowId === deletedId) set({ viewProjectId: null, selectedWorkflowId: null, detail: null, selectedTaskKey: null });
        await Promise.all([get().loadWorkflows(), get().loadAllWorkflows()]);
      }
      return result.ok;
    },

    startWorkflow: async (resetTaskIds) => {
      const result = await onSelected(msg`Couldn't start the workflow`, (projectId, workflowId) =>
        window.electronAPI.workflows.start(projectId, workflowId, resetTaskIds));
      if (result.ok && result.value.countedFinished.length > 0) reportCountedFinished(result.value.countedFinished);
      // A refusal can mean a task started since the detail was read, which the
      // next confirm has to name.
      if (!result.ok) void get().loadDetail();
      return result.ok;
    },

    pauseWorkflow: async () => {
      const result = await onSelected(msg`Couldn't pause the workflow`, (projectId, workflowId) =>
        window.electronAPI.workflows.pause(projectId, workflowId));
      if (result.ok && result.value.failed.length > 0) reportStillRunning(result.value.failed);
      return result.ok;
    },

    resumeWorkflow: async () =>
      (await onSelected(msg`Couldn't resume the workflow`, (projectId, workflowId) =>
        window.electronAPI.workflows.resume(projectId, workflowId))).ok,

    addTask: async (input) => {
      const result = await onSelected(msg`Couldn't add the task`, (projectId, workflowId) =>
        window.electronAPI.workflows.addTask(projectId, workflowId, input));
      if (!result.ok) return null;
      set({ selectedTaskKey: result.value });
      return result.value;
    },

    updateTask: async (key, input) =>
      (await onSelected(msg`Couldn't save the task`, (projectId, workflowId) =>
        window.electronAPI.workflows.updateTask(projectId, workflowId, key, input))).ok,

    removeTask: async (key) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return false;
      const ok = await get().removeTaskIn(projectId, selectedWorkflowId, key);
      if (ok && get().selectedTaskKey === key) set({ selectedTaskKey: null });
      return ok;
    },

    setLink: async (blockerKey, blockedKey, linked) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return false;
      return get().setLinkIn(projectId, selectedWorkflowId, blockerKey, blockedKey, linked);
    },

    setRoute: async (key, swimlaneIds) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return false;
      return get().setRouteIn(projectId, selectedWorkflowId, key, swimlaneIds);
    },

    setWait: async (key, swimlaneIds) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return false;
      return get().setWaitIn(projectId, selectedWorkflowId, key, swimlaneIds);
    },

    setTaskPlanApproval: async (key, planApproval) => {
      const { viewProjectId: projectId, selectedWorkflowId } = get();
      if (!projectId || !selectedWorkflowId) return false;
      return get().setTaskPlanApprovalIn(projectId, selectedWorkflowId, key, planApproval);
    },

    // The WORKFLOW_CHANGED push that follows reloads the detail, so the control
    // shows the stored value rather than an optimistic copy.
    setTaskPlanApprovalIn: (homeProjectId, workflowId, key, planApproval) =>
      onWorkflow(msg`Couldn't change plan approval`, () =>
        window.electronAPI.workflows.setTaskPlanApproval(homeProjectId, workflowId, key, planApproval)),

    removeTaskIn: (homeProjectId, workflowId, key) =>
      onWorkflow(msg`Couldn't remove the task`, () => window.electronAPI.workflows.removeTask(homeProjectId, workflowId, key)),

    setLinkIn: (homeProjectId, workflowId, blockerKey, blockedKey, linked) =>
      onWorkflow(linked ? msg`Couldn't link the tasks` : msg`Couldn't remove the link`, () =>
        window.electronAPI.workflows.setLink(homeProjectId, workflowId, blockerKey, blockedKey, linked)),

    listJoinCandidates: async (homeProjectId, workflowId, boardProjectId) => {
      let found: WorkflowJoinCandidate[] = [];
      const ok = await onWorkflow(msg`Couldn't list the board's tasks`, async () => {
        found = await window.electronAPI.workflows.listJoinCandidates(homeProjectId, workflowId, boardProjectId);
      });
      return ok ? found : [];
    },

    // The WORKFLOW_CHANGED push that follows reloads the detail with the card in it.
    addCardBlockerIn: (homeProjectId, workflowId, blockedKey, card) =>
      onWorkflow(msg`Couldn't link the tasks`, () =>
        window.electronAPI.workflows.addCardBlocker(homeProjectId, workflowId, blockedKey, card.projectId, card.taskId)),

    setRouteIn: (homeProjectId, workflowId, key, swimlaneIds) =>
      onWorkflow(msg`Couldn't change the route`, () => window.electronAPI.workflows.setRoute(homeProjectId, workflowId, key, swimlaneIds)),

    setWaitIn: (homeProjectId, workflowId, key, swimlaneIds) =>
      onWorkflow(msg`Couldn't change where the task waits`, () => window.electronAPI.workflows.setWait(homeProjectId, workflowId, key, swimlaneIds)),

    setPositionsIn: (homeProjectId, workflowId, positions) =>
      onWorkflow(msg`Couldn't save the layout`, () => window.electronAPI.workflows.setPositions(homeProjectId, workflowId, positions)),

    setPositions: async (positions) => {
      const detail = get().detail;
      if (detail) {
        const byKey = new Map((positions ?? []).map((position) => [position.key, position]));
        set({
          detail: {
            ...detail,
            tasks: detail.tasks.map((task) => {
              if (positions === null) return { ...task, canvasX: null, canvasY: null };
              const position = byKey.get(task.key);
              return position ? { ...task, canvasX: Math.round(position.x), canvasY: Math.round(position.y) } : task;
            }),
          },
        });
      }
      const saved = (await onSelected(msg`Couldn't save the layout`, (projectId, workflowId) =>
        window.electronAPI.workflows.setPositions(projectId, workflowId, positions))).ok;
      // The positions above were drawn before the save. A refused save writes
      // nothing, so no push arrives to put the cards back: read them again.
      if (!saved) void get().loadDetail();
      return saved;
    },
  };
};

const createWorkflowStore = () => create<WorkflowStore>(workflowStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime export is the non-component hook, so it is not a
// React Fast Refresh boundary. Pin the instance in `import.meta.hot.data` so a
// Fast Refresh cannot hand a second store to part of the view.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedWorkflowStore: ReturnType<typeof createWorkflowStore> | undefined = import.meta.hot?.data?.workflowStore;
if (preservedWorkflowStore) refreshPinnedStore(preservedWorkflowStore, workflowStoreInitializer);

export const useWorkflowStore = preservedWorkflowStore ?? createWorkflowStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.workflowStore = useWorkflowStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
