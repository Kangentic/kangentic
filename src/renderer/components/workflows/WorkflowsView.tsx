import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import type { Task, WorkflowViewTask } from '../../../shared/types';
import { WORKFLOW_REFUSAL_MESSAGES } from '../../../shared/workflows/workflow-refusals';
import { translateText } from '../../i18n/translate';
import { summaryOf, useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useBoardStore } from '../../stores/board-store';
import { useToastStore } from '../../stores/toast-store';
import { useConfigStore } from '../../stores/config-store';
import { describeIpcError, asSentence, ipcErrorWasReported } from '../../lib/ipc-error';
import { openTaskFromNotification } from '../../utils/open-task-from-notification';
import { useHmrGeneration } from '../../utils/hmr-generation';
import { NewTaskDialog } from '../dialogs/NewTaskDialog';
import { WorkflowCanvas, type WorkflowCanvasTarget } from './WorkflowCanvas';
import { WorkflowHeader } from './WorkflowHeader';
import { WorkflowInspector } from './WorkflowInspector';
import { DeleteWorkflowDialog, RemoveTaskDialog, RenameWorkflowDialog, StartWorkflowDialog } from './WorkflowDialogs';
import { WorkflowCardMenu } from './WorkflowCardMenu';
import { DeleteTaskDialog } from '../board/DeleteTaskDialog';
import { DONE_COLOR_FALLBACK, findTask, firstInRunOrder } from './workflow-graph';
import { NoWorkflowsIllustration } from './NoWorkflowsIllustration';
import { requestWorkflowsDetail } from './useWorkflowsDetailOwnership';
import { showProjectBoard } from './show-project-board';
import { readPopOutDescriptor } from '../../pop-out/read-descriptor';
import { registerPageBack } from '../../utils/page-back-registry';
import { firstCrumbBackTarget, pageBackTarget, resolveFirstCrumb } from './workflow-breadcrumb';
import { goToWorkflowBackTarget, workflowsPageBackBlocked } from './workflow-back';
import {
  useWorkflowAgentWorking,
  workflowAgentPaneDockedMin,
  workflowAgentPaneWidth,
  WorkflowAgentPane,
  WORKFLOW_CANVAS_MIN_WIDTH,
} from './WorkflowAgentPane';

/**
 * One workflow open on the Workflows page: the header (back to the list, its
 * name, its lifecycle, its progress, Find a task), the canvas, and the
 * inspector beside it, which never closes so the canvas never shifts. Find a
 * task hides every card that does not match, with its links, and the rest keep
 * their places.
 *
 * A task opens in the page's own window layer, over the canvas, whichever
 * board it lives on, and no project is switched.
 *
 * Loaded only when a workflow first opens (`LazyWorkflowsView`), so the board,
 * the list and the web demo pay nothing for React Flow until then.
 */

type ViewDialog =
  | { kind: 'start' }
  | { kind: 'delete' }
  | { kind: 'rename' }
  | { kind: 'remove'; key: string }
  | { kind: 'addTask' }
  | { kind: 'editPlanned'; key: string }
  | { kind: 'deleteTask'; task: Task; projectId: string };

/**
 * An empty workflow's canvas (sign-off 10): the No workflows drawing, a title,
 * and the three steps from a plan to a run, one line each. No button: Add task
 * stays in the canvas tools. It goes when the first card lands, the same
 * moment that card is selected. It takes no pointer, so a click on the canvas
 * under it still reaches the pane. Static, like the No workflows state.
 */
