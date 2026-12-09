#!/usr/bin/env node

/**
 * worktree-preview.js - Starts a Kangentic dev server for the current
 * worktree in the background, with no terminal window, and its Electron window
 * opens minimized and never activated, so a preview never takes the user's
 * foreground (#1302). The dev server's output goes to a log file in the OS
 * temp folder (previewLogPath). `--terminal` instead opens an OS-native
 * terminal running it, the old launch, for a person who wants to watch.
 *
 * Creates a filesystem junction (Windows) or symlink (Unix) from
 * <worktree>/node_modules → <root>/node_modules so the worktree's dev server
 * gets instant access to properly-built dependencies -- no install or rebuild.
 *
 * Must be run from inside a .kangentic/worktrees/ directory.
 *
 * Usage: node scripts/worktree-preview.js [--fresh] [--terminal] [--env KEY=VALUE]...
 *
 * `--env` forwards a variable into the dev server's environment. A background
 * launch merges it into the child's environment directly. A `--terminal`
 * launch splices it into the terminal command itself because the launcher hands the
 * command to the platform's terminal, which decides what environment the new
 * tab gets. Terminal.app and gnome-terminal start it from their own
 * long-running process, so a variable merely set here does not reach dev.js
 * there, and the analytics rig (docs/telemetry/usage-analytics.md, "Local verification")
 * silently lost its variables before this flag existed. Windows Terminal 1.24
 * does pass this process's environment into the new tab (measured: a variable
 * set in the launching shell reached it), which is also how a task's
 * KANGENTIC_TASK_ID reaches a preview launched from that task's terminal.
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { readExitRecord, clearExitRecord, classifyPreviewExit, exitRecordPath } = require('./preview-exit-record');
const {
  findOtherPreviewInstances,
  isProcessAlive,
  stoppingMarkerPathFor,
} = require('./preview-isolation');

// ---------------------------------------------------------------------------
// Worktree / root detection
// ---------------------------------------------------------------------------

const WORKTREE_MARKER = '.kangentic/worktrees/';

// Tells Kangentic's activity engine that the watcher background shell must NOT
// hold its session ACTIVE. Without it the board reads the task as working for
// the preview's whole lifetime (hours) and never goes idle, which destroys the
// one signal that says which agent needs the user.
//
// This script does not parse the flag - argv is matched by membership tests, so
// unknown flags are ignored. It exists only to be READ out of `tool_input.command`
// by the PreToolUse hook. It must appear in the printed `Watch:` command below,
// because the /preview skill instructs the agent to run what was printed.
//
// Hand-duplicated from `src/shared/activity-engine/background-shell-hold.ts`, which this
// CommonJS script cannot import (same as WORKTREE_MARKER above vs
// `src/shared/git/git-utils.ts`). `tests/unit/no-activity-hold-sentinel-parity.test.ts`
// pins the copies together.
const NO_ACTIVITY_HOLD_FLAG = '--kangentic-no-activity-hold';

function findRootProject(worktreeDir) {
  const normalized = worktreeDir.replace(/\\/g, '/');
  const idx = normalized.indexOf(WORKTREE_MARKER);
  if (idx === -1) {
    return null;
  }
  return path.resolve(normalized.slice(0, idx));
}

// ---------------------------------------------------------------------------
// node_modules junction / symlink
// ---------------------------------------------------------------------------

/**
 * The dependency tree a lockfile declares, as one comparable string: every
 * `packages` entry, with the `version` dropped from the root and workspace
 * entries (the keys outside `node_modules/`). A release bumps those versions
 * without changing a dependency, and a root checkout one release ahead of the
 * branch would otherwise read as a different tree.
 *
 * `hasInstallScript` is dropped from every entry too. It records what npm
 * inferred at install time, not which packages are installed, and an install
 * can add it to a lockfile that did not carry it (better-sqlite3's implied
 * `node-gyp rebuild`, see .claude/rules/dependency-block-parity.md). Counted,
 * that one line made a root and a branch with the same packages read as
 * different trees.
 */
function dependencyTree(lockText) {
  const lock = JSON.parse(lockText);
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (entry && typeof entry === 'object') {
      const comparable = { ...entry };
      delete comparable.hasInstallScript;
      if (!key.startsWith('node_modules/')) delete comparable.version;
      packages[key] = comparable;
    } else {
      packages[key] = entry;
    }
  }
  return JSON.stringify({ packages, dependencies: lock.dependencies ?? null });
}

