import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Expand, FileUp, Link2, Loader2, Pencil, PenTool, SquarePlus, SquareTerminal, Wallpaper } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useSessionStore } from '../../../stores/session-store';
import { ArtifactImportCanceled, localArtifactsKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { useConfigStore, shownTheme } from '../../../stores/config-store';
import { designAgentChoice } from '../../../../shared/artifacts/design-agent-choice';
import { agentShortName } from '../../../utils/agent-display-name';
import { useToastStore } from '../../../stores/toast-store';
import { formatComboSegments } from '../../../utils/keybindings';
import { MODIFIED_CLICK_COMBO, PLAIN_CLICK_COMBO } from '../../../utils/link-open';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { formatBytes } from '../../../lib/format-bytes';
import { formatPublishTime, formatTimeAgo } from '../../../lib/datetime';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { Tooltip } from '../../Tooltip';
import { ArtifactPlatformLogo } from '../../VendorMark';
import { PopOutButton } from '../../../pop-out/PopOutButton';
import { useArtifactAccountNames } from '../useArtifactAccountNames';
import { listArtifacts } from '../../../../shared/artifacts/task-artifacts';
import { isActive, requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import { THEME_BASES, type ArtifactSendInput, type ArtifactsPlace, type LocalArtifact, type Task } from '../../../../shared/types';
import { MOUSE_BACK_BUTTON, type ArtifactPickedElement, type ViewerPoint, type ViewerVersionRef, type ViewerViewState } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { ArtifactViewerFrame, type ArtifactViewerHandle } from './ArtifactViewerFrame';
import { DesignAgentDrawer } from './DesignAgentDrawer';
import { ArtifactNotesPanel } from './ArtifactNotesPanel';
import { EMPTY_NOTES_DRAFT, addStroke, notesToSend, notesVersion, pickElement, viewerMarks, type ArtifactNotesDraft } from './artifact-notes-model';
import { motionReduced } from '../../../utils/motion-reduced';
import { ArtifactNameMenu, ArtifactVersionMenu, type ArtifactDeleteRequest } from './ArtifactVersionMenu';
import { artifactBytes, buildingVersionOf, pairLinksWithLocalCopies, shownVersion, versionsBytes } from './artifacts-view-model';
import { MAX_ARTIFACT_FILE_BYTES, latestVersion, versionRevision, versionsBefore } from '../../../../shared/artifacts/local-artifacts';
import { fileToBase64 } from './file-to-base64';
import { ArtifactsIntroCard } from './ArtifactsIntroCard';
import { reportRendererFailure } from '../../../utils/renderer-failure';

/** The MCP tool an agent saves with, quoted as written in every language. */
const SAVE_TOOL_NAME = 'kangentic_artifact_save';

/** How the view sits: over the window body, beside the terminal, or in a window of its own. */
export type ArtifactsViewLayout = 'full' | 'split' | 'window';

interface ArtifactsViewProps {
  task: Task;
  /** The task's own project, for every call: a retained window shows a task the board is not on. */
  projectId: string;
  /** The window is on screen. A hidden one drops the viewer and its poll. */
  showing: boolean;
  layout: ArtifactsViewLayout;
  /** Full and Split switch with the corner button. Absent in a window of its own. */
  onLayoutChange?: (layout: 'full' | 'split') => void;
  /** Opens the task's edit form at its Artifacts field, where links are added and named. */
  onEditLinks?: () => void;
}

const HEADER_BUTTON_CLASS = 'flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs text-fg-tertiary transition-colors hover:bg-surface-hover hover:text-fg';

/** Which artifact is open and where, in the session store, or for a window of its own in local state. */
function useArtifactsPlacement(taskId: string, detached: boolean) {
  const storedSelected = useSessionStore((state) => state.artifactsSelected[taskId] ?? null);
  const storedPlace = useSessionStore((state) => state.artifactsPlace[taskId] ?? null);
  const setStoredSelected = useSessionStore((state) => state.setArtifactsSelected);
  const setStoredPlace = useSessionStore((state) => state.setArtifactsPlace);
  // A window of its own is another renderer: writing the session store there
  // would save over the main window's view state for this task.
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const [localPlace, setLocalPlace] = useState<ArtifactsPlace | null>(null);
  const select = useCallback((artifactId: string | null) => {
    if (detached) setLocalSelected(artifactId);
    else setStoredSelected(taskId, artifactId);
  }, [detached, setStoredSelected, taskId]);
  const place = useCallback((next: ArtifactsPlace) => {
    if (detached) setLocalPlace(next);
    else setStoredPlace(taskId, next);
  }, [detached, setStoredPlace, taskId]);
  return {
    selectedId: detached ? localSelected : storedSelected,
    savedPlace: detached ? localPlace : storedPlace,
    select,
    place,
  };
}

/**
 * Ends the view's building state at the turn end of the session that took the
 * send: once it has worked and then waits for the person, or once it is gone.
 */
function useBuildingEnd(projectId: string, taskId: string) {
  const key = localArtifactsKey(projectId, taskId);
  const building = useLocalArtifactsStore((state) => state.building[key] ?? null);
  const sessionId = building?.sessionId ?? null;
  const activity = useSessionStore((state) => (sessionId ? state.sessionActivity[sessionId] : undefined));
  const sessionGone = useSessionStore((state) => {
    if (!sessionId) return false;
    const session = state.sessions.find((entry) => entry.id === sessionId);
    return !session || session.status === 'exited' || session.status === 'suspended';
  });
  const workedRef = useRef(false);
  useEffect(() => {
    workedRef.current = false;
  }, [sessionId]);
  useEffect(() => {
    if (!building) return;
    if (isActive(activity)) workedRef.current = true;
    if (sessionGone || (workedRef.current && requiresUserInteraction(activity))) {
      useLocalArtifactsStore.getState().endBuilding(projectId, taskId);
    }
  }, [activity, building, projectId, sessionGone, taskId]);
  return building;
}

/**
 * A task's artifacts (#1370): the overview of every local page and canvas and
 * every linked artifact, or one local artifact in the canvas viewer with its
 * version menu. Over the window body (Full), beside the terminal (Split), or in
 * a window of its own.
 */
export function ArtifactsView({ task, projectId, showing, layout, onLayoutChange, onEditLinks }: ArtifactsViewProps) {
  const { t } = useLingui();
  const key = localArtifactsKey(projectId, task.id);
  const entry = useLocalArtifactsStore((state) => state.byKey[key]);
  const detached = layout === 'window';
  const { selectedId, savedPlace, select, place } = useArtifactsPlacement(task.id, detached);
  const theme = useConfigStore((state) => THEME_BASES[shownTheme(state)]);
  const building = useBuildingEnd(projectId, task.id);
  const showIntro = useConfigStore((state) => !state.loading && !state.config.artifactsIntroSeen);
  const designAgentName = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  const dismissIntro = useCallback(() => {
    void useConfigStore.getState().updateConfig({ artifactsIntroSeen: true })
      .catch((error: unknown) => { reportRendererFailure('artifacts', 'intro_seen', error); });
  }, []);

  useEffect(() => {
    const store = useLocalArtifactsStore.getState();
    void store.fetchTask(projectId, task.id);
    return () => store.forgetTask(projectId, task.id);
  }, [projectId, task.id]);

  const artifacts = entry?.artifacts ?? null;
  const selected = artifacts && selectedId ? artifacts.find((artifact) => artifact.id === selectedId) ?? null : null;

  // A selection that no longer exists (deleted here, by an agent, or in another
  // window) falls back to the overview once the list has answered.
  useEffect(() => {
    if (artifacts && selectedId && !selected) select(null);
  }, [artifacts, selectedId, selected, select]);

  // A new artifact the person brought, or an agent's first save after New canvas, opens.
  const knownIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!artifacts) return;
    const ids = new Set(artifacts.map((artifact) => artifact.id));
    const known = knownIdsRef.current;
    knownIdsRef.current = ids;
    if (!known || selectedId) return;
    const added = artifacts.find((artifact) => !known.has(artifact.id));
    if (added) select(added.id);
  }, [artifacts, select, selectedId]);

  const corner = detached ? null : (
    <>
      {layout === 'full' ? (
        <button type="button" onClick={() => onLayoutChange?.('split')} className={HEADER_BUTTON_CLASS} data-testid="artifacts-view-terminal">
          <SquareTerminal size={14} aria-hidden="true" />
          <Trans>Terminal</Trans>
        </button>
      ) : (
        <button type="button" onClick={() => onLayoutChange?.('full')} className={HEADER_BUTTON_CLASS} data-testid="artifacts-view-full">
          <Expand size={14} aria-hidden="true" />
          <Trans>Full view</Trans>
        </button>
      )}
      <span className="mx-0.5 h-4 w-px bg-edge" aria-hidden="true" />
      <PopOutButton kind="artifacts" params={{ taskId: task.id, projectId }} />
    </>
  );

  const rootClass = layout === 'full'
    ? 'absolute inset-0 z-10 flex flex-col bg-surface'
    : 'relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface';

  return (
    <div
      className={rootClass}
      data-testid="artifacts-view"
      data-layout={layout}
      onMouseUp={(event) => {
        // The mouse's back button over the bar or the notes goes back to the overview,
        // as the canvas does. A portaled dialog or menu is in this tree but not this element.
        if (event.button !== MOUSE_BACK_BUTTON || !selected) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        select(null);
      }}
    >
      {selected ? (
        <ArtifactDetail
          key={selected.id}
          task={task}
          projectId={projectId}
          artifact={selected}
          showing={showing}
          theme={theme}
          building={building && building.artifactId === selected.id ? building : null}
          initialView={savedPlace && savedPlace.artifactId === selected.id ? { x: savedPlace.x, y: savedPlace.y, zoom: savedPlace.zoom } : null}
          onView={(view) => place({ artifactId: selected.id, ...view })}
          onBack={() => select(null)}
          trailing={corner}
        />
      ) : (
        <>
          <div className="flex h-10 flex-shrink-0 items-center gap-2 border-b border-edge px-3">
            <Wallpaper size={14} className="text-fg-muted" aria-hidden="true" />
            <span className="text-xs font-medium text-fg"><Trans>Artifacts</Trans></span>
            <div className="flex-1" />
            {onEditLinks && (
              <button type="button" onClick={onEditLinks} className={HEADER_BUTTON_CLASS} data-testid="artifacts-view-edit-links">
                <Pencil size={14} aria-hidden="true" />
                <Trans>Edit links</Trans>
              </button>
            )}
            {corner}
          </div>
          <ArtifactsOverview
            task={task}
            projectId={projectId}
            showing={showing}
            artifacts={artifacts}
            failed={entry?.failed ?? false}
            newCanvasBuilding={building !== null && building.artifactId === null}
            onOpen={(artifactId) => select(artifactId)}
            emptyHint={t`Agents save pages and canvases here with ${SAVE_TOOL_NAME}.`}
          />
        </>
      )}
      <DesignAgentDrawer projectId={projectId} taskId={task.id} agentName={designAgentName} />
      {showIntro && showing && <ArtifactsIntroCard onDismiss={dismissIntro} />}
    </div>
  );
}

