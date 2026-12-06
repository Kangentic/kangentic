import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { ExternalLink, LoaderCircle, Plus, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Field, FIELD_CONTROL_CLASS } from '../Field';
import { Tooltip } from '../Tooltip';
import { ArtifactPlatformLogo } from '../VendorMark';
import { useLinkOpener } from '../../hooks/useLinkOpener';
import { describeIpcError } from '../../lib/ipc-error';
import { reportRendererFailure } from '../../utils/renderer-failure';
import type { IssueLinkRefusal, TaskIssueLink, TaskIssueLinkChanges } from '../../../shared/types';
import { draftAddIssueLink, draftRemoveIssueLink, previewIssueLinks } from './issue-link-draft';
import { hasIssueLinksFocusRequest, takeIssueLinksFocus } from './issue-links-focus';
import { trackIssueLookup } from './pending-issue-lookups';

interface IssuesFieldProps {
  taskId: string;
  /** The project the task is in, sent with the lookup (`project-scoped-ipc.md`). */
  projectId: string | null;
  /** The task's saved links. */
  issueLinks: readonly TaskIssueLink[];
  /** The form's unsaved link edits, sent with Save. */
  changes: TaskIssueLinkChanges;
  /** Takes an update of the latest draft, so a lookup that answers late builds on edits made meanwhile. */
  onChange: (update: (previous: TaskIssueLinkChanges) => TaskIssueLinkChanges) => void;
}

const ROW_BUTTON_CLASS = 'rounded p-1.5 text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg-tertiary';

/**
 * A task's linked tracker issues in its edit form (#1317): one row
 * per issue, then a dashed Link issue row, the shape Artifacts uses just above.
 *
 * A row is the tracker's mark, the issue's id and title, open, and remove. Link
 * issue turns into a field that takes an issue's URL or `#n`. Enter, a paste or
 * leaving the field asks main to parse it and look the issue up
 * (`tasks.resolveIssueLink`): an issue that is not there is refused here, with
 * the text left in the field, and one main could not ask about yet is added
 * with no title, which main fills in later.
 *
 * Nothing here writes: every edit lands in `changes`, and the form's Save
 * sends them with the rest.
 */
