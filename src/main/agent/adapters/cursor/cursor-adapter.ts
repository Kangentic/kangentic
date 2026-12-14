import { identifyCursorUserSetupFailure } from './startup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import fs from 'node:fs';
import path from 'node:path';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { execAsync, execFileAsync } from '../../../utility-process/off-main-exec';
import { AgentDetector } from '../../shared/agent-detector';
import { DiscoveryWarmup, SPAWN_DISCOVERY_SETTLE_MS } from '../../shared/discovery-warmup';
import { interpolateTemplate } from '../../shared/template-utils';
import { quoteArg, isUnixLikeShell } from '../../../shared/paths';
import { quoteCmdExecutable } from '../../../../shared/utils/shell-quote';
import { CursorStreamParser } from './stream-parser';
import { runCliPrintSummarize, buildSummarizePrompt } from '../../shared/auto-name';
import { runCliPrintAnswer, forwardStreamLines, ANSWER_STREAM_OUTPUT_BUDGET } from '../../shared/cli-answer';
import { SharedFolderHolds } from '../../shared/shared-folder-holds';
import type { RemoteFileDeclaration } from '../../shared/remote-files';
import { execCliForTarget, placeFromStored, resolveCliTarget, type CliPlace, type CliTarget } from '../../shared/cli-target';
import { kangenticMcpServer, mcpBridgeScriptEnv, startRunMcpRelay } from '../../shared/kangentic-mcp-server';
import { withAnswerRunDirectory } from '../../shared/answer-run-directory';
import { cachedCursorModelDisplayName, discoverCursorCapabilities, resolveCachedCursorModel } from './capability-discovery';
import {
  CURSOR_HOOK_EVENTS_ENV,
  CURSOR_WSL_HOOK_COPY_NAME,
  CURSOR_WSL_HOOK_FLAG,
  cursorSessionIdFromHook,
  parseCursorHookEvent,
  removeCursorProjectHooks,
  writeCursorProjectHooks,
} from './hook-config';
import { createCursorAnswerReducer, cursorInitSessionId, extractCursorAnswer } from './answer-stream';
import {
  CURSOR_KANGENTIC_MCP_ENTRY,
  CURSOR_MCP_TOKEN_ENV,
  CURSOR_MCP_URL_ENV,
  cursorAnswerHome,
  cursorKangenticMcpEntry,
  removeCursorChat,
  writeCursorAnswerWorkspace,
  type CursorKangenticMcpEntry,
} from './answer-workspace';
import { cursorProjectMcpConfigProblem, removeCursorProjectMcpConfig, writeCursorProjectMcpConfig } from './project-mcp-config';
import { cursorTranscriptFilePath, locateCursorTranscriptFile, resolveCursorTranscriptReadPath } from './session-paths';
import { parseCursorTranscript, readCursorTranscriptPage } from './transcript-parser';
import type { AgentAdapter, AgentInfo, DetectOptions, AnswerFromContextOptions, FreshLaunch, ParsedTranscript, SpawnCommandOptions, SettingsChangeSpec, SummarizeOptions, TranscriptPageReadRequest, TranscriptPageReadResult } from '../../agent-adapter';
import type {
  AgentCapabilities,
  AgentPermissionEntry,
  PermissionMode,
  AdapterRuntimeStrategy,
  SessionUsage,
  SessionUsagePatch,
  SessionContext,
  SessionAttachment,
  SessionIdCreation,
  StoredCliTarget,
  SubmissionContextType,
  SubmissionVerifier,
} from '../../../../shared/types';
import { ActivityDetection } from '../../../../shared/types';
import type { KeyFileAccountSupport } from '../../../accounts/account-support';


/** Kangentic's MCP server is wired when it is on and both its URL and token are known (the server refuses a request without the token). */
function cursorMcpWiringEnabled(
  options: SpawnCommandOptions,
): options is SpawnCommandOptions & { mcpServerUrl: string; mcpServerToken: string } {
  return options.mcpServerEnabled !== false && Boolean(options.mcpServerUrl) && Boolean(options.mcpServerToken);
}

/**
 * The entry a session's folder gets. A Cursor in a WSL distro on NAT
 * networking gets the bridge, prepared in the session's own directory, whose
 * relay the session's spawn attaches. Null when that cannot be written: the
 * session then starts without Kangentic's tools, as one whose server failed
 * to start would.
 */
function cursorSessionMcpEntry(
  options: SpawnCommandOptions & { mcpServerUrl: string; mcpServerToken: string },
): CursorKangenticMcpEntry | null {
  const place = options.cliTarget ?? null;
  if (!place) return CURSOR_KANGENTIC_MCP_ENTRY;
  if (!options.eventsOutputPath) return null;
  try {
    return cursorKangenticMcpEntry(kangenticMcpServer({
      url: options.mcpServerUrl,
      token: options.mcpServerToken,
      place,
      directory: path.dirname(options.eventsOutputPath),
    }));
  } catch (error) {
    console.warn('[cursor] Could not prepare the WSL MCP bridge; the session runs without Kangentic tools:', error);
    return null;
  }
}

/**
 * Run `<cursorPath> <args>` and return stdout. `args` are fixed words, never
 * user text, so the Windows command line joins them as they are.
 *
 * On Windows, npm/installer-generated shims (`agent.cmd`, `agent.bat`)
 * cannot be invoked via `execFile` directly since Node's CVE-2024-27980
 * mitigation refuses to execute .cmd/.bat without a shell. We use `exec`
 * with a quoted command string on Windows (same pattern as
 * `shared/exec-version.ts`) and keep `execFile` on macOS/Linux where
 * the binary is a native ELF/Mach-O. A Cursor installed in a WSL distro
 * (`target`) runs there, through `wsl.exe`, in the distro's view of
 * `workingDirectory`.
 */
