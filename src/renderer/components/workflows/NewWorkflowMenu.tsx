/**
 * New workflow on the Workflows page: a primary button whose menu asks for the
 * project the workflow agent starts in. The page sits above every board, so no
 * project is "open" here and the menu names them all, most recently used first.
 * A pick creates the workflow there and opens it on the page.
 *
 * A choice-presenting popover, so it portals out of the page
 * (`.claude/rules/popover-escapes-clipping.md`).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Info, Plus } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { OverlayPopover } from '../OverlayPopover';
import { Tooltip } from '../Tooltip';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { useProjectStore } from '../../stores/project-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';

interface NewWorkflowMenuProps {
  /** The trigger's look: the toolbar's primary button, or the empty state's larger one. */
  variant: 'toolbar' | 'empty';
}

export function NewWorkflowMenu({ variant }: NewWorkflowMenuProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(triggerRef, menuRef, open, {
    mode: 'dropdown',
    strategy: 'fixed',
    preferVertical: 'below',
  });
  const projects = useProjectStore((state) => state.projects);
  const ordered = useMemo(
    () => [...projects].sort((left, right) => right.last_opened.localeCompare(left.last_opened)),
    [projects],
  );

  useEffect(() => {
    if (!open) return;
    // Both refs: the menu is portaled out of the trigger's subtree.
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    // An open menu consumes its own Escape, so the page under it stays.
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [open]);

  const create = async (projectId: string): Promise<void> => {
    setOpen(false);
    const created = await useWorkflowStore.getState().createWorkflow(projectId, null);
    if (created) useWorkflowsPageStore.getState().openWorkflow(projectId, created.id);
  };

  const triggerClass = variant === 'toolbar'
    ? 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded px-3 text-sm font-medium whitespace-nowrap bg-accent-emphasis text-accent-on hover:bg-accent'
    : 'mt-[18px] inline-flex h-9 items-center gap-1.5 rounded px-4 text-sm font-medium bg-accent-emphasis text-accent-on hover:bg-accent';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={triggerClass}
        data-testid={variant === 'toolbar' ? 'workflows-new' : 'workflows-create-first'}
      >
        <Plus size={variant === 'toolbar' ? 14 : 15} className="shrink-0" />
        {variant === 'toolbar' ? <Trans>New workflow</Trans> : <Trans>Create your first workflow</Trans>}
      </button>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom right' : 'top right'}
        className="fixed z-[2147483646] flex w-64 max-h-[min(24rem,var(--popover-available-height,24rem))] flex-col overflow-hidden rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl"
        data-testid="workflows-new-menu"
      >
        <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-1 text-xs font-semibold text-fg-muted">
          <span><Trans>Pick a project</Trans></span>
          <Tooltip label={t`The workflow agent starts in this project. Tasks it creates can span multiple projects.`}>
            <span
              tabIndex={0}
              aria-label={t`About the project`}
              className="inline-flex text-fg-faint outline-none focus-visible:text-fg"
              data-testid="workflows-new-menu-info"
            >
              <Info size={12} />
            </span>
          </Tooltip>
        </div>
        <div role="menu" aria-label={t`Pick a project`} className="min-h-0 flex-1 overflow-y-auto">
          {ordered.map((project) => (
            <button
              key={project.id}
              type="button"
              role="menuitem"
              onClick={() => { void create(project.id); }}
              className="flex w-full items-center px-3 py-1.5 text-left text-sm text-fg hover:bg-surface-hover focus:bg-surface-hover focus:outline-none"
              data-testid="workflows-new-menu-project"
              data-project-id={project.id}
            >
              <span className="min-w-0 truncate">{project.name}</span>
            </button>
          ))}
        </div>
      </OverlayPopover>
    </>
  );
}
