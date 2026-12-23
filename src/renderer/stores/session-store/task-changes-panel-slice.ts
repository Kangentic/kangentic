import { type StateCreator } from 'zustand';
import { isTaskPoppedOut } from '../../pop-out/task-popped-out';
import { useProjectStore } from '../project-store';
import type { ArtifactsPlace, BrowserOffscreenSurface, ChangesFileGroup, ConversationTabRequest, GitDiffScope, Task, TaskDetailViewState } from '../../../shared/types';
import type { SessionStore } from './types';
import { isViewerFit, type ViewerVersionRef } from '../../../shared/artifacts/artifact-viewer-protocol';
import type { BrowserCrashKind } from '../../../shared/browser/browser-crash';
import { commandTerminalBrowserOwner, isCommandTerminalBrowserOwner } from '../../../shared/browser/browser-owner';
import { sharedModuleState } from '../hmr-store-pin';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { EMPTY_NOTES_DRAFT, isNotesDraftEmpty, readNotesDraft, type ArtifactNotesDraft } from '../../components/artifacts/view/artifact-notes-model';

/** A completed task view's tabs. */
export type CompletedTab = 'summary' | 'changes' | 'conversation' | 'usage' | 'description';

/** Where to open a completed task's view; see `completedViewRequest`. */
export interface CompletedViewRequest {
  taskId: string;
  tab: CompletedTab;
  /** For the Conversation tab: the column (and stay) to open on. */
  conversationTab?: ConversationTabRequest;
}

/** A URL waiting for a Browser pane; see `browserNavigateRequests`. `id` tells two requests for the same URL apart. */
export interface BrowserNavigateRequest {
  url: string;
  id: number;
}

/** The version picked in an artifact's view. Null is the latest. */
export interface ArtifactsPickedVersion {
  artifactId: string;
  version: ViewerVersionRef | null;
}

/** An artifact view's unsent text: the message box, the waiting mark's note, and a note being rewritten. */
export interface ArtifactsTypedText {
  message: string;
  markText: string;
  editing: { noteId: string; text: string } | null;
}

