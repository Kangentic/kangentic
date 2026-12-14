/**
 * The Artifacts overview's picture queue (#1370): at most 8 pictures at once, a newer ask replacing
 * the ones still waiting, and one draw for a picture asked for twice. The hook is run as a plain
 * function over a small stand-in for React's refs and effects, since this tier has no DOM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Slot { current: unknown }
let slots: Slot[] = [];
let slotIndex = 0;
let cleanup: (() => void) | void;

vi.mock('react', () => ({
  useRef: (initial: unknown) => {
    if (!slots[slotIndex]) slots[slotIndex] = { current: initial };
    return slots[slotIndex++];
  },
  useEffect: (effect: () => (() => void) | void) => { cleanup = effect(); },
}));

import { useArtifactStills, type ArtifactStillRequest } from '../../src/renderer/components/artifacts/view/use-artifact-stills';
import { useLocalArtifactsStore } from '../../src/renderer/stores/local-artifacts-store';
import type { LocalArtifact } from '../../src/shared/types';

const STAMP = '2026-12-01T00:00:00.000Z';

function artifact(id: string): LocalArtifact {
  return { id, taskId: 't1', name: id, kind: 'page', original: null, versions: [], nextVersion: 1, createdAt: STAMP, updatedAt: STAMP };
}

function renderHook(requests: readonly ArtifactStillRequest[] | null): void {
  slotIndex = 0;
  useArtifactStills('p1', requests);
}

let started: string[] = [];
let finish: Array<() => void> = [];

beforeEach(() => {
  slots = [];
  started = [];
  finish = [];
  cleanup = undefined;
  useLocalArtifactsStore.setState({
    loadStill: (_projectId: string, subject: LocalArtifact) => new Promise<void>((resolve) => {
      started.push(subject.id);
      finish.push(resolve);
    }),
  });
});

afterEach(() => {
  if (typeof cleanup === 'function') cleanup();
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('useArtifactStills', () => {
  it('draws eight at once and starts the next as each one ends', async () => {
    const requests = Array.from({ length: 12 }, (_, index) => ({ artifact: artifact(`a${index}`) }));
    renderHook(requests);
    expect(started).toEqual(requests.slice(0, 8).map((request) => request.artifact.id));

    finish[0]();
    await settle();
    expect(started).toHaveLength(9);
    expect(started[8]).toBe('a8');
  });

  it('a newer ask replaces the pictures still waiting and adds nothing to how many draw at once', async () => {
    const first = Array.from({ length: 10 }, (_, index) => ({ artifact: artifact(`old${index}`) }));
    renderHook(first);
    expect(started).toHaveLength(8);

    renderHook([{ artifact: artifact('new0') }, { artifact: artifact('new1') }]);
    // Eight are still drawing, so the new ones wait and the two old waiting ones are gone.
    expect(started).toHaveLength(8);

    finish[0]();
    await settle();
    expect(started).toHaveLength(9);
    expect(started[8]).toBe('new0');
    finish[1]();
    await settle();
    expect(started[9]).toBe('new1');
    expect(started).not.toContain('old8');
    expect(started).not.toContain('old9');
  });

  it('draws a picture asked for again while it is drawing only once', async () => {
    const subject = artifact('same');
    renderHook([{ artifact: subject }]);
    renderHook([{ artifact: subject }]);
    await settle();
    expect(started).toEqual(['same']);
  });

  it('asks for nothing when given null', () => {
    renderHook(null);
    expect(started).toEqual([]);
  });
});
