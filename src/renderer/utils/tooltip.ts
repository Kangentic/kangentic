/**
 * The pure half of `Tooltip` (components/Tooltip.tsx): its timing, where it sits, what a
 * screen reader hears, its classes, and the one-tip-at-a-time state every instance shares.
 *
 * No DOM imports, so the unit tier and the UI spec read the same numbers the component runs on.
 */

/** Every tip: fixed above everything, never hit by the pointer. Positioned imperatively. */
export const TIP_BASE_CLASS = 'pointer-events-none fixed left-0 top-0 z-[2147483646] rounded-md text-xs shadow-tooltip';
/** The label shape: inverted, wrapping at 280px (or the window, if narrower). */
export const LABEL_TIP_CLASS = 'w-max max-w-[min(280px,calc(100vw-16px))] bg-fg px-2 py-1 leading-4 text-surface';
/** The label shape's row: the optional icon, the text, then the key chips. */
export const LABEL_TIP_ROW_CLASS = 'flex items-start gap-1.5';
export const LABEL_TIP_TEXT_CLASS = 'min-w-0 whitespace-pre-line break-words';
export const TIP_KEYS_CLASS = 'ml-1 flex shrink-0 items-center gap-0.5 self-center';
export const KEY_CHIP_CLASS = 'inline-flex h-4 min-w-4 items-center justify-center rounded-[3px] border border-tooltip-chip-edge bg-tooltip-chip px-1 font-sans text-[11px] font-medium leading-none text-surface';
/**
 * The stacked shape: an optional head line, a rule, then one row per action
 * with its key chips at the right. A link's tip (a terminal link drawn by hand
 * in `terminal-links/link-tip.ts`, a PR pill or an artifact through `Tooltip`'s
 * `rows`). The rule runs edge to edge, so the padding is the parts'.
 */
export const STACK_TIP_CLASS = 'flex w-max max-w-[min(480px,calc(100vw-16px))] flex-col bg-fg leading-4 text-surface';
export const STACK_TIP_HEAD_CLASS = 'truncate px-2 py-1 text-tooltip-muted';
/** The same head with a mark before it (a PR host's logo), the text still cut with an ellipsis. */
export const STACK_TIP_HEAD_WITH_ICON_CLASS = 'flex min-w-0 items-center gap-1.5 px-2 py-1 text-tooltip-muted';
/** A stacked tip that names a link's destination: the name on top in the tip's own tone, the address muted under it. */
export const STACK_TIP_TITLE_CLASS = 'truncate px-2 pt-1';
export const STACK_TIP_DESTINATION_CLASS = 'truncate px-2 pb-1 text-tooltip-muted';
export const STACK_TIP_RULE_CLASS = 'h-px shrink-0 bg-tooltip-chip-edge/40';
export const STACK_TIP_ROWS_CLASS = 'grid grid-cols-[auto_auto] items-center gap-x-4 gap-y-1 px-2 py-1';
/** A stacked tip of facts, not actions: each row led by its mark, in one column. The head keeps the tip's own tone. */
export const STACK_TIP_FACTS_HEAD_CLASS = 'flex items-center gap-1.5 px-2 py-1';
export const STACK_TIP_FACTS_CLASS = 'grid grid-cols-[auto_1fr] items-center gap-x-1.5 gap-y-1 px-2 py-1';
export const STACK_TIP_ROW_KEYS_CLASS = 'flex items-center gap-0.5 justify-self-end';

/** Hover dwell before a cold tip opens. Long enough that sweeping across a row of icons shows nothing. */
export const TOOLTIP_DWELL_MS = 400;
/** After a tip closes by pointer leave or blur, the next trigger's tip opens at once for this long. */
export const TOOLTIP_WARM_MS = 300;
/** Gap between the trigger and the tip. */
export const TIP_OFFSET = 8;
/** Minimum distance the tip keeps from the window edge. */
export const VIEWPORT_PADDING = 8;

