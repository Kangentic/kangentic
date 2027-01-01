import React, { useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { LoaderCircle, CircleExclamationPoint, CirclePause, Clock, Paperclip, Globe } from 'lucide-react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { formatRelativeTime } from '../../lib/datetime';
import { stripMarkdown } from '../../utils/strip-markdown';
import { useSessionStore } from '../../stores/session-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useTaskPoppedOut } from '../../pop-out/task-popped-out';
import { useTaskProgress } from '../../utils/task-progress';
import { shownActivitySessionId, workingDesignAgentId } from '../../stores/session-store/design-agent-session';
import { useQueuePlace } from '../../hooks/useQueuePlace';
import { isContextOccupancyKnown, contextWindowDisplayPercent } from '../../utils/format-tokens';
import { ActivityMark } from '../ActivityMark';
import { ContextUsageFooter } from './ContextUsageFooter';
import { CardMessageTrail, EXCERPT_CLAMP_CLASS, excerptLinesFor, trailModeFor } from './CardMessageTrail';
import { TaskPills } from '../backlog/TaskPills';
import { PriorityBadge } from '../backlog/PriorityBadge';
import { PrLink } from '../PrLink';
import { ArtifactsCardChip } from '../artifacts/ArtifactsChip';
import { IssueChip } from '../issue-links/IssueChip';
import { openIssueLinksEditor } from '../issue-links/issue-links-focus';
import type {
  ActivityReason, AgentLiveTelemetryUnsupported, AppConfig, AssistantMessageTrailEntry, SessionDisplayState, StartBlockedReason, SuspendedBy, Task,
} from '../../../shared/types';
import { cardTitleMark, titleRowMark, type AgentActivityMarkName, type TitleRowMark } from './agent-wait';
import { useActivityReasonTip } from './useActivityReasonTip';
import { Tooltip } from '../Tooltip';
import { AutomationsDisabledStrip } from './AutomationsDisabledStrip';
import { canTaskRunAutomations } from '../../../shared/automations/automation-manifest';
import type { BrowserCrashKind } from '../../../shared/browser/browser-crash';

/**
 * What a task card shows, shared by the board's `TaskCard` and the Workflows
 * canvas's card. One body, two hosts: the board wraps it in a sortable,
 * menu-bearing root; the canvas wraps it in a selectable node with the
 * workflow strip on top. Parity between the two is by construction, not by
 * copying.
 */

/**
 * The card's bottom bar, in the ONE shape every populated state shares: a label row,
 * `mb-1.5`, and an `h-1` track - structurally identical to `ContextUsageFooter`.
 *
 * A card with no agent running draws no context track: an empty groove says nothing,
 * and the space it held was only ever there for the track. So a card grows by the
 * track's height when its agent starts and `ContextUsageFooter` takes over. dnd-kit
 * re-measures the cards below a resized one while a drag is in flight, which costs
 * that one frame. The status line itself stays the same height in every state.
 *
 * `tip` is the full status label, which the bar truncates. The label is already on the
 * span as text, so a screen reader hears it there and the tip describes nothing.
 *
 * `divider` matches `ContextUsageFooter`'s, and the card passes both the same value so a
 * footer that turns from one into the other keeps its height.
 */
export function CardStatusBar({
  children, testId, tip, divider = true, toneClass = 'text-fg-faint',
}: { children: React.ReactNode; testId: string; tip?: string; divider?: boolean; toneClass?: string }) {
  return (
    <div className={divider ? 'mt-2 pt-2 border-t border-edge' : 'mt-2'} data-testid={testId}>
      <div className="flex items-center justify-between">
        <Tooltip label={tip ?? ''} describe={false}>
          <span className={`text-xs ${toneClass} flex items-center gap-1 min-w-0`}>
            {children}
          </span>
        </Tooltip>
      </div>
    </div>
  );
}

/**
 * A queued card's words and tip, in the footer and on a compact card alike. The
 * count waits for main's report, so a card that has not heard it yet reads as a
 * plain queued card.
 */
function useQueuedStatus(sessionId: string | undefined): { label: string; tip: string | undefined } {
  const { t } = useLingui();
  const place = useQueuePlace(sessionId);
  if (!place) return { label: t`Queued...`, tip: undefined };
  const ahead = place.position - 1;
  const label = ahead === 0
    ? t`Next in line...`
    : plural(ahead, { one: '# task ahead...', other: '# tasks ahead...' });
  if (place.kind === 'global') return { label, tip: t`Waiting for a free agent slot.` };
  const columnName = place.line.columnName;
  return { label, tip: t`Waiting for a slot in ${columnName}.` };
}

function QueuedFooter({ sessionId, divider, testId }: { sessionId: string | undefined; divider: boolean; testId?: string }) {
  const { label, tip } = useQueuedStatus(sessionId);
  return (
    <CardStatusBar testId={testId ?? 'status-bar'} divider={divider} tip={tip}>
      <Clock size={12} className="shrink-0" />
      <span className="truncate">{label}</span>
    </CardStatusBar>
  );
}

/** A compact card has no footer, so its one line under the title says it instead. */
function QueuedCompactLine({ sessionId }: { sessionId: string | undefined }) {
  const { label, tip } = useQueuedStatus(sessionId);
  return (
    <Tooltip label={tip ?? ''} describe={false}>
      <span className="text-xs text-fg-faint mt-1 flex items-center gap-1 min-w-0" data-testid="task-card-queued-line">
        <Clock size={12} className="shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    </Tooltip>
  );
}

/**
 * What a card says about a start that never reached an agent: short words in
 * place of "Paused", and the reason in the tip. A plain pause reads as a choice,
 * and on 2026-11-05 three cards whose agents had never run read exactly that way.
 */
function useStartBlockedCopy(reason: StartBlockedReason): { label: string; tip: string } {
  const { t } = useLingui();
  switch (reason) {
    case 'worktree-missing':
      return { label: t`Worktree missing`, tip: t`Its worktree folder is gone. Resume makes it again from the branch.` };
    case 'worktree-taken':
      return { label: t`Worktree taken`, tip: t`Its folder on the host isn't this task's. Resume says what to do.` };
    case 'folder-missing':
      return { label: t`Folder missing`, tip: t`The folder this agent starts in is gone.` };
    case 'never-started':
      return { label: t`Didn't start`, tip: t`The agent never reported that it started.` };
    case 'spawn-failed':
      return { label: t`Didn't start`, tip: t`The terminal could not start. Its window shows why.` };
    case 'prompt-too-long':
      return { label: t`Didn't start`, tip: t`Its prompt is too long for this agent to start with.` };
    case 'shim-unreadable':
      return { label: t`Didn't start`, tip: t`Its launcher could not be read, so it could not start safely from this shell.` };
    case 'host-terminal-live':
      return { label: t`Didn't start`, tip: t`A terminal for this task is still running on its host.` };
  }
}

function StartBlockedFooter({ reason, divider, testId }: { reason: StartBlockedReason; divider: boolean; testId?: string }) {
  const { label, tip } = useStartBlockedCopy(reason);
  return (
    <CardStatusBar testId={testId ?? 'status-bar'} divider={divider} tip={tip} toneClass="text-warning">
      <CircleExclamationPoint size={12} className="shrink-0" />
      <span className="truncate">{label}</span>
    </CardStatusBar>
  );
}

/** A compact card has no footer, so its one line under the title says it, as a queued one does. */
function StartBlockedCompactLine({ reason }: { reason: StartBlockedReason }) {
  const { label, tip } = useStartBlockedCopy(reason);
  return (
    <Tooltip label={tip} describe={false}>
      <span className="text-xs text-warning mt-1 flex items-center gap-1 min-w-0" data-testid="task-card-start-blocked-line">
        <CircleExclamationPoint size={12} className="shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    </Tooltip>
  );
}

/**
 * A workflow task's footer while it waits in To Do: "Blocked by #413...",
 * "Queued..." or "Paused", on its board card and its canvas card alike.
 *
 * The glyph is the spinner's, held still. A task waiting on another is not
 * loading anything, and at workflow scale it is the costly part: 90 spinning
 * footers on a 100-card canvas made a pan miss 143 of about 500 refreshes,
 * against 7 with the spinners still (`scripts/drag-perf-rig.mjs`, W100).
 */
export function WorkflowWaitingBar({ label, paused }: { label: string; paused: boolean }) {
  return (
    <CardStatusBar testId="workflow-status-bar" tip={label}>
      {paused ? <CirclePause size={12} className="shrink-0" /> : <LoaderCircle size={12} className="shrink-0" />}
      <span className="truncate">{label}</span>
    </CardStatusBar>
  );
}

/** One empty list for every card that draws no labels, so `TaskPills`' memo holds. */
const NO_LABELS: string[] = [];

export interface TaskCardViewModel {
  sessionId: string | undefined;
  isHighlighted: boolean;
  isResuming: boolean;
  /** Its shell is slow to run the agent's command (`Session.startSlow`), so the footer says it is starting. */
  isStartSlow: boolean;
  activityReason: ActivityReason | undefined;
  displayState: SessionDisplayState;
  browserAlive: boolean;
  /** That browser's page stopped, and why: the globe turns red. */
  browserCrash: BrowserCrashKind | undefined;
  /** A running session waiting on the user (idle or permission). */
  isIdle: boolean;
  /** A running session whose agent is working. */
  isThinking: boolean;
  /**
   * The mark the title row draws while `isIdle` or `isThinking`: the working
   * ring, or the envelope, bubble or shield for a finished turn, a question
   * and an approval (`agentActivityMark`).
   */
  activityMark: AgentActivityMarkName;
  /** The mark's tone, from `titleRowMark`, so the card and the session tab share one rule. */
  activityMarkTone: TitleRowMark['toneClass'];
  shownTrail: AssistantMessageTrailEntry[] | null;
  trailMode: ReturnType<typeof trailModeFor>;
  labelColors: Record<string, string>;
  /** The labels the card's label row draws: the task's, or none while the Labels setting is off. */
  shownLabels: string[];
  /** The priority the title row draws: the task's, or 0 (nothing) while the Priority setting is off. */
  shownPriority: number;
  /** The link row's three kinds, each shown unless its Settings > Task > Cards switch is off (#1317). */
  showArtifacts: boolean;
  showIssues: boolean;
  showPullRequest: boolean;
  archivedRelativeTime: string | null;
  cardDensity: AppConfig['cardDensity'];
  showTaskNumbers: boolean;
  /** Set when the task's agent streams no live telemetry, so its footer never waits on a model. */
  liveTelemetryUnsupported: AgentLiveTelemetryUnsupported | undefined;
}

/**
 * An agent's declared lack of live telemetry (`liveTelemetryUnsupported`, owned by
 * its adapter), read from the installed agents list. A generic capability, so a
 * card never branches on the agent's name.
 */
export function useLiveTelemetryUnsupported(agentName: string | null | undefined): AgentLiveTelemetryUnsupported | undefined {
  return useConfigStore((state) => (agentName
    ? state.agentList.find((agent) => agent.name === agentName)?.liveTelemetryUnsupported
    : undefined));
}

/** The live state a card reads for one task: its session, activity, trail, and the card settings. */
export function useTaskCardViewModel(task: Task): TaskCardViewModel {
  // A single `useShallow`-gated selector replaces five individual subscriptions.
  // Scaling: 100 cards × 5 subs each = 500 selector invocations per session-store
  // update; with one selector it drops to 100, and shallow equality still skips
  // re-renders when the projected object hasn't actually changed. The message
  // trail rides here for the same reason: main pushes a session's trail array
  // only when a line is new, so its reference is stable between pushes and the
  // shallow compare skips every other card's write.
  const { sessionId, isActiveSession, isResuming, isStartSlow, activityReason, designAgentWorks, messageTrail } = useSessionStore(
    useShallow(
      useCallback(
        (s: ReturnType<typeof useSessionStore.getState>) => {
          const resolvedSessionId = s._sessionByTaskId.get(task.id)?.id;
          const shownSessionId = shownActivitySessionId(s, task.id, resolvedSessionId);
          return {
            sessionId: resolvedSessionId,
            isActiveSession: !!resolvedSessionId && resolvedSessionId === s.activeSessionId,
            isResuming: s._sessionByTaskId.get(task.id)?.resuming ?? false,
            isStartSlow: s._sessionByTaskId.get(task.id)?.startSlow ?? false,
            activityReason: shownSessionId ? s.sessionActivityReason[shownSessionId] : undefined,
            designAgentWorks: workingDesignAgentId(s, task.id) !== null,
            messageTrail: resolvedSessionId ? s.sessionMessageTrails[resolvedSessionId] : undefined,
          };
        },
        [task.id],
      ),
    ),
  );
  // The bottom panel hands a popped-out task's session over, so the outline reads the window too.
  const poppedOut = useTaskPoppedOut(useProjectStore((state) => state.currentProject?.id ?? null), task.id);
  const isHighlighted = isActiveSession || poppedOut;
  const displayState = useTaskProgress(task.id, sessionId);
  // A browser is running for this task, in ANY state: showing, hidden behind
  // the terminal, parked in a closed window, or OFFSCREEN (main's fallback
  // when no pane can mount). The last two have no pill anywhere on screen,
  // which is why the card carries this - an offscreen surface with no globe is
  // a browser the user cannot know about, let alone close.
  const browserAlive = useSessionStore(
    (s) => s.browserGuestTasks.has(task.id) || s.browserOffscreenTasks.has(task.id),
  );
  // Its page stopped (task #1226): a hidden or parked pane's cover is out of sight.
  const browserCrash = useSessionStore((state) => state.browserCrashedTasks.get(task.id));

  // Label display config. Wrap the `?? {}` / `?? []` fallbacks in useMemo so
  // they return a stable reference; otherwise a fresh empty object/array each
  // render defeats TaskPills' React.memo for label-less / archived cards.
  const labelColorsRaw = useConfigStore((state) => state.config.backlog?.labelColors);
  const labelColors = useMemo(() => labelColorsRaw ?? {}, [labelColorsRaw]);
  // The Task tab's Priority and Labels settings hide each on a card (#1146). The
  // task window and the Backlog list draw both regardless. `!== false` reads a
  // config saved before the keys existed as on, their default.
  const showTaskPriority = useConfigStore((state) => state.config.showTaskPriority !== false);
  const showTaskLabels = useConfigStore((state) => state.config.showTaskLabels !== false);
  const shownLabels = useMemo(
    () => (showTaskLabels && task.labels ? task.labels : NO_LABELS),
    [showTaskLabels, task.labels],
  );
  const shownPriority = showTaskPriority ? task.priority ?? 0 : 0;
  // The link row's switches (#1317), read the same way: a config saved before
  // the keys existed reads as on.
  const showArtifacts = useConfigStore((state) => state.config.showTaskArtifacts !== false);
  const showIssues = useConfigStore((state) => state.config.showTaskIssues !== false);
  const showPullRequest = useConfigStore((state) => state.config.showTaskPullRequests !== false);
  // Memoized so it recomputes only when archived_at changes, not on every
  // unrelated re-render of the card.
  const archivedRelativeTime = useMemo(
    () => (task.archived_at ? formatRelativeTime(task.archived_at) : null),
    [task.archived_at],
  );
  const cardDensity = useConfigStore((state) => state.config.cardDensity);
  const showTaskNumbers = useConfigStore((state) => state.config.showTaskNumbers);
  const cardPreview = useConfigStore((state) => state.config.cardPreview);
  // The task's agent, or the project's default when the task names none: the
  // same resolution the task detail's context bar makes for the same question.
  const projectDefaultAgent = useProjectStore((state) => state.currentProject?.default_agent ?? null);
  const liveTelemetryUnsupported = useLiveTelemetryUnsupported(task.agent ?? projectDefaultAgent);
  // `messageTrail` (from the shared selector above) is the session's agent
  // message trail as main pushes it on change. NEVER fetched here: a board
  // renders every card at once, and a per-card transcript read is the one way
  // this feature ships broken. Falls back to the description while a task has
  // no session or its agent has not said anything yet, so the default setting
  // never blanks a card.
  //
  // RUNNING is a condition of showing it at all, not just of styling it. A trail
  // deliberately outlives its session ("a paused or exited card keeps what its
  // agent last said", `message-trail-tracker.ts`), and this card only ever tested
  // that the trail was non-empty, so a paused, exited or Done card printed agent
  // prose in the description's slot with no activity mark and no progress bar to
  // say who wrote it. Gating on `running` makes the trail and the mark one
  // signal: if there is a glyph in the title row, there is agent output below it.
  // Idle and permission count as running - an agent waiting on you is still on
  // the task - which is why this reads `kind`, not the activity bucket.
  const trailMode = trailModeFor(cardPreview);
  const isLive = displayState.kind === 'running';
  const shownTrail = trailMode && isLive && messageTrail && messageTrail.length > 0 ? messageTrail : null;

  // A running session is in one of three states (idle, thinking, permission).
  // See task-progress.ts for how the fallback is resolved. Which mark it draws,
  // and its tone, come from `titleRowMark`, which the bottom panel's session tab
  // asks too, so the tab and the card cannot disagree.
  const { mark: activityMark, isIdle, isThinking, toneClass: activityMarkTone } = titleRowMark(displayState, activityReason, designAgentWorks);

  // One object per change, not per render, so a host can skip re-rendering the
  // card's content when nothing in it changed (`TaskCard` does, through every
  // re-render a board drag forces on it). Every field is a primitive or a
  // reference its own source keeps stable.
  return useMemo(
    () => ({
      sessionId,
      isHighlighted,
      isResuming,
      isStartSlow,
      activityReason,
      displayState,
      browserAlive,
      browserCrash,
      isIdle,
      isThinking,
      activityMark,
      activityMarkTone,
      shownTrail,
      trailMode,
      labelColors,
      shownLabels,
      shownPriority,
      showArtifacts,
      showIssues,
      showPullRequest,
      archivedRelativeTime,
      cardDensity,
      showTaskNumbers,
      liveTelemetryUnsupported,
    }),
    [
      sessionId, isHighlighted, isResuming, isStartSlow, activityReason, displayState, browserAlive, browserCrash, isIdle, isThinking,
      activityMark, activityMarkTone, shownTrail, trailMode, labelColors, shownLabels, shownPriority, showArtifacts, showIssues,
      showPullRequest, archivedRelativeTime, cardDensity, showTaskNumbers, liveTelemetryUnsupported,
    ],
  );
}

/**
 * The full card's frame: padding by density and the border that carries its
 * state (highlighted, waiting on the user). The host adds its own cursor and
 * selection treatment. Reads only the two state flags, so a host with no
 * `TaskCardViewModel` (the Agent Monitor's card) draws the same frame.
 */
export function taskCardFrameClass(
  view: Pick<TaskCardViewModel, 'isHighlighted' | 'isIdle'>,
  density: AppConfig['cardDensity'],
): string {
  const padding = density === 'comfortable' ? 'p-3' : 'p-2.5';
  const border = view.isHighlighted
    ? 'border-[2px] border-fg-faint/60'
    : view.isIdle ? 'border-edge/40' : 'border-edge hover:border-edge-input';
  return `border rounded-md ${padding} bg-surface-raised ${border}`;
}

/**
 * Subtle, muted `#N` (display_id) matching the task-detail header format. Right-aligned
 * and shrink-0 so a long title truncates before the number. Shared with the Agent
 * Monitor's card and list row; each host gates it on the Ticket Numbers setting.
 */
export function TicketNumber({ displayId, testId, className = '' }: { displayId: number; testId: string; className?: string }) {
  return (
    <span className={`shrink-0 font-mono text-xs text-fg-muted ${className}`} data-testid={testId}>
      #{displayId}
    </span>
  );
}

/** The board's ticket number, rendered only when the board's Ticket Numbers setting is on. */
function DisplayIdBadge({ task, view, hidden }: { task: Task; view: TaskCardViewModel; hidden?: boolean }) {
  if (!view.showTaskNumbers || hidden) return null;
  return <TicketNumber displayId={task.display_id} testId="task-card-display-id" />;
}

/**
 * A solid green globe at the far RIGHT of the title row, after the ticket number,
 * at the badge's scale (12). Four cuts were compared side by side on a live board,
 * and the two decisions that survived are:
 *   - PLACEMENT: right cluster, not beside the activity mark. That slot is the
 *     agent's state; a globe there competed with the activity ring and shifted
 *     every title's start. Placement is also what makes green safe here - green
 *     next to the ring's green lost its identity, but past the title and the
 *     ticket number it reads as its own thing.
 *   - NO badge, unlike the pill: the pill is persistent chrome (always rendered,
 *     so it needs a marker to say whether a page is behind it), while this globe
 *     renders ONLY while a page is on - its presence IS the signal, and at 12px a
 *     badge was a smudge on the glyph rather than a second reading.
 * Solid, not pulsing: a running guest is a steady fact, and a pulse on every such
 * card is motion the board does not need. Whether the agent is DRIVING the page is
 * shown in the pane and on the Browser button. Not a click target: the card's own click opens the task,
 * where the kebab's "Close browser" is. Shared with the Agent Monitor's card.
 */
export function BrowserAliveGlobe({ testId, tip, crash, host = 'task' }: {
  testId: string;
  tip?: string;
  /** The page stopped, and why: the globe turns red and its tip says so. */
  crash?: BrowserCrashKind;
  /** Whose browser it is, which names what to open to reload a stopped page. */
  host?: 'task' | 'terminal';
}) {
  const { t } = useLingui();
  // A Command Terminal's Running row passes its own tip: its Close browser is in
  // the terminal's menu, not a task's. A stopped page turns the globe red and
  // says why ahead of the running tip (task #1226, decision 48 in the embedded
  // browser decision log): a hidden or parked pane's cover is out of sight, and
  // this may be the only place it shows.
  let crashLabel: string | undefined;
  if (crash !== undefined && host === 'terminal') {
    crashLabel = crash === 'out-of-memory'
      ? t`The page in this terminal's browser ran out of memory. Open the terminal to reload it.`
      : t`The page in this terminal's browser crashed. Open the terminal to reload it.`;
  } else if (crash !== undefined) {
    crashLabel = crash === 'out-of-memory'
      ? t`The page in this task's browser ran out of memory. Open the task to reload it.`
      : t`The page in this task's browser crashed. Open the task to reload it.`;
  }
  const label = crashLabel ?? tip ?? t`Browser running for the agent. Close it from the task menu to free memory.`;
  return (
    <Tooltip label={label}>
      <span className={`${crash ? 'text-danger' : 'text-active'} shrink-0 flex`} data-testid={testId} data-crash-kind={crash}>
        <Globe size={12} aria-label={crash ? t`Browser page stopped` : t`Browser running`} />
      </span>
    </Tooltip>
  );
}

/** A card footer's state while there is no model and context to show yet, or no live agent. */
export type PendingFooterState = 'starting' | 'resuming' | 'queued' | 'paused';

/**
 * The footer for a session that has no model to report: starting or resuming
 * (spinning), queued (a still clock and its place in line), or paused. One home for
 * the words, shared by the board card and the Agent Monitor's card.
 */
export function PendingFooter({ state, divider, testId, sessionId, startBlockedReason, suspendedBy }: {
  state: PendingFooterState;
  divider: boolean;
  testId?: string;
  /** The queued session, for its place in line. */
  sessionId?: string;
  /** Why a paused row's start never reached an agent, which replaces "Paused". */
  startBlockedReason?: StartBlockedReason | null;
  /**
   * Who paused it. Only the idle timeout's pause (`'auto'`) changes the words,
   * and they say what happened, never that opening resumes it: an idle pause
   * can still skip that (`resumeTaskOnOpen`). A held pause keeps "Paused".
   */
  suspendedBy?: SuspendedBy | null;
}) {
  if (state === 'paused') {
    if (startBlockedReason) return <StartBlockedFooter reason={startBlockedReason} divider={divider} testId={testId} />;
    return (
      <CardStatusBar testId={testId ?? 'status-bar'} divider={divider}>
        {/* The branding paused mark, the one the project sidebar's paused count draws (#1366). At
            16, the sidebar's size: its bars were hard to make out at the 12 of the footer's
            other icons, and 16 matches the footer's text line without growing it. */}
        <ActivityMark mark="agent-paused" size={16} className="shrink-0" />
        <span className="truncate">
          {suspendedBy === 'auto'
            ? <Trans context="Agent status">Paused while idle</Trans>
            : <Trans context="Agent status">Paused</Trans>}
        </span>
      </CardStatusBar>
    );
  }
  if (state === 'queued') return <QueuedFooter sessionId={sessionId} divider={divider} testId={testId} />;
  return (
    <CardStatusBar testId={testId ?? 'usage-bar'} divider={divider}>
      <LoaderCircle size={12} className="animate-spin shrink-0" />
      <span className="truncate">{state === 'resuming' ? <Trans>Resuming agent...</Trans> : <Trans>Starting agent...</Trans>}</span>
    </CardStatusBar>
  );
}

/**
 * The footer for an agent whose CLI streams no live telemetry: its adapter's own
 * label and tip in place of a "Starting agent..." spinner that would never end,
 * as the task detail's context bar shows it.
 */
function TelemetryUnavailableFooter({ unsupported, divider, testId }: {
  unsupported: AgentLiveTelemetryUnsupported;
  divider: boolean;
  testId?: string;
}) {
  return (
    <CardStatusBar testId={testId ?? 'usage-bar'} tip={unsupported.unavailableTitle} divider={divider}>
      <span className="truncate">{unsupported.unavailableLabel}</span>
    </CardStatusBar>
  );
}

/**
 * The footer for a running session whose model is not known yet. An agent with
 * no telemetry channel never reports one, so it gets its adapter's label; any
 * other agent spins until the name arrives. Shared by the board card and the
 * Agent Monitor's card, so the two make this call the same way.
 */
export function NoModelFooter({ liveTelemetryUnsupported, resuming, divider, testId }: {
  liveTelemetryUnsupported: AgentLiveTelemetryUnsupported | undefined;
  resuming: boolean;
  divider: boolean;
  testId?: string;
}) {
  if (liveTelemetryUnsupported) {
    return <TelemetryUnavailableFooter unsupported={liveTelemetryUnsupported} divider={divider} testId={testId} />;
  }
  return <PendingFooter state={resuming ? 'resuming' : 'starting'} divider={divider} testId={testId} />;
}

interface TaskCardBodyProps {
  task: Task;
  view: TaskCardViewModel;
  density: AppConfig['cardDensity'];
  /** A task that does not exist yet (a planned workflow task) has no number to show. */
  hideDisplayId?: boolean;
  /**
   * What the footer says while the task has no session. The board shows
   * nothing there; a workflow card says why its task has not started
   * ("Blocked by #413...", "Queued...").
   */
  idleFooter?: React.ReactNode;
  /** Its running workflow stalled on it, so with no agent running the title row wears the pennant. */
  stalled?: boolean;
}

/** The full card's content, inside whichever root the host draws. */
export function TaskCardBody({ task, view, density, hideDisplayId, idleFooter, stalled }: TaskCardBodyProps) {
  // The rule above the footer closes what sits over it, and the agent's output
  // well already closes itself with its own edge. Labels and a plain
  // description (a paused card, or the card preview turned off) keep it, or
  // the description's grey runs straight into the footer's. The priority meter
  // is in the title row (#1146), so only the label row stands between the
  // well and the footer.
  const footerDivider = !(view.shownTrail && view.trailMode && view.shownLabels.length === 0);
  return (
    <>
      {!canTaskRunAutomations(task).ok && <AutomationsDisabledStrip density={density} />}
      <TaskCardBodyContent task={task} view={view} density={density} hideDisplayId={hideDisplayId} idleFooter={idleFooter} stalled={stalled} />
      {/* Bottom bar -- exhaustive switch on display state */}
      {density !== 'compact' && <TaskCardFooter view={view} idleFooter={idleFooter} divider={footerDivider} />}
    </>
  );
}

interface TitleRowActivityMarkProps {
  activityMark: AgentActivityMarkName;
  toneClass: TitleRowMark['toneClass'];
  activityReason: TaskCardViewModel['activityReason'];
  isIdle: boolean;
  isThinking: boolean;
}

/**
 * The title row's mark and its tip. A card that waits on the user (a finished
 * turn, a question, an approval) says how long it has waited, so it re-reads the
 * clock every second, here only (`useActivityReasonTip`): the tick re-renders this
 * mark and its tip, never the rest of the card. Before, the time was read when the
 * card rendered, and a card that sat waiting did not render again, so its tip kept
 * saying "for 0s". One component in both states, so the slot never swaps element
 * types.
 */
function TitleRowActivityMark({ activityMark, toneClass, activityReason, isIdle, isThinking }: TitleRowActivityMarkProps) {
  const { tipText, icon, accessibleName } = useActivityReasonTip({ activityReason, isIdle, isThinking });
  return (
    // A stopped card has no tip: a person opens the task to read why, and the
    // mark keeps "Stopped" as its name. An empty label holds the tip shut.
    <Tooltip label={tipText} icon={icon}>
      <ActivityMark
        mark={activityMark}
        size={16}
        className={`${toneClass} shrink-0`}
        aria-label={accessibleName}
      />
    </Tooltip>
  );
}

function TaskCardBodyContent({ task, view, density, hideDisplayId, idleFooter, stalled = false }: TaskCardBodyProps) {
  const { displayState, isIdle, isThinking, activityMark, activityMarkTone, activityReason, shownTrail, trailMode } = view;
  const titleMark = cardTitleMark(displayState, stalled, {
    shown: isIdle || isThinking, mark: activityMark, reason: activityReason,
  });
  const isCompactDensity = density === 'compact';
  // The gap over each block under the title or the link row: the excerpt, the
  // message trail and the labels (#1349). Compact density keeps 4px.
  const underTitleGapClass = isCompactDensity ? 'mt-1' : 'mt-1.5';
  // The description slot's clamp per density. Compact used to print no excerpt
  // at all; it now always shows exactly one line, so a compact board still says
  // what each agent is doing. Shared with the monitor card through
  // `excerptLinesFor`, so the two surfaces cannot clamp differently.
  const excerptLines = excerptLinesFor(density);
  const hasArtifacts = view.showArtifacts && ((task.artifacts?.length ?? 0) + (task.local_artifacts?.length ?? 0)) > 0;
  const hasIssues = view.showIssues && (task.issue_links?.length ?? 0) > 0;
  const hasPullRequest = view.showPullRequest && Boolean(task.pr_url);
  // At most two pills share a row, so a card with all three puts the PR on its own.
  const prOnOwnRow = hasIssues && hasArtifacts && hasPullRequest;

  return (
    <>
      {/* `data-card-title-row`: the board's links overlay puts a card's ports on this row. */}
      <div className="flex items-center gap-1.5" data-card-title-row>
        {/* ONE slot, not two conditional siblings.
            These were `{isIdle && <ActivityMark .../>}{isThinking && <ActivityMark .../>}`,
            which React reconciles positionally: idle owned child index 0 and working index 1,
            so every idle<->thinking flip was a delete at one index plus a create at the other.
            That unmounted the whole <svg>, re-injected `MARK_INNER` into a fresh <g>, and
            restarted the `.kng-march` dash from zero - the indicator visibly "resetting"
            rather than marching. One slot lets React reuse the fiber, so a working->working
            update never touches the DOM and only a genuine state change re-injects.
            The engine's reason, when it has one, is both the mark's name and its tip,
            led by the reason's own glyph. The tip repeats the name, so a screen reader
            hears it once. A wait on the user swaps the mark's shape (envelope, bubble,
            shield) inside this same slot, which is a mark flip, not an element swap. */}
        {titleMark.shown && (
          <TitleRowActivityMark
            activityMark={titleMark.mark}
            toneClass={activityMarkTone}
            activityReason={titleMark.reason}
            isIdle={isIdle}
            isThinking={isThinking}
          />
        )}
        {/* The title truncates, so its tip is the whole title, as on the
            Monitor card. */}
        <Tooltip label={task.title}>
          <div className="text-sm text-fg font-medium truncate flex-1 min-w-0" data-testid="task-card-title">{task.title}</div>
        </Tooltip>
        {/* The right end reads #N, priority, globe (#1160): ordered by how often
            each is there. #N always, the priority when the task has one, the
            globe only while a Browser pane runs, so the globe keeps the corner.
            The priority sits in the title row on every card (#1146), so a card
            with no labels has no row for it. A card with none mounts no meter
            and reserves no slot, as hundreds of cards would each subscribe to
            the priority scale only to draw nothing. */}
        <DisplayIdBadge task={task} view={view} hidden={hideDisplayId} />
        {view.shownPriority !== 0 && <PriorityBadge priority={view.shownPriority} variant="inline" />}
        {/* Placement and treatment are documented on `BrowserAliveGlobe`. */}
        {view.browserAlive && <BrowserAliveGlobe testId="task-card-browser-alive" crash={view.browserCrash} />}
      </div>

      {/* The task's links (#1317, #1342): one order on every card, issue,
          artifacts, PR (why, design, result), each behind its own Cards
          switch. A missing kind leaves no gap, and the row is gone when none
          shows. Compact density hides it, as it hides everything under the
          title. */}
      {!isCompactDensity && (hasArtifacts || hasIssues || hasPullRequest) && (
        // Pills fill the row end to end with 6px gaps, at most two to a row,
        // each an equal share (#1342). With all three, the PR takes a second
        // row of its own. Each pill centers what fits and cuts at the right
        // what does not.
        <div
          className={`flex min-w-0 items-center gap-1.5 mt-1.5 ${prOnOwnRow ? 'flex-wrap' : ''}`}
          data-testid="task-card-links"
        >
          {hasIssues && (
            <IssueChip
              task={task}
              variant="card"
              onEdit={hideDisplayId ? undefined : () => openIssueLinksEditor(task.id)}
              testId="task-card-issues"
            />
          )}
          {/* Mounted only for a task that has artifacts: the chip subscribes
              to three stores for its link tip, and most cards have none. */}
          {hasArtifacts && <ArtifactsCardChip task={task} testId="task-card-artifacts" />}
          {hasPullRequest && task.pr_url && (
            <PrLink
              prUrl={task.pr_url}
              prNumber={task.pr_number}
              prState={task.pr_state}
              prMergeReadiness={task.pr_merge_readiness}
              taskId={task.id}
              variant="card"
              cardRow={prOnOwnRow ? 'full' : 'share'}
              testId="task-card-pr-link"
            />
          )}
        </div>
      )}

      {/* One tone for every line, the `text-fg-muted` the newest line already
          had. Nothing on this card gets brighter or dimmer than it is today;
          the well is what says the agent wrote this. The well and the excerpt
          sit 6px under the title or the link row, the gap the labels keep
          under them, so every gap under the title is one size (#1349);
          compact density keeps 4px, as its labels do. */}
      {isCompactDensity && displayState.kind === 'queued' ? (
        <QueuedCompactLine sessionId={view.sessionId} />
      ) : isCompactDensity && (displayState.kind === 'suspended' || displayState.kind === 'exited') && displayState.startBlockedReason ? (
        <StartBlockedCompactLine reason={displayState.startBlockedReason} />
      ) : shownTrail && trailMode ? (
        <div className={underTitleGapClass}>
          <CardMessageTrail entries={shownTrail} lines={excerptLines} mode={trailMode} lineClass="text-fg-muted" terminal />
        </div>
      ) : task.description ? (
        <div className={`text-xs text-fg-faint ${underTitleGapClass} ${EXCERPT_CLAMP_CLASS[excerptLines]}`} data-testid="task-card-description">{stripMarkdown(task.description)}</div>
      ) : null}

      <div className={underTitleGapClass}>
        <TaskPills labels={view.shownLabels} labelColors={view.labelColors} size="card" />
      </div>

      {!isCompactDensity && task.attachment_count > 0 && displayState.kind === 'none' && !idleFooter && (
        <div className="flex items-center gap-1.5 mt-2 pt-2 border-t border-edge">
          <Paperclip size={15} className="text-fg-faint" />
          <span className="text-xs text-fg-faint">{task.attachment_count}</span>
        </div>
      )}
    </>
  );
}

function TaskCardFooter({ view, idleFooter, divider }: { view: TaskCardViewModel; idleFooter?: React.ReactNode; divider: boolean }) {
  const { displayState, isResuming, isStartSlow, liveTelemetryUnsupported } = view;
  switch (displayState.kind) {
    case 'running': {
      // The spawn-time model seed below names a model before the shell has run
      // the agent's command, so a slow start would read as an agent at 0%.
      if (isStartSlow) return <PendingFooter state={isResuming ? 'resuming' : 'starting'} divider={divider} />;
      // Footer model label is the human name (e.g. "Opus 4.8"). We
      // deliberately do NOT fall back to the raw configured model id
      // (e.g. "claude-opus-4-8") - a user doesn't know what that means.
      // Until a name is known, show the loading spinner. The name (and
      // live context %) arrives from status.json once the CLI paints,
      // or - for a background (never-opened) session that never paints -
      // from the transcript-watch fallback (Claude's runtime.sessionHistory),
      // plus the spawn-time model seed as an immediate placeholder.
      const resolvedModelName = displayState.usage?.model.displayName || null;
      if (!resolvedModelName) {
        return <NoModelFooter liveTelemetryUnsupported={liveTelemetryUnsupported} resuming={isResuming} divider={divider} />;
      }
      // Always render the full bar layout (model + percent + track) once
      // the model name is known, so the card height is STABLE - the bar
      // does not mount in later and shove the card taller (the boot-window
      // jank). The bar sits at 0% until occupancy is known: a positive
      // contextWindowSize, or a percentage-only report (Cursor interactive
      // TUI, no window and no token counts). It animates to the real value
      // when telemetry fills in. An over-budget window (usedTokens > window,
      // only reachable via Claude's authoritative status.json replace path)
      // forces the percent to a full 100 rather than hiding the bar. The
      // label is never > 100% because of this clamp, not because of the
      // render gate.
      const usage = displayState.usage;
      const occupancyKnown = !!usage && isContextOccupancyKnown(
        usage.contextWindow.contextWindowSize,
        usage.contextWindow.usedTokens,
        usage.contextWindow.usedPercentage ?? 0,
      );
      const pct = usage
        ? contextWindowDisplayPercent(
            usage.contextWindow.contextWindowSize,
            usage.contextWindow.usedTokens,
            usage.contextWindow.usedPercentage ?? 0,
          )
        : 0;
      // Shared with the Agent Monitor's card so the two footers cannot drift.
      return (
        <ContextUsageFooter
          modelName={resolvedModelName}
          percent={pct}
          occupancyKnown={occupancyKnown}
          divider={divider}
        />
      );
    }
    case 'preparing':
    case 'initializing':
      return (
        <CardStatusBar testId="status-bar" tip={displayState.label} divider={divider}>
          <LoaderCircle size={12} className="animate-spin shrink-0" />
          <span className="truncate">{displayState.label}</span>
        </CardStatusBar>
      );
    case 'queued':
      return <PendingFooter state="queued" divider={divider} sessionId={view.sessionId} />;
    case 'suspended':
      return (
        <PendingFooter
          state="paused"
          divider={divider}
          startBlockedReason={displayState.startBlockedReason}
          suspendedBy={displayState.suspendedBy}
        />
      );
    case 'exited':
      if (displayState.startBlockedReason) return <StartBlockedFooter reason={displayState.startBlockedReason} divider={divider} />;
      return idleFooter ? <>{idleFooter}</> : null;
    case 'none':
    default:
      return idleFooter ? <>{idleFooter}</> : null;
  }
}

/**
 * The Done column's compact card content (the completed list), inside the
 * host's root. Its title row is the full card's row (#1158): the title takes
 * the width, and #N and the priority sit at the right edge (#1160). It holds no
 * control: Delete is in the card's menu, which Shift+F10 and the Menu key
 * also open.
 */
export function TaskCardCompactBody({ task, view }: { task: Task; view: TaskCardViewModel }) {
  const { shownTrail, trailMode } = view;
  return (
    <>
      <div className="flex items-center gap-1.5">
        <Tooltip label={task.title}>
          <span className="text-sm text-fg-tertiary truncate flex-1 min-w-0" data-testid="compact-title">{task.title}</span>
        </Tooltip>
        <DisplayIdBadge task={task} view={view} />
        {view.shownPriority !== 0 && <PriorityBadge priority={view.shownPriority} variant="inline" />}
      </div>
      {/* This card is dimmer overall, so its trail keeps the `text-fg-faint`
          one step above its `text-fg-disabled` description rather than the
          full card's muted tone. The well is the same either way. It marks
          agent output, and that does not get quieter because the card is.
          This path is the Done column's completed list (`DoneSwimlane`), the
          only caller that passes `compact`. It is reached only by a RUNNING
          session, and moving a task into Done suspends its agent, so in
          practice this branch draws during the move and not after it. Kept
          rather than deleted because "in practice" is not "never". The
          suspend is asynchronous, and a card that rendered a bare trail
          during that window would be the exact mismatch this change removes. */}
      {shownTrail && trailMode ? (
        <div className="mt-0.5">
          <CardMessageTrail entries={shownTrail} lines={1} mode={trailMode} lineClass="text-fg-faint" terminal />
        </div>
      ) : task.description ? (
        <div className="mt-0.5">
          <span className="text-xs text-fg-disabled truncate block" data-testid="task-card-description">{stripMarkdown(task.description)}</span>
        </div>
      ) : null}
      <div className="mt-1">
        <TaskPills labels={view.shownLabels} labelColors={view.labelColors} size="card" />
      </div>
      {task.archived_at && (
        <div className="mt-0.5">
          <span className="text-xs text-fg-disabled">
            {view.archivedRelativeTime}
          </span>
        </div>
      )}
    </>
  );
}