/**
 * Whether the worktree's package-lock.json declares a different dependency tree
 * than the root's. A branch that adds, removes or bumps a dependency needs its
 * OWN install: previewing it against the root's junctioned node_modules runs
 * the root's packages, which either fails to resolve the new one (a Vite
 * "Failed to resolve import") or, worse, quietly runs a code path whose native
 * module is missing. Unreadable lockfiles count as "same", keeping the old
 * junction behavior. A lockfile that is not JSON (a merge left conflict
 * markers in it) is compared as text.
 */
function lockfilesDiffer(worktreeDir, rootDir) {
  let worktreeLock;
  let rootLock;
  try {
    worktreeLock = fs.readFileSync(path.join(worktreeDir, 'package-lock.json'), 'utf8');
    rootLock = fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8');
  } catch {
    return false;
  }
  try {
    return dependencyTree(worktreeLock) !== dependencyTree(rootLock);
  } catch {
    return worktreeLock.replace(/\r\n/g, '\n') !== rootLock.replace(/\r\n/g, '\n');
  }
}

function ensureNodeModulesLink(worktreeDir, rootDir) {
  const rootModules = path.join(rootDir, 'node_modules');
  const wtModules = path.join(worktreeDir, 'node_modules');

  if (!fs.existsSync(rootModules)) {
    throw new Error(
      `Root project has no node_modules -- run "npm install" in ${rootDir} first.`
    );
  }

  const ownDependencies = lockfilesDiffer(worktreeDir, rootDir);

  // Check if the link already exists and points to the right place
  try {
    const stat = fs.lstatSync(wtModules);
    const isLink = stat.isSymbolicLink() || (process.platform === 'win32' && stat.isDirectory() && isJunction(wtModules));

    if (isLink) {
      const target = fs.realpathSync(wtModules);
      const rootReal = fs.realpathSync(rootModules);
      if (target === rootReal) {
        if (ownDependencies) warnJunctionedAgainstOwnLockfile(worktreeDir);
        console.log('[preview] node_modules junction already correct');
        return;
      }
      // Points elsewhere -- remove and recreate
      console.log('[preview] node_modules junction points elsewhere, recreating...');
      fs.rmSync(wtModules, { recursive: true, force: true });
    } else if (ownDependencies) {
      // A real install for a branch whose dependencies differ from the root's
      // is exactly what this preview needs. Deleting it (the old behavior)
      // previewed the branch against the root's packages.
      console.log("[preview] Keeping this worktree's own node_modules: its package-lock.json differs from the root's.");
      return;
    } else {
      // Real directory (from a previous npm install) -- remove it
      console.log('[preview] Removing existing node_modules directory...');
      fs.rmSync(wtModules, { recursive: true, force: true });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // Doesn't exist yet -- will create below
  }

  if (ownDependencies) warnJunctionedAgainstOwnLockfile(worktreeDir);

  // Create the junction/symlink
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(rootModules, wtModules, linkType);
  console.log(`[preview] Created ${linkType}: ${wtModules} -> ${rootModules}`);
}

function warnJunctionedAgainstOwnLockfile(worktreeDir) {
  console.warn(
    "[preview] WARNING: this worktree's package-lock.json differs from the root's, but node_modules is "
    + "the root's junction, so the preview runs the ROOT's packages. Replace the junction with a real "
    + `install (remove the junction, then "npm install" in ${worktreeDir}) and relaunch; the preview `
    + 'keeps a real install when the lockfiles differ.',
  );
}

function isJunction(p) {
  try {
    // Junctions on Windows: lstat reports directory, but readlink succeeds
    fs.readlinkSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Port finder
//
// This deliberately does NOT read Kangentic's dev-port ledger
// (src/main/dev-ports/dev-port-allocator.ts), even though that ledger exists
// precisely to stop two things picking the same number.
//
// The reason is that there is nothing here to read. A preview launches with its
// own KANGENTIC_DATA_DIR, and the ledger lives in that dir's index.db, so a
// preview instance has its OWN dev_ports table. An agent working inside a
// preview reserves from the preview's ledger, which is the right isolation for
// a throwaway instance - and it means the main instance's reservations were
// never in scope for this scan in the first place.
//
// Two things cover the seam that leaves. The window scanned here (5174-5273)
// and the default reservation range (7300-7499) are disjoint, so a preview and
// a reserved port cannot collide by construction. And where they are made to
// overlap (the range is config-editable), the allocator's bind probe refuses
// any port a running preview actually holds. The probe is the protection that
// works across instances; a ledger read never could be.
//
// Reading it anyway would also cost something real: this is a plain CommonJS
// script outside Electron, so it would mean node:sqlite access to a file
// better-sqlite3 has open, and registering a lease would mean an ephemeral
// preview owning one with no release path on a hard close.
// ---------------------------------------------------------------------------

function isPortFree(port) {
  return new Promise((resolve) => {
    // Connect as a client to catch listeners on both IPv4 and IPv6
    const socket = net.createConnection({ port, host: 'localhost' }, () => {
      socket.end();
      resolve(false); // something is listening
    });
    socket.once('error', () => resolve(true)); // nothing listening
  });
}

async function findAvailablePort(startPort) {
  let port = startPort;
  while (port < startPort + 100) {
    if (await isPortFree(port)) return port;
    port++;
  }
  throw new Error(`No available port found in range ${startPort}-${port - 1}`);
}

// ---------------------------------------------------------------------------
// Command builder
// ---------------------------------------------------------------------------

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Characters that would break out of, or be expanded inside, the quoting
// below: quotes and newlines on every platform, plus cmd's operators and
// percent expansion. Rejected up front with a clear message rather than
// producing a command that fails, or runs, in surprising ways.
const ENV_VALUE_FORBIDDEN = /["'\r\n&|<>^%]/;

/**
 * Collect every `--env KEY=VALUE` / `--env=KEY=VALUE` from argv, in order.
 * Throws on a malformed entry so a typo never launches a preview that silently
 * lacks the variable.
 */
function parseEnvArgs(argv) {
  const env = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let assignment = null;
    if (arg === '--env') {
      assignment = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--env=')) {
      assignment = arg.slice('--env='.length);
    } else {
      continue;
    }
    const separator = typeof assignment === 'string' ? assignment.indexOf('=') : -1;
    if (separator <= 0) {
      throw new Error(`--env expects KEY=VALUE, got ${JSON.stringify(assignment ?? '')}`);
    }
    const key = assignment.slice(0, separator);
    const value = assignment.slice(separator + 1);
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`--env key ${JSON.stringify(key)} is not a valid environment variable name`);
    }
    if (ENV_VALUE_FORBIDDEN.test(value)) {
      throw new Error(`--env value for ${key} may not contain quotes, newlines, or the characters & | < > ^ %`);
    }
    env.push({ key, value });
  }
  return env;
}

/**
 * The shell prefix that sets `env` for the command that follows it, per
 * platform: `set "KEY=VALUE"&& ` for cmd.exe (the quoted form keeps trailing
 * spaces and cmd operators out of the value), `KEY='VALUE' ` for the POSIX
 * shells the macOS and Linux launchers run.
 */
function envPrefix(env, platform = process.platform) {
  if (env.length === 0) return '';
  if (platform === 'win32') {
    return env.map(({ key, value }) => `set "${key}=${value}"&& `).join('');
  }
  return env.map(({ key, value }) => `${key}='${value}' `).join('');
}

function buildCommand(worktreeDir, port, { fresh = false, env = [], platform = process.platform } = {}) {
  const devScript = path.join(worktreeDir, 'scripts', 'dev.js');
  const flags = [`--port=${port}`, '--ephemeral'];
  if (fresh) flags.push('--fresh');
  return `${envPrefix(env, platform)}node "${devScript}" ${flags.join(' ')}`;
}

// ---------------------------------------------------------------------------
// Terminal launchers (platform-specific)
// ---------------------------------------------------------------------------

function openTerminalWindows(cwd, command) {
  // Try Windows Terminal first
  try {
    execSync('where wt.exe', { stdio: 'ignore' });
    const proc = spawn('wt.exe', ['-d', cwd, 'cmd', '/c', command], {
      detached: true,
      stdio: 'ignore',
      cwd,
    });
    proc.unref();
    return true;
  } catch {
    // Fall back to cmd.exe
  }

  const proc = spawn('cmd.exe', ['/c', 'start', 'cmd', '/c', command], {
    detached: true,
    stdio: 'ignore',
    cwd,
  });
  proc.unref();
  return true;
}

// Two layers, escaped in order. The inner layer is the POSIX shell Terminal
// runs, so only `cwd` is single-quoted there. The outer layer is the
// AppleScript string literal, where `\` IS the escape character: escape it
// before the quotes, or a backslash already in the command pairs with the one
// added for a quote and ends the literal early. Escaping the whole assembled
// command also covers `cwd`, which the previous form left unescaped for
// AppleScript entirely.
//
// Exported for tests/unit/worktree-preview-env.test.ts: a quoting bug here is
// silent (Terminal.app either mis-runs the command or the do-script literal
// terminates early), so it needs a mechanical guard rather than a manual
// macOS check.
function buildAppleScriptCommand(cwd, command) {
  const shellCommand = `cd '${cwd.replace(/'/g, "'\\''")}' && ${command}; exit`;
  const applescriptLiteral = shellCommand.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `tell application "Terminal"
  activate
  do script "${applescriptLiteral}"
end tell`;
}

function openTerminalMac(cwd, command) {
  const script = buildAppleScriptCommand(cwd, command);
  const proc = spawn('osascript', ['-e', script], {
    detached: true,
    stdio: 'ignore',
  });
  proc.unref();
  return true;
}

function openTerminalLinux(cwd, command) {
  const terminals = [
    { bin: 'gnome-terminal', args: ['--working-directory', cwd, '--', 'bash', '-c', command] },
    { bin: 'konsole', args: ['--workdir', cwd, '-e', 'bash', '-c', command] },
    { bin: 'xfce4-terminal', args: ['--working-directory', cwd, '-e', `bash -c '${command}'`] },
    { bin: 'xterm', args: ['-e', `bash -c 'cd "${cwd}" && ${command}'`] },
  ];

  for (const { bin, args } of terminals) {
    try {
      execSync(`which ${bin}`, { stdio: 'ignore' });
      const proc = spawn(bin, args, {
        detached: true,
        stdio: 'ignore',
        cwd,
      });
      proc.unref();
      return true;
    } catch {
      // Try next terminal
    }
  }
  return false;
}

function openTerminal(cwd, command) {
  switch (process.platform) {
    case 'win32': return openTerminalWindows(cwd, command);
    case 'darwin': return openTerminalMac(cwd, command);
    default: return openTerminalLinux(cwd, command);
  }
}

// ---------------------------------------------------------------------------
// Background launch (the default)
// ---------------------------------------------------------------------------

/**
 * Where a background preview's dev server writes its output. Beside the exit
 * record in the OS temp folder, never in the worktree's .kangentic/, which
 * ephemeral cleanup deletes the moment the preview exits: the log must outlive
 * a crash to explain it. Truncated by each launch on the same port.
 */
function previewLogPath(worktreeDir, port) {
  return exitRecordPath(worktreeDir, port).replace(/\.json$/, '.log');
}

/**
 * How a background preview starts: dev.js run by this same node, with the
 * `--env` variables merged into its environment directly (no shell parses
 * them, so nothing needs quoting), and `--background`, which opens Electron's
 * window minimized and never activated (#1302).
 */
function buildBackgroundLaunch(worktreeDir, port, { fresh = false, env = [], baseEnv = process.env } = {}) {
  const args = [path.join(worktreeDir, 'scripts', 'dev.js'), `--port=${port}`, '--ephemeral', '--background'];
  if (fresh) args.push('--fresh');
  const childEnv = { ...baseEnv };
  for (const { key, value } of env) childEnv[key] = value;
  return { command: process.execPath, args, env: childEnv };
}

/**
 * Start the dev server with no terminal window, so a preview never takes the
 * user's foreground (#1302: the owner may be working or in a game). Detached,
 * so it outlives this launcher and the agent shell that ran it; windowsHide,
 * so Windows opens no console for it. Every process dev.js starts that is a
 * console program passes windowsHide too, or it would open a console window of
 * its own. dev.js reads no stdin.
 *
 * Returns a promise that settles only if the spawn itself fails, with that
 * error, so the caller stops waiting for a pid file no process will write.
 */
function launchBackground(worktreeDir, port, options) {
  const logPath = previewLogPath(worktreeDir, port);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logDescriptor = fs.openSync(logPath, 'w');
  try {
    const { command, args, env } = buildBackgroundLaunch(worktreeDir, port, options);
    const child = spawn(command, args, {
      cwd: worktreeDir,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logDescriptor, logDescriptor],
    });
    const spawnFailure = new Promise((resolve) => child.once('error', resolve));
    child.unref();
    return spawnFailure;
  } finally {
    fs.closeSync(logDescriptor);
  }
}

