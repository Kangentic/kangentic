/**
 * The sign on the canvas that the Designer works (#1526): an accent edge around it, and its dots in
 * the accent. Never for the task's agent, and never while the Designer waits, which the bar's mark says.
 *
 * Both only change opacity, take no pointer and sit under the view's floating controls. Mounted with
 * the Designer already at work they are there at once, since a transition does not run on a first
 * render, so a project switch or a restored window plays no entrance.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DESIGNER_FADE_OUT_MS, anchorDesignerBreath } from '../../../../shared/artifacts/designer-sign';
import { useConfigStore } from '../../../stores/config-store';

interface DesignerSignProps {
  working: boolean;
}

function SignLayer({ working, className, testId }: DesignerSignProps & { className: string; testId: string }) {
  const layerRef = useRef<HTMLDivElement>(null);
  // It breathes until it has faded out: the breath may be at its low when the turn ends.
  const [fadingOut, setFadingOut] = useState(false);
  const [wasWorking, setWasWorking] = useState(working);
  if (wasWorking !== working) {
    setWasWorking(working);
    setFadingOut(!working);
  }
  useEffect(() => {
    if (!fadingOut) return;
    const timer = window.setTimeout(() => setFadingOut(false), DESIGNER_FADE_OUT_MS);
    return () => window.clearTimeout(timer);
  }, [fadingOut]);
  const breathes = working || fadingOut;
  // Again when Animations is switched on: with it off there was no breath to put in step.
  const animationsEnabled = useConfigStore((state) => state.config.animationsEnabled);
  useLayoutEffect(() => {
    if (breathes && layerRef.current) anchorDesignerBreath(layerRef.current);
  }, [breathes, animationsEnabled]);
  return (
    <div
      ref={layerRef}
      aria-hidden="true"
      className={`kng-designer-sign ${className}`}
      data-working={working ? 'true' : 'false'}
      data-breathes={breathes ? 'true' : undefined}
      data-testid={testId}
    />
  );
}

/**
 * The edge around the canvas. The under layer is drawn only where the canvas is light
 * (`mix-blend-mode: darken`), where it makes the line 3px and its glow stronger. A blend reads what
 * is behind it in its own stacking context, so this goes beside the canvas, never inside a faded or
 * moved box of its own.
 */
export function DesignerEdge({ working }: DesignerSignProps) {
  return (
    <>
      <SignLayer working={working} className="kng-designer-edge kng-designer-edge-over-light z-10" testId="artifacts-designer-edge-over-light" />
      <SignLayer working={working} className="kng-designer-edge z-10" testId="artifacts-designer-edge" />
    </>
  );
}

/** The canvas's dots in the accent, over its gray ones. It takes its parent's `background-position`, so it pans with them. */
export function DesignerDots({ working }: DesignerSignProps) {
  return <SignLayer working={working} className="kng-designer-dots -z-[1]" testId="artifacts-designer-dots" />;
}
