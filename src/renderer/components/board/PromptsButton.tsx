import { useCallback, useId, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown } from 'lucide-react';
import { useProjectStore } from '../../stores/project-store';
import { Tooltip } from '../Tooltip';
import { PromptsPopover } from './PromptsMenu';

interface PromptsButtonProps {
  /** The chevron's width at each collapse step. */
  collapseClassName: string;
  onLaunch: (projectId: string, promptId: string) => void;
}

/**
 * The chevron half of the toolbar's Command Terminal control
 * (`CommandTerminalSplitButton`): the saved prompts, and a pick starts one in a new
 * Command Terminal. The chevron says nothing about what it opens, so its tip names
 * the menu and the menu names itself in a heading.
 */
export function PromptsButton({ collapseClassName, onLaunch }: PromptsButtonProps) {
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
    if (!projectId) return;
    close(true);
    onLaunch(projectId, promptId);
  };

  return (
    <>
      <Tooltip label={buttonLabel} enabled={!open}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={buttonLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          className={`flex items-center justify-center rounded-r-[3px] border-l border-edge/50 text-fg-muted hover:text-fg hover:bg-surface-hover/40 aria-expanded:text-fg aria-expanded:bg-surface-hover/40 transition-colors ${collapseClassName}`}
          data-testid="board-prompts-picker"
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <ChevronDown size={12} className="shrink-0" />
        </button>
      </Tooltip>
      <PromptsPopover
        open={open}
        onClose={close}
        triggerRef={triggerRef}
        menuId={menuId}
        projectPath={projectPath}
        showHeading
        onPick={launch}
        testId="board-prompts-menu"
        optionTestIdPrefix="board-prompt-option"
      />
    </>
  );
}
