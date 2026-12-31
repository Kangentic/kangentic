import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore, sharedModuleState } from './hmr-store-pin';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { BoardsByProject, CreatedProjectBoard, PausedTasksByProject, ProjectBoardDeleteResult, Project, ProjectCreateInput, ProjectFolderLeft, ProjectGroup, ProjectGroupCreateInput, ProjectRelocateOptions, ProjectRelocateResult, ProjectOpenByPathOverrides, ProjectPathProbe, ProjectEnsureGitResult } from '../../shared/types';
import { PROJECT_BEING_DELETED_PREFIX, PROJECT_PATH_MISSING_PREFIX, PROJECT_NOT_FOUND_PREFIX } from '../../shared/ipc-channels';
import { describeIpcError, ipcFailureToastFields } from '../lib/ipc-error';
import { reportRendererFailure } from '../utils/renderer-failure';
// Not `./session-store` directly: that would close an import cycle whose
// circular-import invalidate full-reloads the dev page. See the module docblock.
import { killTransientSessionForProject } from './session-lifecycle-hooks';
import { useConfigStore } from './config-store';
import { useToastStore } from './toast-store';
import { dropProject as dropProjectCache } from './project-cache';
import { nextProjectToOpen } from '../utils/next-project';

/**
 * What `openProject` actually did. `openProject` never throws: every failure is
 * reported where it happens (a toast, or `missingPathProject` for the "Locate
 * Folder..." dialog) and reflected in the outcome instead. Callers branch on
 * this so they do not act as though a switch landed when it did not, which is
 * what `board-config-slice.ts` applying config against the wrong project, and
 * `ProjectPathMissingDialog` toasting success for a re-open that never
 * happened, both used to do. A caller that only needs "did it open" compares
 * against `'opened'`; the three failure values are diagnostic.
 */
export type OpenProjectOutcome = 'opened' | 'missing-path' | 'not-found' | 'failed';

/**
 * Say that a sidebar change did not save. Each caller wrote the change into the
 * list before main answered and has just reloaded the list to undo it, so
 * without this a rename or a drag snaps back with no word. `title` is already
 * translated by the caller.
 */
function toastRevertedChange(title: string, error: unknown): void {
  useToastStore.getState().addToast({ title, ...ipcFailureToastFields(error), variant: 'error' });
}

// Hydration gate: tracks whether both loadProjects() and loadCurrent() have
// resolved at least once. Kept out of the store interface, in one object every
// evaluation of this module shares (`sharedModuleState`), so the pin's refreshed
// actions read the gates the earlier ones set. The vite:afterUpdate handler in
// App.tsx also re-calls both methods after every reload.
const projectModuleState = sharedModuleState(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'projectModuleState',
  () => ({
    projectsReady: false,
    currentReady: false,
    /** Projects main is still deleting. Their rows are already gone here, and no read of main's list brings one back. */
    deletingProjectIds: new Set<string>(),
  }),
);

interface ProjectStore {
  projects: Project[];
  groups: ProjectGroup[];
  currentProject: Project | null;
  loading: boolean;
  hydrated: boolean;
  /** Project whose registered folder no longer exists on disk; drives the "Locate Folder..." dialog. */
  missingPathProject: Project | null;

