/**
 * The edge every control floating over the canvas wears (#1489): an outer ring in the text color at
 * 38% over an inner hover-surface hairline, and no shadow. The ring flips with the theme, so it
 * stands off a dark mockup, a light page and a photo alike, where a shadow vanishes on dark content.
 */
export const FLOAT_EDGE_CLASS = 'shadow-[0_0_0_1px_color-mix(in_srgb,var(--color-fg)_38%,transparent),inset_0_0_0_1px_var(--color-surface-hover)]';
/** The raised fill and the edge, for a floating control that sets its own shape. */
export const FLOAT_SURFACE_CLASS = `bg-surface-raised ${FLOAT_EDGE_CLASS}`;
/** A control floating over the canvas. */
export const PILL_CLASS = `pointer-events-auto flex min-w-0 items-center gap-0.5 rounded-[9px] ${FLOAT_SURFACE_CLASS} p-1`;
/** The two pills at the top stand one height, whichever buttons each holds. */
export const TOP_PILL_HEIGHT = 'min-h-[38px]';