/**
 * Report a send that reached no running agent; a pasted one shows in the
 * terminal. Its text comes translated from the caller: the `t` macro compiles
 * only where `useLingui()` binds it, and a `t` passed in as a parameter is
 * called raw and returns nothing.
 */
function toastHeld(text: { title: string; message: string }): void {
  useToastStore.getState().addToast({ ...text, variant: 'info' });
}

interface ArtifactsOverviewProps {
  task: Task;
  projectId: string;
  /** The view is on screen; each time it comes back, link Originals are copied again. */
  showing: boolean;
  artifacts: LocalArtifact[] | null;
  failed: boolean;
  newCanvasBuilding: boolean;
  onOpen: (artifactId: string) => void;
  emptyHint: string;
}

/**
 * A dropped file on its way to a remote project's host, with what has crossed
 * and a Cancel. A copy on this computer reports no progress, so it draws nothing.
 */
function ImportProgress({ projectId, taskId, className = '' }: { projectId: string; taskId: string; className?: string }) {
  const { t } = useLingui();
  const running = useLocalArtifactsStore((state) => state.imports[localArtifactsKey(projectId, taskId)]);
  if (!running || running.totalBytes === null) return null;
  const sent = formatBytes(running.sentBytes);
  const total = formatBytes(running.totalBytes);
  const fraction = running.totalBytes > 0 ? Math.min(1, running.sentBytes / running.totalBytes) : 0;
  const cancel = () => {
    useLocalArtifactsStore.getState().cancelImport(projectId, taskId).catch((error: unknown) => {
      reportRendererFailure('local-artifacts', 'cancel-import', error);
    });
  };
  return (
    <div className={`flex w-full min-w-0 flex-col gap-1.5 rounded-md border border-edge bg-surface-raised px-3 py-2.5 text-left ${className}`} data-testid="artifacts-view-import-progress">
      <span className="flex min-w-0 items-center gap-2">
        <FileUp size={16} className="flex-shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{running.fileName}</span>
        <button
          type="button"
          onClick={cancel}
          disabled={running.canceled}
          className="rounded-md border border-edge px-2 py-0.5 text-xs text-fg-secondary transition-colors hover:bg-surface-hover disabled:opacity-50"
          data-testid="artifacts-view-import-cancel"
        >
          <Trans>Cancel</Trans>
        </button>
      </span>
      <div
        className="h-1 overflow-hidden rounded-full bg-surface-hover"
        role="progressbar"
        aria-label={t`Sent to the host`}
        aria-valuemin={0}
        aria-valuemax={running.totalBytes}
        aria-valuenow={running.sentBytes}
      >
        <div className="h-full w-full origin-left bg-accent transition-transform" style={{ transform: `scaleX(${fraction})` }} />
      </div>
      <span className="text-[11px] text-fg-faint">{t`${sent} of ${total} sent to the host`}</span>
    </div>
  );
}

