import { useEffect, useRef } from 'react';
import { Trans } from '@lingui/react/macro';

interface ArtifactsIntroCardProps {
  onDismiss: () => void;
}

/**
 * The Artifacts view's first-run card (#1370): six features over the dimmed
 * view, shown once per computer. Got it, a click outside the card, or Escape
 * dismisses it for good.
 */
export function ArtifactsIntroCard({ onDismiss }: ArtifactsIntroCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    buttonRef.current?.focus();
    // An open card is the same shape as an open menu: Escape closes it in
    // capture phase so the same press does not also close the task window.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onDismiss();
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [onDismiss]);

  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/50 p-6" data-testid="artifacts-intro">
      <div
        ref={cardRef}
        role="dialog"
        aria-labelledby="artifacts-intro-title"
        className="w-full max-w-[440px] rounded-lg border border-edge bg-surface-raised p-5 shadow-xl"
        data-testid="artifacts-intro-card"
      >
        <h2 id="artifacts-intro-title" className="text-sm font-semibold text-fg">
          <Trans>Artifacts stay in this project</Trans>
        </h2>
        <ul className="mt-3 flex flex-col gap-2 text-sm text-fg-tertiary">
          <li><span className="font-medium text-fg"><Trans>Pan and zoom.</Trans></span> <Trans>The wheel pans, Ctrl+wheel zooms.</Trans></li>
          <li><span className="font-medium text-fg"><Trans>Play a board.</Trans></span> <Trans>Double-click it to try it live.</Trans></li>
          <li><span className="font-medium text-fg"><Trans>Versions.</Trans></span> <Trans>Every save is kept as its own version.</Trans></li>
          <li><span className="font-medium text-fg"><Trans>Bring your own.</Trans></span> <Trans>Drop a file or a link, then press Edit.</Trans></li>
          <li><span className="font-medium text-fg"><Trans>Default browser.</Trans></span> <Trans>Ctrl+click opens an artifact there.</Trans></li>
          <li><span className="font-medium text-fg"><Trans>Private.</Trans></span> <Trans>Nothing goes on the web unless you ask.</Trans></li>
        </ul>
        <div className="mt-4 flex justify-end">
          <button
            ref={buttonRef}
            type="button"
            onClick={onDismiss}
            className="rounded bg-accent-emphasis px-3 py-1.5 text-xs font-medium text-accent-on hover:bg-accent"
            data-testid="artifacts-intro-dismiss"
          >
            <Trans>Got it</Trans>
          </button>
        </div>
      </div>
    </div>
  );
}
