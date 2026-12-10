import { useEffect, useMemo, useState } from 'react';
import type { LocalArtifact } from '../../../../shared/types';
import type { ViewerVersionRef, ViewerViewKey } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { latestVersion } from '../../../../shared/artifacts/local-artifacts';
import { timelineStops, type TimelineStop } from './timeline-model';

/** How long the slider rests on a version before its page loads. Until then its saved picture shows. */
const SETTLE_MS = 150;

export interface ArtifactTimelineState {
  open: boolean;
  stops: readonly TimelineStop[];
  /** The stop the slider is on, ahead of the version on the canvas while it moves. */
  index: number;
  promptOpen: boolean;
  setPromptOpen: (open: boolean) => void;
  toggle: () => void;
  stepTo: (index: number) => void;
  /** Close, keeping the version the slider is on. */
  keep: () => void;
  onKey: (key: ViewerViewKey) => void;
}

/**
 * The Timeline's state (#1370 [52]). `setPicked` chooses the version on the
 * canvas: while the Timeline is open it is always pinned, so a version that
 * arrives joins the end and moves nothing.
 */
export function useArtifactTimeline(
  artifact: LocalArtifact,
  shown: ViewerVersionRef | null,
  setPicked: (version: ViewerVersionRef | null) => void,
): ArtifactTimelineState {
  const [session, setSession] = useState<{ startedOn: ViewerVersionRef; step: ViewerVersionRef; promptOpen: boolean } | null>(null);
  const stops = useMemo(() => timelineStops(artifact), [artifact]);
  const open = session !== null && artifact.versions.length > 0;
  const indexOf = (version: ViewerVersionRef | null): number => stops.findIndex((stop) => stop.version === version);
  // A version deleted while the slider was on it leaves the one on the canvas.
  const stepIndex = session ? indexOf(session.step) : -1;
  const index = Math.max(0, stepIndex !== -1 ? stepIndex : indexOf(shown));
  const step = open ? stops[index]?.version ?? null : null;

  useEffect(() => {
    if (step === null || step === shown) return;
    const timer = window.setTimeout(() => setPicked(step), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [step, shown, setPicked]);

  // The newest version is followed rather than pinned, so the next save shows itself.
  const closeOn = (version: ViewerVersionRef | null) => {
    setPicked(version === latestVersion(artifact) ? null : version);
    setSession(null);
  };
  const stopNear = (next: number): TimelineStop | undefined => stops[Math.max(0, Math.min(stops.length - 1, next))];
  const stepTo = (next: number) => {
    const stop = stopNear(next);
    if (stop) setSession((current) => (current ? { ...current, step: stop.version } : current));
  };
  // Counted from the newest step, not the drawn one: two keys can land before a render.
  const stepBy = (count: number) => setSession((current) => {
    if (!current) return current;
    const from = indexOf(current.step);
    const stop = stopNear((from !== -1 ? from : index) + count);
    return stop ? { ...current, step: stop.version } : current;
  });
  const keep = () => closeOn(step);
  const setPromptOpen = (promptOpen: boolean) => setSession((current) => (current ? { ...current, promptOpen } : current));

  return {
    open,
    stops,
    index,
    promptOpen: session?.promptOpen ?? false,
    setPromptOpen,
    toggle: () => {
      if (open) keep();
      else if (shown !== null) {
        setPicked(shown);
        setSession({ startedOn: shown, step: shown, promptOpen: false });
      }
    },
    stepTo,
    keep,
    onKey: (key) => {
      if (!session || !open) return;
      switch (key) {
        case 'left': stepBy(-1); return;
        case 'right': stepBy(1); return;
        case 'enter': keep(); return;
        case 'escape':
          if (session.promptOpen) setPromptOpen(false);
          else closeOn(session.startedOn);
      }
    },
  };
}
