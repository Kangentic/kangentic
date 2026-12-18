import { finalLinesOf, identifyLoginFailure } from '../../shared/user-setup-failure';
import { namedStartupScreen, type StartupScreenWords } from '../../shared/startup-screen';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import type { AgentStartupScreen, StartupScreenFacts } from '../../../../shared/types';
import { codexOpenStartupDialog } from './program-status-parser';

/**
 * The screens Codex 0.172.0's TUI draws before its first turn and then waits on
 * for a key, each as its title and the words it draws after it, read from the
 * `rust-v0.172.0` source (`codex-rs/tui/src/onboarding/trust_directory.rs`,
 * `startup_hooks_review.rs`, `model_migration.rs`). Every one comes before the
 * SessionStart hook and holds a prompt given on the command line, so a session
 * stopped at one draws output and then runs no hook (Sentry DESKTOP-4C).
 *
 * - Folder trust shows for a folder with no `trust_level = "trusted"` entry,
 *   which `trust-manager.ts` writes ahead of every launch.
 * - Hooks review shows when any hook for the folder is new or changed since it
 *   was trusted, which `hook-trust.ts` covers for Kangentic's own hooks only.
 * - The model migration notice shows when OpenAI's model list offers an upgrade
 *   for the configured model, on any version, and nothing Kangentic passes stops it.
 *
 * Taken from the source, not from a capture: a Windows run of 0.172.0 showed
 * none of them (`docs/telemetry/error-reporting.md`, `agent_session_id`).
 */
const STARTUP_SCREENS: readonly StartupScreenWords[] = [
  { screen: 'trust_prompt', words: ['Trust this folder? Codex can read, edit, and run files here', 'Trust and continue'] },
  { screen: 'hooks_review', words: ['Hooks need review', 'Hooks can run outside the sandbox after you trust them.', 'Trust all and continue'] },
  // The footer is fixed text (`model_migration.rs`'s own test reads `enter/esc confirm`),
  // so a prompt that quotes the heading does not match.
  { screen: 'model_migration', words: ['Codex just got an upgrade. Introducing', 'enter/esc', 'quit'] },
];

/**
 * See `AgentAdapter.namesStartupScreen` and `namedStartupScreen`. Codex's own
 * status record for a dialog still open is read first (0.171.0 and later, folder
 * trust and hooks review). The screen's words stay as the reading for an older
 * Codex and for the model migration notice, which has no record.
 */
export function codexNamesStartupScreen(finalOutput: string): AgentStartupScreen | null {
  return codexOpenStartupDialog(finalOutput) ?? namedStartupScreen(finalOutput, STARTUP_SCREENS);
}

/**
 * See `AgentAdapter.startupScreenWaitsOnUser`. The model migration notice always:
 * OpenAI's model list raises it on any version and nothing Kangentic passes stops
 * it, so a session held there waits on its user, which is no missed capture.
 *
 * Hooks review only with `hookTrust` `confirmed`. Codex shows it when any hook for
 * the folder is untrusted or modified, counted through its app server with the
 * spawn's `-c` overrides applied (`rust-v0.177.0`: `startup_hooks_review.rs`,
 * `hooks_rpc.rs`, `lib.rs`), and `confirmed` means Codex trusted the hook set
 * Kangentic passed. So the review that still shows lists the user's or the
 * project's own hooks, which the user answers (Sentry DESKTOP-4C, 0.73.1). Any
 * other word means Kangentic's own trust did not take, which is ours to see.
 *
 * Folder trust is never one: `trust-manager.ts` writes the trust entry ahead of
 * every launch, so the screen showing means that write failed, which is ours.
 */
export function codexStartupScreenWaitsOnUser(screen: AgentStartupScreen, facts: StartupScreenFacts): boolean {
  if (screen === 'model_migration') return true;
  return screen === 'hooks_review' && facts.hookTrust === 'confirmed';
}

/**
 * Codex CLI's own words for a login it can no longer refresh, read out of the
 * 0.163.0 binary beside `login/src/auth/manager.rs`. Bare `Not logged in` is not
 * here: `codex login status` and `/mcp` print it in a working session. Neither is
 * a 401 on a request (0.171.0 answered the first request after a fresh API key
 * login with one, and the next request worked).
 */
const LOGIN_SENTENCES: readonly RegExp[] = [
  /^Your access token could not be refreshed because your refresh token (?:has expired|was already used|was revoked)\. Please log out and sign in again\.$/,
  /^Your access token could not be refreshed\. Please log out and sign in again\.$/,
];

