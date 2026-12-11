/**
 * Where the Artifacts overview's cards sit (#1370 [67]): how many columns Fit
 * view uses, and how far the overview pans. Pure, so the unit tier runs it.
 */

import type { ViewerViewState } from '../../../../shared/artifacts/artifact-viewer-protocol';

/** A card's least width at 100%. */
export const CARD_WIDTH = 240;
/** The space between two cards at 100%. */
export const CARD_GAP = 12;
/** Screen room around the cards, where an open artifact's buttons float. It stays the same at every zoom. */
export const OVERVIEW_EDGE = 12;
/** Fit view never goes under this, so a card's name stays readable. */
export const MIN_OVERVIEW_FIT_ZOOM = 0.75;
/** Screen room under the cards when one stands in the corner the zoom control floats over: the control and its edges. */
export const ZOOM_CONTROL_ROOM = 52;

export interface OverviewLayout {
  columns: number;
  /** The cards' width together, at 100%. */
  width: number;
  zoom: number;
}

export interface OverviewSize {
  width: number;
  height: number;
}

/** Screen room under the cards. The zoom control floats over the last column, so only a full last row has to clear it. */
export function roomUnder(cardCount: number, columns: number): number {
  return cardCount % columns === 0 ? ZOOM_CONTROL_ROOM : OVERVIEW_EDGE;
}

/** The cards at 100%, as many across as the width holds, stretched to fill it. */
export function fullSizeLayout(viewWidth: number): OverviewLayout {
  const width = viewWidth - OVERVIEW_EDGE * 2;
  return { columns: Math.max(1, Math.floor((width + CARD_GAP) / (CARD_WIDTH + CARD_GAP))), width, zoom: 1 };
}

/**
 * Fit view: the fewest columns that show every card at once, so the cards are
 * as large as they can be. Past MIN_OVERVIEW_FIT_ZOOM it takes the most columns
 * that zoom allows, and the cards run on below.
 */
export function fitLayout(view: OverviewSize, cardCount: number, cardHeight: number): OverviewLayout {
  const shows = ({ columns, zoom }: OverviewLayout) => {
    const rows = Math.ceil(cardCount / columns);
    const height = rows * cardHeight + (rows - 1) * CARD_GAP;
    return height * zoom <= view.height - OVERVIEW_EDGE - roomUnder(cardCount, columns);
  };
  let layout = fullSizeLayout(view.width);
  while (!shows(layout)) {
    const columns = layout.columns + 1;
    const width = columns * CARD_WIDTH + (columns - 1) * CARD_GAP;
    const zoom = (view.width - OVERVIEW_EDGE * 2) / width;
    if (zoom < MIN_OVERVIEW_FIT_ZOOM) break;
    layout = { columns, width, zoom };
  }
  return layout;
}

/**
 * One axis of the pan limit, in screen pixels. Cards that fit hold still at
 * `resting`; more than fit stop with their edge at the view's.
 */
function heldAxis(offset: number, size: number, viewSize: number, roomAfter: number, resting: number): number {
  const end = viewSize - roomAfter - size;
  // Half a pixel, so a rounded width never pans by a hair.
  if (end >= OVERVIEW_EDGE - 0.5) return resting;
  return Math.min(OVERVIEW_EDGE, Math.max(end, offset));
}

/** The view moved no further than the cards reach: centered across and at the top along an axis they fit. */
export function heldOverview(place: ViewerViewState, cards: OverviewSize, view: OverviewSize, under: number): ViewerViewState {
  const width = cards.width * place.zoom;
  return {
    x: heldAxis(place.x, width, view.width, OVERVIEW_EDGE, Math.round((view.width - width) / 2)),
    y: heldAxis(place.y, cards.height * place.zoom, view.height, under, OVERVIEW_EDGE),
    zoom: place.zoom,
  };
}

/** How far to move so that a card from `start` to `end` shows between `from` and `to`. One that is too big shows its start. */
export function shiftIntoView(start: number, end: number, from: number, to: number): number {
  if (start < from || end - start > to - from) return from - start;
  return end > to ? to - end : 0;
}