  loadProjects: () => Promise<void>;
  createProject: (input: ProjectCreateInput) => Promise<Project>;
  /**
   * Take a project out of the list at once, open the next one if it was open, and have main delete it.
   * Resolves when main is done, up to 30 seconds later while another program holds its folder, with the
   * folder that stayed on disk or null. Rejects when the delete failed, with the project back in the list.
   */
  deleteProject: (id: string) => Promise<ProjectFolderLeft | null>;
  openProject: (id: string) => Promise<OpenProjectOutcome>;
  /**
   * Opens an already-registered path via `openProject`, or registers a new one.
   * The two branches fail differently, so a caller needs to handle both. For an
   * already-registered path this resolves to `null` and never throws, because
   * the inner `openProject` has already reported why (a toast, or the
   * missing-path dialog); stop rather than proceed as though a project opened.
   * Registering a NEW path still throws if `projects.openByPath` rejects, so
   * keep that call in a try/catch and report the error yourself.
   */
  openProjectByPath: (folderPath: string, overrides?: ProjectOpenByPathOverrides) => Promise<Project | null>;
  probePath: (folderPath: string) => Promise<ProjectPathProbe>;
  /** Make sure a picked folder is covered by git, initialising a repo when it is not. */
  ensureGit: (folderPath: string) => Promise<ProjectEnsureGitResult>;
  reorderProjects: (ids: string[]) => Promise<void>;
  renameProject: (id: string, name: string) => Promise<void>;
  relocateProject: (id: string, newPath: string, options?: ProjectRelocateOptions) => Promise<ProjectRelocateResult>;
  setMissingPathProject: (project: Project | null) => void;
  setProjectGroup: (projectId: string, groupId: string | null) => Promise<void>;
  /**
   * The project-row defaults a new session starts with. Each writes the row and
   * applies the returned row to BOTH `projects` and, when it is the open project,
   * `currentProject`. Refreshing only `currentProject` left the list stale, and
   * `openProject` copies its row from the list, so the old value came back on the
   * next switch while spawns used the saved one.
   */
  setDefaultAgent: (id: string, agentName: string) => Promise<void>;
  setDefaultModel: (id: string, model: string | null) => Promise<void>;
  setDefaultEffort: (id: string, effort: string | null) => Promise<void>;
  loadCurrent: () => Promise<void>;
  /**
   * Called after the list was reloaded following something that can take the open project away (a delete, an
   * SSH host's removal or Clear data). When the open project is no longer listed it opens the most recently
   * opened one that is, and only if none is left does the app drop to its empty state. The old project stays
   * current until the next one opens, so nothing paints with the app-wide theme in between: a project's theme
   * is its own, and the default is only for when there is no project at all.
   */
  settleOpenProject: () => Promise<void>;

  /** Every project's paused cards, for the sidebar's paused count. A project with none is absent. */
  pausedTasksByProject: PausedTasksByProject;
  loadPausedTasks: () => Promise<void>;
  /** Takes main's pushed map, keeping the array of every project whose cards did not change. */
  applyPausedTasks: (pausedTasks: PausedTasksByProject) => void;

  /** Every project's boards, closed projects included. A project whose database cannot be read is absent. */
  boardsByProject: BoardsByProject;
  loadProjectBoards: () => Promise<void>;
  applyProjectBoards: (boards: BoardsByProject) => void;
  /** Make a board, copying `sourceBoardId`'s columns when given. The caller shows a failure. */
  createBoard: (projectId: string, input: { name: string; sourceBoardId?: string }) => Promise<CreatedProjectBoard>;
  /** `notSavedReason` says why `kangentic.json` was not written, or null. */
  renameBoard: (projectId: string, boardId: string, name: string) => Promise<{ notSavedReason: string | null }>;
  reorderBoards: (projectId: string, boardIds: string[]) => Promise<{ notSavedReason: string | null }>;
  deleteBoard: (projectId: string, boardId: string) => Promise<ProjectBoardDeleteResult>;

  // Group actions
  loadGroups: () => Promise<void>;
  createGroup: (input: ProjectGroupCreateInput) => Promise<ProjectGroup>;
  updateGroup: (id: string, name: string) => Promise<ProjectGroup>;
  deleteGroup: (id: string) => Promise<void>;
  reorderGroups: (ids: string[]) => Promise<void>;
  toggleGroupCollapsed: (id: string) => Promise<void>;
}

/**
 * A state updater that swaps a row main just returned into both copies of it.
 * Replace only: a row missing from the list is not added, since a defaults write
 * is no reason to grow the sidebar. The `Project` type on the IPC is the
 * repository's cast; its SELECT returns undefined for an id deleted under the
 * write, and that leaves the state untouched.
 */
function withProjectRow(updated: Project | undefined) {
  return (state: ProjectStore): Partial<ProjectStore> => {
    // Returning the same state object is Zustand's no-op: no listener fires.
    if (!updated) return state;
    return {
      projects: state.projects.map((project) => (project.id === updated.id ? updated : project)),
      currentProject: state.currentProject?.id === updated.id ? updated : state.currentProject,
    };
  };
}