/**
 * Codex refusing a repository's own `.codex/config.toml` and exiting at launch,
 * in the words 0.171.0 printed (a TOML parse error in that file). Kangentic writes
 * nothing in a project's `.codex` folder, so the file is the user's. Not
 * `Error loading config.toml`: Kangentic writes trust tables into the home
 * `config.toml` and passes `-c` overrides, so a refusal of those may be ours.
 * Only the sentence's start is matched: the path makes the line long, and the
 * terminal wraps it at its width.
 */
const PROJECT_CONFIG_REFUSED = /^Error: Error parsing project config file \S/;

/** See `AgentAdapter.identifyUserSetupFailure`. */
export function identifyCodexUserSetupFailure(finalOutput: string): UserSetupMatch | null {
  const login = identifyLoginFailure(finalOutput, LOGIN_SENTENCES);
  if (login) return login;
  const refused = finalLinesOf(finalOutput).find((line) => PROJECT_CONFIG_REFUSED.test(line));
  return refused === undefined ? null : { failure: 'bad_configuration', line: refused };
}

/** Where in the file the parser stopped, when the line kept it (a narrow terminal wraps it off). */
const PARSE_POSITION = /: (TOML parse error at line \d+, column \d+)/;

/**
 * The start of the line Codex 0.171.0 prints for `codex resume <id>` of a
 * conversation it has no record of, then exits 1 about 2 s in (measured in a PTY,
 * `tests/fixtures/codex-0.171.0-resume-missing.txt`). The rest of the line ("Run
 * `codex resume` without an ID ...") is advice a narrow terminal wraps off.
 */
const RESUME_MISS_LEAD = 'ERROR: No saved session found with ID ';
/** The lead with its id captured. The lead holds no regex metacharacter, so it is used as written. */
const RESUME_MISS = new RegExp(`^${RESUME_MISS_LEAD}([0-9a-fA-F-]{8,})\\.`);

/**
 * The start of the line Codex 0.174.0 prints for `codex resume <id>` of a
 * conversation whose rollout it found and could not read, then exits 1 about
 * 1.5 s in (openai/codex#64014; an emptied rollout in a PTY,
 * `tests/fixtures/codex-0.174.0-resume-unreadable.txt`). 0.171.0 printed the
 * resume miss above for the same file. The rest of the line is the store's own
 * error chain with the rollout's path in it three times, which a terminal wraps.
 *
 * Deliberately not a missing conversation: the rollout is there and may hold
 * turns, so `codexNamesMissingConversation` must not start the lineage fresh on
 * it. The card says what happened and the user decides.
 */
const RESUME_UNREADABLE = /^Error: thread\/read failed: /;

/** See `AgentAdapter.namesMissingConversation`. A line that starts with the refusal, for this id. */
export function codexNamesMissingConversation(finalOutput: string, agentSessionId: string): boolean {
  const expected = `${RESUME_MISS_LEAD}${agentSessionId}.`;
  return finalLinesOf(finalOutput).some((line) => line.startsWith(expected));
}

/**
 * See `AgentAdapter.describeStartupFailure`. Codex exits at launch on these and
 * its shell stays, so the agent-absence sweep finds it gone, and without a
 * sentence here the card went quiet. Only failures Codex names in its own words.
 */
export function describeCodexStartupFailure(finalOutput: string, _exitCode: number): string | null {
  const resumeMiss = finalLinesOf(finalOutput).map((line) => RESUME_MISS.exec(line)).find((match) => match !== null);
  if (resumeMiss) {
    // Three sentences under the notice's 200-character cap, the remedy last.
    return `Codex found no conversation to resume (session ${resumeMiss[1].slice(0, 8)}). Its history was cleaned up `
      + 'or moved. Move the task to To Do and back to start fresh.';
  }
  if (finalLinesOf(finalOutput).some((line) => RESUME_UNREADABLE.test(line))) {
    return 'Codex could not read this conversation\'s saved history. Move the task to To Do and back to start fresh.';
  }
  const setupFailure = identifyCodexUserSetupFailure(finalOutput);
  if (!setupFailure) return null;
  if (setupFailure.failure === 'login_required') return `Codex needs a new sign-in. ${setupFailure.line}`;
  const position = PARSE_POSITION.exec(setupFailure.line)?.[1];
  return `Codex could not read this project's .codex/config.toml${position ? ` (${position})` : ''}. Fix the file, then start the task again.`;
}
