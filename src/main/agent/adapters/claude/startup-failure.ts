import { readableTerminalText } from '../../../../shared/terminal/ansi-strip';
import { FINAL_OUTPUT_TAIL_CHARACTERS, finalLinesOf, identifyLoginFailure } from '../../shared/user-setup-failure';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import type { AgentStartupScreen } from '../../../../shared/types';
import { namedStartupScreen, screenEndsWithPrompt, type StartupScreenWords } from '../../shared/startup-screen';

/**
 * Claude Code's own account of a `--resume <id>` it could not honour. Printed
 * as the CLI's last line before it exits with code 1 (verified on 2.1.276:
 * `claude --resume 00000000-0000-0000-0000-000000000000 -p hi`). The id is
 * optional in the match so a future wording that drops it still reads as the
 * same failure.
 */
const RESUME_NOT_FOUND = /No conversation found with session ID:?\s*([0-9a-fA-F-]{8,})?/;

/**
 * Read a startup failure out of the CLI's final output. See
 * `AgentAdapter.describeStartupFailure` for the contract and for why this is
 * a notice after the fact rather than a guard before the spawn.
 *
 * The exit code is accepted for parity with the contract but not required to
 * match: the wording is the evidence, and an unreadable transcript has been
 * seen to end the CLI with code 0 while a missing one ends it with code 1.
 */
export function describeClaudeStartupFailure(finalOutput: string, _exitCode: number): string | null {
  if (rootBypassRefusalLine(finalOutput) !== null) {
    // Two sentences under the notice's 200-character cap, the remedy last. It
    // holds for a Plan column too: Claude refuses the allow flag a Plan session
    // gets when its plan continues in Bypass with the same line.
    return 'Claude Code will not allow skipping permission checks when it runs as root. '
      + 'Use a permission mode other than Bypass here, or connect to the host as another user.';
  }
  const text = readableTerminalText(finalOutput.slice(-FINAL_OUTPUT_TAIL_CHARACTERS));
  const resumeMiss = RESUME_NOT_FOUND.exec(text);
  if (resumeMiss) {
    const sessionId = resumeMiss[1];
    const which = sessionId ? ` (session ${sessionId.slice(0, 8)})` : '';
    // Three sentences under the notice's 200-character cap (task-git.ts
    // `describeSpawnFailure`), which trims at a sentence boundary: the remedy
    // is the sentence the user acts on, so it must survive the trim.
    return `Claude Code found no conversation to resume${which}. Its transcript was cleaned up `
      + 'or the project folder moved. Move the task to To Do and back to start fresh.';
  }
  return null;
}

/**
 * See `AgentAdapter.namesMissingConversation`. A whole line, unlike the notice
 * above, because this one decides a task's next launch: a typed prompt can quote
 * the sentence. The id keeps out a line about another conversation. It cannot
 * tell this launch's miss from one a resume's ring carried in, since every
 * attempt resumes the same id, or from a typed prompt that wrapped so a row holds
 * the sentence alone. The caller's no-turns check is what makes both safe.
 */
export function claudeNamesMissingConversation(finalOutput: string, agentSessionId: string): boolean {
  const expected = `No conversation found with session ID: ${agentSessionId}`;
  return finalLinesOf(finalOutput).includes(expected);
}

/**
 * Claude Code's own words for a login it cannot use, from its 2.1.318 string table
 * and a refused `--print` run (`tests/fixtures/claude-refused-api-key-stream.jsonl`).
 * An interactive launch with a bad key opens a dialog and keeps running (the header
 * of `claude-startup-failure.test.ts`), so this only ever reads a run that ended.
 *
 * Configuration has one line of its own, below (`ROOT_BYPASS_REFUSED`). A bad
 * settings file opens a dialog, and the `--settings` errors that do exit name the
 * file Kangentic wrote moments before launch, which is ours.
 */
const LOGIN_SENTENCES: readonly RegExp[] = [
  /^Not logged in · Please run \/login$/,
  /^Login expired · Please run \/login$/,
  /^OAuth token revoked · Please run \/login$/,
  /^Login reached its time limit · Please run \/login$/,
  /^Invalid API key · Fix external API key$/,
  /^Invalid auth token · Fix external auth token$/,
  /^Authentication required · Sign in again to continue$/,
];

/**
 * Claude Code's refusal to skip permission checks as root (Sentry DESKTOP-2E: a
 * new SSH host is often entered as root). Measured on 2.1.328, run as uid 0 on
 * Linux (`tests/fixtures/claude-root-bypass-refusal.json`): both
 * `--dangerously-skip-permissions` and `--allow-dangerously-skip-permissions`
 * print this one line through `console.error`, unwrapped, and exit 1 before any
 * request. Anchored to the line's start, as Codex's `PROJECT_CONFIG_REFUSED` is,
 * so a typed prompt that quotes it does not match. The 71 characters it reads fit an
 * 80-column row, so a terminal that did hard-wrap it still matches.
 */
const ROOT_BYPASS_REFUSED = /^--dangerously-skip-permissions cannot be used with root\/sudo privileges/;

/** The root refusal line in the final output, or null. */
function rootBypassRefusalLine(finalOutput: string): string | null {
  return finalLinesOf(finalOutput).find((line) => ROOT_BYPASS_REFUSED.test(line)) ?? null;
}

