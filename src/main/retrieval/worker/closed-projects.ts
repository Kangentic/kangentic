/**
 * What the retrieval worker answers for a project main closed to delete it.
 *
 * `project.close` shuts the project's connection, and a request that took its
 * handle before the close would run its next statement on it after an await:
 * better-sqlite3 throws `TypeError: The database connection is not open`, which
 * main reports as a defect (Sentry DESKTOP-61). The long jobs stop first
 * (`runJob`'s `shouldContinue` reads the close). This is the backstop for any
 * statement still left after an await: a request whose project is closed by the
 * time it fails on the shut handle replies with the same plain closed error
 * `getDb` throws, which main does not report. Only that one failure is
 * rewritten, so a real defect in a request that overlaps a delete still reaches
 * main as it was. The project is read from `params.projectId` alone: a method
 * that names its projects another way (`projectIds`) is not covered here, and
 * catches per project itself.
 */

/** The error a request for a project closed for deletion fails with: a plain
 *  `Error`, which main's failed-reply report skips. */
export function projectClosedError(projectId: string, cause?: unknown): Error {
  return new Error(`Project ${projectId} was closed for deletion`, cause === undefined ? undefined : { cause });
}

/** What better-sqlite3 throws for a statement on a connection that was closed. */
const SHUT_HANDLE_MESSAGE = 'The database connection is not open';

function isShutHandleFailure(error: unknown): boolean {
  return error instanceof TypeError && error.message === SHUT_HANDLE_MESSAGE;
}

/**
 * The failure to reply with: `error` itself, or the closed error carrying it
 * when it is the shut-handle failure (itself or as its direct `cause`) of a
 * request that names a project closed now. Never for `project.close` itself: it
 * marks the project closed before it closes anything, so its own failure (a
 * close that threw, after which main stops the worker) must reach main as it was.
 */
export function closedProjectFailure(
  error: unknown,
  method: string,
  params: unknown,
  isClosed: (projectId: string) => boolean,
): unknown {
  if (method === 'project.close') return error;
  const shutHandle = isShutHandleFailure(error) || (error instanceof Error && isShutHandleFailure(error.cause));
  if (!shutHandle) return error;
  if (typeof params !== 'object' || params === null) return error;
  const projectId = (params as { projectId?: unknown }).projectId;
  if (typeof projectId !== 'string' || !isClosed(projectId)) return error;
  return projectClosedError(projectId, error);
}
