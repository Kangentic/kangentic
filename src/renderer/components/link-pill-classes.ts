/**
 * The classes a card's link pills share: the artifacts chip and the issue pill
 * (#1317). A leaf module, so neither pill's component module is imported by the
 * other just for its classes, and an edit to one does not refresh the other.
 */

/** A pill at rest. */
export const CARD_REST_CLASS = 'bg-surface-hover/50 text-fg-muted ring-1 ring-fg-muted/20 hover:brightness-125';

/** A pill while its menu is open: the same shape, pressed. */
export const CARD_PRESSED_CLASS = 'bg-surface-hover text-fg ring-1 ring-fg-muted/35';

/** A stack's sheet: the pill's resting fill, so the two read as one pile. */
export const CARD_SHEET_CLASS = 'bg-surface-hover/50 ring-1 ring-fg-muted/20';

/** A completed task's strip metric. */
export const METRIC_CLASS = 'inline-flex items-center gap-[5px] rounded text-fg hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-accent';
