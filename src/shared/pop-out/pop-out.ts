/**
 * Shared descriptor contract for the pop-out window engine: any registered UI surface
 * (usage stats, git changes, the task Browser pane) can detach into its own OS-level
 * BrowserWindow. This module is the single source of truth both processes reference for
 * the `kind` union, params shapes, and the window-instance keying scheme, so the main
 * process's window registry and the renderer's pop-out store never drift.
 *
 * Distinct from `src/renderer/window-manager/` (movable DIVs inside the single
 * BrowserWindow) - this module concerns real second OS windows.
 */

import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { IPC } from '../ipc-channels';
import type { LocalizedText } from '../i18n/text';
// Type-only, so the types.ts -> pop-out.ts import cycle stays erased at runtime.
import type { ArtifactsPlace, GitDiffRange, GitDiffScope, GitDiffStatus, ShellPaneOwner } from '../types';
import type { ViewerVersionRef } from '../artifacts/artifact-viewer-protocol';

export type PopOutKind = 'stats' | 'changes' | 'browser' | 'monitor' | 'changes-file' | 'knowledge-graph' | 'command-terminal' | 'workflows' | 'shell' | 'task-detail';

export const POPOUT_KINDS: readonly PopOutKind[] = ['stats', 'changes', 'browser', 'monitor', 'changes-file', 'knowledge-graph', 'command-terminal', 'workflows', 'shell', 'task-detail'];

export function isPopOutKind(value: string): value is PopOutKind {
  return (POPOUT_KINDS as readonly string[]).includes(value);
}

export interface PopOutTaskParams {
  taskId: string;
  projectId: string;
}

/** What a Command Terminal shell's `taskId` starts with. A task id is a uuid, so the two never meet. */
const SHELL_COMMAND_TERMINAL_PREFIX = 'command-terminal.';

/**
 * A shell pane window's params (#1302). A task's shell keys on the task, so
 * `closeTaskWindows` closes it at Done with the task's other windows. A Command
 * Terminal's keys on its slot, behind a prefix with no colon, which an instance
 * key splits on.
 */
export function shellPopOutParams(projectId: string, owner: ShellPaneOwner): PopOutTaskParams {
  return { projectId, taskId: owner.kind === 'task' ? owner.taskId : `${SHELL_COMMAND_TERMINAL_PREFIX}${owner.slot}` };
}

/** The owner a shell pane window's params name: the inverse of `shellPopOutParams`. */
export function shellPaneOwnerFromPopOutParams(params: PopOutTaskParams): ShellPaneOwner {
  return params.taskId.startsWith(SHELL_COMMAND_TERMINAL_PREFIX)
    ? { kind: 'command-terminal', slot: params.taskId.slice(SHELL_COMMAND_TERMINAL_PREFIX.length) }
    : { kind: 'task', taskId: params.taskId };
}

/**
 * Params for the per-file diff window: one file's diff, detached read-only.
 *
 * Beyond the identity fields (which feed the instance key), the params carry a
 * BOOT SEED - everything the opener already knows that the window would
 * otherwise have to re-derive from store hydration (a pop-out is a separate
 * renderer): the git paths, the file's list-entry fields, and the task label.
 * The seed lets the window fire its content fetch on the very first render, in
 * parallel with the Monaco chunk, instead of serializing behind three store
 * loads and a file-list round trip. Seed fields are point-in-time: the window's
 * own GIT_DIFF_CHANGED reconcile corrects any staleness.
 */
