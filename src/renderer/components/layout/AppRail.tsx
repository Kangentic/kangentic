import type { ReactNode } from 'react';
import { Brain, ChartColumn, Command, Folder, Megaphone, Settings, SquareActivity } from 'lucide-react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useProjectStore } from '../../stores/project-store';
import { useConfigStore } from '../../stores/config-store';
import { useUpdaterStore } from '../../stores/updater-store';
import { useUsageDashboardStore } from '../../stores/usage-dashboard-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useKnowledgeGraphStore } from '../../stores/knowledge-graph-store';
import { useAnnouncementsStore, selectUnreadAnnouncementCount } from '../../stores/announcements-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { workflowShownState } from '../../../shared/workflows/workflow-shown-state';
import { ActivityMark } from '../ActivityMark';
import { CommandTerminalControlMark, useCommandTerminalControl } from '../command-bar/useCommandTerminalControl';
import { usePopOut } from '../../pop-out/usePopOut';
import { warmStatsDashboard } from '../stats/LazyStatsDashboard';
import { warmKnowledgeGraph } from '../knowledge-graph/LazyKnowledgeGraph';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { IconSlot } from '../IconSlot';
import { UpdateStateIcon, updateNeedsAttention, useUpdateStateTip } from '../updates/update-state';
import { APP_RAIL_WIDTH_CLASS, BOARD_TOOLBAR_HEIGHT_PX, PANEL_FOOTER_HEIGHT_PX } from './app-chrome';
import { openFromChrome } from './chrome-navigation';

/**
 * Projects is the left cell of the header row: its fill starts on the title bar's
 * line and ends on the toolbar's, 7px of it above the icon. Settings is the left cell
 * of the project panel's footer row: it starts on that row's line and ends on the
 * status bar's, 5px above the icon. Both with the rail's own padding at 0.
 */
const PROJECTS_FIT = { height: BOARD_TOOLBAR_HEIGHT_PX, paddingTop: 7 };
const SETTINGS_FIT = { height: PANEL_FOOTER_HEIGHT_PX, paddingTop: 5 };

interface AppRailProps {
  /** Whether the project panel is showing beside the rail. */
  projectsOpen: boolean;
  /** False with no project registered: there is no panel to show or hide. */
  projectsAvailable: boolean;
  onToggleProjects: () => void;
  onOpenSearch: () => void;
  /** Whether Quick Find's search box is open. */
  searchOpen: boolean;
  /** Opens the Command Terminal panel, or hides it. Closes Settings first (`openFromChrome`). */
  onToggleCommandTerminal: () => void;
  /** Whether the Command Terminal panel is showing. */
  commandTerminalOpen: boolean;
}

interface RailItemProps {
  /** The one word under the icon. */
  name: ReactNode;
  icon: ReactNode;
  /** The accessible name: the feature's full name, which the rail's word shortens. */
  ariaLabel: string;
  /** Hover text. Never the word the item already shows (`one-tooltip.md`). */
  tip: string;
  tipDetail?: string;
  /** A KEYBINDINGS id, drawn as key chips in the tip. */
  keys?: string;
  active?: boolean;
  disabled?: boolean;
  /** Overlaid on the icon's corner, decorative: the tip says it in words. */
  badge?: ReactNode;
  onClick: () => void;
  onMouseEnter?: () => void;
  testId: string;
  /**
   * A fixed height and the space above the icon, for an item whose fill meets a
   * line beside the rail (Projects and the toolbar line, Settings and the panel
   * footer). Explicit padding rather than centring: centring 38px of content in
   * 51px put the icon on a half pixel.
   */
  fit?: { height: number; paddingTop: number };
}

/**
 * One rail item: an icon over one word. The word is always on screen, so a
 * user can tell what the feature is without hovering, and it never wraps:
 * every name is one word that fits the rail's width at `text-[11px]`.
 */
