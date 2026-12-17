import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore } from './hmr-store-pin';
import { reportRendererFailure } from '../utils/renderer-failure';
import { latestVersion, linkKey } from '../../shared/artifacts/local-artifacts';
import type { ViewerVersionRef } from '../../shared/artifacts/artifact-viewer-protocol';
import type { ArtifactNotesDraft } from '../components/artifacts/view/artifact-notes-model';
import type { ArtifactBuildEndedEvent, ArtifactImportFileInput, ArtifactPublishEndedEvent, ArtifactSendInput, ArtifactSendResult, LocalArtifact, LocalArtifactsChangedEvent } from '../../shared/types';

/**
 * One task's local artifacts (#1370), as main last listed them. Keyed by
 * project and task, because a retained task window shows a task of a project
 * the board is not on, and every call names the task's own project.
 */
export interface TaskLocalArtifacts {
  projectId: string;
  taskId: string;
  /** Newest first by last change. Null until the first list answers. */
  artifacts: LocalArtifact[] | null;
  /** The last list failed. The view says so and keeps what it had. */
  failed: boolean;
}

interface LocalArtifactsStore {
  byKey: Record<string, TaskLocalArtifacts>;
  /**
   * The number of the newest list asked for, per key. An answer to an older one
   * is dropped, so a slow list cannot put back a version a later one no longer has.
   */
  requestNumbers: Record<string, number>;
  /** List one task's artifacts and keep them. Every view that shows a task calls this. */
  fetchTask: (projectId: string, taskId: string) => Promise<void>;
  /** Re-list every task this store holds (the Fast Refresh re-sync). */
  loadKnownTasks: () => Promise<void>;
  /**
   * Main saved or deleted something. Only a task this store already holds is
   * listed again: the push reaches every window, and a task nobody shows has
   * nothing to bring up to date.
   */
  applyChanged: (event: LocalArtifactsChangedEvent) => void;
  /** Stop keeping a task, once nothing shows it. */
  forgetTask: (projectId: string, taskId: string) => void;
  deleteVersion: (projectId: string, taskId: string, artifactId: string, version: number) => Promise<void>;
  deletePreviousVersions: (projectId: string, taskId: string, artifactId: string, version: number) => Promise<void>;
  deleteArtifact: (projectId: string, taskId: string, artifactId: string) => Promise<void>;
  /**
   * An agent working on what the view sent, per task: the session that took
   * it and the artifact it is about. Set when a send reaches a running agent,
   * ended when main says the turn that read it ended (`applyBuildEnded`), or
   * when its session is gone (`endBuilding`).
   */
  building: Record<string, ArtifactBuilding>;
  /**
   * The last end per task that matched no build, kept for a send still waiting on its reply. The
   * reply comes after the paste's proof it submitted, and a short turn can end before that, so its
   * end can arrive first (`send`).
   */
  buildEndsAhead: Record<string, ArtifactBuildEndedEvent>;
  /**
   * The sends on their way per artifact, by `artifactSendKey`. Kept here, so
   * they outlive the view: a send can wait on an agent that is still starting,
   * and the view never waits on it.
   */
  sends: Record<string, ArtifactSendOnItsWay[]>;
  beginSend: (key: string, send: ArtifactSendOnItsWay) => void;
  /** Its picture is taken, so the canvas lets go of its marks. */
  endSendPicture: (key: string, sendId: string) => void;
  endSend: (key: string, sendId: string) => void;
  /** A blank canvas at v1, in this store's list once it answers. Rejects to its caller, which shows why. */
  newCanvas: (projectId: string, taskId: string) => Promise<LocalArtifact>;
  /** Each card's picture, by `artifactStillKey`. */
  stills: Record<string, ArtifactStill>;
  /** Draw a card's picture, or one version's, unless this save's is here. One that cannot be drawn leaves the card its icon. */
  loadStill: (projectId: string, artifact: LocalArtifact, version?: ViewerVersionRef) => Promise<void>;
  /** Send notes or an Edit. Rejects to its caller, which shows why. */
  send: (projectId: string, taskId: string, input: ArtifactSendInput) => Promise<ArtifactSendResult>;
  endBuilding: (projectId: string, taskId: string) => void;
  /** The turn that read a send ended. Ends the build only if it is still that send's. */
  applyBuildEnded: (event: ArtifactBuildEndedEvent) => void;
  /**
   * Bring a dropped file in. A file on disk gets an import id, so a copy to a
   * remote project's host reports its progress in `imports` and can be canceled.
   * A canceled one rejects with `ArtifactImportCanceled`. The artifact is in this store's list
   * once it answers.
   */
  importFile: (projectId: string, taskId: string, input: ArtifactImportFileInput) => Promise<LocalArtifact>;
  /** A dropped file copying now, per task. Kept here, so the bar and its Cancel outlive the view. */
  imports: Record<string, ArtifactImport>;
  cancelImport: (projectId: string, taskId: string) => Promise<void>;
  /** What each link opened in this run came to, by `artifactLinkCopyKey`. Kept here, so a copy outlives the view that asked. */
  linkCopies: Record<string, ArtifactLinkCopyState>;
  /**
   * Copy a link, unless it is copying already, and answer how that ended (null for the caller
   * that joined). Several links copy at once. It only records what it came to: what is on screen
   * is the view's to decide, so a copy that ends late moves nothing (#1470). `showsLive` says
   * whether the live page may show when the link can't be opened.
   */
  copyLink: (projectId: string, taskId: string, url: string, showsLive: boolean) => Promise<ArtifactLinkCopyState | null>;
  /**
   * Copy a link's Original again (#1370 [41]), while it has no version yet.
   * One retake per artifact at a time: asks while one runs make one more run
   * after it, since the page may have changed since the running copy began.
   * A failure keeps the copy the view already shows, so it is reported, not thrown.
   */
  retakeOriginal: (projectId: string, taskId: string, artifactId: string) => Promise<void>;
  /** Artifacts with a retake running, keyed `project:task:artifact`, so a card can say it is refreshing. */
  retaking: Record<string, true>;
  /** Artifacts asked to retake while one ran: one more run follows the running one. */
  retakeAgain: Record<string, true>;
  /**
   * Publishes the Design agent is working on (#1370 [85]), by `artifactSendKey`: the version asked
   * for. Main holds the truth, so a task's list reads it back, and a window that opens later shows it.
   */
  publishing: Record<string, number>;
  /** Ask the Design agent to publish one version. Rejects with the reason it could not be asked. */
  publish: (projectId: string, taskId: string, artifactId: string, version: number) => Promise<void>;
  /** A Publish ended, in any window. */
  applyPublishEnded: (event: ArtifactPublishEndedEvent) => void;
}

