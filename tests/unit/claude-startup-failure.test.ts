/**
 * Claude's startup-failure recognizer (`describeStartupFailure`).
 *
 * The one case it names: a `--resume <id>` of a conversation the CLI can no
 * longer find. Verified wording and exit code on Claude Code 2.1.276:
 * `claude --resume 00000000-0000-0000-0000-000000000000 -p hi` prints
 * `No conversation found with session ID: 00000000-...` and exits 1. In the
 * wild that is a transcript Claude's own cleanup removed, or a project folder
 * that moved; the card simply went quiet with no notice (#682 follow-up).
 *
 * Why it is the only case. Six startup shapes were probed on the INTERACTIVE
 * CLI (node-pty, 2.1.276, 2026-09-18), since a recognizer only ever runs on
 * a session that ended. Three do not end it: a bad `ANTHROPIC_API_KEY` opens
 * a use-this-key dialog and then the TUI; a `--settings` file with invalid
 * JSON opens the TUI and auto-submits a "fix these settings issues" prompt;
 * an unknown `--model` warns and opens the TUI. Two end it besides the resume
 * miss: an invalid `--permission-mode` (commander's usage error, which the
 * command builder cannot produce), and a missing `--settings` file (`Error:
 * Settings file not found: <path>`, exit 1). The last was left out on
 * purpose: Kangentic writes that file moments before launch and guards the
 * one deletion race (`SessionFileManager.nullifyPaths`), and its wording is
 * a plausible thing for an agent working in THIS repo to print before a
 * normal `/exit`, which would toast a false notice. Add a recognizer when a
 * shape is seen on a real card, with the wording it printed.
 */
import { describe, it, expect } from 'vitest';
import {
  claudeNamesMissingConversation,
  claudeNamesStartupScreen,
  describeClaudeStartupFailure,
  identifyClaudeUserSetupFailure,
} from '../../src/main/agent/adapters/claude/startup-failure';
import conptyCaptures from '../fixtures/conpty-cmd-failures.json';
import launchCaptures from '../fixtures/launch-output-captures.json';
import rootRefusal from '../fixtures/claude-root-bypass-refusal.json';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';

const MISSING_ID = '2451ea6b-0035-47a3-bf0c-d2371074312c';

/**
 * A captured line with its spaces written as cursor moves, the way ConPTY writes
 * a row it repaints as a cell diff. Built from the real bytes, not captured: every
 * capture of these lines from a fresh cmd held real spaces (conpty-cmd-failures.json),
 * and the shape was only seen on repainted TUI rows. A ring that holds it must
 * still read.
 */
function asRepaintedRow(output: string, sentence: string): string {
  expect(output).toContain(sentence);
  return output.replace(sentence, sentence.replaceAll(' ', '\x1b[1C'));
}

describe('real ConPTY output under cmd', () => {
  const { claudeResumeMiss, claudeNotLoggedIn, resumedId } = conptyCaptures;
  const missSentence = `No conversation found with session ID: ${resumedId}`;

  it('names the miss on the captured stream', () => {
    expect(describeClaudeStartupFailure(claudeResumeMiss, 0)).toContain('found no conversation to resume');
  });

  it('names the miss on a repainted row, whose spaces are cursor moves', () => {
    const repainted = asRepaintedRow(claudeResumeMiss, missSentence);
    expect(describeClaudeStartupFailure(repainted, 0)).toContain('(session 2451ea6b)');
  });

  it('identifies a login line on the captured stream, under the line Claude prints ahead of it', () => {
    expect(identifyClaudeUserSetupFailure(claudeNotLoggedIn)?.failure).toBe('login_required');
  });

  it('identifies a login line on a repainted row', () => {
    const repainted = asRepaintedRow(claudeNotLoggedIn, 'Not logged in · Please run /login');
    expect(identifyClaudeUserSetupFailure(repainted)?.line).toBe('Not logged in · Please run /login');
  });
});

