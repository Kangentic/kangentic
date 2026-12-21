import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Maximize2, RotateCcw } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { TemplateTextField, type TemplateTextFieldInsert } from '../../TemplateTextField';
import { TemplateVariablePicker } from '../../TemplateVariablePicker';
import { Pill } from '../../Pill';
import { SettingsEditorDialog } from '../SettingsEditorDialog';
import type { TaskTemplateContextName } from '../../../../shared/templates/task-template-vars';

/**
 * A long text an agent gets, edited in a settings card: the Workflow agent
 * prompt (#732, board 5b). A fixed 15 rows in the card, editable in place and
 * saved when it loses focus, Reset to default under it, and the same field in
 * a larger editor behind the card's Expand.
 */

/** What one prompt setting is: its default, its name, and the variables it takes. */
export interface PromptSettingSpec {
  defaultText: string;
  /** Translated: the field's accessible name and the editor's title. */
  label: string;
  /** Translated: what the discard confirm says it throws away. */
  discardMessage: string;
  /** The editor's header icon. */
  icon: ReactNode;
  /** The test id stem every part derives its own from. */
  testId: string;
  /** The variables it offers. Unset offers none, and the text is sent as written. */
  context?: TaskTemplateContextName;
}

/** Rows the field shows in the card: a default's opening fits, and the card never changes height. */
const PROMPT_ROWS = 15;

/** Reset to default, under the text it resets. */
export function ResetToDefaultPill({ onClick, testId }: { onClick: () => void; testId: string }) {
  return (
    <Pill
      size="sm"
      onClick={onClick}
      className="flex-shrink-0 text-fg-muted bg-surface-hover/50 hover:bg-surface-hover hover:text-fg-secondary transition-colors"
      data-testid={testId}
    >
      <RotateCcw size={14} /> <Trans>Reset to default</Trans>
    </Pill>
  );
}

/** The field, with Template variable joined to its right edge when it takes variables, and Reset to default under it. */
function PromptField({ spec, value, onChange, onBlur, onReset, fill = false, testId }: {
  spec: PromptSettingSpec;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onReset: () => void;
  /** Fill the editor dialog's body instead of the card's fixed rows. */
  fill?: boolean;
  testId: string;
}) {
  const insertRef = useRef<TemplateTextFieldInsert | null>(null);
  const context = spec.context;
  return (
    <div className={fill ? 'flex min-h-0 flex-1 flex-col gap-2' : 'flex flex-col gap-2'}>
      {/* The Template variable button is joined to the field's right edge,
          its full height, as on every field that takes variables (#872). */}
      <div className={`flex items-stretch ${fill ? 'min-h-0 flex-1' : ''}`}>
        <div className={`flex min-w-0 flex-1 flex-col ${fill ? 'min-h-0' : ''}`}>
          <TemplateTextField
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            context={context}
            testId={testId}
            rows={PROMPT_ROWS}
            fill={fill}
            ariaLabel={spec.label}
            insertRef={insertRef}
            joinedRight={context !== undefined}
          />
        </div>
        {context !== undefined && (
          <TemplateVariablePicker
            context={context}
            onInsert={(chip) => insertRef.current?.(chip)}
            testId={`${testId}-variable`}
          />
        )}
      </div>
      <div className="flex items-center justify-end gap-3">
        <ResetToDefaultPill onClick={onReset} testId={`${testId}-reset`} />
      </div>
    </div>
  );
}

/**
 * The card's field: a draft of the stored text, written back when it loses
 * focus, and on unmount, since closing Settings with Escape removes a focused
 * field with no blur. The caller keys it by the stored text, so a save from the
 * editor dialog remounts it on the new value.
 */
export function PromptSetting({ spec, stored, onSave }: { spec: PromptSettingSpec; stored: string; onSave: (next: string) => void }) {
  const [draft, setDraft] = useState(stored);
  const pendingRef = useRef<string | null>(null);
  const saveRef = useRef(onSave);
  useEffect(() => {
    saveRef.current = onSave;
  }, [onSave]);
  useEffect(() => () => {
    if (pendingRef.current !== null) saveRef.current(pendingRef.current);
  }, []);

  const handleChange = useCallback((next: string) => {
    setDraft(next);
    pendingRef.current = next === stored ? null : next;
  }, [stored]);

  const defaultText = spec.defaultText;
  const handleBlur = useCallback(() => {
    if (pendingRef.current === null) return;
    const next = pendingRef.current;
    pendingRef.current = null;
    onSave(next);
    // A blank text saves as unset, which sends the default. When the stored
    // text was already the default nothing remounts the field, so show the
    // default it falls back to rather than an empty field.
    if (!next.trim()) setDraft(defaultText);
  }, [onSave, defaultText]);

  const handleReset = useCallback(() => {
    pendingRef.current = null;
    setDraft(defaultText);
    onSave(defaultText);
  }, [onSave, defaultText]);

  return (
    <PromptField
      spec={spec}
      value={draft}
      onChange={handleChange}
      onBlur={handleBlur}
      onReset={handleReset}
      testId={spec.testId}
    />
  );
}

/** The card header's Expand: the same text, larger. */
export function PromptExpandButton({ testId, onClick }: { testId: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`${testId}-expand`}
      className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-edge-input bg-surface-control px-2.5 py-1 text-xs text-fg-secondary transition-colors hover:border-accent/50 hover:text-fg"
    >
      <Maximize2 size={13} aria-hidden="true" />
      <Trans>Expand</Trans>
    </button>
  );
}

/** The editor: the same field on a copy of the text, in the shared settings editor dialog. */
export function PromptEditorDialog({ spec, initial, onSave, onClose }: {
  spec: PromptSettingSpec;
  initial: string;
  onSave: (next: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <SettingsEditorDialog
      title={spec.label}
      icon={spec.icon}
      discardMessage={spec.discardMessage}
      dirty={draft !== initial}
      onSave={() => onSave(draft)}
      onClose={onClose}
      testId={spec.testId}
    >
      <PromptField
        spec={spec}
        value={draft}
        onChange={setDraft}
        onReset={() => setDraft(spec.defaultText)}
        fill
        testId={`${spec.testId}-dialog-field`}
      />
    </SettingsEditorDialog>
  );
}
