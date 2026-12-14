import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { Trash2, GripVertical, Plus, Pencil } from 'lucide-react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  useSortable,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { DND_ACCESSIBILITY, SORTABLE_ATTRIBUTES } from '../../../utils/dnd-accessibility';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { Pill, TINTED_PILL_FILL, TINTED_PILL_EDGE } from '../../Pill';
import { Tooltip } from '../../Tooltip';
import { tipLabel } from '../../../utils/tooltip';
import { useBacklogStore } from '../../../stores/backlog-store';
import { useBoardStore } from '../../../stores/board-store';
import { useConfigStore } from '../../../stores/config-store';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { IntentKeyboardSensor } from '../../../utils/intent-keyboard-sensor';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { DEFAULT_PRIORITY_CONFIG, type AppConfig } from '../../../../shared/types';
import { displayPriorityLabel, storedPriorityLabel } from '../priority-labels';
import { MAX_PRIORITY_LEVELS, PriorityMeter } from '../PriorityMeter';
import { ColorPickerPopover } from './ColorPickerPopover';
import { PopoverShell } from './PopoverShell';
import type { ToolbarControlCollapse } from '../../board/toolbar-collapse';

/**
 * The toolbar button's icon is a fixed meter, two of four bars lit, so it looks the same
 * whatever scale a project keeps. The menu rows draw the live scale instead.
 */
const BUTTON_ICON_LEVEL = 2;
const BUTTON_ICON_LEVEL_COUNT = 5;

interface PrioritiesPopoverProps {
  /** See LabelsPopover: the class pair that sheds this trigger's text. */
  collapse?: ToolbarControlCollapse;
  /** True while the collapse step hides the label, so the tip names the icon-only button. */
  labelHidden?: boolean;
}

