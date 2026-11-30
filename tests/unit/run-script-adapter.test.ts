/**
 * The run_script adapter, driven for real.
 *
 * It spawns an ordinary child process rather than a PTY, and that is the whole
 * point of this file. The first implementation reused `SessionManager.spawn`,
 * which opens an INTERACTIVE shell and types the command into it; the shell
 * then returns to its prompt and lives forever, so the script's completion was
 * unobservable and its exit code unobtainable. A preview caught it: a script
 * that finished in well under a second was recorded as "Gave up after 60s", and
 * on the enter path, where the default budget is five minutes, it would have
 * held the task lock for five minutes.
 *
 * No typecheck or lint can see that, so these run real scripts through the real
 * adapter and assert on the exit code and the wall clock.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runScriptAdapter } from '../../src/main/automations/adapters/run-script';
import { resolveScriptInvocation } from '../../src/main/pty/spawn/script-invocation';
import type { AutomationContext } from '../../src/main/automations/shared/automation-adapter';
import { AutomationTimeoutError } from '../../src/main/automations/shared/automation-errors';
import type { Task } from '../../src/shared/types';

// A shell that exists on every runner: Windows CI and dev machines have
// cmd.exe, Linux and macOS have /bin/sh. Both take the non-interactive form.
const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
// A sleep long enough to be killed, short enough not to hang CI.
const SLEEP = process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > nul' : 'sleep 30';

function makeContext(overrides: { signal?: AbortSignal; templateVars?: Record<string, string> } = {}): AutomationContext {
  return {
    task: { id: 'task-1', title: 'A task' } as Task,
    column: { name: 'Executing' },
    trigger: 'enter',
    cwd: os.tmpdir(),
    projectId: 'project-1',
    templateVars: overrides.templateVars ?? { title: 'A task', toColumn: 'Executing' },
    sessionHost: { getShell: async () => SHELL },
    signal: overrides.signal ?? new AbortController().signal,
    runId: 'run-1',
    // The adapter reads none of the rest; the cast keeps the fake to what it uses.
  } as unknown as AutomationContext;
}

describe('run_script', () => {
  it('resolves as soon as a fast script exits, not when its budget expires', async () => {
    const startedAt = Date.now();
    // A 1-minute budget. Under the PTY implementation this returned after 60
    // seconds with a timeout; the elapsed assertion is what separates the two.
    const result = await runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, makeContext());

    expect(result.detail).toBe('exit 0');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  // The classified error, never a plain one: the runner's reporter skips it, so
  // a user's failing script is a failed run and not a defect (Sentry DESKTOP-49).
  it('reports a non-zero exit as a failure, with the code', async () => {
    await expect(
      runScriptAdapter.execute({ script: 'exit 3', timeoutMinutes: 1 }, makeContext()),
    ).rejects.toMatchObject({ name: 'AutomationPermanentError', message: 'Script exited with code 3.' });
  });

  it('rejects with a typed timeout when the script outlives its budget', async () => {
    // The smallest budget the field allows is 1 minute, but `resolveTimeoutMs`
    // only floors at zero, so a fractional value exercises the real path
    // quickly.
    await expect(
      runScriptAdapter.execute({ script: SLEEP, timeoutMinutes: 0.01 }, makeContext()),
    ).rejects.toBeInstanceOf(AutomationTimeoutError);
  }, 20_000);

  // Sentry DESKTOP-4X: the plain Error this used to be reached Sentry as a
  // defect. Named AbortError, the reporters skip it as the abort it is.
  it('rejects a move superseded mid-script with an abort that keeps the move\'s reason as its cause', async () => {
    const controller = new AbortController();
    const pending = runScriptAdapter.execute(
      { script: SLEEP, timeoutMinutes: 1 },
      makeContext({ signal: controller.signal }),
    );
    setTimeout(() => controller.abort('moved'), 100);
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'The move was superseded before the script finished.',
      cause: 'moved',
    });
  }, 20_000);

  it('names a superseded run on the project\'s host an abort', async () => {
    const controller = new AbortController();
    const context = makeContext({ signal: controller.signal });
    // A host run that never answers: only the move ends the wait.
    (context as { runOnHost?: unknown }).runOnHost = () => new Promise(() => undefined);
    const pending = runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context);
    controller.abort('moved');
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'The move was superseded before the script finished.',
      cause: 'moved',
    });
  });

  it('names a host run an abort when the move was superseded before the run started', async () => {
    const controller = new AbortController();
    controller.abort('moved');
    const context = makeContext({ signal: controller.signal });
    // A host run that never answers: only the already-aborted signal ends the wait.
    (context as { runOnHost?: unknown }).runOnHost = () => new Promise(() => undefined);
    await expect(
      runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context),
    ).rejects.toMatchObject({ name: 'AbortError', cause: 'moved' });
  }, 5_000);

  // The move can land while the adapter is still asking for the shell. The
  // abort listener did not exist yet, so the script ran to its end anyway.
  it('starts no script when the move is superseded before the spawn', async () => {
    const markerFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'run-script-superseded-'));
    // A relative path in the script's own cwd, so no quoting differs by shell.
    const writeMarker = { script: 'echo ran > ran.txt', timeoutMinutes: 1 };
    const marker = path.join(markerFolder, 'ran.txt');
    try {
      // The control: unaborted, this script does write the marker on this shell.
      const control = makeContext();
      (control as { cwd: string }).cwd = markerFolder;
      await runScriptAdapter.execute(writeMarker, control);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      const controller = new AbortController();
      const context = makeContext({ signal: controller.signal });
      (context as { cwd: string }).cwd = markerFolder;
      (context as { sessionHost: unknown }).sessionHost = {
        getShell: async () => {
          controller.abort();
          return SHELL;
        },
      };
      await expect(runScriptAdapter.execute(writeMarker, context)).rejects.toMatchObject({ name: 'AbortError' });
      // Long enough for a shell that did start to have written the file.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(markerFolder, { recursive: true, force: true });
    }
  });

  it('rejects rather than hangs when the shell cannot be started', async () => {
    const context = makeContext();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overriding one method of the structural fake
    (context as any).sessionHost = { getShell: async () => 'no-such-shell-anywhere' };
    await expect(
      runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context),
    ).rejects.toThrow();
  });

  it('does nothing at all for an empty script', async () => {
    const result = await runScriptAdapter.execute({ script: '   ' }, makeContext());
    expect(result.detail).toBe('No script to run.');
  });

  it('exports every template variable as a KANGENTIC_ environment variable', async () => {
    // The lossless path, and the one the field hint points at: `escape: 'shell'`
    // STRIPS the characters that could break out of a quote, so a title with a
    // semicolon survives here and not in the substituted text.
    const probe = process.platform === 'win32'
      ? 'if "%KANGENTIC_TO_COLUMN%"=="Executing" (exit 0) else (exit 9)'
      : '[ "$KANGENTIC_TO_COLUMN" = "Executing" ] || exit 9';
    const result = await runScriptAdapter.execute({ script: probe, timeoutMinutes: 1 }, makeContext());
    expect(result.detail).toBe('exit 0');
  });

  describe('the script\'s environment and Crashpad\'s pipe name', () => {
    // Chromium's Crashpad puts its handler's pipe name in main's environment on
    // Windows (child-env.ts). A script can start an Electron program, which
    // would register with our crash handler through it, so the adapter hands the
    // child `childProcessEnv(...)`, not main's environment as it is.
    //
    // The script is the probe: it runs in a real child and exits with a distinct
    // code per check, so a failure reads "Script exited with code 7." and never
    // prints an environment, which holds a developer's secrets.
    const PIPE_KEY = 'CHROME_CRASHPAD_PIPE_NAME';
    const PROBE_KEY = 'KANGENTIC_RUN_SCRIPT_ENV_PROBE';
    const savedValues = new Map<string, string | undefined>();

    beforeEach(() => {
      for (const key of [PIPE_KEY, PROBE_KEY]) savedValues.set(key, process.env[key]);
      process.env[PIPE_KEY] = '\\\\.\\pipe\\crashpad_1234_ABCDEFGHIJKLMNOP';
      process.env[PROBE_KEY] = 'present';
    });

    afterEach(() => {
      for (const [key, savedValue] of savedValues) {
        if (savedValue === undefined) delete process.env[key];
        else process.env[key] = savedValue;
      }
      savedValues.clear();
    });

    it('leaves out the pipe name, and keeps main\'s own variables and the template variables', async () => {
      // 7: the pipe name reached the child. 8: main's environment did not (the
      // positive control that an environment arrived at all). 9: the adapter's
      // KANGENTIC_ variables did not.
      const probe = process.platform === 'win32'
        ? `if defined ${PIPE_KEY} (exit 7) else if not "%${PROBE_KEY}%"=="present" (exit 8) else if not "%KANGENTIC_TO_COLUMN%"=="Executing" (exit 9) else (exit 0)`
        : `[ -z "\${${PIPE_KEY}+x}" ] || exit 7; [ "$${PROBE_KEY}" = present ] || exit 8; [ "$KANGENTIC_TO_COLUMN" = Executing ] || exit 9`;

      const result = await runScriptAdapter.execute({ script: probe, timeoutMinutes: 1 }, makeContext());

      expect(result.detail).toBe('exit 0');
    });
  });
});

describe('resolveScriptInvocation', () => {
  it('gives PowerShell the non-interactive form, with no profile', () => {
    const { args } = resolveScriptInvocation('pwsh', 'Get-Date');
    // `-Command` is what makes it run and EXIT; the interactive form omits it
    // and the shell sits at its prompt forever.
    expect(args.slice(0, 3)).toEqual(['-NoLogo', '-NoProfile', '-Command']);
    expect(args[3]).toContain('Get-Date');
  });

  it('makes PowerShell propagate the child exit code it otherwise swallows', () => {
    const { args } = resolveScriptInvocation('pwsh', 'node -e "process.exit(7)"');
    // Without this, `-Command` reports its own success as 0 or 1, so a script
    // that exited 7 is recorded as "exited with code 1". Measured: 7 with,
    // 1 without.
    expect(args[3]).toContain('exit $LASTEXITCODE');
  });

  it('leaves cmd and POSIX shells alone, because both propagate natively', () => {
    expect(resolveScriptInvocation('cmd.exe', 'x').args.join(' ')).not.toContain('LASTEXITCODE');
    expect(resolveScriptInvocation('/bin/bash', 'x').args.join(' ')).not.toContain('LASTEXITCODE');
  });

  it('gives cmd its /c form, the script quoted once and passed as written', () => {
    // Node's default quoting turned each `"` into `\"`, which cmd keeps, so
    // `node -e "..."` reached node broken. `/s` strips the one pair added here.
    expect(resolveScriptInvocation('cmd.exe', 'node -e "process.exit(7)"')).toEqual({
      exe: 'cmd.exe',
      args: ['/d', '/s', '/c', '"node -e "process.exit(7)""'],
      windowsVerbatimArguments: true,
    });
  });

  it('passes no other shell its arguments verbatim', () => {
    for (const shell of ['pwsh', '/bin/bash', 'wsl']) {
      expect(resolveScriptInvocation(shell, 'echo hi').windowsVerbatimArguments).toBeUndefined();
    }
  });

  it('gives a POSIX shell -c', () => {
    expect(resolveScriptInvocation('/bin/bash', 'echo hi').args).toEqual(['-c', 'echo hi']);
    expect(resolveScriptInvocation('/usr/bin/fish', 'echo hi').args).toEqual(['-c', 'echo hi']);
  });

  it('runs a WSL script inside the distro and exits', () => {
    const { exe, args } = resolveScriptInvocation('wsl -d Ubuntu', 'echo hi');
    expect(exe).toBe('wsl.exe');
    expect(args).toEqual(['-d', 'Ubuntu', '--', 'bash', '-lc', 'echo hi']);
  });

  it('runs a script under a bare wsl spec in the default distro', () => {
    expect(resolveScriptInvocation('wsl', 'echo hi')).toEqual({
      exe: 'wsl.exe',
      args: ['--', 'bash', '-lc', 'echo hi'],
    });
  });

  it('never returns the interactive argv, which is what kept the shell alive', () => {
    for (const shell of ['pwsh', 'cmd.exe', '/bin/bash', '/bin/zsh']) {
      const { args } = resolveScriptInvocation(shell, 'echo hi');
      expect(args).not.toContain('--login');
      // The script rides in the argv, so nothing is left to type into a live
      // shell. PowerShell's last argument also carries the exit-code
      // propagation, hence `toContain` rather than an equality check.
      expect(args[args.length - 1]).toContain('echo hi');
    }
  });
});
