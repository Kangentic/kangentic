import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { ArrowUp, LoaderCircle, X } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { fitTextarea } from '../../dialogs/task-detail/changes/LineCommentField';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { addNote, canAddNote, canSend, clearPending, removeNote, type ArtifactNotesDraft } from './artifact-notes-model';

interface ArtifactNotesPanelProps {
  /** The open artifact's name, which the field's placeholder names. */
  artifactName: string;
  /** The Design agent's name when notes go to its session, else null for the task's own agent. */
  designAgentName: string | null;
  draft: ArtifactNotesDraft;
  onDraft: (draft: ArtifactNotesDraft) => void;
  /** The version on screen, which a new note is written on. */
  shown: ViewerVersionRef;
  /** Move the canvas to a note's mark. */
  onGlide: (number: number) => void;
  /** Send every note. Resolves true when they went (sent or held), false to keep them. */
  onSend: (draft: ArtifactNotesDraft) => Promise<boolean>;
}

/**
 * The notes on one artifact, docked on the message field (#1370 [6], [28]).
 * Enter turns the text into the next note, taking the mark made since the last
 * one. Ctrl+Enter, or Send, sends every note at once, the typed text as the
 * last. Four rows show, then the list scrolls, newest at the bottom. A row's
 * click moves the canvas to its mark.
 */
export function ArtifactNotesPanel({ artifactName, designAgentName, draft, onDraft, shown, onGlide, onSend }: ArtifactNotesPanelProps) {
  const { t } = useLingui();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) fitTextarea(textarea);
  }, [text]);

  // A new note scrolls into view at the bottom of the list.
  const noteCount = draft.notes.length;
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [noteCount]);

  // A mark just made takes the keyboard, so the note can be typed at once.
  const pendingMark = draft.pending;
  useEffect(() => {
    if (pendingMark) textareaRef.current?.focus();
  }, [pendingMark]);

  const add = () => {
    if (!canAddNote(draft, text)) return;
    onDraft(addNote(draft, text, shown, crypto.randomUUID()));
    setText('');
  };

  const send = () => {
    if (sending || !canSend(draft, text)) return;
    const complete = canAddNote(draft, text) ? addNote(draft, text, shown, crypto.randomUUID()) : draft;
    setSending(true);
    void onSend(complete).then((went) => {
      setSending(false);
      if (went) setText('');
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      send();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      add();
      return;
    }
    if (event.key === 'Escape' && draft.pending) {
      // The waiting mark's own Escape: it drops the mark and not the task window.
      event.preventDefault();
      event.stopPropagation();
      onDraft(clearPending(draft));
    }
  };

  const sendable = canSend(draft, text) && !sending;
  return (
    <div className="flex-shrink-0 border-t border-edge bg-surface px-3 pb-3 pt-2" data-testid="artifact-notes">
      {noteCount > 0 && (
        <ol
          ref={listRef}
          className="mb-2 max-h-[120px] overflow-y-auto [scrollbar-width:thin]"
          aria-label={t`Notes`}
          data-testid="artifact-notes-list"
        >
          {draft.notes.map((note, index) => {
            const number = index + 1;
            const otherVersion = note.version !== shown;
            const noteVersion = note.version;
            const versionLabel = noteVersion === 'original' ? t`Original` : `v${noteVersion}`;
            // A note with no mark, or one written on another version, has nothing on screen to move to.
            const glides = note.mark !== null && !otherVersion;
            return (
              <li key={note.id} className="flex h-[30px] items-center gap-2 rounded px-1" data-testid="artifact-note">
                <button
                  type="button"
                  onClick={() => { if (glides) onGlide(number); }}
                  className={`flex min-w-0 flex-1 items-center gap-2 rounded text-left ${glides ? 'hover:bg-surface-hover/50' : 'cursor-default'}`}
                  data-testid="artifact-note-glide"
                >
                  <span
                    className={`flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                      note.mark ? 'bg-accent-emphasis text-accent-on' : 'bg-surface-hover text-fg-muted'
                    }`}
                    aria-hidden="true"
                  >
                    {number}
                  </span>
                  <Tooltip label={note.text}>
                    <span className="min-w-0 truncate text-xs text-fg">{note.text}</span>
                  </Tooltip>
                  {otherVersion && (
                    <span className="flex-shrink-0 rounded border border-edge px-1 text-[11px] text-fg-muted">{versionLabel}</span>
                  )}
                </button>
                <Tooltip label={t`Remove note`}>
                  <button
                    type="button"
                    onClick={() => onDraft(removeNote(draft, note.id))}
                    aria-label={t`Remove note ${number}`}
                    className="rounded p-1 text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg-tertiary"
                    data-testid="artifact-note-remove"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </Tooltip>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex items-end gap-1.5 rounded-[19px] border border-edge-input bg-surface-raised py-[5px] pl-3.5 pr-[5px]">
        {draft.pending && (
          <span
            className="mb-[4px] flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full bg-accent-emphasis/60 text-[11px] font-bold text-accent-on"
            aria-hidden="true"
            data-testid="artifact-notes-pending"
          >
            {noteCount + 1}
          </span>
        )}
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={designAgentName ? t`Message ${designAgentName} about ${artifactName}` : t`Message the agent about ${artifactName}`}
          aria-label={t`Note on ${artifactName}`}
          data-testid="artifact-notes-input"
          className="min-w-0 flex-1 resize-none bg-transparent py-[3px] text-xs leading-5 text-fg placeholder:text-fg-faint outline-none"
        />
        <Tooltip label={t`Send every note`} keys="artifacts.sendNotes">
          <button
            type="button"
            onClick={send}
            disabled={!sendable}
            aria-label={t`Send notes to the agent`}
            data-testid="artifact-notes-send"
            className={`flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full transition-colors ${
              sendable ? 'bg-accent-emphasis text-accent-on hover:bg-accent' : 'bg-surface-hover text-fg-faint'
            }`}
          >
            {sending ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowUp size={15} />}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
