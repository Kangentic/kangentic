import { useState, useEffect, useRef } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { DND_ACCESSIBILITY } from '../../../utils/dnd-accessibility';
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
  id: string;
  source: 'team' | 'local';
}

/** The open row as typed, before it is saved. */
interface ShortcutDraft extends ShortcutEditState {
  /** Opened with Add shortcut and not saved yet: it saves once it has a label and a command. */
  isNew: boolean;
  /** The last save was refused for a blank label or command, shown under the editor. */
  error: boolean;
}

/**
 * The saved list as rows. A hand-written entry may have no id, repeat the id of the entry it
 * was copied from, or leave out its label or command. Every row needs its own id, which is what
 * a save and a Remove find it by, and text in both fields.
 */
function rowsOf(shortcuts: (ShortcutConfig & { source: 'team' | 'local' })[]): ShortcutEditState[] {
  const taken = new Set<string>();
  return shortcuts.map((action) => {
    const id = action.id && !taken.has(action.id) ? action.id : crypto.randomUUID();
    taken.add(id);
    return { ...action, id, label: action.label ?? '', command: action.command ?? '' };
  });
}

function draftOf(action: ShortcutEditState, isNew: boolean): ShortcutDraft {
  return { ...action, isNew, error: false };
}

/** The shortcut a draft saves as. */
function shortcutOf({ isNew: _isNew, error: _error, ...action }: ShortcutDraft): ShortcutEditState {
  return action;
}

/** Strip `source` from edit state to get a plain ShortcutConfig. */
function stripSource({ source: _source, ...rest }: ShortcutEditState): ShortcutConfig {
  return rest;
}

function isComplete(action: ShortcutConfig): boolean {
  return action.label.trim() !== '' && action.command.trim() !== '';
}

/**
 * Put a new shortcut where the list will read it back: Team shortcuts come before
 * Personal ones, and a row that moved as it saved would slide out from under a click.
 */
function withAdded(actions: ShortcutEditState[], added: ShortcutEditState): ShortcutEditState[] {
  const index = added.source === 'local'
    ? actions.length
    : actions.map((action) => action.source).lastIndexOf('team') + 1;
  return [...actions.slice(0, index), added, ...actions.slice(index)];
}

// --- Sortable item component ---

interface SortableActionItemProps {
  action: ShortcutEditState;
  isEditing: boolean;
  isNew: boolean;
  /** A blank label or command was refused, shown under the editor. */
  refused: boolean;
  onToggleEdit: () => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onUpdate: (partial: Partial<ShortcutEditState>) => void;
  onUpdateAndSave: (partial: Partial<ShortcutEditState>) => void;
  onCommitEdit: () => void;
}

function SortableActionItem({
  action,
  isEditing,
  isNew,
  refused,
  onToggleEdit,
  onRemove,
  onDuplicate,
  onUpdate,
  onUpdateAndSave,
  onCommitEdit,
}: SortableActionItemProps) {
  const { t } = useLingui();
  const insertRef = useRef<TemplateTextFieldInsert | null>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  // A new shortcut starts at its label; an existing one opens without moving focus.
  useEffect(() => {
    if (isNew) labelInput.current?.focus();
  }, [isNew]);
  const tag: SavedItemTag = action.source === 'local' ? 'personal' : 'team';

  return (
    <SavedItemRow
      sortableId={action.id}
      name={action.label}
      namePlaceholder={isNew ? t`New shortcut` : undefined}
      glyph={<ShortcutGlyph name={action.icon} size={15} className="shrink-0 text-fg-muted" />}
      tag={tag}
      open={isEditing}
      unsaved={isNew}
      onToggle={onToggleEdit}
      onDuplicate={onDuplicate}
      onRemove={onRemove}
      testIdPrefix="shortcut"
      testIdSuffix={action.id}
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
            ref={labelInput}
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
      {refused && (
        <p role="alert" data-testid="shortcut-error" className="text-sm text-danger">
          <Trans>Enter a label and a command.</Trans>
        </p>
      )}
    </SavedItemRow>
  );
}

// --- Main tab component ---

