import { AUTOMATION_MANIFEST, DEFAULT_SCRIPT_TIMEOUT_MINUTES } from '../../../../shared/automations/automation-manifest';
import type { AutomationConfig } from '../../../../shared/types';
import { describeAutomation } from '../../../../shared/automations/automation-describe';
import { englishI18n } from '../../../../shared/i18n/english';
import { resolveScriptInvocation } from '../../../pty/spawn/script-invocation';
import { resolveShellLaunch } from '../../../pty/spawn/shell-launch';
import { childProcessEnv } from '../../../shared/child-env';
import { childHasExited, killChildTreeByPid } from '../../../shared/child-tree-stop';
import { spawnOffMain } from '../../../utility-process/off-main-spawn';
import type { AutomationAdapter, AutomationContext, AutomationOutcome } from '../../shared/automation-adapter';
import { AutomationPermanentError, AutomationTimeoutError } from '../../shared/automation-errors';
import type { HostScriptRunner } from '../../../remote/host-script';

/**
 * Run script. Three things changed from the action it replaces, and all three
 * were bugs rather than features.
 *
 * It AWAITS the process and records its exit code. The old `run_script` awaited
 * the spawn DISPATCH and nothing else, so a non-zero exit was undetectable. An
 * automation that says "run setup, then message the agent" has to mean it,
 * which is only true if the script finishes first.
 *
 * It is a CHILD PROCESS, not a PTY. The first attempt reused
 * `SessionManager.spawn`, which opens an interactive shell and TYPES the
 * command into it; the shell then returns to its prompt and lives forever, so
 * the script's completion is unobservable and its exit code unobtainable. That
 * shipped and was caught in a preview: a script that finished in under a second
 * was recorded as "Gave up after 60s". Nobody watches a script's terminal, so
 * the PTY bought nothing and cost exactly the thing the adapter exists to do.
 * `resolveScriptInvocation` gives the same shell its non-interactive form.
 *
 * And there is no working-directory setting any more. A script always runs
 * task-relative, in the task's worktree or the project checkout when it has
 * none, so the one thing a user needed the setting for is now the default and
 * the legacy `workingDir` key is ignored.
 */
export const runScriptAdapter: AutomationAdapter = {
  id: 'run_script',
  manifest: AUTOMATION_MANIFEST.run_script,

  // Delegated so the row sentence has ONE definition: the renderer draws it
  // on every row in the Column Manager and cannot import this file.
  describe(config: AutomationConfig): string {
    // The run log's line, which an agent reads: English.
    return describeAutomation('run_script', config, englishI18n);
  },

  async execute(config, context) {
    const script = (config.script ?? '').trim();
    if (!script) return { detail: 'No script to run.' };

    const timeoutMs = resolveTimeoutMs(config);
    // A remote project's folder is on its host, and `context.cwd` is an empty stand-in.
    if (context.runOnHost) return runOnHost(context.runOnHost, script, context, timeoutMs);
    // The SAME shell the user's terminals run, in its non-interactive form, so
    // a script behaves the way it does when they test it by hand.
    const { exe, args, windowsVerbatimArguments } = resolveScriptInvocation(await context.sessionHost.getShell(), script);

    const exitCode = await runToCompletion({ exe, args, windowsVerbatimArguments, context, timeoutMs });
    if (exitCode !== 0) {
      // The script's own answer, so the classified error: a plain Error here
      // reported every failing user script as a defect (Sentry DESKTOP-49).
      throw new AutomationPermanentError(`Script exited with code ${exitCode}.`);
    }
    return { detail: 'exit 0' };
  },
};

/**
 * The script on the project's host, to the same ends as a local run: exit 0 passes, anything else fails, and its
 * budget is a real bound, which the host enforces on the process group. A superseded move stops waiting, and the
 * script goes on to that bound there, because nothing can reach a command already running on a host.
 */
async function runOnHost(run: HostScriptRunner, script: string, context: AutomationContext, timeoutMs: number): Promise<AutomationOutcome> {
  const superseded = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(supersededError(context.signal));
    if (context.signal.aborted) onAbort();
    else context.signal.addEventListener('abort', onAbort, { once: true });
  });
  const result = await Promise.race([run({ script, environment: scriptEnvironment(context), timeoutMs }), superseded]);
  if (result.error) throw new Error(result.error);
  if (result.timedOut) throw new AutomationTimeoutError(`Script did not finish within ${Math.round(timeoutMs / 60_000)} min and was stopped.`);
  if (result.code !== 0) throw new AutomationPermanentError(`Script exited with code ${String(result.code)}.`);
  const omitted = result.omittedVariables.length > 0 ? ` (too long to pass to the host: ${result.omittedVariables.join(', ')})` : '';
  return { detail: `exit 0 on the host${omitted}` };
}

/**
 * The move's abort, as the rejection of a script it stopped. Named `AbortError`
 * so every reporter's `isExpectedFailure` skips it: the user's own move stopped
 * the script, which is no defect. A plain Error here reached Sentry from the
 * turn-end pass the move superseded (DESKTOP-4X). The message stays for the
 * local log, and the move's reason rides along as the cause. A plain Error, not
 * a DOMException: `EXPECTED_FAILURE_NAMES` matches it by name, and `isAbortError`
 * callers keep the handling they gave the plain Error this replaced.
 */
