import { identifyGrokUserSetupFailure } from './startup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { execAsync, execFileAsync } from '../../../utility-process/off-main-exec';
import { quoteCmdExecutable } from '../../../../shared/utils/shell-quote';
import { GrokDetector } from './detector';
import { GrokCommandBuilder, grokMcpWiringEnabled } from './command-builder';
import { removeHooksFile, GROK_WSL_HOOK_COPY_NAME } from './hook-manager';
import type { RemoteFileDeclaration } from '../../shared/remote-files';
import { KANGENTIC_MCP_TOKEN_ENV, KANGENTIC_MCP_URL_ENV, removeMcpConfig, writeMcpConfig } from './mcp-config';
import { GrokStatusParser } from './status-parser';
import { GrokSessionHistoryParser, grokCachedModelDisplayName, grokModelDisplayName } from './session-history-parser';
import { parseGrokTranscript, parseGrokTranscriptWindow, readGrokTranscriptPage, grokTranscriptUsage, grokTranscriptToolCounts } from './transcript-parser';
import { createGrokCommandInjectionVerifier } from './command-injection-verifier';
import { discoverGrokCapabilities } from './capability-discovery';
import { ensureAnswerHomeTrust, ensureWorktreeTrust, isFolderTrusted, removeWorktreeTrust } from './trust-manager';
import { migrateGrokProjectData } from './project-relocation';
import {
  grokAgentHostTranscriptPath,
  grokChatHistoryPath,
  grokSessionDir,
  grokTranscriptReadPath,
  grokUpdatesJsonlPath,
  locateGrokTranscriptFile,
} from './session-paths';
import { GrokTuiParser } from './stream-parser';
import { runCliPrintSummarize, buildSummarizePrompt } from '../../shared/auto-name';
import {
  runCliPrintAnswer,
  createAnswerStreamReducer,
  extractLastTurnAnswer,
  forwardStreamLines,
  ANSWER_STREAM_OUTPUT_BUDGET,
} from '../../shared/cli-answer';
import { SharedFolderHolds } from '../../shared/shared-folder-holds';
import { execCliForTarget, placeFromStored, resolveCliTarget, type CliPlace, type CliTarget } from '../../shared/cli-target';
import { kangenticMcpServer, mcpBridgeScriptEnv, startRunMcpRelay } from '../../shared/kangentic-mcp-server';
import { answerHomeForPlace, withAnswerRunDirectory } from '../../shared/answer-run-directory';
import type {
  AgentAdapter,
  AgentInfo, DetectOptions,
  AnswerFromContextOptions,
  SpawnCommandOptions,
  SettingsChangeSpec,
  ParsedTranscript,
  ParsedTranscriptWindow,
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
  TranscriptUsage,
  TranscriptToolCounts,
  SessionUsagePatch,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';

/** The session id on a `streaming-messages-json` init line, or null. */
export function grokInitSessionId(line: string): string | null {
  if (!line.includes('"init"')) return null;
  try {
    const record = JSON.parse(line) as { type?: unknown; subtype?: unknown; session_id?: unknown };
    return record.type === 'system' && record.subtype === 'init' && typeof record.session_id === 'string'
      ? record.session_id
      : null;
  } catch {
    return null;
  }
}

/**
 * Remove one headless run's session folder from `~/.grok/sessions`. The id
 * becomes a path segment of a recursive delete, so only a plain id is trusted:
 * `..` would name the sessions folder itself. Best effort: a folder left
 * behind costs disk, not correctness.
 */
async function removeGrokSession(cwd: string, sessionId: string | null, place: CliPlace | null): Promise<void> {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return;
  // The retries ride out a Windows handle the exited run's files still hold.
  await fs.promises.rm(grokSessionDir(cwd, sessionId, place), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
}

/**
 * A value typed after a slash command must be one plain token: Grok reads the
 * words after `/model` as its window and effort, and a line break would submit
 * what follows as a prompt.
 */
const GROK_SLASH_ARGUMENT = /^[\w.:/@+-]+$/;

/**
 * Grok Build (xAI) adapter - the full Claude-class harness.
 *
 * Everything empirical in this adapter was verified against grok 1.0.0
 * (3cd0d0cbce) on Windows: flags via `grok --help`, the session store and
 * event formats from real on-disk sessions, hook delivery (all events,
 * including headless mode) via a live probe, and the TUI's first-output /
 * exit behavior via node-pty captures. Grok deliberately clones Claude
 * Code's surface - Claude-compatible hooks (10-hooks.md), the same
 * `--session-id` / `--resume` split, the same `--permission-mode`
 * vocabulary - which is what makes full parity reachable. The one
 * structural divergence: no statusline, so usage telemetry tails the
 * native `updates.jsonl` (Codex pattern) instead of a status bridge.
 * Members marked "Built from the docs" are not measurements; the "Built from
 * documentation" section of grok-build.md lists them and their doc sources.
 */
export class GrokAdapter implements AgentAdapter {
  readonly name = 'grok';
  /** Its hooks start the event bridge as a bare `node` (`AgentAdapter.hooksRunNode`). */
  readonly hooksRunNode = true;
  // Accounts are built (`accounts.ts`, `GROK_ACCOUNT_SUPPORT`) and not enabled: no session could be
  // run on the installed version. This adapter declares none until `grok login` and a session have
  // been run with `GROK_AUTH_PATH` set.
  readonly displayName = 'Grok Build';
  // The PreCompact hook (hook-manager.ts).
  readonly reportsCompaction = true;
  readonly sessionType = 'grok_agent';
  readonly processNames: readonly string[] = ['grok'];
  readonly supportsCallerSessionId = true;
  /**
   * Typed. `grok [PROMPT]` is "Initial prompt for the interactive session",
   * but neither `grok --help` nor its docs say it runs on a `--resume`, so a
   * message is typed in once the resume is ready.
   */
  readonly resumePromptDelivery = 'typed' as const;
  // A fixed `.grok/config.toml` block whose URL and token are env references,
  // filled per session by `buildEnv`. Grok reads it only in a folder the user
  // trusted (see trust-manager.ts).
  readonly kangenticMcp = 'per-session' as const;
  // `run_terminal_command` reports a background task's id in its result and
  // `kill_command_or_subagent` stops it (GROK_BACKGROUND_COMMAND_SPEC, measured
  // on 1.0.0). Grok's PostToolUse cannot add context, so there is no hint.
  readonly backgroundCommands = { source: 'hooks', launchHint: false } as const;
  /** A Grok installed in a WSL distro runs there (#286). */
  readonly supportsWslCli = true;
  /** On a host over SSH the CLI is `grok` from the host's own login PATH (#913). */
  readonly remoteCliName = 'grok';
  /**
   * The conversation's transcript on a host over SSH (#913), in this computer's mirror of the
   * host's home. Grok 2.x unified appends Cursor-format JSONL under
   * `~/.grok/agent-host/projects/<slug>/agent-transcripts/<id>/`. Grok 1.x still appends
   * `chat_history.jsonl` and `updates.jsonl` under `~/.grok/sessions/<cwd key>/<id>/`. Both
   * generations are named at spawn (the id is caller-owned) so a host on either layout is
   * copied; a missing file simply never sends chunks. `usage.json` and `grok-session-model`
   * are rewritten in place and are not tailed. The live telemetry reader stays off for a
   * host (it polls for a file that has not landed); occupancy and the live model come from
   * the TUI status bar instead (`streamOutput` / `usageFromOutput`).
   */
  remoteTranscriptFiles(options: { agentSessionId: string; cwd: string; cliTarget: StoredCliTarget }): readonly string[] {
    const place = placeFromStored(options.cliTarget);
    if (place?.kind !== 'ssh') return [];
    return [
      grokAgentHostTranscriptPath(options.cwd, options.agentSessionId, place),
      grokChatHistoryPath(options.cwd, options.agentSessionId, place),
      grokUpdatesJsonlPath(options.cwd, options.agentSessionId, place),
    ];
  }
  // `chat_history.jsonl` records carry no timestamps, so every entry is stamped with parse time.
  readonly transcriptHasTimestamps = false;
  /**
   * Grok's subagent tool (01-getting-started.md and 16-subagents.md shipped
   * with 1.0.0; 10-hooks.md aliases Claude's `Task` to it). Built from the
   * docs. The conversation indexer records a spawn link for each call, but
   * nothing attributes usage to one until Grok's subagent turns are parsed into
   * the usage ledger.
   */
  readonly subagentSpawnToolName = 'spawn_subagent';
  /**
   * `--permission-mode` accepts Kangentic's exact PermissionMode names
   * (verified in `grok --help`), so all six pass through 1:1. Internally
   * grok normalizes `acceptEdits`/`dontAsk` onto its own ladder
   * (`default | auto | plan | bypassPermissions`, per 10-hooks.md), with
   * `auto` as the nearest neighbor - the labels below describe grok's
   * behavior, not Claude's.
   */
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'plan', label: 'Plan Mode (read-only)' },
    { mode: 'default', label: 'Default (ask for approval)' },
    { mode: 'acceptEdits', label: 'Accept Edits' },
    { mode: 'auto', label: 'Auto (model decides when to ask)' },
    { mode: 'dontAsk', label: 'Never Ask (auto-deny)' },
    { mode: 'bypassPermissions', label: 'Dangerous Full Access' },
  ];
  readonly defaultPermission: PermissionMode = 'acceptEdits';

  private readonly detector = new GrokDetector();
  private readonly commandBuilder = new GrokCommandBuilder();
  // Sessions relying on the per-cwd `.grok/` wiring (hooks file + MCP
  // config block), per cwd. Both files are static and idempotently
  // rewritten on every spawn; the holds only guard REMOVAL, so concurrent
  // sessions in one cwd do not strip each other's wiring. See
  // SharedFolderHolds.
  private readonly wiringHolds = new SharedFolderHolds();

  /** See `startup-failure.ts`. */
  identifyUserSetupFailure(finalOutput: string): UserSetupMatch | null {
    return identifyGrokUserSetupFailure(finalOutput);
  }

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
  }

  /**
   * What a Grok on an SSH host edits outside the session folder: the trust store `ensureTrust` reads
   * and appends to, the user's project `config.toml` (a sentinel-delimited block is merged in and
   * stripped), Kangentic's own hooks file, and the hook script copy those hooks run. None holds a
   * token: the config block names the MCP URL and token as `${VAR}` references the session's
   * environment fills.
   */
  remoteFiles(): RemoteFileDeclaration {
    return {
      home: ['.grok/trusted_folders.toml'],
      project: ['.grok/config.toml', '.grok/hooks/kangentic.json', `.kangentic/${GROK_WSL_HOOK_COPY_NAME}`],
    };
  }

  /**
   * Pre-approve folder trust for Kangentic worktrees so project hooks and
   * the MCP block load without the user re-answering per task. Grok trust
   * cascades from the project root, so this is a no-op in the common
   * steady state; see trust-manager.ts for the full policy. A Grok in a WSL
   * distro is trusted in the distro's store.
   */
  async ensureTrust(workingDirectory: string, place?: CliPlace | null): Promise<void> {
    await ensureWorktreeTrust(workingDirectory, place ?? null);
  }

  /**
   * Grok loads a project's MCP servers only in a folder its user trusted, and
   * `ensureTrust` decides that only for a Kangentic worktree. In a project root
   * the user has not trusted, the session would start without Kangentic's tools.
   */
  kangenticMcpBlockedReason(workingDirectory: string, place?: CliPlace | null): string | null {
    // A host's trust file is on the host. This computer holds only a mirror, filled for a spawn and
    // empty otherwise, so it can never prove the folder untrusted: say nothing rather than guess.
    if (place?.kind === 'ssh') return null;
    if (isFolderTrusted(workingDirectory, place ?? null)) return null;
    return translateText(msg`${{ agentName: this.displayName }} loads Kangentic's tools only in a folder you trusted in it. Trust ${{ folderPath: path.resolve(workingDirectory) }} in grok, then close Settings to retry.`);
  }

  buildCommand(options: SpawnCommandOptions): string {
    const { agentPath, ...rest } = options;
    const grokOptions = { grokPath: agentPath, ...rest, standalone: options.account?.kind === 'folder' };
    const command = this.commandBuilder.buildGrokCommand(grokOptions);
    if (options.eventsOutputPath || grokMcpWiringEnabled(grokOptions)) {
      this.wiringHolds.retain(options.ptySessionId, options.cwd);
    }
    return command;
  }

  /**
   * Per-session values delivered through the PTY environment so the two
   * per-cwd files stay static: the events.jsonl path for the hook bridge's
   * `env:` sentinel, and the MCP URL + token that grok's documented
   * `${VAR}` expansion dereferences inside the config block. The token and
   * the caller-session URL never touch argv or disk.
   */
  buildEnv(options: SpawnCommandOptions): Record<string, string> | null {
    const { agentPath, ...rest } = options;
    return this.commandBuilder.buildGrokEnv({ grokPath: agentPath, ...rest });
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return this.commandBuilder.interpolateTemplate(template, variables);
  }

  /**
   * Runtime strategy.
   *
   * - Activity: hooks are the primary source (verified live: grok fires the
   *   full Claude-compatible event set, headless included), with the PTY
   *   silence timer as fallback for the cases where project hooks silently
   *   do not load (an undecided/untrusted project root). No `detectIdle`
   *   regex: grok's TUI keeps its `❯` prompt visible during active work,
   *   the same always-visible-prompt trap that made Codex's `›` oscillate.
   * - statusFile: no statusline (`parseStatus` -> null); `parseEvent`
   *   decodes the live hook-driven events.jsonl.
   * - sessionHistory: tails `updates.jsonl` for usage telemetry (model,
   *   running context total, cumulative cost) plus idempotent activity
   *   hints as a hook backstop. It deliberately emits NO tool events -
   *   hooks own those, and a second emitter would double-count
   *   ToolStart/ToolEnd pairs in the engine. Off for an SSH host (the
   *   file lives there).
   * - streamOutput: Grok 2.x unified paints occupancy as a compact
   *   fraction in the header (`17k / 256k`) and the model on the footer
   *   (`Grok 4.6 (high) · always-approve`). Some earlier paints used
   *   Cursor's `Grok 4.6 · 7.8%`. Occupancy and the live model come from
   *   that paint. No events: hooks own those. `suppressesPtyFallback`
   *   is false so a TUI paint does not turn off the PTY tracker Grok
   *   needs when project hooks have not loaded.
   * - sessionId: omitted entirely - the UUID is caller-owned (`-s` at
   *   spawn), so there is nothing to capture.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    // Its turn-end hook reaches the engine as an Idle event.
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
    statusFile: {
      parseStatus: GrokStatusParser.parseStatus,
      parseEvent: GrokStatusParser.parseEvent,
      isFullRewrite: false,
    },
    sessionHistory: {
      locate: GrokSessionHistoryParser.locate,
      parse: GrokSessionHistoryParser.parse,
      isFullRewrite: false,
    },
    streamOutput: {
      createParser: () => new GrokTuiParser(),
      suppressesPtyFallback: false,
    },
  };

  removeHooks(directory: string, sessionId?: string): void {
    const folder = this.wiringHolds.release(sessionId, directory);
    // Null while another session in this cwd still needs the wiring.
    if (!folder) return;
    removeHooksFile(folder);
    removeMcpConfig(folder);
  }

  detectFirstOutput(data: string): boolean {
    // Grok hides the cursor in its very first output chunk (verified via
    // node-pty: ESC[?25l arrives before the alt-screen switch and the
    // banner), the same signature Codex and Droid key on.
    return data.includes('\x1b[?25l');
  }

  getExitSequence(): string[] {
    // Ctrl+C interrupts in-flight work; `/quit` exits cleanly (verified:
    // exit code 0) and prints the conversation dump that transcript
    // cleanup anchors on. Session state is flushed continuously to
    // updates.jsonl either way.
    return ['\x03', '/quit\r'];
  }

  /**
   * Strictly cwd-scoped fast existence probe (the Claude pattern). This
   * MUST NOT reuse `GrokSessionHistoryParser.locate`: that attach-time
   * locator polls up to ~60s and falls back to a cross-cwd sessions-root
   * scan, and callers of this method depend on both properties being
   * absent - `resume-id-reconcile` documents it as "a fast existence
   * probe", and `resume-cwd-migration` uses it as the "already reachable
   * from the NEW cwd?" gate, where a cross-cwd match on the OLD cwd's
   * store would falsely skip the migration and `--resume` would start
   * empty.
   *
   * It names the file `parseTranscriptWindow` walks: the 2.x agent-host
   * JSONL when that file is on disk, else 1.x `chat_history.jsonl`. The
   * index, the archive and the message trail size and offset the file this
   * returns, and offsets into one file are wrong for the other. Telemetry
   * still tails `updates.jsonl` through `runtime.sessionHistory`'s own
   * locator (off for an SSH host).
   */
  async locateSessionHistoryFile(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<string | null> {
    return locateGrokTranscriptFile(cwd, agentSessionId, place ?? null);
  }

  async parseTranscript(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<ParsedTranscript> {
    return parseGrokTranscript(agentSessionId, cwd, place ?? null);
  }

  /**
   * One bounded window of the conversation JSONL, so the conversation index
   * and the transcript archive cover the whole conversation rather than its
   * tail. Grok reports no usage per line, so the attribution carry is not
   * used.
   */
  async parseTranscriptWindow(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    maxBytes: number,
    _attributedMessageIds?: Set<string>,
    place?: CliPlace | null,
  ): Promise<ParsedTranscriptWindow> {
    return parseGrokTranscriptWindow(
      agentSessionId,
      grokTranscriptReadPath(cwd, agentSessionId, place ?? null),
      startByte,
      maxBytes,
    );
  }

  /** One page of the transcript's history for the Conversation viewer. */
  readTranscriptPage(
    agentSessionId: string,
    cwd: string,
    request: TranscriptPageReadRequest,
    place?: CliPlace | null,
  ): Promise<TranscriptPageReadResult> {
    return readGrokTranscriptPage(agentSessionId, grokTranscriptReadPath(cwd, agentSessionId, place ?? null), request);
  }

  /**
   * Occupancy and live model from a chunk of Grok 2.x unified's TUI. A
   * take-back feeds the current screen, which still holds `17k / 256k` and
   * `Grok 4.6 (high) · always-approve` while the agent is quiet. Events in
   * the chunk are ignored: they already happened, and this parser emits none.
   */
  usageFromOutput(data: string): SessionUsagePatch | null {
    return new GrokTuiParser().parseTelemetry(data)?.usage ?? null;
  }

  /**
   * Lifetime token totals from the last `turn_completed.usage` in
   * `updates.jsonl` - session-cumulative by measurement, exactly what the
   * lifetime rollup wants (see transcript-parser.ts).
   */
  async transcriptUsage(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    place?: CliPlace | null;
  }): Promise<TranscriptUsage | null> {
    if (!input.agentSessionId || !input.cwd) return null;
    return grokTranscriptUsage(input.agentSessionId, input.cwd, input.place ?? null);
  }

  async transcriptToolCounts(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    place?: CliPlace | null;
  }): Promise<TranscriptToolCounts | null> {
    if (!input.agentSessionId || !input.cwd) return null;
    return grokTranscriptToolCounts(input.agentSessionId, input.cwd, input.place ?? null);
  }

  getSubmissionVerifier(contextType: SubmissionContextType): SubmissionVerifier | null {
    if (contextType === 'command-injection') {
      // chat_history.jsonl flushes the user turn on SUBMIT - measured at
      // 313ms against a 2.1s turn (see command-injection-verifier.ts).
      return createGrokCommandInjectionVerifier();
    }
    // 'paste': the hook pipeline's activity backstop covers it, matching
    // Claude's reasoning.
    return null;
  }

  /**
   * Slash input is handled in the TUI (a `/quit` opens the command palette
   * and never becomes a conversation turn - observed in the PTY capture),
   * so absence from chat_history cannot distinguish "rejected" from "ran
   * client-side". Same verdict as Codex; slash auto_commands stay
   * unverified rather than risking a destructive escalation.
   */
  canVerifySlashSubmission(): boolean {
    return false;
  }

  /**
   * CONFIRM-ONLY: the verifier confirms deliveries and drives
   * retry-on-Enter, but never authorizes a session restart. Escalation
   * needs the mock-CLI end-to-end proof (docs/architecture/automations/command-injection-support-matrix.md), and
   * grok's history records carry no timestamps to bound the match window -
   * see command-injection-verifier.ts.
   */
  canEscalateOnVerificationFailure(): boolean {
    return false;
  }

  async discoverCapabilities(cliPath: string, forceRefresh?: boolean): Promise<AgentCapabilities> {
    return discoverGrokCapabilities(cliPath, forceRefresh);
  }

  /**
   * The Command Terminal's live model and effort swap, through Grok's own
   * slash commands (04-slash-commands.md shipped with 1.0.0): `/model <name>`
   * takes a model id, and `/effort <level>` sets the current model's effort.
   * `/model` gets the id alone: the arguments after it changed by 1.0.45
   * (model, then window, then effort), and an id alone reads the same in both.
   * Model first, so the effort lands on the model that should carry it.
   *
   * Built from the docs; not yet typed into a running Grok. Its only caller
   * types it unverified (`verify: 'none'`), so `canVerifySlashSubmission`
   * does not apply; that governs a task's auto_commands. A task session never
   * asks: it restarts with `--model` / `--reasoning-effort`. A value that is
   * not one plain token (`GROK_SLASH_ARGUMENT`) is not typed at all.
   */
  getInjectionSequence(spec: SettingsChangeSpec): string[] {
    const sequence: string[] = [];
    if (spec.modelChanged && spec.model && GROK_SLASH_ARGUMENT.test(spec.model)) sequence.push(`/model ${spec.model}`);
    if (spec.effortChanged && spec.effort && GROK_SLASH_ARGUMENT.test(spec.effort)) sequence.push(`/effort ${spec.effort}`);
    return sequence;
  }

  /** A learned model id's name from Grok's own models cache, or null when the cache does not name it. */
  modelDisplayName(modelId: string): string | null {
    return grokCachedModelDisplayName(modelId);
  }

  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    // Search only the flag region before the end-of-options `--` marker the
    // builder emits ahead of the prompt, so a task text containing a literal
    // `--model <word>` is never misread as a real flag (the
    // parseModelFromClaudeCommand precedent). The alternation accepts the
    // single quotes quoteArg emits on unix-like shells as well as double
    // quotes and bare tokens.
    const endOfOptions = command.search(/\s--\s/);
    const flagRegion = endOfOptions === -1 ? command : command.slice(0, endOfOptions);
    const match = flagRegion.match(/--model\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
    const id = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
    if (!id) return null;
    return { id, displayName: grokModelDisplayName(id) };
  }

  /**
   * Auth probe via `grok models`, which prints "You are not authenticated."
   * from local state (no network round-trip observed; the model list comes
   * from grok's cache). Note grok currently serves a free tier without
   * login, so `false` here means "not signed in", not "unusable". It asks
   * the CLI the project detected, not the one on PATH, and a Grok in a WSL
   * distro in the distro.
   */
  async probeAuth(cliPath: string): Promise<boolean | null> {
    try {
      const target = await resolveCliTarget(cliPath, true);
      const output = target
        ? (await execCliForTarget(target, ['models'], { timeout: 5000 })).stdout
        : process.platform === 'win32'
        ? (await execAsync(`${quoteCmdExecutable(cliPath)} models`, { timeout: 5000, windowsHide: true })).stdout
        : (await execFileAsync(cliPath, ['models'], { timeout: 5000 })).stdout;
      return !/not authenticated/i.test(output);
    } catch {
      return null;
    }
  }

  /**
   * One-shot title generation via the verified headless mode, on the answer
   * run's model and effort flags and its deny rules. A user's
   * `permission_mode = "always-approve"` let the plain run write files and run
   * commands; the deny rules are the one control that beats it (see
   * `answerFromContext`).
   *
   * The run names its own session (`-s <uuid>`), and that session's folder in
   * `~/.grok/sessions` is removed afterwards, as the answer run removes its
   * own. 17-sessions.md (shipped with 1.0.0) documents `-s` for a headless
   * run: "only to create a new session with a UUID". Built from the docs; the
   * CLI here is too old to reach xAI's API.
   */
  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    const cliTarget = await resolveCliTarget(cliPath, true);
    const sessionId = randomUUID();
    try {
      return await runCliPrintSummarize({
        cliPath,
        args: [
          '--output-format', 'plain',
          '--deny', 'Write',
          '--deny', 'Edit',
          '--deny', 'Bash',
          '--no-subagents',
          '--disable-web-search',
          '--no-memory',
          ...(options?.model ? ['--model', options.model] : []),
          ...(options?.effort ? ['--reasoning-effort', options.effort] : []),
          '-s', sessionId,
          '-p',
        ],
        prompt: buildSummarizePrompt(prompt),
        cwd,
        promptVia: 'arg',
        // A Grok installed in a WSL distro runs there.
        cliTarget,
      });
    } finally {
      await removeGrokSession(cwd, sessionId, cliTarget);
    }
  }

  readonly answerCapabilities = { streaming: true, search: true, model: true, effort: true, defaultEffort: 'low' };

  /**
   * Answer a question from retrieved conversation passages (Knowledge Graph Ask).
   *
   * READ-ONLY IS THE DENY RULES, and nothing else holds. The shipped call made
   * no edits "unless told to", which was measured wrong: asked to create a
   * file, it created it. A user whose `~/.grok/config.toml` sets
   * `permission_mode = "always-approve"` (Grok's own setup offers it) wins over
   * `--permission-mode plan` and `dontAsk`, and `--tools ''` does not remove the
   * write tool. `--deny` rules are the one control that beat that setting: deny
   * wins over allow and over always-approve, and the probe's write and shell
   * command were both refused. `--no-subagents` keeps a spawned helper from
   * carrying the question somewhere the rules were never checked.
   *
   * The prompt goes in a FILE. An answer prompt runs to about 50k characters,
   * past the Windows command-line limit, and `-p` has no stdin form (`-p -`
   * reads a literal dash). With `--prompt-file`, Grok keeps the head of a long
   * prompt and has its agent read the rest from disk, which costs one tool turn
   * and its narration ("I'll look up row 377..."). So the answer is the LAST
   * assistant turn of a stream-json transcript, whose envelope and file read
   * need the stream-sized stdout budget.
   *
   * STREAMING: `streaming-messages-json` is the Anthropic Messages wire format,
   * and `--include-partial-messages` adds the text deltas, so Claude's reducer
   * reads it unchanged (measured on grok 1.0.0: first text delta at 1.9 s).
   *
   * SEARCH: Grok has no per-run MCP flag. It reads `<cwd>/.grok/config.toml`,
   * but only in a TRUSTED folder: untrusted, the server silently never starts
   * ("No MCP tools are available in this session", measured). So the answer
   * home gets one trust entry, once (`ensureAnswerHomeTrust`), and the same
   * static managed block interactive sessions use, whose `${VAR}` references
   * Grok expands from the process environment: the URL and token reach the
   * run through `env`, never through a file. `--trust` also starts the server,
   * and was rejected: it records the folder in the user's trust store, one
   * entry per question. Grok loads MCP tools deferred, so the agent reaches
   * ours through its `search_tool` and `use_tool` pair; the trace sees the
   * search either way, since the server reports it.
   *
   * `--disable-web-search` and `--no-memory`: an answer draws only on its
   * prompt and our search, so the web and the user's cross-session memory stay
   * out of it. And the session the run leaves in `~/.grok/sessions` is removed
   * after it (Grok has no no-persistence flag); only the one this run created,
   * named by the stream's init line.
   *
   * A Grok installed in a WSL distro runs there, from its own answer home
   * (`answerHomeForPlace`), trusted in the distro's store, and on NAT
   * networking reaches the search tool through the bridge block, whose relay
   * lives as long as this one call.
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
    const cliTarget = await resolveCliTarget(cliPath, true);
    const answerHome = answerHomeForPlace(cwd, cliTarget);
    if (!retrieval) {
      if (cliTarget) await fs.promises.mkdir(answerHome, { recursive: true });
      return this.runAnswer({ prompt, cliPath, cliTarget, cwd: answerHome, model, options, env: null });
    }
    // Only a bridge writes into the directory: a CLI that dials the URL needs
    // none, so a run on this machine without one is not given one.
    const inRunDirectory = <T>(work: (directory: string) => Promise<T>): Promise<T> =>
      options?.runDirectory || !cliTarget ? work(options?.runDirectory ?? answerHome) : withAnswerRunDirectory(work);
    return inRunDirectory(async (runDirectory) => {
      const server = kangenticMcpServer({ url: retrieval.url, token: retrieval.token, place: cliTarget, directory: runDirectory });
      await ensureAnswerHomeTrust(answerHome, cliTarget);
      writeMcpConfig(answerHome, server.kind === 'stdio' ? 'bridge' : 'url');
      const env = {
        [KANGENTIC_MCP_URL_ENV]: retrieval.url,
        [KANGENTIC_MCP_TOKEN_ENV]: retrieval.token,
        ...(server.kind === 'stdio' && cliTarget ? mcpBridgeScriptEnv(runDirectory, cliTarget) : {}),
      };
      const stopRelay = startRunMcpRelay(runDirectory, server);
      try {
        return await this.runAnswer({ prompt, cliPath, cliTarget, cwd: answerHome, model, options, env });
      } finally {
        stopRelay();
      }
    });
  }

  /** One headless answer run, and the removal of the session it leaves. */
  private async runAnswer(input: {
    prompt: string;
    cliPath: string;
    cliTarget: CliTarget | null;
    cwd: string;
    model: string | null | undefined;
    options: AnswerFromContextOptions | undefined;
    /** The search server's variables, or null for a run without search. */
    env: Record<string, string> | null;
  }): Promise<string> {
    const { prompt, cliPath, cliTarget, cwd, model, options } = input;
    const onEvent = options?.onEvent;
    let sessionId: string | null = null;
    const reduce = createAnswerStreamReducer();
    const onChunk = forwardStreamLines((line) => {
      sessionId ??= grokInitSessionId(line);
      if (onEvent) for (const event of reduce(line)) onEvent(event);
    });
    try {
      return await runCliPrintAnswer({
        cliPath,
        cliTarget,
        // The model and effort flags are OMITTED when none is chosen: passing an
        // empty value is an error.
        args: [
          '--output-format', 'streaming-messages-json',
          ...(onEvent ? ['--include-partial-messages'] : []),
          '--deny', 'Write',
          '--deny', 'Edit',
          '--deny', 'Bash',
          '--no-subagents',
          '--disable-web-search',
          '--no-memory',
          ...(model ? ['--model', model] : []),
          ...(options?.effort ? ['--reasoning-effort', options.effort] : []),
        ],
        prompt,
        cwd,
        promptVia: 'file',
        promptFileFlag: '--prompt-file',
        promptDirectory: options?.runDirectory ?? cwd,
        extractRaw: extractLastTurnAnswer,
        outputBudget: ANSWER_STREAM_OUTPUT_BUDGET,
        onChunk,
        ...(input.env ? { env: input.env } : {}),
      });
    } finally {
      // The id comes off the CLI's own output; the helper trusts only a plain one.
      await removeGrokSession(cwd, sessionId, cliTarget);
    }
  }

  /** Drop the per-worktree trust entry when Kangentic deletes the worktree, in the distro's store for `place`. */
  async onWorktreeRemoved(worktreePath: string, place?: CliPlace | null): Promise<void> {
    await removeWorktreeTrust(worktreePath, place ?? null);
  }

  /** Rename the encoded per-cwd session store and rewrite trust paths. */
  async onProjectRelocated(oldPath: string, newPath: string): Promise<void> {
    await migrateGrokProjectData(oldPath, newPath);
  }
}
