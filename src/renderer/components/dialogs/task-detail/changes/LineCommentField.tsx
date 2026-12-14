import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent } from 'react';
import { ArrowUp, LoaderCircle } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';

/** About five lines of text, after which the field scrolls. */
const MAX_TEXT_HEIGHT_PX = 110;
/** One row of text; taller than this means the text wrapped. */
const ONE_ROW_HEIGHT_PX = 20;

/** Size the textarea to its text, up to the cap, and return the text's full height. */
export function fitTextarea(textarea: HTMLTextAreaElement): number {
  textarea.style.overflowY = 'hidden';
  textarea.style.height = 'auto';
  const contentHeight = textarea.scrollHeight;
  textarea.style.height = `${Math.min(contentHeight, MAX_TEXT_HEIGHT_PX)}px`;
  textarea.style.overflowY = contentHeight > MAX_TEXT_HEIGHT_PX ? 'auto' : 'hidden';
  return contentHeight;
}

interface LineCommentFieldProps {
  /** Where the field floats over the diff, set by the viewer. */
  style: CSSProperties;
  /** Send the text. Resolves true when it went (sent or held), false to keep the text for another try. */
  onSend: (text: string) => Promise<boolean>;
  onClose: () => void;
  /** Goes up when a new pick ends, so the field takes focus again. */
  focusToken: number;
}

/**
 * The message box that floats over the diff under the picked lines: one field
 * with the send button inside. One row has round ends and the button beside
 * the text. Once the text wraps the field stacks, the text full width and the
 * button on its own row, and stays stacked until it is cleared. Enter sends,
 * Shift+Enter adds a line, Escape closes. A click outside closes an empty one.
 *
 * It is a plain focused textarea outside any form, so dictation types into it
 * and its auto-submit Enter sends, with nothing built here for it.
 */
export function LineCommentField({ style, onSend, onClose, focusToken }: LineCommentFieldProps) {
  const { t } = useLingui();
  const [text, setText] = useState('');
  const [stacked, setStacked] = useState(false);
  const [sending, setSending] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textRef = useRef(text);
  useLayoutEffect(() => {
    textRef.current = text;
  });

  useEffect(() => {
    textareaRef.current?.focus();
  }, [focusToken]);

  // Grow with the text, then scroll. Measured with overflow hidden, since a
  // scrollbar that comes and goes would change the wrap it measures.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) fitTextarea(textarea);
  }, [text, stacked]);

  // The field stacks the moment its text wraps at the one-row width, and goes
  // back only once the text is cleared.
  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    setText(value);
    if (value.length === 0) setStacked(false);
    else if (!stacked && fitTextarea(event.target) > ONE_ROW_HEIGHT_PX + 4) setStacked(true);
  };

  // A click outside closes the field while it holds no text.
  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (!root || root.contains(event.target as Node)) return;
      if (textRef.current.trim().length === 0) onClose();
    };
    document.addEventListener('mousedown', handlePointerDown, true);
    return () => document.removeEventListener('mousedown', handlePointerDown, true);
  }, [onClose]);

  const send = useCallback(() => {
    const message = textRef.current.trim();
    if (message.length === 0 || sending) return;
    setSending(true);
    void onSend(message).then((went) => {
      setSending(false);
      if (!went) return;
      setText('');
      setStacked(false);
    });
  }, [onSend, sending]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    if (event.key === 'Escape') {
      // The field's own Escape: it closes the field and not the task window.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const canSend = text.trim().length > 0 && !sending;
  return (
    <div
      ref={rootRef}
      style={style}
      data-testid="line-comment-field"
      data-stacked={stacked}
      data-dismissable-layer
      className={`absolute z-20 flex border border-edge-input bg-surface-raised shadow-lg transition-[border-radius] duration-100 ${
        stacked
          ? 'flex-col items-stretch gap-0.5 rounded-xl pt-2 pb-[5px] pl-3.5 pr-3.5'
          : 'items-end gap-1.5 rounded-[19px] py-[5px] pl-3.5 pr-[5px]'
      }`}
    >
      <textarea
        ref={textareaRef}
        rows={1}
        value={text}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder={t`Message the agent`}
        aria-label={t`Message the agent about the picked lines`}
        data-testid="line-comment-input"
        className={`${stacked ? 'w-full' : 'flex-1'} min-w-0 resize-none bg-transparent py-[3px] text-xs leading-5 text-fg placeholder:text-fg-faint outline-none`}
      />
      <button
        type="button"
        onClick={send}
        disabled={!canSend}
        aria-label={t`Send to the agent`}
        data-testid="line-comment-send"
        className={`flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full transition-colors ${
          stacked ? '-mr-[9px] self-end' : ''
        } ${canSend ? 'bg-accent-emphasis text-accent-on hover:bg-accent' : 'bg-surface-hover text-fg-faint'}`}
      >
        {sending ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowUp size={15} />}
      </button>
    </div>
  );
}
