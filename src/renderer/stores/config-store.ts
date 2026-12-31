import { create, type StateCreator } from 'zustand';
import { refreshPinnedStore, sharedModuleState } from './hmr-store-pin';
import { readPanelPlaces } from '../utils/command-terminal-panel';
import type { AppConfig, CommandTerminalPanelPlaces, ConfigSetResult, DeepPartial, DesignGuideEdit, AgentDetectionInfo, OnboardingBaseline, OnboardingStepKey, SerializedWorkspace, ThemeMode } from '../../shared/types';
import type { CommandTerminalRailState } from '../../shared/command-terminal/command-terminal-rail';
import { DEFAULT_CONFIG, resolveTheme } from '../../shared/types';
import { deepMergeConfig } from '../../shared/config/object-utils';
import { hasModelIdShape, parseModelId } from '../../shared/agent/model-id';
import { reportRendererFailure } from '../utils/renderer-failure';
import { invalidateAllProjects } from './project-cache';

/**
 * This module's mutable state, one object every evaluation of the module shares
 * (`sharedModuleState`). The pin refreshes the store's actions on a re-eval, so
 * an old action still in flight and its replacement read and write the same
 * object, never two copies of a `let`.
 */
interface ConfigModuleState {
  /** Last-viewed settings tab, so the panel reopens to the same section during
   *  dogfooding instead of resetting to the first tab. Session-scoped only:
   *  intentionally not persisted across restarts. */
  lastSettingsTab: string | null;
  /** Onboarding steps ticked off this session. Session-only by design, so
   *  Pattern B cannot rescue it: there is no main-process truth for
   *  `loadConfig()` to re-fetch. Before the store was pinned (Pattern E, below),
   *  a Fast Refresh rebuilt the store with an empty map and silently un-ticked
   *  completed steps, including `taskDetailOpened`, step 5's ONLY signal. The pin
   *  keeps that state in the instance; this copy seeds a store built cold. */
  onboardingStepsCompleted: Record<string, OnboardingStepKey[]>;
  /** The on-demand model rescan's throttle (`rescanModels`). */
  modelRescanInFlight: boolean;
  modelRescanLastAtMs: number;
  /** The tail of the project-override write chain; see `updateProjectOverride`. */
  projectOverrideWrites: Promise<void>;
  projectOverridesRead?: symbol;
}

const configModuleState = sharedModuleState<ConfigModuleState>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'configModuleState',
  () => ({
    lastSettingsTab: null,
    onboardingStepsCompleted: {},
    modelRescanInFlight: false,
    modelRescanLastAtMs: 0,
    projectOverrideWrites: Promise.resolve(),
  }),
);

/** The OS appearance query. In Electron `prefers-color-scheme` follows the OS because
 *  `nativeTheme.themeSource` is `'system'`, so no IPC is needed; the UI tier's Chromium
 *  answers it too (and Playwright can emulate either side). Null where `matchMedia`
 *  does not exist (a unit test that imports the store under node). */
// hmr-safe: a fresh query object on HMR is equivalent; the listener is re-attached below and removed on dispose
const systemAppearance: MediaQueryList | null = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

/** Throttle for the on-demand model rescan a Model dropdown fires when it opens
 *  (`rescanModels`). Models ship rarely and each forced rescan spawns the CLI
 *  again, so re-opening a dropdown within this window is a cheap no-op rather
 *  than another probe. */
const MODEL_RESCAN_COOLDOWN_MS = 60_000;

