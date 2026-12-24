import { useEffect, useEffectEvent, useMemo, useRef, useState, type DragEvent } from 'react';
import { FileText, FileUp, Globe, Image as ImageIcon, LoaderCircle, Plus, Wallpaper } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArtifactImportCanceled, artifactLinkCopyKey, localArtifactsKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { useToastStore } from '../../../stores/toast-store';
import { formatComboSegments } from '../../../utils/keybindings';
import { MODIFIED_CLICK_COMBO, PLAIN_CLICK_COMBO } from '../../../utils/link-open';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { formatBytes } from '../../../lib/format-bytes';
import { formatPublishTime, formatTimeAgo } from '../../../lib/datetime';
import { Tooltip } from '../../Tooltip';
import { ArtifactPlatformLogo } from '../../VendorMark';
import { useArtifactAccountNames } from '../useArtifactAccountNames';
import { listArtifacts } from '../../../../shared/artifacts/task-artifacts';
import { parseArtifactUrl } from '../../../../shared/artifacts/artifact-platforms';
import { MAX_ARTIFACT_FILE_BYTES, neverCopied } from '../../../../shared/artifacts/local-artifacts';
import type { LocalArtifact, Task } from '../../../../shared/types';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import { ArtifactCard } from './ArtifactCard';
import { DesignerDots } from './DesignerSign';
import { OverviewCanvas } from './OverviewCanvas';
import { pairLinksWithLocalCopies } from './artifacts-view-model';
import { openInDefaultBrowser } from './open-in-default-browser';
import { openArtifactLink } from './open-artifact-link';
import { fileToBase64 } from './file-to-base64';
import { useArtifactStills } from './use-artifact-stills';

/** The paste shortcut as the empty view shows it. The browser's own, so no setting names it. */
const PASTE_COMBO = 'Mod+V';

interface ArtifactsOverviewProps {
  /** The Designer works, so the canvas's dots say it (#1526). */
  designerWorking: boolean;
  task: Task;
  projectId: string;
  /** The view is on screen; each time it comes back, link Originals are copied again. */
  showing: boolean;
  /** The window takes the keyboard's shortcuts. */
  ownsKeys: boolean;
  artifacts: LocalArtifact[] | null;
  failed: boolean;
  onOpen: (artifactId: string) => void;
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
        <div className="h-full w-full origin-left bg-accent transition-transform motion-reduce:transition-none [.no-motion_&]:transition-none" style={{ transform: `scaleX(${fraction})` }} />
      </div>
      <span className="text-[11px] text-fg-faint">{t`${sent} of ${total} sent to the host`}</span>
    </div>
  );
}

/**
 * Every artifact of a task as a card with its picture (#1370 [23]), a New canvas
 * tile before them, on a canvas that pans and zooms as an open one does [67],
 * and a drop or a paste anywhere to bring something in. With no artifacts, the
 * empty view [24].
 */