// ---------------------------------------------------------------------------
// PID discovery
// ---------------------------------------------------------------------------

/**
 * Poll for the PID file dev.js writes for itself (see scripts/dev.js) at the
 * start of its own process, keyed by port. The terminal this script opens is
 * several process-tree hops away from the actual dev-server process (through
 * wt.exe / cmd.exe /c start), so there is no reliable way to derive that PID
 * from spawn() here - dev.js reporting its own process.pid is the only
 * trustworthy source. Written near-instantly on dev.js startup (well before
 * the Vite/esbuild build finishes), so this resolves in well under a second
 * in the common case; the timeout is just a generous safety net.
 */
function pidFilePathFor(worktreeDir, port) {
  return path.join(worktreeDir, '.kangentic', `preview-${port}.pid`);
}

/**
 * Remove a leftover PID file for this port BEFORE launching. dev.js removes
 * its own file only on a clean exit; a hard kill (taskkill, crash) leaves it
 * behind, and the post-launch poll below would then instantly read the STALE
 * pid and report a process that is not the new instance - which is exactly
 * how kill-and-restart tooling ends up chasing ghosts while the real server
 * stays alive. The port was just verified free, so any file here is stale by
 * definition.
 */
function removeStalePidFile(worktreeDir, port) {
  try {
    fs.rmSync(pidFilePathFor(worktreeDir, port), { force: true });
    fs.rmSync(stopFilePathFor(worktreeDir, port), { force: true });
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Graceful stop (--stop [--port=N])
// ---------------------------------------------------------------------------

/**
 * Companion to the stop-file watcher in scripts/dev.js. Creating
 * `.kangentic/preview-<port>.stop` asks that dev server to run its normal
 * cleanup and exit 0, which lets the hosting terminal tab close itself
 * (Windows Terminal keeps a dead tab open after a non-zero exit, so a
 * `taskkill /F` restart used to leave one "[process exited with code 1]"
 * tab behind per restart). Falls back to a force kill only if the server
 * does not exit within the grace window (e.g. an older dev.js without the
 * watcher).
 */
function stopFilePathFor(worktreeDir, port) {
  return path.join(worktreeDir, '.kangentic', `preview-${port}.stop`);
}

/** How long --stop waits for dev.js to exit on its own before force-killing.
 *  Sized for a graceful Electron quit plus the ephemeral cleanup that follows
 *  it (see the comment at the wait loop). */
const STOP_GRACE_MS = 45000;

function forceKill(pid) {
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      // SIGKILL, not SIGTERM: this fallback only runs AFTER the 10s graceful
      // window already elapsed, i.e. the process is hung/blocked and a
      // catchable SIGTERM is likely ignored. Unconditional kill matches the
      // Windows `/F` branch and the zombie-reaper / shutdown escalation.
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // best-effort: the process may have exited between the check and the kill
  }
}

function listRunningPreviewPorts(worktreeDir) {
  const kanDir = path.join(worktreeDir, '.kangentic');
  let entries = [];
  try {
    entries = fs.readdirSync(kanDir);
  } catch {
    return [];
  }
  return entries
    .map((entry) => /^preview-(\d+)\.pid$/.exec(entry))
    .filter(Boolean)
    .map((match) => parseInt(match[1], 10));
}

async function stopPreview(worktreeDir, requestedPort) {
  const ports = requestedPort ? [requestedPort] : listRunningPreviewPorts(worktreeDir);
  if (ports.length === 0) {
    console.log('[preview] No running preview found (no PID file in .kangentic/)');
    return;
  }

  for (const port of ports) {
    const pidFilePath = pidFilePathFor(worktreeDir, port);
    let pid = null;
    try {
      pid = parseInt(fs.readFileSync(pidFilePath, 'utf-8').trim(), 10);
    } catch {
      // no PID file for this port
    }

    if (!pid || !isProcessAlive(pid)) {
      console.log(`[preview] Port ${port}: not running (stale files cleaned up)`);
      removeStalePidFile(worktreeDir, port);
      continue;
    }

    if (fs.existsSync(stoppingMarkerPathFor(worktreeDir, port))) {
      // Already stopping (a closed terminal or window, or an earlier --stop): no
      // stop file to write, only the exit to wait for.
      console.log(`[preview] Port ${port}: PID ${pid} is already shutting down, waiting...`);
    } else {
      console.log(`[preview] Port ${port}: requesting graceful stop of PID ${pid}...`);
      fs.writeFileSync(stopFilePathFor(worktreeDir, port), String(Date.now()));
    }

    // dev.js polls for the stop file every 500ms, asks Electron to quit
    // through its real quit path (up to 8s), and then moves the worktree's
    // .kangentic/ into a trash folder a detached process deletes. A rename
    // that a held handle refuses falls back to deleting the two repo clones in
    // place, which takes longer than the old 10s window on Windows, which is
    // how a graceful stop once read as "no graceful exit" and got force-killed
    // mid-removal. Hence the generous grace.
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (isProcessAlive(pid)) {
      console.log(`[preview] Port ${port}: no graceful exit within ${STOP_GRACE_MS / 1000}s, force-killing PID ${pid}`);
      forceKill(pid);
      removeStalePidFile(worktreeDir, port);
    } else {
      console.log(`[preview] Port ${port}: stopped cleanly`);
    }
  }
}

/**
 * One preview per worktree. Every preview of a worktree uses the same
 * <worktree>/.kangentic/data, and both a launch and an exit cleanup delete it, so
 * a second preview breaks the first. A relaunch that overlapped an exit once got
 * its clone's `.git` deleted, and that clone's fill then hard-reset the worktree
 * itself (see scripts/preview-isolation.js). So a running preview refuses the
 * launch, and one that is shutting down is waited out first.
 *
 * Runs before the port scan: the outgoing preview may already have released its
 * port, and launching on that port clears its PID file and exit record.
 */
async function waitForOtherPreviews(worktreeDir) {
  const otherPreviews = findOtherPreviewInstances(worktreeDir);
  const runningPreviews = otherPreviews.filter((instance) => !instance.shuttingDown);
  if (runningPreviews.length > 0) {
    const ports = runningPreviews.map((instance) => instance.port).join(', ');
    throw new Error(
      `A preview of this worktree is already running on port ${ports}, and two would share and delete one data folder. `
      + 'Stop it first: node scripts/worktree-preview.js --stop'
    );
  }
  for (const instance of otherPreviews) {
    console.log(`[preview] Waiting for the preview on port ${instance.port} (PID ${instance.pid}) to finish shutting down...`);
    // The same liveness test findOtherPreviewInstances used, so the wait and the
    // scan never disagree about a pid.
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && isProcessAlive(instance.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (isProcessAlive(instance.pid)) {
      throw new Error(
        `The preview on port ${instance.port} (PID ${instance.pid}) is still shutting down after ${STOP_GRACE_MS / 1000}s. `
        + `Try again, or end it with: node scripts/worktree-preview.js --stop --port=${instance.port}`
      );
    }
  }
}

/**
 * The dev server's pid, once dev.js writes its pid file, or null after
 * `timeoutMs`. Both launches write the same file: the background child and the
 * dev.js a --terminal launch's window runs.
 */
function waitForPidFile(worktreeDir, port, timeoutMs = 30000) {
  const pidFilePath = pidFilePathFor(worktreeDir, port);
  const pollIntervalMs = 200;
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const poll = () => {
      if (fs.existsSync(pidFilePath)) {
        const raw = fs.readFileSync(pidFilePath, 'utf-8').trim();
        const pid = parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 0) {
          resolve(pid);
          return;
        }
      }
      if (Date.now() >= deadline) {
        resolve(null);
        return;
      }
      setTimeout(poll, pollIntervalMs);
    };
    poll();
  });
}

