import { useEffect, useRef, useState } from 'react';
import { useLingui, Trans } from '@lingui/react/macro';
import { MessageSquareText, Pin, Plus } from 'lucide-react';
import {
  BUILT_IN_BOARD_PROMPT_ID, DEFAULT_BOARD_PROMPT_ICON, isValidBoardPromptContent, resolveBoardPrompts,
  type BoardPrompt, type BoardPromptChange, type BoardPromptPin,
} from '../../../../shared/board-prompts';
import type { ConfigSetResult } from '../../../../shared/types';
import { boardPromptName } from '../../../utils/board-prompt-name';
import { RegistryIcon } from '../../../utils/swimlane-icons';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { IconPickerDialog } from '../../dialogs/IconPickerDialog';
import { SegmentedControl } from '../../SegmentedControl';
import { settingProps } from '../settings-registry';
import { CardTile, SettingsCard } from '../settings-card';
import { INPUT_CLASS } from '../shared';

const ACTION_CLASS = 'inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded border border-edge-input bg-surface-control px-2.5 py-1 text-xs text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg disabled:cursor-default disabled:opacity-50';

type Draft = { kind: 'create' | 'update'; prompt: BoardPrompt };

export function BoardPromptsTab({ library, onChange }: {
  library: unknown;
  onChange: (change: BoardPromptChange) => Promise<ConfigSetResult>;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BoardPrompt | null>(null);
  const writeInFlight = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const iconButton = useRef<HTMLButtonElement>(null);
  const prompts = resolveBoardPrompts(library);
  const editing = draft !== null;
  const editingBuiltIn = draft?.prompt.id === BUILT_IN_BOARD_PROMPT_ID;

  useEffect(() => {
    if (editing) (editingBuiltIn ? iconButton.current : nameInput.current)?.focus();
  }, [editing, editingBuiltIn]);

  const editDraft = (patch: Partial<BoardPrompt>) => {
    setInvalid(false);
    setDraft((current) => current && { ...current, prompt: { ...current.prompt, ...patch } });
  };

  const startNew = (source?: BoardPrompt) => {
    const sourceName = source ? boardPromptName(source) : '';
    setDraft({ kind: 'create', prompt: {
      id: crypto.randomUUID(),
      name: source ? t`${sourceName} copy` : '',
      body: source?.body ?? '',
      icon: source?.icon ?? DEFAULT_BOARD_PROMPT_ICON,
      pin: 'off',
    } });
  };

  const save = async (change: BoardPromptChange) => {
    if (writeInFlight.current) return;
    writeInFlight.current = true;
    setSaving(true);
    try {
      const result = await onChange(change);
      if (result.persisted) setDraft(null);
    } finally {
      writeInFlight.current = false;
      setSaving(false);
    }
  };

  const deleteTargetName = deleteTarget ? boardPromptName(deleteTarget) : '';

  return (
    <>
    <SettingsCard
      {...settingProps('boardPrompts')}
      icon={<MessageSquareText size={15} aria-hidden="true" />}
      headerAction={(
        <button type="button" data-testid="board-prompt-new" onClick={() => startNew()} disabled={!!draft || saving} className={ACTION_CLASS}>
          <Plus size={13} aria-hidden="true" />
          <Trans>New prompt</Trans>
        </button>
      )}
    >
      {draft && (
        <CardTile>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (!editingBuiltIn && !isValidBoardPromptContent(draft.prompt.name, draft.prompt.body)) {
              setInvalid(true);
              return;
            }
            void save(draft);
          }}>
            <fieldset disabled={saving} className="space-y-3">
              <label className="block text-xs text-fg-muted">
                <Trans>Name</Trans>
                <input
                  ref={nameInput}
                  type="text"
                  data-testid="board-prompt-name"
                  className={`${INPUT_CLASS} mt-1`}
                  readOnly={editingBuiltIn}
                  value={boardPromptName(draft.prompt)}
                  onChange={(event) => editDraft({ name: event.target.value })}
                />
              </label>
              <label className="block text-xs text-fg-muted">
                <Trans>Opening message</Trans>
                <textarea
                  data-testid="board-prompt-body"
                  className={`${INPUT_CLASS} mt-1 resize-y`}
                  rows={5}
                  readOnly={editingBuiltIn}
                  value={draft.prompt.body}
                  onChange={(event) => editDraft({ body: event.target.value })}
                />
              </label>
              {invalid && <p role="alert" className="text-sm text-danger"><Trans>Enter a name and a plain-text opening message.</Trans></p>}
              <div className="flex flex-wrap items-end gap-3">
                <button ref={iconButton} type="button" data-testid="board-prompt-icon" className={ACTION_CLASS} onClick={() => setShowIconPicker(true)}>
                  <RegistryIcon name={draft.prompt.icon} fallback={MessageSquareText} size={14} />
                  <Trans>Choose icon</Trans>
                </button>
                <div className="space-y-1">
                  <span className="block text-xs text-fg-muted"><Trans>Title bar pin</Trans></span>
                  <SegmentedControl<BoardPromptPin>
                    quiet
                    ariaLabel={t`Title bar pin`}
                    disabled={saving}
                    value={draft.prompt.pin}
                    onChange={(pin) => editDraft({ pin })}
                    options={[
                      { value: 'off', label: t`Off` },
                      { value: 'icon', label: t`Icon` },
                      { value: 'label', label: t`Icon and label` },
                    ]}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" data-testid="board-prompt-cancel" onClick={() => { setDraft(null); setInvalid(false); }} className={ACTION_CLASS}>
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
              onSelect={(icon) => { if (icon) editDraft({ icon }); setShowIconPicker(false); }}
              onClose={() => setShowIconPicker(false)}
            />
          )}
        </CardTile>
      )}
      {prompts.map((prompt) => {
        const name = boardPromptName(prompt);
        const builtIn = prompt.id === BUILT_IN_BOARD_PROMPT_ID;
        return (
          <CardTile key={prompt.id} testId={`board-prompt-row-${prompt.id}`} className="flex items-center gap-2">
            <RegistryIcon name={prompt.icon} fallback={MessageSquareText} size={15} className="shrink-0 text-fg-muted" />
            <span className="min-w-0 flex-1 truncate text-sm text-fg">{name}</span>
            {prompt.pin !== 'off' && <Pin size={13} className="shrink-0 text-fg-muted" role="img" aria-label={t`Pinned to the title bar`} />}
            <button
              type="button"
              data-testid={`board-prompt-edit-${prompt.id}`}
              aria-label={builtIn ? t`Customize ${name}` : t`Edit ${name}`}
              className={ACTION_CLASS}
              disabled={!!draft || saving}
              onClick={() => setDraft({ kind: 'update', prompt })}
            >
              {builtIn ? <Trans>Customize</Trans> : <Trans>Edit</Trans>}
            </button>
            {builtIn ? (
              <button type="button" data-testid={`board-prompt-duplicate-${prompt.id}`} aria-label={t`Duplicate ${name}`} className={ACTION_CLASS} disabled={!!draft || saving} onClick={() => startNew(prompt)}>
                <Trans>Duplicate</Trans>
              </button>
            ) : (
              <button type="button" data-testid={`board-prompt-delete-${prompt.id}`} aria-label={t`Delete ${name}`} className={ACTION_CLASS} disabled={!!draft || saving} onClick={() => setDeleteTarget(prompt)}>
                <Trans>Delete</Trans>
              </button>
            )}
          </CardTile>
        );
      })}
    </SettingsCard>
    {deleteTarget && (
      <ConfirmDialog
        title={t`Delete Board Prompt`}
        message={t`Delete ${deleteTargetName}? This can't be undone.`}
        confirmLabel={t`Delete`}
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
