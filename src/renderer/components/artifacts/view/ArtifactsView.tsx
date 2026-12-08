import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, FileText, LayoutDashboard, Pencil, SquareTerminal, Wallpaper } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useSessionStore } from '../../../stores/session-store';
import { localArtifactsKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { useConfigStore, shownTheme } from '../../../stores/config-store';
import { useToastStore } from '../../../stores/toast-store';
import { useLinkOpener } from '../../../hooks/useLinkOpener';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { formatBytes } from '../../../lib/format-bytes';
import { formatPublishTime, formatTimeAgo } from '../../../lib/datetime';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { Tooltip } from '../../Tooltip';
import { ArtifactPlatformLogo } from '../../VendorMark';
import { useArtifactAccountNames } from '../useArtifactAccountNames';
import { listArtifacts } from '../../../../shared/task-artifacts';
import { THEME_BASES, type LocalArtifact, type Task } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifact-viewer-protocol';
import { ArtifactViewerFrame } from './ArtifactViewerFrame';
import { ArtifactVersionMenu, type ArtifactDeleteRequest } from './ArtifactVersionMenu';
import { artifactBytes, previousVersions, shownVersion, versionsBytes } from './artifacts-view-model';
import { latestVersion } from '../../../../shared/local-artifacts';

/** The MCP tool an agent saves with, quoted as written in every language. */
const SAVE_TOOL_NAME = 'kangentic_artifact_save';

interface ArtifactsViewProps {
  task: Task;
  /** The task's own project, for every call: a retained window shows a task the board is not on. */
  projectId: string;
  /** The window is on screen. A hidden one drops the viewer and its poll. */
  showing: boolean;
  /** Back to the terminal: the same toggle as the header button. */
  onClose: () => void;
  /** Opens the task's edit form at its Artifacts field, where links are added and named. */
  onEditLinks: () => void;
}

/**
 * A task's artifacts over the whole window body (#1370): the overview of every
 * local page and canvas and every linked artifact, or one local artifact in the
 * canvas viewer with its version menu. It is the header's one artifacts control:
 * the links the old header menu listed are cards here, with Edit links.
 */
export function ArtifactsView({ task, projectId, showing, onClose, onEditLinks }: ArtifactsViewProps) {
  const key = localArtifactsKey(projectId, task.id);
  const entry = useLocalArtifactsStore((state) => state.byKey[key]);
  const selectedId = useSessionStore((state) => state.artifactsSelected[task.id] ?? null);
  const setArtifactsSelected = useSessionStore((state) => state.setArtifactsSelected);
  const theme = useConfigStore((state) => THEME_BASES[shownTheme(state)]);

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
    if (artifacts && selectedId && !selected) setArtifactsSelected(task.id, null);
  }, [artifacts, selectedId, selected, setArtifactsSelected, task.id]);

  const terminalButton = (
    <button
      type="button"
      onClick={onClose}
      className="flex items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-tertiary transition-colors hover:bg-surface-hover hover:text-fg"
      data-testid="artifacts-view-terminal"
    >
      <SquareTerminal size={14} aria-hidden="true" />
      <Trans>Terminal</Trans>
    </button>
  );

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-surface" data-testid="artifacts-view">
      {selected ? (
        <ArtifactDetail
          key={selected.id}
          task={task}
          projectId={projectId}
          artifact={selected}
          showing={showing}
          theme={theme}
          onBack={() => setArtifactsSelected(task.id, null)}
          trailing={terminalButton}
        />
      ) : (
        <>
          <div className="flex h-10 flex-shrink-0 items-center gap-2 border-b border-edge px-3">
            <Wallpaper size={14} className="text-fg-muted" aria-hidden="true" />
            <span className="text-xs font-medium text-fg"><Trans>Artifacts</Trans></span>
            <div className="flex-1" />
            <button
              type="button"
              onClick={onEditLinks}
              className="flex items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-tertiary transition-colors hover:bg-surface-hover hover:text-fg"
              data-testid="artifacts-view-edit-links"
            >
              <Pencil size={14} aria-hidden="true" />
              <Trans>Edit links</Trans>
            </button>
            {terminalButton}
          </div>
          <ArtifactsOverview
            task={task}
            artifacts={artifacts}
            failed={entry?.failed ?? false}
            onOpen={(artifactId) => setArtifactsSelected(task.id, artifactId)}
          />
        </>
      )}
    </div>
  );
}

interface ArtifactsOverviewProps {
  task: Task;
  artifacts: LocalArtifact[] | null;
  failed: boolean;
  onOpen: (artifactId: string) => void;
}

const CARD_CLASS = 'flex min-w-0 items-center gap-3 rounded-md border border-edge bg-surface-raised px-3 py-2.5 text-left transition-colors hover:border-accent/40 hover:bg-surface-hover';