export interface PopOutChangesFileParams extends PopOutTaskParams {
  /** Repo-relative, '/'-separated path of the single file this window diffs. */
  filePath: string;
  /** Diff scope the file was opened from (mirrors GitDiffFilesInput). Ignored
   *  when `commitOid` is set. */
  scope?: GitDiffScope;
  /** When set, show this file's diff within that single commit (immutable;
   *  overrides `scope`, mirroring GitDiffFilesInput). */
  commitOid?: string;
  /** When set (and no `commitOid`), show this file's diff over a completed
   *  task's whole range, read from commits only, so the window watches nothing. */
  range?: GitDiffRange;
  /** Boot seed: project directory (GitFileContentInput.projectPath). */
  projectPath: string;
  /** Boot seed: worktree directory, when the task has one. */
  worktreePath?: string;
  /** Boot seed: base branch the diff is against. */
  baseBranch: string;
  /** Boot seed: the file's status from the list entry it was opened from. */
  status: GitDiffStatus;
  /** Boot seed: pre-rename path, for renamed/copied entries. */
  oldPath?: string;
  /** Boot seed: whether the list entry is binary. */
  binary: boolean;
  /** Boot seed: task display number, for the window title's task anchor. */
  taskDisplayId: number;
  /** Boot seed: task title, for the window title's task anchor. */
  taskTitle: string;
}

/**
 * Params for a surface that belongs to one PROJECT rather than one task: the
 * Command Terminal panel, detached. Only `projectId` is identity (the instance
 * key); `projectName` is a boot seed for the window's title, so renaming the
 * project never opens a second window beside the first.
 */
export interface PopOutProjectParams {
  projectId: string;
  /** Boot seed: the project's name, for the window title. */
  projectName: string;
  /** A user has started this Command Terminal and wants it shown in the existing window. */
  focusSessionId?: string;
}

/**
 * Params for the Workflows page, detached. There is only ever one such window
 * (the kind is global), so nothing here is identity: both fields are a boot
 * seed naming the workflow the page showed when it was detached. Without them
 * the window opens on the list.
 */
export interface PopOutWorkflowsParams {
  /** Boot seed: the open workflow's home project. */
  homeProjectId?: string;
  /** Boot seed: the open workflow. */
  workflowId?: string;
}

/**
 * Params for a whole task detail in a window of its own, opened from its header (#1457, #1458).
 * The window is a separate renderer with empty stores, and a cold one drops an open's seed, so
 * what the Artifacts view showed rides here as a BOOT SEED: the artifact, the version and the
 * place on it. Every other view the window reads from the task's saved view.
 * Only the task is identity, so a second open focuses the window and moves nothing in it.
 */
export interface PopOutTaskDetailParams extends PopOutTaskParams {
  /**
   * Boot seed: the Artifacts view was showing. The saved view alone cannot say so for a To Do
   * task, whose window shows its form over a view saved open.
   */
  artifactsView?: boolean;
  /** Boot seed: the artifact the view had open. Left out on the overview. */
  artifactId?: string;
  /** Boot seed: the version shown. Left out for the latest. */
  version?: ViewerVersionRef;
  /** Boot seed: where the view stood on the canvas. */
  place?: ArtifactsPlace;
  /** Boot seed: task display number, for the window title's task anchor. */
  taskDisplayId: number;
  /** Boot seed: task title, for the window title's task anchor. */
  taskTitle: string;
}

export interface PopOutParamsByKind {
  stats: Record<string, never>;
  changes: PopOutTaskParams;
  browser: PopOutTaskParams;
  monitor: Record<string, never>;
  'changes-file': PopOutChangesFileParams;
  'knowledge-graph': Record<string, never>;
  'command-terminal': PopOutProjectParams;
  workflows: PopOutWorkflowsParams;
  /** `taskId` names the shell's owner: see `shellPopOutParams`. */
  shell: PopOutTaskParams;
  'task-detail': PopOutTaskDetailParams;
}

/**
 * Kinds with no task/project params. Every entry collapses to its own kind as the
 * instance key (there is only ever one such window). Kept as a set rather than an
 * inline `kind === 'stats'` check so adding a global surface cannot silently fall
 * through to the task-params branch and key as `monitor:undefined:undefined`.
 */
const GLOBAL_KINDS: readonly PopOutKind[] = ['stats', 'monitor', 'knowledge-graph', 'workflows'];

/** True for a kind whose params carry no task/project, so a caller must not read
 *  `taskId` / `projectId` off them. Exported so every such branch reads the one
 *  set instead of re-spelling `kind === 'stats'`. */
export function isGlobalPopOutKind(kind: PopOutKind): boolean {
  return GLOBAL_KINDS.includes(kind);
}

