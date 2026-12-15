import { Trans, useLingui } from '@lingui/react/macro';
import { CommandTerminalControlMark, useCommandTerminalControl } from '../command-bar/useCommandTerminalControl';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import type { CommandTerminalTone } from '../../stores/session-store/transient-session-slice';
import type { ToolbarControlCollapse } from './toolbar-collapse';

/** The count badge's tone: the state's color, or a quiet grey at rest. */
const COUNT_TONE_CLASS: Record<CommandTerminalTone, string> = {
  rest: 'text-fg-tertiary',
  thinking: 'text-active',
  idle: 'text-attention',
};

interface CommandTerminalButtonProps {
  collapse: ToolbarControlCollapse;
  /** True while the collapse step hides the label, so the tip names the button. */
  labelHidden: boolean;
  /** Whether the Command Terminal panel is showing. */
  panelOpen: boolean;
  /** Opens the panel, or hides it. It never starts a terminal. */
  onToggle: () => void;
}

/**
 * The toolbar's Command Terminal button, beside Prompts at the row's right end on
 * the board and the backlog. The state's color is in the glyph and the count, and
 * the name stays neutral, so the button reads as one of the row's controls.
 *
 * The panel covers the toolbar, so the one-click way to hide it is the app rail's
 * Terminal item. That item also stands in for this button on the rail's pages,
 * and once the row runs out of room (`toolbar-collapse.ts`, step 4).
 */
export function CommandTerminalButton({ collapse, labelHidden, panelOpen, onToggle }: CommandTerminalButtonProps) {
  const { t } = useLingui();
  const control = useCommandTerminalControl(panelOpen);
  const name = t`Command Terminal`;
  return (
    // While the name shows, the tip never repeats it (`one-tooltip.md`): it says
    // what the terminals are doing, or what the next press does.
    <Tooltip
      label={labelHidden ? name : control.tip}
      detail={labelHidden ? control.tip : undefined}
      keys={control.keys}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-label={name}
        aria-busy={control.opening}
        className={`relative flex items-center gap-1.5 py-1.5 text-sm border rounded text-fg-muted hover:text-fg border-edge/50 hover:bg-surface-hover/40 transition-colors whitespace-nowrap ${collapse.button}`}
        data-testid="board-command-terminal"
        data-activity={control.tone}
        data-count={control.count}
      >
        <CommandTerminalControlMark control={control} size={16} testIdPrefix="board-command-terminal" />
        <span className={collapse.label}><Trans>Command Terminal</Trans></span>
        {control.count > 0 && (
          // How many terminals run in this project, in the tone of the most urgent
          // one. An OUTLINED badge, not the rail's solid one, which means unread.
          // `ring-surface` cuts the button's edge under it. It is placed on the
          // corner, so a count arriving moves nothing. Decorative: the tip says it
          // in words.
          <span
            className="absolute -top-[4px] -right-[8px] flex pointer-events-none"
            aria-hidden="true"
            data-testid="board-command-terminal-count"
          >
            <CountBadge
              count={control.count}
              variant="outline"
              size="sm"
              className={`ring-2 ring-surface ${COUNT_TONE_CLASS[control.tone]}`}
            />
          </span>
        )}
      </button>
    </Tooltip>
  );
}