// Real pty bytes of Claude Code 2.1.328 run as root on Linux with each bypass flag
// (`tests/fixtures/claude-root-bypass-refusal.json`). Sentry DESKTOP-2E: a Claude on an
// SSH host exited at start with words no class matched, and its card said nothing.
describe('Claude refusing a bypass flag as root', () => {
  const { dangerouslySkipPermissions, allowDangerouslySkipPermissions } = rootRefusal.captures;
  const refusalLine = '--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons';
  // The ring a host launch holds: bash's echo of the typed line, the handoff clear,
  // Claude's refusal, and bash's prompt back.
  const hostRing = (output: string): string => `root@host:~# clear; claude --dangerously-skip-permissions\r\n\x1b[H\x1b[2J\x1b[3J${output}root@host:~# `;

  it('identifies either flag\'s refusal as the user\'s configuration, with Claude\'s line', () => {
    for (const capture of [dangerouslySkipPermissions, allowDangerouslySkipPermissions]) {
      expect(identifyClaudeUserSetupFailure(hostRing(capture.output))).toEqual({ failure: 'bad_configuration', line: refusalLine });
    }
  });

  it('names it in a notice under the 200-character cap, with the remedy last', () => {
    const description = describeClaudeStartupFailure(hostRing(dangerouslySkipPermissions.output), dangerouslySkipPermissions.exitCode);
    expect(description).toContain('when it runs as root');
    expect(description).toMatch(/connect to the host as another user\.$/);
    expect((description ?? '').length).toBeLessThanOrEqual(200);
  });

  it('matches nothing in a typed prompt that quotes the refusal inside a longer line', () => {
    const echoed = `$ claude "why does it print ${refusalLine}"\r\n$ `;
    expect(identifyClaudeUserSetupFailure(echoed)).toBeNull();
    expect(describeClaudeStartupFailure(echoed, 0)).toBeNull();
  });

  // A ring can hold both lines: a signed-out Claude run as root. The login is what the user fixes first.
  it.each([
    ['ahead of', (login: string, refusal: string) => `${login}\r\n${refusal}`],
    ['after', (login: string, refusal: string) => `${refusal}${login}\r\n`],
  ])('names the login line when it sits %s the root refusal', (_order, build) => {
    const loginLine = 'Not logged in · Please run /login';
    const ring = hostRing(build(loginLine, dangerouslySkipPermissions.output));
    expect(ring).toContain(refusalLine);
    expect(identifyClaudeUserSetupFailure(ring)?.failure).toBe('login_required');
  });

  it('is what the adapter exposes through the generic capabilities', () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.identifyUserSetupFailure(hostRing(dangerouslySkipPermissions.output))?.failure).toBe('bad_configuration');
    expect(adapter.describeStartupFailure?.(hostRing(dangerouslySkipPermissions.output), 1)).toContain('runs as root');
  });
});

describe('claudeNamesMissingConversation', () => {
  const { claudeResumeMiss, resumedId } = conptyCaptures;

  it('reads the captured miss for the id being resumed', () => {
    expect(claudeNamesMissingConversation(claudeResumeMiss, resumedId)).toBe(true);
  });

  it('says nothing of a line about another conversation', () => {
    expect(claudeNamesMissingConversation(claudeResumeMiss, '11111111-0000-4000-8000-000000000000')).toBe(false);
  });

  it('says nothing of a typed line that quotes the sentence', () => {
    const echoed = `C:\\project>claude "fix: No conversation found with session ID: ${resumedId}"\r\nC:\\project>`;
    expect(claudeNamesMissingConversation(echoed, resumedId)).toBe(false);
  });

  it('is what the adapter exposes through the generic capability', () => {
    expect(new ClaudeAdapter().namesMissingConversation(claudeResumeMiss, resumedId)).toBe(true);
  });
});

// Real pty bytes of the screens Claude draws before it starts and waits on
// (`tests/fixtures/launch-output-captures.json`): bash on Linux, where each word is
// placed with a column move, and ConPTY, where each row is a move to its third
// column. A launch stopped at one shows no sign Claude ran (Sentry DESKTOP-2J).
describe('claudeNamesStartupScreen', () => {
  it('names the bypass warning Claude waits on under bash', () => {
    expect(claudeNamesStartupScreen(launchCaptures.bashBypassWarningWaiting)).toBe('bypass_warning');
  });

  it('names the bypass warning after its default No, exit ended Claude and bash drew its prompt', () => {
    expect(claudeNamesStartupScreen(launchCaptures.bashBypassWarningExited)).toBe('bypass_warning');
  });

  it('names the bypass warning under ConPTY', () => {
    expect(claudeNamesStartupScreen(launchCaptures.conptyBypassWarningExited)).toBe('bypass_warning');
  });

  // Sentry DESKTOP-2J on 0.73.1: Claude Code 2.1.352 draws the footer in lower case,
  // and a case-exact read named nothing, so the stalled start reported `other`.
  it('names the bypass warning Claude Code 2.1.352 draws with its lower-case footer', () => {
    expect(launchCaptures.conptyBypassWarning2_1_352).toContain('enter\x1b[1Cto\x1b[1Cconfirm');
    expect(claudeNamesStartupScreen(launchCaptures.conptyBypassWarning2_1_352)).toBe('bypass_warning');
  });

  it('names the trust prompt, which Claude leaves with its own sentence', () => {
    expect(claudeNamesStartupScreen(launchCaptures.bashTrustPromptExited)).toBe('trust_prompt');
  });

  // Claude draws the trust prompt before the bypass warning on a launch that shows both,
  // so the screen it stopped at is the newer one, whichever order the tail holds them in.
  it('names the newer screen when the tail holds both', () => {
    const trustThenBypass = launchCaptures.bashTrustPromptExited + launchCaptures.bashBypassWarningWaiting;
    const bypassThenTrust = launchCaptures.bashBypassWarningWaiting + launchCaptures.bashTrustPromptExited;
    expect(claudeNamesStartupScreen(trustThenBypass)).toBe('bypass_warning');
    expect(claudeNamesStartupScreen(bypassThenTrust)).toBe('trust_prompt');
  });

  // 2.1.358 renamed the trust prompt, and the read by its old title named nothing.
  it('names the trust prompt Claude Code 2.1.358 draws under its new title', () => {
    expect(claudeNamesStartupScreen(launchCaptures.conptyTrustPrompt2_1_358)).toBe('trust_prompt');
  });

  // A Design agent can stop at this one in bypass mode too, and its stall read `other`.
  it('names the approval of one new MCP server, and of several on one screen', () => {
    expect(claudeNamesStartupScreen(launchCaptures.conptyMcpApproval2_1_358)).toBe('mcp_approval');
    expect(claudeNamesStartupScreen(launchCaptures.conptyMcpApprovalSeveral2_1_358)).toBe('mcp_approval');
  });

  it('names nothing in a launch that drew neither', () => {
    expect(claudeNamesStartupScreen(launchCaptures.bashCommandPrintedAndExited)).toBeNull();
    expect(claudeNamesStartupScreen(launchCaptures.bashShellRefusedLine)).toBeNull();
  });

  it('names nothing in a typed line that quotes the title alone', () => {
    const echoed = '$ claude "why does it say WARNING: Claude Code running in Bypass Permissions mode"\r\n$ ';
    expect(claudeNamesStartupScreen(echoed)).toBeNull();
  });

  it('is what the adapter exposes through the generic capability', () => {
    expect(new ClaudeAdapter().namesStartupScreen(launchCaptures.bashBypassWarningWaiting)).toBe('bypass_warning');
  });
});