/** Kinds keyed by project alone: one window per project, never per task. */
const PROJECT_KINDS: readonly PopOutKind[] = ['command-terminal'];

/** True for a kind whose params carry a project and no task. */
export function isProjectPopOutKind(kind: PopOutKind): boolean {
  return PROJECT_KINDS.includes(kind);
}

export type PopOutParams<K extends PopOutKind = PopOutKind> = PopOutParamsByKind[K];

export interface PopOutDescriptor<K extends PopOutKind = PopOutKind> {
  kind: K;
  params: PopOutParamsByKind[K];
}

/**
 * What a warm window's page hears when an open adopts its window
 * (`popOut:adopt`): who it now is, and the seed that open carried, if any.
 */
export interface PopOutAdoption {
  descriptor: PopOutDescriptor;
  /**
   * Content the opener already held and handed to `popOut.open`, so the window
   * can draw before its own first read answers. Main relays it unread, to the
   * page that was loading at adoption only, so a reload starts from its own read. The
   * surface checks its shape and still does its own read: a seed is what the
   * opener showed a moment ago, never the window's source of truth.
   */
  seed?: unknown;
}

/**
 * The seed a 'changes-file' open carries: the file's two sides as the Changes
 * panel is showing them. Text only. An image, and a file past
 * `CHANGES_FILE_SEED_MAX_CHARS`, go without one and the window reads as before.
 */
export interface PopOutChangesFileSeed {
  /** The file the text belongs to. A seed for another path is ignored. */
  filePath: string;
  original: string;
  modified: string;
  language: string;
}

/**
 * The most text, both sides together, a 'changes-file' seed carries across two
 * IPC hops. Every open of the kind copies it, including one that only focuses
 * an open window or builds a cold one that drops it, so it stays well under
 * the file sizes the panel shows.
 */
export const CHANGES_FILE_SEED_MAX_CHARS = 256_000;

/** Whether `seed` is a 'changes-file' seed for `filePath`. It crossed IPC untyped, so it is checked here. */
export function isChangesFileSeedFor(seed: unknown, filePath: string): seed is PopOutChangesFileSeed {
  if (typeof seed !== 'object' || seed === null) return false;
  const candidate = seed as Partial<PopOutChangesFileSeed>;
  return candidate.filePath === filePath
    && typeof candidate.original === 'string'
    && typeof candidate.modified === 'string'
    && typeof candidate.language === 'string'
    && candidate.original.length + candidate.modified.length <= CHANGES_FILE_SEED_MAX_CHARS;
}

// Re-exported for main and tests. The preload imports it from `pop-out-arg`.
export { POPOUT_ARG_PREFIX, POPOUT_WARM_ARG_PREFIX } from './pop-out-arg';

function taskScopedKey(kind: PopOutKind, projectId: string, taskId: string): string {
  return `${kind}:${projectId}:${taskId}`;
}

/**
 * Stable identity for one pop-out window instance. Global surfaces (no task/project)
 * collapse to their kind; task-scoped surfaces are keyed by kind + project + task so a
 * second task's pop-out never collides with the first's. Used identically as the main
 * process's window-tracking map key and the renderer's pop-out-store key.
 */
export function popOutInstanceKey<K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]): string {
  if (GLOBAL_KINDS.includes(kind)) return kind;
  if (PROJECT_KINDS.includes(kind)) return `${kind}:${(params as PopOutProjectParams).projectId}`;
  const taskParams = params as PopOutTaskParams;
  const taskKey = taskScopedKey(kind, taskParams.projectId, taskParams.taskId);
  // Per-file surface: one window per file, so the file joins the key. filePath is
  // the LAST segment because repo-relative git paths contain '/' (never split a
  // key on it); scope/commitOid are deliberately excluded so re-opening the same
  // file from another scope focuses the existing window instead of spawning a
  // sibling.
  if (kind === 'changes-file') return `${taskKey}:${(params as PopOutChangesFileParams).filePath}`;
  return taskKey;
}

/** The key of a task's own window, for a caller that has the task and not the window's boot fields. */
export function taskDetailPopOutKey(projectId: string, taskId: string): string {
  return taskScopedKey('task-detail', projectId, taskId);
}