export interface TaskChangesPanelSlice {
  /** Task IDs whose Changes panel is open (persists across dialog open/close). */
  changesOpenTasks: Set<string>;
  /** Last selected file in the Changes panel, keyed by task ID. */
  changesSelectedFile: Record<string, string>;
  /** The Working group the selected file was picked from, keyed by task ID. Absent means Changes. */
  changesSelectedGroup: Record<string, ChangesFileGroup>;
  /**
   * Live diff scope (working / branch; a saved 'staged' reads as working) for the Changes panel, keyed by
   * task ID. Absent means "use the global `diffDefaultScope` default". This is
   * panel state, not config: only the default is persisted in config.
   */
  changesScope: Record<string, GitDiffScope>;
  /**
   * Manually-set Changes panel file-tree width (px), keyed by task ID. Absent
   * means the panel uses its default width. Per-task so a task with a long
   * branch name can keep its own width (persists across dialog open/close, like
   * {@link dividerRatio}).
   */
  changesFileTreeWidth: Record<string, number>;
  /**
   * Per-file "viewed" marks for the Changes panel, keyed by task ID to the set of
   * viewed file paths. A reviewed file's row dims. Persisted in the task's
   * `detail_view_state` blob and hydrated on load, so the marks survive an app
   * restart along with the rest of the dialog layout.
   */
  changesViewedFiles: Record<string, Set<string>>;
  /** View mode for the task-detail Changes panel, keyed by task ID (default 'split'). */
  changesViewMode: Record<string, 'split' | 'expanded'>;
  /**
   * Divider ratio for the task-detail terminal / right-panel split, keyed by
   * task ID. The value is the fraction of horizontal space given to the LEFT
   * (terminal) pane; absent means the 50/50 default. One shared ratio per task
   * across both the Browser and Changes views (persists across dialog
   * open/close).
   */
  dividerRatio: Record<string, number>;
  /** Task IDs whose Browser pane is open (persists across dialog open/close). */
  browserOpenTasks: Set<string>;
  /**
   * Task IDs whose Browser pane is HIDDEN but kept mounted: the user put the
   * pane away from the UI (the pill, its shortcut, or opening Changes / the
   * Description peek over it) while the task's agent may still be driving the
   * page. An Electron `<webview>` guest dies with its DOM node, so unmounting
   * the pane here used to cost the agent its tab (main handed the page to a
   * fresh offscreen lane, and showing the pane again built another fresh
   * document). Held, the same guest stays composited at zero opacity behind the
   * full-width terminal, and showing the pane again is a style change.
   *
   * A UI hide holds, and so does an agent's own-work open (`applyAgentPaneOpen`),
   * which mounts the pane behind the terminal. An agent's `close_pane` (the request bridge calling
   * `setBrowserOpen(taskId, false)`) and a hydration DISCARD: the agent asked for
   * the tab to go. The hold ends when the pane is shown again, when the agent
   * discards it, or when the task's session stops running (the reaper in
   * `window-manager/bridge/window-parking.ts`), so a pane hidden a week ago
   * never re-mounts invisibly under a later session. Never persisted, and
   * never hydrated.
   *
   * A Command Terminal's pane is held here too, under its owner key
   * (`shared/browser/browser-owner.ts`). The reaper skips that key, which names
   * no task. Main's close push ends the hold when the terminal ends for good.
   */
  browserHeldTasks: Set<string>;
  /**
   * The guest webContents id behind each task's live Browser pane, keyed by
   * task ID; published by `BrowserPane` when the guest registers and cleared
   * when it unmounts. This is the renderer's "a browser is alive for this task"
   * fact, whichever state the pane is in (showing, hidden, or parked): the
   * Browser button's badge, the task card's globe, and the kebab's "Close
   * browser" all read it, and the Close control needs the id to retire the
   * guest's handle in main. An empty-state pane has no guest and so no entry.
   * Never persisted.
   */
  browserGuestTasks: Map<string, number>;
  /**
   * Browser owners whose page has stopped (its renderer process is gone), keyed
   * like `browserGuestTasks`, with why, pushed from main
   * (`BROWSER_CRASHED_SURFACES`, the whole map per change). The pane shows its
   * crashed cover from its own state; this is for the surfaces OUTSIDE the pane,
   * which turn red while the page is stopped: the Browser pill's badge and the
   * card globes (task #1226, browser decision 48). Main is the one writer because a page
   * can stop where no renderer of this window runs: an offscreen lane, or a pane
   * in a Browser pop-out. Never persisted.
   */
  browserCrashedTasks: Map<string, BrowserCrashKind>;
  /**
   * Tasks whose one browser surface is currently OFFSCREEN, pushed from main.
   *
   * The counterpart to `browserGuestTasks` for a surface no `<webview>` backs.
   * Main opens one when no pane can mount - the user closed the task window
   * while an agent was live, or the project is backgrounded - and only main can
   * see it, since there is no renderer inside an offscreen `BrowserWindow` to
   * register anything. Without this the browser existed and nothing on screen
   * said so: an agent ran a whole verification in one with no globe, no pill
   * and no way for the user to close it, which is what ended agent-requested
   * lanes entirely.
   *
   * Read alongside `browserGuestTasks` everywhere "this task has a browser" is
   * the question. The whole set arrives on every change, never a delta, so a
   * missed push self-corrects on the next one. Never persisted.
   */
  browserOffscreenTasks: Set<string>;
  /**
   * The members of `browserOffscreenTasks` an agent is driving right now. The Browser button's
   * badge reads it, through `useAgentDriveVeil`. A set of its own, because it changes twice per
   * tool call and every card on the board subscribes to the other. Never persisted.
   */
  browserOffscreenDrivenTasks: Set<string>;
  /**
   * Per-task counter that forces `useBrowserUrl` to refetch, keyed by task ID.
   *
   * Exists for one case: `kangentic_browser_open_pane` seeds the task's URL
   * sidecar in the main process and then asks this renderer to show the pane. If
   * the pane is ALREADY mounted on its empty state (open, but with no URL ever
   * saved), its fetch effect keys on `[taskId, projectId]` and neither changed,
   * so it would never see the seeded URL and the pane would register no guest.
   * Bumping this re-runs the fetch WITHOUT remounting anything, which matters:
   * a remount would destroy a live guest (see
   * .claude/rules/retained-pane-never-remounts.md).
   *
   * Deliberately not persisted in the detail-view blob - it is a transient
   * nudge, not layout. Equally deliberately NOT preserved across HMR via
   * `import.meta.hot.data`: losing the counter just means the next open
   * refetches once more, which `useBrowserUrl`'s hasResolvedRef and
   * found-nothing guards already make safe for an already-mounted pane.
   */
  browserUrlRefreshTokens: Record<string, number>;
  /**
   * A link the user asked to open in a Browser pane, keyed by the pane's owner
   * (a task id, or a Command Terminal's owner key), waiting for that pane to
   * load it. A user's terminal link click puts one here and shows the pane;
   * `BrowserPane` loads it (as its first page when it mounts, through its own
   * `loadURL` when it is already showing one) and clears it. Renderer-only on
   * purpose: an agent's navigation goes through main's driver and veils the pane,
   * and a user's click must do neither. Never persisted; a request lost to a
   * reload or a Fast Refresh is a click the user repeats.
   */
  browserNavigateRequests: Record<string, BrowserNavigateRequest>;
  /**
   * Selected commit OID in the Changes panel's history browser, keyed by task
   * ID. `null` (or absent) means "Uncommitted changes" (the default, top-of-list
   * row) - the branch-wide working diff. A non-null value scopes the detail
   * pane (file tree + diff) to that single commit's `<oid>^..<oid>` diff.
   * Persists across dialog open/close.
   */
  changesSelectedCommit: Record<string, string | null>;
  /**
   * Manually-set Changes panel commit-history region height (px), keyed by task
   * ID, for the vertical split between the history list and the detail pane.
   * Absent means the default height. Mirrors {@link changesFileTreeWidth}.
   */
  changesHistoryHeight: Record<string, number>;
  /**
   * Non-task sentinel ids whose dialog is maximized (persists across dialog
   * open/close). Holds only the create dialogs ('new-task-dialog',
   * 'new-backlog-task-dialog') and the Edit Columns dialog
   * ('board-manager-dialog'). The task-detail window and the Command Terminal
   * maximize through the window manager (`toggleMaximizeWindow`), not this set,
   * so it never holds a real task id.
   */
  maximizedTasks: Set<string>;
  /**
   * A one-shot request to show a completed task's view on a given tab, set by
   * whatever opens it from outside (the archived card menu's Show changes and
   * View conversation). The view applies it when it mounts or when one arrives
   * for its task, then clears it. Never persisted.
   */
  completedViewRequest: CompletedViewRequest | null;
  /**
   * Internal hydration guard: task ids already seeded from their persisted
   * `detail_view_state` blob this session. Lives in store state (not module
   * scope) so it resets together with the view-state fields on a Fast Refresh,
   * letting the board-tasks effect re-seed after an HMR reload.
   */
  hydratedDetailViewTasks: Set<string>;
  toggleChangesOpen: (taskId: string) => void;
  /**
   * Set an entity's Changes panel open state explicitly. `toggleChangesOpen`
   * delegates here, and the pop-out close path drives it: when a `changes`
   * pop-out window disappears from the `popOut:changed` open set, the panel is
   * left CLOSED rather than reclaiming the in-app split (see
   * renderer/pop-out/pop-out-changed.ts), where a toggle would be wrong.
   *
   * `projectId` is for a caller that already knows the task's project (the
   * pop-out key carries it) and so must not depend on which board happens to be
   * open when the window closes; it defaults to the current project like every
   * other setter here.
   */
  setChangesOpen: (taskId: string, open: boolean, projectId?: string) => void;
  /** Task IDs whose Artifacts view is open (#1370). It covers the window's body, so it pairs with no other view. */
  artifactsOpenTasks: Set<string>;
  /** The local artifact the Artifacts view shows, keyed by task ID. Absent means the overview. */
  artifactsSelected: Record<string, string>;
  toggleArtifactsOpen: (taskId: string) => void;
  /** Open the Artifacts view on one artifact, for an agent's first save. Never closes it. `projectId` is the task's, which may not be the open one. */
  openArtifacts: (taskId: string, artifactId: string, projectId: string) => void;
  /** Put the Artifacts view away, for a move between two agent columns. `projectId` as above. */
  closeArtifacts: (taskId: string, projectId: string) => void;
  /** Show one artifact, or the overview with null. */
  setArtifactsSelected: (taskId: string, artifactId: string | null) => void;
  /**
   * The link the Artifacts view is opening in place of an artifact (#1470), per task: its page is
   * being copied, its copy failed, or it can't be opened and shows live. In memory only. Every
   * other choice of what the view shows ends it, so a copy that finishes later moves nothing.
   */
  artifactsLink: Record<string, string>;
  /** Show a link being opened, or end it with null. */
  setArtifactsLink: (taskId: string, url: string | null) => void;
  /**
   * A version an agent asked the view to show (`kangentic_artifact_open`), per task, until the
   * artifact's view takes it. Kept in memory only: it is a request, not a place.
   */
  artifactsShowVersion: Record<string, { artifactId: string; version: number | 'original' | null }>;
  /** Ask the view to show one version (null: the newest), or with no request take the ask back once shown. */
  setArtifactsShowVersion: (taskId: string, request: { artifactId: string; version: number | 'original' | null } | null) => void;
  /**
   * The version picked in the artifact on screen, per task, for the header's pop-out. Null is the
   * latest. In memory only, and gone with the artifact's view.
   */
  artifactsPicked: Record<string, ArtifactsPickedVersion>;
  setArtifactsPicked: (taskId: string, picked: ArtifactsPickedVersion | null) => void;
  /**
   * What is typed in an artifact's view and not sent, keyed by task ID, then artifact ID. A move
   * can close the view mid-sentence, and a restart can end the app there.
   */
  artifactsTyped: Record<string, Record<string, ArtifactsTypedText>>;
  /** Keep what is typed on one artifact, or drop it when every field is empty. `projectId` is the task's: a view that closes on a project switch saves after the open one changed. */
  setArtifactsTyped: (taskId: string, artifactId: string, typed: ArtifactsTypedText, projectId: string) => void;
  /** Where the view last was in an artifact's canvas, per task. */
  artifactsPlace: Record<string, ArtifactsPlace>;
  setArtifactsPlace: (taskId: string, place: ArtifactsPlace) => void;
  /** Notes written on a task's artifacts and not yet sent, keyed by task ID, then artifact ID. */
  artifactsNotes: Record<string, Record<string, ArtifactNotesDraft>>;
  /** Keep or (with an empty draft) drop the notes on one artifact. */
  setArtifactNotes: (taskId: string, artifactId: string, draft: ArtifactNotesDraft) => void;
  /** A file and the Working group it was picked from. Leaving `group` out picks it from Changes. */
  setChangesSelectedFile: (taskId: string, filePath: string | null, group?: ChangesFileGroup) => void;
  setChangesScope: (taskId: string, scope: GitDiffScope) => void;
  /** null clears the stored width (double-click-to-reset on the resizer), so
   *  the panel returns to its proportional default. */
  setChangesFileTreeWidth: (taskId: string, width: number | null) => void;
  toggleChangesFileViewed: (taskId: string, filePath: string) => void;
  markChangesFileViewed: (taskId: string, filePath: string) => void;
  setChangesViewMode: (taskId: string, mode: 'split' | 'expanded') => void;
  setDividerRatio: (taskId: string, ratio: number) => void;
  /**
   * The UI's show / hide. Hiding HOLDS the pane (see {@link browserHeldTasks});
   * showing ends any hold, since a visible pane needs none.
   */
  toggleBrowserOpen: (taskId: string) => void;
  /**
   * Set a task's Browser pane open state explicitly. `toggleBrowserOpen`
   * delegates here, and the `kangentic_browser_open_pane` / `_close_pane` MCP
   * tools drive it through the browser-pane request bridge, where a toggle would
   * be wrong (an agent asking to open must not close an already-open pane).
   *
   * Closing here DISCARDS the pane unless `options.hold` is set: this is the
   * agent's `close_pane` and the hydration path, neither of which is a user
   * putting a pane out of the way. Only `toggleBrowserOpen` and an
   * agent's own-work open (`applyAgentPaneOpen`) pass `hold`.
   *
   * `options.projectId` is the task's own project, for a close main pushes: it
   * can name a task of a project the user has switched away from, and the ambient
   * one would save the change into the open project's database.
   */
  setBrowserOpen: (taskId: string, open: boolean, options?: { hold?: boolean; projectId?: string }) => void;
  /** End a hold without touching the open flag: the reaper's call when the task's session stops. */
  releaseBrowserHold: (taskId: string) => void;
  /** A pane's guest registered: record its id for the task. */
  setBrowserGuest: (taskId: string, webContentsId: number) => void;
  /**
   * A pane's guest went away. Clears the task's entry only when it still names
   * THIS guest, so an in-app pane unmounting after a pop-out registered a newer
   * guest for the same task cannot erase the newer one.
   */
  clearBrowserGuest: (taskId: string, webContentsId: number) => void;
  /**
   * Replace the stopped-page map from main's push (or the mount-time read).
   * Takes the WHOLE map, never a delta, as `setBrowserOffscreenTasks` does.
   */
  setBrowserCrashedTasks: (surfaces: Record<string, BrowserCrashKind>) => void;
  /** Read the stopped-page map from main, on mount and from the HMR resync (Pattern B). */
  loadBrowserCrashedTasks: () => Promise<void>;
  /**
   * Replace the offscreen-surface set, and which of its pages an agent drives,
   * from main's push (or the mount-time read). Takes the WHOLE set, never a
   * delta: main is the only authority, and a renderer applying deltas would
   * stay wrong forever after one missed push.
   */
  setBrowserOffscreenTasks: (surfaces: BrowserOffscreenSurface[]) => void;
  /**
   * Read the offscreen-surface set from main. Called on mount and from the
   * HMR `vite:afterUpdate` resync (Pattern B), because the push alone leaves a
   * reloaded renderer blank for a surface that never changes again.
   */
  loadBrowserOffscreenTasks: () => Promise<void>;
  /** Force `useBrowserUrl` to refetch this task's URLs. See {@link browserUrlRefreshTokens}. */
  refreshBrowserUrl: (taskId: string) => void;
  /** Ask the owner's Browser pane to load a URL. See {@link browserNavigateRequests}. */
  requestBrowserNavigate: (ownerKey: string, url: string) => void;
  /** The pane loaded the request: clear it, only when it is still the one with this id. */
  clearBrowserNavigate: (ownerKey: string, requestId: number) => void;
  setChangesSelectedCommit: (taskId: string, commitOid: string | null) => void;
  /** null clears the stored height (double-click-to-reset on the resizer), so
   *  the History section returns to its default height. */
  setChangesHistoryHeight: (taskId: string, height: number | null) => void;
  requestCompletedView: (request: CompletedViewRequest) => void;
  /** Clear the request, only when it is still the one for `taskId`. */
  clearCompletedViewRequest: (taskId: string) => void;
  toggleMaximized: (taskId: string) => void;
  /**
   * Seed the per-task detail-view fields above from each task's persisted
   * `detail_view_state` blob. Idempotent per task per session (a guard set
   * ensures a later board refresh, which may carry a stale blob, never
   * re-hydrates and clobbers live edits). Driven by a board-tasks effect so it
   * also re-runs after the HMR `vite:afterUpdate` board reload.
   */
  hydrateDetailViewStateForTasks: (tasks: Task[]) => void;
  /**
   * Drop everything above for one task and read it again from `task`, or only drop it when there
   * is no task left. For a popped-out task whose window closed: that window saved its own view.
   */
  reloadDetailViewState: (taskId: string, task: Task | null) => void;
}

