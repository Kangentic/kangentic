import { readableTerminalText } from '../../../../shared/ansi-strip';
import { FINAL_OUTPUT_TAIL_CHARACTERS, finalLinesOf, identifyLoginFailure } from '../../shared/user-setup-failure';
import type { UserSetupMatch } from '../../../../shared/user-configuration-error';
import type { AgentStartupScreen } from '../../../../shared/types';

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
 * Nothing for configuration. A bad settings file opens a dialog, and the `--settings`
 * errors that do exit name the file Kangentic wrote moments before launch, which
 * is ours.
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

/** See `AgentAdapter.identifyUserSetupFailure`. */
export function identifyClaudeUserSetupFailure(finalOutput: string): UserSetupMatch | null {
  return identifyLoginFailure(finalOutput, LOGIN_SENTENCES);
}

/**
 * The two screens Claude Code draws before it starts and then waits on, each as its
 * title, its two choices and its footer. Measured on 2.1.332 (Windows) and 2.1.328
 * (Linux, bash) with `scripts/probe-claude-startup-screens.js` and a sandboxed
 * config folder. Each draws on the normal screen before SessionStart, the status
 * line and the alt screen, so a launch that stops at one shows no sign Claude ran.
 * Its focus starts on "No, exit", so a bare Enter ends Claude with exit code 1.
 *
 * - The bypass warning shows for `--dangerously-skip-permissions` and for
 *   `--allow-dangerously-skip-permissions` when no user, local, flag or policy
 *   settings hold `skipDangerousModePermissionPrompt` (2.1.332's bundle, and the
 *   probe's `bypass-reverted` and `allow-reverted` cells). 2.1.332 moves the old
 *   `.claude.json` `bypassPermissionsModeAccepted` into the user settings file at
 *   start. An account folder whose `settings.json` an earlier refresh copied over
 *   lost it there, and stops here until the user accepts again (the launches of
 *   Sentry DESKTOP-2J fit that).
 * - The trust prompt shows for a folder whose trust entry is missing from the
 *   `.claude.json` Claude reads (`trust-missing`).
 */
const STARTUP_SCREENS: ReadonlyArray<{ screen: AgentStartupScreen; words: readonly string[] }> = [
  {
    screen: 'bypass_warning',
    words: ['WARNING: Claude Code running in Bypass Permissions mode', 'No, exit', 'Yes, I accept', 'Enter to confirm · Esc to cancel'],
  },
  {
    screen: 'trust_prompt',
    words: ['Quick safety check: Is this a project you created or one you trust?', 'No, exit', 'Yes, I trust this folder', 'Enter to confirm · Esc to cancel'],
  },
];

/** Text with every space removed. */
function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * See `AgentAdapter.namesStartupScreen`. The newest screen whose words all appear,
 * in order, in the output's tail.
 *
 * Read with the spaces removed. On Linux Claude places each word with a column
 * move (`ESC[12G`), which `readableTerminalText` drops, and under ConPTY each row
 * of the screen arrives as a move to its third column, so a row and the words on
 * it run together either way. The order of all four parts is what keeps a typed
 * prompt that quotes the title from matching.
 *
 * A screen answered with "Yes" stays in the tail too, but its launch shows Claude
 * ran and makes no launch report, so it is never asked about.
 */
export function claudeNamesStartupScreen(finalOutput: string): AgentStartupScreen | null {
  const text = withoutSpaces(readableTerminalText(finalOutput.slice(-FINAL_OUTPUT_TAIL_CHARACTERS)));
  let newest: { screen: AgentStartupScreen; titleIndex: number } | null = null;
  for (const { screen, words } of STARTUP_SCREENS) {
    const [title, ...rest] = words.map(withoutSpaces);
    const titleIndex = text.lastIndexOf(title);
    if (titleIndex === -1 || !containsInOrder(text, rest, titleIndex + title.length)) continue;
    if (newest === null || titleIndex > newest.titleIndex) newest = { screen, titleIndex };
  }
  return newest?.screen ?? null;
}

/** Whether every word appears in `text`, in order, at or after `startIndex`. */
function containsInOrder(text: string, words: readonly string[], startIndex: number): boolean {
  let searchFrom = startIndex;
  for (const word of words) {
    const foundIndex = text.indexOf(word, searchFrom);
    if (foundIndex === -1) return false;
    searchFrom = foundIndex + word.length;
  }
  return true;
}
