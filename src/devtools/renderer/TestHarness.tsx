/**
 * Preview/dev-only test harness: a small floating toolbar for quickly seeding
 * board state while iterating on a feature. The preview board starts empty on
 * every `/preview` launch, so this is the fast path to "give me tasks to test
 * with" without hand-filling the New Task dialog each time.
 *
 * Dev-only: rendered behind `{__KANGENTIC_DEV__ && <TestHarness />}` in App.tsx,
 * so production builds drop both the import and this module via dead-code
 * elimination + Vite tree-shaking (mirrors DevtoolsBootstrap). It deliberately
 * uses the SAME `useBoardStore.createTask` path the New Task dialog uses (which
 * forwards the project id and persists through IPC), so a seeded task is
 * identical to a hand-created one - labels, priority, and real attachments.
 *
 * It is shaped as a vertical stack so future harness affordances slot in
 * below. Its header leads with a beaker icon, and the collapse button folds the
 * panel down to that icon in place, out of the way of what you are testing.
 */

import { useEffect, useRef, useState } from 'react';
import { Plus, FolderPlus, FileDiff, MessagesSquare, ChartColumn, Brain, ChevronsLeft, FlaskConical, MemoryStick, Wallpaper } from 'lucide-react';
import { useBoardStore } from '../../renderer/stores/board-store';
import { useProjectStore } from '../../renderer/stores/project-store';
import { useToastStore } from '../../renderer/stores/toast-store';
import { useSessionStore } from '../../renderer/stores/session-store';
import { useUsageDashboardStore } from '../../renderer/stores/usage-dashboard-store';
import { useConfigStore } from '../../renderer/stores/config-store';
import { openArtifactsView } from '../../renderer/components/artifacts/artifacts-focus';
import { EMBEDDING_MODELS } from '../../shared/retrieval/embedding-models';
import { asSentence, describeIpcError } from '../../renderer/lib/ipc-error';

/** The app title bar's height (`top-10`). It is an OS drag region, so the panel
 *  must never be draggable into it - see handleDragPointerMove. */
const TITLE_BAR_HEIGHT_PX = 40;

/** How far a press on the header or the collapsed icon travels before it is a drag, not a click. */
const HANDLE_DRAG_THRESHOLD_PX = 4;

/** Whether the panel is collapsed to its icon. Kept through a reload; a new
 *  preview starts with fresh browser storage, so it starts open. */
const COLLAPSED_STORAGE_KEY = 'kangentic.devTestHarness.collapsed';

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, String(collapsed));
  } catch {
    // Storage blocked: the panel still collapses, only not across a reload.
  }
}

/** Turns written per click of "Seed Large Conversation": large enough to
 *  stress the Conversation viewer's virtualization/scrolling/search on a
 *  huge file, without hanging the UI for many seconds on a single click. */
const LARGE_CONVERSATION_SEED_TURNS = 3000;

/** Days of history written per click of "Seed Usage Data": enough that every
 *  range has a production-like shape - Month is full, and All Time exercises
 *  the adaptive daily granularity (spans <= ~90 days render per-day) with
 *  weekend dips, idle days, spike days, and a multi-agent mix - while keeping
 *  a click near-instant. Re-clicks append another batch, so the open
 *  dashboard visibly animates to the new totals. */
const USAGE_DATA_SEED_DAYS = 60;

/** Synthetic documents "Seed Knowledge Graph" writes when there is no real
 *  index to mirror. Vectors are written directly, so this stays near-instant. */
const KNOWLEDGE_GRAPH_SEED_DOCUMENTS = 240;

// Lorem source. Titles/descriptions are deliberately meaningless so that
// dragging a seeded task to an executing column gives the agent nothing real to
// act on (it is scaffolding, not a task).
const LOREM_WORDS = (
  'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor '
  + 'incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud '
  + 'exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute '
  + 'irure reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur'
).split(' ');

