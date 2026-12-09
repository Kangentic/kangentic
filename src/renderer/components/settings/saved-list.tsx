/**
 * The pieces Settings > Prompts and Settings > Shortcuts share (#1403): a saved
 * item's row, the tag that says where it is saved, the square icon button, and
 * the list's footer. Both lists read and edit the same way, so they are one set.
 */
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../../utils/dnd-accessibility';
import { useLingui } from '@lingui/react/macro';
import { CopyPlus, GripVertical, Trash2 } from 'lucide-react';
import { IconPickerDialog } from '../dialogs/IconPickerDialog';
import { Tooltip } from '../Tooltip';
import { warmIconCatalog } from '../../utils/icon-registry';
import { CardTile } from './settings-card';

export type SavedItemTag = 'built-in' | 'team' | 'personal';

const ROW_ACTION_CLASS = 'rounded p-1.5 text-fg-faint hover:text-fg hover:bg-surface-hover transition-colors disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint';
const ROW_REMOVE_CLASS = 'rounded p-1.5 text-fg-faint hover:text-danger hover:bg-danger/10 transition-colors disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint';

/**
 * Where an item is saved. All three are muted and equal in weight: Team is not
 * called out over Personal. Built in is outlined, since it is saved nowhere yet.
 */
function ScopeTag({ tag, testId }: { tag: SavedItemTag; testId?: string }) {
  const { t } = useLingui();
  const label = tag === 'built-in'
    ? t({ message: 'Built in', context: 'saved item scope' })
    : tag === 'team'
      ? t({ message: 'Team', context: 'saved item scope' })
      : t({ message: 'Personal', context: 'saved item scope' });
  const tip = tag === 'built-in'
    ? t`Ships with Kangentic. Edit it to save your own copy.`
    : tag === 'team'
      ? t`Shared with the team in kangentic.json`
      : t`Only yours, in kangentic.local.json`;
  return (
    <Tooltip label={tip}>
      <span
        data-testid={testId}
        data-tag={tag}
        className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-fg-muted border ${
          tag === 'built-in' ? 'border-fg-disabled/40' : 'bg-fg-disabled/15 border-fg-disabled/25'
        }`}
      >
        {label}
      </span>
    </Tooltip>
  );
}

interface SavedItemRowProps {
  /** dnd-kit's id for the row. */
  sortableId: string;
  name: string;
  /** Drawn faint while `name` is empty. */
  namePlaceholder?: string;
  /** The item's icon, drawn after the grip. */
  glyph: ReactNode;
  tag: SavedItemTag;
  /** The editor is showing under the summary line. */
  open: boolean;
  /** Turns off the row's actions and drag while a write is in flight. */
  disabled?: boolean;
  /** A new item not saved yet: it cannot be dragged or duplicated, and Remove discards it. */
  unsaved?: boolean;
  onToggle: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
  /** Test ids are `<testIdPrefix>-row-<testIdSuffix>`, `-summary-`, `-name-`, `-grip-`, `-duplicate-`, `-delete-`, `-tag-`. */
  testIdPrefix: string;
  testIdSuffix: string;
  /** The editor, shown while `open`. */
  children?: ReactNode;
}

/** One saved item: grip, icon, name, scope tag, Duplicate and Remove; a click opens its editor in place. */
export function SavedItemRow({
  sortableId, name: savedName, namePlaceholder = '', glyph, tag, open, disabled = false, unsaved = false,
  onToggle, onDuplicate, onRemove, testIdPrefix, testIdSuffix, children,
}: SavedItemRowProps) {
  const { t } = useLingui();
  const name = savedName || namePlaceholder;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: sortableId, disabled: disabled || unsaved, attributes: SORTABLE_ATTRIBUTES });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition: transition || undefined,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 10 : undefined,
    position: 'relative',
  };
  return (
    <CardTile ref={setNodeRef} style={style} testId={`${testIdPrefix}-row-${testIdSuffix}`} className="flex flex-col">
      <div
        className="flex cursor-pointer select-none items-center gap-2"
        data-testid={`${testIdPrefix}-summary-${testIdSuffix}`}
        onClick={onToggle}
      >
        {/* light-dismiss-ok: the settings panel mounts as a SIBLING of AppLayout's marked shell
            subtree, so a click in it resolves to no `data-dismiss-layer` scope and cannot dismiss
            a task window; the grip needs no marker of its own. */}
        {/* select-none-ok: the grip draws an icon and no text, inside the row's select-none. */}
        <div
          className="flex shrink-0 cursor-grab active:cursor-grabbing text-fg-disabled hover:text-fg-muted"
          aria-label={t`Reorder ${name}`}
          data-testid={`${testIdPrefix}-grip-${testIdSuffix}`}
          {...attributes}
          {...listeners}
          onClick={(event) => event.stopPropagation()}
        >
          <GripVertical size={14} />
        </div>
        {glyph}
        {/* The keyboard's way in: Tab reaches the name, and Enter or Space opens
            the editor. Its click bubbles to the row, which does the toggling. */}
        <button
          type="button"
          aria-expanded={open}
          data-testid={`${testIdPrefix}-name-${testIdSuffix}`}
          className="min-w-0 flex-1 truncate rounded text-left text-sm text-fg outline-none focus-visible:ring-1 focus-visible:ring-accent"
        >
          {savedName || <span className="text-fg-faint">{namePlaceholder}</span>}
        </button>
        <ScopeTag tag={tag} testId={`${testIdPrefix}-tag-${testIdSuffix}`} />
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip label={t`Duplicate`}>
            <button
              type="button"
              data-testid={`${testIdPrefix}-duplicate-${testIdSuffix}`}
              aria-label={t`Duplicate`}
              className={ROW_ACTION_CLASS}
              disabled={disabled || unsaved}
              onClick={(event) => { event.stopPropagation(); onDuplicate(); }}
            >
              <CopyPlus size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t`Remove`}>
            <button
              type="button"
              data-testid={`${testIdPrefix}-delete-${testIdSuffix}`}
              aria-label={t`Remove`}
              className={ROW_REMOVE_CLASS}
              disabled={disabled}
              onClick={(event) => { event.stopPropagation(); onRemove(); }}
            >
              <Trash2 size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
      {open && <div className="mt-3 space-y-3 border-t border-edge-input/50 pt-3">{children}</div>}
    </CardTile>
  );
}

/**
 * The icon choice: a square button the height of the field beside it, showing
 * only the icon. A click opens the icon picker; there is no caret or name.
 */
export function IconSquareButton({ glyph, selectedIcon, onSelect, testId }: {
  glyph: ReactNode;
  selectedIcon: string;
  onSelect: (icon: string) => void;
  testId: string;
}) {
  const { t } = useLingui();
  const [picking, setPicking] = useState(false);
  return (
    <>
      <Tooltip label={t`Choose icon`}>
        <button
          type="button"
          data-testid={testId}
          aria-label={t`Choose icon`}
          onPointerEnter={warmIconCatalog}
          onFocus={warmIconCatalog}
          onClick={() => setPicking(true)}
          className="flex h-[34px] w-[34px] shrink-0 cursor-pointer items-center justify-center rounded border border-edge-input bg-surface-control text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg"
        >
          {glyph}
        </button>
      </Tooltip>
      {picking && (
        <IconPickerDialog
          selectedIcon={selectedIcon}
          hideNone
          onSelect={(icon) => { if (icon) onSelect(icon); setPicking(false); }}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  );
}

const FOOTER_PRIMARY_CLASS = 'flex flex-1 cursor-pointer select-none items-center justify-center gap-1.5 rounded border border-accent/25 bg-accent/15 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/25 disabled:cursor-default disabled:opacity-50';

/**
 * The list's footer: the Add button, in the quiet primary look, and an optional
 * secondary control beside it that takes half the row. Alone, Add fills the row.
 */
export function SavedListFooter({ addLabel, addIcon, onAdd, addTestId, disabled = false, secondary }: {
  addLabel: string;
  addIcon: ReactNode;
  onAdd: () => void;
  addTestId: string;
  disabled?: boolean;
  secondary?: ReactNode;
}) {
  return (
    <CardTile className="flex items-stretch gap-2">
      <button type="button" data-testid={addTestId} disabled={disabled} onClick={onAdd} className={FOOTER_PRIMARY_CLASS}>
        {addIcon}
        {addLabel}
      </button>
      {secondary && <div className="flex flex-1">{secondary}</div>}
    </CardTile>
  );
}

/** The footer's secondary button look, for a caller that renders its own (a menu trigger). */
export const FOOTER_SECONDARY_CLASS = 'flex flex-1 cursor-pointer select-none items-center justify-center gap-1.5 rounded border border-edge-input bg-surface-control py-1.5 text-xs text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg disabled:cursor-default disabled:opacity-50';