export function IssuesField({ taskId, projectId, issueLinks, changes, onChange }: IssuesFieldProps) {
  const { t } = useLingui();
  const opener = useLinkOpener(taskId);
  const rootRef = useRef<HTMLDivElement>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [addText, setAddText] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const shown = useMemo(() => previewIssueLinks(issueLinks, changes), [issueLinks, changes]);

  // "Link issue..." or "Edit issues" opened the form to get here: bring the
  // field into view and open its input, a frame later, as Artifacts does.
  useEffect(() => {
    if (!hasIssueLinksFocusRequest(taskId)) return undefined;
    const frame = requestAnimationFrame(() => {
      if (!takeIssueLinksFocus(taskId)) return;
      rootRef.current?.scrollIntoView({ block: 'center' });
      setAdding(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [taskId]);

  // Escape threw the typed text away; a blur that follows must not resolve it.
  const addDiscardedRef = useRef(false);

  // Cancel unmounts the field and clears the draft: a lookup that answers after must not add to it.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!adding) return;
    addDiscardedRef.current = false;
    addInputRef.current?.focus();
  }, [adding]);

  const refusalMessage = (refusal: IssueLinkRefusal): string => {
    switch (refusal) {
      case 'empty': return t`Paste an issue's link, or type #n for an issue in this repository.`;
      case 'own-pull-request': return t`That is this task's own pull request. It is on the card already.`;
      case 'not-an-issue': return t`That is not an issue link. Paste a GitHub, GitLab, Azure DevOps, Jira, Linear or Trello issue or pull request.`;
      case 'no-remote': return t`This project has no GitHub or Azure DevOps remote to find #n in. Paste the issue's link.`;
      case 'not-found': return t`That issue was not found.`;
    }
  };

  const closeAdd = () => {
    setAdding(false);
    setAddText('');
    setAddError(null);
  };

  /** Resolve the text and add the issue. Settles with the link it added, or null; never rejects. */
  const resolveAndAdd = async (text: string): Promise<TaskIssueLink | null> => {
    setResolving(true);
    try {
      const result = await window.electronAPI.tasks.resolveIssueLink(text, projectId, taskId);
      if (!mountedRef.current) return null;
      if (!result.ok) {
        setAddError(refusalMessage(result.refusal));
        return null;
      }
      onChange((previous) => draftAddIssueLink(previous, result.link, issueLinks));
      setAddText('');
      setAddError(null);
      return result.link;
    } catch (error) {
      reportRendererFailure('issue_links', 'resolve', error);
      setAddError(t`Couldn't look up the issue. ${describeIpcError(error)}`);
      return null;
    } finally {
      setResolving(false);
    }
  };

  /** Resolve the text and add the issue. True when it was added. Save waits for it (`pending-issue-lookups.ts`). */
  const linkIssue = (text: string): Promise<boolean> => {
    if (resolving) return Promise.resolve(false);
    const lookup = resolveAndAdd(text);
    trackIssueLookup(taskId, lookup);
    return lookup.then((link) => link !== null);
  };

  const handleAddKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      // Escape closes the field, not the task window around it.
      event.preventDefault();
      event.stopPropagation();
      addDiscardedRef.current = true;
      closeAdd();
      return;
    }
    if (event.key !== 'Enter') return;
    // Enter links the issue. It must not reach the form's own Enter handling.
    event.preventDefault();
    event.stopPropagation();
    if (addText.trim() !== '') void linkIssue(addText);
  };

  const handleAddPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    // A pasted link is looked up at once; a paste into text already typed is left to edit.
    const pasted = event.clipboardData.getData('text');
    if (addText.trim() !== '' || pasted.trim() === '') return;
    event.preventDefault();
    setAddText(pasted.trim());
    void linkIssue(pasted);
  };

  const handleAddBlur = () => {
    // Leaving the field with text in it links that issue; text it refuses
    // stays, with its error, for the user to fix. Empty, the field folds away.
    if (addDiscardedRef.current || resolving) return;
    if (addText.trim() === '') closeAdd();
    else void linkIssue(addText).then((added) => { if (added) setAdding(false); });
  };

  const list = (
    <div className="flex flex-col gap-1">
      {shown.map((link) => {
        const displayId = link.display_id;
        return (
        <div
          key={link.url}
          className="grid grid-cols-[16px_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 rounded-md bg-surface-hover/40 py-2 pl-3 pr-1"
          data-testid="issue-link-row"
          data-issue-url={link.url}
        >
          <span className="flex text-fg-muted"><ArtifactPlatformLogo platformId={link.tracker} size={16} /></span>
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 text-sm font-medium text-fg" data-testid="issue-link-id">{link.display_id}</span>
            {link.title ? (
              <span className="min-w-0 truncate text-sm text-fg-muted" data-testid="issue-link-title">{link.title}</span>
            ) : (
              <span className="min-w-0 truncate text-xs text-fg-faint" data-testid="issue-link-title-pending">
                <Trans>Title not looked up yet</Trans>
              </span>
            )}
          </div>
          <Tooltip label={link.title ?? link.display_id} destination={link.url} rows={opener.rows} describe={false}>
            <button
              type="button"
              onClick={(event) => opener.open(link.url, event)}
              aria-label={t`Open issue ${displayId}`}
              className={ROW_BUTTON_CLASS}
              data-testid="issue-link-open"
            >
              <ExternalLink size={14} />
            </button>
          </Tooltip>
          {/* The tip names the icon-only control: "Remove" alone means other things elsewhere. */}
          <Tooltip label={t`Remove issue`}>
            <button
              type="button"
              onClick={() => onChange((previous) => draftRemoveIssueLink(previous, link.url, issueLinks))}
              aria-label={t`Remove issue`}
              className={ROW_BUTTON_CLASS}
              data-testid="issue-link-remove"
            >
              <X size={14} />
            </button>
          </Tooltip>
        </div>
        );
      })}
      {adding ? (
        <div className="relative">
          <input
            ref={addInputRef}
            type="text"
            value={addText}
            placeholder={t`Paste an issue link, or type #n`}
            onChange={(event) => { setAddText(event.target.value); if (addError) setAddError(null); }}
            onKeyDown={handleAddKeyDown}
            onPaste={handleAddPaste}
            onBlur={handleAddBlur}
            readOnly={resolving}
            aria-label={t`Link an issue`}
            aria-busy={resolving}
            className={`${FIELD_CONTROL_CLASS} pr-8`}
            data-testid="issue-link-add-input"
          />
          {resolving && (
            <LoaderCircle
              size={14}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 animate-spin text-fg-faint"
              aria-hidden="true"
              data-testid="issue-link-resolving"
            />
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          // The Column Manager's Add automation row: h-[34px] is the field it turns into.
          className="flex h-[34px] w-full items-center justify-center gap-1.5 rounded border border-dashed border-edge/70 text-xs text-fg-muted transition-colors hover:border-edge hover:text-fg-tertiary"
          data-testid="issue-link-add"
        >
          <Plus size={13} />
          <Trans>Link issue</Trans>
        </button>
      )}
    </div>
  );

  return (
    <div ref={rootRef} data-testid="issues-field">
      {/* A task with no issues shows the Link issue row alone, as Artifacts
          does with its Add artifact row: a label over one row that names
          itself says it twice. */}
      {shown.length > 0 ? <Field label={t`Issues`}>{list}</Field> : list}
      {/* One error line in both shapes, drawn as Field draws its own. */}
      {addError && <p className="mt-1 text-xs text-danger" data-testid="issue-link-error">{addError}</p>}
    </div>
  );
}