interface ConfigStore {
  // -- App config --
  config: AppConfig;
  globalConfig: AppConfig;
  loading: boolean;
  loadConfig: () => Promise<void>;
  /** Persist a global config partial. Resolves with whether the write reached disk;
   *  only the settings panel acts on that (see `ConfigSetResult`). */
  updateConfig: (partial: DeepPartial<AppConfig>) => Promise<ConfigSetResult>;
  /** Save the owner's changes to the design guide. Main merges them with any an agent made since. */
  saveDesignGuide: (edit: DesignGuideEdit) => Promise<ConfigSetResult>;
  /** Dismiss the onboarding checklist for a project (adds its id to `onboardedProjectIds`). */
  markProjectOnboarded: (projectId: string) => void;
  /** Record what a project's watched settings looked like before the user touched them, so
   *  checklist steps 1 and 2 can tick on a real change rather than on a screen being opened.
   *  No-op when a baseline already exists, so re-opening the checklist never re-baselines
   *  (which would silently un-tick work the user already did). */
  captureOnboardingBaseline: (projectId: string, baseline: OnboardingBaseline) => void;
  /** Clear every trace of onboarding for a project so the flow can be walked again from step
   *  one: the retired flag, the first-write-wins baseline, the session-recorded steps, and any
   *  live walkthrough. Dev-only re-entry (the Developer settings tab); nothing in the product
   *  calls it, because for a real user this would erase work they actually did. */
  resetOnboarding: (projectId: string) => Promise<void>;
  /** Persist the in-app window layout for a project into global config, keyed by
   *  project id and merged in via `config.set` (so it never clobbers other config).
   *  Decoupled from the Settings panel: the window-manager calls this during normal
   *  board use. Mirrors `selectActiveSession`'s `lastActiveTaskByProject` write. */
  saveWorkspaceForProject: (projectId: string, workspace: SerializedWorkspace) => void;
  /** Synchronous sibling of saveWorkspaceForProject for the quit/unload flush: persists via
   *  the blocking `config.setSync` so the final layout reaches disk before the renderer tears
   *  down (an async set() can be dropped mid-teardown). */
  flushWorkspaceForProject: (projectId: string, workspace: SerializedWorkspace) => void;
  /** Collapse a board column to a strip for this user, or expand it again (#1056).
   *  Per project and per machine (`collapsedColumnsByProject`), never the team's
   *  board file. Applied to the store first, so the board reads back what it wrote. */
  setColumnCollapsed: (projectId: string, swimlaneId: string, collapsed: boolean) => void;
  /** Remember the board a project was left on (`openBoardByProject`). */
  setOpenBoard: (projectId: string, boardId: string) => void;
  /** Forget it, for a project that is gone. */
  clearOpenBoard: (projectId: string) => void;
  /** Fold a project's boards away in the left panel, or show them (`foldedProjects`). */
  setProjectFolded: (projectId: string, folded: boolean) => void;
  /** Persist the GLOBAL command-terminal window layout (one blob shared across all
   *  projects) into global config via `config.set`, like saveWorkspaceForProject but
   *  not keyed by project. The renderer owns this blob once seeded. */
  saveCommandTerminalWorkspace: (workspace: SerializedWorkspace) => void;
  /** Synchronous sibling of saveCommandTerminalWorkspace for the quit/unload flush. */
  flushCommandTerminalWorkspace: (workspace: SerializedWorkspace) => void;
  /** Persist where the Command Terminal panel sits for the given grid shapes
   *  (global). `entries` is merged over the saved places and the whole map is
   *  written, so a shape not named keeps its place. Applied to the store first,
   *  so the panel reads back what it just wrote. */
  saveCommandTerminalPanelPlaces: (entries: CommandTerminalPanelPlaces) => void;
  /** Persist the Command Terminal rail's width and whether it is folded (global,
   *  written whole). Applied to the store first, so the rail reads back what it
   *  just wrote. Not preserved across a refetch: the detached window writes it
   *  too, and the panel must read that write back. */
  saveCommandTerminalRail: (rail: CommandTerminalRailState) => void;
  /** Note which project the panel is showing for, or null once it hides. */
  saveCommandTerminalOpenProject: (projectId: string | null) => void;
  /** Take the rail's state as read from disk, without writing it back: the
   *  panel re-reads it when it mounts, since the detached window may have
   *  changed it since this window last loaded config. */
  adoptCommandTerminalRail: (rail: CommandTerminalRailState) => void;
  /** Persist the GLOBAL Agent Monitor detail layout. Same shape as the command-terminal
   *  pair; written by whichever host currently has the monitor's layer mounted (the
   *  in-app overlay or the pop-out - never both, they are mutually exclusive), which is
   *  what lets an open detail cross the renderer boundary between them. */
  saveMonitorWorkspace: (workspace: SerializedWorkspace) => void;
  /** Synchronous sibling of saveMonitorWorkspace. Load-bearing beyond the quit path here:
   *  it also runs when the monitor's layer unmounts (close / detach), which is the moment
   *  the OTHER host is about to read the blob. */
  flushMonitorWorkspace: (workspace: SerializedWorkspace) => void;
  /** Internal: whether workspaceByProject has been seeded from disk yet. After the first
   *  config fetch the renderer owns the layout map, so later fetches preserve it instead of
   *  letting a stale disk read clobber an in-flight save. Survives HMR with the pinned store. */
  workspaceSeeded: boolean;
  /** Whether a config fetch from main has landed. Until one does, `config` and
   *  `globalConfig` are `DEFAULT_CONFIG`, which describes no real user, so a consumer that
   *  acts on a setting in main (useDictation's warm or release) waits for this. A fetch that
   *  rejects leaves it false, so that consumer sends nothing rather than act on the defaults.
   *  Every fetch that lands sets it and nothing clears it. The HMR re-sync (Pattern B) flips
   *  `loading` but not this, and it rides the pinned store across HMR. */
  configLoaded: boolean;

  // -- App version --
  appVersion: string | null;
  loadAppVersion: () => Promise<void>;

  // -- Git detection --
  gitInfo: { found: boolean; path: string | null; version: string | null; meetsMinimum: boolean } | null;
  detectGit: (forceRefresh?: boolean) => Promise<void>;

  // -- Agent detection --
  agentList: AgentDetectionInfo[];
  agentListLoaded: boolean;
  loadAgentList: (forceRefresh?: boolean) => Promise<void>;

  /** Record a model that's been seen for an agent (live usage event or override
   *  assignment). Idempotent and cheap: no-op when already known. Persists via
   *  `updateConfig` so the next launch starts with the merged set. */
  rememberDiscoveredModel: (agent: string, model: string) => void;

  /** Record the empirically-observed context-window size (tokens) for a model,
   *  learned from a live session's status.json. Keyed by agent + BASE model id
   *  (`[1m]`/dated suffix stripped). No-op on a non-positive size (the "unknown"
   *  sentinel) or when the value is unchanged; otherwise last-observation-wins.
   *  Fire-and-forget persist, so the dropdown context-size badge survives
   *  restarts without re-observing every launch. */
  rememberModelContextWindow: (agent: string, model: string, contextWindowSize: number) => void;

  /** Fire a forced agent-list refresh (`loadAgentList(true)`) so a newly shipped
   *  model surfaces in the open dropdown without a Kangentic restart. Called when
   *  a Model dropdown opens; non-blocking (the caller never awaits it) and
   *  throttled by an in-flight lock plus a cooldown so repeat opens do not spawn
   *  concurrent /model probes. */
  rescanModels: () => void;

  // -- Settings panel UI --
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  /** Close Settings because the user went somewhere from the app's chrome (a rail
   *  item, the Command Terminal, the status bar). Returns whether it was open, so a
   *  caller can tell "uncover what is already under it" from "open something". */
  leaveSettings: () => boolean;
  /** Last settings tab the user viewed, so closing and reopening the panel
   *  returns to the same section instead of resetting to the first tab. */
  lastSettingsTab: string | null;
  setLastSettingsTab: (tabId: string) => void;
  /** The theme the Theme tab is trying on while the pointer rests on a tile, or null.
   *  Renderer-only and never persisted: the html class and the diff pane show it in
   *  place of `config.theme` without writing anything, and the grid clears it when the
   *  pointer leaves, on any commit, and on unmount. */
  themePreview: ThemeMode | null;
  setThemePreview: (theme: ThemeMode | null) => void;
  /** The OS appearance, read off `prefers-color-scheme` and kept live by the media
   *  query listener below. Only `resolveTheme` consults it, and only when
   *  `config.themeFollowsSystem` is on. */
  systemPrefersDark: boolean;

