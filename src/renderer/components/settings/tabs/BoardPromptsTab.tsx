import { useEffect, useMemo, useRef, useState } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { DND_ACCESSIBILITY } from '../../../utils/dnd-accessibility';
import { useLingui, Trans } from '@lingui/react/macro';
import { Check, ChevronDown, Feather, MessageSquareText, Plus } from 'lucide-react';
import {
  DEFAULT_BOARD_PROMPT_ICON, PROMPT_STARTERS, isValidBoardPromptContent, removedPromptStarters, resolveBoardPrompts,
  type BoardPrompt, type BoardPromptChange, type BoardPromptChangeResult, type BoardPromptFiles, type BoardPromptRefusal,
  type BoardPromptScope,
} from '../../../../shared/board/board-prompts';
import { useProjectBoardPromptFiles } from '../../../hooks/useProjectBoardPrompts';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { translateText } from '../../../i18n/translate';
import { RegistryIcon } from '../../../utils/swimlane-icons';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { IntentKeyboardSensor } from '../../../utils/intent-keyboard-sensor';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { OverlayPopover } from '../../OverlayPopover';
import { SegmentedControl } from '../../SegmentedControl';
import { TemplateTextField, type TemplateTextFieldInsert } from '../../TemplateTextField';
import { TemplateVariablePicker } from '../../TemplateVariablePicker';
import { copyName } from '../saved-item-copy-name';
import { settingProps } from '../settings-registry';
import { CardTile, SettingsCard } from '../settings-card';
import { FOOTER_SECONDARY_CLASS, IconSquareButton, SavedItemRow, SavedListFooter } from '../saved-list';
import { INPUT_CLASS } from '../shared';

/** The prompt being edited, as typed, before it is saved. */
interface PromptDraft {
  id: string;
  name: string;
  body: string;
  icon: string;
  scope: BoardPromptScope;
  /** Added with Add prompt and not saved yet: it saves once it has a name and a message. */
  isNew: boolean;
  /** Why the last save was refused, shown under the editor. */
  error: string | null;
}

type ChangeHandler = (change: BoardPromptChange) => Promise<BoardPromptChangeResult | null>;

function sameIds(prompts: BoardPrompt[], ids: string[]): boolean {
  return prompts.length === ids.length && prompts.every((prompt, index) => prompt.id === ids[index]);
}

function draftOf(prompt: BoardPrompt): PromptDraft {
  return { id: prompt.id, name: prompt.name, body: prompt.body, icon: prompt.icon, scope: prompt.file ?? 'team', isNew: false, error: null };
}

/** The editor: icon and name on one row, the message with its variables, then where it is saved. */
function PromptEditor({ draft, onEdit, onCommit, onScope, onIcon }: {
  draft: PromptDraft;
  onEdit: (patch: Partial<Pick<PromptDraft, 'name' | 'body'>>) => void;
  onCommit: () => void;
  onScope: (scope: BoardPromptScope) => void;
  onIcon: (icon: string) => void;
}) {
  const { t } = useLingui();
  const nameInput = useRef<HTMLInputElement>(null);
  const insertRef = useRef<TemplateTextFieldInsert | null>(null);
  // A new prompt starts at its name; an existing one opens without moving focus.
  const startsEmpty = draft.isNew;
  useEffect(() => {
    if (startsEmpty) nameInput.current?.focus();
  }, [startsEmpty]);
  const glyph = <RegistryIcon name={draft.icon} fallback={MessageSquareText} size={15} />;

  return (
    <>
      <div className="flex items-end gap-2">
        <IconSquareButton glyph={glyph} selectedIcon={draft.icon} onSelect={onIcon} testId="board-prompt-icon" />
        <label className="block min-w-0 flex-1 text-xs text-fg-muted">
          <Trans>Name</Trans>
          <input
            ref={nameInput}
            type="text"
            data-testid="board-prompt-name"
            className={`${INPUT_CLASS} mt-1`}
            value={draft.name}
            onChange={(event) => onEdit({ name: event.target.value })}
            onBlur={onCommit}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
          />
        </label>
      </div>
      <div className="text-xs text-fg-muted">
        <Trans>Message</Trans>
        <div className="mt-1 flex">
          <div className="min-w-0 flex-1">
            <TemplateTextField
              value={draft.body}
              onChange={(body) => onEdit({ body })}
              onBlur={onCommit}
              context="spawn"
              testId="board-prompt-body"
              ariaLabel={t`Message`}
              rows={5}
              insertRef={insertRef}
              joinedRight
            />
          </div>
          <TemplateVariablePicker
            context="spawn"
            testId="board-prompt-variable"
            onInsert={(chip) => insertRef.current?.(chip)}
          />
        </div>
      </div>
      <SegmentedControl<BoardPromptScope>
        options={[
          { value: 'team', label: t({ message: 'Team', context: 'saved item scope' }), tip: t`Shared with the team in kangentic.json` },
          { value: 'personal', label: t({ message: 'Personal', context: 'saved item scope' }), tip: t`Only yours, in kangentic.local.json` },
        ]}
        value={draft.scope}
        onChange={onScope}
        ariaLabel={t`Scope`}
        testId="board-prompt-scope"
        quiet
        fullWidth
      />
      {draft.error && <p role="alert" data-testid="board-prompt-error" className="text-sm text-danger">{draft.error}</p>}
    </>
  );
}

