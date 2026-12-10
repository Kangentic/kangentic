import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { CornerDownLeft } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { fitTextarea } from '../../dialogs/task-detail/changes/LineCommentField';
import type { ViewerMarkPlaces } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { placeNoteField, type PlaceBox } from './mark-note-place';

interface MarkNoteFieldProps {
  /** The note's number, as its mark's badge shows it. */
  number: number;
  /** The mark is not a note yet; otherwise the field edits that note. */
  pending: boolean;
  places: ViewerMarkPlaces;
  text: string;
  onText: (text: string) => void;
  /** The canvas is moving: the field waits, and comes back at its mark. */
  moving: boolean;
  /** Room at the top and bottom the view's floating controls take. */
  clear: { top: number; bottom: number };
  /** Counts the marks made since the view opened. Each takes the keyboard; a mark the view was restored with does not. */
  focusKey: number;
  onSubmit: () => void;
  onSendAll: () => void;
  onCancel: () => void;
}

/**
 * The note field at a mark (#1370 [17], 6A): what should change there. Enter
 * puts it on the list, Ctrl+Enter sends the list, Escape drops only this one.
 */
export function MarkNoteField({ number, pending, places, text, onText, moving, clear, focusKey, onSubmit, onSendAll, onCancel }: MarkNoteFieldProps) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const place = places.marks.find((mark) => mark.number === number && mark.pending === pending) ?? null;

  // The field draws once the canvas says where its mark is, so it waits for that too.
  const placed = place !== null;
  useEffect(() => {
    if (placed && focusKey > 0) textareaRef.current?.focus();
  }, [focusKey, placed]);

  // Placed after every render: its height follows its text, and its mark moves with the canvas.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const textarea = textareaRef.current;
    const host = root?.offsetParent;
    if (!root || !textarea || !host || !place) return;
    fitTextarea(textarea);
    // The page inside the webview can have its own zoom, so its pixels are scaled to these.
    const scale = places.width > 0 ? host.clientWidth / places.width : 1;
    const scaled = (box: PlaceBox): PlaceBox => ({ x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale });
    const spot = placeNoteField(
      scaled(place),
      { width: root.offsetWidth, height: root.offsetHeight },
      { width: host.clientWidth, height: host.clientHeight },
      clear,
      places.marks.filter((mark) => mark !== place).map(scaled),
    );
    root.style.left = `${spot.x}px`;
    root.style.top = `${spot.y}px`;
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      onSendAll();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      onSubmit();
      return;
    }
    if (event.key === 'Escape') {
      // This field's own Escape: it drops this note, not the task window.
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  if (!place) return null;
  const ready = text.trim() !== '';
  return (
    <div
      ref={rootRef}
      className={`absolute z-10 flex w-[280px] max-w-[calc(100%-16px)] items-end gap-2 rounded-lg border border-edge-input bg-surface-raised py-1.5 pl-2.5 pr-1.5 shadow-lg ${moving ? 'pointer-events-none opacity-0' : ''}`}
      data-testid="artifact-mark-note"
    >
      <span
        className="mb-[3px] flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full bg-accent-emphasis text-[11px] font-bold text-accent-on"
        aria-hidden="true"
      >
        {number}
      </span>
      <textarea
        ref={textareaRef}
        rows={1}
        value={text}
        onChange={(event) => onText(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t`What should change here?`}
        aria-label={t`Note ${number}`}
        className="max-h-[120px] min-w-0 flex-1 resize-none bg-transparent py-[2px] text-xs leading-5 text-fg outline-none placeholder:text-fg-faint"
        data-testid="artifact-mark-note-input"
      />
      <Tooltip label={t`Add to the list`}>
        <button
          type="button"
          onClick={onSubmit}
          disabled={!ready}
          aria-label={t`Add note ${number} to the list`}
          className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md transition-colors ${
            ready ? 'bg-accent-emphasis text-accent-on hover:bg-accent' : 'bg-surface-hover text-fg-faint'
          }`}
          data-testid="artifact-mark-note-add"
        >
          <CornerDownLeft size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}