export interface ArtifactStill {
  /** The save it was drawn from. */
  savedAt: string;
  /** Null when there is nothing to draw, or it could not be. */
  dataUrl: string | null;
}

export interface ArtifactBuilding {
  sessionId: string;
  artifactId: string;
  /** The newest version when the send went, so the view knows whether the turn saved one. */
  latestAtSend: number | null;
  startedAt: number;
}

export interface ArtifactSendOnItsWay {
  id: string;
  /** The notes it carries, which the view no longer shows. Empty for an Edit. */
  noteIds: string[];
  /** What the canvas draws until this send's picture is taken. */
  picturing: ArtifactNotesDraft | null;
}

export interface ArtifactImport {
  importId: string;
  fileName: string;
  sentBytes: number;
  /** Null until the first progress, which only a copy to a host sends. */
  totalBytes: number | null;
  canceled: boolean;
}

/**
 * A link's copy, from the click on. `showsLive`: a link that can't be opened shows its live page.
 * False for the copy taken as a page that moved is left, so leaving it never brings it back.
 */
export type ArtifactLinkCopyState =
  | { status: 'copying'; showsLive: boolean }
  | { status: 'saved'; artifactId: string }
  | { status: 'unopened'; showsLive: boolean }
  | { status: 'failed'; error: unknown };

/** An import the person canceled: its caller shows nothing, since they asked for it. */
export class ArtifactImportCanceled extends Error {
  constructor() {
    super('The import was canceled.');
    this.name = 'ArtifactImportCanceled';
  }
}

