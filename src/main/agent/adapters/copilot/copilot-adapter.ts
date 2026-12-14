import { identifyCopilotUserSetupFailure } from './startup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CopilotDetector } from './detector';
import { createCopilotAnswerReducer, extractCopilotAnswer } from './answer-stream';
import { CopilotCommandBuilder, KANGENTIC_MCP_SERVER_NAME, copilotModelFlagValue } from './command-builder';
import { removeSessionConfig } from './hook-manager';
import { CopilotStatusParser } from './status-parser';
import { CopilotStreamParser, prettifyModelId } from './stream-parser';
import { SESSION_CONFIG_DIR_NAME, isSessionFolderName, kangenticSessionFolders, locateCopilotEventsFile, sessionEventsFile, sessionStateDir } from './session-state';
import {
  copilotTranscriptToolCounts,
  copilotTranscriptUsage,
  parseCopilotTranscript,
  readCopilotTranscriptPage,
} from './transcript-parser';
import { migrateCopilotProjectData } from './project-relocation';
import { discoverCopilotCapabilities } from './capability-discovery';
import { COPILOT_HISTORY_FILE_NAME, createCopilotCommandInjectionVerifier, resolveCopilotHistoryPath } from './command-injection-verifier';
import { buildSummarizePrompt, titleFromAnswer } from '../../shared/auto-name';
import { runCliPrintAnswer, forwardStreamLines, ANSWER_STREAM_OUTPUT_BUDGET } from '../../shared/cli-answer';
import { sharedFolderKey } from '../../shared/shared-folder-holds';
import type {
  AgentAdapter, AgentInfo, DetectOptions, AnswerFromContextOptions, ParsedTranscript, SpawnCommandOptions, SettingsChangeSpec, SummarizeOptions,
  TranscriptPageReadRequest, TranscriptPageReadResult,
} from '../../agent-adapter';
import type {
  AgentPermissionEntry, PermissionMode, AdapterRuntimeStrategy, SubmissionContextType, SubmissionVerifier, AgentCapabilities,
  RemoteResumeSeed, StoredCliTarget, TranscriptToolCounts, TranscriptUsage,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';
import { copilotHomeDir } from './copilot-home';
import { cliPathForTarget, placeFromStored, resolveCliTarget, type CliPlace } from '../../shared/cli-target';
import { kangenticMcpServer, startRunMcpRelay } from '../../shared/kangentic-mcp-server';
import { withAnswerRunDirectory } from '../../shared/answer-run-directory';
import type { RemoteFileDeclaration } from '../../shared/remote-files';

/**
 * The session-folder files a Copilot command needs on a remote host, relative to the session folder
 * (`hook-manager.ts` `writeSessionConfig` writes the first four, `command-builder.ts` the last).
 */
export const COPILOT_REMOTE_SESSION_FILES: readonly string[] = [
  'copilot-config/hooks/kangentic.json',
  'copilot-config/settings.json',
  'copilot-config/config.json',
  'copilot-config/mcp-config.json',
  'copilot-mcp.json',
];

/** Where the transcript readers find a session's event log: a path, or the session to locate. */
interface TranscriptSourceInput {
  transcriptPath?: string | null;
  agentSessionId?: string | null;
  cwd?: string | null;
  place?: CliPlace | null;
}

/**
 * GitHub Copilot CLI adapter - wraps CopilotDetector, CopilotCommandBuilder,
 * and copilot-hook-manager behind the generic AgentAdapter interface.
 *
 * Copilot CLI (v1.0+) supports:
 * - statusLine config (same pattern as Claude Code)
 * - Hooks (tool, prompt, turn, subagent, session, compaction and notification
 *   events) in a per-session `<config home>/hooks/kangentic.json`
 * - The session event log, `session-state/<id>/events.jsonl`, read as the
 *   transcript (transcript-parser.ts)
 * - Explicit session ID via --session-id <uuid> (new or resumed)
 * - Native --plan mode
 * - --yolo for full permission bypass
 */
export class CopilotAdapter implements AgentAdapter {
  readonly name = 'copilot';
  /** Its hooks start the event bridge as a bare `node` (`AgentAdapter.hooksRunNode`). */
  readonly hooksRunNode = true;
  readonly displayName = 'GitHub Copilot CLI';
  // The preCompact hook (hook-manager.ts).
  readonly reportsCompaction = true;
  readonly sessionType = 'copilot_agent';
  readonly processNames: readonly string[] = ['copilot', '@github/copilot'];

  /**
   * Copilot supports caller-specified session IDs via --session-id <uuid>
   * (1.0.51+). Passing a new UUID starts a fresh session with that ID; passing
   * an existing UUID resumes it. Same semantics as Claude's --session-id.
   */
  readonly supportsCallerSessionId = true;
  /**
   * Typed. `-i <prompt>` starts an interactive session with a prompt, but
   * neither `copilot --help` nor its docs say it runs on a session resumed by
   * `--session-id`, so a message is typed in once the resume is ready.
   */
  readonly resumePromptDelivery = 'typed' as const;
  // `--additional-mcp-config` pointing at a file in the session's own directory.
  readonly kangenticMcp = 'per-session' as const;
  // An async or still-running `powershell`/`bash` call reports its shellId in
  // the result, `stop_powershell`/`stop_bash` stop it, and a postToolUse
  // `additionalContext` reaches the model (COPILOT_BACKGROUND_COMMAND_SPEC,
  // measured on 1.0.100).
  readonly backgroundCommands = { source: 'hooks', launchHint: true } as const;

  /**
   * acceptEdits is `--allow-tool=write` and auto is Copilot's assisted
   * permissions (command-builder.ts `mapPermissionMode`), both from GitHub's
   * docs and not yet run against a real CLI.
   */
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'plan', label: 'Plan (Read-Only)' },
    { mode: 'dontAsk', label: 'Plan Non-Interactive (CI)' },
    { mode: 'default', label: 'Default (Confirm Actions)' },
    { mode: 'acceptEdits', label: 'Allow File Edits' },
    { mode: 'auto', label: 'Assisted Approvals' },
    { mode: 'bypassPermissions', label: 'YOLO (Full Access)' },
  ];
  readonly defaultPermission: PermissionMode = 'acceptEdits';
  /** A Copilot installed in a WSL distro runs there (#286). */
  readonly supportsWslCli = true;
  /** On a remote host over SSH (#913) the CLI is `copilot` from the host's own login PATH. */
  readonly remoteCliName = 'copilot';

  /**
   * The files of the user's `~/.copilot` that a session's config home is seeded from
   * (`writeSessionConfig`): the signed-in account and trusted folders, the settings and the MCP
   * servers. Declared so a host's copies are pulled into the empty local mirror
   * (`copilotHomeDir(place)`) before the command is built. Nothing is edited in place, so nothing is
   * pushed back to the host's own `~/.copilot`: the changes land in the session's config home.
   * A `COPILOT_HOME` set on the host is not read; the default `~/.copilot` is.
   */
  remoteFiles(): RemoteFileDeclaration {
    return {
      home: ['.copilot/config.json', '.copilot/settings.json', '.copilot/mcp-config.json'],
      project: [],
    };
  }

  /**
   * Every file under the session folder that the command names and the host must hold before Copilot
   * starts, relative to it. The relay pushes these (owner-only) beside the settings, MCP config and
   * hook script it always sends. `--config-dir` points at `copilot-config` and
   * `--additional-mcp-config` at `copilot-mcp.json`; a file the command did not write is skipped.
   */
  remoteSessionFiles(): readonly string[] {
    return COPILOT_REMOTE_SESSION_FILES;
  }

  /**
   * The event log on a host. `--config-dir` makes the session's own folder its config home, so the log is
   * in the session folder, not the home, and the copy lands at the same place under the shell folder, where
   * `locateCopilotEventsFile` looks through the project's session records.
   */
  remoteTranscriptFiles(options: { agentSessionId: string; cliTarget: StoredCliTarget; sessionDirectory: string }): readonly string[] {
    if (options.cliTarget.kind !== 'ssh' || !isSessionFolderName(options.agentSessionId)) return [];
    return [sessionEventsFile(path.join(options.sessionDirectory, SESSION_CONFIG_DIR_NAME), options.agentSessionId)];
  }

  /**
   * A resume on a host starts in a new config home, and without the session's folder Copilot opens an empty
   * conversation under the same id. `seedResumedSessionState` does this on this computer. On a host the
   * folder Copilot reads is there, so the copy runs there. The newest copy here says which record held it.
   */
  remoteResumeSeed(options: { agentSessionId: string; cliTarget: StoredCliTarget; sessionDirectory: string }): RemoteResumeSeed | null {
    if (options.cliTarget.kind !== 'ssh' || !isSessionFolderName(options.agentSessionId)) return null;
    const configHome = path.join(options.sessionDirectory, SESSION_CONFIG_DIR_NAME);
    const source = kangenticSessionFolders(path.dirname(options.sessionDirectory), options.agentSessionId, configHome)[0];
    return source ? { source, target: sessionStateDir(configHome, options.agentSessionId) } : null;
  }

  private readonly detector = new CopilotDetector();
  private readonly commandBuilder = new CopilotCommandBuilder();

  /**
   * Each session's own copilot-config directory, keyed by the session id its
   * command was built with (`ptySessionId`), with the folder it was built
   * for. The directory sits in the session's own dir, so nothing is shared:
   * a release removes that session's directory alone, and never another
   * session's of the same task. The project-delete sweep (no session id)
   * removes every directory recorded for its folder.
   */
  private readonly sessionConfigDirs = new Map<string, { folder: string; configDir: string }>();

  /** See `startup-failure.ts`. */
  identifyUserSetupFailure(finalOutput: string): UserSetupMatch | null {
    return identifyCopilotUserSetupFailure(finalOutput);
  }

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
  }

  async ensureTrust(_workingDirectory: string): Promise<void> {
    // Copilot CLI handles directory trust via --add-dir at runtime.
    // No pre-approval step needed.
  }

  buildCommand(options: SpawnCommandOptions): string {
    const { agentPath, model, effort, ...rest } = options;
    const command = this.commandBuilder.buildCopilotCommand({
      copilotPath: agentPath,
      model,
      effort,
      ...rest,
    });
    // Track the session's config dir for cleanup. The session layer releases
    // with removeHooks(<cwd>, <the session's id>).
    if (options.eventsOutputPath && options.ptySessionId) {
      const configDir = path.resolve(path.dirname(options.eventsOutputPath), SESSION_CONFIG_DIR_NAME);
      this.sessionConfigDirs.set(options.ptySessionId, { folder: options.cwd, configDir });
    }
    return command;
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return this.commandBuilder.interpolateTemplate(template, variables);
  }

  /**
   * Runtime strategy: how Copilot exposes activity state and session data.
   *
   * - Activity: hooks primary (Copilot's preToolUse/postToolUse/agentStop),
   *   PTY silence timer as fallback.
   * - StatusFile: Copilot's statusLine is best-effort - empirically it
   *   does not fire in every PTY session (tested against v1.0.27 on Windows
   *   ConPTY), so we wire it but don't depend on it.
   * - StreamOutput: primary telemetry path. Parses (a) the NDJSON stream
   *   Copilot emits when invoked with `--output-format json`, and (b) the
   *   interactive TUI's bottom status bar for a known Copilot model label
   *   via regex. Either path populates `SessionUsage.model` so ContextBar
   *   lifts its "Starting agent..." spinner within the first few PTY
   *   chunks regardless of whether the user is running the agent
   *   interactively or headlessly.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    statusFile: {
      parseStatus: CopilotStatusParser.parseStatus,
      parseEvent: CopilotStatusParser.parseEvent,
      isFullRewrite: true,
    },
    streamOutput: {
      createParser: () => new CopilotStreamParser(),
    },
    // Its turn-end hook reaches the engine as an Idle event.
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
  };

  removeHooks(directory: string, sessionId?: string): void {
    if (sessionId) {
      // The session's own config dir, wherever it was built: the release
      // needs no folder match.
      const tracked = this.sessionConfigDirs.get(sessionId);
      if (!tracked) return;
      this.sessionConfigDirs.delete(sessionId);
      removeSessionConfig(tracked.configDir);
      return;
    }
    // No session id (the project-delete sweep): every session built for this
    // folder.
    const folderKey = sharedFolderKey(directory);
    for (const [trackedSessionId, tracked] of this.sessionConfigDirs) {
      if (sharedFolderKey(tracked.folder) !== folderKey) continue;
      removeSessionConfig(tracked.configDir);
      this.sessionConfigDirs.delete(trackedSessionId);
    }
  }

  getSubmissionVerifier(contextType: SubmissionContextType): SubmissionVerifier | null {
    if (contextType === 'command-injection') {
      // MEASURED at 36-38ms, the fastest of any adapter and flat against a 32s
      // turn. An earlier measurement found no hook firing on submit; GitHub's
      // hooks reference lists `userPromptSubmitted`, now registered, and
      // whether it fires was not checked against a real CLI. The verifier
      // reads history either way: Copilot keeps
      // `command-history-state.json` in its config home, which does record
      // every submission. Slash commands included. A Kangentic session's home
      // is its own copilot-config folder (`--config-dir`), so the verifier
      // reads the files of the sessions built for that folder, then the
      // global one. See command-injection-verifier.ts.
      return createCopilotCommandInjectionVerifier((context) => {
        const cwd = context.type === 'command-injection' ? context.cwd : undefined;
        const folderKey = cwd ? sharedFolderKey(cwd) : null;
        const sessionFiles = [...this.sessionConfigDirs.values()]
          .filter((tracked) => folderKey === null || sharedFolderKey(tracked.folder) === folderKey)
          .map((tracked) => path.join(tracked.configDir, COPILOT_HISTORY_FILE_NAME));
        // A distro Copilot's default config home is the distro's.
        return [...sessionFiles, resolveCopilotHistoryPath(context.type === 'command-injection' ? placeFromStored(context.cliTarget) : null)];
      });
    }
    // 'paste': no verifier; the paste engine's activity and data-floor
    // backstops cover it.
    return null;
  }

  /**
   * Copilot's prompt history is a single GLOBAL file with no session id in it,
   * so `cwd` and the agent session id play no part in locating it.
   */
  requiresAgentSessionIdForVerification(): boolean {
    return false;
  }

  /**
   * CONFIRM-ONLY. Copilot measured fastest of any adapter (38ms), and the file
   * is trivially located, so the usual path-resolution doubt does not apply.
   * What is unproven is the COMPARISON: the harness matched a nonce SUBSTRING,
   * while the verifier requires the whole entry to trim-equal the submitted
   * text, and no real capture of this file is committed to test the extractor
   * against. If Copilot normalises or decorates what it stores, every entry
   * misses and every auto_command escalates.
   *
   * The concurrency guard points the other way and is deliberate: the file is
   * global across sessions and projects, so a match is accepted from any of the
   * newest few entries. That biases the residual error toward a harmless false
   * POSITIVE. Escalation would convert the opposite error into a restart, which
   * is why it stays off until the extractor is pinned to a real capture.
   */
  canEscalateOnVerificationFailure(): boolean {
    return false;
  }

  getExitSequence(): string[] {
    // Ctrl+C to interrupt, then /exit to quit the Copilot CLI TUI.
    return ['\x03', '/exit\r'];
  }

  detectFirstOutput(data: string): boolean {
    // Copilot CLI hides the cursor when its TUI takes over the terminal.
    // Same heuristic as Codex and Gemini adapters.
    return data.includes('\x1b[?25l');
  }

  /**
   * The session's event log, `<config home>/session-state/<id>/events.jsonl`
   * (GitHub's config directory reference). Kangentic's sessions keep it in
   * their own config home under `.kangentic/sessions/`, so those are searched
   * before the user's own Copilot home. See session-state.ts.
   */
  async locateSessionHistoryFile(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<string | null> {
    return locateCopilotEventsFile(agentSessionId, cwd, place, reportedPath);
  }

  /**
   * Never an answer. A resume reaches the session by id from any folder, but
   * reopens it in the cwd its `workspace.yaml` saved (1.0.52+, see
   * project-relocation.ts), so finding the log proves nothing about a renamed
   * worktree. Null keeps `migrateResumeCwdIfRenamed` rewriting that cwd, as it
   * did while `locateSessionHistoryFile` answered null; the rewrite touches
   * only lines under the old path.
   */
  async locateResumeHistoryFile(): Promise<string | null> {
    return null;
  }

  /** The event log as transcript entries (transcript-parser.ts, built from the Copilot SDK's event schema). */
  async parseTranscript(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<ParsedTranscript> {
    const sourcePath = await locateCopilotEventsFile(agentSessionId, cwd, place, reportedPath);
    if (!sourcePath) return { entries: [], sourcePath: null };
    try {
      return { entries: await parseCopilotTranscript(agentSessionId, sourcePath), sourcePath };
    } catch (error) {
      console.warn(`[copilot] could not parse the event log of session ${agentSessionId.slice(0, 8)}:`, error);
      return { entries: [], sourcePath };
    }
  }

  async readTranscriptPage(
    agentSessionId: string,
    cwd: string,
    request: TranscriptPageReadRequest,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<TranscriptPageReadResult> {
    const sourcePath = await locateCopilotEventsFile(agentSessionId, cwd, place, reportedPath);
    if (!sourcePath) return { status: 'unavailable', reason: 'file_missing' };
    return readCopilotTranscriptPage(agentSessionId, sourcePath, request);
  }

  /** Tokens from the log's last `session.shutdown` (transcript-parser.ts). */
  async transcriptUsage(input: TranscriptSourceInput): Promise<TranscriptUsage | null> {
    const sourcePath = await this.transcriptSource(input);
    return sourcePath ? copilotTranscriptUsage(sourcePath) : null;
  }

  /** Distinct tool calls in the log (transcript-parser.ts). Cannot scope by time. */
  async transcriptToolCounts(input: TranscriptSourceInput & {
    sinceMs?: number | null;
    untilMs?: number | null;
  }): Promise<TranscriptToolCounts | null> {
    const sourcePath = await this.transcriptSource(input);
    return sourcePath ? copilotTranscriptToolCounts(sourcePath) : null;
  }

  private async transcriptSource(input: TranscriptSourceInput): Promise<string | null> {
    if (input.transcriptPath) return input.transcriptPath;
    if (!input.agentSessionId || !input.cwd) return null;
    return locateCopilotEventsFile(input.agentSessionId, input.cwd, input.place);
  }

  /**
   * The `--model` the command was built with, labeled from its id the way the
   * stream parser labels Copilot's own report (`prettifyModelId`, no table).
   * GitHub's command reference: `--model=MODEL`, `auto` lets Copilot choose.
   * Copilot's own telemetry replaces it once read.
   */
  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    const id = copilotModelFlagValue(command);
    if (!id) return null;
    return { id, displayName: prettifyModelId(id) };
  }

  /** A telemetry-learned model id, labeled as the stream parser labels it. */
  modelDisplayName(modelId: string): string | null {
    const trimmed = modelId.trim();
    return trimmed ? prettifyModelId(trimmed) : null;
  }

  async discoverCapabilities(cliPath: string): Promise<AgentCapabilities> {
    return discoverCopilotCapabilities(cliPath);
  }

  getInjectionSequence(spec: SettingsChangeSpec): string[] {
    const sequence: string[] = [];
    // Copilot supports `/model <model>` slash command for live model switching
    if (spec.modelChanged && spec.model) {
      sequence.push(`/model ${spec.model}`);
    }
    // Copilot supports `/reasoning-effort <level>` for live effort switching
    if (spec.effortChanged && spec.effort) {
      sequence.push(`/reasoning-effort ${spec.effort}`);
    }
    return sequence;
  }

  /**
   * A title on the answer run: nothing asked of the user, and the session
   * folder removed after. The plain run this replaced left a `session-state`
   * folder per title, which model discovery also reads. Measured on the title
   * prompt in an empty folder: a clean title in 8.0 s.
   */
  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    return titleFromAnswer(await this.answerFromContext(buildSummarizePrompt(prompt), cliPath, cwd, options?.model, {
      effort: options?.effort,
      runDirectory: options?.runDirectory,
      onUsage: options?.onUsage,
    }));
  }

  readonly answerCapabilities = { streaming: true, search: true, model: true, effort: true, defaultEffort: 'low' };

  /**
   * Answer a question from retrieved conversation passages (Knowledge Graph Ask).
   *
   * Non-interactive with status output silenced, the prompt PIPED rather than
   * passed through `-p`. An answer prompt runs to about 50k characters, past the
   * Windows command-line limit, and Copilot reads a piped prompt the same way
   * (measured: a 61,584-character prompt answered from its middle row).
   *
   * Read-only without a flag: with no `--allow-tool` or `--allow-all-tools` a
   * non-interactive run has nothing that may write, and it refused both a file
   * write and a shell command in the probe.
   *
   * Effort is per MODEL in Copilot: `auto` refuses `--reasoning-effort` with
   * "does not support reasoning effort configuration", and that error reaches
   * the user verbatim rather than the flag being dropped behind their back.
   *
   * STREAMING is `--output-format json --stream on`: JSONL whose
   * `assistant.message_delta` lines carry the text as written
   * (`answer-stream.ts`, measured on CLI 1.0.88).
   *
   * SEARCH is our server added for this run only (`--additional-mcp-config`,
   * which augments the user's own config), approved by name (`--allow-tool`),
   * and made the ONLY tool the model can see: `--available-tools kangentic`
   * disabled every built-in tool in the probe (create, edit, powershell, view,
   * web_fetch among them) while the search worked. Stronger than not approving
   * them, since the model is never offered a write it could ask for.
   * `--disable-builtin-mcps` drops the GitHub server.
   *
   * The session is named up front (`--session-id`) and removed from
   * `~/.copilot/session-state` after the run: an answer is not a session to
   * resume, and each one left a folder there, which Copilot's model discovery
   * also reads.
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
    const sessionId = randomUUID();
    // A Copilot installed in a WSL distro runs there, and its session is removed there.
    const cliTarget = await resolveCliTarget(cliPath, true);
    // Its search bridge writes into the run's directory, which must be the
    // run's own: in the shared answer home two runs would share one relay folder.
    if (retrieval && cliTarget && !options?.runDirectory) {
      return withAnswerRunDirectory((runDirectory) => this.answerFromContext(prompt, cliPath, cwd, model, { ...options, runDirectory }));
    }
    const searchArgs: string[] = [];
    // A run directory goes with its run. Without one the config lands in the
    // shared answer home, so this run removes it, token and all, when it ends.
    let strayConfigPath: string | null = null;
    let stopRelay: () => void = () => undefined;
    if (retrieval) {
      const configDirectory = options?.runDirectory ?? cwd;
      const configPath = path.join(configDirectory, 'copilot-answer-mcp.json');
      if (!options?.runDirectory) strayConfigPath = configPath;
      // On NAT networking a distro Copilot reaches the search tool through the
      // WSL hook transport's bridge, whose relay lives as long as this run.
      const server = kangenticMcpServer({ url: retrieval.url, token: retrieval.token, place: cliTarget, directory: configDirectory });
      // sync-write-ok: the run names this file in --additional-mcp-config and
      // cannot search without it. The throw reaches the KNOWLEDGE_GRAPH_ANSWER
      // handler's catch, which shows it as the answer's failure.
      fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: {
          [KANGENTIC_MCP_SERVER_NAME]: server.kind === 'stdio'
            ? { type: 'stdio', command: server.command, args: server.args, env: { [server.tokenEnv]: server.token }, tools: ['*'] }
            : { type: 'http', url: retrieval.url, headers: { 'X-Kangentic-Token': retrieval.token } },
        },
      }));
      stopRelay = startRunMcpRelay(configDirectory, server);
      searchArgs.push(
        '--additional-mcp-config', `@${cliTarget ? cliPathForTarget(configPath, cliTarget) : configPath}`,
        '--allow-tool', KANGENTIC_MCP_SERVER_NAME,
        '--available-tools', KANGENTIC_MCP_SERVER_NAME,
        '--disable-builtin-mcps',
      );
    }
    const reduce = createCopilotAnswerReducer();
    try {
      return await runCliPrintAnswer({
        cliPath,
        cliTarget,
        // The model and effort flags are OMITTED when none is chosen: passing an
        // empty value is an error.
        args: [
          '--silent',
          '--output-format', 'json',
          '--stream', onEvent ? 'on' : 'off',
          '--session-id', sessionId,
          '--no-ask-user',
          ...searchArgs,
          ...(model ? ['--model', model] : []),
          ...(options?.effort ? ['--reasoning-effort', options.effort] : []),
        ],
        prompt,
        cwd,
        extractRaw: extractCopilotAnswer,
        outputBudget: ANSWER_STREAM_OUTPUT_BUDGET,
        ...(onEvent
          ? { onChunk: forwardStreamLines((line) => { for (const event of reduce(line)) onEvent(event); }) }
          : {}),
      });
    } finally {
      stopRelay();
      await fs.promises.rm(path.join(copilotHomeDir(cliTarget), 'session-state', sessionId), { recursive: true, force: true })
        .catch(() => undefined);
      if (strayConfigPath) await fs.promises.rm(strayConfigPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Copilot records each session's working directory in
   * ~/.copilot/session-state/<uuid>/workspace.yaml; v1.0.52+ restores resume in
   * that saved cwd. Rewrite the cwd / git_root fields so resume reopens the
   * moved project. Best-effort and version-fragile; see migrateCopilotProjectData.
   */
  async onProjectRelocated(oldPath: string, newPath: string): Promise<void> {
    await migrateCopilotProjectData(oldPath, newPath);
  }
}