/** The Presets menu: the starters, a check on each one listed; a pick puts a removed one back. */
function PresetsMenu({ removed, disabled, onAdd }: {
  removed: ReadonlySet<string>;
  disabled: boolean;
  onAdd: (starterId: (typeof PROMPT_STARTERS)[number]['id']) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(triggerRef, menuRef, open, {
    mode: 'dropdown', strategy: 'fixed', matchTriggerWidth: true,
  });

  useEffect(() => {
    if (!open) return;
    // The menu is portaled out of the trigger's subtree, so both refs count as inside.
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKey, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="board-prompt-presets"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        className={FOOTER_SECONDARY_CLASS}
      >
        <Trans>Presets</Trans>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        className="fixed z-[2147483646] max-h-[320px] overflow-y-auto rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl"
        data-testid="board-prompt-presets-menu"
      >
        {PROMPT_STARTERS.map((starter) => {
          const listed = !removed.has(starter.id);
          return (
            <button
              key={starter.id}
              type="button"
              data-testid={`board-prompt-preset-${starter.id}`}
              data-listed={listed ? 'true' : 'false'}
              aria-disabled={listed}
              onClick={() => {
                if (listed) return;
                onAdd(starter.id);
                setOpen(false);
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                listed ? 'cursor-default text-fg-muted' : 'cursor-pointer text-fg-tertiary hover:bg-surface-hover hover:text-fg'
              }`}
            >
              <RegistryIcon name={starter.icon} fallback={MessageSquareText} size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{translateText(starter.name)}</span>
              {listed && <Check size={13} aria-hidden="true" className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </OverlayPopover>
    </>
  );
}

export function BoardPromptsTab({ projectPath, onChange }: { projectPath: string; onChange: ChangeHandler }) {
  const { t } = useLingui();
  const files = useProjectBoardPromptFiles(projectPath);
  const saved = useMemo(() => (files ? resolveBoardPrompts(files, translateText) : []), [files]);
  const removed = useMemo(() => new Set<string>(files ? removedPromptStarters(files) : []), [files]);
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BoardPrompt | null>(null);
  // A drag's order shows at once and stays until the list reads the write back.
  // Main tells the windows before it answers, so the answer lands before that read.
  // `basis` is the list the order was shown over; a list read since replaces it.
  const [pendingOrder, setPendingOrder] = useState<{ ids: string[]; basis: BoardPrompt[] } | null>(null);
  if (pendingOrder && (pendingOrder.basis !== saved || sameIds(saved, pendingOrder.ids))) setPendingOrder(null);
  // One write at a time, in the order they were asked for: a blur and a click can land together.
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());
  // New prompts a create has saved, so a second save of the same draft updates it.
  const createdIds = useRef(new Set<string>());
  // What was last sent for each new prompt, so a blur that changed nothing sends nothing.
  const sentContent = useRef(new Map<string, string>());

  const prompts = useMemo(() => pendingOrder
    ? pendingOrder.ids.map((id) => saved.find((prompt) => prompt.id === id)).filter((prompt): prompt is BoardPrompt => prompt !== undefined)
    : saved, [pendingOrder, saved]);

  // The grip carries dnd-kit's attributes (a Tab stop announced as sortable), so
  // it gets the shared keyboard sensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();

  const refusalText = (refusal: BoardPromptRefusal): string => {
    switch (refusal.reason) {
      case 'invalid': return t`Enter a name and a plain-text message.`;
      case 'duplicate-name': return t`Another prompt already has this name.`;
      case 'stale': return t`This prompt changed elsewhere. Open it again to edit it.`;
    }
  };

  /**
   * Run one change after any in flight. A function is called when the change's
   * turn comes, so it can read what the writes ahead of it saved. Resolves to the
   * refusal text, null once saved, or undefined when the write failed.
   */
  const send = (
    request: BoardPromptChange | (() => BoardPromptChange),
    onSaved?: (change: BoardPromptChange, files: BoardPromptFiles) => void,
  ): Promise<string | null | undefined> => {
    const run = async (): Promise<string | null | undefined> => {
      setSaving(true);
      try {
        const change = typeof request === 'function' ? request() : request;
        const result = await onChange(change);
        if (!result) return undefined;
        if (result.ok) onSaved?.(change, result.files);
        return result.ok ? null : refusalText(result);
      } finally {
        setSaving(false);
      }
    };
    // report-ok: the chain only orders writes; `onChange` reports and toasts its own failure,
    // so a rejection reaching here was already reported, and the next write still runs.
    const next = writeChain.current.then(run, run);
    writeChain.current = next;
    return next;
  };

  /** Show a save's outcome on the draft it was for, if that draft is still open. */
  const settle = (id: string, outcome: string | null | undefined, savedNew: boolean): void => {
    if (outcome === undefined) return;
    setDraft((current) => {
      if (!current || current.id !== id) return current;
      return { ...current, error: outcome, isNew: savedNew && outcome === null ? false : current.isNew };
    });
  };

  /** Save the draft as it stands, when it differs from what is saved. True when nothing is left unsaved. */
  const commit = async (current: PromptDraft, scope?: BoardPromptScope): Promise<boolean> => {
    const input = { id: current.id, name: current.name, body: current.body, icon: current.icon };
    const before = saved.find((prompt) => prompt.id === current.id);
    if (current.isNew || (!before && createdIds.current.has(current.id))) {
      if (!isValidBoardPromptContent(current.name, current.body)) {
        // Saved once it has a name and a message; until then there is nothing to refuse.
        if (current.isNew) return current.name.trim() === '' && current.body.trim() === '';
        settle(current.id, refusalText({ reason: 'invalid' }), false);
        return false;
      }
      const content = JSON.stringify([input, scope ?? null]);
      if (sentContent.current.get(current.id) === content) return true;
      sentContent.current.set(current.id, content);
      // A blur and an icon pick can both save a new prompt before the first save
      // answers. Each decides at its turn in the chain, so only the first creates.
      const outcome = await send(
        () => createdIds.current.has(current.id)
          ? { kind: 'update', prompt: input, ...(scope ? { scope } : {}) }
          : { kind: 'create', prompt: input, scope: scope ?? current.scope },
        () => { createdIds.current.add(current.id); },
      );
      // A refused or failed save leaves the same content free to be sent again.
      if (outcome !== null) sentContent.current.delete(current.id);
      settle(current.id, outcome, true);
      return outcome === null;
    }
    if (!before) return true;
    const fieldsChanged = before.name !== current.name || before.body !== current.body || before.icon !== current.icon;
    if (!fieldsChanged && scope === undefined) return true;
    if (!isValidBoardPromptContent(current.name, current.body)) {
      settle(current.id, refusalText({ reason: 'invalid' }), false);
      return false;
    }
    const outcome = await send({ kind: 'update', prompt: input, ...(scope ? { scope } : {}) });
    settle(current.id, outcome, false);
    return outcome === null;
  };

  const toggle = (prompt: BoardPrompt): void => {
    if (draft?.id === prompt.id) {
      const closing = draft;
      void commit(closing).then((done) => {
        if (done) setDraft((current) => (current?.id === closing.id ? null : current));
      });
      return;
    }
    if (draft) void commit(draft);
    setDraft(draftOf(prompt));
  };

  const editDraft = (patch: Partial<Pick<PromptDraft, 'name' | 'body'>>): void => {
    setDraft((current) => current && { ...current, ...patch, error: null });
  };

  const changeScope = (scope: BoardPromptScope): void => {
    if (!draft) return;
    const next = { ...draft, scope };
    setDraft(next);
    if (!next.isNew) void commit(next, scope);
  };

  const changeIcon = (icon: string): void => {
    if (!draft) return;
    const next = { ...draft, icon };
    setDraft(next);
    void commit(next);
  };

  const startNew = (): void => {
    if (draft) void commit(draft);
    setDraft({ id: crypto.randomUUID(), name: '', body: '', icon: DEFAULT_BOARD_PROMPT_ICON, scope: 'team', isNew: true, error: null });
  };

  const duplicate = (source: BoardPrompt, index: number): void => {
    const suffix = t({ message: 'copy', context: 'duplicated prompt name' });
    const prompt = {
      id: crypto.randomUUID(),
      name: copyName(source.name, saved.map((candidate) => candidate.name), suffix),
      body: source.body,
      icon: source.icon,
    };
    const scope = source.file ?? 'team';
    // Inserted right after its source; `position` counts menu rows from 1.
    const created = (): void => { createdIds.current.add(prompt.id); };
    void send({ kind: 'create', prompt, scope, position: index + 2 }, created).then((outcome) => {
      if (outcome === null) setDraft({ ...prompt, scope, isNew: false, error: null });
    });
  };

  const remove = (prompt: BoardPrompt): void => {
    // A starter comes back from Presets, so it goes without asking; a prompt of your own does not.
    if (prompt.starterId) {
      if (draft?.id === prompt.id) setDraft(null);
      void send({ kind: 'delete', id: prompt.id });
      return;
    }
    setDeleteTarget(prompt);
  };

  const handleDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = prompts.map((prompt) => prompt.id);
    const oldIndex = ids.indexOf(String(active.id));
    const newIndex = ids.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(ids, oldIndex, newIndex);
    const basis = saved;
    setPendingOrder({ ids: reordered, basis });
    // The files may not hold the order exactly (Team comes before Personal), and
    // a write that changed nothing is never read back: show what was saved.
    const landed = (_change: BoardPromptChange, savedFiles: BoardPromptFiles): void => {
      const savedOrder = resolveBoardPrompts(savedFiles, translateText).map((prompt) => prompt.id);
      setPendingOrder((current) => (current?.basis === basis ? { ids: savedOrder, basis } : current));
    };
    void send({ kind: 'reorder', ids: reordered }, landed).then((outcome) => {
      if (outcome !== null) setPendingOrder((current) => (current?.basis === basis ? null : current));
    });
  };

  // Closing Settings with Escape or its shortcut unmounts a focused field without
  // a blur, so the draft is saved here (ui-conventions.md, the unmount flush).
  const flushRef = useRef<() => void>(() => {});
  useEffect(() => {
    flushRef.current = () => { if (draft) void commit(draft); };
  });
  useEffect(() => () => flushRef.current(), []);

  const editor = draft && (
    <PromptEditor
      key={draft.id}
      draft={draft}
      onEdit={editDraft}
      onCommit={() => void commit(draft)}
      onScope={changeScope}
      onIcon={changeIcon}
    />
  );
  const deleteTargetName = deleteTarget?.name ?? '';

  return (
    <>
    <SettingsCard
      {...settingProps('boardPrompts')}
      icon={<Feather size={15} aria-hidden="true" />}
    >
      <DndContext accessibility={DND_ACCESSIBILITY} key={hmrGeneration} sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={prompts.map((prompt) => prompt.id)} strategy={verticalListSortingStrategy}>
          {prompts.map((prompt, index) => (
            <SavedItemRow
              key={prompt.id}
              sortableId={prompt.id}
              name={prompt.name}
              glyph={<RegistryIcon name={prompt.icon} fallback={MessageSquareText} size={15} className="shrink-0 text-fg-muted" />}
              tag={prompt.tag}
              open={draft?.id === prompt.id}
              disabled={saving}
              onToggle={() => toggle(prompt)}
              onDuplicate={() => duplicate(prompt, index)}
              onRemove={() => remove(prompt)}
              testIdPrefix="board-prompt"
              testIdSuffix={prompt.id}
            >
              {draft?.id === prompt.id && editor}
            </SavedItemRow>
          ))}
        </SortableContext>
      </DndContext>
      {/* A new prompt edits here until the list holds it, including the moment
          between its save and the list reading it back. */}
      {draft && !prompts.some((prompt) => prompt.id === draft.id) && (
        <CardTile testId="board-prompt-editor-new" className="flex flex-col gap-3">{editor}</CardTile>
      )}
      <SavedListFooter
        addLabel={t`Add prompt`}
        addIcon={<Plus size={13} aria-hidden="true" />}
        onAdd={startNew}
        addTestId="board-prompt-new"
        disabled={saving || files === null}
        secondary={<PresetsMenu removed={removed} disabled={saving || files === null} onAdd={(starterId) => void send({ kind: 'add-starter', starterId })} />}
      />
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
          if (draft?.id === target.id) setDraft(null);
          void send({ kind: 'delete', id: target.id });
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    )}
    </>
  );
}
