import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { Check, ChevronDown, ExternalLink, Trash2 } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { OverlayPopover } from '../../OverlayPopover';
import { Tooltip } from '../../Tooltip';
import { ActivityMark } from '../../ActivityMark';
import { agentActivityMark } from '../../board/agent-wait';
import { useSessionStore } from '../../../stores/session-store';
import { formatTimeAgo } from '../../../lib/datetime';
import { formatBytes } from '../../../lib/format-bytes';
import { formatCombo } from '../../../utils/keybindings';
import { MODIFIED_CLICK_COMBO } from '../../../utils/link-open';
import type { LocalArtifact } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { versionsBefore } from '../../../../shared/artifacts/local-artifacts';
import { ArtifactSourceIcon } from './ArtifactCard';
import { versionsBytes, versionsNewestFirst } from './artifacts-view-model';

/** A delete the menu asks the view to confirm. */
export type ArtifactDeleteRequest =
  | { kind: 'version'; version: number }
  | { kind: 'previous'; version: number }
  | { kind: 'artifact' };

interface ArtifactVersionMenuProps {
  artifact: LocalArtifact;
  shown: ViewerVersionRef | null;
  onPick: (version: ViewerVersionRef) => void;
  onDelete: (request: ArtifactDeleteRequest) => void;
  /** A delete this menu asked for is being confirmed: stay open, under the dialog. */
  confirming: boolean;
  /** The version an agent is drawing now, shown with its agent's activity mark in place of the one showing. */
  building: number | null;
  /** The session drawing it: the chip shows that agent's mark, as the board and the Design agent drawer do. */
  buildingSessionId?: string | null;
}

const ROW_CLASS = 'flex min-w-0 flex-1 items-baseline gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-surface-hover focus:outline-none focus-visible:bg-surface-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent';
const DANGER_ROW_CLASS = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger/10 focus:outline-none focus-visible:bg-danger/10 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent';

/**
 * The version chip and its menu (#1370): every save newest first, ten rows and
 * then it scrolls, each with its own delete; the Original under them; then a
 * red "Delete previous versions" (the artifact's own delete is in the name
 * menu). A version being drawn shows its number and its agent's activity mark on the chip,
 * which still opens. Every
 * delete is confirmed by the view, which owns the dialog. The menu stays open
 * behind that dialog, below its layer and inert, so a cancel lands back here.
 */