  // -- Onboarding checklist + walkthrough (ephemeral UI state, like settingsOpen) --
  /** Whether the checklist dialog is on screen. Distinct from `onboardedProjectIds`:
   *  that records dismissal, this records "is it currently showing". Reopening from the
   *  Developer settings tab sets this without un-dismissing the project. */
  onboardingChecklistOpen: boolean;
  setOnboardingChecklistOpen: (open: boolean) => void;
  /** The checklist step currently being spotlighted, or null when the walkthrough layer
   *  is idle. Only ever set by the user clicking a checklist item - nothing auto-advances
   *  into it, and any value here is cleared by Escape or by the step completing. */
  walkthroughStep: OnboardingStepKey | null;
  setWalkthroughStep: (step: OnboardingStepKey | null) => void;
  /** Onboarding steps completed in a way the board and settings cannot evidence, keyed by
   *  project. Two sources feed it: a task detail the user opened (step 5's signal is "a
   *  window exists", true only while one is open, so reading it live would un-tick the step
   *  the moment they closed the window they were told to open), and any step the user ticked
   *  off with the walkthrough's "Next step".
   *
   *  OR-ed with the derived signals, never replacing them - a step still ticks on its own the
   *  moment the real thing happens. Deliberately session-only: onboarding is a first-run flow
   *  that retires itself on completion, so a mid-flow restart is not worth a config key. */
  onboardingStepsCompleted: Record<string, OnboardingStepKey[]>;
  markOnboardingStepCompleted: (projectId: string, step: OnboardingStepKey) => void;

  // -- Project Settings --
  projectSettingsPath: string | null;
  projectSettingsProjectName: string | null;
  projectSettingsInitialTab: string | null;
  openProjectSettings: (projectPath: string, projectName: string, initialTab?: string) => void;
  /**
   * Drops the project the panel is editing, for when that project is removed while the panel is
   * open (a host deleted from the SSH tab removes its projects). The panel stays open on the
   * system tabs; without this it kept listing the project tabs with the removed project's
   * overrides.
   */
  clearProjectSettingsTarget: () => void;

  // -- Project overrides --
  projectOverrides: DeepPartial<AppConfig> | null;
  loadProjectOverrides: () => Promise<void>;
  /** Persist a project-override partial. Same `persisted` contract as `updateConfig`;
   *  resolves `{ persisted: true }` for the no-project-open no-op, since no write was
   *  attempted.
   *
   *  Writes to the project the panel is editing when the write runs, unless
   *  `targetProjectPath` names one. Pass it from a handler that awaits before it
   *  writes, captured at the gesture. The switcher can move the panel during the
   *  await, and the write has to land on the project the user changed. A function
   *  computes a patch from the latest saved file once its turn in the chain starts. */
  updateProjectOverride: (
    partial: DeepPartial<AppConfig> | ((current: DeepPartial<AppConfig>) => DeepPartial<AppConfig>),
    targetProjectPath?: string,
  ) => Promise<ConfigSetResult>;

}

/** Fetch both effective and global configs from main process. */
async function refreshConfigs(): Promise<{ config: AppConfig; globalConfig: AppConfig }> {
  const [config, globalConfig] = await Promise.all([
    window.electronAPI.config.get(),
    window.electronAPI.config.getGlobal(),
  ]);
  return { config, globalConfig };
}