function RailItem({ name, icon, ariaLabel, tip, tipDetail, keys, active = false, disabled = false, badge, onClick, onMouseEnter, testId, fit }: RailItemProps) {
  return (
    // Beside the item, never above it: the rail is a stack, and a tip above an
    // item covered the item over it.
    <Tooltip label={tip} detail={tipDetail} keys={keys} side="right">
      <button
        type="button"
        onClick={onClick}
        onMouseEnter={onMouseEnter}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        data-active={active ? 'true' : 'false'}
        // Hover is a weaker step than lit (half the fill, a dimmer name), so
        // pointing at an item never reads as being on it (`ui-conventions.md`).
        // The fill runs the rail's full width with square edges. An inset
        // rounded tile left a wide name touching its own highlight.
        className={`w-full flex-shrink-0 flex flex-col items-center gap-0.5 transition-colors disabled:opacity-40 disabled:pointer-events-none ${
          fit ? '' : 'pt-1.5 pb-1'
        } ${
          active ? 'text-fg bg-surface-hover' : 'text-fg-muted hover:text-fg-tertiary hover:bg-surface-hover/50'
        }`}
        style={fit ? { height: fit.height, paddingTop: fit.paddingTop } : undefined}
      >
        <span className="relative flex">
          {icon}
          {badge}
        </span>
        {/* The name gets the fill's full width, because a translated word is
            often wider than the English one. `truncate` is the backstop past
            that: the name is cut with an ellipsis and never spills onto the
            project panel. The accessible name and the tip still carry the full
            name. */}
        <span className="w-full truncate text-center text-[11px] font-medium leading-4">{name}</span>
      </button>
    </Tooltip>
  );
}

/** The Workflows mark's tone: the app's attention and working colors, or the rail's own. */
const WORKFLOWS_TONE_CLASS: Record<'attention' | 'working' | 'quiet', string | undefined> = {
  attention: 'text-attention',
  working: 'text-active',
  quiet: undefined,
};

/** A hairline between the rail's groups. Projects and Settings are the two items one sets apart. */
function RailRule() {
  return <div className="w-9 h-px my-0.5 flex-shrink-0 bg-edge" aria-hidden="true" />;
}

/**
 * The app rail: the app's features down the window's left edge, each an icon
 * over its name. It replaces the title bar's row of icon-only buttons, whose
 * names showed only in tooltips.
 *
 * Top to bottom: Projects, Find and Terminal, a rule, Monitor, Graph, Usage and
 * Workflows, then at the foot Update, News, a rule and Settings. Terminal opens the
 * open project's Command Terminal, as the toolbar's button does. The toolbar is gone
 * on the rail's pages and lies under the panel while it is open, so this item is
 * the way in from a page and the one-click way to hide the panel.
 *
 * The rail is chrome, like the title bar. It carries no `data-dismiss-layer`,
 * so a click on its empty space closes nothing, and every layer under the title
 * bar starts at its right edge (`app-chrome.ts`), so nothing covers it. A view's
 * item is lit only while that view shows in this window: a view popped out into
 * its own window leaves the rail on Projects, and its item brings that window
 * to the front.
 *
 * Settings opens as a drawer beside the rail, and its dim leaves the rail clear
 * (#1405). While it shows, Settings is the only lit item, and any other item
 * closes Settings and goes where it says (`openFromChrome`): the rail looks live
 * there, so a click that only closed Settings would be a dead click.
 *
 * Every name carries an `app rail item` context that states its letter limit,
 * so it is its own message in the catalogs. The same English word elsewhere
 * ("Settings" as a panel title, "Usage" as a page heading) has room for a long
 * translation; a rail name has the rail's 63px content width at 11px, about nine Latin letters, and its
 * translator needs to know that. Without the limit, drafts came back as
 * "Einstellungen" and "Configurações", which do not fit.
 */