function ArtifactsOverview({ task, artifacts, failed, onOpen }: ArtifactsOverviewProps) {
  const { t } = useLingui();
  const accountNameOf = useArtifactAccountNames(task.artifacts);
  const links = useMemo(() => listArtifacts(task.artifacts ?? [], accountNameOf), [task.artifacts, accountNameOf]);
  const opener = useLinkOpener(task.id);
  const local = artifacts ?? [];

  if (artifacts !== null && local.length === 0 && links.length === 0) {
    const toolName = SAVE_TOOL_NAME;
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center" data-testid="artifacts-view-empty">
        <Wallpaper size={28} className="text-fg-faint" aria-hidden="true" />
        <p className="text-sm font-medium text-fg"><Trans>No artifacts yet</Trans></p>
        <p className="text-sm text-fg-muted">{t`Agents save pages and canvases here with ${toolName}.`}</p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-4" data-testid="artifacts-view-overview">
      {failed && (
        <p className="mb-3 text-xs text-danger" role="alert"><Trans>Couldn't list this task's artifacts.</Trans></p>
      )}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
        {local.map((artifact) => {
          const latest = latestVersion(artifact);
          const Icon = artifact.kind === 'canvas' ? LayoutDashboard : FileText;
          return (
            <button
              key={artifact.id}
              type="button"
              onClick={() => onOpen(artifact.id)}
              className={CARD_CLASS}
              data-testid="artifacts-view-card"
              data-artifact-id={artifact.id}
            >
              <Icon size={16} className="flex-shrink-0 text-fg-muted" aria-hidden="true" />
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
        {links.map((item) => (
          <Tooltip key={item.artifact.url} label={item.tool} destination={item.artifact.url} rows={opener.rows} describe={false}>
            <button
              type="button"
              onClick={(event) => opener.open(item.artifact.url, event)}
              className={CARD_CLASS}
              data-testid="artifacts-view-link-card"
              data-artifact-url={item.artifact.url}
            >
              <span className="flex flex-shrink-0 text-fg-muted"><ArtifactPlatformLogo platformId={item.platformId} size={16} /></span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs font-medium text-fg">{item.name}</span>
                {/* Links published from two accounts name the account that opens each (task #1248). */}
                {item.account ? (
                  <span className="flex min-w-0 items-baseline gap-2 text-[11px] text-fg-faint" data-testid="artifact-row-account">
                    <span className="min-w-0 flex-1 truncate">{item.account.name}</span>
                    <span className="whitespace-nowrap">{formatPublishTime(item.account.publishedAt)}</span>
                  </span>
                ) : (
                  <span className="truncate text-[11px] text-fg-faint">{item.tool}</span>
                )}
              </span>
            </button>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}

interface ArtifactDetailProps {
  task: Task;
  projectId: string;
  artifact: LocalArtifact;
  showing: boolean;
  theme: 'dark' | 'light';
  onBack: () => void;
  trailing: ReactNode;
}

function ArtifactDetail({ task, projectId, artifact, showing, theme, onBack, trailing }: ArtifactDetailProps) {
  const { t } = useLingui();
  const [picked, setPicked] = useState<ViewerVersionRef | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ArtifactDeleteRequest | null>(null);
  const shown = shownVersion(artifact, picked);
  const latest = latestVersion(artifact);

  // A new save moves the view to it: an agent answering notes shows its answer.
  const lastLatestRef = useRef(latest);
  useEffect(() => {
    if (latest !== null && lastLatestRef.current !== null && latest > lastLatestRef.current) setPicked(null);
    lastLatestRef.current = latest;
  }, [latest]);

  const confirmText = (() => {
    if (!pendingDelete) return null;
    if (pendingDelete.kind === 'version') {
      const version = pendingDelete.version;
      const bytes = formatBytes(artifact.versions.find((entry) => entry.number === version)?.bytes ?? 0);
      return { title: t`Delete v${version}?`, message: t`Removes v${version} (${bytes}). This can't be undone.` };
    }
    if (pendingDelete.kind === 'previous') {
      const version = pendingDelete.version;
      const older = previousVersions(artifact, version);
      const first = older[0]?.number ?? 0;
      const last = older[older.length - 1]?.number ?? 0;
      const bytes = formatBytes(versionsBytes(older));
      return first === last
        ? { title: t`Delete v${first}?`, message: t`Removes v${first} (${bytes}). This can't be undone.` }
        : { title: t`Delete v${first} through v${last}?`, message: t`Removes every version before v${version} (${bytes}). This can't be undone.` };
    }
    const name = artifact.name;
    const bytes = formatBytes(artifactBytes(artifact));
    return { title: t`Delete ${name}?`, message: t`Removes the original and every version (${bytes}). This can't be undone.` };
  })();

  const runDelete = async (request: ArtifactDeleteRequest) => {
    const store = useLocalArtifactsStore.getState();
    try {
      if (request.kind === 'version') await store.deleteVersion(projectId, task.id, artifact.id, request.version);
      else if (request.kind === 'previous') await store.deletePreviousVersions(projectId, task.id, artifact.id, request.version);
      else await store.deleteArtifact(projectId, task.id, artifact.id);
      if (request.kind === 'version' && picked === request.version) setPicked(null);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
      useToastStore.getState().addToast({ title: t`Couldn't delete`, ...ipcFailureToastFields(error), variant: 'error' });
    }
  };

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
        <span className="min-w-0 truncate text-xs font-medium text-fg" data-testid="artifacts-view-name">{artifact.name}</span>
        <ArtifactVersionMenu artifact={artifact} shown={shown} onPick={setPicked} onDelete={setPendingDelete} confirming={pendingDelete !== null} />
        <div className="flex-1" />
        {trailing}
      </div>
      {shown === null ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-fg-muted">
          <Trans>This artifact has no versions left.</Trans>
        </div>
      ) : showing ? (
        <ArtifactViewerFrame key={localArtifactsKey(projectId, artifact.id)} projectId={projectId} taskId={task.id} artifactId={artifact.id} version={shown} theme={theme} />
      ) : (
        <div className="flex-1" />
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
