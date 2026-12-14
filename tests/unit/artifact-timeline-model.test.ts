/**
 * Where the Timeline's dots and cards sit (#1370). A wrong place here moves the
 * canvas to a version the owner did not point at.
 */
import { describe, expect, it } from 'vitest';
import {
  dotShows, firstShownCard, stopAt, stopsToDraw, tickAt, timelineLayout, timelineStops,
} from '../../src/renderer/components/artifacts/view/timeline-model';
import { artifactStillKey } from '../../src/renderer/stores/local-artifacts-store';
import type { LocalArtifact } from '../../src/shared/types';

const WIDTH = 600;

function artifact(versionCount: number, withOriginal = true): LocalArtifact {
  const savedAt = '2026-12-01T10:00:00.000Z';
  return {
    id: 'art-1', taskId: 'task-1', name: 'Pricing page', kind: 'page',
    original: withOriginal ? { kind: 'image', file: 'sketch.png', bytes: 1, savedAt } : null,
    versions: Array.from({ length: versionCount }, (_, index) => ({ number: index + 1, savedAt, bytes: 1, ...(index === 1 ? { prompt: ['Bluer'] } : {}) })),
    nextVersion: versionCount + 1, createdAt: savedAt, updatedAt: savedAt,
  };
}

describe('the Timeline\'s stops', () => {
  it('start with the Original when there is one, and carry what was asked for', () => {
    expect(timelineStops(artifact(2)).map((stop) => [stop.version, stop.prompt])).toEqual([['original', []], [1, []], [2, ['Bluer']]]);
    expect(timelineStops(artifact(2, false)).map((stop) => stop.version)).toEqual([1, 2]);
  });

  it('keep a picture of their own, apart from the artifact\'s card', () => {
    const keys = [undefined, 'original' as const, 1, 2].map((version) => artifactStillKey('project-1', artifact(2), version));
    expect(new Set(keys).size).toBe(4);
  });
});

describe('the Timeline\'s layout', () => {
  it('fills the row with five cards, or as many as there are, or as many as fit', () => {
    expect(timelineLayout(12, WIDTH).shownCards).toBe(5);
    expect(timelineLayout(3, WIDTH).shownCards).toBe(3);
    expect(timelineLayout(12, 250).shownCards).toBe(2);
    expect(timelineLayout(12, 40).shownCards).toBe(1);
    const { shownCards, pitch, cardWidth } = timelineLayout(12, WIDTH);
    expect((shownCards - 1) * pitch + cardWidth).toBeCloseTo(WIDTH);
  });

  it('puts a dot over its card while every card shows, and spreads the dots along the row past that', () => {
    const few = timelineLayout(4, WIDTH);
    expect(tickAt(few, 4, WIDTH, 2)).toBeCloseTo(2 * few.pitch + few.cardWidth / 2);
    const many = timelineLayout(20, WIDTH);
    expect(tickAt(many, 20, WIDTH, 0)).toBeCloseTo(many.cardWidth / 2);
    expect(tickAt(many, 20, WIDTH, 19)).toBeCloseTo(WIDTH - many.cardWidth / 2);
  });

  it('finds the stop a pointer is nearest, and stops at the ends', () => {
    for (const stopCount of [1, 2, 5, 6, 40]) {
      const layout = timelineLayout(stopCount, WIDTH);
      for (let index = 0; index < stopCount; index += 1) {
        expect(stopAt(layout, stopCount, WIDTH, tickAt(layout, stopCount, WIDTH, index) + 2)).toBe(index);
      }
      expect(stopAt(layout, stopCount, WIDTH, -500)).toBe(0);
      expect(stopAt(layout, stopCount, WIDTH, WIDTH + 500)).toBe(stopCount - 1);
    }
  });

  it('spreads the stops across the row when one card is as wide as the row, never NaN or out of range', () => {
    // A row too narrow for two cards shows one card the width of the row: every tick shares one place.
    const stopCount = 5;
    const layout = timelineLayout(stopCount, 40);
    expect(layout.shownCards).toBe(1);
    const results = [0, 10, 20, 30, 40].map((x) => stopAt(layout, stopCount, 40, x));
    expect(results.every((index) => Number.isInteger(index) && index >= 0 && index <= stopCount - 1)).toBe(true);
    expect(stopAt(layout, stopCount, 40, 0)).toBe(0);
    expect(stopAt(layout, stopCount, 40, 40)).toBe(stopCount - 1);
    expect(stopAt(layout, stopCount, 40, 20)).toBe(2);
  });

  it('holds the chosen card in the middle until an end is reached', () => {
    const layout = timelineLayout(9, WIDTH);
    expect([0, 2, 3, 6, 8].map((index) => firstShownCard(layout, 9, index))).toEqual([0, 0, 1, 4, 4]);
    expect(firstShownCard(timelineLayout(3, WIDTH), 3, 2)).toBe(0);
  });

  it('draws every dot up to 25 stops, then every tenth', () => {
    expect(dotShows(25, 7)).toBe(true);
    expect([0, 7, 10, 20, 25].map((index) => dotShows(26, index))).toEqual([true, false, true, true, false]);
  });

  it('asks for the pictures that show and two on each side', () => {
    const stops = timelineStops(artifact(20));
    const drawn = stopsToDraw(timelineLayout(stops.length, WIDTH), stops, 10);
    expect(drawn.map((stop) => stop.version)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(stopsToDraw(timelineLayout(stops.length, WIDTH), stops, 0)[0].version).toBe('original');
  });
});
