import { useEffect, useLayoutEffect, useRef, type ChangeEvent, type KeyboardEvent } from 'react';
import { ArrowUp, LoaderCircle, X } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { fitTextarea } from '../../dialogs/task-detail/changes/LineCommentField';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import type { ArtifactViewNote } from './artifact-notes-model';

interface ArtifactNotesPanelProps {
  /** The open artifact's name, which the field's placeholder names. */
  artifactName: string;
  /** The Design agent's name when notes go to its session, else null for the task's own agent. */
  agentName: string | null;
  notes: readonly ArtifactViewNote[];
  /** The version on screen. */
  shown: ViewerVersionRef;
  /** The version on screen is not the newest, so the field says what a message is about. */
  older: boolean;
  text: string;
  onText: (text: string) => void;
  /** A send is on its way to the agent. The field takes the next message meanwhile. */
  sending: boolean;
  /** Whether Send has anything to carry. */
  sendable: boolean;
  onRemove: (noteId: string) => void;
  /** Move the canvas to a note's mark. */
  onGlide: (number: number) => void;
  /** Send every note, and the typed text with them. */
  onSend: () => void;
}

/**
 * The message field over the canvas, with the notes waiting to go on top of it
 * (#1370 [6], [28]). Enter, Ctrl+Enter, or the button sends them all at once.
 * Four rows show, then the list scrolls, newest at the bottom. A row's click
 * moves the canvas to its mark.
 */
export function ArtifactNotesPanel({ artifactName, agentName, notes, shown, older, text, onText, sending, sendable, onRemove, onGlide, onSend }: ArtifactNotesPanelProps) {
  const { t } = useLingui();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) fitTextarea(textarea);
  }, [text]);

  // A new note scrolls into view at the bottom of the list.
  const noteCount = notes.length;
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [noteCount]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) onSend();
  };

  const about = !older ? artifactName : shown === 'original' ? t`Original` : `v${shown}`;
  const placeholder = noteCount > 0
    ? t`Add a message, or just send the notes`
    : sending ? (agentName ? t`Sending to ${agentName}` : t`Sending to the agent`)
    : agentName ? t`Message ${agentName} about ${about}` : t`Message the agent about ${about}`;
  return (
    <div className="pointer-events-auto min-w-0 rounded-[20px] border border-edge-input bg-surface-raised shadow-lg" data-testid="artifact-notes">
      {noteCount > 0 && (
        <ol
          ref={listRef}
          className="max-h-[128px] overflow-y-auto border-b border-edge px-2 py-1 [scrollbar-width:thin]"
          aria-label={t`Notes`}
          data-testid="artifact-notes-list"
        >
          {notes.map((note, index) => {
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
                    onClick={() => onRemove(note.id)}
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
      <div className="flex items-end gap-1.5 py-[5px] pl-3.5 pr-[5px]">
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => onText(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label={t`Message about ${artifactName}`}
          data-testid="artifact-notes-input"
          className="max-h-[160px] min-w-0 flex-1 resize-none bg-transparent py-[3px] text-xs leading-5 text-fg placeholder:text-fg-faint outline-none"
        />
        <Tooltip label={t`Send all`}>
          <button
            type="button"
            onClick={onSend}
            disabled={!sendable}
            aria-label={t`Send notes to the agent`}
            data-testid="artifact-notes-send"
            className={`flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full transition-colors ${
              sendable ? 'bg-accent-emphasis text-accent-on hover:bg-accent' : 'bg-surface-hover text-fg-faint'
            }`}
          >
            {sending && !sendable ? <LoaderCircle size={14} className="animate-spin" data-testid="artifact-notes-sending" /> : <ArrowUp size={15} />}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