const configStoreInitializer: StateCreator<ConfigStore> = (set, get) => {
  /** Overlay freshly-fetched configs, preserving the renderer-authoritative workspaceByProject
   *  after the first (seeding) fetch so a stale disk read can never revert the live layout. The
   *  renderer is the SOLE writer of workspaceByProject (saveWorkspaceForProject updates it
   *  optimistically + persists async, the quit flush persists it synchronously), so once seeded
   *  from disk its in-memory map is always at least as fresh as disk for every project. The
   *  `workspaceSeeded` flag lives in store state, so it survives HMR with the pinned instance:
   *  the post-HMR loadConfig (Pattern B) keeps the live layout rather than re-seeding from disk,
   *  which is correct for the same reason. A fresh store (cold boot, or an update with no pinned
   *  instance to inherit) starts unseeded and seeds from disk. */
  const withSeededWorkspace = (
    fetched: { config: AppConfig; globalConfig: AppConfig },
  ): { config: AppConfig; globalConfig: AppConfig; workspaceSeeded?: boolean; configLoaded: boolean } => {
    if (!get().workspaceSeeded) {
      return { ...fetched, workspaceSeeded: true, configLoaded: true };
    }
    // Renderer-authoritative blobs: once seeded from disk, the live store is always
    // at least as fresh as a later disk read, so preserve them across a refetch.
    const workspaceByProject = get().globalConfig.workspaceByProject ?? {};
    const commandTerminalWorkspace = get().globalConfig.commandTerminalWorkspace ?? null;
    const commandTerminalPanel = get().globalConfig.commandTerminalPanel ?? null;
    const commandTerminalPanelByShape = get().globalConfig.commandTerminalPanelByShape ?? {};
    // `commandTerminalRail` is not preserved either, for the same reason as
    // `monitorWorkspace` below: the detached Command Terminal window writes it,
    // and the panel must read that write back.
    // `monitorWorkspace` is deliberately NOT preserved here, unlike its two siblings.
    // It is the only layout blob with a writer in ANOTHER renderer: the monitor's
    // pop-out saves it, and the main window then has to READ that write back. Treating
    // this window's copy as authoritative would keep its own stale value (usually null)
    // and make the pop-out's layout invisible here - which is the entire handoff. A
    // fresh disk read is exactly what the reader wants, and the writer's optimistic
    // apply keeps its own copy current in the meantime.
    // `configLoaded` is set here too, not only on the seeding fetch: a store pinned across
    // HMR from before the field existed is seeded but unmarked, and its next re-sync marks it.
    return {
      config: { ...fetched.config, workspaceByProject, commandTerminalWorkspace, commandTerminalPanel, commandTerminalPanelByShape },
      globalConfig: { ...fetched.globalConfig, workspaceByProject, commandTerminalWorkspace, commandTerminalPanel, commandTerminalPanelByShape },
      configLoaded: true,
    };
  };

  /** Apply an optimistic workspace update to both effective + global config and return the
   *  merged map, so the IPC write persists exactly what the store now shows. */
  const applyWorkspaceOptimistic = (
    projectId: string,
    workspace: SerializedWorkspace,
  ): Record<string, SerializedWorkspace> => {
    const existing = get().globalConfig.workspaceByProject ?? {};
    const updated = { ...existing, [projectId]: workspace };
    set((state) => ({
      config: { ...state.config, workspaceByProject: updated },
      globalConfig: { ...state.globalConfig, workspaceByProject: updated },
    }));
    return updated;
  };

  /** Optimistically apply the global command-terminal layout to both effective +
   *  global config so a follow-on read sees the value just written, and return it
   *  so the IPC write persists exactly what the store now shows. */
  const applyCommandWorkspaceOptimistic = (workspace: SerializedWorkspace): SerializedWorkspace => {
    set((state) => ({
      config: { ...state.config, commandTerminalWorkspace: workspace },
      globalConfig: { ...state.globalConfig, commandTerminalWorkspace: workspace },
    }));
    return workspace;
  };

  /** Same optimistic apply for the monitor's detail layout, so a read that follows a
   *  save in this renderer sees what was just written. */
  const applyMonitorWorkspaceOptimistic = (workspace: SerializedWorkspace): SerializedWorkspace => {
    set((state) => ({
      config: { ...state.config, monitorWorkspace: workspace },
      globalConfig: { ...state.globalConfig, monitorWorkspace: workspace },
    }));
    return workspace;
  };

  return {
    config: DEFAULT_CONFIG,
    globalConfig: DEFAULT_CONFIG,
    appVersion: null,
    agentList: [],
    agentListLoaded: false,
    gitInfo: null,
    loading: true,
    workspaceSeeded: false,
    configLoaded: false,
    settingsOpen: false,
    lastSettingsTab: configModuleState.lastSettingsTab,
    themePreview: null,
    systemPrefersDark: systemAppearance?.matches ?? false,
    onboardingChecklistOpen: false,
    walkthroughStep: null,
    onboardingStepsCompleted: configModuleState.onboardingStepsCompleted,
    projectSettingsPath: null,
    projectSettingsProjectName: null,
    projectSettingsInitialTab: null,
    projectOverrides: null,
    loadConfig: async () => {
      set({ loading: true });
      const configs = await refreshConfigs();
      set({ ...withSeededWorkspace(configs), loading: false });
    },

    saveDesignGuide: async (edit) => {
      const result = await window.electronAPI.localArtifacts.saveDesignGuide(edit);
      set(withSeededWorkspace(await refreshConfigs()));
      return result;
    },

    updateConfig: async (partial) => {
      // The result is returned, not acted on here: this method also carries the
      // window-layout blobs and the model caches, which are
      // not things the user asked for. Only the settings panel's `updateSetting`
      // reads it (Sentry DESKTOP-1C).
      const result = await window.electronAPI.config.set(partial);
      const configs = await refreshConfigs();
      set(withSeededWorkspace(configs));
      // Global settings can change every project's effective config, so
      // any cached warm-switch snapshot is now stale. The active project's
      // live config was just updated above; cached non-current projects
      // need to be invalidated so a future switch refetches.
      invalidateAllProjects();
      // Re-detect agents when CLI path settings change so the UI
      // updates immediately instead of requiring an app restart. CONFIG_SET
      // already invalidated the detection + list caches server-side, so a
      // plain (non-forced) reload is enough to pick up the new cliPaths.
      // A newly learned model id (`rememberDiscoveredModel`) reloads too: main
      // labels learned ids per list request (`nameLearnedModels`), so without
      // this the new row stays raw until something else asks for the list.
      // That reload is unforced, so it never forces a re-probe, and a failed
      // one keeps the list already shown.
      if (partial.agent || partial.discoveredModelsByAgent) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the list already
        // shown stays.
        get().loadAgentList().catch(() => undefined);
      }
      return result;
    },

    markProjectOnboarded: (projectId) => {
      const existing = get().config.onboardedProjectIds ?? [];
      if (existing.includes(projectId)) return;
      get().updateConfig({ onboardedProjectIds: [...existing, projectId] });
    },

    captureOnboardingBaseline: (projectId, baseline) => {
      // First write wins. A later capture would re-baseline against settings the user has
      // ALREADY changed, which would un-tick steps 1 and 2 and lose real progress.
      const existing = get().config.onboardingBaseline ?? {};
      if (existing[projectId]) return;
      // `onboardingBaseline` is a CONFIG_DICTIONARY_PATH, so this write REPLACES the map
      // rather than merging into it - send every project's entry, not just this one, or
      // the others are dropped. Same contract as saveWorkspaceForProject.
      get().updateConfig({ onboardingBaseline: { ...existing, [projectId]: baseline } });
    },

    resetOnboarding: async (projectId) => {
      set((state) => {
        const remainingSteps = { ...state.onboardingStepsCompleted };
        delete remainingSteps[projectId];
        // Dual-write the module mirror, same as markOnboardingStepCompleted: it is what
        // survives the Fast Refresh that rebuilds this store, so skipping it would let a
        // reload resurrect the steps this just cleared.
        configModuleState.onboardingStepsCompleted = remainingSteps;
        return { onboardingStepsCompleted: remainingSteps, walkthroughStep: null };
      });

      const existingBaselines = get().config.onboardingBaseline ?? {};
      const remainingBaselines = { ...existingBaselines };
      delete remainingBaselines[projectId];

      // AWAITED by the caller before it opens the checklist. The dialog captures a fresh
      // baseline on mount and that capture is first-write-wins, so opening ahead of this
      // write landing would let the guard see the OLD baseline and leave steps 1 and 2
      // ticked - the exact "it only runs once" symptom this exists to fix.
      await get().updateConfig({
        onboardedProjectIds: (get().config.onboardedProjectIds ?? [])
          .filter((candidateId) => candidateId !== projectId),
        // `onboardingBaseline` is a CONFIG_DICTIONARY_PATH, so this write REPLACES the map
        // rather than merging into it - send every OTHER project's entry, or they are
        // dropped. Same contract as captureOnboardingBaseline.
        onboardingBaseline: remainingBaselines,
      });
    },

    saveWorkspaceForProject: (projectId, workspace) => {
      // Optimistically update the local config (both effective + global) so back-to-back
      // saves and a follow-on project-switch restore read the value just written rather
      // than a pre-IPC stale snapshot, then persist async.
      window.electronAPI.config.set({ workspaceByProject: applyWorkspaceOptimistic(projectId, workspace) });
    },

    flushWorkspaceForProject: (projectId, workspace) => {
      // Quit/unload path: same optimistic update as the async save, but persisted
      // synchronously so the final layout reaches disk before the renderer tears down.
      window.electronAPI.config.setSync({ workspaceByProject: applyWorkspaceOptimistic(projectId, workspace) });
    },

    setColumnCollapsed: (projectId, swimlaneId, collapsed) => {
      const existing = get().globalConfig.collapsedColumnsByProject ?? {};
      const current = existing[projectId] ?? [];
      if (current.includes(swimlaneId) === collapsed) return;
      const columnIds = collapsed
        ? [...current, swimlaneId]
        : current.filter((candidateId) => candidateId !== swimlaneId);
      // `collapsedColumnsByProject` is a CONFIG_DICTIONARY_PATH, so this write
      // REPLACES the map: send every project's list, not just this one's. A
      // project with no column left collapsed keeps no entry.
      const collapsedColumnsByProject = { ...existing };
      if (columnIds.length > 0) collapsedColumnsByProject[projectId] = columnIds;
      else delete collapsedColumnsByProject[projectId];
      set((state) => ({
        config: { ...state.config, collapsedColumnsByProject },
        globalConfig: { ...state.globalConfig, collapsedColumnsByProject },
      }));
      window.electronAPI.config.set({ collapsedColumnsByProject });
    },

    clearOpenBoard: (projectId) => {
      const { [projectId]: removedBoardId, ...openBoardByProject } = get().globalConfig.openBoardByProject ?? {};
      if (removedBoardId === undefined) return;
      set((state) => ({
        config: { ...state.config, openBoardByProject },
        globalConfig: { ...state.globalConfig, openBoardByProject },
      }));
      window.electronAPI.config.set({ openBoardByProject });
    },

    setOpenBoard: (projectId, boardId) => {
      const existing = get().globalConfig.openBoardByProject ?? {};
      if (existing[projectId] === boardId) return;
      const openBoardByProject = { ...existing, [projectId]: boardId };
      set((state) => ({
        config: { ...state.config, openBoardByProject },
        globalConfig: { ...state.globalConfig, openBoardByProject },
      }));
      window.electronAPI.config.set({ openBoardByProject });
    },

    setProjectFolded: (projectId, folded) => {
      const existing = get().globalConfig.foldedProjects ?? [];
      if (existing.includes(projectId) === folded) return;
      const foldedProjects = folded ? [...existing, projectId] : existing.filter((id) => id !== projectId);
      set((state) => ({
        config: { ...state.config, foldedProjects },
        globalConfig: { ...state.globalConfig, foldedProjects },
      }));
      window.electronAPI.config.set({ foldedProjects });
    },

    saveCommandTerminalWorkspace: (workspace) => {
      window.electronAPI.config.set({ commandTerminalWorkspace: applyCommandWorkspaceOptimistic(workspace) });
    },

    saveCommandTerminalPanelPlaces: (entries) => {
      // `commandTerminalPanelByShape` is a CONFIG_DICTIONARY_PATH, so this write
      // REPLACES the map: send every shape's place, not just the ones that changed.
      const places = { ...readPanelPlaces(get().globalConfig.commandTerminalPanelByShape), ...entries };
      set((state) => ({
        config: { ...state.config, commandTerminalPanelByShape: places },
        globalConfig: { ...state.globalConfig, commandTerminalPanelByShape: places },
      }));
      window.electronAPI.config.set({ commandTerminalPanelByShape: places });
    },

    saveCommandTerminalRail: (rail) => {
      set((state) => ({
        config: { ...state.config, commandTerminalRail: rail },
        globalConfig: { ...state.globalConfig, commandTerminalRail: rail },
      }));
      window.electronAPI.config.set({ commandTerminalRail: rail });
    },

    saveCommandTerminalOpenProject: (projectId) => {
      set((state) => ({
        config: { ...state.config, commandTerminalOpenProjectId: projectId },
        globalConfig: { ...state.globalConfig, commandTerminalOpenProjectId: projectId },
      }));
      window.electronAPI.config.set({ commandTerminalOpenProjectId: projectId });
    },

    adoptCommandTerminalRail: (rail) => {
      set((state) => ({
        config: { ...state.config, commandTerminalRail: rail },
        globalConfig: { ...state.globalConfig, commandTerminalRail: rail },
      }));
    },

    flushCommandTerminalWorkspace: (workspace) => {
      window.electronAPI.config.setSync({ commandTerminalWorkspace: applyCommandWorkspaceOptimistic(workspace) });
    },

    saveMonitorWorkspace: (workspace) => {
      window.electronAPI.config.set({ monitorWorkspace: applyMonitorWorkspaceOptimistic(workspace) });
    },

    flushMonitorWorkspace: (workspace) => {
      // Synchronous on purpose: this also runs when the monitor's layer unmounts
      // (close or detach), and the other host may read the blob immediately after.
      window.electronAPI.config.setSync({ monitorWorkspace: applyMonitorWorkspaceOptimistic(workspace) });
    },

    loadAppVersion: async () => {
      const appVersion = await window.electronAPI.app.getVersion();
      set({ appVersion });
    },

    detectGit: async (forceRefresh?: boolean) => {
      const gitInfo = await window.electronAPI.git.detect(forceRefresh);
      set({ gitInfo });
    },

    loadAgentList: async (forceRefresh?: boolean) => {
      const agentList = await window.electronAPI.agents.list(forceRefresh);
      set({ agentList, agentListLoaded: true });

      // Deliberately does NOT seed `discoveredModelsByAgent` from
      // `capabilities.models`. `useKnownModels` already unions the live
      // capabilities at read time, so seeding added nothing but permanence:
      // the union only ever grew, so a model an adapter stopped reporting
      // could never leave a picker. That is how a hardcoded Cursor fallback
      // list outlived its own deletion. The persisted cache now holds only
      // what `rememberDiscoveredModel` learns from a model actually running.
    },

    rememberDiscoveredModel: (agent, model) => {
      // A display name reported as the model (Cursor's stream-json init and
      // `agent about` say "Grok 4.6 High") is not an id: stored, it put a value
      // in the picker that `--model` then rejected.
      if (!agent || !model || !hasModelIdShape(model)) return;
      const current = get().config.discoveredModelsByAgent ?? {};
      const existing = current[agent] ?? [];
      if (existing.includes(model)) return;
      const next = [...existing, model].sort((a, b) => a.localeCompare(b));
      // Fire-and-forget: this is a cache write, not a user-driven setting. If the
      // persist fails the in-memory effective config will still pick up the new
      // value via deepMergeConfig on the next refresh.
      get().updateConfig({
        discoveredModelsByAgent: { ...current, [agent]: next },
      }).catch(() => undefined); // report-ok: a cache write the next usage tick writes again.
    },

    rememberModelContextWindow: (agent, model, contextWindowSize) => {
      // 0 is the "unknown window" sentinel (transcript-fallback telemetry emits
      // it because the window is not derivable from a model id); only a real
      // status.json observation carries a positive size.
      if (!agent || !model || !(contextWindowSize > 0)) return;
      // Key by base id so a plain id, its `[1m]` variant, and dated pins share
      // one window (a model+account constant).
      const baseId = parseModelId(model).baseId;
      const byAgent = get().config.discoveredContextWindowsByAgent ?? {};
      const forAgent = byAgent[agent] ?? {};
      if (forAgent[baseId] === contextWindowSize) return; // unchanged: no write
      // Fire-and-forget cache write (not a user-driven setting), last-wins so an
      // entitlement change re-baselines the badge.
      get().updateConfig({
        discoveredContextWindowsByAgent: {
          ...byAgent,
          [agent]: { ...forAgent, [baseId]: contextWindowSize },
        },
      }).catch(() => undefined); // report-ok: a cache write the next usage tick writes again.
    },

    rescanModels: () => {
      // In-flight lock + cooldown: a Model dropdown can open many times a
      // session (tabbing through a form, reopening the picker), and each forced
      // rescan re-probes every agent's CLI. Collapse those into at most one
      // probe per cooldown window.
      if (configModuleState.modelRescanInFlight) return;
      if (Date.now() - configModuleState.modelRescanLastAtMs < MODEL_RESCAN_COOLDOWN_MS) return;
      configModuleState.modelRescanInFlight = true;
      // report-ok: main's IPC wrap reports a handler's rejection, and the dropdown keeps
      // the list it already shows. Not awaited: the dropdown re-renders via useKnownModels
      // once loadAgentList resolves (~2s), so the UI never blocks on the probe round trip.
      get().loadAgentList(true).catch(() => undefined).finally(() => {
        configModuleState.modelRescanInFlight = false;
        configModuleState.modelRescanLastAtMs = Date.now();
      });
    },

    setOnboardingChecklistOpen: (open) => {
      // Deliberately does NOT touch walkthroughStep. Clicking a step CLOSES the checklist
      // (to get out of the way of the surface it just opened) and starts a spotlight, so
      // clearing the step here would destroy the spotlight the click just asked for. The
      // walkthrough is ended by Escape, its own skip control, the step completing, or its
      // target disappearing - never by the list closing.
      set({ onboardingChecklistOpen: open });
    },

    setWalkthroughStep: (step) => {
      set({ walkthroughStep: step });
    },

    markOnboardingStepCompleted: (projectId, step) => {
      set((state) => {
        const existing = state.onboardingStepsCompleted[projectId] ?? [];
        if (existing.includes(step)) return state;
        // Dual-write the module mirror, same as setLastSettingsTab: it is what survives the
        // Fast Refresh that rebuilds this store.
        configModuleState.onboardingStepsCompleted = {
          ...state.onboardingStepsCompleted,
          [projectId]: [...existing, step],
        };
        return { onboardingStepsCompleted: configModuleState.onboardingStepsCompleted };
      });
    },

    setSettingsOpen: (open) => {
      if (open) {
        set({ settingsOpen: true });
      } else {
        // A focused SettingTextInput commits on blur; blurring HERE, before
        // projectSettingsPath is cleared below, routes that commit through the
        // normal (already-correct) blur path. Without this, closing the panel while
        // a field is focused relies on SettingTextInput's own unmount-flush effect
        // instead, which fires as a DIRECT CONSEQUENCE of this same close - by the
        // time it runs, projectSettingsPath is already null, and updateProjectOverride
        // would treat the edit as the no-project-open no-op and silently drop it.
        //
        // Scoped to the panel's own subtree, not a bare activeElement.blur(). This
        // action also runs programmatically with focus somewhere else entirely (the
        // walkthrough closes and reopens the panel on the next frame), and an
        // unscoped blur would then pull focus out of whatever the user was actually
        // in, a terminal included.
        const focused = typeof document !== 'undefined' ? document.activeElement : null;
        if (focused instanceof HTMLElement && focused.closest('[data-testid="settings-panel"]')) {
          focused.blur();
        }
        set({
          settingsOpen: false,
          projectSettingsPath: null,
          projectSettingsProjectName: null,
          projectSettingsInitialTab: null,
          projectOverrides: null,
        });
        refreshConfigs().then((configs) => set(withSeededWorkspace(configs)));
      }
    },

    leaveSettings: () => {
      if (!get().settingsOpen) return false;
      get().setSettingsOpen(false);
      return true;
    },

    setLastSettingsTab: (tabId) => {
      configModuleState.lastSettingsTab = tabId;
      set({ lastSettingsTab: tabId });
    },

    setThemePreview: (theme) => {
      if (get().themePreview !== theme) set({ themePreview: theme });
    },

    // -- Project settings --
    openProjectSettings: (projectPath, projectName, initialTab) => {
      const currentPath = get().projectSettingsPath;
      set({
        settingsOpen: true,
        projectSettingsPath: projectPath,
        projectSettingsProjectName: projectName,
        projectSettingsInitialTab: initialTab || null,
        ...(currentPath !== projectPath ? { projectOverrides: null } : {}),
      });
      void get().loadProjectOverrides().catch((error: unknown) => reportRendererFailure('settings', 'load', error));
    },

    clearProjectSettingsTarget: () => {
      set({
        projectSettingsPath: null,
        projectSettingsProjectName: null,
        projectSettingsInitialTab: null,
        projectOverrides: null,
      });
    },

    loadProjectOverrides: async () => {
      const projectPath = get().projectSettingsPath;
      if (!projectPath) return;
      const read = Symbol();
      configModuleState.projectOverridesRead = read;
      const overrides = await window.electronAPI.config.getProjectOverridesByPath(projectPath);
      if (get().projectSettingsPath === projectPath && configModuleState.projectOverridesRead === read) {
        set({ projectOverrides: overrides });
      }
    },

    updateProjectOverride: (partial, targetProjectPath) => {
      // Captured synchronously, at call time - NOT lazily inside the deferred `write`
      // below, which only runs once the write chain's tail settles (at least one
      // microtask later). A SettingTextInput's unmount-flush effect can call this as
      // a DIRECT CONSEQUENCE of setSettingsOpen(false), which nulls projectSettingsPath
      // / projectOverrides in the SAME synchronous update that triggers the unmount -
      // so a lazy `get()` inside `write` would already see them cleared. This snapshot
      // is what a flush chases across a close so a project-scoped edit made right
      // before Escape (or the settings.toggle shortcut) is not silently discarded.
      // setSettingsOpen(false) also blurs the focused field before it clears state,
      // which is what lets a NORMAL blur-triggered commit (routed through here) see
      // these still-valid values in the first place.
      const capturedProjectPath = targetProjectPath ?? get().projectSettingsPath;
      const capturedProjectOverrides = get().projectOverrides;
      const edit = typeof partial === 'function' ? partial : null;
      // Each write merges over the PREVIOUS write's result, not over the snapshot
      // both read at call time. The Theme tab commits on every arrow key and can
      // fire a tile commit and the follow-system toggle inside one round trip;
      // unchained, whichever landed last would carry only its own keys and
      // silently drop the other's. So `projectOverrides` is still read LIVE here
      // first - the capture above is a FALLBACK for when the live copy has been
      // cleared by a close that raced this same commit, not a replacement for it.
      const write = async (): Promise<ConfigSetResult> => {
        const projectPath = targetProjectPath ?? (edit ? capturedProjectPath : get().projectSettingsPath ?? capturedProjectPath);
        // Nothing was attempted, so nothing failed. Reporting `persisted: false` here
        // would make the settings panel toast "this setting did not save" for the
        // no-project-open no-op, which is a different thing entirely.
        if (!projectPath) return { persisted: true };
        // An explicit target merges over the panel's live copy only while the panel
        // is on that project AND holds its loaded overrides. Otherwise it merges over
        // what main holds. The panel may be on another project, or back on this one
        // with its refetch still in flight, since `openProjectSettings` nulls the copy
        // on every path change. Main replaces the whole file, so merging over `{}`
        // would drop every other key. The chain has already landed every earlier
        // write, so main's copy is current.
        const liveTargetOverrides = targetProjectPath && get().projectSettingsPath === targetProjectPath
          ? get().projectOverrides
          : null;
        // A per-item edit reads the saved file inside the write chain, so even a
        // draft opened before an earlier write merges over that earlier result.
        const current = edit
          ? (await window.electronAPI.config.getProjectOverridesByPath(projectPath)) ?? {}
          : targetProjectPath
            ? liveTargetOverrides ?? (await window.electronAPI.config.getProjectOverridesByPath(targetProjectPath)) ?? {}
            : get().projectOverrides ?? capturedProjectOverrides ?? {};
        const patch = typeof partial === 'function' ? partial(current) : partial;
        const merged = deepMergeConfig(current, patch);
        const result = await window.electronAPI.config.setProjectOverridesByPath(projectPath, merged);
        // CLI paths are per project: a path change reloads the agent inventory, as a
        // global agent write does in updateConfig. Unforced, so it never re-probes a
        // CLI whose path did not change.
        if (patch.agent?.cliPaths) {
          // report-ok: main's IPC wrap reports a handler's rejection, and the list already
          // shown stays.
          get().loadAgentList().catch(() => undefined);
        }
        // Only the project still being edited gets the optimistic local update, the same
        // guard `loadProjectOverrides` uses. The disk write above is what matters and has
        // already happened; this `set` just saves the open panel a refetch. Unguarded, a
        // flush that lands after a close would leave non-null overrides in a store whose
        // panel is shut, and a flush that lands after the panel REOPENED on a different
        // project would merge this project's overrides over that one's global config.
        // Neither was reachable before the capture-at-call-time fallback above, because
        // the cleared path made this whole branch a no-op.
        if (get().projectSettingsPath === projectPath && (!edit || result.persisted)) {
          configModuleState.projectOverridesRead = undefined;
          if (edit) {
            set({ projectOverrides: merged });
          } else {
            const effective = deepMergeConfig(get().globalConfig, merged);
            set({ projectOverrides: merged, config: effective });
          }
        }
        return result;
      };
      // The chain tail stays Promise<void> so a write's result cannot leak into the
      // NEXT write's `then`; the caller gets its own promise carrying the result.
      // report-ok: the tail never rejects (below), so `write` runs here only as the next link.
      const written = configModuleState.projectOverrideWrites.then(write, write);
      // report-ok: the rejection is `written`'s, which this write's caller holds and handles.
      configModuleState.projectOverrideWrites = written.then(() => undefined, () => undefined);
      return written;
    },

  };
};

