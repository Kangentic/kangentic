import { useState } from 'react';
import { NotebookPen, Undo2 } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import type { DesignGuideChange, DesignGuideEdit } from '../../../../shared/types';
import { DEFAULT_DESIGN_GUIDE_RULES } from '../../../../shared/artifacts/design-guide';
import {
  applyGuideChanges,
  guideChangesFromText,
  guideDiff,
  settledGuideChanges,
  withoutGuideChange,
  type DesignGuideDiffEntry,
} from '../../../../shared/artifacts/design-guide-changes';
import { formatTimeAgo } from '../../../lib/datetime';
import { capitalizeFirstWord } from '../../../lib/ipc-error';
import { Pill } from '../../Pill';
import { SegmentedControl } from '../../SegmentedControl';
import { TemplateTextField } from '../../TemplateTextField';
import { Tooltip } from '../../Tooltip';
import { SettingsEditorDialog } from '../SettingsEditorDialog';

type GuideView = 'changes' | 'text';

// The diff's red and green mixed with the theme's text color, so a line reads on the tint in light and dark themes.
const REMOVED_LINE_CLASS = 'bg-red-500/15 text-[color-mix(in_srgb,var(--color-red-500)_50%,var(--color-fg))]';
const ADDED_LINE_CLASS = 'bg-green-500/15 text-[color-mix(in_srgb,var(--color-green-500)_50%,var(--color-fg))]';

/** One change against the default: the rule ahead of it, what it took out, and what it put in. */
function GuideDiffBlock({ entry }: { entry: DesignGuideDiffEntry }) {
  return (
    <div className="overflow-hidden rounded border border-edge py-1 font-mono text-xs leading-relaxed">
      {entry.context !== null && (
        <div className="truncate px-2 text-fg-muted">
          <span className="select-none whitespace-pre opacity-50">{'  '}</span>
          {entry.context}
        </div>
      )}
      {entry.removed !== null && (
        <div className={`whitespace-pre-wrap break-words px-2 ${REMOVED_LINE_CLASS}`}>
          <span className="select-none opacity-50">{'- '}</span>
          {entry.removed}
        </div>
      )}
      {entry.added !== null && (
        <div className={`whitespace-pre-wrap break-words px-2 ${ADDED_LINE_CLASS}`}>
          <span className="select-none opacity-50">{'+ '}</span>
          {entry.added}
        </div>
      )}
    </div>
  );
}

/**
 * The design guide's editor (#1510): what the owner changed, as a diff against the default, and the
 * whole guide as one text. Both show one draft, so an Undo changes the text and an edit of the text
 * is a change in the list, and Save writes it. With no changes it is the full text alone.
 */
export function DesignGuideDialog({ stored, onSave, onClose }: {
  stored: DesignGuideChange[];
  onSave: (edit: DesignGuideEdit) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const rules = DEFAULT_DESIGN_GUIDE_RULES;
  // The changes it opened with. An agent can add a rule while it is open, and main keeps that rule on Save.
  const [opened] = useState(stored);
  const [changes, setChanges] = useState(() => settledGuideChanges(rules, opened));
  const [initialText] = useState(() => applyGuideChanges(rules, opened));
  const [text, setText] = useState(initialText);
  const [view, setView] = useState<GuideView>('changes');

  /** The changes the draft makes, an edit of the full text included. */
  const draftedChanges = (): DesignGuideChange[] => (
    text === applyGuideChanges(rules, changes) ? changes : guideChangesFromText(rules, text, changes, new Date().toISOString())
  );
  const show = (next: DesignGuideChange[]): void => {
    setChanges(next);
    setText(applyGuideChanges(rules, next));
  };
  const changeView = (next: GuideView): void => {
    if (next === 'changes') show(draftedChanges());
    setView(next);
  };

  const entries = guideDiff(rules, changes);
  const showsChanges = view === 'changes' && entries.length > 0;

  return (
    <SettingsEditorDialog
      title={t`Design guide`}
      icon={<NotebookPen size={16} className="text-fg-muted" />}
      discardMessage={t`Closing now will discard your edits to the design guide.`}
      dirty={text !== initialText}
      onSave={() => onSave({ opened, changes: draftedChanges() })}
      onClose={onClose}
      testId="design-guide"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        {entries.length > 0 && (
          <div className="flex">
            <SegmentedControl<GuideView>
              quiet
              value={view}
              onChange={changeView}
              ariaLabel={t`Design guide`}
              testId="design-guide-view"
              options={[
                { value: 'changes', label: t`Changes`, testId: 'design-guide-view-changes' },
                { value: 'text', label: t`Full text`, testId: 'design-guide-view-text' },
              ]}
            />
          </div>
        )}
        {showsChanges ? (
          // Out to the dialog's edges, so the scrollbar sits on its right side.
          <div className="-mb-4 -mr-4 min-h-0 flex-1 overflow-y-auto pb-4 pr-4" data-testid="design-guide-changes">
            <div className="flex flex-col gap-4">
              {entries.map((entry) => (
                <div key={entry.id} className="flex flex-col gap-1.5" data-testid="design-guide-change">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 text-xs text-fg-muted">{entry.at === null ? '' : capitalizeFirstWord(formatTimeAgo(entry.at))}</span>
                    <Tooltip label={t`Undo`}>
                      <Pill
                        size="icon"
                        onClick={() => show(withoutGuideChange(rules, changes, entry.id))}
                        aria-label={t`Undo`}
                        className="flex-shrink-0 bg-surface-hover/50 text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg-secondary"
                        data-testid="design-guide-undo"
                      >
                        <Undo2 size={14} />
                      </Pill>
                    </Tooltip>
                  </div>
                  <GuideDiffBlock entry={entry} />
                </div>
              ))}
            </div>
          </div>
        ) : (
          <TemplateTextField
            value={text}
            onChange={setText}
            testId="design-guide-dialog-field"
            rows={15}
            fill
            ariaLabel={t`Design guide`}
          />
        )}
      </div>
    </SettingsEditorDialog>
  );
}
