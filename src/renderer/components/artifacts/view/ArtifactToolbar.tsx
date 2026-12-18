import { LineSquiggle, SquareMousePointer, type LucideIcon } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import type { ViewerPressedTool, ViewerTool } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { ARTIFACT_TOOL_KEYS, nextArtifactTool } from './artifact-tool-choice';
import { FLOAT_SURFACE_CLASS } from './floating-pill-classes';

interface ArtifactToolbarProps {
  tool: ViewerTool;
  onTool: (tool: ViewerTool) => void;
}

/**
 * Draw and Select on an open canvas (#1370 [79], [80], [83]), at the bottom left, level with the
 * zoom control and drawn like it. Draw: a drag draws from anywhere. Select: a click picks one
 * element, and a drag from anywhere boxes what it holds. Pressing the lit one turns it off, and a
 * drag then moves the canvas. Each button's icon and word say what it does, so its tip only teaches its key.
 */
export function ArtifactToolbar({ tool, onTool }: ArtifactToolbarProps) {
  const { t } = useLingui();
  const hotkeyTip = t`Hotkey`;
  const button = (pressed: ViewerPressedTool, Icon: LucideIcon, word: string, testId: string) => {
    const lit = tool === pressed;
    return (
      <Tooltip label={hotkeyTip} keys={ARTIFACT_TOOL_KEYS[pressed]}>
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
      className={`pointer-events-auto flex w-fit items-stretch justify-self-start overflow-hidden rounded-lg border border-transparent ${FLOAT_SURFACE_CLASS} has-[:focus-visible]:border-accent`}
      data-testid="artifact-tools"
    >
      {button('draw', LineSquiggle, t({ message: 'Draw', context: 'canvas tool' }), 'artifact-tool-draw')}
      <span className="w-px bg-edge" aria-hidden="true" />
      {button('select', SquareMousePointer, t({ message: 'Select', context: 'canvas tool' }), 'artifact-tool-select')}
    </div>
  );
}
