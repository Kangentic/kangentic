import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDirs } from './paths';
import type { AppConfig, DeepPartial, PermissionMode, ThemeMode } from '../../shared/types';
import { DEFAULT_CONFIG } from '../../shared/types';
import { normalizeLegacyBoardPromptLibrary } from '../../shared/board/board-prompts-legacy';
import { deepMerge, deepMergeConfig } from '../../shared/config/object-utils';
import { safeWriteJson } from '../safe-write';
import { isRenameBlockedByOpenRead, openReadBlockingRename, readFileTracked } from '../open-reads';
import { reportSyncWriteFailure } from './write-failure-notice';
import { dataDirFailureTags } from './data-dir-failure';
import { migrateLegacyDesignGuide } from './legacy-design-guide';
import { migrateLegacyGitKeys } from './legacy-git-keys';
import { migrateLegacyIdleTimeout } from './legacy-idle-timeout';
import { migrateLegacyMemoryKeys } from './legacy-memory-keys';
import { timeSyncWork } from '../diagnostics/event-loop-lag';
import { PREVIOUS_TERMINAL_DEFAULTS, isPreviousTerminalDefault, nativeTerminalDefaults } from '../../shared/terminal/terminal-native-defaults';

/** `DEFAULT_CONFIG` with this platform's native terminal font, size and cursor, as a
 *  fresh copy: the shallow spread the load paths used shared `DEFAULT_CONFIG`'s nested
 *  `terminal` object, which a later write to `this.config.terminal` would mutate. */
function platformDefaults(): AppConfig {
  const native = nativeTerminalDefaults(process.platform);
  return {
    ...DEFAULT_CONFIG,
    terminal: { ...DEFAULT_CONFIG.terminal, fontFamily: native.fontFamily, fontSize: native.fontSize, cursorStyle: native.cursorStyle },
  };
}

/** Dotted paths in AppConfig that must be REPLACED wholesale on a partial update
 *  (not deep-merged), so key/window deletion and a full-blob reset both work. This
 *  covers true `Record<string, ...>` dictionaries (where merge would leak deleted
 *  keys) AND renderer-authoritative layout blobs (`commandTerminalWorkspace`,
 *  `commandTerminalPanel`, `commandTerminalPanelByShape`, `monitorWorkspace`) the
 *  renderer always writes in full. The panel's places are a map of shapes, so a
 *  merge would keep a shape the renderer dropped.
 *
 *  What the layout blobs actually need this for is their OBJECT-shaped fields, not
 *  their arrays: `deepMerge` already assigns an array wholesale (it recurses only
 *  into non-array objects), so the `windows` array shrinks correctly either way.
 *  The entry protects `tileTree` - collapsing a two-pane split to a single leaf
 *  would otherwise merge-leak the old split's `direction` / `children` / `sizes`
 *  onto the leaf - plus any legacy key a rewritten blob is meant to drop. Every
 *  other typed-struct field gets MERGE semantics. Update this list when adding such
 *  a field to AppConfig. */
const CONFIG_DICTIONARY_PATHS = [
  'backlog.labelColors',
  'agent.cliPaths',
  'agent.executionServers',
  'agent.execution',
  'agent.launchOptions',
  'hotkeyOverrides',
  'workspaceByProject',
  'collapsedColumnsByProject',
  'openBoardByProject',
  'commandTerminalWorkspace',
  'commandTerminalPanel',
  'commandTerminalPanelByShape',
  'monitorWorkspace',
  'popOutBounds',
  'terminal.colors',
  'onboardingBaseline',
] as const;

/** Drop keys whose value is undefined. Returns undefined when nothing is left,
 *  so callers can skip writing empty nested objects. */
