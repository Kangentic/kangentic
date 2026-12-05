/**
 * A Projects picker: one row that opens a searchable checklist of projects. The
 * Knowledge Graph's Filter card scopes its map with it, and the Workflows page's
 * list filters its rows with it.
 *
 * ONE ROW, however many projects there are. An inline list was the Knowledge
 * Graph's first design and it stopped working at a real machine's count.
 *
 * The selection is never empty. None returns to the open project alone (or the
 * first selectable one with no project open), and the last checked project
 * cannot be unchecked.
 *
 * A choice-presenting popover, so it portals out of whatever scrolls around it
 * (`.claude/rules/popover-escapes-clipping.md`).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { OverlayPopover } from './OverlayPopover';
import { Tooltip } from './Tooltip';
import { usePopoverPosition } from '../hooks/usePopoverPosition';

export interface ProjectsPickerItem {
  id: string;
  name: string;
  /** Most recent work, for the order. */
  lastActivityMs?: number | null;
  /** The number the row shows at its right edge, if any. */
  count?: number;
  /** What the count means, on hover. */
  countTip?: string;
}

export interface ProjectsPickerProps {
  projects: ReadonlyArray<ProjectsPickerItem>;
  openProjectId: string | null;
  /** The projects selected now. */
  selectedIds: ReadonlyArray<string>;
  onChange: (projectIds: string[]) => void;
  /** Whether a project can be picked at all. Unselectable ones list apart, under `unselectableLabel`. */
  isSelectable?: (project: ProjectsPickerItem) => boolean;
  unselectableLabel?: string;
  unselectableTip?: string;
  /** Selected projects still on their way, which say `pendingLabel` on their row. */
  pendingIds?: ReadonlyArray<string>;
  pendingLabel?: string;
  /** Prefix for every test id: `<prefix>`, `<prefix>-menu`, `<prefix>-row`... */
  testIdPrefix: string;
  /** The trigger's width classes. Full width by default, as a card row is. */
  triggerClassName?: string;
}

/** The open project first, then by most recent work, then by name. */
export function orderProjects<Item extends ProjectsPickerItem>(
  projects: ReadonlyArray<Item>,
  openProjectId: string | null,
): Item[] {
  return [...projects].sort((left, right) => {
    if (left.id === openProjectId) return -1;
    if (right.id === openProjectId) return 1;
    const byRecency = (right.lastActivityMs ?? 0) - (left.lastActivityMs ?? 0);
    return byRecency !== 0 ? byRecency : left.name.localeCompare(right.name);
  });
}

/** What the row says about the selection: the project, "3 projects", or "All projects". */
export function scopeLabel(
  selectedIds: ReadonlyArray<string>,
  selectable: ReadonlyArray<ProjectsPickerItem>,
): string {
  if (selectedIds.length === 1) return selectable.find((project) => project.id === selectedIds[0])?.name ?? i18n._(msg`1 project`);
  if (selectable.length > 1 && selectable.every((project) => selectedIds.includes(project.id))) return i18n._(msg`All projects`);
  const selectedCount = selectedIds.length;
  return plural(selectedCount, { one: '# project', other: '# projects' });
}

const ALWAYS_SELECTABLE = (): boolean => true;

