import type { PopOutAdoption, PopOutDescriptor, PopOutKind, PopOutParamsByKind } from './pop-out/pop-out';
import type {
  BoardPromptChange, BoardPromptChangeResult, BoardPromptEntry, BoardPromptFiles,
} from './board/board-prompts';
import type { LegacyBoardPromptLibrary } from './board/board-prompts-legacy';
import type { ModelLicenseId } from './dictation/model-licenses';
import type { EmbeddingTier } from './retrieval/embedding-models';
import type { DictationMode } from './dictation/dictation-presets';
import type { BackgroundCommandSupport } from './agent/background-command-spec';
import type {
  AnnouncementArchiveEntry,
  AnnouncementsChangedPayload,
} from './release/announcements';
import type { AppLocale } from './i18n/locales';
import type { UserSetupMatch } from './error-reporting/user-configuration-error';
import type {
  GitActionResult,
  GitActionTarget,
  GitCommitInput,
  GitCreatePullRequestInput,
  GitDraftInput,
  GitDraftResult,
  GitDiscardFileInput,
  GitFileSnapshot,
  GitStageFilesInput,
  GitWorkState,
  GitWorkStateInput,
} from './git/git-work-state';
import type { GuestBrowserShortcut } from './browser/browser-pane-guest-shortcuts';
import type { BrowserCrashKind } from './browser/browser-crash';
import type { IssueTracker } from './issue-links/issue-reference';
import type { ArtifactPickedElement, ViewerFit } from './artifacts/artifact-viewer-protocol';
import { PREVIOUS_TERMINAL_DEFAULTS } from './terminal/terminal-native-defaults';
import {
  DEFAULT_AGENT_ACCOUNTS_CONFIG,
  type AgentAccountKeyFileResult,
  type AgentAccountLoginEnded,
  type AgentAccountLoginRequest,
  type AgentAccountLoginStart,
  type AgentAccountPlanCheckResult,
  type AgentAccountSwitched,
  type AgentAccountSwitchResult,
  type AgentAccountsAllFull,
  type AgentAccountsConfig,
  type AgentAccountsFollowing,
  type AgentAccountsList,
  type AgentAccountKind,
} from './agent/agent-accounts';
import { COMMAND_RAIL_DEFAULT_WIDTH_PX, type CommandTerminalRailState } from './command-terminal/command-terminal-rail';

// === Database Models ===

export interface ProjectGroup {
  id: string;
  name: string;
  position: number;
  is_collapsed: boolean;
}

export interface ProjectGroupCreateInput {
  name: string;
}

/**
 * A dev-server port reserved by one task, held in the GLOBAL database because
 * ports are a shared resource across every project in the instance.
 *
 * A reservation is advisory, and a promise rather than a fact: whether a port
 * is actually usable is answered by a bind probe (`describeDevPorts`), never by
 * this row. That split is deliberate - it is what lets a stale reservation
 * self-correct instead of permanently burning a port, and it is the only way to
 * see a dev server the user started outside Kangentic on a port nothing here
 * ever handed out.
 */
export interface DevPortLease {
  port: number;
  projectId: string;
  taskId: string;
  allocatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  github_url: string | null;
  default_agent: string;
  /** Project-level default model, applied below the column override and above the CLI default. Null means no project preference. */
  default_model: string | null;
  /** Project-level default effort/reasoning level. Null means no project preference. */
  default_effort: string | null;
  group_id: string | null;
  position: number;
  /**
   * Set when the project's repo and agents live on an SSH host (#913). `path` is then a folder on
   * THIS computer that holds the project's local files (config, logs, session staging), and the
   * repo itself is `remote.path` on `remote.hostId`. Absent or null for a project on this computer.
   */
  remote?: ProjectRemote | null;
  last_opened: string;
  created_at: string;
}

/**
 * Which machine a path, URL, pid or port in a tool's answer belongs to: the host an agent works on, or this
 * computer. A project on this computer answers `local` for everything.
 */
export type ValueLocation = 'host' | 'local';

/** Where a remote project's repo lives (#913). */
export interface ProjectRemote {
  hostId: string;
  /** An absolute folder on the host. */
  path: string;
}

/**
 * A Linux machine Kangentic runs agents on over SSH (#913). A host is trusted like this computer, and
 * removing it ends its access. Holds no password and no key material: a key lives in a file.
 */
export interface SshHost {
  id: string;
  /** What the user calls it. */
  name: string;
  /** What `ssh` is given: a name from the user's SSH config, `user@host`, or an `ssh://` URL. */
  destination: string;
  /** A private key file this host signs in with (a chosen key, copied, or one Kangentic created), or null for the user's own SSH setup. */
  key_path: string | null;
  /** Kangentic made the key at `key_path` and deletes it, and its line on the host, when the host is removed. */
  key_created: boolean;
  created_at: string;
  /** Set when the host was removed: its row is kept so adding the same address again brings its projects back. Null for a host in use. */
  removed_at: string | null;
  /** Added back after a removal, with its projects not started yet: they start with its first connection, a restart between included. */
  reveal_pending: boolean;
}

/**
 * Where a host's connection stands, for the settings row and a project's chip. `unreachable` is a
 * connection that has not come up for a while (or a setup step that failed), with the reason in `detail`.
 */
export type SshHostConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'unreachable' | 'stopped';

export interface SshHostStatus {
  host: SshHost;
  state: SshHostConnectionState;
  /** ssh's or the helper's own words about the state, shown as given, or null. */
  detail: string | null;
  /** UTC ISO time the state last changed, or null before the first. */
  since: string | null;
  /** How many Kangentic projects live on this host. */
  projectCount: number;
}

/** The Kangentic program on a host: which version, how long it has run, how many terminals it holds. */
export interface SshHostProgram {
  /** The program's version, or null when the host cannot tell. */
  version: string | null;
  /** This app's version, so the row can say when the host's program is an older one. */
  appVersion: string | null;
  /** UTC ISO time the program started. */
  startedAt: string;
  /** Terminals the program holds that are still running. */
  liveSessions: number;
  /** Versions of the program installed on the host, oldest first. */
  installedVersions: string[];
}

export interface SshClientStatus {
  found: boolean;
  /** ssh's own version line, such as `OpenSSH_9.5p1`. */
  version: string | null;
  error: string | null;
}

export interface SshHostKeyProbe {
  hostname: string;
  port: number;
  keyType: string;
  /** `SHA256:...`, the form a terminal prints. */
  fingerprint: string;
  /** For a host whose key changed: the fingerprint the user trusted before, when known. */
  previousFingerprint?: string | null;
}

/** How Kangentic signs in to a host. None of these asks for a passphrase. */
export type SshSignIn =
  /** The user's own SSH setup: their config, agent and keys, exactly as a terminal uses them. */
  | { method: 'config' }
  /** A private key file the user chose; Kangentic keeps a copy in its own folder. */
  | { method: 'key-file'; keyFilePath: string }
  /** Make a key for this host and add it using the host's password, which is used once and never stored. */
  | { method: 'create-key'; password: string };

export interface SshHostAddInput {
  name: string;
  destination: string;
  signIn: SshSignIn;
  /** The fingerprint the user saw and agreed to. The host must still present it. */
  expectedFingerprint: string;
}

/** What the host row's edit form saves. The name alone saves at once; a new address or a new sign-in is a change of how the host is reached. */
export interface SshHostUpdateInput {
  name: string;
  destination: string;
  /** Required with a new address: the fingerprint the user saw and agreed to for it. */
  expectedFingerprint?: string;
  /** Set to change how Kangentic signs in. Left out, the current sign-in stays. */
  signIn?: SshSignIn;
}

/** A named host in the user's `~/.ssh/config`, offered as an address in Add host. */
export interface SshConfigHost {
  /** What the `Host` line names: the address to type, which `ssh` resolves. */
  alias: string;
  /** Its `HostName`, when the block has one. */
  hostName: string | null;
  /** Its `User`, when the block has one. */
  user: string | null;
}

/** One folder inside a listed directory on a host. */
export interface SshDirectoryEntry {
  name: string;
  /** Whether it is a git repository, so the picker can tag it. */
  isGitRepo: boolean;
}

/** The folders directly inside one directory on a host, for the Directory field's suggestions and its Browse list. */
export interface SshDirectoryListing {
  /** The directory as the host resolved it. */
  path: string;
  /** False for a directory outside the user's home, which Kangentic does not work in and does not list. */
  insideHome: boolean;
  /** False when the directory is not there, as a half-typed path is not. */
  exists: boolean;
  /** Visible folders only, sorted by name. */
  entries: SshDirectoryEntry[];
  /** True when the directory holds more folders than `entries` shows. */
  truncated: boolean;
}

export interface SshRemoteFolderProbe {
  exists: boolean;
  /** The folder as the host resolved it, when it exists. */
  path: string;
  isGitRepo: boolean;
}

export interface SshHostCreateInput {
  name: string;
  destination: string;
  key_path?: string | null;
  key_created?: boolean;
}

/**
 * Adapter-declared affordance shown by ContextBar when the agent CLI
 * exposes no live-telemetry channel (no statusFile / sessionHistory /
 * streamOutput pipeline can be wired). Omit entirely for agents whose
 * `runtime` populates SessionUsage normally - that is the common case.
 *
 * The label and tooltip live with the adapter so agent-specific copy
 * stays inside `src/main/agent/adapters/<agent>/`. The renderer treats
 * this as a generic "telemetry unavailable" signal and never branches
 * on agent name.
 */
export interface AgentLiveTelemetryUnsupported {
  /** Pill text shown in place of the loading spinner. */
  unavailableLabel: string;
  /** Tooltip title shown on the pill (multi-line allowed). */
  unavailableTitle: string;
}

/**
 * Adapter-discovered capabilities surfaced to the renderer. All fields are
 * derived from the live CLI (e.g. parsing `--help`) or runtime probes; nothing
 * is hardcoded in Kangentic. Adapters that cannot discover a capability simply
 * leave the field undefined and the corresponding UI control is not rendered.
 */
export interface AgentCapabilities {
  /** Effort/reasoning levels accepted by the CLI's `--effort` (or equivalent) flag. */
  effortLevels?: string[];
  /**
   * Effort levels per model id, for a CLI whose levels depend on the model
   * (Droid: `droid exec --help` lists each model's own). A model listed here
   * takes its own levels in place of `effortLevels`. A path that passes a
   * level for a known model (the headless answer, summary and automation
   * runs, and the settings rows that choose for them) reads it through
   * `effortLevelsForModel` (`src/shared/agent/effort-levels.ts`). The agent-wide
   * pickers and checks read `effortLevels`, which such a CLI leaves empty: its
   * interactive session takes no effort flag.
   */
  effortLevelsByModel?: Record<string, string[]>;
  /**
   * True when an interactive session takes the chosen model's own levels
   * (`effortLevelsByModel`), so the column, task and project pickers offer
   * `effortLevelsForModel(capabilities, model)` rather than the agent-wide
   * `effortLevels`. OpenCode 2 sets it: a session runs the model's reasoning
   * variant. Unset, the pickers read `effortLevels` (Droid, whose interactive
   * session takes no effort).
   */
  sessionEffortFollowsModel?: boolean;
  /**
   * True when the CLI accepts a model override flag (e.g. Claude `--model <alias>`).
   * Set independently of `models`: when true and `models` has entries, the
   * renderer shows a dropdown; when true and `models` is empty/undefined, the
   * renderer falls back to a free-form text input.
   */
  supportsModelOverride?: boolean;
  /**
   * Model identifiers the user can pick from, each an exact spawnable string.
   * Discovered from the CLI itself (e.g. Claude: the ids its `/model` picker
   * lists plus the ids recorded in its own transcripts). Absent when nothing
   * can be discovered - the renderer falls back to a free-form text input.
   */
  models?: string[];
  /**
   * Friendly display name per entry in `models` and per `modelAliases` id
   * (e.g. `claude-opus-4-8` -> "Opus 4.8", `opus` -> "Opus"), computed by the
   * adapter so no agent-naming knowledge lives in shared or renderer code. The
   * `agent:list` handler also adds a name for each telemetry-learned id the
   * adapter can label (`AgentAdapter.modelDisplayName`, `nameLearnedModels`).
   * An id absent from this map (or when the map itself is absent) falls back
   * to showing its raw id.
   */
  modelDisplayNames?: Record<string, string>;
  /**
   * Floating selectors that follow the latest release of a model family (e.g.
   * Claude's `opus`), in the CLI's own order. The renderer offers them above
   * the specific versions in `models`. Absent when the adapter cannot derive
   * any from the CLI.
   */
  modelAliases?: ModelAliasOption[];
  /**
   * The permission entries this CLI offers, in place of the adapter's own
   * list, for an agent whose modes depend on the installed version (Codex
   * offers "Approve for me" only where its `--help` lists the flag). Absent
   * for every other agent, and the adapter's list is used.
   */
  permissions?: AgentPermissionEntry[];
}

/** One floating model selector, see `AgentCapabilities.modelAliases`. */
export interface ModelAliasOption {
  /** Exact value passed to the CLI's model flag, e.g. `opus`. */
  id: string;
  /**
   * The versioned model id the CLI currently shows for this family, e.g.
   * `claude-opus-5-5`. Absent when the CLI does not say.
   */
  resolvesTo?: string;
}

/**
 * What an agent's Knowledge Graph answer run can do beyond the base: a headless,
 * read-only run with the prompt in and the reply out, which every answering
 * agent meets.
 *
 * Declared by each adapter and read generically, never by agent name. A false
 * flag is a plainer experience, never a failure: without `streaming` the reply
 * lands whole, without `search` it comes from the related work alone.
 */
export interface AnswerCapabilities {
  /** Text reaches `onEvent` as the agent writes it. */
  streaming: boolean;
  /** The run honours `retrieval`: the agent can call Kangentic's search itself. */
  search: boolean;
  /** The run takes a model id, so the Knowledge Graph Model setting is required. */
  model: boolean;
  /** The run passes the Knowledge Graph Effort setting as the CLI's own effort flag. The
   *  setting shows only when this is true AND the CLI reports effort levels. */
  effort: boolean;
  /** The level an answer runs at when the user has not chosen one: Kangentic's
   *  recommendation for reading and reporting, which the user can override.
   *  Used only when the CLI reports it; otherwise no flag is passed. */
  defaultEffort?: string;
}

/**
 * What one headless agent call cost, as the CLI itself reported it.
 *
 * An adapter whose CLI reports no usage never builds one: the caller records
 * null rather than an estimate. Tokens are kept apart by type because a cache
 * read is far cheaper than fresh input and far larger.
 */
export interface AgentCallUsage {
  /** The model that answered, as the CLI named it; null when it did not say. */
  model: string | null;
  /** Fresh (non-cached) input tokens. */
  inputTokens: number;
  /** Tokens written to the prompt cache. */
  cacheCreationInputTokens: number;
  /** Tokens served from the prompt cache. */
  cacheReadInputTokens: number;
  outputTokens: number;
  /** What the CLI priced the call at, or null when it reported tokens and no cost. */
  costUsd: number | null;
}

/**
 * Where an agent CLI runs when it is not this machine, as a session record and
 * the agent list carry it: a WSL distro, for a CLI configured by its
 * `\\wsl.localhost\<distro>\...` path. The main process resolves the full
 * target (`src/main/agent/shared/cli-target.ts`) from this.
 */
export type StoredCliTarget = StoredWslCliTarget | StoredSshCliTarget;

/**
 * A session that ran on a remote host over SSH (#913), as its row keeps it: enough to tell which host
 * ran it (a conversation lives in that host's home, so only that host can resume it) and to map paths
 * back to this computer afterwards.
 */
export interface StoredSshCliTarget {
  kind: 'ssh';
  hostId: string;
  /** The user's home on the host. */
  home: string;
  shellName: string;
  /** This computer's folder standing in for the host's home, for readers; empty until a mirror exists. */
  localHome: string;
  /** Local folder to host folder pairs, the shell folder first. */
  roots: Array<{ local: string; host: string }>;
  linuxCliPath?: string;
}

export interface StoredWslCliTarget {
  kind: 'wsl';
  distro: string;
  /**
   * Where the CLI keeps its files, recorded when its session spawned, so a
   * reader (in main or the retrieval worker) finds a transcript or rollout
   * after the session with no call into the distro: the distro's home as it
   * sees it and as Windows reaches it, and its root share. Absent on the agent
   * list's copy, which only names the distro.
   */
  homeLinux?: string;
  homeUnc?: string;
  uncRoot?: string;
  /** The agent home overrides the distro's shell set (`CODEX_HOME` and the like), named keys only. */
  env?: Record<string, string>;
  /**
   * The CLI's path as the distro sees it, recorded when its session spawned,
   * for a reader that asks the CLI itself after the session (OpenCode keeps its
   * sessions in a SQLite database a share cannot read safely).
   */
  linuxCliPath?: string;
}

export interface AgentDetectionInfo {
  name: string;
  displayName: string;
  found: boolean;
  path: string | null;
  version: string | null;
  /** Set when the configured path runs the CLI inside a WSL distro. */
  cliTarget?: StoredCliTarget;
  /** The error the version probe hit for a configured path, word for word, shown under the path. */
  detectionError?: string;
  /** True when the configured path is a WSL path and this agent does not run from WSL. */
  unsupportedTarget?: boolean;
  /** True when this agent can run a CLI installed inside a WSL distro. */
  supportsWslCli?: boolean;
  /** Set when the inventory was read for a remote project: the host the CLI was looked for on,
   *  in place of this computer. `path` is then the CLI's name there, and `version` the host's. */
  hostId?: string;
  /** What the host said of this CLI: found, not installed there, or unknown because the ask failed
   *  (`detectionError` holds the reason). Only set with `hostId`. */
  hostStatus?: 'found' | 'missing' | 'unknown';
  /** True when this agent cannot run on a host yet (it declares no CLI name there). */
  unsupportedOnHost?: boolean;
  /** True = logged in, false = installed but not authenticated, null/undefined = N/A or not probed. */
  authenticated?: boolean | null;
  permissions: AgentPermissionEntry[];
  defaultPermission: PermissionMode;
  /** Set by adapters that have no live-telemetry channel - drives the ContextBar fallback pill. */
  liveTelemetryUnsupported?: AgentLiveTelemetryUnsupported;
  /** True if the adapter streams account-wide rate-limit windows; gates the ContextBar
   *  rate-limit pill so any session of this agent shows the shared global snapshot. */
  reportsRateLimits?: boolean;
  /** Image extensions (lowercase, no dot) the CLI attaches natively when the file's path
   *  arrives as a bracketed paste (Claude Code: png, jpg, jpeg, gif, webp become an
   *  `[Image #N]` chip). The renderer pastes the bare shell-quoted path for these. A string
   *  array, never a RegExp: this crosses IPC. Undefined = the CLI attaches nothing from a path. */
  pastedImageNativeExtensions?: readonly string[];
  /** Fallback text pasted for an image outside `pastedImageNativeExtensions` (or for every
   *  image when that set is undefined), e.g. "Read this image: {path} ", so the agent reads an
   *  explicit instruction instead of an inert path. Undefined = paste the bare quoted path. */
  pastedImageReferenceTemplate?: string;
  /** True if the adapter exposes a one-shot summarize capability (used by auto-name task title). */
  supportsSummarize?: boolean;
  /** True if the agent says when its turn ended (`AdapterRuntimeStrategy.reportsTurnEnd`), which
   *  is what a column's On agent turn end automations and a workflow task's step check need. */
  reportsTurnEnd?: boolean;
  /** True if Kangentic can read one turn's user messages back from the agent's own transcript,
   *  which a Text match on Your message needs (`text_match_source: 'user'`). Derived from the
   *  adapter having a windowed transcript reader (`canReadTurnUserMessages`), never from its name. */
  reportsUserMessages?: boolean;
  /** True if the adapter can answer a question over supplied context (used by the
   *  Knowledge Graph's Ask). Read instead of the agent's name, per
   *  `.claude/rules/agent-adapters-boundary.md`. */
  supportsAnswerFromContext?: boolean;
  /** What that answer run can do beyond the base, as the adapter declares it.
   *  Absent when the agent cannot answer at all. */
  answerCapabilities?: AnswerCapabilities;
  /** How Kangentic's MCP server reaches the agent's sessions (`AgentAdapter.kangenticMcp`):
   *  `'per-session'` or `'shared-folder'`. Absent = not wired. */
  kangenticMcp?: 'per-session' | 'shared-folder';
  /** The model a Design agent runs when Settings names none (`AgentAdapter.designModel`).
   *  Absent = the CLI's own default. */
  designModel?: string;
  /** The effort a Design agent runs at when Settings names none (`AgentAdapter.designEffort`).
   *  Absent = the CLI's own level. */
  designEffort?: string;
  /** True if Kangentic can run the agent as a workflow's agent: it reaches Kangentic's MCP
   *  server with a URL of its own, and its conversation can be resumed. The Workflow agent
   *  setting offers only these. */
  supportsWorkflowAgent?: boolean;
  /** True if Kangentic can approve the agent's plans for it (`AgentAdapter.supportsPlanAutoApproval`).
   *  A plan column's Plan approval offers Automatic only for these. */
  supportsPlanAutoApproval?: boolean;
  /** True if, as the Design agent, it can publish a local artifact (`AgentAdapter.artifactPublishing`).
   *  The Artifacts view shows Publish only for these. */
  publishesArtifacts?: boolean;
  /** Discovered at detection time; absent for adapters that do not implement discovery. */
  capabilities?: AgentCapabilities;
  /** Present when the adapter can attach to a user-run server instead of spawning locally.
   *  Absent = this agent has no remote-execution capability; the Agent settings tab never
   *  renders remote rows for it. */
  remoteExecution?: AgentRemoteExecutionInfo;
  /** Optional boolean startup toggles this agent CLI exposes (e.g. Codex's "Disable ChatGPT
   *  Apps"). Absent/empty = this agent declares none; the Agent settings tab renders nothing. */
  launchOptions?: readonly AgentLaunchOptionInfo[];
}

/**
 * The two adapter-declared facts the terminal needs to deliver a captured (pasted or
 * dropped) image: which extensions the CLI attaches natively from a pasted path, and the
 * fallback text for the rest. An `AgentDetectionInfo` entry satisfies it directly, so a
 * terminal host passes the agent's entry and never branches on agent name
 * (agent-adapters-boundary.md).
 */
export type PastedImageCapability = Pick<
  AgentDetectionInfo,
  'pastedImageNativeExtensions' | 'pastedImageReferenceTemplate'
>;

/**
 * Renderer-facing description of a single adapter-declared launch-option toggle
 * (`AgentAdapter.launchOptions`). Declares shape and copy only - never a value - so the Agent
 * settings tab can render a toggle for any agent without branching on agent name
 * (agent-adapters-boundary.md). The adapter interprets `id` into whatever CLI flag it needs;
 * nothing outside the adapter knows the mapping.
 */
export interface AgentLaunchOptionInfo {
  /** Stable id, used as the config key under `agent.launchOptions[agentName]`. Never renamed. */
  id: string;
  label: string;
  description: string;
  /** Value used when the user has not set one. */
  default: boolean;
}

/**
 * Renderer-facing description of an adapter's remote-execution capability
 * (`AgentAdapter.remoteExecution`, mirrored here by `agent-list.ts`). Declares
 * shape only - never a value - so the Agent settings tab can render the
 * right fields without branching on agent name.
 */
export interface AgentRemoteExecutionInfo {
  /** Placeholder text for the Server URL field (e.g. "http://10.0.0.5:4096"). */
  urlPlaceholder: string;
  authKind: 'basic' | 'bearerEnv' | 'none';
  /** Whether the server working directory is supplied per-invocation (OpenCode's
   *  `--dir`) or fixed when the server itself starts (Qwen's `--workspace`). A
   *  'server-bound' agent can serve only one directory per running server. */
  workingDirectoryScope: 'per-invocation' | 'server-bound';
  /** Optional adapter-authored caveat shown under the remote fields (e.g. which
   *  Kangentic features are unavailable in remote mode). Renderer just renders
   *  whatever string is present - never branches on agent name to decide the
   *  copy (agent-adapters-boundary.md). Mirrors `AgentLiveTelemetryUnsupported`'s
   *  adapter-declared-copy shape. */
  remoteModeCaveat?: string;
}

/** Credentials for reaching an agent's remote execution server. Shape is a
 *  discriminated union because different agents authenticate differently
 *  (OpenCode: HTTP basic; Codex: a bearer token supplied via an env var NAME,
 *  never the value itself, so the secret never leaves the user's own shell). */
export type AgentExecutionServerAuth =
  | { kind: 'none' }
  | { kind: 'basic'; username: string; password: string }
  | { kind: 'bearerEnv'; envVarName: string };

/** Global, agent-keyed server identity - "where does this agent's remote server
 *  live and how do I authenticate to it". Machine-scoped: not project-overridable,
 *  mirrors `agent.cliPaths`. */
export interface AgentExecutionServer {
  url: string | null;
  auth: AgentExecutionServerAuth;
}

/** Per-project, agent-keyed usage of that server - "does THIS project run this
 *  agent locally or remotely, and if remote, in which server-side directory". */
export interface AgentProjectExecution {
  mode: 'local' | 'remote';
  /** Path on the server. Ignored/unused for a 'server-bound' agent's workingDirectoryScope. */
  workingDirectory: string | null;
}

/** The flattened value threaded through a spawn once a project resolves to
 *  remote mode for an agent - global server identity + this project's directory. */
export interface ResolvedExecutionTarget {
  url: string;
  auth: AgentExecutionServerAuth;
  workingDirectory: string | null;
}

/** Result of probing a remote execution server for reachability. */
export type RemoteServerStatus =
  | {
      reachable: true;
      version: string | null;
      /** Whole milliseconds from request start to response headers. Optional
       *  rather than nullable like `version` because only probes that actually
       *  time their request report it: the relay probe does, the agent
       *  execution-server probe does not, and making it required would force a
       *  value out of every adapter's `probeServer`. */
      latencyMs?: number;
    }
  | { reachable: false; reason: string };

/**
 * Whether agents can reach Kangentic's MCP server (the MCP connection row). A
 * failure carries the error the check hit, as written: nothing is diagnosed.
 */
export type McpConnectionCheck = { connected: true } | { connected: false; error: string };

/** The push a failed check at an agent session's start sends, once per run. */
export interface McpConnectionFailure {
  error: string;
}

export interface AgentSummarizeInput {
  /** Free-form text to summarize into a short task title. */
  prompt: string;
  /** The project the title is for, read when the request was made: the
   *  suggestion fires 30 s after a spawn, by which time another project may be
   *  open. Names where the call is recorded. */
  projectId?: string | null;
  /** The task the title is for, when there is one yet. */
  taskId?: string | null;
}

export type AgentSummarizeResult =
  | { ok: true; title: string }
  | { ok: false; reason: string };

export type ProjectSearchEntryKind = 'file' | 'directory';

export interface ProjectSearchEntry {
  path: string;
  kind: ProjectSearchEntryKind;
  parentPath?: string;
}

export interface ProjectSearchEntriesInput {
  cwd: string;
  query: string;
  limit: number;
}

export interface ProjectSearchEntriesResult {
  entries: ProjectSearchEntry[];
  truncated: boolean;
}

/**
 * How `relocate` treats the project folder.
 * - `repoint` (default): the folder was already moved/renamed outside
 *   Kangentic; just re-point the project at it (validates it exists).
 * - `move`: Kangentic moves the folder to `newPath` itself (one-step move),
 *   then relocates. The destination must NOT already exist.
 */
export type ProjectRelocateMode = 'repoint' | 'move';

export interface ProjectRelocateOptions {
  mode?: ProjectRelocateMode;
}

/**
 * Non-fatal conditions a relocation can finish with. `source-delete-failed`
 * means a cross-volume move copied to the new location and relocated cleanly,
 * but the original folder could not be fully removed afterward (it remains on
 * disk).
 */
export type ProjectRelocateWarning = 'source-delete-failed';

/** A folder Kangentic was deleting that is still on this computer: a deleted project's, or a Done task's worktree. */
export interface ProjectFolderLeft {
  path: string;
  /** The entry inside `path` that would not go. Absent when that is not known, or is `path` itself. */
  blockedPath?: string;
  /** Main sent the failure to error reporting in this run. */
  reported: boolean;
}

export interface ProjectDeleteResult {
  /** Null when nothing of the project's own folder is left. */
  folderLeft: ProjectFolderLeft | null;
}

export interface SshClearHostDataResult {
  /** One entry per project whose folder is still on this computer. */
  foldersLeft: ProjectFolderLeft[];
}

export interface ProjectRelocateResult {
  project: Project;
  warnings: ProjectRelocateWarning[];
}

/**
 * Progress pushed to the renderer while a one-step move is in flight.
 * `moving` = an atomic rename is in flight (indeterminate). `copying` = a
 * cross-volume copy is running (determinate via copiedEntries/totalEntries).
 */
export interface ProjectMoveProgress {
  projectId: string;
  phase: 'moving' | 'copying';
  copiedEntries: number;
  totalEntries: number;
}

/** Normalized, platform-agnostic pull-request state. */
export type PRState = 'open' | 'draft' | 'merged' | 'closed';

/**
 * Where a pull request's commits live, normalized by its connector. A fork PR's
 * head is in another repository: work pushed there by URL moves no
 * remote-tracking ref here, so its head commit is how the checkout knows the
 * work is pushed, and its repository and branch are where a push goes.
 */
export interface PRHead {
  /** The PR's head commit, as the host reports it (a host may abbreviate it). */
  sha: string | null;
  /** The head branch, in the head repository. */
  branch: string | null;
  /** The head repository's path on the host (`owner/repo`), or null when it is the base repository. */
  repository: string | null;
  /**
   * Whether the viewer may push to the head branch: false when the author turned
   * off edits by maintainers and the viewer cannot write to the fork, null when
   * the host does not say.
   */
  maintainerCanPush: boolean | null;
}

/**
 * `PRHead.repository` for a fork PR whose host no longer names the fork (a
 * deleted one). Nothing can be pushed there or pulled from it, so the work
 * state offers neither, and the branch is never published to origin either.
 */
export const UNNAMED_FORK_REPOSITORY = '(unnamed fork)';

/**
 * Normalized, platform-agnostic merge readiness: would clicking Merge right now
 * succeed? Orthogonal to `PRState`, which stays the gate for the terminal
 * short-circuits. `ready` means a Merge click would succeed; `failing` means a
 * check or build policy failed, which an agent can fix (it outranks a waiting
 * review, and GitHub `UNSTABLE` with a failed non-required check reads
 * `failing` too, though GitHub would let it merge); `blocked` means no
 * conflicts and no failed check, but a rejected or waiting review, a policy, or
 * a stale base stops it; `conflicting` means merge conflicts; `queued` and
 * `running` mean a blocking check or policy has not finished (queued for a
 * runner, or running), so the merge would not succeed yet but nothing has
 * failed, and an in-flight check outranks a waiting review so the chip tracks
 * CI while it runs; `unknown` means the platform was asked and has no verdict
 * (GitHub `UNKNOWN` while it recomputes, Azure `queued` / `notSet`, and Azure
 * `succeeded` while branch-policy evaluation is off or unreadable). It is
 * distinct from a null column, which means never checked or no PR. The promise
 * is read for the VIEWER: with `git.prBypassCountsAsReady` on, a GitHub PR
 * still waiting on a required review, which GitHub reports as `BLOCKED` or as
 * `BEHIND` once somebody else's PR lands, is `ready` when the viewer's bypass
 * would merge it, so two people on the same repo can correctly see different
 * verdicts. The runtime list comes first so
 * `tests/unit/pr-connector-gate.test.ts` can assert membership over the real
 * connector registry; the type is derived from it.
 */
export const PR_MERGE_READINESS_VALUES = ['ready', 'failing', 'blocked', 'conflicting', 'queued', 'running', 'unknown'] as const;
export type PRMergeReadiness = (typeof PR_MERGE_READINESS_VALUES)[number];

/**
 * One CI check on a task's PR, normalized by its connector. `id` is opaque to
 * everything but the connector that made it (a GitHub job id, an Azure policy
 * evaluation id). `group` is the workflow or pipeline the check belongs to, when
 * the platform has one. `pending` covers queued and running alike. `skipped`
 * checks count toward neither number of the Checks badge. `hasLog` says the
 * connector can fetch this check's log for the agent.
 */
export interface PRCheck {
  id: string;
  name: string;
  group: string | null;
  url: string;
  status: 'passed' | 'failed' | 'pending' | 'skipped';
  hasLog: boolean;
}

/**
 * A PR's checks, with the page that lists them all (opened by "N passed").
 * `signInRequired` is set, with no checks and no page, when the PR's host needs
 * a connection made in Backlog > Import Tasks before its checks can be read.
 */
export interface PRChecks {
  checks: PRCheck[];
  checksPageUrl: string | null;
  signInRequired?: { host: string };
}

/**
 * Why Create pull request is off although the repository's host can create one:
 * Kangentic holds no sign-in for the server (`sign-in-missing`), or the one it
 * holds can only read (`sign-in-read-only`). `provider` is the host's name as
 * people read it ("GitLab"). The renderer turns it into the button's tooltip.
 */
export interface PRCreateBlock {
  kind: 'sign-in-missing' | 'sign-in-read-only';
  provider: string;
}

/**
 * What `tasks.sendPrChecks` did. `sent` pasted into the task's running agent;
 * `held` queued the message for the task's next agent (no agent was running).
 * `count` is the failed checks sent, plus one for a conflict.
 */
export interface PrChecksSendResult {
  outcome: 'sent' | 'held';
  count: number;
}

/**
 * What sending a saved prompt did. 'sent' pasted it into the running agent;
 * 'held' kept it for the task's next agent, since none was running.
 */
export interface BoardPromptSendResult {
  outcome: 'sent' | 'held';
}

/** Which diff a Changes panel comment was written on. */
export type ChangesCommentView = 'working' | 'staged' | 'branch' | 'commit';

/**
 * A comment on picked diff lines, sent to the task's agent (`tasks.sendChangesComment`).
 * `diff` is the picked range as a small diff (lines prefixed `-`, `+` or a space),
 * `lines` its label (`12` or `12-14`, with `old ` before a range on the old side).
 */
export interface ChangesCommentInput {
  file: string;
  lines: string;
  view: ChangesCommentView;
  /** The commit's short hash, for a History commit. */
  commit?: string | null;
  diff: string;
  comment: string;
}

/** `sent` pasted into the task's running agent; `held` waits for its next one. */
export interface ChangesCommentResult {
  outcome: 'sent' | 'held';
}

/**
 * Outcome of an on-demand PR resolve. `linked`/`unchanged` mean a PR is associated;
 * `not-found`/`no-anchor` mean none was found; `resolver-unavailable` means the
 * provider CLI is missing/unauthenticated; `transient-error` means the check
 * failed temporarily (network/5xx/timeout) and the existing link was preserved.
 */
export type PRLinkStatus = 'linked' | 'unchanged' | 'not-found' | 'no-anchor' | 'resolver-unavailable' | 'transient-error';

/**
 * How a task gets its agent settings. Exactly one mode is live at a time, and
 * the choice is explicit rather than derived from "are any pins set" - those
 * are two different behaviours even when every field reads as inherited:
 *
 *   - `'column_settings'` - the task follows each column it moves through, for
 *     its whole life. `profile_id` selects WHICH set of column settings applies
 *     (null = the board as configured, non-null = that Board Profile's ladder).
 *   - `'agent_override'` - agent / model / effort / permission are pinned for
 *     the task. Fields left on inherit are still resolved dynamically until the
 *     task's first ever spawn, which locks all four
 *     (`lockAdvancedOverridesOnFirstSpawn`).
 *
 * Named for the two radio labels the New Task / Edit dialog shows, so the stored
 * value and the control the user clicked read the same. Deriving the mode from
 * the pins used to lose "Agent Override with everything inherited" on every save.
 */
export type TaskRunMode = 'column_settings' | 'agent_override';

/**
 * Why a task's last spawn ran WITHOUT a worktree, i.e. in the shared project
 * checkout. Recorded on the task row (`Task.worktree_skip_reason`) at spawn
 * time as ground truth for any surface that would otherwise infer the state
 * from a null `worktree_path`. No renderer reads it yet: the 12px card glyph
 * that drew it was reviewed out as too small to tell apart, so the card and the
 * detail header still read `worktree_path`.
 *
 *   - `disabled`: `use_worktree` (per task) or `git.worktreesEnabled` (project) is off.
 *   - `not-a-repo`: the project folder has no `.git`.
 *   - `nested-worktree`: the project folder is itself a git worktree; git cannot nest them.
 *   - `no-commits`: unborn HEAD (a freshly initialised repo), so there is no ref to branch from.
 *   - `remote-agent`: the resolved agent runs against a server-side directory, so a local
 *     worktree would be unused. The agent is NOT in the project folder in this case.
 *   - `worktree-missing`: the worktree directory vanished between runs; startup recovery
 *     nulled the path and fell back to the project folder.
 *
 * The three structural reasons (`not-a-repo`, `nested-worktree`, `no-commits`) cannot be
 * overridden by any setting.
 */
export type WorktreeSkipReason =
  | 'disabled'
  | 'not-a-repo'
  | 'nested-worktree'
  | 'no-commits'
  | 'remote-agent'
  | 'worktree-missing';

/**
 * Who put an artifact on a task. Recorded and returned over MCP, never drawn.
 * `publish` is an agent's own publish (a tool its adapter's hooks watch),
 * told apart from an MCP add because its title is the page's own name.
 */
export type TaskArtifactSource = 'user' | 'agent' | 'publish' | 'detected';

/**
 * Where an artifact's name came from, when nobody chose it: a publish's title,
 * a name another task in the project gave the same link, or the Markdown link
 * text the link was detected in. Each gives way to a later publish's title. A
 * name a person typed, or one an agent set, carries none and is never replaced
 * by a publish.
 */
export type TaskArtifactNameFrom = 'publish' | 'borrowed' | 'link';

/**
 * One link a task keeps as an artifact (#1056): a design, a diagram, a
 * requirements document, a Claude artifact. The platform (its logo and name) is
 * read from the link each time (`src/shared/artifacts/artifact-platforms.ts`), never
 * stored, so a newly recognised platform lights up links saved before it.
 */
export interface TaskArtifact {
  /** The link as written, fragment included. */
  url: string;
  /** A name a person or an agent gave it, or a publish's title. Null shows the name in the link, else the link cut short. */
  name: string | null;
  /** Set only for a name nobody chose (see `TaskArtifactNameFrom`). Absent on a given name. */
  name_from?: TaskArtifactNameFrom;
  source: TaskArtifactSource;
  /** When it was added (UTC ISO 8601). The list stays in this order. */
  added_at: string;
  /**
   * The agent account the publishing session ran on (task #1248), set only on a `publish` row.
   * An id, never an email: a task's data can leave this computer. Absent on a row added by hand,
   * found in text, or published before the field existed.
   */
  account_id?: string;
}

/** What a local artifact holds (#1370): one HTML page, or a canvas of boards (`src/shared/artifacts/canvas-manifest.ts`). */
export type LocalArtifactKind = 'page' | 'canvas';

/**
 * Where a local artifact's Original came from: a web page or claude.ai link saved as HTML, a Figma
 * link, or a dropped file by what it holds. `document` is a Word, Excel or PowerPoint file, kept
 * beside a readable copy. `file` is any type nothing draws, shown as a card.
 */
export type LocalArtifactOriginalKind = 'web' | 'claude' | 'figma' | 'pdf' | 'image' | 'video' | 'audio' | 'text' | 'document' | 'file';

/** What a person brought to start an artifact from. Kept in `original/` beside the versions. */
export interface LocalArtifactOriginal {
  kind: LocalArtifactOriginalKind;
  /** The link it was saved from, for a web page, a claude.ai artifact or Figma. */
  url?: string;
  /** The file in `original/`, for anything saved there. Figma keeps only its link. */
  file?: string;
  /** A copy an agent can read, beside a file it cannot (a Word, Excel or PowerPoint file): `readable.md`. */
  readable?: string;
  /** An agent captured it as it stood (`kangentic_artifact_original`), so nothing loads the link over it. */
  captured?: true;
  /** The page opened but may not be the one the link means (it asks for a password, or gave no picture). Any later copy replaces it. */
  provisional?: true;
  /**
   * A sign-in or an error page saved in place of what the link names, by a build before #1470.
   * Nothing writes it now. With no version it counts as never copied (`neverCopied`).
   */
  standIn?: true;
  /** Bytes in `original/`. */
  bytes: number;
  savedAt: string;
}

/**
 * What copying a link came to. `unopened` saved nothing: this person can't open it (an error
 * answer, a sign-in elsewhere, a claude.ai page with no artifact), so the view shows the live page.
 */
export type ArtifactLinkCopy = { outcome: 'saved'; artifact: LocalArtifact } | { outcome: 'unopened' };

/** One saved version. Never changes once written; its number is never reused. */
export interface LocalArtifactVersion {
  number: number;
  /** UTC ISO 8601. */
  savedAt: string;
  /** Bytes in the version folder. */
  bytes: number;
  /** The one PDF this version is, by its file beside the page: the view opens it in Chromium's PDF viewer. */
  pdf?: string;
  /** What the owner asked for, one entry per note. Absent when nothing was recorded. */
  prompt?: string[];
  /**
   * Who sent each `prompt` entry, in the same order. Absent when the owner sent every one, so a
   * version saved before #1495 reads as the owner's.
   */
  promptFrom?: ArtifactNoteSender[];
  /** The record's list of senders could not be read, so nobody can say who sent `prompt`. Shown as the owner's. */
  promptFromUnknown?: true;
  /** The id of the column the task was in when this version was saved. Absent before #1495. */
  savedInLane?: string;
}

/** Who sent a note on an artifact: the owner in the Artifacts view, or the task's agent relaying the owner's words. */
export type ArtifactNoteSender = 'owner' | 'task_agent';

/**
 * A local artifact (#1370), as its `artifact.json` holds it under
 * `<project>/.kangentic/artifacts/<taskId>/<artifactId>/`. On the host for a
 * remote project. The files are the truth; `Task.local_artifacts` indexes them.
 */
export interface LocalArtifact {
  id: string;
  taskId: string;
  name: string;
  /**
   * Set once a person or an agent named it. A link's copy without it takes the link's name, or
   * the page's title, each time its Original is taken again.
   */
  nameChosen?: true;
  kind: LocalArtifactKind;
  original: LocalArtifactOriginal | null;
  /** Oldest first. */
  versions: LocalArtifactVersion[];
  /** The number the next save takes. Only grows, so a deleted number never comes back. */
  nextVersion: number;
  /** Notes sent since the last new version, which takes them as its `prompt`. */
  pendingPrompt?: string[];
  /** Who sent each `pendingPrompt` entry, in the same order. Absent when the owner sent every one. */
  pendingPromptFrom?: ArtifactNoteSender[];
  /** As `promptFromUnknown`, for the waiting notes. */
  pendingPromptFromUnknown?: true;
  /** Where the Design agent last published it, and which version that was. Absent until a publish. */
  published?: LocalArtifactPublished;
  createdAt: string;
  updatedAt: string;
}

/** What a publish made: one web page, or a canvas in the host's own format. A link of one kind never becomes the other. */
export type LocalArtifactPublishedForm = 'page' | 'canvas';

/**
 * A local artifact's page on the web (#1370 [85]). One link per artifact: a republish or a
 * rollback updates that page in place, unless a canvas gains a board only a page can show, which makes a new link. The account the publish ran on, by id, never an email.
 */
export interface LocalArtifactPublished {
  url: string;
  version: number;
  /** What the link opens. Absent on a page published before the form was recorded, which a publish never updates. */
  form?: LocalArtifactPublishedForm;
  /** The files it was last given, by path, so an update can take away what it no longer holds. Only the record has them. */
  files?: string[];
  accountId?: string;
  /** UTC ISO 8601. */
  publishedAt: string;
}

/** One local artifact as the board and the task window list it, read from `Task.local_artifacts`. */
export interface LocalArtifactSummary {
  id: string;
  name: string;
  kind: LocalArtifactKind;
  /** The newest version, or null while only the Original exists. */
  latestVersion: number | null;
  originalKind: LocalArtifactOriginalKind | null;
  /** The link the Original was copied from, which pairs it with the task's link of that address. */
  originalUrl: string | null;
  /** Its page on the web and the version there, or null before a publish. */
  published: LocalArtifactPublished | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Where the Artifacts view loads one local artifact from: the viewer page on
 * Kangentic's loopback server, with a token for this launch in its `a` query.
 * The viewer reads the artifact's files from `/a/<token>/` on the same origin.
 */
export interface LocalArtifactUrls {
  viewerUrl: string;
}

/** A rectangle on one board, in the board's own CSS pixels. */
export interface ArtifactNoteRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A board's width and height, in its own CSS pixels. */
export interface ArtifactBoardSize {
  width: number;
  height: number;
}

/** One numbered note a person left on an artifact in the Artifacts view. */
export interface ArtifactNoteInput {
  number: number;
  text: string;
  /** The board it marks (0-based), or null for a note on the whole artifact or a page. */
  board: number | null;
  /** The board's title, as the canvas names it. */
  boardTitle?: string;
  /** The element a click picked: a CSS selector and the start of its text. */
  selector?: string;
  elementText?: string;
  /** What a drag drew, or the picked element's box. */
  rect?: ArtifactNoteRect;
  /** Each separate shape the note drew, in the board's pixels. A shape may reach past the board's edges. */
  drawn?: ArtifactNoteRect[];
  /** The board's size when the note drew on it, so the message can say what reaches past its edges. */
  boardSize?: ArtifactBoardSize;
  /** The version the note was written on, when it is not the one the message names. */
  version?: number | 'original';
}

/** An image the owner put in the Design agent's message box: the saved PNG, numbered among the message's images. */
export interface ArtifactImageInput {
  number: number;
  /** Where `clipboard.saveImage` put it on this computer. */
  path: string;
}

/** A file copied to the host a terminal's session runs on. */
export interface HostFile {
  path: string;
  /** The host's shell, whose quoting the pasted path takes. */
  shellName: string;
}

/**
 * What the Artifacts view sends an agent. The text an agent reads is built in
 * main, in English: `notes` asks for the next version, and `edit` for v1 from
 * the Original.
 */
export interface ArtifactSendInput {
  kind: 'notes' | 'edit';
  /** The artifact the message is about. */
  artifactId: string;
  /** The version the notes were written on. */
  version: number | 'original' | null;
  notes: ArtifactNoteInput[];
  /** Images pasted or dropped into the message box. A `notes` send may carry images and no notes. */
  images?: ArtifactImageInput[];
  /** The view with the marks drawn on it, as PNG base64, when it showed a canvas or page. */
  capturePngBase64?: string;
}

export interface ArtifactSendResult {
  /** Pasted into a running agent, or on its way to one that is still starting; or held for the task's next agent. */
  outcome: 'sent' | 'held';
  /**
   * The session that takes it, whose turn end ends the view's building state. Null when held, and
   * when a delivery already under way carries the same held message, so no build of its own starts.
   */
  sessionId: string | null;
  /**
   * Images that did not go: their saved file is gone, or the project's host did not take them. A message held for the
   * next agent, or for one still starting, carries none.
   */
  imagesNotSent?: number[];
}

/**
 * A file dropped on the Artifacts view, brought in as a new artifact's Original.
 * A file with a place on disk is copied from there, at any size. A file with
 * none (dragged from a web page) carries its bytes, within the size one file
 * holds in memory.
 */
export type ArtifactImportFileInput =
  /** `importId` names the copy, for its progress and its Cancel. */
  | { fileName: string; sourcePath: string; importId?: string }
  | { fileName: string; dataBase64: string };

/** How much of a dropped file has crossed to a remote project's host. */
export interface ArtifactImportProgress {
  importId: string;
  sentBytes: number;
  totalBytes: number;
}

/** The pan and zoom of one artifact's canvas, kept per task so a reopen lands where the user left it. */
export interface ArtifactsPlace {
  artifactId: string;
  x: number;
  y: number;
  zoom: number;
  /** This fit was on, so the canvas reopens in it. */
  fit?: ViewerFit;
  /** The file of the board whose own Fit was on, so the canvas reopens on that board. */
  fitBoard?: string;
  /** The file of the board last fitted, once that Fit is off, so a place past the canvas's edge reopens there. */
  restBoard?: string;
}

/** A local artifact was saved or deleted. `version` is the one saved, or null for a change that saved none. */
export interface LocalArtifactsChangedEvent {
  projectId: string;
  taskId: string;
  /** The artifact that changed, or null when every artifact of the task went at once (a Done move under Delete). */
  artifactId: string | null;
  version: number | null;
  /**
   * An agent made the task's first artifact, so the task's window opens its Artifacts view on it.
   * Never sent for a task in To Do, whose window opens on its edit form.
   */
  opens?: true;
  /**
   * An agent asked to show this artifact (`kangentic_artifact_open`): the task's window switches
   * its Artifacts view to it, at `version` when one is named, whether or not the view is open.
   * No window opens or comes forward. Never sent for a task in To Do or Done: the tool refuses.
   */
  shows?: { version: number | 'original' | null };
  /**
   * The task moved from one column that runs an agent to another (#1458), so every window showing
   * it puts its Artifacts view away and shows the task's own agent. No artifact changed.
   */
  closes?: true;
}

/** A Publish the Design agent is working on (#1370 [85]): main holds it, so a reopened view still shows it. */
export interface ArtifactPublishing {
  artifactId: string;
  version: number;
}

/**
 * Why a Publish ended with no link. `no-link`: the agent's turn ended without one. `agent-exited`:
 * its session ended first. `timed-out`: no link and no turn end in time. `not-saved`: the link came
 * but the artifact's record could not be written.
 */
export type ArtifactPublishFailure = 'no-link' | 'agent-exited' | 'timed-out' | 'not-saved';

/** A Publish ended. Pushed to every window; a published one is in the artifact's record as well. */
export interface ArtifactPublishEndedEvent {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: number;
  /** The artifact's name and its task's title (null when the task is gone), for the toast that names them. */
  artifactName: string;
  taskTitle: string | null;
  /** A window the person can see shows the Publish button for this version, so a page that lands needs no toast. */
  buttonShown: boolean;
  outcome: 'published' | 'failed';
  /** The page, when published. */
  url?: string;
  failure?: ArtifactPublishFailure;
}

/**
 * The turn that read a send's notes ended (`artifact-answer-turns.ts`), so the Artifacts view stops
 * showing the version being built. Pushed to every window.
 */
export interface ArtifactBuildEndedEvent {
  projectId: string;
  taskId: string;
  artifactId: string;
  /** The session the send went to, so a later send's build is never ended by this one. */
  sessionId: string;
}

/** One artifact to add: its link, and optionally a name. */
export interface TaskArtifactInput {
  url: string;
  name?: string | null;
  /**
   * Where `name` came from, when nobody chose it. Main sets it to carry a row's
   * own mark, as a task moved to another project does, and detection sets `link`
   * for a name read from Markdown link text. The task window's
   * IPC handlers strip it, so a name a person sends is always a chosen one.
   */
  nameFrom?: TaskArtifactNameFrom;
  /**
   * The account the link was published from (`TaskArtifact.account_id`). Main sets it only for a
   * publish and a task moved to another project; the task window's IPC handlers strip it.
   */
  accountId?: string;
}

/** A change to a task's artifacts, applied in one write. */
export interface TaskArtifactChanges {
  add?: TaskArtifactInput[];
  /** Links to take off the task. A removed link is never detected back onto it. */
  remove?: string[];
  /** New names by link, always kept over a later publish's title. Null clears a name. */
  rename?: Array<{ url: string; name: string | null }>;
  /** Who is making the change. Defaults to `user`. */
  source?: TaskArtifactSource;
}

/**
 * One tracker issue a task or a Backlog item is linked to (#1317), a row of
 * `task_issue_links`. Written only by a person (the Issues field) or an agent
 * (`kangentic_link_issue`), and by an import, which links the item it made.
 * Kangentic writes nothing to the tracker.
 */
export interface TaskIssueLink {
  /** The issue's canonical link. One row per link per task. */
  url: string;
  /** Which tracker, as an `ARTIFACT_PLATFORMS` id, for its logo. */
  tracker: IssueTracker;
  /** The tracker's own id: `1089`, `ENG-12`, `PROJ-4`. */
  issue_id: string;
  /** What the card shows: `#1089`, `ENG-12`. */
  display_id: string;
  /** Where the issue lives: `owner/repo`, `org/project`, a Jira site, a Linear workspace. */
  repository: string | null;
  /** The issue's title, looked up when it was linked. Null while the tracker could not be reached. */
  title: string | null;
}

/** A change to a task's issue links, applied in one write with the rest of a save. */
export interface TaskIssueLinkChanges {
  /** Links already resolved by `tasks.resolveIssueLink` (or `kangentic_link_issue`). */
  add?: TaskIssueLink[];
  /** Links to take off the task, by `url`. */
  remove?: string[];
}

export interface Task {
  id: string;
  display_id: number;
  title: string;
  description: string;
  /** The tracker issues the task is linked to, in the order linked. Read from `task_issue_links`. */
  issue_links: TaskIssueLink[];
  /**
   * The task's artifacts, in the order added. Written only through
   * `TaskRepository.applyArtifactChanges` and `update()`'s `artifactChanges`,
   * never the generic column list. A link Kangentic detects is written with no
   * `updated_at` bump, so an agent publishing mid-run does not reorder the
   * board; an edit a person or an agent asks for is an update like any other.
   */
  artifacts: TaskArtifact[];
  /**
   * The task's local artifacts (#1370), oldest first: an index of the folders
   * under `.kangentic/artifacts/<taskId>/`, written by main on every save and
   * delete. Optional because a task built outside a row (a create input, a demo
   * or test fixture) carries none, which reads as none; a row read from the
   * database always has it, `[]` when the column is empty or unreadable.
   */
  local_artifacts?: LocalArtifactSummary[];
  swimlane_id: string;
  position: number;
  agent: string | null;
  session_id: string | null;
  worktree_path: string | null;
  /**
   * The directory NAME (not path) of this task's worktree, chosen exactly once
   * and never changed. New tasks get `String(display_id)`; tasks that predate
   * that scheme keep their legacy `<slug>-<taskId8>` name, so nothing on disk is
   * ever renamed or relocated.
   *
   * This exists because a Done move nulls `worktree_path`, which makes the move
   * back out a fresh creation. Without a durable record, a pre-existing task
   * would be recreated under the new scheme at a different path, orphaning its
   * agent transcript (keyed by a slug of the cwd) and its browser cookie jar
   * (keyed by a hash of the path). See `WorktreeManager.createWorktree`.
   *
   * Invariant: whenever `worktree_path` is non-null,
   * `path.basename(worktree_path) === worktree_folder`.
   */
  worktree_folder: string | null;
  /**
   * Why the last spawn ran without a worktree (see `WorktreeSkipReason`). Null
   * while the task has a worktree or no spawn has decided yet. Written only by
   * `TaskRepository.setWorktreeSkipReason` (spawn telemetry, no `updated_at`
   * bump) and cleared by `recordWorktree`; the generic `update()` never touches
   * it. Selected with `SELECT *` so the renderer sees it on every task.
   */
  worktree_skip_reason: WorktreeSkipReason | null;
  branch_name: string | null;
  pr_number: number | null;
  pr_url: string | null;
  /** Normalized PR state from the authoritative branch->PR resolver. null when no PR is linked or it was linked before state tracking. */
  pr_state: PRState | null;
  /**
   * Normalized merge readiness of the linked PR (see `PRMergeReadiness`),
   * refreshed by every resolve whose connector can judge it. null when no PR is
   * linked, when the link predates readiness tracking, or when no resolving
   * tier has been able to judge it yet. A tier that cannot judge it (the commit
   * tier) preserves the stored value; a pending `unknown` holds a determined
   * value through a bounded re-poll; the confident-not-found clear nulls it with
   * the other three PR columns. Unlike `pr_state`, this column is
   * VIEWER-RELATIVE: with `git.prBypassCountsAsReady` on, the GitHub connector
   * folds the resolving user's own merge bypass into `ready`, so the same PR
   * can legitimately read `ready` on one machine and `blocked` on another.
   */
  pr_merge_readiness: PRMergeReadiness | null;
  /** The linked PR's head commit (`PRHead.sha`), refreshed with the PR. Not the worktree's HEAD: that is `head_sha`. */
  pr_head_sha: string | null;
  /** The linked PR's head branch (`PRHead.branch`). */
  pr_head_branch: string | null;
  /** The linked PR's head repository path when it is a fork (`PRHead.repository`), else null. */
  pr_head_repository: string | null;
  /** Whether the viewer may push to a fork PR's head branch (`PRHead.maintainerCanPush`); null when the host does not say. */
  pr_maintainer_can_push: boolean | null;
  /**
   * The last PR head commit that was in this checkout, in full. Once the
   * author pushes newer commits, `pr_head_sha` names one the checkout does not
   * have, and work made on the older head is still pushed: this keeps it so.
   */
  pr_head_local_sha: string | null;
  /** Last-captured worktree HEAD commit SHA. Immutable anchor for resolving the PR after the worktree is reclaimed (Done) or the branch is renamed. null until captured. */
  head_sha: string | null;
  /**
   * The branch this task's work was actually PUSHED to, when that differs from
   * the local `branch_name`. Agents push under a team convention
   * (`maint/adopt-central-package-management`) while the worktree stays on the
   * Kangentic slug, and nothing else reconciles the two, so every branch-keyed
   * PR anchor looks up a branch no PR was opened from.
   *
   * Captured from the agent's own `git push` (the destination its command
   * named, recorded when that call ends) and, failing that, by the PR linker
   * from a remote branch whose tip is this task's HEAD. Read back as a PR
   * anchor. For a task with no worktree it is the ONLY anchor: every other one
   * is written from a worktree read, and the shared checkout's HEAD is not per
   * task. It is a remote fact, so it outlives the local checkout and no cleanup
   * path nulls it (like `pr_number`); it is only ever overwritten by a newer
   * observation. Deliberately NOT
   * `branch_name`: that names the LOCAL branch a restore re-attaches to, and
   * `WorktreeManager.createWorktree` verifies it with `rev-parse --verify`,
   * which does not resolve a remote-only branch. Writing a pushed-only name
   * there would fork a fresh branch off base and orphan the work.
   */
  pushed_branch: string | null;
  /** External origin, carried through when this task was promoted from an imported backlog item. Lets import dedup stay aware of promoted (and archived) tasks. null for tasks created directly. */
  external_id: string | null;
  external_source: string | null;
  external_url: string | null;
  /**
   * The saved source's `repository` the task was imported from (#872), so the
   * "already imported" check tells two sources of one provider apart. Null for
   * a task made here or imported before the field existed. Optional because a
   * main process from before it sends rows without it.
   */
  external_repository?: string | null;
  /**
   * The base branch a user explicitly chose for this task. NULL for most tasks,
   * because nothing ever infers it. Prefer {@link Task.resolved_base_branch}
   * when you need "what base is this task's work actually relative to".
   */
  base_branch: string | null;
  /**
   * The base branch this task's worktree was ACTUALLY cut from, recorded by
   * `recordWorktree` from `createWorktree`'s resolution. Where `base_branch` is
   * the user's explicit choice (usually absent), this is the observed answer.
   *
   * It exists because every base-relative guard in PR linking measured against
   * `base_branch ?? defaultBaseBranch ?? 'main'`, so a worktree cut from a
   * long-lived integration branch was compared against the wrong branch: the
   * commits-ahead-of-base guard found hundreds of commits and let the commit
   * anchor run on work that was not the task's. Deliberately a separate column
   * rather than a backfill of `base_branch`: `ensureTaskBranchCheckout` treats a
   * NULL `base_branch` as "nothing to check out" and returns early, so
   * populating it would push non-worktree spawns into a fetch-and-checkout path
   * they skip today.
   *
   * NULL means "not recorded", never "the default". Only a real observation is
   * written: `createWorktree` reports no base when it attached to a branch that
   * already existed, since that path passes no start point and the resolved
   * value would describe a cut that never happened. Reading it as a KNOWN base
   * is what the PR linker does, so a guess here is worse than an absence.
   */
  resolved_base_branch: string | null;
  use_worktree: number | null;
  labels: string[];
  priority: number;
  /** Per-task model override set via the ContextBar popover or locked on first spawn or on leaving To Do (see `lockAdvancedOverridesOnFirstSpawn`). Takes precedence over the swimlane's `model_override`; null inherits the swimlane (or agent default). */
  model_override: string | null;
  /** Per-task effort override set via the ContextBar popover or locked on first spawn or on leaving To Do (see `lockAdvancedOverridesOnFirstSpawn`). Takes precedence over the swimlane's `effort_override`; null inherits the swimlane (or agent default). */
  effort_override: string | null;
  /** Per-task agent override set at task creation. When non-null, wins over the swimlane's `agent_override` and the project default for the task's entire lifetime - column moves cannot change the agent. Set via the New Task dialog's Advanced section or locked on first spawn or on leaving To Do (`lockAdvancedOverridesOnFirstSpawn`); the ContextBar popover does not edit this. */
  agent_override: string | null;
  /** Per-task permission mode override. Takes precedence over the swimlane's `permission_mode` and the project's default permission mode, same as `model_override`/`effort_override` - EXCEPT when the destination swimlane forces `permission_mode: 'plan'`, which always wins regardless of this field: plan mode is a genuine safety guarantee (never let a task's Auto-Classifier/Accept-Edits pin bypass a deliberate read-only phase), not just an ordinary column default like every other permission mode. Null inherits. Set via the New Task dialog's Advanced section / the task-detail edit form, or locked on first spawn or on leaving To Do alongside agent/model/effort (`lockAdvancedOverridesOnFirstSpawn`) so a task with ANY Advanced override runs under the permission the dialog displayed, not the destination column's. */
  permission_mode: PermissionMode | null;
  /** Per-task initial command, injected once the agent spawns for this task. MCP-only (set via `kangentic_create_task`'s `autoCommand` param); not surfaced in the UI. Takes precedence over the profile's and then the swimlane's `auto_command` for this task only; null inherits. Deliberately NOT part of the profile/direct-override exclusivity set (it is an MCP escape hatch, not an Advanced pin), so a task may carry both this and `profile_id`. */
  auto_command: string | null;
  /**
   * The Board Profile (`kangentic.json` `profiles`) whose per-column strategy
   * deltas this task follows as it moves across the board. Null = the synthetic
   * "Default" profile, i.e. the columns' own base settings.
   *
   * MUTUALLY EXCLUSIVE with the four Advanced pins (`agent_override`,
   * `model_override`, `effort_override`, `permission_mode`), enforced in
   * `TaskRepository`: a task either pins one set of values for its whole life OR
   * rides a per-column ladder, never both. Setting this therefore also forces
   * `run_mode` to `'column_settings'` and clears all four pins, in the same
   * write (`applyProfileExclusivity`). That exclusivity is load-bearing - a
   * profile task never reaches `lockAdvancedOverridesOnFirstSpawn`, which is
   * what stops the first-spawn lock from freezing the ladder at column 1.
   *
   * An id naming no known profile degrades to Default rather than throwing: the
   * profiles live in a checked-in file while this column lives in the local DB,
   * so a teammate deleting a profile must never wedge an in-flight task.
   */
  profile_id: string | null;
  /**
   * Which of the two run modes the user chose (see `TaskRunMode`). Persisted
   * rather than derived, because "Agent Override with all four fields left on
   * inherit" and "Column Settings" store an identical set of nulls, yet mean
   * opposite things: the first locks all four at first spawn, the second never
   * locks. Mutually exclusive with `profile_id` in the same sense the pins are -
   * `'agent_override'` clears it, and setting it forces `'column_settings'`.
   */
  run_mode: TaskRunMode;
  /**
   * True when the user (or an agent, over MCP) has disabled column automations
   * for this task: no On task enter, On agent turn end or On task exit row runs
   * for it in any column, a move types no column message, and an Automatic Plan
   * approval is held as Manual (`readPlanApprovalDecision`). Column settings,
   * manual drags, Run again and the task's own `auto_command` are untouched.
   * A running or paused workflow's task cannot set it (`taskHoldRefusal`):
   * to stop work, pause the workflow. Joining a workflow clears it. A move out of
   * Done or a restore keeps it. Asked only through `canTaskRunAutomations`. The
   * UI calls the state "Automations paused".
   */
  automations_disabled: boolean;
  /**
   * The workflow this task belongs to (`Workflow.id`), or null for an ordinary
   * task. The workflow, and its links, live in its HOME project's database,
   * `workflow_project_id`, which is this task's own project unless the
   * workflow put the task on another board. Written only by the workflow
   * repository paths (`setWorkflowMembership`), never by the generic `update()`.
   */
  workflow_id: string | null;
  workflow_project_id: string | null;
  /**
   * The first column on this task's route. Null means the first column after
   * To Do, so a column added there later is on the route by default.
   */
  route_start_swimlane_id: string | null;
  /** The last column on the route; null means the column before Done. */
  route_last_swimlane_id: string | null;
  /** Columns inside the route this task skips. Empty for none. */
  skipped_swimlane_ids: string[];
  /**
   * The task's Asked Waits: route columns where the workflow's step stops the
   * card for the user once that column's agent is done. Empty for none. A
   * column whose own rows make it a person's gate always waits and is never
   * listed here (`isSendBackOnly`).
   */
  wait_swimlane_ids: string[];
  /**
   * Where a hand placed this task's card on the Workflows canvas, or null for
   * the automatic layout. Written without bumping `updated_at`, as
   * `detail_view_state` is, so a card drag never re-indexes the task.
   */
  canvas_x: number | null;
  canvas_y: number | null;
  /**
   * A workflow task's own plan approval, overriding its plan columns', or null
   * to follow them (`taskPlanApproval`, `src/shared/workflows/plan-approval.ts`). A
   * workflow column like the route: written by the workflow paths only, and
   * cleared when the task leaves its workflow.
   */
  plan_approval: PlanApproval | null;
  attachment_count: number;
  /**
   * Outcome of this task's most recent auto_command injection - the durable
   * half of the two sinks in `auto-command-outcome.ts` (the other being the
   * transient `task:autoCommandResult` notice). All four stay null until a
   * first injection runs.
   *
   * Declared here because `SELECT t.*` already returns these columns on every
   * task read, so omitting them made `Task` describe a narrower shape than it
   * actually carries over IPC - present at runtime, unreachable to a typed
   * consumer.
   */
  auto_command_state: AutoCommandState | null;
  /** The command text that was attempted, joined with ' | ' when a burst carried several. */
  auto_command_text: string | null;
  /** User-facing failure prose, set only when `auto_command_state` is 'failed'. */
  auto_command_error: string | null;
  /** When that outcome was recorded (UTC ISO 8601). */
  auto_command_at: string | null;
  /** Serialized `TaskDetailViewState` (JSON) persisting the task-detail dialog's layout across restarts. null until the user changes the layout once. */
  detail_view_state: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Per-task detail-dialog layout, persisted as a JSON blob in
 * `tasks.detail_view_state` and hydrated back into the session store on task
 * load so reopening a task restores its layout across app restarts. Every
 * field is optional: an absent field falls back to its in-memory default.
 * Mirrors the per-task-keyed fields of `task-changes-panel-slice.ts`.
 *
 * Dialog "maximized" is intentionally NOT here: the task-detail window's
 * maximize is window-manager state (`toggleMaximizeWindow`) already persisted in
 * `AppConfig.workspaceByProject`, and the session-store `maximizedTasks` set
 * only ever holds the create-dialog sentinels, never a real task id.
 */
export interface TaskDetailViewState {
  /** Terminal / right-panel split ratio (0.25-0.75). */
  dividerRatio?: number;
  /** Changes side panel open. */
  changesOpen?: boolean;
  /** Browser side panel open. */
  browserOpen?: boolean;
  /** Artifacts view open (#1370). */
  artifactsOpen?: boolean;
  /** The local artifact the Artifacts view shows. Absent means the overview. */
  artifactsSelected?: string;
  /** Where the Artifacts view was in the artifact it last showed, restored flat on the next open. */
  artifactsPlace?: ArtifactsPlace;
  /**
   * The notes written but not yet sent, per artifact id (#1370 [27]). Their
   * shape is the renderer's notes model, which checks it field by field on read.
   */
  artifactsNotes?: Record<string, unknown>;
  /** What is typed in an artifact's fields and not sent, per artifact id. Checked on read, as the notes are. */
  artifactsTyped?: Record<string, unknown>;
  /** Changes panel split-vs-expanded mode. */
  changesViewMode?: 'split' | 'expanded';
  /** Selected diff file path in the Changes panel. */
  changesSelectedFile?: string;
  /** Which Working group the selected file was picked from. Absent means Changes. */
  changesSelectedGroup?: ChangesFileGroup;
  /** Reviewed (viewed) diff file paths. */
  changesViewedFiles?: string[];
  /** Live diff scope (working / staged / branch). */
  changesScope?: GitDiffScope;
  /** Manually-set file-tree width (px) in the Changes panel. */
  changesFileTreeWidth?: number;
  /** Selected commit OID in the Changes panel's history browser. Absent means "Uncommitted changes" (the default). */
  changesSelectedCommit?: string;
  /** Manually-set commit-history region height (px) in the Changes panel's vertical split. */
  changesHistoryHeight?: number;
  // History's open state is no longer per task: `AppConfig.changesHistoryOpen`
  // is one remembered choice for every task. Blobs written before carry
  // `changesHistoryCollapsed` (or, before #881, `changesHistoryOpen`); both
  // are ignored on hydrate.
}

export interface TaskAttachment {
  id: string;
  task_id: string;
  filename: string;
  file_path: string;
  media_type: string;
  size_bytes: number;
  created_at: string;
}

export interface BacklogAttachment {
  id: string;
  backlog_task_id: string;
  filename: string;
  file_path: string;
  media_type: string;
  size_bytes: number;
  created_at: string;
}

/**
 * The system column roles, as a runtime array so callers that must check a role
 * at runtime (the DB read path, the kangentic.json apply path, the migration that
 * repairs legacy values) derive the set from one place instead of re-listing it.
 */
export const SWIMLANE_ROLES = ['todo', 'done'] as const;

export type SwimlaneRole = (typeof SWIMLANE_ROLES)[number];

/**
 * Narrow an untrusted role to the union, or null.
 *
 * `swimlanes.role` is plain TEXT with no CHECK constraint, and roles that are no
 * longer in the union genuinely shipped ('planning', 'running', 'backlog'). A value
 * outside the union reaching the renderer crashed the Board Manager: every role icon
 * comes from a two-key `Record<SwimlaneRole, ...>`, so `ROLE_DEFAULTS[role]` returned
 * undefined and React was handed `<undefined />`. Anything unrecognized is a custom
 * column, which is exactly what null means.
 */
export function normalizeSwimlaneRole(value: unknown): SwimlaneRole | null {
  return SWIMLANE_ROLES.find((role) => role === value) ?? null;
}

/**
 * Columns that never auto-spawn, whatever the flag says.
 *
 * The Board Manager strips `auto_spawn` for a role column and `apply-config.ts`
 * forces it false, but the MCP `update_column` tool writes the field with no
 * role validation - so `update_column({ column: 'To Do', autoSpawn: true })`
 * would otherwise spawn an agent, and a worktree, for every card in To Do.
 * Those sessions are also unreachable afterwards: `SESSION_RESUME` refuses
 * role 'todo', and a To Do card relies on having no session to open straight
 * into the edit form.
 *
 * This set is the one ground truth for that rule, so every gate reads it here
 * rather than re-listing the roles: the auto-spawn reconcile, a task move, and
 * the mobile bridge's `spawns_session` wire field all resolve a column in this
 * set to "never delivers a successor session", whatever `auto_spawn` says.
 * A role, unlike `auto_spawn`, is not something a Board Profile can override
 * per task, which is what makes that answer exact rather than advisory.
 */
export const NEVER_AUTO_SPAWN_ROLES: ReadonlySet<SwimlaneRole> = new Set<SwimlaneRole>(['todo', 'done']);

/**
 * Which session track a task runs on when it enters a column.
 * - 'main' (default): the task's main conversation (Anthropic's "main agent"),
 *   resumed as the task moves between normal columns.
 * - 'isolated': this column's own separate, independently-resumable session,
 *   keyed by the swimlane id (an "isolated context"). It does NOT inherit the
 *   main conversation, which suits work that should stay independent of it (for
 *   example, a code review). Leaving an isolated column resumes the main session.
 *
 * Modeled as an enum (not a boolean) so future tracks can be added without a
 * schema migration. Only 'main' and 'isolated' are implemented today.
 */
export type SessionTarget = 'main' | 'isolated';

/**
 * What a column does with its target session track on entry.
 * - 'create_or_resume' (default): resume the track's session if one exists for
 *   this (task, target), else spawn a fresh one.
 * - 'always_spawn_new': always spawn a fresh session on entry, retiring the
 *   prior session for that (task, target). This is the independent-pass-each-time
 *   behavior (the reviewer archetype). Fresh applies on column entry only; an
 *   app restart / pause-resume of an in-progress session still resumes it.
 */
export type SessionSpawnStrategy = 'create_or_resume' | 'always_spawn_new';

/**
 * Who answers a plan column's plan approval prompt (Claude's ExitPlanMode).
 * - 'manual' (default): the user approves each plan in the agent's terminal.
 * - 'automatic': Kangentic approves it, for an agent that declares
 *   `supportsPlanAutoApproval`. It answers the plan prompt and, in plan mode, a
 *   prompt for another server's MCP tool the project allows; a question the
 *   agent asks the user always waits.
 * A workflow task can override it for itself (`Task.plan_approval`, see
 * `src/shared/workflows/plan-approval.ts`).
 */
export type PlanApproval = 'automatic' | 'manual';

/** One of a project's boards (#1075). Each has its own columns, settings and automations. */
export interface ProjectBoard {
  id: string;
  /** Null until the project has a second board, since a lone board shows no name. */
  name: string | null;
  position: number;
  /** The board a column with no board of its own is on, whatever its position. Exactly one per project. */
  is_home: boolean;
  created_at: string;
}

/** A board that was just made. */
export interface CreatedProjectBoard {
  board: ProjectBoard;
  /** The project's home board had no name and took `FIRST_BOARD_NAME` for this. */
  namedFirstBoard: boolean;
  /** What a copy left out or may not run, in English for an agent's reply. */
  notes: string[];
  /** Why `kangentic.json` was not written, or null. The board exists either way. */
  notSavedReason: string | null;
}

/** Why a board was not deleted (`boardDeleteBlockMessage`). */
export type ProjectBoardDeleteBlock =
  | { kind: 'last-board' }
  | { kind: 'agents'; tasks: Array<{ displayId: number; title: string }> }
  | { kind: 'workflows'; titles: string[] }
  /** One of its tasks could not be deleted. The tasks deleted before it are gone. */
  | { kind: 'task-failed'; displayId: number; reason: string }
  | { kind: 'tasks-added' };

export type ProjectBoardDeleteResult =
  | { deleted: true; notSavedReason: string | null }
  /** `deletedTaskCount` is how many tasks went before the delete stopped. The board is kept. */
  | { deleted: false; block: ProjectBoardDeleteBlock; deletedTaskCount: number };

/** A board as the project sidebar lists it. */
export interface ProjectBoardSummary {
  id: string;
  /** Null for a lone board nobody named. */
  name: string | null;
  /** The board a task or column goes to when nothing names one. Reordering the boards never changes it. */
  isHome: boolean;
  /** Every task on it, the ones in Done included: what deleting the board deletes. */
  taskCount: number;
}

/** One project's boards in order, and which board each task with a session is on. */
export interface ProjectBoards {
  boards: ProjectBoardSummary[];
  /** Empty while the project has one board. */
  boardIdByTaskId: Record<string, string>;
}

/** Every registered project's boards, keyed by project id. One whose database cannot be read is absent. */
export type BoardsByProject = Record<string, ProjectBoards>;

export interface Swimlane {
  id: string;
  /** The board the column is on. */
  board_id: string;
  name: string;
  /** Free-form description of the column's purpose. Shown as a header tooltip and shared with the team via kangentic.json. Null when unset. */
  description: string | null;
  role: SwimlaneRole | null;
  position: number;
  color: string;
  icon: string | null;
  is_archived: boolean;
  is_ghost: boolean;
  permission_mode: PermissionMode | null;
  auto_spawn: boolean;
  auto_command: string | null;
  /** When this column's auto_command fires (see AutoCommandMode). Defaults to 'immediate'. */
  auto_command_mode: AutoCommandMode;
  /** Whether the column's built-in "Send first message" row is on (src/shared/automations/first-message.ts). Defaults to true. */
  first_message_enabled: boolean;
  /** That row's message, with template variables. Null for the default, `DEFAULT_FIRST_MESSAGE`. */
  first_message: string | null;
  /**
   * That row's Condition Task lines, checked in code against the task. A task
   * they miss gets no first message, as if the row were Off. Null for none.
   */
  first_message_filter: AutomationTaskFilter | null;
  /**
   * That row's Condition Agent evaluation, asked in the enter group's one
   * Condition call. A no, or no answer, is a miss. Null for none.
   */
  first_message_condition: string | null;
  plan_exit_target_id: string | null;
  /** Who approves a plan in this column (see PlanApproval). Only meaningful while `permission_mode` is 'plan'. Defaults to 'manual'. */
  plan_approval: PlanApproval;
  agent_override: string | null;
  /** Free-form model identifier (e.g. "opus", "sonnet", "claude-opus-4-7"). Adapter-specific; null inherits the agent default. */
  model_override: string | null;
  /** Adapter-specific effort/reasoning level (e.g. Claude's "low" | "medium" | "high" | "xhigh" | "max"). Null inherits the agent default. */
  effort_override: string | null;
  handoff_context: boolean;
  /** Which session track a task runs on in this column (see SessionTarget). Defaults to 'main'. */
  session_target: SessionTarget;
  /** What to do with that track on entry (see SessionSpawnStrategy). Defaults to 'create_or_resume'. */
  session_spawn_strategy: SessionSpawnStrategy;
  /**
   * How many agents run in this column at once. Other tasks wait in the column
   * and start from its top card down. Null means no limit. The UI offers
   * only 1 today. Not a Board Profile field: a limit is shared across profiles.
   */
  max_agents: number | null;
  created_at: string;
}

/**
 * When a column's `auto_command` is delivered to the agent.
 *
 * - `immediate` (default) inject as soon as the task lands in the column,
 *   interrupting the agent's current turn if there is one. The interruption is
 *   reported to the user rather than being silent.
 * - `deferred` hold until the agent's current turn genuinely finishes, then
 *   inject. "Finished" is the two-signal turn-completion predicate (idle AND a
 *   quiet PTY), not a timer and not a bare idle check - see
 *   `src/main/transition-engine/turn-completion.ts` for why a bare idle is not
 *   safe here.
 */
export type AutoCommandMode = 'immediate' | 'deferred';

/**
 * Terminal state of one auto_command delivery.
 *
 * `unconfirmed` is NOT a failure, and the distinction is load-bearing: only
 * Claude currently implements `getSubmissionVerifier('command-injection')`, so
 * on every other agent a delivery can only ever land here. Treating it as a
 * failure would make the field meaningless off Claude and would turn a normal
 * delivery into an error notice for most users.
 *
 * `escalated` means keystrokes could not be confirmed, so the session was
 * restarted and the command handed to the CLI as its prompt argument. Delivery
 * is guaranteed by the spawn, so it is not a failure - but no verifier saw it
 * land, so it is deliberately not `confirmed` either.
 */
export type AutoCommandState = 'confirmed' | 'unconfirmed' | 'escalated' | 'failed' | 'cancelled';

/** Payload of the `task:autoCommandResult` push event. */
export interface AutoCommandResultNotice {
  taskId: string;
  taskTitle: string;
  projectId?: string;
  state: AutoCommandState;
  /** The command text that was attempted. */
  command: string;
  /** Set when `state` is 'failed'; already user-facing prose. */
  reason?: string;
  /** Unsent text that was cleared off the prompt to make room, if any. */
  discardedDraft?: string;
  /** True when delivery interrupted a turn the agent was in the middle of. */
  interruptedTurn: boolean;
  /** True when delivery only succeeded by restarting the session. */
  escalated: boolean;
}

/**
 * Payload of the `task:conversationExpired` push event: a resume found that the
 * agent had deleted the conversation (Claude Code removes transcripts older
 * than its `cleanupPeriodDays`), so the spawn started a new one with a recap of
 * the task instead.
 */
export interface ConversationExpiredNotice {
  projectId: string;
  taskId: string;
  taskTitle: string;
  /** When the deleted conversation last ran, as a UTC ISO timestamp; null when unknown. */
  lastActiveAt: string | null;
}

export type ActionType =
  | 'create_worktree'
  | 'spawn_agent'
  | 'send_command'
  | 'create_pr'
  | 'run_script'
  | 'cleanup_worktree'
  | 'kill_session'
  | 'webhook';

export interface Action {
  id: string;
  name: string;
  type: ActionType;
  config_json: string;
  created_at: string;
}

export interface ActionConfig {
  // create_worktree
  baseBranch?: string;
  copyFiles?: string[];

  // spawn_agent
  agent?: string;
  promptTemplate?: string;
  nonInteractive?: boolean;

  // send_command
  command?: string;

  // run_script
  script?: string;
  workingDir?: 'worktree' | 'project';

  // webhook
  url?: string;
  method?: 'GET' | 'POST' | 'PUT';
  body?: string;
  headers?: Record<string, string>;
}

export interface SwimlaneTransition {
  id: string;
  from_swimlane_id: string;
  to_swimlane_id: string;
  action_id: string;
  execution_order: number;
}

// === Column Automations ===

/**
 * An automation type id. Each one is an adapter under `src/main/automations/`,
 * declared once in `AUTOMATION_MANIFEST` (`src/shared/automations/automation-manifest.ts`).
 *
 * `spawn_agent` is the ONE legacy id: it is never offered for a new automation,
 * but a migrated row carrying a custom `promptTemplate` still runs, because a
 * custom prompt has no other home. The three other retired action types
 * (`kill_session`, `create_worktree`, `cleanup_worktree`) are not here at all -
 * each was a no-op or a duplicate of the move path, so the migration drops
 * their rows rather than keeping an adapter alive for them.
 */
export type AutomationType =
  | 'send_message'
  | 'run_script'
  | 'webhook'
  | 'notify'
  | 'move_to_column'
  | 'spawn_agent';

/**
 * When an automation runs, relative to the column that owns it: as a task
 * enters it, each time the agent working there finishes a turn (`turn_end`, the
 * session manager's `'turn-ended'`), or as the task leaves. There is
 * deliberately no 'both': every both-ends workflow needs different settings per
 * direction, so it is two automations, and without it a column's group counts
 * always sum to its total. `AUTOMATION_TRIGGERS` (`automation-manifest.ts`)
 * lists them in the order a column shows and runs them.
 */
export type AutomationTrigger = 'enter' | 'turn_end' | 'exit';

/**
 * An automation's per-type payload. Keys are declared by the adapter's manifest
 * `fields`; anything the chosen type does not declare is dropped on save. Keys
 * may be shared across types on purpose (`body` is both the webhook payload and
 * the notification text), so switching a draft's type and back keeps what was
 * typed.
 */
export interface AutomationConfig {
  // send_message
  message?: string;
  mode?: AutoCommandMode;
  /** Legacy `send_command` key, read on migration as the message. Never written. */
  command?: string;

  // run_script
  script?: string;
  /** Per-automation budget. Exit rows are additionally capped by the group cap. */
  timeoutMinutes?: number;
  /** Legacy key. A script now always runs task-relative; ignored and dropped on save. */
  workingDir?: 'worktree' | 'project';

  // webhook
  url?: string;
  method?: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;

  // notify
  title?: string;

  /** webhook payload, and the notification's body. */
  body?: string;

  // move_to_column
  /**
   * The destination column's NAME, as `kangentic.json`'s `planExitTarget` names
   * one. Empty or absent means the next column (on the task's route in a
   * workflow, else on the board). Renaming a column renames it here too.
   */
  targetColumn?: string;

  // legacy spawn_agent
  agent?: string;
  promptTemplate?: string;
  nonInteractive?: boolean;
}

/** One automation on one column. An automation belongs to exactly one column. */
export interface ColumnAutomation {
  id: string;
  swimlane_id: string;
  name: string;
  type: AutomationType;
  trigger: AutomationTrigger;
  /** 0..n WITHIN (swimlane_id, trigger), so the groups never interleave. */
  position: number;
  enabled: boolean;
  config: AutomationConfig;
  /**
   * Prose the Automation agent judges before the row runs ("All tests pass").
   * Null means the row always runs, which is every automation made before
   * Conditions existed. A no is not a run: the row is checked again next time.
   */
  condition: string | null;
  /**
   * The Condition's other kind, Text match: the line the agent's final message
   * must end on, `*` a wildcard, checked in code with no agent call
   * (`src/shared/automations/final-line-match.ts`). Turn end only, since only a turn end
   * has a final message. A row may hold both kinds, and both must hold: the
   * Text match is checked first, so a miss never pays for an Agent
   * evaluation. Null means no Text match.
   */
  final_line: string | null;
  /**
   * The Condition's Task lines: the row runs only for a task whose priority is
   * one of `priorities` and that carries one of `labels`, each list checked
   * only when it is not empty. Checked in code before every other guard, and a
   * task it does not match leaves no run behind (`rowMatchesTaskFilter`).
   * Null means no Task lines.
   */
  filter: AutomationTaskFilter | null;
  /**
   * Whose message the Text match reads: the agent's last line (`'agent'`, the
   * only kind before #1078) or the user's messages in the turn, the newest
   * one that matches a pattern deciding (`'user'`). Always `'agent'` when the
   * row has no Text match. A `'user'` row is never an agent exit (`workflow-step-condition.ts`): it is the user's way
   * on, so a forward one keeps the column a person's gate.
   */
  text_match_source: TextMatchSource;
  /**
   * The most times this row may run on one task, counted across every visit
   * to the column since the owner last moved the task to another column (by
   * hand, or by asking an agent), or it last left Done
   * (`AutomationRunRepository.countRuns`). The board's own moves (an
   * automation's, a workflow's, an agent's in a turn the board started) keep the
   * count in either direction, which is what holds a review loop to its
   * round-trip limit. Null means no limit.
   */
  max_runs: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Whose message a Text match reads. The Edit automation dialog shows the two
 * as the Agent's message and Your message tabs, and the board file and the MCP
 * tools write them as `condition.text` (short form, the agent) or
 * `condition.text.from` (`'agent' | 'user'`).
 */
export type TextMatchSource = 'agent' | 'user';

/**
 * One kind's Task lines: the values a task must have one of (`with`, any-of)
 * and the values it must have none of (`without`). Either list empty means that
 * mode does not check. A row holds at most one line per mode of a kind.
 */
export interface TaskFilterList<Value> {
  with: Value[];
  without: Value[];
}

/**
 * A row's Task lines. `priorities` holds priority levels as indices into the
 * project's priority list, the same numbers `Task.priority` holds, so a
 * renamed level keeps matching and a deleted or reordered one is remapped
 * with the tasks' own (`BACKLOG_REMAP_PRIORITIES`). `kangentic.json` and the
 * MCP tools name the levels instead.
 */
export interface AutomationTaskFilter {
  priorities: TaskFilterList<number>;
  labels: TaskFilterList<string>;
}

/** What the renderer sends when saving a column's list. `id` is kept when supplied. */
export interface AutomationWriteInput {
  id?: string;
  name: string;
  type: AutomationType;
  trigger: AutomationTrigger;
  enabled: boolean;
  config: AutomationConfig;
  /** See `ColumnAutomation.condition`. Omitted or null: always runs. */
  condition?: string | null;
  /**
   * See `ColumnAutomation.final_line`. REQUIRED, unlike `condition`:
   * `replaceForColumn` rewrites every row of a column, so a caller that left
   * this out would silently drop a Text match and leave a Move to column
   * firing at every turn end. Required, the compiler names each such caller.
   */
  final_line: string | null;
  /**
   * See `ColumnAutomation.text_match_source`. REQUIRED for the same reason as
   * `final_line`: a writer that dropped it would turn a row on the user's
   * message into one on the agent's line, which a workflow reads as an exit.
   */
  text_match_source: TextMatchSource;
  /**
   * See `ColumnAutomation.filter`. REQUIRED for the same reason as
   * `final_line`: a writer that dropped it would run a row for every task.
   */
  filter: AutomationTaskFilter | null;
  /** See `ColumnAutomation.max_runs`. Omitted or null: no limit. */
  max_runs?: number | null;
}

/**
 * The rationed interruption when an automation fails or is interrupted.
 *
 * Mirrors `auto-command-outcome.ts`: the DB row is the durable record and this
 * push is the interruption, so nothing is sent on success and a failure is
 * cooled down per project. Carries what a toast needs to name the thing and
 * offer to run it again.
 */
export interface AutomationRunFailure {
  runId: string;
  automationId: string;
  automationName: string;
  columnName: string;
  taskId: string;
  taskTitle: string;
  projectId: string;
  status: 'failed' | 'interrupted';
  detail: string | null;
  /**
   * False when Run again is not offered: an On task exit row that talks to the
   * agent, which `runAutomationAgain` refuses because the task has left the
   * column whose agent it was written for. Absent means offered.
   */
  runAgainOffered?: false;
}

/**
 * Terminal state of one automation execution.
 *
 * `interrupted` is not a failure the automation caused: the shutdown path is
 * synchronous by rule (`.claude/rules/synchronous-shutdown.md`), so an in-flight
 * run cannot be drained on quit. A row left `running` is a known orphan, and the
 * project-open sweep marks it interrupted so "did this run" always has an answer.
 */
export type AutomationRunStatus = 'running' | 'succeeded' | 'failed' | 'skipped' | 'interrupted';

/**
 * The durable record of one execution. `automation_name` and `type` are
 * DENORMALIZED and there is no foreign key to `column_automations` on purpose:
 * a run log that empties itself when you rename or delete the automation is not
 * a log.
 */
export interface AutomationRun {
  id: string;
  automation_id: string;
  automation_name: string;
  type: AutomationType;
  task_id: string;
  swimlane_id: string;
  trigger: AutomationTrigger;
  status: AutomationRunStatus;
  /** The skip reason, the error, or a one-line success ("HTTP 204", "exit 0"). */
  detail: string | null;
  attempts: number;
  started_at: string;
  finished_at: string | null;
  /**
   * What the Automation agent answered for the row's Condition: true (met,
   * though a later gate can still skip the run), false (a skipped run, checked
   * again next time), null when the row has no Condition, it was never asked,
   * or the check gave no answer. A check with no answer keeps its call in
   * `check` and its failure in `detail`.
   */
  condition_met: boolean | null;
  /** The Automation agent's one-line reason for its answer, or null. */
  condition_reason: string | null;
  /**
   * What the row's Text match decided: true (met), false (a skipped run,
   * checked again at the next turn end), null when the row has no Text match.
   * Kept apart from `condition_met` because no agent was asked: a Text match
   * makes no background call and costs nothing.
   */
  final_line_met: boolean | null;
  /** The line Text match read ("The final line reads ..."), or null. */
  final_line_reason: string | null;
  /**
   * The background call that answered the row's Condition: which agent and
   * model, and what it cost. Null when the row has no Condition, the answer
   * came from a call recorded before calls were, or the call's record is gone.
   */
  check?: AutomationRunCheck | null;
}

/**
 * A headless agent call Kangentic makes on the user's behalf, by what it was
 * for. None of these is a session, so none reaches the session usage ledger;
 * each is recorded in `background_calls` instead.
 */
export type BackgroundCallJob = 'condition_check' | 'workflow_step' | 'task_summary' | 'task_title' | 'terminal_name' | 'git_draft';

/** How a background call's CLI run ended. A timed-out run was still paid for. */
export type BackgroundCallOutcome = 'succeeded' | 'failed' | 'timed_out';

/** The background call that answered a run's Condition, as the run log shows it. */
export interface AutomationRunCheck {
  callId: string;
  agent: string;
  /** The model the CLI reported answering with, else the one Kangentic asked
   *  for, else null (the agent's own default). */
  model: string | null;
  /** True when `model` is what the CLI reported rather than what was asked for. */
  modelReported: boolean;
  effort: string | null;
  /** Token counts and cost are null, never zero, when the agent reports none. */
  inputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  durationMs: number;
  outcome: BackgroundCallOutcome;
  /** How many run rows this one call answered. */
  rowsAnswered: number;
}

/**
 * What `IPC.AUTOMATION_RUN_AGAIN` answers.
 *
 * A discriminated result rather than a throw, because both callers report it to
 * a person: the toast's Run again action and the MCP tool. `ok: false` means the
 * run never started (a deleted automation, a closed project); a run that STARTED
 * and failed is `ok: true` with `status: 'failed'`, because the run row exists
 * and the detail is the automation's own.
 */
export type AutomationRunAgainResult =
  | {
      ok: true;
      runId: string;
      automationName: string;
      columnName: string;
      status: AutomationRunStatus;
      detail: string | null;
    }
  | { ok: false; error: string };

/**
 * Payload of `IPC.AUTOMATION_RUNS_INTERRUPTED`: the project-open sweep's count
 * of runs a quit left mid-flight. One notice per project open, never one per
 * row, and only when the count is above zero.
 */
export interface AutomationInterruptedSummary {
  projectId: string;
  count: number;
}

// === Session Management ===

export type SessionStatus = 'running' | 'queued' | 'exited' | 'suspended';

/**
 * Who reshaped the PTY. 'spawn' is the grid the PTY spawned at; the rest
 * mirror SessionManager.resize's origin parameter ('desktop' is any
 * renderer-driven fit, 'mobile' a paired phone's grid request, 'park' the
 * resting-grid park for unwatched sessions).
 */
export type PtyResizeOrigin = 'desktop' | 'mobile' | 'park' | 'spawn';

/**
 * What a shell pane belongs to (#1302): a task, or a Command Terminal's slot in
 * a project. One live shell per owner.
 */
export type ShellPaneOwner =
  | { kind: 'task'; taskId: string }
  | { kind: 'command-terminal'; slot: string };

export interface Session {
  id: string;
  taskId: string;
  projectId: string;
  pid: number | null;
  status: SessionStatus;
  shell: string;
  cwd: string;
  startedAt: string;
  exitCode: number | null;
  /** True when this session was spawned as a resume of a previous session. */
  resuming: boolean;
  /**
   * Why this row's start never reached an agent, so the card can say so. Set on
   * a suspended or exited row, and gone with the row on the next start.
   */
  startBlockedReason?: StartBlockedReason | null;
  /**
   * Who paused this row, as its record's `suspended_by` says, so the card can
   * tell an idle pause from a held one. Set on a suspended row, and gone with the
   * row on the next start. It decides only the card's words: whether opening the
   * task resumes it is main's call (`resumeTaskOnOpen`).
   */
  suspendedBy?: SuspendedBy | null;
  /** True for ephemeral command terminal sessions (no task association, no DB persistence). */
  transient?: boolean;
  /**
   * Set on a workflow's own agent: a transient session that is no Command
   * Terminal. Its `taskId` is the workflow's id. See src/shared/sessions/session-owner.ts.
   */
  workflowId?: string | null;
  /**
   * Set on a shell pane's session (#1302): a plain shell beside a task's agent or
   * a Command Terminal's, transient and running no agent. Its `taskId` is its own
   * uuid, never the owner's, so it never stands in for the owner's agent. See
   * src/shared/sessions/session-owner.ts.
   */
  shellFor?: ShellPaneOwner | null;
  /**
   * Set on a Design agent's session (#1370): the task whose Artifacts view it designs for.
   * Transient and never shown; its `taskId` is its own. See src/shared/sessions/session-owner.ts.
   */
  designAgentFor?: string | null;
  /** The agent a Design agent's session runs, which Settings may have changed since. */
  designAgentName?: string | null;
  /** When a Design agent's running turn began (UTC ISO). Absent between turns. Its bar counts up from it. */
  designAgentTurnStartedAt?: string;
  /**
   * How long a Design agent's last turn took, finished, interrupted or failed. Absent while one runs,
   * before the first ends, and after one the session's own end cut off.
   */
  designAgentLastTurnMs?: number;
  /**
   * For a transient session, the durable Command Terminal SLOT id (`slot-1`, ...)
   * main allocated at spawn (honoring the slot a desktop window asked for). Null
   * for task agents and for a workflow's own agent.
   *
   * On this DTO for CORRECTNESS, which is what separates it from `agentName`
   * (deliberately kept off, as a diagnostic - see `listManagedSummaries` in
   * src/main/pty/session-registry.ts). The renderer's (project, slot) pairing map
   * is renderer-only memory that a full page reload destroys, leaving live PTYs
   * with nothing pointing at them. This is main's authoritative copy of the
   * pairing, so recovery re-pairs a survivor to the slot it actually ran under
   * instead of guessing a position. See planTransientRecovery.
   */
  commandTerminalSlot?: string | null;
  /** For a transient session, the branch it was spawned on (the RESOLVED branch,
   *  after any checkout fallback). Null for task agents. Carried for the same
   *  reason as the slot: recovery restores it, so a recovered terminal's header
   *  branch pill is not blank. */
  commandTerminalBranch?: string | null;
  /** For a transient session, its name: the one the user gave it, else the one
   *  auto-derived from its first prompt. Null until either exists, and for task
   *  agents.
   *
   *  Derived in main (`command-terminal-namer.ts`), so a terminal started from a
   *  phone, or in a project the desktop does not have open, is named too. Main
   *  announces the name on `session-changed`, and the window title, the Agent
   *  Monitor and the phone all read it from this row. */
  commandTerminalLabel?: string | null;
  /** The user renamed this Command Terminal (or cleared its name), so the namer
   *  never names it: a manual name always wins over the auto-derived one. */
  commandTerminalNamedByUser?: boolean;
  /** This Command Terminal is ending only to start again in its own slot, on
   *  its conversation (a move to another account, task #1200). Set on the
   *  removal's snapshot: the window stays and pairs with the slot's next
   *  terminal, and what its agent left running is not reaped. */
  commandTerminalRespawn?: boolean;
  /**
   * Someone typed, pasted or sent something into this session's terminal
   * (`writeCarriesUserContent`, src/main/pty/terminal-input-content.ts), or it
   * resumed a conversation. Set once, in main, and announced on
   * `session-changed`. An unused Command Terminal is replaced in place when the
   * user resumes an earlier conversation from it, and leaves no history row.
   */
  hasUserInput?: boolean;
  /**
   * A Design agent's start met a screen it waits on a person for, such as a sign-in or a folder
   * trust prompt, so the Artifacts view shows its bar before any message reached it, and the
   * Artifacts button says it waits. Cleared by the next send that finds its input box, or by the
   * first prompt the agent reports taking.
   */
  startStalled?: boolean;
  /**
   * True while a start has waited two minutes and its shell has still not run the agent's command
   * (#1424). The card then says the agent is starting, even where the model's name is already known.
   * Cleared when the command runs, the agent shows a sign, or the wait ends.
   */
  startSlow?: boolean;
  /** The permission mode it spawned under. Absent for a Command Terminal. */
  permissionMode?: PermissionMode | null;
  /**
   * Parallel-session discriminator for the terminal badge. Null/undefined (main
   * session, or legacy/transient sessions) shows as "Main"; a swimlane id (the
   * column this session is isolated to) shows as "Isolated". See
   * SessionRecord.isolated_swimlane_id.
   */
  isolatedSwimlaneId?: string | null;
  /**
   * Agent-reported session ID (the value passed to `--resume`). Known at spawn
   * for caller-owned-ID adapters (Claude, Qwen); set by the capture pipeline
   * once the agent emits it over the PTY or via hooks (OpenCode, Codex,
   * Gemini, Droid). Null until captured. Mirrors the persisted
   * SessionRecord.agent_session_id for the live session.
   */
  agentSessionId: string | null;
  /** The agent account the session runs on (task #1057), so its context bar draws that
   *  account's rate limits. Absent for an agent without accounts. */
  accountId?: string;
}

// === Session Persistence (DB) ===

export type SessionRecordStatus = 'running' | 'queued' | 'suspended' | 'exited' | 'orphaned';

/**
 * Who suspended a session. `'user'`: the Pause button or a phone pause.
 * `'auto'`: Kangentic's idle timeout paused an agent that was waiting on the
 * user. `'low_memory'`: a pause an earlier version made for low memory.
 * Kangentic no longer writes it, and a row that carries it reads as a held
 * pause. `'system'`: a quit, a move or a settings restart. `'user'`, `'auto'`
 * and `'low_memory'` hold the task paused until the user resumes it
 * (`isHeldPause`, `src/main/transition-engine/held-pause.ts`), except that a restart resumes a
 * `'low_memory'` row on a running workflow's task, and the owner opening or
 * moving the task ends an `'auto'` pause (`isLiftableIdlePause`); `'system'`
 * holds nothing.
 */
export type SuspendedBy = 'user' | 'system' | 'auto' | 'low_memory';

/**
 * Why a start never reached an agent.
 *   - `never-started`: the shell ran, and the agent never reported that it started.
 *   - `folder-missing`: the folder the agent starts in is gone.
 *   - `worktree-missing`: the task's worktree is gone. Resume recreates it.
 *   - `worktree-taken`: the task's worktree folder on its SSH host is not provably the task's, most often
 *     because another Kangentic installation's task uses it (#1194). Resume is refused with what to do.
 *   - `spawn-failed`: the terminal itself could not start.
 *   - `prompt-too-long`: the command is too long for its shell, or for a `.cmd`
 *     shim the launch could not read past.
 *   - `shim-unreadable`: a `.cmd` shim the launch could not read past, whose
 *     arguments hold an operator cmd would act on (Sentry DESKTOP-4Z).
 *   - `host-terminal-live`: an SSH host refused the start because a terminal of the
 *     task is still running there, and this app could neither wait it out nor
 *     end it, or could not ask the host (Sentry DESKTOP-6M).
 */
export type StartBlockedReason = 'never-started' | 'folder-missing' | 'worktree-missing' | 'worktree-taken' | 'spawn-failed' | 'prompt-too-long' | 'shim-unreadable' | 'host-terminal-live';

export interface SessionRecord {
  id: string;
  task_id: string;
  session_type: string;
  /**
   * Parallel-session discriminator. NULL means this session is part of the task's
   * main session. A swimlane id means it is the separate, context-isolated session
   * that belongs to that 'isolated'-strategy column, letting one task hold
   * multiple independently-resumable sessions.
   */
  isolated_swimlane_id: string | null;
  /**
   * The worktree HEAD an isolated column's session started on (task #952). The
   * task's main conversation, resumed after it, is told the commits since the
   * first such session began. NULL for a main session, when HEAD could not be
   * read, and for rows from before the column existed.
   */
  start_head_sha: string | null;
  agent_session_id: string | null;
  command: string;
  cwd: string;
  permission_mode: string | null;
  prompt: string | null;
  status: SessionRecordStatus;
  exit_code: number | null;
  started_at: string;
  suspended_at: string | null;
  exited_at: string | null;
  suspended_by: SuspendedBy | null;
  /**
   * When this FRESH launch was found never to have started (UTC ISO). The agent
   * wrote no conversation, so a Resume starts fresh with this record's `prompt`
   * rather than `--resume`. Null on every other record, a resume that failed
   * included: its conversation is still there to resume.
   */
  launch_failed_at: string | null;
  /**
   * When the fresh launch that minted this record's `agent_session_id` ended
   * with its CLI never run (UTC ISO): no typed line ran and no sign the agent
   * started, or it was still queued, or its terminal never started. Also set
   * when the typed line ran, the agent never showed and no transcript of it was
   * found. A resume of the id starts fresh with the lineage's prompt. Set only
   * on the record that minted the id
   * (`SessionRepository.markAgentNeverRan`), never on a resume. Unlike
   * `launch_failed_at` it is no failure: a person moving a task on before its
   * agent booted sets it too, so it blocks no idle-pause lift.
   */
  agent_never_ran_at: string | null;
  /**
   * When this RESUME's CLI said its conversation does not exist, for a
   * conversation that had turns and whose recorded transcript is confirmed
   * missing (UTC ISO, Sentry DESKTOP-7D). The next resume of it starts fresh
   * with a recap while every recorded path is still missing. Its own column,
   * not `launch_failed_at`: that one replays the lineage's prompt, which this
   * conversation already answered. Written by
   * `SessionRepository.markConversationMissing`. Null on every other record.
   */
  conversation_missing_at: string | null;
  /**
   * The column a queued RESUME was written for, while its command has not run.
   * Its `prompt` is that column's message, which lives nowhere else, so a quit, a
   * crash or a pause before the promotion leaves it owed. Startup recovery and the
   * Resume button replay `prompt` while the task is still in this column
   * (`owedQueuedPromptOf`). Set when the record is written queued, cleared when it
   * is promoted (`promoteRecord`). Null on every other record.
   */
  prompt_owed_swimlane_id: string | null;
  /**
   * The column messages a queued start still has to TYPE at its agent, and the
   * column that sent them, as JSON (`src/main/transition-engine/owed-messages.ts`).
   * A slash command cannot ride the command after the task's prompt, so until
   * the agent starts it exists nowhere else. Startup recovery and the Resume
   * button send them while the task is still in that column. Written while the
   * record is queued, cleared at its promotion. Null on every other record.
   */
  owed_messages: string | null;
  /**
   * When this start was queued (UTC ISO), until its agent starts. A quit
   * suspends a running record and a queued one alike, so startup reads this to
   * start the agents that were running first. Null on every other record.
   */
  queued_at: string | null;
  /** Why this record's start never reached an agent, so a restart can still show it. */
  start_blocked_reason: StartBlockedReason | null;
  total_cost_usd: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  model_id: string | null;
  model_display_name: string | null;
  /**
   * Context occupancy the session last reported (the card's percent), captured
   * with the other metrics. An agent a host kept running writes nothing until
   * it next acts, so a take-back seeds the bar from this rather than 0%. Null
   * when occupancy was never known. Distinct from `total_input_tokens`, which
   * is a token count some CLIs never paint.
   */
  used_percentage: number | null;
  /**
   * Model the session was spawned or resumed with (the `--model` flag value;
   * null = agent default / no flag). Ground truth for the column-transition
   * delta in `prepareInjectionPlan`: a move restarts the session only when this
   * differs from the destination's effective model, so a drifted column config
   * never forces a restart. Distinct from `model_id`, which is the
   * agent-reported model captured at exit via metrics.
   */
  applied_model: string | null;
  /**
   * Effort/reasoning level the session was spawned or resumed with (the
   * `--effort` flag value; null = agent default). Sibling of `applied_model`
   * for the effort field of the delta, behind the agent's own reported effort.
   */
  applied_effort: string | null;
  total_duration_ms: number | null;
  tool_call_count: number | null;
  lines_added: number | null;
  lines_removed: number | null;
  files_changed: number | null;
  /** JSON-encoded `PerToolStat[]`. NULL for sessions captured before this column existed. */
  tool_breakdown: string | null;
  /** Context compactions during this record's CLI run (PreCompact hooks). Per-run; lifetime = SUM across the task's records. Defaults to 0. */
  compaction_count: number;
  /**
   * The PTY grid this session last had: its spawn grid, then every applied
   * resize except a phone's. Read when the session is resumed after a desktop
   * restart or a pty host crash, so the successor spawns at it rather than at
   * the 120x30 default (see `SpawnSessionInput.restoredGrid`). NULL until
   * recorded, and for rows from before the column existed.
   */
  last_pty_cols: number | null;
  last_pty_rows: number | null;
  /**
   * When a transcript read for this record's per-tool Tokens estimates answered
   * and gave it nothing to keep (no estimates in its window, or none matching a
   * stored row), as a UTC ISO timestamp. The earlier-run Tokens fill skips a
   * record with this set, so it does not read the same transcript on every
   * launch. NULL until such a read; a read that wrote estimates leaves it NULL.
   */
  result_tokens_read_at: string | null;
  /**
   * The transcript path the agent reported for this session (Claude's status
   * line), written when it changes. The resume check reads it to prove a
   * conversation's file is gone after the session's own folder was deleted.
   * NULL when the agent never reported one.
   */
  transcript_path: string | null;
  /**
   * Where the session's agent CLI ran when it was not this machine, as JSON
   * (`StoredCliTarget`): a WSL distro. Its transcripts and leftovers are
   * there. NULL for this machine.
   */
  cli_target: string | null;
  /**
   * The agent account the session ran on (`AgentAccount.id`, task #1057). NULL or absent for the
   * agent's own login, which is every session from before accounts.
   */
  account_id?: string | null;
  /**
   * Where the session's open turn began in its transcript, as JSON
   * (`StoredTurnPosition`): written when a turn starts and cleared when its
   * turn end takes it. A restart that cut the turn off leaves it set, for the
   * recovery resume to carry. NULL with no open turn. Never the owner's words.
   */
  open_turn?: string | null;
  /**
   * The turn a restart cut off before its Stop, carried in by the recovery
   * resume that started this record, as JSON (`CarriedOwnerTurn`). The
   * session's first turn-end pass takes it, and reads the owner's messages
   * from that turn's start when its own turn has none. NULL otherwise.
   */
  carried_owner_turn?: string | null;
}

/**
 * Per-tool aggregate captured at session exit/suspend. Sourced from the
 * incremental tracker in UsageAccumulator so the totals are not truncated by
 * the bounded event-cache window. Cost/token fields are optional - they
 * are only populated if a future adapter starts emitting per-tool cost
 * on its ToolEnd event payload (see `SessionEvent.costUsd` etc.). The
 * renderer hides the corresponding columns when no row has the field set.
 */
export interface PerToolStat {
  toolName: string;
  callCount: number;
  /**
   * Sum of (ToolEnd.ts - matching ToolStart.ts) over paired calls that did not
   * wait on the user. A call that paused for an answer or an approval is left
   * out (see `waitedCount`), so this is the tools' own run time.
   */
  totalDurationMs: number;
  /** Count of `interrupted` events (PostToolUseFailure). Subset of pairs that did not finish cleanly. */
  interruptedCount: number;
  /**
   * Optional - calls that paused for the user's answer or approval, a subset of
   * `callCount + interruptedCount`. Their time is not in `totalDurationMs`,
   * because nothing marks the moment the user answers. A call is credited with
   * a wait the way the activity engine credits a permission prompt: to the most
   * recently started call still running. Unset when no call waited, and on rows
   * saved before waits were tracked.
   */
  waitedCount?: number;
  /**
   * Optional - reserved for adapters that report REAL per-tool cost and token
   * usage. Never an estimate: the table labels these In/Out, which on a tool
   * row reads as the model's input and output.
   */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Optional ESTIMATE of the tokens this tool's results added to the main
   * conversation's context, summed over its calls, from the size of each
   * result in the agent's transcript. Not billed tokens, and subagent calls are
   * not counted. Adapters without a transcript leave it unset.
   */
  resultTokens?: number;
}

/** Record of a cross-agent context handoff. */
export interface HandoffRecord {
  id: string;
  task_id: string;
  from_session_id: string | null;
  to_session_id: string | null;
  from_agent: string;
  to_agent: string;
  trigger: string;
  /** Absolute path to the source agent's native session history file, or null if unavailable. */
  session_history_path: string | null;
  created_at: string;
}

/**
 * Outcome of one `kangentic_send_session_message` ATTEMPT. Declared here rather
 * than beside the coordinator so the row type and the code that writes it share
 * one definition, with the dependency running shared -> main (never the
 * reverse). `delivered` and `queued` produced a turn; `refused` and `failed`
 * record an attempt only.
 *
 * A message held for a task with no running agent (src/main/held-messages)
 * is one row whose status moves on: `held` while it waits, then
 * `delivered_from_hold` once the task's next agent got it, `cleared` when the
 * task moved to Done or To Do (or was unarchived into To Do) first, or `failed` when its delivery
 * began and did not finish.
 */
export type SentSessionMessageStatus =
  | 'delivered' | 'queued' | 'refused' | 'failed'
  | 'held' | 'delivered_from_hold' | 'cleared';

/**
 * Which of a task's agents a sent message was for: its own agent, which writes
 * its code, or its Design agent, which draws its designs (#1449). The same two
 * words `kangentic_send_session_message` takes as `agent`.
 */
export type SentSessionMessageAgent = 'task' | 'design';

/**
 * What main answers a `sessions.resize`. `refused` is set only when main
 * deliberately held the PTY's grid against the requested one (the mobile
 * sub-floor guard, or a replay whose bytes address a fixed grid), and `held`
 * then names the grid it kept. A terminal that is refused conforms to `held`:
 * it resizes its own grid to it and picks the font size that fits that grid
 * into its pane, so the frame the PTY paints is the frame the user sees
 * (useTerminal's conform path). The echo re-assert reads `refused` alone to
 * stop healing attempts immediately instead of retrying to its cap.
 */
export interface SessionResizeResult {
  colsChanged: boolean;
  refused?: true;
  held?: { cols: number; rows: number };
}

/**
 * One message sent into a session via `kangentic_send_session_message`, by
 * another agent or by a human steering it directly.
 *
 * The delivered text carries no in-band marker, so this row is the ONLY record
 * that a given turn arrived through the tool rather than being typed at the
 * keyboard. `message` is stored as the caller supplied it, which matches the
 * transcript turn it produced for ordinary prose - the paste path normalizes CR
 * to LF and strips C0 control characters, so a message containing those differs
 * from the delivered text by exactly that normalization.
 *
 * The caller fields are null when a human sent it with no Kangentic session of
 * their own, and are plain ids (not foreign keys) because a cross-project send
 * originates in a different project's database.
 */
export interface SentSessionMessage {
  id: string;
  /**
   * The session that RECEIVED the message. Null while a held message waits for
   * the task's next agent, which has no session yet, and for one that was
   * cleared before an agent started. Always null for a message to the task's
   * Design agent, whose session has no `sessions` row to point at.
   */
  session_id: string | null;
  /** Which of the task's agents it was for. */
  agent: SentSessionMessageAgent;
  /** The task the message was for: the receiving session's, or the one it was held against. */
  task_id: string;
  caller_session_id: string | null;
  caller_task_id: string | null;
  caller_project_id: string | null;
  message: string;
  /**
   * The attempt's outcome, not just its successes:
   * `delivered` (sent straight through), `queued` (held for the next idle
   * transition), `refused` (a guard rejected it - no turn produced), or
   * `failed` (delivery threw; whether a turn was produced is unknown).
   * A held message reads `held`, then `delivered_from_hold` or `cleared`.
   *
   * Reconstructing "which turns arrived this way" means filtering to
   * `delivered` / `queued` / `delivered_from_hold`. The others record an
   * attempt or a wait, not a turn.
   */
  status: SentSessionMessageStatus;
  /** Refusal or failure detail. Null for a successful delivery. */
  error: string | null;
  created_at: string;
}

export interface SessionSummary {
  sessionId: string;
  /** Every agent's spend on the task: its own conversations plus its Design agent's. */
  totalCostUsd: number;
  /**
   * The Design agent's share of `totalCostUsd` (#1453). Its tokens and tool
   * calls stay out of the other fields, which are the task agent's own.
   */
  designAgentCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  modelDisplayName: string;
  durationMs: number;
  toolCallCount: number;
  /** Lifetime context compactions across the task's sessions (SUM of per-run counts). */
  compactionCount: number;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
  taskCreatedAt: string;
  startedAt: string;
  exitedAt: string | null;
  exitCode: number | null;
  /**
   * Per-tool breakdown merged by tool name over the same records `toolCallCount`
   * sums, so the table adds up to the count. Empty when no record has one.
   */
  toolBreakdown: PerToolStat[];
}

// === Completed task report (`sessions.getTaskReport`) ===

/** A board column as the completed task view draws it. */
export interface TaskReportColumn {
  swimlaneId: string;
  name: string;
  color: string;
  /** The column's persisted lucide icon name, or null for its role default. */
  icon: string | null;
  role: SwimlaneRole | null;
}

/**
 * The agent time inside a stretch of the task: how long the agent worked
 * (Active) and how long it waited on you (Waiting, approvals included). Both
 * null when the task has no recorded activity intervals, never a measured zero.
 */
export interface TaskReportActivitySplit {
  activeMs: number | null;
  waitingMs: number | null;
}

/** One stay in a column, from `task_moves`. */
export interface TaskReportVisit extends TaskReportActivitySplit {
  startedAt: string;
  durationMs: number;
}

/** A column on the task's route: its total time and each visit, first first. */
export interface TaskReportRouteColumn extends TaskReportColumn, TaskReportActivitySplit {
  totalMs: number;
  visits: TaskReportVisit[];
}

/**
 * What one activity band of a finished task was: the agent working, the agent
 * waiting on you after a turn, or waiting on an approval or a question. Its own
 * union, never an `ActivityState`, so the renderer draws bands without comparing
 * activity states.
 */
export type TaskReportActivityKind = 'active' | 'waiting' | 'approval';

/** One closed activity interval, clipped to the task's span and cut at each column move. */
export interface TaskReportActivityBand {
  startedAt: string;
  durationMs: number;
  kind: TaskReportActivityKind;
  /** The column the task sat in during the band; null when no move says. */
  swimlaneId: string | null;
}

/**
 * How a task's agent time split, from `session_activity_intervals` (closed
 * intervals only). An idle interval counts as an approval by the state it
 * opened with, since the recorder does not split one on an idle/permission
 * crossing. On the task's own clock: where two sessions overlap, the one that
 * started first keeps the overlap, as the Route card's lane draws it.
 */
export interface TaskReportActivity {
  activeMs: number;
  /** Every wait on you, `approvalMs` included. */
  waitingMs: number;
  approvalMs: number;
  /** Oldest first, for the Route card's timeline. */
  bands: TaskReportActivityBand[];
}

/**
 * Which part of a task's conversation an open asks for: a Route column's tab
 * (and, from a repeat-stay row, one stay in it), or null for All. Renderer-only:
 * it rides the session store's open signal and the conversation window, and
 * never crosses IPC.
 */
export interface ConversationTabRequest {
  swimlaneId: string | null;
  visitStartedAt?: string;
}

/**
 * One session record: one run of an agent process. Its `activeMs` and
 * `waitingMs` are null when the run's session has no recorded interval.
 */
export interface TaskReportRun extends TaskReportActivitySplit {
  recordId: string;
  /** The agent that ran it (`sessions.session_type`), for reading its permission mode's label. */
  agent: string;
  startedAt: string;
  /** How the run's process exited: null for a run that was suspended or is still going. */
  exitCode: number | null;
  /** The base model's label (a context-window note stripped), or null when none was reported. */
  model: string | null;
  /** The `--effort` applied to the run, or null for the agent's default. */
  effort: string | null;
  permissionMode: string | null;
  /** This run's own share of its conversation's cost and runtime (`legDeltas`). */
  costUsd: number | null;
  runtimeMs: number | null;
  toolCallCount: number;
  compactionCount: number;
  toolBreakdown: PerToolStat[];
  /** The isolated column it ran in, else the route columns it overlapped; empty when unknown. */
  columns: TaskReportColumn[];
}

/** The runs of one conversation (`COALESCE(agent_session_id, id)`), oldest first. */
export interface TaskReportConversation {
  /** The agent's session id when it has one, else the first record's id. */
  conversationId: string;
  /** The isolated column whose own conversation this is; null for the task's main one. */
  isolatedColumn: TaskReportColumn | null;
  runs: TaskReportRun[];
}

/**
 * Which agent spent it: the task's main conversation, its isolated columns'
 * own conversations, or its Design agent (#1453).
 */
export type TaskReportAgentKind = 'main' | 'isolated' | 'design';

/**
 * Where the Agents card's tokens came from: the turn ledger (subagents
 * included), where Input is fresh input and cache writes and Cache read is
 * apart from it, or each conversation's latest session row when the ledger
 * cannot be read, where Input includes the cache and there is no Cache read.
 */
export type TaskReportAgentTokenSource = 'ledger' | 'sessions';

/** One row of the Agents card: what one kind of agent spent on the task. */
export interface TaskReportAgentUsage {
  kind: TaskReportAgentKind;
  /** The base model labels its runs reported, joined with ", "; null when none did. */
  model: string | null;
  /** The efforts its runs applied, joined with ", "; null for the agent's default. */
  effort: string | null;
  conversationCount: number;
  /**
   * Null, never zero, when nothing was read: always for the Design agent,
   * whose turns are not the task's. See `TaskReportAgentTokenSource` for what
   * input counts.
   */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  toolCallCount: number;
  /** Null, never zero, when no run reported a cost. */
  costUsd: number | null;
}

/**
 * What happened to an automation a Condition check was asked about: it ran, it
 * was skipped (the Condition was not met, or a later gate stopped it), or
 * something broke (the automation failed, or the check never answered).
 */
export type TaskReportCallOutcome = 'ran' | 'skipped' | 'error';

/**
 * A background call the task paid for: one row per automation a Condition
 * check answered, met or not, plus each call of another job, such as a title.
 * A check or workflow step no automation run names has no row. One check can
 * answer several automations, so rows can share a call.
 */
export interface TaskReportBackgroundCall {
  /** The `background_calls` row, or null when the run's call is not on record. */
  callId: string | null;
  job: BackgroundCallJob;
  column: TaskReportColumn | null;
  /** The automation the check answered, with its type; null for a call with no automation. */
  automationName: string | null;
  automationType: AutomationType | null;
  /** The automation's Condition text, for the row's title. */
  condition: string | null;
  /** What happened to the automation; null for a call with no automation (a title). */
  outcome: TaskReportCallOutcome | null;
  /** Why: the Automation agent's reason for its answer, the skip reason, or the error. */
  reason: string | null;
  startedAt: string;
  model: string | null;
  effort: string | null;
  durationMs: number | null;
  /** Null, never zero, when the agent reported none. */
  costUsd: number | null;
  tokens: number | null;
}

/** The Runs table's Total row, over every run of every conversation. */
export interface TaskReportRunsTotal {
  runCount: number;
  /** Null, never zero, when no run reported one; a run that did not leaves the rest. */
  runtimeMs: number | null;
  /**
   * The task's whole split (`TaskReport.activity`), never a sum of the runs,
   * so the Total matches the header strip. The rows can fall short of it (an
   * interval of a session that is not a run, a run with no interval) or pass
   * it (two runs that overlapped, which the task counts once). Null when the
   * task has no recorded activity.
   */
  activeMs: number | null;
  waitingMs: number | null;
  costUsd: number | null;
  toolCallCount: number;
  compactionCount: number;
}

/** The Agents card's Total row: its rows added up. A figure no row read is null. */
export interface TaskReportAgentsTotal {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  toolCallCount: number;
  costUsd: number | null;
}

/**
 * The Background calls card's Total. A call counts once, however many
 * automations it answered. Each figure is null, never zero, when no call
 * reported it (a run recorded before the call ledger carries none).
 */
export interface TaskReportBackgroundCallsTotal {
  durationMs: number | null;
  costUsd: number | null;
  tokens: number | null;
}

/** The Total rows of the Usage tab's cards. */
export interface TaskReportTotals {
  runs: TaskReportRunsTotal;
  agents: TaskReportAgentsTotal;
  backgroundCalls: TaskReportBackgroundCallsTotal;
}

/** Whether a task summary is written, and why not when it is not. */
export type TaskReportSummaryState =
  | { kind: 'written'; text: string }
  | { kind: 'pending' }
  | { kind: 'off' }
  | { kind: 'indexing-off' };

/** What the Knowledge Graph links to the task: its commits and the files its sessions changed. */
export interface TaskReportKnowledge {
  commits: Array<{ sha: string; subject: string; committedAt: string }>;
  commitCount: number;
  changedFiles: string[];
  changedFileCount: number;
}

/** The agent's last message in the task's newest conversation (`sessions.getTaskLastMessage`). */
export interface TaskLastMessage {
  text: string;
  /** When it was written, UTC ISO 8601; null when the transcript did not say. */
  writtenAt: string | null;
}

/** Everything the completed task view shows, read in one call. */
export interface TaskReport {
  summary: SessionSummary | null;
  /** The earlier of the first move into a working column and the first session start. */
  startedAt: string | null;
  /** The last move into Done, else the last session end. */
  endedAt: string | null;
  route: TaskReportRouteColumn[];
  /** Null when the task has no closed activity interval (the ledger starts 2026-07-23). */
  activity: TaskReportActivity | null;
  conversations: TaskReportConversation[];
  /**
   * Main, Isolated and Design, in that order, each only when it ran. Their
   * costs add up to `summary.totalCostUsd`.
   */
  agents: TaskReportAgentUsage[];
  /** `sessions` when the turn ledger cannot be read (indexing off, or the index restarting). */
  agentTokenSource: TaskReportAgentTokenSource;
  backgroundCalls: TaskReportBackgroundCall[];
  totals: TaskReportTotals;
  /** Null when the index cannot be read. */
  knowledge: TaskReportKnowledge | null;
  summaryState: TaskReportSummaryState;
}

// === Session Activity (Claude Code Hooks) ===

/**
 * Top-level activity state.
 *
 * `'permission'` is a distinct state from `'idle'`: the agent has paused
 * waiting for user approval (a `PermissionRequest` hook fired). UI and
 * notifications differentiate this from a clean Stop because the user
 * needs to act, not just acknowledge.
 *
 * The renderer should treat `'permission'` like `'idle'` for spinner
 * purposes (no animated spinner) but render a distinct affordance
 * (lock icon, dot, etc.).
 */
export type ActivityState = 'thinking' | 'idle' | 'permission';

/**
 * What a `'permission'` wait is waiting for, as the agent reported it:
 * `'question'` when it asked the user something (a pick-an-option prompt from
 * its question tool), `'approval'` when it wants a tool allowed or a plan
 * approved. A wait whose agent does not say carries no kind; the UI draws
 * that unknown wait as a question.
 *
 * Each adapter decides the kind at the source (its hook entry or parser), so
 * no tool or notification name leaves `src/main/agent/adapters/`.
 */
export type PermissionWaitKind = 'question' | 'approval';

/**
 * Why the activity engine reports its current state. Discriminated
 * union exposed alongside `ActivityState` so the UI can render
 * context-aware affordances - different icons per `kind`, live counts,
 * tooltip text naming the current tool.
 *
 * Priority ladder (single source of truth in the engine's
 * `deriveActivityAndReason`):
 *   permission > tool > subagent > background-shell > turn-active > idle
 *
 * Kinds where the predicate is `'thinking'`: tool, subagent,
 * background-shell, turn-active. Others map to `'permission'` or
 * `'idle'`.
 *
 * `since` on the `idle`/`permission` variants is the epoch ms the session
 * FIRST needed the user (`SessionEngineState.needsUserSince`) - spans both
 * variants, so a `thinking -> permission -> idle` run reports the original
 * park time rather than resetting when permission resolves into idle. Lets
 * the UI render elapsed wait time next to the mail affordance.
 */
export type ActivityReason =
  | {
      kind: 'idle';
      since: number;
      /**
       * Set by main on the idle that ends the turn in which the session moved
       * its own task or paused its own workflow, while that call is still
       * taking effect. The call ends the session next (a move may instead keep
       * it in the new column), so nobody is being waited on, and the idle
       * raises no toast and takes no auto-focus.
       */
      inOwnCall?: true;
      /**
       * Set by main while the board has stopped this session's task: its agent
       * finished, and nothing will move the card until a person acts
       * (`automations/stopped-mark.ts`). It draws `agent-stopped` in place of
       * the envelope. Only the idle variant carries it, so a working or
       * prompting agent shows its own mark and the pennant returns at the next
       * idle. `toActivityReasonWire` leaves it off the phone's wire reason.
       */
      stopped?: true;
    }
  | {
      kind: 'permission';
      since: number;
      /**
       * What the wait is for, when the agent reported it. Absent means the
       * agent did not say: the UI draws that as a question and the desktop
       * notification falls back to "Agent needs your input".
       * `toActivityReasonWire` carries it to the phone as the wire reason's
       * `waitKind`.
       */
      waitKind?: PermissionWaitKind;
    }
  | {
      kind: 'tool';
      pendingCount: number;
      /** Most recent ToolStart's tool name; null between tool calls. */
      currentTool: string | null;
    }
  | { kind: 'subagent'; depth: number }
  | {
      kind: 'background-shell';
      count: number;
      /** Identity-aware shell ids when extracted from hooks; empty for anonymous shells. */
      ids: readonly string[];
    }
  | { kind: 'turn-active' };

/**
 * Rich activity-engine state snapshot for the debug overlay
 * (Developer tab toggle). Surfaces internal counters + ring buffer of
 * recent transitions for diagnosing stuck-thinking / missed-idle bugs.
 *
 * IPC payload only - production renderer code uses `ActivityState` +
 * `ActivityReason`. Subscribed via `getActivityStats(sessionId)`.
 *
 * Keep the scalar fields in sync with the parallel `ActivityStatsSnapshot`
 * in `src/main/activity-engine/engine/shapes.ts` (the engine-internal copy).
 * `tests/unit/activity-stats-snapshot-parity.test.ts` fails if the two copies'
 * top-level fields drift (typecheck alone does not catch a one-sided field add).
 */
export interface ActivityStatsSnapshot {
  sessionId: string;
  activity: ActivityState;
  reason: ActivityReason;
  pendingToolCount: number;
  subagentDepth: number;
  backgroundShellIds: readonly string[];
  anonymousBackgroundShellCount: number;
  /** Named bg shells that do not hold the session active: their launching
   *  command carried `NO_ACTIVITY_HOLD_FLAG` (`/preview`'s watcher), or the agent
   *  marked them as services (`kangentic_mark_background_service`). Tracked for
   *  liveness by the process-tree watcher, but excluded from the predicate's
   *  background-shell term. */
  exemptBackgroundShellIds: readonly string[];
  turnActive: boolean;
  permissionPending: boolean;
  /** The tool_use_id awaiting a permission decision when `permissionPending` is true, else null. */
  permissionAwaitedToolId: string | null;
  /** What the pending wait is for when the agent reported it, else null (no wait, or an unknown kind). */
  permissionWaitKind: PermissionWaitKind | null;
  msSinceLastSignal: number | null;
  /** Wall-clock ms of the most recent thinking-signal. Lets the
   *  debug-overlay timeline render the active watchdog deadline as
   *  `lastSignalAt + thresholdMs`. Null when no signal yet. */
  lastSignalAt: number | null;
  /** Wall-clock ms of the most recent PTY output chunk. The
   *  stuck-pending-tools watchdog uses the fresher of this and
   *  `lastSignalAt` so a streaming foreground tool is not force-idled.
   *  Null when no chunk yet. */
  lastPtyOutputAt: number | null;
  /** ms since the most recent PTY output chunk, or null when no chunk yet. */
  msSincePtyOutput: number | null;
  pendingIdleArmed: boolean;
  /** Wall-clock ms since the session first needed the user (idle or
   *  permission), or null while thinking. See `ActivityReason`'s `since`. */
  needsUserSince: number | null;
  /**
   * True between an `idle_hint` ("waiting for your input") notification and the
   * next genuine turn-initiating event. While set, the stuck-subagent and
   * stuck-pending-tools watchdogs use a SHORT grace instead of the 5-min cap, so
   * a counter left stuck by an aborted/errored turn is reclaimed fast. Surfaced
   * so the debug overlay can explain a fast watchdog fire. False in the common
   * case.
   */
  idleHintPending: boolean;
  /**
   * True while the session is held `thinking` through a live `turn_retrying`
   * retry (a transient StopFailure error the agent is auto-retrying mid-turn).
   * While set, the stale-thinking watchdog narrows its anchor to `lastSignalAt`
   * alone so parked-TUI retry repaints do not defer the 180s net. Surfaced so
   * the debug overlay can explain a narrowed retry hold, the retry-side analog
   * of `idleHintPending`. False in the common case.
   */
  retryFailurePending: boolean;
  recentTransitions: ReadonlyArray<{
    ts: number;
    from: ActivityState;
    /** Same as `from` for non-transition events that mutated counters
     *  without changing activity. */
    to: ActivityState;
    reasonKind: ActivityReason['kind'];
    /** Free-form trigger label - see TransitionTrigger in activity-engine.ts. */
    trigger: string;
    /** Plain-text summary of which counters/flags changed during this
     *  step (e.g. "tools +1", "bg -1, turn no"). Undefined when no
     *  observable counter shifted. */
    counterDelta?: string;
  }>;
  /**
   * Monotonic per-session tally of recovery / compensation events.
   * Increments on each watchdog fire or force-* call; never decrements.
   * Used by the debug overlay's counter strip to flag silent
   * compensations that don't visibly flip the activity pill. In a
   * clean session every watchdog and forced-transition field reads 0. The
   * benign ones (the subagent dedupes and `internalAgentToolEvent`) may not.
   */
  compensationCounters: {
    /** `timer:stale-thinking` watchdog fires (turnActive held alone). */
    staleThinking: number;
    /** `timer:bg-shell-hatch` fires (orphan bg shell, watcher missed). */
    bgShellHatch: number;
    /** `timer:stuck-pending-tools` fires (Ctrl+C dropped PostToolUse). */
    stuckPendingTools: number;
    /** Heartbeat-recovery / PTY-tracker forced thinking transitions. */
    forceThinking: number;
    /** PTY-silence / shutdown forced idle transitions. */
    forceIdle: number;
    /** Unmatchable `background_shell_end` made a no-op (spurious end leaked). */
    unmatchedBgShellEnd: number;
    /** Empty-string `subagent_stop` (spurious inner-loop Stop) ignored, not counted. */
    ignoredInnerSubagentStop: number;
    /** Named `subagent_stop` for an already-stopped `subagentId` ignored (re-prompted subagent, task #759). */
    duplicateSubagentStop: number;
    /** `subagent_start` for an already-live `subagentId` took no new slot (SendMessage re-task, task #835). */
    duplicateSubagentStart: number;
    /** Tool event from an agent that never started (an internal CLI agent) logged, not acted on. */
    internalAgentToolEvent: number;
    /** `timer:stuck-subagent` fired (a named SubagentStop was dropped, depth reclaimed). */
    stuckSubagent: number;
  };
  /**
   * Bucketed PTY-chunk arrivals over the last ~120 seconds (100ms
   * buckets). Lets the debug-overlay timeline render streaming
   * intensity without piping raw chunk timestamps over IPC. Empty in
   * production builds where the recorder is dead-code-eliminated.
   */
  recentPtyChunks: ReadonlyArray<{
    /** Bucket lower bound in wall-clock ms (floor to 100ms). */
    tsBucket: number;
    /** Number of chunks observed during this bucket. */
    count: number;
  }>;
}

// === Typesafe Enums for Hook Events, Event Types, and Tool Names ===

/** SessionEvent.type values (final values written to JSONL by event-bridge). */
export const EventType = {
  Prompt: 'prompt',
  ToolStart: 'tool_start',
  ToolEnd: 'tool_end',
  Idle: 'idle',
  Interrupted: 'interrupted',
  /**
   * The turn ended because of a Claude Code service / API error (rate limit,
   * overload, server error, ...) rather than a normal completion. Sourced from
   * Claude Code's `StopFailure` hook, which fires INSTEAD of the regular `Stop`
   * on an aborted turn (see the claude adapter's hook-manager). Treated like
   * `Interrupted` by the engine - a hard turn-end that resets the in-flight
   * counters and commits idle immediately - so a lost subagent/tool stop in the
   * aborted turn cannot leave the session falsely "thinking" until a watchdog.
   * Kept DISTINCT from `Interrupted` (user Esc) so the activity log reads
   * "service error", with the error type carried in `detail` (e.g. "rate_limit").
   *
   * Reserved for a TERMINAL abort. A TRANSIENT, auto-retried error (529
   * overloaded / server_error / rate_limit) is classified at the source into
   * `TurnRetrying` instead - see that entry.
   */
  TurnFailed: 'turn_failed',
  /**
   * Claude Code fired `StopFailure` for a TRANSIENT, auto-retried API error
   * (overloaded / server_error / rate_limit / api_error) rather than a final
   * abort. Classified at the source by the Claude adapter's hook directive
   * (the Claude-specific error-string vocabulary lives there, not in the
   * engine - mirrors the `IdleHint` precedent), with the error type carried in
   * `detail`. Unlike `TurnFailed`, this does NOT force an immediate idle: while
   * the turn is genuinely live (no preceding `idle_hint`, `turnActive` still
   * set) the engine keeps the session `thinking` through the retry backoff and
   * defers the idle decision to the 180s stale-thinking watchdog, so a task
   * mid-retry no longer shows a false "needs you" idle. If the turn had already
   * wound down (an `idle_hint` preceded it) or already ended, it is treated
   * exactly like `TurnFailed` (immediate idle).
   */
  TurnRetrying: 'turn_retrying',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Notification: 'notification',
  /**
   * The agent signaled (out of band) that it is waiting for user input - e.g.
   * a Claude "Claude is waiting for your input" notification, classified at the
   * source by the adapter's hook directive (NOT by string-matching in the
   * engine). Unlike `Notification` (always log-only), the activity engine treats
   * `idle_hint` as turn-ending ONLY when nothing else is keeping the session
   * thinking (no pending tools, no subagents, no background shells, no pending
   * permission). Otherwise it is log-only. This lets a finished turn whose
   * `Stop`/`Idle` hook was dropped settle to idle through the normal stability
   * window instead of waiting out the 180s stale-thinking watchdog.
   */
  IdleHint: 'idle_hint',
  Compact: 'compact',
  TeammateIdle: 'teammate_idle',
  TaskCompleted: 'task_completed',
  ConfigChange: 'config_change',
  WorktreeCreate: 'worktree_create',
  WorktreeRemove: 'worktree_remove',
  /**
   * The agent started a background command, which keeps the session
   * 'thinking' after a later Stop until it exits, because the agent may be
   * waiting on it. `detail` is the command's id once the CLI assigned one
   * (a named shell), or the command text before that (anonymous). Emitted only
   * for an adapter that declares `AgentAdapter.backgroundCommands`: Claude's
   * own hook remaps, the event bridge's `appendBackgroundLaunch` directive for
   * the others, and the Codex rollout parser. See
   * `docs/architecture/activity/background-shells.md` for the hold and every way it releases.
   */
  BackgroundShellStart: 'background_shell_start',
  /**
   * The agent stopped a background command it started (Claude's KillBash, the
   * `appendBackgroundStop` directive on another CLI's stop tool, a wire or
   * transcript record). `detail` names the id. A command that exits on its
   * own ends through the process-tree watcher instead, which emits this with
   * `IdleReason.NaturalExit`.
   */
  BackgroundShellEnd: 'background_shell_end',
  /**
   * Fired by Qwen Code / Gemini CLI before each LLM API call within an
   * agent turn. Used for per-call visibility in the Activity tab; does
   * not change activity state (the agent is already 'thinking' from the
   * containing BeforeAgent).
   */
  ModelStart: 'model_start',
  /** Fired after each LLM API call returns. Log-only counterpart to ModelStart. */
  ModelEnd: 'model_end',
  /** Fired when the agent is choosing which tool to invoke next. Log-only. */
  ToolSelectionStart: 'tool_selection_start',
  /**
   * Kangentic's plan approval hook answered the agent's plan approval prompt
   * (`src/main/agent/plan-approval-bridge.js`). Written by the hook, before the
   * agent acts on the answer, so it proves only that the answer was SENT: the
   * CLI can still refuse it. Lets the activity pipeline drop the permission
   * idle that the same prompt raised, so an approved plan never shows as
   * "needs you". Log-only and not rendered.
   */
  PlanApprovalSent: 'plan_approval_sent',
  /**
   * The plan the hook approved was accepted: main emits this right after the
   * plan exit tool's `tool_end` that follows a `plan_approval_sent`. `detail`
   * says where the task went ("Moved to Executing"). The activity log draws it;
   * the engine re-stamps the turn's start, as for a plan the user approved.
   */
  PlanAutoApproved: 'plan_auto_approved',
  /**
   * Kangentic's plan approval hook answered a permission prompt for a tool the
   * project allows, which the agent's plan mode asks about anyway (task #870).
   * `tool` names it. Written before the agent acts on the answer, like
   * `plan_approval_sent`, so the activity pipeline can drop the permission idle
   * the same prompt raised. Log-only and not rendered.
   */
  ToolApprovalSent: 'tool_approval_sent',
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];


/** Agent tool names we detect/react to. */
export const AgentTool = {
  Bash: 'Bash',
  ExitPlanMode: 'ExitPlanMode',
} as const;
export type AgentTool = (typeof AgentTool)[keyof typeof AgentTool];

/**
 * Declarative mapping from EventType → ActivityState.
 * `null` means the event does not change the activity state (log-only).
 * `Record<EventType, ...>` ensures a compile error if a new EventType is
 * added without a mapping.
 */
export const EventTypeActivity: Record<EventType, ActivityState | null> = {
  // → thinking (agent actively working)
  [EventType.ToolStart]: 'thinking',
  [EventType.Prompt]: 'thinking',
  [EventType.SubagentStart]: 'thinking',
  [EventType.Compact]: 'thinking',
  [EventType.WorktreeCreate]: 'thinking',
  [EventType.BackgroundShellStart]: 'thinking',
  // → idle (agent waiting)
  [EventType.Idle]: 'idle',
  [EventType.Interrupted]: 'idle',
  [EventType.TurnFailed]: 'idle',
  // → null (no state change, log-only)
  [EventType.Notification]: null,
  // idle_hint is conditional: the engine ends the turn only when no other
  // signal is holding it thinking, otherwise it is log-only. There is no
  // single static activity for it, so it maps to null here.
  [EventType.IdleHint]: null,
  // turn_retrying is conditional, like idle_hint: the engine keeps the session
  // thinking for a live retry, or idles immediately if the turn had already
  // wound down. No single static activity, so it maps to null here (this map
  // is vestigial at runtime - see activity-engine.ts's isTurnInitiatingEvent).
  [EventType.TurnRetrying]: null,
  [EventType.SubagentStop]: null,
  [EventType.ToolEnd]: null,
  [EventType.SessionStart]: null,
  [EventType.SessionEnd]: null,
  [EventType.TeammateIdle]: null,
  [EventType.TaskCompleted]: null,
  [EventType.ConfigChange]: null,
  [EventType.WorktreeRemove]: null,
  [EventType.BackgroundShellEnd]: null,
  [EventType.ModelStart]: null,
  [EventType.ModelEnd]: null,
  [EventType.ToolSelectionStart]: null,
  [EventType.PlanApprovalSent]: null,
  [EventType.PlanAutoApproved]: null,
  [EventType.ToolApprovalSent]: null,
};

// === Session Events (Claude Code Hooks → Activity Log) ===

/**
 * Recognized reasons why a session went idle. The `detail` field on a
 * SessionEvent is polymorphic across event types (tool_start uses it for
 * file paths, subagent_start uses it for the subagent name), but for
 * `idle` events the value is one of these documented reasons. Compare
 * `event.detail` against these constants rather than string literals.
 */
export const IdleReason = {
  /** PermissionRequest hook fired - agent is blocked on user approval. */
  Permission: 'permission',
  /** Synthetic: the stale-thinking detector forced a transition. */
  Timeout: 'timeout',
  /** Synthetic: the PTY tracker matched a known prompt pattern. */
  Prompt: 'prompt',
  /** Synthetic: the PTY tracker's silence timer expired. */
  Silence: 'silence',
  /**
   * Synthetic: the bg-shell watcher detected a background shell's
   * process exited naturally (no KillBash, no BashOutput status).
   * Used as the `detail` of a synthetic `background_shell_end` event
   * emitted by `BgShellWatcher`.
   */
  NaturalExit: 'natural-exit',
} as const;
export type IdleReason = typeof IdleReason[keyof typeof IdleReason];

/**
 * Recognized reasons for a synthetic `prompt` event emitted by the PTY
 * activity tracker. Real Prompt events (from UserPromptSubmit hooks)
 * carry no detail; synthetic ones carry this marker so the renderer can
 * distinguish hook-driven prompts from PTY-inferred resumption.
 */
export const PromptReason = {
  PtyActivity: 'pty-activity',
} as const;
export type PromptReason = typeof PromptReason[keyof typeof PromptReason];

export interface SessionEvent {
  ts: number;
  type: EventType;
  tool?: string;    // for tool_start/tool_end/interrupted
  /**
   * Optional correlation id for tool events. When present, the
   * activity engine matches `tool_end` to its `tool_start` by id
   * instead of falling back to LIFO-by-name. This eliminates the
   * stale-currentTool drift when concurrent tools end out-of-order
   * and removes the duplicate-name ambiguity.
   *
   * Source: Claude Code's hook payload includes `tool_use_id` at the
   * top level on PreToolUse and PostToolUse. Other adapters that
   * surface a stable per-call identifier should populate this too.
   * Adapters without correlation IDs simply leave it undefined; the
   * engine falls back to name-matching automatically.
   */
  toolId?: string;
  /**
   * Optional correlation id for `subagent_start` / `subagent_stop`. When
   * present, the activity engine releases each subagent's depth slot once:
   * a second stop for an id whose last event was already a stop is ignored
   * (task #759, a re-prompted subagent fires two named stops). A start with
   * the same id re-opens it, because a continued agent keeps its id.
   *
   * On a tool event (`tool_start`, `tool_end`, `interrupted` and the bg-shell
   * remaps) it names the agent that ran the tool. An id that never had a
   * `subagent_start` is an internal CLI agent's, such as one that runs after a
   * Stop, and the engine only logs the event
   * (`ActivityEngine.isInternalAgentEvent`).
   *
   * Source: Claude Code's hook payload carries `agent_id` on SubagentStart,
   * SubagentStop, and every tool hook a non-main agent fires. Adapters
   * without one leave it undefined and the engine keeps its count-based
   * depth tracking.
   */
  subagentId?: string;
  /**
   * Whether the agent was in plan mode when it fired the hook, as the adapter
   * classifies its own mode (`extractPlanMode`). Undefined means no report, not
   * "out of plan mode". `SessionTelemetry` keeps the session's changes so a
   * turn-end automation can tell a turn that began after the plan was left.
   *
   * Source: Claude Code's `permission_mode` on its UserPromptSubmit and Stop
   * payloads (`plan` is plan mode), never a subagent's Stop. Adapters without
   * one leave it undefined.
   */
  planMode?: boolean;
  /**
   * The launch a named `background_shell_start` reports carried
   * `--kangentic-no-activity-hold` (`background-shell-hold.ts`), so the shell
   * lands in the exempt set: tracked for liveness, never holding the session.
   * Honored only on a named start. Undefined means no report.
   *
   * Source: the event bridge's `appendBackgroundLaunch` directive, which reads
   * the command from the same payload the shell id comes from. It exists for
   * CLIs whose hook payloads carry no tool id, so the `toolId` memo a Claude
   * launch rides cannot carry the flag.
   */
  noActivityHold?: boolean;
  /**
   * On a named `background_shell_start`: the holder ends by itself this many
   * ms after Kangentic read the start, whatever its end notice says. The open-work ledger
   * closes it then, and the engine drains it, a minute's grace later
   * (`SessionTelemetry`), so a reworded end notice cannot keep a dead holder
   * open: one CLI release renamed Claude's Monitor timeout, and every expired
   * Monitor read as running work for good. Undefined means no limit reported.
   *
   * Source: Claude's Monitor PostToolUse `tool_response.timeoutMs`, for a
   * Monitor that is not `persistent` (`extractHolderTimeout`).
   */
  expiresAfterMs?: number;
  /**
   * On a named `background_shell_start`: the file the agent writes the
   * command's output to, as the agent itself names it (a Linux path from a CLI in
   * a WSL distro or on an SSH host). `SessionTelemetry` keeps it per shell and
   * hands it to the adapter's `backgroundShells.resolveOutputFile`, which decides
   * whether this computer may read it. Undefined means no report.
   *
   * Source: Claude's PostToolUse `tool_response.backgroundOutputPath`, from
   * 2.1.334 on (`extractShellOutputPath`). Its Monitor reports none.
   */
  shellOutputPath?: string;
  /**
   * On a `tool_end`: the links a publish tool's result carried, for a tool the
   * adapter's hooks name (Claude's `CLAUDE_ARTIFACT_PUBLISH_SPEC`). Main adds the recognised ones to
   * the task's artifacts (`Task.artifacts`). At most 10, each capped.
   *
   * Source: the event bridge's `extractToolUrls` directive, which reads the
   * tool's response from the same payload. Claude's Artifact tool is the one
   * that exists.
   */
  urls?: string[];
  /** The title the publish in `urls` was given, when the tool's input carried one. */
  urlsTitle?: string;
  /**
   * On a `tool_end`: the publish tool the adapter's hooks name ran a publish and
   * its result carried no link. A Publish waiting on that session reports it,
   * since a change to the tool's result is the one cause no test of ours sees.
   * Undefined means no report. Source: the same `extractToolUrls` directive.
   */
  urlsMissing?: boolean;
  /**
   * On a `tool_start`: the call starts a subagent (Claude's Agent tool), so a
   * `subagent_start` may be its own approved call running. The engine closes a
   * permission prompt on a `subagent_start` only when the call it awaited
   * carries this; a parallel subagent's start leaves the prompt open.
   *
   * Source: the adapter's `markSubagentLaunch` directive, which names its own
   * subagent tools. Undefined means no report.
   */
  launchesSubagent?: boolean;
  /**
   * On a `background_shell_start`: `detail` is the command the launch runs, not
   * the id of a shell. A command of one word (`make`) has the shape of an id, and
   * was tracked as a shell of its own, which nothing ever ended (#1387).
   *
   * Source: the adapter's `markCommandDetail` directive. Undefined means no
   * report, and the shape of `detail` decides (`namedShellIdOf`).
   */
  detailIsCommand?: boolean;
  /**
   * On an `idle` with `detail: IdleReason.Permission`, what the wait is for:
   * a question the agent asked or an approval it wants. Undefined means the
   * adapter did not report it, which the UI draws as a question.
   *
   * A field of its own rather than a `detail` value, because the engine, the
   * plan approval gate and the usage accumulator all test
   * `detail === IdleReason.Permission`. Set by the adapter that knows its own
   * prompt vocabulary: an event-bridge directive (`setWaitKind`,
   * `setWaitKindWhen`, `appendPermissionWaitForTool`) or a parser.
   */
  waitKind?: PermissionWaitKind;
  /**
   * Polymorphic context for the event:
   * - For `tool_start`/`tool_end`: tool-specific info (file path, command)
   * - For `idle`: an `IdleReason` constant
   * - For `prompt`: a `PromptReason` constant (synthetic PTY path only)
   * - For `subagent_start`/`subagent_stop`: subagent type
   * - For `notification`: notification text
   * - For `idle_hint`: the source notification text that was classified as a
   *   waiting-for-input hint (e.g. "Claude is waiting for your input")
   */
  detail?: string;
  /**
   * Optional per-tool telemetry on `tool_end` events. Populated only when an
   * adapter exposes per-tool cost or tokens (none today). Reserved as the
   * extension point so future adapters can emit richer breakdowns without
   * any agent-name branching at the render layer.
   */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}

// === Per-Adapter Submission Verification (TerminalSubmit: submitContent + submitKeystrokes) ===

/**
 * Unified submission verification for both paste-and-submit and command-injection contexts.
 * Each adapter implements `getSubmissionVerifier(contextType)` returning a verifier
 * callback or null when the context is not supported (caller uses fallback).
 *
 * Semantics: a verifier is a strong signal that *complements* (does not replace)
 * the engine's activity/data fallbacks. Paste-engine races the verifier against
 * the activity event listener and the post-`\r` data path; the first wins. A
 * verifier returning false therefore does not block the wait - the fallbacks
 * remain active for the rest of the window.
 */

/** Discriminated union for verification context. */
export type SubmissionContext =
  | { type: 'paste' }
  | {
      type: 'command-injection';
      text: string;
      agentSessionId?: string;
      cwd?: string;
      /** Where the session's CLI runs when it is not this machine (a WSL distro): its transcript is there. */
      cliTarget?: StoredCliTarget | null;
      /**
       * The transcript path the agent reported for this conversation (the
       * session row's `transcript_path`). The verifier reads it before any
       * path it derives from `cwd`, because an agent can keep writing a
       * resumed conversation under the folder it started in. May be stale or
       * name another id; the adapter checks both.
       */
      transcriptPath?: string | null;
      /**
       * Wall-clock timestamp (ms since epoch) of the most recent Enter write
       * that this verifier should match against. Bounds the JSONL scan window
       * so old entries are not mistakenly treated as confirmation.
       *
       * `TerminalSubmit.submitKeystrokes` advances this on each retry-Enter;
       * the verifier uses it to discard transcript entries older than
       * `sentAt - tolerance`.
       */
      sentAt?: number;
      /**
       * How strongly this command's delivery may be confirmed.
       *
       * - `command-match` the adapter emitted this itself (`/effort xhigh`),
       *   so the transcript must show a discrete invocation with exactly
       *   these args. Rejecting a combined-args entry is the point: that is
       *   how a swallowed Enter is detected.
       * - `submitted` a user-supplied auto_command. It may be plain prose or
       *   an unregistered `/foo`, so it cannot be required to parse as a
       *   registered slash command - only that EXACTLY this text became a
       *   user turn. Strictly weaker, therefore always available.
       *
       * Defaults to `command-match` when absent, preserving the behavior of
       * callers written before per-command modes existed.
       */
      mode?: 'command-match' | 'submitted';
    };

/** Context type for `getSubmissionVerifier()` parameter. */
export type SubmissionContextType = 'paste' | 'command-injection';

/**
 * Verifier callback that confirms a submission was processed.
 * - Paste context: confirms the pasted prompt was accepted by the agent.
 * - Command-injection context: confirms the injected command was parsed as written.
 */
export type SubmissionVerifier = (context: SubmissionContext) => Promise<boolean>;

// === Session Usage (Claude Code Status Line) ===

export interface RateLimitWindow {
  /**
   * Stable adapter-defined key, e.g. 'five-hour', 'seven-day'. Used as React
   * key. Unique across agents: main's `RateLimitLedger` and the renderer's
   * snapshot merge both key windows by it, so an adapter that adds windows
   * prefixes its ids (Antigravity's `antigravity-quota-<bucket>`).
   */
  id: string;
  /**
   * The adapter whose session reported the window (`AgentAdapter.name`),
   * stamped by main as the report arrives, never by an adapter. The pill
   * shows an agent only its own windows: limits are account-wide per
   * provider, not across them. Absent on windows from before the stamp
   * existed and on fixtures, which every agent's pill shows.
   */
  agent?: string;
  /**
   * The agent account the reporting session ran on (task #1057), stamped by main beside `agent`.
   * Limits are per account, so the ledger and the renderer key a window by its account and id
   * (`rateLimitWindowKey`). Absent for an agent without accounts.
   */
  accountId?: string;
  /** Human-readable label, e.g. '5h session', '7d weekly'. Used in tooltips and aria-label. */
  label: string;
  /** Renderer maps this to a Lucide icon. Kept as a small enum so the renderer stays in charge of visual vocabulary. */
  iconKind: 'session' | 'period';
  /** 0-100, clamped by the adapter. */
  usedPercentage: number;
  /** Unix epoch seconds. */
  resetsAt: number;
  /**
   * Total window length in seconds, when the provider's window has a fixed
   * duration. With resetsAt this yields the window start
   * (resetsAt - windowDurationSeconds), which drives the renderer's
   * elapsed-time marker. Optional: an adapter whose window has no fixed length
   * omits it, and the renderer simply draws no time marker for that window.
   */
  windowDurationSeconds?: number;
  /**
   * Reset generation, stamped by main's `RateLimitLedger` and never by an adapter. It rises by
   * one when a session's fresh report shows usage falling inside the same window (a reset that
   * keeps its `resetsAt`, such as a free usage reset). A session that has reported nothing new
   * since then keeps its older generation. Between two reports of the same window, the renderer
   * merge compares it before the values: a higher generation replaces the held value, a lower one
   * is ignored. A rollover or an older window is still decided by `resetsAt`. Absent reads as 0.
   */
  generation?: number;
}

/**
 * Two rate-limit reports whose `resetsAt` differ by no more than this many seconds describe the
 * SAME fixed window (this absorbs per-report jitter). A genuine window rollover advances
 * `resetsAt` by a whole window length (hours or days), far past this tolerance. The comparison is
 * always between two reported `resetsAt` values, never the local clock, so it carries no
 * wall-clock or timezone dependence. Shared by main's `RateLimitLedger` and the renderer's
 * `mergeRateLimitSnapshot`.
 */
export const RATE_LIMIT_RESET_EPSILON_SECONDS = 60;

/** A window's reset `generation`, reading an absent stamp (an adapter's raw report, demo data) as 0. */
export function rateLimitGeneration(rateLimitWindow: RateLimitWindow): number {
  return rateLimitWindow.generation ?? 0;
}

export interface SessionUsage {
  contextWindow: {
    usedPercentage: number;
    usedTokens: number;           // total input tokens in context (excludes output)
    cacheTokens: number;          // cache_read + cache_creation
    totalInputTokens: number;
    totalOutputTokens: number;
    contextWindowSize: number;
  };
  cost: {
    totalCostUsd: number;
    totalDurationMs: number;
  };
  /**
   * Cumulative count of completed tool calls for the session across its runs:
   * this run's, from the main-process accumulator, plus its earlier records'
   * (every resume is a new record). Stamped onto the usage payload by the
   * orchestrator just before it is pushed to the renderer: the count survives
   * the bounded event cache, so the renderer cannot derive it from
   * `sessionEvents`. Optional because older main builds and non-stamping code
   * paths may omit it; read it with `?? 0`.
   */
  toolCallCount?: number;
  model: {
    id: string;
    displayName: string;
    /**
     * Effort level the agent reports it is RUNNING AT, from its live telemetry
     * (Claude's status.json `effort.level`). Claude Code documents this as the
     * level "after any silent downgrade for the selected model", so it is the
     * running value, not the requested one.
     *
     * Absent for older Claude Code versions, for non-Claude adapters, and - the
     * case that matters - for any model with no effort levels at all. Claude
     * Code gates the field on a per-model capability check, so the key is simply
     * omitted for an unsupported model. The exclusion is per model, not per
     * generation or family: `claude-haiku-4-5` and `claude-sonnet-4-5` have no
     * effort while `claude-opus-4-8` does. Never mirror that list here; read the
     * telemetry. Pair with `reportedByAgent` to tell "this model has no effort
     * level" apart from "no telemetry has arrived yet".
     */
    effort?: string;
    /**
     * True when this model block came from a live agent telemetry snapshot. Set
     * by the adapter that parsed the snapshot and never inferred downstream.
     *
     * Needed because `displayName` alone does not imply telemetry: a spawn seeds
     * it from the `--model` flag so a never-yet-reported session still shows its
     * model (`session-spawn-flow.ts`). Without this flag the renderer cannot
     * tell a configured value from a confirmed one, and presents both with the
     * same visual weight.
     */
    reportedByAgent?: boolean;
  };
  /** Agent-reported session ID (from status.json). Used for stale ID recovery. */
  sessionId?: string;
  /**
   * A conversation id the status write names that main adopts only as a first
   * capture: while the session holds no agent session id, never as a change to
   * one it holds (capture source `status_first`). For a CLI whose status line
   * names the ACTIVE conversation, which can move to another one later
   * (Antigravity's `conversation_id`). An agent's status id that follows its
   * conversation is `sessionId` instead.
   */
  firstCaptureSessionId?: string;
  /**
   * Absolute path to the agent's own cumulative transcript (Claude's session
   * JSONL, surfaced from status.json `transcript_path`). The authoritative
   * source for lifetime token totals, since the statusLine `context_window`
   * counts above are a current-context snapshot, not cumulative. Absent for
   * agents / CLI versions that do not report it.
   */
  transcriptPath?: string;
  /**
   * Optional plan/usage windows reported by the agent (e.g. Claude's 5h session and 7d weekly).
   * Adapters declare each window self-describingly so the renderer can map without knowing
   * provider-specific bucket names. Adapters that don't report rate limits leave this undefined.
   */
  rateLimits?: RateLimitWindow[];
}

/**
 * Cumulative lifetime token usage for a session, parsed from the agent's own
 * transcript. Unlike the `SessionUsage.contextWindow` snapshot (current context
 * occupancy), these strictly increase across a session's turns and across
 * `--resume` restarts, so they are the authoritative source for the per-task
 * lifetime rollup. Produced by `AgentAdapter.transcriptUsage`.
 */
export interface TranscriptUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Cumulative tool-call count + per-tool breakdown parsed from an agent's own
 * transcript. Backfills the live UsageAccumulator count for sessions whose
 * ToolStart/ToolEnd hook events never reached it (e.g. a suspended/parked
 * session), which otherwise reports 0 despite real cost/tokens. Produced by
 * `AgentAdapter.transcriptToolCounts`. `toolBreakdown` entries carry no timing
 * (`totalDurationMs`/`interruptedCount` are 0 - the transcript has no
 * ToolStart/ToolEnd pairing to derive them from), and carry `resultTokens` when
 * the adapter can estimate them. The run-end backfill also merges those
 * `resultTokens` onto a healthy live breakdown by tool name.
 */
export interface TranscriptToolCounts {
  toolCallCount: number;
  toolBreakdown: PerToolStat[];
}

// === Usage Time Period Stats ===

export type UsageTimePeriod = 'live' | 'today' | 'week' | 'month' | 'all';

// === Usage Dashboard Stats ===

/** Which projects a dashboard-stats query aggregates over. */
export type UsageStatsScope =
  | { kind: 'project'; projectId: string }
  | { kind: 'all' };

export type UsageStatsScopeKind = UsageStatsScope['kind'];

/**
 * Drill-down to a single local day (clicking a day in a dashboard chart).
 * Transient view state - never persisted; the whole payload re-scopes to
 * [local midnight of dayStartMs, next local midnight), with hour/half-hour
 * bucket granularity like the Today range.
 */
export interface UsageDayDrill {
  /** Any epoch ms within the target local day (normalized server-side). */
  dayStartMs: number;
}

/**
 * User-defined bounded window (the "Custom" range picker; month granularity
 * in v1). Overrides the quick period's window like a drill does, at adaptive
 * day/week bucket granularity. Transient view state - never persisted;
 * cleared by picking a quick period, preserved across scope/project cycling.
 */
export interface UsageCustomWindow {
  /** Inclusive local start (epoch ms; first-of-month local midnight in v1). */
  sinceMs: number;
  /** Exclusive local end (epoch ms; first of the month AFTER the To month). */
  untilMs: number;
}

/**
 * KPI totals for the usage dashboard.
 *
 * Two data sources with DIFFERENT token semantics that never reconcile:
 * the cost/token/session/tool/line fields come from `usage_history`
 * (per-finalized-session context-window SNAPSHOT tokens, the same numbers the
 * old status-bar strip showed), while the cache-token and burn-rate fields are
 * derived from `conversation_turn_usage` (true per-turn tokens). The UI must
 * never present the two as the same measurement.
 */
export interface UsageKpis {
  totalCostUsd: number;
  /** True when at least one session in range reported a non-zero cost. False
   *  means no agent reported cost at all (e.g. subscription plans), which is
   *  distinct from "$0 spent". */
  costKnown: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Convenience: input + output. */
  totalTokens: number;
  sessionCount: number;
  toolCallCount: number;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
  compactionCount: number;
  totalDurationMs: number;
  /**
   * Milliseconds the agent was actually WORKING in this window, from the
   * activity-interval ledger, and how many sessions that ledger covers here.
   *
   * These two travel together because they are the numerator and denominator
   * of one average. `sessionCount` above counts `usage_history` rows, which is
   * a different and larger population: per-interval recording shipped later,
   * so dividing `activeMs` by `sessionCount` would mix two ledgers and
   * under-report every historical range.
   *
   * Active means agent-working, not session-open. `totalDurationMs` above is
   * the agent's own wall clock, which counts every hour a session sat idle;
   * measured on the dogfooding install, active time is 39% of it. This is the
   * metric Claude Code publishes as `claude_code.active_time.total`.
   *
   * `activeSessionsCovered` of 0 means the ledger reaches none of this range,
   * which the UI reports as "not covered" rather than as zero activity. It
   * counts every session with a closed interval of either kind, so the Avg
   * Active and the waiting averages share one population.
   */
  activeMs: number;
  /** Milliseconds the agent waited on you (idle, approvals included), over the same sessions. */
  waitingMs: number;
  activeSessionsCovered: number;
  /**
   * Turn-derived totals (conversation_turn_usage; true per-turn tokens).
   *
   * MAIN THREAD ONLY. These four, and both chart series, count the driver's
   * turns and nothing else, exactly as they did before subagent capture existed,
   * so the historical series stays comparable. A fan-out task's subagent traffic
   * is reported separately in the `subagent*` fields below and in
   * `UsageDashboardStats.bySubagentType`, never folded in here.
   */
  turnInputTokens: number;
  turnOutputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /**
   * Subagent-derived totals (conversation_turn_usage rows with a non-null
   * subagent_id). Additive to the four fields above, never included in them: on a
   * fan-out task this is most of the traffic, so summing both is the session-tree
   * token total. Zero when a window has no subagent rows, which is also what a
   * window predating subagent capture reports.
   */
  subagentInputTokens: number;
  subagentOutputTokens: number;
  subagentCacheCreationTokens: number;
  subagentCacheReadTokens: number;
  subagentTurnCount: number;
  /** Distinct subagents that ran in the window. */
  subagentCount: number;
  /** Of those, how many were spawned BY another subagent rather than by the
   *  driver. A subset of `subagentCount`, never additive: their tokens are
   *  already inside the four `subagent*` totals above. Zero for an agent that
   *  forbids nesting (Gemini) or reports no depth. */
  subagentNestedCount: number;
  /** Main-thread turn tokens over the whole selected range, idle time
   *  included. Null for a range with no sessions. */
  burnRateTokensPerHour: number | null;
  /**
   * Ledger cost over that SAME range, so `rate x range hours` reproduces
   * `totalCostUsd` and the two lines describe one window.
   *
   * It used to divide turn-ALLOCATED cost (each session's cost spread across
   * its turns by token share) by the range, which covers only the span the
   * turn ledger reaches - about 29% of lifetime cost on the dogfooding
   * install - while the Cost tile showed the full ledger. Dividing one tile by
   * the other implied two different window lengths. That allocation is still
   * the right input for the per-bucket burn CHART, which needs cost attributed
   * to a timestamp; it is wrong for a headline rate beside a full-range total.
   *
   * API-equivalent list price. Null when no session or no cost is in range.
   */
  burnRateUsdPerHour: number | null;
}

/** One bucket of the turn-derived token trend (source: conversation_turn_usage). */
export interface TokenSeriesPoint {
  /** Local-boundary-aligned bucket start, epoch ms. */
  bucketStartMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** Session cost allocated to this bucket proportionally by token share (approximate). */
  allocatedCostUsd: number;
  turnCount: number;
}

/** Per-model slice of one cost-series bucket (for the stacked daily bars).
 *  Model ids are normalized base ids, matching `ModelUsageBreakdown.modelId`
 *  so the stack and the donut agree on identity. */
export interface CostSeriesModelSlice {
  modelId: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

/** One local-day (or local-week for 'all') bucket of the session-derived cost trend
 *  (source: usage_history, bucketed by session_started_at). */
export interface CostSeriesPoint {
  bucketStartMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  sessionCount: number;
  /** Per-model splits of this bucket (sums equal the bucket totals). */
  byModel: CostSeriesModelSlice[];
}

/** Per-model rollup over the selected range (source: usage_history). */
export interface ModelUsageBreakdown {
  /** Normalized model id; null when the agent reported none. */
  modelId: string | null;
  modelDisplayName: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  sessionCount: number;
}

/** Per-agent rollup over the selected range (source: usage_history.agent). */
export interface AgentUsageBreakdown {
  /** Agent name as recorded on the session; null for rows predating the agent column. */
  agent: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  sessionCount: number;
}

/** Per-effort rollup over the selected range (source: usage_history.effort,
 *  the session's last-applied `--effort` value). */
export interface EffortUsageBreakdown {
  /** Applied effort level; null means agent default (no flag) - a real
   *  bucket, rendered as "(default)", not missing data. */
  effort: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  sessionCount: number;
}

/** Per-project sub-totals for the app-wide rollup's comparison table. All
 *  fields fold out of the rows already read for the range (zero extra
 *  queries); ratios (cost share, avg active time) are derived
 *  client-side from these. */
export interface ProjectUsageSummary {
  projectId: string;
  projectName: string;
  inputTokens: number;
  outputTokens: number;
  /** Main-thread cache read from the turn ledger, for the Tokens view's table.
   *  Optional: a payload from an older build has none. */
  cacheReadTokens?: number;
  costUsd: number;
  sessionCount: number;
  toolCallCount: number;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
  totalDurationMs: number;
  /** Active (agent-working) ms in range, and the sessions the interval ledger
   *  covers. Same pair and same reason as on `UsageKpis`: the average is over
   *  `activeSessionsCovered`, never over `sessionCount`. */
  activeMs: number;
  /** Waiting (idle, approvals included) ms over the same covered sessions. */
  waitingMs: number;
  activeSessionsCovered: number;
  /** Most recent session start in range (epoch ms); null when no sessions. */
  lastActiveMs: number | null;
  /** Dominant agent by tokens in range; null when none recorded. */
  topAgent: string | null;
}

/**
 * One in-flight (running/queued) session, snapshotted from the live
 * `SessionManager` for the usage-dashboard's server-side live overlay. Churn
 * fields are intentionally absent: git stats are captured at finalization,
 * not live. Merged into the ledger by `sessionRecordId` (the same id a
 * finalized session lands under in `usage_history.session_record_id`), so a
 * session already snapshotted into the ledger by the periodic metrics timer
 * is replaced by its live row rather than double-counted.
 */
export interface LiveSessionRow {
  sessionRecordId: string;
  projectId: string;
  /** ISO session start time. */
  startedAtIso: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  totalDurationMs: number | null;
  toolCallCount: number;
  modelId: string | null;
  modelDisplayName: string | null;
  agent: string | null;
  effort: string | null;
}

/**
 * Composite payload for the usage dashboard and the `kangentic_get_usage_stats`
 * MCP tool. Series are DENSE (exactly one point per bucket, zero-filled) and
 * bounded (~400 points; the service widens buckets for long ranges), so the
 * renderer never gap-fills. For period 'live' the window is the trailing
 * 120 minutes in 5-minute buckets and `costSeries` is empty.
 */
export interface UsageDashboardStats {
  scope: UsageStatsScope;
  period: UsageTimePeriod;
  /** Inclusive x-domain start of the token series. */
  rangeStartMs: number;
  /** Exclusive x-domain end ("now" for open-ended periods). */
  rangeEndMs: number;
  /** Uniform token-series bucket width. */
  bucketSizeMs: number;
  /** Uniform cost-series bucket width (local day, or local week for 'all'). */
  costBucketSizeMs: number;
  generatedAtMs: number;
  kpis: UsageKpis;
  /** KPI totals of the immediately-preceding window (yesterday / last week /
   *  last month / prior 2h; the prior day for a drill), powering the hero
   *  tiles' "vs previous period" deltas. Null for All Time (no previous). */
  previousKpis: UsageKpis | null;
  tokenSeries: TokenSeriesPoint[];
  costSeries: CostSeriesPoint[];
  /**
   * Main-thread fresh input and output per token-series bucket (`bucketSizeMs`),
   * split by base model, from the per-turn ledger: the Tokens view's by-model
   * bars, which sum to the Tokens tile. Each slice's `costUsd` is 0. Optional:
   * a payload from an older build has none.
   */
  tokenModelSeries?: CostSeriesPoint[];
  byModel: ModelUsageBreakdown[];
  byAgent: AgentUsageBreakdown[];
  byEffort: EffortUsageBreakdown[];
  /**
   * Per-subagent-type rollup over the selected range (source:
   * conversation_turn_usage rows with a non-null subagent_id), heaviest first.
   *
   * Distinct from `byAgent`, which is the CLI that ran the session (Claude vs
   * Codex vs ...). This is which Task-tool subagent burned the tokens inside one
   * Claude session: 'review-finder', 'test-builder', 'Explore'. Empty for a range
   * with no subagent traffic.
   */
  bySubagentType: SubagentUsageTotals[];
  /**
   * Agents that ran in this range and CANNOT report subagent usage, so their
   * fan-outs are absent from `bySubagentType` rather than absent from reality.
   *
   * Without this the Subagents tile renders `-` for two different things: a range
   * where nothing fanned out, and a range where the agent has no subagent capture
   * at all. Only the Claude adapter implements it today, so a Codex or Gemini
   * project reads `-` permanently, which looks like a measurement rather than a
   * gap. Derived from which adapters declare the capability, never from an agent
   * name outside the adapters.
   */
  subagentBlindAgents: string[];
  /**
   * What this window's ledger ALREADY holds for the sessions the renderer is
   * about to layer its in-memory live overlay on top of.
   *
   * The Cost and Tokens tiles add `useLiveUsageAggregate` to the ledger totals
   * for instant reactivity. But a running session is upserted into
   * `usage_history` every 45s by the metrics timer, so the ledger already
   * carries it: adding the overlay on top counted it twice, which is why the
   * Cost tile floated $758 above the by-model / by-agent / by-effort
   * breakdowns, none of which get an overlay. The renderer subtracts this
   * first, so the overlay contributes only the not-yet-snapshotted delta and
   * the tile equals the breakdown sum whenever nothing is running.
   *
   * Zero when no live session is in scope, and when the range is a day drill
   * or custom window (those pass no live sessions at all).
   *
   * Cost only: the token tiles read the per-turn ledger, which is written at
   * index time rather than live, so there is no token overlay to correct.
   */
  liveLedgerBaseline: { costUsd: number };
  /**
   * Oldest timestamp in the per-turn ledger across the scoped projects, or
   * null when no project has turn rows.
   *
   * The token and cost ledgers do not start at the same time. `usage_history`
   * reaches back to the install's first session; per-turn capture shipped
   * later, and the CLI prunes the transcripts that would let us backfill it.
   * So when `rangeStartMs` is earlier than this, the token figures cover a
   * genuinely shorter span than the cost beside them, and the UI says so
   * rather than letting a June-onward number read as a March-onward one.
   */
  earliestTurnMs: number | null;
  /** Present only for scope.kind === 'all'. */
  perProject?: ProjectUsageSummary[];
  /** Projects whose DB could not be read and were skipped (app-wide scope). A
   *  project with no DB file is not listed: it has no usage to read. */
  skippedProjects?: Array<{ projectId: string; projectName: string }>;
  /**
   * The retrieval worker, which runs every usage read, could not answer, so the
   * read stopped at the first project that hit it and every figure here is
   * incomplete. Set in both scopes. The dashboard keeps the figures it already
   * shows and the MCP tool answers with an error, so neither reports these.
   */
  indexRestarting?: true;
  /**
   * Headless calls Kangentic made on the user's behalf in the range (Condition
   * checks, workflow step checks, task summaries, task titles, terminal names),
   * from `background_calls`. Kept apart from every session figure above and
   * never added to `kpis`. Optional: a payload from an older build has none.
   */
  background?: BackgroundUsage;
  /**
   * What the tasks' Design agents spent in the range (#1453). Unlike
   * `background`, this is already inside `kpis` and every breakdown: it says
   * how much of them was Design agents. Optional: a payload from an older build
   * has none.
   */
  designAgents?: DesignAgentUsage;
}

/** The sums the Design agents card shows. */
export interface DesignAgentUsageTotals {
  costUsd: number;
  toolCallCount: number;
  /** From the turn ledger, main thread only, as the Tokens tile counts them. */
  inputTokens: number;
  outputTokens: number;
  /** Design agent sessions in the range; a resumed conversation is one per session. */
  sessionCount: number;
}

/** Design agent sessions on one agent, base model and effort (a lane segment and legend entry). */
export interface DesignAgentModelEffortUsage extends DesignAgentUsageTotals {
  agent: string | null;
  /** The base model id (a context-window suffix dropped), or null when none was reported. */
  modelId: string | null;
  modelDisplayName: string | null;
  /** Null is the CLI's own level. */
  effort: string | null;
}

export interface DesignAgentUsage {
  totals: DesignAgentUsageTotals;
  /** Most cost first. */
  byModelEffort: DesignAgentModelEffortUsage[];
}

/** One agent and model a set of background calls ran on, with how many. */
export interface BackgroundModelCount {
  agent: string;
  /** The model the CLI reported, else the one asked for, else null (the agent's default). */
  modelId: string | null;
  calls: number;
}

/** The sums the Background card and its history rows show. */
export interface BackgroundCallTotals {
  calls: number;
  /** Calls whose CLI run did not succeed (failed or timed out); still paid for. */
  failedCalls: number;
  /** Calls whose agent reported usage; the token sums cover only these. */
  reportedCalls: number;
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  /** Summed cost, or null when no call in the set reported one. */
  costUsd: number | null;
  durationMs: number;
}

/** One job's calls across the range (a Background card band and legend entry). */
export interface BackgroundJobUsage extends BackgroundCallTotals {
  job: BackgroundCallJob;
  /** Most calls first. */
  models: BackgroundModelCount[];
}

/** One job's calls on one local day (a history row). */
export interface BackgroundDayUsage extends BackgroundCallTotals {
  /** Local midnight of the day (epoch ms). */
  dayStartMs: number;
  job: BackgroundCallJob;
  /** Most calls first. */
  models: BackgroundModelCount[];
}

export interface BackgroundUsage {
  totals: BackgroundCallTotals;
  /** Every job, in `BACKGROUND_CALL_JOBS` order, a job with no calls at zero. */
  byJob: BackgroundJobUsage[];
  /** Days with calls, newest first, jobs in `BACKGROUND_CALL_JOBS` order within a day. */
  byDay: BackgroundDayUsage[];
}

// === Session Display State (discriminated union for UI) ===

export type SessionDisplayState =
  | { kind: 'none' }
  | { kind: 'preparing'; label: string }
  | { kind: 'initializing'; label: string }
  | { kind: 'queued' }
  | { kind: 'running'; activity: ActivityState; usage: SessionUsage | null }
  | { kind: 'suspended'; startBlockedReason?: StartBlockedReason; suspendedBy?: SuspendedBy }
  | { kind: 'exited'; exitCode: number; startBlockedReason?: StartBlockedReason };

// === Bottom Panel Constants ===

/** Sentinel value for the Activity tab in the bottom panel. */
export const ACTIVITY_TAB = '__all__';

// === Git Diff Types ===

export type GitDiffStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'U';

export interface GitDiffFileEntry {
  path: string;
  status: GitDiffStatus;
  insertions: number;
  deletions: number;
  oldPath?: string;
  binary: boolean;
}

export interface GitPendingChangesInput {
  /** Path to check - worktree path or project path */
  checkPath: string;
  /**
   * The task being moved. On an SSH host its folder can be another installation's task's, whose files are
   * not at risk from the move.
   */
  taskId?: string;
  /**
   * Whether commits on no remote count (the project's git autoCleanup). A Done
   * move keeps the branch, so with it off they do not ask. A move to To Do can
   * delete the branch, so it leaves this out. Defaults to true.
   */
  autoCleanup?: boolean;
  /** Linked PR number, used to detect a squash-merge that patch-id cannot see. */
  prNumber?: number | null;
  /** Last-known linked PR state; a stored 'merged' avoids a fresh `gh` lookup. */
  prState?: PRState | null;
  /** Linked PR URL. A PR in another repository is never looked up by number here. */
  prUrl?: string | null;
  /**
   * The linked PR's head commits (`pr_head_sha`, `pr_head_local_sha`). A push to a
   * fork moves no remote-tracking ref, so these say which commits are already pushed.
   */
  prHeadShas?: readonly string[] | null;
}

export interface GitPendingChangesResult {
  hasPendingChanges: boolean;
  uncommittedFileCount: number;
  /**
   * Commits that exist only on this local branch: not pushed, not merged by
   * content, not in a merged PR. Zero when the request's `autoCleanup` is false.
   */
  unpushedCommitCount: number;
  /**
   * The worktree's live HEAD branch, or null on a detached HEAD or probe
   * failure. Agents rename branches inside the worktree, so this is preferred
   * over the stored `task.branch_name` when naming the branch in the UI.
   */
  currentBranch: string | null;
}

/**
 * Lightweight, local-only branch context for the Changes panel header. Distinct
 * from the expensive {@link GitPendingChangesInput} probe (which fetches all
 * remotes and does a `gh` PR lookup); this stays cheap so it can run on every
 * panel open, fs.watch fire, and manual refresh.
 */
export interface GitBranchSummaryInput {
  worktreePath?: string;
  projectPath: string;
  baseBranch: string;
  /**
   * When true, the HANDLER refreshes remote-tracking refs first (via the
   * throttled, 5s-budget, never-rejecting fetchAllRemotesIfStale) so `behind`
   * reflects the actual remote rather than the last time anyone fetched.
   * getBranchSummary itself stays fetch-free; the Changes panel opts in from
   * its mount effect only, and fs.watch refires never pass it.
   */
  refreshRemote?: boolean;
}

/** Tip commit of the worktree's HEAD, for the header's last-commit line. */
export interface GitLastCommit {
  /** Abbreviated commit hash (`git log --format=%h`). */
  hash: string;
  /** Commit subject (first line of the message). */
  subject: string;
  /** Committer date as a strict ISO 8601 string; the renderer formats it. */
  timestamp: string;
}

export interface GitBranchSummaryResult {
  /** Live HEAD branch, or null on a detached HEAD or probe failure. */
  currentBranch: string | null;
  /** Commits reachable from HEAD but not the base branch (this branch's work). */
  ahead: number;
  /** Commits reachable from the base branch but not HEAD (this branch is behind). */
  behind: number;
  /**
   * HEAD's content is already in the base (a squash-merged branch, or one with
   * the base merged back in), so its `ahead` commits carry no change and the
   * header draws no up count (`src/main/git/branch-adds-nothing.ts`).
   */
  addsNothing: boolean;
  /** The HEAD tip commit, or null on an unborn branch / probe failure. */
  lastCommit: GitLastCommit | null;
}

/** Input for `git:worktreeHead`: the checkout whose live HEAD to read. */
export interface GitWorktreeHeadInput {
  path: string;
}

/**
 * A checkout's live HEAD. Two rev-parse calls, no fetch, no rev-list. `branch`
 * is null on a detached HEAD or a git error; `sha` is null only on a git
 * error, so the pair tells "detached" from "unknown". The Command Terminal's
 * branch pill is re-derived from this, since the terminal shares the main
 * checkout's HEAD with the user's own git usage and every other terminal.
 */
export interface GitWorktreeHeadResult {
  branch: string | null;
  sha: string | null;
}

/**
 * Input for the commit-graph reader that powers the task-detail Graph pane.
 * Local-only and cheap (no fetch / `gh` lookup), mirroring {@link
 * GitBranchSummaryInput}: it runs on every pane open and fs.watch fire.
 */
export interface GitCommitGraphInput {
  worktreePath?: string;
  projectPath: string;
  baseBranch: string;
  /** Hard cap on commits returned (defaults to 200). Older history is truncated. */
  maxCommits?: number;
  /** Base-branch ancestors below the merge-base to include for context (defaults to 5). */
  baseContextCount?: number;
}

/** One commit node in the graph, with the parent links that form the DAG edges. */
export interface GitCommitGraphCommit {
  /** Full 40-char commit hash (`git log --format=%H`). */
  hash: string;
  /** Abbreviated commit hash (`%h`). */
  shortHash: string;
  /** Full parent hashes (`%P`); empty for a root commit, 2+ for a merge. */
  parents: string[];
  /** Author name (`%an`). */
  authorName: string;
  /** Author date as a strict ISO 8601 string (`%aI`); the renderer formats it. */
  authorTimestamp: string;
  /** Commit subject, first line only (`%s`). */
  subject: string;
  /**
   * The commit's page on the repository's web host (GitHub, Azure DevOps), or
   * null when no connector owns the remote or the commit is not on it yet.
   * Absent where nothing looked it up.
   */
  webUrl?: string | null;
}

/**
 * Commit-graph result: topologically-ordered commits (newest first) plus the
 * resolved anchor SHAs the renderer uses to mark the tip, base ref, and fork
 * point. Fails SAFE: any git error yields an all-empty/null result so the pane
 * simply shows an empty state rather than surfacing an error.
 */
export interface GitCommitGraphResult {
  commits: GitCommitGraphCommit[];
  /** HEAD commit (full hash), or null on probe failure / unborn branch. */
  tipHash: string | null;
  /** Resolved base ref commit (origin/<base> or <base>), or null if unresolved. */
  baseHash: string | null;
  /** merge-base(base, HEAD) - the fork point, or null if unresolved. */
  mergeBaseHash: string | null;
  /** Live HEAD branch, or null on a detached HEAD. */
  currentBranch: string | null;
  /** True when history exceeded `maxCommits` and the tail was dropped. */
  truncated: boolean;
  /**
   * The web host a commit's `webUrl` opens ("GitHub", "Azure DevOps"), named by
   * the connector that owns the remote. Null or absent when none does.
   */
  webProviderName?: string | null;
}

/**
 * A fixed span of history to diff, as full commit hashes: everything `head`
 * has that `base` does not (`git diff base head`). A completed task's whole
 * change, read from commits alone, so it needs no checkout. `base` may be the
 * empty tree when the span starts at a root commit.
 */
export interface GitDiffRange {
  base: string;
  head: string;
}

/**
 * Why a completed task's Changes tab has nothing to show:
 * - `no-commits`: the task made none that can be found.
 * - `indexing-off`: Knowledge Graph indexing is off, so no commits are linked,
 *   and the task's branch did not give a range either.
 * - `not-in-clone`: commits are linked, but none exists in this clone.
 */
export type GitTaskChangesEmptyReason = 'no-commits' | 'indexing-off' | 'not-in-clone';

/** One changed file of a completed task. */
export interface GitTaskChangesFile extends GitDiffFileEntry {
  /**
   * With no whole-task range, the files are the union of the commits' own
   * diffs: this names the newest commit that touched the file, which a click
   * on it opens. Absent when a range was diffed.
   */
  newestCommitSha?: string;
}

/** Input for `git:taskChanges`: a completed task, by its project. */
export interface GitTaskChangesInput {
  projectId: string;
  taskId: string;
}

/**
 * What a completed task changed, read from git alone (no checkout needed),
 * for its Changes tab, its Summary's Files card and its header strip.
 *
 * `range` is the task's whole change when one span of history holds it: its
 * branch, when it never merged, or the run of its linked commits on the base,
 * when they landed one after another. With no range the commits are listed on
 * their own, and `files` is the union of their diffs.
 */
export interface GitTaskChangesResult {
  range: GitDiffRange | null;
  /** The task's commits, newest first, at most 300; each may carry `webUrl`. */
  commits: GitCommitGraphCommit[];
  /** True when the task had more commits than the cap, so `commits` was cut. */
  truncated: boolean;
  /** Biggest change (insertions plus deletions) first. */
  files: GitTaskChangesFile[];
  /** The range's totals; null with no range (the union double counts nothing, but is no single diff). */
  totals: { insertions: number; deletions: number; filesChanged: number } | null;
  /** Set exactly when there are no commits to show. */
  emptyReason: GitTaskChangesEmptyReason | null;
  /** The task's branch, for the panel's top bar; null once it is forgotten. */
  branchName: string | null;
  /** The base the task was compared against. */
  baseBranch: string;
  /** The repository every read of this result runs in. */
  projectPath: string;
  /** Who a commit's `webUrl` opens ("GitHub"), or null when nobody does. */
  webProviderName: string | null;
}

/**
 * Which set of changes the Changes panel diffs:
 * - `working`: uncommitted working-tree edits (`git diff`, working vs index) -
 *   the small active subset you are editing right now.
 * - `staged`: changes added to the index (`git diff --staged`, index vs HEAD).
 * - `branch`: everything this branch accumulated vs its base (working tree vs the
 *   merge-base of base..HEAD) - the full PR. The original review behavior; the
 *   live default the panel opens with is the global `diffDefaultScope` setting.
 */
export type GitDiffScope = 'working' | 'staged' | 'branch';

/**
 * The two lists the Changes panel's Working view shows: Staged Changes (the
 * `staged` scope, index vs HEAD) above Changes (the `working` scope, worktree
 * vs index). A file with edits in both shows in both.
 */
export type ChangesFileGroup = 'staged' | 'changes';

export interface GitDiffFilesInput {
  worktreePath?: string;
  projectPath: string;
  baseBranch: string;
  /** Defaults to 'branch' (the full branch-vs-base diff) when omitted. */
  scope?: GitDiffScope;
  /**
   * When set, diff this single commit (`<commitOid>^..<commitOid>`) instead of
   * `scope` - the history browser's commit-detail selection. Overrides `scope`.
   */
  commitOid?: string;
  /**
   * When set (and no `commitOid`), diff this fixed span of history instead of
   * `scope`: a completed task's whole change. Read from commits only, never
   * the working tree.
   */
  range?: GitDiffRange;
}

export interface GitDiffFilesResult {
  files: GitDiffFileEntry[];
  totalInsertions: number;
  totalDeletions: number;
}

export interface GitFileContentInput {
  worktreePath?: string;
  projectPath: string;
  baseBranch: string;
  filePath: string;
  status: GitDiffStatus;
  oldPath?: string;
  /** Must match the scope the file list was fetched with. Defaults to 'branch'. */
  scope?: GitDiffScope;
  /** Must match the `commitOid` the file list was fetched with, if any. */
  commitOid?: string;
  /** Must match the `range` the file list was fetched with, if any. */
  range?: GitDiffRange;
}

export interface GitFileContentResult {
  original: string;
  modified: string;
  language: string;
}

/**
 * Input for `git:fileImage`: the file and scope of {@link GitFileContentInput},
 * plus the fingerprints of the sides the caller already holds for that same
 * file and scope. A side whose fingerprint still matches comes back
 * `unchanged`, so a diff refresh does not resend megabytes of identical bytes.
 */
export interface GitFileImageInput extends GitFileContentInput {
  knownFingerprints?: { original?: string; modified?: string };
}

/**
 * One side of an image file as main read it for the Changes panel. `size` is
 * the file's byte length. Bytes travel only under `IMAGE_PREVIEW_MAX_BYTES`
 * (`src/shared/git/image-preview.ts`); a larger side reports its size alone.
 * `fingerprint` names the bytes without carrying them: the blob id for a side
 * read from git, the size and modified time for a working-tree file. A
 * working-tree file read just after a write gets a fingerprint marked racy,
 * which never matches, so the next refresh reads it again (see
 * RECENT_WRITE_WINDOW_MS in diff-service.ts). Callers treat it as opaque.
 * `unchanged` answers a side whose fingerprint matched the caller's, and the
 * caller keeps the side it already has.
 */
export type GitImageSide =
  | { kind: 'bytes'; size: number; bytes: Uint8Array; fingerprint: string }
  | { kind: 'too-large'; size: number; fingerprint: string }
  | { kind: 'lfs-pointer'; size: number; fingerprint: string }
  | { kind: 'unchanged'; fingerprint: string }
  | { kind: 'unreadable' };

/**
 * Both sides of a changed image, read with the same per-scope revision logic
 * as {@link GitFileContentResult}. A side is `null` when the status has no
 * such side: Added and Untracked have no original, Deleted has no modified.
 * Kept off `GitFileContentResult` on purpose: the mobile bridge forwards that
 * shape to the phone as JSON, where bytes would not survive.
 */
export interface GitImageContentResult {
  original: GitImageSide | null;
  modified: GitImageSide | null;
}

/**
 * Input for the per-file history reader (commits touching a single file, via
 * `git log --follow`). Local-only and fail-safe, mirroring {@link GitCommitGraphInput}.
 */
export interface GitFileHistoryInput {
  worktreePath?: string;
  projectPath: string;
  filePath: string;
  /** Hard cap on commits returned (defaults to 100). */
  maxCommits?: number;
}

/** One commit touching a file, newest first. */
export interface GitFileHistoryCommit {
  hash: string;
  shortHash: string;
  authorName: string;
  authorTimestamp: string;
  subject: string;
}

export interface GitFileHistoryResult {
  commits: GitFileHistoryCommit[];
}

/** Input for the per-line blame reader (`git blame --line-porcelain`). */
export interface GitBlameInput {
  worktreePath?: string;
  projectPath: string;
  filePath: string;
}

/** Blame info for one line (1-indexed) of a file's current content. */
export interface GitBlameLine {
  line: number;
  hash: string;
  shortHash: string;
  author: string;
  /** Author date as a strict ISO 8601 string; empty for an uncommitted line. */
  date: string;
}

export interface GitBlameResult {
  lines: GitBlameLine[];
}

// === Configuration ===

export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions' | 'auto';

export interface AgentPermissionEntry {
  mode: PermissionMode;
  label: string;
}

/** Default agent identifier - matches the DB schema default for new projects. */
export const DEFAULT_AGENT = 'claude';

/** Default permission mode - used as fallback when agent list hasn't loaded or agent not found. */
export const DEFAULT_PERMISSION: PermissionMode = 'acceptEdits';

/** Default permission modes - used as fallback when agent list hasn't loaded yet. */
export const DEFAULT_PERMISSIONS: AgentPermissionEntry[] = [
  { mode: 'plan', label: 'Plan (Read-Only)' },
  { mode: 'dontAsk', label: "Don't Ask (Deny Unless Allowed)" },
  { mode: 'default', label: 'Default (Allowlist)' },
  { mode: 'acceptEdits', label: 'Accept Edits' },
  { mode: 'auto', label: 'Auto (Classifier)' },
  { mode: 'bypassPermissions', label: 'Bypass (Unsafe)' },
];

/**
 * Get label for a mode from a permissions list. Takes any string, since a stored
 * mode can predate the list or belong to another agent. A mode the list lacks
 * reads as its general name (a column set to "Approve for me" whose Codex was
 * since replaced by one without it), and an unknown one reads back as itself.
 */
export function getPermissionLabel(permissions: AgentPermissionEntry[], mode: string): string {
  return permissions.find((entry) => entry.mode === mode)?.label
    ?? DEFAULT_PERMISSIONS.find((entry) => entry.mode === mode)?.label
    ?? mode;
}

/** Resolve the default permission mode for an agent from the detection list. */
export function getAgentDefaultPermission(agentList: AgentDetectionInfo[], agentName: string): PermissionMode {
  return agentList.find((agent) => agent.name === agentName)?.defaultPermission ?? DEFAULT_PERMISSION;
}

/**
 * Resolve permission mode when switching agents.
 * Preserves the current mode if the new agent supports it; otherwise falls back
 * to the new agent's recommended default.
 */
export function resolvePermissionForAgent(agentList: AgentDetectionInfo[], agentName: string, currentMode: PermissionMode): PermissionMode {
  const agentInfo = agentList.find((agent) => agent.name === agentName);
  if (!agentInfo) return DEFAULT_PERMISSION;
  if (agentInfo.permissions.some((entry) => entry.mode === currentMode)) return currentMode;
  return agentInfo.defaultPermission;
}

/**
 * `dark` and `light` are the neutral defaults (labelled Graphite and Paper); their ids
 * predate the names and live in every config file, so they stay. `rust` and `clay` are
 * the product pair.
 */
export type ThemeMode = 'dark' | 'light'
  | 'rust' | 'clay'
  | 'moon' | 'forest' | 'ocean' | 'ember'
  | 'sand' | 'mint' | 'sky' | 'peach';

/** Background colors for BrowserWindow (prevents flash on launch). */
export const THEME_BACKGROUNDS: Record<ThemeMode, string> = {
  dark: '#18181b', light: '#f5f5f4',
  rust: '#2d2017', clay: '#f6f1e8',
  moon: '#1a1d2e', forest: '#1a2318', ocean: '#0f1923', ember: '#1f1a17',
  sand: '#f5f0e8', mint: '#eef5f0', sky: '#edf3f8', peach: '#f8f0ec',
};

/** Per-theme foreground color (mirrors index.css's `--kng-fg-secondary`,
 *  renderer-only need so not read live from CSS). Used by the Terminal settings
 *  tab's Colors section to offer "match my current app theme" as a terminal color preset:
 *  the terminal's foreground/cursor default (#e4e4e7) is byte-identical to
 *  the dark theme's value here, since that is literally where it came from
 *  before the terminal had its own fixed color scheme. */
export const THEME_FOREGROUNDS: Record<ThemeMode, string> = {
  dark: '#e4e4e7', light: '#292524',
  rust: '#ded4c8', clay: '#332e27',
  moon: '#c6c8d0', forest: '#c6cac4', ocean: '#c0c6ce', ember: '#ccc8c4',
  sand: '#3d3228', mint: '#1e3028', sky: '#1a2a3a', peach: '#3a2520',
};

/**
 * Whether each theme is light or dark underneath. `Record<ThemeMode, ...>`, so tsc
 * refuses a new theme that does not answer the question.
 *
 * This exists because the answer used to be read off NAMED_THEMES, which at the time
 * listed only the NAMED themes: `dark` and `light` were hardcoded in the settings
 * dropdown and not in it. `DiffViewer` resolved Monaco's theme with a `?? 'dark'`
 * fallback for an unlisted id, so the shipped Light theme rendered a BLACK diff pane
 * inside an otherwise light app, and any future theme would have inherited the same
 * trap by omission. NAMED_THEMES is total now, but only a test holds it there; a
 * total record cannot be omitted from, so this stays the light-or-dark source.
 */
export const THEME_BASES: Record<ThemeMode, 'dark' | 'light'> = {
  dark: 'dark', light: 'light',
  rust: 'dark', clay: 'light',
  moon: 'dark', forest: 'dark', ocean: 'dark', ember: 'dark',
  sand: 'light', mint: 'light', sky: 'light', peach: 'light',
};

/** The three keys the theme resolves from; a `Pick` so main can pass a parsed config file. */
export type ThemeChoice = Pick<AppConfig, 'theme' | 'themeFollowsSystem' | 'themeLight' | 'themeDark'>;

/**
 * The theme the app paints, given the OS appearance. With `themeFollowsSystem` off it
 * is the hand-picked `theme`; on, it is the pair member for the system's side. Shared
 * by the renderer (the html class, the diff pane, the terminal's theme-match preset)
 * and by main (the launch background), so the two cannot disagree on what "following
 * the system" means. Guards against a pair member of the wrong base, which an edited
 * config file can carry: a light theme in the dark slot falls back to the default pair.
 */
export function resolveTheme(choice: ThemeChoice, systemPrefersDark: boolean): ThemeMode {
  if (!choice.themeFollowsSystem) return choice.theme;
  if (systemPrefersDark) return THEME_BASES[choice.themeDark] === 'dark' ? choice.themeDark : 'dark';
  return THEME_BASES[choice.themeLight] === 'light' ? choice.themeLight : 'light';
}

/**
 * The Theme tab's picker list: one tile per theme, in the order the grid shows them.
 * The light-or-dark question is answered by THEME_BASES above, not by position here;
 * the grid groups by THEME_BASES and only keeps this order within each group. A theme
 * missing from this list has no tile, so `theme-registry-parity.test.ts` requires the
 * list to name every `ThemeMode` exactly once.
 *
 * Within a base the default comes first, then the product theme, then the palettes
 * picked for taste. Every label is one word for what the swatch shows, like the
 * eight palettes always were: the two defaults used to be "Dark" and "Light", which
 * under a grid grouped by base said nothing twice, and the product pair used to be
 * "Kangentic Dark" / "Kangentic Light", which inside Kangentic's own settings read as
 * "Default". Those two were renamed id and all (`rust`, `clay`) before any release
 * carried them; `dark` and `light` keep their ids because every config file has them.
 *
 * `group: 'kangentic'` marks the product pair, which the grid draws with the brand
 * mark so the pair reads as the product's own without a group of its own or a shared
 * name. It ships as a light/dark PAIR rather than one theme because a lone product
 * theme reads as if it follows your light/dark preference. It does not, and a
 * dark-mode user picking the product's own theme would get a bright app.
 */
export const NAMED_THEMES: { id: ThemeMode; label: string; group?: 'kangentic' }[] = [
  { id: 'dark', label: 'Graphite' },
  { id: 'rust', label: 'Rust', group: 'kangentic' },
  { id: 'moon', label: 'Moon' },
  { id: 'forest', label: 'Forest' },
  { id: 'ocean', label: 'Ocean' },
  { id: 'ember', label: 'Ember' },
  { id: 'light', label: 'Paper' },
  { id: 'clay', label: 'Clay', group: 'kangentic' },
  { id: 'sand', label: 'Sand' },
  { id: 'mint', label: 'Mint' },
  { id: 'sky', label: 'Sky' },
  { id: 'peach', label: 'Peach' },
];

/** Custom terminal color overrides, editable in the Terminal settings tab's
 *  Colors section. Any
 *  slot left unset falls back to the built-in default (see
 *  TERMINAL_DEFAULT_COLORS in useTerminal.ts, renderer-only since only xterm
 *  rendering needs the concrete hex values). Deliberately just these three:
 *  the 16-color ANSI palette (used by shell tools like `git diff`/`ls
 *  --color`) is a fixed built-in scheme, not exposed for per-color editing -
 *  most users want to set their overall look, not tune individual ANSI
 *  slots. `cursorAccent` and `selectionBackground` are also NOT here:
 *  cursorAccent always tracks whatever `background` resolves to (so the
 *  glyph under a block cursor stays legible), and selectionBackground is a
 *  fixed app accent, not a terminal color a user would pick independently.
 *  A dictionary-style field (CONFIG_DICTIONARY_PATHS in config-manager.ts):
 *  saved wholesale so resetting a slot (deleting its key) actually takes
 *  effect. Global-only. */
export interface TerminalColorOverrides {
  background?: string;
  foreground?: string;
  cursor?: string;
}

/** Recursively makes all properties optional. Arrays are kept whole (not element-partial). */
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends (infer U)[] ? U[] : T[P] extends object ? DeepPartial<T[P]> : T[P];
};

/** One notification event: a key shared by `desktop`, `toasts` and `sounds`. */
export type NotificationEventKey =
  | 'onAgentIdle'
  | 'onAgentCrash'
  | 'onPlanComplete'
  | 'onWorkflowComplete'
  | 'onWorkflowStalled'
  | 'onSpawnStalled';

/** What an event sounds like: `off`, a sound we ship, the OS's own, or the user's file. */
export type NotificationSound = 'off' | 'chime' | 'rise' | 'fall' | 'tick' | 'system' | 'custom';

export interface NotificationConfig {
  /** Silences every notification on this machine until turned off. */
  muted: boolean;
  /** Show how many agents are waiting on the app icon. */
  appBadge: boolean;
  /** Each event's sound, heard when its toast or desktop notification fires. */
  sounds: Record<NotificationEventKey, NotificationSound>;
  /** The original name of each event's custom file. The copy we play is in `<configDir>/notification-sounds/`. */
  customSounds: Partial<Record<NotificationEventKey, string>>;
  desktop: {
    onAgentIdle: boolean;
    onAgentCrash: boolean;
    onPlanComplete: boolean;
    /** Every task in a workflow reached Done. */
    onWorkflowComplete: boolean;
    /** A running workflow stalled on a task: its recovery ran out, or a pause stopped it. */
    onWorkflowStalled: boolean;
    /** A task spawn has been preparing (worktree/git) longer than the stall threshold. */
    onSpawnStalled: boolean;
  };
  toasts: {
    onAgentIdle: boolean;
    onAgentCrash: boolean;
    onPlanComplete: boolean;
    /** Every task in a workflow reached Done. */
    onWorkflowComplete: boolean;
    /** A running workflow stalled on a task: its recovery ran out, or a pause stopped it. */
    onWorkflowStalled: boolean;
    /** A task spawn has been preparing (worktree/git) longer than the stall threshold. */
    onSpawnStalled: boolean;
    durationSeconds: number;
    maxCount: number;
  };
  cooldownSeconds: number;
}

/** Click-outside (light-dismiss) policy for modeless task-detail windows. `off`
 *  disables it; `single` closes a lone window in any state (the peek case), and so
 *  does nothing at all once a second window is open; `focused` closes the focused
 *  window in any state, whether one or five are open (the default); `all` closes
 *  every window. */
export type WindowLightDismiss = 'off' | 'single' | 'focused' | 'all';

/** The board's Column width setting. `fill` shares the window's width between
 *  the columns; the other three stop at a width. */
export type ColumnWidth = 'narrow' | 'default' | 'wide' | 'fill';

/** The "Click opens links in" setting: the system's default browser, or the
 *  Kangentic browser beside a task's terminal. */
export type LinkClickTarget = 'default' | 'kangentic';

/** What a move to Done does with the task's local artifacts (#1370). */
export type ArtifactsOnDone = 'keep' | 'delete';

/** Settings > Artifacts. Global: it is a choice about this computer's disk, not a project's. */
export interface ArtifactsConfig {
  /**
   * Keep the task's local artifacts on a move to Done, or delete them. Absent reads as `keep`.
   * Optional so a settings write can name only `designAgent` (`DeepPartial` stops at an
   * optional object).
   */
  onDone?: ArtifactsOnDone;
  /**
   * The Design agent: with an agent chosen, the Artifacts view's notes and messages go to a
   * session of it in the task's worktree, run in the background, its terminal in the view's
   * drawer, and the task's own agent keeps coding. Unset, the task's own agent designs. Read through
   * `designAgentChoice` (`src/shared/artifacts/design-agent-choice.ts`).
   */
  designAgent?: DesignAgentConfig;
  /**
   * The Artifacts view's agent drawer height in px, set by dragging its top edge. One
   * value for every task. Unset is the default (`AGENT_DRAWER_DEFAULT_HEIGHT`, 280).
   */
  drawerHeight?: number | null;
  /**
   * The owner's changes to the design guide: how an agent lays out and draws what it saves to the
   * Artifacts view. Each goes on top of the default (`DEFAULT_DESIGN_GUIDE_RULES`), never in place
   * of the whole of it, so a later default still reaches an owner who changed one rule. Read
   * through `designGuideInEffect` and written only by `src/main/artifacts/design-guide-store.ts`.
   */
  designGuideChanges?: DesignGuideChange[];
}

/** One rule of the design guide the owner changed, by hand or through an agent acting on their note (#1510). */
export interface DesignGuideChange {
  /** The key of the default rule it changes, or an id of its own for a rule the owner added. */
  id: string;
  /** When it was made (UTC ISO 8601), or null for one read out of a guide saved before times were kept. */
  at: string | null;
  /** The rule as the owner has it, or null for a default rule they dropped. */
  text: string | null;
  /** The id of the rule ahead of it, which places an added rule. Null at the guide's start. */
  after: string | null;
}

/** A save of the design guide from Settings: the changes it was opened with, and what the owner left them as. */
export interface DesignGuideEdit {
  opened: DesignGuideChange[];
  changes: DesignGuideChange[];
}

/** An agent changed the design guide (`artifacts:designGuideChanged`). */
export interface DesignGuideChangedEvent {
  /** What it says, in the agent's few words. */
  summary: string;
  /** The task whose agent changed it, whose own window says so too. Absent for a Command Terminal's change. */
  taskId?: string;
}

/** Settings > Artifacts > Design agent. Every field optional: an absent one is unset. */
export interface DesignAgentConfig {
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  /** Null or absent runs it at `DESIGN_AGENT_DEFAULT_PERMISSION` where the agent offers that mode. */
  permissionMode?: PermissionMode | null;
}

// === Dictation (voice-to-text) ===

/** Concrete transcription engine ids. `stub` is the no-ML test engine. */
export type DictationEngineId = 'stub' | 'sherpa-onnx' | 'whisper-cpp' | 'remote-openai' | 'hybrid' | 'chunked-offline';

/** User-facing engine selection. Only `remote` changes the engine: it maps to
 *  the `remote-openai` engine for the final pass. Every other value, `auto`
 *  included, runs the on-device hybrid tiered by detected hardware, because
 *  `selectEngine` (`engine-selection.ts`) checks for `remote` alone. */
export type DictationEngineMode = 'auto' | 'sherpa-onnx' | 'whisper-cpp' | 'hybrid' | 'remote';

/** Coarse hardware tier driving the auto engine/model choice. */
export type DictationEngineTier = 'remote' | 'streaming-tiny' | 'accurate-base';

/** Static description of an engine, surfaced to the settings panel. */
export interface DictationEngineInfo {
  id: DictationEngineId;
  displayName: string;
  /** Emits revising partials live (transducer) vs. a single final pass. */
  streaming: boolean;
  /** Produces punctuation + casing natively (whisper / remote). */
  punctuation: boolean;
  /** SPDX-ish license string for the engine code (not the model weights). */
  license: string;
  requiresModelDownload: boolean;
}

/** Best-effort detected hardware used for engine/model auto-selection. */
export interface DictationHardwareProfile {
  /** CPU brand string, e.g. "AMD Ryzen 9 9950X3D 16-Core Processor". */
  cpuModel: string;
  /** Logical processors (threads). */
  cpuCores: number;
  totalRamGb: number;
  hasAvx2: boolean;
  /** Acceleration backend our engines can use. `none` = CPU only (which still
   *  covers a present-but-unaccelerated adapter like AMD/Intel in v1);
   *  `unknown` = detection failed. The human-readable adapter is in
   *  `gpuDescription`. */
  gpu: 'none' | 'cuda' | 'metal' | 'unknown';
  /** Human-readable detected GPU vendor for display (e.g. "NVIDIA (CUDA)"). */
  gpuDescription?: string;
  platform: NodeJS.Platform;
  arch: string;
}

/** Remote OpenAI-compatible `/v1/audio/transcriptions` backend config. All
 *  fields are optional because the user fills them in incrementally in
 *  settings; the remote engine validates that `url` is present before use. */
export interface DictationRemoteEndpoint {
  url?: string;
  apiKey?: string;
  model?: string;
}

/** Payload for `dictation.start` (renderer passes the current global config). */
export interface DictationStartOptions {
  engineMode: DictationEngineMode;
  /** The preset or `custom`; main resolves a preset's models itself
   *  (`src/shared/dictation/dictation-presets.ts`). Absent = derived from the ids. */
  mode?: DictationMode;
  /** The FINAL (accurate) model id in Custom, or null/undefined for the machine's
   *  default preset, or `'none'` for no post-processing pass. */
  modelId?: string | null;
  /** The LIVE (preview) model id in Custom: null/undefined = the Light preset's,
   *  an offline model id = chunked live, `'none'` = no live preview. */
  liveModelId?: string | null;
  language: string;
}

/** Result of `dictation.start`. */
export interface DictationStartResult {
  dictationSessionId: string;
  engineId: DictationEngineId;
  modelId: string | null;
  needsDownload: boolean;
  /** True when the live model writes all caps (the Zipformer), so the committed
   *  text can be its own: with no refinement, or when a refinement falls back
   *  to the live text. The renderer then sentence-cases a final in that
   *  all-caps shape. With any other live model a final is typed as written. */
  sentenceCaseFinal: boolean;
}

/** `dictation.start` declined because another window's dictation is still
 *  recording or sending. Each window runs its own push-to-talk, and one engine
 *  serves them all, so a press in one window waits for the other's hold to end. */
export interface DictationStartRefusal {
  refused: 'other-window';
}

/** What `dictation.start` answers: a started session, or a refusal. */
export type DictationStartOutcome = DictationStartResult | DictationStartRefusal;

/** The native engine shape a dictation model drives. The one definition: the
 *  model registry, the engines and the settings options all read it. */
export type DictationModelEngineKind =
  | 'online-transducer'
  | 'offline-whisper'
  | 'offline-nemo-transducer'
  | 'offline-moonshine'
  | 'offline-cohere-transcribe';

/** A transcription model's accuracy, as main's registry names it. The Dictation tab shows it in the session language. */
export type DictationAccuracyLabel = 'Best accuracy' | 'High accuracy' | 'Good accuracy' | 'Fair accuracy' | 'Basic accuracy';

/** A user-selectable transcription model (for the settings model dropdown). */
export interface DictationModelOption {
  id: string;
  displayName: string;
  sizeMb: number;
  engineKind: DictationModelEngineKind;
  /** Spoken languages this model can transcribe (Whisper / BCP-47 codes). The
   *  Language dropdown shows the intersection of the selected models' sets. */
  languages: string[];
  /** Higher is more accurate; the dropdowns sort on it. */
  accuracyRank: number;
  /** "Best accuracy" through "Basic accuracy", shown after the name. */
  accuracyLabel: DictationAccuracyLabel;
  license: ModelLicenseId;
}

/** Hardware + engine snapshot for the settings panel (`dictation.getInfo`). */
export interface DictationInfo {
  hardware: DictationHardwareProfile;
  tier: DictationEngineTier;
  selectedEngineId: DictationEngineId;
  engines: DictationEngineInfo[];
  installedModels: string[];
  /** The model the selected engine will load, or null (remote/no model). */
  selectedModelId: string | null;
  /** Approximate download size of the selected model in MB, or null. */
  selectedModelSizeMb: number | null;
  /** Selectable offline models (accuracy/size trade-off) - kept as the union for
   *  any general consumer; the two-stage dropdowns use the lists below. */
  availableModels: DictationModelOption[];
  /** Live-preview model choices: the registry's live-capable models, the
   *  streaming transducers plus the offline models light enough to chunk. */
  liveModels: DictationModelOption[];
  /** Final/accurate model choices: every offline model in the registry. */
  finalModels: DictationModelOption[];
  /** The resolved live + final model ids for the current selection. */
  selectedLiveModelId: string | null;
  selectedFinalModelId: string | null;
  /** True once the `kangentic-dictation` utilityProcess worker has crashed
   *  repeatedly and the restart policy has given up for this decay window -
   *  push-to-talk has no fallback engine, so the settings panel surfaces
   *  this rather than leaving it a silent dead end. */
  workerUnavailable: boolean;
  /** How the newest crash happened (`exited with code <n>` or `failed to start`)
   *  plus the first error line, when `workerUnavailable`. */
  workerError?: string;
}

/** Progress event for an in-flight model download. `downloadedBytes` and
 *  `totalBytes` span every model the selection downloads; the `model*` pair is
 *  the one model `modelId` names, for a status line per model. */
export interface DictationModelProgress {
  modelId: string;
  status: 'downloading' | 'verifying' | 'done' | 'error';
  downloadedBytes: number;
  totalBytes: number;
  modelDownloadedBytes?: number;
  modelTotalBytes?: number;
  error?: string;
}

/** What ended a push-to-talk hold, as the `[dictation-hold]` log line names it. */
export type DictationHoldEndReason =
  /** `pointerup` of the bound button, or the bound key's `keyup`. */
  | 'released'
  /** The bound button lifted with another still down, a `pointermove`. */
  | 'lifted-with-other-button'
  /** A pointer event showed the bound button up, and no event said it lifted. */
  | 'missed-release'
  | 'pointercancel'
  /** The OS window lost focus, so no release can arrive. */
  | 'window-blur'
  /** A press while recording: the release before it was never seen. */
  | 'second-press'
  /** A press released inside the tap window. It cancelled, and went back (a Browser pane, else the page) where there was somewhere to go. */
  | 'navigation-tap'
  /** A Browser pane guest reported the button up. */
  | 'guest-up'
  /** A guest reported a press while recording. */
  | 'guest-second-press';

/** One push-to-talk press, refused press, or hold end, for the app log. Carries
 *  no spoken text. `reason`, `heldMs` and `targetKind` are null except on an end,
 *  since a press comes before its target is known. `buttons` (the pointer event's
 *  bitmask) is null for a key or a guest report. */
export interface DictationHoldTrace {
  phase: 'press' | 'end' | 'refused';
  reason: DictationHoldEndReason | null;
  heldMs: number | null;
  buttons: number | null;
  targetKind: 'terminal' | 'input' | null;
}

/** One streamed PCM frame (16 kHz mono Int16, carried as a transferable
 *  ArrayBuffer). `seq` lets the service detect dropped frames. */
export interface DictationAudioChunk {
  dictationSessionId: string;
  seq: number;
  pcm: ArrayBuffer;
}

/** Microphone permission outcome. `unavailable` covers an OS-level denial or
 *  a platform with no mic. */
export type DictationMicPermission = 'granted' | 'denied' | 'unavailable';

/** The five onboarding checklist steps, in the order they are presented. Lives here rather
 *  than beside the hook so the config store can reference it without importing a renderer
 *  hook that imports the config store back. */
export type OnboardingStepKey =
  | 'defaultsChosen'
  | 'boardShaped'
  | 'taskCreated'
  | 'draggedToAutoSpawnLane'
  | 'taskDetailOpened';

/**
 * Snapshot of the settings the onboarding checklist watches, taken on first checklist
 * OPEN (WelcomeChecklistDialog's mount effect is the only writer). Steps 1 and 2 tick when
 * live state DIFFERS from this, so a user who opens Settings or Board manager and closes it
 * again gets no checkmark - only a real change earns one.
 *
 * Note the four "defaults" a user picks do not live together: `default_agent` /
 * `default_model` / `default_effort` are columns on the project row, while
 * `permissionMode` is global config (`agent.permissionMode`). This snapshot flattens
 * both so the comparison has a single shape.
 */
export interface OnboardingBaseline {
  /** Project row `default_agent`. Always populated, so it needs a baseline to be meaningful. */
  defaultAgent: string;
  /** Project row `default_model`. Null means no project preference was set. */
  defaultModel: string | null;
  /** Project row `default_effort`. Null means no project preference was set. */
  defaultEffort: string | null;
  /** Effective `agent.permissionMode` at capture time. Always populated. */
  permissionMode: PermissionMode;
  /** Stable string encoding of the board's shape - see buildSwimlaneSignature. Not a hash: it
   *  is the lane fields joined with separators, compared only for equality. Deliberately excludes
   *  `position` (it is rewritten by any reorder, including one the user undoes). */
  swimlaneSignature: string;
}

// ============================================================================
// Agent Monitor - the cross-project aggregate view.
//
// Machine-global by nature: it spans every registered project, so nothing here
// is project-scoped. The rows are assembled in the main process
// (src/main/monitor/monitor-aggregator.ts) by joining the process-global session
// registry + activity/event caches against each owning project's DB.
// ============================================================================

/**
 * The attention bucket a row falls into. Derived ONLY via `requiresUserInteraction()`
 * / `isActive()` from `src/shared/activity-engine/activity-state.ts` - never by comparing an
 * `ActivityState` to a literal (enforced by
 * `tests/unit/activity-state-classification.test.ts`).
 */
export type MonitorStateBucket = 'needs-you' | 'working' | 'idle' | 'finished';

/**
 * How the monitor arranges its rows. `cards` reflows by container width.
 *
 * All three name a FORM, not a density - `list` was briefly "compact", which
 * described how tight it was rather than what it is, and read oddly beside two
 * options that name shapes.
 */
export type MonitorLayout = 'cards' | 'table' | 'list';
/**
 * How rows are sectioned. Always one or the other - there is no "ungrouped"
 * choice, because a segmented control sitting with nothing selected reads as
 * broken, and neither section scheme is expensive enough to want off.
 *
 * ('flat' still exists as an INTERNAL grouping mode for the table layout, which
 * cannot interleave section headers into a <table>; it is simply not a value the
 * user can select or that is ever persisted.)
 */
export type MonitorGroupBy = 'state' | 'project';
/**
 * Row order WITHIN a section. Just the two time directions.
 *
 * Attention-first ordering is not a sort option because it is structural: rows
 * are always grouped, and the Status grouping emits Idle before Active before
 * Paused. An "Idle first" sort on top of that ordered idle rows within the Idle
 * section, which is no ordering at all. (Sorting BY project was dropped for the
 * same reason - it duplicated grouping by project.)
 */
export type MonitorSort = 'longest-running' | 'recently-started';

/** One live or recently-finished agent session, resolved across projects. */
/**
 * The subset of `SessionEvent` a monitor row carries.
 *
 * The row is re-sent on every snapshot push, and the renderer reads only the detail
 * line, so the correlation ids and per-tool telemetry on the full event were pure
 * payload. Kept as a named shape rather than a bare string so the "doing now" line
 * can be formatted by event kind without widening the row again.
 */
export interface MonitorLastEvent {
  type: EventType;
  /** The rendered "doing now" line. See `SessionEvent.detail` for what it holds. */
  detail: string | null;
}

/** A monitor row's workflow: what the strip and the Workflow column draw. */
export interface MonitorRowWorkflow {
  id: string;
  title: string;
  colorSlot: number;
}

/** A monitor row's step track, the inputs `WorkflowStepTrack` draws from. */
export interface MonitorRowTrack {
  steps: WorkflowRouteStep[];
  ends: WorkflowBoardEnds | null;
  place: WorkflowTaskPlace;
}

export interface MonitorSessionRow {
  sessionId: string;
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  /**
   * The last few meaningful rendered lines of this session's terminal.
   *
   * This REPLACED the task-description excerpt the card used to show. A
   * description is the same text every time you look at it and says nothing about
   * what the agent is doing now, which is the one question this screen exists to
   * answer; it also left a Command Terminal's card blank, since a terminal has no
   * task. The peek is live, varies per session, and is the same for both kinds of
   * row. `monitor.getTaskDetail` still serves the full description on demand for
   * the detail view.
   *
   * Seeded here so a snapshot is self-consistent (and so an idle session that
   * never emits still has one), then patched in place between snapshots by the
   * MONITOR_PEEK push. Extraction rule: `src/main/pty/buffer/output-peek.ts`.
   */
  outputPeek: string[];
  /**
   * The task's description, so the card can honor a Card Preview of
   * `description` the way the board card does. Null for a Command Terminal,
   * which has no task; the card then shows the output peek in that mode. The
   * two agent-message modes read the session's trail from the session store,
   * not from this row.
   */
  description: string | null;
  /** The task's #N ticket number; null when the task row could not be resolved. */
  displayId: number | null;
  /** Swimlane (column) name the task currently sits in. Empty for a Command
   *  Terminal, which is not on the board at all. The table's Column cell and the
   *  sort read it; a card names the column through `track`'s current step. */
  columnName: string;
  /**
   * Branch a Command Terminal is working on. Null for a task agent.
   *
   * A card's strip says where the session works: a task through its step track,
   * a terminal (which has no column) through its branch, the location the
   * Command Terminal's own window header shows via its branch picker.
   *
   * Deliberately NOT populated for task agents even though a worktree-backed task
   * has a branch too. Its track is the more useful answer there.
   */
  commandTerminalBranch: string | null;
  /**
   * The task's column automations are paused, as `canTaskRunAutomations`
   * answers, so the card and the row wear the board's "Automations paused"
   * mark. Always false for a Command Terminal, which has no task.
   */
  automationsDisabled: boolean;
  /** The task's workflow, for the strip and the table's Workflow column. Null outside a workflow, for a finished workflow, and for a Command Terminal. */
  workflow: MonitorRowWorkflow | null;
  /**
   * The step track a card draws: a workflow task's route, or for any other task
   * its board's columns in order (`routeSteps` over the board). Null for a
   * Command Terminal. Plain data, so main computes it once per snapshot.
   */
  track: MonitorRowTrack | null;
  /**
   * The agent has reported its model. False while `modelDisplayName` is only the
   * spawn-time `applied_model` fallback (a raw id) or absent, which is when the
   * board card's footer says "Starting agent..." instead of a model name.
   */
  modelReported: boolean;
  /** Its shell is slow to run the agent's command (`Session.startSlow`), so the card says it is starting. */
  startSlow?: boolean;
  /** Why this row's start never reached an agent, for the card's footer. */
  startBlockedReason: StartBlockedReason | null;
  /** Who paused this row (`Session.suspendedBy`), for the card's footer. */
  suspendedBy: SuspendedBy | null;
  /** A browser is running for this task in any state (showing, hidden, parked, popped out, or offscreen), for the card's globe. */
  browserRunning: boolean;
  /** Index into the project's priority scale; 0 (the bottom entry) draws no pill. Always 0 for a Command Terminal. */
  priority: number;
  labels: string[];
  prUrl: string | null;
  prNumber: number | null;
  prState: PRState | null;
  prMergeReadiness: PRMergeReadiness | null;
  /** Adapter name captured at spawn (e.g. "claude"). Null for a pre-adapter session. */
  agentName: string | null;
  /** The agent-reported live model when available, else the model the session was
   *  spawned/resumed/switched with. Null = agent default with no live report yet. */
  modelDisplayName: string | null;
  /** Reasoning effort the session was actually spawned/resumed/switched with
   *  (`applied_effort`). Null = the agent's own default, or an agent with no
   *  effort concept. */
  effort: string | null;
  /** Permission mode the session was spawned under. Null for agents that manage
   *  autonomy in their own TUI rather than via a spawn flag. */
  permissionMode: string | null;
  startedAt: string;
  /** UTC ISO exit time from the owning project's `sessions` row; null while live. */
  exitedAt: string | null;
  status: SessionStatus;
  activity: ActivityState | null;
  activityReason: ActivityReason | null;
  /** Last telemetry event, rendered as the row's "doing now" line. */
  lastEvent: MonitorLastEvent | null;
  /** Context-window usage 0-100, or null when the window size is unknown. */
  contextPercent: number | null;
  isolated: boolean;
  /**
   * A Command Terminal (transient) session rather than a task agent.
   *
   * The monitor is the ONLY surface that can show these: they have no board card
   * because they have no task, and the Command Terminal layer only shows the
   * project you currently have open. Their `taskId` is a synthetic key, so they
   * carry no title / ticket / column / labels.
   */
  isCommandTerminal: boolean;
}

export interface MonitorSnapshot {
  rows: MonitorSessionRow[];
  /** UTC ISO stamp of when main assembled this snapshot. */
  generatedAt: string;
}

/**
 * Everything the task-detail surface needs about the PROJECT a task belongs to,
 * for a host that is not that project's board.
 *
 * Mirrors `TaskDetailHostValue`'s data half (the renderer adds the mutation
 * callbacks). On the board these values come from the board / config / project
 * stores; the Agent Monitor fetches this instead, because those stores hold the
 * open project and its rows can belong to any of them.
 */
/**
 * Where main decided a task detail should open. Mirrors `DetailDestination` in
 * src/main/task-detail/detail-owner-registry.ts, which owns the rules.
 */
/** Which surface hosts a task detail. All but `task-pop-out` can live in the main window. */
export type TaskDetailHost = 'board' | 'monitor' | 'workflows' | 'task-pop-out';

export interface TaskDetailOwner {
  webContentsId: number;
  host: TaskDetailHost;
}

export type TaskDetailDestination =
  /** The requester already holds it; its window was focused, nothing remounts. */
  | { kind: 'focused-existing'; owner: TaskDetailOwner }
  /** The requester mounts it; `closedElsewhere` names the surface that gave it up. */
  | { kind: 'open-here'; owner: TaskDetailOwner; closedElsewhere: TaskDetailOwner | null };

/**
 * A task detail open in a DIFFERENT renderer than the one receiving it.
 *
 * Carries no `webContentsId` on purpose: main has already filtered the list per
 * recipient, so every entry means "not mine". Handing the renderer ids would only
 * let a caller re-derive the comparison and get the direction backwards.
 */
export interface TaskDetailRemoteOwner {
  projectId: string;
  taskId: string;
}

export interface TaskDetailBundle {
  task: Task;
  projectId: string;
  projectName: string;
  projectPath: string;
  defaultAgent: string | null;
  /** Every board's columns, each naming its board. */
  swimlanes: Swimlane[];
  /** The project's boards, in order, so a Move to list can name them. */
  boards: Pick<ProjectBoard, 'id' | 'name'>[];
  shortcuts: (ShortcutConfig & { source: 'team' | 'local' })[];
  config: {
    labelColors: Record<string, string>;
    defaultBaseBranch: string;
    worktreesEnabled: boolean;
    /** Per-agent execution mode, so the branch hint can say a remote agent gets no local worktree. */
    agentExecution: Record<string, AgentProjectExecution>;
    browserEnabled: boolean;
  };
}

/**
 * The user's persisted monitor view. Stored as one blob on the global AppConfig and
 * shared by the in-app overlay and the detached pop-out, so "their preferred view"
 * is a single preference rather than one per host.
 */
export interface MonitorView {
  layout: MonitorLayout;
  groupBy: MonitorGroupBy;
  sort: MonitorSort;
  /**
   * Show only sessions with a live agent - the Idle and Active buckets - hiding
   * Paused and Recently finished.
   *
   * Named `liveOnly`, not `hideIdle`: it never hid the Idle bucket (those are
   * agents waiting on YOU, the last thing to hide), and "inactive" collided with
   * the Active/Idle vocabulary the rest of the view speaks.
   */
  liveOnly: boolean;
  /** Empty = every project. */
  projectFilter: string[];
  /** Empty = every state. */
  stateFilter: MonitorStateBucket[];
  textFilter: string;
}

/**
 * Why a task's own process was left running when the task ended: it has an
 * open window, it is a tmux server, other work uses it too (something under it
 * is not the task's, or other Kangentic work is connected to it), or part of it
 * runs outside the task's folders with nothing showing other work uses it. A
 * launcher kept because every child is kept takes its children's reason. See
 * `src/main/pty/process-tag/reap-plan.ts`.
 */
export type LeftoverKeptReason = 'window' | 'multiplexer' | 'shared' | 'outside';

/** One process a task left running, as the toast and the list show it. */
export interface LeftoverProcess {
  /** Report-scoped id the list's Stop button sends back; never a pid. */
  id: string;
  taskId: string;
  taskTitle: string;
  pid: number;
  /** "node (vite)": the program and, for an interpreter, its script. Never more of the command line. */
  label: string;
  /** `stopped` by the transition, `failed` to stop, or `kept` running. */
  outcome: 'stopped' | 'failed' | 'kept';
  /** Why a `kept` process was left running; null when stopping is off. */
  reason: LeftoverKeptReason | null;
  /** Where it worked: the task's worktree, or elsewhere in its project. */
  place: 'worktree' | 'project';
}

/** What one burst of terminal transitions (one Done move, a bulk delete) left running. */
export interface LeftoverProcessReport {
  id: string;
  /** False when the user turned stopping off: every process is `kept`. */
  stoppingEnabled: boolean;
  processes: LeftoverProcess[];
  /**
   * When main sent the report, UTC ISO 8601. A toast that stays up shows how
   * long ago it was, so one still on screen later does not read as current.
   */
  reportedAt: string;
}

/** `ended`: it had already exited. `failed`: it, or a process under it, is still running. */
export type LeftoverStopOutcome = 'stopped' | 'ended' | 'failed';

/**
 * The outcome of a Stop that `stop` answered `failed` because main stopped
 * waiting for the pty host, which then finished it. The row it names takes this
 * outcome in place of that `failed`.
 */
export interface LeftoverStopSettled {
  /** The `LeftoverProcess.id` the Stop named. */
  processId: string;
  outcome: LeftoverStopOutcome;
}

export interface AppConfig {
  /** The theme picked by hand. What the app paints when `themeFollowsSystem` is off. */
  theme: ThemeMode;
  /**
   * Follow the OS appearance: paint `themeDark` while the system is dark and
   * `themeLight` while it is light, ignoring `theme`. Off by default. The three keys
   * are project-scoped together with `theme` (the Theme tab), and the OS reading is
   * never written to config: the renderer resolves it live (`resolveTheme`), and main
   * resolves the launch background the same way from `nativeTheme`.
   */
  themeFollowsSystem: boolean;
  /** The theme for a light system appearance when following. Must be a light base. */
  themeLight: ThemeMode;
  /** The theme for a dark system appearance when following. Must be a dark base. */
  themeDark: ThemeMode;
  sidebarVisible: boolean;
  boardLayout: 'horizontal' | 'vertical';
  /**
   * Saved prompts from before prompts moved into the board files (#1403). Read as
   * the user's Personal prompts until the next prompt edit moves them into
   * `kangentic.local.json` and clears this key. Never written otherwise.
   */
  boardPrompts?: LegacyBoardPromptLibrary;
  cardDensity: 'compact' | 'default' | 'comfortable';
  /**
   * What a board card prints under its title: the agent's latest message alone
   * wrapped to the slot (the default), the agent's recent messages one line
   * each, or always the task description. Both agent modes fall back to the
   * description while a task has no session or its agent has not said anything
   * yet. The Agent Monitor card honors the same value.
   */
  cardPreview: 'agent-messages' | 'agent-latest-message' | 'description';
  /**
   * How wide a board column with tasks is. Narrow, Default and Wide stop at
   * that width and leave the rest of a wide window empty; Fill shares the
   * window's width between the columns. See `components/board/lane-widths.ts`.
   */
  columnWidth: ColumnWidth;
  /**
   * A column with no tasks narrows to the width of its header and opens again
   * when a task arrives. The Done column never narrows. Off by default: agents
   * and automations move cards on their own, and each move that empties or
   * fills a column would resize the row under the user.
   */
  shrinkEmptyColumns: boolean;
  showTaskNumbers: boolean; // show each task's #N (display_id) on its board card
  /** Draw the priority meter in a card's title row (board, Done list, Monitor cards). The task window and the Backlog list always show it. */
  showTaskPriority: boolean;
  /** Draw a card's label row (board, Done list, Monitor cards). The task window and the Backlog list always show the labels. */
  showTaskLabels: boolean;
  /** Draw a card's artifact pill (board, Done list, Workflows canvas). The task window always shows its artifacts. */
  showTaskArtifacts: boolean;
  /** Draw a card's issue pill. The task window always shows its issues. */
  showTaskIssues: boolean;
  /** Draw a card's pull request pill. The task window always shows its pull request. */
  showTaskPullRequests: boolean;
  terminalPanelVisible: boolean;
  animationsEnabled: boolean;
  statusBarVisible: boolean;
  /**
   * Chromium hardware rendering for the app window and terminals.
   *
   * A plain boolean, never a tri-state. An "automatic" that silently resolved
   * to software would leave the control reading Automatic while acceleration
   * was off, which is a control that lies about its own state. The value
   * always matches what the app is actually doing, and the recovery path in
   * index.ts SETS it to false rather than shadowing it. Being genuinely
   * binary, it renders as a toggle like every other boolean here, including
   * `animationsEnabled` beside it in the same tab.
   *
   * Read synchronously at module scope, before app.whenReady(), because
   * app.disableHardwareAcceleration() only works before ready.
   */
  graphicsAccelerationEnabled: boolean;
  /**
   * Who last turned `graphicsAccelerationEnabled` off, or null while it is on.
   *
   * The only reason this exists: a later GPU failure must never rewrite a
   * choice the user made themselves, and the Settings callout explaining the
   * downgrade must show for our 'off' and not for theirs. Everything else
   * about the incident (the death sequence, counts, timestamps, the adapter)
   * lives in the Sentry escalation record, which is where it gets read.
   */
  graphicsAccelerationOffBy: 'app' | 'user' | null;
  /**
   * The display language (Settings > Language), unset until the user picks one.
   * Unset runs in English. Main reads it once at startup
   * (`resolveActiveLocale`): a change saves through
   * `language.setLanguageAndRestart` and applies on the restart that follows,
   * and a language this build does not ship starts in English.
   * See docs/architecture/i18n.md.
   */
  displayLanguage?: AppLocale;
  diffViewMode: 'split' | 'inline'; // split = side-by-side, inline = unified
  diffDefaultScope: GitDiffScope; // default scope a freshly opened Changes panel uses
  diffIgnoreWhitespace: boolean; // hide whitespace-only changes in the diff
  diffCollapseUnchanged: boolean; // fold away large unchanged regions, showing only changed hunks
  diffWrapLines: boolean; // soft-wrap long lines in the diff instead of scrolling horizontally
  diffUseInlineWhenNarrow: boolean; // render a narrow diff pane inline even when Side by side is selected
  diffFileSort: 'name' | 'status' | 'size' | 'ext'; // Changes panel file ordering
  diffFlatList: boolean; // Changes panel file list: flat full-path list vs nested directory tree
  /** Changes rail sections the user opened. One choice each for every task (folding is about rail
   *  height, which every task shares), both closed by default: open together they push the file
   *  list out of the rail. Pure UI state, written from the section toggles, not a Settings row.
   *  `changesChecksOpen` is the Pull request section's choice (it shipped as Checks, and the
   *  persisted key keeps that name). A PR with something to fix opens the section without it. */
  changesChecksOpen: boolean;
  changesHistoryOpen: boolean;
  /** The Workflows page list's sections the user folded: Running, Paused, Draft and Finished.
   *  Pure UI state, written from the section headers, not a Settings row. */
  workflowsRunningFolded: boolean;
  workflowsPausedFolded: boolean;
  workflowsDraftFolded: boolean;
  workflowsFinishedFolded: boolean;
  /** The Commit dialog's "Push after committing", as last left. */
  gitPushAfterCommit: boolean;
  /** The Create pull request dialog's "Draft PR", as last left. */
  gitCreatePrAsDraft: boolean;

  /** Persisted Agent Monitor view. Global-only: the monitor spans every project, so a
   *  per-project override would be meaningless. Written debounced on every change (not
   *  on close) so the view survives a quit or crash, not just an orderly close. */
  monitor: MonitorView;

  terminal: {
    shell: string | null; // null = auto-detect. Global-only: applies across every project.
    fontFamily: string; // global-only: applies across every project
    fontSize: number; // global-only: applies across every project
    showPreview: boolean;
    panelHeight: number; // persisted terminal panel height in px
    panelCollapsed: boolean; // persisted collapsed state
    cursorStyle: 'block' | 'underline' | 'bar'; // global-only: applies across every project
    colors: TerminalColorOverrides; // global-only: applies across every project
    /** xterm's line height, a multiple of the font's own (1 when absent, xterm's default). No
     *  settings row writes it, so no project file carries it. The web demo sets it so Inconsolata
     *  draws the 14px rows its recordings were made at (demo/README.md, Fonts). */
    lineHeight?: number;
  };

  agent: {
    permissionMode: PermissionMode;
    cliPaths: Record<string, string | null>; // keyed by agent name, null = auto-detect
    /** Whether the session queue caps how many agents run at once. Off means no limit: every agent starts at once (a column's own limit still holds). Global-only. */
    maxConcurrentSessionsEnabled: boolean;
    /** How many agents run at once before the rest wait in the queue. Read only while `maxConcurrentSessionsEnabled`, and kept while it is off. Read it through `agentSessionCap`. */
    maxConcurrentSessions: number;
    /** Pause an agent that has waited on the user `idleTimeoutMinutes`; opening its task brings it back. Never an agent whose task is open (a task window, or its screen on a paired phone), a Command Terminal, which a pause would end, or an agent that cannot resume. Global-only. */
    idleTimeoutEnabled: boolean;
    /** How long an agent waits on the user before the idle timer pauses it. Read only while `idleTimeoutEnabled`. */
    idleTimeoutMinutes: number;
    autoResumeSessionsOnRestart: boolean; // when false, sessions stay paused after restart and require a manual Resume click, and Command Terminals wait in Earlier
    /** Global, agent-keyed remote-server identity (url + auth). Machine-scoped, mirrors cliPaths. */
    executionServers: Record<string, AgentExecutionServer>;
    /** Per-project, agent-keyed local/remote choice + server working directory. Project-overridable. */
    execution: Record<string, AgentProjectExecution>;
    /** Global, agent-keyed boolean launch-option toggles (agent name -> option id -> enabled).
     *  Machine-scoped, mirrors cliPaths - not project-overridable. An absent entry falls back
     *  to the adapter's declared `AgentLaunchOptionInfo.default`. */
    launchOptions: Record<string, Record<string, boolean>>;
    /** Multiple accounts per agent: the run order and the automatic switch at the usage limit.
     *  Global-only (Settings > Accounts). The accounts themselves live in the global database. */
    accounts: AgentAccountsConfig;
  };

  sidebar: {
    width: number;
  };

  git: {
    worktreesEnabled: boolean;
    autoCleanup: boolean;
    defaultBaseBranch: string;
    copyFiles: string[];
    initScript: string | null;
    /**
     * The project's Stop script, for the settings row only. Its one store is
     * `stopScript` in `kangentic.json`, with `kangentic.local.json` over it
     * (`BoardConfig.stopScript`). `CONFIG_GET` lays that value here, and nothing
     * writes this key to a config file, so main never reads it from here.
     */
    stopScript: string | null;
    /**
     * Symlink the root node_modules into each worktree so agents skip a fresh
     * install. Disable to let initScript own the worktree's deps, which a
     * workspace repo needs: its package links resolve to the main checkout's
     * source, and pnpm keeps a node_modules in every package, which the link
     * does not cover.
     */
    linkNodeModules: boolean;
    /**
     * Folders each worktree shares with the project through a link, for a heavy
     * folder that should not be copied. Relative paths at any depth, no globs.
     * A folder links only when git ignores it in the project and the worktree
     * has nothing at its path.
     */
    linkFolders: string[];
    /**
     * What a task's agent does while its new worktree runs `initScript`. On
     * (the default), the agent starts at once but gets its first prompt only
     * once the script succeeds, and a failed script fails the task as it always
     * did. Off, the prompt goes at once too, with a note that the script is
     * still running, and a failed script is reported on the task and to the
     * agent instead. Applies to an agent that can take its first prompt typed
     * (`AgentAdapter.firstPromptMayBeTyped`); any other agent starts after the
     * script when on.
     */
    holdPromptForInitScript: boolean;
    /**
     * Keep the open project's PRs current in the background. On, each PR whose
     * state can still change is checked about 2 minutes after its own last
     * check, one call at a time and at least 10 s apart
     * (`pr-refresh-scheduler.ts`). Off, PRs are checked when the project opens
     * and nothing re-polls a PR whose checks are in flight. Replaces the retired
     * `prRefreshIntervalMinutes`, which `legacy-git-keys.ts` reads once.
     */
    prAutoRefresh: boolean;
    /**
     * Keep the open project's remote-tracking refs current, so ahead/behind
     * counts and base-drift checks read the remote without anyone opening a
     * panel. On, the project fetches all remotes 5 minutes after its last full
     * fetch (`git-fetch-scheduler.ts`), and a card dragged toward Done warms the
     * fetch early. It only fetches; it never pulls, merges, or rebases. Creating
     * a worktree fetches its base branch whatever this says. Replaces the retired
     * `autoFetchIntervalMinutes`, which `legacy-git-keys.ts` reads once.
     */
    autoFetch: boolean;
    /**
     * Count the viewer's own merge bypass as `ready`. On GitHub a PR still
     * waiting on a required review reads `BLOCKED`, or `BEHIND` once somebody
     * else's PR lands and leaves it behind the base, yet a viewer who can
     * bypass branch protection (`viewerCanMergeAsAdmin`) or every ruleset that
     * can stop the merge (`current_user_can_bypass`) merges it at once, and
     * the board's Merge column does exactly that with `gh pr merge --admin`
     * once every check is green. On, the GitHub connector spends one
     * `gh api graphql` probe per such green PR per sweep, plus the ruleset
     * reads for a viewer it refuses on a branch with no classic rule, and
     * folds the answer to `ready`. Never past a check that has not passed: the
     * bypass is a capability (it reads true on a red PR too), so the same probe
     * reads the branch's required checks and every one of them must have
     * reported green. Default on because the shipped Merge column
     * already merges this way; turn it off for a team that keeps the review
     * norm even where it could bypass. Azure DevOps ignores it. This makes
     * `Task.pr_merge_readiness` viewer-relative.
     */
    prBypassCountsAsReady: boolean;
  };

  mcpServer: {
    enabled: boolean;
    /** Interface the in-process MCP HTTP server listens on. Default '127.0.0.1' (loopback only). */
    bindAddress: string;
    /**
     * Extra host allowlisted alongside `bindAddress` for the MCP server's DNS-rebinding
     * protection, so an external client naming it in its `Host` header is not rejected.
     * Kangentic never advertises or pushes this value anywhere: to point an external
     * client at the server the user substitutes it by hand for the `127.0.0.1` in
     * `.kangentic/mcp-config.json`. Unset means loopback only.
     */
    callbackHost?: string;
  };

  contextBar: {
    showShell: boolean;
    showVersion: boolean;
    /** Ticking wall-clock elapsed time since the session started. */
    showElapsed: boolean;
    // `showModel` / `showEffort` removed: those pills double as the
    // model/effort picker triggers. Hiding them via toggle would silently
    // disable a feature, not just minimize chrome. The other toggles below
    // are pure cosmetic noise filters and keep their toggles.
    showCost: boolean;
    /** Cumulative count of completed tool calls (live). */
    showToolCalls: boolean;
    /** Agent active time reported by the CLI (usage.cost.totalDurationMs). */
    showAgentActive: boolean;
    showTokens: boolean;
    showContextFraction: boolean;
    showProgressBar: boolean;
    showRateLimits: boolean;
  };

  notifications: NotificationConfig;

  backlog: {
    priorities: Array<{ label: string; color: string }>;
    labelColors: Record<string, string>;
  };

  // Embedded browser pane defaults. Project-overridable so each
  // project remembers its own dev-server URL and so security-conscious
  // projects can disable the pane entirely.
  browser?: {
    /** Show the Browser pill in the task detail header. Default true. */
    enabled?: boolean;
    /** Project default URL when a task has no per-task override. */
    defaultUrl?: string;
  };

  /**
   * Developer / debug toggles. Global-only - the debug overlay is a
   * per-machine dev affordance, not something that varies per project.
   * Lives below the shared-settings separator in the Developer tab.
   */
  developer?: {
    /**
     * Show the activity-engine debug overlay (floating panel showing
     * live counters, current reason, recent transitions). Useful for
     * diagnosing "stuck thinking" or "missed idle" reports.
     * Default false. Always rendered in product builds.
     */
    activityDebugOverlay?: boolean;
    /**
     * Persist info/debug-level renderer + main console logs to
     * `<projectRoot>/.kangentic/logs/<date>.log`. errors/warnings are
     * always captured regardless of this toggle. Default on in a dev
     * build and off in a packaged one (`developer-flag-defaults.ts`).
     * Always rendered in product builds.
     */
    persistConsoleLogs?: boolean;
    /**
     * Record every IPC handler invocation to
     * `<projectRoot>/.kangentic/logs/ipc-<date>.jsonl`. Includes channel,
     * args (with redaction for known-sensitive channels), result,
     * duration. Useful for "why didn't this action work?" debugging
     * but generates non-trivial disk I/O. Unset, it is on only for an
     * ephemeral `/preview` instance in a dev build, and off otherwise
     * (`defaultDeveloperFlag`). Always rendered in product builds.
     */
    recordIpcTraffic?: boolean;
    /**
     * Bind a localhost-only HTTP inspection bridge for the dev-only
     * `kangentic_devtools_*` MCP tools to connect to. Master switch for
     * the inspection bridge, lockfile writing, and the dev-only MCP
     * tools that hit it. Only meaningful in dev builds; the toggle
     * key persists across builds for type compatibility but the UI
     * affordance is gated on `__KANGENTIC_DEV__`. Unset, it is on in any
     * dev build and off in a product build (`defaultDeveloperFlag`).
     */
    previewInspectionServer?: boolean;
    /**
     * Stricter gate for the inspection bridge: enables `eval`,
     * `inject_session_event`, and the `pty-input.bytes` form. Allows
     * arbitrary-code surfaces. Unset, it is on in any dev build and off in a
     * product build (`defaultDeveloperFlag`); only meaningful when
     * `previewInspectionServer` is also on. Dev-only.
     */
    previewEvalEnabled?: boolean;
    /**
     * Run a rolling CPU profile of the main process and keep the profile of
     * each stall of 75 ms or more (`src/devtools/main/stall-profiler.ts`), so a
     * stall no label covers still names its functions in the event-loop lag
     * report. Dev-only; defaults on in every dev build.
     */
    stallProfiler?: boolean;
  };

  /**
   * Agent browser automation. GLOBAL (per-machine) policy for whether and how
   * an agent may drive the embedded Browser pane via the kangentic_browser_*
   * MCP tools. Distinct from `browser` above (the per-project pane settings):
   * this is a cross-project security policy and lives below the settings
   * separator in its own "Browser automation" tab.
   */
  browserAutomation?: {
    /** Master switch. When false the kangentic_browser_* tools are disabled. Default true. */
    enabled?: boolean;
    /** Allow click / type / keypress / drag. When false the agent is observe-only. Default true. */
    allowInteraction?: boolean;
    /** Allow navigating the pane to other URLs. Default true. */
    allowNavigation?: boolean;
    /** Allow arbitrary-JS eval in the loaded page's origin. Default false. */
    allowEval?: boolean;
    /** Restrict navigation to localhost / private hosts only. Default false (any http(s)). */
    restrictNavigationToLocalhost?: boolean;
  };

  /**
   * Dev-server port leases. Held in the GLOBAL database by necessity, not by
   * policy: ports are a shared resource, so a per-project range could not see
   * that another project already holds 4200. That scopes the ledger to one
   * Kangentic INSTANCE rather than the machine, since `configDir` honours
   * KANGENTIC_DATA_DIR - a bind probe, not the ledger, is what keeps two
   * instances from colliding.
   *
   * Nothing is leased up front: a task holds ports only once its agent asked
   * via kangentic_reserve_dev_ports, and {{port}} exposes the lowest of them.
   * Kangentic never starts or supervises a dev server.
   */
  devServer?: {
    /** First port considered when leasing. Default 7300, chosen to miss every
     *  common framework default (3000, 4200, 4321, 5000, 5173, 8000, 8080). */
    portRangeStart?: number;
    /** Last port considered when leasing (inclusive). Default 7499. */
    portRangeEnd?: number;
  };

  /**
   * The Knowledge Graph: local index over agent conversation transcripts for
   * search and recall. GLOBAL/shared scope (below the settings separator, in
   * the Knowledge Graph tab). Works offline with no API key.
   */
  knowledgeGraph?: {
    /** Index agent conversation transcripts locally for search/recall.
     *  Default true. Off: no indexing, no conversation search results, and the
     *  embed worker never runs. */
    indexingEnabled?: boolean;
    /** The Knowledge Graph switch: the semantic (embedding) layer on top of
     *  lexical search, which the map, Ask, task summaries and source code all
     *  need. Default false; turning it on triggers the one-time download of the
     *  local model that finds by meaning. A config written before the rename
     *  carries it as `memory.semanticEnabled`, which `legacy-memory-keys.ts`
     *  moves here once. */
    enabled?: boolean;
    /** Selected embedding model id (see src/shared/retrieval/embedding-models.ts). Default
     *  'granite-r2'. Switching re-embeds the index in the background. */
    localModel?: string;
    /** Which hardware the embedding model runs on. 'auto' (default) prefers a GPU
     *  execution provider (DirectML on Windows, WebGPU elsewhere) and falls back to
     *  CPU if it fails to initialize; 'gpu' forces the same GPU-first chain; 'cpu'
     *  forces the universal CPU path. Offloading to an idle GPU keeps the CPU free
     *  for the agents when many run at once. */
    acceleration?: KnowledgeGraphAcceleration;
    /**
     * The Knowledge Graph's agent: which agent answers a question from the index
     * (Ask) and writes task summaries. One choice for both jobs, made in the
     * Knowledge Graph card's Agent row (`agentJobChoice`).
     *
     * GLOBAL, and deliberately separate from the project's default agent: which
     * agent RUNS YOUR TASKS and which agent READS YOUR HISTORY are different
     * choices, and only some agents can do the second at all.
     *
     * Explicit, with no fallback. It used to follow the project's default agent
     * and then any capable agent, which meant a question could spend tokens on
     * an agent and model nobody chose. Unset now means Ask, the prewarmed
     * process and task summaries wait, and asking opens Settings > Knowledge Graph at this
     * row.
     *
     * An adapter NAME (`claude`, `codex`), never a display name - the name is
     * the registry key and the display name is copy that can change.
     */
    agent?: string | null;
    /**
     * Which MODEL the Knowledge Graph's agent runs at, for answers and summaries
     * alike. A new model applies to new and changed summaries; those already
     * written stay as written until the Index card's Rebuild rewrites them.
     *
     * The reason this exists is cost. Ask is a read-only summarize over your own
     * local index, and running it at the same frontier model that writes your
     * code spends subscription budget on re-reading transcripts. A cheaper model
     * answers most questions about "what did we decide" perfectly well, and
     * without this field the agent's own default is the only option.
     *
     * An ADAPTER-SPECIFIC model id (Claude `haiku`, `opus`), so it is cleared
     * whenever `agent` changes - an id from one CLI means nothing to
     * another. Required when the agent's answer run takes a model
     * (`AnswerCapabilities.model`); there is no "agent default" to fall back on,
     * for the same reason the agent has none.
     */
    model?: string | null;
    /**
     * Which effort level the Knowledge Graph's agent ANSWERS at, from the levels its CLI
     * reports. Optional, unlike the model: unset runs at the adapter's
     * recommended level (`AnswerCapabilities.defaultEffort`). Summaries ignore it
     * and always run at that recommended level (`agentJobChoice`). Cleared with
     * the model whenever `agent` changes, since levels are per CLI
     * (Claude's `max` is not Grok's).
     */
    effort?: string | null;
    /**
     * Whether the Knowledge Graph's agent writes a short summary (a task summary
     * in the UI) of each finished task (what it set out to do, what it ended up
     * doing), searched with the task's own record and shown to the agent beside
     * it when it answers.
     *
     * ON unless switched off. It spends about one call per ten tasks, in the
     * background, but only once the Knowledge Graph has an agent, and its
     * switch stays usable while it waits, so it can be turned off before a call
     * is made. Read through `taskSummariesOn` (`src/shared/retrieval/answer-agent.ts`) so
     * main and the renderer agree that an unset value is on. Switching it off
     * keeps the summaries already written.
     */
    taskSummaries?: boolean;
    /**
     * Whether the project's source code (its default branch, as committed:
     * source files and docs, not tests, fixtures or data files) is indexed and
     * embedded, so Ask can answer questions about how the code works.
     *
     * ON unless switched off. The first fill embeds every passage in the
     * background (about 12k for this repository: half an hour on a GPU, a
     * couple of hours on a CPU) and keeps about 4 KB of vectors per passage, so
     * it waits for the Knowledge Graph (`enabled`) and a Knowledge Graph
     * agent, the only reader of the code index. Read through `codeIndexOn`
     * (`src/shared/retrieval/answer-agent.ts`). Switching it off clears the code index,
     * which the branch can always rebuild.
     */
    sourceCode?: boolean;
  };

  /**
   * The Automation agent: which agent, model and effort answer an automation's
   * Condition (and, with workflows, judge whether a column's work is done).
   * GLOBAL, in Settings > Workflows. Not the Workflow agent, which plans a
   * workflow and has its own choice (`workflows.agent`).
   *
   * Its own choice, not the Knowledge Graph's and not the project's default
   * agent: a user may run workflows without the Knowledge Graph, and a check
   * that silently spent on the project's agent is exactly what the Knowledge
   * Graph's explicit choice was made to end (`src/shared/retrieval/answer-agent.ts`). Unset
   * means no Condition can be switched on and nothing is spent.
   *
   * Resolved like `agentJobChoice`: an adapter NAME, a model id cleared whenever
   * the agent changes, and an effort that is optional (unset runs the adapter's
   * recommended level).
   */
  automation?: {
    agent?: string | null;
    model?: string | null;
    effort?: string | null;
  };

  /**
   * Workflows. GLOBAL, in Settings > Workflows.
   *
   * `agentPrompt` is the whole first message a new workflow's agent gets,
   * envelope included (`{{brief_xml}}` is to it what `{{task_xml}}` is to a
   * column prompt). Unset, or blank, sends `DEFAULT_WORKFLOW_AGENT_PROMPT`
   * (`src/shared/workflows/workflow-agent-prompt.ts`). An edit applies to workflows whose
   * agent starts after it; a running conversation keeps what it was sent.
   *
   * `agent`, `model` and `effort` are the Workflow agent: what every workflow's
   * own agent runs on. Required before any workflow agent starts, with no
   * fallback to the project's default agent (`src/shared/workflows/workflow-agent-choice.ts`):
   * the pane asks for it until it is set. `model` is cleared whenever `agent`
   * changes and is required when the agent's CLI takes one; `effort` is optional
   * (unset runs at the CLI's own level). Read on every start, a Resume included.
   */
  workflows?: {
    agent?: string | null;
    model?: string | null;
    effort?: string | null;
    agentPrompt?: string | null;
    /** The Workflows view's agent pane width in px, set by dragging its edge. Unset is the default (560). */
    agentPaneWidth?: number | null;
  };

  /**
   * Voice-to-text dictation. GLOBAL/shared scope (hardware/user level, not
   * per-project): lives below the settings separator in the Dictation tab.
   * The push-to-talk binding is NOT here; it lives in `hotkeyOverrides` keyed
   * by the `dictation.pushToTalk` keybinding-registry id.
   */
  dictation?: {
    /** Master toggle: enable push-to-talk dictation. Default false. */
    enabled?: boolean;
    /** Engine selection. `auto` tiers by detected hardware. Default `auto`. */
    engineMode?: DictationEngineMode;
    /** The FINAL (accurate) model in Custom: a model id, null/absent = the
     *  machine's default preset's, or `'none'` = no post-processing pass (keep the
     *  live text). A preset ignores it. */
    modelId?: string | null;
    /** The LIVE (preview) model in Custom: null/absent = the Light preset's (the
     *  Zipformer an older config ran), an offline model id = chunked live,
     *  `'none'` = no live preview. A preset ignores it. */
    liveModelId?: string | null;
    /** Quality preset, shown as Best (`accurate`), Balanced (`balanced`) and Light
     *  (`fast`). A preset names its models through `src/shared/dictation/dictation-presets.ts`,
     *  resolved by main each session, so it follows the lineup; `custom` uses the
     *  two ids above. Absent = derived (`effectiveMode`). */
    mode?: DictationMode;
    /** BCP-47 language the user speaks. The presets pick models that cover it.
     *  Default `en`. */
    language?: string;
    /** Press Enter automatically once the transcription is inserted, submitting it to
     *  the agent. Default true; set false to leave the text in the input for you to
     *  review and send yourself. */
    autoSubmit?: boolean;
    /** Trailing-capture buffer: keep the mic open this many ms after the user releases
     *  push-to-talk, so the tail of the last word (still being spoken as they release)
     *  is captured instead of clipped. Snaps to 50ms steps in the UI (0-500). 0 = stop
     *  immediately. Default 250. */
    releaseBufferMs?: number;
    /** Which live UI surface to show while dictating (experiment switcher).
     *  `popup` = floating panel; `docked` = bar by the terminal input; `live` =
     *  type directly into the resolved target as you speak. Default `popup`,
     *  though `live` is what actually ships (see `useDictation`). */
    experience?: 'popup' | 'docked' | 'live';
    /** Remote backend (used when engineMode = `remote`). */
    remote?: DictationRemoteEndpoint;
  };

  /**
   * Mobile companion app bridge. GLOBAL/shared scope (below the settings
   * separator, in the Mobile Devices tab): the identity, roster, and relay
   * connection represent this desktop installation, not any one project.
   */
  mobileBridge?: {
    /** Master switch. When false, no relay connection is held and pairing is unavailable. Default false. */
    enabled?: boolean;
    /**
     * 'hosted' dials the Kangentic-hosted relay; 'local' dials a relay
     * running on 127.0.0.1 (dev builds only - see src/shared/mobile-bridge/relay.ts's
     * LOCAL_DEV_RELAY_URL); 'custom' uses relayUrl. Default 'hosted'.
     */
    relayMode?: 'hosted' | 'local' | 'custom';
    /** The relay address to dial. Only consulted when relayMode === 'custom'; resolve through src/shared/mobile-bridge/relay.ts's resolveRelayUrl rather than reading this directly. */
    relayUrl?: string;
  };

  hasCompletedFirstRun: boolean;
  /** The newest PENDING version whose "A new update to Kangentic is available"
   *  toast has been shown, or that was pending while the Updates page was open
   *  and already showed it, so it is told once per version and not on every relaunch.
   *  Empty string until the first update lands. (The name predates the Updates
   *  page, when it recorded the auto-shown release-notes modal.) */
  lastSeenReleaseNotesVersion: string;
  /** The running version the user last saw the Updates page for. A launch on any
   *  other version opens on that page, and this is written when the user leaves
   *  it, so a quit with the page up does not count as seen. Its previous value is
   *  the version they came from, which the page counts New to you from.
   *
   *  Deliberately NOT `lastSeenReleaseNotesVersion`, which records the PENDING
   *  version when its toast shows. A user who quits normally has the update
   *  installed by `autoUpdater.autoInstallOnAppQuit`, and would relaunch with the
   *  new version already marked seen.
   *
   *  Seeded to the running version on a fresh install (src/main/index.ts) so a
   *  first-time user is not told about an update they never had. (The name
   *  predates the Updates page, when it recorded the What's New dialog.) */
  lastWhatsNewShownVersion: string;
  /** Whether the Artifacts view's first-run card was dismissed. It shows once per
   *  computer, on the first open of the view, and never again (#1370). */
  artifactsIntroSeen: boolean;
  /** Project ids whose onboarding checklist the user has dismissed. Global (per-machine)
   *  memory keyed by project id, like `lastActiveTaskByProject`. `undefined` means the
   *  one-time upgrade backfill (App.tsx, on first hydration) has not run yet; `[]` means
   *  it has run and nothing is dismissed. The backfill seeds every project the user already
   *  had open so existing users never see the checklist on projects they already use.
   *
   *  EMPTINESS is the load-bearing signal, not membership: the checklist auto-opens only
   *  while this list is empty. The walkthrough teaches the app rather than a repo, so it is
   *  install-scoped - a newly added project has a brand-new id and would otherwise replay
   *  the whole thing on an established install. The list becomes non-empty by exactly three
   *  routes, all of which mean "not a first run": the backfill finding at least one existing
   *  project, a real dismissal (WelcomeChecklistDialog), or all five steps completed
   *  (AppLayout). Membership itself is now only a record of which projects were retired.
   *
   *  Distinct from the legacy `hasCompletedFirstRun`, which means first TASK creation - that
   *  is step 3 of the walkthrough, so it would retire onboarding mid-flow. */
  onboardedProjectIds?: string[];
  /** Per-project snapshot of the settings the onboarding checklist watches, captured on first
   *  checklist OPEN. `WelcomeChecklistDialog`'s mount effect is the only writer, and AppLayout
   *  mounts that dialog only while `onboardingChecklistOpen`, so adding a project does NOT
   *  capture one by itself. While `onboardedProjectIds` is still empty, arriving at a project
   *  earns one auto-open per session (AppLayout keys that latch by project id precisely so the
   *  first-run window can span several), so a second project added during that window does get
   *  a baseline. Once the list is non-empty the install-scoped gate is closed for good, and a
   *  project added later has no baseline until the Developer tab's dev-only trigger opens the
   *  checklist there.
   *  Steps 1 and 2 tick by comparing live state against this, so opening a settings screen and
   *  closing it again ticks nothing - only a real change does. Both are guarded on
   *  `baseline !== undefined`, so a baseline-less project reports them un-ticked rather than
   *  spuriously complete. Keyed by project id; listed in CONFIG_DICTIONARY_PATHS so
   *  per-project removal is not swallowed by the deep merge. */
  onboardingBaseline?: Record<string, OnboardingBaseline>;
  skipDeleteConfirm: boolean;
  skipBoardConfigConfirm: boolean;
  autoFocusIdleSession: boolean;
  /** Stop what a task's agent left running in the task's own folder when the
   *  task reaches Done or To Do, or is deleted, and what a Command Terminal's
   *  agent left running in its folder when the terminal ends. Off: nothing is
   *  stopped, and a toast still lists what kept running. Default true. */
  stopLeftoverProcesses: boolean;
  /** Keep the computer from idle-sleeping while any agent session is running (task,
   *  Command Terminal or workflow agent, local or SSH). A paused, queued or exited
   *  session does not count. A closed lid, the Sleep command and critical battery
   *  still sleep the computer. Settings > Performance. Default true. Global-only. */
  stayAwake: boolean;
  /** Close a Browser page nobody can see (behind a terminal, in a closed task
   *  window, or offscreen) once 30 minutes pass with no use. Its address is kept,
   *  so Browser opens it again. A page on screen never closes. Off: no page closes
   *  for being idle. Settings > Performance. Default true. Global-only. */
  closeIdleBrowsers: boolean;
  /** Automatic updates. On: a downloaded update installs on a normal quit on
   *  Windows and macOS, and on Windows also as Kangentic opens. It never restarts an
   *  open app. Off: it still checks and downloads, and installs only on Restart to
   *  update, as Linux always does. Settings > Behavior and the Updates page header.
   *  Default true. Global-only. */
  autoUpdate: boolean;
  /** Click-outside dismiss policy for modeless task-detail windows. Default `focused`. */
  windowLightDismiss: WindowLightDismiss;
  /**
   * Which browser a plain click on a link opens: a terminal link, the PR pill,
   * a task's artifacts. Ctrl+Click (Cmd on a Mac) opens the other one, so this
   * only swaps the two. Default `default`. Optional so configs saved before the
   * field existed stay valid; readers fall back to `default`.
   */
  linkClickTarget?: LinkClickTarget;
  /** Local artifacts (#1370). Optional so configs saved before it stay valid;
   *  readers fall back to `keep`. */
  artifacts?: ArtifactsConfig;
  /** One-shot marker for the `single` -> `focused` default flip on `windowLightDismiss`.
   *
   *  `ConfigManager.save()` writes the WHOLE merged blob, so every install that ran
   *  while `single` was the default has it persisted as a literal key. A default change
   *  alone therefore reaches fresh installs only: an upgrading user keeps `single`
   *  forever, and `single` resolves to no target once a second window is open, so
   *  click-outside close silently does nothing there with no visible cause.
   *
   *  A persisted `single` cannot be told apart from a deliberate choice - both serialize
   *  identically - so the migration in `ConfigManager.load()` accepts overriding a real
   *  `single` choice made before this shipped. This marker is what bounds that to exactly
   *  one rewrite: a user who re-picks `single` afterwards keeps it.
   *
   *  The marker is persisted on every launch that can safely write, INCLUDING a fresh
   *  install, so the block stops re-evaluating. The one exception is a config file that
   *  exists but will not parse: writing there would replace it with bare defaults, so
   *  the rewrite is deferred to a launch that can read the file.
   *
   *  Retirable (with its migration block) once no supported install can still predate
   *  the release that introduced it - at which point every config on disk already
   *  carries `true`. Until then it stays, like `hasCompletedFirstRun` below. */
  hasMigratedWindowLightDismissDefault: boolean;
  /** One-shot marker for the purge of seeded entries out of `discoveredModelsByAgent`.
   *
   *  `loadAgentList` used to seed that cache from `capabilities.models` with a union that
   *  only ever grew, so anything an adapter ever reported became permanent. Cursor's
   *  hardcoded fallback list therefore outlived its own deletion: 'GPT-4 Turbo' and friends
   *  are already written into every config on disk, and a seeded entry is indistinguishable
   *  from a learned one, so there is nothing to filter on.
   *
   *  The migration in `ConfigManager.load()` clears the whole map once. The cost is that
   *  genuinely learned models are forgotten and re-learned on next use; the alternative is
   *  offering models the CLI no longer serves, which is the bug this is fixing. It runs in
   *  main before the renderer's first read, so no renderer write can spread a stale value
   *  back over it.
   *
   *  Retirable (with its migration block) once no supported install can still predate the
   *  release that introduced it, like `hasMigratedWindowLightDismissDefault` above. */
  hasPurgedSeededDiscoveredModels: boolean;
  /** One-shot marker for the first-launch language suggestion: true once the user
   *  closed the toast that offers the OS language, answered its restart prompt, or
   *  changed the display language in Settings. `computeLanguageSuggestion`
   *  (`src/shared/i18n/locales.ts`) offers nothing after that. A separate marker
   *  because `save()` writes the whole merged config, so whether
   *  `displayLanguage` is present cannot say whether the user ever chose. */
  hasAnsweredLanguageSuggestion: boolean;
  /** One-shot marker for the move to each platform's native terminal font, size and
   *  cursor (`terminal-native-defaults.ts`). `save()` writes the whole config and a
   *  persisted value beats the default, so an install that ran under the old shared
   *  default keeps it unless moved. The migration in `ConfigManager.load()` moves an
   *  install still on exactly the old font and size (and its cursor, if still the old
   *  block), and the marker bounds it to one rewrite. Same unreadable-file deferral
   *  and retirement as `hasMigratedWindowLightDismissDefault`. */
  hasMigratedNativeTerminalDefaults: boolean;
  /** One-shot marker for turning the idle pause on by default. `save()` writes the whole
   *  config, so every install that ran while the default was off carries a saved `false`,
   *  which cannot be told from a deliberate off. The migration in `ConfigManager.load()`
   *  turns it on once and keeps the saved minutes; the marker bounds it to one rewrite, so
   *  turning it off afterwards sticks. Same unreadable-file deferral and retirement as
   *  `hasMigratedWindowLightDismissDefault`. */
  hasMigratedIdleTimeoutDefault: boolean;
  /** One-shot marker for turning kangentic.json Auto-apply changes on by default. `save()`
   *  writes the whole config, so every install that ran while the default was off carries a
   *  saved `skipBoardConfigConfirm: false`, which cannot be told from a deliberate off. The
   *  migration in `ConfigManager.load()` turns it on once; the marker bounds it to one rewrite,
   *  so turning it off afterwards sticks. Same unreadable-file deferral and retirement as
   *  `hasMigratedWindowLightDismissDefault`. */
  hasMigratedSkipBoardConfigConfirmDefault: boolean;
  /** Task IDs the automatic rename has already run for. Persisted so a restart never
   *  renames a task twice. Drained on task
   *  delete (TASK_DELETE / TASK_BULK_DELETE handlers in `task-crud.ts`) so the array
   *  size stays bounded by the live task count. */
  autoNameAskedTaskIds: string[];
  /** Maximum auto-name CLI calls per rolling 60-minute window. Caps cost on burst
   *  task creation. 0 disables the limit. Default: 60. */
  autoNameRateLimitPerHour: number;
  restoreWindowPosition: boolean;
  windowBounds: { x: number; y: number; width: number; height: number } | null;
  windowMaximized: boolean;
  /** Persisted bounds for each detached pop-out surface, keyed by PopOutKind (not
   *  per-task): what a window returns to when un-maximized. An "Open in new window"
   *  button picks the display at every open (`src/main/pop-out/placement.ts`), so
   *  these do not decide where a window opens. `displayId` is written and never read. */
  popOutBounds: Record<string, {
    bounds: { x: number; y: number; width: number; height: number };
    displayId: number;
    maximized: boolean;
  }>;
  /** @deprecated The status-bar usage strip was replaced by the usage dashboard.
   *  Read once as a seed fallback for `usageStatsPeriod`; never written anymore. */
  statusBarPeriod: UsageTimePeriod;
  /** Persisted time range for the usage stats dashboard. One global value shared
   *  across all projects (survives project switches and restarts). */
  usageStatsPeriod: UsageTimePeriod;
  /** Persisted scope for the usage stats dashboard: the current project or the
   *  app-wide all-projects rollup. Remembers the last user selection. */
  usageStatsScope: UsageStatsScopeKind;
  /** Per-project memory of the last user-selected task tab in the terminal panel.
   *  Keyed by project ID, value is the task ID. Restored on project switch. */
  lastActiveTaskByProject: Record<string, string>;
  /** Per-project in-app window-manager layout: the open task-detail windows + their
   *  tiling, so the full arrangement survives a project switch and an app restart.
   *  Keyed by project ID. Global (per-machine) state, written merge-safely via
   *  `config.set` and restored AFTER sessions resolve. See
   *  src/renderer/window-manager/persistence/. */
  workspaceByProject: Record<string, SerializedWorkspace>;
  /** The board columns this user collapsed to a strip, by project id (the
   *  columns' ids). Per machine and per user, never in `kangentic.json`: one
   *  person's collapsed column is not the team's. A dictionary path, so a write
   *  sends the whole map and a deleted project's entry goes with it. Optional so
   *  configs saved before the field existed stay valid; readers guard with `?? []`. */
  collapsedColumnsByProject?: Record<string, string[]>;
  /** The board each project was last left on, by project id. Per machine, and a
   *  dictionary path like `collapsedColumnsByProject`. A project with no entry,
   *  or one naming a deleted board, opens on its home board. */
  openBoardByProject?: Record<string, string>;
  /** The projects whose boards are folded away in the left panel, by project id. Per machine. */
  foldedProjects?: string[];
  /** GLOBAL in-app layout for the Command Terminal window layer: the open command
   *  terminal window(s) + their tiling, shared across ALL projects (one blob, not
   *  keyed by project) so the arrangement is consistent everywhere. The sessions
   *  themselves stay per-project and ephemeral; only the geometry/arrangement
   *  persists. Anchored by slot id (the on-disk `taskId` field carries the slot).
   *  Null until a layout is first saved. See
   *  src/renderer/components/command-bar/ + window-manager/persistence/. */
  commandTerminalWorkspace: SerializedWorkspace | null;
  /** The Command Terminal panel's single place from before it kept one per grid
   *  shape. Nothing writes it any more: a shape with no place in
   *  `commandTerminalPanelByShape`, and no other shape saved, starts from it, so
   *  an update moves no panel. Null on an install that never placed the panel. */
  commandTerminalPanel: CommandTerminalPanelGeometry | null;
  /** GLOBAL position and size of the Command Terminal panel over the board, one
   *  per grid shape (one terminal, two, three or four), as fractions of the area
   *  between the title bar and the status bar, and whether it is maximized.
   *  Shared across all projects, like the layout above, so every project showing
   *  the same shape shows the same place. A shape gets its place when the panel
   *  first shows it after a count change, or is moved, resized or maximized.
   *  Renderer-authoritative, always written whole. See
   *  src/renderer/utils/command-terminal-panel.ts. */
  commandTerminalPanelByShape: CommandTerminalPanelPlaces;
  /** GLOBAL width of the Command Terminal panel's rail, as the user dragged its
   *  edge (200 to 400, 300 by default), and whether it is folded to its 37px
   *  strip. Shared across all projects and the detached Command Terminal window,
   *  and kept across restarts. A narrow window shows the rail narrower without
   *  rewriting it. Written by both the panel and the detached window, so the
   *  renderer re-reads it from disk rather than preserving its own copy. See
   *  src/shared/command-terminal/command-terminal-rail.ts. */
  commandTerminalRail: CommandTerminalRailState;
  /** The project the Command Terminal panel is showing for, or null while it is
   *  hidden. Written as the panel opens and hides, never at quit, so a panel left
   *  showing at a quit reads as open on the next launch and reopens, as board task
   *  windows do. See src/renderer/hooks/useCommandBar.ts. */
  commandTerminalOpenProjectId: string | null;
  /** GLOBAL in-app layout for the Agent Monitor's task-detail window layer: which
   *  details are open over the monitor and how they are arranged. One blob, not
   *  keyed by project, because the monitor is cross-project by design (its windows
   *  are anchored by `projectId:taskId`).
   *
   *  Unlike the other two layers this one has to cross a RENDERER boundary: the
   *  monitor can be hosted in the main window or in its own pop-out, and each has
   *  its own copy of the module-singleton window store, so the blob is the only
   *  thing that can carry an open detail between them. Nothing is mounted while
   *  the monitor is closed - the layout is restored on next open.
   *
   *  Null until a layout is first saved. See src/renderer/components/monitor/. */
  monitorWorkspace: SerializedWorkspace | null;
  /** Model ids a live session has reported, per agent (`usage.model.id`, via
   *  `rememberDiscoveredModel`), kept across restarts so a model the user ran
   *  stays in the dropdowns. Never seeded from capability discovery:
   *  `useKnownModels` unions the live `capabilities.models` in at read time.
   *  The `agent:list` handler labels these ids per call (`nameLearnedModels`).
   *  Keyed by agent name. */
  discoveredModelsByAgent: Record<string, string[]>;
  /** Empirically-observed context-window size (in tokens) per model, learned
   *  from a live session's `status.json` (`context_window.context_window_size`,
   *  the account-accurate window Claude reports). Keyed by agent name, then by
   *  BASE model id (the `[1m]`/dated suffix stripped, since the window is a
   *  model+account constant). The window is NOT derivable from a model id alone
   *  (a plain `claude-opus-4-8` runs 1M on a 1M-entitled account, 200K
   *  elsewhere), so it is discovered from telemetry rather than hardcoded; the
   *  model dropdowns render a context-size badge only for a model whose window
   *  has actually been observed. Last-observation-wins so an entitlement change
   *  re-baselines. */
  discoveredContextWindowsByAgent: Record<string, Record<string, number>>;
  /** User keybinding overrides: registry action id -> canonical combo string
   *  (e.g. 'Mod+Shift+K'). Absent/empty means use the registry default. Global
   *  only (per-machine), like `developer.*`. See `src/shared/keybindings/keybindings.ts`. */
  hotkeyOverrides: Record<string, string>;
}

/** The resolved dictation config block (never undefined at the field level). */
export type DictationConfig = NonNullable<AppConfig['dictation']>;

/** Bump when the `SerializedWorkspace` shape changes. The renderer's restore ignores
 *  an older or unknown version rather than mis-applying it, and main's idle sweep
 *  reads a layout only at this version (`isTaskLeftOpenInBackground`). */
export const WORKSPACE_SCHEMA_VERSION = 1;

/** A persisted in-app window-manager layout (one entry per project in
 *  `AppConfig.workspaceByProject`). taskId-anchored and fractional, so it survives
 *  session respawns and viewport resizes. The `taskId` field is the durable
 *  anchor: a board taskId for a `task-detail` window, a Kangentic session id for
 *  a `conversation` window. */
export interface SerializedWorkspace {
  /** Schema version of this persisted layout. Stamped on save and checked on
   *  restore so an older / unknown-shaped blob is ignored rather than mis-applied. */
  version: number;
  windows: Array<{
    taskId: string;
    /** The window's content kind. Optional for back-compat with pre-existing
     *  blobs (all of which were 'task-detail' windows on the board layer, or
     *  'command-terminal' windows on the command layer): a restored window with
     *  no stamped kind defaults to the restoring layer's own kind. */
    kind?: 'task-detail' | 'command-terminal' | 'conversation';
    title: string;
    geometry: { x: number; y: number; w: number; h: number };
    restoreGeometry: { x: number; y: number; w: number; h: number } | null;
    state: 'floating' | 'tiled' | 'snapped' | 'maximized';
  }>;
  /** N-ary tile tree with leaves anchored by taskId. Null when nothing is tiled. */
  tileTree: SerializedTileNode | null;
  tileTreeRect: { x: number; y: number; w: number; h: number };
  focusedTaskId: string | null;
}

export type SerializedTileNode =
  | { kind: 'leaf'; taskId: string }
  | {
      kind: 'split';
      direction: 'horizontal' | 'vertical';
      children: SerializedTileNode[];
      sizes: number[];
    };

/**
 * What a config write reports back. `persisted` is false when the write did not reach
 * disk - `ConfigManager.save()` / `saveProjectOverrides()` degrade rather than throw
 * (see `src/main/safe-write.ts`), so without this the renderer could not tell a stored
 * setting from a dropped one.
 *
 * Only the settings panel acts on it, and deliberately so: these channels also carry
 * window-layout blobs and model caches, none of which
 * represent something a user just asked for. Sentry DESKTOP-1C.
 */
export interface ConfigSetResult {
  persisted: boolean;
}

/** What `language.getInfo` reports: the facts main decided at startup and from config. */
export interface LanguageInfo {
  /** The language this session runs in. */
  locale: AppLocale;
  /** The languages the picker offers (`SHIPPED_LOCALES`). */
  shippedLocales: AppLocale[];
  /** The OS language to offer once in the first-launch toast, or null for none
   *  (`computeLanguageSuggestion`). Read from config on every call, so a toast the
   *  user already answered does not come back on a renderer reload. */
  suggestion: AppLocale | null;
}

export const DEFAULT_CONFIG: AppConfig = {
  theme: 'dark',
  themeFollowsSystem: false,
  themeLight: 'light',
  themeDark: 'dark',
  sidebarVisible: true,
  boardLayout: 'horizontal',
  cardDensity: 'default',
  cardPreview: 'agent-latest-message',
  columnWidth: 'default',
  shrinkEmptyColumns: false,
  showTaskNumbers: true,
  showTaskPriority: true,
  showTaskLabels: true,
  showTaskArtifacts: true,
  showTaskIssues: true,
  showTaskPullRequests: true,
  terminalPanelVisible: true,
  animationsEnabled: true,
  statusBarVisible: true,
  // Matches today's behaviour exactly: the app has never set a Chromium GPU
  // switch, so Electron's own default (hardware on) is what every existing
  // install already runs. Upgrading changes nothing and needs no migration.
  graphicsAccelerationEnabled: true,
  graphicsAccelerationOffBy: null,
  diffViewMode: 'split',
  diffDefaultScope: 'working',
  diffIgnoreWhitespace: false,
  diffCollapseUnchanged: false,
  diffWrapLines: false,
  diffUseInlineWhenNarrow: true,
  diffFileSort: 'name',
  diffFlatList: false,
  changesChecksOpen: false,
  changesHistoryOpen: false,
  workflowsRunningFolded: false,
  workflowsPausedFolded: false,
  workflowsDraftFolded: false,
  workflowsFinishedFolded: false,
  gitPushAfterCommit: false,
  gitCreatePrAsDraft: false,
  monitor: {
    layout: 'cards',
    // Grouped by PROJECT out of the box. This view exists because agents are
    // spread across projects, so "whose agents are these" is the question a user
    // arrives with, and project sections answer it before they touch a control.
    // Grouping by state is the deliberate second choice, for when the question is
    // "what needs me" instead.
    //
    // Either way the sections are LABELLED, which is what makes a card moving
    // between them legible. Suppressing that movement was tried first and made
    // the ordering dishonest (a working agent could sit above one that needed
    // you); positions are still held stable for anything short of a section
    // change. Note that attention-first ordering is a property of STATE grouping
    // (BUCKET_ORDER), so it applies once the user picks Status.
    groupBy: 'project',
    sort: 'longest-running',
    liveOnly: false,
    projectFilter: [],
    stateFilter: [],
    textFilter: '',
  },
  terminal: {
    shell: null,
    // The platform-neutral fallback. Main replaces these three with the platform's
    // native terminal defaults (`nativeTerminalDefaults`) before a fresh install's first
    // read, and the renderer falls back to the same values.
    fontFamily: PREVIOUS_TERMINAL_DEFAULTS.fontFamily,
    fontSize: PREVIOUS_TERMINAL_DEFAULTS.fontSize,
    showPreview: false,
    panelHeight: 250,
    panelCollapsed: false,
    cursorStyle: PREVIOUS_TERMINAL_DEFAULTS.cursorStyle,
    colors: {},
  },
  agent: {
    permissionMode: 'acceptEdits',
    cliPaths: {},
    maxConcurrentSessionsEnabled: true,
    maxConcurrentSessions: 8,
    idleTimeoutEnabled: true,
    idleTimeoutMinutes: 30,
    autoResumeSessionsOnRestart: true,
    executionServers: {},
    execution: {},
    launchOptions: {},
    accounts: { ...DEFAULT_AGENT_ACCOUNTS_CONFIG },
  },
  sidebar: {
    width: 400,
  },
  git: {
    worktreesEnabled: true,
    autoCleanup: true,
    defaultBaseBranch: 'main',
    copyFiles: [],
    initScript: null,
    stopScript: null,
    linkNodeModules: true,
    linkFolders: [],
    holdPromptForInitScript: true,
    prAutoRefresh: true,
    autoFetch: true,
    prBypassCountsAsReady: true,
  },
  mcpServer: {
    enabled: true,
    bindAddress: '127.0.0.1',
  },
  contextBar: {
    showShell: true,
    showVersion: true,
    showElapsed: true,
    showCost: true,
    showToolCalls: true,
    // Agent active-time overlaps conceptually with elapsed time, so it is
    // opt-in by default to keep the bar lean (one row in the common case).
    showAgentActive: false,
    showTokens: true,
    showContextFraction: true,
    showProgressBar: true,
    showRateLimits: true,
  },
  notifications: {
    muted: false,
    appBadge: true,
    sounds: {
      onAgentIdle: 'off',
      onAgentCrash: 'off',
      onPlanComplete: 'off',
      onWorkflowComplete: 'off',
      onWorkflowStalled: 'off',
      onSpawnStalled: 'off',
    },
    customSounds: {},
    desktop: {
      onAgentIdle: true,
      onAgentCrash: true,
      onPlanComplete: true,
      onWorkflowComplete: true,
      onWorkflowStalled: true,
      onSpawnStalled: true,
    },
    toasts: {
      onAgentIdle: true,
      onAgentCrash: true,
      onPlanComplete: true,
      onWorkflowComplete: true,
      onWorkflowStalled: true,
      onSpawnStalled: true,
      durationSeconds: 5,
      maxCount: 5,
    },
    cooldownSeconds: 10,
  },
  backlog: {
    priorities: [
      { label: 'None', color: '#6b7280' },
      { label: 'Low', color: '#3b82f6' },
      { label: 'Medium', color: '#eab308' },
      { label: 'High', color: '#f97316' },
      { label: 'Urgent', color: '#ef4444' },
    ],
    labelColors: {},
  },
  browser: {
    enabled: true,
  },
  hasCompletedFirstRun: false,
  lastSeenReleaseNotesVersion: '',
  lastWhatsNewShownVersion: '',
  artifactsIntroSeen: false,
  skipDeleteConfirm: false,
  skipBoardConfigConfirm: true,
  autoFocusIdleSession: false,
  stopLeftoverProcesses: true,
  stayAwake: true,
  closeIdleBrowsers: true,
  autoUpdate: true,
  windowLightDismiss: 'focused',
  linkClickTarget: 'default',
  artifacts: { onDone: 'keep' },
  hasMigratedWindowLightDismissDefault: false,
  hasMigratedNativeTerminalDefaults: false,
  hasMigratedIdleTimeoutDefault: false,
  hasMigratedSkipBoardConfigConfirmDefault: false,
  hasPurgedSeededDiscoveredModels: false,
  hasAnsweredLanguageSuggestion: false,
  autoNameAskedTaskIds: [],
  autoNameRateLimitPerHour: 60,
  restoreWindowPosition: true,
  windowBounds: null,
  windowMaximized: false,
  popOutBounds: {},
  statusBarPeriod: 'live',
  usageStatsPeriod: 'live',
  usageStatsScope: 'project',
  lastActiveTaskByProject: {},
  workspaceByProject: {},
  collapsedColumnsByProject: {},
  openBoardByProject: {},
  foldedProjects: [],
  commandTerminalWorkspace: null,
  commandTerminalPanel: null,
  commandTerminalPanelByShape: {},
  commandTerminalRail: { width: COMMAND_RAIL_DEFAULT_WIDTH_PX, collapsed: false },
  commandTerminalOpenProjectId: null,
  monitorWorkspace: null,
  discoveredModelsByAgent: {},
  discoveredContextWindowsByAgent: {},
  hotkeyOverrides: {},
  knowledgeGraph: {
    indexingEnabled: true,
    enabled: false,
    localModel: 'granite-r2',
    acceleration: 'auto',
  },
  dictation: {
    enabled: false,
    engineMode: 'auto',
    modelId: null,
    language: 'en',
    autoSubmit: true,
    releaseBufferMs: 250,
    experience: 'popup',
  },
  mobileBridge: {
    // relayMode is deliberately ABSENT, not 'hosted'. ConfigManager.load()
    // deep-merges this default with the parsed config file key-by-key
    // (mobileBridge is not a CONFIG_DICTIONARY_PATHS entry, so it is not
    // replaced wholesale), which means any value set here fills in over a
    // config written before relayMode existed. Seeding 'hosted' therefore
    // defeated resolveRelayUrl's "relayMode missing but relayUrl set =>
    // custom" compat inference (src/shared/mobile-bridge/relay.ts) for exactly the users it
    // was written for: a self-hoster upgrading from the pre-relayMode schema
    // would silently be switched onto the Kangentic-hosted relay. Leaving it
    // undefined lets that inference run. An explicit user choice still
    // persists a concrete mode, and a fresh config with no relayUrl resolves
    // to hosted anyway.
    enabled: false,
    relayUrl: '',
  },
};

// === Agent Commands ===

export interface AgentCommand {
  name: string;         // "code-review"
  displayName: string;  // "/code-review"
  description: string;  // from frontmatter, or empty
  argumentHint: string; // from frontmatter, or empty (e.g. "[all|audit|write]")
  source: 'command' | 'skill';
}

// === Updater ===

/**
 * Where the updater stands, as the Updates page and the rail's Update item draw it.
 * - `idle`: no check has finished yet this run.
 * - `checking`: a check is in flight.
 * - `downloading`: a newer version was found and is downloading.
 * - `ready`: a newer version is downloaded and installs on Restart to update.
 * - `waiting`: Restart to update was asked for while agents work; it restarts once they stop.
 * - `up-to-date`: the last check found nothing newer.
 * - `blocked`: this install cannot update itself until the user acts (`blocked` says why).
 */
export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'ready' | 'waiting' | 'up-to-date' | 'blocked';

/** Why an install cannot update itself, and the one thing the user can do about it. */
export interface UpdateBlockedInfo {
  /** Main's message, translated, shown as written. */
  message: string;
  /** A terminal command that installs the package already downloaded (Linux with no graphical password prompt). */
  installCommand?: string;
  /** The release page to download from by hand, when no command applies. */
  downloadUrl?: string;
}

/**
 * What Restart to update did: the app is restarting, it waits for working
 * agents (phase `waiting`), or there is nothing it can install.
 */
export type UpdateInstallAnswer = 'restarting' | 'waiting' | 'unavailable';

export interface UpdateStatus {
  phase: UpdatePhase;
  /** The newer version found, downloading, downloaded or blocked. Absent when there is none. */
  version?: string;
  /** Markdown release notes for `version`, normalized to a flat string. Empty if none. */
  releaseNotes?: string;
  /** When `version` was published, an ISO 8601 string. */
  releaseDate?: string;
  /** When the last check finished, an ISO 8601 string. */
  lastCheckedAt?: string;
  /** While `waiting`: how many agents are still working. */
  waitingAgentCount?: number;
  /** While `blocked`. */
  blocked?: UpdateBlockedInfo;
  /** The install asks for a password (a Linux update through the package manager, or a Mac app folder the user cannot write). */
  passwordRequired: boolean;
  /** False for a build that cannot update itself at all (a dev run, a build with no update manifest). */
  supported: boolean;
}

/** One published release, as the Updates page lists it. */
export interface ReleaseHistoryEntry {
  /** Without a leading `v`. */
  version: string;
  /** ISO 8601. */
  publishedAt: string;
  /** The release's markdown notes. */
  body: string;
}

export type ReleaseHistoryResult =
  | { ok: true; releases: ReleaseHistoryEntry[] }
  | { ok: false };

// === Host memory pressure (Sentry DESKTOP-16) ===

/** A single reading of host-level memory. See `src/main/diagnostics/host-memory.ts`
 *  for what `commitLimitBytes` / `commitRemainingBytes` mean and why they are
 *  null on every platform but Windows. */
export interface HostMemorySample {
  ts: string;
  platform: NodeJS.Platform;
  /** Windows commit limit; null on every other platform. */
  commitLimitBytes: number | null;
  /** Windows commit remaining; null on every other platform. */
  commitRemainingBytes: number | null;
  physicalTotalBytes: number;
  /** The OS's free figure. On Linux this is MemFree, which excludes page cache and
   *  reads near zero on a healthy machine; read `physicalAvailableBytes` there. */
  physicalFreeBytes: number;
  /** Linux MemAvailable: the kernel's estimate of memory available without
   *  swapping, the honest pressure figure there. Null on every other platform. */
  physicalAvailableBytes: number | null;
  /** Linux swap total and free. Headroom reads RAM plus swap there
   *  (`memoryHeadroom` in host-memory.ts). Null on every other platform, and
   *  absent from samples recorded before these fields existed. */
  swapTotalBytes?: number | null;
  swapFreeBytes?: number | null;
  /** macOS kernel memory pressure level (`kern.memorystatus_vm_pressure_level`):
   *  1 normal, 2 warn, 4 critical. Read off the main thread and reported a tick
   *  late. Null when unknown and on every other platform. */
  memoryPressureLevel?: number | null;
  /** macOS kernel free memory percentage (`kern.memorystatus_level`), read the
   *  same way. It judges the warn level. Null when unknown and off macOS. */
  memoryFreePercent?: number | null;
  /** Windows: Kangentic's own commit, the sum of every Electron process's
   *  `privateBytes` (`app.getAppMetrics()`), so a reading tells Kangentic's
   *  share from everyone else's (Sentry DESKTOP-5P). Null off Windows and
   *  when unread; absent from samples recorded before it existed. */
  appCommitBytes?: number | null;
  /** How many agent sessions were running. Null when unread. */
  liveSessionCount?: number | null;
}

/**
 * The one notice after a crash whose report Sentry accepted
 * (`src/main/analytics/crash-notice.ts`). `app`: the last run crashed; `window`:
 * the main window crashed and reloaded itself in this run. The renderer titles it.
 */
export interface CrashNotice {
  kind: 'app' | 'window';
  /** The dump's own crash time (UTC ISO 8601), or null when it carried none. */
  crashedAt: string | null;
}

/** How this launch is rendering, and whether the user still needs telling. */
export interface GpuGraphicsStatus {
  /** True when Chromium was started with --disable-gpu and --in-process-gpu.
   *  The terminal renderer reads this to stop retrying WebGL forever against
   *  a context it can never get (src/renderer/utils/terminal-webgl.ts). */
  softwareRendering: boolean;
  /** False when Chromium reports WebGL off with no fallback (a Linux with no
   *  usable GPU, Sentry DESKTOP-32), and in software mode. The terminal
   *  renderer then takes the same DOM-only path as `softwareRendering`. Decided
   *  by `createWebglAvailabilityGate` (src/main/diagnostics/gpu-health.ts),
   *  which answers true whenever it cannot tell. */
  webglAvailable: boolean;
  /** `app.getGPUFeatureStatus().webgl` behind that answer: a fixed Chromium
   *  word, or `pending` (the GPU process had not reported in time) or
   *  `software-rendering`. Sent with the terminal's WebGL fallback report so an
   *  environment can be told from a defect. */
  webglFeatureStatus: string;
  /** True exactly once, on the launch that recovered from a GPU-fatal run.
   *  The main window's read consumes it; a pop-out's read always gets false. */
  noticePending: boolean;
}

// === Backlog ===

export const DEFAULT_PRIORITY_CONFIG: Array<{ label: string; color: string }> = [
  { label: 'None', color: '#6b7280' },
  { label: 'Low', color: '#3b82f6' },
  { label: 'Medium', color: '#eab308' },
  { label: 'High', color: '#f97316' },
  { label: 'Urgent', color: '#ef4444' },
];

export interface BacklogTask {
  id: string;
  title: string;
  description: string;
  priority: number;
  labels: string[];
  position: number;
  assignee: string | null;
  due_date: string | null;
  item_type: string | null;
  external_id: string | null;
  external_source: string | null;
  external_url: string | null;
  /** The saved source's `repository` the item was imported from (see `Task.external_repository`). */
  external_repository?: string | null;
  sync_status: string | null;
  external_metadata: Record<string, unknown> | null;
  attachment_count: number;
  created_at: string;
  updated_at: string;
}

export interface BacklogTaskCreateInput {
  title: string;
  description?: string;
  priority?: number;
  labels?: string[];
  pendingAttachments?: Array<{ filename: string; data: string; media_type: string }>;
  assignee?: string;
  dueDate?: string;
  itemType?: string;
  externalId?: string;
  externalSource?: string;
  externalUrl?: string;
  /** The saved source's `repository` (see `Task.external_repository`). */
  externalRepository?: string;
  syncStatus?: string;
  externalMetadata?: Record<string, unknown>;
  /** Issues the item is linked to (a demoted task's). Absent links an imported item to the issue `externalUrl` names. */
  issueLinks?: TaskIssueLink[];
}

export interface BacklogTaskUpdateInput {
  id: string;
  title?: string;
  description?: string;
  priority?: number;
  labels?: string[];
  pendingAttachments?: Array<{ filename: string; data: string; media_type: string }>;
}

export interface BacklogPromoteInput {
  backlogTaskIds: string[];
  targetSwimlaneId: string;
}

export interface BacklogDemoteInput {
  taskId: string;
  priority?: number;
  labels?: string[];
}

// === External Import Types ===

/**
 * Discriminator for board integration providers. Existing values keep
 * snake_case for DB back-compat; new stub providers use plain lowercase.
 * Do not "normalize" casing across providers - existing DB rows rely on
 * the snake_case spellings.
 */
export type ExternalSource =
  | 'github_issues'
  | 'github_projects'
  | 'azure_devops'
  | 'asana'
  | 'jira'
  | 'linear'
  | 'trello'
  | 'obsidian_notes'
  | 'obsidian_checklist'
  | 'gitlab'
  | 'bitbucket'
  | 'script';

export interface ImportSource {
  id: string;
  source: ExternalSource;
  /** The source's display name in Import Tasks. */
  label: string;
  repository: string;
  url: string;
  createdAt: string;
  /**
   * A label put on every backlog item this source imports, on top of the item's
   * own labels. Absent or empty: the import adds none.
   */
  taskLabel?: string;
  /**
   * What the source names, for a provider whose one source type covers more
   * than one kind (a GitLab project or group). Shown in the saved source's
   * subtitle in place of the source type. Absent for every other provider.
   */
  scopeKind?: 'project' | 'group';
  /**
   * The server the source lives on, when it is not the provider's own cloud (a
   * self-managed GitLab), so two servers with the same path read apart.
   */
  host?: string;
}

export interface ExternalIssue {
  externalId: string;
  externalSource: ExternalSource;
  externalUrl: string;
  title: string;
  body: string;
  labels: string[];
  assignee: string | null;
  state: string;
  /**
   * Normalized open/closed bucket, stamped by each adapter's mapper from its own
   * state vocabulary. The Import dialog filters open/closed/all client-side over a
   * single cache bucket, so a state change just re-upserts with a fresh category.
   */
  stateCategory: 'open' | 'closed';
  workItemType?: string;
  /**
   * The id the provider shows people (Linear's `ENG-214`, a Jira key like
   * `ENG-142`), when it differs from `externalId`. Absent on providers whose rows
   * print `#<externalId>`.
   */
  displayId?: string;
  /**
   * The provider's priority as a priority NAME ("Urgent", "High"...). The import
   * matches it against the project's priority scale; no match imports at 0.
   */
  priority?: string;
  /** Due date as `YYYY-MM-DD`, carried to the backlog item on import. */
  dueDate?: string;
  /**
   * The state's place on the provider's board, left to right, so the Import
   * dialog's Status filter lists states in board order. Absent: alphabetical.
   */
  stateOrder?: number;
  createdAt: string;
  updatedAt: string;
  alreadyImported: boolean;
  attachmentCount: number;
  fileAttachments?: Array<FileAttachmentRef>;
}

/**
 * Reference to an attachment to download. `url` is the time-of-fetch URL
 * (good for the immediate download path). `externalRef` is an opaque,
 * adapter-specific identifier the adapter can use to re-resolve a fresh URL
 * at download time -- needed for providers like Asana whose `download_url`
 * expires within ~2 minutes of being returned by the API.
 */
export interface FileAttachmentRef {
  url: string;
  filename: string;
  sizeBytes: number;
  externalRef?: string;
}

export interface ImportFetchInput {
  source: ExternalSource;
  repository: string;
  page: number;
  perPage: number;
  searchQuery?: string;
  state?: 'open' | 'closed' | 'all';
  /**
   * ISO 8601 remote-change watermark. Adapters that support incremental fetch
   * (ADO `System.ChangedDate`, GitHub `since`) return only items changed at or
   * after this instant; adapters without native support ignore it and full-fetch.
   */
  since?: string;
}

export interface ImportFetchResult {
  issues: ExternalIssue[];
  totalCount: number;
  hasNextPage: boolean;
}

export interface ImportExecuteInput {
  source: ExternalSource;
  repository: string;
  /** The saved source being imported from, whose `taskLabel` goes on every item. */
  sourceId?: string;
  /**
   * The Label the Import dialog held. Preferred over a store lookup by
   * `sourceId`, so a source that has not reached disk still stamps its Label.
   */
  taskLabel?: string;
  issues: Array<{
    externalId: string;
    externalUrl: string;
    title: string;
    body: string;
    labels: string[];
    assignee: string | null;
    fileAttachments?: Array<FileAttachmentRef>;
    /** `ExternalIssue.priority`: a priority name matched against the project's scale. */
    priority?: string;
    /**
     * ExternalIssue.workItemType. Stored as the backlog item's type only for a
     * provider whose adapter says the field is a type (`workItemTypeIsItemType`).
     */
    itemType?: string;
    /** See ExternalIssue.dueDate. */
    dueDate?: string;
  }>;
}

export interface ImportExecuteResult {
  imported: number;
  skippedDuplicates: number;
  skippedAttachments: number;
  /**
   * How many items imported without their deferred per-item detail (Azure DevOps
   * comments) because the hydrate step failed. The items themselves are fine, so
   * the import succeeds, but nothing on them would otherwise show the content is
   * missing. Absent on providers that defer nothing.
   */
  detailUnavailable?: number;
  items: BacklogTask[];
}

/** Read the persisted remote-item cache for a source, with no network access. */
export interface ImportCacheQuery {
  source: ExternalSource;
  repository: string;
  /**
   * The project whose cache to read, captured when the user opened the dialog.
   * The main process falls back to the ambient current project when it is absent,
   * but passing it keeps a project switch between the click and the handler's
   * dispatch from pointing the read at another project's database.
   */
  projectId?: string;
}

export interface ImportReconcileInput extends ImportCacheQuery {
  /**
   * 'incremental' (default) fetches only items changed since the cache's
   * high-water mark; 'full' re-fetches everything and prunes items the remote no
   * longer has. An empty cache is always treated as 'full', as is a cache whose
   * provider has no cheap id listing and has gone too long without a full pass.
   */
  mode?: 'incremental' | 'full';
}

export interface ImportCachedResult {
  issues: ExternalIssue[];
}

export interface ImportReconcileResult {
  issues: ExternalIssue[];
  added: number;
  updated: number;
  removed: number;
}

export interface AsanaAuthStatus {
  /** True when a Personal Access Token is saved and validated. */
  connected: boolean;
  email?: string;
  message?: string;
}

/**
 * Whether Kangentic holds a Jira sign-in for the site a pasted link, typed JQL or
 * saved source names. Jira's sign-ins are per site, so the answer depends on the
 * target, unlike Asana's and Linear's account-wide ones.
 */
export interface JiraAuthStatus {
  connected: boolean;
  /** Who the saved sign-in belongs to (an email or username), when known. */
  account?: string;
  /**
   * Why it is not connected: `none` (nothing saved), `ambiguous-site` (the target
   * names no site and several are connected, so a link is needed).
   */
  reason?: 'none' | 'ambiguous-site';
  /** The site the target resolved to. */
  site?: string;
  /** What Connect can fill in again after a rejected token: never a secret. */
  prefill?: BoardConnectPrefill;
  /** False when this build carries no Atlassian OAuth client id, so Cloud offers only the API token. */
  signInAvailable: boolean;
}

/**
 * The non-secret fields a provider's Connect dialog fills in again when it is
 * reopened for a sign-in that stopped working: the site, the method last used,
 * and the email or username. Never a secret.
 */
export interface BoardConnectPrefill {
  site?: string;
  method?: string;
  email?: string;
  username?: string;
}

export interface AsanaSetPatInput {
  token: string;
}

export interface AsanaSetPatResult {
  ok: boolean;
  email?: string;
  error?: string;
}

export interface LinearAuthStatus {
  /** True when a Linear credential (API key or browser sign-in) is saved. */
  connected: boolean;
  kind?: 'api_key' | 'oauth';
  userName?: string;
  /** False when this build carries no OAuth client id, so only the API key is offered. */
  signInAvailable: boolean;
}

export interface LinearSetApiKeyInput {
  apiKey: string;
}

/** The answer to a Connect: saved, cancelled, or Linear's own message for why not. */
export interface LinearConnectResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface LinearTeamSummary {
  id: string;
  /** The issue-id prefix (ENG in ENG-214), and the saved source's repository. */
  key: string;
  name: string;
  /** The team URL a picked team is saved with; the Linear URL parser reads the key from it. */
  url: string;
}

export interface LinearListTeamsResult {
  teams: LinearTeamSummary[];
  /** Linear's message when the list could not load (a revoked key, an expired sign-in). */
  error?: string;
}

/** Which Jira a site runs. Decides the Connect dialog's ways in and the REST paths. */
export type JiraDeployment = 'cloud' | 'datacenter';

/**
 * How Kangentic signs in to a Jira site: an Atlassian API token with an email or
 * Sign in with Atlassian (`oauth`) on Cloud, or a personal access token or a
 * username and password on Data Center.
 */
export type JiraConnectMethod = 'api-token' | 'pat' | 'password' | 'oauth';

export interface JiraSignInInput {
  /** The site the sign-in must be able to open: a host, or any URL on it. */
  site: string;
}

/**
 * The answer to Sign in with Atlassian: saved for the site, cancelled (the user
 * left the waiting screen), or the reason it failed, Atlassian's own text when it
 * gave one.
 */
export type JiraSignInResult =
  | { ok: true; site: string; account: string }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; error: string };

export interface JiraDetectSiteResult {
  /** The site's base URL, normalized (`https://acme.atlassian.net`, a Data Center base with its context path). */
  site: string;
  deployment: JiraDeployment;
}

export interface JiraConnectInput {
  /** A host, or any URL on the site. */
  site: string;
  method: JiraConnectMethod;
  /** Cloud API token only. */
  email?: string;
  /** Data Center password only. */
  username?: string;
  /** The API token, personal access token or password. */
  secret: string;
}

/**
 * Why a Connect failed. The renderer owns the line each code shows. `rejected`
 * is a 401, `unreachable` no usable answer, `captcha` a Data Center site that
 * wants a CAPTCHA before password sign-in, `password-off` a site that refuses
 * password sign-in on API calls, and `invalid` a field the user left empty.
 */
export type JiraConnectErrorCode = 'rejected' | 'unreachable' | 'captcha' | 'password-off' | 'invalid';

export type JiraConnectResult =
  | { ok: true; site: string; account: string }
  | {
      ok: false;
      code: JiraConnectErrorCode;
      /** The site, for the lines that name it. */
      site?: string;
      /** The network's own reason for `unreachable` (an errno such as ENOTFOUND). */
      detail?: string;
    };

/**
 * How a Trello token was made: approved for Kangentic's own API key ("Sign in with Trello"),
 * or for a key from a Trello app the user made.
 */
export type TrelloConnectKind = 'kangentic-key' | 'own-key';

export interface TrelloAuthStatus {
  /** True when a Trello API key and token are saved. */
  connected: boolean;
  kind?: TrelloConnectKind;
  /** False when this build carries no Kangentic API key, so only the user's own key is offered. */
  signInAvailable: boolean;
}

/**
 * A pasted Trello token to check and save. The Connect dialog sends only `own-key`, since
 * Kangentic's key signs in through the browser (`signIn`) with nothing to paste.
 */
export interface TrelloConnectInput {
  kind: TrelloConnectKind;
  /** The user's own key. Ignored for `kangentic-key`, whose key never leaves main. */
  apiKey?: string;
  token: string;
}

/** The answer to a Connect: saved, or Trello's own text and the field it blames. */
export interface TrelloConnectResult {
  ok: boolean;
  field?: 'apiKey' | 'token';
  error?: string;
}

/**
 * The answer to Sign in with Trello on Kangentic's key: saved, cancelled (the user
 * left the waiting screen), or why it failed.
 */
export type TrelloSignInResult =
  | { ok: true }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; error: string };

export interface TrelloOpenApprovalInput {
  kind: TrelloConnectKind;
  /** The user's own key, for `own-key`. */
  apiKey?: string;
}

export interface TrelloBoardSummary {
  id: string;
  /** The id in the board's URL, and the saved source's repository. */
  shortLink: string;
  name: string;
  /** The board URL a picked board is saved with; the Trello URL parser reads the short link from it. */
  url: string;
  /** The board's Workspace, or null for one the token cannot read. */
  workspaceName: string | null;
}

export interface TrelloListBoardsResult {
  boards: TrelloBoardSummary[];
  /** Trello's own text when the list could not load (a revoked token). */
  error?: string;
}

/**
 * Whether Kangentic holds a GitLab sign-in for the server a pasted link or a
 * saved source names. GitLab sign-ins are per server (gitlab.com, or a
 * self-managed instance), like Jira's per site.
 */
export interface GitLabAuthStatus {
  connected: boolean;
  /** `none`: nothing saved for that server. */
  reason?: 'none';
  /** The server's base URL the target resolved to (`https://gitlab.com`, a self-managed base with any path prefix). */
  site?: string;
  /** Who the saved sign-in belongs to (a GitLab username), when known. */
  account?: string;
  /**
   * True when GitLab granted the saved sign-in less than the `api` scope (a
   * `read_api` token from before Kangentic asked for `api`). It still imports, but
   * cannot create a merge request. Absent or false when the scopes are unknown.
   */
  readOnly?: boolean;
  /** What Connect fills in: the server. Never a secret. */
  prefill?: BoardConnectPrefill;
}

/** The server the Connect dialog's Server field names, checked against GitLab. */
export type GitLabDetectServerResult =
  | {
      ok: true;
      /** The server's base URL, normalized. */
      site: string;
      /** True for gitlab.com, whose sign-in Kangentic registers itself. */
      isGitLabCom: boolean;
      /** True when this build can sign in through the browser on this server. */
      signInAvailable: boolean;
    }
  | {
      ok: false;
      /** `not-gitlab`: the server answers, but not as GitLab. `unreachable`: no answer. `invalid`: not a server address. */
      code: 'not-gitlab' | 'unreachable' | 'invalid';
      site?: string;
      /** The network's own reason for `unreachable` (an errno such as ENOTFOUND). */
      detail?: string;
    };

export interface GitLabConnectTokenInput {
  /** A host, a base URL, or any link on the server. */
  site: string;
  token: string;
}

/**
 * Why a Connect failed. `rejected` is GitLab refusing the credential (its own
 * text is in `message`), `unreachable` no usable answer, `not-gitlab` a server
 * that is not GitLab, `invalid` an empty field, `sign-in-failed` a browser
 * sign-in that did not finish (its reason in `message`), `cancelled` a browser
 * sign-in the user stopped waiting for.
 */
export type GitLabConnectErrorCode = 'rejected' | 'unreachable' | 'not-gitlab' | 'invalid' | 'sign-in-failed' | 'cancelled';

export type GitLabConnectResult =
  | { ok: true; site: string; account: string }
  | {
      ok: false;
      code: GitLabConnectErrorCode;
      /** GitLab's own message, shown as sent (`401 Unauthorized`). */
      message?: string;
      /** The server, for the lines that name it. */
      site?: string;
      /** The network's own reason for `unreachable`. */
      detail?: string;
    };

/** Which Bitbucket a server runs: bitbucket.org, or Data Center on the customer's own server. */
export type BitbucketDeployment = 'cloud' | 'datacenter';

export interface BitbucketAuthStatus {
  connected: boolean;
  /** `none`: nothing saved for that server. */
  reason?: 'none';
  /** The server's base URL the target resolved to (`https://bitbucket.org`, a Data Center base with any context path). */
  site?: string;
  deployment?: BitbucketDeployment;
  /** Who the saved sign-in belongs to, when known. */
  account?: string;
  /** What Connect fills in: the server. Never a secret. */
  prefill?: BoardConnectPrefill;
}

/** The server the Connect dialog's Server field names, checked against Bitbucket. */
export type BitbucketDetectServerResult =
  | {
      ok: true;
      /** The server's base URL, normalized. */
      site: string;
      deployment: BitbucketDeployment;
      /** True when this build can sign in through the browser on this server (bitbucket.org with a client id). */
      signInAvailable: boolean;
    }
  | {
      ok: false;
      /** `not-bitbucket`: the server answers, but not as Bitbucket. `unreachable`: no answer. `invalid`: not a server address. */
      code: 'not-bitbucket' | 'unreachable' | 'invalid';
      site?: string;
      /** The network's own reason for `unreachable` (an errno such as ENOTFOUND). */
      detail?: string;
    };

export interface BitbucketConnectTokenInput {
  /** A host, a base URL, or any link on the server. */
  site: string;
  token: string;
  /** Bitbucket Cloud only: the Atlassian account email an API token is sent with. */
  email?: string;
}

/**
 * Why a Connect failed. `rejected` is Bitbucket refusing the credential (its own
 * text is in `message`), `unreachable` no usable answer, `not-bitbucket` a server
 * that is not Bitbucket, `invalid` an empty field, `sign-in-failed` a browser
 * sign-in that did not finish (its reason in `message`), `cancelled` a browser
 * sign-in the user stopped waiting for.
 */
export type BitbucketConnectErrorCode = 'rejected' | 'unreachable' | 'not-bitbucket' | 'invalid' | 'sign-in-failed' | 'cancelled';

export type BitbucketConnectResult =
  | { ok: true; site: string; account: string }
  | {
      ok: false;
      code: BitbucketConnectErrorCode;
      /** Bitbucket's own message, shown as sent. */
      message?: string;
      /** The server, for the lines that name it. */
      site?: string;
      /** The network's own reason for `unreachable`. */
      detail?: string;
    };

export interface ImportCheckCliResult {
  available: boolean;
  authenticated: boolean;
  error?: string;
}

// === Mobile Bridge ===
// This repo's types.ts is deliberately import-free (a dependency-free leaf
// module), so these mirror @kangentic/protocol's CapabilityVerb/roster
// shapes as plain, self-contained types rather than importing them -- keep
// MOBILE_CAPABILITY_VERBS in sync with packages/protocol/src/capabilities/verbs.ts
// (CAPABILITY_VERBS) by hand; there is no shell/file/arbitrary-command verb
// in the protocol, by design (`command-terminal` starts an agent, not a shell;
// `upload-attachment` carries bytes in, never a path, and reads nothing back).
export const MOBILE_CAPABILITY_VERBS = [
  'read-stream',
  'read-board',
  'read-diff',
  'send-user-message',
  'move-task',
  'answer-permission-prompt',
  'interactive-terminal',
  'board-tool-read',
  'board-tool-write',
  'register-push',
  'start-session',
  'pause-session',
  'command-terminal',
  'upload-attachment',
] as const;
export type MobileCapabilityVerb = (typeof MOBILE_CAPABILITY_VERBS)[number];

/**
 * A paired phone's permission level. Full control and View only are presets
 * (`src/shared/mobile-bridge/mobile-permission-levels.ts`); Custom is any other set. The
 * level decides what a launch grants when an update adds a verb: Full gets
 * every new verb, View only gets new view verbs, Custom gets none.
 */
export type MobileAccessLevel = 'full' | 'view' | 'custom';

export interface MobileBridgeStatus {
  enabled: boolean;
  /** False when Electron safeStorage can't genuinely encrypt (no Linux secret store, or safeStorage disabled). The bridge refuses to create or use an identity in that state. */
  secureStorageAvailable: boolean;
  /** Hex-encoded static public key, for display/verification. Never the private key. */
  identityFingerprint: string | null;
  relayUrl: string;
  pairedDeviceCount: number;
  pairingInProgress: boolean;
  /**
   * Aggregate transport state across every paired device's live relay
   * connection: 'connected' if any is connected, else 'connecting' if any
   * is connecting, else 'reconnecting' if any is reconnecting, else
   * 'closed' if any is closed, else 'idle' when there are no sessions.
   * Excludes the ephemeral pairing transport, which has its own error
   * surface via the pairingEnded event. So a paired device whose relay is
   * unreachable does not render as healthy.
   */
  relayState: MobileBridgeTransportState;
}

/** Mirrors @kangentic/protocol's TransportState - re-declared here (not re-exported) so src/shared/types.ts stays free of a protocol-package runtime dependency; only the string union shape needs to match. */
export type MobileBridgeTransportState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

/**
 * What one paired device's row reports. Every transport state plus 'offline':
 * the relay slot is up but no phone is attached to it (no live Noise KK
 * session), which the transport alone cannot express - it reads 'connected'
 * whenever the relay is reachable, phone powered off or not.
 *
 * 'offline' is a presence conclusion, NOT a transport state, so it is
 * deliberately absent from the @kangentic/protocol mirror above; that union
 * must keep matching the package exactly.
 */
export type MobileDeviceConnectionState = MobileBridgeTransportState | 'offline';

export interface MobileStartPairingResult {
  /** The `kangentic-pair://...` URI to render as a QR code. */
  qrUri: string;
  /** ISO 8601. */
  expiresAt: string;
}

/** The longest name a paired phone keeps, in characters: main clamps to it, and the Edit phone field stops at it. */
export const MAX_DEVICE_NAME_LENGTH = 64;

export interface MobilePairedDevice {
  deviceId: string;
  displayName: string;
  capabilities: MobileCapabilityVerb[];
  /** Persisted beside the roster entry; a phone paired before levels existed reads as 'full'. */
  accessLevel: MobileAccessLevel;
  /** True for the phone the mobile dev rig added from a dev build (the Dev badge). Survives a rename. */
  addedByDevRig: boolean;
  /** ISO 8601. */
  pairedAt: string;
  /** Live, not persisted - this device's own connection state (transport refined by whether the phone is actually attached), not the panel-wide aggregate. */
  connectionState: MobileDeviceConnectionState;
  /** ISO 8601, live, not persisted - when `connectionState` last changed, so a row can say "Offline since 3:17 PM" rather than only "Offline". Null before the device's session has opened. */
  connectionStateSince: string | null;
}

export interface MobilePairingSasPayload {
  /** 6-digit short authentication string for the user to compare against the phone's screen. No emoji: the digits alone already carry the full transcript-hash comparison. */
  digits: string;
  /** Hex-encoded, for display only -- the roster entry itself is signed and persisted main-side. */
  phoneStaticPublicKeyHex: string;
}

/** Fired once the phone's sealed confirm frame opens and the device is auto-enrolled - see @kangentic/protocol's pairing/confirm.ts for what that frame does and does not prove. */
export interface MobilePairingConfirmedPayload {
  deviceId: string;
  /** The phone-supplied device name from the pairing handshake, not user-entered - renaming afterward is a separate action (mobile:renameDevice). */
  displayName: string;
}

export interface MobilePairingEndedPayload {
  reason: string;
  /** 'cancelled' is a deliberate user action (Cancel, or the panel closing mid-ceremony) - already obvious from the UI transition back to idle, so the desktop does not surface its reason as a message. Only 'failed' (mismatch, timeout, handshake error) is shown. */
  kind: 'cancelled' | 'failed';
}

// === IPC API Types ===

export interface TaskCreateInput {
  title: string;
  description: string;
  swimlane_id: string;
  labels?: string[];
  priority?: number;
  baseBranch?: string;
  useWorktree?: boolean | null;
  customBranchName?: string;
  model_override?: string | null;
  effort_override?: string | null;
  agent_override?: string | null;
  permission_mode?: PermissionMode | null;
  /** MCP-only initial command, injected once the agent spawns for this task. Not surfaced in the New Task dialog. */
  auto_command?: string | null;
  /** Board Profile to ride (see `Task.profile_id`). Setting this clears the four Advanced pins; they are mutually exclusive. */
  profile_id?: string | null;
  /** Which run mode the task was authored in (see `Task.run_mode`). Omitted defaults to `'column_settings'`, except that pinning any of the four Advanced fields implies `'agent_override'`. */
  run_mode?: TaskRunMode;
  /** Create the task with its column automations paused (see `Task.automations_disabled`). Omitted means not paused. */
  automations_disabled?: boolean;
  /** External origin carried through when promoting an imported backlog item, so import dedup survives promotion. */
  externalId?: string;
  externalSource?: string;
  externalUrl?: string;
  externalRepository?: string;
  pendingAttachments?: Array<{
    filename: string;
    data: string; // base64
    media_type: string;
  }>;
  /** Artifacts the task starts with (see `Task.artifacts`), beside any link its description carries. */
  artifacts?: TaskArtifactInput[];
  /** Who names `artifacts`. Defaults to `user`; MCP passes `agent`. */
  artifactSource?: TaskArtifactSource;
  /**
   * Links already taken off this task (`artifactKey`s), so the description's
   * own links among them are not detected back as the task is created. Only a
   * task moved from another project has any: its removals move with it.
   */
  dismissedArtifacts?: string[];
  /** Issues the task starts linked to (see `Task.issue_links`): a promoted Backlog item's, or a task moved from another project. */
  issueLinks?: TaskIssueLink[];
  /** Preserve an original creation timestamp (UTC ISO 8601) instead of stamping "now". Used when relocating a task to a different project's board. */
  createdAt?: string;
  /** Workflow membership and route, for a task a workflow's Start creates (see `Task.workflow_id`). */
  workflow?: TaskWorkflowMembership;
}

/** The workflow columns of a task, written together. */
export interface TaskWorkflowMembership {
  workflow_id: string;
  workflow_project_id: string;
  route_start_swimlane_id: string | null;
  route_last_swimlane_id: string | null;
  skipped_swimlane_ids: string[];
  /** Its Asked Waits (`Task.wait_swimlane_ids`). Required, so a rewrite of the membership cannot drop them by leaving them out. */
  wait_swimlane_ids: string[];
  canvas_x: number | null;
  canvas_y: number | null;
  plan_approval: PlanApproval | null;
}

export interface TaskUpdateInput {
  id: string;
  title?: string;
  description?: string;
  swimlane_id?: string;
  position?: number;
  agent?: string | null;
  session_id?: string | null;
  worktree_path?: string | null;
  branch_name?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  pr_state?: PRState | null;
  /** Normalized merge readiness of the linked PR (see `Task.pr_merge_readiness`). */
  pr_merge_readiness?: PRMergeReadiness | null;
  /** The linked PR's head (see `Task.pr_head_sha` and its siblings). */
  pr_head_sha?: string | null;
  pr_head_branch?: string | null;
  pr_head_repository?: string | null;
  pr_maintainer_can_push?: boolean | null;
  pr_head_local_sha?: string | null;
  head_sha?: string | null;
  /** The branch the work was pushed to when it differs from `branch_name` (see `Task.pushed_branch`). */
  pushed_branch?: string | null;
  base_branch?: string | null;
  /** The base the worktree was actually cut from (see `Task.resolved_base_branch`). */
  resolved_base_branch?: string | null;
  use_worktree?: number | null;
  labels?: string[];
  priority?: number;
  model_override?: string | null;
  effort_override?: string | null;
  agent_override?: string | null;
  permission_mode?: PermissionMode | null;
  /** Board Profile to ride (see `Task.profile_id`). Setting this clears the four Advanced pins, and setting any of those four clears this. */
  profile_id?: string | null;
  /** Which run mode the task runs in (see `Task.run_mode`). `'agent_override'` clears `profile_id`; `'column_settings'` clears the four pins. Omitted leaves the stored mode alone, unless a pin or profile in the same write implies one. */
  run_mode?: TaskRunMode;
  /** Pause or resume column automations for the task (see `Task.automations_disabled`). A running or paused workflow's task refuses `true`. */
  automations_disabled?: boolean;
  /** Add, remove or rename the task's artifacts (see `Task.artifacts`). Applied in the same transaction as the rest. */
  artifactChanges?: TaskArtifactChanges;
  /** Link or unlink tracker issues (see `Task.issue_links`). Applied in the same transaction as the rest. */
  issueLinkChanges?: TaskIssueLinkChanges;
}

/**
 * Why pasted text cannot be linked as an issue. The renderer shows its own
 * translated line for each; `message` is the English one an agent reads.
 */
export type IssueLinkRefusal = 'empty' | 'own-pull-request' | 'not-an-issue' | 'no-remote' | 'not-found';

/** Result of `IPC.TASK_RESOLVE_ISSUE_LINK`: an issue to link, or why it cannot be. */
export type ResolveIssueLinkResult =
  | { ok: true; link: TaskIssueLink }
  | { ok: false; refusal: IssueLinkRefusal; message: string };

/** Result of `IPC.TASK_RESOLVE_PR` - the on-demand branch->PR resolver. */
export interface TaskResolvePrResult {
  /** The task after resolution (latest pr_url/pr_number/pr_state/pr_merge_readiness), or null if not found. */
  task: Task | null;
  /** True when the task now has a linked PR (whether or not it changed this call). */
  linked: boolean;
  /** Why the resolve ended this way - lets the UI/MCP show an accurate message. */
  reason: PRLinkStatus;
  /**
   * Detail for `resolver-unavailable` / `transient-error`, written by whichever
   * connector degraded (or by the registry when no connector owns the remote).
   * Callers should prefer it over their own wording, which cannot know which
   * hosting provider the repository actually uses.
   */
  message?: string;
}

/**
 * Input for `IPC.TASK_SET_RUNTIME_OVERRIDE`. Either field can be omitted to
 * leave it unchanged; pass `null` to explicitly clear the override (so the
 * task falls back to its swimlane's `model_override`/`effort_override` and
 * ultimately to the agent default).
 */
export interface TaskSetRuntimeOverrideInput {
  taskId: string;
  model?: string | null;
  effort?: string | null;
}

/**
 * Result of `IPC.TASK_SET_RUNTIME_OVERRIDE`. `mode` describes how the change
 * was applied: `restart` = session suspended and respawned with `--resume` and
 * the new launch flags, `persisted` = the override is saved for the next spawn
 * (no live session, nothing changed to a concrete value, or the session already
 * runs at the picked effort, say after a manual `/effort`). A task session is
 * never switched by typing `/model` or `/effort`.
 */
export type TaskSetRuntimeOverrideResult =
  | { ok: true; mode: 'restart' | 'persisted' }
  | { ok: false; reason: string };

/**
 * Input for `IPC.SESSION_INJECT_SETTINGS`. The session-keyed counterpart to
 * `TaskSetRuntimeOverrideInput`, used for transient (command-terminal)
 * sessions that have no task row and no DB persistence. The change is injected
 * live into the running PTY only; there is nothing to persist. `currentModel`/
 * `currentEffort` are the live values so the handler can compute whether each
 * field actually changed before asking the adapter for a slash sequence.
 */
export interface SessionInjectSettingsInput {
  sessionId: string;
  agent: string;
  model?: string | null;
  effort?: string | null;
  currentModel?: string | null;
  currentEffort?: string | null;
}

/**
 * Result of `IPC.SESSION_INJECT_SETTINGS`. `injected` is false when the
 * adapter produced no slash sequence for the requested change (e.g. a no-op
 * delta or an agent with no live-switch slash command).
 */
export type SessionInjectSettingsResult =
  | { ok: true; injected: boolean }
  | { ok: false; reason: string };

export interface TaskSwitchBranchInput {
  taskId: string;
  newBaseBranch: string;
  enableWorktree?: boolean;
}

/** One row of the base picker's list. `local` marks a branch origin does not have. */
export interface GitBranchChoice {
  name: string;
  local: boolean;
}

/**
 * Why a typed base resolved to nothing. `git` means `error` is git's own
 * stderr, shown as written; the others are worded by the renderer, and
 * `error` holds the same in English.
 */
export type GitResolveRefFailure = 'empty' | 'option-shaped' | 'not-a-repo' | 'not-a-base' | 'git';

/**
 * The answer to `git.resolveRef`: a typed base is a branch, a tag or a commit
 * (`src/main/git/base-ref.ts`), or it resolves to nothing and `reason` says why.
 */
export type GitResolveRefResult =
  | { ok: true; kind: 'branch' | 'tag' | 'commit'; sha: string }
  | { ok: false; reason: GitResolveRefFailure; error: string };

export interface TaskUpdateFromBaseInput {
  taskId: string;
}

/**
 * Outcome of the explicit "Pull from <base>" task action: fetch the task's
 * effective base, then fast-forward the task's worktree from `origin/<base>`.
 * This action is the only thing that MOVES a reused worktree - spawn-time
 * freshening deliberately never fast-forwards an existing tree, it only
 * surfaces drift. `cannot-ff` is a normal outcome, not an error: a branch
 * carrying its own commits legitimately stays where it is. `fixed-base` is a
 * base that is a tag or a commit: it does not move, so there is nothing to
 * update from.
 */
export type TaskUpdateFromBaseResult =
  | { status: 'fixed-base'; baseBranch: string; baseKind: 'tag' | 'commit' }
  | { status: 'updated'; baseBranch: string; commitCount: number }
  | { status: 'already-up-to-date'; baseBranch: string }
  | { status: 'cannot-ff'; baseBranch: string; ahead: number; behind: number }
  | { status: 'dirty-tree'; baseBranch: string }
  | { status: 'fetch-failed'; baseBranch: string; reason: string }
  | { status: 'no-remote'; baseBranch: string };

export interface TaskMoveInput {
  taskId: string;
  targetSwimlaneId: string;
  /** The raw `position` to take. Left out, the task goes to the end of the column. */
  targetPosition?: number;
}

/**
 * Who moved a task into a column, as `task_moves` records it. The six move
 * origins `handleTaskMove` takes, plus the writes that place a task without it:
 * a rollback of a failed move, an unarchive, and a create into a column.
 */
export type TaskMoveRecordOrigin =
  | 'renderer'
  | 'agent'
  | 'mobile'
  | 'auto-move'
  | 'workflow'
  | 'automation'
  | 'rollback'
  | 'unarchive'
  | 'create';

/** What a repository write that moves a task records about it. */
export interface TaskMoveProvenance {
  origin: TaskMoveRecordOrigin;
  /** A short why, when the mover knows one ("Back for revisions", "Step done"). */
  reason?: string | null;
  /**
   * An agent's move the owner asked for: any Command Terminal's or any from a
   * client outside Kangentic, which names no session (#1150), or one made in a
   * turn the owner started, whose turn holds a message the owner
   * typed, not one Kangentic typed (`turnStartedByOwner`). Main sets it from the
   * calling session, never from anything the agent passes, and it starts a
   * row's Frequency over as a person's move does (`countRuns`).
   */
  ownerRequested?: boolean;
}

/**
 * A workflow's lifecycle. A `draft` holds its planned tasks in `draft` and has
 * created nothing on any board; Start creates them and makes it `running`.
 * `paused` holds every task's session suspended; `done` is every task in Done.
 * This is the stored state. A running workflow whose every working task a
 * person or the idle timeout paused is SHOWN as paused (`workflowShownState`,
 * `src/shared/workflows/workflow-shown-state.ts`) without its stored state changing.
 */
export type WorkflowState = 'draft' | 'running' | 'paused' | 'done';

/**
 * How a planned task will run, in the task row's own shape, so Start copies
 * them onto the task it creates: the base branch (null is the board's), the
 * Worktree or Project choice (null is the project's setting), and Column
 * Settings with a profile or an agent override. The profile and the four pins
 * exclude each other exactly as on a task (`applyProfileExclusivity`).
 */
export type WorkflowTaskRunSettings = Pick<
  Task,
  'base_branch' | 'use_worktree' | 'run_mode' | 'profile_id' | 'agent_override' | 'model_override' | 'effort_override' | 'permission_mode'
>;

/** One planned task in a workflow that has not started. `key` is local to the draft. */
export interface WorkflowDraftTask extends WorkflowTaskRunSettings {
  key: string;
  title: string;
  description: string;
  /** The project the task is created in; null is the workflow's home project. */
  project_id: string | null;
  /**
   * The board of that project it is created on (#1075); null is the project's
   * home board, which is all a project with one board stores. A task taken in
   * with `existing_task_id` is on whatever board it is on, so its is null.
   */
  board_id: string | null;
  /**
   * A task already on the board that the workflow takes in at Start, instead
   * of creating one. It must still be in To Do then, and it keeps its own run
   * settings: this entry's stay at their defaults.
   */
  existing_task_id: string | null;
  route_start_swimlane_id: string | null;
  route_last_swimlane_id: string | null;
  skipped_swimlane_ids: string[];
  /** Its Asked Waits, as `Task.wait_swimlane_ids`. */
  wait_swimlane_ids: string[];
  labels: string[];
  priority: number;
  canvas_x: number | null;
  canvas_y: number | null;
  /**
   * Its own plan approval, or null to follow its plan columns. Not a run
   * setting: a task taken in with `existing_task_id` may carry one, and Start
   * copies it with the workflow membership.
   */
  plan_approval: PlanApproval | null;
}

/** "blocked waits for blocker", by draft keys. */
export interface WorkflowDraftLink {
  blocker: string;
  blocked: string;
}

export interface WorkflowDraft {
  tasks: WorkflowDraftTask[];
  links: WorkflowDraftLink[];
}

/**
 * A set of linked tasks with its own agent. Lives in its home project's
 * database. Its tasks can sit on other projects' boards; each carries this
 * workflow's id and home project id.
 */
export interface Workflow {
  id: string;
  title: string;
  /** The text it was made from (a source task's title and description), never rewritten. */
  brief: string | null;
  /** The To Do task it was made from, which moves to Done at Start. */
  source_task_id: string | null;
  state: WorkflowState;
  /** The planned tasks until Start; null once started. */
  draft: WorkflowDraft | null;
  /** Which `--kng-chart-N` slot (1 to 6) colors its icon. */
  color_slot: number;
  /** Bumped on every save and edit, so a save over a changed workflow is refused. */
  revision: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** When it was last paused, while it is paused (the picker's "Paused yesterday 18:20"); null otherwise. */
  paused_at: string | null;
  /**
   * The done tasks a person reopened, which paused it (#1334), each with when.
   * It resumes on its own once every one still in it is back in Done after its
   * time. Null for a pause that was no reopen's, and whenever it is not paused.
   */
  reopened_tasks: WorkflowReopenedTask[] | null;
  /** The agent that last ran as the workflow's agent; null until it first starts. Set with a
   *  null `agent_session_id`, it names an agent whose conversation cannot be resumed, so the
   *  next start is a new conversation from the saved plan. */
  agent_name: string | null;
  /** The id that conversation resumes by (`--resume`). Null until the id is known: chosen or
   *  created before launch, or captured once the agent reports it. Resume reads only this. */
  agent_session_id: string | null;
  /** The checkout that conversation ran in, where the agent CLI keeps its history; null until it first starts. */
  agent_cwd: string | null;
  /**
   * Where that conversation's CLI ran when it was not this machine, as JSON
   * (`StoredCliTarget`): a WSL distro, whose home holds the history. Null for
   * this machine.
   */
  agent_cli_target: string | null;
  /**
   * Registered projects the workflow agent asked to read
   * (`kangentic_request_project_access`), beyond its home project and the projects
   * its tasks are on, which it always reads. Kept, so a resume reads them too.
   */
  agent_read_project_ids: string[];
  /**
   * Legacy: the whole-workflow plan approval older versions let the user pick.
   * Nothing writes it any more. `adoptLegacyPlanApproval` copies a value left
   * here onto each unfinished task, then clears it; until then the resolvers
   * read it between the task's own value and its plan columns.
   */
  plan_approval: PlanApproval | null;
}

/** A done task a person moved out of Done, which paused its workflow, and when (UTC ISO). */
export interface WorkflowReopenedTask {
  taskId: string;
  reopenedAt: string;
}

/**
 * Pushed when a reopen pauses a workflow, or its reopened tasks being back in
 * Done resume it (#1334), for the "Workflow paused" and "Workflow resumed" toasts.
 */
export interface WorkflowReopenNoticeEvent {
  /** The workflow's home project. */
  projectId: string;
  workflowId: string;
  kind: 'paused' | 'resumed';
  /** The reopened tasks the notice names ("Task #15"). */
  taskDisplayIds: number[];
}

/** A workflow task whose agent its workflow's Pause or Resume could not stop or bring back. */
export interface WorkflowAgentFailure {
  projectId: string;
  taskId: string;
  displayId: number;
}

/**
 * A board task a plan took in that was already in Done (or archived) when the
 * workflow started. Start counts it as finished instead of refusing the plan:
 * it joins in Done, and a link where it waits is dropped.
 */
export interface WorkflowFinishedTakeIn {
  projectId: string;
  taskId: string;
  displayId: number;
}

/** What a workflow's Start did beyond starting it. */
export interface WorkflowStartReport {
  /** Taken-in tasks that were already done, which joined as finished. */
  countedFinished: WorkflowFinishedTakeIn[];
}

/** What a workflow's Pause did to its tasks' agents. */
export interface WorkflowPauseReport {
  /** Agents that were live and are now paused. */
  paused: number;
  /** Tasks that had no live agent, so there was nothing to pause. */
  notLive: number;
  /** Tasks whose pause threw: their agents may still be running. */
  failed: WorkflowAgentFailure[];
}

/** What a workflow's Resume did to its tasks' agents. */
export interface WorkflowResumeReport {
  /** Paused agents brought back on their conversations. */
  resumed: number;
  /**
   * Starts accepted for tasks in an agent column that had none. Counted before
   * the start runs: one its own gates then skip, or that fails, shows the
   * spawn-blocked notice instead.
   */
  started: number;
  /** Tasks whose agent was already live, left alone. */
  alreadyRunning: number;
  /** Tasks whose resume or start failed. Each also shows its own spawn-blocked notice. */
  failed: WorkflowAgentFailure[];
}

/** What a workflow's delete may also do: take its tasks that never started with it. */
export interface WorkflowDeleteOptions {
  /** Delete its tasks still in To Do that never had a session or a worktree. Off when absent. */
  deleteNeverStarted?: boolean;
}

/** A task its workflow's delete could not delete. It stays in To Do as an ordinary task. */
export interface WorkflowDeleteFailure {
  projectId: string;
  taskId: string;
  displayId: number;
  /** The delete's error message. */
  reason: string;
}

/** What a workflow's delete did to its tasks that never started. Both empty when not asked. */
export interface WorkflowDeleteReport {
  deleted: number;
  failed: WorkflowDeleteFailure[];
}

/**
 * One column between To Do and Done on a workflow task's board, as the
 * Workflows view's route rail draws it. Every such column has a step, on the
 * route or not, so the rail shows the whole board in order.
 */
export interface WorkflowRouteStep {
  swimlaneId: string;
  name: string;
  color: string | null;
  icon: string | null;
  /**
   * `done`: the task left it; `current`: the task is in it; `ahead`: on the
   * route, not reached; `skipped`: off the route.
   */
  state: 'done' | 'current' | 'ahead' | 'skipped';
  /** When the task last left this column, for a `done` step. */
  finishedAt: string | null;
  /**
   * Whether the card waits for the user here once the column's agent is done:
   * `board` when the column's own rows make it a person's gate (always on,
   * locked), `asked` for the task's own Wait, null for neither.
   */
  wait: WorkflowStepWait;
  /**
   * Set when the column runs the task in plan mode once its Board Profile is
   * folded in, on the route or skipped (#1352): its Wait is then the task's plan
   * approval, and `wait` is never `asked`. Null for any other column. Left out
   * where only the board's own track reads the steps.
   */
  plan?: WorkflowStepPlan | null;
}

/** See `WorkflowRouteStep.wait`. */
export type WorkflowStepWait = 'asked' | 'board' | null;

/** A plan-mode step of a workflow task's route; see `WorkflowRouteStep.plan`. */
export interface WorkflowStepPlan {
  /** The agent that would run the task there declares `supportsPlanAutoApproval`. */
  canApprove: boolean;
  /** That agent's display name, for the reason its plans always wait. */
  agentName: string;
}

/** A board's To Do or Done column: an end of every task's journey on that board. */
export interface WorkflowColumnEnd {
  swimlaneId: string;
  name: string;
  color: string | null;
  icon: string | null;
}

/**
 * A board's two journey ends, which a card's step track draws before and after
 * the route (To Do first, Done last); null where the board has no such column.
 */
export interface WorkflowBoardEnds {
  todo: WorkflowColumnEnd | null;
  done: WorkflowColumnEnd | null;
}

/** Where a workflow task is: `planned` exists only in a workflow that has not started. */
export type WorkflowTaskPlace = 'planned' | 'todo' | 'working' | 'done';

/**
 * A board task outside the workflow that Add blocker offers: picking it makes
 * the task wait for it, and it joins the workflow where it is.
 */
export interface WorkflowJoinCandidate {
  projectId: string;
  taskId: string;
  displayId: number;
  title: string;
  place: 'todo' | 'working';
  /** The column it is in. */
  column: { name: string; color: string | null; icon: string | null };
  /** The board it is on, by name; null in a project with one board. */
  boardName: string | null;
}

/**
 * One task of a workflow as the Workflows view reads it. `key` is the node id:
 * the draft key before Start, the task id after.
 */
export interface WorkflowViewTask {
  key: string;
  projectId: string;
  /** The board it is on, or will be on once created. Null when its project's columns cannot be read. */
  boardId: string | null;
  /** The board task, once created. A home-project card reads its live row from the board store by id. */
  task: Task | null;
  /** The planned task, while the workflow has not started. */
  planned: WorkflowDraftTask | null;
  title: string;
  displayId: number | null;
  place: WorkflowTaskPlace;
  /** The column it is in, once created. */
  swimlaneId: string | null;
  steps: WorkflowRouteStep[];
  /** Where a hand placed its card on the canvas; null is the automatic layout. */
  canvasX: number | null;
  canvasY: number | null;
  /**
   * Tasks it waits for that the read could not name: their links hold, but their
   * project's database would not open. Not in `WorkflowDetail.links`, which only
   * joins tasks the detail has. 0 before Start.
   */
  unnamedBlockerCount: number;
  /**
   * Why its running workflow stalled on it (its recovery ran out, a pause
   * stopped it, or it cannot start), while that holds; null otherwise.
   */
  stallReason: string | null;
  /** Its plan approval and where it comes from; null when no column on its route runs in plan mode. */
  planApproval: TaskPlanApproval | null;
}

/**
 * A workflow task's plan approval as main resolves it (`taskPlanApproval`,
 * `src/shared/workflows/plan-approval.ts`): what the task carries, what its plan columns
 * give, and what happens. The inspector, the decision each session's approver
 * reads, and the MCP tools all read this one shape.
 */
export interface TaskPlanApproval {
  /** What the task carries (`Task.plan_approval`); null follows its plan columns. */
  set: PlanApproval | null;
  /** What happens. */
  value: PlanApproval;
  /** What its plan columns give with nothing set: Automatic only when every one is, and runs an agent that can approve plans. */
  columnValue: PlanApproval;
  /** Some plan column on its route runs an agent whose plans Kangentic can approve. */
  canApprove: boolean;
  /** The plan column that decided `columnValue`, and its board's name. */
  column: { name: string; boardName: string };
  /** The agent that cannot approve plans, when `canApprove` is false. */
  agentName: string | null;
  /**
   * When `canApprove` is true: the agent of a plan column on its route that
   * Kangentic cannot approve plans for, whose plans wait even with Automatic;
   * null when every plan column's agent can.
   */
  waitingAgentName: string | null;
  /** In Done, or past its last plan column: nothing it sets changes anything now. */
  passed: boolean;
}

/** "blocked waits for blocker", by `WorkflowViewTask.key`. */
export interface WorkflowViewLink {
  blockerKey: string;
  blockedKey: string;
}

/** A started task a plan makes wait for another, which Start resets to To Do. */
export interface WorkflowStartedWaiter {
  projectId: string;
  taskId: string;
  displayId: number;
}

/** What the Workflows view draws for one workflow. */
export interface WorkflowDetail {
  workflow: Workflow;
  homeProjectId: string;
  tasks: WorkflowViewTask[];
  links: WorkflowViewLink[];
  /** Each project a task is on, by id; more than one is a workflow across boards. */
  projectNames: Record<string, string>;
  /** The name of each board a task is on, by board id. Only boards of a project that has several. */
  boardNames: Record<string, string>;
  /** The home project's home board, where a planned task that names no board goes. Null when its columns cannot be read. */
  homeBoardId: string | null;
  /**
   * The To Do and Done columns of each board a task is on, by board id: the two
   * ends a card's step track draws, and the Done color a Done card wears (its
   * own board's, not the open board's).
   */
  boardEnds: Record<string, WorkflowBoardEnds>;
  /** The started tasks Start would reset to To Do. Empty once started. */
  startedWaiters: WorkflowStartedWaiter[];
}

/** What the Workflows view's agent pane shows: the workflow's own agent, or why it has none. */
export interface WorkflowAgentStatus {
  /** Its session, running, queued or paused; null when it has none. */
  session: Session | null;
  /** Why the workflow agent cannot run, written for the user; null when it can. */
  unavailable: string | null;
  /** True when nothing started because the Workflow agent setting is not complete
   *  (`workflowAgentSetupGap`): the pane asks for it instead. */
  setupNeeded: boolean;
  /** True when an open started nothing because the workflow has a plan and no workflow agent
   *  has ever run (another session created it over MCP): the pane offers Ask for changes,
   *  which starts the agent on the saved plan. */
  startsOnRequest: boolean;
}

/** One row of the Workflows picker, with the counts the header shows. */
export interface WorkflowSummary {
  workflow: Workflow;
  taskCount: number;
  doneCount: number;
  /** Started and not done. */
  inProgressCount: number;
  /** In To Do with nothing left to wait for: starts when an agent slot is free. */
  queuedCount: number;
  /** In To Do, waiting for a task that is not done. */
  blockedCount: number;
  /**
   * In To Do and never started: no session ever, no worktree, never in another
   * column. The Delete confirm offers to delete these with the workflow. 0 before Start.
   */
  neverStartedCount: number;
  /**
   * Each created task as a board card shows it, by task id: what its footer
   * says it waits for, and where a person may drag it. Empty before Start.
   */
  boardTasks: Record<string, WorkflowBoardTask>;
  /** The workflow's own agent as its picker row names it; null when it has no session. */
  agent: WorkflowAgentSummary | null;
  /** The tasks a running workflow is stalled on, and why, for the rail's amber mark. Empty otherwise. */
  stalledTasks: WorkflowStalledTask[];
  /** Projects holding its tasks that are hidden because their SSH host was removed: why it is paused and cannot resume. */
  hiddenBoards: string[];
  /**
   * The started tasks past To Do whose agent a person or the idle timeout
   * paused, and that have no live agent. When they are every such task, the
   * workflow reads Paused though its stored state is running
   * (`workflowShownState`). Empty for a draft.
   */
  pausedTasks: WorkflowPausedTask[];
}

/** A workflow task whose agent is paused, and who paused it. */
export interface WorkflowPausedTask {
  taskId: string;
  displayId: number;
  /** The column the task sits in. */
  columnName: string;
  /** `user` for a Pause, `auto` for the idle timeout. */
  suspendedBy: Extract<SuspendedBy, 'user' | 'auto'>;
  /**
   * When its agent was paused (UTC ISO), from its session record, or null
   * when the record is not found. The list's Duration stops at the latest.
   */
  pausedAt: string | null;
}

/**
 * A board card whose agent is paused, as its project's row in the project
 * sidebar lists it: the card's latest session is suspended, by anyone, and its
 * start did reach an agent. The same cards whose footer reads Paused or Paused
 * while idle.
 */
export interface ProjectPausedTask {
  taskId: string;
  displayId: number;
  title: string;
  /** The column the card sits in. */
  columnName: string;
  /** The board that column is on. */
  boardId: string | null;
  /** `auto` reads "Paused while idle"; any other cause reads "Paused". */
  suspendedBy: SuspendedBy | null;
}

/** Every project's paused cards, keyed by project id, in board order. A project with none is absent. */
export type PausedTasksByProject = Record<string, ProjectPausedTask[]>;

/** One row of the Workflows page's list: a workflow of any project, finished ones included. */
export interface WorkflowListEntry {
  /** The project whose database holds the workflow. */
  homeProjectId: string;
  /** The projects its tasks live in, home first. */
  projectIds: string[];
  summary: WorkflowSummary;
}

/** A task a running workflow is stalled on. */
export interface WorkflowStalledTask {
  taskId: string;
  displayId: number;
  reason: string;
}

/** A workflow's own agent, for the picker's note ("Agent idle, last message 10:44"). */
export interface WorkflowAgentSummary {
  /** `active` mid-turn, `idle` waiting for the user, `paused` suspended. */
  state: 'active' | 'idle' | 'paused';
  /** When its last turn ended in this run of the app (ISO); null when none was seen. */
  lastReplyAt: string | null;
  /**
   * The agent's session, when it is a new conversation started because the
   * earlier one could not be resumed; null otherwise. The agent pane says so
   * while that session is the one it shows, until the line is closed or the
   * agent next resumes normally. On the summary, not `WorkflowAgentStatus`,
   * because the start-over happens after the pane's open has answered, and
   * only the summary is pushed again.
   */
  startedOverSessionId: string | null;
}

/** A started workflow's task as its board card shows it: the footer and the lock. */
export interface WorkflowBoardTask {
  /** The task's #N ticket number, for the Workflows list's Activity tip ("#31 Asking you a question"). */
  displayId: number;
  /**
   * The tasks it waits for that are not done, as the footer names them: "#413",
   * or "a task" for one whose project's database would not open.
   */
  waitingFor: string[];
  /** It has a link, either way: the strip's links button and hover show them only then. */
  hasLinks: boolean;
  /** Why its running workflow stalled on it, while that holds; null otherwise. */
  stallReason: string | null;
}

/**
 * A task the Workflows view adds (Add task) or edits before Start (the Edit
 * Task window). The run settings are optional: omitted on an add is the
 * default (Column Settings, the board's base branch), omitted on an edit is
 * left as it is.
 */
export interface WorkflowTaskInput extends Partial<WorkflowTaskRunSettings> {
  title: string;
  description?: string;
  labels?: string[];
  priority?: number;
  /**
   * The project it goes to; omitted is the workflow's home project. Fixed once
   * the task exists. Changing it on a planned task resets its route to every
   * column of the new project's home board, and its base branch and profile,
   * which belong to the old one, unless the same edit sets them.
   */
  projectId?: string | null;
  /**
   * The board of that project; omitted is its home board. Changing it on a planned
   * task resets its route, as changing the project does.
   */
  boardId?: string | null;
}

/** A card's place on the canvas, by `WorkflowViewTask.key`. */
export interface WorkflowCanvasPosition {
  key: string;
  x: number;
  y: number;
}

/**
 * A task a workflow replaced at Start: the To Do task it was made from, which
 * Start moved to Done. Named by the workflow's current title and color, so the
 * line under the Done row follows a rename and outlives the workflow finishing.
 */
export interface WorkflowSupersession {
  sourceTaskId: string;
  workflowId: string;
  title: string;
  colorSlot: number;
}

/** Pushed when a workflow or its tasks change, so every window that shows it reloads it. */
export interface WorkflowChangedEvent {
  /** The workflow's home project. */
  projectId: string;
  workflowId: string;
}

/** Pushed when every task in a workflow reaches Done. */
export interface WorkflowCompletedEvent {
  workflowId: string;
  title: string;
  taskCount: number;
  /** The workflow's home project. */
  projectId: string;
}

/** Pushed when a running workflow stalls on one of its tasks, for the Workflow Stalled toast. */
export interface WorkflowStalledEvent {
  workflowId: string;
  /** The task's own project, which may not be the workflow's home. */
  projectId: string;
  taskId: string;
  taskTitle: string;
  /** Why it stalled, as the notice and the task's mark say it. */
  reason: string;
}

/**
 * "blocked waits for blocker to reach Done". Stored in the workflow's home
 * project database; either end can be a task in another project, so there is
 * no foreign key to tasks and a delete removes its links in code.
 */
export interface TaskLink {
  id: string;
  workflow_id: string;
  blocker_project_id: string;
  blocker_task_id: string;
  blocked_project_id: string;
  blocked_task_id: string;
  created_at: string;
}

/**
 * One `task_moves` row: a task entering a column. Leaves out
 * `owner_requested` on purpose: only `countRuns` reads it, in SQL.
 */
export interface TaskMoveRecord {
  id: string;
  task_id: string;
  /** Null when the task was born into the column. */
  from_swimlane_id: string | null;
  to_swimlane_id: string;
  origin: TaskMoveRecordOrigin;
  reason: string | null;
  at: string;
}

export interface TaskUnarchiveInput {
  id: string;
  targetSwimlaneId: string;
  /**
   * Where in the target lane the restored task lands, as an index into the
   * lane's position order. Omitted, it goes last. The board passes one for a
   * card dragged out of Done onto a lane: the slot that lane's cards parted at.
   */
  position?: number;
}

/**
 * Some of the archived tasks, newest first, plus the authoritative total
 * archived count: a page of the phone's Done column, and the base of the
 * board's own preview below.
 */
export interface ArchivedTasksPreview {
  totalCount: number;
  tasks: Task[];
}

/**
 * Result of `tasks.listArchivedPreview(limit)`: the newest `limit` archived
 * tasks of each board. The board hydrates from this small payload instead of the full archive
 * (which can be many MB); the full list loads lazily only when the Completed
 * dialog opens.
 */
export interface BoardArchivedPreview extends ArchivedTasksPreview {
  /**
   * How many archived tasks NOT in `tasks` carry each label, so the board can
   * list and count every label without loading those tasks. Pairs, not an
   * object, because a label is free text and may be named `constructor`.
   */
  olderLabelCounts: Array<[label: string, count: number]>;
  /** How many archived tasks NOT in `tasks` each board has, by board id. A board with none is absent. */
  olderCountByBoard: Record<string, number>;
}

export interface TaskBulkDeleteFailure {
  id: string;
  error: string;
}

export interface TaskBulkDeleteResult {
  deleted: number;
  failures: TaskBulkDeleteFailure[];
}

export interface TaskBulkDeleteProgress {
  completed: number;
  total: number;
  failures: TaskBulkDeleteFailure[];
}

export interface SwimlaneCreateInput {
  /** The board to add the column to. Absent for the project's home board. */
  board_id?: string;
  name: string;
  description?: string | null;
  color?: string;
  icon?: string | null;
  is_archived?: boolean;
  permission_mode?: PermissionMode | null;
  auto_spawn?: boolean;
  auto_command?: string | null;
  auto_command_mode?: AutoCommandMode;
  first_message_enabled?: boolean;
  first_message?: string | null;
  first_message_filter?: AutomationTaskFilter | null;
  first_message_condition?: string | null;
  plan_exit_target_id?: string | null;
  plan_approval?: PlanApproval;
  agent_override?: string | null;
  model_override?: string | null;
  effort_override?: string | null;
  handoff_context?: boolean;
  session_target?: SessionTarget;
  session_spawn_strategy?: SessionSpawnStrategy;
  max_agents?: number | null;
}

export interface SwimlaneUpdateInput {
  id: string;
  name?: string;
  description?: string | null;
  color?: string;
  icon?: string | null;
  position?: number;
  is_archived?: boolean;
  is_ghost?: boolean;
  permission_mode?: PermissionMode | null;
  auto_spawn?: boolean;
  auto_command?: string | null;
  auto_command_mode?: AutoCommandMode;
  first_message_enabled?: boolean;
  first_message?: string | null;
  first_message_filter?: AutomationTaskFilter | null;
  first_message_condition?: string | null;
  plan_exit_target_id?: string | null;
  plan_approval?: PlanApproval;
  agent_override?: string | null;
  model_override?: string | null;
  effort_override?: string | null;
  handoff_context?: boolean;
  session_target?: SessionTarget;
  session_spawn_strategy?: SessionSpawnStrategy;
  max_agents?: number | null;
}

export interface ActionCreateInput {
  name: string;
  type: ActionType;
  config_json: string;
}

export interface ActionUpdateInput {
  id: string;
  name?: string;
  type?: ActionType;
  config_json?: string;
}

export interface ProjectCreateInput {
  name: string;
  path: string;
  github_url?: string;
  default_agent?: string;
  default_model?: string | null;
  default_effort?: string | null;
  /** A project whose repo is on an SSH host (#913): `path` is its local shell folder. */
  remote?: ProjectRemote | null;
}

/** Optional overrides for project creation at open-by-path time (the Add project dialog). */
export interface ProjectOpenByPathOverrides {
  name?: string;
  defaultAgent?: string;
}

/** Optional native folder-picker dialog customization (dialog.selectFolder). */
export interface SelectFolderOptions {
  title?: string;
  buttonLabel?: string;
  /** macOS only; ignored on Windows/Linux. */
  message?: string;
  defaultPath?: string;
}

/** Optional native file-picker dialog customization (dialog.selectFile). */
export interface SelectFileOptions {
  title?: string;
  buttonLabel?: string;
  /** The folder the dialog opens in. A leading `~` is the home folder. A folder that is not there falls back to home. */
  defaultPath?: string;
}

/**
 * Read-only probe of a candidate project folder, returned by
 * `projects.probePath`. Drives the Add project dialog's git verdict and
 * already-registered branch before any project is actually created.
 */
export interface ProjectPathProbe {
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  isInsideWorktree: boolean;
  /**
   * False for an unborn HEAD (a freshly initialised repo) and for anything
   * that is not a git repo. A repo with no commits cannot have a worktree
   * (`git worktree add` has no ref to start from), so the branch hint reads
   * this to say "runs in the project folder" instead of promising one.
   */
  hasCommits: boolean;
  /** Current branch name, or null when not a git repo or HEAD is unreadable. */
  currentBranch: string | null;
  /** The folder's basename, offered as the dialog's default project name. */
  suggestedName: string;
  /** id of an already-registered project at this exact path, or null. */
  alreadyRegisteredProjectId: string | null;
}

/**
 * Outcome of `projects.ensureGit`.
 *
 * `ok` is false only for a genuine failure (git missing, permission denied). A folder
 * that was already covered by a repo - its own or a parent's - is `ok: true` with
 * `created: false`, so the caller can stay silent instead of reporting a non-problem.
 */
export interface ProjectEnsureGitResult {
  ok: boolean;
  /** True only when `git init` actually ran. */
  created: boolean;
  error: string | null;
}

/** Runs a program on an SSH host to completion. A non-zero exit is an answer, not a rejection. */
export type RemoteProgramRunner = (file: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string }>;

/** A file a CLI on an SSH host lists its sessions in. See `AgentParser.remoteTranscriptIndex`. */
export interface RemoteTranscriptIndex {
  /** The file, as the path its reader builds in this computer's mirror of the host's home. */
  path: string;
  /** The folder on the host this session runs in. Two sessions in one folder cannot tell their new lines apart. */
  folder: string;
  /** The ids of the live sessions in `folder` that lines of the file name. A torn last line is skipped. */
  sessionIdsIn(text: string): readonly string[];
}

/** How to export a transcript on an SSH host. See `AgentParser.remoteTranscriptSnapshot`. */
export interface RemoteTranscriptSnapshot {
  /** The CLI, as the host's shell finds it. Its standard output is the export. */
  file: string;
  args: readonly string[];
  /** The folder on the host it runs in. */
  cwd: string;
  /** Where the copy goes, in this computer's mirror of the host's home. */
  localPath: string;
}

/**
 * A transcript whose name only the host can say: the CLI puts a timestamp in it that the session's id does
 * not give. The host walks `directory`, newest name first, for a file `fileName` matches, and sends its bytes
 * to `localPath`. The host never says what it found, so nothing it sends picks a path on this computer.
 */
export interface RemoteTranscriptSearch {
  /** The folder to search, as the path its reader builds in this computer's mirror of the host's home. */
  directory: string;
  /** How many levels of subfolders below `directory` are searched. */
  depth: number;
  /** The source of a regular expression, tested against a file's name. */
  fileName: string;
  /** Where the copy goes on this computer, under a name the agent's own readers match. */
  localPath: string;
}

/** A transcript file by its path, or the search that finds it. See `AgentParser.remoteTranscriptFiles`. */
export type RemoteTranscriptFile = string | RemoteTranscriptSearch;

/** A folder on the host to copy before the agent starts. See `AgentParser.remoteResumeSeed`. */
export interface RemoteResumeSeed {
  /** The folder to copy, as this computer names it. */
  source: string;
  /** Where the copy goes, as this computer names it. Left alone when it is already there. */
  target: string;
}

/**
 * `AdapterRuntimeStrategy.historyView`: the agent's own keys for showing its whole
 * conversation as ordinary terminal text. Measured per agent: a key typed into the
 * wrong view lands in the prompt.
 */
export interface AgentHistoryView {
  /** Enters the agent's own history view, and leaves it, including once it is written out. */
  readonly toggleKeys: string;
  /** From the history view, writes the conversation into the terminal's normal buffer. */
  readonly writeOutKeys: string;
  /** Whether the screen shows the history view. `screenRows` are the visible rows, top first. */
  isShowing(screenRows: readonly string[]): boolean;
}

/** What `sessions.openHistoryView` did. Only `'opened'` changed the terminal. */
export type HistoryViewOpenResult =
  | 'opened'
  /** The session's agent declares no history view. */
  | 'unsupported'
  /** The session is not on the alternate screen, so a search already reaches its history. */
  | 'not-fullscreen'
  | 'not-running'
  /** The keys went out and the agent did not answer them in time. Nothing is left open. */
  | 'did-not-open'
  /**
   * The toggle changed the screen, but `isShowing` never recognized the history
   * view: most likely the agent changed how that view looks. The toggle went out
   * again to put the agent back, and main reports it so the change gets noticed.
   */
  | 'unrecognized-view';

/**
 * A screen an agent CLI draws before it starts and then waits on, named by its
 * adapter from the CLI's own measured words (`AgentParser.namesStartupScreen`).
 * Sent as the launch report's `startup_screen` tag, so a launch that showed one
 * says which instead of `other`.
 *
 *  - `bypass_warning`: Claude Code's "running in Bypass Permissions mode" warning.
 *  - `trust_prompt`: a folder trust prompt, Claude Code's "Is this a project you
 *    created or one you trust?" ("Trust this folder?" by 2.1.358), Codex's "Trust this
 *    folder?" or Antigravity's "Do you trust the contents of this project?".
 *  - `mcp_approval`: Claude Code's "New MCP server found in this project".
 *  - `hooks_review`: Codex's "Hooks need review" for hooks new or changed since trusted.
 *  - `model_migration`: Codex's "Codex just got an upgrade. Introducing ...".
 *  - `sign_in`: a sign-in screen, Antigravity's "Select login method:".
 */
export const AGENT_STARTUP_SCREENS = ['bypass_warning', 'trust_prompt', 'mcp_approval', 'hooks_review', 'model_migration', 'sign_in'] as const;
export type AgentStartupScreen = typeof AGENT_STARTUP_SCREENS[number];

/** The states a CLI's program status record can name, beside `clear`, which only takes a record back. */
export const PROGRAM_STATUS_STATES = ['idle', 'working', 'blocked', 'done', 'error'] as const;
export type ProgramStatusState = typeof PROGRAM_STATUS_STATES[number];

/**
 * What a CLI's own status records said over a session's whole life
 * (`StreamOutputParser.statusFacts`). Fixed words only: the launch and session-id
 * reports send both as tags (`status_working`, `screen_before_exit`).
 */
export interface ProgramStatusFacts {
  /**
   * Whether a turn ever ran, by the session's own records: `yes` once one read `working`, `no`
   * when some were read and none did, a startup dialog's included, and `no_records` when none was
   * read, which proves nothing unless the CLI writes one for every turn (`streamOutput.recordsEveryTurn`).
   */
  readonly working: 'yes' | 'no' | 'no_records';
  /**
   * The newest screen a record named: a startup dialog (`startup_dialog` for one with no name
   * here), or the session's own state. A `clear` changes nothing, since a CLI writes one as it
   * exits. `unknown` when no record named one, or named it with a word not listed here.
   */
  readonly lastScreen: AgentStartupScreen | 'startup_dialog' | ProgramStatusState | 'unknown';
}

/** Minimal parsing interface for agent-specific runtime behavior. */
export interface AgentParser {
  /**
   * Detect whether the agent has produced its first meaningful output.
   * Called on each PTY data flush. A match times the boot geometry re-assert
   * only: the launch overlay waits for evidence no shell can fake (see
   * `AgentOutputTracker`), because a shell's startup frame can carry the very
   * escape a detector matches. See `AgentAdapter.detectFirstOutput`.
   */
  detectFirstOutput(data: string): boolean;
  /**
   * Optional: extract the configured model from a spawned command so the board
   * card can show a friendly model name immediately, before the agent reports
   * its own via status.json / stream telemetry. Returns `{ id, displayName }`
   * (e.g. `claude-opus-4-8` -> "Opus 4.8"), or null when no explicit model is
   * encoded. The agent's live telemetry overrides the seeded value, so a later
   * `/model` change stays accurate. See `AgentAdapter.configuredModelFromCommand`.
   */
  configuredModelFromCommand?(command: string): { id: string; displayName: string } | null;
  /** How this agent exposes runtime state (activity detection + session ID capture). */
  runtime: AdapterRuntimeStrategy;
  /**
   * Remove monitoring hooks injected by this adapter from the project's
   * settings file. Called on session exit and suspend to prevent hook
   * accumulation across sessions. `directory` is the cwd the session's
   * command was built for and `sessionId` the session releasing its hold:
   * an adapter that writes a folder-shared file strips it only when the
   * folder's last session releases, and a second release of one session
   * (suspend, then exit) is a no-op. See `AgentAdapter.removeHooks`.
   */
  removeHooks(directory: string, sessionId?: string): void;
  /**
   * Optional: whether the command built for this session passed hooks the agent
   * itself confirmed it trusts, and why not when it did not. Taken once at spawn
   * onto the session row; the adapter forgets it there, or at `removeHooks` for a
   * command never spawned. See `AgentAdapter.takeSpawnHookTrust`.
   */
  takeSpawnHookTrust?(sessionId: string): SpawnHookTrust | null;
  /**
   * Optional: what came of recording trust for this session's folder before the
   * spawn. Taken once at spawn onto the session row; the adapter forgets it there,
   * or at `removeHooks` for a command never spawned. See `AgentAdapter.takeSpawnFolderTrust`.
   */
  takeSpawnFolderTrust?(sessionId: string): SpawnFolderTrust | null;
  /**
   * Optional: which major's activity plugin the command built for this session wired. Taken
   * once at spawn onto the session row; the adapter forgets it there, or at `removeHooks` for a
   * command never spawned. See `AgentAdapter.takeSpawnPluginMajor`.
   */
  takeSpawnPluginMajor?(sessionId: string): SpawnPluginMajor | null;
  /**
   * Optional: whether closing the agent's console on this platform is itself a
   * graceful exit for it (it runs its own shutdown: hooks, transcript, state),
   * measured, not assumed. When true, ending the session closes the console
   * at once and types nothing: keys typed into a TUI mean something different
   * in each state it can be in. See `AgentAdapter.consoleCloseIsGraceful`.
   */
  consoleCloseIsGraceful?(platform: NodeJS.Platform): boolean;
  /**
   * Optional: files this agent's command reads from the session's own folder beyond the three the
   * remote session relay always sends (`settings.json`, `mcp.json`, the hook script), as plain paths
   * relative to that folder with `/` separators (`copilot-config/config.json`). For a CLI on an SSH
   * host the relay writes each one that exists to the same place on the host before the agent starts
   * (#913). Absent for an agent whose command needs nothing more.
   */
  remoteSessionFiles?(): readonly string[];
  /**
   * Optional: the files this agent keeps appending to for a conversation (its transcript), as the path
   * its own readers build: in this computer's mirror of the host's home, or under the project's shell folder
   * for a file the CLI keeps in the session or working folder (#913). The host sends each one's bytes as they
   * are written, and they land at the same offset here, so the conversation viewer, the search index and the
   * token ledger read a remote conversation as they read a local one. A file whose name the id does not give
   * is declared as a search (`RemoteTranscriptSearch`). `cwd` is the session's working folder as this computer
   * names it, `sessionDirectory` its own session folder, and `cliTarget` the host. Absent for an agent whose
   * transcript is not one plain file. Asked again whenever the session's id arrives or its index grows, so a
   * file named only after the session starts is picked up then, and `[]` means nothing is known yet.
   */
  remoteTranscriptFiles?(options: { agentSessionId: string; cwd: string; cliTarget: StoredCliTarget; sessionDirectory: string }): readonly RemoteTranscriptFile[];
  /**
   * Optional: a folder to copy on the host before the agent starts, for a CLI whose resume needs what an
   * earlier session left in that session's own folder. Null when there is nothing to bring over. A failed
   * copy is logged and the session still starts.
   */
  remoteResumeSeed?(options: { agentSessionId: string; cliTarget: StoredCliTarget; sessionDirectory: string }): RemoteResumeSeed | null;
  /**
   * Optional: a file the CLI lists its sessions in, which says where a transcript is and what a fresh
   * session's id is, for an agent that prints neither while it runs. It is tailed from the session's start,
   * with or without an id.
   */
  remoteTranscriptIndex?(options: { cwd: string; cliTarget: StoredCliTarget }): RemoteTranscriptIndex | null;
  /**
   * Optional: how to copy a transcript that is no plain file, for an agent that keeps it in a database
   * shared by every session. The CLI's own export runs on the host and the result is copied whole, each time
   * it changes. `runProgram` runs a program on the host, for what the command depends on (the CLI's major
   * version). Null while no export can be named, and asked again later.
   */
  remoteTranscriptSnapshot?(options: {
    agentSessionId: string;
    cwd: string;
    cliTarget: StoredCliTarget;
    runProgram: RemoteProgramRunner;
  }): Promise<RemoteTranscriptSnapshot | null>;
  /**
   * Optional: the keys that move the agent's prompt cursor to the end of the
   * input, measured on the real CLI. See `AgentAdapter.promptEndKeys`.
   */
  readonly promptEndKeys?: string;
  /**
   * Optional: this agent reports that it started, by its SessionStart hook or
   * its first alt-screen entry, so a session that shows neither did not start.
   * Read at spawn onto the session row. See `AgentAdapter.reportsAgentStart`.
   */
  readonly reportsAgentStart?: boolean;
  /**
   * Optional: this agent's hooks start the event bridge as a bare `node`. Read at
   * spawn onto the session row. See `AgentAdapter.hooksRunNode`.
   */
  readonly hooksRunNode?: boolean;
  /**
   * How a resume carries its message, and whether the agent resumes at all
   * (`'no-resume'`: every start is fresh). Read at spawn onto the session row, so
   * the idle timeout leaves an agent alone that a pause would end for good. See
   * `AgentAdapter.resumePromptDelivery`.
   */
  readonly resumePromptDelivery?: 'command-line' | 'typed' | 'no-resume';
  /**
   * Optional: a login or configuration failure this CLI's own output names. See
   * `AgentAdapter.identifyUserSetupFailure`.
   */
  identifyUserSetupFailure?(finalOutput: string): UserSetupMatch | null;
  /**
   * Optional: this CLI's output says the conversation it was told to resume does
   * not exist. See `AgentAdapter.namesMissingConversation`.
   */
  namesMissingConversation?(finalOutput: string, agentSessionId: string): boolean;
  /**
   * Optional: the screen this CLI drew before it started, and waited on, that its
   * output names. See `AgentAdapter.namesStartupScreen`.
   */
  namesStartupScreen?(finalOutput: string): AgentStartupScreen | null;
  /**
   * Optional: the startup screen waits on the user and Kangentic does not try to
   * stop it. See `AgentAdapter.startupScreenWaitsOnUser`.
   */
  startupScreenWaitsOnUser?(screen: AgentStartupScreen, facts: StartupScreenFacts): boolean;
  /**
   * Optional: why Kangentic's own keys must wait, read from the screen the
   * terminal shows now, or null. See `AgentAdapter.promptHoldingKeys`.
   */
  promptHoldingKeys?(screen: string): string | null;
  /**
   * Optional: whether the agent's plan tool approval hook may answer a
   * permission prompt for this tool. The activity gate waits for the hook's
   * marker only on such a prompt. See `AgentAdapter.mayApprovePlanTool`.
   */
  mayApprovePlanTool?(toolName: string): boolean;
  /**
   * Optional: this agent reports the background commands it starts, so a
   * launch holds the session and the agent is offered
   * `kangentic_mark_background_service`. Read at spawn onto the session row.
   * See `AgentAdapter.backgroundCommands`.
   */
  readonly backgroundCommands?: BackgroundCommandSupport;
  /**
   * Optional per-session lifecycle hook. When present, session manager
   * calls it once per spawn and disposes the returned attachment on
   * session end. All adapter-specific orchestration that can't be
   * expressed declaratively through `runtime` lives here. See
   * `AgentAdapter.attachSession` for full contract.
   */
  attachSession?(context: SessionContext): SessionAttachment | void;
  /**
   * Optional: occupancy and live model from a chunk of the agent's own
   * output (the current screen on a take-back). Returns a usage patch or
   * null when this chunk names none. See `AgentAdapter.usageFromOutput`.
   */
  usageFromOutput?(data: string): SessionUsagePatch | null;
}

/**
 * Declares how an agent's activity (thinking vs idle) is detected.
 *
 * - `hooks` - Activity events arrive via event-bridge hooks (JSONL).
 *   Used by Claude Code. No PTY-based fallback.
 *
 * - `pty` - Activity is inferred from PTY output patterns. Primary
 *   mechanism for agents without hooks (Aider).
 *   Optional `detectIdle` provides instant idle detection via prompt regex;
 *   otherwise falls back to a silence timer.
 *
 * - `hooks_and_pty` - A structured source is the primary mechanism: hooks,
 *   or a session history file the adapter parses (`runtime.sessionHistory`).
 *   PTY-based detection acts as a fallback until that source flows. Once
 *   hooks deliver a thinking event, or the history file is first read, PTY
 *   detection is suppressed. Used by Gemini and Codex (hooks), and by Kimi,
 *   whose wire.jsonl is the source.
 */
export type ActivityDetectionStrategy =
  | { readonly kind: 'hooks' }
  | { readonly kind: 'pty'; detectIdle?(data: string): boolean }
  | { readonly kind: 'hooks_and_pty'; detectIdle?(data: string): boolean };

/**
 * Factory functions for constructing ActivityDetectionStrategy values.
 * Prefer these over inline object literals at adapter sites - they give
 * autocompleted, descriptive call-sites and enforce the correct shape
 * per variant (e.g. `hooks()` can't accidentally get a `detectIdle`).
 */
export const ActivityDetection = {
  /** Hooks are the sole source of activity truth (Claude Code). */
  hooks: (): ActivityDetectionStrategy => ({ kind: 'hooks' }),
  /** PTY-only detection. Optional detectIdle for instant prompt-regex idle. */
  pty: (detectIdle?: (data: string) => boolean): ActivityDetectionStrategy =>
    ({ kind: 'pty', detectIdle }),
  /** Hooks primary with PTY fallback if hooks fail to fire. */
  hooksAndPty: (detectIdle?: (data: string) => boolean): ActivityDetectionStrategy =>
    ({ kind: 'hooks_and_pty', detectIdle }),
} as const;

/** What one SessionStart hook says (`AdapterRuntimeStrategy.statusFile.parseSessionStart`). */
export interface SessionStartReport {
  /** The conversation id the hook names. */
  agentSessionId: string;
  /** The hook moved the terminal's conversation to that id, rather than reporting a session launched fresh. */
  movesConversation: boolean;
  /** The hook's session is the agent CLI's own background session, which the task's PTY does not own. */
  inBackgroundSession: boolean;
  /**
   * The transcript file the hook names for that conversation, when the payload
   * carries one and was read whole. The session row keeps it when the status
   * line never reported one (`persistHookTranscriptPath`), so the resume check
   * still has a path the agent reported after a quit deletes the session folder.
   */
  transcriptPath?: string;
}

/**
 * Declares how an agent exposes runtime state to Kangentic.
 * One location per adapter for activity detection + session ID capture,
 * so everything about how we interact with a given CLI at runtime
 * lives in a single scannable block.
 */
export interface AdapterRuntimeStrategy {
  /** How thinking vs idle is detected (hooks, PTY patterns, or both). */
  readonly activity: ActivityDetectionStrategy;

  /**
   * Whether the agent says when its turn ended: a hook or a wire record that
   * reaches the activity engine as a real `Idle` event, which is what fires
   * the session manager's `'turn-ended'` (column automations' On agent turn
   * end, a workflow task's step check). False for an agent whose only idle
   * signal is terminal silence or a prompt pattern: a quiet compile looks the
   * same, so its column offers no On agent turn end group and a workflow task
   * there advances only when a person moves it. Required, so every adapter
   * states it.
   */
  readonly reportsTurnEnd: boolean;

  /**
   * The agent's idle prompt (`activity.detectIdle`) paints only between turns,
   * and a turn the user interrupts fires no turn-end hook. Set, a prompt seen
   * while hooks are live (when PTY detection is otherwise ignored) arms the
   * interrupt settle window (`UserInterruptCoordinator`): a turn the hooks
   * still hold open after it ends as interrupted. Antigravity and Droid set
   * it. Measured on Antigravity 1.5.13, an Esc during a tool fired neither
   * PostToolUse nor Stop, and the footer drew `? for shortcuts` at once, while
   * an approval dialog keeps `esc to cancel`. Leave it unset for an agent whose idle
   * pattern can match mid-turn: the window would end a running turn.
   */
  readonly idlePromptEndsOpenTurn?: boolean;

  /**
   * A message pasted while a turn runs is queued by the CLI and taken at that
   * turn's next tool result, or as the next turn when none follows, never
   * dropped or mixed into its output. The Artifacts view's build reads that rule
   * to tell which turn end answers a send (`artifact-answer-turns.ts`). Set, a column's `immediate`
   * multi-line message on a live session is pasted as soon as nothing else is
   * typing for the task, instead of after the turn ends
   * (`pasteAgentMessageInBackground`). Set it only for an agent whose queued
   * input is measured or documented. Unset keeps the turn-end wait.
   */
  readonly pasteQueuesMidTurn?: boolean;

  /**
   * What the CLI draws in its prompt for a paste longer than `overCharacters`,
   * read with escapes and spaces removed. Set it for a CLI that can take long to
   * read a paste in: the paste engine then presses Enter only once this shows,
   * since an Enter that arrives while it still reads joins the text as a newline.
   */
  readonly longPasteShownAs?: { readonly pattern: RegExp; readonly overCharacters: number };

  /**
   * How the agent's real CLI session ID is captured for resume support.
   * Omit entirely for agents that don't support resume (e.g. Ollama) or
   * that use caller-owned IDs (e.g. Claude Code's --session-id, Aider's
   * --chat-history-file).
   */
  readonly sessionId?: {
    /** Parse session ID from hook stdin JSON. Fires once on session_start
     *  when the agent's hooks deliver metadata (Gemini, Codex via env var). */
    fromHook?(hookContext: string): string | null;
    /** Parse session ID from raw PTY output. Scanned on every data chunk,
     *  plus one final scrollback scan when suspend() runs. Used for agents
     *  that print their session ID in terminal output (Codex startup header,
     *  Gemini shutdown summary). */
    fromOutput?(data: string): string | null;
    /**
     * Locate the agent's session ID by scanning the filesystem for a
     * freshly-created session file. Used for agents that don't print
     * the ID in PTY output and whose hooks are unavailable (Codex 0.118
     * doesn't fire `.codex/hooks.json`, but does write a rollout JSONL
     * at `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl`
     * on every spawn - the UUID is in the filename). The implementation
     * polls the expected directory for a file created after
     * `spawnedAt` and returns the extracted UUID, or null if no match
     * is found within the polling budget.
     */
    fromFilesystem?(options: {
      spawnedAt: Date;
      cwd: string;
      /** Where the CLI runs when it is not this machine (a WSL distro): it writes its files there. */
      cliTarget?: StoredCliTarget | null;
      /**
       * Whether a found id would still be used. False once this run reported its
       * own id, or the session is gone or was respawned. A poll that reads on the
       * main thread asks between its reads and stops.
       */
      shouldContinue?: () => boolean;
      /**
       * The agent session ids other sessions of this run hold or held, read
       * afresh on each poll. A scan that can run long reads it to pass over a
       * sibling's conversation in the same folder rather than take it. Kimi
       * and Codex read it.
       */
      claimedSessionIds?: () => ReadonlySet<string>;
      /**
       * When the shell ran the typed line (the session's `agentOutputAt`), or
       * null while it has not, read afresh on each poll. An agent whose session
       * file is stamped with its launch time measures its window's upper bound
       * from this instead of the spawn, since a slow shell can run the line a
       * minute in (Sentry DESKTOP-36 on 0.72.0, GitHub #1261). The lower bound
       * stays at `spawnedAt`. Codex reads it.
       */
      typedLineRanAt?: () => Date | null;
      /**
       * Whether a file this scan would take may be another session's, judged by
       * when that file says its conversation started (`startedAt`). On yes the
       * scan leaves the file, goes on polling, and asks again on each pass: the
       * answer turns to no once the other session has its own id. A scan whose
       * files carry the launch time asks it for every match before it returns
       * one. The manager then does not judge that match by the launches again,
       * and drops it only if another session came to hold the id meanwhile.
       * Absent for a CLI in a WSL distro, whose clock can drift from this
       * computer's. Codex asks it (GitHub #1291).
       */
      mayBeAnotherSessions?: (candidate: FolderScanCandidate) => boolean;
    }): Promise<string | null>;
    /**
     * True when `fromFilesystem` only matches a session made within a minute of
     * its own launch: the shell's run of the typed line (`typedLineRanAt`), or the
     * spawn when that is not known (`SessionIdManager.FOLDER_SCAN_AMBIGUITY_MS`),
     * however long it polls. The manager drops a folder match while another
     * session of the same agent in the folder is still scanning, because a scan
     * with no such bound (Kimi's) can see a session started any time later. A
     * sibling whose scan declares this cannot take a session launched more than
     * a minute after it, so it does not make a later sibling's match ambiguous.
     * Codex declares it: its match is bounded by `session_meta`'s launch time,
     * and without it two hook-less Command Terminals in one folder dropped each
     * other's match for as long as the untouched one waited for its first message.
     */
    readonly filesystemMatchWithinSpawnWindow?: boolean;
    /**
     * Whether the store `fromFilesystem` reads holds this session, for a
     * session whose id the capture window did not see: `absent` says the store
     * holds no conversation for this session yet, which no capture path could fix. A fixed word,
     * never a path. Read only by the session-id capture reports (late and
     * never); an adapter without it reports `unknown`.
     *
     * With `spawnedAt`, an agent whose store holds every earlier run's files
     * answers about THIS session: `present` only for a conversation written
     * since the spawn (Codex's rollout folder holds all of the day's runs, and
     * OpenCode's database every run on the machine, so neither alone said
     * anything about one session).
     *
     * `claimedSessionIds` holds the agent session ids that other sessions of
     * this run hold or held, never this session's own. A conversation with one
     * of those ids is someone else's, so it is no evidence for this session
     * (Sentry DESKTOP-36 on 0.63.0: a sibling started later in the same folder
     * made an untouched terminal read `present`). Codex and Kimi read it; OpenCode does not.
     */
    storeEvidence?(options: SessionIdStoreEvidenceOptions): Promise<SessionIdStoreEvidence>;
    /**
     * Whether the CLI holds a login, for a session whose id the capture window
     * did not see. A CLI that is signed out can open on its own sign-in screen:
     * it draws a frame, so the agent reads as having run, and it makes no
     * conversation, so no id ever comes (Codex, measured on 0.163.0). That is
     * the user's setup and no capture path could fix it. `cliPath` is the CLI
     * the session ran, as a path a run with no shell can start (the `.cmd` shim
     * where a PowerShell or Git Bash launch ran its sibling), and `accountHome` the folder its account keeps
     * its login in (null for the agent's own home), so the answer is about the
     * login that session read. A fixed word, and `unknown` for a CLI this
     * computer cannot ask (one on a host, or in a distro unless the adapter
     * reads its files there, as Kimi does), a session whose account home
     * cannot be told, or a CLI that gave no answer. Read only by the session-id
     * capture reports; an adapter without it reports `unknown`.
     */
    loginEvidence?(options: { cliPath: string | null; cliTarget?: StoredCliTarget | null; accountHome?: string | null }): Promise<SessionIdLoginEvidence>;
    /**
     * Whether the agent's hook layer loaded in this session, for a session
     * whose id the capture window did not see: `events` when it loaded and
     * heard an event, `setup` when it loaded and heard nothing, `none` when
     * nothing says it loaded since the spawn. An agent whose hooks write only
     * once a conversation exists (OpenCode's plugin) leaves no line in either
     * of the last two cases, so `hook_seen` alone cannot tell them apart (Sentry
     * DESKTOP-3A). Asked at the window and again when the outcome settles. The
     * outcome's answer wins, so a hook layer that loaded after the window
     * counts, unless it is `unknown` (a removed session's folder is gone by
     * then). A fixed word, `unknown` where this computer cannot see it. Read
     * only by the session-id capture reports; an adapter without it reports
     * `unknown`.
     */
    hookLoadEvidence?(options: SessionIdHookLoadEvidenceOptions): Promise<SessionIdHookLoadEvidence>;
    /**
     * True when a SessionStart hook that moves the conversation to another id
     * (`statusFile.parseSessionStart`: a `/clear`, a branch, a `/resume` inside
     * the TUI) switches the session's id by itself. For an agent whose
     * `parseStatus` reports no id, so no status write can carry the move:
     * without it, the session record keeps the conversation it started with
     * and a later resume reopens that one. The history tail follows the new
     * id too. Qwen declares it.
     */
    readonly followsSessionStartMoves?: boolean;
    /**
     * True when the CLI makes its conversation, and so its id, at the first
     * prompt rather than at launch. A Command Terminal of such an agent that
     * nobody typed into has no conversation to capture, whatever its store
     * says: the store check can find another process's conversation in the same
     * folder (Sentry DESKTOP-36 on 0.65.0). Read by the session-id capture
     * report, and by the folder scan's `mayBeAnotherSessions`, where a file is
     * never an unprompted session's. Codex, OpenCode, Kilo, Antigravity and Kimi
     * declare it.
     */
    readonly conversationStartsAtFirstPrompt?: boolean;
  };

  /**
   * How the agent's native session history file is located and parsed
   * for real-time telemetry (model, context window, token counts,
   * message events). Used by agents that persist conversation state
   * to a local file we can tail: Codex writes JSONL to
   * ~/.codex/sessions/..., Gemini writes JSON to ~/.gemini/tmp/...
   * Claude declares it too, but as a BACKGROUND-SESSION FALLBACK: its
   * authoritative telemetry is the hook-driven `statusFile` pipeline,
   * and the transcript reader is detached on the first status.json
   * parse (via StatusFileReaderCallbacks.onFirstStatus). Omit entirely
   * for agents with no such file (Ollama has no equivalent).
   */
  readonly sessionHistory?: {
    /**
     * Given the agent-reported session ID (captured by the PTY
     * scraper via runtime.sessionId.fromOutput, or caller-owned at
     * spawn for callerOwnedSessionId adapters), locate the session
     * history file on disk. Returns an absolute path, or null if the
     * file cannot be found within the adapter's polling budget or if
     * the platform can't be supported (e.g. WSL from Windows).
     *
     * Implementations compute the expected path from cwd + agent
     * session id and poll for it to appear. The budget is
     * adapter-chosen: Codex/Gemini use ~5 s (they locate after
     * capturing the id from a running CLI), while Claude uses ~60 s
     * (its attach fires at spawn, before the CLI has booted and
     * persisted its first prompt entry). `locate` MUST confirm the
     * file exists before returning it - SessionHistoryReader treats
     * ENOENT on the initial read as "file disappeared" and detaches.
     *
     * `cliTarget`, here and on the hooks below, is the session's target when
     * its CLI runs in a WSL distro: its files are in that distro's home.
     */
    locate(options: {
      agentSessionId: string;
      cwd: string;
      cliTarget?: StoredCliTarget | null;
    }): Promise<string | null>;

    /**
     * Parse session history content into telemetry. For append-only
     * JSONL files (Codex) this receives newly-appended bytes; caller
     * tracks the byte cursor. For whole-file-rewrite JSON files
     * (Gemini) this receives the full file content.
     */
    parse(content: string, mode: 'full' | 'append'): SessionHistoryParseResult;

    /**
     * Make a `parse` for one session, called once per watched file, for a
     * format that needs memory across chunks (Kimi: a `tool.result` names only
     * its call id). Omitted, the watcher uses `parse`, and each chunk stands alone.
     *
     * `session.reportsBackgroundCommands` is what the session was registered
     * with at spawn, which decides whether it is offered the mark tool. A parser
     * that reports background commands follows it, not the adapter's answer now,
     * which can have changed since.
     */
    createParse?(session: { reportsBackgroundCommands: boolean }): (content: string, mode: 'full' | 'append') => SessionHistoryParseResult;

    /**
     * True for whole-file-rewrite agents (Gemini rewrites session.json
     * on every message). False for append-only JSONL (Codex appends).
     * Tells the watcher whether to track a byte cursor or always
     * re-read the whole file.
     */
    readonly isFullRewrite: boolean;

    /**
     * Whether this file may turn the PTY tracker off for a `hooks_and_pty`
     * agent: on its first read, and on a turn-initiating event it reports.
     * Default true, which suits a file that carries the agent's turns (Kimi's
     * wire.jsonl). False for a file that reports only part of the activity
     * picture beside the agent's hooks (Codex's rollout: background commands
     * and interrupts), so a session whose hooks never flow keeps the PTY
     * tracker it had before (task #859).
     */
    readonly suppressesPtyFallback?: boolean;
  };

  /**
   * How the terminal find bar reaches a conversation the agent draws on the
   * alternate screen, where a terminal holds only what is on screen. The
   * agent's own keys write the conversation into the terminal's normal buffer
   * while the bar is open, and the bar searches all of it. Omit for an agent
   * with no such keys: its bar searches the screen. While the view is up the
   * pty host keeps the session's output from `outputSeen`, so an agent whose
   * activity comes from its output alone (no hooks) reads as quiet meanwhile.
   */
  readonly historyView?: AgentHistoryView;

  /**
   * How the agent's hook-based status/events files are parsed for
   * real-time telemetry. Used by agents that emit telemetry through
   * Kangentic-injected hooks (event-bridge.js + status-bridge.js)
   * which write to per-session `status.json` and `events.jsonl` files
   * under `.kangentic/sessions/<sessionId>/`. Agents with no such hooks
   * rely on `sessionHistory` instead.
   *
   * Per-session file paths are caller-supplied (set on the spawn
   * options) since they are runtime values, not static adapter
   * metadata. The hook only owns the parse logic.
   */
  readonly statusFile?: {
    /**
     * Decode the rewritten contents of `status.json` into a
     * `SessionUsage` snapshot (model, context window, token counts,
     * cost). Returns null when the content is partial, malformed, or
     * does not yet contain a complete usage block.
     */
    parseStatus(raw: string): SessionUsage | null;

    /**
     * Decode a single appended line from `events.jsonl` into a
     * `SessionEvent`. Returns null for blank lines, comments, or
     * unrecognized event shapes.
     */
    parseEvent(line: string): SessionEvent | null;

    /**
     * True when the status file is fully rewritten on each update.
     * The events file is always append-only and tracked by a
     * separate byte cursor regardless of this flag.
     */
    readonly isFullRewrite: boolean;

    /**
     * Activity events a status write reports that no hook does, read from
     * this write against the session's previous one (null for its first), at
     * `now` (epoch ms). The reader dispatches them like events-file lines,
     * after the write's usage. An adapter reports only an edge (a state that
     * began with this write), never a level, because the CLI rewrites the
     * file on every state change and a repeat would re-raise a cleared wait.
     * Antigravity reports a tool approval dialog opening
     * (`tool_confirmation_pending`) and a change of plan mode (`cycle_mode`, on
     * a log-only `config_change` carrying `planMode`), neither of which its
     * hooks can see. Null when `raw` is not a readable state (a torn write):
     * the reader then keeps the previous write as the comparison, so the next
     * whole write is not mistaken for an edge. Omitted when a status write
     * carries usage only.
     */
    parseStatusEvents?(raw: string, previousRaw: string | null, now: number): SessionEvent[] | null;

    /**
     * Read a SessionStart hook's payload (the `hookContext` of a
     * `session_start` line): the conversation id it names, and whether the
     * hook moved the terminal's conversation to that id (a fork, a /clear, a
     * /resume, a compaction) rather than reporting a session launched fresh.
     * Returns null for a payload it cannot read.
     *
     * Declared by an agent whose `parseStatus` reports a session id. A status
     * write's id then counts as a conversation switch only after a hook that
     * moves the conversation named it, because more than one process can run
     * the same `--settings` and write one status file (Claude Code's
     * background daemon runs a spare session beside the real one). Without
     * it, every id change in the status file is a switch.
     *
     * `inBackgroundSession` is true when the hook's session is the agent CLI's
     * own background session (Claude Code's `/bg`), which the task's PTY does
     * not own: a resume and a terminal transition then stop it first
     * (`AgentAdapter.stopBackgroundSession`).
     */
    parseSessionStart?(hookContext: string): SessionStartReport | null;

    /**
     * For a SessionStart whose session is the CLI's own background session
     * (`inBackgroundSession`): did the terminal's conversation move there, or
     * did a copy start beside it? Claude Code's `/bg` moves it and its `/fork`
     * copies it, and the two hooks are identical; a move ends the old
     * conversation's transcript with a `continued-in` record naming the new id.
     * The status channel switches to a background session only on true.
     * Resolves false on any doubt. Without it, such a hook is a move.
     */
    confirmsBackgroundMove?(options: {
      cwd: string;
      /** The conversation the terminal ran (the session's current id). */
      fromAgentSessionId: string;
      /** The background session's id, from its SessionStart. */
      toAgentSessionId: string;
      cliTarget?: StoredCliTarget | null;
      /** The transcript path the agent reported for `fromAgentSessionId`, read before any path derived from `cwd`. */
      transcriptPath?: string | null;
    }): Promise<boolean>;
  };

  /**
   * How the agent surfaces telemetry through its own PTY stdout (no
   * external file, no hook). Used by agents that emit machine-readable
   * NDJSON to the terminal (Cursor's `--output-format stream-json`).
   * Each spawn gets its own parser instance so per-session rolling
   * buffers can survive across PTY chunk boundaries.
   */
  readonly streamOutput?: {
    /** Build a fresh parser bound to a single session. */
    createParser(): StreamOutputParser;

    /**
     * Whether a turn-initiating event this parser reports may turn the PTY
     * tracker off for a `hooks_and_pty` agent. Default true, which suits a
     * stream that carries the agent's turns (Cursor's stream-json). False for
     * a parser that reports only the waits beside the agent's hooks (Goose's
     * and Codex's program status): the resume event that ends a wait proves
     * nothing about the hooks, so a session whose hooks never flow keeps the
     * tracker.
     */
    readonly suppressesPtyFallback?: boolean;

    /**
     * Whether the CLI at this version is known to write a `working` status record for every turn
     * (`ProgramStatusFacts`), so a session that wrote none ran no turn. Answer true only for
     * versions measured. Without it, a session with no records proves nothing. Read by the
     * session-id report.
     */
    recordsEveryTurn?(cliVersion: string | null | undefined): boolean;
  };

  /**
   * How the agent exposes a NAMED background shell's on-disk output for
   * liveness detection. The bg-shell process-tree watcher stats this file
   * each poll cycle: growth (size or mtime advancing) is positive evidence
   * that the shell is still alive, which keeps a genuinely-running shell
   * from being reclaimed at the 5-min named-shell cap when no OS PID could
   * be captured (the false-idle path in Incident B, where a backgrounded
   * E2E run is alive but the count heuristic is permanently desynced by
   * app-under-test churn).
   *
   * Claude Code writes each backgrounded Bash's stdout/stderr to a temp
   * file; other agents may have no such file. Omit entirely for those.
   */
  readonly backgroundShells?: {
    /**
     * Locate the on-disk output file for a named background shell, or
     * null when it cannot be found (no such file, agent uses a different
     * layout, or the path could not be resolved). The watcher treats null
     * as "unsupported" and falls back to the count heuristic and caps.
     *
     * `reportedPath` is the path the agent named when it started the command
     * (`SessionEvent.shellOutputPath`), used before any path worked out from
     * `cwd`. A file on an SSH host is never on this computer, so such a session
     * is always null.
     */
    resolveOutputFile(options: { cwd: string; shellId: string; cliTarget?: StoredCliTarget | null; reportedPath?: string | null }): string | null;

    /**
     * Report which of `shellIds` have a TERMINAL background-shell
     * notification in the agent's durable session transcript - definitive
     * proof the shell completed. A shell whose termination is never hooked
     * (Claude delivers it as a `queued_command` attachment, which never
     * fires `UserPromptSubmit`) is still recorded in the transcript, so this
     * is the reliable drain path for a NAMED shell whose OS PID was never
     * captured and whose exit the process tree cannot show
     * (task #386). Declare it only for an agent that reports EVERY shell's end,
     * here or through an end hook. With it declared, the exit of a PID the
     * watcher only guessed ends nothing. Matching against the
     * caller's own tracked `shellIds` means an unrelated notification (e.g.
     * a subagent/Task completion, whose id is never a tracked shell) can
     * never match.
     *
     * The first call for a transcript reads a bounded window back from its
     * end, because a shell that exits at once can be reported before the
     * caller first asks (#803). Every later call reads only the bytes
     * appended since the previous one (an internal per-transcript cursor),
     * so repeated polling stays cheap. The ids those reads found are kept,
     * up to a bound, because a completion can be read before its shell is
     * tracked. An ended id is therefore reported each time it is asked
     * about. Must not throw: return [] when the
     * transcript is missing, unreadable, or nothing terminal appeared. Omit
     * entirely for agents whose transcript carries no such signal.
     */
    reportTerminatedShells?(options: {
      cwd: string;
      agentSessionId: string;
      shellIds: string[];
      cliTarget?: StoredCliTarget | null;
      /** The transcript path the agent reported (the live usage's `transcriptPath`), read before any path derived from `cwd`. */
      transcriptPath?: string | null;
    }): string[];
  };

  /**
   * How the agent exposes a permission prompt's RESOLUTION from its durable
   * session transcript, when the agent's hook protocol cannot report it
   * itself. A denial fires no hook at all, whoever made it. A user's DENY
   * at Claude's TUI aborts the turn rather than ending it, so `Stop` never
   * comes (the model is never re-invoked), `PostToolUse` fires only on
   * success, and `PermissionDenied` exists only for auto-mode denials.
   * Without an out-of-band signal, `permissionPending` sticks until a human
   * types into the session again.
   */
  readonly permissionPrompts?: {
    /**
     * Report which of `toolIds` ended without running, a user's denial or
     * the CLI's own, per an error result for that id in the agent's durable
     * session transcript, or in one of its subagent transcripts, at or after
     * `sinceMs`. An approval is out of scope here:
     * it already clears through the normal ToolEnd hook. Returns the
     * matched subset. Must not throw: return
     * [] when the transcript is missing, unreadable, or nothing terminal
     * appeared. Omit entirely for agents whose transcript carries no such
     * signal, or whose hook protocol already reports denials directly.
     */
    reportRejectedPromptTools?(options: {
      cwd: string;
      agentSessionId: string;
      toolIds: string[];
      sinceMs: number;
      cliTarget?: StoredCliTarget | null;
      /** The transcript path the agent reported (the live usage's `transcriptPath`), read before any path derived from `cwd`. */
      transcriptPath?: string | null;
    }): string[];
  };
}

/**
 * Narrow, generic surface the session manager hands to an adapter's
 * `attachSession` hook. Everything an adapter needs to push telemetry
 * into the runtime without knowing anything about SessionTelemetry,
 * IPC, or the session map - so adapter-specific orchestration can
 * live inside the adapter module, not inside session-manager.ts.
 *
 * Keep this interface minimal - expand only when a new adapter has
 * a concrete need.
 */
export interface SessionContext {
  /** Stable internal session ID for diagnostic logging. */
  readonly sessionId: string;

  /**
   * Merge a partial SessionUsage patch into the session's
   * SessionTelemetry usage cache. Safe to call from async callbacks - a no-op
   * once the session has been torn down. Used by adapters that
   * resolve telemetry out-of-band (secondary CLI queries, HTTP
   * probes, etc.) and want to seed ContextBar before the PTY
   * produces parseable output.
   */
  applyUsage(usage: Partial<SessionUsage>): void;

  /**
   * This process is taking back an agent it did not start (a quit left it
   * running on a host). Adapters whose `attachSession` asks this computer's
   * CLI for a seed (`agent about`) must skip that: the answer is this
   * account's default, not the live session, and would replace the model the
   * record last saw.
   */
  readonly takingBack?: boolean;
}

/**
 * Handle returned from `AgentAdapter.attachSession` that lets the
 * session manager cancel pending adapter work when the session ends.
 * Adapters using fire-and-forget promises can implement this as a
 * flag flip; adapters subscribing to timers, watchers, or streams
 * should clear those here.
 */
export interface SessionAttachment {
  dispose(): void;
}

/**
 * A usage report merged into a session's usage (`UsageAccumulator.setSessionUsage`):
 * any subset of its fields, and any subset of the context window, since the
 * merge spreads the report's window over the session's. A TUI that paints
 * only an occupancy percent (Cursor's interactive status bar) reports the
 * percent alone.
 */
export type SessionUsagePatch = Omit<Partial<SessionUsage>, 'contextWindow'> & {
  contextWindow?: Partial<SessionUsage['contextWindow']>;
};

/**
 * Per-session PTY telemetry parser produced by
 * AdapterRuntimeStrategy.streamOutput.createParser(). Owns whatever
 * carry-over state the adapter needs (e.g. trailing partial JSON line)
 * across PTY chunks within one spawn.
 */
export interface StreamOutputParser {
  /**
   * Parse a PTY data chunk for usage and/or events. Returns null when
   * the chunk yielded no recognizable telemetry (the common case for
   * non-init lines), so callers can short-circuit without allocating.
   */
  parseTelemetry(data: string): {
    usage?: SessionUsagePatch;
    events?: SessionEvent[];
  } | null;
  /**
   * What the CLI's own status records said so far, for a CLI that writes them. The same object
   * until a fact changes, so the pty host compares it by identity after each chunk. It is kept
   * here because the scrollback can be trimmed, and a `working` missing there proves nothing.
   */
  statusFacts?(): ProgramStatusFacts;
}

/**
 * Typesafe enum for the explicit activity transition hint returned by
 * session history parsers. Parsers emit these when a history entry
 * maps directly to a state change (Codex `task_started` → Thinking,
 * `task_complete` → Idle) rather than relying on the event stream
 * alone. Mirrors the `ActivityState` string union but scoped to the
 * transitions a history parser can observe.
 */
export const Activity = {
  Thinking: 'thinking',
  Idle: 'idle',
} as const;
export type Activity = typeof Activity[keyof typeof Activity];

/**
 * Parsed telemetry extracted from an agent's native session history
 * file by AdapterRuntimeStrategy.sessionHistory.parse(). All fields
 * are optional so parsers can return partial results (e.g. a token
 * update with no model change yields `usage` populated and
 * `events: []`).
 */
export interface SessionHistoryParseResult {
  /** Updated usage snapshot. Null if this parse pass didn't touch
   *  model or tokens. Callers merge with the existing usageCache entry. */
  usage: SessionUsage | null;
  /** New events to push into the session event log. Empty array if none. */
  events: SessionEvent[];
  /** Explicit activity transition hint. Null if events[] already
   *  imply the transition via the state machine. */
  activity: Activity | null;
}

/**
 * Per-turn token usage for one assistant turn, captured from the agent's native
 * transcript (Claude records `message.usage` on each assistant message). Kept as
 * the raw component counts, not a single sum, so downstream cost analysis can
 * weight fresh input vs. the much cheaper cache reads. Deduped by the agent's
 * message id at parse time, so a turn split across multiple JSONL lines is
 * counted once. Undefined when the agent/turn reported no usage. This is the
 * full-fidelity per-turn data that session-level `sessions.total_*_tokens`
 * aggregates - persisted here so burn-rate / cost analysis can tap it from the
 * conversation itself, not only the session summary.
 */
export interface TranscriptTurnUsage {
  /** Fresh (non-cached) input tokens. */
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache this turn (billed at the write rate). */
  cacheCreationInputTokens: number;
  /** Tokens served from the prompt cache this turn (billed at the cheap read rate). */
  cacheReadInputTokens: number;
}

/**
 * A durably-stored per-turn usage row from the per-project `conversation_turn_usage`
 * ledger. Unlike the in-transcript `TranscriptTurnUsage` (re-derived on every parse
 * and gone the moment the agent prunes its native JSONL), these rows are written to
 * the database at index time and persist independently of the source file, so
 * cost / burn-rate analysis can read a task's or a project's full token history long
 * after the transcript is deleted. Keyed by the turn's own uuid: a `--resume` replays
 * its parent's turns verbatim under the same uuid, so a replayed turn maps back onto
 * the same row (token totals never double-count a shared turn).
 */
export interface ConversationTurnUsageRecord {
  turnUuid: string;
  agentSessionId: string | null;
  sessionId: string | null;
  taskId: string | null;
  model: string | null;
  /** Epoch ms of the turn, or null when the agent reported no timestamp. */
  ts: number | null;
  usage: TranscriptTurnUsage;
  /** When this row was last written (UTC ISO 8601). */
  recordedAt: string;
  /**
   * The subagent that ran this turn, or null for a main-thread (driver) turn.
   * This is the DISCRIMINATOR the whole ledger is split on: a reader that means
   * "the driver" says `subagent_id IS NULL`. Every row written before subagent
   * capture existed is a main-thread turn, so NULL is also the correct historical
   * value.
   */
  subagentId: string | null;
  /** The subagent's declared type ('review-finder', 'test-builder', ...), null for
   *  a main-thread turn or when the agent recorded none. */
  agentType: string | null;
  /** Nesting depth of the spawning chain (1 for a subagent the driver spawned).
   *  Null for a main-thread turn. */
  spawnDepth: number | null;
  /** The tool-use id of the call that spawned this subagent. It is NOT a key of
   *  this table: resolve it through `turn_spawn_links`, which maps a spawning
   *  call to the turn that emitted it. That turn is a main-thread one at depth 1
   *  and another subagent's at greater depth, so this does not always point at
   *  the driver. Null for a main-thread turn. */
  parentToolUseId: string | null;
}

/**
 * One subagent type's rolled-up token usage, as returned by the ledger's
 * `getSubagentTotalsByType`. `agentType` is null for a subagent whose type could
 * not be determined (no meta sidecar and no inline attribution), which is a real
 * bucket rather than a dropped row.
 */
export interface SubagentUsageTotals {
  agentType: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turnCount: number;
  /** Distinct subagents of this type in the window. */
  subagentCount: number;
  /** Turns run at depth 2 or deeper, i.e. by a subagent another subagent spawned.
   *  A SUBSET of `turnCount`, never additive to it. */
  nestedTurnCount: number;
  /** Distinct subagents of this type at depth 2 or deeper. A subset of
   *  `subagentCount`. */
  nestedSubagentCount: number;
  /** Deepest nesting seen for this type, or null when no row recorded a depth
   *  (a corrupt sidecar, or an agent that does not report one) - a real bucket,
   *  not missing data, same as a null `agentType`. */
  maxSpawnDepth: number | null;
}

/**
 * One fan-out: every subagent turn that traces back to a single spawning driver
 * turn, folded together. Returned by the ledger's `getTaskFanOuts`.
 *
 * Reports NO cost, for the same reason `SubagentUsageTotals` does not: the
 * owning session's `total_cost_usd` already covers its whole subagent tree.
 */
export interface TaskFanOut {
  /** The driver turn that started this fan-out, or null for the bucket of
   *  subagents whose parent could not be resolved (a session indexed before spawn
   *  links existed, a corrupt sidecar, or a turn lost to transcript truncation).
   *  That bucket is reported rather than dropped, so these rows always sum to the
   *  task's per-type totals. */
  driverTurnUuid: string | null;
  /** Epoch ms of the driver turn; null when it has no timestamp or no ledger row. */
  driverTs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turnCount: number;
  subagentCount: number;
  /** Deepest nesting within this fan-out, or null when no row recorded a depth. */
  maxSpawnDepth: number | null;
  /** Distinct subagent types in this fan-out. A type-less subagent contributes no
   *  entry rather than an empty one. */
  agentTypes: string[];
}

/**
 * One line of a board card's agent message trail: an assistant entry's prose,
 * collapsed to one plain line and capped (`assistantMessagePreviews` in
 * `src/main/agent/shared/message-preview.ts`). Main pushes a session's whole
 * trail, oldest first, on `session:messageTrail` whenever it changes; the
 * card renders the newest few. `uuid` is the transcript entry's own id, so an
 * accumulator can tell a new line from one it already holds.
 */
export interface AssistantMessageTrailEntry {
  uuid: string;
  ts: number;
  text: string;
}

/** Who approved a tool call, as a transcript records it (`TranscriptEntry` tool_result). */
export type TranscriptToolApproval = 'automatic' | 'user';

/**
 * One entry in a parsed agent transcript. Distinct from `SessionEvent`
 * (telemetry only) - this preserves the actual conversation content for
 * display in the Transcript tab.
 */
/**
 * Where a transcript entry sits in its conversation's source, so the
 * Conversation viewer can place it on a scrollbar that spans the whole
 * transcript and page older history in around it.
 */
export interface TranscriptEntryOrigin {
  /** The agent's own session id for the conversation (one transcript file, or
   *  one session's rows in a database). Resume rows sharing a file share it. */
  conversationId: string;
  /** The entry's position in that source, in the adapter's unit: the byte its
   *  line starts at for a JSONL transcript. Rises through the conversation. */
  position: number;
}

/**
 * On a `truncated` system entry: how to read the history before it. `cursor`
 * is the adapter's own encoding and goes back to `transcripts.page` verbatim;
 * `position` is where the entries after the notice begin, in the same unit as
 * `TranscriptEntryOrigin.position`.
 */
export interface TranscriptEarlierHistory {
  conversationId: string;
  cursor: string;
  position: number;
}

/**
 * How much of `TranscriptEntry.ts` the agent's clock recorded. `'minute'`:
 * the clock names only the minute, so `ts` is that minute's start and the
 * turn may have happened up to 59 s later. Absent: `ts` is as precise as the
 * clock it came from.
 */
export type TranscriptTimestampPrecision = 'minute';

export type TranscriptEntry =
  // origin: where the entry came from, set by parsers that can page their
  // history (`TranscriptEntryOrigin`). Absent elsewhere, and on older archives.
  // tsPrecision: set by a parser whose agent's clock is coarser than a
  // millisecond (`TranscriptTimestampPrecision`), on every variant.
  // interrupt: the agent's own record that the person stopped the turn (Esc),
  // set by a parser whose agent writes one. Shown as written; the turn-end read
  // counts it as a stop, never as a message (`turnUserMessages`).
  | { kind: 'user'; uuid: string; ts: number; tsPrecision?: TranscriptTimestampPrecision; text: string; origin?: TranscriptEntryOrigin; interrupt?: true }
  // agentName is set only when this entry was stitched into a cross-session
  // task-level view (resolveTaskTranscript) whose sessions used different
  // agents - the role badge prefers it over the response's single top-level
  // agentName, which only describes the latest session. Absent for an
  // ordinary single-session transcript.
  //
  // usage carries this turn's per-turn token counts when the agent reported
  // them (see TranscriptTurnUsage). It is not shown in the viewer today; it is
  // captured so consumption/burn-rate analysis can read it straight off the
  // conversation. Absent when the agent/turn reported no usage.
  | { kind: 'assistant'; uuid: string; ts: number; tsPrecision?: TranscriptTimestampPrecision; model?: string; agentName?: string; usage?: TranscriptTurnUsage; blocks: TranscriptBlock[]; origin?: TranscriptEntryOrigin }
  // approval: who let the call run, where the agent records it: 'automatic' for
  // a hook (Kangentic's plan approval), 'user' for the person. Absent when the
  // agent records nothing, or a rule or mode allowed it.
  // plan: the plan an approved plan exit returned, for an agent whose call
  // carried none in its input (Claude 2.1.303 calls ExitPlanMode with `{}` and
  // records the plan on the result line).
  // answers: what the person picked or typed in a question box, on the result of
  // a call marked `asksUser`.
  | { kind: 'tool_result'; uuid: string; ts: number; tsPrecision?: TranscriptTimestampPrecision; toolUseId: string; content: string; isError?: boolean; approval?: TranscriptToolApproval; plan?: string; answers?: TranscriptQuestionAnswer[]; origin?: TranscriptEntryOrigin }
  // Non-conversation events surfaced explicitly instead of being rendered as
  // misleading "## User" turns: conversation-compaction boundaries/summaries,
  // slash-command invocations and their local stdout, and (session_boundary)
  // the seam between two sessions stitched into one task-level view.
  // earlierHistory: on a `truncated` notice from a pageable conversation, the
  // cursor the viewer pages older history from (`TranscriptEarlierHistory`).
  | { kind: 'system'; uuid: string; ts: number; tsPrecision?: TranscriptTimestampPrecision; subtype: TranscriptSystemSubtype; text: string; origin?: TranscriptEntryOrigin; earlierHistory?: TranscriptEarlierHistory };

/**
 * The `kind: 'system'` entry variants.
 *
 * Named rather than inlined because this union had been hand-copied into four
 * other places (the renderer's SystemRow, the markdown formatter, the
 * normalized event stream, and the mobile wire mapper), so adding a member
 * meant finding all of them by chasing type errors. The protocol package's
 * `TranscriptSystemSubtypeWire` is deliberately NOT one of them: it stays at
 * the four wire-visible members, and `truncated` is mapped onto
 * `session_boundary` before it crosses. `truncated` marks a transcript too large
 * to parse whole: only its most recent `MAX_PARSE_SOURCE_BYTES` were read, and
 * its `text` names how much was left out. Like `session_boundary`, its text is
 * a ready-to-display sentence rather than raw payload behind a canned label.
 */
export type TranscriptSystemSubtype =
  | 'compaction'
  | 'command'
  | 'command_output'
  | 'session_boundary'
  | 'truncated';

export type TranscriptBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  // asksUser: the call puts a question box in front of the person, set by a
  // parser that can read what they answered (`TranscriptQuestionAnswer`).
  | { type: 'tool_use'; id: string; name: string; input: unknown; asksUser?: true };

/**
 * One question of a question box, and what the person answered. `question` is
 * all the text the box showed for it: its heading, the question and its options.
 * `answer` is the option they picked, or what they typed instead, and then any
 * note they added to it.
 */
export interface TranscriptQuestionAnswer {
  question: string;
  answer: string;
}

/**
 * One step of an agent's exit sequence: keys to write, or a pause before the
 * keys after it. A pause is how keys a TUI must read separately stay apart:
 * Esc followed at once by text arrives as one escape-prefixed key.
 */
export type ExitSequenceStep = string | { delayMs: number };

/** Who resumed a session (`SpawnSessionInput.resumedBy`): a person, or Kangentic itself. */
export type SessionResumer = 'user' | 'recovery';

/** A task in the line for an agent slot, across projects. */
export interface QueueTask {
  /** Null for a slot a restart is keeping, which has no session for a moment. */
  sessionId: string | null;
  taskId: string;
  projectId: string;
  projectName: string;
  /** Null for a session with no task of its own, a Command Terminal. */
  title: string | null;
  displayId: number | null;
}

/** A column with an agent limit and tasks waiting in it. */
export interface QueueColumnLine {
  projectId: string;
  swimlaneId: string;
  columnName: string;
  maxAgents: number;
  /** Agents holding the column's slot. More than its limit after the limit is turned on. */
  holders: QueueTask[];
  /** Tasks waiting, first in line first: the order of their cards. */
  waiting: QueueTask[];
}

/** Who is waiting for an agent slot, and why. Only main can see all of it. */
export interface QueueSnapshot {
  columns: QueueColumnLine[];
  /** Every queued session in queue order, whatever it waits for. */
  global: QueueTask[];
}

/** Where a spawn runs when it is on a remote host, resolved by the caller from the host's own answers. */
export interface SpawnRemote {
  hostId: string;
  /** The folder on the host the PTY starts in, verbatim: nothing here checks it exists. */
  cwd: string;
  /** The host's login shell by program name (zsh, fish, nu, ...), which decides how a typed command is quoted. */
  shellName: string;
}
/**
 * What started a session, as a launch failure report tags it. A fixed list, so
 * the value is safe on an event. `retry` is the one automatic second launch a
 * launch that never started gets (`src/main/pty/agent-launch-report.ts`).
 * `open` is a resume because a person opened the task on the desktop, and
 * `phone_open` the same resume because they opened it on a paired phone.
 * `agent` is a resume an agent made at the owner's request (`kangentic_resume_task`).
 */
export type LaunchStartPath =
  | 'board'
  | 'resume'
  | 'command_terminal'
  | 'workflow'
  | 'phone'
  | 'startup_recovery'
  | 'retry'
  | 'open'
  | 'phone_open'
  | 'agent'
  // The Artifacts view's Design agent (#1370), a hidden transient session in a task's worktree.
  | 'design_agent'
  // A shell pane (#1302). It runs no agent, so no launch report ever carries it.
  | 'shell_pane';

/**
 * How a launch handed the agent its opening prompt, for the session-id report:
 * on its command line, typed in once it was ready, or none at all. An agent that
 * writes its session file only at its first turn (Codex's rollout) has nothing
 * to find on a launch with no prompt.
 */
export type OpeningPromptDelivery = 'command_line' | 'typed' | 'none';

/**
 * How a fresh launch got the agent's conversation id before it ran, for the
 * session-id report. `ok`, `failed`, `timeout` and `no_id` are the CLI's own
 * answer when it was asked to create one (`createSessionId`); `aborted` is a
 * spawn that stopped waiting for it; `not_asked` is every launch that never
 * asked (a CLI that takes Kangentic's id, one that cannot create one, a run that
 * reports its own id, a resume).
 */
export type SessionIdCreationOutcome = 'ok' | 'failed' | 'timeout' | 'no_id' | 'aborted' | 'not_asked';

/**
 * What an agent CLI's `createSessionId` answered: the id it created, or why there is none.
 * `not_asked` is an adapter whose CLI at this version takes no id of Kangentic's
 * (an OpenCode before 2.2.5), so the id is captured after launch as before.
 */
export type SessionIdCreation =
  | { agentSessionId: string; outcome: 'ok' }
  | { agentSessionId: null; outcome: 'failed' | 'timeout' | 'no_id' | 'not_asked' };

/** A session file a folder scan found (`sessionId.fromFilesystem`): its id, and when it says its conversation started. */
export interface FolderScanCandidate {
  agentSessionId: string;
  startedAt: Date;
}

/** Whether an agent's session store exists (`sessionId.storeEvidence`). */
export type SessionIdStoreEvidence = 'present' | 'absent' | 'unknown';

/** What `sessionId.storeEvidence` is asked about: the session's cwd and spawn, and the ids other sessions claimed. */
export interface SessionIdStoreEvidenceOptions {
  cwd: string;
  cliTarget?: StoredCliTarget | null;
  spawnedAt?: Date;
  claimedSessionIds?: ReadonlySet<string>;
}

/** Whether an agent's CLI holds a login (`sessionId.loginEvidence`). */
export type SessionIdLoginEvidence = 'signed_in' | 'signed_out' | 'unknown';

/**
 * Whether an agent's hook layer loaded in a session (`sessionId.hookLoadEvidence`). `replaced` is a
 * folder's hook file that names another session's events: Antigravity keeps one entry per folder,
 * written by the latest spawn there.
 */
export type SessionIdHookLoadEvidence = 'events' | 'setup' | 'none' | 'replaced' | 'unknown';

/**
 * Whether a session's command passed hooks its agent confirmed it trusts (`AgentParser.takeSpawnHookTrust`),
 * read by an agent that asks its CLI before it passes hooks (Codex). `confirmed`: the agent's own answer
 * trusted them and they were passed. `not_confirmed`: the agent answered without trusting them.
 * `read_failed`: the read did not run to an answer. `unread`: no answer by the spawn (still running, or never
 * started). `stale`: the CLI file changed since the read. `setup_failed`: trust was confirmed, but the hook
 * script could not be put in the session's folder. `no_hooks`: the spawn asked for no hooks.
 * Every word but `confirmed` means the session ran without the hooks.
 */
export type SpawnHookTrust = 'confirmed' | 'not_confirmed' | 'read_failed' | 'unread' | 'stale' | 'setup_failed' | 'no_hooks';

/**
 * Which major's activity plugin a spawn's command wired (`AgentParser.takeSpawnPluginMajor`), for an
 * agent whose majors take different plugins: `1` or `2`, or `none` when it wired none (a remote server,
 * no events pipeline). A late or missing id then says whether a CLI of one major ran another's plugin
 * (Sentry DESKTOP-3A).
 */
export type SpawnPluginMajor = '1' | '2' | 'none';

/**
 * Where a launch's choice of terminal renderer came from (`AgentAdapter.rendererChoiceSource`), for an
 * agent with more than one: a variable in Kangentic's own `environment`, the CLI's `settings` files (any
 * setting there that decides it, Claude's `tui` and `axScreenReader` included), or Kangentic's `default`. A start that stalled then says whether a choice Kangentic misread could explain
 * it (Sentry DESKTOP-93).
 */
export type RendererChoiceSource = 'environment' | 'settings' | 'default';

/**
 * What the session layer knew about a spawn when it asks whether a startup screen waits on the
 * user (`AgentAdapter.startupScreenWaitsOnUser`). `hookTrust` is the session's own
 * `SpawnHookTrust`, null for an agent that reads none.
 */
export interface StartupScreenFacts {
  hookTrust: SpawnHookTrust | null;
}

/**
 * What came of recording folder trust ahead of a spawn (`AgentParser.takeSpawnFolderTrust`), for an agent
 * whose CLI asks about a folder it has no answer for (Codex). `written`: Kangentic added the folder's entry
 * just before the spawn. `already_trusted`: the folder's entry was there. `already_untrusted`: the folder was
 * recorded at another level, which is left alone, and the CLI may stop to say so. `untrusted_root`: the user
 * marked the project untrusted, so its worktree got no entry. `quote_in_path`: the path holds a single quote,
 * which the entry cannot hold. `write_failed`: the entry could not be written. `unknown`: no outcome was kept
 * for the folder. None of them says the CLI still read the entry: another program can rewrite the file in
 * between.
 */
export type SpawnFolderTrust = 'written' | 'already_trusted' | 'already_untrusted' | 'untrusted_root' | 'quote_in_path' | 'write_failed' | 'unknown';

/** Which read of `sessionId.hookLoadEvidence` this is: at the capture window, or when the outcome settles. */
export type SessionIdHookLoadPhase = 'window' | 'outcome';

/** What `sessionId.hookLoadEvidence` is asked about: the session's cwd, events file and spawn. */
export interface SessionIdHookLoadEvidenceOptions {
  cwd: string;
  eventsOutputPath: string | null;
  cliTarget?: StoredCliTarget | null;
  spawnedAt?: Date;
  /** Which read this is. An agent whose hook file a teardown rewrites answers the outcome's read from its events alone. */
  phase?: SessionIdHookLoadPhase;
}

/**
 * What the resume check (`src/main/transition-engine/resume-conversation-guard.ts`)
 * read before a resume, as fixed values a launch report can send, never a path.
 *
 * - `turns`: whether any record of the lineage showed a turn.
 * - `agentReport`: which agent-written report the check read first, the status
 *   line or the SessionStart hook, or none.
 * - `transcript`: whether the transcript the agent reported (else the newest one a
 *   record kept) is on disk, read after the cwd migration. `unknown` is a stat that
 *   failed with anything but ENOENT.
 * - `cwd`: whether the spawn runs in the cwd the conversation last ran in.
 * - `account`: whether the spawn runs on the account the conversation was written on
 *   (`resumeAccountMatch`), added by the chokepoint once the account is resolved.
 * - `transcriptFolder`: for a transcript on disk, whether it is in the folder the CLI's own resume
 *   reads for the spawn's cwd (`ResumeTranscriptFacts`).
 * - `transcriptMessages`: for a transcript on disk, whether it holds any message.
 *
 * - `goneCheck`: which step of the adapter's proof that the conversation is gone refused, for an
 *   adapter that says. Absent when no proof was asked for, or when it held.
 * - `previousEnd`: how the session being resumed ended, off its record. Absent when no record says.
 *
 * The two `transcript*` facts are absent for a transcript that is not on disk or is on an SSH host, and for an
 * agent whose adapter reads neither. Sentry DESKTOP-7D was a resume refused with its transcript on
 * disk, which nothing else here could explain. They are for the report and decide nothing.
 */
export interface ResumeEvidenceSummary {
  turns: 'yes' | 'no';
  agentReport: 'status' | 'session_start' | 'none';
  transcript: 'on_disk' | 'missing' | 'not_reported' | 'unknown';
  cwd: 'same' | 'moved' | 'unknown';
  account?: ResumeAccountMatch;
  transcriptFolder?: ResumeTranscriptFacts['folder'];
  transcriptMessages?: ResumeTranscriptFacts['messages'];
  goneCheck?: ConversationGoneRefusal;
  previousEnd?: ResumedSessionEnd;
}

/**
 * How the session a resume continues had ended, as its record says (`status`, `suspended_by` and
 * `exit_code`). `paused` is a pause that names nobody, as a move makes. `orphaned` was running when
 * Kangentic stopped without a quit. Sentry DESKTOP-7D resumed a conversation nobody had spoken in, and
 * nothing said how its session came to leave a record that resumes.
 */
export type ResumedSessionEnd =
  | 'paused_user' | 'paused_system' | 'paused_auto' | 'paused_low_memory' | 'paused'
  | 'exited_ok' | 'exited_error' | 'exited'
  | 'orphaned' | 'running' | 'queued';

/**
 * Which step of an adapter's proof that a conversation is gone found no proof
 * (`AgentAdapter.proveConversationGone`), as a fixed word.
 *
 * - `no_path`: no recorded path names this conversation on this computer.
 * - `recorded_path`: the recorded file is there, or could not be proven missing.
 * - `running_home`: the home the resume runs in may hold the conversation.
 * - `other_home`: another home may hold it, where the resume does not look.
 * - `root_unreadable`: a projects folder failed to open for something other than being missing.
 * - `no_root`: no projects folder could be searched at all.
 * - `error`: the proof threw.
 */
export type ConversationGoneRefusal =
  | 'no_path' | 'recorded_path' | 'running_home' | 'other_home' | 'root_unreadable' | 'no_root' | 'error';

/** An adapter's proof that a conversation is gone, with the step that refused when it is not proven. */
export type ConversationGoneAnswer = { gone: true } | { gone: false; refusedBy: ConversationGoneRefusal };

/** What an adapter says of a transcript on disk, for a resume's report (`AgentAdapter.describeResumeTranscript`). */
export interface ResumeTranscriptFacts {
  folder: 'cwd' | 'other' | 'unknown';
  messages: 'yes' | 'no' | 'unknown';
}

/** Whether a resume runs on the account its conversation was written on (`resumeAccountMatch`). */
export type ResumeAccountMatch = 'same' | 'changed' | 'none';

export interface SpawnSessionInput {
  /** Caller-provided session ID. When omitted, spawn() generates one via uuidv4(). */
  id?: string;
  taskId: string;
  projectId: string;
  command: string;
  /**
   * The same launch with other settings, so a session still waiting in the queue
   * can take a model or effort change. Set by the engine; a spawn with none starts
   * with the command it was queued with.
   */
  rebuildCommand?: (settings: { model: string | null; effort: string | null }) => string;
  cwd: string;
  /** What started this session. Required, so a new spawn sink has to say. */
  startPath: LaunchStartPath;
  /** How the opening prompt reaches the agent, where the spawn knows. Read only by the session-id report. */
  openingPrompt?: OpeningPromptDelivery;
  /** How the launch got the agent's conversation id before it ran, where the spawn knows. Read only by the session-id report. */
  sessionIdCreation?: SessionIdCreationOutcome;
  /**
   * True when this is a fresh launch and `agentSessionId` was minted for it
   * before it ran (`resolveFreshAgentSessionId`), never for a resume. A launch
   * that ends with its CLI never run then names no conversation, which its
   * record says (`SessionRecord.agent_never_ran_at`).
   */
  mintedAgentSessionId?: boolean;
  /**
   * The agent CLI's version as detection read it. Raw detector text, so
   * `cliVersionTag` vets it before it reaches an event.
   */
  agentCliVersion?: string | null;
  /**
   * The CLI path the command builder was handed (after `resolveShimLaunch`).
   * Main keeps it; a launch report sends only whether it exists.
   */
  agentCliPath?: string | null;
  /**
   * What the resume check read before this resume (`assessResumeConversationWithEvidence`).
   * Null or omitted on a fresh spawn. A launch report sends it as fixed values.
   */
  resumeEvidence?: ResumeEvidenceSummary | null;
  env?: Record<string, string>;
  statusOutputPath?: string; // path for the status bridge JSON file
  eventsOutputPath?: string; // path for the event bridge JSONL file (activity log)
  /**
   * True when this session's command resumes an earlier conversation, whether
   * or not it also carries a prompt. A fact about the command, read as one by
   * the launch-failure mark, the "No conversation found" check and the usage
   * reader. Never set it to shape the activity seed: that is `seedIdle`.
   */
  resuming?: boolean;
  /**
   * Who started a resuming session, when it was not a person: `'recovery'`,
   * Kangentic after a quit, a crash or a pty host loss. Rides the
   * `'session-resumed'` event, so workflow recovery can tell that the agent's
   * background commands died with the old process. Unset means a person.
   */
  resumedBy?: SessionResumer;
  /** True for ephemeral command terminal sessions. */
  transient?: boolean;
  /** Set for a workflow's own agent (transient, never a Command Terminal). See src/shared/sessions/session-owner.ts. */
  workflowId?: string | null;
  /** Set for a shell pane (transient, no agent, never a Command Terminal). See src/shared/sessions/session-owner.ts. */
  shellFor?: ShellPaneOwner | null;
  /** Set for a Design agent: the task it designs for (transient, hidden, never a Command Terminal). */
  designAgentFor?: string | null;
  /** For a resumed Design agent, how long its last turn took (`Session.designAgentLastTurnMs`). */
  designAgentLastTurnMs?: number | null;
  /**
   * The `KANGENTIC_TASK_ID` the PTY is tagged with, when it is not `taskId`. A
   * task's shell pane is tagged with its task, so the Done reap finds what it
   * left behind, and a Command Terminal's shell with its terminal's tag.
   */
  processTag?: string;
  /** For a transient session, its durable Command Terminal slot (`slot-1`, ...),
   *  as `startCommandTerminal` allocated it. Recorded so every surface names the
   *  terminal the same way. See src/shared/command-terminal/command-terminal-name.ts. */
  commandTerminalSlot?: string | null;
  /** For a transient session, the branch it was actually spawned on (the RESOLVED
   *  branch, after any checkout fallback). Recorded so the monitor can tell you
   *  where a terminal is working, the way a task row names its column. */
  commandTerminalBranch?: string | null;
  /** Agent-specific parser for status/event output. Falls back to ClaudeStatusParser if omitted. */
  agentParser?: AgentParser;
  /** Human-readable agent name for diagnostic logs (e.g. "claude", "gemini").
   *  Survives production minification unlike `agentParser.constructor.name`. */
  agentName?: string;
  /** The agent account the session runs on (task #1057), so its usage is read as that
   *  account's. Absent for an agent without accounts. */
  accountId?: string | null;
  /** That account's kind, sent as the launch report's `account_kind` tag. Absent with no account. */
  accountKind?: AgentAccountKind | null;
  /**
   * The resolved permission mode the session spawns under, the value its
   * record's `permission_mode` gets. Carried on the session because the spawn
   * analytics event fires inside spawn(), before the caller inserts that
   * record, so it cannot be read from the database at that moment.
   */
  permissionMode?: PermissionMode | null;
  /** Steps to write to the PTY to ask the agent to exit before it is killed (e.g. ['\x03', '/exit\r']). */
  exitSequence?: ExitSequenceStep[];
  /**
   * Caller-owned agent session UUID. Set when the adapter declares
   * `supportsCallerSessionId = true` and the spawn pipeline pre-generates
   * a UUID before invoking the CLI (e.g. Claude `--session-id`, Qwen
   * `--session-id`). Lets the spawn flow trigger
   * `notifyAgentSessionId` immediately so `sessionHistoryReader.attach`
   * fires without waiting for capture pathways to round-trip. Null/undefined
   * for adapters that auto-generate IDs (Codex, Gemini, Droid).
   */
  agentSessionId?: string | null;
  /**
   * The swimlane this PTY's session is isolated to (null = the task's main
   * session). Carried onto the live Session so the terminal can badge Main vs
   * Isolated. Defaults to null when omitted.
   */
  isolatedSwimlaneId?: string | null;
  /**
   * Caller-known PTY grid to spawn at, when available (e.g. a Command
   * Terminal branch respawn reusing the still-mounted xterm's current size).
   * A stash under the same id (`takePendingResize`, a resize that beat the
   * spawn) wins over it. Without either, the spawn takes the replaced row's
   * grid, then `restoredGrid`, then DEFAULT_PTY_COLS/ROWS - see
   * session-spawn-flow.ts.
   */
  cols?: number;
  rows?: number;
  /**
   * The grid recorded on the session record this spawn replaces
   * (`SessionRecord.last_pty_cols/rows`). The lowest-priority source before the
   * default: a same-id stash, `cols`/`rows`, and the in-memory predecessor's
   * grid all win over it. It matters where no in-memory predecessor qualifies,
   * which is a resume after a desktop restart (empty registry) or a pty host
   * crash (the lost row is exited). A grid under the phone's row floor is
   * ignored, so nothing starts in the bottom panel's strip.
   */
  restoredGrid?: { cols: number; rows: number };
  /** Start the session as already used (`Session.hasUserInput`): a resumed
   *  Command Terminal holds a conversation from its first frame. */
  hasUserInput?: boolean;
  /**
   * The shell this session must run in, when its CLI decides it rather than
   * the Terminal setting: `wsl -d <distro>` for a CLI installed in that
   * distro. Omitted, the configured shell, as every session ran before.
   */
  shell?: string;
  /**
   * Where the session's agent CLI runs when it is not this machine (a WSL
   * distro). The spawn then lists the agent's environment in `WSLENV`, since
   * nothing else crosses into the distro, and the session carries it for its
   * readers and its reap.
   */
  cliTarget?: StoredCliTarget | null;
  /**
   * The session runs on a remote host over SSH (#913), as resolved by the caller before the spawn.
   * `performSpawn` then sends the host a login shell, a path on the host and an environment of its
   * own making, and never this computer's shell, cwd or environment (see `planRemoteSpawn`). `cwd`
   * stays the local shell folder, where the session's own files live.
   */
  remote?: SpawnRemote;
  /**
   * Start the session idle rather than seeded as thinking, for a fresh task
   * spawn that carries no prompt: an agent launched while its worktree's setup
   * script runs, whose first prompt is typed in once the script ends, and a
   * startup recovery that starts fresh with nothing to open on. A resume seeds
   * idle through `resuming` and needs no flag here.
   */
  seedIdle?: boolean;
  /**
   * Keep the session out of the task's view until `SessionManager.adoptSession`:
   * no `session-changed` or other session event reaches a listener, it is not
   * listed, not the task's live session, and not writable. Set only for an
   * agent launched while its worktree's setup script runs
   * (`TransitionEngine.launchEarlyAgent`), which nothing may type into before
   * its first prompt and which the database knows nothing of until adopted.
   */
  hiddenUntilAdopted?: boolean;
  /**
   * The agent draws its input box in the alternate screen, and any screen it
   * shows first (Claude's approval of a new project MCP server) outside it
   * (`AgentAdapter.firstPromptMayBeTyped` answered true for this launch). A
   * background paste then waits for the alternate screen, or for a sign the agent
   * is past every such screen (`SessionManager.awaitInputReady`), so it never
   * answers that screen.
   */
  inputInAlternateScreen?: boolean;
  /**
   * Where the launch's renderer choice came from (`AgentAdapter.rendererChoiceSource`),
   * sent as a stalled start's `renderer_from` tag. Absent for an agent that does not say.
   */
  rendererFrom?: RendererChoiceSource | null;
}

/**
 * What a spawn warning (`TASK_SPAWN_WARNING`) is about. The agent started
 * either way.
 * - `base-not-refreshed`: the base branch could not be fetched, so the
 *   worktree may start from a stale base.
 * - `setup-script-failed`: the worktree's setup script failed after the agent
 *   was already working (`git.holdPromptForInitScript` off), so the task kept
 *   its agent and worktree, and the agent was told.
 */
export type SpawnWarningKind = 'base-not-refreshed' | 'setup-script-failed';

export interface SpawnTransientSessionInput {
  projectId: string;
  /** A saved prompt to send when this starts a fresh conversation. */
  boardPromptId?: string;
  /** The window's durable slot id (`slot-1`, `slot-2`, ...). A desktop window is
   *  anchored to its slot before it spawns, so it asks for that one; main grants
   *  it when the project has no live terminal in it and refuses otherwise. Omitted,
   *  main allocates the lowest free slot (how a phone's start is numbered). */
  slot?: string;
  /** Branch to checkout before spawning. If omitted, uses the project's default base branch. */
  branch?: string;
  /** See `SpawnSessionInput.cols`/`rows` - the same seed-the-real-grid escape hatch. */
  cols?: number;
  rows?: number;
  /**
   * Resume this earlier conversation (`CommandTerminalHistoryEntry`) instead of
   * starting a fresh one. The terminal starts on the agent that held it, keeps
   * its name, and stays on the checked-out branch: a resume never fetches or
   * checks out.
   */
  resumeAgentSessionId?: string;
}

/** Where the Command Terminal panel sits: fractions (0..1) of the area between
 *  the title bar and the status bar, plus whether it fills that area. */
export interface CommandTerminalPanelGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  maximized: boolean;
}

/** The panel's grid shapes, each with a place of its own: one terminal, two side
 *  by side, and three or four in two columns by two rows, which share a minimum. */
export type CommandTerminalPanelShape = 'one' | 'two' | 'grid';

/** The panel's place for each grid shape that has one. */
export type CommandTerminalPanelPlaces = Partial<Record<CommandTerminalPanelShape, CommandTerminalPanelGeometry>>;

/**
 * One earlier conversation a project's Command Terminals held, for the panel's
 * Earlier list. Only conversations someone used, whose terminal has ended, and
 * whose agent can still find the transcript.
 */
export interface CommandTerminalHistoryEntry {
  agentSessionId: string;
  /** The terminal's name when it ended, or null if it was never named. */
  label: string | null;
  /**
   * The first thing typed into the conversation, on one line, or null. Names
   * the row when `label` is null: with no Automation agent nothing names a
   * terminal. Never seeded as a resumed terminal's title.
   */
  firstPrompt: string | null;
  agentName: string;
  /** UTC ISO time the conversation ended. */
  endedAt: string;
}

/** One conversation whose transcript matched a search of the Earlier list. */
export interface CommandTerminalHistorySearchHit {
  agentSessionId: string;
  /** The transcript around the best match, on one line. */
  snippet: string;
  /** Where the match sits in `snippet`; equal when no word could be placed. */
  matchStart: number;
  matchEnd: number;
}

export interface CommandTerminalHistorySearchResult {
  /** Knowledge Graph indexing is off, so no conversation text was searched. */
  indexingOff: boolean;
  /** Best match first, one per conversation. */
  hits: CommandTerminalHistorySearchHit[];
}

export interface SpawnTransientSessionResult {
  session: Session;
  /** The slot main gave the terminal (`slot-N`). */
  slot: string;
  /** The branch the terminal actually started on, after any checkout fallback. */
  branch: string;
  /** Why the start stayed on a branch other than the one it aimed for, when it did. */
  checkoutError?: string;
  /** The terminal started but delivery of its saved prompt could not be confirmed. */
  promptDeliveryError?: true;
}

export interface NotificationInput {
  title: string;
  body: string;
  projectId: string;
  taskId: string;
  /** The event this notice reports, which picks its sound. A Notify me row has none. */
  event?: NotificationEventKey;
}

/** The answer to a Custom file choice in the sound picker. */
export type CustomSoundPick =
  | { status: 'picked'; fileName: string }
  | { status: 'cancelled' }
  | { status: 'refused'; reason: string };

// === Board Configuration (kangentic.json) ===

export interface BoardColumnConfig {
  id?: string; // opaque DB UUID for reconciliation identity
  name: string;
  /** Free-form description of the column's purpose. Shared with the team. */
  description?: string | null;
  role?: SwimlaneRole;
  icon?: string;
  color?: string;
  autoSpawn?: boolean;
  permissionMode?: PermissionMode | null;
  planExitTarget?: string; // name of target column
  /** Who approves a plan in this column (see PlanApproval). Omitted = 'manual'. */
  planApproval?: PlanApproval;
  /** How many agents run in this column at once (see `Swimlane.max_agents`). Omitted = no limit. */
  maxAgents?: number | null;
  archived?: boolean;
  /**
   * LEGACY. The column's message to its agent, before automations existed.
   * Read on apply and converted into a `send_message` automation on the column's
   * On enter group; never written any more. See `columns[].automations`.
   */
  autoCommand?: string | null;
  /** LEGACY companion to `autoCommand`. Read on apply, never written. */
  autoCommandMode?: AutoCommandMode;
  /**
   * What happens when a task enters this column, when its agent finishes a
   * turn here, and when the task leaves.
   *
   * Three named arrays rather than one list with an `on` key per row: it
   * mirrors the three groups the UI shows, array order IS each row's `position`
   * within its group, and adding an exit automation touches only the `onExit`
   * array in a diff. An empty group is an absent key.
   */
  automations?: BoardColumnAutomations;
  agentOverride?: string | null;
  /** Adapter-specific model identifier passed at spawn time (e.g. Claude `--model`). Null inherits the agent default. */
  modelOverride?: string | null;
  /** Adapter-specific effort/reasoning level passed at spawn time (e.g. Claude `--effort`). Null inherits the agent default. */
  effortOverride?: string | null;
  handoffContext?: boolean;
  /** Which session track this column runs a task on (see SessionTarget). Omitted = 'main'. */
  sessionTarget?: SessionTarget;
  /** What to do with that track on entry (see SessionSpawnStrategy). Omitted = 'create_or_resume'. */
  sessionSpawnStrategy?: SessionSpawnStrategy;
}

/**
 * One automation as it appears in `kangentic.json`.
 *
 * The type's own fields sit FLAT on the row rather than under a `with` object:
 * `{ "name": "Ping", "type": "webhook", "url": "..." }` reads better in a file
 * a team reviews in diffs than wrapping a single field. The price is that a
 * field key could collide with a key the row shape owns, which is why every
 * key in `RESERVED_AUTOMATION_KEYS` is reserved and
 * `tests/unit/automation-manifest-reserved-keys.test.ts` fails an adapter that
 * declares one of them.
 */
/**
 * A `kangentic.json` row's Condition, as written: a Text match, an Agent
 * evaluation, or both (format version 2), and every kind written must hold. A
 * Text match on the agent's line is the short form, `{ "text": ... }`; one on
 * the user's message is the long form, `{ "text": { "from": "user",
 * "patterns": ... } }`, which also takes `"from": "agent"`.
 */
export type BoardAutomationCondition =
  | { text: string | string[] | BoardTextMatchCondition; agent?: string }
  | { agent: string };

/**
 * A `kangentic.json` row's Task lines (format version 2): priority level NAMES
 * and labels. Either kind may be left out. A kind is a bare list (With, the
 * only form before format 4) or `{ "with": [...], "without": [...] }` (format 4),
 * which the writer uses only when the kind has a Without list.
 */
export interface BoardAutomationFilter {
  priorities?: BoardFilterList;
  labels?: BoardFilterList;
}

/** One kind of a written filter: a bare list is With. */
export type BoardFilterList = string[] | { with?: string[]; without?: string[] };

/** The long form of a `condition.text`: whose message it reads, and its patterns. */
export interface BoardTextMatchCondition {
  from: TextMatchSource;
  patterns: string | string[];
}

export type BoardAutomationConfig = {
  name: string;
  type: string;
  /** Omitted means enabled. Only `false` is ever written. */
  enabled?: boolean;
  /**
   * When the row runs, one kind of two, the way the Edit automation dialog's
   * Condition card holds one: `{ "agent": "..." }`, prose the Automation agent
   * judges, or `{ "text": "..." | ["...", ...] }`, a Text match checked in code
   * against the last line the agent writes when its turn ends (one pattern per
   * item, `*` a wildcard, a leading `!` meaning not; `onTurnEnd` rows only).
   * `{ "text": { "from": "user", "patterns": ... } }` matches the user's last
   * message in the turn instead.
   * A plain string is what older builds wrote, read as an Agent evaluation.
   * Omitted means the row always runs.
   */
  condition?: string | BoardAutomationCondition;
  /**
   * The Condition's Task lines: priority level names and labels, each list
   * matching any of its values (format version 2). Omitted means every task.
   */
  filter?: BoardAutomationFilter;
  /**
   * The Text match key older builds wrote, read only: one pattern, a leading
   * `!` ignored as it was then. A build that reads this file writes
   * `condition.text` instead.
   */
  finalLine?: string;
  /** The most times the row may run on one task, across visits. Omitted means no limit. */
  maxRuns?: number;
} & Record<string, unknown>;

/**
 * A column's built-in "Send first message" row in kangentic.json (format 3).
 * Written only where it differs from the default: `enabled` only as `false`,
 * `message` only when reworded, `filter` and `condition` (format 4) only when
 * set. No key is the default, on with `DEFAULT_FIRST_MESSAGE` for every task.
 * A wrong type or a blank message is the default.
 */
export interface BoardFirstMessageConfig {
  enabled?: false;
  message?: string;
  /** The row's Condition Task lines, as a row's `filter` writes them. */
  filter?: BoardAutomationFilter;
  /** The row's Condition Agent evaluation, as a row writes an Evaluation-only Condition. */
  condition?: string;
}

export interface BoardColumnAutomations {
  /** The built-in row a task's first agent in the column opens on. Not a trigger group. */
  firstMessage?: BoardFirstMessageConfig;
  onEnter?: BoardAutomationConfig[];
  /** Each time the agent working in the column finishes a turn there. */
  onTurnEnd?: BoardAutomationConfig[];
  onExit?: BoardAutomationConfig[];
}

export interface BoardActionConfig {
  id?: string; // opaque DB UUID for reconciliation identity
  name: string;
  type: ActionType;
  config: ActionConfig;
}

export interface BoardTransitionConfig {
  from: string; // column name or '*'
  to: string; // column name
  actions: string[]; // action names
}

/**
 * A command the task window's header and menu run. Every shortcut shows in
 * both: the header folds one that does not fit into its menu. A `display` key
 * an older build wrote (file format 4 and earlier) is read and dropped.
 */
export interface ShortcutConfig {
  id?: string;           // UUID for merge identity (assigned on write-back)
  label: string;         // "Open in VS Code"
  icon?: string;         // Lucide icon key: 'code', 'git-branch', etc. Default: 'hammer'
  command: string;       // "code \"{{cwd}}\"" -- template with variables
}

/**
 * One column's strategy delta inside a Board Profile.
 *
 * SPARSE BY DESIGN, with three states per field - consumers MUST branch on key
 * PRESENCE (`'modelOverride' in entry`), never `entry.modelOverride ?? lane.x`:
 *
 *   key absent         -> inherit the column's own base value
 *   key present, null  -> clear to the agent default (no CLI flag), even when
 *                         the base column pins one
 *   key present, value -> use that value
 *
 * The middle state is why `??` is wrong: a profile must be able to say "Executing
 * runs the agent's default model" against a base column that pins Opus. Sparse
 * (rather than a full copy of every field) means adding a column, or editing a
 * base column, does not silently rot every profile.
 *
 * `JSON.stringify` drops `undefined` and keeps `null`, so a writer that emits
 * `undefined` for inherit and `null` for clear serializes correctly for free.
 */
export interface BoardProfileEntry {
  agentOverride?: string | null;
  modelOverride?: string | null;
  effortOverride?: string | null;
  permissionMode?: PermissionMode | null;
  autoCommand?: string | null;
  autoCommandMode?: AutoCommandMode;
  autoSpawn?: boolean;
  handoffContext?: boolean;
  sessionTarget?: SessionTarget;
  sessionSpawnStrategy?: SessionSpawnStrategy;
  /**
   * Name of the target column (NOT a uuid), matching `BoardColumnConfig.planExitTarget`.
   * This one field keeps the by-name convention it already round-trips under; it is
   * resolved to a swimlane id at read time.
   */
  planExitTarget?: string;
}

/**
 * A named alternate ladder of per-column STRATEGY settings, so a task can ride
 * different horsepower per column (e.g. Planning in Opus xhigh, Executing in
 * Opus high, Merge in Sonnet high) without changing the shared board for
 * everyone else.
 *
 * Column IDENTITY (which columns exist, their name, order, role, color, icon) is
 * singular across profiles - only strategy is profile-scoped.
 *
 * Lives only in `kangentic.json` / `kangentic.local.json`, following the
 * `ShortcutConfig` pattern: no DB table and no migration, with team/local scoping
 * for free. A task's ASSIGNMENT to a profile is separate per-machine state
 * (`tasks.profile_id`).
 *
 * `id` is a stable uuid and is what `tasks.profile_id` stores; `name` is display
 * only, so a teammate renaming a profile never detaches in-flight tasks. Entries
 * are keyed by swimlane uuid for the same reason - a column RENAME is far more
 * common than a uuid regeneration, and name-keying would silently detach every
 * entry on a rename with no error.
 */
export interface BoardProfile {
  /** UUID, assigned on write-back (mirrors `ShortcutConfig.id`). */
  id: string;
  /** Unique display name. */
  name: string;
  description?: string;
  /** Per-column deltas, keyed by swimlane uuid. A column with no entry inherits its base config verbatim. */
  columns: Record<string, BoardProfileEntry>;
}

/**
 * One of a project's boards in `kangentic.json`, other than its home board.
 * `name` is always there in the team file. `kangentic.local.json` holds only
 * the id and the columns it overrides.
 */
export interface BoardSectionConfig {
  id?: string;
  name?: string;
  columns: BoardColumnConfig[];
}

export interface BoardConfig {
  version: number;
  /**
   * The home board's columns. In `kangentic.local.json`, the overrides of
   * them. A project's other boards are in `boards`.
   */
  columns: BoardColumnConfig[];
  /**
   * The home board's identity, once the project has had a second board.
   * `position` is its place among the boards, left out when it is first.
   * Format 7 (#1075).
   */
  board?: { id?: string; name?: string; position?: number };
  /**
   * The project's other boards, in order (#1075). An absent key says nothing
   * about them, since an older branch may be checked out. An empty list says
   * there are none. Format 7.
   */
  boards?: BoardSectionConfig[];
  /**
   * LEGACY, read-only. Named actions and `from -> to` transitions, from before
   * automations belonged to a column. Still READ on apply so a file written by
   * an older build converts; never written again.
   */
  actions?: BoardActionConfig[];
  transitions?: BoardTransitionConfig[];
  shortcuts?: ShortcutConfig[];
  /**
   * Saved prompts: the user's own, and starters holding only what differs from
   * the shipped ones (`src/shared/board/board-prompts.ts`). Team prompts here,
   * Personal ones in `kangentic.local.json`. Format 5 (#1403).
   */
  prompts?: BoardPromptEntry[];
  /**
   * Named alternate strategy ladders (see BoardProfile). Absent / empty means
   * every task runs the columns' own settings, i.e. the synthetic "Default"
   * profile, which is deliberately NOT stored here.
   *
   * Like `shortcuts`, this key has no DB representation, so `buildBoardConfigFromDb`
   * must carry it across from the existing team config or a column edit destroys it.
   */
  profiles?: BoardProfile[];
  defaultBaseBranch?: string;
  /**
   * The project's Stop script: a shell command Kangentic runs in a task's folder
   * after an idle pause, and before a terminal transition's reap,
   * when the task left something running (`src/main/stop-script/`). Team-shared,
   * since how to stop a stack is a fact about the repository. Absent, or empty
   * in `kangentic.local.json`, means none. Like `shortcuts`, it has no DB
   * representation, so `buildBoardConfigFromDb` must carry it across.
   */
  stopScript?: string;
  /**
   * How to serve the app from a task's worktree, for its Design agent to capture
   * (`src/main/design-serve/`). Kangentic runs `command` in the worktree when the
   * task's Design agent starts, with `{{port}}` in `command` and `url` filled with a
   * port it reserved, waits for the port to listen, and opens the task's Browser
   * pane on `url`. Team-shared, and `kangentic.local.json` replaces it whole. No DB
   * representation, so `buildBoardConfigFromDb` carries it across. Format 6.
   */
  serve?: BoardServeConfig;
  _modifiedBy?: string;
}

/** A project's serve command (`BoardConfig.serve`). Both are required and non-empty. */
export interface BoardServeConfig {
  /** A shell command run in the task's worktree; `{{port}}` is the reserved port. */
  command: string;
  /** The page the Browser pane opens once the port listens; `{{port}}` is the same port. */
  url: string;
}

/**
 * Why a Stop script failed, as facts the renderer words: a non-zero exit with the
 * last line it printed, a run past its budget, or a run that never got that far
 * (`detail` is the raw error).
 */
export type StopScriptFailure =
  | { kind: 'exit-code'; exitCode: number; detail: string }
  | { kind: 'timeout'; timeoutMs: number }
  | { kind: 'error'; detail: string };

/** A Stop script run that failed, pushed on `STOP_SCRIPT_FAILED`, at most one a minute per project. */
export interface StopScriptFailedEvent {
  projectId: string;
  taskId: string;
  taskTitle: string;
  failure: StopScriptFailure;
}

// === Preload API (exposed to renderer via contextBridge) ===

/** Summary of a dev test-harness git-change seed (see DEV_SEED_GIT_CHANGES). */
export interface DevSeedGitChangesResult {
  /** Number of repos (active worktrees + project) that were seeded. */
  repos: number;
  /** The seed directory created in each repo (e.g. 'seed-3'). */
  dir: string;
  /** Commits in the seed chain ahead of base, per repo (a rich commit-history browser fixture, not one giant commit). */
  commits: number;
  /** Distinct fixture files committed ahead of base across the whole chain, per repo. */
  committed: number;
  /** Files staged in the index (M/A/D/R), per repo. */
  staged: number;
  /** Files changed in the working tree only (M/D/U), per repo. */
  working: number;
}

/** Summary of a dev test-harness knowledge-graph seed (see DEV_SEED_KNOWLEDGE_GRAPH). */
export interface DevSeedKnowledgeGraphResult {
  /** Synthetic conversations written. */
  documents: number;
  /** Chunks written across those conversations. */
  chunks: number;
  /** The newest of those chunks, left without vectors for the embedding drain. */
  pendingChunks: number;
  /** Planted topic clusters the documents were drawn from. The Knowledge Graph
   *  layout is expected to recover these, which is what makes the seeded
   *  corpus a ground truth rather than just filler. */
  clusters: number;
  /** Throwaway tasks the sessions were hung off, for provenance edges. */
  tasks: number;
  /** Embedding width used, taken from the SELECTED model, never hardcoded. */
  dimensions: number;
  /** Model tag stamped on every seeded chunk. */
  modelTag: string;
}

/** Summary of a dev test-harness REAL-index mirror (see DEV_SEED_KNOWLEDGE_GRAPH_REAL). */
export interface DevSeedKnowledgeGraphRealResult {
  /** The real project the slice was copied from. */
  sourceProject: string;
  documents: number;
  chunks: number;
  tasks: number;
  dimensions: number;
  /** The embedding model tag the copied vectors carry, the source's own. */
  modelTag: string;
  /** The newest chunks, copied without their vectors for the embedding drain. */
  pendingChunks: number;
}

/** A real-index mirror that had nothing to copy: no real project, or no embedded
 *  index in it. The harness falls back to the synthetic seed. */
export interface DevSeedKnowledgeGraphRealUnavailable {
  unavailable: string;
}

/**
 * The web demo's sample install, as board rows for a preview to index (see
 * DEV_SEED_KNOWLEDGE_GRAPH_DEMO and scripts/capture-demo-knowledge-graph.mjs). Every `key` is the
 * dataset's own id, so the snapshots read back out can be mapped onto the demo's rows.
 *
 * The same rows, placed in their own columns, are the board a recorded agent's `kangentic_*`
 * calls answer from (scripts/capture-demo-sessions.mjs, a manifest entry marked `mcp`).
 */
export interface DevSeedKnowledgeGraphDemoPlan {
  projects: Array<{
    key: string;
    name: string;
    /** A repository whose history is the one the demo's History pane shows. */
    path: string;
    defaultAgent: string;
    /** Home board column name to the agent the column names, as the board's own Column Manager sets it. */
    columnAgents?: Record<string, string>;
    /** What the home board is called, which a project with a second board gives it. */
    homeBoardName?: string;
    /** The boards after the home board, each with its columns in order, To Do first and Done last. */
    otherBoards?: Array<{
      name: string;
      columns: Array<{
        name: string;
        role: SwimlaneRole | null;
        color: string;
        icon: string;
        description: string | null;
        permissionMode: PermissionMode | null;
        autoSpawn: boolean;
        agent: string | null;
      }>;
    }>;
    tasks: Array<{
      key: string;
      title: string;
      description: string;
      labels: string[];
      displayId: number;
      done: boolean;
      archived: boolean;
      /** The one of `otherBoards` the task is on, by name. Absent, it is on the home board. */
      board?: string;
      /**
       * The column the task sits in, by name. Absent, a task that is not done lands in To Do,
       * which starts nothing, as the graph capture wants. Set, it lands where the demo board
       * shows it, so a recorded `kangentic_*` call reads the board the scene paints.
       */
      lane?: string;
      branchName?: string | null;
      baseBranch?: string | null;
      /** The task's worktree, which `kangentic_get_current_task` matches a caller's cwd against. */
      worktreePath?: string | null;
    }>;
    /** Backlog items, which the task-record corpus indexes beside the tasks. */
    backlog: Array<{
      title: string;
      description: string;
      priority: number;
      labels: string[];
    }>;
    sessions: Array<{
      key: string;
      taskKey: string;
      /** The agent's registry name; the seeder resolves its session type. */
      agent: string;
      /** The agent's own id for its history, or null when it keeps none. */
      agentSessionId: string | null;
      /** The directory the agent ran in, which its history is filed under. */
      cwd: string;
    }>;
  }>;
}

/** What a demo-graph seed registered: each project's id and its rows' ids, mapped to the dataset keys. */
export interface DevSeedKnowledgeGraphDemoResult {
  projects: Array<{
    key: string;
    projectId: string;
    /** Preview task id to dataset task id. */
    taskKeys: Record<string, string>;
    /** Preview session id to dataset session id. */
    sessionKeys: Record<string, string>;
    /** The project's MCP server URL, as a spawn's mcp.json names it, or null when the server is off. */
    mcpUrl: string | null;
  }>;
  /** The MCP server's per-launch token, sent as `X-Kangentic-Token`, or null when the server is off. */
  mcpToken: string | null;
}

/** Summary of a dev test-harness usage-data seed (see DEV_SEED_USAGE_DATA). */
export interface DevSeedUsageDataResult {
  /** Synthetic finalized sessions written to usage_history (across all projects). */
  sessions: number;
  /** Synthetic turns written to conversation_turn_usage (across all projects). */
  turns: number;
  /** Days of history covered. */
  days: number;
  /** Registered projects seeded (descending volume per project). */
  projects: number;
}

/** Summary of a dev test-harness artifacts seed (see DEV_SEED_ARTIFACTS). */
export interface DevSeedArtifactsResult {
  /** Artifacts the task holds after the seed. */
  artifacts: number;
}

/** Summary of a dev test-harness large-conversation seed (see DEV_SEED_LARGE_CONVERSATION). */
export interface DevSeedLargeConversationResult {
  /** The throwaway task's Kangentic session record id. */
  sessionId: string;
  /** The throwaway task's id. */
  taskId: string;
  /** Turns written by this click. */
  turnsAdded: number;
  /** Running total of turns written to the transcript file across every click for this seed. */
  totalTurns: number;
  /** The Claude session JSONL file the turns were written to. */
  filePath: string;
}

/** A mouse back/forward press inside a Browser pane's guest page, forwarded from
 *  main. See `ElectronAPI['browser']['onGuestMouseButton']`. */
export interface GuestMouseButtonEvent {
  webContentsId: number;
  button: 'back' | 'forward';
  phase: 'down' | 'up';
  /** `Date.now()` in the MAIN process, when the button actually moved. */
  at: number;
}

/**
 * Where a renderer error came from, sent alongside the message on
 * `ElectronAPI['analytics']['trackRendererError']`.
 *
 * The message alone is not locatable: `Cannot read properties of undefined
 * (reading 'split')` told us nothing about which surface threw it, because all
 * three reporters (both error boundaries and the bare unhandled-rejection
 * listener) sent a message and nothing else.
 */
export interface RendererErrorContext {
  /** Which reporter caught it. The most useful field by far: it says whether a
   *  component stack exists at all, since only the boundaries have one. */
  boundary: 'root' | 'panel' | 'unhandled_rejection';
  /** `PanelErrorBoundary`'s static `label` prop ("Changes", "Monitor"). */
  panel?: string;
}

export interface ElectronAPI {
  // Dev-only (preview): present only when __KANGENTIC_DEV__ (build-excluded in prod).
  dev?: {
    /** Create + return a synthetic ephemeral project for the preview. */
    createEphemeralProject: () => Promise<Project>;
    /**
     * Seed a realistic all-scopes/all-statuses git changeset into each given
     * ephemeral preview repo (active task worktrees + the project) so the Changes
     * tab has something to review. Silently skips any path outside the
     * preview-projects root.
     */
    seedGitChanges: (targetPaths: string[]) => Promise<DevSeedGitChangesResult>;
    /**
     * Seed (or, on a re-click for the same project, append to) a throwaway
     * task + session backed by a real synthetic Claude session JSONL
     * transcript file, `count` turns long - the fast path to a huge realistic
     * transcript for exercising the Conversation viewer's
     * scrolling/search/performance, without running a real agent for hours.
     */
    seedLargeConversation: (count: number) => Promise<DevSeedLargeConversationResult>;
    /**
     * Seed `days` of realistic synthetic usage (sessions across several
     * agents/models plus per-turn time series, newest inside the trailing
     * live window) into EVERY registered project's usage ledgers via the real
     * capture repositories, at descending volume per project - the fast path
     * to rich usage-dashboard charts (including a meaningful This Project vs
     * All Projects difference) in a /preview session. Each click appends a
     * fresh batch.
     */
    seedUsageData: (days: number) => Promise<DevSeedUsageDataResult>;
    /**
     * Give a task one sample artifact per kind of file the Artifacts view
     * draws, plus a canvas with three versions, from the files in
     * `tests/fixtures/artifact-samples/`.
     */
    seedArtifacts: (projectId: string, taskId: string) => Promise<DevSeedArtifactsResult>;
    /**
     * Read every host memory sample as low memory (or stop), so the workflow's
     * memory gate can be watched without exhausting the machine. Turning it
     * on also evaluates the last sample at once instead of waiting a tick.
     */
    simulateLowMemory: (on: boolean) => Promise<void>;
    /**
     * Seed a cluster-structured synthetic conversation corpus, the fallback
     * for a machine with no real index to mirror. Vectors are written
     * directly rather than inferred, all but the newest `embeddingBacklog`
     * chunks' (1,000 by default), which are left for the embedding drain.
     */
    seedKnowledgeGraph: (options: {
      documentCount?: number; chunksPerDocument?: number; embeddingBacklog?: number;
    }) => Promise<DevSeedKnowledgeGraphResult>;
    /**
     * Mirror the REAL parent project's conversation index (chunks, vectors,
     * titles) into this preview, so the Knowledge Graph can be judged against
     * actual work. A copy, not a re-embed, of all but the newest
     * `embeddingBacklog` chunks' vectors (1,000 by default), which are left for
     * the embedding drain. Answers `{ unavailable }` when there is no real index
     * here to copy.
     */
    seedKnowledgeGraphReal: (options: {
      documentLimit?: number; sourceProject?: string; embeddingBacklog?: number;
    }) => Promise<DevSeedKnowledgeGraphRealResult | DevSeedKnowledgeGraphRealUnavailable>;
    /**
     * Register the web demo's sample install as real projects, with the rows main's indexer
     * reads, so the demo's Knowledge Graph fixture is built by the shipped pipeline. Driven by
     * scripts/capture-demo-knowledge-graph.mjs; refuses a second seed into the same preview.
     */
    seedKnowledgeGraphDemo: (plan: DevSeedKnowledgeGraphDemoPlan) => Promise<DevSeedKnowledgeGraphDemoResult>;
    /** True only in dev-preview (`/preview`, `--ephemeral`); false in the regular dogfood. */
    isEphemeralPreview: boolean;
    /**
     * The original task's label for a `/preview` window - `#<display_id> - <title>` - so
     * the title bar can identify which task the "Project 1" / "Project 2" clones belong
     * to. Main reuses the same string as the OS window title, so the taskbar thumbnail
     * and the in-app pill always agree. Null outside preview, or when main could not
     * resolve it from the parent project DB.
     */
    previewTaskTitle: string | null;
  };
  // Projects
  projects: {
    list: () => Promise<Project[]>;
    create: (input: ProjectCreateInput) => Promise<Project>;
    /**
     * Delete a project. Its row goes first and its folder last, so the answer can take 30 seconds
     * while another program holds that folder.
     */
    delete: (id: string) => Promise<ProjectDeleteResult>;
    open: (id: string) => Promise<void>;
    getCurrent: () => Promise<Project | null>;
    openByPath: (path: string, overrides?: ProjectOpenByPathOverrides) => Promise<Project>;
    probePath: (path: string) => Promise<ProjectPathProbe>;
    /** Make sure a picked folder is covered by git, initialising a repo when it is not.
     *  A folder already inside a repo is a no-op success, not an error. */
    ensureGit: (path: string) => Promise<ProjectEnsureGitResult>;
    searchEntries: (input: ProjectSearchEntriesInput) => Promise<ProjectSearchEntriesResult>;
    rename: (id: string, name: string) => Promise<Project>;
    setDefaultAgent: (id: string, agentName: string) => Promise<Project>;
    setDefaultModel: (id: string, model: string | null) => Promise<Project>;
    setDefaultEffort: (id: string, effort: string | null) => Promise<Project>;
    reorder: (ids: string[]) => Promise<void>;
    setGroup: (projectId: string, groupId: string | null) => Promise<void>;
    relocate: (id: string, newPath: string, options?: ProjectRelocateOptions) => Promise<ProjectRelocateResult>;
    onMoveProgress: (callback: (progress: ProjectMoveProgress) => void) => () => void;
    onAutoOpened: (callback: (project: Project) => void) => () => void;
    onPathMissing: (callback: (project: Project) => void) => () => void;
    /** A Done task's worktree folder is still on this computer, since access to something in it is refused. */
    onWorktreeFolderLeft: (callback: (folderLeft: ProjectFolderLeft) => void) => () => void;
    /**
     * Main deleted or reconciled project rows the renderer's list did not
     * know about (a dev-only boot prune, or a global-DB recovery that
     * reopened onto a different file). Carries no payload; the renderer
     * refetches `list()` and `getCurrent()` in response. See Sentry DESKTOP-V.
     */
    onListChanged: (callback: () => void) => () => void;
    /** Every project's paused cards (the cards whose footer reads Paused), for the project sidebar. */
    pausedTasks: () => Promise<PausedTasksByProject>;
    /** The whole map again, pushed when any project's paused cards change. */
    onPausedTasksChanged: (callback: (pausedTasks: PausedTasksByProject) => void) => () => void;
  };

  // A project's boards (#1075). Each write names its project, since the sidebar reaches a project that is not open.
  projectBoards: {
    /** Every project's boards, for the sidebar. */
    list: () => Promise<BoardsByProject>;
    /** The whole map again, pushed when any project's boards, or the board of a task with a session, change. */
    onChanged: (callback: (boards: BoardsByProject) => void) => () => void;
    /** A board with To Do and Done, or a copy of `sourceBoardId` without its tasks. */
    create: (projectId: string, input: { name: string; sourceBoardId?: string }) => Promise<CreatedProjectBoard>;
    /** `notSavedReason` says why `kangentic.json` was not written, or null. The change is made either way. */
    rename: (projectId: string, boardId: string, name: string) => Promise<{ board: ProjectBoard; notSavedReason: string | null }>;
    /** `boardIds` is the whole new order. */
    reorder: (projectId: string, boardIds: string[]) => Promise<{ notSavedReason: string | null }>;
    /** Deletes the board's tasks with it. A refusal resolves with why. */
    delete: (projectId: string, boardId: string) => Promise<ProjectBoardDeleteResult>;
  };

  // Project Groups
  projectGroups: {
    list: () => Promise<ProjectGroup[]>;
    create: (input: ProjectGroupCreateInput) => Promise<ProjectGroup>;
    update: (id: string, name: string) => Promise<ProjectGroup>;
    delete: (id: string) => Promise<void>;
    reorder: (ids: string[]) => Promise<void>;
    setCollapsed: (id: string, collapsed: boolean) => Promise<void>;
  };

  // Tasks
  tasks: {
    list: (swimlaneId?: string) => Promise<Task[]>;
    // Mutation methods take an optional trailing `projectId` the renderer
    // stamps at interaction time so the mutation always targets the project it
    // was issued for, even if the user switches projects before the handler
    // runs. The handler prefers it over the ambient current project. See
    // .claude/rules/project-scoped-ipc.md.
    create: (input: TaskCreateInput, projectId?: string | null) => Promise<Task>;
    update: (input: TaskUpdateInput, projectId?: string | null) => Promise<Task>;
    delete: (id: string, projectId?: string | null) => Promise<void>;
    move: (input: TaskMoveInput, projectId?: string | null) => Promise<void>;
    listArchived: () => Promise<Task[]>;
    /**
     * The newest `limit` archived tasks, the total archived count, and the
     * label counts of the archived tasks left out. Cheap hydration payload for
     * the Done column and the board's label lists. The full archive loads
     * lazily via `listArchived` when the Completed dialog opens.
     */
    listArchivedPreview: (limit: number) => Promise<BoardArchivedPreview>;
    unarchive: (input: TaskUnarchiveInput, projectId?: string | null) => Promise<Task>;
    bulkDelete: (ids: string[], projectId?: string | null) => Promise<TaskBulkDeleteResult>;
    bulkUnarchive: (ids: string[], targetSwimlaneId: string, projectId?: string | null) => Promise<void>;
    switchBranch: (input: TaskSwitchBranchInput, projectId?: string | null) => Promise<Task>;
    /**
     * One-click "Pull from <base>": fetch the task's effective base and
     * fast-forward its worktree from origin/<base>. Refuses while a session is
     * running; every non-throw outcome is a TaskUpdateFromBaseResult status.
     */
    updateFromBase: (input: TaskUpdateFromBaseInput, projectId?: string | null) => Promise<TaskUpdateFromBaseResult>;
    setRuntimeOverride: (input: TaskSetRuntimeOverrideInput, projectId?: string | null) => Promise<TaskSetRuntimeOverrideResult>;
    /** On-demand authoritative branch->PR resolve + link for a task (works without a live session). */
    resolvePr: (taskId: string, projectId?: string | null) => Promise<TaskResolvePrResult>;
    /**
     * Parse and look up pasted issue text for the Issues field. Writes nothing.
     * `taskId` names the task the field edits, whose own pull request is refused as a link.
     */
    resolveIssueLink: (text: string, projectId?: string | null, taskId?: string | null) => Promise<ResolveIssueLinkResult>;
    /** The CI checks of a task's linked PR, from its connector. Null when the task has no PR or
     *  its host has no check listing. Throws the connector's error (gh or az unavailable). */
    listPrChecks: (taskId: string, projectId?: string | null) => Promise<PRChecks | null>;
    /** Send the PR's failed checks (with log tails) and any conflict to the task's agent: pasted
     *  into a running agent, else held for its next one. Throws when there is nothing to send. */
    sendPrChecks: (taskId: string, projectId?: string | null) => Promise<PrChecksSendResult>;
    /** Send a comment on picked Changes panel lines to the task's agent, or hold it for the next one. */
    sendChangesComment: (taskId: string, input: ChangesCommentInput, projectId?: string | null) => Promise<ChangesCommentResult>;
    /** Send a saved prompt to the task's running agent, or hold it for the next one. */
    sendBoardPrompt: (taskId: string, promptId: string, projectId?: string | null) => Promise<BoardPromptSendResult>;
    /** Persist the task-detail dialog's layout blob (debounced from the renderer) so it restores across restarts. Pass null to clear. */
    setDetailViewState: (taskId: string, state: TaskDetailViewState | null, projectId?: string | null) => Promise<void>;
    onAutoMoved: (callback: (taskId: string, targetSwimlaneId: string, taskTitle: string, projectId?: string) => void) => () => void;
    /**
     * A task was created, promoted, unarchived or MCP-auto-spawned successfully,
     * but its agent could not start. Those four paths deliberately do not fail
     * the whole operation, so without this the task simply sits there looking
     * identical to a healthy one. `message` is already user-facing. A task MOVE
     * does not use this channel: it rejects the in-flight invoke instead, which
     * the renderer already toasts.
     */
    onSpawnBlocked: (callback: (taskId: string, taskTitle: string, message: string, projectId?: string) => void) => () => void;
    /** A project's Stop script failed for this task. Everything else about the task went on. */
    onStopScriptFailed: (callback: (event: StopScriptFailedEvent) => void) => () => void;
    /**
     * Non-blocking spawn warning: the agent STARTED, but its base branch could
     * not be freshened (a network or credential fetch failure), so it may be
     * running from a stale base. `message` is already user-facing; unlike
     * onSpawnBlocked the renderer adds no copy of its own, because "did not
     * start its agent" would be a lie here. Cooldown-guarded in main so a bulk
     * unarchive while offline produces one toast per project, not one per task.
     */
    /**
     * A spawn went ahead with something wrong the user should know. `kind`
     * picks the toast's title; absent means `'base-not-refreshed'`.
     */
    onSpawnWarning: (callback: (taskId: string, message: string, projectId?: string, kind?: SpawnWarningKind) => void) => () => void;
    /**
     * A column's auto_command finished delivering, and the result is worth
     * telling the user about.
     *
     * Only fires for outcomes a user should act on: a `failed` delivery, or a
     * successful one that had to discard typed text or interrupt a live turn.
     * A plain `confirmed` delivery is silent, and so is `unconfirmed` - most
     * agents expose no transcript verifier at all, so every delivery on them
     * lands there and toasting it would be constant noise that means nothing.
     */
    onAutoCommandResult: (callback: (result: AutoCommandResultNotice) => void) => () => void;
    /**
     * A resume found the agent had deleted the task's conversation (Claude Code
     * removes transcripts older than its `cleanupPeriodDays`), so the task
     * started a new conversation with a recap instead. Also fires for a task
     * startup recovery resumed with nobody watching. A signal: main has already
     * queued the notice, and `takeConversationExpired` is what hands it out.
     */
    onConversationExpired: (callback: (notice: ConversationExpiredNotice) => void) => () => void;
    /**
     * The project's queued expired-conversation notices, oldest first, removed
     * from main's queue so each is shown once. Called on the push and whenever
     * a project becomes current, which is what catches a startup notice the
     * push could not deliver.
     */
    takeConversationExpired: (projectId: string) => Promise<ConversationExpiredNotice[]>;
    onCreatedByAgent: (callback: (taskId: string, taskTitle: string, columnName: string, projectId?: string) => void) => () => void;
    onUpdatedByAgent: (callback: (taskId: string, taskTitle: string, projectId?: string) => void) => () => void;
    onDeletedByAgent: (callback: (taskId: string, taskTitle: string, projectId?: string) => void) => () => void;
    onSessionResync: (callback: (projectId?: string) => void) => () => void;
    /**
     * A task's PR link or PR state was reconciled by the app rather than by an
     * agent: the periodic refresh sweep, the session-idle auto-link, the
     * link-time re-resolve that follows a link write, or the task-detail
     * "Refresh pull request" control.
     *
     * Deliberately quiet, like `onSessionResync`. The board still has to reload
     * (the card's PR chip is stale), but announcing it as "Task updated by
     * agent" is wrong twice over: no agent updated anything, and the sweep can
     * fire it for several tasks at once. An agent's OWN `update_task` /
     * `link_pr` tool call still goes out on `onUpdatedByAgent` and still toasts.
     */
    onPrLinkChanged: (callback: (projectId?: string) => void) => () => void;
    /**
     * A task was moved from the paired mobile app.
     *
     * Deliberately quiet, like `onPrLinkChanged` and `onSessionResync`. The
     * board must reload (the card is rendering in the column it just left), but
     * it is not agent news: `onUpdatedByAgent` would toast `Task updated by
     * agent`, and no agent was involved in a card the user dragged on their own
     * phone. The move is already confirmed on the device that made it, and the
     * card visibly relocating is the feedback here.
     *
     * A third provenance, not a reuse of the other two: those mean "the app
     * reconciled something itself", and this one means "you did this, elsewhere".
     * Keeping it distinct also keeps the dev IPC log honest about where a move
     * came from.
     */
    onMovedByMobile: (callback: (projectId?: string) => void) => () => void;
    /**
     * A task Kangentic moved on its own: a Move to column automation at a turn
     * end, or a workflow starting or advancing a task. Quiet, like
     * `onMovedByMobile`: the board reloads and nothing toasts, because a
     * workflow can move many cards an hour and the run log already records why.
     */
    onMovedByAutomation: (callback: (projectId?: string) => void) => () => void;
    /**
     * The user changed a task from a window other than the main one: the
     * pop-out Agent Monitor's row menu, or a task detail it hosts. That window
     * has its own stores, so main tells the main window, which reloads its board
     * for the open project or invalidates the named project's warm cache.
     *
     * Quiet, like `onMovedByMobile`: the user made the change, in a window they
     * are looking at. The main window sends no such push for its own writes; the
     * in-app monitor resyncs the board itself.
     */
    onChangedInOtherWindow: (callback: (projectId?: string) => void) => () => void;
    /** Every task in a workflow reached Done (`WorkflowCompletedEvent`). */
    onWorkflowCompleted: (callback: (event: WorkflowCompletedEvent) => void) => () => void;
    /** A running workflow stalled on a task (`WorkflowStalledEvent`). */
    onWorkflowStalled: (callback: (event: WorkflowStalledEvent) => void) => () => void;
    /** A reopen paused a workflow, or its reopened tasks being back in Done resumed it (`WorkflowReopenNoticeEvent`). */
    onWorkflowReopenNotice: (callback: (event: WorkflowReopenNoticeEvent) => void) => () => void;
    onSpawnProgress: (callback: (taskId: string, label: string | null) => void) => () => void;
    /**
     * Queryable snapshot of in-flight spawn-progress labels (keyed by taskId).
     * syncSessions reconciles its spawnProgress map against this so an HMR
     * reload during the "Starting agent..." window cannot strand a card.
     */
    getSpawnProgress: () => Promise<Record<string, string>>;
    onBulkDeleteProgress: (callback: (progress: TaskBulkDeleteProgress) => void) => () => void;
  };

  // Local artifacts (#1370): pages and canvases agents save into the project.
  // Every call names its project, captured when the user acted.
  localArtifacts: {
    /** The task's artifacts, read from disk (or the host), with the task's index brought in step. */
    list: (taskId: string, projectId: string) => Promise<LocalArtifact[]>;
    /** Where the view loads one artifact from. Starts the loopback server on first use. */
    urls: (taskId: string, artifactId: string, projectId: string) => Promise<LocalArtifactUrls>;
    deleteVersion: (taskId: string, artifactId: string, version: number, projectId: string) => Promise<void>;
    /** Delete every version older than `version`. The Original stays. */
    deletePreviousVersions: (taskId: string, artifactId: string, version: number, projectId: string) => Promise<void>;
    delete: (taskId: string, artifactId: string, projectId: string) => Promise<void>;
    /** A new canvas with one blank board to sketch on. Returns its artifact, at v1. */
    newCanvas: (taskId: string, projectId: string) => Promise<LocalArtifact>;
    /** A picture of what the artifact shows now, as a data URL, or null for a kind with nothing to draw. */
    still: (taskId: string, artifactId: string, projectId: string, version?: number | 'original') => Promise<string | null>;
    /**
     * Copy a picture of one board of a version, or of the Original, to the clipboard as a PNG,
     * drawn at the board's own size. False when the kind has nothing to draw or the page failed.
     */
    copyPicture: (taskId: string, artifactId: string, projectId: string, version: number | 'original', board: number, crop?: { x: number; y: number; width: number; height: number }) => Promise<boolean>;
    /** Send notes or an Edit to the agent that works on the task's artifacts. */
    send: (taskId: string, input: ArtifactSendInput, projectId: string) => Promise<ArtifactSendResult>;
    /** Start the task's Design agent ahead of its first message, while there is room for it. */
    warmAgent: (taskId: string, projectId: string) => Promise<void>;
    /**
     * Ask the Design agent to publish one version. Resolves once the request is in its terminal;
     * the outcome arrives as `onPublishEnded`. Rejects with the reason it could not be asked.
     */
    publish: (taskId: string, artifactId: string, version: number, projectId: string) => Promise<void>;
    /** The task's Publishes still running. */
    publishing: (taskId: string, projectId: string) => Promise<ArtifactPublishing[]>;
    /** The Publish buttons this window shows, the whole set each time, as `projectId:taskId:artifactId:version` keys. */
    showPublishButtons: (keys: string[]) => Promise<void>;
    /** A Publish ended, published or failed. */
    onPublishEnded: (callback: (event: ArtifactPublishEndedEvent) => void) => () => void;
    /** The turn that read a send's notes ended: the version being built is settled, saved or not. */
    onBuildEnded: (callback: (event: ArtifactBuildEndedEvent) => void) => () => void;
    /** A dropped image, PDF or HTML page becomes a new artifact's Original. */
    importFile: (taskId: string, input: ArtifactImportFileInput, projectId: string) => Promise<LocalArtifact>;
    /** Stop a dropped file's copy; its `importFile` rejects and nothing is kept. */
    cancelImport: (importId: string, projectId: string) => Promise<void>;
    /** A dropped file's copy to a host moved on. Sent only to the window that dropped it. */
    onImportProgress: (callback: (progress: ArtifactImportProgress) => void) => () => void;
    /** A web page or claude.ai link saved as a page, or a Figma link kept, as a new artifact's Original. A link that can't be opened saves nothing. */
    snapshotOriginal: (taskId: string, url: string, projectId: string) => Promise<ArtifactLinkCopy>;
    /** Copy a link's Original again while it has no version; returns the artifact either way. A link that can't be opened keeps the copy it has. */
    retakeOriginal: (taskId: string, artifactId: string, projectId: string) => Promise<LocalArtifact>;
    /** The webview showing a live link board: main forwards an Escape typed into it. */
    markLiveLinkGuest: (webContentsId: number) => Promise<void>;
    /**
     * The element under a click on a still board of the viewer guest `webContentsId`, or null.
     * With a width and height, what a Box drag from (x, y) holds: the outermost elements it
     * holds whole as one selector list, fitted to them, or null when it holds none.
     */
    pickElement: (webContentsId: number, frameUrl: string, x: number, y: number, width?: number, height?: number) => Promise<ArtifactPickedElement | null>;
    /** An Escape was typed into a live link board's page (its guest's id). */
    onLiveLinkEscape: (callback: (webContentsId: number) => void) => () => void;
    /** A version was saved or something was deleted, by an agent or by the user. */
    onChanged: (callback: (event: LocalArtifactsChangedEvent) => void) => () => void;
    /** Opens Settings > Artifacts in the main window, for a popped-out view. */
    openSettings: () => Promise<void>;
    onSettingsRequested: (callback: () => void) => () => void;
    /** Save the owner's changes to the design guide, keeping any an agent made since they were read. */
    saveDesignGuide: (edit: DesignGuideEdit) => Promise<ConfigSetResult>;
    /** An agent changed the design guide. */
    onDesignGuideChanged: (callback: (event: DesignGuideChangedEvent) => void) => () => void;
  };

  // Attachments
  attachments: {
    list: (taskId: string) => Promise<TaskAttachment[]>;
    add: (input: { task_id: string; filename: string; data: string; media_type: string }) => Promise<TaskAttachment>;
    remove: (id: string) => Promise<void>;
    getDataUrl: (id: string) => Promise<string>;
    open: (id: string) => Promise<string>;
  };

  // Swimlanes
  swimlanes: {
    /**
     * The board's columns. `projectId` reads another project's board (a
     * workflow's planned task on it); omitted, the open project's.
     */
    list: (projectId?: string | null) => Promise<Swimlane[]>;
    /**
     * The four column writes act on the open project. `projectId` names the board
     * the edit was for, and main refuses the write once another board is open.
     */
    create: (input: SwimlaneCreateInput, projectId?: string | null) => Promise<Swimlane>;
    update: (input: SwimlaneUpdateInput, projectId?: string | null) => Promise<Swimlane>;
    delete: (id: string, projectId?: string | null) => Promise<void>;
    reorder: (ids: string[], projectId?: string | null) => Promise<void>;
    onUpdatedByAgent: (callback: (swimlaneId: string, swimlaneName: string, projectId?: string) => void) => () => void;
  };

  // Actions
  // Column automations. `replaceForColumn` carries an interaction-time
  // projectId because it mutates rows; the reads do not. See
  // .claude/rules/project-scoped-ipc.md.
  automations: {
    list: (projectId?: string | null) => Promise<ColumnAutomation[]>;
    replaceForColumn: (
      swimlaneId: string,
      rows: AutomationWriteInput[],
      projectId?: string | null,
    ) => Promise<ColumnAutomation[]>;
    runsForTask: (taskId: string, projectId?: string | null) => Promise<AutomationRun[]>;
    /**
     * Re-run ONE automation against the task's CURRENT state. Mutating, so it
     * carries the interaction-time projectId.
     */
    runAgain: (
      automationId: string,
      taskId: string,
      projectId?: string | null,
    ) => Promise<AutomationRunAgainResult>;
    onRunFailed: (callback: (notice: AutomationRunFailure) => void) => () => void;
    onRunsInterrupted: (callback: (summary: AutomationInterruptedSummary) => void) => () => void;
  };

  // Sessions (PTY)
  sessions: {
    // spawn/suspend/resume/reset/reconcile take an optional trailing
    // `projectId` the renderer stamps at interaction time (same rationale as
    // the task mutations above). kill/write/resize/list operate by session id
    // and stay project-agnostic. See .claude/rules/project-scoped-ipc.md.
    spawn: (input: Omit<SpawnSessionInput, 'startPath' | 'openingPrompt' | 'sessionIdCreation'>, projectId?: string | null) => Promise<Session>;
    kill: (sessionId: string) => Promise<void>;
    suspend: (taskId: string, projectId?: string | null) => Promise<void>;
    /** Null when a newer resume, a suspend, a reset or a relocation cancelled this one. */
    resume: (taskId: string, resumePrompt?: string, projectId?: string | null) => Promise<Session | null>;
    /**
     * The user opened this task. Resumes it only if the idle timeout paused it and
     * the resume would send the agent nothing. Main decides, and every other task
     * is a quiet no-op. A resume that does start arrives by push.
     */
    resumeOnOpen: (taskId: string, projectId?: string | null) => Promise<void>;
    /**
     * Targeted "is this task's session alive right now?" probe. Returns
     * the live registry Session if main has one for this task, or null
     * if the task has no live PTY. Side effect: clears stale
     * `task.session_id` pointers on the DB row when the registry has no
     * matching entry. Used by the task detail dialog to self-heal a
     * renderer cache that has drifted to `suspended` while the PTY is
     * actually running (HMR listener gap, optimistic suspend, etc.).
     */
    reconcile: (taskId: string, projectId?: string | null) => Promise<Session | null>;
    reset: (taskId: string, projectId?: string | null) => Promise<void>;
    write: (sessionId: string, data: string) => Promise<void>;
    /**
     * `colsChanged` is intentionally unused by the renderer (main orders the
     * geometry change ahead of any scrollback sample on its own - see the
     * parallel-IPC note in useTerminal's mount path). See SessionResizeResult
     * for `refused` and `held`.
     */
    resize: (sessionId: string, cols: number, rows: number) => Promise<SessionResizeResult>;
    /**
     * Clear stuck terminal modes in main's parser and the session's stream. A
     * session in the alt screen also repaints, by resizing, never by writing to
     * its PTY. A live agent keeps its alt screen and input modes. Resolves once the
     * clear is ordered ahead of any later scrollback read, so the caller replays
     * after it.
     */
    resetTerminal: (sessionId: string) => Promise<void>;
    /**
     * Show the session's whole conversation as ordinary terminal text, through
     * its agent's own keys (`AgentHistoryView`), for the find bar. Resolves once
     * the terminal has left the alternate screen, or with why it did not.
     */
    openHistoryView: (sessionId: string) => Promise<HistoryViewOpenResult>;
    /** Put the agent back on its own screen, if a history view is open. */
    closeHistoryView: (sessionId: string) => Promise<void>;
    list: () => Promise<Session[]>;
    /**
     * Which paths a session printed exist on this computer, in request order. Main
     * resolves each against the session's folder and place, so a path on a host this
     * computer cannot reach, or on a network share, answers false without being read.
     */
    resolveLinkPaths: (sessionId: string, printedPaths: string[]) => Promise<boolean[]>;
    /**
     * A file on this computer, copied to the SSH host the session runs on, with the path to paste
     * there. Null for a session on this computer. Rejects when the copy did not land.
     */
    copyFileToHost: (sessionId: string, localPath: string) => Promise<HostFile | null>;
    /** Shows a path the session printed in the file manager. False when nothing is there. */
    revealLinkPath: (sessionId: string, printedPath: string) => Promise<boolean>;
    getScrollback: (sessionId: string) => Promise<string>;
    /**
     * Unscoped map of sessionId -> true for sessions whose agent is on screen
     * (`SessionManager.markAgentReady`). Lets syncSessions rebuild
     * `sessionFirstOutput` after an HMR reload so a running session is not
     * flashed back to its boot state.
     */
    getFirstOutput: () => Promise<Record<string, boolean>>;
    getUsage: (projectId?: string) => Promise<Record<string, SessionUsage>>;
    onData: (callback: (sessionId: string, data: string) => void) => () => void;
    /**
     * Acknowledge that the renderer has consumed `bytes` of a session's output
     * (written to xterm or dropped during scrollback replay). Drives per-session
     * output backpressure: main pauses a session's PTY when too many emitted
     * bytes are unacknowledged and resumes it as the renderer drains. One-way
     * (fire-and-forget send), keyed by sessionId only - not project-scoped.
     */
    ackData: (sessionId: string, bytes: number) => void;
    /**
     * The PTY's dimensions actually changed, from any origin: a renderer fit,
     * a phone's grid request, the resting-grid park, or the spawn itself.
     * Exists because xterm re-sends dimensions only when its OWN size changes,
     * so a PTY reshaped under a mounted xterm otherwise diverges with no
     * recovery path. The mounted owner compares the echoed dims to its own and
     * re-asserts its fit when they disagree. Broadcast to every window (echoes
     * only fire on real dim changes); filtered by sessionId in the listener.
     * Deliberately the one sessions push without a projectId parameter:
     * session ids are globally-unique UUIDs, so the sessionId filter alone is
     * unambiguous across projects.
     */
    onPtyResized: (callback: (sessionId: string, cols: number, rows: number, origin: PtyResizeOrigin) => void) => () => void;
    onFirstOutput: (callback: (sessionId: string, projectId?: string) => void) => () => void;
    onExit: (callback: (sessionId: string, exitCode: number, projectId?: string, intentional?: boolean) => void) => () => void;
    onStatus: (callback: (sessionId: string, session: Session, projectId?: string) => void) => () => void;
    /**
     * The session left main's registry for good (`SessionManager.remove()`):
     * a task reset to To Do, a task or project delete, a session reset, an
     * aborted spawn. The renderer drops the row and every per-session map
     * entry keyed on it. Distinct from `onStatus` on purpose: that handler can
     * only upsert, so a removal announced there re-seeded the row (#661).
     * The `Session` is the row's last snapshot, for consumers that need its
     * `taskId`.
     */
    onRemoved: (callback: (sessionId: string, session: Session, projectId?: string) => void) => () => void;
    getQueueSnapshot: () => Promise<QueueSnapshot>;
    onQueueChanged: (callback: (snapshot: QueueSnapshot) => void) => () => void;
    onUsage: (callback: (sessionId: string, data: SessionUsage, projectId?: string) => void) => () => void;
    getActivity: (projectId?: string) => Promise<Record<string, ActivityState>>;
    onActivity: (callback: (sessionId: string, state: ActivityState, reason: ActivityReason, projectId?: string, taskId?: string) => void) => () => void;
    /**
     * Every session's agent message trail (sessionId -> lines, oldest first),
     * for `syncSessions` to seed the store on mount and after an HMR reload.
     * Optional on the type because a running preload can predate it.
     */
    getMessageTrails?: () => Promise<Record<string, AssistantMessageTrailEntry[]>>;
    /** A session's agent message trail changed. Pushed only on change, cross-project. */
    onMessageTrail?: (callback: (sessionId: string, entries: AssistantMessageTrailEntry[], projectId?: string) => void) => () => void;
    getActivityReason: (sessionId: string) => Promise<ActivityReason | null>;
    getActivityReasons: (projectId?: string) => Promise<Record<string, ActivityReason>>;
    getActivityStats: (sessionId: string) => Promise<ActivityStatsSnapshot | null>;
    getEvents: (sessionId: string) => Promise<SessionEvent[]>;
    getEventsCache: (projectId?: string) => Promise<Record<string, SessionEvent[]>>;
    onEvent: (callback: (sessionId: string, event: SessionEvent, projectId?: string) => void) => () => void;
    onIdleTimeout: (callback: (sessionId: string, taskId: string, timeoutMinutes: number, projectId?: string) => void) => () => void;
    getSummary: (taskId: string) => Promise<SessionSummary | null>;
    listSummaries: () => Promise<Record<string, SessionSummary>>;
    /** Everything the completed task view shows for one task, in one read. */
    getTaskReport: (projectId: string, taskId: string) => Promise<TaskReport>;
    /** The task's route alone (the report's `route`), for the conversation window's
     *  column tabs: database rows only, so it is cheap to re-read as a task moves. */
    getTaskRoute: (projectId: string, taskId: string) => Promise<TaskReportRouteColumn[]>;
    /** The agent's last message in the task's newest conversation, or null. Read
     *  on its own, only when no summary is written, since it parses a transcript. */
    getTaskLastMessage: (projectId: string, taskId: string) => Promise<TaskLastMessage | null>;
    /**
     * Per-tool breakdown for an active session across its runs: the stored rows
     * of its earlier records (same task and isolated swimlane) merged by tool
     * name with the live in-memory accumulator.
     */
    getToolBreakdown: (sessionId: string) => Promise<PerToolStat[]>;
    /**
     * Estimated result tokens per tool name for an active session across its
     * runs: the earlier records' estimates (filled from their transcripts where
     * missing) plus the live run's, read in the retrieval worker. Null when no
     * run has an estimate. Replaces `getToolBreakdown`'s rows' `resultTokens`.
     */
    getToolResultTokens: (sessionId: string) => Promise<Record<string, number> | null>;
    spawnTransient: (input: SpawnTransientSessionInput) => Promise<SpawnTransientSessionResult>;
    /** `respawn`: a branch switch or a resume in place ends this session to
     *  start the slot again at once, so the slot's Browser pane is kept. */
    killTransient: (sessionId: string, options?: { respawn?: boolean }) => Promise<void>;
    /** Mirror where a Command Terminal's checkout actually sits, re-derived
     *  from live HEAD by the renderer, onto its live registry row so the
     *  Monitor row and a post-reload adopt agree with the pill. Last write
     *  wins: HEAD moves, and the newest reading is true. */
    setTransientBranch: (sessionId: string, branch: string) => Promise<void>;
    /** Rename a Command Terminal. Null (or an empty or slot-title name) clears it
     *  back to "Command Terminal N". Either way the namer stands down for good.
     *  Resolves whether the name changed. */
    renameTransient: (sessionId: string, name: string | null) => Promise<boolean>;
    /** Send a saved prompt to a running Command Terminal's agent. Never held. */
    sendBoardPrompt: (sessionId: string, promptId: string) => Promise<BoardPromptSendResult>;
    /** Start the shell pane beside a task's agent or a Command Terminal's (#1302), or answer with
     *  the one the owner already has. Its end arrives as the session's removal push. */
    startShell: (projectId: string, owner: ShellPaneOwner) => Promise<Session>;
    /** A project's earlier Command Terminal conversations, newest first. */
    listCommandTerminalHistory: (projectId: string) => Promise<CommandTerminalHistoryEntry[]>;
    /** Rename an Earlier row. Null clears it. False: a live terminal holds it, or it is gone. */
    renameCommandTerminalHistory: (projectId: string, agentSessionId: string, name: string | null) => Promise<boolean>;
    /** Remove an Earlier row and its search text. The agent's transcript stays. */
    removeCommandTerminalHistory: (projectId: string, agentSessionId: string) => Promise<boolean>;
    /** Earlier conversations whose transcript matches, for the rail's search. */
    searchCommandTerminalHistory: (projectId: string, query: string) => Promise<CommandTerminalHistorySearchResult>;
    /** A project's earlier conversations changed: re-list them. */
    onCommandTerminalHistoryChanged: (callback: (projectId: string) => void) => () => void;
    /**
     * Resolves once this launch's restore of the project's running terminals is
     * over, or at main's ceiling. The panel and the detached window wait on it
     * before they look for a project's terminals. True means the restore is
     * over; false means the ceiling came first and a terminal may still come back.
     */
    waitForCommandTerminalRestore: (projectId: string) => Promise<boolean>;
    setFocused: (sessionIds: string[]) => Promise<void>;
    /**
     * Which sessions this renderer has an xterm MOUNTED for - a superset of
     * the focused set, because a parked terminal (Backlog view, occluded
     * window) is unfocused but still holds a grid. Main leaves those PTYs
     * alone; see SessionManager.scheduleRestingGridRestore.
     */
    setMounted: (sessionIds: string[]) => Promise<void>;
    /**
     * User pressed Ctrl+C in this session's terminal. The renderer
     * sends \x03 directly to the PTY (via `write`); this is a parallel
     * signal that lets the activity engine recover quickly when the
     * agent's PostToolUseFailure / Stop hooks don't fire (the engine
     * otherwise has to wait for the 5-min stuck-pending-tools hatch).
     *
     * Behavior: schedules a 3-second settle timer. If the engine is
     * still in `thinking` after that window AND the agent's own hooks
     * haven't recovered (pendingToolCount or turnActive non-zero),
     * the engine commits a synthetic `Interrupted` transition. If the
     * agent's hooks DID fire and the engine already cleared, the
     * synthetic is a no-op.
     */
    notifyUserInterrupt: (sessionId: string) => Promise<void>;
    /**
     * Inject a model/effort change into a transient (command-terminal)
     * session's live PTY. The session-keyed counterpart to
     * `tasks.setRuntimeOverride` for sessions that have no task row; no DB
     * persistence, best-effort live slash injection only.
     */
    injectSettings: (input: SessionInjectSettingsInput) => Promise<SessionInjectSettingsResult>;
  };

  // Usage statistics (the dashboard opened from the title bar).
  usage: {
    /** Composite usage-statistics payload: KPIs + bucketed time series +
     *  by-model/by-agent breakdowns, per-project or app-wide. Read-only.
     *  Pass `drill` to re-scope everything to one local day (chart click);
     *  `customWindow` to a user-picked month span (drill takes precedence). */
    getDashboardStats: (scope: UsageStatsScope, period: UsageTimePeriod, drill?: UsageDayDrill | null, customWindow?: UsageCustomWindow | null) => Promise<UsageDashboardStats>;
  };

  // Voice-to-text dictation (push-to-talk -> live transcript -> focused text
  // field, or a terminal when nothing writable has focus).
  // Channels are by session id, not task-scoped, so they carry no projectId
  // (same category as session write). See .claude/rules/ipc-7-layer-parity.md.
  dictation: {
    /** Begin a dictation session; resolves the engine from config + hardware.
     *  Refused while another window's dictation is still recording or sending. */
    start: (options: DictationStartOptions) => Promise<DictationStartOutcome>;
    /** Finalize and return the committed text (also pushed via onFinal).
     *  `expectedFrames` is the total number of PCM frames the renderer sent for
     *  this utterance; finalize waits (briefly, bounded) until they have all been
     *  ingested before the decode, so the tail is never cut off by the audio
     *  frames (fire-and-forget) racing this invoke. */
    stop: (dictationSessionId: string, expectedFrames?: number) => Promise<string>;
    /** Abort without committing. */
    cancel: (dictationSessionId: string) => Promise<void>;
    /**
     * Inject finalized text into a focused terminal WITHOUT submitting (no
     * Enter; the user presses Enter themselves). Newlines are collapsed to
     * spaces. Returns true if the text was written.
     */
    commit: (sessionId: string, text: string) => Promise<boolean>;
    /**
     * Auto-submit path: erase `eraseCount` chars of live preview, then paste +
     * submit `text` through the robust paste engine (settle -> separate Enter ->
     * submission evidence with retry). A plain `\r` appended to the live text
     * does NOT submit - the TUI reads an Enter in the same write as the text with
     * stale state. Resolves true if a submit signal was observed, false if the
     * paste engine exhausted its retries (text left in the input for manual send).
     */
    submit: (sessionId: string, text: string, eraseCount: number) => Promise<boolean>;
    /** Hardware profile + available engines for the settings panel. */
    getInfo: (config: DictationConfig) => Promise<DictationInfo>;
    /** Live revising hypothesis stream (renders in the popup only). */
    onPartial: (callback: (dictationSessionId: string, text: string) => void) => () => void;
    /** Finalized text stream. */
    onFinal: (callback: (dictationSessionId: string, text: string) => void) => () => void;
    /** Stream one PCM frame into the funnel (fire-and-forget, no round-trip). */
    sendAudioChunk: (chunk: DictationAudioChunk) => void;
    /** Ensure microphone access (macOS prompt on first use). */
    requestMic: () => Promise<DictationMicPermission>;
    /** Model download progress (first-use auto-download). */
    onModelProgress: (callback: (progress: DictationModelProgress) => void) => () => void;
    /** Pre-download the model for the given config (settings Download button).
     *  Resolves when present; no-op for the remote/stub engines. */
    downloadModel: (config: DictationConfig) => Promise<void>;
    /** Write raw bytes straight into a terminal session (the `live` experience
     *  types partials directly into the focused input; payload may include
     *  `\x7f` backspaces to erase the previous partial). Fire-and-forget. */
    liveWrite: (sessionId: string, payload: string) => void;
    /** Pre-load the engine for the given config so the next push-to-talk is
     *  instant (the model load happens ahead of the press, not during it). Pass
     *  `null` to release the warm engines (dictation disabled). Fire-and-forget. */
    prewarm: (config: DictationConfig | null) => void;
    /** Record a push-to-talk press or how a hold ended in the app log, the
     *  evidence for a report of a stuck hold. Fire-and-forget. */
    holdTrace: (trace: DictationHoldTrace) => void;
    /** The main window lost OS focus. Not DOM `window` blur, which also fires
     *  when a click moves focus into a Browser pane guest. */
    onWindowBlur: (callback: () => void) => () => void;
  };

  // Config
  config: {
    /**
     * The effective config: global, that project's overrides, and its board's
     * team-shared default base branch. `projectId` reads another project's
     * (a workflow's planned task on it); omitted, the open project's.
     */
    get: (projectId?: string | null) => Promise<AppConfig>;
    getGlobal: () => Promise<AppConfig>;
    set: (config: DeepPartial<AppConfig>) => Promise<ConfigSetResult>;
    /** Synchronous, blocking persist of a config partial. Used only on the quit/unload
     *  path so the final state reaches disk before the renderer tears down (an async
     *  set() can be dropped mid-teardown). Same merge semantics as set(). Returns
     *  nothing on purpose: there is no renderer left to tell. */
    setSync: (config: DeepPartial<AppConfig>) => void;
    getProjectOverrides: () => Promise<DeepPartial<AppConfig> | null>;
    setProjectOverrides: (overrides: DeepPartial<AppConfig>) => Promise<ConfigSetResult>;
    getProjectOverridesByPath: (projectPath: string) => Promise<DeepPartial<AppConfig> | null>;
    setProjectOverridesByPath: (projectPath: string, overrides: DeepPartial<AppConfig>) => Promise<ConfigSetResult>;
    syncDefaultToProjects: (partial: DeepPartial<AppConfig>) => Promise<number>;
    /** Fires after ANY window's config:set persists (including this one). Bare signal;
     *  re-fetch via config.get()/loadConfig() to pick up the new effective config. Lets
     *  pop-out windows (and the main window) live-sync theme/settings across windows. */
    onChanged: (callback: () => void) => () => void;
    /** A sync write to the data directory (config or one of the other small
     *  per-machine/per-project state files) failed - DESKTOP-14/DESKTOP-13. Fires at
     *  most once per failing source until a later write to that source succeeds;
     *  `message` is the whole user-facing sentence, composed in main. */
    onWriteFailed: (callback: (message: string) => void) => () => void;
  };

  // Leftover processes: what a task left running when it reached Done, To Do,
  // or was deleted (see `LeftoverProcessReport`).
  leftoverProcesses: {
    /** One report per burst of terminal transitions. Never fires when nothing was left running. */
    onReport: (callback: (report: LeftoverProcessReport) => void) => () => void;
    /** Stop one reported process, with everything under it, by its `LeftoverProcess.id`. */
    stop: (processId: string) => Promise<LeftoverStopOutcome>;
    /** The real outcome of a Stop that `stop` answered `failed` because main stopped waiting for it. */
    onStopSettled: (callback: (settled: LeftoverStopSettled) => void) => () => void;
    /**
     * Which of these reported processes (`LeftoverProcess.id`) have ended since
     * the report, checked by pid and start key. An id main no longer knows, or
     * a process it cannot read, is left out: it is unknown, not ended.
     */
    check: (processIds: string[]) => Promise<string[]>;
  };

  // Agent accounts (Settings > Accounts, task #1057). Global, never project-scoped.
  accounts: {
    /**
     * One card per installed agent that declares accounts, its accounts in run order. Until this
     * run's CLI check lands the cards are the saved ones and `checked` is false; main pushes
     * `onChanged` when it lands.
     */
    list: () => Promise<AgentAccountsList>;
    /**
     * Starts the CLI's own sign-in in a terminal: for a new account of `agent`, or again for
     * the signed-out account `accountId`. Its screen arrives on `onLoginOutput`.
     */
    startLogin: (request: AgentAccountLoginRequest) => Promise<AgentAccountLoginStart>;
    /** What the sign-in printed before the terminal mounted. */
    loginBacklog: (loginId: string) => Promise<string>;
    /** Keys typed into the sign-in's terminal (a pasted code, Enter). */
    loginInput: (loginId: string, data: string) => void;
    loginResize: (loginId: string, cols: number, rows: number) => void;
    /** Ends a sign-in the user closed. `onLoginEnded` still fires. */
    cancelLogin: (loginId: string) => Promise<void>;
    onLoginOutput: (callback: (loginId: string, data: string) => void) => () => void;
    onLoginEnded: (callback: (ended: AgentAccountLoginEnded) => void) => () => void;
    /** Asks for a key file and adds it as an account of `agent`. Null when the picker was closed. */
    addKeyFile: (agent: string) => Promise<AgentAccountKeyFileResult | null>;
    /** Kangentic stops using the account for new sessions. Its folder and sign-in stay. */
    remove: (accountId: string) => Promise<boolean>;
    /** A drag: the agent's list takes this order and the run order becomes Manual. */
    reorder: (agent: string, orderedIds: string[]) => Promise<void>;
    /**
     * Moves the account to #1, the run order becomes Manual, and the agent's running sessions on
     * other accounts (task sessions, Command Terminals, workflow agents) restart in place on it,
     * each at its next safe point.
     */
    switchTo: (accountId: string) => Promise<AgentAccountSwitchResult>;
    /** Reads every account's usage now (the tab opened). Resolves once the reads are done. */
    refreshUsage: () => Promise<void>;
    /**
     * Try again on an account with no subscription (task #1278): one short check turn now.
     * Rejects when the turn gave no answer either way.
     */
    checkPlan: (accountId: string) => Promise<AgentAccountPlanCheckResult>;
    /** Something the tab shows changed; re-list. */
    onChanged: (callback: () => void) => () => void;
    /** A task's session reached its usage limit and continues on another account. */
    onSwitched: (callback: (switched: AgentAccountSwitched) => void) => () => void;
    /** Every account of an agent is at its limit; a session waits for the first reset. */
    onAllFull: (callback: (allFull: AgentAccountsAllFull) => void) => () => void;
    /** Automatic order put another account first, and the agent's running sessions move to it. */
    onFollowing: (callback: (following: AgentAccountsFollowing) => void) => () => void;
  };

  // Keybindings
  keybindings: {
    /** Probe whether each canonical combo can be claimed as a system-wide global
     *  shortcut. 'taken' means another app/OS already owns it (so it may not
     *  reach Kangentic); 'available' means it is free; 'unsupported' means the
     *  combo cannot be expressed as an accelerator and was not probed. */
    probeGlobal: (combos: string[]) => Promise<Record<string, 'available' | 'taken' | 'unsupported'>>;
  };

  // Agent commands
  agent: {
    listCommands: (cwd?: string) => Promise<AgentCommand[]>;
    summarize: (input: AgentSummarizeInput) => Promise<AgentSummarizeResult>;
  };

  // Agents
  agents: {
    // forceRefresh bypasses the main-process cache and re-probes detection
    // (the Agent settings "re-detect" button); omit/false uses the cache.
    // projectPath detects against that project's CLI paths (the Agent tab
    // editing a project other than the open one); omitted, the open project's.
    list: (forceRefresh?: boolean, projectPath?: string) => Promise<AgentDetectionInfo[]>;
    /**
     * The list shows an agent nothing has started this launch as its CLI last answered, so no
     * process is started to draw it. An agent in use is read from its CLI once the launch has
     * settled, or when something first starts it, and this fires when that read differs from what
     * was listed (a CLI upgraded behind a version manager, a sign-in that changed, a model list
     * that grew). A bare signal: list again.
     */
    onListChanged: (callback: () => void) => () => void;
    /** Reachability probe for an agent's configured remote execution server
     *  ("Test connection" in the Agent settings tab). Reads the server
     *  record directly from config rather than accepting one as an argument,
     *  since the password never needs to round-trip through the renderer. */
    probeExecutionServer: (agentName: string) => Promise<RemoteServerStatus>;
  };

  // Handoffs
  handoffs: {
    list: (taskId: string) => Promise<HandoffRecord[]>;
  };

  // Shell
  shell: {
    getAvailable: () => Promise<Array<{ name: string; path: string }>>;
    getDefault: () => Promise<string>;
    openPath: (dirPath: string) => Promise<string>;
    openExternal: (url: string) => Promise<void>;
    showItemInFolder: (fullPath: string) => Promise<void>;
    exec: (command: string, cwd: string) => Promise<{ pid: number | undefined }>;
  };

  // Fonts
  font: {
    getAvailable: () => Promise<string[]>;
  };

  // Git
  git: {
    detect: (forceRefresh?: boolean) => Promise<{ found: boolean; path: string | null; version: string | null; meetsMinimum: boolean }>;
    /**
     * The repository's branches: origin's, then local-only ones (not a task's
     * own). `projectId` lists another project's; omitted, the open project's.
     * When git fails it rejects with a `RefusalError` that holds git's own
     * text, or why git never ran, which the base picker shows. A folder that
     * holds no repository has no branches and resolves to an empty list.
     */
    listBranches: (projectId?: string | null) => Promise<GitBranchChoice[]>;
    /**
     * What a ref typed into the base picker names: a branch, tag or commit and
     * the commit it peels to, or why it names none. Reads local refs only,
     * unless `fetchTag` is set (the picker's typed Use row): then a value that
     * resolves to nothing is first fetched from origin as a tag. `projectId`
     * as for `listBranches`.
     */
    resolveRef: (ref: string, projectId?: string | null, options?: { fetchTag?: boolean }) => Promise<GitResolveRefResult>;
    diffFiles: (input: GitDiffFilesInput) => Promise<GitDiffFilesResult>;
    fileContent: (input: GitFileContentInput) => Promise<GitFileContentResult>;
    fileImage: (input: GitFileImageInput) => Promise<GitImageContentResult>;
    subscribeDiff: (worktreePath: string) => void;
    unsubscribeDiff: (worktreePath: string) => void;
    /** `worktreePath` is the watched folder that changed. */
    onDiffChanged: (callback: (worktreePath: string) => void) => () => void;
    /** Commit a task's checkout, or a Command Terminal's: the staged files when any are staged, else every change. */
    commit: (target: GitActionTarget, input: GitCommitInput, projectId?: string | null) => Promise<GitActionResult>;
    push: (target: GitActionTarget, projectId?: string | null) => Promise<GitActionResult>;
    /** Fast-forward a task's checkout to its fork pull request's newer head (fetched from the fork). */
    pullPullRequest: (target: GitActionTarget, projectId?: string | null) => Promise<GitActionResult>;
    createPullRequest: (target: GitActionTarget, input: GitCreatePullRequestInput, projectId?: string | null) => Promise<GitActionResult>;
    /** Draft a commit message or a pull request description on the Automation agent. */
    draftText: (target: GitActionTarget, input: GitDraftInput, projectId?: string | null) => Promise<GitDraftResult>;
    /** Stage or unstage whole files. Works while the agent runs. */
    stageFiles: (target: GitActionTarget, input: GitStageFilesInput, projectId?: string | null) => Promise<void>;
    /** A file as it is now, read when the Discard confirm opens. */
    fileSnapshot: (target: GitActionTarget, path: string, projectId?: string | null) => Promise<GitFileSnapshot>;
    /** Discard one file's unstaged changes, refused when the file changed since its snapshot. */
    discardFile: (target: GitActionTarget, input: GitDiscardFileInput, projectId?: string | null) => Promise<void>;
    checkPendingChanges: (input: GitPendingChangesInput) => Promise<GitPendingChangesResult>;
    /**
     * Warm the throttled all-remotes fetch for a worktree, so a `checkPendingChanges`
     * that follows within the throttle window either skips its own fetch or joins the
     * one already in flight and pays only its remainder. Fire-and-forget: never rejects,
     * never prompts (non-interactive git), and shares the background scheduler's cache
     * and its `git.autoFetch` setting, so it is a no-op when the user has turned
     * background fetching off. The board calls it when a drag of a worktree-backed
     * card begins, so a Done drop's probe is not starting a fetch after the release.
     */
    prefetchRemotes: (checkPath: string) => Promise<void>;
    branchSummary: (input: GitBranchSummaryInput) => Promise<GitBranchSummaryResult>;
    /** What is uncommitted and what is on no remote, for the Changes button's badge. Null when git could not say. Never fetches. */
    workState: (input: GitWorkStateInput) => Promise<GitWorkState | null>;
    /**
     * For each pull request link, the host's name ("Bitbucket") when Kangentic holds
     * no sign-in for its server. A link whose host needs none, or that is connected,
     * is absent. A read of saved sign-ins, never the network.
     */
    prSignInsMissing: (prUrls: string[]) => Promise<Record<string, string>>;
    worktreeHead: (input: GitWorktreeHeadInput) => Promise<GitWorktreeHeadResult>;
    commitGraph: (input: GitCommitGraphInput) => Promise<GitCommitGraphResult>;
    /** What a completed task changed, from git alone: its commits, files and range. A read. */
    taskChanges: (input: GitTaskChangesInput) => Promise<GitTaskChangesResult>;
    fileHistory: (input: GitFileHistoryInput) => Promise<GitFileHistoryResult>;
    blame: (input: GitBlameInput) => Promise<GitBlameResult>;
  };

  // Dialog
  dialog: {
    selectFolder: (options?: SelectFolderOptions) => Promise<string | null>;
    /** OS file picker for one file. Returns the path, or null on cancel. */
    selectFile: (options?: SelectFileOptions) => Promise<string | null>;
  };

  // Notifications
  notifications: {
    show: (input: NotificationInput) => void;
    onClicked: (callback: (projectId: string, taskId: string) => void) => () => void;
    /** Choose a custom sound for an event. Main checks it and keeps its own copy. */
    pickSound: (eventKey: NotificationEventKey) => Promise<CustomSoundPick>;
    /** The bytes of an event's custom sound, or null when it has none. */
    readSound: (eventKey: NotificationEventKey) => Promise<ArrayBuffer | null>;
    /** Main asks the main window to play an event's sound beside a desktop notification. */
    onPlaySound: (callback: (eventKey: NotificationEventKey) => void) => () => void;
  };

  // Window controls
  window: {
    minimize: () => void;
    maximize: () => void;
    close: () => void;
    flashFrame: (flash: boolean) => void;
    isFocused: () => Promise<boolean>;
    /** A JPEG data URL of what the sending window shows inside `rect` (CSS
     *  pixels, from `getBoundingClientRect`), or null when nothing could be
     *  captured. The Command Terminal's swap drag floats it under the pointer. */
    captureRegion: (rect: { x: number; y: number; width: number; height: number }) => Promise<string | null>;
  };

  // Pop-out windows: detach a registered surface (stats, changes, browser, a single
  // file's diff) into its own OS-level BrowserWindow. See src/shared/pop-out/pop-out.ts.
  popOut: {
    /** Resolves false when the kind's `maxInstances` cap refused the open (no
     *  window was created or focused); true otherwise. `seed` is content the
     *  caller already holds for the window to draw first (see `PopOutAdoption`).
     *  Only a window adopted warm receives it; any other open drops it. */
    open: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K], seed?: unknown) => Promise<boolean>;
    close: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) => Promise<void>;
    /** Resolves false when the window or the requested Command Terminal is gone, and for a
     *  Command Terminal reveal asked from another window or for a project that is no longer current. */
    focus: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) => Promise<boolean>;
    onCommandTerminalReveal: (callback: (session: Session) => void) => () => void;
    isOpen: <K extends PopOutKind>(kind: K, params: PopOutParamsByKind[K]) => Promise<boolean>;
    /** instanceKeys (popOutInstanceKey) of every currently-open pop-out window. */
    listOpen: () => Promise<string[]>;
    onChanged: (callback: (openInstanceKeys: string[]) => void) => () => void;
    /** This window's own descriptor: the one it was built with (read from
     *  additionalArguments in preload), or the one it was adopted with. Null for
     *  the main window and for a warm window not adopted yet. A function, not a
     *  value, because adoption changes the answer after the page has loaded.
     *  Renderer code reads it through `pop-out/read-descriptor.ts` only. */
    getDescriptor: () => PopOutDescriptor | null;
    /** The kind this window was built warm for, unvalidated, or null for any
     *  other window. Stays set after adoption. */
    warmKind: string | null;
    /** A warm window's wait for its descriptor. Resolves when main adopts the
     *  window for an open, with the seed that open carried; at once for a
     *  window already adopted (a reload), with no seed; and null for a window
     *  that is neither or that is torn down unadopted. */
    awaitAdoption: () => Promise<PopOutAdoption | null>;
    /** Say that an open of `kind` from this window became likely (`wanted`) or
     *  stopped being so. Counted per caller, so each `true` is paired with one
     *  `false`. Main keeps one hidden window of a `prewarm` kind booted while
     *  any caller wants it. */
    setPrewarmDemand: (kind: PopOutKind, wanted: boolean) => Promise<void>;
  };

  // Analytics
  analytics: {
    trackRendererError: (message: string, context?: RendererErrorContext) => void;
    /** Report one use of a curated adoption feature (fire-and-forget; main
     *  validates against ANALYTICS_FEATURES and dedups to once per day). */
    trackFeatureUsed: (feature: string) => void;
    /** The analytics ID every usage event carries, for Settings > Privacy to
     *  show. Null until startup resolves it. */
    getClientId: () => Promise<string | null>;
    /** Synchronous boot value mirroring main's single Sentry decision (read
     *  from additionalArguments in preload): gates the renderer-side
     *  Sentry.init() so the two processes can never disagree. */
    errorReportingEnabled: boolean;
  };

  // App
  app: {
    getVersion: () => Promise<string>;
    /** Dev only: restart Kangentic through the normal quit. Under `npm start`
     *  that rebuilds main, preload and the workers first, so the restart loads
     *  the code a merge changed. Every running agent is suspended and resumes on
     *  the restart. The promise may never settle: the app quits. Rejects in a
     *  production build, where main registers no handler. */
    restart: () => Promise<void>;
  };

  // Updater
  updater: {
    /** The updater's current status, for a renderer that mounts or hot-reloads after the last push. */
    getStatus: () => Promise<UpdateStatus>;
    /**
     * Check now. Resolves once the check settles; the outcome arrives as a status
     * push. `network` (the connection came back) is skipped within a minute of
     * the last check; the default, a click, always checks.
     */
    checkForUpdate: (reason?: 'manual' | 'network') => Promise<void>;
    /**
     * Restart into the downloaded update. With agents working it waits for them
     * (status `waiting`) and restarts once none is; `cancelInstall` stops the wait.
     * The answer says which.
     */
    installUpdate: () => Promise<UpdateInstallAnswer>;
    cancelInstall: () => Promise<void>;
    /** Published releases, newest first, fetched once per run from GitHub. */
    getReleaseHistory: () => Promise<ReleaseHistoryResult>;
    /** Every status change. Ordinary update failures stay silent; a blocked install arrives as phase `blocked`. */
    onStatus: (callback: (status: UpdateStatus) => void) => () => void;
  };

  // Graphics state for THIS launch (Sentry DESKTOP-18/DESKTOP-W).
  //
  // A pull, not a push: both facts are decided during boot, before the
  // renderer can be listening, and the escalation record behind them is
  // cleared by then. Both travel together rather than `softwareRendering`
  // coming from config, because on the launch that RECOVERS, main writes the
  // setting inside whenReady - after createWindow - so a renderer reading
  // config at boot would race it and see 'on'.
  //
  // `noticePending` is consumed by the read, so a renderer reload cannot
  // re-toast the same incident. `softwareRendering` is not.
  //
  // `setAccelerationAndRestart` saves `graphicsAccelerationEnabled` and
  // restarts Kangentic through the normal quit, since the mode can only be
  // chosen before app.whenReady. The promise may never settle: the app quits.
  gpuHealth: {
    readStatus: () => Promise<GpuGraphicsStatus>;
    setAccelerationAndRestart: (enabled: boolean) => Promise<void>;
  };

  // The one notice after a crash whose report Sentry accepted
  // (src/main/analytics/crash-notice.ts). `take` is the main window's read and
  // clears it, so a reload cannot show it twice; the window takes on mount and
  // on every `onReady` ping, which carries nothing. A pop-out gets null.
  crashNotice: {
    take: () => Promise<CrashNotice | null>;
    onReady: (callback: () => void) => () => void;
  };

  // Display language (Settings > Language). The language is chosen at startup
  // and changes only through a restart, so the renderer never switches live.
  language: {
    /** The language this window runs in. Synchronous: main passes it on the
     *  window's command line (`--kangentic-locale=`), so the renderer can load the
     *  catalog before its first render, which config (loaded after it) cannot do. */
    getBootLocale: () => AppLocale;
    getInfo: () => Promise<LanguageInfo>;
    /** Saves `displayLanguage`, marks the first-launch suggestion answered, and
     *  restarts Kangentic through the normal quit. The promise may never settle:
     *  the app quits. Rejects when the language does not ship or the save fails. */
    setLanguageAndRestart: (locale: AppLocale) => Promise<void>;
  };

  // Announcements (remote feed, filtered for this client in main; history = the
  // local archive sidecar, which also owns per-entry read-state)
  announcements: {
    getHistory: () => Promise<AnnouncementArchiveEntry[]>;
    markRead: (announcementId: string) => Promise<void>;
    onChanged: (callback: (payload: AnnouncementsChangedPayload) => void) => () => void;
  };

  mcpServer: {
    /**
     * Whether agents can reach the MCP server, from this machine and from each
     * WSL distro a CLI path points into. `explicit` (Test connection) checks a
     * stopped distro too, which starts it; a check on its own skips one.
     */
    checkConnection: (options?: { explicit?: boolean }) => Promise<McpConnectionCheck>;
    /** Pushed once per run when an agent session starts and the check fails. */
    onConnectionFailed: (callback: (payload: McpConnectionFailure) => void) => () => void;
  };

  // Backlog Attachments
  backlogAttachments: {
    list: (backlogTaskId: string) => Promise<BacklogAttachment[]>;
    add: (input: { backlog_task_id: string; filename: string; data: string; media_type: string }) => Promise<BacklogAttachment>;
    remove: (id: string) => Promise<void>;
    getDataUrl: (id: string) => Promise<string>;
    open: (id: string) => Promise<string>;
  };

  // Backlog
  backlog: {
    list: () => Promise<BacklogTask[]>;
    create: (input: BacklogTaskCreateInput) => Promise<BacklogTask>;
    update: (input: BacklogTaskUpdateInput) => Promise<BacklogTask>;
    delete: (id: string) => Promise<void>;
    /** Persist a new order. `movedId`, the row a drag moved, has its `updated_at` stamped. */
    reorder: (ids: string[], movedId?: string) => Promise<void>;
    bulkDelete: (ids: string[]) => Promise<void>;
    promote: (input: BacklogPromoteInput) => Promise<Task[]>;
    /** Send a board task to the backlog. `projectId` is the task's project, which
     *  the Agent Monitor names for a task of a project the board is not on. */
    demote: (input: BacklogDemoteInput, projectId?: string | null) => Promise<BacklogTask>;
    renameLabel: (oldName: string, newName: string) => Promise<number>;
    deleteLabel: (name: string) => Promise<number>;
    remapPriorities: (mapping: Record<number, number>) => Promise<number>;
    onChangedByAgent: (callback: (projectId?: string) => void) => () => void;
    onLabelColorsChanged: (callback: () => void) => () => void;
    /**
     * Check the provider's prerequisites. `repository` names a saved source: it
     * scopes the check for a provider whose sign-ins are per site (Jira), and lets
     * one whose source can go missing say so (a moved vault folder). Others ignore it.
     */
    importCheckCli: (source: ExternalSource, repository?: string) => Promise<ImportCheckCliResult>;
    importGetCached: (input: ImportCacheQuery) => Promise<ImportCachedResult>;
    importReconcile: (input: ImportReconcileInput) => Promise<ImportReconcileResult>;
    importExecute: (input: ImportExecuteInput) => Promise<ImportExecuteResult>;
    importSourcesList: () => Promise<ImportSource[]>;
    /** `name` is the source's own name, for a type that has none of its own (a Script source). */
    importSourcesAdd: (input: { source: ExternalSource; url: string; taskLabel?: string; name?: string }) => Promise<ImportSource>;
    /**
     * Change a saved source's Label; an empty `taskLabel` clears it. `name`
     * renames a source whose name was typed (a Script source).
     */
    importSourcesUpdate: (input: { id: string; taskLabel: string; name?: string }) => Promise<ImportSource>;
    importSourcesRemove: (id: string) => Promise<void>;
    jira: {
      /**
       * Whether a sign-in is saved for the site `target` names: a pasted link,
       * typed JQL, or a saved source's repository.
       */
      authStatus: (target?: string) => Promise<JiraAuthStatus>;
      /** Normalize a site or link and say whether it runs Jira Cloud or Data Center. */
      detectSite: (siteOrUrl: string) => Promise<JiraDetectSiteResult>;
      /** Check a credential against the site and save it when Jira accepts it. */
      connect: (input: JiraConnectInput) => Promise<JiraConnectResult>;
      /** Open Atlassian's approval page in the browser and resolve when kangentic.com hands back. */
      signIn: (input: JiraSignInInput) => Promise<JiraSignInResult>;
      /** Open the pending sign-in's page again. */
      reopenSignIn: () => Promise<void>;
      /** Stop waiting for the browser; the pending `signIn` resolves as cancelled. */
      cancelSignIn: () => Promise<void>;
    };
    asana: {
      authStatus: () => Promise<AsanaAuthStatus>;
      setPat: (input: AsanaSetPatInput) => Promise<AsanaSetPatResult>;
      clearCredential: () => Promise<void>;
    };
    linear: {
      authStatus: () => Promise<LinearAuthStatus>;
      setApiKey: (input: LinearSetApiKeyInput) => Promise<LinearConnectResult>;
      /** Open Linear's approval page in the browser and resolve when it hands back. */
      signIn: () => Promise<LinearConnectResult>;
      /** Open the pending sign-in's page again. */
      reopenSignIn: () => Promise<void>;
      /** Stop waiting for the browser; the pending `signIn` resolves as cancelled. */
      cancelSignIn: () => Promise<void>;
      listTeams: () => Promise<LinearListTeamsResult>;
    };
    trello: {
      authStatus: () => Promise<TrelloAuthStatus>;
      /** Check a key and token with Trello, and save them only if Trello accepts them. */
      connect: (input: TrelloConnectInput) => Promise<TrelloConnectResult>;
      /** Open Trello's approval page for the user's own key, where Trello shows the token to paste. */
      openApproval: (input: TrelloOpenApprovalInput) => Promise<void>;
      /**
       * Sign in with Trello on Kangentic's key: open the approval page and resolve when
       * kangentic.com's return page hands the token back. Saved only if Trello accepts it.
       */
      signIn: () => Promise<TrelloSignInResult>;
      /** Open the pending sign-in's page again. */
      reopenSignIn: () => Promise<void>;
      /** Stop waiting for the browser; the pending `signIn` resolves as cancelled. */
      cancelSignIn: () => Promise<void>;
      listBoards: () => Promise<TrelloListBoardsResult>;
      /** Forget the saved key and token. */
      clearCredential: () => Promise<void>;
    };
    gitlab: {
      /**
       * Whether a sign-in is saved for the server `target` names: a pasted link or
       * a saved source's repository. Refuses a link whose server is not GitLab.
       */
      authStatus: (target?: string) => Promise<GitLabAuthStatus>;
      /** Normalize a server address and check that it runs GitLab. */
      detectServer: (siteOrUrl: string) => Promise<GitLabDetectServerResult>;
      /** Check a personal access token against the server and save it when GitLab accepts it. */
      connectToken: (input: GitLabConnectTokenInput) => Promise<GitLabConnectResult>;
      /** Open GitLab's approval page in the browser and resolve when it hands back (gitlab.com only). */
      signIn: (site: string) => Promise<GitLabConnectResult>;
      /** Open the pending sign-in's page again. */
      reopenSignIn: () => Promise<void>;
      /** Stop waiting for the browser; the pending `signIn` resolves as cancelled. */
      cancelSignIn: () => Promise<void>;
    };
    bitbucket: {
      /**
       * Whether a sign-in is saved for the server `target` names: a pasted link or
       * a saved source's repository. Refuses a link whose server is not Bitbucket.
       */
      authStatus: (target?: string) => Promise<BitbucketAuthStatus>;
      /** Normalize a server address and check that it runs Bitbucket (bitbucket.org or Data Center). */
      detectServer: (siteOrUrl: string) => Promise<BitbucketDetectServerResult>;
      /** Check an API token (Cloud, with its email) or an HTTP access token (Data Center) and save it when Bitbucket accepts it. */
      connectToken: (input: BitbucketConnectTokenInput) => Promise<BitbucketConnectResult>;
      /** Open Bitbucket's approval page in the browser and resolve when it hands back (bitbucket.org only). */
      signIn: () => Promise<BitbucketConnectResult>;
      /** Open the pending sign-in's page again. */
      reopenSignIn: () => Promise<void>;
      /** Stop waiting for the browser; the pending `signIn` resolves as cancelled. */
      cancelSignIn: () => Promise<void>;
    };
  };

  /**
   * Workflows. `projectId` is always the workflow's HOME project, captured when
   * the user acted; a task is addressed by its `WorkflowViewTask.key`. Every
   * change is announced with `onChanged`, whoever made it.
   */
  workflows: {
    list: (projectId: string) => Promise<WorkflowSummary[]>;
    /** Every workflow of every project, finished ones included: the Workflows page's list. */
    listAll: () => Promise<WorkflowListEntry[]>;
    /**
     * Every task of the project a workflow replaced at Start, finished
     * workflows included, which `list` leaves out. What the Done column's
     * "Superseded by" line reads.
     */
    listSupersessions: (projectId: string) => Promise<WorkflowSupersession[]>;
    get: (projectId: string, workflowId: string) => Promise<WorkflowDetail>;
    /** A new workflow, from a To Do task (its brief) or from nothing. */
    create: (projectId: string, sourceTaskId: string | null) => Promise<Workflow>;
    rename: (projectId: string, workflowId: string, title: string) => Promise<Workflow>;
    /** Who approves one task's plans, by its key; null follows its plan columns. */
    setTaskPlanApproval: (projectId: string, workflowId: string, key: string, planApproval: PlanApproval | null) => Promise<void>;
    /** Delete a workflow, and with `deleteNeverStarted` its tasks that never started. */
    delete: (projectId: string, workflowId: string, options?: WorkflowDeleteOptions) => Promise<WorkflowDeleteReport>;
    /** `resetTaskIds`: the started tasks the person confirmed resetting (`WorkflowDetail.startedWaiters`). */
    start: (projectId: string, workflowId: string, resetTaskIds: string[]) => Promise<WorkflowStartReport>;
    /** Pause every agent of the workflow, held tasks' included. */
    pause: (projectId: string, workflowId: string) => Promise<WorkflowPauseReport>;
    /**
     * Bring back every paused agent and start one for each agent-column task that has none. A task
     * waiting in a column that starts no agent stays as it is, unless a pause stopped its agent.
     */
    resume: (projectId: string, workflowId: string) => Promise<WorkflowResumeReport>;
    /** Add task: a planned task before Start, a task in To Do after. Returns its key. */
    addTask: (projectId: string, workflowId: string, input: WorkflowTaskInput) => Promise<string>;
    /** Edit a planned task (before Start). A created task is edited like any task. */
    updateTask: (projectId: string, workflowId: string, key: string, input: Partial<WorkflowTaskInput>) => Promise<void>;
    removeTask: (projectId: string, workflowId: string, key: string) => Promise<void>;
    setLink: (projectId: string, workflowId: string, blockerKey: string, blockedKey: string, linked: boolean) => Promise<void>;
    /** A board's tasks that can join the workflow: not in Done, not archived, in no workflow. */
    listJoinCandidates: (projectId: string, workflowId: string, boardProjectId: string) => Promise<WorkflowJoinCandidate[]>;
    /** Make `blockedKey` wait for a board task outside the workflow, which joins it where it is. */
    addCardBlocker: (projectId: string, workflowId: string, blockedKey: string, cardProjectId: string, cardTaskId: string) => Promise<void>;
    /** The columns of the task's route, by swimlane id; every other column is skipped. */
    setRoute: (projectId: string, workflowId: string, key: string, swimlaneIds: string[]) => Promise<void>;
    /** The columns where the task's card waits for the user once their agent is done (its Asked Waits), by swimlane id. */
    setWait: (projectId: string, workflowId: string, key: string, swimlaneIds: string[]) => Promise<void>;
    /** Where hands placed cards; null puts every card back in the automatic layout. */
    setPositions: (projectId: string, workflowId: string, positions: WorkflowCanvasPosition[] | null) => Promise<void>;
    /**
     * The workflow's own agent as the view's pane opens: its session as it is, or
     * started (resuming its conversation, or with the first message) when it has
     * none. A paused agent stays paused. `cols`/`rows` are the pane's grid.
     */
    agentOpen: (projectId: string, workflowId: string, cols?: number, rows?: number) => Promise<WorkflowAgentStatus>;
    /** The pane's Resume: a paused or exited agent comes back on its conversation. */
    agentResume: (projectId: string, workflowId: string, cols?: number, rows?: number) => Promise<WorkflowAgentStatus>;
    /** The pane's Pause: the agent stops and frees its slot, keeping its conversation. */
    agentPause: (projectId: string, workflowId: string) => Promise<void>;
    onChanged: (callback: (event: WorkflowChangedEvent) => void) => () => void;
  };

  // Mobile Bridge -- machine-global (like config), not project-scoped.
  /** Agent Monitor. Machine-global: no channel here takes a projectId, because the
   *  snapshot deliberately spans every registered project. */
  monitor: {
    /** Full cross-project snapshot. Per-PROJECT setup (repos, swimlane names) is
     *  resolved once and memoized, but the row build is O(sessions): each monitored
     *  session costs a `tasks.getById` and a `sessions.findByAnyId`. Both are
     *  indexed reads against an already-warm handle, and the push side is debounced
     *  250ms, so this is cheap in practice - but it is not the O(projects) it was
     *  once described as, and a project with many concurrent agents pays per agent. */
    getSnapshot: () => Promise<MonitorSnapshot>;
    /** Register this renderer as a live monitor consumer and get a fresh snapshot
     *  back. Main only builds and pushes MONITOR_CHANGED snapshots while at least
     *  one renderer is subscribed, so an unmounted monitor costs no per-event
     *  snapshot builds. Main drops the subscription itself when the renderer
     *  navigates or is destroyed. */
    subscribe: () => Promise<MonitorSnapshot>;
    /** Explicit counterpart of subscribe, called when the monitor closes. */
    unsubscribe: () => Promise<void>;
    /** Ask MAIN to reveal a task in the main window. Used by the detached monitor,
     *  whose own stores cannot reach the board. */
    revealTask: (projectId: string, taskId: string) => Promise<void>;
    /** Everything the task-detail surface needs about a task's OWN project, so a
     *  host that is not that project's board can render it. Null when the project
     *  or task is gone (a race with a delete), so the caller closes rather than
     *  renders a husk. */
    getTaskDetail: (projectId: string, taskId: string) => Promise<TaskDetailBundle | null>;
    /** Fired when the snapshot's DB-resident half changes (session spawned/exited, task
     *  retitled or moved). Live activity does NOT come through here - it rides the
     *  existing unbuffered SESSION_ACTIVITY push and is patched into rows in place. */
    onChanged: (callback: (snapshot: MonitorSnapshot) => void) => () => void;
    /** Start or stop the live output-peek stream for THIS renderer. Subscribe-gated
     *  because it is the one monitor push with a standing cost in main (a PTY
     *  output listener plus a sampling timer); a closed monitor costs nothing.
     *  `sessionIds` names the sessions whose cards actually draw a peek (the
     *  slot follows Card Preview, so most cards draw the agent's messages
     *  instead); main taps and samples only those, and none at all for an
     *  empty list. Re-sent whenever the set changes. Omitted means every session. */
    setPeekSubscribed: (subscribed: boolean, sessionIds?: string[]) => Promise<void>;
    /** Changed output peeks, keyed by session id. Only sessions whose visible text
     *  actually changed are sent, so a repainting TUI whose content is unchanged
     *  produces no traffic. Patched onto rows in place, like activity. */
    onPeek: (callback: (peeks: Record<string, string[]>) => void) => () => void;
  };

  /**
   * Task-detail ownership: which renderer hosts which task's detail.
   *
   * Machine-global arbitration, not a task mutation. Main is the only place that
   * can answer, because a pop-out is a separate renderer with its own stores and
   * neither host can see the other's open windows. The two rules it enforces are
   * documented in src/main/task-detail/detail-owner-registry.ts.
   */
  taskDetailOwnership: {
    /** Ask where this task's detail should open. Main focuses the target window,
     *  and pushes `onOpenHere` to it unless it is already open. */
    requestOpen: (
      projectId: string,
      taskId: string,
      host: TaskDetailHost,
    ) => Promise<TaskDetailDestination>;
    /**
     * Report the COMPLETE set of task details this surface currently has mounted,
     * derived from its window store.
     *
     * There is deliberately no `claim` / `release` pair: incremental bookkeeping
     * could lose a release and strand a claim, leaving the task permanently
     * unopenable. A full-set report is self-repairing, and removing the incremental
     * calls from this surface makes reintroducing them a compile error.
     */
    syncOwned: (
      host: TaskDetailHost,
      entries: ReadonlyArray<{ projectId: string; taskId: string }>,
    ) => void;
    /** Main asking a surface in this renderer to mount a task detail. */
    onOpenHere: (
      callback: (projectId: string, taskId: string, host: TaskDetailHost) => void,
    ) => () => void;
    /** Main asking a surface in this renderer to let go, because another took it. */
    onCloseHere: (
      callback: (projectId: string, taskId: string, host: TaskDetailHost) => void,
    ) => () => void;
    /**
     * The details held by OTHER renderers, pushed whenever ownership changes.
     *
     * Terminal ownership is "one xterm per PTY", and before this the bottom panel
     * could only see its own renderer's detail windows - so a detail hosted in the
     * detached Agent Monitor left the main window free to mount a second xterm on
     * the same live PTY. Already filtered to exclude this renderer's own claims.
     */
    onRemoteOwnersChanged: (
      callback: (owners: TaskDetailRemoteOwner[]) => void,
    ) => () => void;
  };

  mobile: {
    getStatus: () => Promise<MobileBridgeStatus>;
    startPairing: () => Promise<MobileStartPairingResult>;
    cancelPairing: () => Promise<void>;
    listDevices: () => Promise<MobilePairedDevice[]>;
    revokeDevice: (deviceId: string) => Promise<void>;
    renameDevice: (deviceId: string, displayName: string) => Promise<void>;
    setDeviceCapabilities: (deviceId: string, capabilities: MobileCapabilityVerb[]) => Promise<void>;
    /** Reachability probe for a candidate relay URL ("Test connection" in the Mobile Devices
     *  tab). Takes the URL as an argument rather than reading it from config, since testing
     *  BEFORE committing a save is the point; never throws. */
    testRelay: (relayUrl: string) => Promise<RemoteServerStatus>;
    onPairingSas: (callback: (payload: MobilePairingSasPayload) => void) => () => void;
    onPairingConfirmed: (callback: (payload: MobilePairingConfirmedPayload) => void) => () => void;
    onPairingEnded: (callback: (payload: MobilePairingEndedPayload) => void) => () => void;
    onStateChanged: (callback: () => void) => () => void;
    /** Sessions a phone holds a terminal-wanting stream subscription for (not the
     *  list-only feed). The bottom panel suspends its terminal for these - the
     *  resting park owns their grid - so it renders a placeholder instead of an
     *  xterm that would fit the PTY to its strip. */
    getTerminalStreams: () => Promise<string[]>;
    onTerminalStreamsChanged: (callback: (sessionIds: string[]) => void) => () => void;
  };

  // SSH hosts (#913): machine-global, like the mobile bridge, not project-scoped.
  ssh: {
    /**
     * The `ssh` program on this computer, or the raw error when it cannot be started. Main answers
     * from its first check; `refresh` runs the check again.
     */
    detectClient: (options?: { refresh?: boolean }) => Promise<SshClientStatus>;
    /** Every host with its connection state, in the order they were added. */
    listHosts: () => Promise<SshHostStatus[]>;
    /**
     * Learn the key a host presents, without trusting it, so the user can compare its fingerprint.
     * Rejects with ssh's own words when the host cannot be reached.
     */
    probeHostKey: (destination: string) => Promise<SshHostKeyProbe>;
    /** The named hosts in this computer's `~/.ssh/config`, for the address field's suggestions. No file reads as none. */
    listConfigHosts: () => Promise<SshConfigHost[]>;
    /**
     * Add a host: trust the key the user was shown (refused if it changed), set up the way Kangentic
     * signs in, install Kangentic's small program on the host, and start its connection. Rejects with
     * the failing step's own words, having changed nothing that step cannot undo.
     */
    addHost: (input: SshHostAddInput) => Promise<SshHostStatus>;
    /** Remove a host: its projects are hidden and their agents suspended, and nothing is deleted. Adding the same address again brings them back. */
    removeHost: (hostId: string) => Promise<void>;
    /** Delete Kangentic's boards, tasks and history for a host's projects. Local only, so it works with the host down. The host stays, and nothing on it is touched. */
    clearHostData: (hostId: string) => Promise<SshClearHostDataResult>;
    /**
     * Change a host's name, address or sign-in in place. Its projects keep their directories. A new address needs the
     * key the user was shown for it, and an address or sign-in change is refused while terminals run on the host.
     * Rejects with the failing step's words, having kept the old address and sign-in.
     */
    updateHost: (hostId: string, input: SshHostUpdateInput) => Promise<SshHostStatus>;
    /** Try the connection again now, installing Kangentic's program on the host first if it is not there. */
    reconnectHost: (hostId: string) => Promise<SshHostStatus>;
    /** What the host's program reports. Rejects while the host is not connected, with the reason. */
    hostProgram: (hostId: string) => Promise<SshHostProgram>;
    /** Whether a key file the user chose can be used. Rejects with the reason, such as a passphrase. */
    checkKeyFile: (keyFilePath: string) => Promise<void>;
    /** The key a host whose key changed presents now, and the fingerprint trusted before when it can be read. Trusts nothing. */
    probeChangedKey: (hostId: string) => Promise<SshHostKeyProbe>;
    /** Trust the key the user was shown for a host whose key changed: forget the old one, record the new one, connect. */
    trustNewKey: (hostId: string, shownFingerprint: string) => Promise<SshHostStatus>;
    /** Whether a folder exists on a host, for the Add project dialog. Rejects with the reason when it cannot say. */
    probeRemoteFolder: (hostId: string, folderPath: string) => Promise<SshRemoteFolderProbe>;
    /**
     * The folders directly inside a directory on a host (`~/` is its home). A directory that is not there reads
     * as `exists: false`, not an error, since a half-typed path is not there; a host that cannot be asked rejects
     * with the reason.
     */
    listDirectories: (hostId: string, directoryPath: string) => Promise<SshDirectoryListing>;
    onHostsChanged: (callback: () => void) => () => void;
  };

  // Board Config
  boardConfig: {
    exists: () => Promise<boolean>;
    export: () => Promise<void>;
    apply: (projectId: string) => Promise<string[]>;
    onChanged: (callback: (projectId: string) => void) => () => void;
    /** The project-open reconcile's warnings, pushed on every open (an empty list clears the banner). */
    onWarnings: (callback: (projectId: string, warnings: string[]) => void) => () => void;
    /** The warnings of the project's last apply, for a renderer that missed the `onWarnings` push. */
    getLastWarnings: (projectId: string) => Promise<string[]>;
    /**
     * The open project's board was changed with no banner to confirm: its
     * kangentic.local.json changed (the file is personal), or a remote project's
     * open-time apply ran after the host answered. The board and its shortcuts
     * need reloading.
     */
    onLocalApplied: (callback: (projectId: string) => void) => () => void;
    /**
     * The board's named Board Profiles (see `BoardProfile`). Empty when the
     * board has none. `projectId` reads another project's board; omitted, the
     * open project's.
     */
    getBoardProfiles: (projectId?: string | null) => Promise<BoardProfile[]>;
    /**
     * Replace a board's Board Profiles. Team-scoped: `tasks.profile_id` is
     * resolved on every machine that opens the board. `projectId` names the
     * board the list was edited for; omitted, the open project's.
     */
    setBoardProfiles: (profiles: BoardProfile[], projectId?: string | null) => Promise<void>;
    /** An agent (MCP) rewrote this project's Board Profiles; re-read them. */
    onBoardProfilesChanged: (callback: (projectId: string) => void) => () => void;
    getShortcuts: () => Promise<(ShortcutConfig & { source: 'team' | 'local' })[]>;
    setShortcuts: (actions: ShortcutConfig[], target: 'team' | 'local') => Promise<void>;
    /**
     * The `prompts` list of each board file of the project at `projectPath`,
     * cleaned, with prompts saved before #1403 read as Personal ones. The
     * caller resolves them (`resolveBoardPrompts`) in its own language.
     */
    getPrompts: (projectPath: string) => Promise<BoardPromptFiles>;
    /** Apply one prompt edit to the project at `projectPath` and save it, or answer why not. */
    applyPromptChange: (projectPath: string, change: BoardPromptChange) => Promise<BoardPromptChangeResult>;
    /** A project's prompts changed, through Settings or an MCP tool, in any window. */
    onPromptsChanged: (callback: (projectPath: string) => void) => () => void;
    setDefaultBaseBranch: (branch: string) => Promise<void>;
    /**
     * The project the Settings panel is editing, which can be one whose board is not
     * open. Null or an empty string clears it in the file the value is read from.
     */
    setStopScript: (projectId: string, script: string | null) => Promise<void>;
  };

  // Clipboard
  clipboard: {
    /** Save the OS clipboard image as a capped temp PNG; its path, or null when
     *  the clipboard holds no image (or the write failed). */
    readImage: () => Promise<string | null>;
    /** Save PNG bytes the renderer decoded from a dropped image into the same
     *  temp directory as `readImage`; its path, or null when the bytes are not
     *  a decodable image (or the write failed). The drop path uses it for a
     *  format the agent CLI cannot take from a path. */
    saveImage: (pngBytes: Uint8Array) => Promise<string | null>;
    /** A PNG `saveImage` or `readImage` wrote, as a data URL. Null for any other path, or once the file was cleaned up. */
    readSavedImage: (filePath: string) => Promise<string | null>;
    writeText: (text: string) => Promise<void>;
  };

  // Browser pane: embedded webview capture-and-send
  browser: {
    captureAndSend: (input: BrowserCaptureInput) => Promise<{ filePath: string }>;
    /**
     * The task's saved annotation draft, or null. Annotations are saved as they
     * change so a restart or crash loses none of them. `projectId` is the
     * TASK's project, as for the URL calls below.
     */
    loadAnnotations: (taskId: string, projectId?: string | null) => Promise<BrowserAnnotationDraft | null>;
    /** Replace the task's saved draft. Captures it no longer names are deleted. */
    saveAnnotations: (taskId: string, draft: BrowserAnnotationDraft, projectId?: string | null) => Promise<void>;
    /** Save one capture of the visible page for the task's draft; resolves its id. */
    saveAnnotationCapture: (taskId: string, pngBase64: string, projectId?: string | null) => Promise<string>;
    /** Delete the task's draft and its captures (Clear, or a Send that landed). */
    discardAnnotations: (taskId: string, projectId?: string | null) => Promise<void>;
    /**
     * Per-task Browser pane URLs. `projectId` is the project of the TASK, not
     * the open board's: a popped-out pane outlives a project switch, so
     * resolving these against the ambient current project wrote one project's
     * task URL into another project's sidecar.
     */
    getUrls: (taskId: string, projectId?: string | null) => Promise<{ projectDefault: string | null; taskOverride: string | null }>;
    setTaskUrl: (taskId: string, url: string, projectId?: string | null) => Promise<void>;
    clearTaskUrl: (taskId: string, projectId?: string | null) => Promise<void>;
    clearStorage: () => Promise<void>;
    /**
     * Sync this task's cookie jar with the project identity jar before the guest
     * attaches, so the pane opens already signed into shared non-localhost (IdP)
     * sessions. Keyed by `taskId` + `projectId` (the jar follows the task, not the
     * worktree path). Never rejects.
     */
    ensureJar: (taskId: string, projectId: string | null) => Promise<void>;
    /** Register an open Browser pane's guest webContents for kangentic_browser_*
     *  targeting. Registering the same guest again (a session rotation, a
     *  retained window's project settling) updates the owner in place and keeps
     *  the surface handle main minted for it. */
    registerPane: (input: BrowserPaneRegisterInput) => Promise<void>;
    /** Unregister a Browser pane (on unmount), by the guest id this instance
     *  registered with. Keyed on the guest rather than the session so an
     *  out-of-order unmount across the in-app pane and its pop-out can only ever
     *  remove its OWN guest, never a newer registration for the same task. */
    unregisterPane: (webContentsId: number) => Promise<void>;
    /**
     * The user's Close control: retire this guest's surface handle with
     * reason `user-closed` BEFORE the pane unmounts, so the hand-off never
     * stands a lane up for it (the point of closing is to free the memory)
     * and the agent's next call is told the user closed the browser.
     */
    closePaneByUser: (webContentsId: number) => Promise<void>;
    /** Publish where this guest's pane is (showing / hidden / parked), so
     *  `list_panes` can say so. Sent on every change after registration. */
    setPaneVisibility: (webContentsId: number, visibility: BrowserPaneVisibility) => Promise<void>;
    /**
     * Subscribe to Ctrl+wheel zoom changes that fire inside the embedded
     * webview. The main process applies the zoom and broadcasts the resulting
     * factor so the toolbar % can stay in sync.
     */
    /** Ctrl+wheel zoom applied to a guest. `webContentsId` identifies WHICH pane,
     *  since one window can host several and each must ignore the others'. */
    onZoomChanged: (callback: (factor: number, webContentsId: number) => void) => () => void;
    /**
     * Main asking this renderer to open a task's Browser pane, on behalf of the
     * `kangentic_browser_open_pane` MCP tool. Main has already validated the
     * project, the per-project browser gate, the task, and the URL (which it
     * seeded into the task sidecar), so the handler's only job is to set the
     * pane open and make sure a task-detail window exists for it.
     *
     * `purpose` is the agent's (decision 46): `for-user` shows the pane, and
     * `own-work` mounts it HELD behind the terminal unless it is already
     * showing. Every main sender passes it, and it is required here so a
     * preload that dropped it would fail typecheck rather than turn every push
     * into `for-user`.
     */
    onPaneOpenRequest: (
      callback: (projectId: string, taskId: string, purpose: BrowserPaneOpenPurpose) => void,
    ) => () => void;
    /**
     * Main asking this renderer to close Browser panes, on behalf of
     * `kangentic_browser_close_pane`. The taskIds are computed by main from the
     * pane registry: the renderer must not re-derive them, because
     * `browserOpenTasks` is not project-keyed and the board store only holds the
     * OPEN project's tasks, so a backgrounded project's retained pane would be
     * invisible to a board lookup.
     */
    onPaneCloseRequest: (callback: (projectId: string, taskIds: string[]) => void) => () => void;
    /**
     * Load `url` in the owner's Browser pane while that pane is in a window of
     * its own, for a user's click on a link. Main relays it to that window
     * (`onNavigateRequest` there) and raises the window. Resolves false when no
     * such window is open or the URL is not http(s), and the caller opens the
     * default browser instead. `ownerKey` is a task id or a Command Terminal's
     * owner key.
     */
    navigatePopOut: (projectId: string, ownerKey: string, url: string) => Promise<boolean>;
    /**
     * In a Browser pop-out window: main relaying a link the user clicked in
     * the main window (`navigatePopOut`). The pane takes it the way it takes a
     * docked link click, through `requestBrowserNavigate`.
     */
    onNavigateRequest: (callback: (ownerKey: string, url: string) => void) => () => void;
    /**
     * An agent is dispatching CDP input into a Browser pane's guest right now
     * (`active: true`), or has just finished (`active: false`).
     *
     * A synthesized mousedown makes Chromium focus the guest, which blurs
     * whatever the user was typing into. This side cannot detect that on its own:
     * clicking into a `<webview>` routes input to the guest widget and produces no
     * mousedown on the host document, so "was there a trusted user gesture" is not
     * a safe discriminator. Main IS able to say exactly when it is driving, so it
     * announces the interval and the pane restores the user's focus if it moved.
     *
     * `webContentsId` identifies WHICH guest, since one window can host several
     * panes and each must ignore the others'.
     * See `.claude/rules/agent-driven-focus.md`.
     *
     * `reason` rides the active edge: the one line the owner's agent gave in
     * its last `kangentic_browser_open_pane`, which the pane's drive label
     * shows as "Agent is <reason>". Null when there is none.
     */
    onAgentInput: (
      callback: (webContentsId: number, active: boolean, reason: string | null) => void,
    ) => () => void;
    /**
     * An agent set or cleared the viewport this guest lays out against.
     *
     * The pane cannot observe this for itself: an override is a property of
     * main's CDP session with the guest, and the guest's own element never
     * changes size, so the page simply starts rendering at a width nothing on
     * screen accounts for. `null` means the override was dropped.
     *
     * `webContentsId` identifies WHICH guest, since one window can host several
     * panes and each must ignore the others'.
     */
    onViewportOverride: (
      callback: (webContentsId: number, override: BrowserViewportOverride | null) => void,
    ) => () => void;
    /**
     * The `<webview>` element's own size in CSS pixels.
     *
     * Only this side can measure it. Main's view is the whole app window, and
     * the pane is one side of a split inside a task-detail window inside it,
     * so a viewport fitted against main's number comes out unfitted. Reported
     * on mount and whenever the element resizes (a splitter drag, a window
     * resize).
     */
    setPaneWidgetSize: (webContentsId: number, width: number, height: number) => Promise<void>;
    /** The override this guest is already under, asked once on registration so
     *  a pane that mounted after it was set (a pop-out) still shows it. */
    getViewportOverride: (webContentsId: number) => Promise<BrowserViewportOverride | null>;
    /** Drop this guest's viewport override, from the pane's own chip. The
     *  user's escape hatch when the agent that set it has finished. */
    clearViewportOverride: (webContentsId: number) => Promise<boolean>;
    /**
     * Which tasks currently hold their one browser surface OFFSCREEN, and
     * whether an agent is driving each.
     *
     * The whole set on every change, never a delta: a renderer that missed one
     * push would otherwise stay wrong for the rest of the session. The card
     * globe and the Browser pill light up from this exactly as they do from
     * `browserGuestTasks`, which only a real `<webview>` can write.
     */
    onOffscreenSurfaces: (callback: (surfaces: BrowserOffscreenSurface[]) => void) => () => void;
    /** The same set, asked for on mount and after an HMR update, since an
     *  offscreen surface can sit unchanged for a whole session and a
     *  push-only channel would leave a reloaded renderer blank. */
    getOffscreenSurfaces: () => Promise<BrowserOffscreenSurface[]>;
    /**
     * Which browser owners' pages have stopped (out of memory, or a crash), keyed
     * by owner key (a task id, or a Command Terminal owner key) with why. The
     * whole map on every change, never a delta. The Browser pill's badge and the
     * card globes turn red from it, wherever the page runs.
     */
    onCrashedSurfaces: (callback: (surfaces: Record<string, BrowserCrashKind>) => void) => () => void;
    /** The same map, asked for on mount and after an HMR update. */
    getCrashedSurfaces: () => Promise<Record<string, BrowserCrashKind>>;
    /** The user's Close, for a task whose surface is offscreen: there is no
     *  guest to retire and no pane to unmount, so main destroys the offscreen
     *  window directly. True when something was closed. */
    closeOffscreenSurface: (taskId: string, projectId?: string | null) => Promise<boolean>;
    /**
     * A Command Terminal slot's saved Browser layout (open, and the split), or
     * null when it has none. A task keeps these on its row; a terminal has no
     * row, so main keeps them per project and slot (`command-terminal-browser-store.ts`).
     */
    getCommandTerminalState: (projectId: string, slot: string) => Promise<CommandTerminalBrowserState | null>;
    /** Save a Command Terminal slot's Browser layout. */
    setCommandTerminalState: (projectId: string, slot: string, state: CommandTerminalBrowserState) => Promise<void>;
    /**
     * A file download started from a Browser pane has finished. The pane saves
     * silently to the OS Downloads folder (what Chrome does), so this push is
     * what stops an agent-triggered download from being invisible.
     */
    onDownloadDone: (callback: (download: BrowserDownloadDone) => void) => () => void;
    /**
     * The user typed into this guest while an agent was driving it. Main already
     * blocked the keystroke from the page and encoded it as terminal bytes; this
     * side routes it to the terminal the user was typing in, so their sentence
     * continues where they meant it to rather than landing in a web form.
     */
    onUserKeyDuringDrive: (
      callback: (webContentsId: number, data: string) => void,
    ) => () => void;
    /**
     * The user pressed the Mark shortcut (`browser.inspect`)
     * while this guest held keyboard focus. A key typed into a guest never
     * reaches the app's document, so main matched it, kept it from the page,
     * and names the action here; the pane hosting `webContentsId` runs it.
     */
    onPaneShortcut: (
      callback: (webContentsId: number, actionId: GuestBrowserShortcut) => void,
    ) => () => void;
    /**
     * The user pressed or released a mouse BACK / FORWARD button while this
     * guest held focus.
     *
     * Forwarded from main because a guest consumes the mouse outright - measured
     * on a live guest, a real back press produced 31 events in the page and ZERO
     * on the host window - so nothing in the renderer can observe it directly.
     * `at` is stamped in MAIN: the renderer's own clock is congested by the work
     * a press starts (mic permission, engine load), which would turn a tap into
     * an apparent hold.
     */
    onGuestMouseButton: (
      callback: (event: GuestMouseButtonEvent) => void,
    ) => () => void;
  };

  // Search
  search: {
    everything: (input: SearchRequest) => Promise<SearchHit[]>;
  };

  // Conversation viewer (structured transcripts)
  transcripts: {
    get: (input: TranscriptGetRequest) => Promise<TranscriptGetResponse | TranscriptUnchangedResponse | TranscriptDeltaResponse>;
    /** One page of a conversation's earlier (or, after a jump, later) history. */
    page: (input: TranscriptPageRequest) => Promise<TranscriptPageResponse>;
    /** The page holding one turn, for a search hit outside the loaded history. */
    locate: (input: TranscriptLocateRequest) => Promise<TranscriptLocateResponse>;
    /** A coarse position-to-time map of one conversation, for the scrollbar's drag label. */
    timeline: (input: TranscriptTimelineRequest) => Promise<TranscriptTimelineResponse>;
    listSessions: (
      taskId: string,
      projectId?: string | null,
    ) => Promise<ConversationSessionMeta[]>;
  };

  // Conversation memory (search index) status + proactive surfaces.
  knowledgeGraph: {
    getStatus: () => Promise<KnowledgeGraphStatus>;
    /** Spawn + init the embedding worker ahead of the first question, so the
     *  time spent typing it covers the cold start. Fire-and-forget. With a
     *  chat (the Knowledge Graph opening), also starts the answering agent's
     *  warm session for it. */
    prewarm: (chat?: KnowledgeGraphAnswerPrewarm) => void;
    /** The chat's warm answering session is no longer needed (the chat ended,
     *  or its graph closed). Fire-and-forget. */
    endChat: (chatId: string) => void;
    /**
     * What Rebuild would spend: how many task summaries (summaries) in every
     * project were written with another agent or model and would be rewritten.
     * Zero while summaries are off or the Knowledge Graph's agent is not chosen. Read when
     * Rebuild is pressed, so it asks first only when it will spend calls.
     */
    rebuildPlan: () => Promise<KnowledgeGraphRebuildPlan>;
    /**
     * Rebuild everything, in every project: forget what every source was read
     * from (conversations, tasks, commits, session changes, source code) so each
     * is read again, never dropping what is indexed, and mark the task
     * summaries written with another agent or model for rewriting. The open
     * project is read again at once; another project on its next open. Resolves
     * when the marks are made; the reading continues in the background.
     */
    rebuildIndex: () => Promise<KnowledgeGraphRebuildPlan>;
    /**
     * One task's summary in a project, for the Knowledge Graph's selected
     * conversation: null while task summaries are switched off, or when the task
     * has none. Read on select rather than shipped in every snapshot.
     */
    taskSummary: (projectId: string, taskId: string) => Promise<string | null>;
    /** Cheap read of the cached Knowledge Graph projection plus its coverage
     *  strip. Never triggers the projection pass. `knownProjectionKey` is the
     *  key of the map the caller holds, so an unchanged one is not sent again
     *  (see `KnowledgeGraphSnapshotWire`). */
    graphSnapshot: (projectId?: string | null, knownProjectionKey?: string | null) => Promise<KnowledgeGraphSnapshotWire | null>;
    /** Every project with its indexed conversation count and last indexing
     *  time, for the Projects picker. Cheap: an index-only count per project. */
    graphProjects: () => Promise<KnowledgeGraphProjectSummary[]>;
    /** Ask for a background projection refresh. Resolves immediately with the
     *  first build's progress when the project has no map yet and one is
     *  running, otherwise null; completion arrives on `onGraphChanged`. */
    refreshGraph: (projectId?: string | null) => Promise<KnowledgeGraphBuildProgress | null>;
    /** Push subscription: fires when a projection pass finishes. Returns an
     *  unsubscribe closure. */
    onGraphChanged: (callback: (projectId: string) => void) => () => void;
    /** Push subscription: a first build's progress, throttled. Carries the
     *  figure itself, so a moving bar costs no snapshot read. Returns an
     *  unsubscribe closure. */
    onGraphBuildProgress: (callback: (projectId: string, progress: KnowledgeGraphBuildProgress) => void) => () => void;
    /**
     * Ask: the local retrieval, read by an agent that answers from it. Costs a
     * real CLI call. Every failure comes back as `{ ok: false, reason }` rather
     * than throwing, so the surface can say what went wrong instead of showing
     * an empty answer.
     */
    answerFromGraph: (
      question: string,
      projectId?: string | null,
      granularity?: string,
      /** Minted by the caller and echoed on every stream event, so deltas from
       *  a question the user has moved past are dropped, never appended. */
      requestId?: string,
      /** The chat so far and the map's filters. */
      context?: KnowledgeGraphAnswerContext,
    ) => Promise<KnowledgeGraphAnswerResult>;
    /**
     * Push subscription: progress on an answer in flight. Text as the agent
     * writes it, a tool call as it starts, and a terminal `done`. The final
     * `KnowledgeGraphAnswerResult` still arrives whole from `answerFromGraph`, so
     * nothing structural is ever parsed off a partial stream. Returns an
     * unsubscribe closure.
     */
    onAnswerStream: (callback: (event: KnowledgeGraphAnswerStreamPush) => void) => () => void;
  };

  // Platform
  platform: string;
  /** `process.arch` (`x64`, `arm64`). Read with `platform` where a feature
   *  depends on the build, as the Knowledge Graph does on Intel Macs
   *  (`src/shared/retrieval/embedding-runtime.ts`). */
  arch: string;

  // Web utilities
  webUtils: {
    getPathForFile: (file: File) => string;
  };
}

// Browser pane: embedded webview capture-and-send
export interface BrowserPickedElement {
  selector: string;
  tagName: string;
  id?: string;
  classes: string[];
  testId?: string;
  ariaLabel?: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  computedStyles: Record<string, string>;
  outerHTML: string;
  ancestors: Array<{
    tagName: string;
    id?: string;
    classes: string[];
    testId?: string;
    role?: string;
  }>;
}

export interface BrowserCaptureInput {
  sessionId: string;
  taskId: string;
  /**
   * The agent's working directory (task.worktree_path ?? project.path).
   * Captures are written under this path so any agent's sandboxed file
   * tools can reach them via a relative path in the @-mention.
   */
  cwd: string;
  url: string;
  pngBase64: string;
  /**
   * The project the pane's TASK belongs to (`retainedProjectId ?? projectId`),
   * so a pane in a backgrounded project writes its captures into its own
   * project. Null falls back to the open project.
   */
  projectId?: string | null;
  /**
   * The user's numbered annotations, in order. Empty when nothing was marked:
   * the prompt is then today's note, screenshot and selection.
   */
  annotations: BrowserAnnotationSendInput[];
  /** The page's viewport in CSS px and its scroll offset when the screenshot was taken. */
  viewport: BrowserAnnotationViewport | null;
  selectedText: string;
  note: string;
}

/** One point of a drawn stroke, in CSS px of the whole page (document coordinates). */
export interface BrowserAnnotationPoint {
  x: number;
  y: number;
}

export type BrowserAnnotationStroke = BrowserAnnotationPoint[];

/**
 * One thing an annotation points at: an element the user selected, or a
 * drawing (one or more strokes that touch). Element rects are page
 * coordinates too, captured when the element was selected.
 */
export type BrowserAnnotationItem =
  | { id: string; kind: 'element'; element: BrowserPickedElement }
  | { id: string; kind: 'drawing'; strokes: BrowserAnnotationStroke[] };

/** One annotation: a note and everything it points at. */
export interface BrowserAnnotation {
  id: string;
  note: string;
  /** The page the annotation's first item was made on. */
  url: string;
  items: BrowserAnnotationItem[];
  /**
   * The latest capture of the visible page taken while an item joined this
   * annotation, sent when the annotation is out of view at Send time.
   */
  captureId: string | null;
}

/** An annotation session saved per task, so a restart or crash loses nothing. */
export interface BrowserAnnotationDraft {
  version: 1;
  annotations: BrowserAnnotation[];
  activeId: string | null;
}

export interface BrowserAnnotationViewport {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}

/** An annotation as Send hands it to main, numbered and with its page state. */
export interface BrowserAnnotationSendInput {
  number: number;
  note: string;
  url: string;
  /** False when none of its elements could be found on the page at Send time. */
  onPage: boolean;
  /** True when one of its items is inside the screenshot Send takes. */
  inViewport: boolean;
  items: BrowserAnnotationItem[];
  /** The capture to send for an annotation that is not in the screenshot. */
  captureId: string | null;
}

/**
 * Payload the renderer sends to register an open Browser pane's guest
 * webContents with the main-process pane registry (for kangentic_browser_*
 * targeting). projectId rides inside the payload (captured at interaction
 * time); this is registry bookkeeping, not a task-state mutation, so it is
 * not subject to the trailing-projectId mutation rule.
 */
/**
 * Where a Browser surface is on the user's screen, as reported to the agent
 * through `kangentic_browser_list_panes` / `_open_pane`. Only the renderer
 * knows, so it publishes changes over `BROWSER_PANE_VISIBILITY`:
 *   - `showing`: the pane is visible in an open task window.
 *   - `hidden`: the user hid it with the Browser pill; the guest is kept
 *     mounted behind the terminal and stays driveable.
 *   - `parked`: the task's window is closed, because the user closed it or
 *     nobody has opened it; the guest is kept mounted in a hidden window and
 *     stays driveable.
 *   - `offscreen`: a lane, which never has a window.
 * A surface the user CLOSED is not a visibility: its handle is retired with
 * reason `user-closed` and answers `surface-gone`.
 */
export const BROWSER_PANE_VISIBILITIES = ['showing', 'hidden', 'parked', 'offscreen'] as const;
export type BrowserPaneVisibility = (typeof BROWSER_PANE_VISIBILITIES)[number];

/**
 * How long `kangentic_browser_open_pane` waits for a pushed pane to register a
 * live guest, covering the window mount, the `<webview>` attach and the guest's
 * `dom-ready`. In shared code because the renderer's parked-window reaper must
 * keep a window born parked for at least this long.
 */
export const BROWSER_PANE_OPEN_TIMEOUT_MS = 10_000;

/**
 * Why an agent opened its Browser pane, as `kangentic_browser_open_pane` takes
 * it. `for-user` is a page the user should look at, so the pane opens beside
 * the terminal (and a pane the user hid is shown again). `own-work` is a page
 * the agent uses itself, so the pane opens behind the terminal, held the way
 * the Browser pill hides it, and a pane already showing stays as it is.
 * Decision 46 in `docs/architecture/embedded-browser/decision-log.md`.
 */
export const BROWSER_PANE_OPEN_PURPOSES = ['for-user', 'own-work'] as const;
export type BrowserPaneOpenPurpose = (typeof BROWSER_PANE_OPEN_PURPOSES)[number];

/**
 * The longest `reason` `kangentic_browser_open_pane` accepts. The pane shows it
 * as one line, "Agent is <reason>", centred on the page's bottom edge while the
 * agent drives.
 */
export const BROWSER_PANE_REASON_MAX_LENGTH = 80;

/**
 * A Command Terminal slot's Browser layout, saved per project and slot so the
 * pane comes back after a restart and in the detached Command Terminal window.
 * `ratio` is the terminal's share of the split, as a task's `dividerRatio`.
 */
export interface CommandTerminalBrowserState {
  open: boolean;
  ratio?: number;
}

export interface BrowserPaneRegisterInput {
  /** The agent session this pane serves (the registry records it as the
   *  surface's `ownerSessionId`; the surface HANDLE is minted by main). */
  sessionId: string;
  taskId: string;
  projectId: string | null;
  /** The guest webview id from `webview.getWebContentsId()`. */
  webContentsId: number;
  url: string | null;
  /** Where the pane is at registration time. Defaults to `showing`. */
  visibility?: BrowserPaneVisibility;
}

/**
 * The viewport an agent has imposed on a Browser surface, as the renderer sees
 * it.
 *
 * `measured` is the viewport the PAGE reported after the change settled, and it
 * is what the pane's chip shows. It can differ from `requested`: a window loses
 * its frame and the pane's chrome to the viewport and is capped by the display,
 * and an override composes with the zoom factor. Showing the request would put
 * a number on screen the page never laid out against.
 */
export interface BrowserViewportOverride {
  /** Which mechanism produced it. `device-emulation` is the only one that can
   *  leave the pane showing a crop of a larger layout. */
  mechanism: 'device-emulation' | 'window-resize' | 'lane-resize';
  requested: { width: number; height: number };
  measured: { width: number; height: number };
  deviceScaleFactor: number;
  /** ISO 8601 UTC. */
  appliedAt: string;
}

/** One owner's browser page running offscreen, as main reports it to every window. */
export interface BrowserOffscreenSurface {
  /** A task id, or a Command Terminal owner key. Never a Design agent's. */
  taskId: string;
  /** An agent is driving the page. No pane hosts it, so no pane can report the drive. */
  driving: boolean;
}

/** A finished Browser-pane download, reported to the renderer so it can toast. */
export interface BrowserDownloadDone {
  /** Basename actually written, which may carry a ` (n)` dedupe suffix. */
  fileName: string;
  /** Absolute path, for the toast's "Show in folder" action. */
  filePath: string;
  /** Electron's `DownloadItem` terminal state. */
  state: 'completed' | 'cancelled' | 'interrupted';
}

export interface SearchRequest {
  query: string;
  scope: 'current' | 'all';
  currentProjectId: string;
  /**
   * Retrieval mode for conversation hits. 'keyword' (default) = lexical FTS5;
   * 'smart' = hybrid lexical + semantic (falls back to lexical when the
   * semantic layer is unavailable). Omitted = 'keyword' (back-compat).
   */
  mode?: 'keyword' | 'smart';
}

/** Runtime state of the semantic (embedding) layer, for the Knowledge Graph
 *  settings tab. `lexical` = enabled but sqlite-vec unavailable, so search stays lexical. */
export type KnowledgeGraphSemanticState = 'disabled' | 'downloading' | 'lexical' | 'hybrid' | 'error';

/** Download/availability state of the selected embedding model. */
export type KnowledgeGraphModelState = 'absent' | 'downloading' | 'ready' | 'error';

/** The selected embedding model's identity + download state, for the Knowledge
 *  Graph card's Local model row. */
export interface KnowledgeGraphModelStatus {
  id: string;
  displayName: string;
  tier: EmbeddingTier;
  approxSizeMb: number;
  dimensions: number;
  state: KnowledgeGraphModelState;
  /** 0..1 while `state === 'downloading'`. */
  progress?: number;
}

/** Where the embedding model runs. See `AppConfig.knowledgeGraph.acceleration`. */
export type KnowledgeGraphAcceleration = 'auto' | 'gpu' | 'cpu';

/** One node in the Knowledge Graph: a document in whatever corpus it came from. */
export interface KnowledgeGraphNode {
  /** `${corpus}::${docId}`. The corpus prefix is what keeps the graph open to a
   *  second corpus (repo files) without a node-kind rewrite. */
  docKey: string;
  /** Unit-box coordinates, 0..1. One 3D layout: the surface has no flat view. */
  x: number;
  y: number;
  z: number;
  chunkCount: number;
  /** Human-readable name, normally the owning task's title. Null when the
   *  conversation has no task. Without it a node is an opaque hash. */
  title: string | null;
  /** The Kangentic session, so a click can open the real transcript. */
  sessionId: string | null;
  taskId: string | null;
  /**
   * The owning task's board ticket, the `#N` a card prints.
   *
   * The surface labels a task with this rather than with its position in the
   * answer prompt's table: that position is an index into a cost-sorted list,
   * so rendering it as `#14` would hand the reader a board-shaped number
   * pointing at a different ticket. Null for a conversation with no task.
   */
  displayId: number | null;
  /** Agent that produced it, as a DISPLAY name resolved from the adapter
   *  registry ("Claude Code"), never the raw `session_type` ("claude_agent"). */
  agent: string | null;
  /** Model the session actually ran at, preferring the applied value over the
   *  configured one so a mid-session `/model` change is reflected. */
  model: string | null;
  /** Reasoning effort the session actually ran at, when the agent reports one. */
  effort: string | null;
  /** Wall time the session ran for, in ms. Null while it is still running, or
   *  for a conversation indexed before metrics were captured. */
  durationMs: number | null;
  /** What the session cost, in USD. Null on the same terms as `durationMs`. */
  costUsd: number | null;
  /** Input plus output tokens. Null on the same terms as `durationMs`. */
  tokens: number | null;
  /** Epoch ms of the last indexed turn, for recency colouring. */
  lastActivityMs: number | null;
  /** Where the owning task ended up: `'done'` (in a Done lane, or archived,
   *  which only a move into Done does), `'active'` (still open on the board), or
   *  null for a conversation with no task. See the CASE in `documentMetadata`. */
  outcome: 'done' | 'active' | null;
  /**
   * Which labelled region this node sits in, at each granularity.
   *
   * Indexed the same way as `KnowledgeGraphProjection.clusterings`, so
   * `clusters[g]` is this node's region id within `clusterings[g].regions`.
   */
  clusters: Record<KnowledgeGraphGranularity, number>;
}

/**
 * How finely the map is cut into regions.
 *
 * A preference rather than a measurement, and that is the honest framing: every
 * separation score is maximised by the fewest clusters on a continuous cloud, so
 * "the right number of regions" is a readability judgement about how much detail
 * a reader wants, not a fact waiting in the data. All three are computed and
 * shipped together, so switching costs no rebuild.
 */
export type KnowledgeGraphGranularity = 'coarse' | 'balanced' | 'fine';

export const KNOWLEDGE_GRAPH_GRANULARITIES: KnowledgeGraphGranularity[] = ['coarse', 'balanced', 'fine'];

/** One complete carve-up of the map. */
export interface KnowledgeGraphClustering {
  granularity: KnowledgeGraphGranularity;
  regions: KnowledgeGraphCluster[];
}

/** A named region of the map, derived from the layout and labelled from the
 *  terms most over-represented in it. */
export interface KnowledgeGraphCluster {
  id: number;
  label: string;
  /** Centroid of this cluster's members, where its label is anchored. */
  x: number;
  y: number;
  z: number;
  size: number;
}

/** A similarity edge between two node indices. Computed in FULL embedding
 *  dimensionality, so unlike node positions these are exact. */
export interface KnowledgeGraphEdge {
  source: number;
  target: number;
  similarity: number;
}

/** A coverage bucket. `tone` is resolved in main so the renderer never has to
 *  re-derive which index states are genuinely problems - notably
 *  `missing-source`, which is the steady state for most of a mature corpus and
 *  must never be painted as an error. */
export interface KnowledgeGraphCoverageBucket {
  documents: number;
  chunks: number;
  tone: 'ok' | 'neutral' | 'problem';
}

export interface KnowledgeGraphCoverageSummary {
  indexed: KnowledgeGraphCoverageBucket;
  sourceMissingButSearchable: KnowledgeGraphCoverageBucket;
  empty: KnowledgeGraphCoverageBucket;
  failed: KnowledgeGraphCoverageBucket;
  notYetIndexed: KnowledgeGraphCoverageBucket;
  totalDocumentsWithChunks: number;
  totalChunks: number;
  totalEmbeddedChunks: number;
  embeddedFraction: number;
  knownDocumentIdsMatched: number;
}

export interface KnowledgeGraphProjection {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
  /**
   * Every granularity, computed together.
   *
   * Shipping all three rather than storing the choice and rebuilding on a switch:
   * the clustering is milliseconds over a layout that is already computed, the
   * extra payload is one integer per node per granularity, and the alternative
   * would put a full projection rebuild behind a display control.
   */
  clusterings: KnowledgeGraphClustering[];
  signature: string;
  modelTag: string;
  /** Width of the EMBEDDINGS this was projected from (384 / 768 / 1024). The
   *  LAYOUT is always three components; see `KnowledgeGraphNode`. */
  dimensions: number;
  /**
   * Each node's genuinely nearest conversations, most similar first, computed in
   * FULL embedding dimensionality.
   *
   * Separate from `edges` on purpose, because the two answer different
   * questions. `edges` is the mesh DRAWN on the map, and it is quantile-pruned
   * to stay readable - an unpruned mesh at this density is a hairball. That
   * pruning is global, so a node's true nearest neighbour can be absent from it
   * entirely, and the detail panel read exactly one neighbour for conversations
   * that genuinely had several. What is drawn is a legibility decision; what the
   * panel lists is a claim about the data, and it must not be filtered by the
   * former.
   */
  nodeNeighbors: ReadonlyArray<ReadonlyArray<{ index: number; similarity: number }>>;

  /**
   * Bytes the conversations occupy: chunk text plus vectors.
   *
   * Computed in the background pass, not on the snapshot read, because the text
   * half is a full scan (~170ms over 52k chunks). It therefore travels with the
   * map and is exactly as fresh as it. The whole index's size, every corpus, is
   * `KnowledgeGraphIndexSummary.storageBytes`.
   */
  storageBytes: number;
  builtAt: string;
}

/** A corpus of the memory index, as the Index panel lists it. */
export type KnowledgeGraphIndexCorpus = 'conversation' | 'task' | 'change' | 'commit' | 'code' | 'command_terminal';

/** What one corpus holds. */
export interface KnowledgeGraphIndexCorpusSummary {
  corpus: KnowledgeGraphIndexCorpus;
  /** Conversations, task records, sessions with changes, commits on the
   *  default branch, or source files: the corpus's documents. */
  documents: number;
  chunks: number;
  /** Chunks with a vector; `chunks` minus these are still to be embedded. */
  embeddedChunks: number;
  /** False for a corpus kept as text only (session changes, commits), which is
   *  never embedded and so has no embedded share to show. */
  embeds: boolean;
}

/**
 * What the index holds, every corpus, and its task summaries: one project's, or
 * several summed (`sumIndexCounts` in `shared/retrieval/index-summary.ts`). The Settings
 * card sums these; the map's Index panel sums `KnowledgeGraphIndexSummary`,
 * which adds the size on disk.
 */
export interface KnowledgeGraphIndexCounts {
  /** One entry per corpus the store knows, in `INDEX_CORPORA` order, present
   *  with zeros when nothing of it is indexed yet. */
  corpora: KnowledgeGraphIndexCorpusSummary[];
  /** One project's task summaries, or every summed project's. */
  summaries: KnowledgeGraphSummaryCounts;
}

/**
 * Everything the index holds, every corpus, for the Index panel. The map and
 * its coverage describe conversations; this describes the whole store, so a
 * corpus that is indexed but never drawn (task records, session changes) is
 * still accounted for.
 */
export interface KnowledgeGraphIndexSummary extends KnowledgeGraphIndexCounts {
  /** Bytes every corpus occupies: text plus vectors. */
  storageBytes: number;
}

/**
 * One task a Knowledge Graph question is about, as the map and the chat see it.
 *
 * The same shape serves the related set (what the local search found before the
 * agent ran) and the source rows under an answer (what the agent selected), so
 * a row and a lit node can never disagree about which task they are.
 */
export interface KnowledgeGraphRelatedTask {
  /** The task id, or `conversation:<docKey>` for a conversation with no task. */
  key: string;
  taskId: string | null;
  /** The board ticket, `#561`. Null only for a conversation with no task. */
  displayId: number | null;
  title: string;
  /** 0 to 1: this task's match relative to the question's best. Drives how
   *  brightly the map lights it. A task the answer selected without the search
   *  finding it (a board question) carries 1. */
  strength: number;
  /** The task's conversations inside the map's filters, so the map can light
   *  them and a row can open one. */
  docKeys: string[];
  /** Where a source row opens: the conversation and turn of the passage that
   *  matched best, or null when no passage did (then the newest conversation). */
  passage: { sessionId: string; turnUuid: string | null } | null;
  /**
   * The project the task belongs to. Set on every task of a question asked
   * across projects, so a row opens its conversation in the right project and
   * names it; absent on a single-project answer, where it is the open one.
   */
  projectId?: string;
  projectName?: string;
  /**
   * The ref the answer uses for this task, exactly as written: `#561`, or
   * `mobile#88` for a task outside the open project in a question asked across
   * projects, since ticket numbers repeat between projects. Absent means `#N`.
   */
  ref?: string;
}

/** One earlier turn of a Knowledge Graph chat, as a follow-up carries it. */
export interface KnowledgeGraphAnswerHistoryTurn {
  question: string;
  answer: string;
  /** Keys of the tasks that turn was about, so "of those" has a referent. */
  taskKeys: string[];
}

/** What a question carries besides its text. */
export interface KnowledgeGraphAnswerContext {
  /** The chat this question belongs to. Keys the agent's MCP URL, so its
   *  searches reach the right chat's trace. */
  chatId?: string;
  /** Earlier turns of the chat, oldest first. */
  history?: KnowledgeGraphAnswerHistoryTurn[];
  /**
   * The conversations inside the map's filters, or null when nothing is
   * filtered. The filters are the scope of a question: retrieval and the task
   * table see only these.
   */
  scopeDocKeys?: string[] | null;
  /**
   * The projects a question is asked across, when the map shows more than one
   * (or one that is not the open project). Absent means the single project the
   * call names. `scopeDocKeys` then spans every one of them.
   */
  projectIds?: string[];
}

/** The chat a Knowledge Graph prewarm starts the answering agent for. */
export interface KnowledgeGraphAnswerPrewarm {
  /** The chat the warm session belongs to; the next question carries the same id. */
  chatId: string;
  /** The project the graph opened on, or null for the open project. */
  projectId: string | null;
}

export type KnowledgeGraphAnswerResult =
  | {
    ok: true;
    /** The agent's prose, with its protocol line removed. Tasks are named in it
     *  by ticket (`#561`), which the chat renders as marks. */
    answer: string;
    /**
     * The tasks the answer is about, in the order to show them: the ones its
     * prose names first, in the order named, then the rest of its selection.
     * Empty when the answer is not about particular tasks.
     */
    rows: KnowledgeGraphRelatedTask[];
    /** What the local search found, strongest first: the set the map lights. */
    related: KnowledgeGraphRelatedTask[];
    /** How many of `related` the agent was handed ("Reading 14 related tasks"). */
    handedCount: number;
    /**
     * What this question cost to ask, in prompt tokens, estimated with the same
     * function the chunker sizes text with.
     */
    promptTokens: number;
    /** Which agent produced it, so the surface can say whose answer this is. */
    agentName: string;
  }
  | {
    ok: false;
    reason: string;
    /**
     * Set when the question could not run because the answering agent or its
     * model has not been chosen yet. The surface takes the user to Settings >
     * Knowledge Graph instead of showing an error, since nothing failed.
     */
    setup?: AnswerSetupGap;
  };

/** What is still missing before the Knowledge Graph can answer. */
export type AnswerSetupGap = 'agent' | 'model';

/**
 * One step of an answer in flight.
 *
 * - `set`: the related work, pushed the moment the local search returns and
 *   before the agent starts, so the map lights while the agent is still
 *   booting.
 * - `search`: the agent searched again; `query` is what it asked, and `docKeys`
 *   the conversations that came back, which the map rings.
 * - `text`: the agent writing.
 * - `tool`: the agent reaching for a tool, for a CLI whose stream says so.
 * - `done`: the stream is over, whether the answer succeeded or threw.
 *
 * Structural parsing (the refs and the selection) waits for the whole answer
 * and never runs on these.
 */
export type KnowledgeGraphAnswerStreamEvent =
  | { kind: 'set'; related: KnowledgeGraphRelatedTask[]; handedCount: number }
  | { kind: 'search'; query: string; docKeys: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string }
  | { kind: 'done' };

/** A stream event as pushed, tagged with the question it belongs to. */
export type KnowledgeGraphAnswerStreamPush = KnowledgeGraphAnswerStreamEvent & { requestId: string };

/** One project as the Knowledge Graph's Projects picker lists it. */
export interface KnowledgeGraphProjectSummary {
  id: string;
  name: string;
  /** Indexed conversations, which is what its map draws. 0 means there is
   *  nothing to draw, and the picker lists it as not indexed. */
  conversations: number;
  /** Indexed task records (tasks and backlog items), searched but never drawn. */
  taskRecords: number;
  /** When its index last took in a conversation, epoch ms, so the picker can
   *  list projects by recent work. Null when nothing is indexed. */
  lastActivityMs: number | null;
}

/**
 * How far a project's first map has got, for the building card's progress row.
 * One percent across the pass: reading each conversation's vectors is most of
 * it, then placing them and naming the regions (`buildPercent` in
 * `graph-service.ts`). Pushed on `onGraphBuildProgress` while it runs.
 */
export interface KnowledgeGraphBuildProgress {
  /** Identifies the pass, unique across retrieval worker restarts, so a reader
   *  holding an older pass's figure takes the newer pass's even when lower. */
  pass: number;
  stage: 'reading' | 'placing' | 'naming';
  /** 0 to 99: it never reads 100 while work remains. */
  percent: number;
}

export interface KnowledgeGraphSnapshot {
  projectId: string;
  /** Null until the first projection pass completes. */
  projection: KnowledgeGraphProjection | null;
  coverage: KnowledgeGraphCoverageSummary;
  /** Every corpus the index holds, for the Index panel. */
  index: KnowledgeGraphIndexSummary;
  /** A projection pass is running for this project: the first build, or a
   *  refresh while the old map stays on screen. */
  building: boolean;
  /** The first build's progress while it runs; null otherwise, a refresh
   *  included. */
  buildProgress: KnowledgeGraphBuildProgress | null;
  /** Stale projections are still served: a slightly old map beats a blank one. */
  stale: boolean;
  semanticAvailable: boolean;
  /** Identifies `projection` (its signature and the region names laid over it);
   *  null with no map. The renderer sends it back with its next read, so an
   *  unchanged map is not sent again. */
  projectionKey?: string | null;
}

/**
 * A snapshot as `graphSnapshot` returns it. The map is about 1 MB and an open
 * graph re-reads its snapshot on every push, so main sends the map as JSON, and
 * only when the reader does not already hold it; the renderer store turns this
 * back into a `KnowledgeGraphSnapshot`. `projection` may also come whole (the
 * UI tier's and the web demo's mock), and `null` there means no map yet.
 */
export interface KnowledgeGraphSnapshotWire extends Omit<KnowledgeGraphSnapshot, 'projection'> {
  projection?: KnowledgeGraphProjection | null;
  /** The map as JSON, when the reader's key did not match. */
  projectionJson?: string;
  /** The reader's key still matches: keep the map it holds. */
  projectionUnchanged?: boolean;
}

export interface KnowledgeGraphStatus {
  indexingEnabled: boolean;
  semantic: KnowledgeGraphSemanticState;
  /** Human-readable execution backend the embed worker actually initialized on
   *  (e.g. "DirectML (GPU)", "WebGPU (GPU)", "CPU"), for the settings model card.
   *  Undefined until the worker has embedded at least once this run. */
  activeBackend?: string;
  /** 0..1 while `semantic === 'downloading'`, else undefined. */
  modelProgress?: number;
  /** The selected model + its download state (present once semantic is on). */
  model?: KnowledgeGraphModelStatus;
  /** When `semantic === 'lexical'`, the reason sqlite-vec failed to load (so the
   *  Knowledge Graph tab can explain the degrade), or undefined if it simply is not loaded. */
  vecError?: string;
  /** When `semantic === 'error'` because the embedding worker crashed past its
   *  restart cap: how it stopped (`exited with code <n>` or `failed to start`)
   *  plus the first error line of its stderr (home directory redacted), so the
   *  Knowledge Graph tab can say why. Undefined otherwise. */
  workerError?: string;
  /** True, alongside `semantic === 'error'` and `workerError`, when the embedding
   *  worker could not load its native runtime (`ERR_DLOPEN_FAILED`). It stays off
   *  until Kangentic restarts, so the tab says that rather than that it crashed.
   *  Undefined otherwise. */
  workerLoadFailed?: boolean;
  /** Task summaries summed over every indexed project, for their line in the
   *  Index card. Absent while semantic search is off or there is no index to
   *  read (indexing off, no project registered, or no answer from the retrieval
   *  worker); with none indexed yet it is present with zero counts. */
  summaries?: KnowledgeGraphSummaryStatus;
  /** Source code summed over every indexed project, for its line in the Index
   *  card; the open project's branch size while none holds code. Absent while
   *  there is nothing to say yet. */
  code?: KnowledgeGraphCodeStatus;
  /** The always-indexed sources summed over every indexed project, for their
   *  lines in the Index card. Absent with indexing off, no project registered,
   *  or no answer from the retrieval worker; with none indexed yet it is
   *  present with zero counts. */
  sources?: KnowledgeGraphSourcesStatus;
}

/** What a Rebuild spends: the task summaries it rewrites, in every project. */
export interface KnowledgeGraphRebuildPlan {
  summariesToRewrite: number;
}

/**
 * The sources the index always holds: conversations and task
 * records (searched by meaning too while semantic search is on) and commits
 * (by keyword only). Session changes are not listed: nothing searches them,
 * they only feed the task summaries.
 */
export interface KnowledgeGraphSourcesStatus {
  conversations: KnowledgeGraphSourceStatus;
  tasks: KnowledgeGraphSourceStatus;
  commits: KnowledgeGraphSourceStatus;
}

/** One always-indexed source, as its Index card line reads it. */
export interface KnowledgeGraphSourceStatus {
  /** Documents held: conversations, tasks, commits. The Index panel's count. */
  count: number;
  /**
   * Share of its passages with a vector, 0..100 and rounded down, while some
   * still wait for one. Null when nothing waits: caught up, keyword-only, or
   * semantic search off.
   */
  percent: number | null;
  /** Minutes the waiting passages take at the measured background rate, or
   *  null while nothing waits or before a rate has been measured. */
  minutesLeft: number | null;
}

/**
 * Source code, as the Index card's Source code line reads it.
 *
 * - `estimate`: code is not indexed, and `files` and `passages` are what
 *   switching it on would read: the files counted on the branch, the passages
 *   estimated from their sizes.
 * - `reading`: switched on, and the branch has not been read yet.
 * - `indexing`: passages are still waiting for their vectors.
 * - `ready`: every passage has its vector.
 * - `nothing-committed`: the project has no commit to read (a folder just
 *   given `git init`), or no repository at all. Any branch works otherwise.
 */
export interface KnowledgeGraphCodeStatus {
  state: 'estimate' | 'reading' | 'indexing' | 'ready' | 'nothing-committed';
  files: number;
  passages: number;
  /** Passages with their vector: `passages` when ready, 0 in an estimate. */
  embedded: number;
  /** Minutes the passages without a vector take at this machine's measured
   *  background rate, or null before a rate has been measured this launch. */
  minutesLeft: number | null;
}

/**
 * Task summaries for one project, or for every project summed (`sumSummaryCounts`
 * in `shared/retrieval/index-summary.ts`). The retrieval worker reads the counts; main adds
 * what its summary scheduler is doing. Both Index views sum this one record,
 * so the Settings card and the map's panel cannot disagree.
 */
export interface KnowledgeGraphSummaryCounts {
  /** Summaries written, of the finished tasks (in a Done column) that can have one. */
  written: number;
  finishedTasks: number;
  /** Summaries marked for rewriting and not rewritten yet. */
  awaitingRewrite: number;
  /** The finished tasks' summaries by what wrote them, most first. */
  writtenWith: SummaryChoiceCount[];
  /** Tasks the agent passed over this run of the app; asked again next launch. */
  skipped: number;
  /**
   * What the scheduler is doing: `writing` while a pass runs or is queued,
   * `retrying` while a failed call waits out its backoff. Summed, `writing` wins
   * over `retrying`, which wins over `idle`. Waiting for an agent is not a state
   * here: the renderer reads that setup gap from config, the same rule main applies.
   */
  state: 'idle' | 'writing' | 'retrying';
  /** How long until a failed call is tried again, as of this read. Set only
   *  while `retrying`; main measures it so the renderer never reads a clock. */
  retryInMs: number | null;
  /**
   * What a summary would be written with now: the Knowledge Graph's agent, its model, and
   * the recommended effort main resolves for a summary. Null while summaries are
   * off or wait for a choice. A rewrite rewrites the summaries written any other
   * way.
   */
  choice: SummaryChoice | null;
}

/** Task summaries as the Index card's Task summaries line reads them. */
export interface KnowledgeGraphSummaryStatus extends KnowledgeGraphSummaryCounts {
  /** Minutes the summaries still to write (and to rewrite) take at the current
   *  run's measured rate, or null before a pass of the run has written any. */
  minutesLeft: number | null;
}

/** What wrote a summary: an adapter name, its model id, and the effort level it ran at. */
export interface SummaryChoice {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface SummaryChoiceCount extends SummaryChoice {
  count: number;
}

interface SearchHitBase {
  projectId: string;
  projectName: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

export type SearchHit =
  | (SearchHitBase & {
      kind: 'task';
      taskId: string;
      displayId: number;
      taskTitle: string;
      archived: boolean;
      snippetField: 'title' | 'description';
    })
  | (SearchHitBase & {
      kind: 'backlog';
      backlogId: string;
      backlogTitle: string;
      snippetField: 'title' | 'description';
    })
  | (SearchHitBase & {
      kind: 'session_event';
      taskId: string;
      taskTitle: string;
      sessionId: string;
      agentName: string;
      eventTs: number;
      eventKey: string;
      eventType: string;
    })
  | (SearchHitBase & {
      kind: 'project';
      /** The project's folder as `location` names it: on a remote project, the host's path. */
      projectPath: string;
      location: ValueLocation;
    })
  | (SearchHitBase & {
      kind: 'conversation';
      /** Owning task, or null for a session whose task row was removed. */
      taskId: string | null;
      taskTitle: string;
      /** Kangentic session id (sessions.id); the conversation-viewer anchor. */
      sessionId: string;
      agentName: string;
      /** memory_chunks.id of the matched chunk; step-2 fetch / context expansion key. */
      chunkId: number;
      /** TranscriptEntry uuid the matched chunk starts at; the scroll-to target.
       *  Null when the chunk lost its anchor (older index rows). */
      turnUuid: string | null;
      /** Dominant role of the matched chunk: 'user' | 'assistant' | 'tool_result' | 'system'
       *  | 'mixed'. Drives the result-row badge. */
      turnKind: string;
      /** Epoch ms of the matched turn; scroll-to ts fallback + relative-time display. */
      turnTs: number | null;
      /** Relevance, higher = better. Phase 1: normalized bm25. Phase 2: RRF.
       *  Conversation hits render sorted by this within their group. */
      score: number;
      /** How the hit was produced. Semantic-only hits carry an empty
       *  match range (matchStart === matchEnd) so the row skips the <mark>. */
      matchKind: 'lexical' | 'semantic' | 'hybrid';
      /** True when this session has a live agent right now (sessions.status
       *  running/queued). Selecting the hit then opens the live task terminal
       *  instead of the read-only conversation viewer, and the row badges it as
       *  "Terminal" vs "History". */
      sessionActive: boolean;
      /** How many chunks in this conversation matched. The hit is the best-scoring
       *  one; the row shows "N matches" when this is > 1 (results are collapsed to
       *  one row per conversation). */
      matchCount: number;
    });

export type SearchHitKind = SearchHit['kind'];

// =============================================================================
// Conversation viewer (structured transcripts)
// =============================================================================
// Backing types for the human-facing conversation viewer, which renders the
// structured `TranscriptEntry[]` for a task's ENTIRE lifecycle: every session
// the task has ever accumulated (a model switch, an agent change, an isolated
// swimlane move each spin up a distinct sessions row), stitched into one
// chronological timeline with a `session_boundary` divider between them. This
// is unconditional - not a user setting - so "the conversation for this task"
// always means its full history end to end, regardless of what changed
// mid-task. A session with no task_id (rare - a transient/orphan record) falls
// back to just its own entries, since there is no task to unify across.

export interface TranscriptGetRequest {
  /** Kangentic session id (sessions.id) or the agent-native session id) -
   *  used only to resolve WHICH task to show; every session belonging to that
   *  task is included regardless of which one was passed. */
  sessionId: string;
  /** Interaction-time project id. Read-only, but preferred over the ambient
   *  current project (a conversation hit can target another project). */
  projectId?: string | null;
  /** The `revision` of the last `TranscriptGetResponse` this caller received
   *  for this task. When it matches the task's CURRENT revision, the handler
   *  returns a `TranscriptUnchangedResponse` instead of the full payload,
   *  skipping the multi-MB structured clone on an idle live-poll tick. Omit
   *  on the first fetch for a session (nothing to compare against yet). */
  knownRevision?: number;
}

/**
 * Where a session's transcript was read from: the agent's own file (`live`),
 * Kangentic's structured copy of it once the agent deleted the file
 * (`archive`), the index's text-only chunks (`index`), or nowhere (`none`).
 * For a stitched multi-session view this describes the LATEST session (the
 * one live-polling cares about); earlier sessions may each be 'archive',
 * 'index' or 'none'.
 */
export type TranscriptSource = 'live' | 'archive' | 'index' | 'none';

export type TranscriptUnavailableReason =
  | 'unsupported_agent'
  | 'no_agent_session_id'
  | 'file_missing';

export interface TranscriptGetResponse {
  /** The LATEST contributing session's id (the one live-polling watches). */
  sessionId: string;
  taskId: string | null;
  taskTitle: string;
  /** The LATEST contributing session's agent. A session_boundary divider and
   *  each assistant entry's own agentName (when present) carry the others. */
  agentName: string;
  /** ISO 8601 start of the LATEST contributing session. */
  startedAt: string;
  /** LATEST contributing session's record status. `running`/`queued` mean the
   *  transcript may still grow, so an open viewer live-refreshes; other states
   *  are static. Null when no session was found at all. */
  sessionStatus: SessionRecordStatus | null;
  source: TranscriptSource;
  /** LATEST contributing session's located native history file/db path, or null. */
  sourcePath: string | null;
  /** Every session's entries concatenated oldest-first, with a
   *  `session_boundary` system entry inserted between sessions. A session
   *  with no task (orphan) has exactly one contributing session: itself. */
  entries: TranscriptEntry[];
  /** True when ANY contributing session's content came from the index
   *  fallback (block structure lossy for that stretch). */
  degraded: boolean;
  unavailableReason?: TranscriptUnavailableReason;
  /** Every session that contributed entries, oldest first - lets the viewer's
   *  session picker jump to where each one begins in the unified scroll. */
  sessions: ConversationSessionMeta[];
  /** Bumps only when `entries` actually changed content (see
   *  `resolveTaskTranscript`'s stitch memo). Round-trip this as the next
   *  request's `knownRevision` to get a `TranscriptUnchangedResponse` on an
   *  idle poll instead of the full payload. */
  revision: number;
  /** The agent of the newest session read from Kangentic's archive because its
   *  own file is gone, or null when none was. Drives the viewer's archive banner;
   *  `source` describes only the latest session. Absent from older responses. */
  archivedAgentName?: string | null;
  /** Each contributing conversation's extent, once per agent session id, so the
   *  viewer can size a scrollbar over the whole transcript and page the part the
   *  tail left out. Absent from older responses and the mocks, which leaves
   *  paging off. */
  conversations?: ConversationExtent[];
}

/**
 * One conversation's size and how much of it the tail holds, in the unit of
 * `TranscriptEntryOrigin.position` (bytes for a JSONL transcript).
 */
export interface ConversationExtent {
  /** The agent's own session id (`TranscriptEntryOrigin.conversationId`). */
  conversationId: string;
  /** The whole conversation's size. */
  totalPosition: number;
  /** Where the tail the response carries begins: 0 when it holds everything. */
  tailStartPosition: number;
  /** Whether `transcripts.page` can read this conversation's earlier history. */
  pageable: boolean;
  /** False for an agent whose transcript records no timestamps: its entries are
   *  ordered by position and a drag over it shows no date. */
  hasTimestamps: boolean;
}

/** Which way a history page reads from its cursor. */
export type TranscriptPageDirection = 'before' | 'after' | 'around';

/**
 * A request for one page of a conversation's history (`transcripts.page`):
 * the page ending at `cursor` (`before`), starting at it (`after`), or centred
 * on `position` (`around`). `untilPosition` is the tail's start, so a forward
 * read never reaches the part the tail already holds or a half-written line.
 */
export interface TranscriptPageRequest {
  projectId?: string | null;
  /** The agent's own session id (`ConversationExtent.conversationId`). */
  conversationId: string;
  direction: TranscriptPageDirection;
  cursor?: string;
  position?: number;
  untilPosition?: number;
  /** The token of the pages the caller holds; a mismatch answers `reset`. */
  sourceToken?: string;
  /** The caller's window, so a newer request from it supersedes a queued older one. */
  requestKey?: string;
}

/** One page of a conversation's history. Entries are clamped like the tail's. */
export interface TranscriptHistoryPage {
  conversationId: string;
  /** Identifies the source the cursors belong to; it changes when the file is rewritten. */
  sourceToken: string;
  startCursor: string;
  endCursor: string;
  startPosition: number;
  endPosition: number;
  totalPosition: number;
  reachedStart: boolean;
  reachedEnd: boolean;
  entries: TranscriptEntry[];
}

/** Why a page could not be read. */
export type TranscriptPageUnavailableReason =
  | 'unsupported_agent'
  | 'not_found'
  | 'file_missing'
  | 'read_failed'
  | 'record_too_large'
  | 'worker_unavailable';

export type TranscriptPageResponse =
  | ({ status: 'ok' } & TranscriptHistoryPage)
  /** The source was rewritten or shrank: the caller drops its pages and starts again. */
  | { status: 'reset'; conversationId: string }
  | { status: 'unavailable'; reason: TranscriptPageUnavailableReason }
  /** A newer request from the same window took this one's place in the queue. */
  | { status: 'superseded' }
  /** Too many reads queued: the caller tries again on its next scroll. */
  | { status: 'busy' };

/** Find the page holding one turn, for a search palette hit in unloaded history. */
export interface TranscriptLocateRequest {
  projectId?: string | null;
  /** Any session of the task (Kangentic or agent id). */
  sessionId: string;
  turnUuid: string;
  turnTs?: number | null;
  chunkId?: number | null;
  requestKey?: string;
}

export type TranscriptLocateResponse =
  | { status: 'found'; page: TranscriptHistoryPage }
  /** The turn is in the tail the viewer already holds. */
  | { status: 'in_tail' }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: TranscriptPageUnavailableReason }
  | { status: 'superseded' }
  | { status: 'busy' };

/** A coarse map from position to time over one conversation, for the drag label. */
export interface TranscriptTimelineRequest {
  projectId?: string | null;
  conversationId: string;
  requestKey?: string;
}

export type TranscriptTimelineResponse =
  | { status: 'ok'; conversationId: string; samples: Array<{ position: number; ts: number }> }
  | { status: 'unavailable'; reason: TranscriptPageUnavailableReason }
  | { status: 'superseded' }
  | { status: 'busy' };

/** Returned by `transcripts.get` instead of a full `TranscriptGetResponse`
 *  when the caller's `knownRevision` matches the task's current revision -
 *  nothing has changed, so there is nothing to ship over IPC. */
export interface TranscriptUnchangedResponse {
  unchanged: true;
  revision: number;
}

/**
 * Returned by `transcripts.get` instead of a full `TranscriptGetResponse`
 * when the caller's `knownRevision` is one the reader still holds: only the
 * entries that changed or were added since, by index. Apply it to the entries
 * the caller has at `baseRevision`: keep the first `length`, then replace each
 * upsert's index. Every other field is current, as in a full response.
 */
export interface TranscriptDeltaResponse extends Omit<TranscriptGetResponse, 'entries'> {
  delta: true;
  baseRevision: number;
  /** How many entries the conversation has at `revision`. */
  length: number;
  /** `[index, entry]` for each entry that is new or changed since `baseRevision`. */
  upserts: Array<[number, TranscriptEntry]>;
}

/** The entries a delta describes, applied to those its caller holds. */
export function applyTranscriptDelta(held: TranscriptEntry[], delta: TranscriptDeltaResponse): TranscriptEntry[] {
  const entries = held.slice(0, delta.length);
  for (const [index, entry] of delta.upserts) entries[index] = entry;
  return entries;
}

/**
 * What a transcript entry is deduplicated by. One record can yield several
 * entries under its uuid: a reply and the results of its tool calls (Gemini,
 * OpenCode), or the results of parallel calls in one message (Claude, Qwen,
 * Droid). Keyed by uuid alone, every one after the first was dropped and its
 * tool card showed no result, so a tool result is also named by the call it
 * answers. A resumed session replays its parent's records verbatim, which
 * still yields the same keys and still dedupes.
 */
export function transcriptEntryKey(entry: TranscriptEntry): string {
  return entry.kind === 'tool_result' ? `${entry.uuid}\u0000${entry.toolUseId}` : entry.uuid;
}

/** One selectable session in the conversation viewer's session picker. */
export interface ConversationSessionMeta {
  sessionId: string;
  /** The agent's own session id, when the session has one: the
   *  `TranscriptEntryOrigin.conversationId` its entries carry. */
  agentSessionId?: string | null;
  agentName: string;
  startedAt: string;
  exitedAt: string | null;
  isolatedSwimlaneId: string | null;
  status: SessionRecordStatus;
}


// =============================================================================
// Product diagnostics types
// =============================================================================
// Backing types for the `src/main/diagnostics/` product subsystem and the MCP
// tools that read its output. These ship in all builds.

/**
 * One line of captured console output. Persisted as NDJSON to
 * `<projectRoot>/.kangentic/logs/<YYYY-MM-DD>.log`.
 *
 * `args` is the result of stringifying each `console.*` argument. Errors are
 * captured with name + message + (source-mapped) stack. Plain objects are
 * `JSON.stringify`d with a circular-safe replacer.
 */
export interface LogEntry {
  /** ISO 8601 timestamp. */
  ts: string;
  level: 'error' | 'warn' | 'info' | 'debug' | 'log';
  source: 'main' | 'renderer' | 'preload';
  /** Stringified arguments passed to the `console.*` call. */
  args: string[];
}

/**
 * One captured fatal error. Persisted as a single JSON file at
 * `<projectRoot>/.kangentic/logs/crashes/<ts>.json`. Always written, no toggle.
 */
export interface CrashRecord {
  /** ISO 8601 timestamp. */
  ts: string;
  kind:
    | 'main-uncaught-exception'
    | 'main-unhandled-rejection'
    | 'render-process-gone'
    | 'gpu-process-gone'
    | 'preload-error'
    | 'renderer-window-error'
    | 'renderer-unhandled-rejection';
  /** Process source. For renderer errors this is the webContents id. */
  source: 'main' | 'renderer' | 'preload' | 'gpu';
  message: string;
  /** Source-mapped stack when available. */
  stack: string | null;
  /** Renderer-window URL or main-process module path at the time of error. */
  origin: string | null;
  /** Additional context (e.g. render-process-gone reason+exitCode, plus the
   *  last `HostMemorySample` for a render-process-gone record). */
  context: Record<string, unknown> | null;
  /** Versions captured for bug-report reproducibility. */
  versions: { kangentic: string; electron: string; node: string; chrome: string };
}

/**
 * One reading of main's file descriptor table (`src/main/diagnostics/descriptor-table.ts`):
 * the lowest free descriptor number, `'full'` when the open itself ran out of
 * slots, or null when unknown.
 */
export type DescriptorReading = number | 'full' | null;

/**
 * What one of main's descriptors is, on macOS and Linux, where the table holds
 * sockets, pipes and kernel objects as well as files (Sentry DESKTOP-5W,
 * `readDescriptorKinds` in `src/main/diagnostics/descriptor-table.ts`).
 * `eventfd`, `epoll`, `inotify` and `anon_other` are Linux anonymous inodes;
 * `memfd_shm` is a memfd or a `/dev/shm` file. Windows has no listing.
 */
export type DescriptorKind =
  | 'socket'
  | 'pipe'
  | 'eventfd'
  | 'epoll'
  | 'inotify'
  | 'anon_other'
  | 'memfd_shm'
  | 'file'
  | 'char_device'
  | 'other';

/**
 * Per-process resource usage snapshot. Returned by
 * `kangentic_get_process_metrics`. Wraps `app.getMetrics()` and adds platform
 * + uptime context.
 */
export interface ProcessMetrics {
  ts: string;
  uptimeSec: number;
  platform: NodeJS.Platform;
  arch: string;
  versions: { kangentic: string; electron: string; node: string; chrome: string };
  /** The main process's own `process.memoryUsage()`, in bytes: how much of
   *  its footprint is V8 heap (`heapUsedBytes` of `heapTotalBytes`), Node
   *  external allocations (`externalBytes`, of which `arrayBuffersBytes` are
   *  Buffers and ArrayBuffers), against its resident set (`rssBytes`). The
   *  per-process table below cannot split those apart. */
  main: {
    rssBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
    /** The lowest free slot in main's file descriptor table, a floor on how
     *  many it holds (`src/main/diagnostics/descriptor-table.ts`, Sentry
     *  DESKTOP-59): `now`, read for this snapshot, and the probe's latest
     *  reading and the run's peak, which are null before its first reading.
     *  `'full'` means the open found no free slot; null is unknown. `kinds`
     *  counts the descriptors main holds now by kind, on macOS and Linux; it
     *  is null on Windows and when the listing could not be read. */
    descriptorTable: {
      now: DescriptorReading;
      latest: DescriptorReading;
      peak: DescriptorReading;
      kinds: Record<DescriptorKind, number> | null;
    };
  };
  processes: {
    pid: number;
    type: string;
    name?: string;
    cpu: { percentCPUUsage: number };
    memory: { workingSetSize: number; peakWorkingSetSize: number; privateBytes?: number };
    creationTime?: number;
  }[];
}

/**
 * One IPC traffic record. Persisted as NDJSON to
 * `<projectRoot>/.kangentic/logs/ipc-<YYYY-MM-DD>.jsonl` only when the
 * `developer.recordIpcTraffic` toggle is on. Channels in the
 * known-sensitive allowlist (settings writes, MCP config, auth) appear
 * with `args: { redacted: true, channel }` instead of the real payload.
 *
 * Two directions are recorded: inbound `ipcMain.handle` invocations
 * (renderer -> main) and outbound `webContents.send` pushes (main ->
 * renderer). Inbound entries leave `direction` absent so existing log
 * readers see no change; outbound pushes set `direction: 'out'`.
 */
/**
 * Placeholder substituted for an args/result payload whose serialized form
 * exceeds the recorder's size cap. Keeps each JSONL line small (a single ~1.2MB
 * `task:list-archived` result would otherwise be stringified in full on the main
 * thread) while preserving enough signal to identify the oversized channel.
 */
export interface IpcPayloadTruncated {
  truncated: true;
  /** UTF-16 length of the full serialized payload (-1 when unserializable), or a lower bound when `atLeast` is set. */
  serializedChars: number;
  /**
   * Set when the payload was far over the cap: the recorder counted it without
   * serializing it and stopped at the cap, so `serializedChars` is how far the
   * count got, not the payload's full size.
   */
  atLeast?: true;
  /** First ~2KB of the serialized JSON, enough to identify the payload shape. */
  preview: string;
}

export interface IpcLogEntry {
  ts: string;
  channel: string;
  /**
   * Traffic direction. Absent or `'in'` means an inbound `ipcMain.handle`
   * invocation; `'out'` means a main -> renderer `webContents.send` push.
   */
  direction?: 'in' | 'out';
  /** Captured args array, a redaction placeholder, or an over-cap truncation marker. */
  args: unknown[] | { redacted: true; channel: string } | IpcPayloadTruncated;
  /** Captured result, a redaction placeholder, or an over-cap truncation marker. Omitted on error. */
  result?: unknown | { redacted: true; channel: string } | IpcPayloadTruncated;
  /** Handler round-trip time in ms. Always `0` for outbound pushes (no round trip to measure). */
  durationMs: number;
  /**
   * When set, the handler threw, or (for an outbound push) the push was
   * dropped because the renderer window was destroyed. `result` is omitted.
   */
  error?: { name: string; message: string };
}

/**
 * Per-project worktree summary. Returned by `kangentic_list_worktrees`.
 * Includes the main checkout plus every git worktree. Pure read-only.
 */
export interface WorktreeRecord {
  /** Absolute path to the worktree root, as `location` names it: on a remote project, the host's path. */
  path: string;
  /** Which machine `path` is on. */
  location: ValueLocation;
  /** This computer's empty stand-in for the worktree. Only on a remote project, and absent for a worktree it has none for. */
  localPath?: string;
  /** Currently checked-out branch name, or null for detached HEAD. */
  branch: string | null;
  /**
   * The base branch this worktree's work is based on, and the ref the two
   * counts below are measured against: the task's own base when one was
   * named, else the base it was actually cut from, else the project default.
   * The main checkout gets the project default too, so a Command Terminal on
   * a feature branch reads its distance from the base and not from its own
   * remote. null when no base resolved in the repo (then the counts are
   * upstream-relative) or the project's state was unreadable.
   */
  baseRef: string | null;
  /** True when the working tree has uncommitted modifications. */
  dirty: boolean;
  /**
   * Commits reachable from HEAD but not from `baseRef` (`origin/<baseRef>`,
   * else the local ref), or from the branch's upstream when `baseRef` is
   * null. null when neither exists.
   */
  commitsAhead: number | null;
  /**
   * Commits reachable from `baseRef` but not from HEAD: how far behind the
   * base this tree is. Upstream-relative only when `baseRef` is null, which
   * then says how current the branch is with its OWN remote, a different
   * question. null when neither exists.
   */
  commitsBehind: number | null;
  /** ISO 8601 timestamp of the last commit on the current branch. */
  lastCommitTs: string | null;
  /** True when this is the project's main checkout (not a worktree under .kangentic/). */
  isMainCheckout: boolean;
}

/**
 * One project's worktree set. Top-level shape of `kangentic_list_worktrees`.
 */
export interface ProjectWorktrees {
  projectId: string;
  projectName: string;
  /** The project's folder as `location` names it: on a remote project, the host's path. */
  projectPath: string;
  location: ValueLocation;
  /** This computer's folder for a remote project. Only on a remote project. */
  shellFolder?: string;
  worktrees: WorktreeRecord[];
  /** Why a remote project's host could not list them. An empty `worktrees` with this set says nothing about the host. */
  error?: string;
}


declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