/**
 * Inverse of {@link popOutInstanceKey} for the TASK-SCOPED kinds: recover which kind
 * and task a key belongs to. Returns null for a global surface (which carries no task),
 * an unknown kind, or a malformed key.
 *
 * Exists because `popOut:changed` pushes the whole open-key SET with no per-key close
 * event, so a consumer that needs to react to one window disappearing has to diff the
 * sets and then read the vanished key back. Lives beside the builder so the two cannot
 * drift; tests/unit/pop-out.test.ts round-trips them.
 */
export function parsePopOutInstanceKey(
  key: string,
): { kind: PopOutKind; projectId: string; taskId: string } | null {
  // Segments 1 and 2 are always projectId/taskId, including for 'changes-file' - its
  // filePath is deliberately the LAST segment, so extra segments never shift these two.
  const segments = key.split(':');
  if (segments.length < 3) return null;
  const [kind, projectId] = segments;
  if (!isPopOutKind(kind) || isGlobalPopOutKind(kind) || isProjectPopOutKind(kind)) return null;
  // A Browser window's "task" may be a Command Terminal's owner key
  // (`command-terminal::<projectId>::<slot>`, src/shared/browser/browser-owner.ts),
  // which carries colons of its own, so the rest of the key is the task. Every
  // other task-scoped kind keeps reading segment 2 alone.
  const taskId = kind === 'browser' ? segments.slice(2).join(':') : segments[2];
  if (!projectId || !taskId) return null;
  return { kind, projectId, taskId };
}

/**
 * Inverse of {@link popOutInstanceKey} for the PROJECT-SCOPED kinds, read by the
 * same `popOut:changed` consumer: which project's detached window just closed.
 * Null for any other kind or a malformed key. Its own function, so the task
 * kinds' result keeps a task id its callers can rely on.
 */
export function parseProjectPopOutInstanceKey(key: string): { kind: PopOutKind; projectId: string } | null {
  const segments = key.split(':');
  if (segments.length !== 2) return null;
  const [kind, projectId] = segments;
  if (!isPopOutKind(kind) || !isProjectPopOutKind(kind) || !projectId) return null;
  return { kind, projectId };
}

export interface PopOutSurfaceMeta {
  kind: PopOutKind;
  scope: 'global' | 'task' | 'project';
  /** OS window title. Each process resolves it with its own translator. */
  title: MessageDescriptor;
  defaultBounds: { width: number; height: number };
  minSize: { width: number; height: number };
  /** True for a surface that mounts a Browser pane: 'browser', and
   *  'command-terminal', whose terminals each hold their own. */
  needsWebview: boolean;
  /** Push channels the main process fans out to this surface's open windows. */
  channels: readonly string[];
  /** Per-instance OS/taskbar title derived from params, falling back to `title`.
   *  Read through `resolveSurfaceTitle` by BOTH processes (main at BrowserWindow
   *  creation, the renderer for document.title) so the two cannot drift. */
  resolveTitle?: (params: PopOutParams) => LocalizedText;
  /** Cap on concurrently-open windows of this kind, enforced main-side in
   *  PopOutWindowManager.open() (which returns null at the cap - the only
   *  chokepoint that can see every window). Omitted = the existing surfaces'
   *  singleton-per-instance-key behavior with no kind-wide cap. */
  maxInstances?: number;
  /** Keep ONE hidden window of this kind booted while a renderer says an open
   *  is likely (`popOut:prewarm`), and adopt it on the open instead of building
   *  a window then. The warm window is outside `maxInstances`. Only for a kind
   *  with `needsWebview: false`: the webview switch is fixed when the window is
   *  built, before its params exist. */
  prewarm?: boolean;
}

/** The one place a surface's per-instance title is derived, shared by main and
 *  renderer so the OS title bar and document.title always agree. */
export function resolveSurfaceTitle(meta: PopOutSurfaceMeta, params: PopOutParams): LocalizedText {
  return meta.resolveTitle?.(params) ?? meta.title;
}

/** The "#N task title" anchor a changes-file window's titles end with - one
 *  builder for the taskbar form (resolveTitle's basename prefix) and the frame
 *  header (PopOutSurfaceRoot's full-path prefix) so the two cannot drift. */
