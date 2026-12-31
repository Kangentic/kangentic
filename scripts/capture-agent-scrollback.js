#!/usr/bin/env node
/**
 * Capture a real agent session for the sample install (tests/captures/fixtures/demo/).
 *
 * Spawns an agent CLI in a real PTY inside a scratch repo, with the task prompt in argv (the way
 * Kangentic launches every adapter), records the raw bytes until the output goes quiet, ends the
 * session with the adapter's own exit sequence and the same 1500 ms grace SessionManager gives a
 * young agent (a bare kill leaves Claude's boot canary behind; see .claude/rules/pty-teardown-grace.md),
 * then replays the recording through the headless xterm parser and serializes the terminal state
 * to a plain normal-buffer stream. The web build replays THAT: a full-screen TUI only reproduces
 * at the geometry it was recorded at, while the serialized state renders at any size.
 *
 * Two views of the bytes are written: the serialized terminal state (a still frame, the marketing
 * captures) and the same bytes as a timed stream in 100 ms windows (the live frame replays the
 * session as it happened). Both are sanitized first (the home directory becomes C:\Users\dev,
 * the scratch clone becomes the project's home, the user and host names go, each also when a
 * row wrap or an escape sequence interrupts the literal), and the write is refused if a
 * personal marker survives. The working-tree diff and the last displayed lines ride along.
 *
 * Usage:
 *   node scripts/capture-agent-scrollback.js --agent codex --cwd <repo> --project online-boutique \
 *     --prompt "Set a TTL on cart keys" --out tests/captures/fixtures/demo/online-boutique-codex-redis-ttl.json
 * Options: --cols 120 --rows 40 --timeout 240 --idle 25 --min 40 --mode <permission mode> --no-trust
 *          --stop-after <seconds>   end the recording mid-turn (a session the app shows as working)
 *          --stop-when <regex>      end it on the first output matching (the test command starting)
 *          --live-tail <ms>         also keep the frame this long before the end: the moment the live
 *                                   frame opens a working session at, which a still paints for it
 *          --prompt ""              a Command Terminal: the agent started with no prompt
 *          --follow-up <text>       once the first turn goes quiet, type this a key at a time and
 *                                   send it, and record until the second turn goes quiet: a user
 *                                   answering the choices the agent's reply offered
 *          --no-message-trail       write an empty trail: the session this records is transient,
 *                                   and MessageTrailTracker skips those
 *          --transcript-out <path>  also write the agent's whole transcript there, sanitized, for
 *                                   the conversation viewer (tests/captures/fixtures/demo/transcripts/)
 *          --resume <session id>    resume that conversation instead of starting one (claude only):
 *                                   the launch Kangentic's Resume makes, no prompt, so the recording
 *                                   is the CLI reprinting the conversation and waiting for the user
 *          --paste-file <path>      once the first turn goes quiet, paste this file's text the way the
 *                                   Browser pane's Send does (a bracketed paste, then Enter once the
 *                                   TUI settles; src/main/pty/paste-engine.ts), and record until the
 *                                   reply goes quiet, or with --stop-when until the reply's own
 *                                   output matches. With --resume: the browser note reaching a
 *                                   running conversation
 *          --answer-yes             (with --paste-file) press Enter on "1. Yes" when the reply asks a
 *                                   permission question, as the owner approves it on the board; each
 *                                   answer's time is recorded as `answers`
 *          --mcp-config <path>      attach Kangentic's MCP server the way a spawn attaches it
 *          --settings <path>        (claude only, both): the mcp.json naming a preview's server and
 *                                   the settings file whose one rule allows its tools
 *                                   (scripts/lib/demo-mcp-capture.mjs writes both)
 *          --read-only              (claude only) the read-only launch a workflow's own agent gets:
 *                                   the read and search tools, Kangentic's server as the only one,
 *                                   and no Claude in Chrome
 *          --add-dir <dir>          (claude only, repeatable, not with --wsl) a folder the agent may
 *                                   read without asking, as the desktop's --add-dir
 *          --scratch-root <dir>     the scratch clone when --cwd is a worktree inside it, so the
 *                                   sanitizer rewrites the clone to the project's home and the
 *                                   worktree keeps its own path under it
 *          --wsl <distro>           (claude only) run the agent inside that WSL distro, as a Linux
 *          --demo-path <posix dir>  process, for a project on the sample install's Linux host:
 *                                   --cwd is the folder through the distro's share
 *                                   (\\wsl.localhost\<distro>\...), and --demo-path the host folder
 *                                   the scratch clone stands for (/home/dev/redis). The launch is
 *                                   the app's own for a CLI in a distro (cliInvocationForTarget),
 *                                   started in the folder with --cd, with the drive mounts left off
 *                                   its PATH, and the distro's user and host names become the
 *                                   sample host's. The distro is a flag at run time, never a value
 *                                   in the repo.
 *
 * The agent's own transcript is read once at the end for the board card's message trail, which the
 * terminal bytes cannot supply. A failure there is reported but never loses the recording; CI
 * refuses an undocumented empty trail, and backfill-demo-message-trails.mjs re-derives one. A
 * transcript file that fails to derive is reported the same way, and the web build refuses to
 * seed a session the manifest marks without one; backfill-demo-transcripts.mjs re-derives it.
 *
 * Trust is pre-seeded for claude, codex, gemini, qwen, copilot, and cursor using the files each CLI
 * reads, so the first frame is the task and not a trust dialog. Every CLI must already be logged in.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Shared with scripts/backfill-demo-message-trails.mjs, which writes into recordings already on
// disk and must rewrite identity exactly the way a record-time write does.
const { buildSanitizer, forwardSlash, sanitizeDeep } = require('./lib/demo-sanitizer');
// Shared with scripts/capture-demo-archived-runs.mjs, which starts the same CLIs headless.
const { toSpawnable, childAgentEnv } = require('./lib/spawnable');

function parseArgs(argv) {
  const options = { cols: 120, rows: 40, timeout: 240, idle: 25, min: 40, mode: null, model: null, trust: true, stopAfter: null, stopWhen: null, answerYes: false, liveTail: 0, prompt: '', followUp: null, pasteFile: null, messageTrail: true, transcriptOut: null, resume: null, mcpConfig: null, settings: null, readableDirectories: [], readOnly: false, scratchRoot: null, wsl: null, demoPath: null };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const next = () => argv[++index];
    switch (argument) {
      case '--agent': options.agent = next(); break;
      case '--cwd': options.cwd = path.resolve(next()); break;
      case '--project': options.project = next(); break;
      case '--prompt': options.prompt = next(); break;
      case '--follow-up': options.followUp = next(); break;
      case '--paste-file': options.pasteFile = path.resolve(next()); break;
      case '--out': options.out = path.resolve(next()); break;
      case '--cols': options.cols = Number(next()); break;
      case '--rows': options.rows = Number(next()); break;
      case '--timeout': options.timeout = Number(next()); break;
      case '--idle': options.idle = Number(next()); break;
      case '--min': options.min = Number(next()); break;
      case '--mode': options.mode = next(); break;
      case '--model': options.model = next(); break;
      case '--stop-after': options.stopAfter = Number(next()); break;
      case '--stop-when': options.stopWhen = new RegExp(next(), 'i'); break;
      case '--answer-yes': options.answerYes = true; break;
      case '--live-tail': options.liveTail = Number(next()); break;
      case '--no-trust': options.trust = false; break;
      // A Command Terminal's session is transient, and MessageTrailTracker skips those, so its
      // recording must carry an empty trail however much prose the agent produced.
      case '--no-message-trail': options.messageTrail = false; break;
      case '--transcript-out': options.transcriptOut = path.resolve(next()); break;
      case '--resume': options.resume = next(); break;
      case '--mcp-config': options.mcpConfig = path.resolve(next()); break;
      case '--settings': options.settings = path.resolve(next()); break;
      // A folder Claude may read without asking, as the desktop's --add-dir (claude/command-builder.ts).
      case '--add-dir': options.readableDirectories.push(path.resolve(next())); break;
      case '--read-only': options.readOnly = true; break;
      case '--scratch-root': options.scratchRoot = path.resolve(next()); break;
      case '--wsl': options.wsl = next(); break;
      // A folder on the sample install's Linux host, kept as written: path.resolve would make it a
      // Windows path on this computer.
      case '--demo-path': options.demoPath = next(); break;
      default: throw new Error(`Unknown argument ${argument}`);
    }
  }
  // --prompt may be empty: a Command Terminal boot is the agent started with no prompt at all.
  for (const required of ['agent', 'cwd', 'project', 'out']) {
    if (!options[required]) throw new Error(`--${required} is required`);
  }
  if (options.resume && options.prompt) throw new Error('--resume takes no --prompt: a resumed conversation waits for the user');
  if (options.followUp !== null && !options.followUp.trim()) throw new Error('--follow-up needs the text the user types');
  if (options.followUp && (options.stopAfter || options.stopWhen)) throw new Error('--follow-up waits for the turn to end, which --stop-after and --stop-when cut short');
  if (options.pasteFile && options.followUp) throw new Error('--paste-file and --follow-up are both a second turn; give one');
  // With a paste, --stop-when reads only what came after it: a reply cut on its first save, the way
  // an artifact's first turn is cut, since a save from the rig's own terminal is in no known turn and
  // each one would make a new version. A fixed second cannot say where the reply is.
  if (options.pasteFile && options.stopAfter) throw new Error('--paste-file waits for the turn to end, which --stop-after cuts short');
  // Only a reply to a paste is answered: a first turn's question is the scene's to show.
  if (options.answerYes && !options.pasteFile) throw new Error('--answer-yes answers the reply to a --paste-file');
  if (options.scratchRoot) {
    // Outside the root is a path that climbs out of it, or, for a --cwd on another Windows drive,
    // an absolute one. A folder whose own name starts with ".." is still inside.
    const relative = path.relative(options.scratchRoot, options.cwd);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('--scratch-root must contain --cwd: it names the clone a worktree --cwd sits in');
    }
  }
  if (options.wsl !== null || options.demoPath !== null) refuseUnmeasuredWslLaunch(options);
  return options;
}

/**
 * What a capture in a WSL distro takes. Only the plain Claude launch has been run through a distro
 * and read back, so every other shape is refused rather than recorded untried. wsl.exe parses its
 * own command line again before the distro sees it, so a double quote or a backslash in the prompt
 * would reach Claude changed; such a prompt is refused rather than escaped by guesswork.
 */
