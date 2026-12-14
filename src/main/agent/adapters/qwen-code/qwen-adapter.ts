import fs from 'node:fs';
import { identifyQwenUserSetupFailure } from './startup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import { QwenDetector } from './detector';
import { QwenCommandBuilder, QWEN_WSL_HOOK_COPY_NAME } from './command-builder';
import type { RemoteFileDeclaration } from '../../shared/remote-files';
import { removeHooks as removeQwenHooks } from './hook-manager';
import { QwenSessionHistoryParser } from './session-history-parser';
import { createQwenCommandInjectionVerifier } from './command-injection-verifier';
import { parseQwenTranscript, parseQwenTranscriptWindow, locateQwenTranscriptFile, readQwenTranscriptPage } from './transcript-parser';
import { parseQwenTranscriptToolCounts, parseQwenTranscriptToolResultTokens, parseQwenTranscriptUsage } from './transcript-metrics';
import { proveQwenConversationGone } from './conversation-gone';
import { parseQwenSubagentUsage, qwenSubagentDir, statQwenSubagentDir } from './subagent-usage';
import { QWEN_SUBAGENT_TOOL } from './hook-manager';
import { QwenStatusParser } from './status-parser';
import { discoverQwenCapabilities } from './capability-discovery';
import { ensureWorktreeTrust, removeWorktreeTrust } from './trust-manager';
import { migrateQwenProjectData } from './project-relocation';
import { runCliPrintSummarize, buildSummarizePrompt } from '../../shared/auto-name';
import { runCliPrintAnswer } from '../../shared/cli-answer';
import { SharedFolderHolds } from '../../shared/shared-folder-holds';
import { placeFromStored, resolveCliTarget, toStoredCliTarget, type CliPlace } from '../../shared/cli-target';
import { resolveRunTranscriptPath, type RunTranscriptInput } from '../../shared/run-transcript-path';
import type {
  AgentAdapter,
  AgentInfo, DetectOptions,
  SpawnCommandOptions,
  SettingsChangeSpec,
  ParsedSubagentUsage,
  ParsedTranscript,
  ParsedTranscriptWindow,
  SubagentTranscriptSignature,
  SummarizeOptions,
  TranscriptPageReadRequest,
  TranscriptPageReadResult,
} from '../../agent-adapter';
import type {
  AgentPermissionEntry,
  PermissionMode,
  AdapterRuntimeStrategy,
  StoredCliTarget,
  SubmissionContextType,
  SubmissionVerifier,
  AgentCapabilities,
  TranscriptToolCounts,
  TranscriptUsage,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';

/** A run's transcript and the time window of the run the tool reads count. */
type TranscriptWindowReadInput = RunTranscriptInput & { sinceMs?: number | null; untilMs?: number | null };

/**
 * Qwen Code CLI adapter - wraps QwenDetector, QwenCommandBuilder,
 * QwenStatusParser, and qwen-hook-manager behind the generic
 * AgentAdapter interface.
 *
 * Qwen Code (https://github.com/QwenLM/qwen-code) is a soft fork of
 * Google's gemini-cli, so this adapter mirrors GeminiAdapter in shape: the
 * binary name (`qwen`), config directory (`.qwen/`), and the `auto-edit`
 * approval-mode flag (vs Gemini's `auto_edit`) differ. The hook system does
 * not carry over: Qwen's hook events use Claude Code's names and payloads
 * (see hook-manager.ts).
 */
export class QwenAdapter implements AgentAdapter {
  readonly name = 'qwen';
  /** Its hooks start the event bridge as a bare `node` (`AgentAdapter.hooksRunNode`). */
  readonly hooksRunNode = true;
  // Accounts are built (`accounts.ts`, `QWEN_ACCOUNT_SUPPORT`, a key file per account) and not
  // enabled: nothing was run. This adapter declares none until a session is seen using a key file.
  readonly displayName = 'Qwen Code';
  // The PreCompact hook (hook-manager.ts).
  readonly reportsCompaction = true;
  readonly sessionType = 'qwen_agent';
  readonly processNames: readonly string[] = ['qwen', '@qwen-code/qwen-code'];
  readonly supportsCallerSessionId = true;
  /** The resume command carries the prompt (`-i`, or `-p` when non-interactive). */
  readonly resumePromptDelivery = 'command-line' as const;
  // `--mcp-config` naming the session's own `mcp.json` (command-builder.ts,
  // `mcpDelivery`). Only a Qwen before 0.16, which has no such flag, still gets
  // the URL in the folder's `.qwen/settings.json`.
  readonly kangenticMcp = 'per-session' as const;
  // `run_shell_command` with `is_background` reports its `bg_` id in the
  // result, `task_stop` stops it, and a PostToolUse `additionalContext` reaches
  // the model (QWEN_BACKGROUND_COMMAND_SPEC, measured on 0.25.3).
  readonly backgroundCommands = { source: 'hooks', launchHint: true } as const;
  /** A Qwen installed in a WSL distro runs there (#286). */
  readonly supportsWslCli = true;
  /** On a host over SSH the CLI is `qwen` from the host's own login PATH (#913). */
  readonly remoteCliName = 'qwen';
  /**
   * The conversation's transcript on a host over SSH (#913): the one file Qwen appends to under
   * `~/.qwen/projects/<slug>/chats/<id>.jsonl`, in this computer's mirror of the host's home, where every
   * Qwen reader already looks for it. The id is caller-owned (`--session-id`, `--resume`), so it is known at
   * spawn, and the slug comes from the folder as the host names it. Subagent transcripts are not carried, and
   * a `QWEN_HOME` or runtime directory set on the host is not followed (the mirror assumes `~/.qwen`).
   */
  remoteTranscriptFiles(options: { agentSessionId: string; cwd: string; cliTarget: StoredCliTarget }): readonly string[] {
    const place = placeFromStored(options.cliTarget);
    if (place?.kind !== 'ssh') return [];
    return [locateQwenTranscriptFile(options.agentSessionId, options.cwd, place)];
  }
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'plan', label: 'Plan (Read-Only Research)' },
    { mode: 'default', label: 'Default (Confirm Actions)' },
    { mode: 'acceptEdits', label: 'Auto Edit (Auto-Approve Edits)' },
    // `--approval-mode auto` from Qwen 0.16.0; an older or undetected Qwen
    // runs it as Auto Edit (command-builder.ts, `supportsAutoApprovalMode`).
    { mode: 'auto', label: 'Auto (Classifier Approves Safe Actions)' },
    { mode: 'bypassPermissions', label: 'YOLO (Auto-Approve All)' },
  ];
  readonly defaultPermission: PermissionMode = 'acceptEdits';

  private readonly detector = new QwenDetector();
  private readonly commandBuilder = new QwenCommandBuilder();
  // Sessions holding `.qwen/settings.json` per folder. Qwen (inheriting from
  // gemini-cli) has no per-session settings flag, so the file is shared
  // across concurrent sessions in the same folder, and removeHooks() strips
  // it only when the folder's last session releases. Keyed by session id:
  // see SharedFolderHolds.
  private readonly hookHolds = new SharedFolderHolds();

  /** See `startup-failure.ts`. */
  identifyUserSetupFailure(finalOutput: string): UserSetupMatch | null {
    return identifyQwenUserSetupFailure(finalOutput);
  }

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
  }

  /**
   * What a Qwen on an SSH host edits outside the session folder. `ensureTrust` reads the user's
   * `~/.qwen/settings.json` to learn whether folder trust is on (an empty mirror would read as off
   * and skip trust) and writes `~/.qwen/trustedFolders.json`. The project's `.qwen/settings.json`
   * carries the hooks (and the MCP entry on a Qwen too old for `--mcp-config`). Neither settings file
   * holds a token here: Kangentic's server reaches Qwen through the session's `mcp.json`, which the
   * session relay sends. The hook script copy is what the hooks run.
   */
  remoteFiles(): RemoteFileDeclaration {
    return {
      home: ['.qwen/settings.json', '.qwen/trustedFolders.json'],
      project: ['.qwen/settings.json', `.kangentic/${QWEN_WSL_HOOK_COPY_NAME}`],
    };
  }

  async ensureTrust(workingDirectory: string, place?: CliPlace | null): Promise<void> {
    // Qwen Code's folder-trust feature (inherited from upstream Gemini CLI)
    // is gated on security.folderTrust.enabled in ~/.qwen/settings.json.
    // When the user has opted in, pre-populate the worktree entry in
    // ~/.qwen/trustedFolders.json so the trust prompt does not block
    // drag-to-spawn. When disabled (default), this is a no-op. A Qwen in a
    // WSL distro reads both from the distro's Qwen directory.
    await ensureWorktreeTrust(workingDirectory, place ?? null);
    // The command build that follows merges `.qwen/settings.json` and has to
    // know whether the folder's copy is the branch's own. That is a git
    // process, so it is asked here, where the spawn can wait for it. A host's
    // working folder is its own root, so nothing is chosen there.
    if (place?.kind !== 'ssh') await this.commandBuilder.refreshSettingsTracking(workingDirectory);
  }

  /**
   * `ensureTrust` has no ancestor check, so with folder trust enabled it
   * records one entry per task worktree. `~/.qwen/trustedFolders.json` needs
   * the same cleanup Codex's `config.toml` does or it grows by a dead entry
   * per task forever. See `removeWorktreeTrust` for the two deliberate
   * asymmetries with the write path.
   */
  async onWorktreeRemoved(worktreePath: string, place?: CliPlace | null): Promise<void> {
    await removeWorktreeTrust(worktreePath, place ?? null);
  }

  buildCommand(options: SpawnCommandOptions): string {
    const { agentPath, model, effort, ...rest } = options;
    const qwenOptions = { qwenPath: agentPath, model, effort, cliVersion: this.detector.getCachedVersion(agentPath), ...rest };
    const command = this.commandBuilder.buildQwenCommand(qwenOptions);
    // Every spawn that writes the folder-shared .qwen/settings.json (an
    // events pipeline, or MCP wiring on a Qwen without --mcp-config) holds it
    // until its session releases.
    if (this.commandBuilder.shouldWriteMergedSettings(qwenOptions)) {
      this.hookHolds.retain(options.ptySessionId, options.cwd);
    }
    return command;
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return this.commandBuilder.interpolateTemplate(template, variables);
  }

  /**
   * Runtime strategy: how Qwen Code exposes activity state and session IDs.
   *
   * - Activity: hook-based primary (Qwen's Claude-named hook events:
   *   PreToolUse, PostToolUse, Stop, PermissionRequest, ...), with PTY
   *   silence-timer fallback if hooks fail at runtime. The sessionHistory hook provides the
   *   authoritative model + tokens stream from Qwen's native chat file.
   * - Session ID: caller-owned via `--session-id <uuid>` (Qwen 0.15.3+
   *   accepts a UUID as caller-owned, mutex with --continue / --resume).
   *   The fromHook and fromOutput captures stay as belt-and-suspenders
   *   in case some forks emit a different ID; they should be no-ops
   *   when the caller-supplied UUID matches. fromOutput accepts either
   *   `qwen` or `gemini` as the binary name in the resume regex - some
   *   fork builds still print the upstream string.
   * - sessionHistory: tails <runtime>/projects/<sanitizeCwd(cwd)>/chats/<sessionId>.jsonl (qwenChatsDir)
   *   (append-only JSONL, one event per line) and walks lines backwards
   *   to extract model + tokens + contextWindowSize from the most recent
   *   assistant event. See QwenSessionHistoryParser.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    statusFile: {
      parseStatus: QwenStatusParser.parseStatus,
      parseEvent: QwenStatusParser.parseEvent,
      isFullRewrite: false,
      // Which SessionStart moved the conversation; with
      // `sessionId.followsSessionStartMoves` below, a /clear or /branch
      // switches the session's id.
      parseSessionStart: QwenStatusParser.parseSessionStart,
    },
    // Its turn-end hook reaches the engine as an Idle event.
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty((data: string) => {
      // Qwen Code shares Gemini's TUI rendering: box-drawing borders
      // (U+2570 ... U+2500 ... U+256F) close every interactive surface
      // (trust, prompt, auth dialogs). A closed box border in a chunk's
      // tail means the TUI has finished painting a frame and is waiting
      // for input. Use unicode escapes (not literal chars) to match the
      // Gemini adapter's convention and avoid editor / codepage display
      // ambiguity.
      const clean = data.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*[\x07\x1b]/g, '');
      return /\u2570[\u2500]+\u256F/.test(clean) || /I'm ready\./.test(clean);
    }),
    sessionId: {
      // Qwen's /clear and /branch start a new session id, and Qwen writes no
      // status file to carry it, so the SessionStart hook that names it
      // switches the session (statusFile.parseSessionStart).
      followsSessionStartMoves: true,
      fromHook(hookContext) {
        try {
          const context: unknown = JSON.parse(hookContext);
          // Guard against non-object values (e.g. hookContext === "null"
          // or "42" parses to a primitive). Object.keys() on a non-object
          // would throw; the typeof check below would still work but the
          // warn-log path needs a valid object.
          if (typeof context !== 'object' || context === null || Array.isArray(context)) {
            console.warn('[qwen] SessionStart hookContext was not a JSON object');
            return null;
          }
          const record = context as Record<string, unknown>;
          const sessionId = record.session_id ?? record.sessionId;
          if (typeof sessionId === 'string' && sessionId.length > 0) {
            console.log(`[qwen] Captured session ID from hook: ${sessionId.slice(0, 16)}...`);
            return sessionId;
          }
          console.warn(`[qwen] SessionStart hookContext missing session_id. Keys: ${Object.keys(record).join(', ')}`);
          return null;
        } catch {
          console.warn('[qwen] Failed to parse SessionStart hookContext');
          return null;
        }
      },
      fromOutput(data) {
        // Accept either `qwen --resume '<uuid>'` (rebranded build) or
        // `gemini --resume '<uuid>'` (some forks still emit the
        // upstream literal in the shutdown summary).
        const resumeMatch = data.match(/(?:qwen|gemini)\s+--resume\s+'?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'?/);
        if (resumeMatch) return resumeMatch[1];
        const headerMatch = data.match(/Session ID:\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
        return headerMatch ? headerMatch[1] : null;
      },
    },
    sessionHistory: {
      locate: QwenSessionHistoryParser.locate,
      parse: QwenSessionHistoryParser.parse,
      // Real Qwen 0.15.3 writes JSONL append-only (one event per line),
      // not whole-file JSON. The watcher should track a byte cursor and
      // only feed new bytes to parse(), not the full file every time.
      isFullRewrite: false,
    },
  };

  removeHooks(directory: string, sessionId?: string): void {
    const folder = this.hookHolds.release(sessionId, directory);
    // Null while another session in the folder still needs the file.
    if (folder) removeQwenHooks(folder);
  }

  getSubmissionVerifier(contextType: SubmissionContextType): SubmissionVerifier | null {
    if (contextType === 'command-injection') {
      // Qwen writes the user turn to chats/<sessionId>.jsonl on SUBMIT,
      // measured at 443-696ms and flat against a 13.5s turn. Unlike Codex it
      // also records slash input as a user turn, so slash auto_commands are
      // verifiable and no `canVerifySlashSubmission` opt-out is needed. See
      // command-injection-verifier.ts for the numbers.
      return createQwenCommandInjectionVerifier();
    }
    // 'paste': Qwen Code's UserPromptSubmit hook reports EventType.Prompt,
    // but coordinating hook-based paste confirmation with
    // JSONL parsing is complex; the paste engine's activity and data-floor
    // backstops cover it.
    return null;
  }

  /**
   * CONFIRM-ONLY. The latency is measured, but this verifier has never met a
   * live Qwen session inside the app, and its path is built from a CAPTURED
   * session id. That is the failure this codebase has already shipped once:
   * Gemini's capture regex stopped matching when the CLI renamed its files and
   * nobody noticed, because nothing depended on it. Now something would - a
   * capture miss means the path never resolves, the verifier never confirms,
   * and every auto_command escalates into a restart.
   */
  canEscalateOnVerificationFailure(): boolean {
    return false;
  }

  getExitSequence(): string[] {
    return ['\x03', '/quit\r'];
  }

  detectFirstOutput(data: string): boolean {
    // Qwen Code (like Gemini) hides the cursor when its TUI takes over
    // the terminal. Detecting ESC[?25l fires after the shell prompt
    // noise but before the TUI draws the startup banner, which keeps
    // the shell command hidden behind the shimmer overlay.
    return data.includes('\x1b[?25l');
  }

  async locateSessionHistoryFile(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<string | null> {
    // A Qwen on a host (#913): its chat is copied into this computer's mirror (`remoteTranscriptFiles`), so the
    // conversation readers look at what has arrived, once. Never a wait, since the copy starts with the session.
    // The live telemetry reader keeps answering null for a host (`QwenSessionHistoryParser.locate`).
    if (place?.kind === 'ssh') {
      const arrived = locateQwenTranscriptFile(agentSessionId, cwd, place);
      return fs.existsSync(arrived) ? arrived : null;
    }
    return QwenSessionHistoryParser.locate({ agentSessionId, cwd, cliTarget: toStoredCliTarget(place ?? null) });
  }

  async parseTranscript(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<ParsedTranscript> {
    const filePath = locateQwenTranscriptFile(agentSessionId, cwd, place ?? null);
    const entries = await parseQwenTranscript(agentSessionId, filePath);
    return { entries, sourcePath: filePath };
  }

  /** One page of the transcript's history for the Conversation viewer. */
  readTranscriptPage(
    agentSessionId: string,
    cwd: string,
    request: TranscriptPageReadRequest,
    place?: CliPlace | null,
  ): Promise<TranscriptPageReadResult> {
    return readQwenTranscriptPage(agentSessionId, locateQwenTranscriptFile(agentSessionId, cwd, place ?? null), request);
  }

  /** One bounded window of the chat, for the conversation indexer's whole-file walk (transcript-parser.ts). */
  async parseTranscriptWindow(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    maxBytes: number,
    _attributedMessageIds?: Set<string>,
    place?: CliPlace | null,
  ): Promise<ParsedTranscriptWindow> {
    const filePath = locateQwenTranscriptFile(agentSessionId, cwd, place ?? null);
    const window = await parseQwenTranscriptWindow(agentSessionId, filePath, startByte, maxBytes);
    return { ...window, sourcePath: filePath };
  }

  /** The tool reads honor a run's `sinceMs`/`untilMs`: every record is timestamped. */
  readonly scopesTranscriptReadsByTime = true;

  /**
   * Lifetime tokens, tool calls and result-token estimates from Qwen's own
   * chat (transcript-metrics.ts). A `--resume` appends to the same file, so
   * the tool reads are scoped to one run by time.
   */
  async transcriptUsage(input: RunTranscriptInput): Promise<TranscriptUsage | null> {
    const filePath = await resolveRunTranscriptPath(input, locateQwenTranscriptFile);
    return filePath ? parseQwenTranscriptUsage(filePath) : null;
  }

  async transcriptToolCounts(input: TranscriptWindowReadInput): Promise<TranscriptToolCounts | null> {
    const filePath = await resolveRunTranscriptPath(input, locateQwenTranscriptFile);
    return filePath ? parseQwenTranscriptToolCounts(filePath, input.sinceMs, input.untilMs) : null;
  }

  async transcriptToolResultTokens(input: TranscriptWindowReadInput): Promise<Record<string, number> | null> {
    const filePath = await resolveRunTranscriptPath(input, locateQwenTranscriptFile);
    return filePath ? parseQwenTranscriptToolResultTokens(filePath, input.sinceMs, input.untilMs) : null;
  }

  /**
   * A resume of a deleted chat exits with "No saved session found with ID"
   * (https://github.com/QwenLM/qwen-code/blob/v0.26.6/packages/cli/src/config/config.ts);
   * proven gone, it starts fresh from a recap instead (conversation-gone.ts).
   */
  proveConversationGone(params: {
    agentSessionId: string;
    reportedPaths: ReadonlyArray<string>;
    cwd: string;
    place?: CliPlace | null;
  }): Promise<boolean> {
    return proveQwenConversationGone(params);
  }

  /** Staleness signature for the session's `subagents/<sessionId>/` folder (subagent-usage.ts). */
  statSubagentTranscripts(agentSessionId: string, cwd: string, place?: CliPlace | null): SubagentTranscriptSignature | null {
    return statQwenSubagentDir(qwenSubagentDir(agentSessionId, cwd, place ?? null));
  }

  /** Every subagent's tokens for the session, one turn per API response (subagent-usage.ts). */
  parseSubagentUsage(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<ParsedSubagentUsage> {
    return parseQwenSubagentUsage(agentSessionId, cwd, place ?? null);
  }

  /**
   * Qwen starts a subagent with its `agent` tool (`task` is a legacy alias;
   * https://github.com/QwenLM/qwen-code/blob/v0.26.6/packages/core/src/tools/tool-names.ts),
   * and a subagent's sidecar names that call's id as `toolUseId`.
   */
  readonly subagentSpawnToolName = QWEN_SUBAGENT_TOOL;

  /**
   * Qwen's file-changing tools and the field naming the file
   * (https://github.com/QwenLM/qwen-code/blob/v0.26.6/packages/core/src/tools/edit.ts,
   * write-file.ts and tool-names.ts in the same folder): `edit` (and its
   * legacy alias `replace`), `write_file`, `notebook_edit`.
   */
  readonly fileChangeTools = [
    { tool: 'edit', pathField: 'file_path' },
    { tool: 'replace', pathField: 'file_path' },
    { tool: 'write_file', pathField: 'file_path' },
    { tool: 'notebook_edit', pathField: 'notebook_path' },
  ];

  /**
   * The `--model` the command carries, so a card names its model before the
   * first assistant record reports one. The raw id is the label: Qwen serves
   * many providers' ids, and no derivation reads well for all of them. Only
   * the flag region is searched (before the `-i`/`-p` prompt), so a prompt
   * containing `--model <word>` is never read as the flag.
   */
  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    const promptFlag = command.search(/\s-[ip]\s/);
    const flagRegion = promptFlag === -1 ? command : command.slice(0, promptFlag);
    const match = flagRegion.match(/--model\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
    const id = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
    if (!id) return null;
    return { id, displayName: id };
  }

  async discoverCapabilities(cliPath: string): Promise<AgentCapabilities> {
    return discoverQwenCapabilities(cliPath);
  }

  getInjectionSequence(spec: SettingsChangeSpec): string[] {
    const sequence: string[] = [];
    // Qwen Code supports `/model <model>` slash command for live model switching
    if (spec.modelChanged && spec.model) {
      sequence.push(`/model ${spec.model}`);
    }
    // Qwen has no effort concept, so skip effort handling
    return sequence;
  }

  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    // Qwen Code is a fork of gemini-cli. Headless mode triggers in non-TTY; we
    // request plain text to skip status JSON. `--chat-recording=false`, as the
    // answer run has it, so a title is not saved as a chat. Not plan mode: no
    // title has been measured on Qwen in it (the provider here returned 400).
    return runCliPrintSummarize({
      cliPath,
      args: ['--output-format', 'text', '--chat-recording=false', ...(options?.model ? ['--model', options.model] : [])],
      prompt: buildSummarizePrompt(prompt),
      cwd,
      // A Qwen installed in a WSL distro runs there.
      cliTarget: await resolveCliTarget(cliPath, true),
    });
  }

  readonly answerCapabilities = { streaming: false, search: false, model: true, effort: false };

  /**
   * Answer a question from retrieved conversation passages (Knowledge Graph Ask).
   *
   * Qwen is a gemini-cli fork, so it takes the same plan mode.
   *
   * The prompt, its rules and the retrieval budget are all built upstream and
   * handed over whole; this only decides the CLI's flags.
   *
   * `--chat-recording=false` keeps the question out of the user's Qwen
   * history. Without it every answer saved a chat under
   * `~/.qwen/projects/<cwd>/chats/`; with it nothing was written there or
   * under `~/.qwen/tmp` (measured on a run that reached the model).
   */
  async answerFromContext(
    prompt: string,
    cliPath: string,
    cwd: string,
    model?: string | null,
  ): Promise<string> {
    return runCliPrintAnswer({
      cliPath,
      // A Qwen installed in a WSL distro runs there.
      cliTarget: await resolveCliTarget(cliPath, true),
      // The model flag is OMITTED when none is chosen: passing an
      // empty value is an error, and the absence of the flag is what
      // "the agent's own default" means to the CLI.
      args: ['--output-format', 'text', '--approval-mode', 'plan', '--chat-recording=false', ...(model ? ['--model', model] : [])],
      prompt,
      cwd,
    });
  }

  /**
   * Qwen keys session chats (~/.qwen/projects/<slug>/), shell history
   * (~/.qwen/tmp/<hash>/), and trust (~/.qwen/trustedFolders.json) to the
   * absolute project path, all outside the project folder. Migrate them so
   * sessions stay resumable after a relocation. Best-effort and non-destructive;
   * see migrateQwenProjectData.
   */
  async onProjectRelocated(oldPath: string, newPath: string): Promise<void> {
    await migrateQwenProjectData(oldPath, newPath);
  }
}
