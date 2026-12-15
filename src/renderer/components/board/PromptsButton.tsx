import { useCallback, useId, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, Feather, LoaderCircle } from 'lucide-react';
import { useProjectStore } from '../../stores/project-store';
import { IconSlot } from '../IconSlot';
import { Tooltip } from '../Tooltip';
import { PromptsPopover } from './PromptsMenu';
import type { ToolbarControlCollapse } from './toolbar-collapse';

interface PromptsButtonProps {
  collapse: ToolbarControlCollapse;
  /** True while the collapse step hides the label, so the tip names the button. */
  labelHidden: boolean;
  /** The prompt whose Command Terminal is starting, if any. */
  pendingPromptId?: string;
  onLaunch: (projectId: string, promptId: string) => void;
}

/**
 * The board toolbar's Prompts menu: each saved prompt, and a pick starts it in a
 * new Command Terminal. It is the row's last control on both views, beside the
 * Command Terminal button.
 */
export function PromptsButton({ collapse, labelHidden, pendingPromptId, onLaunch }: PromptsButtonProps) {
  const { t } = useLingui();
  const projectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const projectPath = useProjectStore((state) => state.currentProject?.path ?? null);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const buttonLabel = t`Prompts`;

  const close = useCallback((refocusTrigger: boolean) => {
    setOpen(false);
    if (refocusTrigger) triggerRef.current?.focus();
  }, []);

  const launch = (promptId: string): void => {
    if (pendingPromptId || !projectId) return;
    close(true);
    onLaunch(projectId, promptId);
  };

  return (
    <>
      <Tooltip label={labelHidden ? buttonLabel : ''} enabled={!open}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={buttonLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-busy={pendingPromptId !== undefined}
          className={`flex items-center py-1.5 text-sm border rounded text-fg-muted hover:text-fg border-edge/50 hover:bg-surface-hover/40 transition-colors whitespace-nowrap ${collapse.button}`}
          data-testid="board-prompts-picker"
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <IconSlot size={14}>
            {pendingPromptId ? <LoaderCircle size={14} className="animate-spin" /> : <Feather size={14} />}
          </IconSlot>
          <span className={collapse.label}><Trans>Prompts</Trans></span>
          <ChevronDown size={12} className="shrink-0" />
        </button>
      </Tooltip>
      <PromptsPopover
        open={open}
        onClose={close}
        triggerRef={triggerRef}
        menuId={menuId}
        projectPath={projectPath}
        pendingPromptId={pendingPromptId}
        onPick={launch}
        testId="board-prompts-menu"
        optionTestIdPrefix="board-prompt-option"
      />
    </>
  );
}
