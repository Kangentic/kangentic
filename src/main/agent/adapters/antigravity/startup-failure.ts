import { identifyLoginFailure } from '../../shared/user-setup-failure';
import { namedStartupScreen, type StartupScreenWords } from '../../shared/startup-screen';
import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import type { AgentStartupScreen } from '../../../../shared/types';

/**
 * The screens agy 1.6.3 draws before its first turn and then waits on. The first
 * and the last were recorded on 2026-12-23 (`tests/fixtures/antigravity-1.6.3-*.txt`):
 * each comes before SessionStart, and a prompt given on the command line waits behind it.
 *
 * - Sign-in shows for an agy with no login. Its welcome line, "You are currently
 *   not signed in.", is not matched: a signed-in agy draws it too, for the moment
 *   its saved login takes to load.
 * - The second sign-in entry is the one an agy told to use Google's Application
 *   Default Credentials shows when it finds none. Its words were read out of the
 *   1.6.3 binary. The screen itself was never recorded.
 * - Folder trust shows for a folder missing from `trustedWorkspaces`, which
 *   `trust-manager.ts` writes ahead of every launch.
 */
const STARTUP_SCREENS: readonly StartupScreenWords[] = [
  { screen: 'sign_in', words: ['Select login method:', 'Continue with Google', 'Navigate'] },
  { screen: 'sign_in', words: ['No authentication methods available.', 'ADC authentication failed.', 'Press ctrl+c or ctrl+d twice to exit.'] },
  {
    screen: 'trust_prompt',
    words: ['Do you trust the contents of this project?', 'requires permission to read, edit, and execute files here.', 'Yes, I trust this folder'],
  },
];

/** See `AgentAdapter.namesStartupScreen` and `namedStartupScreen`. */
export function antigravityNamesStartupScreen(finalOutput: string): AgentStartupScreen | null {
  return namedStartupScreen(finalOutput, STARTUP_SCREENS);
}

/**
 * See `AgentAdapter.startupScreenWaitsOnUser`. Sign-in is the user's to finish. Folder
 * trust is not one: Kangentic writes the entry, so the screen means that write failed.
 */
export function antigravityStartupScreenWaitsOnUser(screen: AgentStartupScreen): boolean {
  return screen === 'sign_in';
}

/**
 * The Antigravity CLI's own words, read out of the 1.4.12 binary, for a print run.
 * Its welcome banner is not here: it shows in a healthy TUI.
 */
const LOGIN_SENTENCES: readonly RegExp[] = [
  /^Error: authentication required\. Run '.+' to log in(?:, then retry)?\.$/,
  /^Print mode: not logged in and no controlling terminal; cannot complete interactive login$/,
];

/** See `AgentAdapter.identifyUserSetupFailure`. */
export function identifyAntigravityUserSetupFailure(finalOutput: string): UserSetupMatch | null {
  return identifyLoginFailure(finalOutput, LOGIN_SENTENCES);
}