async function runCursorCli(
  cursorPath: string,
  args: readonly string[],
  options: { timeoutMs: number; workingDirectory?: string; target?: CliTarget | null },
): Promise<string> {
  if (options.target) {
    const { stdout } = await execCliForTarget(options.target, args, { timeout: options.timeoutMs, cwd: options.workingDirectory });
    return stdout;
  }
  const execOptions = { timeout: options.timeoutMs, windowsHide: true, cwd: options.workingDirectory };
  if (process.platform === 'win32') {
    const { stdout } = await execAsync(`${quoteCmdExecutable(cursorPath)} ${args.join(' ')}`, execOptions);
    return stdout;
  }
  const { stdout } = await execFileAsync(cursorPath, args, execOptions);
  return stdout;
}

/** `about --format json`, which answers from the local install in under a second. */
function runAgentAbout(cursorPath: string, target: CliTarget | null): Promise<string> {
  return runCursorCli(cursorPath, ['about', '--format', 'json'], { timeoutMs: 5000, target });
}

/** The CLI a session was started with, kept for its out-of-band `about` call. */
interface CursorSessionLaunch {
  cliPath: string;
  target: CliTarget | null;
  /**
   * The start passed `--model`. `about` reports the account's default model,
   * not this one, so it is not asked. The command's own model seeds the pill.
   */
  modelPassed: boolean;
}

/** A whole line that is a chat id, as `create-chat` prints it (measured: the bare UUID). */
const CHAT_ID_LINE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/im;

/** What decides whether a fresh start opens Cursor's session screen. `prompt` is the one its command carries. */
type CursorFreshStart = Pick<SpawnCommandOptions, 'permissionMode' | 'nonInteractive' | 'prompt'>;

/** Whether a command carries a prompt. A blank one counts as none. */
function cursorCarriesPrompt(options: Pick<SpawnCommandOptions, 'prompt'>): options is { prompt: string } {
  return Boolean(options.prompt?.trim());
}

/**
 * Whether a fresh start opens the session screen rather than one print turn.
 * With no prompt there is nothing to print, so every mode opens the screen, an
 * explicit non-interactive flag included. With a prompt, confirm-changes,
 * skip-approvals and plan keep the screen unless that flag is set. Any other
 * mode prints.
 *
 * The one answer for the command's shape, the id created before launch, the
 * hooks and their variable. The screen prints no conversation id, the print
 * path does on its stream-json init line, and a start the four disagreed on
 * had no way to report itself (Sentry DESKTOP-45: `--output-format` with no
 * `-p`, no chat created and no hooks).
 */
function cursorKeepsSessionScreen(start: CursorFreshStart): boolean {
  if (!cursorCarriesPrompt(start)) return true;
  if (start.nonInteractive) return false;
  return start.permissionMode === 'default' || start.permissionMode === 'acceptEdits' || start.permissionMode === 'plan';
}

/**
 * Whether the command opens Cursor's session screen. Every resume does,
 * whatever its mode: `buildCommand` returns a resume before `-p` and
 * `--output-format stream-json` are added, so it prints no NDJSON.
 */
function cursorOpensSessionScreen(options: SpawnCommandOptions): boolean {
  return cursorKeepsSessionScreen(options) || Boolean(options.sessionId && options.resume);
}

/**
 * Kangentic's hooks report this session: a session-screen start with an
 * events file. A print run reports itself on stream-json instead, so it does
 * not set the variable the hook commands test.
 */
function cursorHooksWired(options: SpawnCommandOptions): options is SpawnCommandOptions & { eventsOutputPath: string } {
  return cursorOpensSessionScreen(options) && Boolean(options.eventsOutputPath);
}

/**
 * `--model <id>` in a built command, its id unquoted. `buildCommand` puts the
 * flag last, before only a print run's `--output-format stream-json`, so the
 * match is anchored there: a prompt that mentions `--model` is never read.
 */
const MODEL_FLAG = /\s--model\s+(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+--output-format\s+stream-json)?\s*$/;

/**
 * `create-chat` reaches Cursor's servers (a probe left nothing on disk), so it
 * gets longer than `about`; a start waits on it, and past this it goes ahead
 * without an id.
 */
const CREATE_CHAT_TIMEOUT_MS = 20_000;

/**
 * Narrow an unknown `JSON.parse(...)` result to the subset of the
 * `agent about --format json` payload we actually consume: a record
 * with a non-empty string `model` field. Other fields (cliVersion,
 * subscriptionTier, osPlatform, ...) exist but we ignore them.
 */
function isAboutPayload(value: unknown): value is { model: string } {
  return (
    typeof value === 'object'
    && value !== null
    && 'model' in value
    && typeof (value as { model: unknown }).model === 'string'
    && (value as { model: string }).model.length > 0
  );
}

/**
 * Cursor CLI adapter - integrates the Cursor terminal agent
 * (https://cursor.com/cli) behind the generic AgentAdapter interface.
 *
 * Cursor CLI is simpler than Claude Code: no session resume via
 * caller-owned IDs and no per-session settings file. Its hooks are the
 * project's `.cursor/hooks.json` (hook-config.ts). Permissions are
 * config-file based only (~/.cursor/cli-config.json).
 * A directory Cursor has not seen prints "Workspace Trust Required" and
 * exits, so every spawn except confirm-changes passes `--trust` (the same
 * flag summarize and answerFromContext already pass). Confirm-changes leaves
 * the prompt so the user can decide in the PTY.
 *
 * Four modes:
 *   - Confirm changes: `agent "prompt"` - user confirms each change in the PTY
 *   - Skip approvals: `agent --trust --force "prompt"` - the same screen,
 *     commands run unless one is explicitly denied
 *   - Plan: `agent --trust --mode plan "prompt"` - the same screen, planning
 *   - Non-interactive: `agent --trust -p "prompt" --output-format stream-json`
 *     - Full write access, emits NDJSON events with session_id on each line
 *     - Enables session ID capture via the init event
 *     - With no prompt there is no turn to print, so it opens the session
 *       screen instead: `agent --trust`
 *
 * CLI reference: https://cursor.com/docs/cli/reference
 * Auth: browser-based (`agent login`) or env var (`CURSOR_API_KEY`)
 * Rules: `.cursor/rules/` auto-loaded from CWD (same as editor)
 * Config: `~/.cursor/cli-config.json` (global), `<project>/.cursor/cli.json` (project)
 * Sessions: `agent ls` lists past chats, `agent --resume="<id>"` resumes
 */
