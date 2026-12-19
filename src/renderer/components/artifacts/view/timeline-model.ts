import type { ArtifactNoteSender, LocalArtifact } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';

/**
 * What the Timeline decides without a DOM (#1370 [52]): its stops, and where
 * its dots and cards sit for the width it has.
 */

/** One stop on the slider: the Original, then each version, oldest first. */
export interface TimelineStop {
  version: ViewerVersionRef;
  savedAt: string;
  /** The notes that asked for the version. Empty when none were recorded. */
  prompt: readonly string[];
  /** Who sent each note, beside `prompt`. Empty when the owner sent them all. */
  promptFrom: readonly ArtifactNoteSender[];
}

export interface TimelineLayout {
  /** Cards that show at once. */
  shownCards: number;
  cardWidth: number;
  /** From one card's left edge to the next one's. */
  pitch: number;
}

export const TIMELINE_CARD_GAP = 8;
const MAX_SHOWN_CARDS = 5;
const MIN_CARD_WIDTH = 112;
/** Past this many stops the dots would touch, so only every tenth shows. */
const MAX_DOTS = 25;
const DOT_EVERY = 10;
/** Cards kept ready on each side of the ones that show. */
const CARDS_AHEAD = 2;

export function timelineStops(artifact: LocalArtifact): TimelineStop[] {
  const versions = [...artifact.versions]
    .sort((left, right) => left.number - right.number)
    .map((version): TimelineStop => ({
      version: version.number,
      savedAt: version.savedAt,
      prompt: version.prompt ?? [],
      promptFrom: version.promptFrom ?? [],
    }));
  return artifact.original ? [{ version: 'original', savedAt: artifact.original.savedAt, prompt: [], promptFrom: [] }, ...versions] : versions;
}

/** Five cards across, fewer in a narrow window, and as wide as fills the row. */
export function timelineLayout(stopCount: number, width: number): TimelineLayout {
  const fitting = Math.floor((width + TIMELINE_CARD_GAP) / (MIN_CARD_WIDTH + TIMELINE_CARD_GAP));
  const shownCards = Math.max(1, Math.min(stopCount, MAX_SHOWN_CARDS, fitting));
  const pitch = (width + TIMELINE_CARD_GAP) / shownCards;
  return { shownCards, cardWidth: pitch - TIMELINE_CARD_GAP, pitch };
}

/** A stop's place on the slider: over its card while every card shows, else spread along the row. */
export function tickAt(layout: TimelineLayout, stopCount: number, width: number, index: number): number {
  if (stopCount <= layout.shownCards) return index * layout.pitch + layout.cardWidth / 2;
  return layout.cardWidth / 2 + (index * (width - layout.cardWidth)) / (stopCount - 1);
}

/** The stop nearest to a place on the slider. */
export function stopAt(layout: TimelineLayout, stopCount: number, width: number, x: number): number {
  if (stopCount <= 1) return 0;
  const first = tickAt(layout, stopCount, width, 0);
  const step = (tickAt(layout, stopCount, width, stopCount - 1) - first) / (stopCount - 1);
  // One card as wide as the row puts every stop on one place: the row's own width spreads them.
  const index = step > 0 ? (x - first) / step : (width > 0 ? x / width : 0) * (stopCount - 1);
  return Math.max(0, Math.min(stopCount - 1, Math.round(index)));
}

/** The first card that shows, so the chosen one sits in the middle wherever it can. */
export function firstShownCard(layout: TimelineLayout, stopCount: number, index: number): number {
  return Math.max(0, Math.min(index - Math.floor(layout.shownCards / 2), stopCount - layout.shownCards));
}

export function dotShows(stopCount: number, index: number): boolean {
  return stopCount <= MAX_DOTS || index % DOT_EVERY === 0;
}

/** The stops whose pictures are wanted: the cards that show, and two on each side. */
export function stopsToDraw(layout: TimelineLayout, stops: readonly TimelineStop[], index: number): readonly TimelineStop[] {
  const first = firstShownCard(layout, stops.length, index);
  return stops.slice(Math.max(0, first - CARDS_AHEAD), first + layout.shownCards + CARDS_AHEAD);
}
