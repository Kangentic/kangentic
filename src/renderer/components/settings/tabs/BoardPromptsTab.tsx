import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useLingui, Trans } from '@lingui/react/macro';
import { CopyPlus, Feather, GripVertical, MessageSquareText, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  BUILT_IN_BOARD_PROMPT_ID, DEFAULT_BOARD_PROMPT_ICON, isBuiltInBoardPromptCustomized, isValidBoardPromptContent,
  resolveBoardPrompts, type BoardPrompt, type BoardPromptChange,
} from '../../../../shared/board/board-prompts';
import type { ConfigSetResult } from '../../../../shared/types';
import { boardPromptName } from '../../../utils/board-prompt-name';
import { RegistryIcon } from '../../../utils/swimlane-icons';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { IntentKeyboardSensor } from '../../../utils/intent-keyboard-sensor';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { IconPickerDialog } from '../../dialogs/IconPickerDialog';
import { Tooltip } from '../../Tooltip';
import { copyName } from './board-prompt-copy-name';
import { settingProps } from '../settings-registry';
import { CardAddRow, CardTile, SettingsCard } from '../settings-card';
import { INPUT_CLASS } from '../shared';

const SECONDARY_BUTTON_CLASS = 'inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded border border-edge-input bg-surface-control px-2.5 py-1 text-xs text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg disabled:cursor-default disabled:opacity-50';
/** The row actions Settings > SSH uses, so the app has one look for them. */
const ROW_ACTION_CLASS = 'rounded p-1.5 text-fg-faint hover:text-fg hover:bg-surface-hover transition-colors disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint';
const ROW_REMOVE_CLASS = 'rounded p-1.5 text-fg-faint hover:text-danger hover:bg-danger/10 transition-colors disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint';

type Draft = { kind: 'create' | 'update'; prompt: BoardPrompt };

interface PromptEditorProps {
  draft: Draft;
  saving: boolean;
  builtInCustomized: boolean;
  onEdit: (patch: Partial<BoardPrompt>) => void;
  onCancel: () => void;
  onSave: () => void;
  onRestoreDefault: () => void;
}

/** The editor, in the place of the row it edits, or above Add prompt for a new one. */
function PromptEditor({ draft, saving, builtInCustomized, onEdit, onCancel, onSave, onRestoreDefault }: PromptEditorProps) {
  const { t } = useLingui();
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const editingBuiltIn = draft.prompt.id === BUILT_IN_BOARD_PROMPT_ID;

  useEffect(() => {
    nameInput.current?.focus();
  }, []);

  return (
    <CardTile testId="board-prompt-editor">
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!isValidBoardPromptContent(draft.prompt.name, draft.prompt.body)) {
          setInvalid(true);
          return;
        }
        onSave();
      }}>
        <fieldset disabled={saving} className="space-y-3">
          <div className="flex items-end gap-2">
            <Tooltip label={t`Choose icon`}>
              <button
                type="button"
                data-testid="board-prompt-icon"
                aria-label={t`Choose icon`}
                className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded border border-edge-input bg-surface-control text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg"
                onClick={() => setShowIconPicker(true)}
              >
                <RegistryIcon name={draft.prompt.icon} fallback={MessageSquareText} size={15} />
              </button>
            </Tooltip>
            <label className="block min-w-0 flex-1 text-xs text-fg-muted">
              <Trans>Name</Trans>
              <input
                ref={nameInput}
                type="text"
                data-testid="board-prompt-name"
                className={`${INPUT_CLASS} mt-1`}
                value={boardPromptName(draft.prompt)}
                onChange={(event) => { setInvalid(false); onEdit({ name: event.target.value }); }}
              />
            </label>
          </div>
          <label className="block text-xs text-fg-muted">
            <Trans>Message</Trans>
            <textarea
              data-testid="board-prompt-body"
              className={`${INPUT_CLASS} mt-1 resize-y`}
              rows={5}
              value={draft.prompt.body}
              onChange={(event) => { setInvalid(false); onEdit({ body: event.target.value }); }}
            />
          </label>
          {invalid && <p role="alert" className="text-sm text-danger"><Trans>Enter a name and a plain-text message.</Trans></p>}
          <div className="flex items-center justify-end gap-2">
            {editingBuiltIn && builtInCustomized && (
              <button type="button" data-testid="board-prompt-restore" onClick={onRestoreDefault} className={`${SECONDARY_BUTTON_CLASS} mr-auto`}>
                <Trans>Restore default</Trans>
              </button>
            )}
            <button type="button" data-testid="board-prompt-cancel" onClick={onCancel} className={SECONDARY_BUTTON_CLASS}>
              <Trans>Cancel</Trans>
            </button>
            <button type="submit" data-testid="board-prompt-save" className="cursor-pointer rounded bg-accent-emphasis px-3 py-1 text-xs font-medium text-accent-on enabled:hover:bg-accent disabled:cursor-default disabled:opacity-50">
              <Trans>Save</Trans>
            </button>
          </div>
        </fieldset>
      </form>
      {showIconPicker && (
        <IconPickerDialog
          selectedIcon={draft.prompt.icon}
          hideNone
          onSelect={(icon) => { if (icon) onEdit({ icon }); setShowIconPicker(false); }}
          onClose={() => setShowIconPicker(false)}
        />
      )}
    </CardTile>
  );
}