export function ArtifactsOverview({ task, projectId, showing, ownsKeys, artifacts, failed, onOpen, designerWorking }: ArtifactsOverviewProps) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement>(null);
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
  const [link, setLink] = useState('');
  const linkCopies = useLocalArtifactsStore((state) => state.linkCopies);
  const isCopying = (url: string) => linkCopies[artifactLinkCopyKey(projectId, task.id, url)]?.status === 'copying';
  // False once anything else took this overview's place: what it was bringing in then stays a card (#1470).
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const retaking = useLocalArtifactsStore((state) => state.retaking);
  const retakeKeyPrefix = `${localArtifactsKey(projectId, task.id)}:`;

  // Each time the overview opens, a link with no version yet is copied again,
  // so a page the person has since signed in to shows what it shows now
  // (#1370 [41]). The card keeps the old copy until the new one is written.
  // One at a time: each loads the page in a hidden window for seconds.
  // A link that never opened waits for a click (#1470).
  const retakenThisOpenRef = useRef(false);
  useEffect(() => {
    if (!showing) {
      retakenThisOpenRef.current = false;
      return;
    }
    if (artifacts === null || retakenThisOpenRef.current) return;
    retakenThisOpenRef.current = true;
    const stale = artifacts.filter((artifact) => artifact.original?.url && !artifact.original.captured && artifact.versions.length === 0 && !neverCopied(artifact));
    void (async () => {
      for (const artifact of stale) await useLocalArtifactsStore.getState().retakeOriginal(projectId, task.id, artifact.id);
    })();
  }, [showing, artifacts, projectId, task.id]);

  const openLink = (url: string) => openArtifactLink(projectId, task.id, url);

  /** False when the person canceled it. */
  const bringIn = async (work: () => Promise<LocalArtifact>, { failureTitle = t`Couldn't bring it in`, opens = true } = {}): Promise<boolean> => {
    setBringing(true);
    try {
      const artifact = await work();
      if (opens && mountedRef.current) onOpen(artifact.id);
    } catch (error) {
      // report-ok: the person's own Cancel is no failure; otherwise main's IPC wrap reports a handler's rejection and the toast says why it failed.
      if (error instanceof ArtifactImportCanceled) return false;
      useToastStore.getState().addToast({ title: failureTitle, ...ipcFailureToastFields(error), variant: 'error' });
    } finally {
      setBringing(false);
    }
    return true;
  };

  const bringInFile = async (file: File, opens: boolean): Promise<boolean> => {
    // A file on disk is copied from where it is, at any size, so main never holds it.
    // One with no place on disk (dragged from a web page) carries its bytes, which have a cap.
    const sourcePath = window.electronAPI.webUtils.getPathForFile(file);
    if (sourcePath) {
      return bringIn(() => useLocalArtifactsStore.getState().importFile(projectId, task.id, { fileName: file.name, sourcePath }), { opens });
    }
    if (file.size > MAX_ARTIFACT_FILE_BYTES) {
      const limit = formatBytes(MAX_ARTIFACT_FILE_BYTES);
      useToastStore.getState().addToast({ title: t`Couldn't bring it in`, message: t`A file not saved on this computer can be at most ${limit}. Save it, then drop it from its folder.`, variant: 'error' });
      return true;
    }
    return bringIn(async () => useLocalArtifactsStore.getState().importFile(projectId, task.id, { fileName: file.name, dataBase64: await fileToBase64(file) }), { opens });
  };

  // One file opens. Several stay here as cards, one after another, and a Cancel stops the rest.
  const bringInFiles = async (files: readonly File[]) => {
    for (const file of files) {
      if (!await bringInFile(file, files.length === 1)) return;
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    // Read now: the event's file list empties once the handler returns.
    const files = [...event.dataTransfer.files];
    if (files.length > 0) {
      void bringInFiles(files);
      return;
    }
    const dropped = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain');
    if (dropped.trim()) openLink(dropped.trim().split(/\s+/)[0]);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!dragOver) setDragOver(true);
  };

  const newCanvas = () => bringIn(() => useLocalArtifactsStore.getState().newCanvas(projectId, task.id), { failureTitle: t`Couldn't make a canvas` });

  const submitLink = () => {
    const value = link.trim();
    if (!value) return;
    setLink('');
    openLink(value);
  };

  // A card click goes to the copy it has. Any other link opens at once and is copied there.
  const openLinkCard = (url: string, copy: LocalArtifact | null, withModifier: boolean) => {
    if (withModifier) void window.electronAPI.shell.openExternal(url);
    else if (copy) onOpen(copy.id);
    else openLink(url);
  };

  const dropProps = { onDragOver, onDragLeave: () => setDragOver(false), onDrop };

  // Ctrl+V anywhere in the overview brings in what is on the clipboard, a link
  // or a file. A text field or a terminal keeps its own paste.
  const bringInPasted = useEffectEvent((event: ClipboardEvent) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('input, textarea, [contenteditable="true"], .xterm')) return;
    // Two task windows can each show an overview: the paste belongs to the one it came from.
    const frame = rootRef.current?.closest('[data-testid^="window-frame-"]');
    if (frame && target !== document.body && !frame.contains(target)) return;
    const files = [...(event.clipboardData?.files ?? [])];
    const text = event.clipboardData?.getData('text/plain').trim() ?? '';
    if (files.length > 0 ? bringing : !parseArtifactUrl(text)) return;
    event.preventDefault();
    if (files.length > 0) void bringInFiles(files);
    else openLink(text);
  });
  useEffect(() => {
    if (!showing) return;
    const onPaste = (event: ClipboardEvent) => bringInPasted(event);
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [showing]);

  // In card order. A card shows its icon until its picture is drawn.
  const stillRequests = useMemo(() => (showing && artifacts ? artifacts.filter((artifact) => !neverCopied(artifact)).map((artifact) => ({ artifact })) : null), [showing, artifacts]);
  useArtifactStills(projectId, stillRequests);

  if (artifacts !== null && local.length === 0 && links.length === 0) {
    return (
      <>
      {/* No canvas here: these are over the view's own dots, and beside the scroller so they stay with them. */}
      <DesignerDots working={designerWorking} />
      <div ref={rootRef} className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto p-6" data-testid="artifacts-view-empty" {...dropProps}>
        <div className="my-auto flex w-full max-w-[420px] flex-col items-center gap-4 text-center">
          <Wallpaper size={32} className="text-fg-faint" aria-hidden="true" />
          <p className="text-sm font-medium text-fg"><Trans>No artifacts yet</Trans></p>
          <button
            type="button"
            onClick={() => void newCanvas()}
            disabled={bringing}
            className="flex items-center gap-1.5 rounded-md bg-accent-emphasis px-3.5 py-2 text-xs font-medium text-accent-on transition-colors hover:bg-accent disabled:opacity-60"
            data-testid="artifacts-view-new-canvas"
          >
            <Plus size={14} aria-hidden="true" />
            <Trans>New canvas</Trans>
          </button>
          <div className="flex w-full items-center gap-3 text-xs text-fg-faint">
            <span className="h-px flex-1 bg-edge" aria-hidden="true" />
            <Trans>or</Trans>
            <span className="h-px flex-1 bg-edge" aria-hidden="true" />
          </div>
          <div
            className={`flex w-full flex-col items-center gap-3 rounded-lg border border-dashed px-5 py-6 transition-colors ${dragOver ? 'border-accent bg-accent/5' : 'border-edge-input'}`}
            data-testid="artifacts-view-drop-zone"
            data-drag-over={dragOver ? 'true' : undefined}
          >
            <span className="flex h-5 items-center gap-3.5 text-fg-muted" aria-hidden="true">
              {bringing ? <LoaderCircle size={20} className="animate-spin" /> : (
                <>
                  <ArtifactPlatformLogo platformId="figma" size={18} />
                  <ArtifactPlatformLogo platformId="claude" size={18} />
                  <Globe size={18} />
                  <ImageIcon size={18} />
                  <FileText size={18} />
                </>
              )}
            </span>
            <p className="text-sm text-fg-tertiary"><Trans>Drop any file here</Trans></p>
            <form className="w-full" onSubmit={(event) => { event.preventDefault(); submitLink(); }}>
              <span className="flex min-w-0 items-center gap-2 rounded-md border border-edge-input bg-surface-control py-1 pl-3 pr-1.5">
                <input
                  type="text"
                  value={link}
                  onChange={(event) => setLink(event.target.value)}
                  placeholder={t`Paste a Figma, claude.ai or any link`}
                  aria-label={t`Link to bring in`}
                  className="min-w-0 flex-1 bg-transparent py-1 text-xs text-fg outline-none placeholder:text-fg-faint"
                  data-testid="artifacts-view-link-input"
                />
                <span className="flex flex-shrink-0 items-center gap-0.5" aria-hidden="true">
                  {formatComboSegments(PASTE_COMBO).map((segment) => (
                    <kbd key={segment} className="rounded border border-edge bg-surface px-1.5 py-0.5 font-sans text-[11px] text-fg-faint">{segment}</kbd>
                  ))}
                </span>
              </span>
            </form>
          </div>
          <ImportProgress projectId={projectId} taskId={task.id} />
        </div>
      </div>
      </>
    );
  }

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 flex-col" data-testid="artifacts-view-overview" {...dropProps}>
      {dragOver && <div className="pointer-events-none absolute inset-0 z-10 bg-accent/5" aria-hidden="true" />}
      {failed && (
        <p className="mx-3 mt-3 text-xs text-danger" role="alert"><Trans>Couldn't list this task's artifacts.</Trans></p>
      )}
      <div className="px-3 pt-3 empty:hidden">
        <ImportProgress projectId={projectId} taskId={task.id} className="max-w-md" />
      </div>
      <OverviewCanvas ownsKeys={showing && ownsKeys} designerWorking={designerWorking}>
        <button
          type="button"
          onClick={() => void newCanvas()}
          disabled={bringing}
          className="flex min-h-[170px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-edge-input text-xs text-fg-muted transition-colors hover:border-accent/60 hover:text-fg disabled:opacity-60"
          data-testid="artifacts-view-new-canvas"
        >
          {bringing ? <LoaderCircle size={18} className="animate-spin" aria-hidden="true" /> : <Plus size={18} aria-hidden="true" />}
          <Trans>New canvas</Trans>
        </button>
        {ownCards.map((artifact) => {
          const url = artifact.original?.url ?? null;
          // The link of a page saved in its place: no picture of that page, and a click tries the link.
          const uncopiedUrl = neverCopied(artifact) ? url : null;
          return (
            <ArtifactCard
              key={artifact.id}
              projectId={projectId}
              taskId={task.id}
              artifact={uncopiedUrl ? null : artifact}
              name={artifact.name}
              url={url}
              age={uncopiedUrl ? null : formatTimeAgo(artifact.updatedAt)}
              busy={Boolean(retaking[`${retakeKeyPrefix}${artifact.id}`]) || (uncopiedUrl !== null && isCopying(uncopiedUrl))}
              busyTestId="artifacts-view-card-retaking"
              onClick={(event) => {
                const withModifier = event.ctrlKey || event.metaKey;
                if (uncopiedUrl) openLinkCard(uncopiedUrl, null, withModifier);
                else if (withModifier) void openInDefaultBrowser(projectId, task.id, artifact, t`Couldn't open the artifact`);
                else onOpen(artifact.id);
              }}
              data-testid="artifacts-view-card"
            />
          );
        })}
        {links.map((item) => {
          const held = copyByLink.get(item.artifact.url) ?? null;
          const copy = held && !neverCopied(held) ? held : null;
          const busy = isCopying(item.artifact.url) || (copy !== null && Boolean(retaking[`${retakeKeyPrefix}${copy.id}`]));
          return (
            <Tooltip key={item.artifact.url} label={item.tool} destination={item.artifact.url} rows={linkClickRows} describe={false}>
              <ArtifactCard
                projectId={projectId}
                taskId={task.id}
                artifact={copy}
                name={item.name}
                url={item.artifact.url}
                platformId={item.platformId}
                age={item.account || !copy ? null : formatTimeAgo(copy.updatedAt)}
                // Links published from two accounts name the account that opens each (task #1248).
                account={item.account ? { name: item.account.name, time: formatPublishTime(item.account.publishedAt) } : null}
                busy={busy}
                busyTestId="artifacts-view-link-card-busy"
                onClick={(event) => openLinkCard(item.artifact.url, copy, event.ctrlKey || event.metaKey)}
                data-testid="artifacts-view-link-card"
                data-artifact-url={item.artifact.url}
              />
            </Tooltip>
          );
        })}
      </OverviewCanvas>
    </div>
  );
}
