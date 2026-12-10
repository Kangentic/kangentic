import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

/**
 * Enforces .claude/rules/pty-host-out-of-process.md: every PTY runs in the
 * `kangentic-pty-host` utility process, and main reaches it only through the
 * pty host client.
 *
 * The host runs where `electron`'s main-only modules do not exist (`app`,
 * `ipcMain`, `BrowserWindow`), so a module in its graph that reaches for them
 * kills the host on every fork, and with it every terminal. Analytics and
 * Sentry are main-only for the same reason. So the host's bundle, built the
 * way scripts/build.js builds it, must hold none of them.
 */

const REPO_ROOT = path.resolve(__dirname, '../..');
const HOST_ENTRY = 'src/main/pty/host/pty-host-entry.ts';
const HOST_OUTPUT = '.vite/build/pty-host.js';
const SPAWN_WORKER_ENTRY = 'src/main/pty/host/spawn-worker/spawn-worker-entry.ts';
const SPAWN_WORKER_OUTPUT = '.vite/build/pty-host-spawn-worker.js';
const TRANSCRIPT_WORKER_ENTRY = 'src/main/pty/host/transcript-worker/transcript-worker-entry.ts';
const TRANSCRIPT_WORKER_OUTPUT = '.vite/build/pty-host-transcript-worker.js';
/** Imports the spawn worker's graph must not hold. */
const NATIVE_OR_MAIN_ONLY = new Set(['electron', 'koffi', 'node-pty', 'better-sqlite3', 'sherpa-onnx-node']);

function readEsbuildExternals(): string[] {
  const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf-8');
  const match = buildSource.match(/external:\s*\[([^\]]*)\]/);
  return [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

async function bundleInputs(entry: string, devBuild: boolean): Promise<esbuild.Metafile['inputs']> {
  const result = await esbuild.build({
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    external: readEsbuildExternals(),
    conditions: ['require'],
    define: {
      MAIN_WINDOW_VITE_DEV_SERVER_URL: JSON.stringify(''),
      MAIN_WINDOW_VITE_NAME: JSON.stringify('main_window'),
      __KANGENTIC_DEV__: devBuild ? 'true' : 'false',
    },
    entryPoints: [path.join(REPO_ROOT, entry)],
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  return result.metafile.inputs;
}

function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectSourceFiles(fullPath));
    else if (entry.name.endsWith('.ts')) files.push(fullPath);
  }
  return files;
}

/** Every `file:line` of code under src/main matching `pattern`, outside
 *  `allowed`. Comment lines are skipped: prose may name what code may not do. */
function findOutside(pattern: RegExp, allowed: ReadonlySet<string>, roots: readonly string[] = ['src/main']): string[] {
  const offenders: string[] = [];
  for (const filePath of roots.flatMap((root) => collectSourceFiles(path.join(REPO_ROOT, root)))) {
    const relativePath = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
    if (allowed.has(relativePath)) continue;
    fs.readFileSync(filePath, 'utf-8').split('\n').forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (pattern.test(line)) offenders.push(`${relativePath}:${index + 1}`);
    });
  }
  return offenders;
}

