import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { GalleryThumbnails, PencilSparkles } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { useKeybinding } from '../../../hooks/useKeybinding';
import { useSessionStore } from '../../../stores/session-store';
import { artifactLinkCopyKey, artifactSendKey, artifactStillKey, localArtifactsKey, useLocalArtifactsStore, type ArtifactSendOnItsWay } from '../../../stores/local-artifacts-store';
import { useConfigStore, shownTheme } from '../../../stores/config-store';
import { useArtifactAgent, type ArtifactAgent } from './artifact-agent';
import { ArtifactNoAgentRow } from './ArtifactNoAgentRow';
import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { formatBytes } from '../../../lib/format-bytes';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { THEME_BASES, type ArtifactBoardSize, type ArtifactSendInput, type ArtifactSendResult, type LocalArtifact, type Task } from '../../../../shared/types';
import { MOUSE_BACK_BUTTON, MOUSE_FORWARD_BUTTON, type ArtifactPickedElement, type ViewerFit, type ViewerInsets, type ViewerMark, type ViewerMarkPlaces, type ViewerPoint, type ViewerPressedTool, type ViewerRect, type ViewerTool, type ViewerToolKeys, type ViewerVersionRef, type ViewerViewState, type ViewerZoomKey } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { ArtifactViewerFrame, type ArtifactViewerHandle } from './ArtifactViewerFrame';
import { ArtifactsOverview } from './ArtifactsOverview';
import { ArtifactSourceIcon } from './ArtifactCard';
import { ArtifactAgentDrawer } from './ArtifactAgentDrawer';
import { DesignerDots, DesignerEdge } from './DesignerSign';
import { useDesignerState } from '../artifact-agent-state';
import { ArtifactNotesPanel } from './ArtifactNotesPanel';
import { ArtifactTimeline } from './ArtifactTimeline';
import { useArtifactTimeline } from './use-artifact-timeline';
import { ArtifactPictureMenu } from './ArtifactPictureMenu';
import { copyArtifactPicture, useArtifactPictureMenu, type ArtifactPictureTarget } from './use-artifact-picture-menu';
import { markBox } from '../../../../shared/artifacts/artifact-marks';
import { MarkNoteField } from './MarkNoteField';
import { saveMessageImage } from './message-image';
import { EMPTY_NOTES_DRAFT, MAX_VIEW_IMAGES, addImageNote, addNote, addStroke, canAddNote, clearPending, imageNumbers, imagesToSend, notesToSend, notePick, notesVersion, placePick, removeNote, updateNote, viewerMarks, withoutNotes, type ArtifactNotesDraft } from './artifact-notes-model';
import { escapeOwnedElsewhere } from '../../../utils/escape-ownership';
import { motionReduced } from '../../../utils/motion-reduced';
import { isAnyOverlayOpen } from '../../../utils/overlay-gate';
import { focusIsInTypingSurface } from '../../../utils/terminal-arrival-focus';
import { ArtifactPublishButton, usePublishButtonState } from './ArtifactPublishButton';
import { ArtifactNameMenu, ArtifactVersionMenu, type ArtifactDeleteRequest } from './ArtifactVersionMenu';
import { LinkOpeningView } from './LinkOpeningView';
import { ArtifactPill, FloatingRow, PillDivider } from './FloatingPill';
import { artifactBytes, buildingVersionOf, linkName, shownVersion, versionsBytes } from './artifacts-view-model';
import { latestVersion, neverCopied, shownPdf, versionRevision, versionsBefore } from '../../../../shared/artifacts/local-artifacts';
import { openInDefaultBrowser } from './open-in-default-browser';
import { ArtifactsIntroCard } from './ArtifactsIntroCard';
import { ZoomControl } from './ZoomControl';
import { AgentBackButton } from './AgentBackButton';
import { ArtifactToolbar } from './ArtifactToolbar';
import { ARTIFACT_TOOL_KEYS, ARTIFACT_ZOOM_KEYS, nextArtifactTool, readArtifactTool, storeArtifactTool } from './artifact-tool-choice';
import { effectiveCombo } from '../../../../shared/keybindings/keybindings';
import { IS_MAC } from '../../../utils/keybindings';
import { CANVAS_DOTS } from './canvas-dots';
import { reportRendererFailure } from '../../../utils/renderer-failure';

interface ArtifactsViewProps {
  task: Task;
  /** The task's own project, for every call: a retained window shows a task the board is not on. */
  projectId: string;
  /** The window is on screen. A hidden one drops the viewer and its poll. */
  showing: boolean;
  /** The window takes the keyboard's shortcuts: it is the focused one, with nothing over it. */
  ownsKeys: boolean;
  /** Put the view away and show the task's agent: the title bar's Artifacts toggle, shared so the two cannot differ. */
  onShowAgent: () => void;
  /** Close the task's own popped-out window, asking about unsaved edits first. Absent on the board, where Escape never closes the window. */
  onCloseWindow?: () => void;
  /** A person's toggle slides the view in or away (#1489 F1); anything else shows it flat. */
  motion?: ArtifactsViewMotion | null;
  /** The slide ended, or its fallback timer did. */
  onMotionEnd?: () => void;
}

export type ArtifactsViewMotion = 'enter' | 'exit';

const MOTION_CLASS: Record<ArtifactsViewMotion, string> = { enter: 'artifacts-view-in', exit: 'artifacts-view-out' };

/**
 * The keep-out band (#1489 C1): 62px at the top and 60px at the bottom. The insets are 38 and 52,
 * and fit adds the first board's header room (24) above the top one and 8px below the bottom one
 * (`fitRows`), so a fitted board, its title and its tab clear the floating controls.
 */
const VIEWER_INSETS: ViewerInsets = { top: 38, bottom: 52 };
/** A PDF is Chromium's own viewer, with its toolbar at the top: it fills the room between the floating controls. */
const PDF_INSETS: ViewerInsets = { top: 60, bottom: 64 };
/** While the Timeline is open the canvas ends above it, so it covers nothing. */
const TIMELINE_BOTTOM = 248;
/** The Timeline without its pictures, in a view too short for the whole panel and the pill above it. */
const SHORT_TIMELINE_BOTTOM = 141;
const SHORT_VIEW_PX = 300;
const NO_MARKS: ViewerMark[] = [];
const NO_SENDS: readonly ArtifactSendOnItsWay[] = [];
const NOTE_FIELD_CLEAR = { top: 56, bottom: 72 };
const HEADER_BUTTON_CLASS = 'flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs text-fg-tertiary transition-colors hover:bg-surface-hover hover:text-fg';

