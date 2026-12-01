import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Ambient per-project log-tag context.
 *
 * Carries the human-readable project name through an async region so the
 * log-mirror chokepoint (`log-mirror.ts`) can prefix `[projectName]` after the
 * timestamp on every `console.*` emitted inside that region - e.g.
 * `[13:46:49.123] [kangentic] ...`.
 *
 * Why AsyncLocalStorage rather than the IPC context's `currentProjectPath`:
 * the IPC context only holds the single *focused* project, but the lines we
 * most want to disambiguate are emitted during concurrent multi-project work
 * (the startup-recovery flurry across all projects, fired via
 * `Promise.allSettled`). The focused project is NOT the project those lines
 * are about, so a focused-project prefix would mislabel exactly the lines that
 * matter. ALS gives each concurrent per-project run its own context, and the
 * context propagates across `await` boundaries and into every function called
 * inside the run - so wrapping at the outer boundary (where the `Project`
 * object is in scope) tags the inner work with no signature changes.
 *
 * An empty store (global logs: updater, shutdown, bootstrap, and the
 * log-mirror's own infra output) naturally falls back to no prefix.
 *
 * Caveat for future call sites: ALS context is inherited by async resources
 * created inside a run, including later-firing PTY data listeners and
 * `fs.watch` callbacks (desirable - those lines really are about that
 * project). The one hazard is a long-lived timer (`setInterval`) created
 * inside a run, whose every future tick would inherit the run's project. Do
 * NOT wrap a region that schedules a recurring timer; wrap per-tick instead.
 */
interface ProjectLogContext {
  projectName: string;
  /**
   * The project's folder, when the caller holds it. The log mirror writes a line from inside the
   * run to that project's log rather than the open project's (task #1278): a session restarted in
   * a project that is not open logged into whichever one was.
   */
  projectPath: string | null;
}

/** A project as a run names it: its name, and its folder when the caller has it. */
export interface ProjectLogTarget {
  name: string;
  path?: string | null;
}

const storage = new AsyncLocalStorage<ProjectLogContext>();

/**
 * Run `fn` with the project as the ambient log context. Nested calls shadow
 * the outer one (ALS is re-entrant). Callers that cannot resolve a name should
 * NOT call this - they should call `fn()` directly so any ambient context set
 * by an outer boundary is preserved rather than clobbered. Pass the project
 * itself where the caller holds it, so its lines go to its own log.
 */
export function runWithProjectLogContext<T>(project: string | ProjectLogTarget, fn: () => T): T {
  const context: ProjectLogContext = typeof project === 'string'
    ? { projectName: project, projectPath: null }
    : { projectName: project.name, projectPath: project.path ?? null };
  return storage.run(context, fn);
}

/** The current ambient project name, or null when outside any run. */
export function getCurrentProjectLogName(): string | null {
  return storage.getStore()?.projectName ?? null;
}

/** The current ambient project's folder, or null when outside any run or when the run named none. */
export function getCurrentProjectLogPath(): string | null {
  return storage.getStore()?.projectPath ?? null;
}
