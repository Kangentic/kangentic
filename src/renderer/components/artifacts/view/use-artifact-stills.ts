import { useEffect, useRef } from 'react';
import { artifactStillKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import type { LocalArtifact } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';

/**
 * Pictures drawn at once. Each is mostly a wait for its page to settle:
 * 13 took 11.3 s one at a time, 3.5 s four at a time and 1.9 s eight at a time,
 * and none slower by more than 0.13 s.
 */
const STILLS_AT_ONCE = 8;

export interface ArtifactStillRequest {
  artifact: LocalArtifact;
  /** A version's own picture. Left out, the one the artifact's card shows. */
  version?: ViewerVersionRef;
}

/**
 * Draw these pictures a few at once, in order, each from a page opened out of
 * sight. New requests replace the ones still waiting, and never add to how
 * many are drawn at once. Keep `requests` the same object while it asks for
 * the same pictures; null asks for none.
 */
export function useArtifactStills(projectId: string, requests: readonly ArtifactStillRequest[] | null): void {
  const waitingRef = useRef<Array<() => Promise<void>>>([]);
  const runningRef = useRef(0);
  const drawingRef = useRef(new Set<string>());

  useEffect(() => {
    if (!requests) return;
    waitingRef.current = requests.map(({ artifact, version }) => async () => {
      // Asked for again while it is drawn: the first ask draws it.
      const key = `${artifactStillKey(projectId, artifact, version)}:${artifact.updatedAt}`;
      if (drawingRef.current.has(key)) return;
      drawingRef.current.add(key);
      await useLocalArtifactsStore.getState().loadStill(projectId, artifact, version);
      drawingRef.current.delete(key);
    });
    const drawWaiting = async () => {
      runningRef.current += 1;
      for (let draw = waitingRef.current.shift(); draw; draw = waitingRef.current.shift()) await draw();
      runningRef.current -= 1;
    };
    while (runningRef.current < STILLS_AT_ONCE && waitingRef.current.length > 0) void drawWaiting();
    return () => { waitingRef.current = []; };
  }, [projectId, requests]);
}
