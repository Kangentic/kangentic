/**
 * One build is one version (#1370 [47]). An agent draws an artifact over one
 * turn and saves as it goes, so the owner can watch the board take shape. Each
 * save is not its own version: the first save of a turn makes the version, and
 * every later save of that artifact in the same turn replaces it. When the turn
 * ends the version is fixed, and the next turn's first save makes a new one.
 *
 * A turn is named by the calling session and the time its turn began
 * (`SessionManager.workTurnStartedAt`), so nothing has to watch for a turn's end:
 * the next turn starts at a new time, and its first save matches no entry here.
 * A save with no session or no known turn (a client outside Kangentic) is always
 * a new version.
 *
 * Main-process memory only. After a restart a build that was still saving makes
 * one more version, which is the old behavior and loses nothing.
 */

export interface BuildTurn {
  sessionId: string;
  turnStartedAt: number;
}

interface OpenBuild extends BuildTurn {
  version: number;
}

/** More artifacts than one machine builds in a day; the oldest entry goes first. */
const MAX_OPEN_BUILDS = 500;

const openBuilds = new Map<string, OpenBuild>();

function buildKey(projectId: string, taskId: string, artifactId: string): string {
  return `${projectId}:${taskId}:${artifactId}`;
}

/** The caller's turn, or null when either half is unknown. */
export function buildTurnOf(sessionId: string | null | undefined, turnStartedAt: (sessionId: string) => number | null): BuildTurn | null {
  if (!sessionId) return null;
  const started = turnStartedAt(sessionId);
  return started === null ? null : { sessionId, turnStartedAt: started };
}

/** The version this turn already saved for the artifact, which its next save replaces. */
export function buildVersionFor(projectId: string, taskId: string, artifactId: string, turn: BuildTurn | null): number | undefined {
  if (!turn) return undefined;
  const open = openBuilds.get(buildKey(projectId, taskId, artifactId));
  if (!open || open.sessionId !== turn.sessionId || open.turnStartedAt !== turn.turnStartedAt) return undefined;
  return open.version;
}

/** Record the version a turn's save made or replaced. */
export function noteBuildSave(projectId: string, taskId: string, artifactId: string, turn: BuildTurn | null, version: number): void {
  if (!turn) return;
  const key = buildKey(projectId, taskId, artifactId);
  openBuilds.delete(key);
  openBuilds.set(key, { ...turn, version });
  while (openBuilds.size > MAX_OPEN_BUILDS) {
    const oldest = openBuilds.keys().next().value;
    if (oldest === undefined) break;
    openBuilds.delete(oldest);
  }
}

/**
 * Fix the artifact's open build, so the next save makes a new version. Called when
 * notes or Edit reach an agent: they ask for a new version, and an agent that takes
 * a message mid-turn (Claude Code takes it with the running turn's next tool result,
 * or runs it as the next turn when no tool call is left) would otherwise overwrite
 * the version the notes were written on.
 */
export function closeArtifactBuild(projectId: string, taskId: string, artifactId: string): void {
  openBuilds.delete(buildKey(projectId, taskId, artifactId));
}

/**
 * Fix every open build of a task, for a message that names no artifact: one the task's own agent
 * sends its Design agent (#1449). It asks for a change as a note does, so a save that answers it
 * mid-turn makes a new version too.
 */
export function closeTaskBuilds(projectId: string, taskId: string): void {
  const prefix = `${projectId}:${taskId}:`;
  for (const key of [...openBuilds.keys()]) {
    if (key.startsWith(prefix)) openBuilds.delete(key);
  }
}

/** Forget every build. For tests. */
export function resetArtifactBuilds(): void {
  openBuilds.clear();
}