/**
 * Main pushes a whole map (paused cards, boards) whenever any project's entry
 * changes. Every sidebar row selects its own project's entry, so a project
 * whose entry is the same keeps the object it had and its row does not re-render.
 */
export function mergeByProject<Entry>(previous: Record<string, Entry>, next: Record<string, Entry>): Record<string, Entry> {
  const merged: Record<string, Entry> = {};
  let changed = Object.keys(previous).length !== Object.keys(next).length;
  for (const [projectId, entries] of Object.entries(next)) {
    const kept = previous[projectId];
    if (kept && JSON.stringify(kept) === JSON.stringify(entries)) {
      merged[projectId] = kept;
    } else {
      merged[projectId] = entries;
      changed = true;
    }
  }
  return changed ? merged : previous;
}

const projectStoreInitializer: StateCreator<ProjectStore> = (set, get) => ({
  projects: [],
  groups: [],
  currentProject: null,
  loading: false,
  hydrated: false,
  missingPathProject: null,
  pausedTasksByProject: {},
  boardsByProject: {},

  loadProjects: async () => {
    set({ loading: true });
    // The catch is what stops a rejection from stranding the whole app on its
    // loading spinner: without it `loading` stays true and `hydrated` never
    // flips, so App.tsx never runs hydrateView either. The main process now
    // degrades this read rather than rejecting (see src/main/db/soft-db.ts),
    // but a permanent spinner is the wrong answer to ANY failure here.
    let projects: Project[] = [];
    try {
      projects = await window.electronAPI.projects.list();
    } catch (error) {
      console.error('[project-store] Failed to load projects:', describeIpcError(error));
      reportRendererFailure('projects', 'list', error);
    }
    projectModuleState.projectsReady = true;
    // Only while a delete is in flight: otherwise the store keeps the very array main answered with.
    if (projectModuleState.deletingProjectIds.size > 0) {
      projects = projects.filter((project) => !projectModuleState.deletingProjectIds.has(project.id));
    }
    set({ projects, loading: false, hydrated: projectModuleState.projectsReady && projectModuleState.currentReady });
  },

  createProject: async (input) => {
    const project = await window.electronAPI.projects.create(input);
    set((s) => ({ projects: [project, ...s.projects] }));
    return project;
  },

  deleteProject: async (id) => {
    killTransientSessionForProject(id);
    projectModuleState.deletingProjectIds.add(id);
    let folderLeft: ProjectFolderLeft | null;
    try {
      // Main starts first: its delete lets go of the open board before the next project opens on it.
      const deletion = window.electronAPI.projects.delete(id);
      // report-ok: awaited below. This only keeps a rejection that lands before then from going unhandled.
      deletion.catch(() => undefined);
      // The open project stays current until `settleOpenProject` has opened the next one, so there is no
      // empty frame that paints the app-wide theme.
      set((state) => ({ projects: state.projects.filter((project) => project.id !== id) }));
      await get().settleOpenProject();
      ({ folderLeft } = await deletion);
    } catch (error) {
      projectModuleState.deletingProjectIds.delete(id);
      await get().loadProjects();
      throw error;
    }
    projectModuleState.deletingProjectIds.delete(id);
    // Drop the deleted project's remembered active task. Stale entries are
    // harmless (they'd never match a real session) but accumulate over time.
    const existing = useConfigStore.getState().config.lastActiveTaskByProject ?? {};
    if (existing[id] !== undefined) {
      const { [id]: _removed, ...remaining } = existing;
      useConfigStore.setState((state) => ({
        config: { ...state.config, lastActiveTaskByProject: remaining },
        globalConfig: { ...state.globalConfig, lastActiveTaskByProject: remaining },
      }));
      window.electronAPI.config.set({ lastActiveTaskByProject: remaining });
    }
    // The deleted project's collapsed columns go with it. A dictionary path, so
    // the write replaces the map and the entry is gone from disk too.
    const collapsedColumns = useConfigStore.getState().globalConfig.collapsedColumnsByProject ?? {};
    if (collapsedColumns[id] !== undefined) {
      const { [id]: _removedColumns, ...collapsedColumnsByProject } = collapsedColumns;
      useConfigStore.setState((state) => ({
        config: { ...state.config, collapsedColumnsByProject },
        globalConfig: { ...state.globalConfig, collapsedColumnsByProject },
      }));
      window.electronAPI.config.set({ collapsedColumnsByProject });
    }
    useConfigStore.getState().clearOpenBoard(id);
    useConfigStore.getState().setProjectFolded(id, false);
    // Drop the warm-switch cache entry. Mirrors the main-side
    // `recoveredProjects.delete(id)` in cleanupProject so a future project
    // sharing the same id (extremely unlikely, but possible after a manual
    // re-add) starts cold.
    dropProjectCache(id);
    return folderLeft;
  },

  openProject: async (id) => {
    // Transient (Command Terminal) sessions stay tracked per (project, slot) in
    // the session store and survive the switch; the command bar closes on project
    // change (useCommandBar) and its windows rebind to the new project's slots on
    // reopen, so there is no singleton pointer to stash/restore here.
    try {
      await window.electronAPI.projects.open(id);
    } catch (err) {
      if (err instanceof Error && err.message.includes(PROJECT_PATH_MISSING_PREFIX)) {
        // The project's folder was moved or renamed on disk. Surface the
        // "Locate Folder..." dialog instead of a generic failure.
        let project = get().projects.find((candidate) => candidate.id === id) ?? null;
        if (!project) {
          // The renderer's own list is stale - the same staleness class as
          // the not-found branch below, just caught by a different sentinel.
          // Without this, `missingPathProject` is set to null, the dialog
          // never renders, and the click reads as doing nothing.
          await get().loadProjects();
          project = get().projects.find((candidate) => candidate.id === id) ?? null;
        }
        if (!project) {
          // Main confirmed the row exists (it threw the path-missing
          // sentinel, not not-found) - the renderer simply has nothing to
          // put in the dialog even after a refetch. Report it and stop;
          // 'not-found' would tell the caller a different, false story.
          // A static message here, not describeIpcError(err): this err's
          // message IS the PROJECT_PATH_MISSING_PREFIX sentinel, which
          // describeIpcError has no reason to know how to strip, so
          // interpolating it would leak the raw token into the toast.
          // A new error, not `err`: the reporter drops a rejection main's wrap
          // saw, and what failed here is the renderer's list, not the handler.
          reportRendererFailure('projects', 'open_missing_row', new Error('The project list holds no row for a project whose folder main reports missing.'));
          useToastStore.getState().addToast({
            title: i18n._(msg`Couldn't open project`),
            message: i18n._(msg`Its record could not be found after refreshing the project list.`),
            variant: 'error',
          });
          return 'failed';
        }
        set({ missingPathProject: project });
        return 'missing-path';
      }

      if (err instanceof Error && err.message.includes(PROJECT_NOT_FOUND_PREFIX)) {
        // Sentry DESKTOP-V: the renderer's project list outlived the row
        // behind it. Refetch the whole list rather than dropping just this
        // row - the production repro clicked five different stale rows in
        // three seconds, so healing one at a time would leave the rest
        // clickable-but-broken.
        await get().loadProjects();
        await get().loadCurrent();
        const stillListed = get().projects.some((candidate) => candidate.id === id);
        // Listed after a refetch and still not found: main disagrees with its own
        // list. A new error, since the reporter drops the rejection main saw.
        if (stillListed) {
          reportRendererFailure('projects', 'open_not_found_listed', new Error('Main lists a project it cannot find.'));
        }
        useToastStore.getState().addToast({
          title: i18n._(msg`Project not available`),
          // Not describeIpcError(err) in the stillListed branch: this err's
          // message IS the PROJECT_NOT_FOUND_PREFIX sentinel, which
          // describeIpcError has no reason to know how to strip, so
          // interpolating it would leak the raw token into the toast.
          message: stillListed
            // The refetch still lists it: this is a main-side
            // inconsistency, not a stale renderer, and the "gone" story
            // would be false.
            ? i18n._(msg`The project list may be out of sync. Try again.`)
            : i18n._(msg`The list has been refreshed.`),
          variant: 'error',
        });
        return 'not-found';
      }

      // Its row is listed until the delete ends, so there is nothing to refetch.
      if (err instanceof Error && err.message.includes(PROJECT_BEING_DELETED_PREFIX)) {
        useToastStore.getState().addToast({
          title: i18n._(msg`Couldn't open project`),
          message: i18n._(msg`This project is being deleted.`),
          variant: 'error',
        });
        return 'failed';
      }

      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't open project`),
        ...ipcFailureToastFields(err),
        variant: 'error',
      });
      return 'failed';
    }
    // The `getCurrent()` fallback is reached exactly when the renderer's cached
    // list has not caught up with the row main just opened, which is the same
    // staleness this whole change exists for. It sits outside the try above, so
    // an unguarded rejection here would escape as a thrown `openProject` - the
    // one thing the five de-catched call sites no longer handle.
    let project = get().projects.find((candidate) => candidate.id === id) ?? null;
    if (!project) {
      try {
        project = await window.electronAPI.projects.getCurrent();
      } catch (err) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
        useToastStore.getState().addToast({
          title: i18n._(msg`Couldn't open project`),
          ...ipcFailureToastFields(err),
          variant: 'error',
        });
        return 'failed';
      }
    }
    set({ currentProject: project });
    return 'opened';
  },

  openProjectByPath: async (folderPath, overrides) => {
    const { projects } = get();
    const normalized = folderPath.replace(/\\/g, '/');
    const existing = projects.find(
      (project) => project.path.replace(/\\/g, '/') === normalized,
    );

    if (existing) {
      // openProject has already reported any failure itself (a toast, or the
      // missing-path dialog); null tells the caller to stop rather than
      // proceed as though the project opened.
      const outcome = await get().openProject(existing.id);
      return outcome === 'opened' ? existing : null;
    }

    const project = await window.electronAPI.projects.openByPath(folderPath, overrides);
    await get().loadProjects();
    await get().loadCurrent();
    return project;
  },

  probePath: (folderPath) => window.electronAPI.projects.probePath(folderPath),

  ensureGit: (folderPath) => window.electronAPI.projects.ensureGit(folderPath),

  reorderProjects: async (ids) => {
    // Optimistic update: reorder projects array and update position fields
    const { projects } = get();
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const reordered = ids
      .map((id, index) => {
        const project = projectById.get(id);
        return project ? { ...project, position: index } : undefined;
      })
      .filter((p): p is Project => p !== undefined);
    set({ projects: reordered });
    try {
      await window.electronAPI.projects.reorder(ids);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast says the order did not save.
      await get().loadProjects();
      toastRevertedChange(i18n._(msg`Couldn't reorder projects`), error);
    }
  },

  renameProject: async (id, name) => {
    // Optimistic update
    set((state) => ({
      projects: state.projects.map((project) =>
        project.id === id ? { ...project, name } : project,
      ),
      currentProject: state.currentProject?.id === id
        ? { ...state.currentProject, name }
        : state.currentProject,
    }));
    try {
      await window.electronAPI.projects.rename(id, name);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast says the name did not save.
      await get().loadProjects();
      toastRevertedChange(i18n._(msg`Couldn't rename project`), error);
    }
  },

  relocateProject: async (id, newPath, options) => {
    // No optimistic update: validation failures (path missing, already
    // registered to another project) are expected user-facing errors.
    killTransientSessionForProject(id);
    const previousPath = get().projects.find((project) => project.id === id)?.path ?? null;
    const result = await window.electronAPI.projects.relocate(id, newPath, options);
    const updated = result.project;
    set((state) => ({
      projects: state.projects.map((project) => (project.id === id ? updated : project)),
      currentProject: state.currentProject?.id === id ? updated : state.currentProject,
      missingPathProject: state.missingPathProject?.id === id ? null : state.missingPathProject,
    }));
    // The Settings panel is keyed by path and resolves its project by path, never
    // falling back to another one. Re-key it now, or between this update and the
    // re-open below its target matches no row and the project tabs go blank.
    // The initial tab is cleared because SettingsPanel applies it on any path
    // change, and one left by an earlier open (the New Task pencil's 'agent')
    // would move the panel off the tab the user relocated from.
    const settings = useConfigStore.getState();
    if (previousPath && settings.projectSettingsPath === previousPath) {
      useConfigStore.setState({
        projectSettingsPath: updated.path,
        projectSettingsProjectName: updated.name,
        projectSettingsInitialTab: null,
      });
    }
    // Re-open through the normal flow so the main process re-attaches the
    // board config watcher and re-runs session recovery at the new path.
    if (get().currentProject?.id === id) {
      await get().openProject(id);
    }
    return result;
  },

  setMissingPathProject: (project) => {
    set({ missingPathProject: project });
  },

  setProjectGroup: async (projectId, groupId) => {
    // Optimistic update
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, group_id: groupId } : p,
      ),
    }));
    try {
      await window.electronAPI.projects.setGroup(projectId, groupId);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast says the move did not save.
      await get().loadProjects();
      toastRevertedChange(i18n._(msg`Couldn't move project`), error);
    }
  },

  setDefaultAgent: async (id, agentName) => {
    set(withProjectRow(await window.electronAPI.projects.setDefaultAgent(id, agentName)));
  },

  setDefaultModel: async (id, model) => {
    set(withProjectRow(await window.electronAPI.projects.setDefaultModel(id, model)));
  },

  setDefaultEffort: async (id, effort) => {
    set(withProjectRow(await window.electronAPI.projects.setDefaultEffort(id, effort)));
  },

  loadCurrent: async () => {
    // The third hydration gate, and the same reasoning as loadProjects above:
    // `currentReady` is half of what flips `hydrated`, so a rejection here
    // strands the app on its loading spinner just as completely. App.tsx calls
    // this as a floating promise as well, so the rejection would also have no
    // owner. Degrading to "no current project" opens the project picker.
    let project: Project | null = null;
    try {
      project = await window.electronAPI.projects.getCurrent();
    } catch (error) {
      console.error('[project-store] Failed to load the current project:', describeIpcError(error));
      reportRendererFailure('projects', 'current', error);
    }
    projectModuleState.currentReady = true;
    if (project && projectModuleState.deletingProjectIds.has(project.id)) project = null;
    set({ currentProject: project, hydrated: projectModuleState.projectsReady && projectModuleState.currentReady });
  },

  settleOpenProject: async () => {
    const { currentProject, projects } = get();
    if (!currentProject || projects.some((project) => project.id === currentProject.id)) return;
    const next = nextProjectToOpen(projects, currentProject.id);
    if (next && (await get().openProject(next.id)) === 'opened') return;
    // Nothing to open, or it would not open (openProject has said why): main's own answer is the state.
    await get().loadCurrent();
  },

  loadPausedTasks: async () => {
    // A floating promise from App.tsx. The paused count is a reminder, so a
    // failed read leaves the counts the sidebar had; the next push replaces them.
    try {
      const pausedTasks = await window.electronAPI.projects.pausedTasks();
      get().applyPausedTasks(pausedTasks);
    } catch (error) {
      console.error('[project-store] Failed to load paused tasks:', describeIpcError(error));
      reportRendererFailure('projects', 'paused_tasks', error);
    }
  },

  applyPausedTasks: (pausedTasks) => {
    const merged = mergeByProject(get().pausedTasksByProject, pausedTasks);
    if (merged !== get().pausedTasksByProject) set({ pausedTasksByProject: merged });
  },

  loadProjectBoards: async () => {
    // A floating promise from App.tsx. A failed read leaves the rows the sidebar had.
    try {
      get().applyProjectBoards(await window.electronAPI.projectBoards.list());
    } catch (error) {
      console.error('[project-store] Failed to load project boards:', describeIpcError(error));
      reportRendererFailure('projects', 'boards', error);
    }
  },

  applyProjectBoards: (boards) => {
    const merged = mergeByProject(get().boardsByProject, boards);
    if (merged !== get().boardsByProject) set({ boardsByProject: merged });
  },

  // Each write is followed by a read, because main's push waits for a quiet
  // moment and the row has to be there when the caller opens the new board.
  createBoard: async (projectId, input) => {
    const created = await window.electronAPI.projectBoards.create(projectId, input);
    await get().loadProjectBoards();
    return created;
  },

  renameBoard: async (projectId, boardId, name) => {
    const result = await window.electronAPI.projectBoards.rename(projectId, boardId, name);
    await get().loadProjectBoards();
    return result;
  },

  reorderBoards: async (projectId, boardIds) => {
    const current = get().boardsByProject[projectId];
    if (current) {
      // Before the write, so a dropped row stays where it was dropped.
      const byId = new Map(current.boards.map((board) => [board.id, board]));
      const boards = boardIds.flatMap((boardId) => byId.get(boardId) ?? []);
      set((state) => ({ boardsByProject: { ...state.boardsByProject, [projectId]: { ...current, boards } } }));
    }
    try {
      return await window.electronAPI.projectBoards.reorder(projectId, boardIds);
    } finally {
      await get().loadProjectBoards();
    }
  },

  deleteBoard: async (projectId, boardId) => {
    const result = await window.electronAPI.projectBoards.delete(projectId, boardId);
    await get().loadProjectBoards();
    return result;
  },

  // Group actions
  loadGroups: async () => {
    // Called as a floating promise from App.tsx, so a rejection here is an
    // unhandled one. Groups are presentational: no groups renders a flat
    // project list, which is a working app.
    try {
      const groups = await window.electronAPI.projectGroups.list();
      set({ groups });
    } catch (error) {
      console.error('[project-store] Failed to load project groups:', describeIpcError(error));
      reportRendererFailure('projects', 'groups', error);
    }
  },

  createGroup: async (input) => {
    const group = await window.electronAPI.projectGroups.create(input);
    set((s) => ({ groups: [...s.groups, group] }));
    return group;
  },

  updateGroup: async (id, name) => {
    const group = await window.electronAPI.projectGroups.update(id, name);
    set((s) => ({
      groups: s.groups.map((g) => (g.id === id ? group : g)),
    }));
    return group;
  },

  deleteGroup: async (id) => {
    await window.electronAPI.projectGroups.delete(id);
    set((s) => ({
      groups: s.groups.filter((g) => g.id !== id),
      // Ungroup any projects that were in this group
      projects: s.projects.map((p) =>
        p.group_id === id ? { ...p, group_id: null } : p,
      ),
    }));
  },

  reorderGroups: async (ids) => {
    // Optimistic update
    const { groups } = get();
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const reordered = ids
      .map((id, index) => {
        const group = groupById.get(id);
        return group ? { ...group, position: index } : undefined;
      })
      .filter((g): g is ProjectGroup => g !== undefined);
    set({ groups: reordered });
    try {
      await window.electronAPI.projectGroups.reorder(ids);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast says the order did not save.
      await get().loadGroups();
      toastRevertedChange(i18n._(msg`Couldn't reorder groups`), error);
    }
  },

  toggleGroupCollapsed: async (id) => {
    const group = get().groups.find((g) => g.id === id);
    if (!group) return;
    const newCollapsed = !group.is_collapsed;
    // Optimistic update
    set((s) => ({
      groups: s.groups.map((g) =>
        g.id === id ? { ...g, is_collapsed: newCollapsed } : g,
      ),
    }));
    try {
      await window.electronAPI.projectGroups.setCollapsed(id, newCollapsed);
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast says the group did not save.
      await get().loadGroups();
      toastRevertedChange(i18n._(msg`Couldn't update group`), error);
    }
  },
});

const createProjectStore = () => create<ProjectStore>(projectStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime export is the non-component `useProjectStore`, so it is
// not a React Fast Refresh boundary. Pin the instance in `import.meta.hot.data`
// so a Fast Refresh that re-evaluates this module cannot strand a second store
// instance while the mounted sidebar stays subscribed to the first.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedProjectStore: ReturnType<typeof createProjectStore> | undefined = import.meta.hot?.data?.projectStore;
if (preservedProjectStore) refreshPinnedStore(preservedProjectStore, projectStoreInitializer);

export const useProjectStore = preservedProjectStore ?? createProjectStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.projectStore = useProjectStore;
  // An edit to this module's own code re-runs it (the refresh above takes its
  // new actions), then invalidate() hands the update on to the importers. It
  // does not reload the page. Prod drops this block.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}