export function ArtifactVersionMenu({ artifact, shown, onPick, onDelete, confirming, building, buildingSessionId = null }: ArtifactVersionMenuProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(anchorRef, menuRef, open, { mode: 'dropdown', strategy: 'fixed' });
  const versions = versionsNewestFirst(artifact);
  const older = typeof shown === 'number' ? versionsBefore(artifact, shown) : [];
  const versionLabel = (versionNumber: number) => t`v${versionNumber}`;
  const chipLabel = shown === 'original' ? t`Original` : shown === null ? t`No versions` : versionLabel(shown);

  // Outside click: the menu is portaled out of the anchor's subtree, so both refs count as inside.
  // While a delete is confirmed the dialog owns clicks and Escape.
  useEffect(() => {
    if (!open || confirming) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown, true);
    return () => document.removeEventListener('mousedown', handleMouseDown, true);
  }, [open, confirming]);

  // Escape closes the menu, not the task window behind it: the open-menu shape
  // keybindings-registry.md lists, a capture-phase listener while open.
  useEffect(() => {
    if (!open || confirming) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      anchorRef.current?.focus();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [open, confirming]);

  // Opens on the version showing, so the person sees where they are.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const current = menuRef.current?.querySelector<HTMLElement>('[data-current="true"]');
      current?.scrollIntoView({ block: 'nearest' });
      current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const pick = (version: ViewerVersionRef) => {
    onPick(version);
    setOpen(false);
  };
  const stop = (event: SyntheticEvent) => event.stopPropagation();

  return (
    <>
      <Tooltip label={building !== null ? t`Building v${building}` : ''}>
        <button
          ref={anchorRef}
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-haspopup="menu"
          aria-expanded={open}
          className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            open ? 'bg-surface-hover text-fg' : 'text-fg-secondary hover:bg-surface-hover/50 hover:text-fg-tertiary'
          }`}
          data-testid="artifact-version-chip"
          data-building={building !== null ? 'true' : undefined}
        >
          {building !== null ? versionLabel(building) : chipLabel}
          {building !== null && <BuildingMark sessionId={buildingSessionId} />}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </Tooltip>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        role="menu"
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        // While the confirm asks: above every task-window layer (z-40, z-[43])
        // and under the dialog's z-50. Above everything otherwise.
        {...(confirming ? { inert: true } : {})}
        className={`fixed ${confirming ? 'z-[49]' : 'z-[2147483646]'} flex w-[280px] max-w-[calc(100vw-16px)] flex-col rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl`}
        data-testid="artifact-version-menu"
      >
        <div className="flex min-h-0 flex-col" onClick={stop} onMouseDown={stop} onPointerDown={stop} onKeyDown={stop}>
          {/* Ten rows, then it scrolls, and never past the room the window leaves. */}
          <div className="flex max-h-[min(320px,var(--popover-available-height,320px))] flex-col overflow-y-auto">
            {versions.map((version) => {
              const versionNumber = version.number;
              const current = shown === versionNumber;
              return (
                <div key={version.number} className="flex items-center" data-testid="artifact-version-row">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => pick(version.number)}
                    data-current={current ? 'true' : undefined}
                    className={`${ROW_CLASS} ${current ? 'text-fg' : 'text-fg-tertiary'}`}
                  >
                    <span className={`w-10 flex-shrink-0 font-mono ${current ? 'font-semibold' : ''}`}>{versionLabel(versionNumber)}</span>
                    <span className="min-w-0 flex-1 truncate text-fg-muted">{formatTimeAgo(version.savedAt)}</span>
                    {current && <Check size={12} className="flex-shrink-0 self-center text-accent" aria-hidden="true" />}
                  </button>
                  <Tooltip label={t`Delete v${versionNumber}`}>
                    <button
                      type="button"
                      onClick={() => onDelete({ kind: 'version', version: version.number })}
                      aria-label={t`Delete v${versionNumber}`}
                      className="mr-1 rounded p-1 text-fg-faint transition-colors hover:bg-danger/10 hover:text-danger"
                      data-testid="artifact-version-delete"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              );
            })}
          </div>
          {artifact.original && (
            <button
              type="button"
              role="menuitem"
              onClick={() => pick('original')}
              data-current={shown === 'original' ? 'true' : undefined}
              className={`${ROW_CLASS} border-t border-edge ${shown === 'original' ? 'text-fg' : 'text-fg-tertiary'}`}
              data-testid="artifact-version-original"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <ArtifactSourceIcon url={artifact.original.url ?? null} size={12} />
                <span className="flex-shrink-0"><Trans>Original</Trans></span>
                <span className="min-w-0 truncate text-fg-muted">{originalSource(artifact)}</span>
              </span>
              {shown === 'original' && <Check size={12} className="flex-shrink-0 self-center text-accent" aria-hidden="true" />}
            </button>
          )}
          {older.length > 0 && (
            <div className="mt-1 border-t border-edge pt-1">
              <button
                type="button"
                role="menuitem"
                onClick={() => onDelete({ kind: 'previous', version: shown as number })}
                className={DANGER_ROW_CLASS}
                data-testid="artifact-delete-previous"
              >
                <Trash2 size={12} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate"><Trans>Delete previous versions</Trans></span>
                <span className="flex-shrink-0">{formatBytes(versionsBytes(older))}</span>
              </button>
            </div>
          )}
        </div>
      </OverlayPopover>
    </>
  );
}

/** Where the Original came from: its site's name, or its file's. */
function originalSource(artifact: LocalArtifact): string {
  const original = artifact.original;
  if (!original) return '';
  if (!original.url) return original.file ?? '';
  try {
    return new URL(original.url).hostname.replace(/^www\./, '');
  } catch {
    // report-ok: an address saved before the check existed names no site, and the row reads Original
    return '';
  }
}

interface ArtifactNameMenuProps {
  name: string;
  /** Where the artifact came from, before its name. */
  icon: ReactNode;
  onOpenInBrowser: () => void;
  onDelete: () => void;
  /** The delete this menu asked for is being confirmed: stay open, under the dialog. */
  confirming: boolean;
}

/**
 * The artifact's name, and its menu (#1370, [38]): Open in default browser,
 * which Ctrl or Cmd click on the name also does, and a red Delete for the
 * whole artifact. The view confirms the delete, and the menu waits behind
 * that dialog the way the version menu does.
 */
export function ArtifactNameMenu({ name, icon, onOpenInBrowser, onDelete, confirming }: ArtifactNameMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(anchorRef, menuRef, open, { mode: 'dropdown', strategy: 'fixed' });

  useEffect(() => {
    if (!open || confirming) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      anchorRef.current?.focus();
    };
    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [open, confirming]);

  const stop = (event: SyntheticEvent) => event.stopPropagation();

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey) {
            onOpenInBrowser();
            return;
          }
          setOpen((value) => !value);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`flex min-w-0 items-center gap-1.5 rounded px-1.5 py-1 text-xs font-medium transition-colors ${
          open ? 'bg-surface-hover text-fg' : 'text-fg hover:bg-surface-hover/50'
        }`}
        data-testid="artifacts-view-name"
      >
        <span className="flex flex-shrink-0 text-fg-muted">{icon}</span>
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDown size={12} className="flex-shrink-0 text-fg-faint" aria-hidden="true" />
      </button>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        role="menu"
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        {...(confirming ? { inert: true } : {})}
        className={`fixed ${confirming ? 'z-[49]' : 'z-[2147483646]'} flex w-[240px] max-w-[calc(100vw-16px)] flex-col rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl`}
        data-testid="artifact-name-menu"
      >
        <div className="flex flex-col" onClick={stop} onMouseDown={stop} onPointerDown={stop} onKeyDown={stop}>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onOpenInBrowser();
            }}
            className={`${ROW_CLASS} items-center text-fg-secondary`}
            data-testid="artifact-open-in-browser"
          >
            <ExternalLink size={12} className="flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate"><Trans>Open in default browser</Trans></span>
            <span className="flex-shrink-0 text-fg-faint">{formatCombo(MODIFIED_CLICK_COMBO)}</span>
          </button>
          <div className="mt-1 border-t border-edge pt-1">
            <button type="button" role="menuitem" onClick={onDelete} className={DANGER_ROW_CLASS} data-testid="artifact-delete">
              <Trash2 size={12} aria-hidden="true" />
              <Trans>Delete</Trans>
            </button>
          </div>
        </div>
      </OverlayPopover>
    </>
  );
}

/** The mark of the agent drawing a version: the board's, so the chip, the card and the drawer agree. */
function BuildingMark({ sessionId }: { sessionId: string | null }) {
  const activity = useSessionStore((state) => (sessionId ? state.sessionActivity[sessionId] : undefined));
  const reason = useSessionStore((state) => (sessionId ? state.sessionActivityReason[sessionId] : undefined));
  // With no session known yet the agent is starting, which is working.
  const mark = sessionId ? agentActivityMark(activity, reason) : 'agent-working';
  return <ActivityMark mark={mark} size={12} className="text-active" aria-hidden="true" data-testid="artifacts-view-building" data-mark={mark} />;
}