export function localArtifactsKey(projectId: string, taskId: string): string {
  return `${projectId}:${taskId}`;
}

/** Where the store keeps an artifact's sends on their way. */
export function artifactSendKey(projectId: string, taskId: string, artifactId: string): string {
  return `${localArtifactsKey(projectId, taskId)}:${artifactId}`;
}

/** Where the store keeps a link's copy. Two spellings of one address are one link, as in main. */
export function artifactLinkCopyKey(projectId: string, taskId: string, url: string): string {
  return `${localArtifactsKey(projectId, taskId)}:${linkKey(url)}`;
}

/** Where the store keeps an artifact's card picture, or one version's. */
export function artifactStillKey(projectId: string, artifact: Pick<LocalArtifact, 'id' | 'taskId'>, version?: ViewerVersionRef): string {
  const card = `${localArtifactsKey(projectId, artifact.taskId)}:${artifact.id}`;
  return version === undefined ? card : `${card}:${version}`;
}

/** The save a picture is of, so it is drawn once. */
function shownSave(artifact: LocalArtifact, asked?: ViewerVersionRef): string {
  const shown = asked ?? latestVersion(artifact) ?? 'original';
  const savedAt = shown === 'original'
    ? artifact.original?.savedAt
    : artifact.versions.find((version) => version.number === shown)?.savedAt;
  return `${shown}:${savedAt ?? ''}`;
}

/** A record without one key, or the same record when it has none. */
function withoutKey<Value>(record: Record<string, Value>, key: string): Record<string, Value> {
  if (!(key in record)) return record;
  const left = { ...record };
  delete left[key];
  return left;
}

/** The store without one Publish, unless a later one of that artifact replaced it. */
function withoutPublishing(publishing: Record<string, number>, key: string, version: number): { publishing: Record<string, number> } | Record<string, never> {
  if (publishing[key] !== version) return {};
  const left = { ...publishing };
  delete left[key];
  return { publishing: left };
}

/** One task's running Publishes as main listed them, the other tasks' left as they are. */
function withTaskPublishing(publishing: Record<string, number>, taskKey: string, running: { artifactId: string; version: number }[]): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [key, version] of Object.entries(publishing)) {
    if (!key.startsWith(`${taskKey}:`)) next[key] = version;
  }
  for (const entry of running) next[`${taskKey}:${entry.artifactId}`] = entry.version;
  return next;
}