export function formatTaskAnchor(taskDisplayId: number, taskTitle: string): string {
  return `#${taskDisplayId} ${taskTitle}`;
}

/** A changes-file window's title when its path has no file name. */
const FILE_DIFF_TITLE = msg`File Diff`;
/** A detached Command Terminal's title, named for its project. */
const COMMAND_TERMINAL_TITLE = msg({ message: 'Command Terminal - {projectName}' });

/**
 * The pushes every pop-out declares, because every pop-out runs its own
 * push-to-talk (`WindowDictation`). A session's partial and final text are not
 * here: main sends those to the one window that started the session. Model
 * download progress is for every window that shows the chip.
 */
export const DICTATION_CHANNELS: readonly string[] = [IPC.TRANSCRIBE_MODEL_PROGRESS];

/**
 * Declarative metadata for every detachable surface, referenced by both processes.
 * Adding a surface here (plus a renderer registry entry + root component) is the whole
 * cost of making a new UI surface detachable.
 */
export const POP_OUT_SURFACES: Readonly<Record<PopOutKind, PopOutSurfaceMeta>> = {
  stats: {
    kind: 'stats',
    scope: 'global',
    title: msg`Usage Statistics`,
    defaultBounds: { width: 1100, height: 800 },
    minSize: { width: 640, height: 480 },
    needsWebview: false,
    channels: [
      IPC.SESSION_USAGE,
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_ACTIVITY,
      IPC.SESSION_EXIT,
      IPC.SESSION_IDLE_TIMEOUT,
      IPC.CONFIG_CHANGED,
      ...DICTATION_CHANNELS,
    ],
  },
  changes: {
    kind: 'changes',
    scope: 'task',
    title: msg`Changes`,
    defaultBounds: { width: 1000, height: 750 },
    minSize: { width: 560, height: 400 },
    needsWebview: false,
    channels: [IPC.GIT_DIFF_CHANGED, IPC.CONFIG_CHANGED, ...DICTATION_CHANNELS],
  },
  // A single changed file's diff, detached read-only from a Changes file row
  // (double-click, or the row's "Open in new window"). Unlike every other kind
  // this surface is ADDITIVE - many windows per task (one per file, hence the
  // filePath key segment and the maxInstances cap), and its in-app origin stays
  // mounted while windows are open.
  'changes-file': {
    kind: 'changes-file',
    scope: 'task',
    title: FILE_DIFF_TITLE,
    defaultBounds: { width: 900, height: 700 },
    minSize: { width: 480, height: 360 },
    needsWebview: false,
    maxInstances: 8,
    // A double-click on a file row should feel instant, so one window waits
    // booted while a Changes panel that can open one is on screen.
    prewarm: true,
    // "basename - #N task title": the file first so multiple diff windows stay
    // distinguishable when the taskbar truncates, the task anchor after so the
    // user never loses which task a window belongs to. The frame's header shows
    // the same anchor with the FULL repo-relative path. Cast documented:
    // PopOutSurfaceMeta is deliberately non-generic (a mapped POP_OUT_SURFACES
    // type is not worth the union-call friction at its consumers), so the one
    // resolver narrows inside.
    resolveTitle: (params) => {
      const fileParams = params as PopOutChangesFileParams;
      const fileName = fileParams.filePath.split('/').pop();
      // No words of its own, so a plain string; only the fallback is a message.
      if (fileName === undefined) return FILE_DIFF_TITLE;
      return `${fileName} - ${formatTaskAnchor(fileParams.taskDisplayId, fileParams.taskTitle)}`;
    },
    channels: [IPC.GIT_DIFF_CHANGED, IPC.CONFIG_CHANGED, ...DICTATION_CHANNELS],
  },
  browser: {
    kind: 'browser',
    scope: 'task',
    title: msg`Browser`,
    defaultBounds: { width: 1200, height: 800 },
    minSize: { width: 480, height: 360 },
    needsWebview: true,
    channels: [IPC.CONFIG_CHANGED, ...DICTATION_CHANNELS],
  },
  monitor: {
    kind: 'monitor',
    scope: 'global',
    title: msg`Agent Monitor`,
    defaultBounds: { width: 1100, height: 800 },
    // Floor is generous on width because the card grid's narrowest useful form is
    // still a full wide-row; below this the row's metadata line wraps badly.
    minSize: { width: 560, height: 400 },
    needsWebview: false,
    channels: [
      IPC.MONITOR_CHANGED,
      // Activity is patched into rows in place without a refetch, so the detached
      // window needs it directly - it never round-trips through the main window.
      IPC.SESSION_ACTIVITY,
      // The output peek is patched in place for the same reason. Unlike the
      // pushes above it is subscribe-gated, and this window subscribes on its own
      // behalf, so main is already fanning to it by the time rows exist.
      IPC.MONITOR_PEEK,
      // The card's slot follows the Card Preview setting, and its two agent
      // modes read the session's message trail from this window's own session
      // store, which `syncSessions` seeds and this push keeps live.
      IPC.SESSION_MESSAGE_TRAIL,
      IPC.SESSION_STATUS,
      // A surface that hears a session change hears its removal too, so a
      // hosted task detail cannot keep a row main has dropped.
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      // A queued card's place in line, and a hosted task detail's line of tasks.
      IPC.SESSION_QUEUE_CHANGED,
      IPC.CONFIG_CHANGED,
      // A hosted task detail's Artifacts view moves to each new save (#1370).
      IPC.ARTIFACTS_CHANGED, IPC.ARTIFACTS_PUBLISH_ENDED, IPC.ARTIFACTS_BUILD_ENDED,
      // A hosted task detail's workflow pane follows its task, whoever moves it (#1351).
      IPC.WORKFLOW_CHANGED,
      ...DICTATION_CHANNELS,
      // This window can host a task detail (and therefore a live terminal) for a
      // project the board is not on, so it needs the per-session pushes a terminal
      // consumes. A terminal's output is not a push at all: the pty host sends
      // it on each renderer's own port, only to the renderers that show that
      // session, so a window without that session's terminal never receives
      // its bytes.
      IPC.SESSION_USAGE,
      IPC.SESSION_EVENT,
      // The one push that lifts a hosted terminal's launch overlay. Main
      // broadcasts it once per session to the main window and to each pop-out
      // that lists it here, so a detail opened here while its agent boots lifts
      // when the agent is on screen rather than at the next resync.
      IPC.SESSION_FIRST_OUTPUT,
      // PTY dims echo for the width-drift self-heal. Unlike a terminal's output
      // it IS fanned to every window: echoes only fire on real dim changes, and a
      // freshly mounted xterm could miss a focus-routed echo during exactly the
      // mount window where a divergence is born. Any future pop-out surface
      // that hosts a terminal must declare this channel too.
      IPC.SESSION_PTY_RESIZED,
      IPC.TASK_SPAWN_PROGRESS,
      // A hosted task detail's Browser button lights its badge from the set of
      // tasks holding their one browser surface OFFSCREEN, and only main can see
      // those. Without this channel the button in THIS window reads dark for a
      // browser that exists - which is the invisibility this whole mechanism was
      // built to remove, reappearing in one host.
      IPC.BROWSER_OFFSCREEN_SURFACES,
      // The same pill's badge and the cards' globes turn red while a page has
      // stopped, which main reports for every window (task #1226).
      IPC.BROWSER_CRASHED_SURFACES,
      // The agent list this window loaded at a launch is the last launch's. Main
      // says when its own read differs, and the Agent, Model and Permission
      // cells list again.
      IPC.AGENT_LIST_CHANGED,
    ],
  },
  'knowledge-graph': {
    kind: 'knowledge-graph',
    scope: 'global',
    title: msg`Knowledge Graph`,
    // Wider than tall: the surface is a canvas beside the answer rail, and the
    // map is far more readable with horizontal room than vertical.
    defaultBounds: { width: 1200, height: 820 },
    // Below this the canvas and the answer rail cannot both be useful.
    minSize: { width: 720, height: 480 },
    needsWebview: false,
    channels: [
      // A projection pass can take minutes on a cold corpus and finishes in the
      // background, so a detached window must be told rather than poll. Omitting
      // this leaves the pop-out permanently showing "building".
      IPC.KNOWLEDGE_GRAPH_CHANGED,
      // A first build's progress, carried by the push itself. Without it a
      // detached window's building card holds its first figure until the end.
      IPC.KNOWLEDGE_GRAPH_BUILD_PROGRESS,
      // Progress on an answer in flight. Declared here or a detached window
      // sits on a spinner while the main window watches the answer arrive.
      IPC.KNOWLEDGE_GRAPH_ANSWER_STREAM,
      IPC.CONFIG_CHANGED,
      ...DICTATION_CHANNELS,
      // The ask box picks who answers from the agent list, which at a launch is
      // the last launch's until main's own read says it differs.
      IPC.AGENT_LIST_CHANGED,
    ],
  },
  // The Workflows page: every project's workflows, and one open on its canvas
  // with its agent's terminal and the task windows opened over it.
  workflows: {
    kind: 'workflows',
    scope: 'global',
    title: msg`Workflows`,
    defaultBounds: { width: 1280, height: 820 },
    // The canvas beside the agent pane needs this much before either is useful.
    minSize: { width: 820, height: 520 },
    needsWebview: false,
    channels: [
      // Any workflow change, from the view, an agent or the engine: the list
      // and the open canvas reload from it.
      IPC.WORKFLOW_CHANGED,
      // The agent pane and the task windows are terminal hosts: the same
      // per-session pushes the 'monitor' window declares, for the same reasons.
      IPC.SESSION_ACTIVITY,
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      IPC.SESSION_QUEUE_CHANGED,
      IPC.SESSION_USAGE,
      IPC.SESSION_EVENT,
      IPC.SESSION_MESSAGE_TRAIL,
      IPC.SESSION_FIRST_OUTPUT,
      IPC.SESSION_PTY_RESIZED,
      IPC.TASK_SPAWN_PROGRESS,
      IPC.BROWSER_OFFSCREEN_SURFACES,
      IPC.BROWSER_CRASHED_SURFACES,
      IPC.CONFIG_CHANGED,
      IPC.AGENT_LIST_CHANGED,
      ...DICTATION_CHANNELS,
    ],
  },
  // A whole task detail in a window of its own (#1457): its Artifacts view, its
  // agent's terminal and its other panes. The board's window for the task closes
  // when this one reports it (task-detail/detail-owner-registry.ts).
  'task-detail': {
    kind: 'task-detail',
    scope: 'task',
    title: msg`Task`,
    resolveTitle: (params) => {
      const taskParams = params as PopOutTaskDetailParams;
      return formatTaskAnchor(taskParams.taskDisplayId, taskParams.taskTitle);
    },
    defaultBounds: { width: 1200, height: 820 },
    minSize: { width: 640, height: 420 },
    // The canvas viewer and the Browser pane are each a `<webview>`.
    needsWebview: true,
    channels: [
      // The Artifacts view follows each save, and an agent's `kangentic_artifact_open`.
      IPC.ARTIFACTS_CHANGED,
      IPC.ARTIFACTS_PUBLISH_ENDED,
      // The view stops showing a version being built once the turn that read the notes ends.
      IPC.ARTIFACTS_BUILD_ENDED,
      // The owner reads "Design guide updated" where the canvas is, when this task's agent changed it (#1510).
      IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED,
      // The task row itself: its title, column, PR and session.
      IPC.MONITOR_CHANGED,
      // The workflow pane follows the task, whoever moves it (#1351).
      IPC.WORKFLOW_CHANGED,
      // A task detail's terminals, for the reasons the 'monitor' window gives.
      IPC.SESSION_ACTIVITY,
      IPC.SESSION_MESSAGE_TRAIL,
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      IPC.SESSION_QUEUE_CHANGED,
      IPC.SESSION_USAGE,
      IPC.SESSION_EVENT,
      IPC.SESSION_FIRST_OUTPUT,
      IPC.SESSION_PTY_RESIZED,
      IPC.TASK_SPAWN_PROGRESS,
      // The Changes panel reloads from this.
      IPC.GIT_DIFF_CHANGED,
      // The agent's own Browser pane opens and closes here, where the task is.
      IPC.BROWSER_PANE_OPEN_REQUEST,
      IPC.BROWSER_PANE_CLOSE_REQUEST,
      IPC.BROWSER_OFFSCREEN_SURFACES,
      IPC.BROWSER_CRASHED_SURFACES,
      IPC.CONFIG_CHANGED,
      IPC.AGENT_LIST_CHANGED,
      ...DICTATION_CHANNELS,
    ],
  },
  // The shell pane beside a task's agent or a Command Terminal's (#1302). The
  // in-app pane hides while this window is open, and the shell keeps running
  // when it closes.
  shell: {
    kind: 'shell',
    scope: 'task',
    title: msg`Shell`,
    defaultBounds: { width: 900, height: 600 },
    minSize: { width: 480, height: 300 },
    needsWebview: false,
    channels: [
      // This window runs no App.tsx: its replica of the shell's row lives on these,
      // and the removal push is what closes it when the shell exits.
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      // The width-drift self-heal every terminal host declares (see 'monitor').
      IPC.SESSION_PTY_RESIZED,
      IPC.CONFIG_CHANGED,
      ...DICTATION_CHANNELS,
    ],
  },
  // The Command Terminal panel for ONE project, in a window of its own. Its
  // in-app panel does not mount while it is open; closing it brings the panel
  // back to the app while that project still has a terminal running.
  'command-terminal': {
    kind: 'command-terminal',
    scope: 'project',
    title: msg`Command Terminal`,
    defaultBounds: { width: 1180, height: 770 },
    // The app window's own floor (964 x 600) less the 64px app rail, which this
    // window does not draw. One terminal at the 630 x 200 pane floor fits
    // beside the rail; a window too small for the grid tiles every terminal
    // under the floor, as the panel does in a small app window.
    minSize: { width: 900, height: 600 },
    // Each terminal can hold its own Browser pane, a `<webview>`, in this window.
    needsWebview: true,
    resolveTitle: (params) => ({ ...COMMAND_TERMINAL_TITLE, values: { projectName: (params as PopOutProjectParams).projectName } }),
    channels: [
      IPC.POPOUT_COMMAND_TERMINAL_REVEAL,
      // This window runs no App.tsx, so it keeps its own session replica live
      // from the same pushes the main window's App.tsx maps.
      IPC.SESSION_STATUS,
      IPC.SESSION_REMOVED,
      IPC.SESSION_EXIT,
      // The pane's context bar.
      IPC.SESSION_USAGE,
      // The Stop control's activity mark.
      IPC.SESSION_ACTIVITY,
      // Lifts a terminal's launch overlay once its agent is on screen.
      IPC.SESSION_FIRST_OUTPUT,
      // The width-drift self-heal every terminal host declares (see 'monitor').
      // SESSION_DATA is not listed: main routes it to the renderers focused on
      // the session, and this window publishes its own focused set.
      IPC.SESSION_PTY_RESIZED,
      // The branch pills re-read HEAD on every diff-watcher fire.
      IPC.GIT_DIFF_CHANGED,
      // The rail's Earlier list.
      IPC.COMMAND_TERMINAL_HISTORY_CHANGED,
      IPC.CONFIG_CHANGED,
      ...DICTATION_CHANNELS,
      // Each terminal's own Browser pane mounts in this window while the panel
      // lives here: an agent's open_pane and close_pane reach it through these,
      // and the Running row's globe lights for a page running offscreen.
      IPC.BROWSER_PANE_OPEN_REQUEST,
      IPC.BROWSER_PANE_CLOSE_REQUEST,
      IPC.BROWSER_OFFSCREEN_SURFACES,
      // The Globe pill's badge and the Running row's globe turn red while the
      // page has stopped (task #1226).
      IPC.BROWSER_CRASHED_SURFACES,
      // The model and effort pickers read the agent list, which at a launch is
      // the last launch's until main's own read says it differs.
      IPC.AGENT_LIST_CHANGED,
    ],
  },
};
