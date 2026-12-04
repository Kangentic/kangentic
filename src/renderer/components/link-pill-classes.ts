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

/**
 * How a card's issue or PR pill takes its room on the link row (#1330). `fill`
 * shares the row in equal parts with the other `fill` pills (one pill alone
 * takes it all), its content centered. `natural` keeps its own width, beside
 * an artifact pill that takes the rest.
 */
export type CardLinkFit = 'fill' | 'natural';

/** The wrapper of a `fill` pill: an equal share of the row, whatever its content. */
export const CARD_FILL_SLOT_CLASS = 'relative flex min-w-0 flex-1 basis-0';

/** The wrapper of a `natural` pill. */
export const CARD_NATURAL_SLOT_CLASS = 'relative flex flex-shrink-0';

/**
 * Marks the card's link row, and the one pill on it that takes the leftover
 * room (the artifact pill). A PR pill beside it reads how much of that room is
 * spare before it keeps its state icon.
 */
export const LINK_ROW_ATTRIBUTE = 'data-link-row';
export const LINK_ROW_GROW_ATTRIBUTE = 'data-link-row-grow';

/** A completed task's strip metric. */
export const METRIC_CLASS = 'inline-flex items-center gap-[5px] rounded text-fg hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-accent';
