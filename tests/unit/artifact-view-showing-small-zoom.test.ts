/**
 * viewShowing on a canvas whose Fit view sits under MIN_ZOOM (#1457). What an owner loses without
 * it: a tall canvas in Fit view that jumps to 10% when a note's picture is taken, so the picture is
 * a zoom the owner never chose, and the view stays there after it.
 */
import { describe, expect, it } from 'vitest';
import { viewShowing } from '../../src/artifact-viewer/mark-math';
import { MIN_ZOOM } from '../../src/shared/artifacts/view-zoom';

describe('the view that shows every mark, on a canvas fitted under the least zoom', () => {
  const insets = { top: 50, bottom: 60 };
  const fitZoom = 0.03;

  it('has a fit zoom that is under the least zoom, or the cases below prove nothing', () => {
    expect(fitZoom).toBeLessThan(MIN_ZOOM);
  });

  it('keeps that small zoom when it pans to a mark off screen', () => {
    const view = viewShowing({ x: 0, y: 0, zoom: fitZoom }, { x: 20000, y: 100, width: 40, height: 40 }, 1200, 800, insets);
    expect(view).not.toBeNull();
    expect(view?.zoom).toBe(fitZoom);
  });

  it('keeps it when the marks need more room than the canvas has, and never goes lower', () => {
    const view = viewShowing({ x: 0, y: 0, zoom: fitZoom }, { x: 0, y: 0, width: 400000, height: 400000 }, 1200, 800, insets);
    expect(view?.zoom).toBe(fitZoom);
  });
});
