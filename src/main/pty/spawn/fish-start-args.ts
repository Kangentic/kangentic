/**
 * What fish is started with, on this computer (`resolveShellArgs`) and on an SSH
 * host (`loginFlagsFor` in the host program). It has its own module because the
 * host program cannot load `pty-spawn.ts`, which reaches electron.
 *
 * fish 4.1 and later asks the terminal what it supports as it starts, and runs
 * nothing until an answer comes or 10 s pass. Only a terminal on screen answers
 * here (`.claude/rules/xterm-query-replies.md`), so an agent whose terminal was
 * not open started 10 s late (Sentry DESKTOP-2J). Measured with
 * `scripts/probe-fish-startup-query.py` on fish 4.6.0, 4.8.1 and 4.10.1: a typed
 * line ran after 10.1 s with nothing answering, and after 0.04 s with this.
 *
 * - An argument, not `fish_features` in the environment, which would replace the
 *   user's own value and reach every fish started inside. fish adds the argument
 *   to the user's value, and a nested fish does not get it.
 * - fish 3.0.2 (Debian 10, the oldest an SSH host can have) to 4.0.2 have no such
 *   query, and accept the name without a message.
 * - fish calls the opt-out temporary. A version that ignores it brings the wait
 *   back, with no error.
 */
export const FISH_START_ARGS: readonly string[] = ['--features=no-query-term'];
