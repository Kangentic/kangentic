/**
 * Release gate: the installed Linux package starts an update from the home
 * folder, inside Chromium's sandbox (docs/releases/deployment.md, "Linux
 * auto-update").
 *
 * The code under test ships inside `/opt` and stays there while newer versions
 * come and go, so a release that gets it wrong cannot fix it without a password
 * on every computer. This runs the real package, the real unpack and the real
 * launcher note, on Ubuntu with user namespaces restricted as its desktop has them.
 *
 *   sudo apt-get install ./out/kangentic_<version>_<arch>.deb
 *   xvfb-run -a node scripts/verify-linux-home-launch.mjs --deb <file> --scratch <dir>
 *
 * It writes to /opt/Kangentic and kills the app it started, so it is for a CI
 * runner. It fails when the update is not sandboxed, and when it cannot tell.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_FOLDER = '/opt/Kangentic';
const BASE_EXECUTABLE = `${BASE_FOLDER}/kangentic`;
const RESTRICTION_FILE = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
/** Older than any release, so the version just built counts as an update to it. */
const PRETEND_BASE_VERSION = '0.0.1';
const OPEN_LIMIT_MS = 90_000;

function argument(name) {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (!value) throw new Error(`${name} is required`);
  return path.resolve(value);
}

/** Root reads them: a sandboxed renderer's /proc entries are closed to its own user. */
function asRoot(command, ...commandArguments) {
  try {
    return execFileSync('sudo', [command, ...commandArguments], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replaceAll('\0', ' ').trim();
  } catch {
    return '';
  }
}

/** Every process running a program from `folder`. */
function processesIn(folder) {
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).flatMap((pid) => {
    if (!asRoot('readlink', `/proc/${pid}/exe`).startsWith(`${folder}/`)) return [];
    const commandLine = asRoot('cat', `/proc/${pid}/cmdline`);
    return [{
      pid,
      type: /--type=([\w-]+)/.exec(commandLine)?.[1] ?? (commandLine.includes('crashpad') ? 'crashpad' : 'main'),
      noSandbox: commandLine.includes('--no-sandbox'),
      seccomp: /^Seccomp:\s*(\d)/m.exec(asRoot('cat', `/proc/${pid}/status`))?.[1] ?? '?',
      pidNamespace: asRoot('readlink', `/proc/${pid}/ns/pid`),
    }];
  });
}

/** True when a window is up and every renderer is confined. */
function isSandboxed(processes) {
  const main = processes.find((entry) => entry.type === 'main');
  const renderers = processes.filter((entry) => entry.type === 'renderer');
  return main !== undefined && renderers.length > 0
    && renderers.every((entry) => entry.seccomp === '2' && entry.pidNamespace !== '' && entry.pidNamespace !== main.pidNamespace)
    && processes.every((entry) => !entry.noSandbox);
}

async function waitFor(condition, limitMs) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(1000);
  }
  return false;
}

/** The app's own modules, so the gate cannot drift from what ships. */
async function loadAppModules(scratch) {
  const outfile = path.join(scratch, 'home-install.cjs');
  await esbuild.build({
    stdin: {
      contents: [
        "export * from './src/main/linux-home-install/home-install-record';",
        "export * from './src/main/linux-home-install/base-install';",
        "export * from './src/main/linux-home-install/unpack-package';",
      ].join('\n'),
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['original-fs', 'electron'],
    define: { __KANGENTIC_DEV__: 'false' },
    outfile,
    logLevel: 'error',
  });
  return createRequire(import.meta.url)(outfile);
}

const debFile = argument('--deb');
const scratch = argument('--scratch');
if (process.platform !== 'linux') throw new Error('This gate runs on Linux only');
fs.mkdirSync(scratch, { recursive: true });
// Reached through a link, as a linked /home is: the copy sees only its resolved path.
fs.mkdirSync(path.join(scratch, 'data-home', 'kangentic', 'versions'), { recursive: true });
fs.symlinkSync(path.join(scratch, 'data-home'), path.join(scratch, 'data-link'));
process.env.XDG_DATA_HOME = path.join(scratch, 'data-link');

const app = await loadAppModules(scratch);
const launcher = createRequire(import.meta.url)(path.join(REPO_ROOT, 'packages', 'launcher', 'bin', 'kangentic.js'));
const root = app.versionsRoot();
const failures = [];

function check(name, passed, detail = '') {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!passed) failures.push(name);
}

function start(executable) {
  const log = path.join(scratch, 'app.log');
  const output = fs.openSync(log, 'a');
  const environment = { ...process.env, KANGENTIC_TELEMETRY: '0' };
  // The launch entry stays out of the way of a test run.
  delete environment.NODE_ENV;
  const child = spawn(executable, [`--data-dir=${scratch}/app-data`, `--user-data-dir=${scratch}/user-data`], {
    env: environment, stdio: ['ignore', output, output], detached: true,
  });
  const run = { exit: null };
  child.once('exit', (code, signal) => { run.exit = signal ?? code; });
  child.once('error', (error) => { run.exit = error.message; });
  return run;
}

async function stopAll(...folders) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const running = folders.flatMap((folder) => processesIn(folder));
    if (running.length === 0) return;
    for (const entry of running) asRoot('kill', '-9', entry.pid);
    await sleep(1000);
  }
  throw new Error('The app would not stop');
}