const LABEL_POOL = ['frontend', 'backend', 'bug', 'feature', 'docs', 'test', 'chore', 'refactor', 'urgent', 'design', 'infra', 'ux'];

/** Inclusive random integer in [min, max]. */
function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function loremWords(count: number): string {
  const words: string[] = [];
  for (let index = 0; index < count; index += 1) {
    words.push(LOREM_WORDS[randomInt(0, LOREM_WORDS.length - 1)]);
  }
  return words.join(' ');
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Long by default: build past ~260 chars so the title overflows the header at any
// window size - even maximized (~1920px is ~240 chars wide) - and ALWAYS truncates.
// That is the common mode the header's title-floor / pill-overflow behavior is built
// for, so a seeded task exercises it without hand-crafting a long title each time.
function loremTitle(): string {
  const words: string[] = [];
  let length = 0;
  while (length < 260) {
    const word = LOREM_WORDS[randomInt(0, LOREM_WORDS.length - 1)];
    words.push(word);
    length += word.length + 1;
  }
  return capitalize(words.join(' '));
}

// A short-circuit directive appended to every seeded description. Without it the
// agent treats the lorem ipsum as a real (garbled) task and goes spelunking
// through the repo to guess the intent; this tells it to stop immediately.
const TEST_TASK_DIRECTIVE =
  'IMPORTANT: This is an automated UI test fixture, not a real task. Do nothing. '
  + 'Do not read files, run any tools, or make any changes, and do not ask questions. '
  + 'Respond with only "Test task acknowledged, no action taken." and then stop.';

function loremDescription(): string {
  const sentenceCount = randomInt(2, 4);
  const sentences: string[] = [];
  for (let index = 0; index < sentenceCount; index += 1) {
    sentences.push(`${capitalize(loremWords(randomInt(6, 14)))}.`);
  }
  return `${sentences.join(' ')}\n\n${TEST_TASK_DIRECTIVE}`;
}

function randomLabels(): string[] {
  const shuffled = [...LABEL_POOL].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, randomInt(1, 3));
}

/** A real PNG attachment generated on a canvas: a colored card with a caption,
 *  returned as the base64 `pendingAttachments` shape `tasks.create` expects. */
function makeTestAttachment(caption: string): { filename: string; data: string; media_type: string } | null {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 140;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = `hsl(${randomInt(0, 359)}, 55%, 45%)`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = 'rgba(255, 255, 255, 0.94)';
  context.font = 'bold 20px sans-serif';
  context.fillText(caption, 16, 78);
  const dataUrl = canvas.toDataURL('image/png');
  return { filename: `${caption}.png`, data: dataUrl.split(',')[1], media_type: 'image/png' };
}

function makeTestAttachments(): Array<{ filename: string; data: string; media_type: string }> {
  const count = randomInt(1, 2);
  const attachments: Array<{ filename: string; data: string; media_type: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const attachment = makeTestAttachment(`attachment-${randomInt(1000, 9999)}-${index + 1}`);
    if (attachment) attachments.push(attachment);
  }
  return attachments;
}

/** A failure toast's body: the error's own message, as one sentence. */
function failureReason(error: unknown): string {
  return asSentence(describeIpcError(error));
}

