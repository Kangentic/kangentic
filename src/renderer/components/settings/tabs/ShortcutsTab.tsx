import { useState, useCallback, useEffect, useRef } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { Plus, Hammer } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../../stores/board-store';
import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { ShortcutGlyph } from '../../../utils/swimlane-icons';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { IntentKeyboardSensor } from '../../../utils/intent-keyboard-sensor';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { INPUT_CLASS } from '../shared';
import { SettingsCard } from '../settings-card';
import { IconSquareButton, SavedItemRow, SavedListFooter, type SavedItemTag } from '../saved-list';
import { SegmentedControl } from '../../SegmentedControl';
import { TemplateTextField, type TemplateTextFieldInsert } from '../../TemplateTextField';
import { TemplateVariablePicker } from '../../TemplateVariablePicker';
import { copyName } from '../saved-item-copy-name';
import { SHORTCUT_TEMPLATE_VARS } from '../../../utils/template-vars';
import type { ShortcutConfig } from '../../../../shared/types';

interface ShortcutEditState extends ShortcutConfig {
  source: 'team' | 'local';
}

/** Stable ID for dnd-kit (index-based fallback when id is missing). */
function getSortableId(action: ShortcutEditState, index: number): string {
  return action.id ?? `__new_${index}`;
}

/** Strip `source` from edit state to get a plain ShortcutConfig. */
function stripSource({ source: _source, ...rest }: ShortcutEditState): ShortcutConfig {
  return rest;
}

// --- Sortable item component ---

interface SortableActionItemProps {
  action: ShortcutEditState;
  sortableId: string;
  isEditing: boolean;
  onToggleEdit: () => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onUpdate: (partial: Partial<ShortcutEditState>) => void;
  onUpdateAndSave: (partial: Partial<ShortcutEditState>) => void;
  onCommitEdit: () => void;
}

function SortableActionItem({
  action,
  sortableId,
  isEditing,
  onToggleEdit,
  onRemove,
  onDuplicate,
  onUpdate,
  onUpdateAndSave,
  onCommitEdit,
}: SortableActionItemProps) {
  const { t } = useLingui();
  const insertRef = useRef<TemplateTextFieldInsert | null>(null);
  const tag: SavedItemTag = action.source === 'local' ? 'personal' : 'team';

  return (
    <SavedItemRow
      sortableId={sortableId}
      name={action.label}
      glyph={<ShortcutGlyph name={action.icon} size={15} className="shrink-0 text-fg-muted" />}
      tag={tag}
      open={isEditing}
      onToggle={onToggleEdit}
      onDuplicate={onDuplicate}
      onRemove={onRemove}
      testIdPrefix="shortcut"
      testIdSuffix={sortableId}
    >
      <div className="flex items-end gap-2">
        <IconSquareButton
          glyph={<ShortcutGlyph name={action.icon} size={15} strokeWidth={1.75} />}
          selectedIcon={action.icon ?? 'hammer'}
          onSelect={(icon) => onUpdateAndSave({ icon })}
          testId="shortcut-icon"
        />
        <label className="block min-w-0 flex-1 text-xs text-fg-muted">
          <Trans context="noun">Label</Trans>
          <input
            type="text"
            value={action.label}
            onChange={(event) => onUpdate({ label: event.target.value })}
            onBlur={onCommitEdit}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
            className={`${INPUT_CLASS} mt-1`}
            data-testid="shortcut-label"
          />
        </label>
      </div>

      <div className="text-xs text-fg-muted">
        <Trans context="noun">Command</Trans>
        <div className="mt-1 flex">
          <div className="min-w-0 flex-1">
            <TemplateTextField
              value={action.command}
              onChange={(command) => onUpdate({ command })}
              onBlur={onCommitEdit}
              variables={SHORTCUT_TEMPLATE_VARS}
              mono
              singleLine
              // i18n-ok: an example shell command
              placeholder='code "{{cwd}}"'
              ariaLabel={t({ message: 'Command', context: 'noun' })}
              testId="shortcut-command"
              insertRef={insertRef}
              joinedRight
            />
          </div>
          <TemplateVariablePicker
            variables={SHORTCUT_TEMPLATE_VARS}
            testId="shortcut-variable"
            onInsert={(chip) => insertRef.current?.(chip)}
          />
        </div>
      </div>

      <SegmentedControl
        options={[
          { value: 'team', label: t({ message: 'Team', context: 'saved item scope' }), tip: t`Shared with the team in kangentic.json` },
          { value: 'local', label: t({ message: 'Personal', context: 'saved item scope' }), tip: t`Only yours, in kangentic.local.json` },
        ]}
        value={action.source}
        onChange={(newSource) => onUpdateAndSave({ source: newSource })}
        ariaLabel={t`Scope`}
        testId="shortcut-scope"
        quiet
        fullWidth
      />
    </SavedItemRow>
  );
}

