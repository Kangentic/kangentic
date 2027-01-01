/**
 * Classification for `better-sqlite3` failures, so the degradation paths can
 * tell a user what happened instead of showing them a stack trace.
 *
 * Nothing in `src/` inspected a `SQLITE_*` code before this module. It exists
 * because of Sentry DESKTOP-9/A/B: one install hit `SQLITE_IOERR` on the global
 * `index.db` and the raw `SqliteError` crossed IPC as
 * `Error invoking remote method 'project:list'`. That message names the channel
 * and says nothing about the file, the cause, or what the user can do.
 *
 * The codes here are the ones a healthy install can still hit for reasons
 * outside the app: an antivirus scan or a cloud-sync client holding the file,
 * a read-only or full volume, failing storage. They are environmental, so the
 * copy points at the environment rather than at Kangentic.
 */

/** The shape `better-sqlite3` throws. It is not exported as a value by the package. */
interface SqliteErrorLike extends Error {
  code: string;
}

/**
 * True for a `better-sqlite3` error carrying a `SQLITE_*` code.
 *
 * Deliberately duck-typed rather than an `instanceof` check: `SqliteError` is
 * not exported from `better-sqlite3`'s type surface, and many unit suites mock
 * the driver wholesale, so their errors are plain objects carrying a `code`.
 */
export function isSqliteError(error: unknown): error is SqliteErrorLike {
  if (!(error instanceof Error)) return false;
  const code = (error as Partial<SqliteErrorLike>).code;
  return typeof code === 'string' && code.startsWith('SQLITE_');
}

/** True when another connection held the lock for this connection's whole busy wait. */
export function isSqliteBusy(error: unknown): boolean {
  return isSqliteError(error) && error.code === 'SQLITE_BUSY';
}

/**
 * True when the driver's own native library would not load, so no database was ever opened
 * (Sentry DESKTOP-98: a Linux system older than the library supports). Trying again in the
 * same run cannot help.
 */
export function isLibraryLoadFailure(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_DLOPEN_FAILED';
}

/** SQLite codes that say our statement was wrong, not that the machine refused it. */
const STATEMENT_DEFECT_CODE = /^SQLITE_(ERROR|MISUSE|RANGE|MISMATCH|CONSTRAINT)(_|$)/;

/**
 * True for a SQLite failure that is a defect of ours: SQL that is wrong, or a row a constraint
 * refused. Every other code is the machine's: a lock, a full disk, a file that would not open.
 * A report that goes out as a warning for the machine's failures asks this, since
 * `isEnvironmentFailure` counts every SQLite code.
 */
export function isSqliteStatementDefect(error: unknown): boolean {
  return isSqliteError(error) && STATEMENT_DEFECT_CODE.test(error.code);
}

/**
 * True for the error `better-sqlite3` throws when a statement runs on a connection
 * that was closed. Outside a quit, main closes a project's connection only when the
 * project is removed (`closeProjectDb`), so a caller that raced a delete can tell
 * that from a database that will not read. It is a `TypeError` with no code, so only
 * its fixed text names it.
 */
export function isClosedConnectionError(error: unknown): boolean {
  return error instanceof TypeError && error.message === 'The database connection is not open';
}

/**
 * The one-line technical cause shown under the file path in the unreadable-database
 * dialog, e.g. `disk I/O error (SQLITE_IOERR)`.
 *
 * A non-SQLite failure still reaches here. Opening the database can fail with a
 * plain `Error` (a native addon that will not load, or the directory refusing a
 * mkdir), and the user needs a line either way, so this falls back to the message
 * rather than returning nothing.
 */
export function describeSqliteFailure(error: unknown): string {
  if (isSqliteError(error)) return `${error.message} (${error.code})`;
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
