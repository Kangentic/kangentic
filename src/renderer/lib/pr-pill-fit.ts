/**
 * How much of its state the board card's PR pill shows (#1330):
 * - `word`: `#12 | icon Word`, the state's one word after a divider.
 * - `icon`: `#12 icon`, the state icon right after the number.
 * - `bare`: `#12` alone.
 *
 * The word shows only when the whole word fits, and the icon only when it
 * does. The widths are measured in the current language, never assumed, so a
 * long translation falls back to the icon instead of clipping.
 */
export type PrPillForm = 'word' | 'icon' | 'bare';

export interface PrPillFitInput {
  /** The room the pill has, in CSS pixels. */
  availableWidth: number;
  /** The pill's own width drawn as `word`. */
  wordFormWidth: number;
  /** The pill's own width drawn as `icon`. */
  iconFormWidth: number;
  /** Whether the state has an icon after the number (draft, merged, closed and plain open do not). */
  hasStateIcon: boolean;
  /** Whether the state has a word (a PR whose state was never tracked does not). */
  hasWord: boolean;
  /** False beside an artifact, where the PR keeps its natural width and never shows the word. */
  allowWord: boolean;
}

/**
 * The richest form that fits. Half a pixel of slack absorbs sub-pixel layout,
 * so a pill measured at exactly its own width does not flip to the next form.
 */
export function choosePrPillForm(input: PrPillFitInput): PrPillForm {
  const room = input.availableWidth + 0.5;
  if (input.allowWord && input.hasWord && input.wordFormWidth <= room) return 'word';
  if (input.hasStateIcon && input.iconFormWidth <= room) return 'icon';
  return 'bare';
}