/**
 * The view's building state. Main ends it when the turn that read the send ends
 * (`applyBuildEnded`, `artifact-answer-turns.ts`); the view's own activity cannot
 * tell that turn from one that was running when the send arrived and never read
 * it (kangentic.com #188). The view ends it itself only once the session is gone.
 */
function useBuildingEnd(projectId: string, taskId: string) {
  const key = localArtifactsKey(projectId, taskId);
  const building = useLocalArtifactsStore((state) => state.building[key] ?? null);
  const sessionId = building?.sessionId ?? null;
  const sessionGone = useSessionStore((state) => {
    if (!sessionId) return false;
    const session = state.sessions.find((entry) => entry.id === sessionId);
    return !session || session.status === 'exited' || session.status === 'suspended';
  });
  useEffect(() => {
    if (building && sessionGone) useLocalArtifactsStore.getState().endBuilding(projectId, taskId);
  }, [building, projectId, sessionGone, taskId]);
  return building;
}

/**
 * A task's artifacts (#1370): the overview of every local page and canvas and
 * every linked artifact, or one local artifact in the canvas viewer with its
 * version menu. It covers the task window's body.
 */
export function ArtifactsView({ task, projectId, showing, ownsKeys, onShowAgent, onCloseWindow, motion = null, onMotionEnd }: ArtifactsViewProps) {
  const key = localArtifactsKey(projectId, task.id);
  const entry = useLocalArtifactsStore((state) => state.byKey[key]);
  const selectedId = useSessionStore((state) => state.artifactsSelected[task.id] ?? null);
  const savedPlace = useSessionStore((state) => state.artifactsPlace[task.id] ?? null);
  const setSelected = useSessionStore((state) => state.setArtifactsSelected);
  const setPlace = useSessionStore((state) => state.setArtifactsPlace);
  const select = useCallback((artifactId: string | null) => setSelected(task.id, artifactId), [setSelected, task.id]);
  const themeName = useConfigStore(shownTheme);
  const building = useBuildingEnd(projectId, task.id);
  const showIntro = useConfigStore((state) => !state.loading && !state.config.artifactsIntroSeen);
  const artifactAgent = useArtifactAgent(projectId, task);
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
  // One that holds only a page saved in place of its link's own has nothing to show: its card tries the link.
  const selected = artifacts && selectedId ? artifacts.find((artifact) => artifact.id === selectedId && !neverCopied(artifact)) ?? null : null;

  // A link being opened (#1470) shows in the artifact's place from the click on. Its copy only
  // records how it ended; opening what it saved is decided here, while the view still shows that
  // link, so one that ends after the person moved on changes nothing on screen.
  const setLink = useSessionStore((state) => state.setArtifactsLink);
  const linkUrl = useSessionStore((state) => state.artifactsLink[task.id] ?? null);
  const linkCopy = useLocalArtifactsStore((state) => (linkUrl ? state.linkCopies[artifactLinkCopyKey(projectId, task.id, linkUrl)] ?? null : null));
  const copiedId = linkCopy?.status === 'saved' ? linkCopy.artifactId : null;
  const copiedIsListed = copiedId !== null && (artifacts?.some((artifact) => artifact.id === copiedId) ?? false);
  // Over: the copy taken as its live page was left still can't be opened, or what it saved is already deleted.
  const linkIsOver = linkUrl !== null && (linkCopy === null
    || (linkCopy.status === 'unopened' && !linkCopy.showsLive)
    || (copiedId !== null && artifacts !== null && !copiedIsListed));
  useEffect(() => {
    if (copiedId !== null && copiedIsListed) select(copiedId);
    else if (linkIsOver) setLink(task.id, null);
  }, [copiedId, copiedIsListed, linkIsOver, select, setLink, task.id]);
  const openingLink = linkUrl !== null && linkCopy !== null && !linkIsOver ? { url: linkUrl, copy: linkCopy } : null;

  // The Design agent starts while the person looks, so a first message does not wait for it.
  // The lane and the worktree are deps because main skips a task in To Do, or one whose worktree is not made yet.
  const hasSelected = selected !== null;
  const designAgent = artifactAgent.designAgent;
  useEffect(() => {
    if (!showing || !hasSelected || !designAgent) return;
    void window.electronAPI.localArtifacts.warmAgent(task.id, projectId)
      .catch((error: unknown) => { reportRendererFailure('artifacts', 'warm_agent', error); });
  }, [showing, hasSelected, designAgent, projectId, task.id, task.swimlane_id, task.worktree_path]);

  // A selection that no longer exists (deleted here, by an agent, or in another
  // window) falls back to the overview once the list has answered.
  useEffect(() => {
    if (artifacts && selectedId && !selected) select(null);
  }, [artifacts, selectedId, selected, select]);

  // The artifact last gone back from, which the mouse's forward button opens again.
  const [leftId, setLeftId] = useState<string | null>(null);
  const goBack = useCallback(() => {
    if (selectedId) setLeftId(selectedId);
    select(null);
  }, [select, selectedId]);

  const agentButton = <AgentBackButton taskId={task.id} onShowAgent={onShowAgent} />;
  const designerWorking = useDesignerState(projectId, task.id) === 'working';
  // Mounted only on screen, so a window shown again has the sign at once, and a hidden one moves nothing.
  const designerEdge = showing ? <DesignerEdge working={designerWorking} /> : null;
  const designerDots = showing ? <DesignerDots working={designerWorking} /> : null;

  return (
    <div
      className={`absolute inset-0 z-10 flex flex-col bg-surface ${motion ? MOTION_CLASS[motion] : ''}`}
      style={CANVAS_DOTS}
      data-testid="artifacts-view"
      data-motion={motion ?? undefined}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && motion) onMotionEnd?.();
      }}
      onMouseUp={(event) => {
        // The mouse's back button over the pills or the notes goes back to the overview,
        // as the canvas does, and its forward button there returns to the artifact just left.
        // A portaled dialog or menu is in this tree but not this element.
        if (event.button !== MOUSE_BACK_BUTTON && event.button !== MOUSE_FORWARD_BUTTON) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        if (event.button === MOUSE_BACK_BUTTON) {
          if (selected || openingLink) goBack();
        } else if (!selected && !openingLink && artifacts?.some((artifact) => artifact.id === leftId)) {
          select(leftId);
        }
      }}
    >
      {openingLink ? (
        <LinkOpeningView
          key={openingLink.url}
          projectId={projectId}
          taskId={task.id}
          url={openingLink.url}
          name={linkName(openingLink.url, task.artifacts ?? [], artifacts ?? [])}
          copy={openingLink.copy}
          onBack={goBack}
          agentButton={agentButton}
          designerDots={designerDots}
          designerEdge={designerEdge}
        />
      ) : selected ? (
        <ArtifactDetail
          key={selected.id}
          task={task}
          projectId={projectId}
          artifact={selected}
          showing={showing}
          ownsKeys={ownsKeys}
          themeName={themeName}
          building={building && building.artifactId === selected.id ? building : null}
          initialView={savedPlace && savedPlace.artifactId === selected.id ? { x: savedPlace.x, y: savedPlace.y, zoom: savedPlace.zoom, ...(savedPlace.fit ? { fit: savedPlace.fit } : {}), ...(savedPlace.fitBoard ? { fitBoard: savedPlace.fitBoard } : {}), ...(savedPlace.restBoard ? { restBoard: savedPlace.restBoard } : {}) } : null}
          onView={(view) => setPlace(task.id, { artifactId: selected.id, ...view })}
          onBack={goBack}
          agent={artifactAgent}
          agentButton={agentButton}
          onShowAgent={onShowAgent}
          onCloseWindow={onCloseWindow}
          designerWorking={designerWorking}
          designerEdge={designerEdge}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ArtifactsOverview
            task={task}
            projectId={projectId}
            showing={showing}
            ownsKeys={ownsKeys}
            artifacts={artifacts}
            failed={entry?.failed ?? false}
            onOpen={select}
            designerDots={designerDots}
          />
          {designerEdge}
          {/* The overview has no pills of its own; the way back to the agent stays on screen. */}
          <FloatingRow left={null} right={agentButton} />
        </div>
      )}
      <ArtifactAgentDrawer
        projectId={projectId}
        taskId={task.id}
        designAgent={artifactAgent.designAgent}
        taskAgent={artifactAgent.taskAgent}
      />
      {showIntro && showing && <ArtifactsIntroCard onDismiss={dismissIntro} />}
    </div>
  );
}