export function PrioritiesPopover({ collapse, labelHidden = false }: PrioritiesPopoverProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [pendingDeletePriority, setPendingDeletePriority] = useState<{ index: number; label: string; count: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const items = useBacklogStore((state) => state.items);
  const config = useConfigStore((state) => state.config);
  const updateConfig = useConfigStore((state) => state.updateConfig);
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();

  // The fallback is a module constant, so its identity is stable across renders.
  const priorities = config.backlog?.priorities ?? DEFAULT_PRIORITY_CONFIG;
  const prioritiesLabel = t({ message: 'Priorities', context: 'toolbar button' });
  // Named locals, so a translator reads `{pendingDeletePriorityLabel}`, not `{0}`.
  const pendingDeletePriorityLabel = displayPriorityLabel(pendingDeletePriority?.label ?? '');
  const pendingDeletePriorityCount = pendingDeletePriority?.count ?? 0;
  const fallbackPriorityLabel = displayPriorityLabel(priorities[0]?.label ?? 'None');
  // The branding contract's cap (`maxLevels`): a meter has room for so many bars. A
  // scale that is already longer still draws; it just takes no more.
  const atMaxLevels = priorities.length >= MAX_PRIORITY_LEVELS;
  // A named local, so the disabled reason's placeholder reads `{maxPriorityLevels}`.
  // Inlining the constant renames the message and orphans every translation of it.
  const maxPriorityLevels = MAX_PRIORITY_LEVELS;

  // Close on click outside
  useEffect(() => {
    if (!open) return;
    const handleClick = (event: MouseEvent) => {
      if (
        popoverRef.current && !popoverRef.current.contains(event.target as Node) &&
        buttonRef.current && !buttonRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick, true);
    return () => document.removeEventListener('mousedown', handleClick, true);
  }, [open]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [open]);

  const priorityItemCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const item of items) {
      counts.set(item.priority, (counts.get(item.priority) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  // The row grip carries dnd-kit's attributes (a Tab stop announced as
  // sortable), so it gets the shared keyboard sensor. Never the stock
  // KeyboardSensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  const handleRename = useCallback((index: number, newLabel: string) => {
    const updated = [...priorities];
    updated[index] = { ...updated[index], label: newLabel };
    updateConfig({ backlog: { ...config.backlog, priorities: updated } } as Partial<AppConfig>);
  }, [priorities, config.backlog, updateConfig]);

  const handleColorChange = useCallback((index: number, newColor: string) => {
    const updated = [...priorities];
    updated[index] = { ...updated[index], color: newColor };
    updateConfig({ backlog: { ...config.backlog, priorities: updated } } as Partial<AppConfig>);
  }, [priorities, config.backlog, updateConfig]);

  // Only the Add Priority button calls this, and it is disabled at the cap.
  const handleAdd = useCallback(() => {
    // Stored English, like the seeded names: displayPriorityLabel translates it on display.
    const updated = [...priorities, { label: `Priority ${priorities.length}`, color: '#6b7280' }];
    updateConfig({ backlog: { ...config.backlog, priorities: updated } } as Partial<AppConfig>);
  }, [priorities, config.backlog, updateConfig]);

  const handleDelete = useCallback(async (index: number) => {
    // Build mapping: deleted index -> 0 (None), higher indices shift down by 1
    const mapping: Record<number, number> = {};
    mapping[index] = 0;
    for (let position = index + 1; position < priorities.length; position++) {
      mapping[position] = position - 1;
    }
    // Remap item priorities in DB first
    await window.electronAPI.backlog.remapPriorities(mapping);
    // Then update config
    const updated = priorities.filter((_, priorityIndex) => priorityIndex !== index);
    updateConfig({ backlog: { ...config.backlog, priorities: updated } } as Partial<AppConfig>);
    // Reload backlog to reflect remapped priorities
    useBacklogStore.getState().loadBacklog();
    void useBoardStore.getState().loadBoard();
    setPendingDeletePriority(null);
  }, [priorities, config.backlog, updateConfig]);

  const handleReorder = useCallback(async (activeId: string, overId: string) => {
    const activeIndex = priorities.findIndex((_, index) => `priority-${index}` === activeId);
    const overIndex = priorities.findIndex((_, index) => `priority-${index}` === overId);
    if (activeIndex === -1 || overIndex === -1 || activeIndex === 0 || overIndex === 0) return;
    // Build mapping from old indices to new indices after the move
    const reordered = arrayMove([...priorities], activeIndex, overIndex);
    const mapping: Record<number, number> = {};
    for (let oldIndex = 0; oldIndex < priorities.length; oldIndex++) {
      const newIndex = reordered.indexOf(priorities[oldIndex]);
      if (newIndex !== oldIndex) {
        mapping[oldIndex] = newIndex;
      }
    }
    // Remap item priorities in DB
    if (Object.keys(mapping).length > 0) {
      await window.electronAPI.backlog.remapPriorities(mapping);
    }
    // Update config
    updateConfig({ backlog: { ...config.backlog, priorities: reordered } } as Partial<AppConfig>);
    // Reload backlog to reflect remapped priorities
    useBacklogStore.getState().loadBacklog();
    void useBoardStore.getState().loadBoard();
  }, [priorities, config.backlog, updateConfig]);

  const reversedPriorities = useMemo(() => {
    return priorities.map((priority, index) => ({ ...priority, index })).reverse();
  }, [priorities]);

  return (
    <div className="relative shrink-0">
      <Tooltip label={labelHidden ? prioritiesLabel : ''} enabled={!open}>
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen(!open)}
          aria-label={prioritiesLabel}
          className={`flex items-center gap-1.5 py-1.5 text-sm border rounded transition-colors ${collapse ? collapse.button : 'px-3'} ${
            open
              ? 'text-fg border-accent/50 bg-surface-control/40'
              : 'text-fg-muted hover:text-fg border-edge/50 hover:bg-surface-hover/40'
          }`}
          data-testid="manage-priorities-btn"
        >
          <PriorityMeter level={BUTTON_ICON_LEVEL} levelCount={BUTTON_ICON_LEVEL_COUNT} color="currentColor" />
          <span className={collapse?.label}>{prioritiesLabel}</span>
        </button>
      </Tooltip>

      <PopoverShell open={open} popoverRef={popoverRef}>
        <div>
          <div className="space-y-0.5 p-2">
            <DndContext
              accessibility={DND_ACCESSIBILITY}
              key={hmrGeneration}
              sensors={sensors}
              collisionDetection={closestCenter}
              autoScroll={false}
              onDragEnd={(event) => {
                const { active, over } = event;
                if (over && active.id !== over.id) {
                  handleReorder(String(active.id), String(over.id));
                }
              }}
            >
              <SortableContext
                items={reversedPriorities.map((priority) => `priority-${priority.index}`)}
                strategy={verticalListSortingStrategy}
              >
                {reversedPriorities.map((priority) => (
                  <PriorityRow
                    key={`priority-${priority.index}`}
                    id={`priority-${priority.index}`}
                    label={priority.label}
                    color={priority.color}
                    level={priority.index}
                    levelCount={priorities.length}
                    isLocked={priority.index === 0}
                    onRename={(newLabel) => handleRename(priority.index, newLabel)}
                    onColorChange={(newColor) => handleColorChange(priority.index, newColor)}
                    onDelete={() => {
                      if (useConfigStore.getState().config.skipDeleteConfirm) {
                        handleDelete(priority.index);
                      } else {
                        setPendingDeletePriority({
                          index: priority.index,
                          label: priority.label,
                          count: priorityItemCounts.get(priority.index) ?? 0,
                        });
                      }
                    }}
                  />
                ))}
              </SortableContext>
            </DndContext>
          </div>

          <div className="border-t border-edge" />
          <Tooltip
            label={tipLabel({
              disabled: atMaxLevels,
              disabledReason: t`${plural(maxPriorityLevels, { one: 'Up to # level', other: 'Up to # levels' })}`,
            })}
          >
            <button
              type="button"
              onClick={handleAdd}
              disabled={atMaxLevels}
              className="flex items-center gap-1.5 w-full px-3 py-2 text-sm text-fg-muted enabled:hover:text-fg enabled:hover:bg-surface-hover/40 disabled:opacity-50 disabled:cursor-default transition-colors"
              data-testid="add-priority"
            >
              <Plus size={14} />
              <Trans>Add Priority</Trans>
            </button>
          </Tooltip>
        </div>
      </PopoverShell>

      {pendingDeletePriority && (
        <ConfirmDialog
          title={t`Delete priority "${pendingDeletePriorityLabel}"`}
          message={t`${plural(pendingDeletePriorityCount, { one: '# item', other: '# items' })} with this priority will be reset to "${fallbackPriorityLabel}".`}
          confirmLabel={t({ message: 'Delete', context: 'button' })}
          variant="danger"
          showDontAskAgain
          onConfirm={(dontAskAgain) => {
            if (dontAskAgain) useConfigStore.getState().updateConfig({ skipDeleteConfirm: true });
            handleDelete(pendingDeletePriority.index);
          }}
          onCancel={() => setPendingDeletePriority(null)}
        />
      )}
    </div>
  );
}

function PriorityRow({
  id,
  label,
  color,
  level,
  levelCount,
  isLocked,
  onRename,
  onColorChange,
  onDelete,
}: {
  id: string;
  label: string;
  color: string;
  /** This entry's index in the scale, and the scale's length, for its meter. */
  level: number;
  levelCount: number;
  isLocked: boolean;
  onRename: (newLabel: string) => void;
  onColorChange: (newColor: string) => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const [showColorPicker, setShowColorPicker] = useState(false);
  const colorButtonRef = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  // `label` is the stored English name; the pill and the rename field show it as the
  // session's language reads it, and a rename saves it back through storedPriorityLabel.
  const shownLabel = displayPriorityLabel(label);
  const [editValue, setEditValue] = useState(shownLabel);
  const editInputRef = useRef<HTMLInputElement>(null);
  const changeColorLabel = t`Change color`;
  const renameLabel = t({ message: 'Rename', context: 'button' });
  const deletePriorityLabel = t`Delete priority`;

  const startEditing = () => {
    setEditValue(shownLabel);
    setEditing(true);
    setTimeout(() => editInputRef.current?.focus(), 0);
  };

  const saveEdit = () => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== shownLabel) onRename(storedPriorityLabel(trimmed));
    setEditing(false);
  };

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: isLocked, attributes: SORTABLE_ATTRIBUTES });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex items-center gap-2.5 h-9 px-1.5 rounded hover:bg-surface-hover/30"
    >
      {!isLocked ? (
        // `data-no-dismiss`: this popover renders IN FLOW inside the board toolbar, which the
        // board layer owns for light dismiss. `cursor-grab` is not `pointer`, so the cursor
        // heuristic cannot exclude the handle, and it lights up on hover. Protected locally
        // rather than leaning on the enclosing OverlayPopover's `data-dismissable-layer`, so
        // the guarantee does not depend on an ancestor two components away.
        <div {...attributes} {...listeners} data-no-dismiss className="cursor-grab text-fg-disabled hover:text-fg-muted flex-shrink-0">
          <GripVertical size={13} />
        </div>
      ) : (
        <div className="w-[13px] flex-shrink-0" />
      )}

      <div className="relative flex-shrink-0">
        <Tooltip label={changeColorLabel} enabled={!showColorPicker}>
          <button
            ref={colorButtonRef}
            type="button"
            onClick={() => setShowColorPicker(!showColorPicker)}
            aria-label={changeColorLabel}
          >
            {/* The popover is the key to the meter, so every pill shows its meter beside its
                name, None included. While the name is being edited the pill keeps the meter
                alone, so a color change shows on the meter as it is picked. */}
            <Pill
              size="sm"
              className="font-medium border cursor-pointer"
              style={{ color, backgroundColor: TINTED_PILL_FILL, borderColor: TINTED_PILL_EDGE, gap: 6 }}
            >
              <PriorityMeter level={level} levelCount={levelCount} color={color} />
              {!editing && shownLabel}
            </Pill>
          </button>
        </Tooltip>
        {showColorPicker && (
          <ColorPickerPopover
            color={color}
            triggerRef={colorButtonRef}
            onChange={onColorChange}
            onClose={() => setShowColorPicker(false)}
          />
        )}
      </div>

      {editing && (
        <div className="flex-1 min-w-0 flex items-center">
          <input
            ref={editInputRef}
            type="text"
            value={editValue}
            onChange={(event) => setEditValue(event.target.value)}
            onBlur={saveEdit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') saveEdit();
              if (event.key === 'Escape') setEditing(false);
            }}
            className="bg-surface-control border border-edge-input rounded px-2 py-0.5 text-sm text-fg focus:outline-none focus:border-accent w-full"
          />
        </div>
      )}

      {!editing && <div className="flex-1" />}

      <Tooltip label={renameLabel}>
        <button
          type="button"
          onClick={startEditing}
          className="p-1 text-fg-disabled hover:text-fg-muted rounded transition-colors flex-shrink-0"
          aria-label={renameLabel}
        >
          <Pencil size={12} />
        </button>
      </Tooltip>

      {!isLocked ? (
        <Tooltip label={deletePriorityLabel}>
          <button
            type="button"
            onClick={onDelete}
            className="p-1 text-fg-disabled hover:text-red-400 rounded transition-colors flex-shrink-0"
            aria-label={deletePriorityLabel}
          >
            <Trash2 size={13} />
          </button>
        </Tooltip>
      ) : (
        <div className="w-[21px] flex-shrink-0" />
      )}
    </div>
  );
}