export function AppRail({
  projectsOpen, projectsAvailable, onToggleProjects, onOpenSearch, searchOpen, onToggleCommandTerminal, commandTerminalOpen,
}: AppRailProps) {
  const { t } = useLingui();
  const currentProject = useProjectStore((state) => state.currentProject);
  const commandTerminal = useCommandTerminalControl(commandTerminalOpen);

  const settingsOpen = useConfigStore((state) => state.settingsOpen);
  const setSettingsOpen = useConfigStore((state) => state.setSettingsOpen);
  const openProjectSettings = useConfigStore((state) => state.openProjectSettings);

  const updateStatus = useUpdaterStore((state) => state.status);
  const updatesOpen = useUpdaterStore((state) => state.pageOpen);
  const toggleUpdates = useUpdaterStore((state) => state.togglePage);
  const updateTip = useUpdateStateTip(updateStatus);

  const statsOpen = useUsageDashboardStore((state) => state.statsOpen);
  const toggleStats = useUsageDashboardStore((state) => state.toggle);
  const prefetchStats = useUsageDashboardStore((state) => state.prefetch);
  const statsPopOut = usePopOut('stats', {});
  // Hover intent warms BOTH halves of a stats open: the payload cache (store
  // prefetch, 5s-throttled) and the lazy recharts chunk (once-guarded), so a
  // click that follows the hover opens with data and no skeleton.
  const handleStatsHover = () => {
    prefetchStats();
    warmStatsDashboard();
  };

  const monitorOpen = useMonitorStore((state) => state.monitorOpen);
  const toggleMonitor = useMonitorStore((state) => state.toggle);
  const monitorPopOut = usePopOut('monitor', {});

  const knowledgeGraphOpen = useKnowledgeGraphStore((state) => state.graphOpen);
  const toggleKnowledgeGraph = useKnowledgeGraphStore((state) => state.toggle);
  const knowledgeGraphPopOut = usePopOut('knowledge-graph', {});

  const workflowsOpen = useWorkflowsPageStore((state) => state.pageOpen);
  const workflowsPopOut = usePopOut('workflows', {});
  // The mark says what the workflows are doing. Amber when one that runs or
  // waits on a pause has a stalled task, since that needs a person; green while
  // one runs and none does; plain otherwise. Selected as one word, so a list
  // reload that changes nothing here does not re-render the rail. A workflow
  // whose every working task is paused reads Paused, as the list shows it, so
  // it does not light the mark green.
  const workflowsTone = useWorkflowStore((state) => {
    let running = false;
    for (const entry of state.entries) {
      const workflowState = workflowShownState(entry.summary);
      if (workflowState !== 'running' && workflowState !== 'paused') continue;
      if (entry.summary.stalledTasks.length > 0) return 'attention';
      if (workflowState === 'running') running = true;
    }
    return running ? 'working' : 'quiet';
  });

  const announcementsOpen = useAnnouncementsStore((state) => state.pageOpen);
  const toggleAnnouncements = useAnnouncementsStore((state) => state.togglePage);
  // Select the COUNT, not the history array, so Zustand's Object.is equality
  // skips a re-render when a poll rewrites the array without changing it.
  const unreadAnnouncements = useAnnouncementsStore(
    (state) => selectUnreadAnnouncementCount(state.history),
  );

  // Each view shows only while its own window does not, so "in this window" is
  // the open flag with the pop-out's guard, as AppLayout's mount sites read it.
  const monitorShowing = monitorOpen && !monitorPopOut.isOpen;
  const knowledgeGraphShowing = knowledgeGraphOpen && !knowledgeGraphPopOut.isOpen;
  const statsShowing = statsOpen && !statsPopOut.isOpen;
  const workflowsShowing = workflowsOpen && !workflowsPopOut.isOpen;
  const viewShowing = monitorShowing || knowledgeGraphShowing || statsShowing || workflowsShowing || announcementsOpen || updatesOpen;

  // Settings lights alone while it shows: the page or board under its dim is not
  // where the user is (#1405). Each item below reads its lit state through this.
  const lit = (showing: boolean) => showing && !settingsOpen;

  // Projects is where a view's close lands, so with one showing it goes back to
  // the board. With none showing it shows or hides the project panel. With
  // Settings open it also goes back to the board: Settings closes, and so does
  // any page under it.
  const handleProjects = () => {
    const leftSettings = useConfigStore.getState().leaveSettings();
    if (viewShowing || leftSettings) {
      useMonitorStore.getState().close();
      useKnowledgeGraphStore.getState().close();
      useUsageDashboardStore.getState().close();
      useWorkflowsPageStore.getState().close();
      useAnnouncementsStore.getState().closePage();
      useUpdaterStore.getState().closePage();
      return;
    }
    onToggleProjects();
  };

  const handleSettings = () => {
    if (settingsOpen) {
      setSettingsOpen(false);
    } else if (currentProject) {
      openProjectSettings(currentProject.path, currentProject.name);
    } else {
      setSettingsOpen(true);
    }
  };

  const backToBoard = viewShowing || settingsOpen;
  const projectsTip = backToBoard
    ? t`Back to the board`
    : projectsOpen ? t`Hide projects` : t`Show projects`;

  return (
    <nav
      // The rail scrolls inside itself when the window is shorter than its
      // items, with no scrollbar drawn in its 64px. Without that it overflowed
      // the app shell, which then scrolled as a whole: a press on anything
      // low in the window pulled the title bar off the top. The window floor
      // is tall enough for every item (516 of its 524px) at the 2px gap a window
      // under 640px tall takes, so this is for a window forced shorter. At 640 the
      // items fit at the full 6px gap. No padding at either end: Projects and
      // Settings meet the lines at the rail's top and foot.
      className={`${APP_RAIL_WIDTH_CLASS} flex-shrink-0 min-h-0 flex flex-col items-center gap-1.5 [@media(max-height:639px)]:gap-0.5 overflow-y-auto overflow-x-hidden [scrollbar-width:none] bg-surface border-r border-edge select-none`}
      aria-label={t`App features`}
      data-testid="app-rail"
    >
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Projects</Trans>}
        icon={<Folder size={20} />}
        ariaLabel={t`Projects`}
        tip={projectsTip}
        keys={backToBoard ? undefined : 'view.toggleSidebar'}
        active={lit(!viewShowing)}
        disabled={!projectsAvailable && !backToBoard}
        onClick={handleProjects}
        testId="app-rail-projects"
        fit={PROJECTS_FIT}
      />
      {/* Second, above the divider with Projects and Terminal: the items that work
          over whatever is showing, where the ones under the divider each open a
          page. Find is the one used from anywhere, so it is not last. Lit while
          its search box is open, as Settings is for its panel: an item that
          never lit read as broken beside the others. The test id keeps its old
          name for selector stability. */}
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Find</Trans>}
        icon={<Command size={20} />}
        ariaLabel={t`Quick Find`}
        tip={t`Quick Find`}
        keys="search.togglePalette"
        // Not through `lit`: Find and its shortcut close Settings on the way in,
        // and the palette is a dialog over everything, so it stays lit while open.
        active={searchOpen}
        onClick={() => openFromChrome(searchOpen, onOpenSearch)}
        testId="open-search-button"
      />
      {/* The mark takes the terminals' tone and blinks while one works, and it
          carries no count badge: the tip says how many run. Lit while the panel is
          open, with Projects still lit, since the panel floats over the board. It
          goes dark under Settings as the others do: Settings dims the panel too, and
          a press then uncovers the panel. The handler already goes through
          `openFromChrome`. */}
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Terminal</Trans>}
        icon={<CommandTerminalControlMark control={commandTerminal} size={20} testIdPrefix="app-rail-command-terminal" />}
        ariaLabel={t`Command Terminal`}
        tip={commandTerminal.tip}
        keys={commandTerminal.keys}
        active={lit(commandTerminalOpen)}
        onClick={onToggleCommandTerminal}
        testId="app-rail-command-terminal"
      />
      <RailRule />
      {/* Named for the surface it opens, and never toned: activity colour belongs
          where an agent runs (the board card, the Command Terminal's controls, the
          project rows), and the monitor is a view over those. */}
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Monitor</Trans>}
        icon={<SquareActivity size={20} />}
        ariaLabel={t`Agent Monitor`}
        tip={monitorPopOut.isOpen ? t`Focus agent monitor window` : t`Agent Monitor`}
        keys={monitorPopOut.isOpen ? undefined : 'monitor.toggle'}
        active={lit(monitorShowing)}
        onClick={() => openFromChrome(monitorShowing, () => (monitorPopOut.isOpen ? monitorPopOut.focus() : toggleMonitor()))}
        testId="agent-monitor-button"
      />
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Graph</Trans>}
        icon={<Brain size={20} />}
        ariaLabel={t`Knowledge Graph`}
        tip={knowledgeGraphPopOut.isOpen ? t`Focus Knowledge Graph window` : t`Knowledge Graph`}
        keys={knowledgeGraphPopOut.isOpen ? undefined : 'knowledgeGraph.toggle'}
        active={lit(knowledgeGraphShowing)}
        onClick={() => openFromChrome(knowledgeGraphShowing, () => (
          knowledgeGraphPopOut.isOpen ? knowledgeGraphPopOut.focus() : toggleKnowledgeGraph(currentProject?.id ?? null)
        ))}
        // Only the lazy chunk is warmed: the snapshot read is cheap, and the
        // expensive part is a background pass that hovering must not start.
        onMouseEnter={warmKnowledgeGraph}
        testId="knowledge-graph-button"
      />
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Usage</Trans>}
        icon={<ChartColumn size={20} />}
        ariaLabel={t`Usage Stats`}
        tip={statsPopOut.isOpen ? t`Focus usage stats window` : t`Usage Stats`}
        keys={statsPopOut.isOpen ? undefined : 'stats.toggle'}
        active={lit(statsShowing)}
        onClick={() => openFromChrome(statsShowing, () => (statsPopOut.isOpen ? statsPopOut.focus() : toggleStats()))}
        onMouseEnter={handleStatsHover}
        testId="usage-stats-button"
      />
      {/* Under Usage. Its mark is always an ActivityMark, flipping between two
          marks of one element type, so no IconSlot is needed. Amber and green are
          the app's own attention and working tones: the rail stays quiet unless a
          workflow runs or needs someone. */}
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Workflows</Trans>}
        icon={(
          <ActivityMark
            mark={workflowsTone === 'working' ? 'workflow-working' : 'workflow-idle'}
            size={20}
            className={WORKFLOWS_TONE_CLASS[workflowsTone]}
            data-testid="app-rail-workflows-mark"
            data-tone={workflowsTone}
          />
        )}
        ariaLabel={t`Workflows`}
        tip={workflowsPopOut.isOpen ? t`Focus workflows window` : t`Workflows`}
        keys={workflowsPopOut.isOpen ? undefined : 'view.toggleWorkflows'}
        active={lit(workflowsShowing)}
        onClick={() => openFromChrome(workflowsShowing, () => (
          workflowsPopOut.isOpen ? workflowsPopOut.focus() : useWorkflowsPageStore.getState().toggleFromRail()
        ))}
        testId="app-rail-workflows"
      />

      <div className="flex-1 min-h-0" />

      {/* Always here (task #1264), so a user always knows where to update. Its
          cloud is the state, with no badge: a check, the cloud turning while it
          checks, a download, and an exclamation in the accent blue once an update
          is ready. Only that last one takes a color, so the rail stays quiet until
          there is something to do. One slot holds every cloud, so a state change
          under the pointer never eats the click (`IconSlot`). */}
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Update</Trans>}
        icon={(
          <IconSlot
            size={20}
            className={updateNeedsAttention(updateStatus.phase) && !updatesOpen ? 'text-accent-fg' : undefined}
            data-testid="update-state-icon"
            data-phase={updateStatus.phase}
          >
            <UpdateStateIcon phase={updateStatus.phase} size={20} />
          </IconSlot>
        )}
        ariaLabel={t`Updates`}
        tip={updateTip}
        active={lit(updatesOpen)}
        onClick={() => openFromChrome(updatesOpen, toggleUpdates)}
        testId="update-available-button"
      />
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">News</Trans>}
        icon={<Megaphone size={20} />}
        ariaLabel={t`Announcements`}
        tip={t`Announcements`}
        tipDetail={unreadAnnouncements > 0 ? plural(unreadAnnouncements, { one: '# unread', other: '# unread' }) : undefined}
        active={lit(announcementsOpen)}
        onClick={() => openFromChrome(announcementsOpen, toggleAnnouncements)}
        testId="announcements-button"
        badge={unreadAnnouncements > 0 ? (
          // `flex` shrink-wraps the badge, since a plain inline span's line box
          // is taller than it. Absolutely placed, so a count arriving or
          // clearing moves nothing.
          <span
            className="absolute -top-1 -right-1.5 flex pointer-events-none"
            aria-hidden="true"
            data-testid="announcements-unread-badge"
          >
            <CountBadge count={unreadAnnouncements} variant="solid" size="xs" />
          </span>
        ) : undefined}
      />
      <RailRule />
      <RailItem
        name={<Trans context="app rail item: one word, at most 9 letters or 5 CJK characters">Settings</Trans>}
        icon={<Settings size={20} />}
        ariaLabel={t`Settings`}
        tip={settingsOpen ? t`Close settings` : t`Open settings`}
        keys="settings.toggle"
        active={settingsOpen}
        onClick={handleSettings}
        testId="settings-button"
        fit={SETTINGS_FIT}
      />
    </nav>
  );
}