interface TaskChangesPanelModuleState {
  /** Only has to rise; requestBrowserNavigate takes the clock when it is higher. */
  lastBrowserNavigateRequestId: number;
  /**
   * Pending debounced saves: the latest blob + the project id captured at the
   * interaction that scheduled the save (project-scoped-ipc rule). Kept separate
   * from the timer map so a flush always writes the most recent snapshot.
   */
  detailViewPendingSaves: Map<string, { state: TaskDetailViewState; projectId: string | null }>;
  detailViewSaveTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Each task's newest save that main has not answered yet. */
  detailViewSavesInFlight: Map<string, Promise<void>>;
  /** Set only in a popped-out task's window. See {@link setDetailViewSaveProject}. */
  saveProjectId: string | null;
}

/** Shared by every evaluation of this module (see `sharedModuleState`), so a
 *  save an old action scheduled is the one a refreshed action flushes. */
const taskChangesPanelModuleState = sharedModuleState<TaskChangesPanelModuleState>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'taskChangesPanelModuleState',
  () => ({
    lastBrowserNavigateRequestId: 0,
    detailViewPendingSaves: new Map(),
    detailViewSaveTimers: new Map(),
    detailViewSavesInFlight: new Map(),
    saveProjectId: null,
  }),
);
const { detailViewPendingSaves, detailViewSaveTimers, detailViewSavesInFlight } = taskChangesPanelModuleState;

