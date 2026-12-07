import React from 'react';
import { LoaderCircle, Minus, Square, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { CountBadge } from '../CountBadge';
import { selectCommandTerminalSummary, type CommandTerminalTone } from '../../stores/session-store/transient-session-slice';
import { CommandTerminalIcon } from '../command-bar/CommandTerminalIcon';
import { commandTerminalSummaryLabel } from '../sidebar/project-sidebar/command-terminal-summary-label';
import { IconSlot } from '../IconSlot';
import { isWorktreePath } from '../../../shared/git-utils';
import { BrandMark } from '../BrandMark';
import { Tooltip } from '../Tooltip';
import { TitleBarBoardPrompts } from './TitleBarBoardPrompts';

const isMac = window.electronAPI.platform === 'darwin';

interface TitleBarProps {
  /** Toggles the Command Terminal layer: opens it when closed, hides it when open. */
  onQuickSession?: () => void;
  commandBarOpen?: boolean;
  /**
   * Whether the bar shows what belongs to the open project: its name and the
   * Command Terminal controls. Off on pages that span projects, including
   * Workflows, Usage, the Graph and the Monitor.
   */
  showProjectContext?: boolean;
  onBoardPrompt: (projectId: string, promptId: string) => void;
  pendingBoardPromptId?: string;
}

/**
 * The pill's edge and ground per aggregate tone. The state's colour is in the
 * glyph and the count; the pill itself takes only a faint tint and a soft edge
 * of it, and the name stays neutral, so the title bar's one control does not
 * become the window's focal point. Every class is a complete literal.
 */
const PILL_TONE_CLASS: Record<CommandTerminalTone, string> = {
  // Half the fill the open pill rests on, so a hovered pill never reads as open.
  rest: 'border-edge hover:bg-surface-hover/50',
  thinking: 'border-active/30 bg-active/[0.07] hover:bg-active/[0.12]',
  idle: 'border-attention/30 bg-attention/[0.07] hover:bg-attention/[0.12]',
};

/** The count badge's tone: the state's colour, or a quiet grey at rest. */
const COUNT_TONE_CLASS: Record<CommandTerminalTone, string> = {
  rest: 'text-fg-tertiary',
  thinking: 'text-active',
  idle: 'text-attention',
};

export function TitleBar({
  onQuickSession,
  commandBarOpen,
  showProjectContext = true,
  onBoardPrompt,
  pendingBoardPromptId,
}: TitleBarProps) {
  const { t } = useLingui();
  const currentProject = useProjectStore((s) => s.currentProject);
  const commandBarOpening = useSessionStore((s) => s.commandBarOpening);

  // Aggregate activity and count across THIS project's Command Terminal sessions.
  // The shared selector is the one each project row uses, so the title bar and the
  // project panel can never disagree. It returns a fresh object whenever a terminal
  // runs, so it is compared shallowly: one pass over the sessions per store
  // update, and a re-render only when the tone or the count changes.
  const currentProjectId = currentProject?.id ?? null;
  const { tone: terminalTone, count: terminalCount } = useSessionStore(
    useShallow((state) => selectCommandTerminalSummary(state.sessions, state.sessionActivity, currentProjectId)),
  );

  const isWorktree = currentProject?.path ? isWorktreePath(currentProject.path) : false;
  // The project the bar speaks for: none on a page that spans projects.
  const contextProject = showProjectContext ? currentProject : null;
  const showTerminalToggle = contextProject !== null && onQuickSession !== undefined;

  // The pill shows its name, so its tip never repeats it (`one-tooltip.md`): it
  // says what the terminals are doing, or what the next press does.
  const terminalTip = commandBarOpening
    ? t`Resuming terminals...`
    : commandBarOpen
      ? t`Hide Command Terminal`
      : terminalCount > 0
        ? commandTerminalSummaryLabel(terminalCount, terminalTone)
        : t`No terminals running`;

  return (
    // The title bar carries no `data-dismiss-layer`, and neither does AppLayout's root
    // above it, so a click here resolves to no light-dismiss scope and closes nothing.
    // That is the right outcome for an independent reason: this is the OS window-drag
    // region (`-webkit-app-region: drag`), so the OS swallows clicks here to move the
    // window before the renderer ever sees them. A click cannot dismiss either way. The
    // interactive children opt out of the drag region and are <button>s, which the
    // denylist excludes, so they still act on the first click.
    <div className={`@container/title-bar relative h-10 bg-surface border-b border-edge flex items-center select-none flex-shrink-0 ${isMac ? 'pl-20 pr-3' : 'px-3'}`}
         style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
      {/* Branding -- logo + app name */}
      <div className="flex items-center gap-1.5 flex-shrink-0">
        <BrandMark className="w-5 h-5 text-fg-secondary" />
        {/* i18n-ok: the product name alone */}
        <span className="text-sm font-semibold text-fg-secondary">
          Kangentic
          {/*
            Dev-only marker so a `npm start` window is distinguishable from a packaged build
            when both are open. Nested INSIDE the wordmark span rather than beside it, so it
            inherits the wordmark's size/weight/tone and is separated by exactly one space
            instead of the parent flex row's gap. Built out of prod by __KANGENTIC_DEV__, the
            same gate the preview pill below uses, so nothing ships in a packaged build. A
            preview window is a dev window, so it gets this too, on top of its pill.
          */}
          {__KANGENTIC_DEV__ && <span data-testid="titlebar-dev-badge">{' '}<Trans>(dev)</Trans></span>}
        </span>
        {/*
          Dev-only (preview): the original task's `#<id> - <title>` label after the
          wordmark, in a muted pill (raised surface + edge border) so it stands out without
          the low-contrast of a colored fill, so each preview window is identifiable when
          several are open ("Project N" still tells the two clones apart). Main composes
          the label and reuses the identical string as the OS window title, so the pill and
          the taskbar thumbnail cannot drift. Shown in full (no truncation, by request).
          Surface/edge/fg tokens re-color across all themes. Built out of prod by
          __KANGENTIC_DEV__; previewTaskTitle is non-null only in `/preview`, so its
          truthiness gates the render.
        */}
        {__KANGENTIC_DEV__ && window.electronAPI.dev?.previewTaskTitle && (
          <Tooltip label={window.electronAPI.dev.previewTaskTitle}>
            <span
              className="ml-1 px-2.5 py-0.5 rounded-full bg-surface-raised border border-edge text-fg-secondary text-sm font-semibold whitespace-nowrap"
            >
              {window.electronAPI.dev.previewTaskTitle}
            </span>
          </Tooltip>
        )}
      </div>

      {/*
        Centered project name, IN FLOW, and doubling as the spacer that pushes the
        right-aligned controls to the edge.

        It used to be `absolute inset-0 ... max-w-[50%]`, which truncated it against
        half the WINDOW rather than against the space actually left between the two
        clusters. Being absolute it also could not push anything and painted OVER the
        controls, so a long name ran across them at a narrow window. As a flex child
        with `min-w-0` it simply truncates earlier, and overlap becomes structurally
        impossible.

        `flex-1 min-w-0` keeps this the element that gives, so the branding on the
        left and the controls on the right are never pushed. The row itself stays
        the OS drag region (`WebkitAppRegion: 'drag'` on the parent) and this
        element adds no `no-drag`, so the newly in-flow middle of the title bar is
        still draggable; the button cluster keeps its own `no-drag` opt-out.
      */}
      <div className="flex-1 min-w-0 flex items-center justify-center gap-2 px-3">
        {contextProject && (
          <div className="min-w-0 flex items-center gap-2" data-testid="titlebar-project-name">
            <Tooltip label={contextProject.name}>
              <span className="text-base font-semibold text-fg truncate">
                {contextProject.name}
              </span>
            </Tooltip>
            {isWorktree && (
              <span className="text-xs text-amber-500/70 flex-shrink-0"><Trans>(worktree)</Trans></span>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1" data-testid="titlebar-actions" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {contextProject && (
          <TitleBarBoardPrompts
            key={`${contextProject.id}:${contextProject.path}`}
            projectId={contextProject.id}
            projectPath={contextProject.path}
            pendingPromptId={pendingBoardPromptId}
            onLaunch={onBoardPrompt}
          />
        )}
        {showTerminalToggle && (
          <Tooltip
            label={terminalTip}
            keys={commandBarOpen || commandBarOpening ? undefined : 'commandBar.toggle'}
          >
            <button
              onClick={onQuickSession}
              // `pr-3.5` keeps the name clear of the badge on the corner, and `mr-2`
              // keeps the badge clear of what follows the pill.
              className={`relative flex items-center gap-1.5 rounded-full border py-1 pl-2 pr-3.5 mr-2 text-xs font-medium transition-colors ${
                commandBarOpen
                  ? 'border-edge bg-surface-hover text-fg'
                  : `${PILL_TONE_CLASS[terminalTone]} text-fg-muted hover:text-fg`
              }`}
              aria-label={commandBarOpen ? t`Hide Command Terminal` : t`Command Terminal`}
              aria-busy={commandBarOpening}
              data-testid="quick-session-button"
              data-activity={terminalTone}
              data-count={terminalCount}
            >
              {/* The activity color lives IN the glyph (stroke color = aggregate
                  activity). The spinner is a press's answer while the panel waits
                  for main to bring terminals back after a restart; the slot keeps
                  a click that lands as the glyph swaps. 16 is the control floor
                  (`activity-marks.md`), the size that fits the pill's one line. */}
              <IconSlot size={16}>
                {commandBarOpening
                  ? <LoaderCircle size={14} className="animate-spin" data-testid="quick-session-opening" />
                  : <CommandTerminalIcon tone={terminalTone} size={16} />}
              </IconSlot>
              <span className="whitespace-nowrap"><Trans>Command Terminal</Trans></span>
              {terminalCount > 0 && (
                // How many terminals run in this project, in the tone of the most
                // urgent one. An OUTLINED badge, not the rail's solid one, which
                // means unread. It sits round the curve of the pill's end: 3px
                // above the pill and off its side, so it clears the window's top
                // edge, and `ring-surface` cuts the pill's edge under it. 16px
                // with a full-strength ring: at 14px and 60% it was hard to
                // make out. Decorative: the tip says the count in words.
                <span
                  className="absolute -top-[4px] -right-[8px] flex pointer-events-none"
                  aria-hidden="true"
                  data-testid="quick-session-count"
                >
                  <CountBadge
                    count={terminalCount}
                    variant="outline"
                    size="sm"
                    className={`ring-2 ring-surface ${COUNT_TONE_CLASS[terminalTone]}`}
                  />
                </span>
              )}
            </button>
          </Tooltip>
        )}
        {!isMac && (
          // `contents` keeps the three buttons and their divider direct flex items of the row;
          // the wrapper exists only to give the cluster one selector.
          <div className="contents" data-testid="window-controls">
            {/* Divides the toggle from the window buttons, so it goes with the toggle. */}
            {showTerminalToggle && <div className="w-px h-4 bg-edge mx-1" />}
            <Tooltip label={t`Minimize`}>
              <button
                onClick={() => window.electronAPI.window.minimize()}
                className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
                aria-label={t`Minimize`}
              >
                <Minus size={16} />
              </button>
            </Tooltip>
            <Tooltip label={t`Maximize`}>
              <button
                onClick={() => window.electronAPI.window.maximize()}
                className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
                aria-label={t`Maximize`}
              >
                <Square size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t`Close`}>
              <button
                onClick={() => window.electronAPI.window.close()}
                className="p-1.5 hover:bg-red-600 rounded text-fg-muted hover:text-white transition-colors"
                aria-label={t`Close`}
              >
                <X size={16} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    </div>
  );
}