interface ArtifactDetailProps {
  task: Task;
  projectId: string;
  artifact: LocalArtifact;
  showing: boolean;
  ownsKeys: boolean;
  themeName: ReturnType<typeof shownTheme>;
  building: { latestAtSend: number | null; sessionId: string } | null;
  initialView: ViewerViewState | null;
  onView: (view: ViewerViewState) => void;
  onBack: () => void;
  /** Who takes the notes. With no one, the view is for looking: no marks, no Edit, no field. */
  agent: ArtifactAgent;
  /** The way back to the task's agent, leading the top-right pill. */
  agentButton: ReactNode;
  /** The same way back, for the shortcut the canvas passes on. */
  onShowAgent: () => void;
  /** Close the popped-out window, for an Escape on the canvas with nothing left to undo. */
  onCloseWindow?: () => void;
  designerWorking: boolean;
  /** The sign that the Designer works, around the canvas. */
  designerEdge: ReactNode;
}

function ArtifactDetail({ task, projectId, artifact, showing, ownsKeys, themeName, building, initialView, onView, onBack, agent, agentButton, onShowAgent, onCloseWindow, designerWorking, designerEdge }: ArtifactDetailProps) {
  const { t } = useLingui();
  const [picked, setPicked] = useState<ViewerVersionRef | null>(null);
  // The task header's pop-out opens on this version too.
  useEffect(() => {
    const { setArtifactsPicked } = useSessionStore.getState();
    setArtifactsPicked(task.id, { artifactId: artifact.id, version: picked });
    return () => setArtifactsPicked(task.id, null);
  }, [task.id, artifact.id, picked]);
  // A version an agent asked to show (kangentic_artifact_open), taken once this artifact is up.
  const showRequest = useSessionStore((state) => state.artifactsShowVersion[task.id] ?? null);
  const takeShowRequest = useSessionStore((state) => state.setArtifactsShowVersion);
  useEffect(() => {
    if (!showRequest || showRequest.artifactId !== artifact.id) return;
    const { version } = showRequest;
    const held = version === null || (version === 'original' ? artifact.original !== null : artifact.versions.some((entry) => entry.number === version));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- an ask from outside the view, taken once
    if (held) setPicked(version);
    takeShowRequest(task.id, null);
  }, [showRequest, artifact, task.id, takeShowRequest]);
  const [pendingDelete, setPendingDelete] = useState<ArtifactDeleteRequest | null>(null);
  const shown = shownVersion(artifact, picked);
  // A build saves over its version until its turn ends (#1370 [47]); each save is a new revision.
  const shownSavedAt = shown === 'original' ? null : artifact.versions.find((entry) => entry.number === shown)?.savedAt ?? null;
  const shownRevision = shownSavedAt ? versionRevision(shownSavedAt) : null;
  const hasAgent = agent.available;
  // Draw, Select or neither, kept as the person last left it.
  const [tool, setTool] = useState(readArtifactTool);
  // The newest choice, for two presses the canvas passes on before one render.
  const toolRef = useRef(tool);
  const chooseTool = useCallback((next: ViewerTool) => {
    toolRef.current = next;
    setTool(next);
    storeArtifactTool(next);
  }, []);
  const latest = latestVersion(artifact);
  // Until the canvas says where it opened, no number shows and neither fit is lit.
  const [zoom, setZoom] = useState<number | null>(initialView?.zoom ?? null);
  const [fit, setFit] = useState<ViewerFit | null>(initialView?.fit ?? null);

  const timeline = useArtifactTimeline(artifact, shown, setPicked);
  // A right-click on a selection copies that part of its board, and a board's Copy the whole
  // board, of the version on the canvas (#1370 [80]).
  const pictureMenu = useArtifactPictureMenu(projectId, task.id);
  const timelineStop = timeline.open ? timeline.stops[timeline.index]?.version ?? null : null;
  // The saved picture of the version the slider is on, until its page is asked for.
  const timelinePicture = useLocalArtifactsStore((state) => (
    timelineStop !== null && timelineStop !== shown ? state.stills[artifactStillKey(projectId, artifact, timelineStop)]?.dataUrl ?? null : null
  ));

  // Whether the Timeline has to leave its pictures out: a tall terminal or a small window.
  const detailRef = useRef<HTMLDivElement>(null);
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const detail = detailRef.current;
    if (!detail) return;
    const measure = () => {
      // A hidden window has no height to judge by.
      if (detail.clientHeight > 0) setShort(detail.clientHeight < SHORT_VIEW_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(detail);
    return () => observer.disconnect();
  }, []);

  // A new save is the version shown, so an agent answering notes shows its answer, and the canvas
  // keeps its place. It waits at the end of an open Timeline instead, which says where the view is.
  const lastLatestRef = useRef(latest);
  const timelineOpen = timeline.open;
  useEffect(() => {
    if (!timelineOpen && latest !== null && (lastLatestRef.current === null || latest > lastLatestRef.current)) setPicked(null);
    lastLatestRef.current = latest;
  }, [latest, timelineOpen]);

  // Leaving a link's live site copies the Original again, until v1 freezes it (#1370 [41]). One
  // an agent captured is frozen from the start.
  const artifactId = artifact.id;
  const taskId = task.id;
  const originalFrozen = artifact.versions.length > 0 || artifact.original?.captured === true;
  const onLiveLinkClosed = useCallback(() => {
    if (originalFrozen) return;
    void useLocalArtifactsStore.getState().retakeOriginal(projectId, taskId, artifactId);
  }, [originalFrozen, projectId, taskId, artifactId]);

  // The notes written on this artifact and not yet sent, kept per task in the view state [27].
  const savedDraft = useSessionStore((state) => state.artifactsNotes[taskId]?.[artifactId]) ?? EMPTY_NOTES_DRAFT;
  // What the view shows leaves out the notes on their way. They stay in the saved draft until
  // the agent has them, so a send that fails brings them back and a quit loses none.
  const sendKey = artifactSendKey(projectId, taskId, artifactId);
  const sends = useLocalArtifactsStore((state) => state.sends[sendKey]) ?? NO_SENDS;
  const draft = useMemo(() => withoutNotes(savedDraft, sends.flatMap((send) => send.noteIds)), [savedDraft, sends]);
  // Read from the store, not this render, so a second press before the next render never sends a note twice.
  const sendsNow = () => useLocalArtifactsStore.getState().sends[sendKey] ?? NO_SENDS;
  const notYetSent = (full: ArtifactNotesDraft) => withoutNotes(full, sendsNow().flatMap((send) => send.noteIds));
  const setDraft = useCallback((next: ArtifactNotesDraft) => {
    useSessionStore.getState().setArtifactNotes(taskId, artifactId, next);
  }, [taskId, artifactId]);
  const currentDraft = useCallback(
    () => useSessionStore.getState().artifactsNotes[taskId]?.[artifactId] ?? EMPTY_NOTES_DRAFT,
    [taskId, artifactId],
  );
  const viewerRef = useRef<ArtifactViewerHandle | null>(null);
  // A send's marks stay drawn until the picture that goes with it is taken.
  const pictured = sends.find((send) => send.picturing)?.picturing ?? null;
  const marks = useMemo(() => (shown === null ? [] : viewerMarks(pictured ?? draft, shown)), [draft, pictured, shown]);
  const pictureTarget = (board: number, crop?: ViewerRect): ArtifactPictureTarget | null => {
    if (shown === null) return null;
    const artifactName = artifact.name;
    const versionLabel = shown === 'original' ? t`Original` : `v${shown}`;
    return { artifactId: artifact.id, version: shown, board, label: t`${artifactName} ${versionLabel}`, ...(crop ? { crop } : {}) };
  };
  const onBoardMenu = (board: number, markNumber: number, x: number, y: number) => {
    const mark = marks.find((entry) => entry.board === board && entry.number === markNumber);
    const crop = mark ? markBox(mark) : null;
    const target = crop ? pictureTarget(board, crop) : null;
    if (target) pictureMenu.open(x, y, target);
  };
  const onCopyBoard = (board: number) => {
    const target = pictureTarget(board);
    if (target) void copyArtifactPicture(projectId, task.id, target);
  };
  // Where the marks are on the canvas, for the note field beside one. None while it moves.
  const [places, setPlaces] = useState<ViewerMarkPlaces | null>(null);
  const [moving, setMoving] = useState(false);
  // The text at the waiting mark, the note its mark reopened, and the message: each its own field.
  // Kept as it is typed: a move closes the view whatever is being typed (#1458), and a quit does too.
  const [keptText] = useState(() => useSessionStore.getState().artifactsTyped[taskId]?.[artifactId]);
  const [markText, setMarkTextState] = useState(keptText?.markText ?? '');
  // The newest text at the waiting mark, as `toolRef` is the newest tool.
  const markTextRef = useRef(markText);
  const setMarkText = useCallback((next: string) => {
    markTextRef.current = next;
    setMarkTextState(next);
  }, []);
  const [editing, setEditing] = useState(keptText?.editing ?? null);
  const [markCount, setMarkCount] = useState(0);
  const [message, setMessage] = useState(keptText?.message ?? '');
  useEffect(() => {
    useSessionStore.getState().setArtifactsTyped(taskId, artifactId, { message, markText, editing }, projectId);
  }, [taskId, artifactId, projectId, message, markText, editing]);
  /** The element the newest pick added to the waiting mark, which a double click takes back. */
  const lastAddedPickRef = useRef<{ board: number; selector: string; before: ArtifactNotesDraft } | null>(null);

  /** The draft with what is typed at the marks kept: a rewritten note, and the waiting mark's note. */
  const draftWithTyped = (): ArtifactNotesDraft => {
    let next = currentDraft();
    if (editing) next = updateNote(next, editing.noteId, editing.text);
    if (shown !== null && next.pending && canAddNote(next, markText)) next = addNote(next, markText, shown, crypto.randomUUID());
    return next;
  };
  /** Close whatever field is open at a mark, keeping what was typed in it. */
  const keepTyped = (): ArtifactNotesDraft => {
    const next = draftWithTyped();
    setEditing(null);
    if (!next.pending) setMarkText('');
    return next;
  };
  // A mark on the waiting mark's board joins its note; one anywhere else starts the next.
  const draftForMark = (board: number): ArtifactNotesDraft => {
    const pending = currentDraft().pending;
    if (editing || (pending && pending.board !== board)) return keepTyped();
    return currentDraft();
  };
  const onStroke = (board: number, boardTitle: string, points: ViewerPoint[], boardSize: ArtifactBoardSize) => {
    setDraft(addStroke(draftForMark(board), board, boardTitle, points, boardSize));
    setMarkCount((count) => count + 1);
  };
  /** Place a click's or a box's pick. One nested in a note's mark joins that note, so a note typed at the waiting mark is kept first. */
  const placeOnBoard = (board: number, boardTitle: string, element: ArtifactPickedElement): ArtifactNotesDraft | null => {
    if (shown === null) return null;
    const base = draftForMark(board);
    let next = placePick(base, board, boardTitle, notePick(element), shown);
    if (base.pending && !next.pending && markText.trim() !== '') next = placePick(keepTyped(), board, boardTitle, notePick(element), shown);
    if (!next.pending) setMarkText('');
    setDraft(next);
    setMarkCount((count) => count + 1);
    return base;
  };
  const onPick = (board: number, boardTitle: string, element: ArtifactPickedElement) => {
    const before = placeOnBoard(board, boardTitle, element);
    // A double click may take this pick back, by putting the draft back as it was.
    lastAddedPickRef.current = before ? { board, selector: element.selector, before } : null;
  };
  const onBox = (board: number, boardTitle: string, element: ArtifactPickedElement) => {
    lastAddedPickRef.current = null;
    placeOnBoard(board, boardTitle, element);
  };
  // A double click makes the board live, so its first click's pick is taken back.
  const onPickWithdrawn = (board: number, selector: string) => {
    const added = lastAddedPickRef.current;
    lastAddedPickRef.current = null;
    if (added?.board !== board || added.selector !== selector) return;
    if (!added.before.pending) setMarkText('');
    setDraft(added.before);
  };
  // A click that picks nothing drops the waiting mark, as Escape does, unless a note was typed at it.
  const onPickMissed = () => {
    const pending = currentDraft().pending;
    if (!pending || editing || markText.trim() !== '') return;
    setMarkText('');
    setDraft(clearPending(currentDraft()));
    viewerRef.current?.focus();
  };
  // Turning a tool off, or swapping it for the other, drops a waiting mark with nothing typed at
  // it, as a missed click does, so its empty field never stays asking for a note (#1508).
  const switchTool = (next: ViewerTool) => {
    if (next !== toolRef.current && currentDraft().pending && !editing && markTextRef.current.trim() === '') {
      setMarkText('');
      setDraft(clearPending(currentDraft()));
    }
    chooseTool(next);
  };
  const onMark = (number: number) => {
    const next = clearPending(keepTyped());
    setMarkText('');
    setDraft(next);
    const note = notYetSent(next).notes[number - 1];
    if (note) setEditing({ noteId: note.id, text: note.text });
    setMarkCount((count) => count + 1);
  };
  const onPlaces = useCallback((next: ViewerMarkPlaces) => {
    setPlaces(next);
    setMoving(false);
  }, []);

  const sending = sends.length > 0;
  const sendable = hasAgent
    && (draft.notes.length > 0 || canAddNote(draft, message) || (draft.pending !== null && canAddNote(draft, markText)));

  // Each send takes its picture before the next one goes, so they reach the agent in order.
  const lastPictureRef = useRef<Promise<unknown>>(Promise.resolve());

  // A sent message shows in the agent's bar, so it gets no toast of its own. An image that could not
  // go with it does, and so does a message kept for an agent that is not running, which shows nowhere.
  const reportSendOutcome = (result: ArtifactSendResult) => {
    const imagesLeft = result.imagesNotSent?.length ?? 0;
    if (result.outcome !== 'held') {
      if (imagesLeft === 0) return;
      useToastStore.getState().addToast({
        title: plural(imagesLeft, { one: "Couldn't send # image", other: "Couldn't send # images" }),
        message: t`Still in the message box to send again.`,
        variant: 'warning',
      });
      return;
    }
    useToastStore.getState().addToast({
      title: t`Held for the next agent`,
      message: imagesLeft > 0 ? t`Your images wait in the message box until an agent runs.` : t`This task's next agent gets your message first.`,
      variant: 'info',
    });
  };
  /** The notes a send took: an image it could not carry stays in the box. */
  const idsTaken = (outgoing: ArtifactNotesDraft, result: ArtifactSendResult): string[] => {
    const left = new Set(result.imagesNotSent ?? []);
    const numbers = imageNumbers(outgoing.notes);
    return outgoing.notes.filter((note) => !left.has(numbers.get(note.id) ?? 0)).map((note) => note.id);
  };
  const onImages = async (files: File[]) => {
    if (shown === null) return;
    let missed = 0;
    for (const file of files) {
      const image = await saveMessageImage(file);
      const before = currentDraft();
      const after = image ? addImageNote(before, image, shown, crypto.randomUUID()) : before;
      if (after === before) missed += 1;
      else setDraft(after);
    }
    if (missed === 0) return;
    useToastStore.getState().addToast({
      title: plural(missed, { one: "Couldn't add # image", other: "Couldn't add # images" }),
      message: t`A message takes up to ${MAX_VIEW_IMAGES} images that can be read.`,
      variant: 'warning',
    });
  };

  /** Send these notes in the background. The view has already let go of them. */
  const sendNotes = async (outgoing: ArtifactNotesDraft, shownAtSend: ViewerVersionRef): Promise<void> => {
    const store = useLocalArtifactsStore.getState();
    const version = notesVersion(outgoing, shownAtSend);
    // Notes on the Original before any version are the first change of v1 [30].
    const kind = latest === null ? 'edit' : 'notes';
    const sendId = crypto.randomUUID();
    const noteIds = outgoing.notes.map((note) => note.id);
    // The picture shows the marks only while the notes' own version is on screen, and while no
    // earlier send's are still drawn for theirs.
    const canvas = version === shownAtSend && !sendsNow().some((send) => send.picturing) ? viewerRef.current : null;
    store.beginSend(sendKey, { id: sendId, noteIds, picturing: canvas ? outgoing : null });
    const picture = canvas ? canvas.capture().finally(() => store.endSendPicture(sendKey, sendId)) : Promise.resolve(null);
    const pictures = Promise.all([lastPictureRef.current, picture]);
    lastPictureRef.current = pictures;
    try {
      const [, capture] = await pictures;
      const input: ArtifactSendInput = {
        kind,
        artifactId: artifact.id,
        version,
        notes: notesToSend(outgoing),
        images: imagesToSend(outgoing),
        ...(capture ? { capturePngBase64: capture } : {}),
      };
      const result = await store.send(projectId, task.id, input);
      reportSendOutcome(result);
      setDraft(withoutNotes(currentDraft(), idsTaken(outgoing, result)));
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the notes come back for another try.
      useToastStore.getState().addToast({ title: t`Couldn't send the notes`, ...ipcFailureToastFields(error), variant: 'error' });
    } finally {
      store.endSend(sendKey, sendId);
    }
  };

  // A send waits on nothing the person can see: the fields close and clear at once, and the
  // next note can be written while this one is on its way.
  const sendAll = () => {
    if (!sendable || shown === null) return;
    let complete = draftWithTyped();
    // The message is a note with no mark, or the note of a mark nothing was typed at.
    if (canAddNote(complete, message)) complete = addNote(complete, message, shown, crypto.randomUUID());
    complete = clearPending(complete);
    const outgoing = notYetSent(complete);
    if (outgoing.notes.length === 0) return;
    const markFieldOpen = editing !== null || draft.pending !== null;
    setDraft(complete);
    setMessage('');
    setMarkText('');
    setEditing(null);
    void sendNotes(outgoing, shown);
    if (markFieldOpen) viewerRef.current?.focus();
  };
  // Ctrl+Enter sends from anywhere in the view. The note fields take it themselves, the
  // canvas passes its own on (`onSend`), and a terminal, a menu or a dialog keeps it.
  useKeybinding('artifacts.sendNotes', sendAll, {
    enabled: showing && ownsKeys && !timelineOpen,
    when: (event) => event instanceof KeyboardEvent && !event.repeat && !escapeOwnedElsewhere(event) && !isAnyOverlayOpen(),
  });

  const edit = async () => {
    const store = useLocalArtifactsStore.getState();
    const sendId = crypto.randomUUID();
    store.beginSend(sendKey, { id: sendId, noteIds: [], picturing: null });
    try {
      reportSendOutcome(await store.send(projectId, task.id, { kind: 'edit', artifactId: artifact.id, version: 'original', notes: [] }));
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the toast says why it failed.
      useToastStore.getState().addToast({ title: t`Couldn't start the edit`, ...ipcFailureToastFields(error), variant: 'error' });
    } finally {
      store.endSend(sendKey, sendId);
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
        // Its typed text goes with it. The store too: the view can unmount before it renders again.
        setMessage('');
        setMarkText('');
        setEditing(null);
        useSessionStore.getState().setArtifactsTyped(task.id, artifact.id, { message: '', markText: '', editing: null }, projectId);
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
  const editButton = hasAgent && latest === null && artifact.original && !building && !sending ? (
    <button type="button" onClick={() => void edit()} className={HEADER_BUTTON_CLASS} data-testid="artifacts-view-edit">
      <PencilSparkles size={14} aria-hidden="true" />
      <Trans>Edit</Trans>
    </button>
  ) : null;

  // v1 draws itself beside what it is drawn from, until its turn ends [33].
  const besideOriginal = building !== null && building.latestAtSend === null && typeof shown === 'number'
    && artifact.original !== null && artifact.original.kind !== 'pdf';
  const pdf = shownPdf(artifact, shown);
  const pdfShowing = pdf !== null;
  // Looking through versions, nothing is marked or sent.
  const takesNotes = hasAgent && !timelineOpen;

  // 1 and 2 work the toolbar while the canvas is up and nothing takes text (#1370 [82]). The
  // canvas is a page of its own, so it passes on the combos it is sent, which follow a rebind.
  const toolsUsable = showing && takesNotes && !pdfShowing;
  const toolsUp = toolsUsable && ownsKeys;
  const pressTool = (pressed: ViewerPressedTool) => switchTool(nextArtifactTool(toolRef.current, pressed));
  const canvasKeyFree = (event: KeyboardEvent | PointerEvent) =>
    event instanceof KeyboardEvent && !event.repeat && !escapeOwnedElsewhere(event) && !isAnyOverlayOpen();
  // Escape turns the lit tool off, as its hotkey does (#1539). A note typed at the waiting mark goes
  // first, on a press of its own, and its mark and the tool stay. Answers whether it did either. It
  // never asks `ownsKeys`: a click on the canvas does not focus its task window, and the app's own
  // listener below is up only in the window that owns the keys.
  const escapeTool = (): boolean => {
    if (!toolsUsable || toolRef.current === 'none') return false;
    if (currentDraft().pending && !editing && markTextRef.current.trim() !== '') {
      setMarkText('');
    } else {
      switchTool('none');
    }
    return true;
  };
  const undoOnCanvas = (): boolean => escapeTool() || (viewerRef.current?.leaveLive() ?? false);
  // Escape pressed on the canvas, which the app's own listeners never hear. A live board's page can
  // forge its own, so one never reaches past a field that has the keyboard and never closes the window.
  const onCanvasEscape = (fromBoard: boolean) => {
    if (fromBoard && focusIsInTypingSurface()) return;
    if (isAnyOverlayOpen() || document.querySelector('[data-dismissable-layer]')) {
      // A press on the canvas leaves an open menu up. Its own Escape closes it first.
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return;
    }
    if (!undoOnCanvas() && !fromBoard) onCloseWindow?.();
  };
  // Escape pressed in the app, after a click on the toolbar say. It is the in-gesture shape in
  // keybindings-registry.md: capture phase, so the press that turns a tool off does not also close a
  // popped-out window. With nothing to undo the key goes on.
  const undoOnCanvasRef = useRef(undoOnCanvas);
  useEffect(() => { undoOnCanvasRef.current = undoOnCanvas; });
  const escapeUp = showing && ownsKeys && !timelineOpen;
  useEffect(() => {
    if (!escapeUp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || escapeOwnedElsewhere(event) || isAnyOverlayOpen()) return;
      // Held down, it is one press. It never runs on to the next thing.
      if (!event.repeat && !undoOnCanvasRef.current()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [escapeUp]);
  const toolKeyOptions = { enabled: toolsUp, when: canvasKeyFree };
  useKeybinding(ARTIFACT_TOOL_KEYS.draw, () => pressTool('draw'), toolKeyOptions);
  useKeybinding(ARTIFACT_TOOL_KEYS.select, () => pressTool('select'), toolKeyOptions);
  // 3, 4 and 5 work the zoom control (#1523 F1) wherever it shows: the Timeline open, or no agent, too.
  const zoomKeysUp = showing && ownsKeys && !pdfShowing;
  // What a press on that part of the control does, which turns a lit fit off.
  const pressZoom = (pressed: ViewerZoomKey) => {
    if (pressed === 'reset' || fit === pressed) viewerRef.current?.reset();
    else if (pressed === 'width') viewerRef.current?.fitWidth();
    else viewerRef.current?.fitView();
  };
  const zoomKeyOptions = { enabled: zoomKeysUp, when: canvasKeyFree };
  useKeybinding(ARTIFACT_ZOOM_KEYS.reset, () => pressZoom('reset'), zoomKeyOptions);
  // Ctrl+0 too, as on the overview and inside the canvas page.
  useKeybinding('browser.zoomReset', () => pressZoom('reset'), zoomKeyOptions);
  useKeybinding(ARTIFACT_ZOOM_KEYS.width, () => pressZoom('width'), zoomKeyOptions);
  useKeybinding(ARTIFACT_ZOOM_KEYS.view, () => pressZoom('view'), zoomKeyOptions);
  const hotkeyOverrides = useConfigStore((state) => state.globalConfig.hotkeyOverrides);
  // The view's own toggle works whenever the window has the keyboard, tools or not (#1489 E1).
  const toggleKeysUp = showing && ownsKeys;
  const toolKeys = useMemo<ViewerToolKeys>(() => ({
    combos: toolsUp ? {
      draw: effectiveCombo(ARTIFACT_TOOL_KEYS.draw, hotkeyOverrides),
      select: effectiveCombo(ARTIFACT_TOOL_KEYS.select, hotkeyOverrides),
    } : {},
    zoom: zoomKeysUp ? {
      reset: effectiveCombo(ARTIFACT_ZOOM_KEYS.reset, hotkeyOverrides),
      width: effectiveCombo(ARTIFACT_ZOOM_KEYS.width, hotkeyOverrides),
      view: effectiveCombo(ARTIFACT_ZOOM_KEYS.view, hotkeyOverrides),
    } : {},
    toggleView: toggleKeysUp ? effectiveCombo('taskDetail.toggleArtifacts', hotkeyOverrides) || undefined : undefined,
    isMac: IS_MAC,
  }), [toolsUp, zoomKeysUp, toggleKeysUp, hotkeyOverrides]);
  // Play hands the page its input, so a lit tool goes off with it (#1489); lighting one again
  // marks the playing page where it is.
  const onLiveChange = (board: number | null) => {
    if (board !== null && tool !== 'none') switchTool('none');
  };
  const insets = useMemo(() => {
    const closed = pdfShowing ? PDF_INSETS : VIEWER_INSETS;
    return timelineOpen ? { top: closed.top, bottom: short ? SHORT_TIMELINE_BOTTOM : TIMELINE_BOTTOM } : closed;
  }, [pdfShowing, timelineOpen, short]);
  const editingNumber = editing ? draft.notes.findIndex((note) => note.id === editing.noteId) + 1 : 0;

  const pill = (
    <ArtifactPill onBack={onBack}>
      <ArtifactNameMenu
        name={artifact.name}
        icon={<ArtifactSourceIcon url={artifact.original?.url ?? null} />}
        onOpenInBrowser={() => void openInDefaultBrowser(projectId, task.id, artifact, t`Couldn't open the artifact`, shown ?? undefined)}
        onDelete={() => setPendingDelete({ kind: 'artifact' })}
        confirming={pendingDelete?.kind === 'artifact'}
      />
      {(editButton || artifact.versions.length > 0 || buildingVersion !== null) && <PillDivider />}
      {editButton}
      {(artifact.versions.length > 0 || buildingVersion !== null) && (
        <ArtifactVersionMenu
          artifact={artifact}
          shown={shown}
          onPick={(version) => {
            const stop = timeline.stops.findIndex((entry) => entry.version === version);
            if (timelineOpen && stop !== -1) timeline.stepTo(stop);
            else setPicked(version);
          }}
          onDelete={setPendingDelete}
          confirming={pendingDelete !== null && pendingDelete.kind !== 'artifact'}
          building={buildingVersion}
        />
      )}
    </ArtifactPill>
  );

  const publishState = usePublishButtonState(projectId, task.id, artifact, shown);
  const timelineButton = artifact.versions.length > 0 ? (
    <button
      type="button"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        // The field it stands in for would keep the arrow keys.
        if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
        timeline.toggle();
      }}
      aria-pressed={timelineOpen}
      className={`flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs transition-colors ${
        timelineOpen ? 'bg-surface-hover text-fg' : 'text-fg-tertiary hover:bg-surface-hover/50 hover:text-fg'
      }`}
      data-testid="artifacts-view-timeline"
    >
      <GalleryThumbnails size={14} aria-hidden="true" />
      <Trans>Timeline</Trans>
    </button>
  ) : null;

  const publishButton = publishState ? (
    <ArtifactPublishButton projectId={projectId} taskId={task.id} artifact={artifact} shown={shown} state={publishState} />
  ) : null;

  const noteFieldProps = { moving, clear: NOTE_FIELD_CLEAR, focusKey: markCount, onSendAll: sendAll };

  return (
    <div ref={detailRef} className="@container relative flex min-h-0 flex-1 flex-col" data-artifact-detail>
      {designerEdge}
      <FloatingRow
        left={pill}
        right={(
          <>
            {agentButton}
            {timelineButton && <PillDivider />}
            {timelineButton}
            {publishButton && <PillDivider />}
            {publishButton}
          </>
        )}
      />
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
          pdf={pdf}
          theme={THEME_BASES[themeName]}
          themeName={themeName}
          besideOriginal={besideOriginal}
          designerWorking={designerWorking}
          insets={insets}
          // The place the canvas last came to rest at. The frame reads it once, as it mounts, so a
          // window shown again opens where the user left it and a later save of the place re-shows nothing.
          initialView={initialView}
          onView={(next) => {
            setZoom(next.zoom);
            setFit(next.fit ?? null);
            onView(next);
          }}
          liveLinkUrl={artifact.original?.url ?? null}
          originalSavedAt={artifact.original?.savedAt ?? null}
          onLiveLinkClosed={onLiveLinkClosed}
          marks={timelineOpen ? NO_MARKS : marks}
          marking={hasAgent}
          tool={tool}
          viewOnly={timelineOpen}
          picture={timelinePicture}
          onViewClick={timeline.keep}
          onViewKey={timeline.onKey}
          onStroke={onStroke}
          onPick={onPick}
          onPickMissed={onPickMissed}
          onPickWithdrawn={onPickWithdrawn}
          onMark={onMark}
          onMoving={() => setMoving(true)}
          onPlaces={onPlaces}
          onBack={onBack}
          onSend={timelineOpen ? undefined : sendAll}
          onBoardMenu={onBoardMenu}
          onCopyBoard={onCopyBoard}
          onBox={onBox}
          onToolKey={pressTool}
          onEscape={onCanvasEscape}
          onZoomKey={pressZoom}
          toolKeys={toolKeys}
          onLiveChange={onLiveChange}
          onToggleView={onShowAgent}
          onBoardMenuDismiss={pictureMenu.close}
          handleRef={viewerRef}
        />
      ) : (
        <div className="flex-1" />
      )}
      {pictureMenu.menu && <ArtifactPictureMenu menu={pictureMenu.menu} onCopy={pictureMenu.copy} onClose={pictureMenu.close} />}
      {/* The field at a new mark and the one editing a note share where they sit and what sends. */}
      {showing && takesNotes && places && draft.pending && !editing && (
        <MarkNoteField
          {...noteFieldProps}
          places={places}
          number={draft.notes.length + 1}
          pending
          text={markText}
          onText={setMarkText}
          onSubmit={() => {
            if (!canAddNote(draft, markText)) return;
            setDraft(keepTyped());
            viewerRef.current?.focus();
          }}
          onCancel={() => {
            setMarkText('');
            setDraft(clearPending(currentDraft()));
            viewerRef.current?.focus();
          }}
        />
      )}
      {showing && takesNotes && places && editing && editingNumber > 0 && (
        <MarkNoteField
          {...noteFieldProps}
          places={places}
          number={editingNumber}
          pending={false}
          text={editing.text}
          onText={(text) => setEditing({ ...editing, text })}
          onSubmit={() => {
            if (editing.text.trim() === '') return;
            setDraft(keepTyped());
            viewerRef.current?.focus();
          }}
          onCancel={() => {
            setEditing(null);
            viewerRef.current?.focus();
          }}
        />
      )}
      {shown !== null && (
        <div
          className={`pointer-events-none absolute inset-x-3 bottom-3 z-20 grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-2 ${
            timelineOpen ? '@[900px]:grid-cols-[1fr_minmax(0,632px)_1fr]' : '@[820px]:grid-cols-[1fr_minmax(0,560px)_1fr]'
          }`}
        >
          {takesNotes && !pdfShowing ? <ArtifactToolbar tool={tool} onTool={switchTool} /> : <span />}
          {timelineOpen && <ArtifactTimeline projectId={projectId} artifact={artifact} timeline={timeline} ownsKeys={showing && ownsKeys} short={short} />}
          {/* Kept while the Timeline stands in its place, with what is typed in it. */}
          <div className={timelineOpen ? 'hidden' : 'contents'}>
            {hasAgent ? (
              <ArtifactNotesPanel
                artifactName={artifact.name}
                notes={draft.notes}
                shown={shown}
                text={message}
                onText={setMessage}
                onImages={(files) => void onImages(files)}
                toDesignAgent={agent.designAgent !== null}
                designerWorking={designerWorking}
                sending={sending}
                sendable={sendable}
                onRemove={(noteId) => {
                  setDraft(removeNote(currentDraft(), noteId));
                  // The row took the focus with it, and Enter on the canvas sends the rest.
                  viewerRef.current?.focus();
                }}
                onGlide={(number) => viewerRef.current?.glideTo(number, motionReduced())}
                onSend={sendAll}
              />
            ) : <ArtifactNoAgentRow />}
          </div>
          {pdfShowing ? <span /> : (
            <ZoomControl
              zoom={zoom}
              fit={fit}
              onReset={() => viewerRef.current?.reset()}
              onFitWidth={() => viewerRef.current?.fitWidth()}
              onFitView={() => viewerRef.current?.fitView()}
            />
          )}
        </div>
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
    </div>
  );
}
