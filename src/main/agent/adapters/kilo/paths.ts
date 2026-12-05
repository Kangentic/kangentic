import path from 'node:path';
import { openCodeDataHome } from '../opencode/session-history-parser';

/**
 * Where the Kilo CLI keeps its data on this computer.
 *
 * Kilo is an OpenCode 1 fork and keeps OpenCode's layout under its own name:
 * `<data>/kilo/`, where `<data>` is `XDG_DATA_HOME` when it is an absolute path
 * and `<homedir>/.local/share` otherwise, on every platform. Measured on Windows
 * 11 with Kilo CLI 7.8.40: with `XDG_DATA_HOME` set, `kilo.db` and `auth.json`
 * land in `%XDG_DATA_HOME%\kilo`, and without it in
 * `%USERPROFILE%\.local\share\kilo`. That is the rule OpenCode follows, so the
 * data home is read through the same helper (`openCodeDataHome`).
 *
 * As with OpenCode, these are read from Kangentic's own environment. A value set
 * only in a shell profile reaches the TUI the PTY's login shell starts and not
 * this process, so such a database is read at the default place.
 */
export function kiloDataDirectory(): string {
  return path.join(openCodeDataHome(), 'kilo');
}

/**
 * Kilo's SQLite session database: `KILO_DB` when set (Kilo's rename of
 * OpenCode's `OPENCODE_DB`), resolved against the data folder when relative,
 * else `kilo.db` in the data folder. It holds OpenCode 1's `session`, `message`
 * and `part` tables (measured on 7.8.40), so OpenCode 1's readers read it.
 */
export function kiloDbPath(): string {
  const override = process.env.KILO_DB?.trim();
  if (override && override !== ':memory:') {
    return path.isAbsolute(override) ? override : path.join(kiloDataDirectory(), override);
  }
  return path.join(kiloDataDirectory(), 'kilo.db');
}

/** The provider sign-ins `kilo auth login` writes, a JSON object keyed by provider id. */
export function kiloAuthPath(): string {
  return path.join(kiloDataDirectory(), 'auth.json');
}