function EmptyWorkflowWelcome() {
  const { t } = useLingui();
  // What the canvas walks through, in order (sign-off 10). Each step's id is its React key.
  const welcomeSteps = [
    { id: 'plan', text: t`Tell the workflow agent what to build, and it plans the tasks.` },
    { id: 'review', text: t`Review the plan, and click a task to change its route or blockers.` },
    { id: 'start', text: t`Press Start and the tasks run automatically in order until complete.` },
  ];
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" data-testid="workflow-canvas-welcome">
      {/* A touch above center, as drawn, so the canvas tools below keep their room. */}
      <div className="absolute left-1/2 top-[47%] flex w-max max-w-full -translate-x-1/2 -translate-y-1/2 flex-col items-center px-4">
        <NoWorkflowsIllustration />
        <div className="mt-[18px] text-lg font-semibold text-fg" data-testid="workflow-canvas-welcome-title"><Trans>Nothing planned yet</Trans></div>
        <ol className="mt-3 flex flex-col gap-2">
          {welcomeSteps.map((step, index) => (
            <li key={step.id} className="flex items-start gap-2.5" data-testid="workflow-canvas-welcome-step">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-fg-faint/20 text-[11px] font-semibold text-fg-muted">
                {index + 1}
              </span>
              {/* text-sm, ui-conventions.md's floor for an empty state's text. */}
              <span className="text-sm leading-5 text-fg-muted">{step.text}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

export function WorkflowsView() {
  const { t } = useLingui();
  const detail = useWorkflowStore((state) => state.detail);
  // The open workflow's row alone: a push that changes another workflow's row
  // keeps this one's reference (shareEntries), so the view does not re-render.
  const selected = useWorkflowStore((state) => summaryOf(state.entries, state.selectedWorkflowId));
  const selectedWorkflowId = useWorkflowStore((state) => state.selectedWorkflowId);
  const homeProjectId = useWorkflowStore((state) => state.viewProjectId);
  const selectedTaskKey = useWorkflowStore((state) => state.selectedTaskKey);
  const selectTask = useWorkflowStore((state) => state.selectTask);
  const setPositions = useWorkflowStore((state) => state.setPositions);
  const setPositionsIn = useWorkflowStore((state) => state.setPositionsIn);
  const setLink = useWorkflowStore((state) => state.setLink);
  const setRoute = useWorkflowStore((state) => state.setRoute);
  const setWait = useWorkflowStore((state) => state.setWait);
  const addTask = useWorkflowStore((state) => state.addTask);
  const updateTask = useWorkflowStore((state) => state.updateTask);
  const removeTask = useWorkflowStore((state) => state.removeTask);
  const renameWorkflow = useWorkflowStore((state) => state.renameWorkflow);
  const setTaskPlanApproval = useWorkflowStore((state) => state.setTaskPlanApproval);
  const deleteWorkflow = useWorkflowStore((state) => state.deleteWorkflow);
  const startWorkflow = useWorkflowStore((state) => state.startWorkflow);
  const pauseWorkflow = useWorkflowStore((state) => state.pauseWorkflow);
  const resumeWorkflow = useWorkflowStore((state) => state.resumeWorkflow);
  const swimlanes = useBoardStore((state) => state.swimlanes);
  const boardTasks = useBoardStore((state) => state.tasks);
  const origin = useWorkflowsPageStore((state) => state.origin);
  const currentProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const projects = useProjectStore((state) => state.projects);
  // The list's word on where the open workflow's tasks live, as one boolean so
  // a list push that changes nothing here does not re-render the view.
  const listedOnCurrentBoard = useWorkflowStore((state) => {
    if (!currentProjectId || !state.selectedWorkflowId) return false;
    const entry = state.entries.find((candidate) => candidate.summary.workflow.id === state.selectedWorkflowId);
    return entry?.projectIds.includes(currentProjectId) ?? false;
  });
  const [findQuery, setFindQuery] = useState('');
  const [dialog, setDialog] = useState<ViewDialog | null>(null);
  const [cardMenu, setCardMenu] = useState<{ key: string; position: { x: number; y: number } } | null>(null);
  // React Flow keeps internal subscription state: re-key its provider on a
  // Fast Refresh, as every DndContext is (hmr-patterns.md, Pattern C).
  const hmrGeneration = useHmrGeneration();
  // While the workflow agent is mid-turn, what would change its plan waits (board 2c).
  const planHeld = useWorkflowAgentWorking(selectedWorkflowId);
  const agentPaneWidth = workflowAgentPaneWidth(useConfigStore((state) => state.config.workflows?.agentPaneWidth));
  // The body row's width decides whether the open agent pane takes its own
  // width or floats over the canvas. Only that decision is state, so a window
  // resize re-renders the view when it flips, not at every pixel.
  const dockedMin = workflowAgentPaneDockedMin(agentPaneWidth);
  const dockedMinRef = useRef(dockedMin);
  const bodyRowRef = useRef<HTMLDivElement>(null);
  const bodyRowWidthRef = useRef(Number.POSITIVE_INFINITY);
  const [paneFloats, setPaneFloats] = useState(false);
  // A new pane width moves the threshold. Declared first, so the observer's
  // first measure below reads the current one.
  useLayoutEffect(() => {
    dockedMinRef.current = dockedMin;
    setPaneFloats(bodyRowWidthRef.current < dockedMin);
  }, [dockedMin]);
  useLayoutEffect(() => {
    const row = bodyRowRef.current;
    if (!row) return;
    // Measured now as well, so the first frame already has the right layout
    // rather than a docked pane that squeezes the canvas to nothing.
    bodyRowWidthRef.current = row.getBoundingClientRect().width;
    setPaneFloats(bodyRowWidthRef.current < dockedMinRef.current);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width === undefined) return;
      bodyRowWidthRef.current = width;
      setPaneFloats(width < dockedMinRef.current);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  // Every project's list, once: pushes keep it current from then on.
  useEffect(() => {
    if (!useWorkflowStore.getState().entriesLoaded) void useWorkflowStore.getState().loadAllWorkflows();
  }, []);

  // A workflow deleted under the view (by its agent, an MCP call, the other
  // window) takes the page back to its list. Only once its row has been seen:
  // a workflow created a moment ago may not be in the list yet.
  const seenInList = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedWorkflowId) return;
    if (selected) {
      seenInList.current = selectedWorkflowId;
      return;
    }
    if (seenInList.current !== selectedWorkflowId) return;
    seenInList.current = null;
    useWorkflowsPageStore.getState().showList();
  }, [selected, selectedWorkflowId]);
  // Find a task belongs to the workflow it was typed on.
  const [findWorkflowId, setFindWorkflowId] = useState(selectedWorkflowId);
  if (findWorkflowId !== selectedWorkflowId) {
    setFindWorkflowId(selectedWorkflowId);
    setFindQuery('');
  }

  // The board Start creates the planned tasks on. Before a workflow is read, the home board.
  const homeBoardId = detail?.homeBoardId ?? swimlanes[0]?.board_id ?? null;
  const homeLanes = useMemo(() => swimlanes.filter((lane) => lane.board_id === homeBoardId), [swimlanes, homeBoardId]);
  const todoLane = useMemo(() => homeLanes.find((lane) => lane.role === 'todo') ?? null, [homeLanes]);
  const homeDoneColor = useMemo(() => homeLanes.find((lane) => lane.role === 'done')?.color ?? null, [homeLanes]);
  // The board store holds one project's columns, and the workflow may be another's.
  const doneColumnColor = homeDoneColor
    ?? (homeBoardId === null ? null : detail?.boardEnds[homeBoardId]?.done?.color)
    ?? DONE_COLOR_FALLBACK;

  // Find a task: a card whose title or number matches stays, the rest hide
  // with their links. A planned task has no number yet, so only its title counts.
  const trimmedFind = findQuery.trim().toLowerCase().replace(/^#/, '');
  const visibleKeys = useMemo(() => {
    if (!detail || trimmedFind === '') return null;
    const keys = new Set<string>();
    for (const viewTask of detail.tasks) {
      const displayId = viewTask.task ? String(viewTask.task.display_id) : null;
      if (viewTask.title.toLowerCase().includes(trimmedFind) || displayId === trimmedFind) keys.add(viewTask.key);
    }
    return keys;
  }, [detail, trimmedFind]);

  // What the inspector shows on arrival (Final 4). Opening the view, or another
  // workflow, selects the first task in its run order, so the inspector shows a
  // task instead of asking for one. So does losing the selected task to a
  // Remove or a delete, and an empty workflow's first cards landing (the
  // workflow agent's first draft arriving while the user watches, or an Add
  // task). Escape and a click on empty canvas still clear the selection, and
  // nothing selects again until one of those moments comes round. Layout
  // effects, so the run order never paints for a frame first.
  const openedWorkflowId = useRef<string | null>(null);
  // How many tasks the open workflow had when the effect last ran, so the
  // moment it goes from none to some is seen.
  const seenTaskCount = useRef<{ workflowId: string; count: number } | null>(null);
  // The task last selected, until a hand clears the selection: the one to
  // replace if it leaves the workflow.
  const lastSelectedKey = useRef<string | null>(null);
  const selectTaskByHand = useCallback((key: string | null) => {
    if (key === null) lastSelectedKey.current = null;
    selectTask(key);
  }, [selectTask]);
  useLayoutEffect(() => {
    if (selectedTaskKey !== null) lastSelectedKey.current = selectedTaskKey;
  }, [selectedTaskKey]);
  useLayoutEffect(() => {
    if (!detail || detail.workflow.id !== selectedWorkflowId) return;
    // Recorded even while the workflow is empty, so its first cards landing
    // later is not taken for an opening: that moment is its own, below.
    const opening = openedWorkflowId.current !== detail.workflow.id;
    openedWorkflowId.current = detail.workflow.id;
    // Counted before the early returns, so every reload is seen. Only the step
    // from none to some selects: with tasks present, a selection the user
    // cleared stays cleared.
    const seen = seenTaskCount.current;
    const firstCardsLanded = !opening && seen !== null && seen.workflowId === detail.workflow.id
      && seen.count === 0 && detail.tasks.length > 0;
    seenTaskCount.current = { workflowId: detail.workflow.id, count: detail.tasks.length };
    if (selectedTaskKey !== null) return;
    // A Remove clears the selection before the workflow reloads, so this waits
    // until the reloaded workflow no longer holds the task. Picking sooner
    // could pick the task on its way out.
    const lostKey = lastSelectedKey.current;
    const vanished = lostKey !== null && !detail.tasks.some((task) => task.key === lostKey);
    if (!opening && !vanished && !firstCardsLanded) return;
    lastSelectedKey.current = null;
    const first = firstInRunOrder(detail, visibleKeys);
    if (first !== null) selectTask(first);
  }, [detail, selectedWorkflowId, selectedTaskKey, visibleKeys, selectTask]);

  const openTask = useCallback((key: string) => {
    const viewTask = useWorkflowStore.getState().detail?.tasks.find((task) => task.key === key);
    if (!viewTask) return;
    // A task that is still only planned has no task window yet: it opens in
    // the task form, and Save writes into the workflow.
    if (!viewTask.task) {
      if (viewTask.planned) setDialog({ kind: 'editPlanned', key });
      return;
    }
    // Over the canvas, in the page's own window layer, whichever board it is on.
    requestWorkflowsDetail(viewTask.projectId, viewTask.task.id, { initialEdit: viewTask.place === 'todo' });
  }, []);

  /**
   * Open on board: the page closes, then the task opens on its board, where its
   * window lives; on another board, that project first. A detached page has no
   * board beside it, so it offers no Open on board.
   */
  const openOnBoard = useCallback((viewTask: WorkflowViewTask) => {
    if (!viewTask.task) return;
    showProjectBoard(viewTask.projectId, viewTask.task.id);
  }, []);
  const detached = readPopOutDescriptor() !== null;

  /** A route step toggle the inspector refused, with its reason as the body. */
  const refuse = useCallback((message: string): void => {
    useToastStore.getState().addToast({ title: t`Route step refused`, message, variant: 'warning' });
  }, [t]);

  /** A failed delete from the canvas menu. The task is still there, so a click on the card opens it. */
  const reportDeleteFailure = useCallback((task: Task, taskProjectId: string, error: unknown): void => {
    const taskTitle = task.title;
    const reason = asSentence(describeIpcError(error));
    useToastStore.getState().addToast({
      title: t`Couldn't delete task`,
      message: t`"${taskTitle}": ${reason}`,
      reported: ipcErrorWasReported(error),
      variant: 'warning',
      onOpen: () => openTaskFromNotification(taskProjectId, task.id),
    });
  }, [t]);

  /** Delete a workflow task from its canvas menu: as the board card does on its own board, by id elsewhere. */
  const deleteWorkflowTask = useCallback(async (task: Task, taskProjectId: string): Promise<void> => {
    if (taskProjectId === useProjectStore.getState().currentProject?.id) {
      const session = useSessionStore.getState()._sessionByTaskId.get(task.id);
      if (session) {
        try {
          await useSessionStore.getState().killSession(session.id);
        } catch (error) {
          // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows
          // main's reason.
          reportDeleteFailure(task, taskProjectId, error);
          return;
        }
      }
      // report-ok: the board store's deleteTask rolls back and toasts a failed delete before
      // it rethrows, and main's IPC wrap reports the handler's rejection.
      await useBoardStore.getState().deleteTask(task.id).catch(() => undefined);
      return;
    }
    try {
      await window.electronAPI.tasks.delete(task.id, taskProjectId);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows
      // main's reason.
      reportDeleteFailure(task, taskProjectId, error);
    }
  }, [reportDeleteFailure]);

  const deleteTask = useCallback((task: Task, taskProjectId: string) => {
    if (useConfigStore.getState().config.skipDeleteConfirm) {
      void deleteWorkflowTask(task, taskProjectId);
      return;
    }
    setDialog({ kind: 'deleteTask', task, projectId: taskProjectId });
  }, [deleteWorkflowTask]);

  const handleCardContextMenu = useCallback((key: string, position: { x: number; y: number }) => {
    // A planned task is not a board task yet: it has no board menu.
    if (useWorkflowStore.getState().detail?.tasks.find((task) => task.key === key)?.task) setCardMenu({ key, position });
  }, []);

  const moveCards = useCallback((positions: Array<{ key: string; x: number; y: number }>, workflow: WorkflowCanvasTarget) => {
    // Places saved as the canvas leaves a workflow arrive after the switch has
    // selected the next one: they go to their own workflow, and draw nothing.
    const { viewProjectId, selectedWorkflowId } = useWorkflowStore.getState();
    if (workflow.workflowId === selectedWorkflowId && workflow.homeProjectId === viewProjectId) void setPositions(positions);
    else void setPositionsIn(workflow.homeProjectId, workflow.workflowId, positions);
  }, [setPositions, setPositionsIn]);

  const link = useCallback((blockerKey: string, blockedKey: string) => {
    const linkedIn = useWorkflowStore.getState().selectedWorkflowId;
    void setLink(blockerKey, blockedKey, true).then((ok) => {
      // A key names a task only in its own workflow: another one picked while
      // the link was saved keeps its own selection.
      if (ok && useWorkflowStore.getState().selectedWorkflowId === linkedIn) selectTask(blockedKey);
    });
  }, [setLink, selectTask]);

  const setLinkFromInspector = useCallback((blockerKey: string, blockedKey: string, linked: boolean) => {
    void setLink(blockerKey, blockedKey, linked);
  }, [setLink]);

  const setRouteFromInspector = useCallback((key: string, columns: string[]) => {
    void setRoute(key, columns);
  }, [setRoute]);

  const setWaitFromInspector = useCallback((key: string, columns: string[]) => {
    void setWait(key, columns);
  }, [setWait]);

  const sourceTaskLabel = useMemo(() => {
    const sourceId = selected?.workflow.source_task_id;
    if (!sourceId) return null;
    const source = boardTasks.find((task) => task.id === sourceId);
    // Start moves the source to Done only while it is still in To Do.
    const sourceLane = swimlanes.find((lane) => lane.id === source?.swimlane_id);
    return source && sourceLane?.role === 'todo' ? `#${source.display_id}` : null;
  }, [selected, boardTasks, swimlanes]);

  // The trail's first crumb (`resolveFirstCrumb`): where the workflow was opened
  // from, else the open project when the workflow has tasks on its board (the
  // board store says so at once, the list once it loads), else its home.
  const firstCrumb = useMemo(() => {
    if (!homeProjectId || !selectedWorkflowId) return null;
    return resolveFirstCrumb({
      origin,
      detached,
      currentProjectId,
      homeProjectId,
      projectNames: new Map(projects.map((project) => [project.id, project.name])),
      workflowOnCurrentBoard: boardTasks.some((task) => task.workflow_id === selectedWorkflowId) || listedOnCurrentBoard,
    });
  }, [origin, detached, currentProjectId, homeProjectId, selectedWorkflowId, projects, boardTasks, listedOnCurrentBoard]);

  const goToFirstCrumb = useCallback(() => {
    if (!firstCrumb) return;
    goToWorkflowBackTarget(firstCrumbBackTarget(firstCrumb));
  }, [firstCrumb]);

  // The mouse back button's page step (`page-back-registry.ts`): back where the
  // workflow was opened from, or up to the list. It refuses wherever Escape
  // does, so a dialog or task window over the workflow keeps the page.
  useEffect(() => {
    if (!selectedWorkflowId) return undefined;
    return registerPageBack({
      goBack: () => {
        if (workflowsPageBackBlocked()) return false;
        const { origin: currentOrigin, view } = useWorkflowsPageStore.getState();
        if (view.kind !== 'workflow') return false;
        const { projects: knownProjects } = useProjectStore.getState();
        goToWorkflowBackTarget(pageBackTarget(currentOrigin, detached, (projectId) => knownProjects.some((project) => project.id === projectId)));
        return true;
      },
    });
  }, [selectedWorkflowId, detached]);

  const startedWaiters = detail && detail.workflow.id === selectedWorkflowId ? detail.startedWaiters : [];
  const menuTask = cardMenu ? findTask(detail, cardMenu.key) : null;
  const removing: WorkflowViewTask | null = dialog?.kind === 'remove' ? findTask(detail, dialog.key) : null;
  const editing: WorkflowViewTask | null = dialog?.kind === 'editPlanned' ? findTask(detail, dialog.key) : null;

  const header = (
    <WorkflowHeader
      summary={selected}
      detail={detail}
      planHeld={planHeld}
      homeProjectId={homeProjectId}
      workflowId={selectedWorkflowId}
      findQuery={findQuery}
      onFindChange={setFindQuery}
      firstCrumb={firstCrumb}
      onFirstCrumb={goToFirstCrumb}
      onWorkflows={() => useWorkflowsPageStore.getState().showList()}
      onRename={() => setDialog({ kind: 'rename' })}
      onStart={() => setDialog({ kind: 'start' })}
      onPause={() => { void pauseWorkflow(); }}
      onResume={() => { void resumeWorkflow(); }}
      onDelete={() => setDialog({ kind: 'delete' })}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="workflows-view">
      {header}
      <div ref={bodyRowRef} className="flex min-h-0 flex-1">
        {selectedWorkflowId && (
          <WorkflowAgentPane workflowId={selectedWorkflowId} floating={paneFloats} />
        )}
        {/* While the pane is docked the canvas keeps its minimum. A window that
            jumps narrower (a snap, a restore) lays out once with the pane still
            docked before the observer floats it; the row then overflows and
            clips for that frame instead of crushing the canvas to 0, which React
            Flow cannot render. */}
        <div
          className="relative min-w-0 flex-1"
          style={paneFloats ? undefined : { minWidth: WORKFLOW_CANVAS_MIN_WIDTH }}
        >
          {/* The workflow agent is working, said on the canvas as the Agent
              Browser says an agent is driving: an accent ring at the edge and a
              label, both breathing. No veil: cards stay movable, and only what
              would change the plan waits. Always mounted, opacity-toggled. The
              label sits top left, clear of the canvas tools along the bottom
              edge: Add task, bottom right, is disabled exactly while this shows. */}
          <div
            className={`pointer-events-none absolute inset-0 z-10 transition-opacity duration-200 ${planHeld ? 'opacity-100' : 'opacity-0'}`}
            data-testid="workflow-agent-working"
            data-working={planHeld ? 'true' : 'false'}
            aria-hidden={!planHeld}
          >
            <div className={`absolute inset-0 ring-2 ring-inset ring-accent/70 ${planHeld ? 'kng-drive-pulse' : ''}`} />
            <span className="absolute left-3 top-3 flex items-center gap-1.5 rounded bg-surface-raised/95 px-2.5 py-1 text-xs text-fg-secondary shadow" data-testid="workflow-agent-working-label">
              <span className={`h-1.5 w-1.5 rounded-full bg-active ${planHeld ? 'kng-drive-pulse' : ''}`} />
              <Trans>Workflow agent is working</Trans>
            </span>
          </div>
          {detail && (
            <ReactFlowProvider key={hmrGeneration}>
              <WorkflowCanvas
                detail={detail}
                selectedTaskKey={selectedTaskKey}
                editable
                planHeld={planHeld}
                onSelectTask={selectTaskByHand}
                onOpenTask={openTask}
                onMoveCards={moveCards}
                onLink={link}
                visibleKeys={visibleKeys}
                addTaskRefusal={planHeld ? translateText(WORKFLOW_REFUSAL_MESSAGES.agentWorking) : null}
                onAddTask={() => setDialog({ kind: 'addTask' })}
                onAutoLayout={() => { void setPositions(null); }}
                onCardContextMenu={handleCardContextMenu}
                doneColumnColor={doneColumnColor}
              />
            </ReactFlowProvider>
          )}
          {detail && detail.tasks.length === 0 && <EmptyWorkflowWelcome />}
        </div>
        {detail && (
          <WorkflowInspector
            detail={detail}
            selectedTaskKey={selectedTaskKey}
            planHeld={planHeld}
            doneColumnColor={doneColumnColor}
            visibleKeys={visibleKeys}
            onSelectTask={selectTaskByHand}
            onOpenTask={openTask}
            onRequestRemove={(key) => setDialog({ kind: 'remove', key })}
            onSetRoute={setRouteFromInspector}
            onSetWait={setWaitFromInspector}
            onSetLink={setLinkFromInspector}
            onRefuse={refuse}
            onSetTaskPlanApproval={(key, next) => { void setTaskPlanApproval(key, next); }}
          />
        )}
      </div>

      {cardMenu && menuTask?.task && (
        <WorkflowCardMenu
          // Keyed by the card, so a right-click on another card starts its own menu.
          key={menuTask.key}
          viewTask={{ ...menuTask, task: menuTask.task }}
          position={cardMenu.position}
          onClose={() => setCardMenu(null)}
          onOpenOnBoard={detached ? undefined : openOnBoard}
          onDelete={deleteTask}
        />
      )}
      {dialog?.kind === 'deleteTask' && (
        <DeleteTaskDialog
          title={dialog.task.title}
          onConfirm={(dontAskAgain) => {
            if (dontAskAgain) useConfigStore.getState().updateConfig({ skipDeleteConfirm: true });
            const { task, projectId: taskProjectId } = dialog;
            setDialog(null);
            void deleteWorkflowTask(task, taskProjectId);
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'start' && selected && (
        <StartWorkflowDialog
          summary={selected}
          startedWaiters={startedWaiters}
          otherProjectNameOf={(projectId) => (projectId === homeProjectId ? null : detail?.projectNames[projectId] ?? null)}
          sourceTaskLabel={sourceTaskLabel}
          onConfirm={() => { setDialog(null); void startWorkflow(startedWaiters.map((waiter) => waiter.taskId)); }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete' && selected && (
        <DeleteWorkflowDialog
          summary={selected}
          onConfirm={(deleteNeverStarted) => {
            setDialog(null);
            // A deleted workflow is gone for good, so the page goes back to its list.
            void deleteWorkflow({ deleteNeverStarted }).then((deleted) => {
              if (deleted) useWorkflowsPageStore.getState().showList();
            });
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'rename' && selected && (
        <RenameWorkflowDialog
          name={selected.workflow.title}
          onRename={(title) => { setDialog(null); void renameWorkflow(title); }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'remove' && selected && removing && (
        <RemoveTaskDialog
          workflow={selected.workflow}
          task={removing}
          onConfirm={() => { setDialog(null); void removeTask(removing.key); }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addTask' && (
        <NewTaskDialog
          swimlaneId={todoLane?.id ?? ''}
          onClose={() => setDialog(null)}
          workflow={{ homeProjectId, onSubmit: async (input) => (await addTask(input)) !== null }}
        />
      )}
      {dialog?.kind === 'editPlanned' && editing?.planned && (
        <NewTaskDialog
          // Keyed by the task, so opening another planned task starts a fresh form.
          key={editing.key}
          swimlaneId={todoLane?.id ?? ''}
          onClose={() => setDialog(null)}
          workflow={{
            homeProjectId,
            title: t`Edit Task`,
            submitLabel: t`Save`,
            // The planned row itself: its project and run settings open as stored,
            // on the board its columns are read from.
            initial: { ...editing.planned, board_id: editing.boardId },
            onSubmit: (input) => updateTask(editing.key, input),
          }}
        />
      )}
    </div>
  );
}
