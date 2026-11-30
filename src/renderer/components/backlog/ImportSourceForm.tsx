import React from 'react';
import { ArrowLeft, Info, LoaderCircle } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../Tooltip';
import { OptionalTag } from '../OptionalTag';
import { translateText } from '../../i18n/translate';
import { getSourceFormTitle } from './import-providers';
import type { Provider, SourceTypeOption } from './import-providers';

const FIELD_CLASS = 'w-full bg-surface/50 border border-edge/50 rounded text-sm text-fg placeholder-fg-muted px-2.5 py-1.5 outline-none focus:border-edge-input';

interface ImportSourceFormProps {
  provider: Provider;
  sourceType: SourceTypeOption;
  /** `add` saves a new source with Connect; `edit` changes a saved one's Name and Label with Save. */
  mode: 'add' | 'edit';
  /** The typed link or command, or the saved source's. */
  value: string;
  /** Absent: the value is shown read-only (a saved source, or a folder the system dialog picked). */
  onValueChange?: (value: string) => void;
  /** The source's name, for a source type that asks for one (`SourceTypeOption.named`). */
  sourceName?: string;
  onSourceNameChange?: (value: string) => void;
  taskLabel: string;
  onTaskLabelChange: (value: string) => void;
  busy: boolean;
  error: string | null;
  onSubmit: () => void;
  onBack: () => void;
  valueInputRef?: React.Ref<HTMLInputElement | HTMLTextAreaElement>;
}

/** An (i) beside a field label; its text is the tip and the button's description. */
function FieldInfo({ about, tip, testId }: { about: string; tip: string; testId: string }) {
  const { t } = useLingui();
  return (
    <Tooltip label={tip}>
      <button
        type="button"
        data-testid={testId}
        aria-label={t`About ${about}`}
        className="flex shrink-0 rounded text-fg-faint hover:text-fg-tertiary focus:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-help"
      >
        <Info size={12} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

/**
 * The form a source is added or edited with: a header with the back arrow, a
 * Name where the source type asks for one (a Script source, which no tracker
 * names), the link or command, an optional Label every imported task gets, and
 * one full-width button.
 */
export function ImportSourceForm({
  provider,
  sourceType,
  mode,
  value,
  onValueChange,
  sourceName = '',
  onSourceNameChange,
  taskLabel,
  onTaskLabelChange,
  busy,
  error,
  onSubmit,
  onBack,
  valueInputRef,
}: ImportSourceFormProps) {
  const { t } = useLingui();
  const fieldLabel = sourceType.fieldLabel ? translateText(sourceType.fieldLabel) : t({ message: 'URL', context: 'import source field' });
  const fieldTip = sourceType.hint ? translateText(sourceType.hint) : '';
  const labelFieldName = t({ message: 'Label', context: 'import source field' });
  const nameFieldName = t({ message: 'Name', context: 'import source field' });
  const labelTip = sourceType.folder
    ? t`From the folder name. Put on every task it imports.`
    : sourceType.named
      ? t`Put on every task it imports.`
      : t`From the link. Put on every task it imports.`;
  const editable = mode === 'add' && Boolean(onValueChange);
  const submitLabel = mode === 'edit' ? t({ message: 'Save', context: 'button' }) : t`Connect`;
  const submitDisabled = busy
    || (mode === 'add' && !value.trim())
    || (Boolean(sourceType.named) && !sourceName.trim());

  return (
    <div className="px-3 py-2.5" data-testid="import-source-form">
      <div className="flex items-center gap-2 mb-2.5">
        <button
          type="button"
          onClick={onBack}
          aria-label={t({ message: 'Back', context: 'button' })}
          className="flex items-center justify-center w-6 h-6 rounded border border-edge/50 text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors shrink-0"
          data-testid="import-source-back-btn"
        >
          <ArrowLeft size={12} />
        </button>
        <span className="w-5 flex justify-center text-fg-muted shrink-0">{provider.icon}</span>
        <span className="text-xs font-medium text-fg truncate">{getSourceFormTitle(provider, sourceType)}</span>
      </div>

      {sourceType.named && (
        <>
          {/* Required, and first: it is what the saved row and the Import
              dialog show, so two scripts never read alike. */}
          <div className="flex items-center gap-1.5 mb-1">
            <span className="text-xs text-fg-muted">{nameFieldName}</span>
          </div>
          <input
            type="text"
            autoFocus={mode === 'add'}
            value={sourceName}
            onChange={(event) => onSourceNameChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !submitDisabled) onSubmit();
            }}
            maxLength={100}
            aria-label={nameFieldName}
            className={`${FIELD_CLASS} mb-2`}
            data-testid="import-source-name-input"
          />
        </>
      )}

      <div className="flex items-center gap-1.5 mb-1">
        <span className="text-xs text-fg-muted">{fieldLabel}</span>
        {fieldTip && <FieldInfo about={fieldLabel} tip={fieldTip} testId="import-source-field-info" />}
      </div>
      <div className={`flex gap-1.5 mb-2 ${sourceType.multiline ? 'items-start' : 'items-center'}`}>
        {editable && sourceType.multiline ? (
          <textarea
            ref={valueInputRef as React.Ref<HTMLTextAreaElement>}
            value={value}
            onChange={(event) => onValueChange?.(event.target.value)}
            placeholder={sourceType.placeholder}
            rows={4}
            spellCheck={false}
            className={`${FIELD_CLASS} min-h-[5.5rem] resize-y`}
            data-testid="import-source-url-input"
          />
        ) : editable ? (
          <input
            ref={valueInputRef as React.Ref<HTMLInputElement>}
            type="text"
            value={value}
            onChange={(event) => onValueChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onSubmit();
            }}
            placeholder={sourceType.placeholder}
            className={FIELD_CLASS}
            data-testid="import-source-url-input"
          />
        ) : sourceType.multiline ? (
          <span
            className="w-full min-w-0 whitespace-pre-wrap break-words bg-surface/30 border border-edge/40 rounded text-sm text-fg-muted px-2.5 py-1.5"
            data-testid="import-source-url-readonly"
          >
            {value}
          </span>
        ) : (
          <Tooltip label={value}>
            <span
              className="w-full min-w-0 truncate bg-surface/30 border border-edge/40 rounded text-sm text-fg-muted px-2.5 py-1.5"
              data-testid="import-source-url-readonly"
            >
              {value}
            </span>
          </Tooltip>
        )}
      </div>

      <div className="flex items-center gap-1.5 mb-1">
        <span className="text-xs text-fg-muted">{labelFieldName}</span>
        <OptionalTag />
        <FieldInfo about={labelFieldName} tip={labelTip} testId="import-source-label-info" />
      </div>
      <input
        type="text"
        value={taskLabel}
        onChange={(event) => onTaskLabelChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !submitDisabled) onSubmit();
        }}
        className={`${FIELD_CLASS} mb-2`}
        data-testid="import-source-label-input"
      />

      {error && (
        <p className="text-xs text-danger mb-2 break-words" data-testid="import-source-error">{error}</p>
      )}
      <button
        type="button"
        onClick={onSubmit}
        disabled={submitDisabled}
        className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-accent-emphasis hover:bg-accent text-accent-on rounded transition-colors disabled:opacity-50"
        data-testid={mode === 'edit' ? 'import-source-save-btn' : 'import-source-connect-btn'}
      >
        {busy ? <LoaderCircle size={14} className="animate-spin" /> : null}
        {submitLabel}
      </button>
    </div>
  );
}