/** Debounce settle for persisting a task's detail-view-state blob to the DB. */
const DETAIL_VIEW_SAVE_DEBOUNCE_MS = 500;

/** Write a pending blob to the DB now, clearing its timer + pending entry. Settles once main has stored it. */
export async function flushDetailViewSave(taskId: string): Promise<void> {
  const timer = detailViewSaveTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    detailViewSaveTimers.delete(taskId);
  }
  const pending = detailViewPendingSaves.get(taskId);
  if (!pending) return;
  detailViewPendingSaves.delete(taskId);
  if (typeof window !== 'undefined' && window.electronAPI?.tasks?.setDetailViewState) {
    const save = window.electronAPI.tasks.setDetailViewState(taskId, pending.state, pending.projectId);
    detailViewSavesInFlight.set(taskId, save);
    try {
      await save;
    } finally {
      if (detailViewSavesInFlight.get(taskId) === save) detailViewSavesInFlight.delete(taskId);
    }
  }
}

/** Write every pending blob now: as a popped-out task's window closes, and on a hot update this module accepts. */
export function flushAllDetailViewSaves(): void {
  for (const taskId of [...detailViewPendingSaves.keys()]) void flushDetailViewSave(taskId);
}

/**
 * Every save from this window goes to this project. For the popped-out task's window, which has
 * no board of its own: the ambient project is the one the main window has open.
 */
export function setDetailViewSaveProject(projectId: string): void {
  taskChangesPanelModuleState.saveProjectId = projectId;
}

/** Build the persisted blob for a task from the current slice state. */
function buildDetailViewBlob(state: SessionStore, taskId: string): TaskDetailViewState {
  const blob: TaskDetailViewState = {};
  const ratio = state.dividerRatio[taskId];
  if (ratio !== undefined) blob.dividerRatio = ratio;
  if (state.changesOpenTasks.has(taskId)) blob.changesOpen = true;
  if (state.browserOpenTasks.has(taskId)) blob.browserOpen = true;
  if (state.artifactsOpenTasks.has(taskId)) blob.artifactsOpen = true;
  const selectedArtifact = state.artifactsSelected[taskId];
  if (selectedArtifact) blob.artifactsSelected = selectedArtifact;
  const artifactsPlace = state.artifactsPlace[taskId];
  if (artifactsPlace) blob.artifactsPlace = artifactsPlace;
  const artifactsNotes = state.artifactsNotes[taskId];
  if (artifactsNotes && Object.keys(artifactsNotes).length > 0) blob.artifactsNotes = artifactsNotes;
  const artifactsTyped = state.artifactsTyped[taskId];
  if (artifactsTyped && Object.keys(artifactsTyped).length > 0) blob.artifactsTyped = artifactsTyped;
  const selectedCommit = state.changesSelectedCommit[taskId];
  if (selectedCommit) blob.changesSelectedCommit = selectedCommit;
  const historyHeight = state.changesHistoryHeight[taskId];
  if (historyHeight !== undefined) blob.changesHistoryHeight = historyHeight;
  const viewMode = state.changesViewMode[taskId];
  if (viewMode !== undefined) blob.changesViewMode = viewMode;
  const selectedFile = state.changesSelectedFile[taskId];
  if (selectedFile !== undefined) blob.changesSelectedFile = selectedFile;
  const selectedGroup = state.changesSelectedGroup[taskId];
  if (selectedGroup !== undefined) blob.changesSelectedGroup = selectedGroup;
  const viewed = state.changesViewedFiles[taskId];
  if (viewed && viewed.size > 0) blob.changesViewedFiles = [...viewed];
  const scope = state.changesScope[taskId];
  if (scope !== undefined) blob.changesScope = scope;
  const treeWidth = state.changesFileTreeWidth[taskId];
  if (treeWidth !== undefined) blob.changesFileTreeWidth = treeWidth;
  return blob;
}

/**
 * A Command Terminal's Changes-panel entity id: the slot's Browser owner key
 * (`command-terminal::<projectId>::<slot>`), so the terminal uses one key for its
 * Changes and Browser state, the way a task uses its id for both. It names the
 * project as well as the slot. Slot ids repeat in every project (`slot-1` exists
 * in each), and `changesOpenTasks` and the per-entity Changes-panel state
 * (selected file, scope, viewed marks, tree width, history height) survive a
 * project switch, so a slot-only id opened one project's panel in another's.
 */
export function commandTerminalChangesEntityId(projectId: string, slot: string): string {
  return commandTerminalBrowserOwner(projectId, slot);
}

/**
 * Non-task entity ids that share the Changes-panel setters (the create dialogs
 * and the Edit Columns dialog) but have no `tasks` row to persist into, plus
 * every Command Terminal id (`command-terminal::<projectId>::<slot>`) and the
 * prefixed ids of a task's other Changes hosts: the standalone dialog
 * (`dialog-<id>`), the detached window (`popout-<id>`) and a completed task's
 * Changes tab (`completed-<id>`). They must not schedule a `detail_view_state`
 * save: the DB UPDATE would be a no-op against an id no row has, and the
 * Command Terminal would otherwise emit a spurious IPC write on every Changes
 * interaction. Their state lives for the session.
 */
// hmr-safe: a constant lookup, never written, so two evaluations' copies agree.
const NON_TASK_DETAIL_VIEW_IDS = new Set(['new-task-dialog', 'new-backlog-task-dialog', 'board-manager-dialog']);

/** The prefix of a completed task's Changes tab entity id (`completed-<taskId>`). */
export const COMPLETED_CHANGES_ENTITY_PREFIX = 'completed-';

const NON_TASK_DETAIL_VIEW_PREFIXES = ['dialog-', 'popout-', COMPLETED_CHANGES_ENTITY_PREFIX];

function isNonTaskDetailViewId(entityId: string): boolean {
  return NON_TASK_DETAIL_VIEW_IDS.has(entityId)
    || isCommandTerminalBrowserOwner(entityId)
    || NON_TASK_DETAIL_VIEW_PREFIXES.some((prefix) => entityId.startsWith(prefix));
}

/**
 * A saved place the blob holds, checked field by field: the blob is JSON from disk. One with
 * `fitted`, from before Fit width and Fit view were two, is dropped: the canvas opens in whichever
 * fit suits it, as that one did.
 */
