import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import { translateText } from '../../../i18n/translate';
import { AUTOMATION_MANIFEST, AUTOMATION_TRIGGER_PHRASES } from '../../../../shared/automations/automation-manifest';
import { describeAutomationMarks } from '../../../../shared/automations/automation-describe';
import type { AutomationTrigger, AutomationType, Swimlane } from '../../../../shared/types';
import { DEFAULT_PRIORITY_CONFIG } from '../../../../shared/types';
import { useConfigStore } from '../../../stores/config-store';
import { OverlayPopover } from '../../OverlayPopover';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { AutomationIcon, AutomationMarks } from './automation-icons';
import { describeDraft, pickerTypes, type AutomationDraft } from './automation-drafts';

/**
 * The one way to add an automation: a picker with two groups.
 *
 * "New automation" offers every stable type, with one the column cannot run
 * shown as a DISABLED option whose own description line says why, rather than
 * hidden. Hiding it would leave the user hunting for a type they know exists.
 *
 * "Copy existing" is how a row moves between columns, because an automation
 * belongs to exactly one column. It was "Copy from another column", which spent
 * four words on something each row already prints for itself ("Planning, on
 * exit"), and read long beside the two-word group above it.
 *
 * It carried a note, "A copy is independent of the original.", and that is
 * gone. "Copy" already means an independent thing everywhere else in software,
 * so the line answered a question nobody asks, on every open, to be learned
 * once - the standing-copy test in `ui-conventions.md`.
 */

export interface AddAutomationPickerProps {
  anchor: HTMLElement;
  column: Swimlane;
  trigger: AutomationTrigger;
  /** Every other column's rows, for the copy group. */
  otherColumns: Array<{ column: Swimlane; drafts: AutomationDraft[] }>;
  onPickType: (type: AutomationType) => void;
  onPickCopy: (source: AutomationDraft) => void;
  onClose: () => void;
}