/**
 * See `AgentAdapter.identifyUserSetupFailure`. The root refusal is the user's
 * host account, so it is `bad_configuration`: no retry and no event.
 */
export function identifyClaudeUserSetupFailure(finalOutput: string): UserSetupMatch | null {
  const login = identifyLoginFailure(finalOutput, LOGIN_SENTENCES);
  if (login) return login;
  const refused = rootBypassRefusalLine(finalOutput);
  return refused === null ? null : { failure: 'bad_configuration', line: refused };
}

/**
 * Screens Claude Code draws before it starts and then waits on, each as its title,
 * two of its choices and its footer. The bypass warning and the trust prompt were measured on 2.1.332 (Windows) and 2.1.328
 * (Linux, bash) with `scripts/probe-claude-startup-screens.js` and a sandboxed
 * config folder, and again on 2.1.352 (Windows), where the footer reads "enter to
 * confirm · esc to cancel" in lower case, which `namedStartupScreen` reads in any
 * case. Each draws on the normal screen before SessionStart, the status
 * line and the alt screen, so a launch that stops at one shows no sign Claude ran.
 * On 2.1.358 that held for all of them, on the classic renderer as on fullscreen
 * (`SessionManager.awaitInputReady` rests on it). The first two start on "No, exit",
 * so a bare Enter ends Claude with exit code 1.
 *
 * - The bypass warning shows for `--dangerously-skip-permissions` and for
 *   `--allow-dangerously-skip-permissions` when no user, local, flag or policy
 *   settings hold `skipDangerousModePermissionPrompt` (2.1.332's bundle, and the
 *   probe's `bypass-reverted` and `allow-reverted` cells). 2.1.332 moves the old
 *   `.claude.json` `bypassPermissionsModeAccepted` into the user settings file at
 *   start. An account folder whose `settings.json` an earlier refresh copied over
 *   lost it there, and stops here until the user accepts again (the launches of
 *   Sentry DESKTOP-2J fit that). On 2.1.352 the key in the `--settings` file a
 *   launch passes starts Claude straight to its input box (`bypass-flag-skip`), so a
 *   Design agent that runs bypass passes it (`skipBypassWarning`).
 * - The trust prompt shows for a folder whose trust entry is missing from the
 *   `.claude.json` Claude reads (`trust-missing`). By 2.1.358 its title is "Trust
 *   this folder?", with the same choices.
 * - The MCP approval shows for a server in the project's `.mcp.json` nobody has
 *   answered for, in bypass too (`mcp-approval-bypass`), so a Design agent can stop
 *   at it. A bare Enter at a single server's approval starts Claude without that
 *   server. Several new servers share one screen (`mcp-approval-several`).
 */
const STARTUP_SCREENS: readonly StartupScreenWords[] = [
  {
    screen: 'bypass_warning',
    words: ['WARNING: Claude Code running in Bypass Permissions mode', 'No, exit', 'Yes, I accept', 'Enter to confirm · Esc to cancel'],
  },
  {
    screen: 'trust_prompt',
    words: ['Quick safety check: Is this a project you created or one you trust?', 'No, exit', 'Yes, I trust this folder', 'Enter to confirm · Esc to cancel'],
  },
  {
    screen: 'trust_prompt',
    words: ['Trust this folder?', 'No, exit', 'Yes, I trust this folder', 'Enter to confirm · Esc to cancel'],
  },
  {
    screen: 'mcp_approval',
    words: ['New MCP server found in this project', 'Use this MCP server', 'Continue without using this MCP server', 'Enter to confirm · Esc to reject'],
  },
  {
    screen: 'mcp_approval',
    words: ['new MCP servers found in this project', 'Select any you wish to enable', 'Enable selected', 'Space to select · Esc to reject all'],
  },
];

/**
 * See `AgentAdapter.namesStartupScreen` and `namedStartupScreen`. On Linux Claude
 * places each word with a column move (`ESC[12G`), and under ConPTY each row of
 * the screen arrives as a move to its third column, which is why the match reads
 * with spaces removed. The order of all four parts is what keeps a typed prompt
 * that quotes the title from matching.
 *
 * A screen answered with "Yes" stays in the tail too, but its launch shows Claude
 * ran and makes no launch report, so it is never asked about.
 */
export function claudeNamesStartupScreen(finalOutput: string): AgentStartupScreen | null {
  return namedStartupScreen(finalOutput, STARTUP_SCREENS);
}

/**
 * The prompt a resume on another account opens, as its title, its first two choices
 * and its footer, from a screenshot of 2.1.345 on Windows. 2.1.345's bundle holds the
 * two choices word for word and its changelog names the title, but Claude builds the
 * footer as it draws, so only the screenshot shows that. The other two choices hold
 * account emails. It draws after SessionStart and fires no hook while it is open, so
 * the screen is the only sign of it. Its focus starts on "Exit Claude Code". Kangentic
 * turns it off (`CommandBuilder.accountDialogEnvironment`), and a user can turn it back on.
 */
const ACCOUNT_PROMPT_WORDS: readonly string[] = [
  'This session belongs to another account',
  'Exit Claude Code',
  'Change login',
  'enter to confirm · esc to exit',
];

/** See `AgentAdapter.promptHoldingKeys`. */
export function claudePromptHoldingKeys(screen: string): string | null {
  return screenEndsWithPrompt(screen, ACCOUNT_PROMPT_WORDS) ? 'the agent is asking which account to use' : null;
}
