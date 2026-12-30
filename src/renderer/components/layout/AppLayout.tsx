import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Trans } from '@lingui/react/macro';
import { TitleBar } from './TitleBar';
import { AppRail } from './AppRail';
import { APP_RAIL_WIDTH_CLASS } from './app-chrome';
import { openFromChrome } from './chrome-navigation';
import { SurfaceBoundary } from './SurfaceBoundary';
import { StatusBar } from './StatusBar';
import { ProjectSidebar } from '../sidebar/ProjectSidebar';
import { KanbanBoard } from '../board/KanbanBoard';
import { ViewToggle } from '../board/ViewToggle';
import { BacklogView } from '../backlog/BacklogView';
import { BacklogDialogs } from '../backlog/BacklogDialogs';
import { TerminalPanel } from '../terminal/TerminalPanel';
import { SettingsPanel } from '../settings/LazySettingsPanel';
import {
  CommandTerminalLayer,
  useCloseCommandWindowOnRemoval,
} from '../command-bar/CommandTerminalLayer';
import { CommandTerminalBrowserBridge, CommandTerminalBrowserHost } from '../command-bar/CommandTerminalBrowserHost';
import { SearchPalette } from '../search/SearchPalette';
import { WelcomeScreen } from './WelcomeScreen';
import { WelcomeChecklistDialog } from '../onboarding/WelcomeChecklistDialog';
import { WalkthroughLayer } from '../onboarding/WalkthroughLayer';
import { WALKTHROUGH_STEPS, resolveNextStep } from '../onboarding/walkthrough-steps';
import { useWalkthroughActivation } from '../onboarding/useWalkthroughActivation';
import { useOnboardingProgress } from '../../hooks/useOnboardingProgress';
import { ProjectPathMissingDialog } from '../dialogs/ProjectPathMissingDialog';
import { AddProjectDialogs } from '../dialogs/AddProjectDialogs';
import { HostDegradedStrip } from '../board/HostDegradedStrip';
import { LeftoverProcessesDialog } from '../dialogs/LeftoverProcessesDialog';
import { LanguageSuggestion } from '../language/LanguageSuggestion';
import { AnnouncementsPage } from '../announcements/AnnouncementsPage';
import { UpdatesPage } from '../updates/UpdatesPage';
import { useUpdaterStore } from '../../stores/updater-store';
import { useAnnouncementsStore } from '../../stores/announcements-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useBoardStore } from '../../stores/board-store';
import { useSessionStore } from '../../stores/session-store';
import { ToastContainer } from './ToastContainer';
import { DevRestartController } from './DevRestartController';
import { WindowLayer, isWindowDormant, useWindowStore } from '../../window-manager';
import { useSidebarResize } from '../../hooks/useSidebarResize';
import { useTerminalResize, COLLAPSED_HEIGHT } from '../../hooks/useTerminalResize';
import { forceCollapseTakesNoHeight, resolveTerminalForceCollapse } from '../../utils/terminal-force-collapse';
import { derivePanelSessions } from '../../utils/panel-sessions';
import { selectOtherBoardTaskIds } from '../../stores/board-store/open-board-slice';
import { useCommandBar } from '../../hooks/useCommandBar';
import { useSearchPalette } from '../../hooks/useSearchPalette';
import { useViewToggle } from '../../hooks/useViewToggle';
import { useFocusedSessionsSync } from '../../hooks/useFocusedSessionsSync';
import { useRemoteDetailOwnersSync } from '../../hooks/useRemoteDetailOwnersSync';
import { useMobileTerminalStreamsSync } from '../../hooks/useMobileTerminalStreamsSync';
import { useArtifactsSettingsRequests } from '../artifacts/view/open-artifacts-agent-settings';
import { useSshHostsSync } from '../../hooks/useSshHostsSync';
import { useMonitorDetailOwnership } from '../monitor/useMonitorDetailOwnership';
import { useWorkflowsDetailOwnership } from '../workflows/useWorkflowsDetailOwnership';
import { WorkflowsPage } from '../workflows/WorkflowsPage';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { WindowDictation } from '../dictation/WindowDictation';
import { useKeybinding } from '../../hooks/useKeybinding';
import { useCycleShortcuts } from '../../hooks/useCycleShortcuts';
import { StatsPage } from '../stats/StatsPage';
import { MonitorPage } from '../monitor/MonitorPage';
import { KnowledgeGraphPage } from '../knowledge-graph/KnowledgeGraphPage';
import { warmStatsDashboardOnIdle } from '../stats/LazyStatsDashboard';
import { useUsageDashboardStore } from '../../stores/usage-dashboard-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useKnowledgeGraphStore } from '../../stores/knowledge-graph-store';
import { usePopOut } from '../../pop-out/usePopOut';
import { useCrossProjectPageShowing } from '../../hooks/useCrossProjectPage';
import type { OnboardingStepKey } from '../../../shared/types';

/**
 * Runs `useFocusedSessionsSync` in a component of its own that renders nothing,
 * always mounted with the layout. The hook subscribes to every window's state
 * and z-order, so a maximize, a snap or a focus change re-renders whatever
 * calls it. Called from AppLayout itself, that was the whole app: measured, one
 * task window's maximize re-rendered 296 components in 42 ms before its PTY
 * resize could go out.
 */
function FocusedSessionsSync({ panelShowsTerminal }: { panelShowsTerminal: boolean }): null {
  useFocusedSessionsSync(panelShowsTerminal);
  return null;
}

