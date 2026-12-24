import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { ArrowUp, ImagePlus, LoaderCircle, X } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { fitTextarea } from '../../dialogs/task-detail/changes/LineCommentField';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { imageNumbers, type ArtifactNoteImage, type ArtifactViewNote } from './artifact-notes-model';
import { dragHoldsImage, imageFilesIn } from './message-image';
import { FLOAT_EDGE_CLASS } from './floating-pill-classes';

interface ArtifactNotesPanelProps {
  /** The open artifact's name, which the field's own name carries. */
  artifactName: string;
  notes: readonly ArtifactViewNote[];
  /** The version on screen. */
  shown: ViewerVersionRef;
  text: string;
  onText: (text: string) => void;
  /** Images pasted into the field or dropped on the box. */
  onImages: (files: File[]) => void;
  /** Messages go to the Design agent, rather than the task's own. */
  toDesignAgent: boolean;
  /** The Designer works, which the empty field says (#1526). It still takes the next message. */
  designerWorking: boolean;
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

/** The most an image note's tip takes, so a full screenshot fits beside the canvas. */
const PREVIEW_MAX = { width: 420, height: 320 };

/** The whole image behind a row's thumbnail, read when the tip opens. Its box is sized first, so the tip never moves. */
function WholeImage({ image }: { image: ArtifactNoteImage }) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    let closed = false;
    // report-ok: main's IPC wrap reports a rejection, and the tip keeps the thumbnail
    window.electronAPI.clipboard.readSavedImage(image.path).then((dataUrl) => { if (!closed) setSource(dataUrl); }, () => undefined);
    return () => { closed = true; };
  }, [image.path]);
  const scale = Math.min(1, PREVIEW_MAX.width / image.width, PREVIEW_MAX.height / image.height);
  return (
    <img
      src={source ?? image.thumbnail}
      alt=""
      width={Math.max(1, Math.round(image.width * scale))}
      height={Math.max(1, Math.round(image.height * scale))}
      className={`block ${source ? '' : 'opacity-40'}`}
      data-testid="artifact-note-image-whole"
    />
  );
}

/**
 * The message field over the canvas, with the notes waiting to go on top of it
 * (#1370 [6], [28]). Enter, Ctrl+Enter, or the button sends them all at once.
 * Four rows show, then the list scrolls, newest at the bottom. A row's click
 * moves the canvas to its mark. An image pasted into the field or dropped on the
 * box becomes a row of its own (#1457).
 */
export function ArtifactNotesPanel({ artifactName, notes, shown, text, onText, onImages, toDesignAgent, designerWorking, sending, sendable, onRemove, onGlide, onSend }: ArtifactNotesPanelProps) {
  const { t } = useLingui();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const [imageOver, setImageOver] = useState(false);
  const numbersOfImages = imageNumbers(notes);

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
    // With text typed, Escape clears the box and goes no further. Empty, it is the window's.
    if (event.key === 'Escape' && text !== '') {
      event.stopPropagation();
      onText('');
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) onSend();
  };

  // Text on the clipboard beside a picture of it (a cell copied from a spreadsheet) pastes as text.
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imageFilesIn(event.clipboardData);
    if (files.length === 0 || event.clipboardData.getData('text/plain') !== '') return;
    event.preventDefault();
    event.stopPropagation();
    onImages(files);
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!dragHoldsImage(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    setImageOver(true);
  };
  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    // Moving onto a child of the box fires a leave too.
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setImageOver(false);
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setImageOver(false);
    const files = imageFilesIn(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onImages(files);
  };

  const empty = toDesignAgent ? t`Send a message to the Designer` : t`Send a message to the task's agent`;
  const working = toDesignAgent && designerWorking;
  const placeholder = noteCount > 0 ? t`Add a message` : sending ? t`Sending` : working ? t`Designer is working. Send a message` : empty;
  return (
    <div
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`pointer-events-auto min-w-0 rounded-[20px] border ${FLOAT_EDGE_CLASS} ${
        imageOver ? 'border-accent bg-[color-mix(in_srgb,var(--color-accent)_10%,var(--color-surface-raised))]' : 'border-transparent bg-surface-raised'
      }`}
      data-image-over={imageOver || undefined}
      data-testid="artifact-notes"
    >
      {noteCount > 0 && (
        <ol
          ref={listRef}
          className="max-h-[129px] overflow-y-auto border-b border-edge px-2 py-1 [&::-webkit-scrollbar-track]:mt-3"
          aria-label={t`Notes`}
          data-testid="artifact-notes-list"
        >
          {notes.map((note, index) => {
            const number = index + 1;
            const imageNumber = numbersOfImages.get(note.id);
            const otherVersion = note.version !== shown;
            const versionLabel = note.version === 'original' ? t`Original` : `v${note.version}`;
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
                  {note.image ? (
                    <Tooltip label={t`Image ${imageNumber}`} describe={false} content={<WholeImage image={note.image} />}>
                      <span className="flex min-w-0 items-center gap-2" data-testid="artifact-note-image">
                        <img
                          src={note.image.thumbnail}
                          alt=""
                          draggable={false}
                          className="h-[22px] w-[22px] flex-shrink-0 rounded-[3px] border border-edge-input object-cover object-left-top"
                        />
                        <span className="min-w-0 truncate text-xs text-fg">{t`Image ${imageNumber}`}</span>
                      </span>
                    </Tooltip>
                  ) : (
                    <Tooltip label={note.text}>
                      <span className="min-w-0 truncate text-xs text-fg">{note.text}</span>
                    </Tooltip>
                  )}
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
      <div className="relative flex items-end gap-1.5 py-[5px] pl-3.5 pr-[5px]">
        {imageOver && (
          <span className="pointer-events-none absolute left-3.5 top-[8px] flex items-center gap-1.5 text-xs leading-5 text-accent-fg" data-testid="artifact-notes-drop-hint">
            <ImagePlus size={14} aria-hidden="true" />
            {t`Drop to add it as a note`}
          </span>
        )}
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => onText(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          aria-label={t`Message about ${artifactName}`}
          data-testid="artifact-notes-input"
          className={`max-h-[160px] min-w-0 flex-1 resize-none bg-transparent py-[3px] text-xs leading-5 text-fg placeholder:text-fg-faint outline-none ${imageOver ? 'invisible' : ''}`}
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
