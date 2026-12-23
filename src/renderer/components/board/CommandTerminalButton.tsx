import { Trans, useLingui } from '@lingui/react/macro';
import { CommandTerminalControlMark, useCommandTerminalControl } from '../command-bar/useCommandTerminalControl';
import { Tooltip } from '../Tooltip';
import type { ToolbarControlCollapse } from './toolbar-collapse';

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
 * The wide half of the toolbar's Command Terminal control
 * (`CommandTerminalSplitButton`). The state's color is in the glyph alone and the
 * name stays neutral, so the button reads as one of the row's controls. How many
 * terminals run is in the tip and on the project's sidebar row, not on the button.
 *
 * The panel covers the toolbar, so the one-click way to hide it is the app rail's
 * Terminal item. That item also stands in for this button on the rail's pages.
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
        className={`flex items-center gap-1.5 rounded-l-[3px] text-sm text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors whitespace-nowrap ${collapse.button}`}
        data-testid="board-command-terminal"
        data-activity={control.tone}
        data-count={control.count}
      >
        <CommandTerminalControlMark control={control} size={16} testIdPrefix="board-command-terminal" />
        <span className={collapse.label}><Trans>Command Terminal</Trans></span>
      </button>
    </Tooltip>
  );
}