function isArtifactsPlace(value: unknown): value is ArtifactsPlace {
  if (typeof value !== 'object' || value === null) return false;
  const place = value as Record<string, unknown>;
  return typeof place.artifactId === 'string'
    && place.fitted !== true
    && (place.fit === undefined || isViewerFit(place.fit))
    && [place.x, place.y, place.zoom].every((part) => typeof part === 'number' && Number.isFinite(part));
}

/** Text typed in an artifact's fields, read back field by field: it is JSON from disk. Null when nothing is typed. */
function readTypedText(value: unknown): ArtifactsTypedText | null {
  if (typeof value !== 'object' || value === null) return null;
  const typed = value as Record<string, unknown>;
  const message = typeof typed.message === 'string' ? typed.message : '';
  const markText = typeof typed.markText === 'string' ? typed.markText : '';
  const reopened = typeof typed.editing === 'object' && typed.editing !== null ? typed.editing as Record<string, unknown> : {};
  const editing = typeof reopened.noteId === 'string' && typeof reopened.text === 'string' ? { noteId: reopened.noteId, text: reopened.text } : null;
  return message === '' && markText === '' && editing === null ? null : { message, markText, editing };
}

/**
 * Schedule a debounced persist of a task's detail-view layout. Captures the
 * project id at interaction time (project-scoped-ipc rule) and the latest blob.
 * Sentinel (non-task) ids are ignored - they have no `tasks` row to write.
 *
 * `projectIdOverride` is for a caller that already knows the task's project and
 * so must not read the ambient one: a `changes` pop-out can be closed after the
 * user has switched boards, and the ambient read would then write the task's
 * blob into the wrong project's database.
 */
function scheduleDetailViewSave(taskId: string, get: () => SessionStore, projectIdOverride?: string): void {
  if (isNonTaskDetailViewId(taskId)) return;
  const projectId = projectIdOverride ?? taskChangesPanelModuleState.saveProjectId ?? useProjectStore.getState().currentProject?.id ?? null;
  // The task's own window saves its view now, and this window's copy is stale until that one closes.
  if (projectId !== null && isTaskPoppedOut(projectId, taskId)) return;
  detailViewPendingSaves.set(taskId, { state: buildDetailViewBlob(get(), taskId), projectId });
  const existing = detailViewSaveTimers.get(taskId);
  if (existing) clearTimeout(existing);
  detailViewSaveTimers.set(taskId, setTimeout(() => void flushDetailViewSave(taskId), DETAIL_VIEW_SAVE_DEBOUNCE_MS));
}

// HMR (Pattern A flavor): flush every pending save when an update accepts this module. Vite runs
// no dispose for a module an importer accepts, so there the old module's own timers still save.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
import.meta.hot?.dispose(flushAllDetailViewSaves);

/** Whether a set holds these ids and no others. An owner has one page, so the ids never repeat. */
function hasExactly(held: Set<string>, taskIds: string[]): boolean {
  return held.size === taskIds.length && taskIds.every((taskId) => held.has(taskId));
}

function withoutTask(taskIds: Set<string>, taskId: string): Set<string> {
  if (!taskIds.has(taskId)) return taskIds;
  const rest = new Set(taskIds);
  rest.delete(taskId);
  return rest;
}

function omitTask<Value>(byTask: Record<string, Value>, taskId: string): Record<string, Value> {
  if (!(taskId in byTask)) return byTask;
  const { [taskId]: _removed, ...rest } = byTask;
  return rest;
}

/**
 * UI state for the Task Detail dialog's terminal / right-panel area, keyed by
 * task ID. Tracks which tasks have the Changes panel open, the selected file
 * inside it, the split-vs-expanded view mode, the draggable divider ratio, which
 * tasks have the Browser pane open, and which tasks are maximized. State persists
 * across dialog open/close, and (via the per-task `detail_view_state` blob)
 * across app restarts: each setter schedules a debounced save, and
 * `hydrateDetailViewStateForTasks` seeds it back on load.
 */