describe('pty host out-of-process boundary', () => {
  it('builds the pty host as its own entry in both build.js and dev.js', () => {
    for (const scriptName of ['build.js', 'dev.js']) {
      const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', scriptName), 'utf-8');
      expect(source, `scripts/${scriptName} must build ${HOST_ENTRY} as its own entry`).toContain(HOST_ENTRY);
      expect(source, `scripts/${scriptName} must output ${HOST_OUTPUT}`).toContain(HOST_OUTPUT);
    }
  });

  it('keeps electron, analytics, Sentry and the IPC layer out of the host bundle', async () => {
    for (const devBuild of [false, true]) {
      const inputs = await bundleInputs(HOST_ENTRY, devBuild);
      const offenders: string[] = [];
      for (const [input, info] of Object.entries(inputs)) {
        const normalized = input.replace(/\\/g, '/');
        if (/src\/main\/(analytics|ipc|pop-out|retrieval)\//.test(normalized)) offenders.push(`${normalized} (main-only module)`);
        if (/src\/devtools\//.test(normalized)) offenders.push(`${normalized} (dev tooling)`);
        if (/node_modules\/@sentry\//.test(normalized)) offenders.push(`${normalized} (main-only package)`);
        for (const imported of info.imports) {
          if (imported.path === 'electron') offenders.push(`${normalized} imports electron`);
        }
      }
      expect(
        offenders,
        `The pty host's ${devBuild ? 'dev' : 'production'} graph reaches main-only code. Trace each from `
          + `${HOST_ENTRY} and keep the main-only part behind the client:\n${offenders.join('\n')}`,
      ).toEqual([]);
      // Not vacuous: the host does bundle the core and the headless buffer.
      const inputNames = Object.keys(inputs).map((input) => input.replace(/\\/g, '/'));
      expect(inputNames.some((input) => input.endsWith('src/main/pty/host/pty-host-core.ts'))).toBe(true);
      expect(inputNames.some((input) => input.endsWith('src/main/pty/buffer/pty-buffer-manager.ts'))).toBe(true);
    }
  }, 60_000);

  it('builds the spawn worker as its own entry in both build.js and dev.js', () => {
    for (const scriptName of ['build.js', 'dev.js']) {
      const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', scriptName), 'utf-8');
      expect(source, `scripts/${scriptName} must build ${SPAWN_WORKER_ENTRY} as its own entry`).toContain(SPAWN_WORKER_ENTRY);
      expect(source, `scripts/${scriptName} must output ${SPAWN_WORKER_OUTPUT}`).toContain(SPAWN_WORKER_OUTPUT);
    }
    const builderConfig = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf-8');
    expect(builderConfig, 'A worker thread loads its file with Node\'s own loader: unpack it').toContain(`- "${SPAWN_WORKER_OUTPUT}"`);
  });

  it('keeps native modules, electron and main-only code out of the spawn worker', async () => {
    // A native module is unsafe in a worker thread (retrieval-out-of-process.md):
    // koffi stays on the terminal thread, which pins pids for the worker.
    for (const devBuild of [false, true]) {
      const inputs = await bundleInputs(SPAWN_WORKER_ENTRY, devBuild);
      const offenders: string[] = [];
      for (const [input, info] of Object.entries(inputs)) {
        const normalized = input.replace(/\\/g, '/');
        if (/src\/main\/(analytics|ipc|pop-out|retrieval)\//.test(normalized)) offenders.push(`${normalized} (main-only module)`);
        if (/src\/devtools\//.test(normalized)) offenders.push(`${normalized} (dev tooling)`);
        for (const imported of info.imports) {
          if (NATIVE_OR_MAIN_ONLY.has(imported.path)) offenders.push(`${normalized} imports ${imported.path}`);
        }
      }
      expect(offenders, `The spawn worker's ${devBuild ? 'dev' : 'production'} graph:\n${offenders.join('\n')}`).toEqual([]);
      const inputNames = Object.keys(inputs).map((input) => input.replace(/\\/g, '/'));
      expect(inputNames.some((input) => input.endsWith('src/main/pty/host/host-cli-processes.ts'))).toBe(true);
      expect(inputNames.some((input) => input.endsWith('src/main/pty/host/host-exec.ts'))).toBe(true);
    }
  }, 60_000);

  it('builds the transcript worker as its own entry in both build.js and dev.js, and unpacks it', () => {
    for (const scriptName of ['build.js', 'dev.js']) {
      const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', scriptName), 'utf-8');
      expect(source, `scripts/${scriptName} must build ${TRANSCRIPT_WORKER_ENTRY} as its own entry`).toContain(TRANSCRIPT_WORKER_ENTRY);
      expect(source, `scripts/${scriptName} must output ${TRANSCRIPT_WORKER_OUTPUT}`).toContain(TRANSCRIPT_WORKER_OUTPUT);
    }
    const builderConfig = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf-8');
    expect(builderConfig, 'A worker thread loads its file with Node\'s own loader: unpack it').toContain(`- "${TRANSCRIPT_WORKER_OUTPUT}"`);
  });

  it('holds the transcript worker to better-sqlite3, built-ins and the few modules it needs', async () => {
    // better-sqlite3 is context-aware and documents worker-thread use. No other native module is
    // proven on a thread, and `db/database.ts` would bring every migration with it.
    for (const devBuild of [false, true]) {
      const inputs = await bundleInputs(TRANSCRIPT_WORKER_ENTRY, devBuild);
      const inputNames = Object.keys(inputs).map((input) => input.replace(/\\/g, '/'));
      expect(inputNames.sort(), `The transcript worker's ${devBuild ? 'dev' : 'production'} graph`).toEqual([
        'src/main/db/repositories/transcript-repository.ts',
        'src/main/diagnostics/event-loop-lag.ts',
        'src/main/pty/host/protocol.ts',
        'src/main/pty/host/transcript-worker/transcript-store.ts',
        'src/main/pty/host/transcript-worker/transcript-worker-entry.ts',
      ]);
      const externals = new Set(Object.values(inputs).flatMap((info) => info.imports.filter((imported) => imported.external).map((imported) => imported.path)));
      expect([...externals].filter((imported) => !imported.startsWith('node:'))).toEqual(['better-sqlite3']);
    }
  }, 60_000);

  it('waits for the last transcript chunk, inside its bound, before the host exits', () => {
    // The entry reads `process.parentPort` when it loads, so this reads its source. What the wait
    // does is `transcript-worker.test.ts`; this pins that the quit goes through it.
    const source = fs.readFileSync(path.join(REPO_ROOT, HOST_ENTRY), 'utf-8');
    const shutdownBody = source.slice(source.indexOf('function shutdown('));
    expect(shutdownBody).toMatch(/waitToExit\(\{[\s\S]*?drainTranscripts: \(\) => transcriptSinkFor\?\.drain\(\)[\s\S]*?\}\)\.then\(\(\) => process\.exit\(0\)\)/);
  });

  it('opens a project database on the terminal thread only through the transcript store', () => {
    // The first open of one held that thread for at least 15 s, and every terminal with it
    // (Sentry DESKTOP-43). The store runs there only when the worker cannot.
    expect(findOutside(
      /better-sqlite3|db\/database'/,
      new Set(['src/main/pty/host/transcript-worker/transcript-store.ts']),
      ['src/main/pty'],
    )).toEqual([]);
  });

  it('starts no process on the terminal thread: every child_process importer in the host is classified', async () => {
    // The utility host runs every process start on its spawn worker
    // (WorkerSpawnService). A module in the host's graph that imports
    // child_process is a start that could land on the thread carrying terminal
    // I/O, so each one is here with the reason it never does.
    // `tests/unit/pty-host-spawn-worker.test.ts` runs real children through the
    // core and counts the starts on its thread.
    const classified: Record<string, string> = {
      'src/main/utility-process/off-main-exec.ts': 'bundled with the agent registry the host reads parsers from; runs only in main',
      'src/main/agent/shared/cli-print.ts': 'bundled with the agent registry the host reads parsers from; runs only in main',
      'src/main/pty/host/host-exec.ts': 'LocalSpawnService (the in-process core) and the spawn worker',
      'src/main/pty/host/host-cli-processes.ts': 'LocalSpawnService (the in-process core) and the spawn worker',
      'src/main/activity-engine/background-shell/process-tree.ts': 'LocalSpawnService\'s probe; the utility host lists through the worker',
      'src/main/shared/child-tree-stop.ts': 'host-cli-processes, and a by-pid stop of a run a dead worker left',
      'src/main/pty/process-tag/darwin-reader.ts': 'runTool\'s default; the utility host passes runToolThrough(the spawn service)',
      // The one entry here that DOES start a process on the terminal thread (#913): `ssh`, when a
      // remote host's link dials or redials. Never per terminal, so it costs a start once per host
      // at launch and once per reconnect. On Windows CreateProcess holds the thread for its
      // duration, 20 to 40 ms idle and up to 454 ms under disk load (the figure above), which
      // pauses local terminals for that long. The accepted interim of hosting the hub in this
      // process (one renderer port serves local and remote); the fix is to start ssh on the spawn
      // worker, named as the known cost in .claude/rules/pty-host-out-of-process.md.
      'src/main/remote/link/ssh-connection.ts': 'ssh for a remote host\'s link, on dial and redial only; known to hold the thread for one CreateProcess (see above)',
      // The same cost, once per forwarded dev-server port: an `ssh -N -L` started when a server first
      // listens on the host, and again after a failure (backoff 2 s to 30 s). Held beside the links, which
      // already know each host's ssh options. Not on any terminal's path.
      'src/main/remote/link/port-forward.ts': 'ssh -N -L for a forwarded dev-server port, once per port and on a retry; the same CreateProcess cost as the link\'s ssh',
    };
    for (const devBuild of [false, true]) {
      const inputs = await bundleInputs(HOST_ENTRY, devBuild);
      const unclassified: string[] = [];
      for (const [input, info] of Object.entries(inputs)) {
        const normalized = input.replace(/\\/g, '/');
        if (!info.imports.some((imported) => /^(node:)?child_process$/.test(imported.path))) continue;
        if (!Object.keys(classified).some((file) => normalized.endsWith(file))) unclassified.push(normalized);
      }
      expect(unclassified, 'Route a new process start through the spawn service, or classify it here with the reason').toEqual([]);
    }
    const entry = fs.readFileSync(path.join(REPO_ROOT, HOST_ENTRY), 'utf-8');
    expect(entry, 'The utility host hands the core the worker-backed spawn service').toMatch(/createSpawnService:\s*\(hooks\)\s*=>\s*\{\s*spawnService = createSpawnService\(message, hooks\)/);
    expect(entry).toMatch(/new WorkerSpawnService\(/);
    expect(entry, 'macOS runs lsappinfo through the spawn service').toMatch(/runTool:\s*runToolThrough\(/);
  }, 60_000);

  it('forks the utility host only from register-all.ts, and runs the core in main only as the fallback', () => {
    expect(
      findOutside(/\bnew UtilityPtyHostTransport\s*\(/, new Set(['src/main/ipc/register-all.ts'])),
      'The pty host is one process for the app, forked once in register-all.ts.',
    ).toEqual([]);
    // The in-process core runs every chunk's work on main's event loop: it is
    // the unit tests' host and the fallback after repeated host crashes, both
    // built by SessionManager.createInProcessHost.
    expect(
      findOutside(/\bnew InProcessPtyHostTransport\s*\(/, new Set(['src/main/pty/session-manager.ts'])),
      'Only SessionManager.createInProcessHost may run the host core in main.',
    ).toEqual([]);
    // The SSH helper (#913) runs the same core on a Linux host, behind its resumable link. That is a
    // process on another machine, not a second host in the app: main never holds this core.
    expect(
      findOutside(/\bnew PtyHostCore\s*\(/, new Set([
        'src/main/pty/host/pty-host-entry.ts',
        'src/main/pty/host/pty-host-client.ts',
        'src/main/remote/helper/helper-server.ts',
      ])),
      'PtyHostCore is built by the utility host entry, the in-process transport, or the SSH helper on a host, nowhere else.',
    ).toEqual([]);
  });

  it('has the utility host tell main when each reap batch and Stop starts', () => {
    // Main restarts the budget of a reap queued behind a running batch on this
    // message (DESKTOP-1X). The core's hook and the transport's restart are unit
    // tested; this is the one line between them, in a file no unit test loads.
    const entry = fs.readFileSync(path.join(REPO_ROOT, 'src/main/pty/host/pty-host-entry.ts'), 'utf-8');
    expect(entry).toMatch(/onBatchStarted:\s*\(method\)\s*=>\s*post\(\{\s*type:\s*'batch-started',\s*method\s*\}\)/);
  });

  it('runs one-shot children through the drop-in, and the host never forks or launches itself', () => {
    // A packaged Kangentic.exe started as a child, with RunAsNode off, boots a
    // second app. The exec service uses exec/execFile only and checks the path.
    const hostExec = fs.readFileSync(path.join(REPO_ROOT, 'src/main/pty/host/host-exec.ts'), 'utf-8');
    expect(hostExec).not.toMatch(/\bfork\s*\(/);
    expect(hostExec).toMatch(/launchesOwnBinary\(request\)/);
    // Every promisified exec on main goes through off-main-exec.ts, so its
    // spawn runs in the host. The exception runs where no host is reachable.
    // Dev tooling runs in main too, so it is scanned with it.
    const allowed = new Set([
      'src/main/utility-process/off-main-exec.ts',
      // Captures the login shell's environment at startup, before the host exists.
      'src/main/shell-env.ts',
    ]);
    expect(
      findOutside(/promisify\((exec|execFile)\)/, allowed, ['src/main', 'src/devtools']),
      'Import execAsync / execFileAsync from src/main/utility-process/off-main-exec.ts instead.',
    ).toEqual([]);
  });

  it('starts agent CLI runs in the host, which never forks or launches itself', () => {
    const hostCli = fs.readFileSync(path.join(REPO_ROOT, 'src/main/pty/host/host-cli-processes.ts'), 'utf-8');
    expect(hostCli).not.toMatch(/\bfork\s*\(/);
    expect(hostCli).toMatch(/launchesOwnBinary\(\{ kind: 'execFile', file: executable/);
    // spawnCli asks the drop-in first and spawns locally only when it returns
    // null (no host registered). That fallback is the file's only spawn: the
    // tree stops live in child-tree-stop.ts.
    const cliPrint = fs.readFileSync(path.join(REPO_ROOT, 'src/main/agent/shared/cli-print.ts'), 'utf-8');
    const spawnCliBody = cliPrint.slice(cliPrint.indexOf('export function spawnCli('));
    const offMainAt = spawnCliBody.indexOf('spawnOffMainCli(');
    const localAt = spawnCliBody.indexOf('?? spawn(');
    expect(offMainAt, 'spawnCli must try spawnOffMainCli').toBeGreaterThan(-1);
    expect(localAt, 'spawnCli spawns locally only as the fallback').toBeGreaterThan(offMainAt);
    const spawnCalls = cliPrint.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && /(^|[^\w.])spawn\(/.test(line));
    expect(spawnCalls.map((line) => line.trim())).toEqual([
      '}) ?? spawn(command, commandArgs, {',
    ]);
  });

  it('stops a CLI tree in one module, which never forks and spawns only taskkill', () => {
    const treeStop = fs.readFileSync(path.join(REPO_ROOT, 'src/main/shared/child-tree-stop.ts'), 'utf-8');
    expect(treeStop).not.toMatch(/\bfork\s*\(/);
    const code = treeStop.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
    const spawnCalls = code.filter((line) => /(^|[^\w.])spawnProcess\(|(^|[^\w.])spawn\(/.test(line));
    expect(spawnCalls.map((line) => line.trim())).toEqual([
      "spawnProcess('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })",
    ]);
    // The host bundles it, so it imports nothing but spawn.
    const imports = code.filter((line) => /^import\b/.test(line));
    expect(imports).toEqual(["import { spawn } from 'node:child_process';"]);
    // Each former copy now goes through it.
    for (const site of [
      'src/main/agent/shared/cli-print.ts',
      'src/main/pty/host/host-cli-processes.ts',
      'src/main/pty/host/pty-host-client.ts',
      'src/main/utility-process/off-main-cli.ts',
    ]) {
      const source = fs.readFileSync(path.join(REPO_ROOT, site), 'utf-8');
      expect(source, `${site} must not hand-roll a taskkill`).not.toContain("'taskkill'");
    }
  });

  it('spawns every PTY in the host: session PTYs in the core, probe PTYs through off-main-pty', () => {
    // node-pty's value import is the host core's alone (plus the kill-helper
    // patch, which every process that kills PTYs installs).
    const allowed = new Set([
      'src/main/pty/host/pty-host-core.ts',
      'src/main/pty/spawn/conpty-console-list.ts',
    ]);
    expect(findOutside(/^import\s+(?!type\b).*from\s+'node-pty/, allowed)).toEqual([]);
    // The probes (Claude's model picker, Antigravity's print runner) spawn
    // through spawnOffMainPty; only its no-host fallback loads node-pty lazily.
    expect(
      findOutside(/import\(\s*'node-pty'\s*\)/, new Set(['src/main/utility-process/off-main-pty.ts'])),
      'Spawn a probe PTY with spawnOffMainPty (src/main/utility-process/off-main-pty.ts).',
    ).toEqual([]);
  });
});