function refuseUnmeasuredWslLaunch(options) {
  if (!options.wsl || !options.demoPath) {
    throw new Error('--wsl and --demo-path go together: the distro the agent runs in, and the host folder its clone stands for');
  }
  if (!options.demoPath.startsWith('/')) throw new Error('--demo-path is an absolute folder on the host, such as /home/dev/redis');
  if (options.agent !== 'claude') throw new Error(`--wsl records Claude Code only; no ${options.agent} launch through a distro has been measured`);
  if (options.resume || options.pasteFile || options.followUp || options.mcpConfig || options.settings || options.readOnly || options.readableDirectories.length > 0) {
    throw new Error('--wsl records a plain launch: a resume, a paste, a follow-up, the MCP server, an added folder and the read-only launch are not measured through a distro');
  }
  if (/["\\]/.test(options.prompt)) {
    throw new Error('--wsl refuses a prompt with a double quote or a backslash: wsl.exe parses its command line again, and either would reach Claude changed');
  }
}

/** What the recorder's launch sets for Claude in a distro, each listed in WSLENV so it crosses (cliInvocationForTarget). */
const WSL_AGENT_ENV = {
  TERM: 'xterm-256color',
  // As buildEnv sets them for a launch on this computer.
  CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
  CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1',
  // The distro's Claude updated itself between two recordings once, which put an update notice in
  // the next and a different version in each.
  DISABLE_AUTOUPDATER: '1',
};

/**
 * The PATH the agent runs with in the distro: the user's interactive PATH without the Windows
 * folders WSL appends under /mnt/<drive>. A Windows program the agent could otherwise start (a
 * VS Code launcher, a Windows git) would answer as this computer, not as the Linux host the
 * recording stands for, and a PATH the agent prints would name this computer's folders.
 */
function withoutDriveMounts(pathValue) {
  return pathValue.split(':').filter((entry) => entry.length > 0 && !/^\/mnt\/[a-z](\/|$)/i.test(entry)).join(':');
}

/**
 * The app's distro launch (`wsl.exe -d <distro> -e env PATH=... claude ...`) started in the folder
 * the agent works in. A terminal session's distro shell starts in its folder the same way; a run
 * through `-e` alone would start in the Windows folder wsl.exe was started from.
 */
function wslSpawnArgs(invocationArgs, linuxCwd) {
  if (invocationArgs[0] !== '-d' || typeof invocationArgs[1] !== 'string') {
    throw new Error(`[capture] expected the distro launch to open with -d <distro>, got ${JSON.stringify(invocationArgs.slice(0, 2))}`);
  }
  return [invocationArgs[0], invocationArgs[1], '--cd', linuxCwd, ...invocationArgs.slice(2)];
}

/**
 * The slowest clock reading a skew is measured from. The distro's time is taken as read at the
 * middle of the call, so a slower call measures it less exactly than the card's trail needs.
 */
const MAX_CLOCK_READ_MS = 1000;

/** How long a permission question sits still on screen before --answer-yes presses Yes. */
const ANSWER_QUIET_MS = 1500;
/** More questions than this in one reply is a loop, not a turn: the capture stops on it. */
const MAX_ANSWERS = 8;

/**
 * Whether the agent went quiet on a permission question (Claude's "Do you want to ...?" over a
 * numbered "1. Yes" choice) rather than at the end of its turn. Read off the last of the stream
 * with each cursor move taken as a space, which is how the CLI lays the question out.
 */
function endsOnPermissionQuestion(raw) {
  const tail = raw.slice(-4096).replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  return /Do you want to [^?]*\?[\s\S]{0,400}1\.\s*Yes/.test(tail);
}

/**
 * The text --stop-when is matched against: the last 8KB of output, and after a paste only what
 * came after the paste's Enter (`fromIndex`), so the reprint and the pasted text never match. A
 * cursor move reads as the space it draws, as Claude lays a tool result out with them.
 */
function stopWhenTail(raw, fromIndex = null) {
  const start = fromIndex === null ? Math.max(0, raw.length - 8192) : Math.max(fromIndex, raw.length - 8192);
  return raw.slice(start).replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

/**
 * What the Browser pane's Send writes into the agent's terminal: the text with line endings made
 * LF and control characters dropped (`sanitizeForPaste`), wrapped in the bracketed-paste markers
 * (src/main/pty/paste-engine.ts). tests/unit/capture-agent-scrollback-args.test.ts holds the two
 * equal, since this script is plain Node and cannot import the engine.
 */
function pastePacket(text) {
  const safe = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f]/g, '');
  return `\x1b[200~${safe}\x1b[201~`;
}

/**
 * When the paste engine sends Enter after a paste, and how it decides the agent took it
 * (src/main/pty/paste-engine.ts, under the names in each comment).
 * tests/unit/capture-agent-scrollback-args.test.ts holds each one equal to the engine's.
 */
const PASTE_TIMINGS = {
  settleIdleMs: 250, // OUTPUT_SETTLE_IDLE_MS
  minGapMs: 1000, // MIN_GAP_MS
  capMinMs: 1000, // SETTLE_CAP_MIN_MS
  capPerByteMs: 0.5, // SETTLE_CAP_PER_BYTE_MS
  enterWaitsMs: [3000, 2000], // EVIDENCE_FIRST_WAIT_MS, EVIDENCE_RETRY_WAIT_MS
  enterEvidenceBytes: 50, // POST_ENTER_DATA_FLOOR_BYTES
};

/**
 * The gap between the follow-up's keys. The web build maps a scene's Nth typed key to the
 * recording's output up to `followUp.atMs + N * keyMs`, so the recording carries this value.
 */
const FOLLOW_UP_KEY_MS = 30;

/**
 * How long the agent has printed nothing when the follow-up's first key goes in. The web build
 * rests the terminal on the frame at `followUp.atMs` as the agent waiting, so output still
 * arriving inside this span would be a question that had not finished drawing.
 */