export class CursorAdapter implements AgentAdapter {
  readonly name = 'cursor';
  /** Its hooks start the event bridge as a bare `node` (`AgentAdapter.hooksRunNode`). */
  readonly hooksRunNode = true;
  /**
   * Accounts (task #1057): each is an API key in a file the user owns, put in the session's env
   * at spawn. Cursor's own message names both variables (startup-failure.ts). The CLI's browser
   * login is one per machine and cannot be split, so it stays account #1.
   */
  readonly accounts: KeyFileAccountSupport = {
    kind: 'key-file',
    keyEnvVars: ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'],
    // A key-file account sets these itself, over whatever Kangentic inherited.
    overridingCredentialEnvVars: [],
  };
  readonly displayName = 'Cursor CLI';
  // The preCompact hook (hook-config.ts).
  readonly reportsCompaction = true;
  readonly sessionType = 'cursor_agent';
  // No processNames: on Windows `cursor-agent.cmd` runs the bundled `node.exe`
  // on `versions\<version>\index.js`, which labels as `node (index.js)` and
  // names no agent, so the low-memory census could never match it.
  readonly supportsCallerSessionId = false;
  /**
   * Typed. Nothing documents a prompt riding `--resume=<id>`, so a message is
   * typed in once the resume is ready.
   */
  readonly resumePromptDelivery = 'typed' as const;
  // A static `.cursor/mcp.json` entry whose url and token are `${env:...}`
  // references, filled per session by `buildEnv` (project-mcp-config.ts).
  readonly kangenticMcp = 'per-session' as const;
  /** A Cursor installed in a WSL distro runs there (#286). */
  readonly supportsWslCli = true;
  /** The model list a spawn waits for in `ensureTrust`. */
  private readonly discoveryWarmup = new DiscoveryWarmup();
  /**
   * On a remote host over SSH the CLI is `cursor-agent` from the host's own login PATH (#913). The
   * installer's other name, `agent`, is shared with Grok's CLI, so the unambiguous one is declared.
   * The conversation's JSONL is copied to this computer (`remoteTranscriptFiles`).
   */
  readonly remoteCliName = 'cursor-agent';

  /**
   * The conversation's transcript on a host over SSH (#913): the one file Cursor appends to under
   * `~/.cursor/projects/<slug>/agent-transcripts/<id>/`, in this computer's mirror of the host's home,
   * where every Cursor reader already looks for it. A remote task works in one folder for its whole
   * life (its worktree on the host, or the project's folder when it has none), so the folder Cursor
   * started in is the folder it resumes in, and the slug is the same file's. `create-chat` writes
   * nothing until the first turn, so the copy is empty until then. Subagent transcripts are not carried.
   */
  remoteTranscriptFiles(options: { agentSessionId: string; cwd: string; cliTarget: StoredCliTarget }): readonly string[] {
    const place = placeFromStored(options.cliTarget);
    if (place?.kind !== 'ssh') return [];
    return [cursorTranscriptFilePath(options.cwd, options.agentSessionId, place)];
  }