// What this run stands on. Without these it would pass while proving nothing.
const restriction = fs.existsSync(RESTRICTION_FILE) ? fs.readFileSync(RESTRICTION_FILE, 'utf8').trim() : 'missing';
if (restriction !== '1') throw new Error(`User namespaces are not restricted here (${RESTRICTION_FILE} is ${restriction}), so this cannot tell a sandboxed start from any other`);
const packaged = app.readLinuxBaseManifest(`${BASE_FOLDER}/resources`);
if (!packaged) throw new Error(`${BASE_FOLDER}/resources/${app.LINUX_BASE_MANIFEST_NAME} is missing: build/afterPack.js did not write it, and no Linux install would update without a password`);
const { version, revision } = packaged;

const pretendManifest = path.join(scratch, 'linux-base.json');
fs.writeFileSync(pretendManifest, JSON.stringify({ version: PRETEND_BASE_VERSION, revision }));
execFileSync('sudo', ['cp', pretendManifest, `${BASE_FOLDER}/resources/${app.LINUX_BASE_MANIFEST_NAME}`]);
const base = app.readBaseInstall(BASE_EXECUTABLE);
if (!base) throw new Error('The installed package does not read as a base');

const startedUnpack = Date.now();
const unpacked = await app.unpackHomeVersion({ root, version, debFile, base });
if (unpacked !== 'ready') throw new Error(`Unpacking the package answered ${unpacked}`);
console.log(`Unpacked ${version} in ${Math.round((Date.now() - startedUnpack) / 1000)} s`);

// An rpm system has no dpkg-deb, so there our own ar reader and tar unpack this same
// deb. Hidden from PATH here, since nothing else runs that route on a real package.
const toolFolder = path.join(scratch, 'without-dpkg');
fs.mkdirSync(toolFolder, { recursive: true });
for (const tool of ['tar', 'xz']) {
  const program = execFileSync('which', [tool], { encoding: 'utf8' }).trim();
  fs.symlinkSync(fs.realpathSync(program), path.join(toolFolder, tool));
}
const fullPath = process.env.PATH;
const tarRoot = path.join(scratch, 'tar-versions');
try {
  process.env.PATH = toolFolder;
  const unpackedByTar = await app.unpackHomeVersion({ root: tarRoot, version, debFile, base });
  if (unpackedByTar !== 'ready') throw new Error(`Unpacking the package without dpkg-deb answered ${unpackedByTar}`);
} finally {
  process.env.PATH = fullPath;
}
execFileSync('diff', ['-r', '--no-dereference', app.versionFolder(tarRoot, version), app.versionFolder(root, version)], { stdio: 'inherit' });
fs.rmSync(tarRoot, { recursive: true, force: true });
console.log('Unpacked the same files without dpkg-deb');
const copyFolder = app.versionFolder(root, version);
const copyExecutable = path.join(copyFolder, 'kangentic');
const list = () => app.writeHomeInstallRecord(root, { base, versions: { [version]: {} } });
const state = () => app.readHomeInstallRecord(root).versions[version];

try {
  list();
  const direct = start(copyExecutable);
  await waitFor(() => direct.exit !== null, 20_000);
  // A copy that is only slow has no renderer yet either, so it must also have ended.
  const control = direct.exit === null || processesIn(copyFolder).some((entry) => entry.type === 'renderer');
  check('control: the copy does not start without the package', !control, `exit ${direct.exit}`);
  await stopAll(copyFolder);

  const update = start(BASE_EXECUTABLE);
  await waitFor(() => state()?.confirmed === true && update.exit !== null, OPEN_LIMIT_MS);
  // Once more after it settled, so a renderer that dies at once does not pass.
  await sleep(4000);
  const processes = processesIn(copyFolder);
  console.table(processes);
  check('the package starts the update, sandboxed', isSandboxed(processes));
  check('the update reports its window', state()?.confirmed === true && state()?.unconfirmedStarts === 0, JSON.stringify(state()));
  check('the package ends once the update is open', update.exit === 0 && processesIn(BASE_FOLDER).length === 0, `exit ${update.exit}`);

  const second = start(BASE_EXECUTABLE);
  await waitFor(() => second.exit !== null, OPEN_LIMIT_MS);
  check('a second launch ends quietly and blames nothing', second.exit === 0 && !state()?.failed && state()?.unconfirmedStarts === 0, `exit ${second.exit}, ${JSON.stringify(state())}`);
  check('one app is running', processesIn(copyFolder).filter((entry) => entry.type === 'main').length === 1);
  await stopAll(copyFolder, BASE_FOLDER);

  launcher.leaveDiscardNote();
  start(BASE_EXECUTABLE);
  const isRolledBack = await waitFor(() => isSandboxed(processesIn(BASE_FOLDER)), OPEN_LIMIT_MS);
  check('a rollback note opens the package', isRolledBack && state() === undefined && !fs.existsSync(path.join(root, app.DISCARD_NOTE_NAME)));
  await stopAll(copyFolder, BASE_FOLDER);

  list();
  fs.writeFileSync(copyExecutable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  start(BASE_EXECUTABLE);
  const isRecovered = await waitFor(() => isSandboxed(processesIn(BASE_FOLDER)), OPEN_LIMIT_MS);
  check('an update that crashes is dropped, and the package opens', isRecovered && state()?.failed === true, JSON.stringify(state()));
} finally {
  await stopAll(copyFolder, BASE_FOLDER);
}

if (failures.length > 0) {
  console.log(fs.readFileSync(path.join(scratch, 'app.log'), 'utf8').split('\n').slice(-80).join('\n'));
  console.log(`::error::Linux updates from the home folder are broken in this package: ${failures.join('; ')}. See .claude/rules/linux-home-install.md.`);
  process.exit(1);
}
console.log(`Linux home folder updates work: ${version} started sandboxed from ${root}`);