const FOLLOW_UP_QUIET_MS = 100;

/** Whether any output landed in the quiet span just before `atMs`, on the stream's own clock. */
function outputJustBefore(stream, atMs) {
  return stream.some((window) => window.t <= atMs && window.t > atMs - FOLLOW_UP_QUIET_MS);
}

/**
 * Why a capture that asked for a second turn ends without one, or null when it had it. A recording
 * the manifest gave a follow-up or a browser note carries it, or it is not the session it names.
 */
function missedSecondTurn({ followUp, followUpSent, pasteRequested, pasteSent, reason }) {
  const ending = reason === 'question' ? 'a permission question' : `a ${reason}`;
  if (followUp && !followUpSent) return `[capture] the follow-up was never typed (the first turn ended on ${ending}); nothing was written`;
  if (pasteRequested && !pasteSent) return `[capture] the browser note was never pasted (the first turn ended on ${ending}); nothing was written`;
  return null;
}

/**
 * The built-in tools a read-only Claude launch keeps (READ_ONLY_TOOLS in
 * src/main/agent/adapters/claude/command-builder.ts; tests/unit/capture-agent-scrollback-args.test.ts
 * holds the two equal).
 */
const CLAUDE_READ_ONLY_TOOLS = 'Read,Grep,Glob,ToolSearch';

/**
 * The interactive launch shape of each adapter, minus the session extras. An empty prompt is the
 * Command Terminal shape: the agent started interactively with nothing to do yet. Kangentic's MCP
 * server rides along only when asked (`mcp`), in Claude's shape, since it runs only inside a
 * preview the capture seeds (scripts/lib/demo-mcp-capture.mjs).
 */
function buildCommand(agent, cwd, prompt, mode, model, resume, mcp) {
  const withPrompt = (args, positional) => (prompt ? [...args, ...positional] : args);
  // Kangentic resumes a Claude session with --resume and no prompt (claude/command-builder.ts).
  if (resume && agent !== 'claude') throw new Error(`No resume launch shape for agent "${agent}"`);
  if ((mcp.mcpConfig || mcp.settings) && agent !== 'claude') throw new Error(`No MCP launch shape for agent "${agent}": each adapter delivers the server its own way`);
  if (mcp.readOnly && agent !== 'claude') throw new Error(`No read-only launch shape for agent "${agent}"`);
  // The desktop's order (claude/command-builder.ts): the permission mode, which the default mode
  // passes no flag for, the merged settings, the MCP config, then the read-only launch's tools.
  const modeArgs = mode === 'default' ? [] : ['--permission-mode', mode || 'acceptEdits'];
  const readableDirectories = mcp.readableDirectories ?? [];
  if (readableDirectories.length > 0 && agent !== 'claude') throw new Error(`No --add-dir launch shape for agent "${agent}"`);
  const mcpArgs = [
    ...(mcp.settings ? ['--settings', mcp.settings] : []),
    ...(mcp.mcpConfig ? ['--mcp-config', mcp.mcpConfig] : []),
    ...readableDirectories.flatMap((directory) => ['--add-dir', directory]),
  ];
  const readOnlyArgs = mcp.readOnly ? ['--tools', CLAUDE_READ_ONLY_TOOLS, '--strict-mcp-config', '--no-chrome'] : [];
  // Claude's adapter sequence (claude-adapter.ts getExitSequence): Esc first, so a capture stopped
  // mid-turn or at a permission prompt never sends `/exit` as a turn or answers the prompt. The
  // writer below already pauses 400 ms between chunks, the pause the adapter's sequence carries.
  const claudeExit = ['\x1b', '\x03', '/exit\r'];
  switch (agent) {
    case 'claude':
      // A resume names its model too, as the desktop's does on every spawn.
      if (resume) return { exe: 'claude', args: [...modeArgs, ...mcpArgs, ...readOnlyArgs, '--resume', resume, ...(model ? ['--model', model] : [])], exit: claudeExit };
      // A manifest entry that names a model pins it, as a column's model override does; without
      // one Claude starts on the recording machine's own default.
      return { exe: 'claude', args: withPrompt([...modeArgs, ...(model ? ['--model', model] : []), ...mcpArgs, ...readOnlyArgs], ['--', prompt]), exit: claudeExit };
    case 'codex':
      // The adapter's acceptEdits and bypass mappings (src/main/agent/adapters/codex/command-builder.ts).
      // Codex's Windows sandbox needs a helper this machine does not have, and a session in which every
      // file read fails is not a session worth showing, so the manifest runs Codex in bypass mode.
      // The one override is the startup update check: started with no prompt, an outdated Codex
      // parks on its "Update available" modal for the whole recording, and a notice about the
      // recording machine's install is not part of the session being shown.
      return {
        exe: 'codex',
        args: withPrompt(
          mode === 'bypass'
            ? ['-c', 'check_for_update_on_startup=false', '-C', cwd, '--dangerously-bypass-approvals-and-sandbox']
            : ['-c', 'check_for_update_on_startup=false', '-C', cwd, '--sandbox', 'workspace-write', '--ask-for-approval', 'never'],
          [prompt],
        ),
        exit: ['\x03'],
      };
    case 'gemini':
      return { exe: 'gemini', args: withPrompt(['--approval-mode', mode || 'auto_edit'], [prompt]), exit: ['\x03', '/quit\r'] };
    case 'qwen':
      return { exe: 'qwen', args: withPrompt(['--approval-mode', mode || 'auto-edit'], ['-i', prompt]), exit: ['\x03', '/quit\r'] };
    case 'opencode':
      return { exe: 'opencode', args: withPrompt(['--agent', mode || 'build'], ['--prompt', prompt]), exit: ['\x03'] };
    case 'kimi':
      // Kimi Code 2.x runs in its cwd and takes no prompt on its command line, so a
      // recording of it needs the prompt typed in. The Esc and /exit are the adapter's.
      return { exe: 'kimi', args: [], exit: ['\x1b', '/exit\r'] };
    case 'droid':
      return { exe: 'droid', args: withPrompt(['--cwd', cwd], [prompt]), exit: ['\x03', '/quit\r'] };
    case 'copilot':
      return { exe: 'copilot', args: withPrompt(['--allow-all-tools'], ['-i', prompt]), exit: ['\x03', '/exit\r'] };
    case 'cursor':
      // --force is Cursor's auto-approve, the counterpart to Copilot's --allow-all-tools. Without
      // it a session stalls on "Run this command? Not in allowlist", and the recording is a
      // permission dialog rather than the agent working. --model pins a real one: Cursor defaults
      // to "auto", which names no model and is not something a Kangentic session can be set to.
      return {
        exe: 'cursor-agent',
        args: withPrompt(model ? ['--force', '--model', model] : ['--force'], [prompt]),
        exit: ['\x03'],
      };
    default:
      throw new Error(`No launch shape for agent "${agent}"`);
  }
}

// ---------------------------------------------------------------- trust pre-seeding
/**
 * Marks the installed Claude's release notes as seen in the state file a capture launches with.
 * Claude prints an "Updated" notice on every launch whose version is past `lastReleaseNotesSeen`,
 * and the sanitizer refuses a recording that shows it. A recording machine whose own sessions run
 * under an account folder (CLAUDE_CONFIG_DIR) never launches Claude on the default state file
 * itself, so nothing else ever moves that value, and every capture after an update was refused.
 * Written through the adapter's own ~/.claude.json writer (`trust`, trust-manager.ts), as the trust
 * write is: Claude's lock, a file that does not parse left alone, its mode and a symlink kept, and
 * no temp copy left behind. A probe that fails leaves the file as it was, and the capture goes on.
 */
