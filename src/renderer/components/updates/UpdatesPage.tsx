import { useEffect, useMemo } from 'react';
import { AlertTriangle, Copy, ExternalLink, Lock } from 'lucide-react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useConfigStore } from '../../stores/config-store';
import { useUpdaterStore } from '../../stores/updater-store';
import { formatMonthDay } from '../../lib/datetime';
import { bakedReleaseNotes } from '../../lib/baked-release-notes';
import { newSinceVersion } from '../../lib/update-notices';
import { parseReleaseSections } from './release-notes-sections';
import type { UpdatePhase, UpdateStatus } from '../../../shared/types';
import { BESIDE_RAIL_CLASS, PAGE_HEADER_CLASS } from '../layout/app-chrome';
import { IconSlot } from '../IconSlot';
import { Tooltip } from '../Tooltip';
import { ToggleSwitch } from '../settings/shared';
import { ReleaseSections } from './ReleaseSections';
import { EarlierReleases, FullNotesLink, openReleaseLink } from './EarlierReleases';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { UpdateStateIcon, updateNeedsAttention } from './update-state';

const PRIMARY_BUTTON_CLASS = 'flex flex-shrink-0 items-center gap-2 rounded-md bg-accent-emphasis px-4 py-2 text-sm font-medium text-accent-on transition-colors hover:bg-accent';
const SECONDARY_BUTTON_CLASS = 'flex flex-shrink-0 items-center gap-2 rounded-md border border-edge-input px-4 py-2 text-sm text-fg-secondary transition-colors hover:border-fg-faint disabled:opacity-50';

/** Phases whose header card shows the downloaded or found version rather than the running one. */
function showsPendingVersion(phase: UpdatePhase): boolean {
  return phase === 'downloading' || updateNeedsAttention(phase);
}

