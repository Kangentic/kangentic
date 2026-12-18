import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { describeOpenCodeStartupFailure, identifyOpenCodeUserSetupFailure } from './startup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import fs from 'node:fs';
import path from 'node:path';
import { OpenCodeDetector } from './detector';
import { OpenCodeCommandBuilder } from './command-builder';
import { OpenCodeSessionHistoryParser, openCodeCredentialCount, openCodeDataHome } from './session-history-parser';
import { createOpenCodeCommandInjectionVerifier } from './command-injection-verifier';
import {
  capOpenCodeRemoteEntries,
  mapOpenCodeRemoteEntries,
  openCodeTranscriptSourcePath,
  parseOpenCodeTranscript,
  readOpenCodeTranscriptPage,
  readOpenCodeTranscriptWindowAtPath,
} from './transcript-parser';
import { migrateOpenCodeProjectData } from './project-relocation';
import { parseOpenCodeStatus } from './status-parser';
import { readOpenCodeToolCountsAtPath, readOpenCodeToolResultTokensAtPath, readOpenCodeTranscriptUsageAtPath } from './transcript-usage';
import { OPENCODE_V1_SUBAGENT_TOOL, OPENCODE_V2_SUBAGENT_TOOL, readOpenCodeSubagentUsageAtPath, statOpenCodeSubagentsAtPath } from './subagent-usage';
import {
  LOAD_MARKER_CLOCK_SLACK_MS,
  LOAD_MARKER_DISTRO_CLOCK_SLACK_MS,
  readPluginLoadEvidence,
  removeHooks as removeOpenCodeHooks,
} from './hook-manager';
import { discoverOpenCodeCapabilities, discoverOpenCodeModels } from './capability-discovery';
import { OpenCodeModelInventoryCache } from './model-inventory-cache';
import { probeOpenCodeServer, fetchOpenCodeSessionMessages } from './remote-client';
import {
  createOpenCodeV2Session,
  fetchOpenCodeV2SessionMessages,
  mapOpenCodeV2Messages,
  probeOpenCodeV2Server,
} from './remote-client-v2';
import { buildSummarizePrompt, titleFromAnswer } from '../../shared/auto-name';
import { startCliCleanup } from '../../shared/cli-print';
import { runCliPrintAnswer, forwardStreamLines, ANSWER_STREAM_OUTPUT_BUDGET } from '../../shared/cli-answer';
import { SharedFolderHolds } from '../../shared/shared-folder-holds';
import { extractOpenCodeAnswer, openCodeAnswerEvents, openCodeSessionId } from './answer-stream';
import { activityPluginRoot, installsActivityPlugin, openCodeKangenticMcpEntry, openCodeModelFromCommand, runsActivityPlugin } from './command-builder';
import { RefusalError } from '../../../../shared/error-reporting/refusal';
import {
  isOpenCodeV2,
  OPENCODE_REMOTE_NEEDS_SERVER_FLAG,
  OPENCODE_VERSION_UNREADABLE,
  openCodeMajorVersion,
  openCodeHasArchivedRun,
  openCodeHasServerFlag,
  openCodeSpawnWiresV2,
  openCodeTakesNewSessionId,
} from './version';
import { mintOpenCodeSessionId } from './session-id';
import { captureDistroOpenCodeSessionId, distroSessionExportArgs, exportDistroOpenCodeSession, forgetDistroOpenCodeVersions, isDistroOpenCodeV2, isSessionId } from './distro-sessions';
import { openCodeExportFrom, openCodeExportToolCounts, openCodeExportToolResultTokens, openCodeExportUsage, readOpenCodeExportFile } from './export-reader';
import { cliPathForTarget, execCliForTarget, hostPathForTarget, parseWslCliPath, placeFromStored, remoteExportPath, resolveCliTarget, targetOfPlace, type CliPlace, type SshCliPlace } from '../../shared/cli-target';
import type { RemoteFileDeclaration } from '../../shared/remote-files';
import { kangenticMcpServer, startRunMcpRelay, type KangenticMcpServer } from '../../shared/kangentic-mcp-server';
import { withAnswerRunDirectory } from '../../shared/answer-run-directory';
import type {
  AgentAdapter,
  AgentInfo, DetectOptions,
  AnswerFromContextOptions,
  SpawnCommandOptions,
  SettingsChangeSpec,
  ParsedTranscript,
  ParsedTranscriptWindow,
  ParsedSubagentUsage,
  SubagentTranscriptSignature,
  SummarizeOptions,
  TranscriptPageReadRequest,
  TranscriptPageReadResult,
} from '../../agent-adapter';
import type {
  AgentPermissionEntry,
  PermissionMode,
  AdapterRuntimeStrategy,
  SessionEvent,
  SubmissionContextType,
  SubmissionVerifier,
  AgentCapabilities,
  AgentExecutionServer,
  AgentLiveTelemetryUnsupported,
  RemoteProgramRunner,
  RemoteServerStatus,
  RemoteTranscriptSnapshot,
  ResolvedExecutionTarget,
  SessionIdCreation,
  SpawnPluginMajor,
  StoredCliTarget,
  TranscriptEntry,
  TranscriptToolCounts,
  TranscriptUsage,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';
import { effortLevelsForModel } from '../../../../shared/agent/effort-levels';

/** What the transcript readers are asked with: the session, where it ran, and an optional time window. */
interface OpenCodeTranscriptReadInput {
  agentSessionId?: string | null;
  cwd?: string | null;
  sinceMs?: number | null;
  untilMs?: number | null;
  place?: CliPlace | null;
}

// Session-ID regexes hoisted to module scope so they compile once.
// `fromOutput` is invoked on every PTY chunk during the pre-capture
// window (potentially many times per second of TUI startup), so
// keeping these out of the function body avoids per-call regex
// construction.
//
// OpenCode's native session ID format (verified empirically on
// v1.14.25): `ses_<26 alphanumeric>`. The {16,64} bound is
// intentionally loose on the lower end so a future release that
// picks a longer suffix continues to capture, and bounded on the
// upper end so adversarial input cannot exhibit pathological
// backtracking against the alternation.
const NATIVE_SESSION_ID = '(ses_[A-Za-z0-9_-]{16,64})';
const UUID_SESSION_ID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const ID_ALTERNATION = `(?:${NATIVE_SESSION_ID}|${UUID_SESSION_ID})`;
// Match only OpenCode's *announced* session banner: a label (`session id`,
// `session`, `sid`) followed by a REQUIRED `:` or `=` separator and the id.
//
// The separator is the load-bearing part. The PTY scrollback also contains the
// shell command line, which carries the id behind a `--session <id>` / `--resume
// <id>` FLAG: our own resume invocation, and - critically on Windows - a
// PSReadLine command-history autosuggestion echoing a stale `--session <uuid>`
// from a prior run. A flag form is `session` + whitespace + id with NO `:`/`=`,
// so requiring the separator excludes it while still matching the real banner
// `session id: ses_...`. Without this the scanner captured the stale flag id and
// resumed the wrong session (the flaky-capture bug this regex fixes). There is
// deliberately no separate `--session` flag-form matcher: a bare flag in PTY
// output is always a command echo, never the agent announcing its id.
const LABELED_SESSION_ID_REGEX = new RegExp(
  `(?:session(?:[ _-]?id)?|sid)["']?\\s*[:=]\\s*["']?${ID_ALTERNATION}["']?`,
  'i',
);
const ANSI_ESCAPE_REGEX = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** The first line of a probe's text, trimmed and cut short, for a refusal the card shows. */
function firstLineOf(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

/** One host's OpenCode binary: the key its version is kept under. */
function hostVersionKey(place: SshCliPlace): string {
  return `${place.hostId}\u0000${place.linuxCliPath ?? 'opencode'}`;
}

/**
 * An export as a walk reads a file: everything from `startPosition` is one window, whatever the size, in the
 * positions `openCodeExportFrom` gives. A copy that is not here yet is an empty window with no source.
 */
function readExportWindow(filePath: string, startPosition: number): ParsedTranscriptWindow {
  const all = readOpenCodeExportFile(filePath);
  if (all.length === 0) return { entries: [], sourcePath: null, nextByteOffset: startPosition, totalBytes: 0, firstByteOffset: startPosition, endByte: startPosition };
  const { messages, firstPosition, totalPosition } = openCodeExportFrom(all, startPosition);
  return {
    entries: mapOpenCodeRemoteEntries(messages),
    sourcePath: filePath,
    nextByteOffset: Math.max(startPosition, totalPosition),
    totalBytes: totalPosition,
    firstByteOffset: firstPosition,
    endByte: totalPosition,
  };
}

/**
 * The answer run's arguments. OpenCode 1: `--pure` keeps external plugins out
 * of an answer and still loads MCP servers. OpenCode 2 has no `--pure`, and its
 * `run` joins or starts the user's shared background service unless told
 * `--standalone`; that service would never read this run's inline config.
 *
 * On OpenCode 2 an effort is the model's variant, `--model provider/model#variant`
 * (`opencode run --help` at 2.4.5), and from 2.2.6 `--archived` keeps the run's
 * session out of the user's session lists even when the delete after it fails.
 */
export function openCodeAnswerArgs(options: {
  model: string | null | undefined;
  effort?: string | null;
  version: string | null | undefined;
}): string[] {
  const openCode2 = isOpenCodeV2(options.version);
  const model = options.model?.trim();
  // A variant is an id such as `high`; anything else is dropped rather than put
  // in an argument an npm `.cmd` shim hands to cmd.exe.
  const effort = options.effort?.trim();
  const variant = openCode2 && model && effort && /^[\w.-]+$/.test(effort) ? effort : undefined;
  return [
    'run', '--agent', 'plan', '--format', 'json',
    openCode2 ? '--standalone' : '--pure',
    ...(openCodeHasArchivedRun(options.version) ? ['--archived'] : []),
    ...(model ? ['--model', variant ? `${model}#${variant}` : model] : []),
  ];
}

/** `session delete`, which on OpenCode 2 also needs its own private server. */
export function openCodeSessionDeleteArgs(sessionId: string, openCode2: boolean): string[] {
  return ['session', 'delete', sessionId, ...(openCode2 ? ['--standalone'] : [])];
}

/**
 * The answer run's inline config, or null for none. OpenCode 1's built-in
 * `plan` agent refuses edits and shell commands. OpenCode 2's (2.2.5) denies
 * edits but allows shell, so a V2 run adds a deny for both: rules from config
 * land after the agent's own (measured with `debug agents`), so they hold.
 */
export function openCodeAnswerConfig(server: KangenticMcpServer | null, openCode2: boolean): Record<string, unknown> | null {
  const config: Record<string, unknown> = {};
  if (openCode2) {
    config.permissions = [
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'edit', resource: '*', effect: 'deny' },
    ];
  }
  if (server) config.mcp = { kangentic: openCodeKangenticMcpEntry(server) };
  return Object.keys(config).length > 0 ? config : null;
}

/**
 * OpenCode CLI adapter (https://github.com/sst/opencode). OpenCode is a
 * TUI-based AI coding agent installed via `npm i -g opencode-ai`, the
 * curl|sh installer, or platform package managers (brew, scoop, choco,
 * pacman).
 *
 * Capabilities relative to other adapters (verified against the official
 * OpenCode plugin docs at https://opencode.ai/docs/plugins/, April 2026):
 *  - Plugin system fires in TUI mode. Activity detection is hook-driven
 *    (`tool.execute.before/after`, `event` for `session.created` /
 *    `session.idle` / `session.error`), with PTY silence timer as a
 *    belt-and-braces fallback for the gap between idle events.
 *  - Generates its own session IDs. The plugin captures the ID via
 *    `event.properties.info.id` on `session.created`; we also keep the
 *    PTY output regex and filesystem scan as fallbacks for legacy
 *    OpenCode versions that may not deliver the plugin event.
 *  - No merged settings file and no `--mcp-config` CLI flag. OpenCode
 *    reads MCP and provider config from `opencode.json` (project) or
 *    `~/.config/opencode/opencode.json` (global), plus the
 *    `OPENCODE_CONFIG_CONTENT` env var for inline overrides. The
 *    Kangentic MCP entry is injected via `buildEnv()` so the user's
 *    checked-in `opencode.json` is never touched. The activity-stream
 *    plugin is a separate file. OpenCode 1 is given its URL in the same
 *    variable and nothing is copied. OpenCode 2's is copied into the
 *    project-shared `.opencode/plugins/` directory at spawn and kept there
 *    (OpenCode 2 unloads a plugin whose file goes away), and a host over SSH
 *    gets a copy of either, held per session via `hookHolds`.
 *  - No trust dialog. Modes map to `--agent` on a fresh spawn, and Build
 *    (Auto-approve) adds the TUI's own `--auto` (auto-approve what is not
 *    explicitly denied) on a CLI that has it (1.17.12 and later, and
 *    OpenCode 2), on a resume too.
 *  - Remote execution: declares `remoteExecution` so a project can drive a
 *    user-run `opencode serve` instead of spawning locally: OpenCode 1 with
 *    `opencode attach <url> --dir <serverPath>`, OpenCode 2 from 2.2.5 with
 *    `--server <url>` on a session created on the server. See command-builder.ts
 *    (`buildOpenCodeAttachCommand`, `buildOpenCodeServerCommand`) and
 *    remote-client.ts / remote-client-v2.ts for the HTTP side.
 *    Local behavior above is completely unchanged when no project has
 *    opted an OpenCode session into remote mode.
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly name = 'opencode';
  readonly displayName = 'OpenCode';
  // The activity plugin's compaction hook (plugin/).
  readonly reportsCompaction = true;
  readonly sessionType = 'opencode_agent';
  /** The npm package's shim runs its bundled native `opencode.exe`, so one name covers both installs. */
  readonly processNames: readonly string[] = ['opencode'];
  readonly supportsCallerSessionId = false;
  /**
   * Typed. The TUI lists `--session` and `--prompt` side by side, but neither
   * `opencode --help` nor its docs say the prompt runs on a session it
   * continues, so a message is typed in once the resume is ready.
   */
  readonly resumePromptDelivery = 'typed' as const;
  /**
   * OpenCode 2's resumed TUI runs the session's own last model and variant.
   * Measured on 2.4.5 against the stub provider: a session started on the
   * `low` variant, then resumed with a structured `model` naming `high` in
   * `OPENCODE_CONFIG_CONTENT`, sent its next turn at `low`, with no saved
   * ctrl+t preference in the scratch state folder. A restart for a model or
   * effort change would cut the turn and change neither. OpenCode 1 is
   * unmeasured, so it keeps restarting as before.
   *
   * The answer is this computer's detected OpenCode: the restart decision has
   * no session place to read. A task on an SSH host running the other major
   * restarts, or does not, by this computer's major.
   */
  get resumeKeepsSessionModel(): boolean {
    return isOpenCodeV2(this.detector.getCachedVersion());
  }
  // Its plugin hook and labelled banner (`runtime.sessionId`).
  readonly capturesInteractiveSessionId = true;
  // The whole config in `OPENCODE_CONFIG_CONTENT`, the session's own env.
  readonly kangenticMcp = 'per-session' as const;
  // OpenCode's autonomy is expressed through "agents" (Build, Plan,
  // and any custom agents the user defines in opencode.json), cycled
  // at runtime via Tab. We expose those native concepts directly
  // rather than the Claude-shaped 4-mode union, mapping to OpenCode's
  // built-in primary agents:
  //   Plan  -> --agent plan  (built-in: read-only, no edits/bash)
  //   Build -> --agent build (built-in: full tool access)
  // The `mode` field reuses existing PermissionMode enum values for
  // storage compatibility (a swimlane setting set under Claude as
  // 'acceptEdits' continues to mean "Build" under OpenCode), but the
  // user-facing label is OpenCode's vocabulary. Historical values
  // outside this list (`dontAsk`, `auto`) are still handled by
  // mapPermissionModeToAgent for backward compat with mixed-agent projects.
  //   Default -> no --agent (the user's own `default_agent` decides)
  //   Build (Auto-approve) -> --agent build --auto, OpenCode's own flag for
  //     "auto-approve permissions that are not explicitly denied" (1.17.12+
  //     and OpenCode 2; an older CLI gets --agent build alone).
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'plan', label: 'Plan' },
    { mode: 'default', label: 'Default Agent' },
    { mode: 'acceptEdits', label: 'Build' },
    { mode: 'bypassPermissions', label: 'Build (Auto-approve)' },
  ];
  readonly defaultPermission: PermissionMode = 'acceptEdits';
  /** An OpenCode installed in a WSL distro runs there (#286). */
  readonly supportsWslCli = true;
  /** On a remote host over SSH the CLI is `opencode` from the host's own login PATH (#913). */
  readonly remoteCliName = 'opencode';
  // OpenCode's TUI scans a bracketed paste for image paths and attaches a
  // match as an `[Image N]` chip, quoted or not, spaces in the path included.
  // Verified against 1.18.30 with png, jpg and gif; a bmp arrives as
  // `[Pasted ~1 lines]` text instead, which the drop path's PNG normalization
  // covers (webp was not probed and takes the same normalization).
  readonly pastedImageNativeExtensions = ['png', 'jpg', 'jpeg', 'gif'];

  /**
   * A local session's plugin writes `status.json` (`parseOpenCodeStatus`), and
   * the card and context bar show this label only until it names a model.
   * Remote mode installs no plugin, so a remote session has no telemetry:
   * without this it showed "Starting agent..." for the whole session (seen in a
   * preview, back when no session had any).
   */
  get liveTelemetryUnsupported(): AgentLiveTelemetryUnsupported {
    return {
      unavailableLabel: translateText(msg`Telemetry: TUI only`),
      unavailableTitle: translateText(msg`A local OpenCode session reports telemetry once its first turn starts. A remote one never does.\nThe TUI shows the model, context and cost.`),
    };
  }

  private readonly detector = new OpenCodeDetector();
  private readonly commandBuilder = new OpenCodeCommandBuilder();
  // Sessions holding the plugin copy on a host over SSH, per working folder.
  // That copy is one of the host files the session pulls and restores
  // (`remoteFiles`), so it goes when the folder's last session releases.
  //
  // A copy on this machine (OpenCode 2's, in the project root) takes no hold and
  // stays when a session releases. OpenCode 2 watches its plugin files, and a
  // copy deleted under a running session unloads the plugin for the rest of it
  // (measured on 2.0.23 and 2.2.5: every later turn wrote nothing). The copy does
  // nothing in a run without `KANGENTIC_EVENTS_PATH`, which is any OpenCode started
  // outside a Kangentic session.
  // Project delete still removes it (`removeHooks` with no session id).
  private readonly hookHolds = new SharedFolderHolds();

  /** Which major's plugin each built command wired, by `ptySessionId`, until the spawn takes it (`takeSpawnPluginMajor`). */
  private readonly spawnPluginMajor = new Map<string, SpawnPluginMajor>();

  // Keyed by spawn cwd, populated in buildCommand whenever a spawn resolves
  // to remote mode. Lets parseTranscript / locateSessionHistoryFile /
  // sessionId.fromFilesystem branch to the remote server without any
  // AgentAdapter interface change - adapters have no other way to reach
  // Kangentic's AppConfig (see agent-adapters-boundary.md). Known limitation:
  // empty after an app restart, so a remote session's transcript falls back
  // to the (empty) local SQLite lookup until the task is resumed again. The
  // retrieval worker's copy of this adapter is handed main's entries with each
  // index job (`knownTargets` / `adoptTargets`).
  private readonly remoteTargetsByCwd = new Map<string, ResolvedExecutionTarget>();

  // `opencode --version` on each SSH host, by host and binary, read by `ensureTrust` before a spawn.
  // A host's CLI is never detected here, so the builders' choice of OpenCode 1 or 2 flags comes from this.
  private readonly hostVersions = new Map<string, string>();
  /** Why a host's last `opencode --version` gave no version, by the same key, for a remote-mode spawn's refusal. */
  private readonly hostVersionFailures = new Map<string, string>();

  // Remote servers whose last transcript came from the OpenCode 2 message route,
  // by URL. Read only where no CLI was detected (`parseRemoteTranscript`).
  private readonly openCodeV2Servers = new Set<string>();

  /** Declares OpenCode's own dialect of the generic remote-execution capability. */
  readonly remoteExecution = {
    info: {
      urlPlaceholder: 'http://10.0.0.5:4096',
      authKind: 'basic' as const,
      workingDirectoryScope: 'per-invocation' as const,
      remoteModeCaveat:
        'The server is the authority for providers, models, and MCP tools in remote mode. '
        + 'The Kangentic MCP server and the activity-tracking plugin are not available for remote '
        + 'OpenCode sessions - the terminal has no way to push local config into an already-running server. '
        + 'Remote mode needs the same major version on both ends, and OpenCode 2.2.5 or later for OpenCode 2.',
    },
    // The connection test speaks the local CLI's major: OpenCode 1 attaches to an
    // OpenCode 1 server, and OpenCode 2 drives an OpenCode 2 server with
    // `--server`, which an OpenCode 2 before 2.2.5 lacks, so that one says so
    // before it reaches the server.
    probeServer: async (server: AgentExecutionServer): Promise<RemoteServerStatus> => {
      const version = this.detector.getCachedVersion();
      if (!isOpenCodeV2(version)) return probeOpenCodeServer(server);
      if (!openCodeHasServerFlag(version)) return { reachable: false, reason: OPENCODE_REMOTE_NEEDS_SERVER_FLAG };
      return probeOpenCodeV2Server(server);
    },
    knownTargets: (): Array<[string, ResolvedExecutionTarget]> => [...this.remoteTargetsByCwd],
    adoptTargets: (targets: ReadonlyArray<[string, ResolvedExecutionTarget]>): void => {
      // Main's entries are the whole truth: a cwd main cleared (a local
      // respawn) is cleared here too.
      this.remoteTargetsByCwd.clear();
      for (const [cwd, target] of targets) this.remoteTargetsByCwd.set(cwd, target);
    },
  };

  /**
   * What an OpenCode on a remote host has edited on the host (#913): the activity plugin, in the
   * layout of each major (OpenCode 1 reads `.opencode/plugins/*.js`, OpenCode 2 a folder with an
   * `index.js`). Only the one that matches the host's major is ever written, and the other is read
   * and left as it was. MCP rides `OPENCODE_CONFIG_CONTENT` in the environment, so no config file is
   * touched. The plugin holds no secret.
   */
  remoteFiles(): RemoteFileDeclaration {
    return {
      home: [],
      project: ['.opencode/plugins/kangentic-activity.js', '.opencode/plugins/kangentic-activity/index.js'],
    };
  }

  /** See `startup-failure.ts`. */
  identifyUserSetupFailure(finalOutput: string): UserSetupMatch | null {
    return identifyOpenCodeUserSetupFailure(finalOutput);
  }

  /** See `startup-failure.ts`. */
  describeStartupFailure(finalOutput: string, exitCode: number): string | null {
    return describeOpenCodeStartupFailure(finalOutput, exitCode);
  }

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
    forgetDistroOpenCodeVersions();
    this.hostVersions.clear();
    this.hostVersionFailures.clear();
    // The CLI at the path may be another one now, so its list is read again,
    // but kept as the fallback a failed read answers with.
    this.modelInventory.markStale();
  }

  /** The last `opencode models` read, per CLI path (`discoverCapabilities`). */
  private readonly modelInventory = new OpenCodeModelInventoryCache();

  /**
   * The version of the CLI at `cliPath`: the cached detection's, or, when the
   * cache has none, a fresh detection's. A helper run's caller can keep a path
   * across a detection reset that emptied the cache (`automation-agent.ts`'s
   * own path cache), so that path is detected again. The cached answer comes
   * back without waiting a tick. `buildCommand` and `buildEnv` are synchronous
   * and read the cache alone: every spawn path detects just before them.
   */
  private async versionFor(cliPath: string): Promise<string | null> {
    const cached = this.detector.getCachedVersion(cliPath);
    if (cached) return cached;
    const info = await this.detector.detect(cliPath).catch(() => null);
    return info?.version ?? null;
  }

  async ensureTrust(_workingDirectory: string, place?: CliPlace | null): Promise<void> {
    // OpenCode has no trust dialog - no pre-approval needed. See
    // `probeAuth` for the login-state check, which reads
    // ~/.local/share/opencode/auth.json.
    //
    // A host over SSH is never detected from this computer, so its CLI's major is asked here, the one
    // async step that runs before the synchronous `buildCommand` and `buildEnv` pick OpenCode 1 or 2
    // flags and plugin (#913).
    if (place?.kind === 'ssh') await this.probeHostVersion(place);
  }

  /**
   * A new session's id, before launch, on an OpenCode 2 that opens a session
   * under an id it is given (2.2.5 and later, `openCodeTakesNewSessionId`). The
   * id is minted here, as OpenCode mints its own (`session-id.ts`), and runs no
   * CLI; the launch passes it with `--session`, and the TUI makes the session
   * under it at the first prompt. Kangentic then knows the id from the start, so
   * two sessions started in one folder at once can no longer take each other's
   * row from the database poll. OpenCode 1, and an OpenCode 2 before 2.2.5, take
   * no id of Kangentic's: those answer `not_asked`, and the plugin, the banner
   * and the database poll capture the id as before.
   *
   * A remote-mode spawn on OpenCode 2 (`executionTarget`) creates its session
   * on the server instead, in the configured working directory, because the
   * TUI given `--server` would make its own in this computer's folder
   * (`remote-client-v2.ts`). When the server makes none, the id is null and the
   * builder refuses the launch. OpenCode 1's `attach` makes its own session on
   * the server, so it is not asked.
   */
  async createSessionId(
    cliPath: string,
    _workingDirectory: string,
    place?: CliPlace | null,
    executionTarget?: ResolvedExecutionTarget,
  ): Promise<SessionIdCreation> {
    if (place?.kind === 'ssh') await this.probeHostVersion(place);
    const version = place?.kind === 'ssh' ? this.hostVersions.get(hostVersionKey(place)) ?? null : await this.versionFor(cliPath);
    if (executionTarget) {
      if (!openCodeHasServerFlag(version)) return { agentSessionId: null, outcome: 'not_asked' };
      const created = await createOpenCodeV2Session(executionTarget, { directory: executionTarget.workingDirectory });
      return created ? { agentSessionId: created, outcome: 'ok' } : { agentSessionId: null, outcome: 'failed' };
    }
    if (!openCodeTakesNewSessionId(version)) return { agentSessionId: null, outcome: 'not_asked' };
    return { agentSessionId: mintOpenCodeSessionId(), outcome: 'ok' };
  }

  /** `opencode --version` on the host, once per host and binary, kept for the builders. A failure is not kept. */
  private async probeHostVersion(place: SshCliPlace): Promise<void> {
    const key = hostVersionKey(place);
    if (this.hostVersions.has(key)) return;
    try {
      const { stdout } = await execCliForTarget(
        { ...place, linuxCliPath: place.linuxCliPath ?? this.remoteCliName },
        ['--version'],
        { timeout: 15_000, maxBuffer: 64 * 1024 },
      );
      const version = stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /\d+\.\d+/.test(line));
      if (version) {
        this.hostVersions.set(key, version);
        this.hostVersionFailures.delete(key);
      } else {
        this.hostVersionFailures.set(key, 'opencode --version on the host printed no version.');
      }
    } catch (error) {
      // report-ok: a host that gave no version is an expected outcome with its own path: the spawn that
      // asked is wired as OpenCode 2, and a remote-mode one refuses with this line (`unreadableVersionRefusal`).
      const line = firstLineOf(error instanceof Error ? error.message : String(error));
      this.hostVersionFailures.set(key, `opencode --version on the host failed: ${line}`);
      console.warn(`[opencode] Could not read the host's OpenCode version: ${line}`);
    }
  }

  /**
   * The refusal a remote-mode spawn gives when its CLI's version cannot be read, with what the
   * probe saw. Any other spawn is wired as OpenCode 2 instead (`openCodeSpawnWiresV2`).
   */
  private unreadableVersionRefusal(cliVersion: string | null, place: CliPlace | null | undefined): RefusalError {
    const seen = place?.kind === 'ssh'
      ? this.hostVersionFailures.get(hostVersionKey(place)) ?? 'opencode --version on the host gave no answer.'
      : cliVersion
        ? `opencode --version printed: ${firstLineOf(cliVersion)}`
        : 'Run opencode --version to check the install.';
    return new RefusalError(`${OPENCODE_VERSION_UNREADABLE} ${seen}`);
  }

  /**
   * The version the builders choose flags by: the cached detection's, or for a host the one
   * `ensureTrust` read. Null, or one in a shape `version.ts` cannot read, is wired as OpenCode 2.
   */
  private cliVersionFor(agentPath: string, place: CliPlace | null | undefined): string | null {
    return place?.kind === 'ssh'
      ? this.hostVersions.get(hostVersionKey(place)) ?? null
      : this.detector.getCachedVersion(agentPath);
  }

  async probeAuth(cliPath: string): Promise<boolean | null> {
    // `opencode auth login` writes provider credentials to
    // ~/.local/share/opencode/auth.json on every platform (the OpenCode
    // troubleshooting docs spell out the same `.local/share/opencode/`
    // layout for Windows, under %USERPROFILE%, not %APPDATA%). The file
    // is a JSON object keyed by provider id; an empty `{}` or a missing
    // file means no providers are configured and a fresh spawn would
    // die with an auth error. The renderer surfaces this as an amber
    // warning so the user can run `opencode auth login` before moving
    // a task.
    //
    // The human-facing read of the same file is `opencode auth list`
    // (alias `opencode auth ls`); see tests/fixtures/opencode-auth.json
    // for the documented shape used in the regression test.
    //
    // An OpenCode installed in a WSL distro signs in there: its file is under
    // the distro's own `XDG_DATA_HOME`, else the distro's `~/.local/share`.
    const place = await resolveCliTarget(cliPath, true).catch(() => undefined);
    if (place === undefined) return null;
    try {
      const distroDataHome = place?.facts.env.XDG_DATA_HOME?.trim();
      const dataHome = !place
        ? openCodeDataHome()
        : distroDataHome?.startsWith('/') ? hostPathForTarget(distroDataHome, place) : path.join(place.facts.homeUnc, '.local', 'share');
      // OpenCode 2 keeps credentials in its database's `credential` table and
      // imports a V1 `auth.json` into it at start (measured on 2.2.5), so a V2
      // sign-in shows there first. A distro's database is never opened from
      // Windows (`distro-sessions.ts`), so a distro V2 is judged by `auth.json`.
      if (!place && isOpenCodeV2(await this.versionFor(cliPath))) {
        if (openCodeCredentialCount(path.join(dataHome, 'opencode', 'opencode.db')) > 0) return true;
      }
      const authPath = path.join(dataHome, 'opencode', 'auth.json');
      const raw = fs.readFileSync(authPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.keys(parsed as Record<string, unknown>).length > 0;
      }
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return null;
    }
  }

  buildCommand(options: SpawnCommandOptions): string {
    const { agentPath, model, effort, ...rest } = options;
    // Every spawn path runs `detect()` with this path just before, so the
    // version is the one of the CLI this command starts.
    const cliVersion = this.cliVersionFor(agentPath, options.cliTarget);
    // A major that cannot be read is wired as OpenCode 2 (`openCodeSpawnWiresV2`). Remote mode
    // alone still refuses: OpenCode 1 attaches and OpenCode 2 drives a server session, and neither is a safe guess.
    if (options.executionTarget && openCodeMajorVersion(cliVersion) === null) {
      throw this.unreadableVersionRefusal(cliVersion, options.cliTarget);
    }
    const command = this.commandBuilder.buildOpenCodeCommand({
      opencodePath: agentPath,
      model,
      effort,
      cliVersion,
      ...rest,
    });
    // Recorded once the build stands, so a refused build leaves no answer behind.
    if (options.ptySessionId !== undefined) {
      this.spawnPluginMajor.set(options.ptySessionId, runsActivityPlugin(options) ? (openCodeSpawnWiresV2(cliVersion) ? '2' : '1') : 'none');
    }

    if (options.executionTarget) {
      // Remember the resolved server for this cwd so parseTranscript /
      // locateSessionHistoryFile / sessionId.fromFilesystem can branch to it
      // later without needing config access of their own.
      this.remoteTargetsByCwd.set(options.cwd, options.executionTarget);
      return command;
    }

    // Local spawn: clear any remote target a previous remote spawn recorded
    // for this cwd. Without this the entry outlives the mode flip, and
    // `sessionId.fromFilesystem` / `locateSessionHistoryFile` / `parseTranscript`
    // keep branching to a server that no longer backs this session - which
    // disables local session-id capture and can leave `agent_session_id` null,
    // silently breaking resume. The same key also collides when worktrees are
    // disabled (remote and local both use projectPath as cwd).
    this.remoteTargetsByCwd.delete(options.cwd);

    // buildOpenCodeCommand copies the activity plugin when `installsActivityPlugin`
    // says so. Only a host's copy is held, until the folder's last session there
    // releases (see `hookHolds`). Remote mode never runs the plugin, and OpenCode 1
    // here is given its URL (command-builder.ts).
    if (options.cliTarget?.kind === 'ssh' && installsActivityPlugin({ ...options, cliVersion })) {
      this.hookHolds.retain(options.ptySessionId, activityPluginRoot(options));
    }
    return command;
  }

  buildEnv(options: SpawnCommandOptions): Record<string, string> | null {
    const { agentPath, effort, ...rest } = options;
    return this.commandBuilder.buildOpenCodeEnv({
      opencodePath: agentPath,
      cliVersion: this.cliVersionFor(agentPath, options.cliTarget),
      ...rest,
      effort: this.spawnEffort(agentPath, options.model, effort),
    });
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return this.commandBuilder.interpolateTemplate(template, variables);
  }

  /**
   * Runtime strategy: OpenCode exposes activity via its plugin system
   * (`tool.execute.before/after`, `event` with `session.*` types) with
   * a PTY silence-timer fallback for the gap between hook deliveries.
   * Session IDs come from the plugin's `session.created` payload first,
   * with PTY-output regex and a filesystem scan as belt-and-braces
   * fallbacks for legacy OpenCode versions.
   *
   * - Activity: hooks_and_pty. Hooks are authoritative when they fire;
   *   the PTY tracker is suppressed on the first hook event and
   *   re-engages only as a fallback if the plugin stops emitting.
   * - statusFile.parseEvent: decodes the plugin's JSONL output, which
   *   matches the event-bridge schema verbatim (the plugin produces
   *   the same `{ ts, type, tool?, detail?, hookContext? }` shape
   *   that all other adapters use).
   * - sessionId.fromHook: extracts `sessionID` from the
   *   `event.properties.info.id` field captured by the plugin on
   *   `session.created` and stored in `hookContext`.
   * - sessionId.fromOutput: scans every PTY chunk for OpenCode's
   *   announced session banner - a label (`session id`, `session`,
   *   `sid`) plus a REQUIRED `:`/`=` separator plus the id. The native
   *   ID format (verified empirically on v1.14.25) is
   *   `ses_<26 alphanumeric>`, e.g. `ses_2349b5c91ffeKd6qajuUTR4clq`;
   *   canonical UUIDs are also accepted defensively. The separator
   *   requirement deliberately excludes a bare `--session <id>` flag in
   *   the scrollback (our own resume command echo, or a PSReadLine
   *   history autosuggestion on Windows), which would otherwise poison
   *   the capture with a stale id.
   * - sessionId.fromFilesystem: reads the `~/.local/share/opencode/opencode.db`
   *   SQLite database (WAL-friendly readonly handle) and matches a
   *   `session` row whose `directory` is our cwd, as given or as its real
   *   path, and whose `time_created` falls in the spawn window.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    // Its plugin reports the end of a turn as an Idle event.
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
    statusFile: {
      // Each major's plugin rewrites `status.json` whole (model, context,
      // tokens, cost): see `status-parser.ts`.
      parseStatus: parseOpenCodeStatus,
      parseEvent: (line: string): SessionEvent | null => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return null;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
        // The shared plugin passes on facts only Kilo's parser reads (the
        // prompt's `agent`, a question's `questionKey` and `answerKey`);
        // OpenCode's events leave them out, as before the plugin sent them.
        const { agent: _agent, questionKey: _questionKey, answerKey: _answerKey, ...event } = parsed as Record<string, unknown>;
        return event as unknown as SessionEvent;
      },
      isFullRewrite: true,
    },
    sessionId: {
      fromHook(hookContext: string): string | null {
        try {
          const context = JSON.parse(hookContext);
          const sessionID = context.sessionID ?? context.session_id ?? null;
          if (typeof sessionID === 'string' && sessionID.length > 0) {
            return sessionID;
          }
          return null;
        } catch {
          return null;
        }
      },
      fromOutput(data: string): string | null {
        // Strip ANSI before pattern matching - the TUI peppers escape
        // codes between visible characters and would otherwise break
        // a literal match against "session id: <id>".
        const clean = data.replace(ANSI_ESCAPE_REGEX, '');

        const labeled = clean.match(LABELED_SESSION_ID_REGEX);
        if (labeled) return labeled[1] ?? labeled[2] ?? null;

        return null;
      },
      fromFilesystem: (options) => {
        // The local SQLite DB lives on the Kangentic host; a remote spawn's
        // session row lives on the server instead, so this poll would only
        // ever time out. Skip it - fromOutput (the PTY scan above) is the
        // sole capture path for remote sessions.
        if (this.remoteTargetsByCwd.has(options.cwd)) return Promise.resolve(null);
        // A distro OpenCode's row is in the distro's database, which its own
        // `session list` reads (distro-sessions.ts).
        if (options.cliTarget) {
          const target = targetOfPlace(placeFromStored(options.cliTarget));
          // A host's place read back from a session row holds no connection to run `session list`
          // through (`files` is never stored), so there is nothing to ask. Its id arrives by the plugin.
          if (target?.kind === 'ssh' && !target.files) return Promise.resolve(null);
          return target ? captureDistroOpenCodeSessionId({ spawnedAt: options.spawnedAt, cwd: options.cwd, target }) : Promise.resolve(null);
        }
        return OpenCodeSessionHistoryParser.captureSessionIdFromFilesystem({
          spawnedAt: options.spawnedAt,
          cwd: options.cwd,
          getAgentVersion: () => this.detector.getCachedVersion(),
          shouldContinue: options.shouldContinue,
        });
      },
      // This machine's database only: a distro's or a remote server's is not
      // here to look at.
      storeEvidence: (options) => {
        if (options.cliTarget || this.remoteTargetsByCwd.has(options.cwd)) return Promise.resolve('unknown');
        return OpenCodeSessionHistoryParser.storeEvidence({
          cwd: options.cwd,
          spawnedAt: options.spawnedAt,
          claimedSessionIds: options.claimedSessionIds,
        });
      },
      // Both majors make their session at the first prompt: no row in five minutes on 1.18.31
      // (Windows), and on 2.4.3 no row and no `session.created` in 120 s untouched, on Windows and
      // in a WSL distro, then both at the first prompt. A distro's store reads `unknown`, so an
      // untouched Command Terminal there is explained only by this (Sentry DESKTOP-3A on 0.65.0).
      conversationStartsAtFirstPrompt: true,
      // The marker either plugin leaves beside the events file. A host over SSH
      // publishes into its hook folder instead, and remote mode runs no plugin.
      // A distro's plugin writes the same file through `/mnt`, so it is read here.
      hookLoadEvidence: (options) => {
        if (!options.eventsOutputPath || options.cliTarget?.kind === 'ssh' || this.remoteTargetsByCwd.has(options.cwd)) {
          return Promise.resolve('unknown');
        }
        const clockSlackMs = options.cliTarget?.kind === 'wsl' ? LOAD_MARKER_DISTRO_CLOCK_SLACK_MS : LOAD_MARKER_CLOCK_SLACK_MS;
        return readPluginLoadEvidence(options.eventsOutputPath, options.spawnedAt, clockSlackMs);
      },
    },
  };

  /**
   * Release a session's plugin copy, or remove every copy from a folder.
   *
   * With `sessionId`: only a host's copy is removed, from the folder that
   * session held, once that folder's last holder there releases. A copy on this
   * machine stays, because OpenCode 2 unloads a plugin whose file is deleted
   * under a running session (see `hookHolds`). Without it (project delete, once
   * every session is torn down): every hold on `directory` is dropped and every
   * Kangentic copy in it is removed. A session that took no hold in this run
   * removes nothing, a host's session taken back after a restart included: its
   * copy may serve that folder's other sessions, and it does nothing outside a
   * Kangentic session.
   */
  takeSpawnPluginMajor(sessionId: string): SpawnPluginMajor | null {
    const pluginMajor = this.spawnPluginMajor.get(sessionId) ?? null;
    this.spawnPluginMajor.delete(sessionId);
    return pluginMajor;
  }

  removeHooks(directory: string, sessionId?: string): void {
    // A command built and never spawned leaves its answer here: forget it with the session.
    if (sessionId !== undefined) this.spawnPluginMajor.delete(sessionId);
    if (sessionId !== undefined && !this.hookHolds.holds(sessionId)) return;
    const folder = this.hookHolds.release(sessionId, directory);
    // Null while another session on the host still needs the plugin.
    if (folder) removeOpenCodeHooks(folder);
  }

  getSubmissionVerifier(contextType: SubmissionContextType): SubmissionVerifier | null {
    if (contextType === 'command-injection') {
      // MEASURED (64-95ms, flat against a 7.3s turn). The only adapter that
      // queries SQL rather than reading a history file. A REMOTE session has no
      // local row and is therefore reported `failed` however well it was
      // delivered - a known limitation, contained by keeping escalation off.
      // See `canEscalateOnVerificationFailure` below.
      return createOpenCodeCommandInjectionVerifier();
    }
    // 'paste': the OpenCode plugin fires hooks and emits JSONL events, but
    // coordinating hook-based paste confirmation with this is complex; the
    // paste engine's activity and data-floor backstops cover it.
    return null;
  }

  /**
   * Like Codex, OpenCode handles slash input in the TUI and never writes it to
   * the database. Measured: with the leading `/` intact, a `/...` probe produced
   * no user message at all. Absence therefore cannot distinguish "rejected"
   * from "ran client-side", so slash auto_commands are left unverified rather
   * than risking an escalation that restarts a working session.
   */
  canVerifySlashSubmission(): boolean {
    return false;
  }

  /**
   * CONFIRM-ONLY, and this one has a KNOWN wrong answer rather than merely an
   * unproven one. A REMOTE session keeps no local row, so the query finds
   * nothing and the verifier returns false for the whole burst - reporting
   * `failed` on an auto_command that was delivered perfectly well.
   *
   * `locateSessionHistoryFile` guards that case by checking `remoteTargetsByCwd`;
   * `getSubmissionVerifier` cannot, because it receives only a context type -
   * no `cwd` to check the map with. Nor can the verifier signal the difference
   * once it runs: its contract is a boolean, and "cannot observe" and "observed
   * absence" both have to come back false so the caller keeps polling.
   *
   * So escalation stays off here regardless of the 95ms measurement. With it
   * off, a remote session costs one spurious notice; with it on, it would
   * restart a healthy session on every single delivery.
   */
  canEscalateOnVerificationFailure(): boolean {
    return false;
  }

  getExitSequence(): string[] {
    // Verified 2026-04-28 via scripts/probe-opencode-exit.ts: Ctrl+C alone
    // closes OpenCode (PTY exits in ~1s with STATUS_CONTROL_C_EXIT). Neither
    // /exit nor /quit is a recognized slash command - sending them at the
    // input prompt just types the characters into a dying buffer.
    return ['\x03'];
  }

  detectFirstOutput(data: string): boolean {
    // OpenCode is a full-screen TUI like Codex/Claude. The first
    // meaningful frame begins with the cursor-hide ESC sequence as the
    // alternate screen buffer is initialized. This keeps the shell
    // command echo hidden behind the shimmer overlay.
    return data.includes('\x1b[?25l');
  }

  async locateSessionHistoryFile(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<string | null> {
    // Cross-agent handoff degrades for a remote session: there is no local
    // history file to hand off. The PTY-scrollback cleanup path
    // (handoff/transcript-cleanup.ts) is the fallback for these sessions. A
    // distro session's database is the distro's, read only by its own CLI.
    if (this.remoteTargetsByCwd.has(cwd)) return null;
    // A session on a host has its export here, once it has arrived. That file is the conversation's own, so
    // the staleness check, the archive and the message trail have something to read.
    const exported = remoteExportPath(place, this.name, agentSessionId);
    if (exported) return fs.existsSync(exported) ? exported : null;
    if (place) return null;
    return OpenCodeSessionHistoryParser.locate({ agentSessionId, cwd });
  }

  /**
   * How to copy a conversation out of the host's shared database: the CLI's own export, for this major
   * (`RemoteSessionRelay` runs it into a file and tails that). The major is asked once per host and CLI, and
   * a failed answer names no export, so the next tick asks again.
   */
  async remoteTranscriptSnapshot(options: {
    agentSessionId: string;
    cwd: string;
    cliTarget: StoredCliTarget;
    runProgram: RemoteProgramRunner;
  }): Promise<RemoteTranscriptSnapshot | null> {
    const place = placeFromStored(options.cliTarget);
    const localPath = remoteExportPath(place, this.name, options.agentSessionId);
    if (place?.kind !== 'ssh' || !localPath || !isSessionId(options.agentSessionId)) return null;
    const file = place.linuxCliPath ?? this.remoteCliName;
    const openCode2 = await isDistroOpenCodeV2({ ...place, linuxCliPath: file }, async (_target, cliArgs) => {
      const { code, stdout } = await options.runProgram(file, cliArgs);
      if (code !== 0) throw new Error(`${file} ${cliArgs.join(' ')} exited ${String(code)}`);
      return { stdout, stderr: '' };
    }).catch(() => null);
    if (openCode2 === null) return null;
    return {
      file,
      args: distroSessionExportArgs(options.agentSessionId, openCode2),
      cwd: cliPathForTarget(options.cwd, place),
      localPath,
    };
  }

  /**
   * A remote-mode session's transcript, from the server's message API in the
   * local CLI's major: each major's server answers only its own routes. Where
   * no version was detected (the retrieval worker's copy of this adapter), the
   * OpenCode 1 route is asked first and the OpenCode 2 one when it gives
   * nothing, since a server answers the other major's route with its web app.
   * An OpenCode 2 server folds the 2.4 `session_part` rows into each message,
   * so its answer needs no fold here.
   */
  private async parseRemoteTranscript(target: ResolvedExecutionTarget, agentSessionId: string): Promise<ParsedTranscript> {
    const version = this.detector.getCachedVersion();
    // With no version, a server that answered the OpenCode 2 route before is
    // asked that route first, so each index pass does not spend a request on
    // the OpenCode 1 route it cannot answer.
    const askV1First = version === null ? !this.openCodeV2Servers.has(target.url) : !isOpenCodeV2(version);
    if (askV1First) {
      const messages = await fetchOpenCodeSessionMessages(target, agentSessionId);
      if (version !== null || messages.length > 0) {
        return {
          entries: capOpenCodeRemoteEntries(mapOpenCodeRemoteEntries(messages)),
          sourcePath: `${target.url}/session/${agentSessionId}/message`,
        };
      }
    }
    const { messages, complete } = await fetchOpenCodeV2SessionMessages(target, agentSessionId);
    // A server that answered nothing may have been replaced by an OpenCode 1
    // one, so it goes back to being asked the OpenCode 1 route first.
    if (version === null) {
      if (messages.length > 0) this.openCodeV2Servers.add(target.url);
      else this.openCodeV2Servers.delete(target.url);
    }
    const entries = capOpenCodeRemoteEntries(mapOpenCodeV2Messages(messages));
    // Paging stopped before the start, so older messages were never read and
    // their size is unknown. The cap adds its own notice when it cut instead.
    const notice: TranscriptEntry | null = complete || entries.length === 0 || entries[0].kind === 'system'
      ? null
      : {
          kind: 'system',
          subtype: 'truncated',
          uuid: `kangentic-truncated:${agentSessionId}:server`,
          ts: entries[0].ts,
          text: 'Earlier messages of this conversation are not shown. The server was not asked for them.',
        };
    return {
      entries: notice ? [notice, ...entries] : entries,
      sourcePath: `${target.url}/api/session/${agentSessionId}/message`,
    };
  }

  async parseTranscript(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<ParsedTranscript> {
    const target = this.remoteTargetsByCwd.get(cwd);
    if (target) return this.parseRemoteTranscript(target, agentSessionId);
    // A session on a host reads the copy of its export. Nothing on this computer can ask the host from
    // here, and this runs in the retrieval worker, so a copy that has not arrived reads as no transcript yet.
    const exported = remoteExportPath(place, this.name, agentSessionId);
    if (exported) {
      const messages = readOpenCodeExportFile(exported);
      return {
        entries: capOpenCodeRemoteEntries(mapOpenCodeRemoteEntries(messages)),
        sourcePath: messages.length > 0 ? exported : null,
      };
    }
    // A distro session is exported by the distro's own CLI, which gives the
    // same entries the server's message API does. A row from before the CLI's
    // path was kept has nothing to run, and reads as no transcript yet.
    if (place?.kind === 'wsl') {
      const distroTarget = targetOfPlace(place);
      if (!distroTarget) return { entries: [], sourcePath: null };
      const messages = await exportDistroOpenCodeSession(distroTarget, agentSessionId, cwd).catch(() => []);
      return {
        entries: capOpenCodeRemoteEntries(mapOpenCodeRemoteEntries(messages)),
        sourcePath: `${distroTarget.linuxCliPath} export ${agentSessionId} (WSL: ${place.distro})`,
      };
    }
    const { entries, totalPosition } = await parseOpenCodeTranscript(agentSessionId);
    // The shared DB path is always known, so report it even when no entries
    // were found (empty session vs missing DB) - consistent with the
    // file-based adapters and gives the "not found" message a location to cite.
    // The DB is shared by every session, so its file size is not this one's.
    return { entries, sourcePath: openCodeTranscriptSourcePath(), totalPosition };
  }

  /**
   * Lifetime tokens of a local session, summed over its assistant messages in
   * `opencode.db` (`transcript-usage.ts`), or of a host session's export. A
   * remote or distro session has no local row, so it answers null and the caller
   * keeps the live snapshot.
   */
  async transcriptUsage(input: OpenCodeTranscriptReadInput): Promise<TranscriptUsage | null> {
    const exported = remoteExportPath(input.place, this.name, input.agentSessionId);
    if (exported) return openCodeExportUsage(readOpenCodeExportFile(exported));
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeTranscriptUsageAtPath(openCodeTranscriptSourcePath(), sessionId);
  }

  /**
   * Distinct tool calls of a local session by name, within `sinceMs` and
   * `untilMs` when given (`transcript-usage.ts`). Null for a remote or distro
   * session, or one with no tool call.
   */
  async transcriptToolCounts(input: OpenCodeTranscriptReadInput): Promise<TranscriptToolCounts | null> {
    const exported = remoteExportPath(input.place, this.name, input.agentSessionId);
    if (exported) return openCodeExportToolCounts(readOpenCodeExportFile(exported), { sinceMs: input.sinceMs, untilMs: input.untilMs });
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeToolCountsAtPath(openCodeTranscriptSourcePath(), sessionId, { sinceMs: input.sinceMs, untilMs: input.untilMs });
  }

  /**
   * Estimated result tokens per tool of a local session, within `sinceMs` and
   * `untilMs` (`transcript-usage.ts`). Null for a remote or distro session,
   * which has no local row, so the earlier-run fill moves on.
   */
  async transcriptToolResultTokens(input: OpenCodeTranscriptReadInput): Promise<Record<string, number> | null> {
    const exported = remoteExportPath(input.place, this.name, input.agentSessionId);
    if (exported) return openCodeExportToolResultTokens(readOpenCodeExportFile(exported), { sinceMs: input.sinceMs, untilMs: input.untilMs });
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeToolResultTokensAtPath(openCodeTranscriptSourcePath(), sessionId, { sinceMs: input.sinceMs, untilMs: input.untilMs });
  }

  /**
   * Both tool reads above keep to `sinceMs` and `untilMs` by the stored rows'
   * `time_created`, so a resumed session's runs, which OpenCode keeps in one
   * session, are read apart.
   */
  readonly scopesTranscriptReadsByTime = true;

  /**
   * The tools that run a subagent, by the names their calls carry in a
   * transcript: OpenCode 1's `task` and OpenCode 2's `subagent` (2.4.5, which
   * offers no `task`). Both, not one picked by version: the indexer reads this
   * in the retrieval worker, which never detects the CLI, and a database holds
   * sessions of both majors.
   */
  readonly subagentSpawnToolName = [OPENCODE_V1_SUBAGENT_TOOL, OPENCODE_V2_SUBAGENT_TOOL] as const;

  /**
   * A staleness signature over a local session's subagent sessions
   * (`subagent-usage.ts`): their count, stored size and newest update.
   */
  statSubagentTranscripts(agentSessionId: string, cwd: string, place?: CliPlace | null): SubagentTranscriptSignature | null {
    if (!this.localSessionId({ agentSessionId, cwd, place })) return null;
    return statOpenCodeSubagentsAtPath(openCodeTranscriptSourcePath(), agentSessionId);
  }

  /** Each subagent answer's tokens, from the session's child sessions (`subagent-usage.ts`). */
  async parseSubagentUsage(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<ParsedSubagentUsage> {
    const sourcePath = openCodeTranscriptSourcePath();
    if (!this.localSessionId({ agentSessionId, cwd, place })) {
      return { directoryPresent: false, complete: true, sourcePath, turns: [], spawnLinks: [] };
    }
    return readOpenCodeSubagentUsageAtPath(sourcePath, agentSessionId);
  }

  /**
   * One window of a local session for the conversation indexer, in the
   * transcript reader's position unit (`readOpenCodeTranscriptWindowAtPath`).
   * A remote or distro session has no local database to walk, so it reads as
   * empty. A host session's export is one document, so what lies past `startByte`
   * is one window, in positions that hold across exports (`openCodeExportFrom`).
   */
  async parseTranscriptWindow(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    maxBytes: number,
    _attributedMessageIds?: Set<string>,
    place?: CliPlace | null,
  ): Promise<ParsedTranscriptWindow> {
    const exported = remoteExportPath(place, this.name, agentSessionId);
    if (exported) return readExportWindow(exported, startByte);
    const sourcePath = openCodeTranscriptSourcePath();
    if (!this.localSessionId({ agentSessionId, cwd, place })) {
      return { entries: [], sourcePath: null, nextByteOffset: startByte, totalBytes: 0, firstByteOffset: startByte, endByte: startByte };
    }
    return { ...readOpenCodeTranscriptWindowAtPath(sourcePath, agentSessionId, startByte, maxBytes), sourcePath };
  }

  /**
   * The id of a session whose history is in this machine's `opencode.db`, or
   * null for one with no id, a remote one, or one in a distro.
   */
  private localSessionId(input: OpenCodeTranscriptReadInput): string | null {
    if (!input.agentSessionId || input.place) return null;
    if (input.cwd && this.remoteTargetsByCwd.has(input.cwd)) return null;
    return input.agentSessionId;
  }

  /** One page of a local session's history for the Conversation viewer; a remote one does not page. */
  async readTranscriptPage(agentSessionId: string, cwd: string, request: TranscriptPageReadRequest, place?: CliPlace | null): Promise<TranscriptPageReadResult> {
    // An export is the whole session, so a distro one does not page either.
    if (this.remoteTargetsByCwd.has(cwd) || place) return { status: 'unavailable', reason: 'unsupported_agent' };
    return readOpenCodeTranscriptPage(openCodeTranscriptSourcePath(), agentSessionId, request);
  }

  /**
   * The model override flag and the models OpenCode lists with its own names:
   * `opencode models --verbose` on OpenCode 1 (`parseOpenCodeModels`), and on
   * OpenCode 2 `opencode models --standalone` with the catalog the plugin reads,
   * which also gives each model's reasoning variants (`effortLevelsByModel`).
   * The list is kept per CLI path, and an unforced call answers with the list
   * it has while the read runs (`OpenCodeModelInventoryCache`). A forced call
   * (an opening dropdown, which re-detects every CLI first) waits for a fresh read.
   */
  async discoverCapabilities(cliPath: string, forceRefresh = false): Promise<AgentCapabilities> {
    const version = await this.versionFor(cliPath);
    const capabilities = await discoverOpenCodeCapabilities(cliPath, version);
    if (!capabilities.supportsModelOverride) return capabilities;
    const inventory = await this.modelInventory.inventoryFor(cliPath, forceRefresh, () => discoverOpenCodeModels(cliPath, version));
    if (!inventory) return capabilities;
    return {
      ...capabilities,
      models: inventory.models,
      modelDisplayNames: inventory.displayNames,
      ...(inventory.effortLevelsByModel ? { effortLevelsByModel: inventory.effortLevelsByModel } : {}),
    };
  }

  /**
   * An agent inventory built from an unforced discovery holds no models until
   * the read it started lands. The agent list drops its inventories then, so
   * the next reader (MCP effort validation, the workflow agent, the next build
   * the probe store keeps) gets the models and variants.
   */
  onCapabilitiesChanged(listener: () => void): void {
    this.modelInventory.onChanged(listener);
  }

  /**
   * The reasoning variants OpenCode 2's catalog listed for `model`, from the
   * last `opencode models` read of `cliPath`: empty when the model has none,
   * null when no list with a catalog has been read for this CLI.
   */
  private modelVariants(cliPath: string, model: string): string[] | null {
    const byModel = this.modelInventory.inventoryOf(cliPath)?.effortLevelsByModel;
    if (!byModel) return null;
    return effortLevelsForModel({ effortLevels: [], effortLevelsByModel: byModel }, model);
  }

  /**
   * The effort a spawn passes: dropped when the last catalog read says the
   * model has no such variant (a column's level kept after its model changed).
   * With no read yet it is passed, and OpenCode's TUI itself drops a variant the
   * model lacks (`preferredSelection` in `packages/tui/src/context/local.tsx` at
   * v2.4.5), so it never reaches a request.
   */
  private spawnEffort(cliPath: string, model: string | undefined, effort: string | undefined): string | undefined {
    if (!effort || !model) return undefined;
    const variants = this.modelVariants(cliPath, model.trim());
    return variants === null || variants.includes(effort) ? effort : undefined;
  }

  /**
   * The model a V1 command names with `--model provider/model`, labelled with
   * the name `opencode models` gave it when the list has been read, else the
   * id. An OpenCode 2 spawn names its model in `OPENCODE_CONFIG_CONTENT`, not
   * on the command, so it gives null and the card waits for telemetry.
   */
  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    const id = openCodeModelFromCommand(command);
    if (!id) return null;
    return { id, displayName: this.modelDisplayName(id) ?? id };
  }

  /** The CLI's own name for a model id, from the last `opencode models` read. */
  modelDisplayName(modelId: string): string | null {
    return this.modelInventory.displayName(modelId);
  }

  /**
   * OpenCode's file-writing tools and the input field naming the file: `edit`
   * and `write` both take `filePath` (`packages/opencode/src/tool/edit.ts` and
   * `write.ts` at v1.18.31; opencode.ai/docs/tools). `apply_patch` carries its
   * paths inside `patchText`, so it has no path field to name.
   */
  readonly fileChangeTools = [
    { tool: 'edit', pathField: 'filePath' },
    { tool: 'write', pathField: 'filePath' },
  ] as const;

  getInjectionSequence(_spec: SettingsChangeSpec): string[] {
    // OpenCode does not support live `/model` or `/effort` slash commands.
    // Model changes require respawn (handled by task-move.ts fallback).
    return [];
  }

  /**
   * A title on the answer run: the read-only `plan` agent, no external
   * plugins, and the session deleted after. The plain `opencode run` this
   * replaced could edit and run commands, and kept every title in the global
   * session list. Measured on the title prompt in an empty folder: a clean
   * title in 7.1 s.
   */
  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    return titleFromAnswer(await this.answerFromContext(buildSummarizePrompt(prompt), cliPath, cwd, options?.model, {
      runDirectory: options?.runDirectory,
      onUsage: options?.onUsage,
      effort: options?.effort,
    }));
  }

  /**
   * `effort` is true for both majors, and the levels decide: a run passes one
   * only when discovery lists it for the run's model (`effortLevelsForModel`),
   * which OpenCode 2's catalog does per model and OpenCode 1 never does.
   */
  readonly answerCapabilities = { streaming: true, search: true, model: true, effort: true };

  /**
   * Answer a question from retrieved conversation passages (Knowledge Graph Ask).
   *
   * OpenCode 1's built-in `plan` agent is read-only: no edits, no bash (the
   * probe's file write and shell command were both refused). OpenCode 2's
   * allows shell, so its run denies both in config (`openCodeAnswerConfig`).
   * The prompt is piped (both majors read it from stdin), and a
   * 61,584-character prompt answered from its middle row.
   *
   * No `-q`: with it the shipped call returned nothing at all. The spinner it
   * was meant to hide goes to stderr, so stdout is the answer either way.
   *
   * STREAMING is `--format json`, whose events carry each text part whole as
   * its step ends (`answer-stream.ts`): by step, not by token, but the
   * narration, the search and the answer each land as they happen.
   *
   * SEARCH is our server added through `OPENCODE_CONFIG_CONTENT`, which
   * OpenCode merges over the user's config for this process only, so nothing
   * is written anywhere. The plan agent called it without asking (measured on
   * 1.18.31: 12 hits). The flags per major are in `openCodeAnswerArgs`; V2's
   * `run --format json` events have V1's shape (measured on 2.2.5).
   *
   * The session each run leaves in OpenCode's database is deleted afterwards
   * (`opencode session delete`): the answer home is not a git repository, so
   * its sessions would otherwise pile up in the user's global session list.
   *
   * The prompt, its rules and the retrieval budget are all built upstream and
   * handed over whole; this only decides the CLI's flags.
   */
  async answerFromContext(
    prompt: string,
    cliPath: string,
    cwd: string,
    model?: string | null,
    options?: AnswerFromContextOptions,
  ): Promise<string> {
    const retrieval = options?.retrieval;
    const onEvent = options?.onEvent;
    // An OpenCode installed in a WSL distro answers there, and its session is
    // deleted there. Only a WSL path waits for its distro's facts: any other
    // starts its run in this tick, as before.
    const cliTarget = parseWslCliPath(cliPath) ? await resolveCliTarget(cliPath, true) : null;
    // Its search bridge writes into the run's directory, which must be the
    // run's own: in the shared answer home two runs would share one relay folder.
    if (retrieval && cliTarget && !options?.runDirectory) {
      return withAnswerRunDirectory((runDirectory) => this.answerFromContext(prompt, cliPath, cwd, model, { ...options, runDirectory }));
    }
    const server = retrieval
      ? kangenticMcpServer({ url: retrieval.url, token: retrieval.token, place: cliTarget, directory: options?.runDirectory ?? cwd })
      : null;
    // The cached version is read here without an await, so the run starts in
    // this tick as before; only a cache miss waits on a detection (`versionFor`).
    const version = this.detector.getCachedVersion(cliPath) ?? await this.versionFor(cliPath);
    const openCode2 = isOpenCodeV2(version);
    const inlineConfig = openCodeAnswerConfig(server, openCode2);
    const stopRelay = startRunMcpRelay(options?.runDirectory ?? cwd, server);
    let sessionId: string | null = null;
    try {
      return await runCliPrintAnswer({
        cliPath,
        cliTarget,
        // The model flag is OMITTED when none is chosen: passing an
        // empty value is an error.
        args: openCodeAnswerArgs({ model, effort: options?.effort, version }),
        prompt,
        cwd,
        extractRaw: extractOpenCodeAnswer,
        outputBudget: ANSWER_STREAM_OUTPUT_BUDGET,
        onChunk: forwardStreamLines((line) => {
          sessionId ??= openCodeSessionId(line);
          if (onEvent) for (const event of openCodeAnswerEvents(line)) onEvent(event);
        }),
        ...(inlineConfig ? { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(inlineConfig) } } : {}),
      });
    } finally {
      stopRelay();
      // After the answer, not before it: the delete is its own process, and
      // the reader is not kept waiting on it. The id is read from the CLI's
      // output, so it goes on the command line only in the shape an id has.
      // It is not the chat's run, so the chat ending right after the answer
      // cannot stop it (`startCliCleanup`).
      if (sessionId && /^[\w-]+$/.test(sessionId)) {
        startCliCleanup(cliPath, openCodeSessionDeleteArgs(sessionId, openCode2), cwd, undefined, cliTarget);
      }
    }
  }

  /**
   * OpenCode stores sessions in a global SQLite DB
   * (~/.local/share/opencode/opencode.db) with absolute directory columns.
   * Rewrite the path prefix in those columns so the per-directory session
   * filter keeps matching after a relocation. Best-effort and non-destructive;
   * see migrateOpenCodeProjectData.
   */
  async onProjectRelocated(oldPath: string, newPath: string): Promise<void> {
    await migrateOpenCodeProjectData(oldPath, newPath);
  }
}
