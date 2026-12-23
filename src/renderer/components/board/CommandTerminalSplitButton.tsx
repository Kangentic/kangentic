import { CommandTerminalButton } from './CommandTerminalButton';
import { PromptsButton } from './PromptsButton';
import type { ToolbarCollapseClasses } from './toolbar-collapse';

interface CommandTerminalSplitButtonProps {
  collapse: ToolbarCollapseClasses;
  /** True while the collapse step hides the button's word, so its tip names it. */
  labelHidden: boolean;
  /** Whether the Command Terminal panel is showing. */
  panelOpen: boolean;
  /** Opens the panel, or hides it. It never starts a terminal. */
  onToggle: () => void;
  /** Starts a saved prompt in a new Command Terminal. */
  onLaunchPrompt: (projectId: string, promptId: string) => void;
}

/**
 * The toolbar's Command Terminal control, at the row's right end on the board and
 * the backlog: one outline around two buttons. The wide half shows the panel, and
 * the chevron opens the saved prompts, each of which starts a terminal (#1523).
 *
 * The outline has no `overflow-hidden`, which would cut off a half's focus ring, so
 * each half rounds its own outer corners.
 */
export function CommandTerminalSplitButton({
  collapse, labelHidden, panelOpen, onToggle, onLaunchPrompt,
}: CommandTerminalSplitButtonProps) {
  return (
    <div
      className="flex h-[34px] shrink-0 items-stretch rounded border border-edge/50"
      data-testid="board-command-terminal-group"
    >
      <CommandTerminalButton
        collapse={collapse.commandTerminalControl}
        labelHidden={labelHidden}
        panelOpen={panelOpen}
        onToggle={onToggle}
      />
      <PromptsButton collapseClassName={collapse.promptsChevron} onLaunch={onLaunchPrompt} />
    </div>
  );
}