const CARD_CLASS = 'flex min-w-0 items-center gap-3 rounded-md border border-edge bg-surface-raised px-3 py-2.5 text-left transition-colors hover:border-accent/40 hover:bg-surface-hover';

function ArtifactsOverview({ task, projectId, showing, artifacts, failed, newCanvasBuilding, onOpen, emptyHint }: ArtifactsOverviewProps) {
  const { t } = useLingui();
  const accountNameOf = useArtifactAccountNames(task.artifacts);
  const links = useMemo(() => listArtifacts(task.artifacts ?? [], accountNameOf), [task.artifacts, accountNameOf]);
  const local = useMemo(() => artifacts ?? [], [artifacts]);
  // A link opens here as its Original (#1370 [20], [41]), so its card opens the
  // copy the first open made, and that copy draws no second card.
  const { copyByLink, ownCards } = useMemo(
    () => pairLinksWithLocalCopies(links.map((item) => item.artifact.url), local),
    [links, local],
  );
  const linkClickRows = useMemo(() => [
    { id: 'here', label: t`Open here`, keys: formatComboSegments(PLAIN_CLICK_COMBO) },
    { id: 'default', label: t`Open in default browser`, keys: formatComboSegments(MODIFIED_CLICK_COMBO) },
  ], [t]);
  const [dragOver, setDragOver] = useState(false);
  const [bringing, setBringing] = useState(false);
  // The link whose first open is copying it, for its card's spinner.
  const [bringingLink, setBringingLink] = useState<string | null>(null);
  const [link, setLink] = useState('');
  const retaking = useLocalArtifactsStore((state) => state.retaking);
  const retakeKeyPrefix = `${localArtifactsKey(projectId, task.id)}:`;

  // Each time the overview opens, a link with no version yet is copied again,
  // so a page the person has since signed in to shows what it shows now
  // (#1370 [41]). The card keeps the old copy until the new one is written.
  // One at a time: each loads the page in a hidden window for seconds.
  const retakenThisOpenRef = useRef(false);
  useEffect(() => {
    if (!showing) {
      retakenThisOpenRef.current = false;
      return;
    }
    if (artifacts === null || retakenThisOpenRef.current) return;
    retakenThisOpenRef.current = true;
    const stale = artifacts.filter((artifact) => artifact.original?.url && artifact.versions.length === 0);
    void (async () => {
      for (const artifact of stale) await useLocalArtifactsStore.getState().retakeOriginal(projectId, task.id, artifact.id);
    })();
  }, [showing, artifacts, projectId, task.id]);

  const bringIn = async (work: () => Promise<LocalArtifact>) => {
    setBringing(true);
    try {
      const artifact = await work();
      onOpen(artifact.id);
    } catch (error) {
      // report-ok: the person's own Cancel is no failure; otherwise main's IPC wrap reports a handler's rejection and the toast says why it failed.
      if (error instanceof ArtifactImportCanceled) return;
      useToastStore.getState().addToast({ title: t`Couldn't bring it in`, ...ipcFailureToastFields(error), variant: 'error' });
    } finally {
      setBringing(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files[0];
    if (file) {
      // A file on disk is copied from where it is, at any size, so main never holds it.
      // One with no place on disk (dragged from a web page) carries its bytes, which have a cap.
      const sourcePath = window.electronAPI.webUtils.getPathForFile(file);
      if (sourcePath) {
        void bringIn(() => useLocalArtifactsStore.getState().importFile(projectId, task.id, { fileName: file.name, sourcePath }));
        return;
      }
      if (file.size > MAX_ARTIFACT_FILE_BYTES) {
        const limit = formatBytes(MAX_ARTIFACT_FILE_BYTES);
        useToastStore.getState().addToast({ title: t`Couldn't bring it in`, message: t`A file not saved on this computer can be at most ${limit}. Save it, then drop it from its folder.`, variant: 'error' });
        return;
      }
      void bringIn(async () => useLocalArtifactsStore.getState().importFile(projectId, task.id, { fileName: file.name, dataBase64: await fileToBase64(file) }));
      return;
    }
    const dropped = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain');
    if (dropped.trim()) void bringIn(() => useLocalArtifactsStore.getState().snapshotOriginal(projectId, task.id, dropped.trim().split(/\s+/)[0]));
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!dragOver) setDragOver(true);
  };

  const newCanvas = async () => {
    try {
      const input: ArtifactSendInput = { kind: 'new-canvas', artifactId: null, version: null, notes: [] };
      const result = await useLocalArtifactsStore.getState().send(projectId, task.id, input);
      if (result.outcome === 'held') toastHeld({ title: t`Held for the next agent`, message: t`This task's next agent gets it in its first message.` });
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
      useToastStore.getState().addToast({ title: t`Couldn't ask for a canvas`, ...ipcFailureToastFields(error), variant: 'error' });
    }
  };

  const submitLink = () => {
    const value = link.trim();
    if (!value) return;
    setLink('');
    void bringIn(() => useLocalArtifactsStore.getState().snapshotOriginal(projectId, task.id, value));
  };

  const openLink = (url: string, withModifier: boolean) => {
    if (withModifier) {
      void window.electronAPI.shell.openExternal(url);
      return;
    }
    const copy = copyByLink.get(url);
    if (copy) {
      onOpen(copy.id);
      return;
    }
    if (bringing) return;
    setBringingLink(url);
    void bringIn(() => useLocalArtifactsStore.getState().snapshotOriginal(projectId, task.id, url)).finally(() => setBringingLink(null));
  };

  const dropProps = { onDragOver, onDragLeave: () => setDragOver(false), onDrop };

  if (artifacts !== null && local.length === 0 && links.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center" data-testid="artifacts-view-empty" {...dropProps}>
        <Wallpaper size={28} className="text-fg-faint" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium text-fg"><Trans>No artifacts yet</Trans></p>
          <p className="text-sm text-fg-muted">{emptyHint}</p>
        </div>
        <button
          type="button"
          onClick={() => void newCanvas()}
          disabled={newCanvasBuilding}
          className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg transition-colors hover:bg-accent/90 disabled:opacity-60"
          data-testid="artifacts-view-new-canvas"
        >
          {newCanvasBuilding ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <SquarePlus size={14} aria-hidden="true" />}
          {newCanvasBuilding ? <Trans>Drawing a canvas</Trans> : <Trans>New canvas</Trans>}
        </button>
        <div
          className={`flex w-full max-w-md flex-col items-center gap-1 rounded-md border border-dashed px-4 py-5 transition-colors ${dragOver ? 'border-accent bg-accent/5' : 'border-edge'}`}
          data-testid="artifacts-view-drop-zone"
          data-drag-over={dragOver ? 'true' : undefined}
        >
          {bringing ? <Loader2 size={18} className="animate-spin text-fg-muted" aria-hidden="true" /> : <FileUp size={18} className="text-fg-muted" aria-hidden="true" />}
          <p className="text-xs text-fg-tertiary"><Trans>Drop any file</Trans></p>
        </div>
        <ImportProgress projectId={projectId} taskId={task.id} className="max-w-md" />
        <form
          className="flex w-full max-w-md items-center gap-2"
          onSubmit={(event) => { event.preventDefault(); submitLink(); }}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-edge-input bg-surface-control px-2">
            <Link2 size={14} className="flex-shrink-0 text-fg-faint" aria-hidden="true" />
            <input
              type="text"
              value={link}
              onChange={(event) => setLink(event.target.value)}
              placeholder={t`Paste a page, claude.ai or Figma link`}
              aria-label={t`Link to bring in`}
              className="min-w-0 flex-1 bg-transparent py-1.5 text-xs text-fg outline-none placeholder:text-fg-faint"
              data-testid="artifacts-view-link-input"
              disabled={bringing}
            />
          </span>
          <button type="submit" disabled={bringing || link.trim() === ''} className="rounded-md border border-edge px-2.5 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-surface-hover disabled:opacity-50" data-testid="artifacts-view-link-submit">
            <Trans>Bring in</Trans>
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className={`flex-1 overflow-y-auto p-4 ${dragOver ? 'bg-accent/5' : ''}`} data-testid="artifacts-view-overview" {...dropProps}>
      {failed && (
        <p className="mb-3 text-xs text-danger" role="alert"><Trans>Couldn't list this task's artifacts.</Trans></p>
      )}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
        <ImportProgress projectId={projectId} taskId={task.id} />
        {ownCards.map((artifact) => {
          const latest = latestVersion(artifact);
          return (
            <button
              key={artifact.id}
              type="button"
              onClick={(event) => {
                if (event.ctrlKey || event.metaKey) void openInDefaultBrowser(projectId, task.id, artifact, t`Couldn't open the artifact`);
                else onOpen(artifact.id);
              }}
              className={CARD_CLASS}
              data-testid="artifacts-view-card"
              data-artifact-id={artifact.id}
            >
              {retaking[`${retakeKeyPrefix}${artifact.id}`]
                ? <Loader2 size={16} className="flex-shrink-0 animate-spin text-fg-muted" aria-hidden="true" data-testid="artifacts-view-card-retaking" />
                : <Wallpaper size={16} className="flex-shrink-0 text-fg-muted" aria-hidden="true" />}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs font-medium text-fg">{artifact.name}</span>
                <span className="flex items-baseline gap-2 text-[11px] text-fg-faint">
                  <span className="font-mono">{latest !== null ? t`v${latest}` : t`Original`}</span>
                  <span className="truncate">{formatTimeAgo(artifact.updatedAt)}</span>
                </span>
              </span>
            </button>
          );
        })}
        {links.map((item) => {
          const copy = copyByLink.get(item.artifact.url) ?? null;
          const copyLatest = copy ? latestVersion(copy) : null;
          const busy = bringingLink === item.artifact.url || (copy !== null && Boolean(retaking[`${retakeKeyPrefix}${copy.id}`]));
          return (
            <Tooltip key={item.artifact.url} label={item.tool} destination={item.artifact.url} rows={linkClickRows} describe={false}>
              <button
                type="button"
                onClick={(event) => openLink(item.artifact.url, event.ctrlKey || event.metaKey)}
                className={CARD_CLASS}
                data-testid="artifacts-view-link-card"
                data-artifact-url={item.artifact.url}
                data-artifact-id={copy?.id}
                aria-busy={busy || undefined}
              >
                <span className="flex flex-shrink-0 text-fg-muted">
                  {busy
                    ? <Loader2 size={16} className="animate-spin" aria-hidden="true" data-testid="artifacts-view-link-card-busy" />
                    : <ArtifactPlatformLogo platformId={item.platformId} size={16} />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-xs font-medium text-fg">{item.name}</span>
                  {/* Links published from two accounts name the account that opens each (task #1248). */}
                  {item.account ? (
                    <span className="flex min-w-0 items-baseline gap-2 text-[11px] text-fg-faint" data-testid="artifact-row-account">
                      <span className="min-w-0 flex-1 truncate">{item.account.name}</span>
                      <span className="whitespace-nowrap">{formatPublishTime(item.account.publishedAt)}</span>
                    </span>
                  ) : copy ? (
                    <span className="flex items-baseline gap-2 text-[11px] text-fg-faint">
                      <span className="font-mono">{copyLatest !== null ? t`v${copyLatest}` : t`Original`}</span>
                      <span className="truncate">{formatTimeAgo(copy.updatedAt)}</span>
                    </span>
                  ) : (
                    <span className="truncate text-[11px] text-fg-faint">{item.tool}</span>
                  )}
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

/** A local artifact in the default browser, at its loopback address, as a page with no comment box. */
async function openInDefaultBrowser(projectId: string, taskId: string, artifact: LocalArtifact, failedTitle: string, version?: ViewerVersionRef): Promise<void> {
  const shown = version ?? latestVersion(artifact) ?? 'original';
  try {
    const { viewerUrl } = await window.electronAPI.localArtifacts.urls(taskId, artifact.id, projectId);
    const url = new URL(viewerUrl);
    url.searchParams.set('v', String(shown));
    const savedAt = shown === 'original' ? null : artifact.versions.find((entry) => entry.number === shown)?.savedAt ?? null;
    const revision = savedAt ? versionRevision(savedAt) : null;
    if (revision) url.searchParams.set('r', revision);
    if (shown === 'original' && artifact.original?.kind === 'pdf' && artifact.original.file) url.searchParams.set('pdf', artifact.original.file);
    await window.electronAPI.shell.openExternal(url.href);
  } catch (error) {
    // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
    useToastStore.getState().addToast({ title: failedTitle, ...ipcFailureToastFields(error), variant: 'error' });
  }
}

interface ArtifactDetailProps {
  task: Task;
  projectId: string;
  artifact: LocalArtifact;
  showing: boolean;
  theme: 'dark' | 'light';
  building: { latestAtSend: number | null; sessionId: string } | null;
  initialView: ViewerViewState | null;
  onView: (view: ViewerViewState) => void;
  onBack: () => void;
  trailing: ReactNode;
}

function ArtifactDetail({ task, projectId, artifact, showing, theme, building, initialView, onView, onBack, trailing }: ArtifactDetailProps) {
  const { t } = useLingui();
  const [picked, setPicked] = useState<ViewerVersionRef | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ArtifactDeleteRequest | null>(null);
  const shown = shownVersion(artifact, picked);
  // A build saves over its version until its turn ends (#1370 [47]); each save is a new revision.
  const shownSavedAt = shown === 'original' ? null : artifact.versions.find((entry) => entry.number === shown)?.savedAt ?? null;
  const shownRevision = shownSavedAt ? versionRevision(shownSavedAt) : null;
  // Notes go to the Design agent's own session when one is set, so the field names it.
  const designAgent = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  const latest = latestVersion(artifact);
  // The view's first place, read once per artifact: later saves of the place must not re-show it.
  const [firstView] = useState(initialView);

  // A new save moves the view to it: an agent answering notes shows its answer.
  const lastLatestRef = useRef(latest);
  useEffect(() => {
    if (latest !== null && (lastLatestRef.current === null || latest > lastLatestRef.current)) setPicked(null);
    lastLatestRef.current = latest;
  }, [latest]);

  // A turn that ended with no new version says so, in place of the version it promised.
  // Adjusted while rendering, when the building state changes, rather than in an effect.
  const [noVersion, setNoVersion] = useState(false);
  const [previousBuilding, setPreviousBuilding] = useState(building);
  if (previousBuilding !== building) {
    setPreviousBuilding(building);
    if (building) setNoVersion(false);
    else if (previousBuilding && (latest ?? 0) <= (previousBuilding.latestAtSend ?? 0)) setNoVersion(true);
  }

  // Leaving a link's live site copies the Original again, until v1 freezes it (#1370 [41]).
  const artifactId = artifact.id;
  const originalFrozen = artifact.versions.length > 0;
  const onLiveLinkClosed = useCallback(() => {
    if (originalFrozen) return;
    void useLocalArtifactsStore.getState().retakeOriginal(projectId, task.id, artifactId);
  }, [originalFrozen, projectId, task.id, artifactId]);

  // The notes written on this artifact and not yet sent, kept per task in the view state [27].
  const taskId = task.id;
  const draft = useSessionStore((state) => state.artifactsNotes[taskId]?.[artifactId]) ?? EMPTY_NOTES_DRAFT;
  const setDraft = useCallback((next: ArtifactNotesDraft) => {
    useSessionStore.getState().setArtifactNotes(taskId, artifactId, next);
  }, [taskId, artifactId]);
  const currentDraft = useCallback(
    () => useSessionStore.getState().artifactsNotes[taskId]?.[artifactId] ?? EMPTY_NOTES_DRAFT,
    [taskId, artifactId],
  );
  const viewerRef = useRef<ArtifactViewerHandle | null>(null);
  const marks = useMemo(() => (shown === null ? [] : viewerMarks(draft, shown)), [draft, shown]);
  const onStroke = useCallback((board: number, boardTitle: string, points: ViewerPoint[]) => {
    setDraft(addStroke(currentDraft(), board, boardTitle, points));
  }, [setDraft, currentDraft]);
  const onPick = useCallback((board: number, boardTitle: string, element: ArtifactPickedElement) => {
    setDraft(pickElement(currentDraft(), board, boardTitle, element));
  }, [setDraft, currentDraft]);

  const sendNotes = async (notesDraft: ArtifactNotesDraft): Promise<boolean> => {
    if (shown === null) return false;
    const version = notesVersion(notesDraft, shown);
    // The picture shows the marks only while the notes' own version is on screen.
    const capture = version === shown ? await viewerRef.current?.capture() ?? null : null;
    const input: ArtifactSendInput = {
      // Notes on the Original before any version are the first change of v1 [30].
      kind: latest === null ? 'edit' : 'notes',
      artifactId: artifact.id,
      version,
      notes: notesToSend(notesDraft),
      ...(capture ? { capturePngBase64: capture } : {}),
    };
    try {
      const result = await useLocalArtifactsStore.getState().send(projectId, task.id, input);
      setDraft(EMPTY_NOTES_DRAFT);
      if (result.outcome === 'held') toastHeld({ title: t`Held for the next agent`, message: t`This task's next agent gets it in its first message.` });
      return true;
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the notes stay for another try.
      useToastStore.getState().addToast({ title: t`Couldn't send the notes`, ...ipcFailureToastFields(error), variant: 'error' });
      return false;
    }
  };

  const edit = async () => {
    try {
      const result = await useLocalArtifactsStore.getState().send(projectId, task.id, { kind: 'edit', artifactId: artifact.id, version: 'original', notes: [] });
      if (result.outcome === 'held') toastHeld({ title: t`Held for the next agent`, message: t`This task's next agent gets it in its first message.` });
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
      useToastStore.getState().addToast({ title: t`Couldn't start the edit`, ...ipcFailureToastFields(error), variant: 'error' });
    }
  };

  const confirmText = (() => {
    if (!pendingDelete) return null;
    if (pendingDelete.kind === 'version') {
      const version = pendingDelete.version;
      const bytes = formatBytes(artifact.versions.find((entry) => entry.number === version)?.bytes ?? 0);
      return { title: t`Delete v${version}?`, message: t`Removes v${version} (${bytes}). This can't be undone.` };
    }
    if (pendingDelete.kind === 'previous') {
      const version = pendingDelete.version;
      const older = versionsBefore(artifact, version);
      const first = older[0]?.number ?? 0;
      const last = older[older.length - 1]?.number ?? 0;
      const bytes = formatBytes(versionsBytes(older));
      return first === last
        ? { title: t`Delete v${first}?`, message: t`Removes v${first} (${bytes}). This can't be undone.` }
        : { title: t`Delete v${first} through v${last}?`, message: t`Removes every version before v${version} (${bytes}). This can't be undone.` };
    }
    const name = artifact.name;
    const bytes = formatBytes(artifactBytes(artifact));
    return {
      title: t`Delete ${name}?`,
      message: artifact.original
        ? t`Removes the original and every version (${bytes}). This can't be undone.`
        : t`Removes every version (${bytes}). This can't be undone.`,
    };
  })();

  const runDelete = async (request: ArtifactDeleteRequest) => {
    const store = useLocalArtifactsStore.getState();
    try {
      if (request.kind === 'version') await store.deleteVersion(projectId, task.id, artifact.id, request.version);
      else if (request.kind === 'previous') await store.deletePreviousVersions(projectId, task.id, artifact.id, request.version);
      else {
        await store.deleteArtifact(projectId, task.id, artifact.id);
        setDraft(EMPTY_NOTES_DRAFT);
      }
      if (request.kind === 'version' && picked === request.version) setPicked(null);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
      useToastStore.getState().addToast({ title: t`Couldn't delete`, ...ipcFailureToastFields(error), variant: 'error' });
    }
  };

  // One slot after the name [40]: Edit while there is only the Original, then
  // the version chip, which a version being drawn takes over with a spinner.
  // Before v1 there is nothing to pick, so there is no chip until a build starts.
  const buildingVersion = building ? buildingVersionOf(artifact, building.latestAtSend) : null;
  const editButton = latest === null && artifact.original && !building ? (
    <button type="button" onClick={() => void edit()} className={HEADER_BUTTON_CLASS} data-testid="artifacts-view-edit">
      <PenTool size={14} aria-hidden="true" />
      <Trans>Edit</Trans>
    </button>
  ) : null;

  return (
    <>
      <div className="flex h-10 flex-shrink-0 items-center gap-2 border-b border-edge px-3">
        <Tooltip label={t`All artifacts`}>
          <button
            type="button"
            onClick={onBack}
            aria-label={t`Back to all artifacts`}
            className="rounded p-1 text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg-tertiary"
            data-testid="artifacts-view-back"
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        <ArtifactNameMenu
          name={artifact.name}
          onOpenInBrowser={() => void openInDefaultBrowser(projectId, task.id, artifact, t`Couldn't open the artifact`, shown ?? undefined)}
          onDelete={() => setPendingDelete({ kind: 'artifact' })}
          confirming={pendingDelete?.kind === 'artifact'}
        />
        {editButton}
        {(artifact.versions.length > 0 || buildingVersion !== null) && (
          <ArtifactVersionMenu
            artifact={artifact}
            shown={shown}
            onPick={setPicked}
            onDelete={setPendingDelete}
            confirming={pendingDelete !== null && pendingDelete.kind !== 'artifact'}
            building={buildingVersion}
            buildingSessionId={building?.sessionId ?? null}
          />
        )}
        {noVersion && !building && (
          <span className="truncate text-xs text-danger" role="status" data-testid="artifacts-view-no-version">
            <Trans>The agent's turn ended without saving a version.</Trans>
          </span>
        )}
        <div className="flex-1" />
        {trailing}
      </div>
      {shown === null ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-fg-muted">
          <Trans>This artifact has no versions left.</Trans>
        </div>
      ) : showing ? (
        <ArtifactViewerFrame
          key={localArtifactsKey(projectId, artifact.id)}
          projectId={projectId}
          taskId={task.id}
          artifactId={artifact.id}
          version={shown}
          revision={shownRevision}
          pdf={artifact.original?.kind === 'pdf' ? artifact.original.file ?? null : null}
          theme={theme}
          initialView={firstView}
          onView={onView}
          liveLinkUrl={artifact.original?.url ?? null}
          originalSavedAt={artifact.original?.savedAt ?? null}
          onLiveLinkClosed={onLiveLinkClosed}
          marks={marks}
          onStroke={onStroke}
          onPick={onPick}
          onBack={onBack}
          handleRef={viewerRef}
        />
      ) : (
        <div className="flex-1" />
      )}
      {shown !== null && (
        <ArtifactNotesPanel
          artifactName={artifact.name}
          designAgentName={designAgent ? agentShortName(designAgent) : null}
          draft={draft}
          onDraft={setDraft}
          shown={shown}
          onGlide={(number) => viewerRef.current?.glideTo(number, motionReduced())}
          onSend={sendNotes}
        />
      )}
      {/* Portaled to the body at its own z-50, so the version menu can wait
          between the task window and the question (the menu's z-[49]). Inline,
          the dialog would share the window layer's stacking context. */}
      {pendingDelete && confirmText && createPortal(
        <ConfirmDialog
          title={confirmText.title}
          message={confirmText.message}
          confirmLabel={t`Delete`}
          variant="danger"
          testId="artifact-delete-confirm"
          focusConfirm
          onConfirm={() => {
            const request = pendingDelete;
            setPendingDelete(null);
            void runDelete(request);
          }}
          onCancel={() => setPendingDelete(null)}
        />,
        document.body,
      )}
    </>
  );
}