const createConfigStore = () => create<ConfigStore>(configStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module exports no React component, so it is not a React Fast Refresh
// boundary. Unpinned, a re-eval (an edit here or to anything
// this imports) built a second store whose `appVersion` was never loaded, so the
// status bar dropped its version pill, while the devtools mirror and the pinned
// stores that import this one kept reading the first.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedConfigStore: ReturnType<typeof createConfigStore> | undefined = import.meta.hot?.data?.configStore;
if (preservedConfigStore) refreshPinnedStore(preservedConfigStore, configStoreInitializer);

export const useConfigStore = preservedConfigStore ?? createConfigStore();

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.configStore = useConfigStore;
  // Hand every update on to this module's importers, so each re-evaluates against
  // the pinned instance. Safe only because this module is in no import cycle (Vite
  // turns an invalidate() from inside one into a full page reload). An edit to an
  // action body here still runs the pinned instance's original closure until a full
  // reload, and an action added or renamed here is missing from the pinned instance
  // until then, so a component that calls it throws. Prod is unaffected:
  // import.meta.hot is undefined there.
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.accept(() => import.meta.hot.invalidate());
}

/** The committed theme as the app resolves it: the hand-picked one, or with
 *  `themeFollowsSystem` on, the pair member for the OS's current side. */
