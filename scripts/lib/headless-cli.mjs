/**
 * One call to a headless agent CLI (`claude -p`) for the manual scripts that make
 * real model calls: the eval scripts and the translation harness's Claude engine.
 * Each call runs from an empty temp folder, so no project CLAUDE.md loads, takes
 * its prompt on stdin, and has its whole process tree stopped at a timeout.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

/** A temp folder removal that never throws: on Windows a CLI's leftover child can still hold it. */
export function removeDirectory(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left in the temp folder; the OS clears it.
  }
}

/**
 * `baseEnv` without the markers of the Claude session a script was started from, and without that
 * session's thinking limit, which would change what is measured. `keep` names `CLAUDE` variables a
 * call still needs.
 */
export function withoutSessionEnv(baseEnv, keep = []) {
  return Object.fromEntries(Object.entries(baseEnv).filter(([name]) => (
    name !== 'MAX_THINKING_TOKENS' && (!name.startsWith('CLAUDE') || keep.includes(name))
  )));
}

/** The closing `result` record of a CLI's `--output-format stream-json` output, or null when it never closed. */
export function resultRecordIn(stdout) {
  const lines = String(stdout).trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record = JSON.parse(lines[index]);
      if (record?.type === 'result') return record;
    } catch {
      // Not a JSON line.
    }
  }
  return null;
}

/** Stop the CLI and anything it started. On Windows `child.kill()` ends only the CLI. */
export function stopTree(child) {
  if (process.platform !== 'win32') {
    child.kill();
    return;
  }
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // Already gone.
  }
}

/**
 * Throws when the CLI cannot start, before any call is queued. Without a shell a bare name reaches
 * only a real executable on PATH: on Windows an npm install puts only the `claude.cmd` shim there,
 * so the default `claude` would fail every queued call with ENOENT and a table of failed calls.
 */
export function assertCliStarts(cli) {
  try {
    execFileSync(cli, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error && error.code ? ` (${error.code})` : '';
    throw new Error(`--cli ${cli} did not start${code}. Pass the path to the CLI's own executable; on Windows the npm shim claude.cmd cannot start without a shell.`);
  }
}

/**
 * One call from an empty temp folder named `<tempPrefix>XXXXXX`, stopped after
 * `timeoutMs`. Never rejects: a CLI that cannot start resolves with code -1.
 * `prepare(cwd)` may put files in the folder before the CLI starts.
 */
export function runOnce(cli, argv, stdinText, env, { tempPrefix, timeoutMs, prepare }) {
  return new Promise((resolve) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
    const started = performance.now();
    let child;
    try {
      prepare?.(cwd);
      child = spawn(cli, argv, { cwd, env, shell: false, windowsHide: true });
    } catch (error) {
      removeDirectory(cwd);
      resolve({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error), wallMs: 0 });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeDirectory(cwd);
      resolve({ code, stdout, stderr: stderr.slice(-2000), wallMs: performance.now() - started });
    };
    const timer = setTimeout(() => stopTree(child), timeoutMs);
    child.on('error', (error) => {
      stderr += `${error.message}\n`;
      settle(-1);
    });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => settle(code));
    child.stdin.end(stdinText);
  });
}
