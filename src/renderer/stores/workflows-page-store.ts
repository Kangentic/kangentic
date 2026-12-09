import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import { useWorkflowStore } from './workflow-store';
import { usePopOutStore } from './pop-out-store';
import { workflowsWindowManager } from '../window-manager/store/window-store';

/**
 * The Workflows page, an app rail page like Usage: whether it is showing in this
 * window, and what it shows, its list of every project's workflows or one
 * workflow open full width.
 *
 * The view survives `close()`, so the rail brings back the workflow that was
 * open. The task windows over an open workflow do not: they live only while
 * that workflow stays open, so every way off it drops them
 * (`closeAllWorkflowWindows`).
 *
 * Every entry point that opens a workflow (a card's menu, a toast, a refused
 * move, the task panel) comes through `openWorkflow`, which never switches the
 * open project.
 *
 * HMR: instance-pinned (Pattern E, the only runtime export is the hook). It
 * holds no IPC-backed state of its own, so it has no Pattern B re-sync.
 */

export type WorkflowsPageView =
  | { kind: 'list' }
  | { kind: 'workflow'; homeProjectId: string; workflowId: string };

/**
 * Where an open workflow was opened from, which the breadcrumb's first crumb
 * names and the mouse back tap returns to: a project's board, or the Agent
 * Monitor (a task window there). Null when the list, the rail or a detached
 * window opened it, and the crumb then falls back to a project
 * (`resolveFirstCrumb`).
 */
export type WorkflowOrigin =
  | { kind: 'board'; projectId: string }
  | { kind: 'monitor' };

const LIST_VIEW: WorkflowsPageView = { kind: 'list' };

export interface WorkflowsPageStore {
  pageOpen: boolean;
  view: WorkflowsPageView;
  /**
   * Where the open workflow came from. Forgotten at the first step off it (the
   * list, or closing the page), so a later rail restore shows a project crumb.
   */
  origin: WorkflowOrigin | null;
  /** Show the page on the view it had. */
  open: () => void;
  close: () => void;
  /** Back to the list. */
  showList: () => void;
  /** Show the page on one workflow, and one of its tasks in the inspector. */
  openWorkflow: (homeProjectId: string, workflowId: string, taskKey?: string | null, origin?: WorkflowOrigin | null) => void;
  /** The rail item and Mod+Shift+L: open the page, or on the page, go to its list. */
  toggleFromRail: () => void;
}

/**
 * Drop every task window on the Workflows page. A deliberate drop: this layer
 * never parks, and its windows live only while their workflow stays open.
 */
export function closeAllWorkflowWindows(): void {
  const store = workflowsWindowManager.store.getState();
  for (const windowId of Object.keys(store.windows)) store.closeWindow(windowId);
}

function isSameWorkflow(view: WorkflowsPageView, homeProjectId: string, workflowId: string): boolean {
  return view.kind === 'workflow' && view.homeProjectId === homeProjectId && view.workflowId === workflowId;
}

const workflowsPageStoreInitializer: StateCreator<WorkflowsPageStore> = (set, get) => ({
  pageOpen: false,
  view: LIST_VIEW,
  origin: null,

  open: () => {
    if (get().pageOpen) return;
    const { view } = get();
    set({ pageOpen: true });
    if (view.kind === 'workflow') {
      useWorkflowStore.getState().selectWorkflow(view.homeProjectId, view.workflowId);
    }
  },

  close: () => {
    closeAllWorkflowWindows();
    if (get().pageOpen || get().origin !== null) set({ pageOpen: false, origin: null });
  },

  showList: () => {
    closeAllWorkflowWindows();
    set({ view: LIST_VIEW, origin: null });
    useWorkflowStore.getState().selectWorkflow(null, null);
  },

  openWorkflow: (homeProjectId, workflowId, taskKey = null, origin = null) => {
    // While the page is detached, its window is the page: this one shows no
    // page, so raise that window instead of opening one here that would appear
    // unasked the moment the window closes. A pop-out's own store is never
    // filled, so in the detached window this is never true.
    if (usePopOutStore.getState().isOpen('workflows', {})) {
      void window.electronAPI.popOut.focus('workflows', {});
      return;
    }
    if (!isSameWorkflow(get().view, homeProjectId, workflowId)) closeAllWorkflowWindows();
    set({ pageOpen: true, view: { kind: 'workflow', homeProjectId, workflowId }, origin });
    useWorkflowStore.getState().selectWorkflow(homeProjectId, workflowId, taskKey);
  },

  toggleFromRail: () => {
    if (!get().pageOpen) {
      get().open();
      return;
    }
    if (get().view.kind === 'workflow') get().showList();
  },
});

const createWorkflowsPageStore = () => create<WorkflowsPageStore>(workflowsPageStoreInitializer);

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedWorkflowsPageStore: ReturnType<typeof createWorkflowsPageStore> | undefined = import.meta.hot?.data?.workflowsPageStore;
if (preservedWorkflowsPageStore) refreshPinnedStore(preservedWorkflowsPageStore, workflowsPageStoreInitializer);

export const useWorkflowsPageStore = preservedWorkflowsPageStore ?? createWorkflowsPageStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.workflowsPageStore = useWorkflowsPageStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