async function markClaudeReleaseNotesSeen(trust) {
  const { execFileSync } = require('node:child_process');
  const probe = toSpawnable('claude', ['--version']);
  let output;
  try {
    output = execFileSync(probe.file, probe.args, { encoding: 'utf-8', env: buildEnv(), timeout: 20000 });
  } catch (error) {
    console.error(`[capture] claude --version failed (${error.message}), so its release notes were left as they were`);
    return;
  }
  const version = claudeVersionOf(output);
  if (!version) {
    console.error('[capture] claude --version printed no version, so its release notes were left as they were');
    return;
  }
  let outcome = 'unread';
  await trust.updateClaudeJson('release notes', (state) => {
    if (state.lastReleaseNotesSeen === version) {
      outcome = 'seen';
      return false;
    }
    state.lastReleaseNotesSeen = version;
    outcome = 'marked';
    return true;
  });
  if (outcome === 'marked') console.error(`[capture] marked Claude ${version}'s release notes seen in ~/.claude.json`);
  else if (outcome === 'seen') console.error(`[capture] Claude ${version}'s release notes were already marked seen`);
  else console.error(`[capture] ~/.claude.json could not be read, so Claude ${version}'s release notes were left as they were`);
}

/**
 * The version `claude --version` prints, spelled as `lastReleaseNotesSeen` stores it: the leading
 * `x.y.z` of a line like `2.1.337 (Claude Code)`. Null when the output opens with none.
 */
function claudeVersionOf(output) {
  const match = /^(\d+\.\d+\.\d+)/.exec(String(output).trim());
  return match ? match[1] : null;
}

