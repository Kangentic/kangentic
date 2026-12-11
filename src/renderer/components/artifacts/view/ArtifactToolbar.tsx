import { LineSquiggle, SquareMousePointer, type LucideIcon } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import type { ViewerTool } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { nextArtifactTool } from './artifact-tool-choice';

interface ArtifactToolbarProps {
  tool: ViewerTool;
  onTool: (tool: ViewerTool) => void;
}

/**
 * Draw and Select on an open canvas (#1370 [79], [80], [83]), at the bottom left, level with the
 * zoom control and drawn like it. Draw: a drag draws from anywhere. Select: a click picks one
 * element. Pressing the lit one turns it off, and a drag then moves the canvas.
 */
export function ArtifactToolbar({ tool, onTool }: ArtifactToolbarProps) {
  const { t } = useLingui();
  const offTip = t`Turn off to drag the canvas`;
  const button = (pressed: Exclude<ViewerTool, 'none'>, Icon: LucideIcon, word: string, testId: string) => {
    const lit = tool === pressed;
    return (
      // A lit button's tip says what pressing it again does. An unlit one shows its word, so it has none.
      <Tooltip label={lit ? offTip : ''}>
        <button
          type="button"
          // A click leaves the keyboard where it was, so the canvas keeps its keys.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onTool(nextArtifactTool(tool, pressed))}
          aria-pressed={lit}
          className={`flex h-8 items-center gap-1.5 px-[11px] text-xs outline-none transition-colors ${
            lit ? 'bg-surface-hover text-fg' : 'text-fg-muted hover:bg-surface-hover/50 hover:text-fg-tertiary focus-visible:bg-surface-hover/50'
          }`}
          data-testid={testId}
        >
          <Icon size={14} aria-hidden="true" />
          {word}
        </button>
      </Tooltip>
    );
  };
  return (
    <div
      role="group"
      aria-label={t`Canvas tools`}
      className="pointer-events-auto flex w-fit items-stretch justify-self-start overflow-hidden rounded-lg border border-edge bg-surface-raised shadow-lg has-[:focus-visible]:border-accent"
      data-testid="artifact-tools"
    >
      {button('draw', LineSquiggle, t({ message: 'Draw', context: 'canvas tool' }), 'artifact-tool-draw')}
      <span className="w-px bg-edge" aria-hidden="true" />
      {button('select', SquareMousePointer, t({ message: 'Select', context: 'canvas tool' }), 'artifact-tool-select')}
    </div>
  );
}