function pruneUndefined(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = Object.entries(obj).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * The product pair's ids for the three days they existed on `main` before the pair
 * was named. No release carried them, but a dogfooding config file or a project's
 * `.kangentic/config.json` can, and a retired id paints as the classless dark palette.
 */
const RETIRED_THEME_IDS: Record<string, ThemeMode> = { 'kangentic-light': 'clay', 'kangentic-dark': 'rust' };
const THEME_ID_KEYS = ['theme', 'themeLight', 'themeDark'] as const;

/** Rewrite retired theme ids in place across the three theme keys; true when any changed. */
function renameRetiredThemeIds(target: Record<string, unknown>): boolean {
  let changed = false;
  for (const key of THEME_ID_KEYS) {
    const value = target[key];
    if (typeof value === 'string' && value in RETIRED_THEME_IDS) {
      target[key] = RETIRED_THEME_IDS[value];
      changed = true;
    }
  }
  return changed;
}

/**
 * Pick only the project-overridable keys from a config-like object. This is the
 * single definition of "what counts as a project setting". Both the global
 * defaults snapshot (getProjectOverridableDefaults) and new-project seeding
 * (getLastProjectOverrides) run through it, so non-setting keys that also live in
 * `.kangentic/config.json` - importSources, browser, backlog.labelColors, etc. -
 * are never treated as inheritable settings and never get cloned into new projects.
 *
 * Tolerates partial input: undefined leaves and empty nested objects are dropped
 * so a sparsely-configured source project produces a tidy seed.
 *
 * KEEP IN SYNC with pickOverridableSubset() in tests/ui/mock-electron-api.js
 */
export function pickOverridableSubset(source: DeepPartial<AppConfig>): Partial<AppConfig> {
  const result: Record<string, unknown> = {};

  // Board prompts belong to the project they were saved in and never seed a new
  // project, so `boardPrompts` is deliberately absent from this subset.
  if (source.theme !== undefined) result.theme = source.theme;
  // The follow-system trio travels with `theme`: all four are the Theme tab.
  if (source.themeFollowsSystem !== undefined) result.themeFollowsSystem = source.themeFollowsSystem;
  if (source.themeLight !== undefined) result.themeLight = source.themeLight;
  if (source.themeDark !== undefined) result.themeDark = source.themeDark;

  // terminal.* (shell, fontSize, fontFamily, scrollbackLines, cursorStyle) used
  // to be project-overridable but is now global-only
  // (see the doc comments on AppConfig['terminal'] in shared/types.ts) - shell
  // in particular was never reliably per-project at the PTY-spawn level
  // (SessionManager caches a single configuredShell keyed to whichever project
  // is currently focused), so this function deliberately does not pick a
  // terminal block at all anymore.

  // agent.execution (local/remote mode + server working directory) is
  // deliberately NOT included here, even though it is project-scoped and
  // user-editable in Project Settings: this function also seeds a BRAND NEW
  // project's config from the most-recently-configured project
  // (getLastProjectOverrides in ipc/helpers/project-create.ts), and a remote server's working
  // directory is project-specific data (like browser.defaultUrl) - it would
  // point a new project's tasks at a different project's server-side
  // directory. `agent.execution` is written directly via updateProjectOverride
  // (setting-scope.tsx), which does not go through this function.
  if (source.agent?.permissionMode !== undefined) {
    result.agent = { permissionMode: source.agent.permissionMode };
  }

  const git = pruneUndefined({
    worktreesEnabled: source.git?.worktreesEnabled,
    autoCleanup: source.git?.autoCleanup,
    defaultBaseBranch: source.git?.defaultBaseBranch,
    copyFiles: source.git?.copyFiles,
    initScript: source.git?.initScript,
    linkNodeModules: source.git?.linkNodeModules,
    linkFolders: source.git?.linkFolders,
    holdPromptForInitScript: source.git?.holdPromptForInitScript,
    prAutoRefresh: source.git?.prAutoRefresh,
    autoFetch: source.git?.autoFetch,
    prBypassCountsAsReady: source.git?.prBypassCountsAsReady,
  });
  if (git) result.git = git;

  return result as Partial<AppConfig>;
}

/**
 * How often `getEffectiveConfig` checks a project's `.kangentic/config.json`
 * in the background, at most. The check is a stat, and the file is read again only when
 * its time or size changed. A change Kangentic writes is seen at once (see
 * `saveProjectOverrides`); a hand edit is seen once a check after it lands, so within
 * about this long of the next call.
 */
const PROJECT_OVERRIDES_REFRESH_MS = 1000;

/** The `safeWriteJson` source of every project settings write. */
const PROJECT_OVERRIDES_WRITE_SOURCE = 'config_project_override';

/** What tells one version of a file from another without reading it. */
interface FileStamp {
  mtimeMs: number;
  size: number;
}

/** A project's overrides as `getEffectiveConfig` serves them. */
interface CachedProjectOverrides {
  configPath: string;
  /** Never handed out: every read gets its own copy. */
  overrides: Partial<AppConfig> | null;
  /** The file text they were parsed from, or null when unknown (a save, a migration rewrite, no file). */
  raw: string | null;
  /** The file these overrides match, or null when unknown, which makes the next check read it. */
  stamp: FileStamp | null;
  /** They were saved but are not on disk: the write waits for an open read, or it failed. */
  unwritten: boolean;
  /** An asynchronous re-read is out. */
  refreshing: boolean;
  /** When the last asynchronous re-read started (epoch ms). */
  refreshedAt: number;
}

interface ParsedProjectOverrides {
  overrides: Partial<AppConfig> | null;
  /** A migration saved them, so the cache already holds an entry from that save. */
  rewritten: boolean;
}

function projectConfigPath(projectPath: string): string {
  return path.join(projectPath, '.kangentic', 'config.json');
}

/** Whether the folder a config.json lives in is there. A write to one that is gone would rebuild it. */
function configFolderExists(configPath: string): boolean {
  return fs.existsSync(path.dirname(configPath));
}

function stampOf(stats: fs.Stats): FileStamp {
  return { mtimeMs: stats.mtimeMs, size: stats.size };
}

function readStampSync(filePath: string): FileStamp | null {
  try {
    return stampOf(fs.statSync(filePath));
  } catch {
    // report-ok: no stamp only means the next background check reads the file, and a missing
    // file is the usual reason.
    return null;
  }
}

export class ConfigManager {
  private config: AppConfig | null = null;
  /**
   * Each project's overrides, so `getEffectiveConfig` reads the file
   * synchronously only the first time. That read sits on main's thread, and
   * spawns, moves and PR sweeps read the file 14 times for one task start: idle it
   * takes under a millisecond, under a disk load (a Done move deleting a
   * node_modules) one took 176 ms. The global config is never re-read after
   * `load()` at all; a project's is checked in the background instead, since a
   * hand edit or another instance can write the same file.
   */
  private readonly projectOverridesCache = new Map<string, CachedProjectOverrides>();
  /** Writes waiting for an open read of their file, by `overridesKey`. Each resolves with whether it landed. */
  private readonly queuedProjectWrites = new Map<string, Promise<boolean>>();

  /** One entry per folder: `C:\p`, `c:\p` and `C:/p` are the same project on Windows. */
  private overridesKey(projectPath: string): string {
    const resolved = path.resolve(projectPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  load(): AppConfig {
    if (this.config) return this.config;

    // A failed mkdir here (dead volume) must degrade to defaults, not throw out
    // of load() - the readFileSync below already tolerates a missing directory
    // (ENOENT falls into the catch and sets configFileUnreadable), so swallowing
    // this one is enough to let the rest of the method run its normal fallback.
    // Tagged apart from the 'config' file write below on purpose: ensureDirs()
    // creates configDir, projectsDir AND modelsDir, and the models cache can
    // sit on a different volume. Sharing one tag would let a later successful
    // config-file write clear a still-broken models-directory latch, which is
    // the cross-source interleaving write-failure-notice.ts exists to prevent.
    try {
      ensureDirs();
    } catch (error) {
      reportSyncWriteFailure(error, 'config_dirs', dataDirFailureTags(error));
    }
    let parsed: Record<string, unknown> | null = null;
    // `parsed === null` covers two very different states: there is no config file
    // yet, or there is one and we could not read or parse it. The migrations below
    // save(), which rewrites the file wholesale - harmless on a fresh install, and
    // destructive on a file that is merely unparseable. Keep them apart.
    let configFileUnreadable = false;
    try {
      const raw = fs.readFileSync(PATHS.configFile, 'utf-8');
      const rawParsed: unknown = JSON.parse(raw);
      // JSON.parse can succeed on content that is valid JSON but not a usable config
      // object: `null`, an array, or a bare primitive (number/string/boolean). None of
      // those throw here, so without this guard they would fall through as if the file
      // had been read successfully - `parsed && 'claude' in parsed` below throws on a
      // primitive (the `in` operator requires an object operand), and for an array
      // deepMergeConfig silently returns a bare-defaults copy with no error at all,
      // which the unconditional windowLightDismiss migration further down would then
      // persist over the file's actual (non-object) contents. Treat this exactly like
      // an unparseable file: fall back to defaults in memory, leave the file untouched.
      if (rawParsed !== null && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
        parsed = rawParsed as Record<string, unknown>;
        delete parsed.boardPrompts;
        this.config = deepMergeConfig(platformDefaults(), parsed as Partial<AppConfig>);
      } else {
        this.config = platformDefaults();
        configFileUnreadable = true;
      }
    } catch {
      this.config = platformDefaults();
      configFileUnreadable = fs.existsSync(PATHS.configFile);
    }

    // One-time migration: claude.* namespace -> agent.* (cliPath -> cliPaths).
    // Spread the already-merged default first so any new agent.* fields added
    // in the future are carried through without having to touch this block.
    if (parsed && 'claude' in parsed && !('agent' in parsed)) {
      const legacy = parsed.claude as Record<string, unknown>;
      const cliPath = legacy.cliPath;
      this.config.agent = {
        ...this.config.agent,
        permissionMode: (legacy.permissionMode as PermissionMode) ?? this.config.agent.permissionMode,
        cliPaths: typeof cliPath === 'string' ? { claude: cliPath } : {},
        maxConcurrentSessions: (legacy.maxConcurrentSessions as number) ?? this.config.agent.maxConcurrentSessions,
        idleTimeoutMinutes: (legacy.idleTimeoutMinutes as number) ?? this.config.agent.idleTimeoutMinutes,
      };
      delete (this.config as unknown as Record<string, unknown>).claude;
      this.save(this.config);
    }

    // One-time migration: the idle timeout's 0-means-off minutes became a
    // switch plus minutes (see legacy-idle-timeout.ts). A file still in the
    // claude.* shape carried the minutes there. The merged copy already holds
    // the new keys' defaults, so the parsed file decides what was saved.
    const explicitIdleAgent = (parsed?.agent ?? parsed?.claude) as Record<string, unknown> | undefined;
    if (explicitIdleAgent && typeof explicitIdleAgent === 'object'
      && migrateLegacyIdleTimeout(
        this.config.agent as unknown as Record<string, unknown>,
        explicitIdleAgent,
        DEFAULT_CONFIG.agent.idleTimeoutMinutes,
      )) {
      this.save(this.config);
    }

    // One-time migration: drop a leftover top-level claude.* block that sits beside agent.*. The
    // migration above runs only when agent.* is missing, so a file that gained agent.* some other
    // way kept both, and nothing reads claude.* (#1409: it held maxConcurrentSessions 8 beside
    // agent's 20, and an agent reading the file reported the cap as 8). Only the top-level key:
    // per-agent maps keyed `claude` (discoveredContextWindowsByAgent, cliPaths) are untouched.
    // Runs after the idle migration above, which reads parsed.claude when agent.* is absent.
    if (parsed && 'claude' in parsed && 'agent' in parsed) {
      delete (this.config as unknown as Record<string, unknown>).claude;
      this.save(this.config);
    }

    // One-time migration: legacy permission mode values -> new names
    const pm = this.config.agent.permissionMode as string;
    const migrationMap: Record<string, string> = {
      'dangerously-skip': 'bypassPermissions',
      'project-settings': 'acceptEdits',
      'bypass-permissions': 'bypassPermissions',
      'manual': 'acceptEdits',
    };
    if (pm in migrationMap) {
      this.config.agent.permissionMode = migrationMap[pm] as PermissionMode;
      this.save(this.config);
    }

    // One-time migration: the product pair's retired ids -> clay / rust.
    if (parsed && renameRetiredThemeIds(this.config as unknown as Record<string, unknown>)) {
      this.save(this.config);
    }

    // One-time migration: notifyIdleOnInactiveProject -> notifications.desktop.onAgentIdle
    if (parsed && 'notifyIdleOnInactiveProject' in parsed) {
      this.config.notifications.desktop.onAgentIdle = Boolean(parsed.notifyIdleOnInactiveProject);
      delete (this.config as unknown as Record<string, unknown>).notifyIdleOnInactiveProject;
      this.save(this.config);
    }

    // One-time migration: drop stale global terminal.* keys whose settings were
    // removed. scrollbackLines became a fixed internal constant
    // (TERMINAL_SCROLLBACK_LINES in useTerminal.ts). backspaceSendsCtrlH only
    // re-mapped plain Backspace to the byte Ctrl+Backspace already sends. A
    // terminal setting removed later goes in this list and in
    // loadProjectOverrides()'s droppedKeys, which strips it from project files.
    const parsedTerminal = parsed?.terminal as Record<string, unknown> | undefined;
    const removedTerminalKeys = ['scrollbackLines', 'backspaceSendsCtrlH'] as const;
    if (parsedTerminal && typeof parsedTerminal === 'object'
      && removedTerminalKeys.some((key) => key in parsedTerminal)) {
      const loadedTerminal = this.config.terminal as unknown as Record<string, unknown>;
      for (const key of removedTerminalKeys) delete loadedTerminal[key];
      this.save(this.config);
    }

    // One-time migration: drop a stale agent.queueOverflow. Its Reject choice
    // was never read, so a request at the cap always queued; the setting was
    // removed rather than left as a switch that does nothing.
    const parsedAgent = parsed?.agent as Record<string, unknown> | undefined;
    if (parsedAgent && typeof parsedAgent === 'object' && 'queueOverflow' in parsedAgent) {
      delete (this.config.agent as unknown as Record<string, unknown>).queueOverflow;
      this.save(this.config);
    }

    // One-time migration: the git refresh intervals became switches, and
    // prEvaluateBranchPolicies went away (see legacy-git-keys.ts). The merged
    // copy already holds the new keys' defaults, so the parsed file decides
    // whether one was set explicitly.
    const parsedGit = parsed?.git as Record<string, unknown> | undefined;
    if (parsedGit && typeof parsedGit === 'object'
      && migrateLegacyGitKeys(this.config.git as unknown as Record<string, unknown>, parsedGit)) {
      this.save(this.config);
    }

    // One-time migration: the `memory` block became `knowledgeGraph`, and two
    // of its keys took their Settings rows' names (see legacy-memory-keys.ts).
    if (parsed && migrateLegacyMemoryKeys(this.config as unknown as Record<string, unknown>, parsed)) {
      this.save(this.config);
    }

    // One-time migration: a design guide saved as one full copy became the owner's
    // changes to the default (see legacy-design-guide.ts).
    if (parsed && this.config.artifacts && typeof this.config.artifacts === 'object'
      && migrateLegacyDesignGuide(this.config.artifacts as unknown as Record<string, unknown>)) {
      this.save(this.config);
    }

    // One-time migration: toasts default to 5 seconds, not 4. save() writes the
    // whole blob, so an install that ran under the old default holds a persisted 4
    // that a new default never reaches. That 4 cannot be told from a deliberate
    // choice, so this knowingly moves one made before the change. A file with no
    // `muted` key predates it, and the save below writes that key, so this runs
    // once and a 4 set afterwards sticks.
    const parsedNotifications = parsed?.notifications as Record<string, unknown> | undefined;
    const parsedToasts = parsedNotifications?.toasts as Record<string, unknown> | undefined;
    if (parsedNotifications && !('muted' in parsedNotifications) && parsedToasts?.durationSeconds === 4) {
      this.config.notifications.toasts.durationSeconds = 5;
      this.save(this.config);
    }

    // One-time migration: adopt the `focused` light-dismiss default. Changing
    // DEFAULT_CONFIG alone reaches fresh installs only, because save() writes the
    // whole blob and load() lets a persisted value beat the default - so every
    // install that ran under the old `single` default keeps it. That matters
    // rather than being cosmetic: `single` resolves to no target once a second
    // window is open, so click-outside close silently stops working there.
    //
    // A persisted `single` is indistinguishable from a deliberate choice, so this
    // knowingly overrides one made before the flip shipped. The marker bounds it
    // to a single rewrite, so re-picking `single` afterwards sticks. It runs on a
    // fresh install too (a no-op on an already-`focused` value) rather than being
    // gated on `parsed`, so the marker is persisted on the first launch instead of
    // being re-evaluated on every one until some unrelated save happens to land.
    if (!this.config.hasMigratedWindowLightDismissDefault) {
      this.config.hasMigratedWindowLightDismissDefault = true;
      if (this.config.windowLightDismiss === 'single') {
        this.config.windowLightDismiss = 'focused';
      }
      // The one exception to running unconditionally: an existing file we failed to
      // parse. Every migration above this one is `parsed`-gated, so before this block
      // an unparseable config was left on disk untouched and the session merely ran on
      // defaults. Saving here would replace it with bare defaults at launch and destroy
      // whatever was hand-recoverable in it. Deferring costs nothing - the marker is
      // still false next launch and the rewrite is idempotent.
      if (!configFileUnreadable) {
        this.save(this.config);
      }
    }

    // One-time migration: adopt the idle pause's `on` default, for the reason
    // above: a saved `false` beats the new default on every install that ran
    // under the old one, and it cannot be told from a deliberate off. The marker
    // bounds this to one rewrite, so turning it off afterwards sticks. The saved
    // minutes stay. Runs after the legacy idle-timeout read above, which writes
    // the `false` this replaces.
    if (!this.config.hasMigratedIdleTimeoutDefault) {
      this.config.hasMigratedIdleTimeoutDefault = true;
      this.config.agent.idleTimeoutEnabled = true;
      if (!configFileUnreadable) {
        this.save(this.config);
      }
    }

    // One-time migration: adopt kangentic.json Auto-apply changes' `on` default, for
    // the same reason: a saved `false` beats the new default on every install that
    // ran under the old one, and it cannot be told from a deliberate off. The marker
    // bounds this to one rewrite, so turning it off afterwards sticks.
    if (!this.config.hasMigratedSkipBoardConfigConfirmDefault) {
      this.config.hasMigratedSkipBoardConfigConfirmDefault = true;
      this.config.skipBoardConfigConfirm = true;
      if (!configFileUnreadable) {
        this.save(this.config);
      }
    }

    // One-time purge: clear `discoveredModelsByAgent`. `loadAgentList` used to seed
    // that cache from each adapter's `capabilities.models` with a union that only
    // ever grew, so any model an adapter ever reported became permanent - including
    // the eight-entry hardcoded Cursor fallback list this release deletes. A seeded
    // entry is byte-identical to a learned one, so there is nothing to filter on and
    // the whole map goes. Genuinely learned models are re-learned the next time one
    // runs (`rememberDiscoveredModel`, from live status telemetry); offering models
    // the CLI no longer serves is the bug being fixed, so that trade is the point.
    //
    // This must run in MAIN, before the renderer's first read: the renderer's writers
    // spread the current value (`{ ...current, [agent]: next }`), so a renderer holding
    // a pre-purge config would write the stale map straight back. Same
    // unreadable-file deferral as the migration above, for the same reason.
    //
    // The clear must stay a mutation of `this.config` followed by saving that WHOLE
    // object. `discoveredModelsByAgent` is not in `CONFIG_DICTIONARY_PATHS`, so it gets
    // merge semantics, and `save({ discoveredModelsByAgent: {} })` would merge an empty
    // map into the populated one and purge nothing. It works here only because `current`
    // and `partial` are the same already-emptied object.
    if (!this.config.hasPurgedSeededDiscoveredModels) {
      this.config.hasPurgedSeededDiscoveredModels = true;
      this.config.discoveredModelsByAgent = {};
      if (!configFileUnreadable) {
        this.save(this.config);
      }
    }

    // One-time migration: move an install still on the old shared terminal font and
    // size to its platform's native default (Windows Terminal's on Windows, GNOME
    // Terminal's on Linux). A fresh install already has it from `platformDefaults()`;
    // an older one has the old values written to disk by its first save. The exact old
    // font AND size means nobody chose them; the cursor moves with them only while it
    // is still the old block. Same marker, fresh-install persistence and
    // unreadable-file deferral as the light-dismiss migration above.
    if (!this.config.hasMigratedNativeTerminalDefaults) {
      this.config.hasMigratedNativeTerminalDefaults = true;
      if (isPreviousTerminalDefault(this.config.terminal)) {
        const native = nativeTerminalDefaults(process.platform);
        this.config.terminal = {
          ...this.config.terminal,
          fontFamily: native.fontFamily,
          fontSize: native.fontSize,
          cursorStyle: this.config.terminal.cursorStyle === PREVIOUS_TERMINAL_DEFAULTS.cursorStyle
            ? native.cursorStyle
            : this.config.terminal.cursorStyle,
        };
      }
      if (!configFileUnreadable) {
        this.save(this.config);
      }
    }

    return this.config;
  }

  /**
   * Merges `partial` into the in-memory config and persists it. Returns whether
   * the write actually reached disk - `false` on a write failure (already
   * reported through `write-failure-notice.ts`), which callers may check, but
   * the in-memory config is updated regardless: a settings write failing must
   * not roll back a value the user just changed for THIS session, only fail to
   * carry it to the next one. DESKTOP-14/DESKTOP-13 were this method throwing
   * out of a timer (uncaught exception) and out of the `config:set` IPC handler
   * (unhandled rejection, never caught) when the data directory went unwritable.
   */
  save(partial: Partial<AppConfig>): boolean {
    const current = this.load();
    const { boardPrompts: _boardPrompts, ...globalPartial } = partial;
    // Use merge semantics so partial updates to typed structs (e.g. contextBar)
    // preserve unmentioned keys. Dictionary paths (Record<string, ...>) still
    // replace wholesale so deletion of map entries works.
    this.config = deepMerge(current, globalPartial, {
      replaceFlatMaps: false,
      dictionaryPaths: CONFIG_DICTIONARY_PATHS,
    });
    return safeWriteJson(PATHS.configFile, this.config, 'config');
  }

  /**
   * Read a project's overrides from disk, now. Every read-modify-write of the
   * file starts here, so it never reads the cache; it refreshes it instead. The one
   * exception is a save that is not on disk: the file still holds the value it replaces,
   * so the saved one is returned, and the next save carries it along.
   */
  loadProjectOverrides(projectPath: string): Partial<AppConfig> | null {
    const cached = this.projectOverridesCache.get(this.overridesKey(projectPath));
    if (cached?.unwritten) return structuredClone(cached.overrides);
    const configPath = projectConfigPath(projectPath);
    // Taken before the read: a write between the two then shows as a change to the next check.
    const stamp = readStampSync(configPath);
    let raw: string;
    try {
      raw = timeSyncWork('config:project-read', () => fs.readFileSync(configPath, 'utf-8'));
    } catch {
      this.cacheProjectOverrides(projectPath, { overrides: null, raw: null, stamp: null });
      return null;
    }
    const parsed = this.parseProjectOverrides(projectPath, raw) ?? { overrides: null, rewritten: false };
    this.cacheParsedOverrides(projectPath, parsed, raw, stamp);
    return parsed.overrides;
  }

  /**
   * Parse a project's config.json text and run the one-time migrations, which
   * rewrite the file when they change it. Undefined when the text is not JSON.
   */
  private parseProjectOverrides(
    projectPath: string,
    raw: string,
  ): ParsedProjectOverrides | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    // A bare number, string or array holds no overrides, and the `in` checks
    // below would throw on a primitive (in the background re-read, every second).
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { overrides: null, rewritten: false };
    const overrides = parsed as Record<string, unknown>;
    if (overrides.boardPrompts !== undefined) {
      overrides.boardPrompts = normalizeLegacyBoardPromptLibrary(overrides.boardPrompts);
    }
    let rewritten = false;

    // One-time migration: claude.* -> agent.* in project overrides
    if ('claude' in overrides && !('agent' in overrides)) {
      const legacy = overrides.claude as Record<string, unknown>;
      overrides.agent = { ...legacy };
      delete (overrides.agent as Record<string, unknown>).cliPath;
      // A removed setting (see the agent.queueOverflow strip in load()).
      delete (overrides.agent as Record<string, unknown>).queueOverflow;
      delete overrides.claude;
      this.saveProjectOverrides(projectPath, overrides as Partial<AppConfig>);
      rewritten = true;
    }

    // One-time migration: terminal.{shell,fontFamily,fontSize,scrollbackLines,
    // cursorStyle,backspaceSendsCtrlH} moved from project-overridable to
    // global-only (see the doc comments on AppConfig['terminal'] in
    // shared/types.ts); scrollbackLines and backspaceSendsCtrlH were later
    // removed outright, and load() strips those two from the global file
    // through its removedTerminalKeys. Any value a project already had is dropped rather
    // than promoted to global - a user with several projects holding
    // different values would otherwise have one arbitrarily "win" depending
    // on load order. Global terminal settings simply start from
    // DEFAULT_CONFIG (or whatever the user later sets).
    const legacyTerminal = overrides.terminal as Record<string, unknown> | undefined;
    if (legacyTerminal) {
      const droppedKeys = ['shell', 'fontFamily', 'fontSize', 'scrollbackLines', 'cursorStyle', 'backspaceSendsCtrlH'] as const;
      const hadDroppedKey = droppedKeys.some((key) => key in legacyTerminal);
      if (hadDroppedKey) {
        for (const key of droppedKeys) delete legacyTerminal[key];
        if (Object.keys(legacyTerminal).length === 0) {
          delete overrides.terminal;
        }
        this.saveProjectOverrides(projectPath, overrides as Partial<AppConfig>);
        rewritten = true;
      }
    }

    // One-time migration: the product pair's retired ids -> clay / rust.
    if (renameRetiredThemeIds(overrides)) {
      this.saveProjectOverrides(projectPath, overrides as Partial<AppConfig>);
      rewritten = true;
    }

    // No read copies this instance's global settings into the project. A project
    // with no `agent.cliPaths` already resolves the global ones through
    // `getEffectiveConfig`, and such a copy once put a test instance's stub CLI
    // into every real project on the machine (see project-folder-ownership.md).

    // One-time migration: the git refresh intervals became switches, and
    // prEvaluateBranchPolicies went away (see legacy-git-keys.ts).
    const overrideGit = overrides.git as Record<string, unknown> | undefined;
    if (overrideGit && typeof overrideGit === 'object' && migrateLegacyGitKeys(overrideGit)) {
      this.saveProjectOverrides(projectPath, overrides as Partial<AppConfig>);
      rewritten = true;
    }

    // The agent cap is global-only: the session queue is this computer's, shared by every
    // project. A project file can still hold it (the claude.* migration above carries a legacy
    // maxConcurrentSessions over), and through the merge it would set the cap, or turn the
    // queue off, while that project is open. Dropped in memory only, so every reader of the
    // effective config (the queue, the board summary, the phone, the task window) reads the
    // global value. The read leaves the file as it is, and the project's next save drops them there.
    const overrideAgent = overrides.agent as Record<string, unknown> | undefined;
    if (overrideAgent && typeof overrideAgent === 'object') {
      delete overrideAgent.maxConcurrentSessions;
      delete overrideAgent.maxConcurrentSessionsEnabled;
    }

    return { overrides: overrides as Partial<AppConfig>, rewritten };
  }

  /**
   * Same non-throwing contract as `save()`, for the per-project `.kangentic/config.json`:
   * memory takes the change first, so every reader is served the new overrides at once
   * whatever becomes of the write.
   *
   * On Windows a background re-read of the file blocks the rename that lands a write, for
   * as long as main's thread waits for it (see `open-reads.ts`). A save that meets one
   * queues its write for when the read closes. Later saves before then replace the value
   * that write lands.
   *
   * Returns false when the write failed, and true when it landed or is queued.
   * `projectOverridesWritten` says which. A failed write is tried again by the project's
   * next save and at quit. It has no timer, because a try against a file another program
   * holds blocks main for 100 ms.
   */
  saveProjectOverrides(projectPath: string, overrides: Partial<AppConfig>): boolean {
    const normalized = overrides?.boardPrompts === undefined ? overrides : {
      ...overrides,
      boardPrompts: normalizeLegacyBoardPromptLibrary(overrides.boardPrompts),
    };
    this.cacheProjectOverrides(projectPath, { overrides: normalized, raw: null, stamp: null, unwritten: true });
    const cacheKey = this.overridesKey(projectPath);
    if (this.queuedProjectWrites.has(cacheKey)) return true;
    const configPath = projectConfigPath(projectPath);
    const openRead = openReadBlockingRename(configPath);
    if (!openRead) return this.writeUnwrittenOverrides(cacheKey);
    this.queuedProjectWrites.set(cacheKey, openRead.then(() => {
      this.queuedProjectWrites.delete(cacheKey);
      // The read had the file open, so a folder that is missing now was removed meanwhile.
      return configFolderExists(configPath) && this.writeUnwrittenOverrides(cacheKey);
    }));
    return true;
  }

  /** Whether the project's last save is on disk, once a write it queued has run. */
  async projectOverridesWritten(projectPath: string): Promise<boolean> {
    const cacheKey = this.overridesKey(projectPath);
    return this.queuedProjectWrites.get(cacheKey) ?? !this.projectOverridesCache.get(cacheKey)?.unwritten;
  }

  /**
   * Write every project's overrides that are not on disk. For the quit, so it is synchronous
   * and waits for nothing. A project whose folder is gone is skipped rather than rebuilt.
   */
  flushUnwrittenProjectOverrides(): void {
    for (const [cacheKey, entry] of this.projectOverridesCache) {
      if (!entry.unwritten || !configFolderExists(entry.configPath)) continue;
      if (!isRenameBlockedByOpenRead(entry.configPath)) {
        this.writeUnwrittenOverrides(cacheKey);
        continue;
      }
      // Nothing can close the open read while the quit holds main's thread, so the rename
      // cannot work. Node opens files with write sharing, so a write onto the file does. It is
      // not atomic, which is why only the quit, with no later turn to wait for, takes it.
      try {
        fs.writeFileSync(entry.configPath, `${JSON.stringify(entry.overrides, null, 2)}\n`);
        entry.unwritten = false;
      } catch (error) {
        reportSyncWriteFailure(error, PROJECT_OVERRIDES_WRITE_SOURCE);
      }
    }
  }

  /** Put a project's unwritten overrides on disk. True when they are there. */
  private writeUnwrittenOverrides(cacheKey: string): boolean {
    const entry = this.projectOverridesCache.get(cacheKey);
    if (!entry?.unwritten) return true;
    if (!safeWriteJson(entry.configPath, entry.overrides, PROJECT_OVERRIDES_WRITE_SOURCE)) return false;
    entry.unwritten = false;
    // Without it, the first check after every save would read the file back.
    entry.stamp = readStampSync(entry.configPath);
    return true;
  }

  /** Replace a project's cached overrides. A re-read still out finds its entry replaced and is dropped. */
  private cacheProjectOverrides(
    projectPath: string,
    entry: Pick<CachedProjectOverrides, 'overrides' | 'raw' | 'stamp'> & { unwritten?: boolean },
  ): void {
    this.projectOverridesCache.set(this.overridesKey(projectPath), {
      configPath: projectConfigPath(projectPath),
      overrides: structuredClone(entry.overrides),
      raw: entry.raw,
      stamp: entry.stamp,
      unwritten: entry.unwritten ?? false,
      refreshing: false,
      refreshedAt: Date.now(),
    });
  }

  /**
   * Cache what a read of the file parsed to. When a migration saved it, that save's entry
   * stays and takes the overrides: it knows whether the file holds them, and its stamp.
   */
  private cacheParsedOverrides(
    projectPath: string,
    parsed: ParsedProjectOverrides,
    raw: string,
    stamp: FileStamp | null,
  ): void {
    const saved = parsed.rewritten ? this.projectOverridesCache.get(this.overridesKey(projectPath)) : undefined;
    if (saved) {
      saved.overrides = structuredClone(parsed.overrides);
      return;
    }
    this.cacheProjectOverrides(projectPath, { overrides: parsed.overrides, raw, stamp });
  }

  /**
   * A project's overrides for `getEffectiveConfig`: read from disk the first
   * time, then served from the cache as a copy while a background re-read
   * picks up a change another writer made.
   */
  private projectOverridesFor(projectPath: string): Partial<AppConfig> | null {
    const cached = this.projectOverridesCache.get(this.overridesKey(projectPath));
    if (!cached) return this.loadProjectOverrides(projectPath);
    this.refreshProjectOverrides(projectPath, cached);
    return structuredClone(cached.overrides);
  }

  /**
   * Check a cached project's config.json off main's thread, at most once per
   * PROJECT_OVERRIDES_REFRESH_MS. Overrides that are not on disk are newer than the file, so
   * nothing is checked until they land.
   */
  private refreshProjectOverrides(projectPath: string, entry: CachedProjectOverrides): void {
    if (entry.unwritten || entry.refreshing || Date.now() - entry.refreshedAt < PROJECT_OVERRIDES_REFRESH_MS) return;
    entry.refreshing = true;
    entry.refreshedAt = Date.now();
    void this.rereadProjectOverrides(projectPath, entry).finally(() => {
      entry.refreshing = false;
    });
  }

  /** Read the file again if it changed, and cache what it holds. */
  private async rereadProjectOverrides(projectPath: string, entry: CachedProjectOverrides): Promise<void> {
    const cacheKey = this.overridesKey(projectPath);
    // False once a save or a fresh read replaced the entry while this one was out.
    const isCurrent = (): boolean => this.projectOverridesCache.get(cacheKey) === entry;
    let stamp: FileStamp;
    let raw: string;
    try {
      stamp = stampOf(await fs.promises.stat(entry.configPath));
      const unchanged = stamp.mtimeMs === entry.stamp?.mtimeMs && stamp.size === entry.stamp.size;
      if (unchanged || !isCurrent()) return;
      raw = await readFileTracked(entry.configPath);
    } catch (error) {
      // report-ok: only a missing file means no overrides. A read the disk refused keeps the
      // last good ones, and the next refresh reads again.
      const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      if (missing && isCurrent()) this.cacheProjectOverrides(projectPath, { overrides: null, raw: null, stamp: null });
      return;
    }
    if (!isCurrent()) return;
    if (raw === entry.raw) {
      entry.stamp = stamp;
      return;
    }
    const parsed = this.parseProjectOverrides(projectPath, raw);
    // Text that does not parse (a writer mid-edit) keeps the last good overrides.
    if (parsed !== undefined) this.cacheParsedOverrides(projectPath, parsed, raw, stamp);
  }

  /** Extract the project-overridable subset of the current global config.
   *  Used to snapshot defaults when a new project is created so that
   *  future global changes don't retroactively alter existing projects.
   *  Shares its key set with getLastProjectOverrides via pickOverridableSubset.
   *  KEEP IN SYNC with snapshotOverridableDefaults() in tests/ui/mock-electron-api.js */
  getProjectOverridableDefaults(): Partial<AppConfig> {
    return pickOverridableSubset(this.load());
  }

  getEffectiveConfig(projectPath?: string): AppConfig {
    const global = this.load();
    if (!projectPath) return global;

    const overrides = this.projectOverridesFor(projectPath);
    if (!overrides) return global;

    return deepMergeConfig(global, overrides);
  }
}