async function seedTrust(agent, cwd, place = null) {
  const resolved = forwardSlash(path.resolve(cwd));
  if (agent === 'claude') {
    // The adapter's own writer, run before every desktop spawn: Claude's ~/.claude.json.lock with
    // its stale break, a temp-file rename, and a skip (one trust prompt) when the lock stays held.
    // In a distro it writes the distro's own ~/.claude.json, keyed by the folder as Linux sees it.
    const { importTsModule } = await import('./lib/bundle-ts-module.mjs');
    const trust = await importTsModule(path.join(__dirname, '..', 'src', 'main', 'agent', 'adapters', 'claude', 'trust-manager.ts'));
    await trust.ensureWorktreeTrust(cwd, place);
    console.error(`[capture] trusted the scratch repo in ${place ? `the ${place.distro} distro's` : ''} ~/.claude.json`);
    // A distro's Claude keeps its own ~/.claude.json and its own version, which `claude --version`
    // here does not read, so a distro capture's release notes are left alone.
    if (!place) await markClaudeReleaseNotesSeen(trust);
  } else if (agent === 'codex') {
    const configPath = path.join(os.homedir(), '.codex', 'config.toml');
    let toml = '';
    try { toml = fs.readFileSync(configPath, 'utf-8'); } catch { toml = ''; }
    const header = `[projects.'${path.resolve(cwd)}']`;
    if (toml.includes(header)) return;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${toml.trimEnd()}\n\n${header}\ntrust_level = "trusted"\n`, 'utf-8');
    console.error('[capture] trusted the scratch repo in ~/.codex/config.toml');
  } else if (agent === 'gemini' || agent === 'qwen') {
    const dir = path.join(os.homedir(), agent === 'gemini' ? '.gemini' : '.qwen');
    const trustedPath = path.join(dir, 'trustedFolders.json');
    let entries = {};
    try { entries = JSON.parse(fs.readFileSync(trustedPath, 'utf-8')); } catch { entries = {}; }
    if (entries[resolved]) return;
    entries[resolved] = 'TRUST_FOLDER';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(trustedPath, JSON.stringify(entries, null, 2), 'utf-8');
    console.error(`[capture] trusted the scratch repo in ${trustedPath}`);
  } else if (agent === 'copilot') {
    // Copilot CLI keeps its trusted folders in the managed config, as native paths.
    const configPath = path.join(os.homedir(), '.copilot', 'config.json');
    let data = {};
    try { data = JSON.parse(fs.readFileSync(configPath, 'utf-8').replace(/^\s*\/\/.*$/gm, '')); } catch { data = {}; }
    if (!Array.isArray(data.trustedFolders)) data.trustedFolders = [];
    const native = path.resolve(cwd);
    if (data.trustedFolders.includes(native)) return;
    data.trustedFolders.push(native);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf-8');
    console.error('[capture] trusted the scratch repo in ~/.copilot/config.json');
  } else if (agent === 'cursor') {
    // Cursor CLI keeps one directory per workspace under ~/.cursor/projects, named after the path
    // with its separators, colon and spaces folded to dashes, and marks trust with a file inside
    // it. The adapter's non-interactive spawn passes --trust instead of writing this file;
    // a capture launch is interactive (no -p), so it still pre-seeds the file or the recording
    // would be the Workspace Trust dialog rather than the agent working.
    const native = path.resolve(cwd);
    const slug = native.replace(/:/g, '').replace(/[\\/\s]+/g, '-');
    const dir = path.join(os.homedir(), '.cursor', 'projects', slug);
    const trustedPath = path.join(dir, '.workspace-trusted');
    if (fs.existsSync(trustedPath)) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(trustedPath, `${JSON.stringify({ trustedAt: new Date().toISOString(), workspacePath: native }, null, 2)}\n`, 'utf-8');
    console.error(`[capture] trusted the scratch repo in ${trustedPath}`);
  }
}

// ---------------------------------------------------------------- environment
function buildEnv() {
  const env = childAgentEnv();
  delete env.NO_COLOR;
  env.TERM = 'xterm-256color';
  // The classic renderer scrolls like a normal terminal, which is what a replay wants, and it
  // never arms Claude's fullscreen boot canary.
  env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = '1';
  // The recording machine's own setup is not the sample install's: its advisor setting prints a
  // notice in Claude's footer.
  env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  // Anthropic's feature flags put notices to the signed-in account under the banner (a holiday
  // letter, for one), which the sanitizer refuses.
  env.CLAUDE_CODE_DISABLE_FEATURE_FLAGS = '1';
  return env;
}

// ---------------------------------------------------------------- the working tree
const LANGUAGE_BY_EXTENSION = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', js: 'javascript', mjs: 'javascript', jsx: 'javascript',
  java: 'java', go: 'go', cs: 'csharp', py: 'python', rb: 'ruby', rs: 'rust', kt: 'kotlin',
  c: 'c', h: 'c', tcl: 'tcl',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml', html: 'html', css: 'css', scss: 'scss',
  md: 'markdown', sql: 'sql', sh: 'shell', ps1: 'powershell', dockerfile: 'dockerfile', properties: 'ini',
};
const MAX_DIFF_FILE_BYTES = 200 * 1024;

/**
 * What the agent changed, in the shape the mock's git.diffFiles returns, so the task's Changes
 * panel shows the real diff next to the real terminal. Untracked files enter the index as
 * intent-to-add so one `git diff HEAD` covers everything; the index is reset afterwards.
 * `runGit` runs git in the agent's folder: this computer's git, or the distro's for a capture
 * there, whose index and line endings this computer's git would read differently. The files
 * themselves are read through `cwd`, which reaches either.
 */
function collectChanges(cwd, sanitizer, runGit = localGitIn(cwd)) {
  const git = (args, allowFailure = false) => {
    try {
      return runGit(args);
    } catch (error) {
      if (allowFailure) return '';
      throw error;
    }
  };
  git(['add', '--intent-to-add', '--all']);
  try {
    const statusByPath = new Map();
    for (const line of git(['diff', '--name-status', 'HEAD']).split('\n').filter(Boolean)) {
      const [status, ...rest] = line.split('\t');
      statusByPath.set(rest[rest.length - 1], status.charAt(0));
    }
    const files = [];
    for (const line of git(['diff', '--numstat', 'HEAD']).split('\n').filter(Boolean)) {
      const [insertionsText, deletionsText, ...rest] = line.split('\t');
      const filePath = rest[rest.length - 1].replace(/^"|"$/g, '');
      if (filePath.startsWith('node_modules/') || filePath.startsWith('.kangentic/')) continue;
      const status = statusByPath.get(filePath) || 'M';
      const binary = insertionsText === '-';
      const absolute = path.join(cwd, filePath);
      const tooLarge = fs.existsSync(absolute) && fs.statSync(absolute).size > MAX_DIFF_FILE_BYTES;
      const original = status === 'A' || binary ? '' : git(['show', `HEAD:${filePath}`], true);
      const modified = status === 'D' || binary || tooLarge ? '' : fs.readFileSync(absolute, 'utf-8');
      const extension = path.basename(filePath).toLowerCase().split('.').pop();
      files.push({
        path: filePath,
        status,
        binary: binary || tooLarge,
        insertions: binary ? 0 : Number(insertionsText),
        deletions: binary ? 0 : Number(deletionsText),
        original: sanitizer.apply(original),
        modified: sanitizer.apply(modified),
        language: LANGUAGE_BY_EXTENSION[extension] || null,
      });
    }
    return {
      files,
      totalInsertions: files.reduce((sum, file) => sum + file.insertions, 0),
      totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
    };
  } finally {
    git(['reset', '-q'], true);
  }
}

/** This computer's git, run in `cwd`: the runner `collectChanges` uses for a capture outside a distro. */
function localGitIn(cwd) {
  const { execFileSync } = require('node:child_process');
  return (args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// ---------------------------------------------------------------- serialization
// Physical rows with an absolute cursor (scripts/lib/demo-frame-serializer.js), the shape the
// web demo fits to any grid; the backfill script produces the same bytes from a stream on disk.
async function serializeThroughXterm(raw, cols, rows) {
  const terminal = createReplayTerminal(cols, rows);
  await new Promise((resolve) => terminal.write(raw, resolve));
  const serialized = serializePhysicalRows(terminal, { scrollback: 5000 });
  const altScreen = terminal.buffer.active.type === 'alternate';
  const peek = peekFromTerminal(terminal);
  terminal.dispose();
  return { serialized, altScreen, peek };
}

// The Monitor peek, and the two timelines derived from a recording's own stream, are computed by
// the one module the backfill script shares, so a new recording and an old one cannot disagree.
const { peekFromTerminal, computeReplayTimelines, createReplayTerminal } = require('./lib/demo-replay-timelines');
const { serializePhysicalRows } = require('./lib/demo-frame-serializer');

// ---------------------------------------------------------------- a launch in a WSL distro
/**
 * Everything a capture in a distro needs before it starts the agent: the place, as the app models
 * a CLI in a distro (`WslCliPlace`), with the drive mounts off its PATH; the folder and the scratch
 * clone as the distro sees them; the distro's user and host names for the sanitizer; and the
 * runners for git and for the leftover check. Refuses a folder outside the distro's share. The
 * agent's transcript is stamped by the distro's clock and the recording by this one. A WSL2
 * distro's clock was measured 0.7 to 1.3 s ahead of Windows on the recording machine, a different
 * amount each capture, so the skew is measured here before each one and taken off every trail line.
 */
async function resolveWslLaunch(options) {
  const { execFileSync } = require('node:child_process');
  const { importTsModule } = await import('./lib/bundle-ts-module.mjs');
  const source = (...segments) => path.join(__dirname, '..', 'src', ...segments);
  const paths = await importTsModule(source('main', 'shared', 'paths.ts'));
  const distroFacts = await importTsModule(source('main', 'agent', 'shared', 'wsl-distro.ts'));
  const cliTarget = await importTsModule(source('main', 'agent', 'shared', 'cli-target.ts'));
  const inDistro = (folder, flag) => {
    const parsed = paths.parseWslUncPath(folder);
    if (!parsed || parsed.distro.toLowerCase() !== options.wsl.toLowerCase()) {
      throw new Error(`[capture] ${flag} must be a folder in the ${options.wsl} distro's share (\\\\wsl.localhost\\${options.wsl}\\...)`);
    }
    return parsed.linuxPath;
  };
  const linuxCwd = inDistro(options.cwd, '--cwd');
  const linuxScratch = options.scratchRoot ? inDistro(options.scratchRoot, '--scratch-root') : linuxCwd;
  const facts = await distroFacts.resolveWslDistroFacts(options.wsl);
  const place = { kind: 'wsl', distro: options.wsl, facts: { ...facts, interactivePath: withoutDriveMounts(facts.interactivePath) } };
  const runInDistro = (args, timeout = 30000) => execFileSync(cliTarget.wslExecutablePath(), ['-d', options.wsl, '-e', ...args], {
    encoding: 'utf-8', env: { ...childAgentEnv(), WSL_UTF8: '1' }, timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [user, host] = runInDistro(['sh', '-c', 'id -un; hostname']).trim().split(/\r?\n/).map((line) => line.trim());
  if (!user || !host) throw new Error(`[capture] could not read the user and host names in the ${options.wsl} distro`);
  const askedAt = Date.now();
  const distroNowMs = Number(runInDistro(['date', '+%s%3N']).trim());
  const answeredAt = Date.now();
  if (!Number.isFinite(distroNowMs) || answeredAt - askedAt > MAX_CLOCK_READ_MS) {
    throw new Error(`[capture] could not read the ${options.wsl} distro's clock within ${MAX_CLOCK_READ_MS} ms, so its transcript cannot be placed on the recording's clock`);
  }
  const clockSkewMs = Math.round(distroNowMs - (askedAt + answeredAt) / 2);
  console.error(`[capture] ${options.wsl}: the agent runs in ${linuxCwd}; the distro's clock is ${clockSkewMs} ms off this computer's, taken off the trail`);
  return {
    place,
    linuxCwd,
    clockSkewMs,
    // `claude` by name: `env` finds it on the interactive PATH it was just given, as a shell would.
    invocation: (cliArgs) => cliTarget.cliInvocationForTarget({ ...place, linuxCliPath: 'claude' }, cliArgs, WSL_AGENT_ENV),
    agentHome: { home: facts.homeUnc, cwd: linuxCwd },
    identity: { user, host, home: facts.homeLinux, homeUnc: facts.homeUnc, linuxCwd: linuxScratch },
    runGit: (args) => runInDistro(['git', '-C', linuxCwd, ...args]),
    /**
     * The processes still running in the agent's folder once its terminal is closed. The exit
     * sequence ends Claude in a distro the way it ends a WSL session's (typed, never just closed:
     * .claude/rules/pty-teardown-grace.md), so one left here is an agent that missed it, and it
     * would go on editing the clone under the next capture.
     */
    leftoverProcesses: () => runInDistro(['sh', '-c', 'for entry in /proc/[0-9]*; do folder=$(readlink "$entry/cwd" 2>/dev/null) || continue; case "$folder" in "$1"|"$1"/*) echo "${entry#/proc/} $(cat "$entry/comm")";; esac; done', 'sh', linuxCwd])
      .split('\n').map((line) => line.trim()).filter((line) => line.length > 0),
    hangUp: (pids) => runInDistro(['kill', '-HUP', ...pids]),
  };
}

/**
 * Wait for what the exit sequence left in the agent's folder to end by itself, then hang it up,
 * the graceful exit measured for Claude on Linux (pty-teardown-grace.md). Reported either way.
 * A look into the distro that fails is reported and ends the wait: the recording is already made,
 * and it is written whatever this finds.
 */
async function settleWslLeftovers(wsl, sleep) {
  const look = () => {
    try {
      return wsl.leftoverProcesses();
    } catch (error) {
      console.error(`[capture] could not list what is still running in ${wsl.linuxCwd} (${error.message}); end any leftover before the next capture`);
      return null;
    }
  };
  for (let waited = 0; waited < 5000; waited += 500) {
    const running = look();
    if (running === null || running.length === 0) return;
    await sleep(500);
  }
  const leftovers = look();
  if (leftovers === null || leftovers.length === 0) return;
  console.error(`[capture] still running in ${wsl.linuxCwd} after the exit sequence: ${leftovers.join(', ')}; hanging them up`);
  try {
    wsl.hangUp(leftovers.map((line) => line.split(' ')[0]));
  } catch (error) {
    console.error(`[capture] the hangup failed (${error.message}); end them before the next capture`);
  }
}

// ---------------------------------------------------------------- main
/**
 * This script starts `kimi` with no arguments, and on the archived kimi-cli 1.52 that downloads
 * and runs the Kimi Code installer. So only a CLI that prints a bare version gets that far.
 */
function refuseArchivedKimi() {
  const { execFileSync } = require('node:child_process');
  const probe = toSpawnable('kimi', ['--version']);
  const version = execFileSync(probe.file, probe.args, { encoding: 'utf-8', env: buildEnv(), timeout: 20000 }).trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`kimi on PATH is not Kimi Code: ${version.split('\n')[0]}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let pty;
  try {
    pty = require('node-pty');
  } catch (error) {
    console.error('Failed to load node-pty. Try: npm rebuild node-pty');
    throw error;
  }
  const command = buildCommand(options.agent, options.cwd, options.prompt, options.mode, options.model, options.resume, { mcpConfig: options.mcpConfig, settings: options.settings, readableDirectories: options.readableDirectories, readOnly: options.readOnly });
  if (options.agent === 'kimi') refuseArchivedKimi();
  const wsl = options.wsl ? await resolveWslLaunch(options) : null;
  if (options.trust) await seedTrust(options.agent, options.cwd, wsl ? wsl.place : null);
  // A worktree run rewrites the clone it sits in, so the worktree keeps its own path under the
  // project's home (C:\Users\dev\work\contoso-web\.kangentic\worktrees\<folder>). A distro run's
  // clone becomes the host folder (--demo-path).
  const sanitizer = buildSanitizer({ ...options, cwd: options.scratchRoot || options.cwd, wsl: wsl ? wsl.identity : null, demoPath: options.demoPath });

  console.error(`[capture] ${options.agent} in ${options.cwd} (${options.cols}x${options.rows})`);
  console.error(`[capture] ${command.exe} ${command.args.map((value) => (value.includes(' ') ? JSON.stringify(value) : value)).join(' ')}`);

  const startedAt = Date.now();
  let raw = '';
  // The same bytes with their arrival times, so the web build can replay the session as it
  // happened rather than paint its last frame. Coalesced into 100 ms windows: a window is the
  // unit the sanitizer rewrites, and a path split across two windows is what assertClean on
  // the joined stream exists to catch.
  const stream = [];
  let lastOutputAt = Date.now();
  let exited = false;
  let exitCode = null;
  // The recording ends where the agent's work ends: the exit sequence's own frames (the typed
  // /exit, "press Ctrl-C again", a resume hint) are not part of the session being shown.
  let recording = true;

  // In a distro the agent is wsl.exe's child, started in its folder by --cd; wsl.exe itself starts
  // in this computer's home, since a share path is no folder a Windows process can start in.
  const launch = wsl
    ? (() => {
      const invocation = wsl.invocation(command.args);
      return { file: invocation.file, args: wslSpawnArgs(invocation.args, wsl.linuxCwd), cwd: os.homedir(), env: { ...buildEnv(), ...invocation.env } };
    })()
    : (() => {
      const spawnable = toSpawnable(command.exe, command.args);
      return { file: spawnable.file, args: spawnable.args, cwd: options.cwd, env: buildEnv() };
    })();
  console.error(`[capture] spawning ${launch.file}`);
  const child = pty.spawn(launch.file, launch.args, {
    name: 'xterm-256color',
    cols: options.cols,
    rows: options.rows,
    cwd: launch.cwd,
    env: launch.env,
  });

  child.onData((data) => {
    if (!recording) return;
    raw += data;
    const at = Date.now() - startedAt;
    const last = stream[stream.length - 1];
    if (last && at - last.t < 100) last.data += data;
    else stream.push({ t: at, data });
    lastOutputAt = Date.now();
  });
  const exitPromise = new Promise((resolve) => {
    child.onExit(({ exitCode: code }) => {
      exited = true;
      exitCode = code;
      resolve();
    });
  });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let reason = 'timeout';
  let followUpSent = false;
  // The browser note, pasted once the first turn goes quiet, and when it went in on the recording's
  // clock: the web build freezes the terminal just before `atMs` and plays on from there on Send.
  const pasteText = options.pasteFile ? fs.readFileSync(options.pasteFile, 'utf-8') : null;
  let pasteSent = false;
  const paste = { atMs: null, enterAtMs: null };
  // How much output there was when the paste's first Enter went in: --stop-when reads from here.
  let rawLengthAtEnter = 0;
  // --answer-yes: when each permission question was answered, and how much output there was then.
  const answers = [];
  let rawLengthAtLastAnswer = 0;
  // When the follow-up's first key and its Enter went in, on the recording's clock. The web build
  // rests the terminal just before `atMs`, plays the echo of each key the scene types (one every
  // FOLLOW_UP_KEY_MS), and plays on from `enterAtMs` when the scene sends Enter.
  const followUpTiming = { atMs: null, enterAtMs: null };
  for (;;) {
    await sleep(500);
    const elapsed = Date.now() - startedAt;
    if (exited) { reason = 'exited'; break; }
    if (elapsed > options.timeout * 1000) { reason = 'timeout'; break; }
    // A session shown as working has to END mid-turn: the last frame is the spinner and the tool
    // calls in flight, not a finished answer. The agent still gets its exit sequence afterwards.
    // --stop-when ends it on the first output that matches (the test command starting, say),
    // which lands at the same point of the work however fast the model was that run.
    if (options.stopAfter && elapsed > options.stopAfter * 1000) { reason = 'stop-after'; break; }
    if (options.stopWhen && elapsed > 5000 && (pasteText === null || paste.enterAtMs !== null)) {
      if (options.stopWhen.test(stopWhenTail(raw, pasteText === null ? null : rawLengthAtEnter))) { reason = 'stop-when'; break; }
    }
    // The owner's Yes to a permission question the reply asks, pressed once the question has been
    // on screen and still for a moment, as a person reads it. Each question is answered once: only
    // output after the last answer is read for the next.
    if (options.answerYes && paste.enterAtMs !== null && Date.now() - lastOutputAt > ANSWER_QUIET_MS
      && endsOnPermissionQuestion(raw.slice(rawLengthAtLastAnswer))) {
      if (answers.length >= MAX_ANSWERS) { reason = 'question'; break; }
      answers.push({ atMs: Date.now() - startedAt });
      console.error(`[capture] answering the permission question Yes (${answers.length})`);
      child.write('\r');
      rawLengthAtLastAnswer = raw.length;
      lastOutputAt = Date.now();
      continue;
    }
    if (elapsed > options.min * 1000 && Date.now() - lastOutputAt > options.idle * 1000) {
      if (options.followUp && !followUpSent && endsOnPermissionQuestion(raw)) {
        // Typed into the agent's own question, the follow-up would answer it rather than the
        // reply, and the recording would still read as captured.
        reason = 'question';
        break;
      }
      if (options.followUp && !followUpSent) {
        // Typed as a user types it, so the input box takes it as keys rather than a paste, and
        // sent with Enter once the last key has landed.
        followUpSent = true;
        console.error(`[capture] the first turn went quiet; typing the follow-up: ${options.followUp}`);
        followUpTiming.atMs = Date.now() - startedAt;
        for (const character of options.followUp) {
          child.write(character);
          await sleep(FOLLOW_UP_KEY_MS);
        }
        await sleep(500);
        followUpTiming.enterAtMs = Date.now() - startedAt;
        child.write('\r');
        lastOutputAt = Date.now();
        continue;
      }
      if (pasteText !== null && !pasteSent && endsOnPermissionQuestion(raw)) {
        // Pasted into the agent's own question, the note would answer it.
        reason = 'question';
        break;
      }
      if (pasteText !== null && !pasteSent) {
        // The paste engine's delivery (src/main/pty/paste-engine.ts): the whole packet, then Enter
        // as its own write once the TUI has drawn the paste and gone quiet for the settle window,
        // never sooner than the minimum gap after the paste (Claude is still committing the paste
        // before that, and an earlier Enter is lost) and never later than the size-scaled cap. An
        // Enter that draws no reply within the first wait is sent once more, as the engine retries it.
        pasteSent = true;
        console.error('[capture] the first turn went quiet; pasting the browser note');
        const packet = pastePacket(pasteText);
        paste.atMs = Date.now() - startedAt;
        const pastedAt = Date.now();
        const outputBeforePaste = lastOutputAt;
        child.write(packet);
        const capMs = Math.max(PASTE_TIMINGS.capMinMs, Math.round(packet.length * PASTE_TIMINGS.capPerByteMs) + PASTE_TIMINGS.capMinMs);
        while (Date.now() - pastedAt < capMs) {
          await sleep(50);
          if (lastOutputAt > outputBeforePaste && Date.now() - lastOutputAt >= PASTE_TIMINGS.settleIdleMs) break;
        }
        if (Date.now() - pastedAt < PASTE_TIMINGS.minGapMs) await sleep(PASTE_TIMINGS.minGapMs - (Date.now() - pastedAt));
        rawLengthAtEnter = raw.length;
        for (const waitMs of PASTE_TIMINGS.enterWaitsMs) {
          const bytesBeforeEnter = raw.length;
          paste.enterAtMs = Date.now() - startedAt;
          child.write('\r');
          const enteredAt = Date.now();
          while (Date.now() - enteredAt < waitMs && raw.length - bytesBeforeEnter < PASTE_TIMINGS.enterEvidenceBytes) await sleep(50);
          if (raw.length - bytesBeforeEnter >= PASTE_TIMINGS.enterEvidenceBytes) break;
          console.error('[capture] the Enter after the paste drew nothing; sending it once more');
        }
        lastOutputAt = Date.now();
        continue;
      }
      reason = 'idle';
      break;
    }
    if (elapsed % 10000 < 500) console.error(`[capture] ${(elapsed / 1000).toFixed(0)}s, ${raw.length} bytes`);
  }
  console.error(`[capture] stopping after ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${reason}), ${raw.length} bytes`);

  recording = false;
  if (!exited) {
    // The adapter's exit sequence, then the same grace SessionManager.kill() gives a young agent.
    for (const chunk of command.exit) {
      child.write(chunk);
      await sleep(400);
    }
    await Promise.race([exitPromise, sleep(1500)]);
    if (!exited) {
      child.kill();
      await Promise.race([exitPromise, sleep(1500)]);
    }
  }
  if (wsl) await settleWslLeftovers(wsl, sleep);
  // Each stage announces itself: a capture that stalls after the recording ended (seen on long
  // Codex sessions) is then a named stage in the matrix log, not a silent watchdog kill.
  console.error(`[capture] exit sequence done (agent ${exited ? 'exited' : 'still running'})`);
  const missed = missedSecondTurn({ followUp: options.followUp, followUpSent, pasteRequested: pasteText !== null, pasteSent, reason });
  if (missed) throw new Error(missed);

  // Two views of the same bytes ship. The serialized terminal state is what a still frame and
  // the marketing captures paint; the timed stream is what the live frame replays as it
  // happened. Each window of the stream is sanitized on its own, and the joined result is
  // checked as one string, so a path the agent printed across a window boundary cannot slip
  // through half-rewritten.
  const { serialized, altScreen, peek } = await serializeThroughXterm(raw, options.cols, options.rows);
  console.error(`[capture] serialized ${serialized.length} bytes through xterm`);
  const cleanSerialized = sanitizer.apply(serialized);
  sanitizer.assertClean(cleanSerialized, 'serialized');
  const cleanStream = stream.map((window) => ({ t: window.t, data: sanitizer.apply(window.data) }));
  sanitizer.assertClean(cleanStream.map((window) => window.data).join(''), 'stream');
  console.error(`[capture] sanitized the frame and ${cleanStream.length} stream windows`);
  const cleanPeek = peek.map((line) => sanitizer.apply(line));
  for (const line of cleanPeek) sanitizer.assertClean(line, 'peek');
  // The moment the live frame opens a session shown as working: this long before the recording's
  // end, the rest streaming in after the page opens (--live-tail, from the manifest's liveTailMs
  // or the session's own). A still and the marketing captures paint this frame for such a
  // session, so every view starts from the same moment, and the Monitor peek at that moment
  // rides along. A recording shorter than the tail has none: the frame starts it from the top.
  let openFrame = null;
  const lastWindow = stream[stream.length - 1];
  if (options.liveTail > 0 && lastWindow && lastWindow.t > options.liveTail) {
    const openAt = lastWindow.t - options.liveTail;
    const rawUpToOpen = stream.filter((window) => window.t <= openAt).map((window) => window.data).join('');
    const open = await serializeThroughXterm(rawUpToOpen, options.cols, options.rows);
    const cleanOpen = sanitizer.apply(open.serialized);
    sanitizer.assertClean(cleanOpen, 'open frame');
    const cleanOpenPeek = open.peek.map((line) => sanitizer.apply(line));
    for (const line of cleanOpenPeek) sanitizer.assertClean(line, 'open frame peek');
    openFrame = { beforeEndMs: options.liveTail, serialized: cleanOpen, peek: cleanOpenPeek };
    console.error(`[capture] open frame at ${(openAt / 1000).toFixed(1)}s: ${cleanOpen.length} bytes`);
  }
  // How the Monitor card's peek changes as the agent works, and the screen itself every quarter
  // second. Frames are what a terminal on any other grid plays instead of the bytes, so they are
  // the live path wherever the recording's own grid cannot be reproduced. The stream is already
  // sanitized, so both are too; they are checked again because each is read from the RENDERED
  // buffer, where cursor positioning can join text the sanitizer only ever saw in separate
  // windows.
  const { peekTimeline, frameTimeline } = await computeReplayTimelines({ stream: cleanStream, cols: options.cols, rows: options.rows });
  for (const change of peekTimeline) {
    for (const line of change.lines) sanitizer.assertClean(line, `peek timeline at ${change.t} ms`);
  }
  for (const entry of frameTimeline) sanitizer.assertClean(entry.frame, `frame timeline at ${entry.t} ms`);
  const recordedSeconds = (lastWindow ? lastWindow.t / 1000 : 0).toFixed(0);
  console.error(`[capture] peek timeline: ${peekTimeline.length} change(s) across ${recordedSeconds}s`);
  console.error(`[capture] frame timeline: ${frameTimeline.length} frame(s) across ${recordedSeconds}s`);

  const changes = collectChanges(options.cwd, sanitizer, wsl?.runGit);
  for (const file of changes.files) {
    sanitizer.assertClean(file.original, `changes ${file.path} (original)`);
    sanitizer.assertClean(file.modified, `changes ${file.path} (modified)`);
  }
  console.error(`[capture] working tree: ${changes.files.length} file(s) changed, +${changes.totalInsertions} -${changes.totalDeletions}`);

  let agentVersion = null;
  try {
    const { execFileSync } = require('node:child_process');
    const probe = wsl
      ? (() => { const invocation = wsl.invocation(['--version']); return { file: invocation.file, args: invocation.args, env: { ...buildEnv(), ...invocation.env } }; })()
      : { ...toSpawnable(command.exe, ['--version']), env: buildEnv() };
    agentVersion = execFileSync(probe.file, probe.args, { encoding: 'utf-8', env: probe.env, timeout: 20000 }).trim().split('\n')[0];
  } catch { agentVersion = null; }
  console.error(`[capture] agent version: ${agentVersion || 'unknown'}`);

  // The board card's default Card Preview prints the agent's newest message, and that prose is not
  // recoverable from the terminal bytes: the stream carries TUI chrome, and parsing prose back out
  // of it is the fragile path .claude/rules/web-demo-parity.md exists to avoid. The agent's own
  // transcript has it, and main reads the same file to build the real trail, so the derivation
  // imports main's parsers rather than restating them.
  const capturedAt = new Date().toISOString();
  const durationMs = Date.now() - startedAt;
  let messageTrail = [];
  // The run's transcript is matched once and serves both derivations: the card's trail, and
  // the whole transcript the conversation viewer shows when --transcript-out asks for it.
  let transcript = null;
  let extract = null;
  if ((options.messageTrail || options.transcriptOut) && options.prompt.length > 0) {
    try {
      const { importTsModule } = await import('./lib/bundle-ts-module.mjs');
      extract = await importTsModule(path.join(__dirname, '..', 'tests', 'captures', 'helpers', 'message-trail-extract.ts'));
      transcript = await extract.extractTranscript(
        { agent: options.agent, prompt: options.prompt, capturedAt, durationMs },
        options.cwd,
        wsl ? wsl.agentHome : undefined,
      );
      // The recording's first millisecond on the distro's clock, which stamped the transcript.
      if (transcript && wsl) transcript = { ...transcript, startMs: transcript.startMs + wsl.clockSkewMs };
      if (options.messageTrail) {
        const derived = transcript ? extract.buildMessageTrail(transcript.entries, transcript.startMs, durationMs) : [];
        // Validate into a local first, and adopt it only once every entry has passed. Assigning
        // messageTrail before the check would leave a half-validated trail in place when
        // assertClean throws, and the catch below would then write the leaking entry to disk while
        // reporting an empty one. backfill-demo-message-trails.mjs validates in this same order.
        const sanitized = derived.map((entry) => ({ ...entry, text: sanitizer.apply(entry.text) }));
        for (const entry of sanitized) sanitizer.assertClean(entry.text, `message trail at ${entry.t} ms`);
        messageTrail = sanitized;
        console.error(`[capture] message trail: ${messageTrail.length} line(s)`);
      }
    } catch (error) {
      // Never lose an expensive capture over this. The recording itself is intact, and
      // tests/unit/demo-message-trail-seeded.test.ts refuses an undocumented empty trail in CI, so
      // a silent gap cannot survive. Re-derive with scripts/backfill-demo-message-trails.mjs.
      console.error(`[capture] message trail: FAILED, writing an empty one. ${error.message}`);
      transcript = null;
    }
  } else if (options.messageTrail && pasteSent) {
    // A resumed conversation with no prompt of its own: what the agent said after the paste is the
    // card's newest message, as it is on the desktop once a browser note lands.
    try {
      const { importTsModule } = await import('./lib/bundle-ts-module.mjs');
      extract = await importTsModule(path.join(__dirname, '..', 'tests', 'captures', 'helpers', 'message-trail-extract.ts'));
      const pasted = await extract.extractPastedTranscript({ pastedText: pasteText, capturedAt, durationMs }, options.cwd);
      const sanitized = extract.buildMessageTrail(pasted.entries, pasted.startMs, durationMs).map((entry) => ({ ...entry, text: sanitizer.apply(entry.text) }));
      for (const entry of sanitized) sanitizer.assertClean(entry.text, `message trail at ${entry.t} ms`);
      messageTrail = sanitized;
      console.error(`[capture] message trail after the paste: ${messageTrail.length} line(s)`);
    } catch (error) {
      console.error(`[capture] message trail: FAILED, writing an empty one. ${error.message}`);
    }
  }
  if (options.transcriptOut) {
    if (transcript) {
      // The viewer ends where the terminal does: the exit sequence above came after the last byte.
      const streamEndMs = cleanStream.length > 0 ? cleanStream[cleanStream.length - 1].t : durationMs;
      const entries = extract.transcriptWithinRecording(transcript.entries, transcript.startMs, streamEndMs);
      writeTranscript(options.transcriptOut, { sessionOptions: options, capturedAt, durationMs, entries, sanitizer });
    } else {
      // The web build refuses to seed a session the manifest marks without its transcript file,
      // so this cannot ship silently; scripts/backfill-demo-transcripts.mjs re-derives it.
      console.error(`[capture] transcript: FAILED, nothing written to ${options.transcriptOut}`);
    }
  }

  const record = {
    agent: options.agent,
    agentVersion,
    project: options.project,
    prompt: options.prompt,
    cols: options.cols,
    rows: options.rows,
    capturedAt,
    durationMs,
    stopReason: reason,
    exitCode,
    altScreen,
    rawBytes: raw.length,
    serialized: cleanSerialized,
    peek: cleanPeek,
    openFrame,
    peekTimeline,
    frameTimeline,
    messageTrail,
    changes,
    stream: cleanStream,
  };
  if (pasteSent) {
    // When the note went in, on the stream's clock, the text exactly as the paste carried it, and
    // the screen just before it: the conversation finished and waiting, which is what the web
    // build shows until Send and what a still paints, with the rows above the screen.
    const pastedText = sanitizer.apply(pastePacket(pasteText).slice('\x1b[200~'.length, -'\x1b[201~'.length));
    sanitizer.assertClean(pastedText, 'pasted note');
    // A window coalesces 100 ms of output, so one that opened just before the paste could carry the
    // paste's own echo into the frame. The TUI had been quiet for the idle span, so none should.
    if (cleanStream.some((window) => window.t <= paste.atMs && window.t > paste.atMs - 100)) {
      throw new Error('[capture] output arrived just before the paste, so the frame before it is not the waiting conversation; nothing was written');
    }
    const beforePaste = await serializeThroughXterm(cleanStream.filter((window) => window.t <= paste.atMs).map((window) => window.data).join(''), options.cols, options.rows);
    sanitizer.assertClean(beforePaste.serialized, 'frame before the paste');
    record.paste = { atMs: paste.atMs, enterAtMs: paste.enterAtMs, text: pastedText, frame: beforePaste.serialized };
    if (options.answerYes) record.answers = answers;
    console.error(`[capture] frame before the paste: ${beforePaste.serialized.length} bytes`);
  }
  if (followUpSent) {
    // The follow-up as the user typed it, when its keys and its Enter went in, and the screen just
    // before the first key: the agent's question, waiting. The web build rests the terminal on that
    // frame until the scene types the same text.
    const typedText = sanitizer.apply(options.followUp);
    sanitizer.assertClean(typedText, 'follow-up');
    if (outputJustBefore(cleanStream, followUpTiming.atMs)) {
      throw new Error('[capture] output arrived just before the follow-up, so the frame before it is not the waiting question; nothing was written');
    }
    const beforeFollowUp = await serializeThroughXterm(cleanStream.filter((window) => window.t <= followUpTiming.atMs).map((window) => window.data).join(''), options.cols, options.rows);
    sanitizer.assertClean(beforeFollowUp.serialized, 'frame before the follow-up');
    record.followUp = { atMs: followUpTiming.atMs, enterAtMs: followUpTiming.enterAtMs, keyMs: FOLLOW_UP_KEY_MS, text: typedText, frame: beforeFollowUp.serialized };
    console.error(`[capture] follow-up typed at ${followUpTiming.atMs} ms, sent at ${followUpTiming.enterAtMs} ms`);
  }
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, JSON.stringify(record, null, 2), 'utf-8');
  console.error(`[capture] wrote ${options.out} (raw ${raw.length} bytes recorded, serialized ${cleanSerialized.length} bytes kept, alt screen: ${altScreen})`);
}

/**
 * The agent's transcript as the conversation viewer reads it, sanitized whole: main's own parser
 * produced the entries, so the shape is the desktop's, and the identity rewrite runs over every
 * string in them (tool inputs and results quote absolute paths). Shared with
 * scripts/backfill-demo-transcripts.mjs, which writes the same file for a recording already on
 * disk; keep the two in step.
 */
function writeTranscript(outPath, { sessionOptions, capturedAt, durationMs, entries, sanitizer }) {
  const sanitized = sanitizeDeep(entries, sanitizer);
  sanitizer.assertClean(JSON.stringify(sanitized), 'transcript');
  const record = { agent: sessionOptions.agent, project: sessionOptions.project, prompt: sessionOptions.prompt, capturedAt, durationMs, entries: sanitized };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2), 'utf-8');
  console.error(`[capture] transcript: ${sanitized.length} entries written to ${outPath}`);
}

// Run as a script, never on require: tests/unit/capture-agent-scrollback-args.test.ts imports the
// argument parsing and the launch shapes.
if (require.main === module) {
  main().then(() => {
    // A force-killed agent can leave the ConPTY handle open, which keeps the event loop alive and
    // stalls the matrix driver behind a process that has nothing left to do.
    process.exit(0);
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { parseArgs, buildCommand, endsOnPermissionQuestion, stopWhenTail,pastePacket, missedSecondTurn, serializeThroughXterm, wslSpawnArgs, withoutDriveMounts, settleWslLeftovers, collectChanges, claudeVersionOf, outputJustBefore, PASTE_TIMINGS, CLAUDE_READ_ONLY_TOOLS, WSL_AGENT_ENV, FOLLOW_UP_QUIET_MS };