export function ShortcutsTab() {
  const { t } = useLingui();
  const shortcuts = useBoardStore((state) => state.shortcuts);
  // A local copy of the store's shortcuts, re-copied whenever the store array
  // changes. It holds only what is saved; what is being typed is in `draft`.
  // Done during render against the array last copied (React's "adjusting state
  // when a prop changes" pattern) rather than in an effect, so the list never
  // paints a stale copy for a frame.
  const [localActions, setLocalActions] = useState<ShortcutEditState[]>(() => rowsOf(shortcuts));
  const [copiedShortcuts, setCopiedShortcuts] = useState(shortcuts);
  const [draft, setDraft] = useState<ShortcutDraft | null>(null);
  if (shortcuts !== copiedShortcuts) {
    setCopiedShortcuts(shortcuts);
    setLocalActions(rowsOf(shortcuts));
  }
  // The files this tab has written, so a list emptied before the reload still writes its file.
  const writtenTargets = useRef(new Set<'team' | 'local'>());
  // The last save failed, so leaving a field sends its row again even if nothing changed since.
  const saveFailed = useRef(false);

  // The row grip carries dnd-kit's attributes (a Tab stop announced as
  // sortable), so it gets the shared keyboard sensor. Never the stock
  // KeyboardSensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  // One save at a time, in the order they were asked for: a blur and a click can land together.
  const saveChain = useRef<Promise<void>>(Promise.resolve());

  const writeFiles = async (actions: ShortcutEditState[]): Promise<void> => {
    const listFor = (target: 'team' | 'local'): ShortcutConfig[] =>
      actions.filter((action) => action.source === target).map(stripSource);
    const savedCount = (target: 'team' | 'local'): number =>
      shortcuts.filter((action) => action.source === target).length;

    // Save team and local actions separately, the file that gains a shortcut first. A save
    // is refused when its file exists but cannot be read (merge conflict markers, say), rather
    // than replaced, and a shortcut on its way there must still be in the file it is leaving.
    const targets: ('team' | 'local')[] = listFor('local').length > savedCount('local') ? ['local', 'team'] : ['team', 'local'];
    try {
      for (const target of targets) {
        const list = listFor(target);
        if (list.length === 0 && savedCount(target) === 0 && !writtenTargets.current.has(target)) continue;
        writtenTargets.current.add(target);
        await window.electronAPI.boardConfig.setShortcuts(list, target);
      }
      saveFailed.current = false;
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      saveFailed.current = true;
      useToastStore.getState().addToast({
        title: t`Couldn't save shortcuts`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    }
  };

  const saveActions = (actions: ShortcutEditState[]): void => {
    const saved = saveChain.current.then(() => writeFiles(actions));
    saveChain.current = saved;
    // Reload directly instead of waiting for boardConfig:changed event
    // (which would trigger full column reconciliation unnecessarily).
    // A save queued behind this one reloads for both.
    void saved.then(() => {
      if (saveChain.current === saved) void useBoardStore.getState().loadShortcuts();
    });
  };

  /**
   * Save the open row as it stands, when it differs from what is saved. A blank
   * label or command saves nothing: a new shortcut waits for both without a word
   * (closing its row is what shows the error), and a saved one shows the error and
   * keeps what it had. True when nothing is left unsaved.
   */
  const commit = (current: ShortcutDraft): boolean => {
    const next = shortcutOf(current);
    if (!current.isNew) {
      const before = localActions.find((action) => action.id === current.id);
      if (!before) return true;
      const changed = before.label !== next.label || before.command !== next.command
        || before.icon !== next.icon || before.source !== next.source;
      if (!changed && !saveFailed.current) return true;
    }
    if (!isComplete(next)) {
      if (!current.isNew) setDraft((latest) => (latest?.id === current.id ? { ...latest, error: true } : latest));
      return false;
    }
    const updated = current.isNew
      ? withAdded(localActions, next)
      : localActions.map((action) => (action.id === current.id ? next : action));
    setLocalActions(updated);
    setDraft((latest) => (latest?.id === current.id ? { ...latest, isNew: false, error: false } : latest));
    saveActions(updated);
    return true;
  };

  const toggle = (action: ShortcutEditState): void => {
    if (draft?.id === action.id) {
      const untouched = draft.isNew && draft.label.trim() === '' && draft.command.trim() === '';
      if (untouched || commit(draft)) setDraft(null);
      else setDraft({ ...draft, error: true });
      return;
    }
    if (draft) commit(draft);
    setDraft(draftOf(action, false));
  };

  const editDraft = (patch: Partial<ShortcutEditState>): void => {
    setDraft((current) => current && { ...current, ...patch, error: false });
  };

  const editAndCommit = (patch: Partial<ShortcutEditState>): void => {
    if (!draft) return;
    const next = { ...draft, ...patch };
    setDraft(next);
    commit(next);
  };

  const startNew = (): void => {
    // A half-typed new shortcut keeps its text. The new id mounts its row again,
    // which puts focus back on its label.
    if (draft?.isNew && !isComplete(draft)) {
      setDraft({ ...draft, id: crypto.randomUUID(), error: false });
      return;
    }
    if (draft) commit(draft);
    setDraft(draftOf({ id: crypto.randomUUID(), label: '', icon: 'hammer', command: '', source: 'team' }, true));
  };

  const duplicate = (source: ShortcutEditState): void => {
    const suffix = t({ message: 'copy', context: 'duplicated shortcut name' });
    const copy: ShortcutEditState = {
      ...source,
      id: crypto.randomUUID(),
      label: copyName(source.label, localActions.map((action) => action.label), suffix),
    };
    // A blank entry's copy waits to be filled in, as a new shortcut does.
    if (!isComplete(copy)) {
      setDraft(draftOf(copy, true));
      return;
    }
    const index = localActions.findIndex((action) => action.id === source.id);
    const updated = [...localActions.slice(0, index + 1), copy, ...localActions.slice(index + 1)];
    setLocalActions(updated);
    setDraft(draftOf(copy, false));
    saveActions(updated);
  };

  const remove = (action: ShortcutEditState): void => {
    if (draft?.id === action.id) {
      setDraft(null);
      if (draft.isNew) return;
    }
    const updated = localActions.filter((candidate) => candidate.id !== action.id);
    setLocalActions(updated);
    saveActions(updated);
  };

  // Closing Settings with Escape or its shortcut unmounts a focused field without
  // a blur, so an open row is saved here (ui-conventions.md, the unmount flush).
  const flushRef = useRef<() => void>(() => {});
  useEffect(() => {
    flushRef.current = () => { if (draft) commit(draft); };
  });
  useEffect(() => () => flushRef.current(), []);

  const handleDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = localActions.findIndex((action) => action.id === active.id);
    const newIndex = localActions.findIndex((action) => action.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;

    const reordered = arrayMove(localActions, oldIndex, newIndex);
    setLocalActions(reordered);
    saveActions(reordered);
  };

  const sortableIds = localActions.map((action) => action.id);
  // A new shortcut is drawn as one of the rows, so saving it leaves its editor mounted.
  const rows = draft?.isNew ? withAdded(localActions, draft) : localActions;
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
      <DndContext accessibility={DND_ACCESSIBILITY} key={hmrGeneration} sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
            {rows.map((action) => {
              const open = draft?.id === action.id ? draft : null;
              return (
                <SortableActionItem
                  key={action.id}
                  action={open ?? action}
                  isEditing={open !== null}
                  isNew={open?.isNew ?? false}
                  refused={open?.error ?? false}
                  onToggleEdit={() => toggle(action)}
                  onRemove={() => remove(action)}
                  onDuplicate={() => duplicate(action)}
                  onUpdate={editDraft}
                  onUpdateAndSave={editAndCommit}
                  onCommitEdit={() => { if (draft) commit(draft); }}
                />
              );
            })}
        </SortableContext>
      </DndContext>

      <SavedListFooter
        addLabel={t`Add shortcut`}
        addIcon={<Plus size={13} aria-hidden="true" />}
        onAdd={startNew}
        addTestId="add-shortcut"
      />
      </SettingsCard>
    </div>
  );
}
