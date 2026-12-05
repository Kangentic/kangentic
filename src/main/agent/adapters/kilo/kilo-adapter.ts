import fs from 'node:fs';
import { KiloDetector } from './detector';
import { buildKiloCommand, buildKiloEnv, KILO_KANGENTIC_TOOL_ALLOW, kiloModelFromCommand } from './command-builder';
import { createKiloServerSession, kiloServerTarget, probeKiloServer } from './remote-client';
import { kiloAuthPath, kiloDbPath } from './paths';
import { OpenCodeSessionHistoryParser, openCodeSessionRowPresence, type OpenCodeSessionStore } from '../opencode/session-history-parser';
import {
  capOpenCodeRemoteEntries,
  mapOpenCodeRemoteEntries,
  readOpenCodeTailAtPath,
  readOpenCodeTranscriptPage,
  readOpenCodeTranscriptWindowAtPath,
} from '../opencode/transcript-parser';
import { fetchOpenCodeSessionMessages } from '../opencode/remote-client';
import { migrateOpenCodeProjectData } from '../opencode/project-relocation';
import { parseOpenCodeStatus } from '../opencode/status-parser';
import { readOpenCodeToolCountsAtPath, readOpenCodeToolResultTokensAtPath, readOpenCodeTranscriptUsageAtPath } from '../opencode/transcript-usage';
import { OPENCODE_V1_SUBAGENT_TOOL, readOpenCodeSubagentUsageAtPath, statOpenCodeSubagentsAtPath } from '../opencode/subagent-usage';
import { LOAD_MARKER_CLOCK_SLACK_MS, readPluginLoadEvidence } from '../opencode/hook-manager';
import { discoverOpenCodeCapabilities, discoverOpenCodeModels, type OpenCodeModelInventory } from '../opencode/capability-discovery';
import { extractOpenCodeAnswer, openCodeAnswerEvents, openCodeSessionId } from '../opencode/answer-stream';
import { openCodeKangenticMcpEntry } from '../opencode/command-builder';
import { buildSummarizePrompt, titleFromAnswer } from '../../shared/auto-name';
import { outsideChatRuns, spawnCli } from '../../shared/cli-print';
import { runCliPrintAnswer, forwardStreamLines, ANSWER_STREAM_OUTPUT_BUDGET } from '../../shared/cli-answer';
import { interpolateTemplate } from '../../shared/template-utils';
import { kangenticMcpServer, startRunMcpRelay, type KangenticMcpServer } from '../../shared/kangentic-mcp-server';
import { KILO_MEASURED_VERSION } from './version';
import { parseKiloEvent, parseKiloSessionStart } from './event-parser';
import { describeKiloStartupFailure, kiloNamesMissingConversation } from './startup-failure';
import type { CliPlace } from '../../shared/cli-target';
import type {
  AgentAdapter,
  AgentInfo, DetectOptions,
  AnswerFromContextOptions,
  FreshLaunch,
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
  SubmissionContextType,
  SubmissionVerifier,
  AgentCapabilities,
  AgentExecutionServer,
  AgentLiveTelemetryUnsupported,
  ExitSequenceStep,
  RemoteServerStatus,
  ResolvedExecutionTarget,
  SessionIdCreation,
  TranscriptToolCounts,
  TranscriptUsage,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';

/** What the transcript readers are asked with: the session, where it ran, and an optional time window. */
interface KiloTranscriptReadInput {
  agentSessionId?: string | null;
  cwd?: string | null;
  sinceMs?: number | null;
  untilMs?: number | null;
  place?: CliPlace | null;
}

/** Kilo's database, as the OpenCode 1 readers and their schema check are handed it. Resolved at each call. */
function kiloStore(): OpenCodeSessionStore {
  return { dbPath: kiloDbPath(), logTag: 'kilo', verifiedAgainst: `Kilo CLI ${KILO_MEASURED_VERSION}` };
}

/**
 * The answer run's arguments: the read-only Plan agent, JSON events, and
 * `--pure`, which keeps the user's plugins out and still loads MCP servers
 * (measured on 7.8.40). The model flag is left out when none is chosen.
 */
export function kiloAnswerArgs(model: string | null | undefined): string[] {
  const chosen = model?.trim();
  return ['run', '--agent', 'plan', '--format', 'json', '--pure', ...(chosen ? ['--model', chosen] : [])];
}

/**
 * The answer run's env: its own server (`KILO_NO_DAEMON`), and with a search
 * server, that server plus the Plan agent's allow for its tools, which Kilo
 * would otherwise ask about (`buildKiloEnv`).
 */
export function kiloAnswerEnv(server: KangenticMcpServer | null): Record<string, string> {
  const env: Record<string, string> = { KILO_NO_DAEMON: '1' };
  if (server) {
    env.KILO_CONFIG_CONTENT = JSON.stringify({ mcp: { kangentic: openCodeKangenticMcpEntry(server) }, agent: KILO_KANGENTIC_TOOL_ALLOW });
  }
  return env;
}

/**
 * Kilo CLI adapter (`kilo`, npm `@kilocode/cli`, https://kilo.ai/docs/cli).
 *
 * The Kilo CLI is a fork of OpenCode 1 under Kilo's names: 7.8.40 is built on
 * OpenCode 1.18.26. It keeps OpenCode 1's TUI flags, plugin contract, HTTP
 * server and SQLite tables, so this adapter reuses OpenCode 1's readers and
 * plugin, handed Kilo's database (`kilo.db`) and Kilo's environment variables
 * (`KILO_*`). It is not a subclass of `OpenCodeAdapter`, whose branches key on
 * OpenCode's version numbers: Kilo's 7.x would read as OpenCode 2 there.
 *
 *  - Activity: the packaged OpenCode 1 plugin, named by file URL in
 *    `KILO_CONFIG_CONTENT`, with the PTY silence timer as the fallback.
 *  - Session id: the plugin's `session.created`, then a poll of `kilo.db`.
 *  - Modes map to `--agent plan|code`, and Code (Auto-approve) adds `--auto`.
 *  - Remote execution: a user-run `kilo serve`. The session is made on the
 *    server with its first prompt, then `kilo attach` opens it
 *    (`remote-client.ts`).
 *  - This computer only: no WSL distro and no SSH host.
 */
export class KiloAdapter implements AgentAdapter {
  readonly name = 'kilo';
  readonly displayName = 'Kilo CLI';
  readonly sessionType = 'kilo_agent';
  /** npm's shim runs `node bin/kilo`, which runs the bundled native `kilo.exe`. */
  readonly processNames: readonly string[] = ['kilo'];
  readonly supportsCallerSessionId = false;
  /**
   * Typed. Measured on 7.8.40: `--session <id>` with no prompt opened the
   * session, and a line typed once the alt screen was up ran as its next turn.
   */
  readonly resumePromptDelivery = 'typed' as const;
  // Its plugin hook (`runtime.sessionId`).
  readonly capturesInteractiveSessionId = true;
  // The whole config in `KILO_CONFIG_CONTENT`, the session's own env.
  readonly kangenticMcp = 'per-session' as const;
  // Kilo's primary agents, cycled with Tab in the TUI:
  //   Plan -> --agent plan (read-only)
  //   Default Agent -> no flag (the user's `default_agent`, else Code)
  //   Code -> --agent code (full access; Kilo maps OpenCode's `build` to it)
  //   Code (Auto-approve) -> --agent code --auto, the TUI's own flag for
  //     "auto-approve permissions that are not explicitly denied"
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'plan', label: 'Plan' },
    { mode: 'default', label: 'Default Agent' },
    { mode: 'acceptEdits', label: 'Code' },
    { mode: 'bypassPermissions', label: 'Code (Auto-approve)' },
  ];
  readonly defaultPermission: PermissionMode = 'acceptEdits';
  // Probed on 7.8.40 (Windows, interactive `--session` in a PTY, the session
  // row's and each message's `agent` in kilo.db): a resume with no `--agent`
  // ran its next turn in the agent the session last used (a Plan session
  // stayed Plan), so a resume in the column the session was paused in may
  // leave the flag off (`keepsSessionPermissionMode`).
  readonly restoresPermissionModeOnResume = true;
  // The same probe: a Plan session resumed with `--agent code` ran its next
  // turn as Code, and a Code session resumed with `--agent plan` ran as Plan,
  // Kilo noting "The active agent has changed" to the model. The session
  // reports plan mode on each prompt (`parseKiloEvent`), so a move across the
  // plan boundary restarts it in the destination's agent. A `default` column
  // names no agent and is never judged (`resolvePlanBoundary`).
  readonly statedPermissionModeWinsOnResume = true;
  // `--agent ask`, Kilo's own read-only agent, locked in `KILO_CONFIG_CONTENT`
  // against a user's `agent.ask.permission` reopening it (measured on 7.8.40,
  // `KILO_READ_ONLY_ASK_PERMISSION` in command-builder.ts). A workflow agent is
  // always a local launch, so the remote `attach` path never gets `readOnly`.
  readonly supportsReadOnlyLaunch = true;
  // The TUI's paste handling is OpenCode 1's, which attaches a pasted png,
  // jpg or gif path as an image.
  readonly pastedImageNativeExtensions = ['png', 'jpg', 'jpeg', 'gif'];

  /**
   * A local session's plugin writes `status.json`, and the card shows this
   * label only until it names a model. Remote mode runs no plugin.
   */
  readonly liveTelemetryUnsupported: AgentLiveTelemetryUnsupported = {
    unavailableLabel: 'Telemetry: TUI only',
    unavailableTitle:
      'A local Kilo CLI session reports telemetry once its first turn starts. A remote one never does.\n'
      + 'The TUI shows the model, context and cost.',
  };

  private readonly detector = new KiloDetector();

  // Keyed by spawn cwd, set in buildCommand whenever a spawn resolves to
  // remote mode, so the transcript and session-id readers go to the server.
  // Empty after an app restart until the task resumes, as for OpenCode. The
  // retrieval worker's copy is handed main's entries (`knownTargets`).
  private readonly remoteTargetsByCwd = new Map<string, ResolvedExecutionTarget>();

  // Why the server made no session for the last fresh remote spawn in a cwd,
  // read by `buildCommand`, which refuses that launch with it.
  private readonly remoteFailuresByCwd = new Map<string, string>();

  readonly remoteExecution = {
    info: {
      urlPlaceholder: 'http://10.0.0.5:4096',
      authKind: 'basic' as const,
      workingDirectoryScope: 'per-invocation' as const,
      remoteModeCaveat:
        'The server is the authority for providers, models, and MCP tools in remote mode. '
        + 'The Kangentic MCP server and the activity-tracking plugin are not available for remote '
        + 'Kilo CLI sessions, since the server read its config when it started. '
        + 'Leave the username empty to use the server default, kilo.',
    },
    probeServer: (server: AgentExecutionServer): Promise<RemoteServerStatus> => probeKiloServer(server),
    knownTargets: (): Array<[string, ResolvedExecutionTarget]> => [...this.remoteTargetsByCwd],
    adoptTargets: (targets: ReadonlyArray<[string, ResolvedExecutionTarget]>): void => {
      this.remoteTargetsByCwd.clear();
      for (const [cwd, target] of targets) this.remoteTargetsByCwd.set(cwd, target);
    },
  };

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
    if (this.modelInventory) this.modelInventory = { ...this.modelInventory, stale: true };
    this.pendingModelRead = null;
  }

  /** The last `kilo models --verbose` read, per CLI path. Stale after a re-detection. */
  private modelInventory: { cliPath: string; inventory: OpenCodeModelInventory | null; stale: boolean } | null = null;

  /** The `kilo models` read in flight, so concurrent asks share one run. */
  private pendingModelRead: { cliPath: string; read: Promise<OpenCodeModelInventory | null> } | null = null;

  /** Told when a read an unforced discovery did not wait for lands with a different list. */
  private capabilitiesListener: (() => void) | null = null;

  async ensureTrust(_workingDirectory: string): Promise<void> {
    // Kilo has no trust dialog.
  }

  /**
   * A remote-mode spawn's session, made on the server in the project's server
   * folder with the first prompt started there (`createKiloServerSession`),
   * since `kilo attach` takes no prompt or agent. A local spawn is not asked:
   * the plugin and the database poll capture its id.
   *
   * When the server makes none, the reason is kept for this cwd and
   * `buildCommand` refuses the launch with it.
   */
  async createSessionId(
    _cliPath: string,
    workingDirectory: string,
    _place?: CliPlace | null,
    executionTarget?: ResolvedExecutionTarget,
    launch?: FreshLaunch,
  ): Promise<SessionIdCreation> {
    if (!executionTarget) return { agentSessionId: null, outcome: 'not_asked' };
    const created = await createKiloServerSession(executionTarget, launch);
    if (created.sessionId === null) {
      this.remoteFailuresByCwd.set(workingDirectory, created.failure);
      return { agentSessionId: null, outcome: 'failed' };
    }
    this.remoteFailuresByCwd.delete(workingDirectory);
    return { agentSessionId: created.sessionId, outcome: 'ok' };
  }

  /**
   * Whether a provider is signed in: a key in `auth.json`. Kilo's own gateway
   * serves free models with no sign-in (413 models listed signed out on
   * 7.8.40), so a missing or empty file says nothing: null, never false.
   */
  async probeAuth(_cliPath: string): Promise<boolean | null> {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(kiloAuthPath(), 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) return true;
      return null;
    } catch {
      // report-ok: no file, or one that is not JSON, answers the fixed "unknown"; a signed-out Kilo still runs its free models.
      return null;
    }
  }

  /** See `startup-failure.ts`. */
  describeStartupFailure(finalOutput: string, exitCode: number): string | null {
    return describeKiloStartupFailure(finalOutput, exitCode);
  }

  /** See `startup-failure.ts`. */
  namesMissingConversation(finalOutput: string, agentSessionId: string): boolean {
    return kiloNamesMissingConversation(finalOutput, agentSessionId);
  }

  buildCommand(options: SpawnCommandOptions): string {
    if (options.executionTarget) {
      const command = buildKiloCommand(options, this.detector.getCachedVersion(options.agentPath), this.remoteFailuresByCwd.get(options.cwd));
      this.remoteFailuresByCwd.delete(options.cwd);
      this.remoteTargetsByCwd.set(options.cwd, options.executionTarget);
      return command;
    }
    // A local spawn clears what an earlier remote one recorded for this cwd.
    this.remoteTargetsByCwd.delete(options.cwd);
    this.remoteFailuresByCwd.delete(options.cwd);
    return buildKiloCommand(options, this.detector.getCachedVersion(options.agentPath));
  }

  buildEnv(options: SpawnCommandOptions): Record<string, string> | null {
    return buildKiloEnv(options);
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return interpolateTemplate(template, variables);
  }

  /**
   * Activity from the plugin's events (`hooks_and_pty`), the session id from
   * its `session.created` and else from `kilo.db`. Kilo prints no labelled id
   * at launch, only `kilo -s <id>` on exit, so no output scan is kept. Plan
   * mode and the plan's approval are read off the plugin's lines by
   * `parseKiloEvent`, and a move to a new session by `parseKiloSessionStart`.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
    statusFile: {
      parseStatus: parseOpenCodeStatus,
      parseEvent: parseKiloEvent,
      parseSessionStart: parseKiloSessionStart,
      isFullRewrite: true,
    },
    sessionId: {
      // The plugin writes a `session_start` for every root session the TUI
      // creates, and Kilo writes no status file that names one, so a later
      // one (the plan follow-up's "Start new session", `/new`) switches the
      // session's id (`statusFile.parseSessionStart`).
      followsSessionStartMoves: true,
      fromHook(hookContext: string): string | null {
        try {
          const context = JSON.parse(hookContext) as { sessionID?: unknown; session_id?: unknown };
          const sessionId = context.sessionID ?? context.session_id;
          return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
        } catch {
          // report-ok: a hook context that is not JSON carries no id; the database poll is the fallback.
          return null;
        }
      },
      fromFilesystem: (options) => {
        // A remote session's row is on the server, never in this computer's database.
        if (this.remoteTargetsByCwd.has(options.cwd)) return Promise.resolve(null);
        return OpenCodeSessionHistoryParser.captureSessionIdFromFilesystem({
          spawnedAt: options.spawnedAt,
          cwd: options.cwd,
          getAgentVersion: () => this.detector.getCachedVersion(),
          shouldContinue: options.shouldContinue,
          store: kiloStore(),
        });
      },
      storeEvidence: (options) => {
        if (this.remoteTargetsByCwd.has(options.cwd)) return Promise.resolve('unknown');
        return OpenCodeSessionHistoryParser.storeEvidence({
          cwd: options.cwd,
          spawnedAt: options.spawnedAt,
          claimedSessionIds: options.claimedSessionIds,
          dbPath: kiloDbPath(),
        });
      },
      // As in OpenCode 1, the session row and `session.created` come at the first prompt.
      conversationStartsAtFirstPrompt: true,
      hookLoadEvidence: (options) => {
        if (!options.eventsOutputPath || this.remoteTargetsByCwd.has(options.cwd)) return Promise.resolve('unknown');
        return readPluginLoadEvidence(options.eventsOutputPath, options.spawnedAt, LOAD_MARKER_CLOCK_SLACK_MS);
      },
    },
  };

  /** Nothing to remove: the plugin is named in the spawn's env, never copied into the project. */
  removeHooks(_directory: string, _sessionId?: string): void {
    // No file was written.
  }

  getSubmissionVerifier(_contextType: SubmissionContextType): SubmissionVerifier | null {
    // Unmeasured for Kilo, so none: the paste engine's activity and data-floor backstops cover delivery.
    return null;
  }

  /** Slash input runs in the TUI and is never stored, as in OpenCode, so its absence proves nothing. */
  canVerifySlashSubmission(): boolean {
    return false;
  }

  /**
   * Measured on 7.8.40 behind the Windows node shim (`probe-exit-matrix`): one
   * Ctrl+C at idle only arms "ctrl+c again to exit", and with a permission
   * prompt open the first rejects the prompt, so two do not always exit. This
   * sequence exited idle, mid-turn and with a prompt open, with no tool run.
   * With a prompt open it can run past the 1500 ms grace; the prompt is already
   * rejected by then and the database kept every message when force-closed.
   */
  getExitSequence(): ExitSequenceStep[] {
    return ['\x03', { delayMs: 800 }, '\x03', { delayMs: 300 }, '\x03'];
  }

  /** The first full-screen frame hides the cursor as it enters the alternate screen. */
  detectFirstOutput(data: string): boolean {
    return data.includes('\x1b[?25l');
  }

  // Kilo keeps every conversation in `kilo.db` and reports no transcript path,
  // so the resume check asks `proveConversationGone` with none.
  readonly provesConversationGoneWithoutReportedPath = true;

  /**
   * True only when `kilo.db` opened read-only and its session table holds no
   * row for the id. A resume of such an id prints "Error: Session not found"
   * and exits (`startup-failure.ts`), so the spawn starts fresh instead. A
   * missing or unreadable database, a WSL or SSH place, and a folder that runs
   * on a `kilo serve` server prove nothing. A remote lineage does not reach
   * this after a restart either: it has no plugin, so no turns are on record.
   */
  async proveConversationGone(params: { agentSessionId: string; cwd: string; place?: CliPlace | null }): Promise<boolean> {
    if (params.place) return false;
    if (this.remoteTargetsByCwd.has(params.cwd)) return false;
    return openCodeSessionRowPresence(kiloDbPath(), params.agentSessionId) === 'absent';
  }

  async locateSessionHistoryFile(agentSessionId: string, cwd: string): Promise<string | null> {
    // A remote session has no file here; the handoff falls back to the scrollback cleanup.
    if (this.remoteTargetsByCwd.has(cwd)) return null;
    return OpenCodeSessionHistoryParser.locate({ agentSessionId, cwd, dbPath: kiloDbPath() });
  }

  async parseTranscript(agentSessionId: string, cwd: string): Promise<ParsedTranscript> {
    const target = this.remoteTargetsByCwd.get(cwd);
    if (target) {
      const messages = await fetchOpenCodeSessionMessages(kiloServerTarget(target), agentSessionId);
      return {
        entries: capOpenCodeRemoteEntries(mapOpenCodeRemoteEntries(messages)),
        sourcePath: `${target.url}/session/${agentSessionId}/message`,
      };
    }
    const dbPath = kiloDbPath();
    const { entries, totalPosition } = readOpenCodeTailAtPath(dbPath, agentSessionId);
    return { entries, sourcePath: dbPath, totalPosition };
  }

  /** Lifetime tokens of a local session, summed over its assistant messages in `kilo.db`. */
  async transcriptUsage(input: KiloTranscriptReadInput): Promise<TranscriptUsage | null> {
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeTranscriptUsageAtPath(kiloDbPath(), sessionId);
  }

  /** Distinct tool calls of a local session by name, within `sinceMs` and `untilMs`. */
  async transcriptToolCounts(input: KiloTranscriptReadInput): Promise<TranscriptToolCounts | null> {
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeToolCountsAtPath(kiloDbPath(), sessionId, { sinceMs: input.sinceMs, untilMs: input.untilMs });
  }

  /** Estimated result tokens per tool of a local session, within `sinceMs` and `untilMs`. */
  async transcriptToolResultTokens(input: KiloTranscriptReadInput): Promise<Record<string, number> | null> {
    const sessionId = this.localSessionId(input);
    if (!sessionId) return null;
    return readOpenCodeToolResultTokensAtPath(kiloDbPath(), sessionId, { sinceMs: input.sinceMs, untilMs: input.untilMs });
  }

  /** The tool reads keep to a time window by the rows' `time_created`, so a resumed session's runs read apart. */
  readonly scopesTranscriptReadsByTime = true;

  /** OpenCode 1's subagent tool, which Kilo keeps. */
  readonly subagentSpawnToolName = OPENCODE_V1_SUBAGENT_TOOL;

  statSubagentTranscripts(agentSessionId: string, cwd: string): SubagentTranscriptSignature | null {
    if (!this.localSessionId({ agentSessionId, cwd })) return null;
    return statOpenCodeSubagentsAtPath(kiloDbPath(), agentSessionId);
  }

  async parseSubagentUsage(agentSessionId: string, cwd: string): Promise<ParsedSubagentUsage> {
    const sourcePath = kiloDbPath();
    if (!this.localSessionId({ agentSessionId, cwd })) {
      return { directoryPresent: false, complete: true, sourcePath, turns: [], spawnLinks: [] };
    }
    return readOpenCodeSubagentUsageAtPath(sourcePath, agentSessionId);
  }

  async parseTranscriptWindow(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    maxBytes: number,
  ): Promise<ParsedTranscriptWindow> {
    const sourcePath = kiloDbPath();
    if (!this.localSessionId({ agentSessionId, cwd })) {
      return { entries: [], sourcePath: null, nextByteOffset: startByte, totalBytes: 0, firstByteOffset: startByte, endByte: startByte };
    }
    return { ...readOpenCodeTranscriptWindowAtPath(sourcePath, agentSessionId, startByte, maxBytes), sourcePath };
  }

  /** The id of a session whose history is in this computer's `kilo.db`, or null. */
  private localSessionId(input: KiloTranscriptReadInput): string | null {
    if (!input.agentSessionId || input.place) return null;
    if (input.cwd && this.remoteTargetsByCwd.has(input.cwd)) return null;
    return input.agentSessionId;
  }

  async readTranscriptPage(agentSessionId: string, cwd: string, request: TranscriptPageReadRequest): Promise<TranscriptPageReadResult> {
    if (this.remoteTargetsByCwd.has(cwd)) return { status: 'unavailable', reason: 'unsupported_agent' };
    return readOpenCodeTranscriptPage(kiloDbPath(), agentSessionId, request);
  }

  /**
   * The model flag and the models Kilo lists, read the OpenCode 1 way
   * (`kilo models --verbose`, `parseOpenCodeModels`). No version is passed:
   * the OpenCode helpers would read Kilo's 7.x as OpenCode 2.
   */
  async discoverCapabilities(cliPath: string, forceRefresh = false): Promise<AgentCapabilities> {
    const capabilities = await discoverOpenCodeCapabilities(cliPath, null);
    if (!capabilities.supportsModelOverride) return capabilities;
    const entry = this.modelInventory?.cliPath === cliPath ? this.modelInventory : undefined;
    let inventory: OpenCodeModelInventory | null | undefined = entry?.inventory;
    if (forceRefresh || !entry || entry.stale) {
      const read = this.readModelInventory(cliPath, entry?.inventory);
      if (forceRefresh) {
        inventory = await read;
      } else {
        const answered = JSON.stringify(inventory ?? null);
        void read.then((landed) => {
          if (JSON.stringify(landed) !== answered) this.capabilitiesListener?.();
        });
      }
    }
    if (!inventory) return capabilities;
    return { ...capabilities, models: inventory.models, modelDisplayNames: inventory.displayNames };
  }

  onCapabilitiesChanged(listener: () => void): void {
    this.capabilitiesListener = listener;
  }

  /** Read the CLI's models and keep them; a failed read keeps the last list. */
  private readModelInventory(cliPath: string, fallback: OpenCodeModelInventory | null | undefined): Promise<OpenCodeModelInventory | null> {
    if (this.pendingModelRead?.cliPath === cliPath) return this.pendingModelRead.read;
    const read: Promise<OpenCodeModelInventory | null> = discoverOpenCodeModels(cliPath, null).then((fresh) => {
      const inventory = fresh ?? fallback ?? null;
      if (this.pendingModelRead?.read === read) this.modelInventory = { cliPath, inventory, stale: false };
      return inventory;
    }).finally(() => {
      if (this.pendingModelRead?.read === read) this.pendingModelRead = null;
    });
    this.pendingModelRead = { cliPath, read };
    return read;
  }

  /** The model a command names with `--model`, labelled with Kilo's own name for it when the list has been read. */
  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    const id = kiloModelFromCommand(command);
    if (!id) return null;
    return { id, displayName: this.modelDisplayName(id) ?? id };
  }

  modelDisplayName(modelId: string): string | null {
    return this.modelInventory?.inventory?.displayNames[modelId] ?? null;
  }

  /** OpenCode 1's file-writing tools, which Kilo keeps: `edit` and `write`, each naming `filePath`. */
  readonly fileChangeTools = [
    { tool: 'edit', pathField: 'filePath' },
    { tool: 'write', pathField: 'filePath' },
  ] as const;

  getInjectionSequence(_spec: SettingsChangeSpec): string[] {
    // No live model or effort command: a change restarts the session.
    return [];
  }

  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    return titleFromAnswer(await this.answerFromContext(buildSummarizePrompt(prompt), cliPath, cwd, options?.model, {
      runDirectory: options?.runDirectory,
      onUsage: options?.onUsage,
    }));
  }

  /** Kilo lists no effort levels, so a run never passes one. */
  readonly answerCapabilities = { streaming: true, search: true, model: true, effort: false };

  /**
   * Answer from retrieved passages with `kilo run` on the read-only Plan agent
   * (`kiloAnswerArgs`), the prompt piped in, JSON events streamed by step
   * (`answer-stream.ts`, the same events as OpenCode 1's run). Measured on
   * 7.8.40: the Plan agent called Kangentic's search with the allow rule in
   * `KILO_CONFIG_CONTENT`. The run's session is deleted afterwards so it does
   * not sit in the user's session list.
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
    const server = retrieval
      ? kangenticMcpServer({ url: retrieval.url, token: retrieval.token, place: null, directory: options?.runDirectory ?? cwd })
      : null;
    const stopRelay = startRunMcpRelay(options?.runDirectory ?? cwd, server);
    let sessionId: string | null = null;
    try {
      return await runCliPrintAnswer({
        cliPath,
        cliTarget: null,
        args: kiloAnswerArgs(model),
        prompt,
        cwd,
        extractRaw: extractOpenCodeAnswer,
        outputBudget: ANSWER_STREAM_OUTPUT_BUDGET,
        onChunk: forwardStreamLines((line) => {
          sessionId ??= openCodeSessionId(line);
          if (onEvent) for (const event of openCodeAnswerEvents(line)) onEvent(event);
        }),
        env: kiloAnswerEnv(server),
      });
    } finally {
      stopRelay();
      // The id came from the CLI's output, so it reaches the command line only in an id's shape.
      if (sessionId && /^[\w-]+$/.test(sessionId)) {
        const deletion = outsideChatRuns(() => spawnCli(cliPath, ['session', 'delete', sessionId as string], cwd, { KILO_NO_DAEMON: '1' }, null));
        deletion.on('error', () => undefined);
        deletion.stdin.on('error', () => undefined);
        deletion.stdout.resume();
        deletion.stderr.resume();
        deletion.stdin.end();
      }
    }
  }

  /** Rewrite the moved folder's path in `kilo.db`'s directory columns, as for OpenCode. */
  async onProjectRelocated(oldPath: string, newPath: string): Promise<void> {
    await migrateOpenCodeProjectData(oldPath, newPath, kiloDbPath());
  }
}