/** Newest change first, so the overview leads with what an agent touched last. */
function newestFirst(artifacts: LocalArtifact[]): LocalArtifact[] {
  return [...artifacts].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/**
 * The lists with an artifact main just answered with, so a view can open it before the list that
 * follows the save answers. Any list asked for earlier is dropped (`requestNumbers`), since it
 * could be read before the save and would take the artifact away again.
 */
function withArtifact(state: LocalArtifactsStore, key: string, artifact: LocalArtifact): Partial<LocalArtifactsStore> {
  const held = state.byKey[key];
  if (!held?.artifacts) return {};
  const others = held.artifacts.filter((entry) => entry.id !== artifact.id);
  return {
    requestNumbers: { ...state.requestNumbers, [key]: (state.requestNumbers[key] ?? 0) + 1 },
    byKey: { ...state.byKey, [key]: { ...held, artifacts: newestFirst([...others, artifact]) } },
  };
}

const localArtifactsStoreInitializer: StateCreator<LocalArtifactsStore> = (set, get) => ({
  byKey: {},
  requestNumbers: {},

  fetchTask: async (projectId, taskId) => {
    const key = localArtifactsKey(projectId, taskId);
    const requestNumber = (get().requestNumbers[key] ?? 0) + 1;
    set((state) => ({
      requestNumbers: { ...state.requestNumbers, [key]: requestNumber },
      byKey: state.byKey[key]
        ? state.byKey
        : { ...state.byKey, [key]: { projectId, taskId, artifacts: null, failed: false } },
    }));
    let artifacts: LocalArtifact[] | null = null;
    // Read beside the list: a Publish that started in another window, or before a reload.
    const publishingRead = window.electronAPI.localArtifacts.publishing(taskId, projectId).catch((error: unknown) => {
      reportRendererFailure('local-artifacts', 'publishing', error);
      return null;
    });
    try {
      artifacts = newestFirst(await window.electronAPI.localArtifacts.list(taskId, projectId));
    } catch (error) {
      reportRendererFailure('local-artifacts', 'list', error);
    }
    const running = await publishingRead;
    set((state) => {
      // A newer list was asked for, or the task was let go meanwhile.
      if (state.requestNumbers[key] !== requestNumber || !state.byKey[key]) return state;
      const previous = state.byKey[key];
      return {
        ...(running ? { publishing: withTaskPublishing(state.publishing, key, running) } : {}),
        byKey: {
          ...state.byKey,
          [key]: artifacts
            ? { ...previous, artifacts, failed: false }
            : { ...previous, failed: true },
        },
      };
    });
  },

  loadKnownTasks: async () => {
    const entries = Object.values(get().byKey);
    await Promise.all(entries.map((entry) => get().fetchTask(entry.projectId, entry.taskId)));
  },

  applyChanged: (event) => {
    if (!get().byKey[localArtifactsKey(event.projectId, event.taskId)]) return;
    // One artifact or all of them: the list is small and read from disk, so
    // the whole task is listed again either way.
    void get().fetchTask(event.projectId, event.taskId);
  },

  forgetTask: (projectId, taskId) => {
    const key = localArtifactsKey(projectId, taskId);
    set((state) => {
      if (!state.byKey[key]) return state;
      const byKey = { ...state.byKey };
      delete byKey[key];
      return { byKey };
    });
  },

  // A delete rejects to its caller, which shows why. Main announces what it
  // removed, and that push lists the task again.
  deleteVersion: async (projectId, taskId, artifactId, version) => {
    await window.electronAPI.localArtifacts.deleteVersion(taskId, artifactId, version, projectId);
  },

  deletePreviousVersions: async (projectId, taskId, artifactId, version) => {
    await window.electronAPI.localArtifacts.deletePreviousVersions(taskId, artifactId, version, projectId);
  },

  deleteArtifact: async (projectId, taskId, artifactId) => {
    await window.electronAPI.localArtifacts.delete(taskId, artifactId, projectId);
  },

  newCanvas: async (projectId, taskId) => {
    const artifact = await window.electronAPI.localArtifacts.newCanvas(taskId, projectId);
    set((state) => withArtifact(state, localArtifactsKey(projectId, taskId), artifact));
    get().applyChanged({ projectId, taskId, artifactId: artifact.id, version: null });
    return artifact;
  },

  stills: {},

  loadStill: async (projectId, artifact, version) => {
    const key = artifactStillKey(projectId, artifact, version);
    const savedAt = shownSave(artifact, version);
    if (get().stills[key]?.savedAt === savedAt) return;
    let dataUrl: string | null = null;
    try {
      dataUrl = await window.electronAPI.localArtifacts.still(artifact.taskId, artifact.id, projectId, version);
    } catch {
      // report-ok: main's IPC wrap reports a handler's rejection; the card keeps its icon.
    }
    set((state) => ({ stills: { ...state.stills, [key]: { savedAt, dataUrl } } }));
  },

  building: {},

  buildEndsAhead: {},

  sends: {},

  beginSend: (key, send) => set((state) => ({ sends: { ...state.sends, [key]: [...(state.sends[key] ?? []), send] } })),

  endSendPicture: (key, sendId) => set((state) => ({
    sends: { ...state.sends, [key]: (state.sends[key] ?? []).map((send) => (send.id === sendId ? { ...send, picturing: null } : send)) },
  })),

  endSend: (key, sendId) => set((state) => {
    const sends = { ...state.sends };
    const left = (sends[key] ?? []).filter((send) => send.id !== sendId);
    if (left.length > 0) sends[key] = left;
    else delete sends[key];
    return { sends };
  }),

  send: async (projectId, taskId, input) => {
    const key = localArtifactsKey(projectId, taskId);
    const artifact = get().byKey[key]?.artifacts?.find((entry) => entry.id === input.artifactId) ?? null;
    const latestAtSend = artifact ? latestVersion(artifact) : null;
    set((state) => ({ buildEndsAhead: withoutKey(state.buildEndsAhead, key) }));
    const result = await window.electronAPI.localArtifacts.send(taskId, input, projectId);
    if (result.outcome === 'sent' && result.sessionId) {
      const sessionId = result.sessionId;
      set((state) => ({ building: { ...state.building, [key]: { sessionId, artifactId: input.artifactId, latestAtSend, startedAt: Date.now() } } }));
      const endAhead = get().buildEndsAhead[key];
      if (endAhead && endAhead.sessionId === sessionId && endAhead.artifactId === input.artifactId) {
        set((state) => ({ buildEndsAhead: withoutKey(state.buildEndsAhead, key) }));
        // The turn that read it already ended. The build still shows for a render first: the view
        // says "ended without saving a version" only when a build it drew goes away.
        setTimeout(() => get().applyBuildEnded(endAhead), 0);
      }
    }
    return result;
  },

  endBuilding: (projectId, taskId) => {
    const key = localArtifactsKey(projectId, taskId);
    set((state) => {
      if (!state.building[key]) return state;
      const building = { ...state.building };
      delete building[key];
      return { building };
    });
  },

  applyBuildEnded: (event) => {
    const key = localArtifactsKey(event.projectId, event.taskId);
    set((state) => {
      const current = state.building[key];
      // No build yet: the send's reply may still be on its way, so its end waits for it.
      if (!current) return { buildEndsAhead: { ...state.buildEndsAhead, [key]: event } };
      // A later send to another artifact or agent is building now, and this end is not its.
      if (current.sessionId !== event.sessionId || current.artifactId !== event.artifactId) return state;
      const building = { ...state.building };
      delete building[key];
      return { building };
    });
  },

  imports: {},

  importFile: async (projectId, taskId, input) => {
    const key = localArtifactsKey(projectId, taskId);
    const keep = (artifact: LocalArtifact): LocalArtifact => {
      set((state) => withArtifact(state, key, artifact));
      get().applyChanged({ projectId, taskId, artifactId: artifact.id, version: null });
      return artifact;
    };
    if (!('sourcePath' in input)) return keep(await window.electronAPI.localArtifacts.importFile(taskId, input, projectId));
    const importId = crypto.randomUUID();
    const setImport = (update: (current: ArtifactImport) => ArtifactImport) => set((state) => {
      const current = state.imports[key];
      if (!current || current.importId !== importId) return state;
      return { imports: { ...state.imports, [key]: update(current) } };
    });
    set((state) => ({ imports: { ...state.imports, [key]: { importId, fileName: input.fileName, sentBytes: 0, totalBytes: null, canceled: false } } }));
    // Main sends progress only to the window that dropped the file, so this window listens for its own.
    const unsubscribe = window.electronAPI.localArtifacts.onImportProgress((progress) => {
      if (progress.importId !== importId) return;
      setImport((current) => ({ ...current, sentBytes: progress.sentBytes, totalBytes: progress.totalBytes }));
    });
    try {
      return keep(await window.electronAPI.localArtifacts.importFile(taskId, { ...input, importId }, projectId));
    } catch (error) {
      if (get().imports[key]?.importId === importId && get().imports[key]?.canceled) throw new ArtifactImportCanceled();
      throw error;
    } finally {
      unsubscribe();
      set((state) => {
        if (state.imports[key]?.importId !== importId) return state;
        const imports = { ...state.imports };
        delete imports[key];
        return { imports };
      });
    }
  },

  cancelImport: async (projectId, taskId) => {
    const key = localArtifactsKey(projectId, taskId);
    const running = get().imports[key];
    if (!running || running.canceled) return;
    set((state) => ({ imports: { ...state.imports, [key]: { ...running, canceled: true } } }));
    await window.electronAPI.localArtifacts.cancelImport(running.importId, projectId);
  },

  linkCopies: {},

  copyLink: async (projectId, taskId, url, showsLive) => {
    const copyKey = artifactLinkCopyKey(projectId, taskId, url);
    const running = get().linkCopies[copyKey];
    if (running?.status === 'copying') {
      // Opened again while it copies, perhaps as its live page was left: it may show live again.
      if (showsLive && !running.showsLive) set((state) => ({ linkCopies: { ...state.linkCopies, [copyKey]: { status: 'copying', showsLive: true } } }));
      return null;
    }
    set((state) => ({ linkCopies: { ...state.linkCopies, [copyKey]: { status: 'copying', showsLive } } }));
    let ended: ArtifactLinkCopyState;
    let saved: LocalArtifact | null = null;
    try {
      const copy = await window.electronAPI.localArtifacts.snapshotOriginal(taskId, url, projectId);
      if (copy.outcome === 'saved') {
        saved = copy.artifact;
        ended = { status: 'saved', artifactId: copy.artifact.id };
      } else {
        const asked = get().linkCopies[copyKey];
        ended = { status: 'unopened', showsLive: asked?.status === 'copying' ? asked.showsLive : showsLive };
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection; the view or a toast says why it failed
      ended = { status: 'failed', error };
    }
    // One write: the view opens the artifact the moment both the copy and its place in the list are in.
    set((state) => ({
      ...(saved ? withArtifact(state, localArtifactsKey(projectId, taskId), saved) : {}),
      linkCopies: { ...state.linkCopies, [copyKey]: ended },
    }));
    if (saved) get().applyChanged({ projectId, taskId, artifactId: saved.id, version: null });
    return ended;
  },

  retaking: {},
  retakeAgain: {},

  publishing: {},

  publish: async (projectId, taskId, artifactId, version) => {
    const key = artifactSendKey(projectId, taskId, artifactId);
    set((state) => ({ publishing: { ...state.publishing, [key]: version } }));
    try {
      await window.electronAPI.localArtifacts.publish(taskId, artifactId, version, projectId);
    } catch (error) {
      set((state) => withoutPublishing(state.publishing, key, version));
      throw error;
    }
  },

  applyPublishEnded: (event) => {
    set((state) => withoutPublishing(state.publishing, artifactSendKey(event.projectId, event.taskId, event.artifactId), event.version));
  },

  retakeOriginal: async (projectId, taskId, artifactId) => {
    const key = artifactSendKey(projectId, taskId, artifactId);
    // A copy already running started before this ask: a person who signed in
    // since needs the page as it is now, so one more copy follows it.
    if (get().retaking[key]) {
      set((state) => ({ retakeAgain: { ...state.retakeAgain, [key]: true } }));
      return;
    }
    set((state) => ({ retaking: { ...state.retaking, [key]: true } }));
    try {
      for (;;) {
        try {
          // Main announces a retake that wrote, and that push lists the task again.
          await window.electronAPI.localArtifacts.retakeOriginal(taskId, artifactId, projectId);
        } catch (error) {
          reportRendererFailure('local-artifacts', 'retake-original', error);
        }
        if (!get().retakeAgain[key]) break;
        set((state) => {
          const retakeAgain = { ...state.retakeAgain };
          delete retakeAgain[key];
          return { retakeAgain };
        });
      }
    } finally {
      set((state) => {
        const retaking = { ...state.retaking };
        delete retaking[key];
        return { retaking };
      });
    }
  },
});

const createLocalArtifactsStore = () => create<LocalArtifactsStore>(localArtifactsStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's other runtime exports are pure key helpers, so it is not a React
// Fast Refresh boundary. Pin the instance so an open Artifacts view
// and the push subscription in App.tsx never hold two different stores.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedLocalArtifactsStore: ReturnType<typeof createLocalArtifactsStore> | undefined = import.meta.hot?.data?.localArtifactsStore;
if (preservedLocalArtifactsStore) refreshPinnedStore(preservedLocalArtifactsStore, localArtifactsStoreInitializer);

export const useLocalArtifactsStore = preservedLocalArtifactsStore ?? createLocalArtifactsStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.localArtifactsStore = useLocalArtifactsStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
