import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { artifactStillKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { formatTimeAgo } from '../../../lib/datetime';
import { escapeOwnedElsewhere } from '../../../utils/escape-ownership';
import { isAnyOverlayOpen } from '../../../utils/overlay-gate';
import { KEEPS_PANE_FOCUS_ATTRIBUTE } from '../../../utils/pane-focus';
import type { LocalArtifact } from '../../../../shared/types';
import type { ViewerViewKey } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { ArtifactSourceIcon } from './ArtifactCard';
import { dotShows, firstShownCard, stopAt, stopsToDraw, tickAt, timelineLayout, type TimelineStop } from './timeline-model';
import type { ArtifactTimelineState } from './use-artifact-timeline';
import { useArtifactStills } from './use-artifact-stills';
import { ArtifactPictureMenu } from './ArtifactPictureMenu';
import { useArtifactPictureMenu } from './use-artifact-picture-menu';
import { FLOAT_SURFACE_CLASS } from './floating-pill-classes';

const VIEW_KEYS: Readonly<Record<string, ViewerViewKey>> = { ArrowLeft: 'left', ArrowRight: 'right', Enter: 'enter', Escape: 'escape' };

const PROMPT_ROW_PX = 19;
const PROMPT_PADDING_PX = 12;
/** The closed prompt's one line. */
const PROMPT_CLOSED_PX = 30;
const MAX_PROMPT_ROWS = 10;
const MIN_PROMPT_ROWS = 3;
/** The rest of the panel with its prompt open, and the artifact's pill above it. */
const AROUND_PROMPT_PX = 260;
/** The row of pictures, which a short view leaves out. */
const PICTURES_PX = 107;

/**
 * A press that moves the slider focuses nothing, so Enter keeps the version rather than pressing a
 * card. It takes the keyboard back from a terminal, which would keep the arrows and Escape.
 */
const takeKeys = (event: MouseEvent) => {
  event.preventDefault();
  if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
};

/** What the Original came from: its file, or its link's site. */
function originName(artifact: LocalArtifact): string {
  const original = artifact.original;
  if (original?.url) {
    try {
      return new URL(original.url).host;
    } catch { // report-ok: a link that does not parse is named as it was written
      return original.url;
    }
  }
  return original?.file ?? artifact.name;
}

interface ArtifactTimelineProps {
  projectId: string;
  artifact: LocalArtifact;
  timeline: ArtifactTimelineState;
  /** The window takes the keyboard's shortcuts. */
  ownsKeys: boolean;
  /** The view is too short for the pictures. */
  short: boolean;
}

/**
 * The Timeline (#1370 [52]): a slider over every version, their pictures, and
 * what was asked for each. It stands where the message field does, and only
 * looks: nothing here changes or deletes a version.
 */
export function ArtifactTimeline({ projectId, artifact, timeline, ownsKeys, short }: ArtifactTimelineProps) {
  const { t } = useLingui();
  const { stops, index, stepTo, onKey, promptOpen, setPromptOpen } = timeline;
  const rowRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [viewHeight, setViewHeight] = useState(0);
  const stills = useLocalArtifactsStore((state) => state.stills);
  const pictureMenu = useArtifactPictureMenu(projectId, artifact.taskId);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const view = row?.closest<HTMLElement>('[data-artifact-detail]');
    if (!row || !view) return;
    const measure = () => {
      setWidth(row.clientWidth);
      setViewHeight(view.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  // A capture listener, so a key pressed here moves the slider before the task window, the send
  // key or a button hears it. It lives only while the Timeline does.
  const onKeyRef = useRef(onKey);
  useEffect(() => { onKeyRef.current = onKey; });
  useEffect(() => {
    if (!ownsKeys) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = VIEW_KEYS[event.key];
      if (!key || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (escapeOwnedElsewhere(event) || isAnyOverlayOpen()) return;
      // A button reached with Tab keeps its own Enter.
      if (key === 'enter' && event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat || key === 'left' || key === 'right') onKeyRef.current(key);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [ownsKeys]);

  const layout = timelineLayout(stops.length, width);
  const first = firstShownCard(layout, stops.length, index);
  const place = (stopIndex: number) => tickAt(layout, stops.length, width, stopIndex);
  const requests = useMemo(
    () => (width > 0 ? stopsToDraw(timelineLayout(stops.length, width), stops, index).map((stop) => ({ artifact, version: stop.version })) : null),
    [stops, index, width, artifact],
  );
  useArtifactStills(projectId, requests);

  const stopName = (stop: TimelineStop): string => (stop.version === 'original' ? t`Original` : `v${stop.version}`);

  const stepToPointer = (event: PointerEvent<HTMLDivElement>) => {
    stepTo(stopAt(layout, stops.length, width, event.clientX - event.currentTarget.getBoundingClientRect().left));
  };

  const current = stops[index];
  const origin = originName(artifact);
  const prompt = current?.prompt ?? [];
  // A note the task's agent relayed for the owner (kangentic_artifact_notes) says so under it.
  const sentByTaskAgent = (noteIndex: number): boolean => current?.promptFrom[noteIndex] === 'task_agent';
  const relayedLine = (
    <span className="block text-xs text-fg-muted" data-testid="artifact-timeline-prompt-relayed">
      <Trans>Sent by the task's agent</Trans>
    </span>
  );
  const noPrompt = current?.version === 'original' ? t`Added from ${origin}` : t`No prompt`;
  const aroundPrompt = short ? AROUND_PROMPT_PX - PICTURES_PX : AROUND_PROMPT_PX;
  const promptRows = Math.max(MIN_PROMPT_ROWS, Math.min(MAX_PROMPT_ROWS, Math.floor((viewHeight - aroundPrompt) / PROMPT_ROW_PX)));
  const Chevron = promptOpen ? ChevronDown : ChevronUp;

  return (
    <div
      className={`pointer-events-auto w-full min-w-0 max-w-[632px] justify-self-center rounded-[14px] border border-transparent ${FLOAT_SURFACE_CLASS} px-[15px] pb-3.5 pt-2.5`}
      // A press on the window's chrome goes to its terminal, and stops a prompt being selected.
      {...{ [KEEPS_PANE_FOCUS_ATTRIBUTE]: '' }}
      data-testid="artifact-timeline"
    >
      <div
        ref={rowRef}
        className="group/slider relative h-6 cursor-pointer touch-none select-none outline-none"
        role="slider"
        tabIndex={0}
        aria-label={t`Version`}
        aria-valuemin={0}
        aria-valuemax={stops.length - 1}
        aria-valuenow={index}
        aria-valuetext={current ? stopName(current) : undefined}
        onMouseDown={takeKeys}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          stepToPointer(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) stepToPointer(event);
        }}
        data-no-dismiss
        data-testid="artifact-timeline-slider"
      >
        <span
          className="absolute top-2.5 h-1 rounded-full bg-surface-hover"
          style={{ left: place(0), width: place(stops.length - 1) - place(0) }}
        />
        {/* Drawn once its width is known, so nothing slides into place as the panel opens. */}
        {width > 0 && <span
          className="absolute top-2.5 h-1 rounded-full bg-accent-emphasis transition-[width] duration-[120ms] motion-reduce:transition-none [.no-motion_&]:transition-none"
          style={{ left: place(0), width: place(index) - place(0) }}
        />}
        {stops.map((stop, stopIndex) => dotShows(stops.length, stopIndex) && (
          <span
            key={stop.version}
            className="group/dot absolute top-0 flex h-6 -translate-x-1/2 items-center justify-center"
            style={{ left: place(stopIndex), width: stops.length > 1 ? place(1) - place(0) : 24 }}
          >
            <span className="h-2 w-2 rounded-full bg-fg-faint group-hover/dot:bg-fg" />
          </span>
        ))}
        {width > 0 && <span
          className="pointer-events-none absolute top-1 -ml-2 h-4 w-4 rounded-full border-4 border-accent-emphasis bg-white ring-2 ring-surface-raised transition-[left] duration-[120ms] motion-reduce:transition-none [.no-motion_&]:transition-none group-focus-visible/slider:ring-[3px] group-focus-visible/slider:ring-accent"
          style={{ left: place(index) }}
          data-testid="artifact-timeline-knob"
        />}
      </div>
      {!short && <div className="-mx-1 mt-2 overflow-hidden p-1">
        <div
          className="flex gap-2 transition-transform duration-[120ms] motion-reduce:transition-none [.no-motion_&]:transition-none"
          style={{ transform: `translateX(${-first * layout.pitch}px)` }}
        >
          {width > 0 && stops.map((stop, stopIndex) => {
            const still = stills[artifactStillKey(projectId, artifact, stop.version)]?.dataUrl ?? null;
            const selected = stopIndex === index;
            const inView = stopIndex >= first && stopIndex < first + layout.shownCards;
            return (
              <button
                key={stop.version}
                type="button"
                onMouseDown={takeKeys}
                onClick={() => stepTo(stopIndex)}
                onContextMenu={(event) => {
                  if (!still) return;
                  event.preventDefault();
                  const stopLabel = stopName(stop);
                  const artifactName = artifact.name;
                  pictureMenu.open(event.clientX, event.clientY, {
                    artifactId: artifact.id,
                    version: stop.version,
                    board: 0,
                    label: t`${artifactName} ${stopLabel}`,
                  });
                }}
                aria-pressed={selected}
                tabIndex={inView ? 0 : -1}
                className={`flex min-w-0 flex-shrink-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface-raised text-left transition-colors hover:border-accent/50 ${
                  selected ? 'outline outline-2 outline-offset-1 outline-accent' : ''
                }`}
                style={{ width: layout.cardWidth }}
                data-testid="artifact-timeline-card"
                data-version={stop.version}
              >
                <span className="relative flex h-[65px] w-full flex-shrink-0 items-center justify-center overflow-hidden border-b border-edge bg-surface text-fg-faint">
                  {still
                    ? <img src={still} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover object-top" />
                    : <ArtifactSourceIcon url={artifact.original?.url ?? null} size={20} />}
                </span>
                <span className="flex h-6 w-full min-w-0 items-center justify-between gap-1 px-2">
                  <span className="truncate text-xs font-medium text-fg">{stopName(stop)}</span>
                  <span className="flex-shrink-0 text-[11px] text-fg-faint">{formatTimeAgo(stop.savedAt, undefined, 'narrow')}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>}
      <div className="mt-1.5 overflow-hidden rounded-md border border-edge bg-surface/50" data-testid="artifact-timeline-prompt">
        <button
          type="button"
          onMouseDown={takeKeys}
          onClick={() => setPromptOpen(!promptOpen)}
          aria-expanded={promptOpen}
          className="flex h-[26px] w-full select-none items-center justify-between border-b border-edge px-2.5 text-[11px] text-fg-muted transition-colors hover:text-fg"
          data-testid="artifact-timeline-prompt-toggle"
        >
          <Trans>Prompt</Trans>
          <Chevron size={13} aria-hidden="true" />
        </button>
        {/* The panel stands on its bottom edge, so a height that eases makes it rise as the prompt opens. */}
        <div
          className="overflow-hidden transition-[height] duration-200 ease-out motion-reduce:transition-none [.no-motion_&]:transition-none"
          style={{ height: promptOpen ? promptRows * PROMPT_ROW_PX + PROMPT_PADDING_PX : PROMPT_CLOSED_PX }}
          data-testid="artifact-timeline-prompt-body"
        >
        {promptOpen ? (
          <div className="h-full py-2 pb-1 pr-1">
            {/* A new version's prompt starts at its top. */}
            <div
              key={current?.version}
              className={`h-full select-text overflow-y-auto pl-2.5 pr-1.5 text-[13px] leading-[19px] [overflow-wrap:anywhere] ${prompt.length > 0 ? 'text-fg' : 'text-fg-muted'}`}
              data-testid="artifact-timeline-prompt-text"
            >
              {prompt.length === 0 ? noPrompt : prompt.length === 1 ? (
                <>
                  <p className="whitespace-pre-wrap">{prompt[0]}</p>
                  {sentByTaskAgent(0) && relayedLine}
                </>
              ) : (
                <ol className="flex flex-col gap-1.5">
                  {prompt.map((note, noteIndex) => (
                    // Notes are text alone and never reorder.
                    <li key={noteIndex} className="flex gap-2.5">
                      <span className="w-2.5 flex-shrink-0 text-right tabular-nums text-fg-muted">{noteIndex + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block whitespace-pre-wrap">{note}</span>
                        {sentByTaskAgent(noteIndex) && relayedLine}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        ) : (
          <p
            className={`h-[30px] select-text truncate px-2.5 pb-[7px] pt-1.5 text-[13px] leading-[17px] ${prompt.length > 0 ? 'text-fg' : 'text-fg-muted'}`}
            data-testid="artifact-timeline-prompt-text"
          >
            {prompt.length > 0 ? prompt.join(' ') : noPrompt}
          </p>
        )}
        </div>
      </div>
      {pictureMenu.menu && <ArtifactPictureMenu menu={pictureMenu.menu} onCopy={pictureMenu.copy} onClose={pictureMenu.close} />}
    </div>
  );
}