interface PromptRowProps {
  prompt: BoardPrompt;
  actionsDisabled: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
}

function PromptRow({ prompt, actionsDisabled, onEdit, onDuplicate, onRemove }: PromptRowProps) {
  const { t } = useLingui();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: prompt.id, disabled: actionsDisabled });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition: transition || undefined,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 10 : undefined,
    position: 'relative',
  };
  const name = boardPromptName(prompt);
  const builtIn = prompt.id === BUILT_IN_BOARD_PROMPT_ID;
  const editLabel = builtIn ? t`Customize` : t`Edit`;
  return (
    <CardTile ref={setNodeRef} style={style} testId={`board-prompt-row-${prompt.id}`} className="flex items-center gap-2">
      {/* light-dismiss-ok: the settings panel mounts as a SIBLING of AppLayout's marked shell
          subtree, so a click in it resolves to no `data-dismiss-layer` scope and cannot dismiss
          a task window; the grip needs no marker of its own. */}
      {/* select-none-ok: the grip draws an icon and no text. */}
      <div
        className="flex shrink-0 cursor-grab active:cursor-grabbing text-fg-disabled hover:text-fg-muted"
        aria-label={t`Reorder ${name}`}
        data-testid={`board-prompt-grip-${prompt.id}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical size={14} />
      </div>
      <RegistryIcon name={prompt.icon} fallback={MessageSquareText} size={15} className="shrink-0 text-fg-muted" />
      <span className="min-w-0 flex-1 truncate text-sm text-fg">{name}</span>
      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip label={editLabel}>
          <button
            type="button"
            data-testid={`board-prompt-edit-${prompt.id}`}
            aria-label={editLabel}
            className={ROW_ACTION_CLASS}
            disabled={actionsDisabled}
            onClick={onEdit}
          >
            <Pencil size={14} />
          </button>
        </Tooltip>
        <Tooltip label={t`Duplicate`}>
          <button
            type="button"
            data-testid={`board-prompt-duplicate-${prompt.id}`}
            aria-label={t`Duplicate`}
            className={ROW_ACTION_CLASS}
            disabled={actionsDisabled}
            onClick={onDuplicate}
          >
            <CopyPlus size={14} />
          </button>
        </Tooltip>
        {/* The built-in cannot be removed. Its slot stays empty so every row's actions line up. */}
        {builtIn ? <span aria-hidden="true" className="w-[26px]" /> : (
          <Tooltip label={t`Remove`}>
            <button
              type="button"
              data-testid={`board-prompt-delete-${prompt.id}`}
              aria-label={t`Remove`}
              className={ROW_REMOVE_CLASS}
              disabled={actionsDisabled}
              onClick={onRemove}
            >
              <Trash2 size={14} />
            </button>
          </Tooltip>
        )}
      </div>
    </CardTile>
  );
}

export function BoardPromptsTab({ library, onChange }: {
  library: unknown;
  onChange: (change: BoardPromptChange) => Promise<ConfigSetResult>;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BoardPrompt | null>(null);
  // A drag's order shows at once, before its write lands and the library catches up.
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const writeInFlight = useRef(false);
  // Each keystroke in the editor re-renders the tab; the saved library only changes on a write.
  const saved = useMemo(() => resolveBoardPrompts(library), [library]);
  const builtInCustomized = useMemo(() => isBuiltInBoardPromptCustomized(library), [library]);
  const prompts = useMemo(() => pendingOrder
    ? pendingOrder.map((id) => saved.find((prompt) => prompt.id === id)).filter((prompt): prompt is BoardPrompt => prompt !== undefined)
    : saved, [pendingOrder, saved]);
  const busy = draft !== null || saving;

  // The grip carries dnd-kit's attributes (a Tab stop announced as sortable), so
  // it gets the shared keyboard sensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();

  const save = async (change: BoardPromptChange): Promise<boolean> => {
    if (writeInFlight.current) return false;
    writeInFlight.current = true;
    setSaving(true);
    try {
      const result = await onChange(change);
      return result.persisted;
    } finally {
      writeInFlight.current = false;
      setSaving(false);
    }
  };

  const saveDraft = async (change: BoardPromptChange) => {
    if (await save(change)) setDraft(null);
  };

  const startCopy = (source: BoardPrompt) => {
    const suffix = t({ message: 'copy', context: 'duplicated prompt name' });
    setDraft({ kind: 'create', prompt: {
      id: crypto.randomUUID(),
      name: copyName(boardPromptName(source), prompts.map(boardPromptName), suffix),
      body: source.body,
      icon: source.icon,
    } });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = prompts.map((prompt) => prompt.id);
    const oldIndex = ids.indexOf(String(active.id));
    const newIndex = ids.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(ids, oldIndex, newIndex);
    setPendingOrder(reordered);
    void save({ kind: 'reorder', ids: reordered }).finally(() => setPendingOrder(null));
  };

  const deleteTargetName = deleteTarget ? boardPromptName(deleteTarget) : '';
  const editDraft = (patch: Partial<BoardPrompt>) => setDraft((previous) => previous && { ...previous, prompt: { ...previous.prompt, ...patch } });
  const cancelDraft = () => setDraft(null);
  const restoreDefault = () => void saveDraft({ kind: 'reset-built-in' });
  // What both editors share: one in place of the row it edits, one above Add prompt.
  const editorProps = { saving, builtInCustomized, onEdit: editDraft, onCancel: cancelDraft, onRestoreDefault: restoreDefault };

  return (
    <>
    <SettingsCard
      {...settingProps('boardPrompts')}
      icon={<Feather size={15} aria-hidden="true" />}
    >
      <DndContext key={hmrGeneration} sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={prompts.map((prompt) => prompt.id)} strategy={verticalListSortingStrategy}>
          {/* An HMR re-key remounts this editor (focus back to Name, icon picker shut);
              its draft lives here, so nothing typed is lost. Dev only, accepted. */}
          {prompts.map((prompt) => (draft?.kind === 'update' && draft.prompt.id === prompt.id
            ? <PromptEditor key={draft.prompt.id} draft={draft} onSave={() => void saveDraft(draft)} {...editorProps} />
            : (
              <PromptRow
                key={prompt.id}
                prompt={prompt}
                actionsDisabled={busy}
                onEdit={() => setDraft({ kind: 'update', prompt })}
                onDuplicate={() => startCopy(prompt)}
                onRemove={() => setDeleteTarget(prompt)}
              />
            )))}
        </SortableContext>
      </DndContext>
      {draft?.kind === 'create' && <PromptEditor key={draft.prompt.id} draft={draft} onSave={() => void saveDraft(draft)} {...editorProps} />}
      <CardAddRow
        testId="board-prompt-new"
        disabled={busy}
        onClick={() => setDraft({ kind: 'create', prompt: { id: crypto.randomUUID(), name: '', body: '', icon: DEFAULT_BOARD_PROMPT_ICON } })}
      >
        <Plus size={13} aria-hidden="true" />
        <Trans>Add prompt</Trans>
      </CardAddRow>
    </SettingsCard>
    {deleteTarget && (
      <ConfirmDialog
        title={t`Remove prompt`}
        message={t`Remove ${deleteTargetName}? This can't be undone.`}
        confirmLabel={t`Remove`}
        variant="danger"
        testId="board-prompt-delete-confirm"
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          void save({ kind: 'delete', id: target.id });
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    )}
    </>
  );
}
