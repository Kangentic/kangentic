/**
 * The edge every control floating over the canvas wears (#1508 A1): one opaque 1px ring in the faint
 * text color, and no shadow. The ring flips with the theme, so it stands off a dark mockup, a light
 * page and a photo alike, where a shadow vanishes on dark content. #1489's ring was the text color at
 * 38%, which blended with what was under it and read soft, and #1505's muted ring read too bright on
 * the dark canvas.
 */
export const FLOAT_EDGE_CLASS = 'shadow-[0_0_0_1px_var(--color-fg-faint)]';
/** The raised fill and the edge, for a floating control that sets its own shape. */
export const FLOAT_SURFACE_CLASS = `bg-surface-raised ${FLOAT_EDGE_CLASS}`;
/** A control floating over the canvas. */
export const PILL_CLASS = `pointer-events-auto flex min-w-0 items-center gap-0.5 rounded-[9px] ${FLOAT_SURFACE_CLASS} p-1`;
/** The two pills at the top stand one height, whichever buttons each holds. */
export const TOP_PILL_HEIGHT = 'min-h-[38px]';
