import { useMonitorStore } from '../stores/monitor-store';
import { useKnowledgeGraphStore } from '../stores/knowledge-graph-store';
import { useUsageDashboardStore } from '../stores/usage-dashboard-store';
import { useWorkflowsPageStore } from '../stores/workflows-page-store';
import { useAnnouncementsStore } from '../stores/announcements-store';
import { useUpdaterStore } from '../stores/updater-store';
import { usePopOutStore } from '../stores/pop-out-store';
import { popOutInstanceKey } from '../../shared/pop-out/pop-out';

/**
 * The pages that span projects: Usage, the Agent Monitor, the Knowledge Graph
 * and Workflows. None of them is about the open project, so while one shows in
 * the app the title bar drops the project name, the board's toolbar with its
 * Command Terminal button is gone, and the page and the panel are never up together
 * (`command-terminal.md`). A page counts only while it is in the app: one in a
 * window of its own leaves the board showing here.
 *
 * Every reader of that decision asks this module, so the title bar, the
 * panel's hide, its open path and its shortcut cannot disagree about which
 * pages count. AppLayout's mutual-exclusion effects still read each page's own
 * flag, since they decide which page closes which.
 */

const STATS_KEY = popOutInstanceKey('stats', {});
const MONITOR_KEY = popOutInstanceKey('monitor', {});
const KNOWLEDGE_GRAPH_KEY = popOutInstanceKey('knowledge-graph', {});
const WORKFLOWS_KEY = popOutInstanceKey('workflows', {});

/** Whether a page that spans projects is showing in the app, read now. */
export function isCrossProjectPageShowing(): boolean {
  const poppedOut = usePopOutStore.getState().openInstanceKeys;
  return (useUsageDashboardStore.getState().statsOpen && !poppedOut[STATS_KEY])
    || (useMonitorStore.getState().monitorOpen && !poppedOut[MONITOR_KEY])
    || (useKnowledgeGraphStore.getState().graphOpen && !poppedOut[KNOWLEDGE_GRAPH_KEY])
    || (useWorkflowsPageStore.getState().pageOpen && !poppedOut[WORKFLOWS_KEY]);
}

/**
 * Closes whichever of those pages is open. Each closes only when it is open:
 * the Knowledge Graph's close resets its project scope and ends its chat, which
 * a panel open must not do to a graph the user never had up.
 */
export function closeCrossProjectPages(): void {
  const usage = useUsageDashboardStore.getState();
  if (usage.statsOpen) usage.close();
  const monitor = useMonitorStore.getState();
  if (monitor.monitorOpen) monitor.close();
  const knowledgeGraph = useKnowledgeGraphStore.getState();
  if (knowledgeGraph.graphOpen) knowledgeGraph.close();
  const workflowsPage = useWorkflowsPageStore.getState();
  if (workflowsPage.pageOpen) workflowsPage.close();
}

/** Whether a page that spans projects is showing in the app, as a subscription. */
export function useCrossProjectPageShowing(): boolean {
  const statsOpen = useUsageDashboardStore((state) => state.statsOpen);
  const monitorOpen = useMonitorStore((state) => state.monitorOpen);
  const knowledgeGraphOpen = useKnowledgeGraphStore((state) => state.graphOpen);
  const workflowsOpen = useWorkflowsPageStore((state) => state.pageOpen);
  const statsPoppedOut = usePopOutStore((state) => Boolean(state.openInstanceKeys[STATS_KEY]));
  const monitorPoppedOut = usePopOutStore((state) => Boolean(state.openInstanceKeys[MONITOR_KEY]));
  const knowledgeGraphPoppedOut = usePopOutStore((state) => Boolean(state.openInstanceKeys[KNOWLEDGE_GRAPH_KEY]));
  const workflowsPoppedOut = usePopOutStore((state) => Boolean(state.openInstanceKeys[WORKFLOWS_KEY]));
  return (statsOpen && !statsPoppedOut)
    || (monitorOpen && !monitorPoppedOut)
    || (knowledgeGraphOpen && !knowledgeGraphPoppedOut)
    || (workflowsOpen && !workflowsPoppedOut);
}

/**
 * Whether any page covers the board, read now: the ones above, News and Updates.
 * News and Updates keep the title bar's project name and the Command Terminal, so
 * they do not count above, but the board's windows are out of sight under them too.
 */
export function isAppPageShowing(): boolean {
  return isCrossProjectPageShowing()
    || useAnnouncementsStore.getState().pageOpen
    || useUpdaterStore.getState().pageOpen;
}

/** Whether any page covers the board, as a subscription. */
export function useAppPageShowing(): boolean {
  const crossProjectPageShowing = useCrossProjectPageShowing();
  const announcementsOpen = useAnnouncementsStore((state) => state.pageOpen);
  const updatesOpen = useUpdaterStore((state) => state.pageOpen);
  return crossProjectPageShowing || announcementsOpen || updatesOpen;
}