export interface TipAnchor {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

export interface TipSize {
  width: number;
  height: number;
}

export interface TipPlacement {
  left: number;
  top: number;
  side: 'above' | 'below' | 'right';
}

/** A side a trigger asks for ahead of the default above-then-below. */
export type TipPreferredSide = 'right';

function clamp(value: number, low: number, high: number): number {
  // `high` falls below `low` for a tip wider than the window; the low edge wins, since a tip
  // that starts off-screen is unreadable from its first character rather than its last.
  return Math.max(low, Math.min(value, Math.max(low, high)));
}

/**
 * Centred over the trigger, then clamped inside the window. Above unless there is no room, so
 * the tip does not cover the next control down in a stack; below as the fallback, pulled up
 * only if even that would leave the window.
 *
 * Centred-then-clamped rather than edge-aligned the way `usePopoverPosition` places menus: a
 * menu anchored to a trigger's edge reads as belonging to it, while a tip reads as belonging to
 * whatever it points at, so it stays centred until the window forces it sideways.
 *
 * `preferred: 'right'` is for a control in a vertical stack along the window's left edge (the
 * app rail): above or below, the tip covers the next control in the stack, and beside it covers
 * nothing. It is centred on the trigger's height, and falls back to above-then-below when the
 * window has no room beside the trigger.
 */
export function placeTip(anchor: TipAnchor, size: TipSize, viewport: TipSize, preferred?: TipPreferredSide): TipPlacement {
  if (preferred === 'right') {
    const beside = anchor.left + anchor.width + TIP_OFFSET;
    if (beside + size.width <= viewport.width - VIEWPORT_PADDING) {
      const centred = anchor.top + (anchor.bottom - anchor.top) / 2 - size.height / 2;
      return {
        left: beside,
        top: clamp(centred, VIEWPORT_PADDING, viewport.height - size.height - VIEWPORT_PADDING),
        side: 'right',
      };
    }
  }
  const left = clamp(
    anchor.left + anchor.width / 2 - size.width / 2,
    VIEWPORT_PADDING,
    viewport.width - size.width - VIEWPORT_PADDING,
  );
  const above = anchor.top - TIP_OFFSET - size.height;
  if (above >= VIEWPORT_PADDING) return { left, top: above, side: 'above' };
  const below = anchor.bottom + TIP_OFFSET;
  const lowest = viewport.height - VIEWPORT_PADDING - size.height;
  return { left, top: Math.max(VIEWPORT_PADDING, Math.min(below, lowest)), side: 'below' };
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** True when the tip's label only repeats the name the trigger already announces. */
export function repeatsTriggerName(label: string, triggerName: string | undefined): boolean {
  return triggerName !== undefined && normalize(label) === normalize(triggerName);
}

/**
 * What a screen reader hears beyond the trigger's own name: the label (unless it only repeats
 * that name), the live shortcut, and the detail line. Empty when the tip adds nothing, as on an
 * icon button whose name is its tip and which has no shortcut.
 */
export function tipDescription(parts: { label: string; readLabel: boolean; combo: string; detail?: string }): string {
  const first = parts.readLabel
    ? (parts.combo === '' ? parts.label : `${parts.label} (${parts.combo})`)
    : parts.combo;
  return [first, parts.detail ?? ''].filter((part) => part !== '').join('\n');
}

/** Whether a control shows why it is off: it is disabled and has a reason. An empty reason is none. */
export function showsDisabledReason(disabled: boolean | undefined, disabledReason: string | null | undefined): boolean {
  return disabled === true && disabledReason !== undefined && disabledReason !== null && disabledReason !== '';
}

/**
 * The text a control's tip shows: the reason it is off while that applies, otherwise its own tip.
 * '' when there is neither, which holds the tip shut.
 */
export function tipLabel(parts: { disabled?: boolean; disabledReason?: string | null; tip?: string }): string {
  if (showsDisabledReason(parts.disabled, parts.disabledReason)) return parts.disabledReason ?? '';
  return parts.tip ?? '';
}

// hmr-safe: the close function of the tip on screen, so the next one can replace it (one tip at
// a time). A Fast Refresh forgets it, so a tip still showing is not replaced by the next one: a
// hover tip closes at pointer leave, and a keyboard-focus tip stays beside the next until blur.
// Dev-only and cosmetic.
let shownTipClose: (() => void) | null = null;
// hmr-safe: a 300ms warm window; a Fast Refresh at worst makes the next tip wait out its dwell once.
let lastWarmCloseAt = Number.NEGATIVE_INFINITY;

/** Whether the next tip opens at once: one is showing, or one closed by leave or blur just now. */
export function isTipWarm(now: number): boolean {
  return shownTipClose !== null || now - lastWarmCloseAt < TOOLTIP_WARM_MS;
}

/** Record `close` as the tip on screen, closing whichever tip held that place. */
export function claimTip(close: () => void): void {
  const previous = shownTipClose;
  if (previous !== null && previous !== close) previous();
  shownTipClose = close;
}

/**
 * Forget `close` as the tip on screen. `warm` starts the warm window: true for a close by
 * pointer leave, blur or replacement, false for Escape, a press, a scroll or a resize, after
 * which the next tip waits its full dwell again.
 */
export function releaseTip(close: () => void, warm: boolean, now: number): void {
  if (shownTipClose !== close) return;
  shownTipClose = null;
  if (warm) lastWarmCloseAt = now;
}

/** Test seam: forget every tip and every close. */
export function resetTipStateForTests(): void {
  shownTipClose = null;
  lastWarmCloseAt = Number.NEGATIVE_INFINITY;
}