export function resolvedTheme(state: Pick<ConfigStore, 'config' | 'systemPrefersDark'>): ThemeMode {
  return resolveTheme(state.config, state.systemPrefersDark);
}

/** The theme the app is painting right now: a hover preview from the Theme tab while
 *  one is resting, otherwise the resolved committed theme. */
export function shownTheme(state: Pick<ConfigStore, 'config' | 'themePreview' | 'systemPrefersDark'>): ThemeMode {
  return state.themePreview ?? resolvedTheme(state);
}

// Keep the OS reading live. A theme following the system repaints through the
// subscription below the moment the OS flips, with no restart and no config write.
// Removed by the dispose at the bottom of this file.
const onAppearanceChange = (event: MediaQueryListEvent) => useConfigStore.setState({ systemPrefersDark: event.matches });
systemAppearance?.addEventListener('change', onAppearanceChange);

// Sync the shown theme -> <html> class whenever it changes, and the RESOLVED committed
// theme -> localStorage, which seeds the FOUC-prevention script on the next launch and
// so must never see a preview. Runs outside React render so the DOM is always in sync.
// hmr-safe: the pinned instance outlives this module, so the dispose below releases this
// listener and the next evaluation subscribes its own; otherwise they would stack per update.
const unsubscribeThemeSync = useConfigStore.subscribe((state, prevState) => {
  const resolved = resolvedTheme(state);
  if (resolved !== resolvedTheme(prevState)) {
    try { localStorage.setItem('kng-resolved-theme', resolved); } catch {
      // report-ok: localStorage may be unavailable, and it only seeds the next launch's first paint.
    }
    // A commit from the Theme tab parks the preview ON the committed theme while the
    // config write is in flight, so the app never drops back to the old theme for the
    // round trip. Once the write lands the preview is redundant; retire it here, where
    // the catch-up is visible, and nothing repaints because shown stays the same. A
    // parked commit for the OTHER OS side never equals `resolved`, so it is the grid's
    // own landing watch that ends that one (`commit` in ThemeTab.tsx).
    if (state.themePreview === resolved) {
      useConfigStore.setState({ themePreview: null });
      return;
    }
  }
  const shown = shownTheme(state);
  if (shown !== shownTheme(prevState)) {
    const classList = document.documentElement.classList;
    classList.forEach(className => { if (className.startsWith('theme-')) classList.remove(className); });
    if (shown !== 'dark') classList.add(`theme-${shown}`);
  }
});

// Toggle CSS keyframe animations via .no-motion class on <html>.
// hmr-safe: released by the dispose below, for the same reason as the theme sync.
const unsubscribeMotionSync = useConfigStore.subscribe((state, prevState) => {
  if (state.config.animationsEnabled !== prevState.config.animationsEnabled) {
    document.documentElement.classList.toggle('no-motion', !state.config.animationsEnabled);
  }
});

// Vite keeps one dispose callback per module, and a later `hot.dispose` call replaces an
// earlier one. So every teardown in this module lives in this one callback.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.dispose(() => {
    systemAppearance?.removeEventListener('change', onAppearanceChange);
    unsubscribeThemeSync();
    unsubscribeMotionSync();
  });
}