function supersededError(signal: AbortSignal): Error {
  const error = new Error('The move was superseded before the script finished.', { cause: signal.reason });
  error.name = 'AbortError';
  return error;
}

function resolveTimeoutMs(config: AutomationConfig): number {
  const minutes = config.timeoutMinutes;
  if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
    return Math.min(minutes, 120) * 60_000;
  }
  return DEFAULT_SCRIPT_TIMEOUT_MINUTES * 60_000;
}

/**
 * Every template variable, also passed as an environment variable.
 *
 * This is the path a script SHOULD use. The field's `escape: 'shell'` handling
 * makes `{{title}}` safe to substitute, but it does that by STRIPPING the
 * characters that could break out, which is lossy; an environment variable is
 * not, so `"$KANGENTIC_TITLE"` gets the exact title on every shell.
 */
function scriptEnvironment(context: AutomationContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(context.templateVars)) {
    env[`KANGENTIC_${toScreamingSnakeCase(name)}`] = value;
  }
  return env;
}

function toScreamingSnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

/**
 * Run the script to completion, bounded by the automation's own budget.
 *
 * The budget is a real bound, not a bound on how long we watch: on expiry the
 * process TREE is killed. A bare `child.kill()` reaches the shell only, and a
 * shell that has spawned `npm ci` leaves the install running with nothing left
 * to stop it.
 */
function runToCompletion(options: {
  exe: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  context: AutomationContext;
  timeoutMs: number;
}): Promise<number> {
  const { exe, args, windowsVerbatimArguments, context, timeoutMs } = options;

  return new Promise<number>((resolve, reject) => {
    // The move may have been superseded while `execute` asked for the shell,
    // before the abort listener below exists. Start nothing then: a listener
    // added to an aborted signal never fires, and the script would run to its end.
    if (context.signal.aborted) {
      reject(supersededError(context.signal));
      return;
    }
    // On macOS this runs the shell through the spawn-helper, so nothing the
    // script starts holds Crashpad's exception port. The pid stays the shell's,
    // which the group kill below relies on.
    const launch = resolveShellLaunch({ file: exe, args });
    // Started in the pty host, never on this thread (`spawnOffMain`): on Windows
    // the start is a CreateProcess that holds whichever thread makes it. No
    // shell: the invocation is already `<shell> -c <script>`, and letting Node
    // add a second one would re-parse the script through cmd.exe.
    const run = spawnOffMain(launch.file, launch.args, {
      cwd: context.cwd,
      // A script can start anything, so no Crashpad pipe name (child-env.ts).
      env: childProcessEnv(scriptEnvironment(context)),
      // Nothing reads the output, and an unread pipe fills and blocks a chatty
      // script. `ignore` closes stdin too, so a script that prompts fails fast
      // instead of waiting out its whole budget.
      stdio: 'ignore',
      // Windows has no process groups; `detached` there changes console
      // attachment rather than grouping, so the tree kill below is platform-
      // specific either way.
      detached: process.platform !== 'win32',
      // A quit leaves a running script alone, as it did while main started it.
      outlivesApp: true,
      // The user's own script, in the user's own shell: never refused.
      userCommand: true,
      // cmd takes the script as written (`ScriptInvocation.windowsVerbatimArguments`).
      ...(windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    });
    const child = run.child;

    let settled = false;
    const finish = (apply: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener('abort', onAbort);
      apply();
    };

    // `taskkill /T` on Windows, the only way to reach a child tree there, and
    // only while the shell has not exited (`child-tree-stop.ts`); SIGKILL to
    // the process GROUP `detached` created on POSIX.
    const killTree = (): void => {
      try {
        run.stop('treeNow');
      } catch {
        // report-ok: already gone between the deadline and the kill, which is what the stop wanted.
      }
    };

    const onAbort = (): void => {
      killTree();
      finish(() => reject(supersededError(context.signal)));
    };

    const timer = setTimeout(() => {
      killTree();
      finish(() => reject(new AutomationTimeoutError(
        `Script did not finish within ${Math.round(timeoutMs / 60_000)} min and was stopped.`,
      )));
    }, timeoutMs);

    // `error` fires instead of `close` when the shell itself cannot be started
    // (a missing executable, an unreadable cwd), so both paths settle.
    child.on('error', (spawnError: Error) => {
      // An error after the start is the pty host lost with the script running.
      // Nothing can stop the script there any more and this run is recorded as
      // failed, so what it started is ended by pid: left going, it would be
      // running beside whatever the task does next. The host's own crash is
      // reported where it is noticed, so this is the classified error, not a
      // second defect.
      if (run.hosted && child.pid !== undefined && !childHasExited(child)) {
        killChildTreeByPid(child.pid);
        finish(() => reject(new AutomationPermanentError('The script was stopped: the process running it ended unexpectedly.')));
        return;
      }
      finish(() => reject(spawnError));
    });
    // `close`, not `exit`: with stdio ignored they coincide, but `close` is the
    // one that waits for the streams in every other configuration.
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      // A signalled death reports a null code. Report it as a failure rather
      // than as the success a `?? 0` would invent.
      finish(() => resolve(code ?? (signal ? 1 : 0)));
    });

    context.signal.addEventListener('abort', onAbort, { once: true });
  });
}