export function AddAutomationPicker(props: AddAutomationPickerProps) {
  const { t } = useLingui();
  const priorityLevels = useConfigStore((state) => state.config.backlog?.priorities) ?? DEFAULT_PRIORITY_CONFIG;
  const [filter, setFilter] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  // The anchor arrives as a prop; the position hook wants a ref. Kept current
  // in a layout effect declared ahead of the hook, so it runs before the
  // hook's own measuring effect on every commit (effects fire in declaration
  // order). A render-time ref write is forbidden by the compiler rules.
  const anchorRef = useRef<HTMLElement>(props.anchor);
  useLayoutEffect(() => {
    anchorRef.current = props.anchor;
  });

  const { style, placement } = usePopoverPosition(anchorRef, menuRef, true, {
    mode: 'dropdown',
    strategy: 'fixed',
    // LEFT-aligned, not the default `'auto'`. Auto anchors the edge nearest the
    // viewport edge, which is the right thing for a small trigger like a kebab
    // but wrong for this one: "Add automation" is a full-width dashed control,
    // so right-aligning hung the menu off its far corner, nowhere near where
    // the pointer actually was, and floated it over the rows above. Aligning to
    // the control's left edge makes it read as belonging to the control.
    preferRight: false,
  });

  // Click outside to dismiss. This menu had ESCAPE only, so a click anywhere
  // else left it open over the board and the user had to find the keyboard to
  // be rid of it.
  //
  // Both refs are checked, because the menu is PORTALED out of the anchor's
  // subtree: a click inside it reads as "outside" to a container-only test, so
  // choosing an option would close the menu before the option's own click ran.
  // That is the exact trap `popover-escapes-clipping.md` records for every
  // portaled menu. The ANCHOR is excluded too, since its own handler owns the
  // open state; closing here would just let its click reopen the menu.
  //
  // Capture phase, so it runs before anything inside the board manager can stop
  // the event on its way up.
  const onClose = props.onClose;
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('mousedown', onPointerDown, true);
    return () => document.removeEventListener('mousedown', onPointerDown, true);
  }, [onClose]);

  const needle = filter.trim().toLowerCase();
  const matches = (text: string): boolean => !needle || text.toLowerCase().includes(needle);

  const types = useMemo(
    () => pickerTypes(props.column, props.trigger).filter((entry) => matches(translateText(AUTOMATION_MANIFEST[entry.type].label))),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `matches` closes over `needle`, which is the real dependency
    [props.column, props.trigger, needle],
  );

  const copies = useMemo(
    () => props.otherColumns.flatMap(({ column, drafts }) =>
      drafts
        .filter((draft) => matches(draft.name) || matches(column.name))
        .map((draft) => ({ column, draft }))),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- same
    [props.otherColumns, needle],
  );

  return (
    <OverlayPopover
      open
      popoverRef={menuRef}
      style={style}
      portal
      transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
      // 26rem, not the old `w-80` (20rem). Every type's one-line description
      // wrapped to two at that width (the webhook's "Sends a request. Retries a
      // network error, 408, 429 or 5xx." is among the longest), which made a four-item list read as a
      // wall of text and pushed the copy-from-another-column group below the
      // fold. The descriptions are written to one line, so the menu is sized to
      // hold one line.
      className="fixed z-[2147483646] w-[26rem] max-h-96 overflow-y-auto rounded-lg border border-edge bg-surface-raised shadow-xl"
      data-testid="column-automation-picker"
    >
      <div className="sticky top-0 border-b border-edge/60 bg-surface-raised p-2">
        <input
          autoFocus
          data-testid="column-automation-picker-filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={t`Search automations`}
          // Capture + stop, so Escape closes the picker without also reaching
          // the dialog's own Escape listener and closing Board setup.
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }}
          className="w-full rounded border border-edge-input bg-surface-control px-2 py-1 text-xs text-fg-tertiary placeholder-fg-muted focus:border-accent focus:outline-none"
        />
      </div>

      <PickerGroup label={t`New automation`}>
        {types.map(({ type, runnable }) => {
          const entry = AUTOMATION_MANIFEST[type];
          return (
            <button
              key={type}
              type="button"
              data-testid="column-automation-picker-type"
              data-type={type}
              aria-disabled={!runnable.ok}
              // A disabled button fires no mouse events, so the tooltip lives on
              // a wrapper rather than here.
              onClick={runnable.ok ? () => props.onPickType(type) : undefined}
              className={`flex w-full items-start gap-2 px-3 py-2 text-left ${runnable.ok ? 'cursor-pointer hover:bg-surface-hover' : 'cursor-not-allowed opacity-55'}`}
            >
              <AutomationIcon name={entry.icon} size={14} className="mt-0.5 shrink-0 text-fg-muted" />
              <span className="min-w-0">
                <span className="block text-xs text-fg">{translateText(entry.label)}</span>
                <span className="block text-[11px] text-fg-faint">
                  {translateText(runnable.ok ? entry.description : runnable.reason)}
                </span>
              </span>
            </button>
          );
        })}
      </PickerGroup>

      {copies.length > 0 && (
        <PickerGroup label={t`Copy existing`}>
          {copies.map(({ column, draft }) => {
            // A copy row IS an automation of a known type, so it carries the
            // same glyph as the New automation rows above, the row in the list,
            // and the Type field. This group was the last place the type was
            // identified by its sentence alone.
            const columnName = column.name;
            // The trigger's name mid-sentence is its own phrase message, so no
            // translated label is re-cased in code.
            const triggerPhrase = translateText(AUTOMATION_TRIGGER_PHRASES[draft.trigger]);
            return (
            <button
              key={`${column.id}:${draft.id}`}
              type="button"
              data-testid="column-automation-picker-copy"
              data-name={draft.name}
              data-type={draft.type}
              data-column-id={column.id}
              onClick={() => props.onPickCopy(draft)}
              className="flex w-full cursor-pointer items-start gap-2 px-3 py-2 text-left hover:bg-surface-hover"
            >
              <AutomationIcon name={AUTOMATION_MANIFEST[draft.type].icon} size={14} className="mt-0.5 shrink-0 text-fg-muted" />
              <span className="min-w-0">
                {/* The sentence names only the verb and its value, so the
                    options ride the name as marks, as they do on the row in
                    the panel: without them a copied Send message that waits
                    for the turn to end would read as one that does not. The
                    source row's own trigger decides them, as it does there. */}
                <span data-testid="column-automation-picker-copy-title" className="flex items-center gap-1.5">
                  <span className="truncate text-xs text-fg">{draft.name}</span>
                  <AutomationMarks marks={describeAutomationMarks(draft, i18n, priorityLevels)} />
                </span>
                <span className="block truncate text-[11px] text-fg-faint">{describeDraft(draft)}</span>
                <span className="block text-[11px] text-fg-muted">
                  <Trans>{columnName}, {triggerPhrase}</Trans>
                </span>
              </span>
            </button>
            );
          })}
        </PickerGroup>
      )}

      {types.length === 0 && copies.length === 0 && (
        <p className="px-3 py-3 text-xs text-fg-faint"><Trans>Nothing matches that.</Trans></p>
      )}
    </OverlayPopover>
  );
}

function PickerGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-edge/40 py-1 last:border-b-0">
      <p className="px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-fg-faint">{label}</p>
      {children}
    </div>
  );
}