  /**
   * The JSONL has no timestamp field. The parser reads the user line's
   * `<timestamp>` tag (minute precision) onto `ts` so Route tabs can place
   * the turn, but this stays false: the viewer pages by position and asks
   * for no timeline.
   */
  readonly transcriptHasTimestamps = false;
  /** Folders whose `.cursor/mcp.json` carries Kangentic's entry, and the sessions still using each. */
  private readonly mcpHolds = new SharedFolderHolds();
  /** Folders whose `.cursor/hooks.json` carries Kangentic's hooks, and the sessions still using each. */
  private readonly hookHolds = new SharedFolderHolds();
  /** Each live session's CLI, by its PTY session id, until the session ends. */
  private readonly sessionLaunches = new Map<string, CursorSessionLaunch>();
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'default', label: 'Interactive (Confirm Changes)' },
    { mode: 'acceptEdits', label: 'Interactive (Skip Approvals)' },
    // `--mode plan` (CLI parameters, https://cursor.com/docs/cli/reference/parameters;
    // startup flag since the January 2026 changelog). Cursor's own plan review
    // and Build stay in its screen: no plan exit reaches Kangentic.
    { mode: 'plan', label: 'Plan (Read-Only)' },
    { mode: 'bypassPermissions', label: 'Non-Interactive (Full Access)' },
  ];
  // Default to non-interactive (`--output-format stream-json`). The init
  // event on the first NDJSON line is the only place Cursor exposes the
  // model + session ID together over a documented public schema, so this
  // mode is what lets ContextBar resolve the model pill and what lets
  // `--resume=<id>` work reliably. A start with no prompt opens the session
  // screen instead, whose id is created first. Interactive mode is still
  // selectable.
  // Its TUI status bar (`Composer 2.5 · 7.8%`) is parsed for occupancy
  // and the live model. `agent about` still seeds the pill until that
  // bar paints.
  readonly defaultPermission: PermissionMode = 'bypassPermissions';

  // Cursor CLI uses the shared AgentDetector via composition.
  //
  // Cursor installs TWO shims, `cursor-agent` and `agent`, and `agent` is not
  // its alone: xAI's Grok CLI installs `agent` too. On Windows Grok's
  // `agent.exe` beats Cursor's `agent.cmd` in PATHEXT order, so probing
  // `agent` first made Cursor undetectable on any machine that also had Grok -
  // `agent --version` answered `grok 1.0.0 (...) [stable]`, parseVersion
  // correctly refused it, and detection reported Cursor missing even though it
  // was installed. Probe the unambiguous name first and keep `agent` only as a
  // fallback for installs that predate it.
  private readonly detector = new AgentDetector({
    binaryName: 'cursor-agent',
    binaryAliases: ['agent'],
    parseVersion: (raw) => {
      // Real output, verified against cursor-agent 2026.04.29: a CalVer date
      // plus a short commit hash, e.g. `2026.04.29-c83a488`. Older/other
      // builds may print `1.0.0`, `agent 1.0.0`, or `Cursor Agent 1.0.0`.
      const cleaned = raw
        .replace(/^(?:cursor\s+)?agent\s*/i, '')
        .trim();
      // Requiring a leading DIGIT is what rejects a foreign tool answering on
      // the shared `agent` name: Grok replies `grok 1.0.0 ...`, which survives
      // the prefix strip and then fails here. Keep this guard - without it the
      // alias above would let one vendor's CLI masquerade as another's.
      return /^\d/.test(cleaned) ? cleaned : null;
    },
    supportsWslCli: true,
  });

  /**
   * What a Cursor on a remote host has edited on the host (#913): the project's `.cursor/mcp.json`,
   * where Kangentic's static entry (`${env:...}` references only, so no secret on disk) is merged beside
   * the user's servers, and `.cursor/hooks.json` with the folder's copy of the hook transport's script
   * (`.kangentic/cursor-wsl-hook.sh`), which the hook commands run on the host. Trust is the `--trust`
   * flag, not a file.
   */
  remoteFiles(): RemoteFileDeclaration {
    return { home: [], project: ['.cursor/mcp.json', '.cursor/hooks.json', `.kangentic/${CURSOR_WSL_HOOK_COPY_NAME}`] };
  }

  /** See `startup-failure.ts`. */
  identifyUserSetupFailure(finalOutput: string): UserSetupMatch | null {
    return identifyCursorUserSetupFailure(finalOutput);
  }

  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    return this.detector.detect(overridePath, options);
  }

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
    this.discoveryWarmup.reset();
  }

  // Cursor records workspace trust on `--trust`, not a file Kangentic writes.
  // That flag rides every spawn except confirm-changes.
  //
  // What a spawn does wait for here is the model list: `buildCommand` turns a
  // stored model name into its `--model` id through it (`resolveCachedCursorModel`),
  // and a launch no longer reads it for a Cursor nobody has started.
  async ensureTrust(_workingDirectory: string): Promise<void> {
    await this.discoveryWarmup.settle(
      this.detector.liveFoundPaths(),
      (cliPath) => this.discoverCapabilities(cliPath),
      SPAWN_DISCOVERY_SETTLE_MS,
    );
  }

  buildCommand(options: SpawnCommandOptions): string {
    const { shell } = options;
    // A Cursor in a WSL distro is started by the path the distro sees; the
    // PTY's cwd reaches it as its `/mnt` path.
    const place = options.cliTarget ?? null;
    const parts: string[] = [quoteArg(place ? place.linuxCliPath : options.agentPath, shell)];
    // Per-column model override, the `--model` id for a picker value. A resume
    // returns before the flag is added, so only a fresh start passes it.
    const modelId = options.model ? resolveCachedCursorModel(options.model, options.agentPath) : '';
    // `modelPassed` is settled from the finished command below, so a resume,
    // which returns early, keeps false.
    const launch: CursorSessionLaunch = { cliPath: options.agentPath, target: place, modelPassed: false };
    if (options.ptySessionId) this.sessionLaunches.set(options.ptySessionId, launch);

    // Kangentic's activity hooks: the project's `.cursor/hooks.json`, read by
    // every Cursor session in the folder, reporting only for a session that
    // carries the variable `buildEnv` sets (hook-config.ts). A Cursor in a WSL
    // distro runs them through the WSL hook transport, which needs no node there.
    if (cursorHooksWired(options)) {
      const wsl = place ? { place, sessionDirectory: path.dirname(options.eventsOutputPath) } : null;
      if (writeCursorProjectHooks(options.cwd, { wsl })) this.hookHolds.retain(options.ptySessionId, options.cwd);
    }

    // Kangentic's MCP server, on every start and resume: the project's
    // `.cursor/mcp.json` entry plus `--approve-mcps`, which loads the project's
    // servers without the per-server approval prompt no Kangentic-driven
    // session can answer (the answer path measured it). It approves the user's
    // own project servers too, as running Cursor there with the flag would, so
    // it rides only a start whose entry is in place: a file Kangentic could not
    // merge into gets neither the entry nor the approval.
    if (cursorMcpWiringEnabled(options)) {
      const entry = cursorSessionMcpEntry(options);
      if (entry && writeCursorProjectMcpConfig(options.cwd, entry)) {
        this.mcpHolds.retain(options.ptySessionId, options.cwd);
        parts.push('--approve-mcps');
      }
    }

    // Four ways a session starts:
    //   default            interactive screen, the user confirms each change
    //   acceptEdits        the same screen, with --force so commands run
    //                      unless one is explicitly denied
    //   plan               the same screen in Cursor's plan mode
    //   anything else      one turn, then exit, as stream-json
    //
    // A mode Cursor's own list does not offer (dontAsk, auto) stays on the
    // print path, whose init event is the only documented place the model and
    // session id arrive together. With no prompt, "anything else" opens the
    // session screen. stream-json "only works with --print" (CLI parameters),
    // so it would print nothing. `agent about` seeds that screen's model.
    //
    // That screen gets --trust and no --force, as a Non-Interactive resume
    // does. Without --force a print turn rejects "anything that would need
    // approval" (https://cursor.com/docs/cli/headless), so --force would grant
    // what the mode does not have. It "exits with an error" where a team admin
    // turned Run Everything off, and the first resume would drop it. So the
    // screen asks, and Skip Approvals is the mode that does not.
    // An explicit nonInteractive flag wins over every session screen a prompt
    // would open.
    const sessionUi = cursorKeepsSessionScreen(options);
    const confirmSession = sessionUi && options.permissionMode === 'default';
    const forceSession = sessionUi && options.permissionMode === 'acceptEdits';
    const planSession = sessionUi && options.permissionMode === 'plan';

    if (!confirmSession) {
      // A directory Cursor has not seen prints "Workspace Trust Required"
      // and exits. --trust is the documented skip (cursor-agent --help:
      // "Trust the current workspace without prompting"). summarize and
      // answerFromContext already pass it. Confirm-changes leaves the
      // prompt so the user can decide.
      parts.push('--trust');
    }
    if (forceSession) {
      // --force (alias --yolo) allows commands unless one is explicitly
      // denied, and keeps the session screen. -p would close that screen.
      parts.push('--force');
    }
    if (planSession) {
      // `--mode plan`: "Design your approach before coding with clarifying
      // questions" (https://cursor.com/docs/cli/overview, Modes). It rides a
      // resume too, so a resumed plan session is still planning. `--trust`
      // above works with the session screen since v2026.07.20 ("Previously
      // `--trust` required headless mode"), as skip-approvals already relies on.
      parts.push('--mode', 'plan');
    }

    if (options.sessionId) {
      // Open a chat by id: agent --resume="<chat-id>". The = sits outside the
      // quote boundary (--resume='id' on unix, --resume="id" on Windows), the
      // standard --flag=value convention.
      parts.push(`--resume=${quoteArg(options.sessionId, shell)}`);
      // A resume carries no prompt. A message for it (a column's, a held one)
      // is typed in once it is ready (`resumePromptDelivery: 'typed'`).
      if (options.resume) return parts.join(' ');
      // A fresh start with an id opens the empty chat `createSessionId` made,
      // and goes on below to send the first message into it. Only a start that
      // created one passes an id here: Cursor takes no id of Kangentic's, so
      // every other fresh spawn passes none.
    }

    // Shell-safe prompt: on PowerShell/cmd, replace double quotes with single
    // quotes. quoteArg does the same for those shells.
    const quotedPrompt = cursorCarriesPrompt(options)
      ? quoteArg(
          (shell ? !isUnixLikeShell(shell) : process.platform === 'win32')
            ? options.prompt.replace(/"/g, "'")
            : options.prompt,
          shell,
          { multiline: true },
        )
      : null;

    const modelArgs = modelId ? ['--model', quoteArg(modelId, shell)] : [];

    if (!sessionUi) {
      // Non-interactive mode: agent --trust -p "prompt" --output-format stream-json
      // Has full write access. Uses stream-json (NDJSON) so the runtime
      // sessionId.fromOutput parser can capture the session_id from the
      // init event: {"type":"system","subtype":"init","session_id":"<uuid>",...}
      if (quotedPrompt) parts.push('-p', quotedPrompt);
      parts.push(...modelArgs, '--output-format', 'stream-json');
    } else {
      // Session screen: agent "prompt", or agent --trust --force "prompt".
      // Confirm-changes asks before each change. Skip-approvals does not.
      if (quotedPrompt) parts.push(quotedPrompt);
      parts.push(...modelArgs);
    }

    const command = parts.join(' ');
    // The pill's seed is `--model` read back out of this command
    // (`configuredModelFromCommand`, whose pattern needs the flag last). The
    // `about` fetch is skipped only when that read finds it, so a miss falls
    // back to `about` rather than leaving the pill on "Starting agent...".
    launch.modelPassed = this.configuredModelFromCommand(command) !== null;
    return command;
  }

  /**
   * The print path reports its own id on the stream-json init line. The
   * session screen does not, so those starts create one first, and so does a
   * start with no prompt, which opens that screen in every mode.
   */
  reportsLaunchSessionId(launch: FreshLaunch): boolean {
    return !cursorKeepsSessionScreen(launch);
  }

  /**
   * A new chat's id, before launch. An interactive session never prints its
   * id (only `--output-format stream-json` does, and it needs `--print`), so
   * a fresh interactive start would otherwise have nothing to resume.
   * `create-chat` makes an empty chat and prints its id; the launch opens it
   * with `--resume=<id>`. Run in the session's own folder, in case Cursor
   * files chats by workspace as the editor does. A miss says which kind it
   * was, for the session-id report: `timeout` when the run hit
   * `CREATE_CHAT_TIMEOUT_MS` (Node's exec kills it and sets `killed`), `no_id`
   * when it printed no id, `failed` for anything else.
   */
  async createSessionId(cliPath: string, workingDirectory: string, place?: CliPlace | null): Promise<SessionIdCreation> {
    try {
      // A Cursor in a WSL distro makes the chat there, so the session opens it. One on a remote host
      // (#913) makes it there too, run by the host's helper in the project's folder on the host: a chat
      // made by a Cursor on this computer would be unknown to the host's, and `--resume=<id>` would fail.
      const target: CliTarget | null = place?.kind === 'ssh'
        ? { ...place, linuxCliPath: place.linuxCliPath ?? cliPath }
        : await resolveCliTarget(cliPath, true);
      const stdout = await runCursorCli(cliPath, ['create-chat'], { timeoutMs: CREATE_CHAT_TIMEOUT_MS, workingDirectory, target });
      const match = stdout.match(CHAT_ID_LINE);
      if (match) return { agentSessionId: match[0].toLowerCase(), outcome: 'ok' };
      console.warn(`[cursor] create-chat printed no chat id: ${stdout.trim().slice(0, 200)}`);
      return { agentSessionId: null, outcome: 'no_id' };
    } catch (error) {
      // report-ok: the session-id report carries the miss as its fixed `create_chat` tag.
      console.warn('[cursor] create-chat failed; the session starts without a known id:', error);
      const timedOut = typeof error === 'object' && error !== null && (error as { killed?: unknown }).killed === true;
      return { agentSessionId: null, outcome: timedOut ? 'timeout' : 'failed' };
    }
  }

  /**
   * A folder whose `.cursor/mcp.json` Kangentic cannot merge its entry into
   * (one with comments, say) is left as it is, so a session there would start
   * without Kangentic's tools.
   */
  kangenticMcpBlockedReason(workingDirectory: string): string | null {
    const configPath = cursorProjectMcpConfigProblem(workingDirectory);
    if (!configPath) return null;
    return translateText(msg`${{ agentName: this.displayName }} cannot load Kangentic's tools here: ${{ configPath }} is not JSON Kangentic can add its server to. Fix or remove it, then close Settings to retry.`);
  }

  /**
   * The session's own server URL and token, which the static entry's
   * `${env:...}` references read, and for a Cursor in a WSL distro the bridge
   * entry's script (read on NAT networking, unused on mirrored).
   */
  buildEnv(options: SpawnCommandOptions): Record<string, string> | null {
    const place = options.cliTarget ?? null;
    const env: Record<string, string> = {
      // The events file the project's hook commands write to, on a session
      // screen only: everything else leaves it unset and the hooks write nothing.
      // A distro's commands only test it (their transport finds the session's
      // folder itself), so it is a flag there, with no Windows path to cross.
      ...(cursorHooksWired(options) ? { [CURSOR_HOOK_EVENTS_ENV]: place ? CURSOR_WSL_HOOK_FLAG : options.eventsOutputPath } : {}),
      ...(cursorMcpWiringEnabled(options)
        ? {
            [CURSOR_MCP_URL_ENV]: options.mcpServerUrl,
            [CURSOR_MCP_TOKEN_ENV]: options.mcpServerToken,
            ...(place && options.eventsOutputPath ? mcpBridgeScriptEnv(path.dirname(options.eventsOutputPath), place) : {}),
          }
        : {}),
    };
    return Object.keys(env).length > 0 ? env : null;
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return interpolateTemplate(template, variables);
  }

  /**
   * Runtime strategy. Cursor takes no caller-owned session ids. Its
   * `agent-transcripts` JSONL feeds the conversation viewer (the transcript
   * methods below), not live telemetry. Two sources report a session, one per
   * way it runs, so no tool call is counted twice:
   *
   * - A session screen (confirm-changes, skip-approvals, plan, any resume, and
   *   any start with no prompt): the project's
   *   `.cursor/hooks.json` (hook-config.ts), whose commands append to the
   *   session's events file: tool start and end, prompt submit, subagents,
   *   compaction, session start and end, and the `stop` hook's turn end.
   *   Built from Cursor's hooks docs, not yet run against a real Cursor; the
   *   PTY stays the fallback until a hook arrives (`hooksAndPty`).
   * - A print run: the NDJSON of `--output-format stream-json` (the default
   *   permission). Its tool_call started/completed events drive activity, and
   *   its terminal `result` event is the turn end (stream-parser.ts).
   *
   * - Session ID: the NDJSON init event on the print path, and on a session
   *   screen whose `create-chat` gave none, a sessionStart hook's `session_id`
   *   or the first prompt hook's `conversation_id`, whichever arrives first.
   * - streamOutput: the init event populates SessionUsage.model so
   *   ContextBar can lift its "Starting agent..." spinner. Interactive
   *   TUI status (`Composer 2.5 · 7.8%`) is parsed from the same stream
   *   so the board card does not sit at 0% and the model pill is the
   *   live TUI name, not the spawn-time seed.
   */
  readonly runtime: AdapterRuntimeStrategy = {
    // The `stop` hook (session screen) and the `result` event (print run)
    // each reach the engine as an Idle event.
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
    statusFile: {
      // No status line: Cursor's `statusLine` is global-only config.
      parseStatus: () => null,
      parseEvent: parseCursorHookEvent,
      isFullRewrite: false,
    },
    sessionId: {
      fromHook: cursorSessionIdFromHook,
      fromOutput(data: string): string | null {
        const initMatch = data.match(/"session_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/);
        if (initMatch) return initMatch[1];
        return null;
      },
    },
    streamOutput: {
      createParser: () => new CursorStreamParser(),
    },
  };

  /**
   * Kick off an out-of-band model bootstrap when a session starts.
   * Cursor's `--output-format stream-json` requires `--print`, so
   * session-screen spawns (`default`, `acceptEdits`, `plan`, any resume, and
   * any start with no prompt) emit no NDJSON init event and the ContextBar
   * spinner would otherwise hang
   * forever. `agent about --format json` is a documented, stable CLI
   * command that returns `{ "model": "<name>", ... }` in under a
   * second and works in every permission mode. It is a seed (no
   * `reportedByAgent`): the TUI status bar is what confirms the live
   * model once it paints.
   *
   * The fetch is fire-and-forget. `dispose()` sets a cancel flag so a
   * late-arriving result does not push usage into a torn-down session.
   *
   * It asks the CLI the session was started with (a project's own CLI path,
   * or a Cursor in a WSL distro, through `wsl.exe`), and falls back to the
   * Cursor on PATH for a session whose start it did not see. A take-back
   * (`takingBack`) skips this: `about` is this computer's account default,
   * not the live TUI, and would replace the model the record last saw.
   */
  attachSession(context: SessionContext): SessionAttachment {
    let disposed = false;
    const launch = this.sessionLaunches.get(context.sessionId) ?? null;
    if (context.takingBack || launch?.modelPassed) {
      // `--model` already seeded the pill (`configuredModelFromCommand`), and
      // `about` would replace it with the account's default model. A take-back
      // has the same problem against this computer's `about`, plus the record's
      // own seed (`modelSoFar`) already names what the agent last reported.
      return { dispose: () => { this.sessionLaunches.delete(context.sessionId); } };
    }
    this.fetchAboutUsage(launch)
      .then((usage) => {
        if (disposed || !usage) return;
        context.applyUsage(usage);
      })
      .catch(() => {
        // Older Cursor CLI versions may lack `--format json` or the
        // `about` subcommand. Silently skip: the stream-json path
        // still covers `--print` spawns and nothing is worse than
        // the pre-fix behavior.
      });
    return {
      dispose: () => {
        disposed = true;
        this.sessionLaunches.delete(context.sessionId);
      },
    };
  }

  private async fetchAboutUsage(launch: CursorSessionLaunch | null): Promise<Partial<SessionUsage> | null> {
    let cliPath = launch?.cliPath ?? null;
    if (!cliPath) {
      const detection = await this.detector.detect();
      if (!detection.found || !detection.path) return null;
      cliPath = detection.path;
    }
    const stdout = await runAgentAbout(cliPath, launch?.target ?? null);
    const payload: unknown = JSON.parse(stdout);
    if (!isAboutPayload(payload)) return null;
    // `about` reports a display name ("Grok 4.6 High"), not a `--model` id.
    // Using that string as the id taught the picker a value the CLI then
    // rejected. Resolve against `--list-models` when we have it; otherwise
    // keep the display name for the pill and do not invent a lowercase id.
    const displayName = payload.model;
    return { model: { id: resolveCachedCursorModel(displayName, cliPath), displayName } };
  }

  removeHooks(directory: string, sessionId?: string): void {
    // The project's `.cursor/hooks.json` and `.cursor/mcp.json` carry
    // Kangentic's entries while a session uses the folder. Strip each only once
    // the last session holding it releases, so a sibling session keeps its
    // hooks and server; a call with no session (the project-delete sweep, after
    // every session is killed) strips both.
    const hooksFolder = this.hookHolds.release(sessionId, directory);
    if (hooksFolder) removeCursorProjectHooks(hooksFolder);
    const mcpFolder = this.mcpHolds.release(sessionId, directory);
    if (mcpFolder) removeCursorProjectMcpConfig(mcpFolder);
    if (sessionId) this.sessionLaunches.delete(sessionId);
  }

  /**
   * Occupancy and live model from a chunk of Cursor's own TUI. A take-back
   * feeds the current screen, which still holds `Auto · 9.2%` while the agent
   * is quiet. Events in the chunk are ignored: they already happened.
   */
  usageFromOutput(data: string): SessionUsagePatch | null {
    return new CursorStreamParser().parseTelemetry(data)?.usage ?? null;
  }

  /**
   * The model a start passed with `--model`, so the pill names it before the
   * agent reports its own. The display name is the one `--list-models` gave
   * that id, or the id itself when no catalog is cached.
   */
  configuredModelFromCommand(command: string): { id: string; displayName: string } | null {
    const match = command.match(MODEL_FLAG);
    if (!match) return null;
    const id = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!id) return null;
    return { id, displayName: cachedCursorModelDisplayName(id) ?? id };
  }

  getExitSequence(): string[] {
    return ['\x03'];
  }

  detectFirstOutput(data: string): boolean {
    // Cursor CLI writes output immediately (no alternate screen buffer).
    // Any non-empty data means the agent is ready.
    return data.length > 0;
  }

  async locateSessionHistoryFile(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<string | null> {
    return locateCursorTranscriptFile(agentSessionId, cwd, place ?? null, reportedPath);
  }

  async parseTranscript(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<ParsedTranscript> {
    const filePath = await resolveCursorTranscriptReadPath(agentSessionId, cwd, place ?? null, reportedPath);
    return parseCursorTranscript(agentSessionId, filePath);
  }

  async readTranscriptPage(
    agentSessionId: string,
    cwd: string,
    request: TranscriptPageReadRequest,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<TranscriptPageReadResult> {
    const filePath = await resolveCursorTranscriptReadPath(agentSessionId, cwd, place ?? null, reportedPath);
    return readCursorTranscriptPage(agentSessionId, filePath, request);
  }

  async discoverCapabilities(cliPath: string, forceRefresh?: boolean): Promise<AgentCapabilities> {
    // discoverCursorCapabilities is best-effort and always returns a result
    return discoverCursorCapabilities(cliPath, forceRefresh);
  }

  getInjectionSequence(spec: SettingsChangeSpec): string[] {
    const sequence: string[] = [];
    // Cursor supports `/model <model>` slash command for live model switching
    if (spec.modelChanged && spec.model) {
      sequence.push(`/model ${resolveCachedCursorModel(spec.model)}`);
    }
    // Cursor has no separate effort concept - reasoning is encoded in model names
    // (e.g., "Claude 4.1 Sonnet" vs "Claude 4.1 Sonnet Thinking")
    return sequence;
  }

  getCommandInjectionVerifier() {
    // Cursor's NDJSON stream contains model information in the init event,
    // but verifying mid-session model changes via `/model` requires parsing
    // subsequent NDJSON events for a model-changed signal. This is not yet
    // documented in Cursor's public schema, so return null to fall back to
    // time-based settle. Future versions may expose a model-change event.
    return null;
  }

  async summarize(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string> {
    // `agent -p "<prompt>"` runs non-interactively. `--output-format text` returns only
    // the final assistant message (no tool-call summaries) per
    // cursor.com/docs/cli/reference/output-format. The prompt is required as a positional
    // arg after `-p`, not via stdin. `--trust` for the same reason as
    // `answerFromContext`: the answer home is a folder Cursor has not seen, and
    // its trust prompt would block a headless run. Not the answer run's
    // read-only `--mode ask` yet, so this run can still write and leaves its
    // chat: no title has been measured in ask mode (the CLI here was logged
    // out), and a mode change is what made Antigravity's answer run come back
    // empty on the title prompt.
    return runCliPrintSummarize({
      cliPath,
      args: ['--trust', '--output-format', 'text', ...(options?.model ? ['--model', resolveCachedCursorModel(options.model, cliPath)] : []), '-p'],
      prompt: buildSummarizePrompt(prompt),
      cwd,
      promptVia: 'arg',
      // A Cursor installed in a WSL distro runs there.
      cliTarget: await resolveCliTarget(cliPath, true),
    });
  }

  readonly answerCapabilities = { streaming: true, search: true, model: true, effort: false };

  /**
   * Answer a question from retrieved conversation passages (Knowledge Graph Ask).
   *
   * Three things the shipped call got wrong, each measured:
   * - Read-only is `--mode ask`. `-p` alone "has access to all tools, including
   *   write and shell" (the CLI's own help); ask mode refused both a file write
   *   and a shell command in the probe.
   * - `--trust`, or a directory Cursor has not seen blocks on a trust prompt no
   *   headless run can answer.
   * - The prompt is PIPED, not positional. An answer prompt runs to about 50k
   *   characters, past the Windows command-line limit, and `-p` reads a piped
   *   prompt (measured: a 61,584-character prompt answered from its middle row).
   *
   * STREAMING is `stream-json` with `--stream-partial-output`, read by
   * `answer-stream.ts` (the answer is the complete final assistant line; the
   * `result` line fuses every turn's text).
   *
   * SEARCH is a workspace `.cursor/mcp.json` in the answer home, STATIC: its
   * url and token header are `${env:...}` references Cursor expands from the
   * process environment (measured: the server connected), so no token is ever
   * on disk. Loading the server takes `--approve-mcps`, but CALLING its tool
   * in ask mode was refused ("User rejected MCP") until the workspace's
   * `.cursor/cli.json` allowed exactly `Mcp(kangentic:kangentic_search)`. That
   * file also denies shell and writes, on top of ask mode. `--force` would
   * also have let the call through, and everything else with it.
   *
   * Each run's chat is removed from `~/.cursor/chats` afterwards: an answer is
   * not a chat to resume.
   *
   * A Cursor installed in a WSL distro runs there, from its own answer home
   * (`cursorAnswerHome`), and on NAT networking reaches the search tool through
   * the bridge entry, whose relay lives as long as this one call.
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
    const answerHome = cursorAnswerHome(cwd, cliTarget);
    if (!retrieval) {
      if (cliTarget) await fs.promises.mkdir(answerHome, { recursive: true });
      return this.runAnswer({ prompt, cliPath, cliTarget, cwd: answerHome, model, onEvent: options?.onEvent, search: null });
    }
    // Only a bridge writes into the directory: a CLI that dials the URL needs
    // none, so a run on this machine without one is not given one.
    const inRunDirectory = <T>(work: (directory: string) => Promise<T>): Promise<T> =>
      options?.runDirectory || !cliTarget ? work(options?.runDirectory ?? answerHome) : withAnswerRunDirectory(work);
    return inRunDirectory(async (runDirectory) => {
      const server = kangenticMcpServer({ url: retrieval.url, token: retrieval.token, place: cliTarget, directory: runDirectory });
      await writeCursorAnswerWorkspace(answerHome, cursorKangenticMcpEntry(server));
      const env = {
        [CURSOR_MCP_URL_ENV]: retrieval.url,
        [CURSOR_MCP_TOKEN_ENV]: retrieval.token,
        ...(server.kind === 'stdio' && cliTarget ? mcpBridgeScriptEnv(runDirectory, cliTarget) : {}),
      };
      const stopRelay = startRunMcpRelay(runDirectory, server);
      try {
        return await this.runAnswer({ prompt, cliPath, cliTarget, cwd: answerHome, model, onEvent: options?.onEvent, search: { env } });
      } finally {
        stopRelay();
      }
    });
  }

  /** One ask-mode answer run, and the removal of the chat it leaves. */
  private async runAnswer(input: {
    prompt: string;
    cliPath: string;
    cliTarget: CliTarget | null;
    cwd: string;
    model: string | null | undefined;
    onEvent: AnswerFromContextOptions['onEvent'];
    /** The search server's variables, or null for a run without search. */
    search: { env: Record<string, string> } | null;
  }): Promise<string> {
    const { cliPath, cliTarget, cwd, model, onEvent, search } = input;
    let sessionId: string | null = null;
    const reduce = createCursorAnswerReducer();
    try {
      return await runCliPrintAnswer({
        cliPath,
        cliTarget,
        // The model flag is OMITTED when none is chosen: passing an
        // empty value is an error.
        args: [
          '--trust',
          '--mode', 'ask',
          '--output-format', 'stream-json',
          ...(onEvent ? ['--stream-partial-output'] : []),
          ...(search ? ['--approve-mcps'] : []),
          ...(model ? ['--model', resolveCachedCursorModel(model, cliPath)] : []),
          '-p',
        ],
        prompt: input.prompt,
        cwd,
        extractRaw: extractCursorAnswer,
        outputBudget: ANSWER_STREAM_OUTPUT_BUDGET,
        onChunk: forwardStreamLines((line) => {
          sessionId ??= cursorInitSessionId(line);
          if (onEvent) for (const event of reduce(line)) onEvent(event);
        }),
        ...(search ? { env: search.env } : {}),
      });
    } finally {
      if (sessionId) await removeCursorChat(sessionId, cliTarget);
    }
  }

  getSubmissionVerifier(_contextType: SubmissionContextType): SubmissionVerifier | null {
    // No verifier until one is measured. The `beforeSubmitPrompt` hook now
    // writes a `prompt` event on a session screen, a candidate source, but a
    // verifier needs its flush measured against the real CLI first.
    // Callers fall back to time-based settle (paste) or time-settle (command-injection).
    return null;
  }
}