export const createTaskChangesPanelSlice: StateCreator<SessionStore, [], [], TaskChangesPanelSlice> = (set, get) => ({
  changesOpenTasks: new Set<string>(),
  changesSelectedFile: {},
  changesSelectedGroup: {},
  changesScope: {},
  changesFileTreeWidth: {},
  changesViewedFiles: {},
  changesViewMode: {},
  dividerRatio: {},
  artifactsOpenTasks: new Set<string>(),
  artifactsSelected: {},
  artifactsLink: {},
  artifactsShowVersion: {},
  artifactsPicked: {},
  artifactsTyped: {},
  artifactsPlace: {},
  artifactsNotes: {},
  browserOpenTasks: new Set<string>(),
  browserHeldTasks: new Set<string>(),
  browserGuestTasks: new Map<string, number>(),
  browserCrashedTasks: new Map<string, BrowserCrashKind>(),
  browserOffscreenTasks: new Set<string>(),
  browserOffscreenDrivenTasks: new Set<string>(),
  browserUrlRefreshTokens: {},
  browserNavigateRequests: {},
  changesSelectedCommit: {},
  changesHistoryHeight: {},
  completedViewRequest: null,
  maximizedTasks: new Set<string>(),
  hydratedDetailViewTasks: new Set<string>(),

  toggleChangesOpen: (taskId) => {
    get().setChangesOpen(taskId, !get().changesOpenTasks.has(taskId));
  },

  setChangesOpen: (taskId, open, projectId) => {
    const current = get().changesOpenTasks;
    if (current.has(taskId) === open) return; // idempotent: no churn, no save
    const next = new Set(current);
    // The view mode rides the open flag: opening seeds the default split, closing
    // drops the entry so the next open is not resurrected as 'expanded'.
    const viewMode = { ...get().changesViewMode };
    if (open) {
      next.add(taskId);
      viewMode[taskId] = 'split';
    } else {
      next.delete(taskId);
      delete viewMode[taskId];
    }
    set({ changesOpenTasks: next, changesViewMode: viewMode });
    scheduleDetailViewSave(taskId, get, projectId);
  },

  toggleArtifactsOpen: (taskId) => {
    const next = new Set(get().artifactsOpenTasks);
    if (next.has(taskId)) next.delete(taskId);
    else next.add(taskId);
    set({ artifactsOpenTasks: next });
    get().setArtifactsLink(taskId, null);
    scheduleDetailViewSave(taskId, get);
  },

  openArtifacts: (taskId, artifactId, projectId) => {
    const current = get();
    if (current.artifactsOpenTasks.has(taskId)) return;
    // The view covers the window's body, so it puts the other views away. A Browser
    // pane is held, never discarded: the agent that saved may still be driving it.
    const { [taskId]: _viewMode, ...changesViewMode } = current.changesViewMode;
    const without = (tasks: Set<string>) => new Set([...tasks].filter((id) => id !== taskId));
    set({
      artifactsOpenTasks: new Set(current.artifactsOpenTasks).add(taskId),
      artifactsSelected: { ...current.artifactsSelected, [taskId]: artifactId },
      ...(current.changesOpenTasks.has(taskId) ? { changesOpenTasks: without(current.changesOpenTasks), changesViewMode } : {}),
      ...(current.browserOpenTasks.has(taskId)
        ? { browserOpenTasks: without(current.browserOpenTasks), browserHeldTasks: new Set(current.browserHeldTasks).add(taskId) }
        : {}),
    });
    current.setArtifactsLink(taskId, null);
    current.setShellOpen(taskId, false);
    // A task not hydrated has the rest of its saved state in the database only, so a save
    // from here would erase it. Main wrote this change to the row already.
    if (get().hydratedDetailViewTasks.has(taskId)) scheduleDetailViewSave(taskId, get, projectId);
  },

  closeArtifacts: (taskId, projectId) => {
    if (!get().artifactsOpenTasks.has(taskId)) return;
    set({ artifactsOpenTasks: withoutTask(get().artifactsOpenTasks, taskId) });
    get().setArtifactsLink(taskId, null);
    // Main cleared the saved flag already, so this saves only to replace a save that says open: one
    // still waiting, or one on its way that can land after the clear. Any other save could put this
    // window's older copy of the notes over a newer one.
    if (detailViewPendingSaves.has(taskId) || detailViewSavesInFlight.has(taskId)) scheduleDetailViewSave(taskId, get, projectId);
  },

  setArtifactsPicked: (taskId, picked) => {
    set({ artifactsPicked: picked ? { ...get().artifactsPicked, [taskId]: picked } : omitTask(get().artifactsPicked, taskId) });
  },

  setArtifactsTyped: (taskId, artifactId, typed, projectId) => {
    const { [artifactId]: previous, ...others } = get().artifactsTyped[taskId] ?? {};
    const empty = typed.message === '' && typed.markText === '' && typed.editing === null;
    if (empty && !previous) return;
    if (previous && previous.message === typed.message && previous.markText === typed.markText
      && previous.editing?.noteId === typed.editing?.noteId && previous.editing?.text === typed.editing?.text) return;
    set({ artifactsTyped: { ...get().artifactsTyped, [taskId]: empty ? others : { ...others, [artifactId]: typed } } });
    scheduleDetailViewSave(taskId, get, projectId);
  },

  setArtifactsLink: (taskId, url) => {
    if ((get().artifactsLink[taskId] ?? null) === url) return;
    set({ artifactsLink: url === null ? omitTask(get().artifactsLink, taskId) : { ...get().artifactsLink, [taskId]: url } });
  },

  setArtifactsSelected: (taskId, artifactId) => {
    // Before the unchanged check: Back from a link being opened leaves the overview selected, as it was.
    get().setArtifactsLink(taskId, null);
    if ((get().artifactsSelected[taskId] ?? null) === artifactId) return;
    const artifactsSelected = { ...get().artifactsSelected };
    if (artifactId) artifactsSelected[taskId] = artifactId;
    else delete artifactsSelected[taskId];
    set({ artifactsSelected });
    scheduleDetailViewSave(taskId, get);
  },

  setArtifactsShowVersion: (taskId, request) => {
    const artifactsShowVersion = { ...get().artifactsShowVersion };
    if (request) artifactsShowVersion[taskId] = request;
    else if (taskId in artifactsShowVersion) delete artifactsShowVersion[taskId];
    else return;
    set({ artifactsShowVersion });
  },

  setArtifactsPlace: (taskId, place) => {
    const previous = get().artifactsPlace[taskId];
    if (previous && previous.artifactId === place.artifactId && previous.x === place.x && previous.y === place.y && previous.zoom === place.zoom && previous.fit === place.fit) return;
    set({ artifactsPlace: { ...get().artifactsPlace, [taskId]: place } });
    scheduleDetailViewSave(taskId, get);
  },

  setArtifactNotes: (taskId, artifactId, draft) => {
    const taskNotes = get().artifactsNotes[taskId] ?? {};
    if ((taskNotes[artifactId] ?? EMPTY_NOTES_DRAFT) === draft) return;
    const { [artifactId]: _previous, ...others } = taskNotes;
    const nextTaskNotes = isNotesDraftEmpty(draft) ? others : { ...others, [artifactId]: draft };
    set({ artifactsNotes: { ...get().artifactsNotes, [taskId]: nextTaskNotes } });
    scheduleDetailViewSave(taskId, get);
  },

  toggleBrowserOpen: (taskId) => {
    get().setBrowserOpen(taskId, !get().browserOpenTasks.has(taskId), { hold: true });
  },

  setBrowserOpen: (taskId, open, options) => {
    const current = get().browserOpenTasks;
    const held = get().browserHeldTasks;
    // A hold only ever accompanies a hide, and a show always ends one. Each set
    // is replaced only when its own membership changes, so a subscriber keyed on
    // one set's identity (the park reaper, `has()` selectors) never wakes for
    // the other, and a redundant call is a genuine no-op: no churn, no save.
    const nextHeld = open ? false : options?.hold === true;
    const openChanges = current.has(taskId) !== open;
    const heldChanges = held.has(taskId) !== nextHeld;
    if (!openChanges && !heldChanges) return;
    const patch: Partial<Pick<TaskChangesPanelSlice, 'browserOpenTasks' | 'browserHeldTasks'>> = {};
    if (openChanges) {
      const next = new Set(current);
      if (open) next.add(taskId);
      else next.delete(taskId);
      patch.browserOpenTasks = next;
    }
    if (heldChanges) {
      const heldNext = new Set(held);
      if (nextHeld) heldNext.add(taskId);
      else heldNext.delete(taskId);
      patch.browserHeldTasks = heldNext;
    }
    set(patch);
    // The hold is never persisted, so only an open-flag change is worth a save.
    if (openChanges) scheduleDetailViewSave(taskId, get, options?.projectId);
  },

  releaseBrowserHold: (taskId) => {
    const held = get().browserHeldTasks;
    if (!held.has(taskId)) return;
    const next = new Set(held);
    next.delete(taskId);
    set({ browserHeldTasks: next });
  },

  setBrowserGuest: (taskId, webContentsId) => {
    const current = get().browserGuestTasks;
    if (current.get(taskId) === webContentsId) return;
    const next = new Map(current);
    next.set(taskId, webContentsId);
    set({ browserGuestTasks: next });
  },

  clearBrowserGuest: (taskId, webContentsId) => {
    const current = get().browserGuestTasks;
    if (current.get(taskId) !== webContentsId) return;
    const next = new Map(current);
    next.delete(taskId);
    set({ browserGuestTasks: next });
  },

  setBrowserCrashedTasks: (surfaces) => {
    // Replace only on a real change: every card on the board subscribes to this
    // map, as to the offscreen set.
    const current = get().browserCrashedTasks;
    const entries = Object.entries(surfaces);
    if (current.size === entries.length && entries.every(([ownerKey, kind]) => current.get(ownerKey) === kind)) return;
    set({ browserCrashedTasks: new Map(entries) });
  },

  loadBrowserCrashedTasks: async () => {
    // Optional-chained, as `loadBrowserOffscreenTasks` is: a Vite full reload can
    // run this before the preload bridge is re-injected.
    // report-ok: main's IPC wrap reports a handler's rejection, and the map stays as the
    // last push left it.
    const surfaces = await window.electronAPI.browser?.getCrashedSurfaces?.().catch(() => null);
    if (!surfaces) return;
    get().setBrowserCrashedTasks(surfaces);
  },

  setBrowserOffscreenTasks: (surfaces) => {
    // Each set is replaced only on a real membership change, and the two apart.
    // Every card on the board subscribes to the first, and a push arrives on both
    // edges of every tool call.
    const { browserOffscreenTasks, browserOffscreenDrivenTasks } = get();
    const taskIds = surfaces.map((surface) => surface.taskId);
    const drivenTaskIds = surfaces.filter((surface) => surface.driving).map((surface) => surface.taskId);
    if (!hasExactly(browserOffscreenTasks, taskIds)) set({ browserOffscreenTasks: new Set(taskIds) });
    if (!hasExactly(browserOffscreenDrivenTasks, drivenTaskIds)) set({ browserOffscreenDrivenTasks: new Set(drivenTaskIds) });
  },

  loadBrowserOffscreenTasks: async () => {
    // Optional-chained for the same reason every other bootstrap read is: a
    // Vite full reload can run this before the preload bridge is re-injected.
    // report-ok: main's IPC wrap reports a handler's rejection, and the set stays as the
    // last push left it.
    const surfaces = await window.electronAPI.browser?.getOffscreenSurfaces?.().catch(() => null);
    if (!surfaces) return;
    get().setBrowserOffscreenTasks(surfaces);
  },

  refreshBrowserUrl: (taskId) => {
    const tokens = get().browserUrlRefreshTokens;
    set({ browserUrlRefreshTokens: { ...tokens, [taskId]: (tokens[taskId] ?? 0) + 1 } });
  },

  requestBrowserNavigate: (ownerKey, url) => {
    // Never reused: a pane remembers the id it mounted on, and a later request
    // under that id would read as already loaded. The clock keeps it rising
    // across a Fast Refresh, which resets the counter.
    const requestId = Math.max(Date.now(), taskChangesPanelModuleState.lastBrowserNavigateRequestId + 1);
    taskChangesPanelModuleState.lastBrowserNavigateRequestId = requestId;
    set({ browserNavigateRequests: { ...get().browserNavigateRequests, [ownerKey]: { url, id: requestId } } });
  },

  clearBrowserNavigate: (ownerKey, requestId) => {
    const requests = get().browserNavigateRequests;
    if (requests?.[ownerKey]?.id !== requestId) return;
    const { [ownerKey]: _cleared, ...rest } = requests;
    set({ browserNavigateRequests: rest });
  },

  setChangesSelectedCommit: (taskId, commitOid) => {
    set({ changesSelectedCommit: { ...get().changesSelectedCommit, [taskId]: commitOid } });
    scheduleDetailViewSave(taskId, get);
  },

  setChangesHistoryHeight: (taskId, height) => {
    if (height === null) {
      const { [taskId]: _removed, ...rest } = get().changesHistoryHeight;
      set({ changesHistoryHeight: rest });
    } else {
      set({ changesHistoryHeight: { ...get().changesHistoryHeight, [taskId]: height } });
    }
    scheduleDetailViewSave(taskId, get);
  },

  requestCompletedView: (request) => {
    set({ completedViewRequest: request });
  },

  clearCompletedViewRequest: (taskId) => {
    if (get().completedViewRequest?.taskId !== taskId) return;
    set({ completedViewRequest: null });
  },

  toggleMaximized: (taskId) => {
    const next = new Set(get().maximizedTasks);
    if (next.has(taskId)) {
      next.delete(taskId);
    } else {
      next.add(taskId);
    }
    set({ maximizedTasks: next });
    // Not persisted in detail_view_state: this set only keys the create-dialog
    // sentinels now (the task-detail window's maximize is window-manager state,
    // persisted via AppConfig.workspaceByProject).
  },

  setChangesViewMode: (taskId, mode) => {
    set({ changesViewMode: { ...get().changesViewMode, [taskId]: mode } });
    scheduleDetailViewSave(taskId, get);
  },

  setDividerRatio: (taskId, ratio) => {
    set({ dividerRatio: { ...get().dividerRatio, [taskId]: ratio } });
    scheduleDetailViewSave(taskId, get);
  },

  setChangesScope: (taskId, scope) => {
    set({ changesScope: { ...get().changesScope, [taskId]: scope } });
    scheduleDetailViewSave(taskId, get);
  },

  setChangesFileTreeWidth: (taskId, width) => {
    if (width === null) {
      const { [taskId]: _removed, ...rest } = get().changesFileTreeWidth;
      set({ changesFileTreeWidth: rest });
    } else {
      set({ changesFileTreeWidth: { ...get().changesFileTreeWidth, [taskId]: width } });
    }
    scheduleDetailViewSave(taskId, get);
  },

  toggleChangesFileViewed: (taskId, filePath) => {
    const next = new Set(get().changesViewedFiles[taskId] ?? []);
    if (next.has(filePath)) {
      next.delete(filePath);
    } else {
      next.add(filePath);
    }
    set({ changesViewedFiles: { ...get().changesViewedFiles, [taskId]: next } });
    scheduleDetailViewSave(taskId, get);
  },

  markChangesFileViewed: (taskId, filePath) => {
    const current = get().changesViewedFiles[taskId];
    if (current?.has(filePath)) return; // already viewed; no-op (idempotent)
    const next = new Set(current ?? []);
    next.add(filePath);
    set({ changesViewedFiles: { ...get().changesViewedFiles, [taskId]: next } });
    scheduleDetailViewSave(taskId, get);
  },

  setChangesSelectedFile: (taskId, filePath, group) => {
    const current = get().changesSelectedFile;
    const currentGroups = get().changesSelectedGroup;
    // Changes is the default, so only Staged Changes is stored.
    const nextGroup: ChangesFileGroup | undefined = filePath !== null && group === 'staged' ? 'staged' : undefined;
    if (filePath === null && !(taskId in current) && !(taskId in currentGroups)) return;
    if (filePath !== null && current[taskId] === filePath && currentGroups[taskId] === nextGroup) return;
    const { [taskId]: _removedGroup, ...otherGroups } = currentGroups;
    const changesSelectedGroup: Record<string, ChangesFileGroup> = nextGroup ? { ...otherGroups, [taskId]: nextGroup } : otherGroups;
    if (filePath === null) {
      const { [taskId]: _removed, ...rest } = current;
      set({ changesSelectedFile: rest, changesSelectedGroup });
    } else {
      set({ changesSelectedFile: { ...current, [taskId]: filePath }, changesSelectedGroup });
    }
    scheduleDetailViewSave(taskId, get);
  },

  reloadDetailViewState: (taskId, task) => {
    const timer = detailViewSaveTimers.get(taskId);
    if (timer) clearTimeout(timer);
    detailViewSaveTimers.delete(taskId);
    detailViewPendingSaves.delete(taskId);
    const state = get();
    set({
      hydratedDetailViewTasks: withoutTask(state.hydratedDetailViewTasks, taskId),
      changesOpenTasks: withoutTask(state.changesOpenTasks, taskId),
      browserOpenTasks: withoutTask(state.browserOpenTasks, taskId),
      artifactsOpenTasks: withoutTask(state.artifactsOpenTasks, taskId),
      artifactsSelected: omitTask(state.artifactsSelected, taskId),
      artifactsLink: omitTask(state.artifactsLink, taskId),
      artifactsPlace: omitTask(state.artifactsPlace, taskId),
      artifactsNotes: omitTask(state.artifactsNotes, taskId),
      artifactsTyped: omitTask(state.artifactsTyped, taskId),
      changesSelectedCommit: omitTask(state.changesSelectedCommit, taskId),
      changesHistoryHeight: omitTask(state.changesHistoryHeight, taskId),
      changesViewMode: omitTask(state.changesViewMode, taskId),
      changesSelectedFile: omitTask(state.changesSelectedFile, taskId),
      changesSelectedGroup: omitTask(state.changesSelectedGroup, taskId),
      changesViewedFiles: omitTask(state.changesViewedFiles, taskId),
      changesScope: omitTask(state.changesScope, taskId),
      changesFileTreeWidth: omitTask(state.changesFileTreeWidth, taskId),
      dividerRatio: omitTask(state.dividerRatio, taskId),
    });
    if (task) get().hydrateDetailViewStateForTasks([task]);
  },

  hydrateDetailViewStateForTasks: (tasks) => {
    const alreadyHydrated = get().hydratedDetailViewTasks;
    const unseen = tasks.filter((task) => !alreadyHydrated.has(task.id));
    if (unseen.length === 0) return;
    // Mark EVERY newly-seen task hydrated (even null-blob ones) so a later board
    // refresh never re-hydrates and clobbers live edits.
    const hydratedDetailViewTasks = new Set(alreadyHydrated);
    for (const task of unseen) hydratedDetailViewTasks.add(task.id);

    const pending = unseen.filter((task) => task.detail_view_state);
    if (pending.length === 0) {
      set({ hydratedDetailViewTasks });
      return;
    }

    const changesOpenTasks = new Set(get().changesOpenTasks);
    const browserOpenTasks = new Set(get().browserOpenTasks);
    const artifactsOpenTasks = new Set(get().artifactsOpenTasks);
    const artifactsSelected = { ...get().artifactsSelected };
    const artifactsPlace = { ...get().artifactsPlace };
    const artifactsNotes = { ...get().artifactsNotes };
    const artifactsTyped = { ...get().artifactsTyped };
    const changesSelectedCommit = { ...get().changesSelectedCommit };
    const changesHistoryHeight = { ...get().changesHistoryHeight };
    const changesViewMode = { ...get().changesViewMode };
    const changesSelectedFile = { ...get().changesSelectedFile };
    const changesSelectedGroup = { ...get().changesSelectedGroup };
    const changesViewedFiles = { ...get().changesViewedFiles };
    const changesScope = { ...get().changesScope };
    const changesFileTreeWidth = { ...get().changesFileTreeWidth };
    const dividerRatio = { ...get().dividerRatio };

    for (const task of pending) {
      let blob: TaskDetailViewState;
      try {
        blob = JSON.parse(task.detail_view_state as string) as TaskDetailViewState;
      } catch (error) {
        // Only this app writes the blob, so text that will not parse is a writer
        // defect, and the task opens without its saved split and panels.
        reportRendererFailure('task_detail', 'view_state_parse', error);
        continue; // malformed; already marked hydrated so we won't retry
      }
      if (blob.dividerRatio !== undefined) dividerRatio[task.id] = blob.dividerRatio;
      if (blob.changesOpen) changesOpenTasks.add(task.id);
      if (blob.browserOpen) browserOpenTasks.add(task.id);
      if (blob.artifactsOpen) artifactsOpenTasks.add(task.id);
      if (blob.artifactsSelected) artifactsSelected[task.id] = blob.artifactsSelected;
      if (isArtifactsPlace(blob.artifactsPlace)) artifactsPlace[task.id] = blob.artifactsPlace;
      if (typeof blob.artifactsNotes === 'object' && blob.artifactsNotes !== null) {
        const restored: Record<string, ArtifactNotesDraft> = {};
        for (const [artifactId, saved] of Object.entries(blob.artifactsNotes)) {
          const draft = readNotesDraft(saved);
          if (!isNotesDraftEmpty(draft)) restored[artifactId] = draft;
        }
        if (Object.keys(restored).length > 0) artifactsNotes[task.id] = restored;
      }
      if (typeof blob.artifactsTyped === 'object' && blob.artifactsTyped !== null) {
        const restored: Record<string, ArtifactsTypedText> = {};
        for (const [artifactId, saved] of Object.entries(blob.artifactsTyped)) {
          const typed = readTypedText(saved);
          if (typed) restored[artifactId] = typed;
        }
        if (Object.keys(restored).length > 0) artifactsTyped[task.id] = restored;
      }
      if (blob.changesSelectedCommit !== undefined) changesSelectedCommit[task.id] = blob.changesSelectedCommit;
      if (blob.changesHistoryHeight !== undefined) changesHistoryHeight[task.id] = blob.changesHistoryHeight;
      if (blob.changesViewMode !== undefined) changesViewMode[task.id] = blob.changesViewMode;
      if (blob.changesSelectedFile !== undefined) changesSelectedFile[task.id] = blob.changesSelectedFile;
      if (blob.changesSelectedGroup === 'staged') changesSelectedGroup[task.id] = 'staged';
      if (blob.changesViewedFiles && blob.changesViewedFiles.length > 0) {
        changesViewedFiles[task.id] = new Set(blob.changesViewedFiles);
      }
      if (blob.changesScope !== undefined) changesScope[task.id] = blob.changesScope;
      if (blob.changesFileTreeWidth !== undefined) changesFileTreeWidth[task.id] = blob.changesFileTreeWidth;
    }

    set({
      hydratedDetailViewTasks,
      changesOpenTasks,
      browserOpenTasks,
      artifactsOpenTasks,
      artifactsSelected,
      artifactsPlace,
      artifactsNotes,
      artifactsTyped,
      changesSelectedCommit,
      changesHistoryHeight,
      changesViewMode,
      changesSelectedFile,
      changesSelectedGroup,
      changesViewedFiles,
      changesScope,
      changesFileTreeWidth,
      dividerRatio,
    });
  },
});