export function ProjectsPicker({
  projects,
  openProjectId,
  selectedIds,
  onChange,
  isSelectable = ALWAYS_SELECTABLE,
  unselectableLabel,
  unselectableTip,
  pendingIds,
  pendingLabel,
  testIdPrefix,
  triggerClassName = 'w-full',
}: ProjectsPickerProps) {
  const { t } = useLingui();
  const [open, setOpenState] = useState(false);
  const [query, setQuery] = useState('');
  // The search clears as the menu closes, so the next open lists every project.
  const setOpen = (next: boolean): void => {
    setOpenState(next);
    if (!next) setQuery('');
  };
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const { style } = usePopoverPosition(triggerRef, menuRef, open, { mode: 'dropdown', strategy: 'fixed' });

  const ordered = useMemo(() => orderProjects(projects, openProjectId), [projects, openProjectId]);
  const selectable = useMemo(() => ordered.filter((project) => isSelectable(project)), [ordered, isSelectable]);
  const unselectable = useMemo(() => ordered.filter((project) => !isSelectable(project)), [ordered, isSelectable]);
  const matches = (project: ProjectsPickerItem): boolean =>
    project.name.toLowerCase().includes(query.trim().toLowerCase());
  const selected = new Set(selectedIds);

  // Outside click checks BOTH refs: the menu is portaled out of the trigger's
  // subtree, so a click inside it would otherwise read as outside.
  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePress = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpenState(false);
      setQuery('');
    };
    // Escape closes the picker, not the page under it: a capture-phase
    // listener registered only while open, as the comboboxes do.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpenState(false);
      setQuery('');
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', closeOnOutsidePress, true);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsidePress, true);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  const toggle = (projectId: string): void => {
    if (selected.has(projectId)) {
      // Never below one: the last checked project stays.
      if (selected.size === 1) return;
      onChange(selectedIds.filter((id) => id !== projectId));
    } else {
      onChange([...selectedIds, projectId]);
    }
  };

  /** Arrow keys move between rows, queried off the MENU, since it is portaled. */
  const moveFocus = (from: HTMLElement | null, step: 1 | -1): void => {
    const rows = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-picker-row]:not(:disabled)') ?? []);
    if (rows.length === 0) return;
    const at = from ? rows.indexOf(from as HTMLButtonElement) : -1;
    const next = at < 0 ? (step === 1 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + step));
    rows[next].focus();
  };

  const label = scopeLabel(selectedIds, selectable);
  const selectedCount = selectedIds.length;
  const selectableCount = selectable.length;
  const shownSelectable = selectable.filter(matches);
  const shownUnselectable = unselectable.filter(matches);
  const openIsSelectable = openProjectId !== null && selectable.some((project) => project.id === openProjectId);

  return (
    <div className={`relative ${triggerClassName}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`flex w-full items-center gap-2 rounded border bg-surface-control py-1.5 pl-3 pr-2.5 text-left text-sm text-fg-tertiary cursor-pointer select-none focus:outline-none ${open ? 'border-accent' : 'border-edge-input focus:border-accent'}`}
        data-testid={testIdPrefix}
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="flex-shrink-0 text-[11px] tabular-nums text-fg-faint">
          <Trans>{selectedCount} of {selectableCount}</Trans>
        </span>
        <ChevronDown size={14} className="flex-shrink-0 text-fg-muted" aria-hidden />
      </button>

      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin="top center"
        className="fixed z-[2147483646] flex max-h-[min(26rem,var(--popover-available-height,26rem))] w-72 flex-col overflow-hidden rounded-lg border border-edge bg-surface-raised shadow-xl"
        data-testid={`${testIdPrefix}-menu`}
      >
        <div className="relative m-2 mb-1.5">
          <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
          <input
            ref={searchRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                moveFocus(null, 1);
              }
            }}
            placeholder={t`Find a project`}
            aria-label={t`Find a project`}
            className="w-full rounded border border-edge-input bg-surface py-1 pl-7 pr-2 text-xs text-fg placeholder:text-fg-muted outline-none focus:border-accent"
            data-testid={`${testIdPrefix}-search`}
          />
        </div>
        <div className="flex items-center gap-1 px-3 pb-1.5 text-[11px] text-fg-muted">
          <span className="flex-1"><Trans>{selectedCount} of {selectableCount} shown</Trans></span>
          <button
            type="button"
            onClick={() => onChange(selectable.map((project) => project.id))}
            disabled={selectable.every((project) => selected.has(project.id))}
            className="rounded px-1.5 py-0.5 hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
            data-testid={`${testIdPrefix}-all`}
          >
            <Trans>All</Trans>
          </button>
          <Tooltip label={openIsSelectable ? t`Just the open project` : ''}>
            <button
              type="button"
              // The selection is never empty, so None is the open project alone.
              onClick={() => onChange(openIsSelectable && openProjectId ? [openProjectId] : selectable.slice(0, 1).map((project) => project.id))}
              disabled={selectedIds.length === 1}
              className="rounded px-1.5 py-0.5 hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
              data-testid={`${testIdPrefix}-none`}
            >
              <Trans>None</Trans>
            </button>
          </Tooltip>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto pb-1.5"
          role="listbox"
          aria-multiselectable="true"
          aria-label={t`Projects`}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              moveFocus(document.activeElement as HTMLElement | null, event.key === 'ArrowDown' ? 1 : -1);
            }
          }}
        >
          {shownSelectable.length === 0 && shownUnselectable.length === 0 ? (
            <p className="px-3 py-2 text-xs text-fg-muted"><Trans>No project matches that.</Trans></p>
          ) : null}
          {shownSelectable.map((project) => {
            const isOn = selected.has(project.id);
            const isPending = isOn && (pendingIds?.includes(project.id) ?? false);
            return (
              <button
                key={project.id}
                type="button"
                role="option"
                aria-selected={isOn}
                data-picker-row
                onClick={() => toggle(project.id)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg hover:bg-surface-hover focus:bg-surface-hover focus:outline-none cursor-pointer"
                data-testid={`${testIdPrefix}-row`}
                data-project-id={project.id}
              >
                <span
                  className={`flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center rounded-[3px] border ${isOn ? 'border-accent bg-accent text-accent-on' : 'border-edge-input'}`}
                  aria-hidden
                >
                  {isOn ? <Check size={10} strokeWidth={3} /> : null}
                </span>
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {isPending && pendingLabel ? <span className="flex-shrink-0 text-[11px] text-fg-muted">{pendingLabel}</span> : null}
                {project.count !== undefined ? (
                  <Tooltip label={project.countTip ?? ''}>
                    <span className="flex-shrink-0 text-[11px] tabular-nums text-fg-faint">
                      {project.count}
                    </span>
                  </Tooltip>
                ) : null}
              </button>
            );
          })}
          {shownUnselectable.length > 0 ? (
            <>
              <div className="mx-3 mb-1 mt-1.5 border-t border-edge pt-2 text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
                {unselectableLabel}
              </div>
              {shownUnselectable.map((project) => (
                <Tooltip key={project.id} label={unselectableTip ?? ''}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    aria-disabled
                    disabled
                    data-picker-row
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-muted cursor-default"
                    data-testid={`${testIdPrefix}-row-unselectable`}
                  >
                    <span className="h-3.5 w-3.5 flex-shrink-0 rounded-[3px] border border-edge" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{project.name}</span>
                    {project.count !== undefined ? <span className="flex-shrink-0 text-[11px] tabular-nums">{project.count}</span> : null}
                  </button>
                </Tooltip>
              ))}
            </>
          ) : null}
        </div>
      </OverlayPopover>
    </div>
  );
}