describe('describeClaudeStartupFailure', () => {
  it('names a resume of a conversation the CLI could not find, with the id it printed', () => {
    const output = `\x1b[?25l\x1b[2J\x1b[HNo conversation found with session ID: ${MISSING_ID}\r\n`;

    const description = describeClaudeStartupFailure(output, 1);

    expect(description).not.toBeNull();
    expect(description).toContain('found no conversation to resume');
    expect(description).toContain('(session 2451ea6b)');
    expect(description).toContain('Move the task to To Do');
    // `describeSpawnFailure` (task-git.ts) trims a notice past 200 characters
    // at a sentence boundary. The remedy is the last sentence, so the whole
    // description has to fit or the user is told what broke and not what to do.
    expect((description ?? '').length).toBeLessThanOrEqual(200);
  });

  it('still names the failure when the wording carries no id', () => {
    expect(describeClaudeStartupFailure('No conversation found with session ID\n', 1)).toContain('no conversation to resume');
  });

  it('does not depend on the exit code', () => {
    // An unreadable transcript has been seen to end the CLI with code 0 and a
    // different message; a missing one ends it with code 1. The wording is
    // the evidence, so the same line reads the same whatever the code.
    expect(describeClaudeStartupFailure(`No conversation found with session ID: ${MISSING_ID}`, 0)).not.toBeNull();
  });

  it('reads only the tail, and finds the line there in a long ring', () => {
    const filler = 'x'.repeat(200_000);
    expect(describeClaudeStartupFailure(`${filler}\nNo conversation found with session ID: ${MISSING_ID}\n`, 1)).not.toBeNull();
    // The same line buried past the tail window is not this session's last word.
    expect(describeClaudeStartupFailure(`No conversation found with session ID: ${MISSING_ID}\n${filler}`, 1)).toBeNull();
  });

  it('returns null for a normal exit and for a crash it cannot name', () => {
    expect(describeClaudeStartupFailure('Goodbye!\n', 0)).toBeNull();
    expect(describeClaudeStartupFailure('TypeError: cannot read properties of undefined\n    at main\n', 1)).toBeNull();
    expect(describeClaudeStartupFailure('', 1)).toBeNull();
  });

  it('is what the adapter exposes through the generic capability', () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.describeStartupFailure?.(`No conversation found with session ID: ${MISSING_ID}`, 1))
      .toBe(describeClaudeStartupFailure(`No conversation found with session ID: ${MISSING_ID}`, 1));
  });

  it('finds the phrase across a ConPTY repaint that splits it with a cursor move and an erase-to-end-of-line', () => {
    // A real ConPTY redraw of a row: the cursor jumps mid-line and erases to
    // the end of it, landing between two words of the phrase rather than
    // before the whole line like the screen-clear fixture above.
    const output = 'No conversation \x1b[3;17H\x1b[Kfound with session ID: 12345678-1234-1234-1234-123456789abc\r\n';

    const description = describeClaudeStartupFailure(output, 1);

    expect(description).not.toBeNull();
    expect(description).toContain('found no conversation to resume');
    expect(description).toContain('(session 12345678)');
  });

  it('does not read the same cursor-move-and-erase interleaving as the phrase on an unrelated line', () => {
    // Same escape sequences, different words: proves the stripped text has to
    // actually contain the phrase, not just survive ANSI stripping.
    const output = 'Reading configuration \x1b[3;17H\x1b[Kfrom disk, please wait...\r\n';

    expect(describeClaudeStartupFailure(output, 1)).toBeNull();
  });
});