/** Pluralize a counted noun: `1 repo`, `2 repos`. */
function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function TestHarness() {
  const [creating, setCreating] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [seedingConversation, setSeedingConversation] = useState(false);
  const [seedingUsage, setSeedingUsage] = useState(false);
  const [seedingArtifacts, setSeedingArtifacts] = useState(false);
  const [simulatingLowMemory, setSimulatingLowMemory] = useState(false);
  const [seedingKnowledgeGraph, setSeedingKnowledgeGraph] = useState(false);

  // Draggable so the panel can be moved off whatever it is covering. Position
  // is session-only BY DESIGN (never persisted): every launch starts at the
  // same fixed spot on the left edge. Dragging is by the header row (or the
  // collapsed icon) only, so the buttons stay plainly clickable, and the
  // position clamps to the viewport so the panel cannot be lost offscreen -
  // INCLUDING under the title bar, which is an OS drag region that would
  // otherwise strand the panel permanently.
  const panelRef = useRef<HTMLDivElement>(null);
  const [draggedPosition, setDraggedPosition] = useState<{ x: number; y: number } | null>(null);

  /** Where a drag that puts the panel's corner at (x, y) leaves it: inside the window. */
  const clampedPosition = (x: number, y: number, panel: HTMLElement): { x: number; y: number } => ({
    x: Math.min(Math.max(x, 0), Math.max(window.innerWidth - panel.offsetWidth, 0)),
    // Floor at the title bar, not 0. The app's title bar is an OS drag region
    // (`-webkit-app-region: drag`), so a panel dragged up into it becomes
    // un-draggable: its own handle's pointerdown is consumed by the window move
    // instead, and the panel is stranded there for good with no way back.
    y: Math.min(
      Math.max(y, TITLE_BAR_HEIGHT_PX),
      Math.max(window.innerHeight - panel.offsetHeight, TITLE_BAR_HEIGHT_PX),
    ),
  });

  // Collapsing folds the panel down to its header's beaker icon, and the icon
  // must not move either way. So the panel's top-left is pinned before the
  // switch: until a first drag it is placed by `top-1/2 -translate-y-1/2`,
  // which would re-center a panel whose height just changed.
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const expandedHeightRef = useRef<number | null>(null);
  const suppressHandleClickRef = useRef(false);
  const stopHandleDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopHandleDragRef.current?.(), []);

  const setCollapsedInPlace = (next: boolean) => {
    const panel = panelRef.current;
    if (panel) {
      const rect = panel.getBoundingClientRect();
      let top = rect.top;
      if (next) {
        expandedHeightRef.current = panel.offsetHeight;
      } else if (expandedHeightRef.current !== null) {
        // Opening near the bottom edge would run the buttons off screen.
        top = Math.min(top, Math.max(window.innerHeight - expandedHeightRef.current, TITLE_BAR_HEIGHT_PX));
      }
      setDraggedPosition({ x: rect.left, y: top });
    }
    setCollapsed(next);
    writeCollapsed(next);
  };

  // The handle (the open panel's whole header row, or the collapsed icon) both
  // moves and toggles: a press that travels past the threshold drags the panel,
  // and one that does not collapses or opens it. The gesture is followed on the
  // window: pointer capture never took on a button here (measured: no
  // gotpointercapture), so a fast move left the handle behind.
  const handleHandlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
    const panel = panelRef.current;
    if (event.button !== 0 || !panel) return;
    stopHandleDragRef.current?.();
    const rect = panel.getBoundingClientRect();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const offsetX = startX - rect.left;
    const offsetY = startY - rect.top;
    let moved = false;
    suppressHandleClickRef.current = false;
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      if (!moved && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < HANDLE_DRAG_THRESHOLD_PX) return;
      moved = true;
      setDraggedPosition(clampedPosition(moveEvent.clientX - offsetX, moveEvent.clientY - offsetY, panel));
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      // The click that follows a drag's release is the drag's, not a toggle.
      suppressHandleClickRef.current = moved;
      stop();
    };
    const stop = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      stopHandleDragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    stopHandleDragRef.current = stop;
    event.preventDefault();
  };

  const handleHandleClick = () => {
    if (suppressHandleClickRef.current) {
      suppressHandleClickRef.current = false;
      return;
    }
    setCollapsedInPlace(!collapsed);
  };

  const handleCreateTask = async () => {
    const todoSwimlane = useBoardStore.getState().swimlanes.find((lane) => lane.role === 'todo');
    if (!todoSwimlane) {
      useToastStore.getState().addToast({ title: 'No To Do column', message: 'Add one to create a test task in it.', variant: 'warning' });
      return;
    }
    setCreating(true);
    try {
      const task = await useBoardStore.getState().createTask({
        title: loremTitle(),
        description: loremDescription(),
        swimlane_id: todoSwimlane.id,
        labels: randomLabels(),
        priority: randomInt(0, 4),
        pendingAttachments: makeTestAttachments(),
      });
      useToastStore.getState().addToast({ title: 'Test task created', message: `#${task.display_id}`, variant: 'success' });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't create test task",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setCreating(false);
    }
  };

  // Dev-only: spawn another ephemeral project (and switch to it) so project-switch
  // behavior can be exercised against the real app. Backed by the dev IPC; the
  // `dev` API is absent in production builds.
  const handleCreateProject = async () => {
    setCreatingProject(true);
    try {
      const project = await window.electronAPI.dev?.createEphemeralProject();
      if (!project) {
        useToastStore.getState().addToast({ title: 'Dev preview only', message: 'Ephemeral projects work only in the dev preview.', variant: 'warning' });
        return;
      }
      await useProjectStore.getState().loadProjects();
      await useProjectStore.getState().openProject(project.id);
      useToastStore.getState().addToast({ title: 'Project created', message: `"${project.name}" is open.`, variant: 'success' });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't create project",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setCreatingProject(false);
    }
  };

  // Dev-only: seed a realistic all-scopes/all-statuses git changeset so the
  // Changes tab has something to review. The panel's fs.watch picks it up live.
  // Backed by dev IPC, guarded main-side to the preview-projects root so it can
  // never dirty a real repo.
  //
  // Seed EVERY active task's worktree (an executing task diffs its worktree, not
  // the project root) plus the project repo (which a no-worktree task diffs), so
  // wherever you look there is a fixture - no need to pick the right task.
  const handleSeedChanges = async () => {
    const project = useProjectStore.getState().currentProject;
    if (!project) {
      useToastStore.getState().addToast({ title: 'No project open', message: 'Open a project first to seed changes.', variant: 'warning' });
      return;
    }
    const worktreePaths = useBoardStore.getState().tasks
      .map((task) => task.worktree_path)
      .filter((worktreePath): worktreePath is string => Boolean(worktreePath));
    const targets = Array.from(new Set([project.path, ...worktreePaths]));
    setSeeding(true);
    try {
      const result = await window.electronAPI.dev?.seedGitChanges(targets);
      if (!result) {
        useToastStore.getState().addToast({ title: 'Dev preview only', message: 'Seeding changes works only in the dev preview.', variant: 'warning' });
        return;
      }
      useToastStore.getState().addToast({
        title: 'Changes seeded',
        message: `${result.dir} in ${counted(result.repos, 'repo')}: ${result.commits} commits, ${result.staged} staged, ${result.working} working.`,
        variant: 'success',
      });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't seed changes",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setSeeding(false);
    }
  };

  // Dev-only: seed (or, on a re-click for the same project, append to) a
  // throwaway task + session backed by a real synthetic multi-thousand-turn
  // Claude session JSONL transcript file, so the Conversation viewer can be
  // exercised on a huge transcript without running a real agent for hours.
  // Opens the seeded conversation immediately so there is no need to hunt
  // for the throwaway task on the board.
  const handleSeedLargeConversation = async () => {
    const project = useProjectStore.getState().currentProject;
    if (!project) {
      useToastStore.getState().addToast({ title: 'No project open', message: 'Open a project first to seed a large conversation.', variant: 'warning' });
      return;
    }
    setSeedingConversation(true);
    try {
      const result = await window.electronAPI.dev?.seedLargeConversation(LARGE_CONVERSATION_SEED_TURNS);
      if (!result) {
        useToastStore.getState().addToast({ title: 'Dev preview only', message: 'Seeding a large conversation works only in the dev preview.', variant: 'warning' });
        return;
      }
      useSessionStore.getState().setConversationSessionId(result.sessionId);
      useToastStore.getState().addToast({
        title: 'Conversation seeded',
        message: `Added ${result.turnsAdded} turns (${result.totalTurns} in all) to ${result.filePath}.`,
        variant: 'success',
      });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't seed large conversation",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setSeedingConversation(false);
    }
  };

  // Dev-only: seed days of realistic multi-agent usage into EVERY registered
  // project's usage ledgers (via the real capture repositories, main-side) at
  // descending volume per project, so This Project vs All Projects differ and
  // the per-project table reconciles. Force-refreshes the dashboard
  // afterwards: with it open, a click visibly animates the charts to the new
  // totals - a live demo of the streaming-update path.
  const handleSeedUsageData = async () => {
    setSeedingUsage(true);
    try {
      const result = await window.electronAPI.dev?.seedUsageData(USAGE_DATA_SEED_DAYS);
      if (!result) {
        useToastStore.getState().addToast({ title: 'Dev preview only', message: 'Seeding usage data works only in the dev preview.', variant: 'warning' });
        return;
      }
      void useUsageDashboardStore.getState().loadDashboardStats({ force: true });
      useToastStore.getState().addToast({
        title: 'Usage data seeded',
        message: `${result.sessions} sessions and ${result.turns} turns over ${result.days} days in ${counted(result.projects, 'project')}.`,
        variant: 'success',
      });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't seed usage data",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setSeedingUsage(false);
    }
  };

  // Dev-only: one sample artifact per kind of file, plus a canvas with three
  // versions, on a new To Do task, which then opens on its Artifacts view. The
  // title says what the task is, so dragging it into an agent column is the
  // user's own choice.
  const handleSeedArtifacts = async () => {
    const dev = window.electronAPI.dev;
    const project = useProjectStore.getState().currentProject;
    const todoSwimlane = useBoardStore.getState().swimlanes.find((lane) => lane.role === 'todo');
    if (!dev || !project || !todoSwimlane) {
      useToastStore.getState().addToast({ title: 'No project open', message: 'Open a project first to seed artifacts.', variant: 'warning' });
      return;
    }
    setSeedingArtifacts(true);
    try {
      const task = await useBoardStore.getState().createTask({
        title: 'Sample artifacts',
        description: 'One sample of each kind of file the Artifacts view draws, and a canvas with three versions.',
        swimlane_id: todoSwimlane.id,
      });
      await dev.seedArtifacts(project.id, task.id);
      openArtifactsView(task.id, null);
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't seed artifacts",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setSeedingArtifacts(false);
    }
  };

  // Dev-only: read every host memory sample as low memory, so a running
  // workflow's nudges hold in the memory gate and the low spell reaches the log.
  const handleToggleLowMemory = async () => {
    const next = !simulatingLowMemory;
    try {
      await window.electronAPI.dev?.simulateLowMemory(next);
      setSimulatingLowMemory(next);
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't simulate low memory",
        message: failureReason(error),
        variant: 'error',
      });
    }
  };

  // Dev-only: give the Knowledge Graph something to show. The REAL parent
  // project's index is mirrored when this machine has one, because synthetic
  // text makes every product question unanswerable (you cannot judge a cluster
  // label or a result card against word salad); a synthetic corpus in planted
  // clusters is the fallback. Either way the newest chunks are seeded without
  // vectors, so the embedding drain has real work the moment the map is up.
  const handleSeedKnowledgeGraph = async () => {
    const dev = window.electronAPI.dev;
    if (!dev) {
      useToastStore.getState().addToast({ title: 'Dev preview only', message: 'Seeding the knowledge graph works only in the dev preview.', variant: 'warning' });
      return;
    }
    const pendingNote = (pendingChunks: number) => (pendingChunks > 0
      ? `, the newest ${pendingChunks} left for the embedding drain`
      : '');
    // A fresh preview has semantic search off. Turn it on with the model the
    // seeded vectors came from, through the Settings panel's own path, so
    // search reads them and the drain embeds the backlog with the same model.
    // An unknown tag changes nothing: another model's width would reset the
    // vectors just seeded.
    const searchWithSeededModel = async (modelTag: string) => {
      const model = EMBEDDING_MODELS.find((entry) => entry.modelTag === modelTag);
      if (!model) return;
      await useConfigStore.getState().updateConfig({ knowledgeGraph: { enabled: true, localModel: model.id } });
    };
    setSeedingKnowledgeGraph(true);
    try {
      const mirrored = await dev.seedKnowledgeGraphReal({});
      if (!('unavailable' in mirrored)) {
        await searchWithSeededModel(mirrored.modelTag);
        await useBoardStore.getState().loadBoard();
        useToastStore.getState().addToast({
          title: 'Knowledge graph seeded',
          message: `Mirrored ${mirrored.documents} conversations and ${mirrored.chunks} chunks `
            + `from "${mirrored.sourceProject}"${pendingNote(mirrored.pendingChunks)}.`,
          variant: 'success',
        });
        return;
      }
      // Why the real index could not be mirrored goes to the log, so the toast
      // stays one sentence.
      console.info(`[test-harness] synthetic knowledge graph seed: ${mirrored.unavailable}`);
      const synthetic = await dev.seedKnowledgeGraph({ documentCount: KNOWLEDGE_GRAPH_SEED_DOCUMENTS });
      await searchWithSeededModel(synthetic.modelTag);
      await useBoardStore.getState().loadBoard();
      useToastStore.getState().addToast({
        title: 'Synthetic knowledge graph seeded',
        message: `${synthetic.documents} conversations and ${synthetic.chunks} chunks `
          + `in ${synthetic.clusters} clusters${pendingNote(synthetic.pendingChunks)}.`,
        variant: 'success',
      });
    } catch (error) {
      useToastStore.getState().addToast({
        title: "Couldn't seed the knowledge graph",
        message: failureReason(error),
        variant: 'error',
      });
    } finally {
      setSeedingKnowledgeGraph(false);
    }
  };

  return (
    <div
      ref={panelRef}
      className={`fixed z-[2147483600] flex flex-col gap-1.5 rounded-lg border border-edge bg-surface-raised/95 p-1.5 shadow-2xl backdrop-blur ${
        draggedPosition ? '' : 'left-6 top-1/2 -translate-y-1/2'
      }`}
      // Belt to the clamp's braces: even if the panel ends up overlapping an OS
      // drag region, its own surface stays interactive rather than becoming a
      // window-move handle.
      style={{
        WebkitAppRegion: 'no-drag',
        ...(draggedPosition ? { left: draggedPosition.x, top: draggedPosition.y } : {}),
      } as React.CSSProperties}
      data-testid="dev-test-harness"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      {collapsed ? (
        <button
          type="button"
          onPointerDown={handleHandlePointerDown}
          onClick={handleHandleClick}
          className="flex h-9 w-9 items-center justify-center rounded-md bg-surface-hover text-fg-muted hover:text-fg transition-colors select-none cursor-grab active:cursor-grabbing touch-none"
          aria-label="Open the test harness"
          title="Open the test harness. Drag to move it."
          data-testid="dev-test-harness-expand"
        >
          <FlaskConical size={18} aria-hidden />
        </button>
      ) : (
        // The whole row is the handle: a click collapses the panel to its
        // icon, a drag moves it.
        <button
          type="button"
          onPointerDown={handleHandlePointerDown}
          onClick={handleHandleClick}
          className="group flex items-center gap-2 rounded-md bg-surface-hover pr-2 text-left text-[11px] font-semibold uppercase tracking-wider text-fg-muted hover:text-fg transition-colors select-none cursor-grab active:cursor-grabbing touch-none"
          aria-label="Collapse the test harness"
          title="Collapse to the icon. Drag to move (position resets on relaunch)."
          data-testid="dev-test-harness-collapse"
        >
          {/* The same 36px square the collapsed icon is, so collapsing leaves the beaker where it was. */}
          <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center">
            <FlaskConical size={18} aria-hidden />
          </span>
          <span className="flex-1">Test Harness</span>
          <ChevronsLeft size={14} aria-hidden />
        </button>
      )}
      {!collapsed && (
        <>
          <button
            type="button"
            onClick={handleCreateTask}
            disabled={creating}
            className="flex items-center gap-1.5 rounded-md bg-accent-emphasis px-3.5 py-2 text-[13px] font-medium text-accent-on hover:bg-accent disabled:opacity-50 transition-colors"
            data-testid="dev-create-task"
          >
            <Plus size={16} />
            {creating ? 'Creating...' : 'Create Task'}
          </button>
          <button
            type="button"
            onClick={handleCreateProject}
            disabled={creatingProject}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-create-project"
          >
            <FolderPlus size={16} />
            {creatingProject ? 'Creating...' : 'Create Project'}
          </button>
          <button
            type="button"
            onClick={handleSeedChanges}
            disabled={seeding}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-seed-changes"
            title="Seed the active project repo with working + staged + committed changes to test the Changes tab"
          >
            <FileDiff size={16} />
            {seeding ? 'Seeding...' : 'Seed File Changes'}
          </button>
          <button
            type="button"
            onClick={handleSeedLargeConversation}
            disabled={seedingConversation}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-seed-large-conversation"
            title={`Seed ${LARGE_CONVERSATION_SEED_TURNS} synthetic transcript turns (append on re-click) and open it in the Conversation viewer`}
          >
            <MessagesSquare size={16} />
            {seedingConversation ? 'Seeding...' : 'Seed Large Conversation'}
          </button>
          <button
            type="button"
            onClick={handleSeedUsageData}
            disabled={seedingUsage}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-seed-usage-data"
            title={`Seed ${USAGE_DATA_SEED_DAYS} days of realistic multi-agent usage into the usage dashboard's ledgers (re-click appends another batch and the open dashboard animates to it)`}
          >
            <ChartColumn size={16} />
            {seedingUsage ? 'Seeding...' : 'Seed Usage Data'}
          </button>
          <button
            type="button"
            onClick={handleSeedArtifacts}
            disabled={seedingArtifacts}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-seed-artifacts"
            title="Add a task holding one sample of each kind of file, and open its artifacts"
          >
            <Wallpaper size={16} />
            {seedingArtifacts ? 'Seeding...' : 'Seed Artifacts'}
          </button>
          <button
            type="button"
            onClick={handleToggleLowMemory}
            aria-pressed={simulatingLowMemory}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface transition-colors aria-pressed:border-warning aria-pressed:text-warning"
            data-testid="dev-simulate-low-memory"
            title="Read every host memory sample as low memory, so a running workflow's nudges hold in the memory gate"
          >
            <MemoryStick size={16} />
            {simulatingLowMemory ? 'Stop Low Memory' : 'Simulate Low Memory'}
          </button>
          <button
            type="button"
            onClick={handleSeedKnowledgeGraph}
            disabled={seedingKnowledgeGraph}
            className="flex items-center gap-1.5 rounded-md border border-edge bg-surface-raised px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-surface disabled:opacity-50 transition-colors"
            data-testid="dev-seed-knowledge-graph"
            title={`Mirror this project's real index (conversations, vectors, tasks) into the preview, or seed ${KNOWLEDGE_GRAPH_SEED_DOCUMENTS} synthetic conversations when this machine has none. The newest chunks are left for the embedding drain.`}
          >
            <Brain size={16} />
            {seedingKnowledgeGraph ? 'Seeding...' : 'Seed Knowledge Graph'}
          </button>
        </>
      )}
    </div>
  );
}
