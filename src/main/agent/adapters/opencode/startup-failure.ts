import { FINAL_OUTPUT_TAIL_CHARACTERS, finalLinesOf, identifyLoginFailure } from '../../shared/user-setup-failure';
import { readableTerminalText } from '../../../../shared/terminal/ansi-strip';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';

/**
 * OpenCode's own words, read out of the 1.18.31 binary. Its config errors are not
 * here: Kangentic hands it a plugin, so a config error may be ours.
 */
const LOGIN_SENTENCES: readonly RegExp[] = [
  /^Authentication is missing or has expired \(the endpoint is likely behind an SSO or identity-aware proxy\)\.$/,
];

/** See `AgentAdapter.identifyUserSetupFailure`. */
export function identifyOpenCodeUserSetupFailure(finalOutput: string): UserSetupMatch | null {
  return identifyLoginFailure(finalOutput, LOGIN_SENTENCES);
}

/**
 * Two lines of OpenCode 1's root help, read from 1.18.31
 * (`tests/fixtures/opencode-1.18.31-standalone-rejected.txt`): its default
 * command, and the `--agent` option OpenCode 2's TUI does not have (GitHub
 * #720). Each is matched from the start of its line through its description
 * only: OpenCode sets yargs to 100 columns (`.wrap(100)`), so its type column
 * sits past the edge of a narrower terminal, which may wrap it off the line.
 */
const OPENCODE_1_HELP_LINES: readonly RegExp[] = [
  /^opencode \[project\]\s+start opencode tui(?:\s|$)/,
  /^--agent\s+agent to use(?:\s|$)/,
];

/** The help is 55 lines at 100 columns, and more once a narrower terminal wraps it. The shell's prompt follows. */
const HELP_LINE_COUNT = 120;

/** The OpenCode 2 flag a spawn passes when it could not read the version (`openCodeSpawnWiresV2`). */
const STANDALONE_FLAG = '--standalone';

/**
 * Whether the launch line the shell echoed holds `--standalone`, read the way the
 * help lines are: escapes gone, from the same tail. Its line breaks are joined,
 * because a terminal narrower than the echoed line can break the flag in two, and
 * a PowerShell prompt plus the CLI's path already fills most of 80 columns.
 */
function launchPassedStandalone(finalOutput: string): boolean {
  return readableTerminalText(finalOutput.slice(-FINAL_OUTPUT_TAIL_CHARACTERS))
    .replace(/\r?\n|\r/g, '')
    .includes(STANDALONE_FLAG);
}

/** The notice for an OpenCode 1 that was started as OpenCode 2. Two sentences under the notice's 200-character cap. */
export const OPENCODE_1_STARTED_AS_2 =
  'This OpenCode is OpenCode 1, which does not take --standalone. '
  + 'Kangentic could not read its version, so it started it as OpenCode 2.';

/**
 * See `AgentAdapter.describeStartupFailure`. A spawn whose version cannot be
 * read is wired as OpenCode 2, and an OpenCode 1 does not take `--standalone`.
 * Its yargs runs strict: measured on 1.18.31, it prints its logo and whole help
 * with no error line and exits 1. The shell stays, so the agent-absence sweep
 * finds the CLI gone, and without a sentence here the card went quiet.
 *
 * Both must hold: the output ends in OpenCode 1's help, and the launch passed
 * `--standalone`, which the shell echoed. The help alone is not enough, since
 * OpenCode 1 prints it for any option it does not know.
 */
export function describeOpenCodeStartupFailure(finalOutput: string, _exitCode: number): string | null {
  if (!launchPassedStandalone(finalOutput)) return null;
  const lines = finalLinesOf(finalOutput, HELP_LINE_COUNT);
  const endsInOpenCode1Help = OPENCODE_1_HELP_LINES.every((shape) => lines.some((line) => shape.test(line)));
  return endsInOpenCode1Help ? OPENCODE_1_STARTED_AS_2 : null;
}