export function AppLayout() {
  const settingsOpen = useConfigStore((s) => s.settingsOpen);
  const statsOpen = useUsageDashboardStore((s) => s.statsOpen);
  const statsPopOut = usePopOut('stats', {});
  const monitorOpen = useMonitorStore((s) => s.monitorOpen);
  const monitorPopOut = usePopOut('monitor', {});
  const knowledgeGraphOpen = useKnowledgeGraphStore((s) => s.graphOpen);
  const knowledgeGraphPopOut = usePopOut('knowledge-graph', {});
  const workflowsOpen = useWorkflowsPageStore((state) => state.pageOpen);
  const workflowsPopOut = usePopOut('workflows', {});
  // Usage, the Monitor, the Graph or Workflows, showing in the app. Each spans
  // projects, so it has no Command Terminal and the title bar drops the project.
  const crossProjectPageShowing = useCrossProjectPageShowing();
  const announcementsOpen = useAnnouncementsStore((s) => s.pageOpen);
  const updatesOpen = useUpdaterStore((s) => s.pageOpen);
  const setSettingsOpen = useConfigStore((s) => s.setSettingsOpen);
  const openProjectSettings = useConfigStore((s) => s.openProjectSettings);
  // Only the values this layout reads, never the whole config. The store rebuilds
  // the config object on every write, a window layout save included (half a second
  // after each maximize, and on every task open), and a subscription to the object
  // re-rendered the whole app for each one: measured, 243 components in 16 ms.
  const terminalPanelVisible = useConfigStore((s) => s.config.terminalPanelVisible);
  const statusBarVisible = useConfigStore((s) => s.config.statusBarVisible);
  // The resize hooks below read the panel and sidebar layout from the GLOBAL config.
  // Those settings are global-only, and the effective `config` is the copy a warm
  // project switch replaces with the snapshot it took when that project was left.
  // The drags write to main without updating the store, so a snapshot can hold a
  // size from before the last drag, and restoring it moved the panel back to that
  // size. `globalConfig` is only ever replaced by a fresh read from main.
  const sidebarLayout = useConfigStore(useShallow((s) => ({ sidebarVisible: s.globalConfig.sidebarVisible, sidebar: s.globalConfig.sidebar })));
  const terminalLayout = useConfigStore(useShallow((s) => ({ terminal: s.globalConfig.terminal })));
  const currentProject = useProjectStore((s) => s.currentProject);
  const projects = useProjectStore((s) => s.projects);
  const projectsHydrated = useProjectStore((s) => s.hydrated);
  // Nothing paints before the launch check has run (App.tsx): it may open the
  // Updates page, and the board would flash ahead of it.
  const launchChecked = useUpdaterStore((s) => s.launchChecked);
  const hydrated = projectsHydrated && launchChecked;
  const activeView = useBoardStore((s) => s.activeView);
  const requestBoardSearchFocus = useBoardStore((s) => s.requestBoardSearchFocus);
  const onboardingChecklistOpen = useConfigStore((s) => s.onboardingChecklistOpen);
  const setOnboardingChecklistOpen = useConfigStore((s) => s.setOnboardingChecklistOpen);
  const onboardedProjectIds = useConfigStore((s) => s.config.onboardedProjectIds);
  const walkthroughStep = useConfigStore((s) => s.walkthroughStep);
  const setWalkthroughStep = useConfigStore((s) => s.setWalkthroughStep);
  const boardManagerOpen = useBoardStore((s) => s.boardManagerOpen);
  const markProjectOnboarded = useConfigStore((s) => s.markProjectOnboarded);
  const markOnboardingStepCompleted = useConfigStore((s) => s.markOnboardingStepCompleted);
  // Every window in the board window manager is a task-detail surface, so any open window
  // means the user has opened a task. Stamped here, in the one place that already owns the
  // onboarding effects, rather than inside useOnboardingProgress - a read hook that writes
  // would fire from each of its several consumers.
  // Dormant windows do not count: an agent's Browser pane opens one the user never saw.
  const taskDetailWindowOpen = useWindowStore((state) => Object.values(state.windows).some((managedWindow) => !isWindowDormant(managedWindow)));
  const onboardingProgress = useOnboardingProgress();
  const { startStep } = useWalkthroughActivation();
  // The New Task dialog's open state lives in KanbanBoard, so the only signal available
  // here is the dialog itself. Polled by the effect below via its test id.
  const [newTaskDialogOpen, setNewTaskDialogOpen] = useState(false);
  useEffect(() => {
    if (!walkthroughStep) return;
    let frameId: number | undefined;
    const check = () => {
      setNewTaskDialogOpen(!!document.querySelector('[data-testid="new-task-dialog"]'));
      frameId = requestAnimationFrame(check);
    };
    frameId = requestAnimationFrame(check);
    return () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
    };
  }, [walkthroughStep]);

  const sidebar = useSidebarResize(sidebarLayout);
  // The bottom panel drops a task's tab whenever its detail is open (a board window, the in-app
  // Agent Monitor, or the detached monitor), and collapses once no tab is left - see
  // `derivePanelSessions` / `resolveTerminalForceCollapse`. Derived inside ONE selector returning a
  // string so `Object.is` gates this root's re-render: subscribing to the session list itself
  // would re-render the whole app on every activity push.
  const currentProjectId = currentProject?.id ?? null;
  const otherBoardTaskIds = useBoardStore(selectOtherBoardTaskIds);
  const terminalForceCollapse = useSessionStore((s) => {
    const panelSessions = derivePanelSessions({
      sessions: s.sessions,
      currentProjectId,
      dialogSessionIds: s.dialogSessionIds,
      remoteDetailTaskIds: s.remoteDetailTaskIds,
      mobileTerminalStreamedSessionIds: s.mobileTerminalStreamedSessionIds,
      otherBoardTaskIds,
    });
    return resolveTerminalForceCollapse({
      activeSessionCount: panelSessions.active.length,
      visibleSessionCount: panelSessions.visible.length,
      pendingDetailWindowsProjectId: s.pendingDetailWindowsProjectId,
      currentProjectId,
    });
  });
  // The collapses with nothing to render: every session's terminal is in a detail window, or the
  // project has no session at all. The panel has no tab bar and no expand control, so its
  // container takes no height.
  const panelTakesNoHeight = forceCollapseTakesNoHeight(terminalForceCollapse);
  // Releasing that arm is a restore step, not a user action. A project whose restored
  // detail windows leave OTHER sessions behind now ends up expanded rather than
  // collapsed, so without this the panel would slide open a second or two after
  // arrival - motion on a restore path. Folding the arm into the switch key makes
  // `useTerminalResize` suppress the height transition for its settle window, so the
  // panel snaps to its steady state instead (.claude/rules/restore-no-animation-replay.md).
  const detailWindowRestorePending = useSessionStore(
    (s) => s.pendingDetailWindowsProjectId !== null && s.pendingDetailWindowsProjectId === currentProjectId,
  );
  // The first session list is a restore step too. Before it lands every project reads as
  // having no session ('no-sessions', no height), so a project with running agents would
  // slide open when the list arrives after the switch's snap window. The key changes in the
  // commit that applies the list, so the panel snaps to its height instead.
  const sessionsHydrated = useSessionStore((s) => s.sessionsHydrated);
  // The content column the panel's available height is measured against, and the
  // panel container whose height transition the expand waits on. Owned here and
  // attached below, rather than returned by the hook (see its docblock).
  const terminalContentColRef = useRef<HTMLDivElement>(null);
  const terminalPanelContainerRef = useRef<HTMLDivElement>(null);
  const terminalForceCollapsed = terminalForceCollapse !== null;
  const terminal = useTerminalResize(
    terminalLayout,
    terminalContentColRef,
    terminalPanelContainerRef,
    terminalForceCollapsed,
    `${currentProjectId ?? 'none'}:${detailWindowRestorePending ? 'restoring' : 'settled'}:${sessionsHydrated ? 'listed' : 'unlisted'}`,
  );
  // With every session detached, or no session at all, the panel renders nothing, so its
  // container takes no height instead of a blank strip. It stays mounted, so closing the window or
  // starting the first agent animates it up from 0. A user collapse keeps the strip, which
  // carries the tabs and the expand control. The 0 never applies to an expanded panel, because the
  // same `terminalForceCollapse` value that gives it also collapses the panel.
  const terminalPanelHeight = panelTakesNoHeight
    ? 0
    : terminal.collapsed ? COLLAPSED_HEIGHT : terminal.height;
  const commandBar = useCommandBar();
  // The current project's terminals in a window of their own: the in-app panel
  // never mounts beside it (pop-out-surface-registry.md). Only the id keys it.
  const commandTerminalPopOut = usePopOut('command-terminal', {
    projectId: currentProject?.id ?? '',
    projectName: currentProject?.name ?? '',
  });
  // Destructured for the callback's dep list: `open`/`close` are stable, `isOpen` changes;
  // depending on the fresh `commandBar` object would rebuild the callback every render.
  const { isOpen: commandBarIsOpen, open: openCommandBar, close: closeCommandBar } = commandBar;
  // Closes a terminal's window when main ends it (a phone's Stop, the agent
  // exiting), mounted here so it runs while the layer is hidden.
  useCloseCommandWindowOnRemoval();
  // The toolbar's button and the app rail's Terminal item share this plain open/close
  // toggle. It never starts a terminal: that is the panel's own Add terminal, or its
  // New conversation target while nothing runs. The rail stays clear of the panel, so
  // its item is always a one-click way to hide it, even maximized over the backdrop.
  const handleCommandTerminalButton = useCallback(() => {
    // The rail stays clear of Settings' dim, so its item is live while it is open.
    // With the panel already up under Settings, closing Settings uncovers it.
    openFromChrome(commandBarIsOpen, () => (commandBarIsOpen ? closeCommandBar() : openCommandBar()));
  }, [commandBarIsOpen, openCommandBar, closeCommandBar]);
  // Plain Ctrl+F focuses the board search on the board view; otherwise it falls back to the global search palette
  // (resolved inside useSearchPalette).
  const handlePlainFindKey = useCallback(() => {
    if (activeView === 'backlog') return false;
    requestBoardSearchFocus();
    return true;
  }, [activeView, requestBoardSearchFocus]);
  const searchPalette = useSearchPalette({ onPlainFindKey: handlePlainFindKey });
  useViewToggle();
  // Whether the bottom panel is on screen at all: the Board view, with the panel not
  // hidden in Settings. Backlog renders no panel. One flag for both the
  // render below and the focused-sessions sync, so the two cannot disagree.
  const terminalPanelRendered = terminalPanelVisible !== false && activeView === 'board';
  // TerminalPanel mounts a TerminalTab only while it is rendered AND `showContent`
  // holds, so that pair is the honest answer to "is there an xterm to receive bytes".
  // `showContent` alone stays true while the panel is not rendered, and the panel's
  // session then took the first WebGL slot ahead of every visible window.
  const panelShowsTerminal = terminal.showContent && terminalPanelRendered;
  useRemoteDetailOwnersSync();
  useMobileTerminalStreamsSync();
  useArtifactsSettingsRequests();
  useSshHostsSync();
  // The monitor's ownership half, mounted here rather than in `MonitorDetailLayer`
  // because that layer unmounts whenever the monitor is closed or detached while its
  // window store survives - see `useMonitorDetailOwnership`.
  useMonitorDetailOwnership();
  // The Workflows page's, for the same reason: its layer unmounts when the page
  // closes or detaches while `workflowsWindowManager`'s store survives.
  useWorkflowsDetailOwnership();

  // Idle-warm the lazy stats chunk (recharts) once per session, off the
  // startup path: the first stats open then resolves from the module cache
  // with no skeleton, without recharts parse/eval competing with the initial
  // board load and session sync. AppLayout mounts only in the main window;
  // StrictMode's double-invoke is harmless (module-scope once-guard).
  useEffect(() => {
    warmStatsDashboardOnIdle();
  }, []);

  // Strict mutual exclusivity: the usage stats overlay and its pop-out window
  // never coexist. When the pop-out opens, close the in-app overlay so reopening
  // it (title bar / keybinding) later starts from a clean closed state; the
  // render guard below is belt-and-suspenders against the one-frame race before
  // this effect runs.
  useEffect(() => {
    if (statsPopOut.isOpen) useUsageDashboardStore.getState().close();
  }, [statsPopOut.isOpen]);

  // Same contract for the agent monitor's pop-out.
  useEffect(() => {
    if (monitorPopOut.isOpen) useMonitorStore.getState().close();
  }, [monitorPopOut.isOpen]);

  // The monitor and the stats dashboard are both full-bleed overlays sharing one
  // z-slot, so they are mutually exclusive with EACH OTHER as well: opening one
  // closes the other rather than stacking two full-screen surfaces.
  useEffect(() => {
    if (monitorOpen) useUsageDashboardStore.getState().close();
  }, [monitorOpen]);

  // A page that spans projects (Usage, the Monitor, the Graph, Workflows) and
  // the Command Terminal panel are never up together. The panel sits ABOVE these
  // pages in the ladder (45 vs 42), so without this a page opens UNDERNEATH it
  // and the user never sees what they asked for. Hiding keeps every Command Terminal PTY alive, so reopening the layer reattaches
  // them. ONE effect on the shared flag, not one per page. Going from one such
  // page straight to another keeps the flag true, so this does not fire again.
  // That is fine because opening the panel always closes the page first.
  useEffect(() => {
    if (crossProjectPageShowing) useSessionStore.getState().requestHideCommandBar();
  }, [crossProjectPageShowing]);
  useEffect(() => {
    if (statsOpen) useMonitorStore.getState().close();
  }, [statsOpen]);

  // The knowledge graph is the third full-bleed overlay in the same z-slot, so it
  // joins the same mutual-exclusion mesh: its own pop-out closes the overlay,
  // and opening it closes the other two (the Command Terminal layer hides
  // through the shared effect above).
  useEffect(() => {
    if (knowledgeGraphPopOut.isOpen) useKnowledgeGraphStore.getState().close();
  }, [knowledgeGraphPopOut.isOpen]);
  useEffect(() => {
    if (!knowledgeGraphOpen) return;
    useUsageDashboardStore.getState().close();
    useMonitorStore.getState().close();
  }, [knowledgeGraphOpen]);
  useEffect(() => {
    if (statsOpen || monitorOpen) useKnowledgeGraphStore.getState().close();
  }, [statsOpen, monitorOpen]);

  // The Announcements page is the fourth page in that z-slot. Opening it closes
  // the other three and hides the Command Terminal layer above them, and opening
  // any of the three closes it. Each effect keys on the flag that just turned
  // on, so the page a click asked for is never the one that closes.
  useEffect(() => {
    if (!announcementsOpen) return;
    useUsageDashboardStore.getState().close();
    useMonitorStore.getState().close();
    useKnowledgeGraphStore.getState().close();
    useSessionStore.getState().requestHideCommandBar();
  }, [announcementsOpen]);
  useEffect(() => {
    if (statsOpen || monitorOpen || knowledgeGraphOpen || updatesOpen) useAnnouncementsStore.getState().closePage();
  }, [statsOpen, monitorOpen, knowledgeGraphOpen, updatesOpen]);

  // The Workflows page (task #1351) is the sixth, on the same terms, except
  // that the shared effect above hides the Command Terminal layer for it. Its
  // own pop-out closes it, which drops its task windows.
  useEffect(() => {
    if (workflowsPopOut.isOpen) useWorkflowsPageStore.getState().close();
  }, [workflowsPopOut.isOpen]);
  useEffect(() => {
    if (!workflowsOpen) return;
    useUsageDashboardStore.getState().close();
    useMonitorStore.getState().close();
    useKnowledgeGraphStore.getState().close();
    useAnnouncementsStore.getState().closePage();
    useUpdaterStore.getState().closePage();
  }, [workflowsOpen]);
  useEffect(() => {
    if (statsOpen || monitorOpen || knowledgeGraphOpen || announcementsOpen || updatesOpen) useWorkflowsPageStore.getState().close();
  }, [statsOpen, monitorOpen, knowledgeGraphOpen, announcementsOpen, updatesOpen]);

  // The Updates page (task #1264) is the fifth page in the slot, on the same terms.
  useEffect(() => {
    if (!updatesOpen) return;
    useUsageDashboardStore.getState().close();
    useMonitorStore.getState().close();
    useKnowledgeGraphStore.getState().close();
    useSessionStore.getState().requestHideCommandBar();
  }, [updatesOpen]);
  useEffect(() => {
    if (statsOpen || monitorOpen || knowledgeGraphOpen || announcementsOpen) useUpdaterStore.getState().closePage();
  }, [statsOpen, monitorOpen, knowledgeGraphOpen, announcementsOpen]);

  // App-level shortcuts wired here, where the layout owns the relevant state and
  // resize controllers. Combos come from the central keybinding registry.
  // Settings toggle mirrors the app rail's Settings item (`AppRail.handleSettings`).
  useKeybinding('settings.toggle', () => {
    if (settingsOpen) setSettingsOpen(false);
    else if (currentProject) openProjectSettings(currentProject.path, currentProject.name);
    else setSettingsOpen(true);
  });
  // A page's shortcut does what its rail item does (`AppRail`), Settings included:
  // with Settings open it closes Settings and goes there (`openFromChrome`).
  useKeybinding('stats.toggle', () => openFromChrome(statsOpen && !statsPopOut.isOpen, () => (
    statsPopOut.isOpen ? statsPopOut.focus() : useUsageDashboardStore.getState().toggle()
  )));
  useKeybinding('monitor.toggle', () => openFromChrome(monitorOpen && !monitorPopOut.isOpen, () => (
    monitorPopOut.isOpen ? monitorPopOut.focus() : useMonitorStore.getState().toggle()
  )));
  useKeybinding('view.toggleWorkflows', () => openFromChrome(workflowsOpen && !workflowsPopOut.isOpen, () => (
    workflowsPopOut.isOpen ? workflowsPopOut.focus() : useWorkflowsPageStore.getState().toggleFromRail()
  )));
  useKeybinding('knowledgeGraph.toggle', () => openFromChrome(knowledgeGraphOpen && !knowledgeGraphPopOut.isOpen, () => (
    knowledgeGraphPopOut.isOpen
      ? knowledgeGraphPopOut.focus()
      : useKnowledgeGraphStore.getState().toggle(currentProject?.id ?? null)
  )));
  useKeybinding('view.toggleSidebar', () => sidebar.toggle());
  // With no session the panel is not on screen, so the shortcut would flip only the saved
  // collapse, out of sight, and the project's first agent would then open folded.
  useKeybinding('view.toggleTerminalPanel', () => terminal.onToggleCollapse(), {
    enabled: terminalForceCollapse !== 'no-sessions',
  });
  useKeybinding('task.create', () => useBoardStore.getState().requestNewTask(), {
    enabled: activeView === 'board' && !!currentProject,
  });
  // Next/previous terminal and project. The panel's forced collapse is the same
  // value `useTerminalResize` gets, so landing never toggles a forced panel.
  useCycleShortcuts({
    commandBar,
    panel: {
      rendered: terminalPanelRendered,
      collapsed: terminal.collapsed,
      forceCollapsed: terminalForceCollapsed,
      onToggleCollapse: terminal.onToggleCollapse,
    },
    overlayShowing: crossProjectPageShowing || announcementsOpen || updatesOpen,
  });

  // Bring the checklist back once the user is done with the surface a step sent them to.
  //
  // Without this the flow simply ends: you click "Choose your defaults", change what you
  // want, close Settings - and nothing brings you back, so there is no next step. Worse,
  // dismissing the New Task dialog by clicking outside it used to leave a dimmed board
  // with a ring and no way forward. The checklist returning IS the "next" affordance: it
  // reappears with that step ticked and the following one obvious.
  //
  // Only fires for a step that actually opened something, and only after that something
  // has been open and then closed - so it can never reopen on top of the surface it just
  // sent the user to.
  const returnStepRef = useRef<OnboardingStepKey | null>(null);
  const surfaceWasOpenRef = useRef(false);
  useEffect(() => {
    if (!walkthroughStep) {
      returnStepRef.current = null;
      surfaceWasOpenRef.current = false;
      return;
    }
    // Reset the memory on EVERY step change, not just on exit. "Next step" goes straight from
    // one step to the next, and between closing the old surface and the new one mounting there
    // is a frame where nothing is open - carrying the previous step's "a surface was open"
    // across that gap made the checklist pop up mid-advance.
    if (returnStepRef.current !== walkthroughStep) surfaceWasOpenRef.current = false;
    returnStepRef.current = walkthroughStep;
  }, [walkthroughStep]);

  const activeStepDone = walkthroughStep ? onboardingProgress[walkthroughStep] : false;
  useEffect(() => {
    const step = returnStepRef.current;
    if (!step || onboardingChecklistOpen) return;

    // The surface THIS step sent the user to, and only that. Counting any open surface armed
    // the return on a leftover one: advancing from the create-a-task step to the drag step
    // closes the New Task dialog, and since that dialog is detected by polling, the step that
    // opens nothing saw it as briefly open and then closed - and bounced back to the checklist
    // mid-advance. The task-detail window is likewise scoped to the step that asks for it, so
    // a window left open from earlier work does not block the return on every other step.
    const stepOpensDialog = WALKTHROUGH_STEPS.some(
      (candidate) => candidate.key === step && candidate.opensDialog,
    );
    const surfaceOpen = (stepOpensDialog && (settingsOpen || boardManagerOpen || newTaskDialogOpen))
      || (step === 'taskDetailOpened' && taskDetailWindowOpen);

    // DONE: carry straight on to the next step, exactly as the callout's Next button does.
    // Doing the real thing is the strongest possible signal that the user is following the
    // flow, so dropping them back on the list to find their own place in it is the last thing
    // to do with it - creating a task used to land here, and step 4 then had to be clicked by
    // hand. Not while the step's surface is still up, though: changing one default ticks
    // step 1 instantly, and moving them on out of a Settings panel they are still working in
    // would be worse than not moving them at all.
    if (activeStepDone && !surfaceOpen) {
      surfaceWasOpenRef.current = false;
      returnStepRef.current = null;
      const next = resolveNextStep(onboardingProgress, step);
      if (next) {
        startStep(next);
        return;
      }
      // Nothing left. Same as Finish: clear up and get out of the way rather than putting a
      // completed list on screen to be dismissed.
      setWalkthroughStep(null);
      return;
    }

    // BACKED OUT: closed the surface without doing the thing. That is not a completion, so
    // the checklist comes back rather than pushing them forward.
    if (surfaceOpen) {
      surfaceWasOpenRef.current = true;
      return;
    }
    if (!surfaceWasOpenRef.current) return;
    surfaceWasOpenRef.current = false;
    returnStepRef.current = null;
    setWalkthroughStep(null);
    setOnboardingChecklistOpen(true);
  }, [
    walkthroughStep, activeStepDone, settingsOpen, boardManagerOpen, newTaskDialogOpen,
    taskDetailWindowOpen, onboardingChecklistOpen, setOnboardingChecklistOpen, setWalkthroughStep,
    onboardingProgress, startStep,
  ]);

  // Stamp "this project has had a task detail open", the sticky signal step 5 reads. Live
  // window state would un-tick the step the moment the window closed.
  //
  // Only a false -> true transition observed under the SAME project counts. A project switch
  // tears the outgoing project's windows down asynchronously, so for a frame `currentProject`
  // is already the destination while the window count still reflects the project we left -
  // stamping there would tick step 5 for a project nobody has opened anything in, and since
  // finishing all five retires onboarding, it could retire it outright. The cost is that a
  // project whose detail windows RESTORE on arrival is not stamped by the restore alone,
  // which errs the safe way: the tick returns the moment the user opens a task there.
  const detailWindowWatchRef = useRef<{ projectId: string | null; open: boolean }>({ projectId: null, open: false });
  useEffect(() => {
    const projectId = currentProject?.id ?? null;
    const previous = detailWindowWatchRef.current;
    detailWindowWatchRef.current = { projectId, open: taskDetailWindowOpen };
    if (previous.projectId !== projectId) return;
    if (previous.open || !taskDetailWindowOpen || !projectId) return;
    markOnboardingStepCompleted(projectId, 'taskDetailOpened');
  }, [taskDetailWindowOpen, currentProject, markOnboardingStepCompleted]);

  // Finishing all five retires onboarding for this project. Only an explicit dismissal
  // writes `onboardedProjectIds` otherwise, so a user who completed the whole flow and
  // simply carried on working would be met by the checklist again on the next launch.
  useEffect(() => {
    if (onboardingProgress.complete && currentProject) markProjectOnboarded(currentProject.id);
  }, [onboardingProgress.complete, currentProject, markProjectOnboarded]);

  // Show the onboarding checklist on the genuine first run of this INSTALL.
  //
  // Precisely: while `onboardedProjectIds` is empty, at most once per project per session.
  // "Once per install" is the intent rather than a hard invariant - a user who opens the
  // checklist, clicks a step (which does NOT dismiss) and then adds a second project is still
  // inside their first run and gets it there too. It stops for good once the list is non-empty.
  //
  // The walkthrough teaches the app, not a repo - every step ("Create a task", "Drag it to
  // Planning", "Open the task") is app-generic - so the auto-open decision is install-scoped.
  // It used to be keyed on `onboardedProjectIds.includes(...)`, which meant a newly added
  // project, having a brand-new id, was by definition un-dismissed: adding a 17th project to
  // an established install replayed the whole walkthrough.
  //
  // Emptiness of that same list is the install-scoped signal, and it is non-empty by exactly
  // three routes, all of which mean "not a first run": App.tsx's one-time backfill finding at
  // least one project the user already had, a real dismissal, or all five steps completed.
  // The per-project `includes` check is gone rather than kept alongside this - it is strictly
  // subsumed (a member implies a non-empty list), so leaving it would be dead code inviting a
  // future reader to restore per-project scoping.
  //
  // Two guards remain, each load-bearing. `onboardedProjectIds === undefined` means the
  // backfill has not run yet, and opening before it does would flash the checklist at existing
  // users on projects they have used for months; it also covers cold start, where the backfill
  // waits on `loadConfig()` and `loadProjects()` together (App.tsx) while `loadCurrent()` races
  // ahead un-awaited, so `currentProject` can land first. The session-scoped ref covers the
  // other direction: clicking a step closes the dialog WITHOUT marking the project onboarded
  // (the user is engaging, not dismissing), so without it this effect would immediately reopen
  // the dialog over the screen it just sent them to. It stays keyed by project id rather than
  // collapsing to a plain boolean because the empty-list window is not necessarily one project
  // long: while the list is still empty, arriving at a DIFFERENT project earns its own single
  // auto-open, and a boolean would swallow it.
  //
  // Only config-backed, monotonic values belong here: the ref is a one-way latch, so a single
  // frame reading a stale value latches irreversibly. `projects.length` is NOT such a value
  // (App.tsx's --cwd auto-open sets `currentProject` before its `loadProjects()` resolves).
  //
  // Accepted trade-off: this forecloses a per-project "reset onboarding" (removing one id from
  // a list that still holds others reads as retired). That is coherent with onboarding being
  // install-scoped, and the Developer settings tab's dev-only trigger already restarts the
  // checklist by hand (it clears this project's entry, but auto-open stays gated on the list
  // being empty overall, so that trigger opens the checklist itself rather than relying on it).
  const autoOpenedProjectIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!currentProject || onboardedProjectIds === undefined) return;
    if (onboardedProjectIds.length > 0) return;
    if (autoOpenedProjectIdsRef.current.has(currentProject.id)) return;
    autoOpenedProjectIdsRef.current.add(currentProject.id);
    setOnboardingChecklistOpen(true);
  }, [currentProject, onboardedProjectIds, setOnboardingChecklistOpen]);

  return (
    <div className="h-screen flex flex-col bg-surface">
      <FocusedSessionsSync panelShowsTerminal={panelShowsTerminal} />
      <SurfaceBoundary surface="title-bar">
        <TitleBar showProjectContext={!crossProjectPageShowing} />
      </SurfaceBoundary>

      {/* The rail and the board share this row. The rail is chrome, like the title
          bar above it: it sits OUTSIDE the board's dismiss layer, so a click on its
          empty space closes nothing, and it renders with no project open, since
          Monitor, Usage and Settings all work there. Its box is sized here so the
          boundary's fallback has a width to fill. */}
      <div className="flex flex-1 min-h-0">
      <div className={`${APP_RAIL_WIDTH_CLASS} flex-shrink-0 flex`}>
        <SurfaceBoundary surface="app-rail">
          <AppRail
            projectsOpen={sidebar.open}
            projectsAvailable={hydrated && projects.length > 0}
            onToggleProjects={sidebar.toggle}
            onOpenSearch={searchPalette.open}
            searchOpen={searchPalette.isOpen}
            onToggleCommandTerminal={handleCommandTerminalButton}
            commandTerminalOpen={commandBar.isOpen}
          />
        </SurfaceBoundary>
      </div>

      {/* `data-dismiss-layer`: the board layer owns this whole subtree, so a clean click on
          any dead space in it light-dismisses an open task window (see
          `useClickOutsideToClose.ts`). The marker declares OWNERSHIP, not dismissibility -
          it answers whose window closes, not whether one closes. Placing it here rather
          than on the root above is what keeps the overlay block below (settings, stats,
          search palette, command terminal, walkthrough, toasts, dictation, dialogs) OUT of
          the dismiss surface: those mount as siblings, resolve to no scope, and are inert
          on arrival. Do not hoist it to the root, and mount new overlays as siblings.
          A clickable child added inside here must carry `cursor-pointer` (or
          `data-no-dismiss` if it shows some other action cursor), or a click on it will
          dismiss instead of acting - and its hover state would then be a lie. */}
      <div className="flex flex-1 min-w-0 min-h-0" data-dismiss-layer="board">
        {/* Hide sidebar entirely when no projects (welcome screen is primary UI) */}
        {hydrated && projects.length > 0 && (
          <>
            {/* Project panel area. Animates between its width and nothing, except
                on a view's fold, which snaps. Closed, only the app rail shows:
                its Projects item opens the panel again. */}
            <div
              className={`flex-shrink-0 overflow-hidden relative ${sidebar.open ? 'border-r border-edge' : ''} ${
                sidebar.ready && !sidebar.isResizing ? 'transition-[width] duration-200 ease-in-out' : ''
              }`}
              style={{ width: sidebar.open ? sidebar.width : 0 }}
              data-testid="sidebar-area"
              data-open={sidebar.open ? 'true' : 'false'}
            >
              {/* The panel stays mounted while closed, so its search text, scroll
                  and open groups are there when it comes back. It keeps its own
                  width, so the closing clip slides over it and reflows nothing,
                  and `inert` keeps Tab out of what is not on screen. */}
              <div
                className={`h-full ${
                  sidebar.ready ? 'transition-opacity duration-200 ease-in-out' : ''
                } ${sidebar.open ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
                style={{ width: sidebar.width }}
                inert={!sidebar.open}
              >
                <SurfaceBoundary surface="sidebar">
                  <ProjectSidebar onToggleSidebar={sidebar.toggle} />
                </SurfaceBoundary>
              </div>
            </div>

            {/* Panel resize handle - drag to resize, drag past the threshold to close.
                A plain click is a no-op (closing is the panel's Hide icon or the rail's
                Projects item). With the panel closed it is not there, since there is
                no edge to drag, but it stays mounted through a drag that folds the
                panel, so the same drag can unfold it.
                `data-no-dismiss`: it shows `cursor-col-resize` and lights up on hover, so
                it reads as interactive - and it is, as a drag target. Without the marker a
                click would light-dismiss a task window instead, making that hover state a
                promise the click does not keep. Its cursor is not `pointer`, so the cursor
                check in `useClickOutsideToClose.ts` cannot exclude it.
                It takes no width and draws nothing at rest: the panel's own 1px border
                is the edge, and the board starts right at it, so the toolbar's line, the
                board's scrollbar and the terminal panel's divider all meet the panel.
                The place to grab is 5px laid over that edge (the border and the board's
                first 4px, where nothing sits). Under the pointer and while it drags, a
                thin accent line shows on the edge, as on the Command Terminal rail's
                edge and a tile seam. It used to be a solid 4px band, and then a clear
                4px strip that left every line 4px short of the panel. */}
            <div className="relative w-0 flex-shrink-0">
              {(sidebar.open || sidebar.isResizing) && (
                <div
                  data-testid="sidebar-resize-handle"
                  className="group absolute inset-y-0 -left-px z-10 w-[5px] cursor-col-resize select-none"
                  onMouseDown={sidebar.onResizeStart}
                  data-no-dismiss
                >
                  <div
                    className={`absolute inset-y-0 left-0 w-0.5 transition-colors ${
                      sidebar.isResizing ? 'bg-accent' : 'bg-transparent group-hover:bg-accent'
                    }`}
                    aria-hidden="true"
                  />
                </div>
              )}
            </div>
          </>
        )}

        <div className="flex-1 flex flex-col min-w-0" ref={terminalContentColRef}>
          {launchChecked && currentProject && (
            <ViewToggle
              onLaunchPrompt={commandBar.launchBoardPrompt}
              onToggleCommandTerminal={handleCommandTerminalButton}
              commandTerminalOpen={commandBar.isOpen}
            />
          )}
          {launchChecked && currentProject ? (
            <>
              <HostDegradedStrip project={currentProject} />
              {activeView !== 'backlog' ? (
                <>
                  <div className="flex-1 min-h-0 overflow-hidden">
                    <SurfaceBoundary surface="board">
                      <KanbanBoard />
                    </SurfaceBoundary>
                  </div>

                  {/* Terminal panel -- completely hidden when disabled in Appearance settings. */}
                  {terminalPanelRendered && (
                    <>
                      {/* Resize handle - hidden when collapsed.
                          `data-no-dismiss` for the same reason as the sidebar handle above:
                          a drag target whose cursor is not `pointer`, which also lights up
                          on hover. It is a 1px line at the top of its 4px, and a thin
                          accent line on that edge under the pointer and while it drags,
                          the same look as the panel's handle above. */}
                      {!terminal.collapsed && (
                        <div
                          data-testid="terminal-resize-handle"
                          className="resize-handle group relative h-1 border-t border-edge flex-shrink-0 cursor-row-resize"
                          onMouseDown={terminal.onResizeStart}
                          data-no-dismiss
                        >
                          <div
                            className={`absolute inset-x-0 -top-px h-0.5 transition-colors ${
                              terminal.isResizing ? 'bg-accent' : 'bg-transparent group-hover:bg-accent'
                            }`}
                            aria-hidden="true"
                          />
                        </div>
                      )}

                      {/* Terminal panel, at `terminalPanelHeight` (0 with every session
                          detached or no session at all, see there). */}
                      <div
                        ref={terminalPanelContainerRef}
                        data-testid="terminal-panel-container"
                        data-collapsed={terminal.collapsed ? 'true' : 'false'}
                        // A released height drag lands here: the terminal holds its
                        // frame until it has repainted (`terminal-layout-transition.ts`).
                        data-terminal-layout-scope=""
                        style={{ height: terminalPanelHeight }}
                        className={`flex-shrink-0 overflow-hidden ${
                          terminal.ready && !terminal.isResizing && !terminal.suppressTransition
                            ? 'transition-[height] duration-200 ease-in-out'
                            : ''
                        } ${terminal.isResizing || sidebar.isResizing ? 'pointer-events-none' : ''}`}
                      >
                        <SurfaceBoundary surface="terminal-panel">
                          <TerminalPanel
                            collapsed={terminal.collapsed}
                            showContent={terminal.showContent}
                            onToggleCollapse={terminal.onToggleCollapse}
                          />
                        </SurfaceBoundary>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="flex-1 min-h-0 overflow-hidden">
                    <SurfaceBoundary surface="backlog">
                      <BacklogView />
                    </SurfaceBoundary>
                  </div>
                  <BacklogDialogs />
                </>
              )}
            </>
          ) : !hydrated ? (
            null /* Empty content area while project store hydrates from IPC */
          ) : projects.length === 0 ? (
            <WelcomeScreen />
          ) : (
            <div className="flex-1 flex items-center justify-center text-fg-faint">
              <div className="text-center">
                <div className="text-lg"><Trans>Select a project from the sidebar</Trans></div>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>

      {statusBarVisible !== false && <SurfaceBoundary surface="status-bar"><StatusBar /></SurfaceBoundary>}
      {statsOpen && !statsPopOut.isOpen && <StatsPage />}
      {monitorOpen && !monitorPopOut.isOpen && <MonitorPage />}
      {knowledgeGraphOpen && !knowledgeGraphPopOut.isOpen && <KnowledgeGraphPage />}
      {workflowsOpen && !workflowsPopOut.isOpen && <WorkflowsPage />}
      {announcementsOpen && <AnnouncementsPage />}
      {updatesOpen && <UpdatesPage />}
      {settingsOpen && (
        <SurfaceBoundary surface="settings" onDismiss={() => useConfigStore.getState().setSettingsOpen(false)}>
          <SettingsPanel />
        </SurfaceBoundary>
      )}
      {commandBar.isOpen && !commandTerminalPopOut.isOpen && (
        <SurfaceBoundary surface="command-terminal" onDismiss={commandBar.close}>
          <CommandTerminalLayer onHide={commandBar.close} />
        </SurfaceBoundary>
      )}
      {/* Always mounted, unlike the layer above: each Command Terminal's Browser
          pane lives here so hiding the panel or switching projects never
          unmounts its page (command-terminal-browser.ts). The bridge takes
          main's open and close requests for those panes, so an agent's
          open_pane reaches a hidden panel. */}
      <CommandTerminalBrowserBridge />
      <CommandTerminalBrowserHost />
      {searchPalette.isOpen && (
        <SurfaceBoundary surface="search" onDismiss={searchPalette.close}>
          <SearchPalette onClose={searchPalette.close} />
        </SurfaceBoundary>
      )}
      <ProjectPathMissingDialog />
      <AddProjectDialogs />
      <LeftoverProcessesDialog />
      {onboardingChecklistOpen && <WelcomeChecklistDialog />}
      <WalkthroughLayer />
      {/* The first-launch language toast and its restart prompt (main window only). */}
      <LanguageSuggestion />
      <ToastContainer />
      {/* Dev only: the restart notice and hotkey for main-process changes. */}
      {__KANGENTIC_DEV__ && <DevRestartController />}
      <WindowDictation />
      <WindowLayer />
    </div>
  );
}