// ---------------------------------------------------------------------------
// Blocking watch (--wait --port=N)
// ---------------------------------------------------------------------------

// How recent an exit record must be for --wait to adopt it when no live PID
// file exists. Comfortably wider than waitForPidFile's 5s attach timeout, and
// far narrower than the "leftover from an earlier session" case it rules out.
const STALE_ATTACH_WINDOW_MS = 60000;

const EXIT_MESSAGES = {
  clean: (port) => `[preview] Port ${port}: exited cleanly.`,
  crashed: (port, logPath) => `[preview] Port ${port}: crashed (non-zero exit). The dev server's output is in ${logPath} (or the preview terminal, for a --terminal launch).`,
  vanished: (port) => `[preview] Port ${port}: vanished (force-killed or the terminal was hard-closed) with no recorded exit.`,
};

/**
 * Blocks until the preview on `port` exits, then exits this process with a
 * reason-carrying code: 0 clean, 2 crashed, 3 vanished (see EXIT_MESSAGES).
 * Companion to writeExitRecord in scripts/dev.js's cleanup(); that record
 * is the only way to distinguish a crash from a clean exit once ephemeral
 * cleanup has already removed the worktree's .kangentic/ directory.
 *
 * NOTE: a hard-killed PID can in principle be recycled by the OS for an
 * unrelated process before this watcher notices; that would read back as
 * "still running" indefinitely. Not mitigated: narrow and not worth the
 * complexity of a start-time / argv fingerprint check here.
 */
