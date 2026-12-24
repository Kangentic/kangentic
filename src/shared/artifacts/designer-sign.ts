/**
 * The timing of the sign the Artifacts view draws while its Designer works (#1526). Two pages draw
 * it, the app's (the edge, and the overview's dots) and the canvas viewer's (an open canvas's dots),
 * so both take it from here.
 */

/** One breath. `index.css` and `viewer.css` hold the same number. */
export const DESIGNER_BREATH_MS = 5000;

/** How long the sign takes to go once the turn ends. The breath runs on under it, or the fade would jump. */
export const DESIGNER_FADE_OUT_MS = 500;

/**
 * Put every breath under `element` in step with the clock on the wall. Each page has a timeline of
 * its own, which starts when the page loads, so `startTime = 0` would leave the edge and the dots
 * apart. It also carries the breath on over a remount. The fade is a transition, which keeps its
 * own start.
 */
export function anchorDesignerBreath(element: Element): void {
  if (typeof element.getAnimations !== 'function') return;
  const startTime = -(performance.timeOrigin % DESIGNER_BREATH_MS);
  for (const animation of element.getAnimations({ subtree: true })) {
    if (animation instanceof CSSAnimation) animation.startTime = startTime;
  }
}
