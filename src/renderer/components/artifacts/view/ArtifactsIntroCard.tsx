import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowRight, ArrowUp, Check, Maximize, Maximize2 } from 'lucide-react';
import { isPressOnToast } from '../../../utils/backdrop-press';
import { focusIsInTypingSurface } from '../../../utils/terminal-arrival-focus';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArtifactSourceIcon } from './ArtifactCard';

interface ArtifactsIntroCardProps {
  onDismiss: () => void;
}

/** One feature: a small picture of it, its name, and how. The pictures are theme tokens and Lucide icons. */
function FeatureTile({ picture, title, line }: { picture: ReactNode; title: ReactNode; line: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface">
      <div
        className="flex h-[92px] items-center justify-center gap-2 border-b border-edge bg-surface-inset px-3"
        aria-hidden="true"
      >
        {picture}
      </div>
      {/* Balanced: a translation that needs a second line never leaves one character on it. */}
      <div className="text-balance px-3 py-2">
        <div className="text-sm font-medium text-fg">{title}</div>
        <div className="text-xs text-fg-muted">{line}</div>
      </div>
    </li>
  );
}

/** A stand-in for a line of text. */
function TextBar({ className }: { className: string }) {
  return <span className={`block h-[3px] rounded-full bg-fg-faint/60 ${className}`} />;
}

/** A task window: the canvas over the agent's bar, with its terminal slid up or away. */
function MiniWindow({ terminal }: { terminal: boolean }) {
  return (
    <div className="flex h-[52px] w-[78px] flex-col overflow-hidden rounded border border-edge-input bg-surface">
      <div className="flex min-h-0 flex-1 items-center justify-center"><span className="h-[12px] w-[20px] rounded-sm bg-fg-tertiary" /></div>
      <div className="flex h-[9px] flex-shrink-0 items-center gap-1 border-t border-edge-input bg-surface-raised px-1">
        <span className="h-[4px] w-[4px] rounded-full bg-active" />
        <TextBar className="w-[20px]" />
      </div>
      {terminal && (
        <div className="flex h-[22px] flex-shrink-0 flex-col gap-1 border-t border-edge-input bg-surface-raised p-1">
          <TextBar className="w-[34px]" />
          <TextBar className="w-[48px]" />
          <TextBar className="w-[24px]" />
        </div>
      )}
    </div>
  );
}

/**
 * The Artifacts view's first-run card (#1370 [22]): six features over the dimmed
 * view, shown once per computer. Got it, a click outside the card, or Escape
 * dismisses it for good. A click on a toast is not a click outside.
 */
export function ArtifactsIntroCard({ onDismiss }: ArtifactsIntroCardProps) {
  const { t, i18n } = useLingui();
  const cardRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // The view can open on an agent's first save, so the card never takes the keyboard from typing.
    if (!focusIsInTypingSurface()) buttonRef.current?.focus();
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
      if (isPressOnToast(event)) return;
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
    <div className="@container absolute inset-0 z-30 flex items-center justify-center bg-black/50 p-4" data-dismissable-layer data-testid="artifacts-intro">
      <div
        ref={cardRef}
        role="dialog"
        aria-labelledby="artifacts-intro-title"
        className="flex max-h-full w-full max-w-[860px] flex-col gap-3 overflow-y-auto rounded-xl border border-edge bg-surface-raised p-4 shadow-xl"
        data-testid="artifacts-intro-card"
      >
        <div>
          <h2 id="artifacts-intro-title" className="text-base font-semibold text-fg"><Trans>The Artifacts view</Trans></h2>
          <p className="text-sm text-fg-muted"><Trans>It fills the task window, so your artifacts get the whole screen.</Trans></p>
        </div>
        <ul className="grid grid-cols-2 gap-2.5 @[640px]:grid-cols-3">
          <FeatureTile
            title={<Trans>Comment on anything</Trans>}
            line={<Trans>Click or circle it, then type or speak.</Trans>}
            picture={(
              <>
                <span className="relative flex h-[30px] w-[70px] items-center justify-center rounded border-2 border-dashed border-accent">
                  <TextBar className="w-[40px]" />
                  <span className="absolute -left-2 -top-2 h-4 w-4 rounded-full bg-accent-emphasis" />
                </span>
                <span className="flex h-[26px] w-[84px] items-center gap-1.5 rounded-md border border-edge-input bg-surface-raised px-1.5">
                  <span className="h-3 w-3 flex-shrink-0 rounded-full bg-accent-emphasis" />
                  <TextBar className="w-[46px]" />
                </span>
              </>
            )}
          />
          <FeatureTile
            title={<Trans>Bring in anything</Trans>}
            line={<Trans>Drop a file or paste a link.</Trans>}
            picture={(['figma', 'claude', null] as const).map((platformId) => (
              <span key={platformId ?? 'web'} className="flex h-[40px] w-[40px] items-center justify-center rounded-lg border border-edge-input bg-surface-raised text-fg-tertiary">
                <ArtifactSourceIcon url="https://example.com/" platformId={platformId ?? undefined} size={18} />
              </span>
            ))}
          />
          <FeatureTile
            title={<Trans>Talk to the agent</Trans>}
            line={<Trans>Without leaving the canvas.</Trans>}
            picture={(
              <span className="flex h-[32px] w-[170px] items-center justify-between rounded-full border border-edge-input bg-surface-raised pl-3 pr-1">
                <TextBar className="w-[96px]" />
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-emphasis text-accent-on"><ArrowUp size={13} /></span>
              </span>
            )}
          />
          <FeatureTile
            title={<Trans>Terminal one click away</Trans>}
            line={<Trans>The agent's bar slides it up.</Trans>}
            picture={(
              <>
                <MiniWindow terminal={false} />
                <ArrowRight size={12} className="text-fg-muted" />
                <MiniWindow terminal />
              </>
            )}
          />
          <FeatureTile
            title={<Trans>Zoom and pan</Trans>}
            line={<Trans>Ctrl+wheel zooms. The wheel pans.</Trans>}
            picture={(
              <span className="flex h-8 items-center overflow-hidden rounded-lg border border-edge bg-surface-raised text-xs text-fg-tertiary shadow">
                <span className="px-2 tabular-nums">{i18n.number(0.8, { style: 'percent' })}</span>
                <span className="h-full w-px bg-edge" />
                <span className="flex h-full items-center px-2.5"><Maximize size={13} /></span>
                <span className="h-full w-px bg-edge" />
                <span className="flex h-full items-center bg-surface-hover px-2.5 text-fg"><Maximize2 size={13} /></span>
              </span>
            )}
          />
          <FeatureTile
            title={<Trans>All local, every version kept</Trans>}
            line={<Trans>Ask your agent to publish one.</Trans>}
            picture={(
              <span className="flex w-[130px] flex-col rounded-md border border-edge-input bg-surface-raised p-1 text-xs">
                {[5, 4].map((version) => (
                  <span key={version} className={`flex items-center gap-2 rounded px-1.5 py-0.5 ${version === 5 ? 'bg-surface-hover font-semibold text-fg' : 'text-fg-muted'}`}>
                    {/* The version menu's row: the tick's own slot, the version, then the age at the right. */}
                    <span className="flex w-[11px] flex-shrink-0 justify-center">{version === 5 && <Check size={11} />}</span>
                    {t`v${version}`}
                    <TextBar className="ml-auto w-[36px]" />
                  </span>
                ))}
              </span>
            )}
          />
        </ul>
        <div className="flex justify-end">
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