function StatusPill({ status, landing }: { status: UpdateStatus; landing: boolean }) {
  // The launch after an update opens here, usually before the first check, so
  // the pill says what happened rather than "Not checked yet".
  // activity-state-ok: an UpdatePhase, not an ActivityState.
  const justUpdated = landing && (status.phase === 'idle' || status.phase === 'checking');
  const accent = updateNeedsAttention(status.phase) && status.phase !== 'blocked';
  const label = justUpdated ? <Trans context="updates page status pill">Updated</Trans> : {
    idle: status.supported ? <Trans>Not checked yet</Trans> : <Trans>Updates off in this build</Trans>,
    checking: <Trans>Checking</Trans>,
    downloading: <Trans>Downloading</Trans>,
    ready: <Trans>Update ready</Trans>,
    waiting: <Trans>Waiting for agents</Trans>,
    'up-to-date': <Trans>Up to date</Trans>,
    blocked: <Trans>Can't install</Trans>,
  }[status.phase];
  return (
    <span
      className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold ${
        accent ? 'bg-accent/15 text-accent-fg' : 'bg-surface-hover text-fg-muted'
      }`}
      data-testid="updates-status-pill"
      data-phase={status.phase}
    >
      <IconSlot size={14}>
        <UpdateStateIcon phase={justUpdated ? 'up-to-date' : status.phase} size={14} />
      </IconSlot>
      {label}
    </span>
  );
}

function HeaderAction({ status }: { status: UpdateStatus }) {
  const { t } = useLingui();
  const checking = useUpdaterStore((state) => state.checking);
  const checkNow = useUpdaterStore((state) => state.checkNow);
  const restartToUpdate = useUpdaterStore((state) => state.restartToUpdate);
  const cancelRestart = useUpdaterStore((state) => state.cancelRestart);

  if (status.phase === 'ready') {
    const button = (
      <button type="button" onClick={restartToUpdate} className={PRIMARY_BUTTON_CLASS} data-testid="updates-restart">
        {status.passwordRequired && <Lock size={14} aria-hidden />}
        <Trans>Restart to update</Trans>
      </button>
    );
    return status.passwordRequired ? <Tooltip label={t`Asks for your password`}>{button}</Tooltip> : button;
  }
  if (status.phase === 'waiting') {
    return (
      <button type="button" onClick={cancelRestart} className={SECONDARY_BUTTON_CLASS} data-testid="updates-cancel-restart">
        <Trans>Cancel</Trans>
      </button>
    );
  }
  if (status.phase === 'blocked' || status.phase === 'downloading' || !status.supported) return null;
  return (
    <button
      type="button"
      onClick={() => void checkNow()}
      disabled={checking || status.phase === 'checking'}
      className={SECONDARY_BUTTON_CLASS}
      data-testid="updates-check"
    >
      {checking || status.phase === 'checking' ? <Trans>Checking</Trans> : <Trans>Check for updates</Trans>}
    </button>
  );
}

/** Main's message for an install that cannot update itself, and the one thing to do about it. */
function BlockedNotice({ status }: { status: UpdateStatus }) {
  const blocked = status.blocked;
  if (!blocked) return null;
  return (
    <div className="mx-8 mb-6 flex flex-col gap-2.5 rounded-lg border border-edge bg-surface px-4 py-3.5" data-testid="updates-blocked">
      <div className="flex items-center gap-2 text-sm text-fg-secondary">
        <AlertTriangle size={15} className="flex-shrink-0 text-fg-muted" aria-hidden />
        <span data-testid="updates-blocked-message">{blocked.message}</span>
      </div>
      {blocked.installCommand && (
        <>
          <div className="text-sm text-fg-muted"><Trans>Install it from a terminal:</Trans></div>
          <div className="flex items-center gap-2.5 rounded-md bg-surface-hover py-2 pl-3 pr-2">
            <code className="min-w-0 flex-1 select-text break-all font-mono text-[13px] text-fg" data-testid="updates-install-command">
              {blocked.installCommand}
            </code>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(blocked.installCommand ?? '')
                  .catch((error: unknown) => { reportRendererFailure('updater', 'copy_install_command', error); });
              }}
              className="flex flex-shrink-0 items-center gap-1.5 rounded-md border border-edge-input px-2.5 py-1 text-[13px] text-fg-secondary transition-colors hover:border-fg-faint"
              data-testid="updates-copy-command"
            >
              <Copy size={13} aria-hidden />
              <Trans>Copy</Trans>
            </button>
          </div>
        </>
      )}
      {blocked.downloadUrl && (
        <button
          type="button"
          onClick={() => openReleaseLink(blocked.downloadUrl ?? '')}
          className="flex w-fit items-center gap-1.5 text-sm text-accent-fg hover:underline"
          data-testid="updates-download-link"
        >
          <Trans>Download from GitHub</Trans>
          <ExternalLink size={12} aria-hidden />
        </button>
      )}
    </div>
  );
}

function HeaderMeta({ status, releaseDate }: { status: UpdateStatus; releaseDate: string | undefined }) {
  if (status.phase === 'waiting') {
    const count = status.waitingAgentCount ?? 0;
    return (
      <Plural
        value={count}
        one="# agent is still working. Kangentic restarts when it finishes."
        other="# agents are still working. Kangentic restarts when they finish."
      />
    );
  }
  if (!releaseDate) return null;
  const date = formatMonthDay(releaseDate);
  return <Trans>Released {date}</Trans>;
}

/**
 * Updates, a page beside the app rail like Announcements (task #1264): the rail's
 * Update item, the status bar's version pill, and the "A new update" toast open
 * it, and the first launch on a new version opens on it (task #1425). It
 * replaces the release-notes and What's New dialogs.
 *
 * The header card holds the status, the version, its release date and one
 * action: Restart to update, Cancel while it waits for agents, or Check for
 * updates. The installed version is not repeated: the status bar's pill shows
 * it. Below, the release's notes in the changelog's sections, then Earlier
 * releases, collapsed, each opening to the same display. The page header carries
 * the Automatic updates switch, the same setting as Settings > Behavior.
 *
 * It opens and closes in place, with no motion and no close button: the rail, a
 * second click on Update, and Escape close it (Escape not while Settings is open
 * on top). No pop-out, and the open flag is never persisted.
 */
export function UpdatesPage() {
  const { t } = useLingui();
  const status = useUpdaterStore((state) => state.status);
  const history = useUpdaterStore((state) => state.history);
  const expandedVersions = useUpdaterStore((state) => state.expandedVersions);
  const toggleExpanded = useUpdaterStore((state) => state.toggleExpanded);
  const loadHistory = useUpdaterStore((state) => state.loadHistory);
  const closePage = useUpdaterStore((state) => state.closePage);
  const landing = useUpdaterStore((state) => state.landing);
  const previousVersion = useUpdaterStore((state) => state.previousVersion);
  const appVersion = useConfigStore((state) => state.appVersion) ?? '';
  const autoUpdate = useConfigStore((state) => state.config.autoUpdate !== false);
  const statusBarVisible = useConfigStore((state) => state.config.statusBarVisible !== false);

  // Escape closes the page, as it closes Announcements and Usage: a page's own
  // dismissal, like a dialog's, not a rebindable shortcut. Bubble phase so a
  // popover's capture-phase Escape wins first; gated so the Settings drawer
  // stacked above keeps its own.
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (useConfigStore.getState().settingsOpen) return;
      closePage();
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [closePage]);

  // Loads once per run, and again once per pending version the list does not
  // hold (the store resets the list to idle then). A failed load is tried again
  // when the page reopens or such a version arrives, never in a loop.
  const historyState = history.state;
  useEffect(() => {
    // activity-state-ok: the release list's load state, not an ActivityState.
    if (historyState === 'idle') void loadHistory();
  }, [loadHistory, historyState]);

  const pending = showsPendingVersion(status.phase) && status.version !== undefined;
  const shownVersion = pending ? status.version ?? appVersion : appVersion;
  const shownRelease = history.state === 'ok'
    ? history.releases.find((release) => release.version === shownVersion)
    : undefined;
  const notes = pending
    ? status.releaseNotes || shownRelease?.body || ''
    : shownRelease?.body ?? bakedReleaseNotes;
  const releaseDate = pending ? status.releaseDate ?? shownRelease?.publishedAt : shownRelease?.publishedAt;
  const sections = useMemo(() => parseReleaseSections(notes), [notes]);

  return (
    <div
      className={`fixed ${BESIDE_RAIL_CLASS} right-0 top-10 ${statusBarVisible ? 'bottom-9' : 'bottom-0'} z-[42]`}
      data-testid="updates-page"
    >
      <div className="flex h-full flex-col bg-surface">
        <div
          className={`flex flex-shrink-0 items-center gap-1.5 border-b border-edge ${PAGE_HEADER_CLASS}`}
          data-testid="updates-header"
        >
          <IconSlot size={18} className="flex-shrink-0 text-fg-muted">
            <UpdateStateIcon phase={status.phase} size={18} />
          </IconSlot>
          <h1 className="min-w-0 flex-1 text-sm font-semibold text-fg"><Trans>Updates</Trans></h1>
          <label className="flex items-center gap-2.5 text-sm text-fg-muted">
            <Trans context="updates page header switch">Automatic updates</Trans>
            <ToggleSwitch
              checked={autoUpdate}
              onChange={(value) => {
                useConfigStore.getState().updateConfig({ autoUpdate: value })
                  .catch((error: unknown) => { reportRendererFailure('config', 'auto_update', error); });
              }}
              ariaLabel={t({ message: 'Automatic updates', context: 'updates page header switch' })}
              testId="updates-auto-update-switch"
            />
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="updates-scroll">
          <div className="mx-auto w-full max-w-[984px] px-8 pb-10 pt-6">
            <article className="overflow-hidden rounded-xl border border-edge bg-surface-raised" data-testid="updates-hero">
              <div className="flex items-center gap-6 px-8 pb-6 pt-7">
                <div className="min-w-0 flex-1">
                  <StatusPill status={status} landing={landing} />
                  <h2 className="mt-3 text-[28px] font-semibold leading-tight tracking-tight text-fg" data-testid="updates-version">
                    {/* i18n-ok: the product name and a version number */}
                    {shownVersion ? `Kangentic ${shownVersion}` : 'Kangentic'}
                  </h2>
                  <p className="mt-1.5 text-sm text-fg-muted" data-testid="updates-meta">
                    <HeaderMeta status={status} releaseDate={releaseDate} />
                  </p>
                </div>
                <HeaderAction status={status} />
              </div>
              {status.phase === 'blocked' && <BlockedNotice status={status} />}
              <div className="border-t border-edge px-8 py-6">
                <ReleaseSections sections={sections} />
              </div>
              {shownVersion && (
                <div className="flex justify-end border-t border-edge px-8 py-3.5">
                  <FullNotesLink version={shownVersion} />
                </div>
              )}
            </article>

            <EarlierReleases
              history={history}
              shownVersion={shownVersion}
              newSince={newSinceVersion(previousVersion, appVersion)}
              expandedVersions={expandedVersions}
              onToggle={toggleExpanded}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
