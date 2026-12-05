/**
 * The classes a card's link pills share: the issue pill, the artifacts chip and
 * the PR pill (#1317, #1342). A leaf module, so no pill's component module is
 * imported by another just for its classes, and an edit to one does not
 * refresh the others.
 */

/** A pill at rest. */
export const CARD_REST_CLASS = 'bg-surface-hover/50 text-fg-muted ring-1 ring-fg-muted/20 hover:brightness-125';

/** A pill while its menu is open: the same shape, pressed. */
export const CARD_PRESSED_CLASS = 'bg-surface-hover text-fg ring-1 ring-fg-muted/35';

/** A stack's sheet: the pill's resting fill, so the two read as one pile. */
export const CARD_SHEET_CLASS = 'bg-surface-hover/50 ring-1 ring-fg-muted/20';

/**
 * The wrapper of a pill on a card's link row (#1342): an equal share of its
 * row, whatever its content, so two pills split a row in halves and one alone
 * takes it all. The pill inside centers its content when it fits. A name that
 * does not fit is a `min-w-0 truncate` span, which shrinks to the room, so the
 * cut content starts at the pill's left edge with no measuring.
 */
export const CARD_SLOT_CLASS = 'relative flex min-w-0 flex-1 basis-0';

/** The PR's slot when a card shows all three pills: a row of its own, under the issue and artifact (#1342). */
export const CARD_FULL_ROW_SLOT_CLASS = 'relative flex min-w-0 basis-full';

/** A completed task's strip metric. */
export const METRIC_CLASS = 'inline-flex items-center gap-[5px] rounded text-fg hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-accent';