async function waitForPreviewExit(worktreeDir, port) {
  const pidFilePath = pidFilePathFor(worktreeDir, port);
  const stopFilePath = stopFilePathFor(worktreeDir, port);

  let watchedPid = await waitForPidFile(worktreeDir, port, 5000);
  if (!watchedPid) {
    // No live PID file. The ONLY legitimate reason to still proceed is that
    // the preview exited during the few seconds between its launch and this
    // watcher attaching, so its record is seconds old. An older record is a
    // leftover from a previous session that nothing has cleared (only a
    // launch or a watcher clears one), and adopting its pid as watchedPid
    // would make the very next loop iteration match record.pid === watchedPid
    // and report that ancient verdict instantly, instead of blocking as
    // documented. Age-gate it rather than trusting any record we find.
    const record = readExitRecord(worktreeDir, port);
    let recordAgeMs = Infinity;
    try {
      recordAgeMs = Date.now() - fs.statSync(exitRecordPath(worktreeDir, port)).mtimeMs;
    } catch {
      // no record file: recordAgeMs stays Infinity and the guard below fires
    }
    if (!record || recordAgeMs > STALE_ATTACH_WINDOW_MS) {
      console.error(`[preview] No preview running on port ${port} in this worktree.`);
      process.exit(1);
    }
    watchedPid = record.pid;
  }

  console.log(`[preview] Watching port ${port} (PID ${watchedPid})...`);

  let stopRequested = false;
  let vanishedSince = null;

  for (;;) {
    const record = readExitRecord(worktreeDir, port);
    if (fs.existsSync(stopFilePath)) stopRequested = true;

    let pidFileMatches = false;
    try {
      pidFileMatches = parseInt(fs.readFileSync(pidFilePath, 'utf-8').trim(), 10) === watchedPid;
    } catch {
      pidFileMatches = false;
    }
    const processAlive = pidFileMatches && isProcessAlive(watchedPid);

    const verdict = classifyPreviewExit({ record, watchedPid, processAlive, stopRequested });

    if (verdict && verdict.status === 'vanished') {
      // Give a late-arriving exit record (Windows fs-write latency) a ~1s
      // grace window to turn this into 'clean' or 'crashed' before we
      // commit. Classification runs fresh every iteration of this loop.
      if (vanishedSince === null) {
        vanishedSince = Date.now();
      } else if (Date.now() - vanishedSince >= 1000) {
        clearExitRecord(worktreeDir, port);
        console.log(EXIT_MESSAGES.vanished(port));
        process.exit(verdict.code);
      }
    } else if (verdict) {
      clearExitRecord(worktreeDir, port);
      console.log(EXIT_MESSAGES[verdict.status](port, previewLogPath(worktreeDir, port)));
      process.exit(verdict.code);
    } else {
      vanishedSince = null;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const worktreeDir = process.cwd();
  const isFresh = process.argv.includes('--fresh');
  const isStop = process.argv.includes('--stop');
  const isWait = process.argv.includes('--wait');
  // --terminal: the old launch, a visible terminal window running the dev
  // server, for a person who wants to watch its output live. It takes the
  // foreground, so an agent never passes it.
  const inTerminal = process.argv.includes('--terminal');
  const portFlag = process.argv.find((arg) => arg.startsWith('--port='));
  const requestedPort = portFlag ? parseInt(portFlag.split('=')[1], 10) : null;
  const env = parseEnvArgs(process.argv);

  const rootDir = findRootProject(worktreeDir);
  if (!rootDir) {
    console.error(
      'Error: This script must be run from inside a .kangentic/worktrees/ directory.\n' +
      `  Current directory: ${worktreeDir}`
    );
    process.exit(1);
  }

  if (isStop) {
    await stopPreview(worktreeDir, requestedPort);
    return;
  }

  if (isWait) {
    if (!requestedPort) {
      const ports = listRunningPreviewPorts(worktreeDir);
      console.error(
        '[preview] --wait requires --port=<port>.' +
        (ports.length
          ? ` Running previews in this worktree: ${ports.join(', ')}`
          : ' No previews are currently running in this worktree.')
      );
      process.exit(1);
    }
    await waitForPreviewExit(worktreeDir, requestedPort);
    return;
  }

  console.log(`[preview] Root project: ${rootDir}`);
  console.log(`[preview] Worktree:     ${worktreeDir}`);
  if (isFresh) console.log('[preview] Fresh mode: launching without --cwd (Welcome Screen)');

  ensureNodeModulesLink(worktreeDir, rootDir);

  await waitForOtherPreviews(worktreeDir);
  const port = await findAvailablePort(5174);
  removeStalePidFile(worktreeDir, port);
  clearExitRecord(worktreeDir, port);
  const logPath = previewLogPath(worktreeDir, port);
  // Settles only when a background spawn fails; a --terminal launch has no child here.
  let spawnFailure = new Promise(() => undefined);
  if (inTerminal) {
    const command = buildCommand(worktreeDir, port, { fresh: isFresh, env });
    console.log(`[preview] Opening preview terminal...`);
    console.log(`[preview]   Port:    ${port}`);
    if (env.length > 0) {
      console.log(`[preview]   Env:     ${env.map(({ key, value }) => `${key}=${value}`).join(' ')}`);
    }
    console.log(`[preview]   Command: ${command}`);
    const ok = openTerminal(worktreeDir, command);
    if (!ok) {
      console.error('Could not find a supported terminal emulator');
      process.exit(1);
    }
    console.log(`[preview] Preview terminal opened on port ${port}`);
  } else {
    console.log('[preview] Starting the dev server in the background (no terminal; the window opens minimized)...');
    console.log(`[preview]   Port:    ${port}`);
    if (env.length > 0) {
      console.log(`[preview]   Env:     ${env.map(({ key, value }) => `${key}=${value}`).join(' ')}`);
    }
    spawnFailure = launchBackground(worktreeDir, port, { fresh: isFresh, env });
    console.log(`[preview]   Log:     ${logPath}`);
  }

  const started = await Promise.race([
    waitForPidFile(worktreeDir, port).then((foundPid) => ({ pid: foundPid })),
    spawnFailure.then((spawnError) => ({ spawnError })),
  ]);
  if (started.spawnError) {
    console.error(`[preview] Could not start the dev server: ${started.spawnError.message}`);
    process.exit(1);
  }
  const pid = started.pid;
  if (pid) {
    console.log(`[preview]   PID:     ${pid}`);
  } else {
    const where = inTerminal ? 'check the terminal window' : `check ${logPath}`;
    console.log(`[preview]   PID:     unknown (dev server did not report one within 30s - ${where})`);
  }
  console.log(`[preview]   Watch:   node scripts/worktree-preview.js --wait --port=${port} ${NO_ACTIVITY_HOLD_FLAG}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  });
}

// Exported for tests/unit/worktree-preview-env.test.ts, which pins the shell
// quoting of --env: a quoting bug here is silent (the preview launches, the
// variable is simply wrong or missing), so it needs a mechanical guard.
// buildAppleScriptCommand is exported for the same reason (see its own
// comment above openTerminalMac). ensureNodeModulesLink is exported for
// tests/unit/worktree-preview-node-modules.test.ts, which pins that a branch
// with its own dependencies keeps its own install. waitForOtherPreviews is
// exported for tests/unit/preview-isolation.test.ts. pidFilePathFor and
// stopFilePathFor are exported for tests/unit/worktree-preview-stop.test.ts,
// which pins them against the dev-build Done stop
// (src/devtools/main/worktree-preview-stop.ts) that speaks the same protocol.
module.exports = {
  buildCommand,
  buildBackgroundLaunch,
  previewLogPath,
  envPrefix,
  parseEnvArgs,
  buildAppleScriptCommand,
  ensureNodeModulesLink,
  waitForOtherPreviews,
  pidFilePathFor,
  stopFilePathFor,
};