// --- Main tab component ---

export function ShortcutsTab() {
  const { t } = useLingui();
  const shortcuts = useBoardStore((state) => state.shortcuts);
  // A local editing copy of the store's shortcuts, re-copied whenever the store
  // array changes. Done during render against the array last copied (React's
  // "adjusting state when a prop changes" pattern) rather than in an effect,
  // so the list never paints a stale copy for a frame.
  const [localActions, setLocalActions] = useState<ShortcutEditState[]>(() => shortcuts.map((action) => ({ ...action })));
  const [copiedShortcuts, setCopiedShortcuts] = useState(shortcuts);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  if (shortcuts !== copiedShortcuts) {
    setCopiedShortcuts(shortcuts);
    // The open row keeps what is typed in it: leaving one field saves and
    // reloads while the next field is already being typed in.
    setLocalActions((current) => shortcuts.map((action, index) => {
      const local = current[index];
      if (index === editingIndex && local && (local.id === undefined || local.id === action.id)) {
        return { ...action, label: local.label, command: local.command };
      }
      return { ...action };
    }));
  }
  // The files this tab has written, so a list emptied before the reload still writes its file.
  const writtenTargets = useRef(new Set<'team' | 'local'>());

  // The row grip carries dnd-kit's attributes (a Tab stop announced as
  // sortable), so it gets the shared keyboard sensor. Never the stock
  // KeyboardSensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  const saveActions = useCallback(async (actions: ShortcutEditState[]) => {
    const teamActions = actions.filter((action) => action.source === 'team').map(stripSource);
    const personalActions = actions.filter((action) => action.source === 'local').map(stripSource);

    // Save team and local actions separately. A save is refused when its file
    // exists but cannot be read (merge conflict markers, say), rather than
    // replaced; say so, then reload below so the list shows what is saved.
    try {
      const written = writtenTargets.current;
      if (teamActions.length > 0 || written.has('team') || shortcuts.some((action) => action.source === 'team')) {
        written.add('team');
        await window.electronAPI.boardConfig.setShortcuts(teamActions, 'team');
      }
      if (personalActions.length > 0 || written.has('local') || shortcuts.some((action) => action.source === 'local')) {
        written.add('local');
        await window.electronAPI.boardConfig.setShortcuts(personalActions, 'local');
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: t`Couldn't save shortcuts`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    }

    // Reload directly instead of waiting for boardConfig:changed event
    // (which would trigger full column reconciliation unnecessarily)
    await useBoardStore.getState().loadShortcuts();
  }, [shortcuts, t]);

  const updateAndSave = useCallback((index: number, partial: Partial<ShortcutEditState>) => {
    const updated = localActions.map((action, mapIndex) =>
      mapIndex === index ? { ...action, ...partial } : action,
    );
    setLocalActions(updated);
    void saveActions(updated);
  }, [localActions, saveActions]);

  const addAction = useCallback(() => {
    const newAction: ShortcutEditState = {
      // Stays English: it is written into the config, and the user renames it.
      label: 'New Action',
      icon: 'hammer',
      command: '',
      source: 'team',
    };
    const updated = [...localActions, newAction];
    setLocalActions(updated);
    setEditingIndex(updated.length - 1);
    void saveActions(updated);
  }, [localActions, saveActions]);

  const duplicateAction = useCallback((index: number) => {
    const source = localActions[index];
    const suffix = t({ message: 'copy', context: 'duplicated shortcut name' });
    const copy: ShortcutEditState = {
      ...source,
      id: undefined,
      label: copyName(source.label, localActions.map((action) => action.label), suffix),
    };
    const updated = [...localActions.slice(0, index + 1), copy, ...localActions.slice(index + 1)];
    setLocalActions(updated);
    setEditingIndex(index + 1);
    void saveActions(updated);
  }, [localActions, saveActions, t]);

  const removeAction = useCallback((index: number) => {
    setLocalActions((previous) => {
      const updated = previous.filter((_action, filterIndex) => filterIndex !== index);
      void saveActions(updated);
      return updated;
    });
    setEditingIndex(null);
  }, [saveActions]);

  const updateAction = useCallback((index: number, partial: Partial<ShortcutEditState>) => {
    setLocalActions((previous) =>
      previous.map((action, mapIndex) =>
        mapIndex === index ? { ...action, ...partial } : action,
      ),
    );
  }, []);

  // Saves on leaving a field; the editor stays open until its row is clicked.
  const commitEdit = useCallback(() => {
    void saveActions(localActions);
  }, [localActions, saveActions]);

  // Closing Settings with Escape or its shortcut unmounts a focused field without
  // a blur, so an open row is saved here (ui-conventions.md, the unmount flush).
  const flushRef = useRef<() => void>(() => {});
  useEffect(() => {
    flushRef.current = () => { if (editingIndex !== null) commitEdit(); };
  });
  useEffect(() => () => flushRef.current(), []);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = localActions.findIndex((action, index) => getSortableId(action, index) === active.id);
    const newIndex = localActions.findIndex((action, index) => getSortableId(action, index) === over.id);
    if (oldIndex === -1 || newIndex === -1) return;

    const reordered = arrayMove(localActions, oldIndex, newIndex);
    setLocalActions(reordered);

    // Update editing index to follow the moved item
    if (editingIndex === oldIndex) {
      setEditingIndex(newIndex);
    } else if (editingIndex !== null) {
      if (oldIndex < editingIndex && newIndex >= editingIndex) {
        setEditingIndex(editingIndex - 1);
      } else if (oldIndex > editingIndex && newIndex <= editingIndex) {
        setEditingIndex(editingIndex + 1);
      }
    }

    void saveActions(reordered);
  }, [localActions, editingIndex, saveActions]);

  const sortableIds = localActions.map((action, index) => getSortableId(action, index));
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();

  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<Hammer size={16} />}
        label={t`Shortcuts`}
        description={t`Custom commands in the task window's header and menu.`}
        searchIds={['shortcuts']}
      >
      <DndContext key={hmrGeneration} sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
            {localActions.map((action, index) => {
              const sortableId = getSortableId(action, index);
              return (
                <SortableActionItem
                  key={sortableId}
                  action={action}
                  sortableId={sortableId}
                  isEditing={editingIndex === index}
                  onToggleEdit={() => {
                    if (editingIndex === index) commitEdit();
                    setEditingIndex(editingIndex === index ? null : index);
                  }}
                  onRemove={() => removeAction(index)}
                  onDuplicate={() => duplicateAction(index)}
                  onUpdate={(partial) => updateAction(index, partial)}
                  onUpdateAndSave={(partial) => updateAndSave(index, partial)}
                  onCommitEdit={commitEdit}
                />
              );
            })}
        </SortableContext>
      </DndContext>

      <SavedListFooter
        addLabel={t`Add shortcut`}
        addIcon={<Plus size={13} aria-hidden="true" />}
        onAdd={addAction}
        addTestId="add-shortcut"
      />
      </SettingsCard>
    </div>
  );
}
