#!/usr/bin/env node
/*
 * MANUAL PROBE - NEVER WIRED INTO TESTS OR CI. WINDOWS (ConPTY) ONLY.
 *
 * What does a console host send for the spawn handoff's clear, and does it pass
 * the alternate screen through? `findSpawnHandoffClear` (src/main/pty/buffer/
 * spawn-handoff.ts) looked for \x1b[2J or \x1b[3J, a shape measured on Windows
 * 11's inbox ConPTY. Sentry DESKTOP-2J came from Windows 10 (build 19044), where
 * no launch saw the handoff and Claude's alt screen never arrived either. This
 * probe measured Windows 10's blank-repaint clear, which it now also takes.
 *
 * Each cell spawns a shell through node-pty as the app does, types the app's own
 * typed line (`buildTypedLaunch`: the clear prelude, `& ` and quoting) at +100 ms,
 * and runs a stub agent with no quota. The stub prints a line, enters the
 * alternate screen, prints there, leaves it after 2 s and stays up. Every chunk is
 * kept, escaped, with its time, and fed through the real `AgentOutputTracker`.
 *
 * Cells: each shell found (pwsh 7, Windows PowerShell 5.1, cmd) on the inbox
 * ConPTY (`useConptyDll: false`, node-pty's default and the app's) and on the
 * ConPTY node-pty bundles (`useConptyDll: true`, conpty.dll and OpenConsole.exe).
 *
 * Usage, in a checkout after `npm install`:
 *   node scripts/probe-conpty-handoff-shape.js [--out <results.json>] [--pwsh <path>]
 *
 * For a machine with no checkout (a Windows 10 VM):
 *   node scripts/probe-conpty-handoff-shape.js --bundle <dir>
 * writes <dir>/probe.js, <dir>/helpers.cjs and <dir>/node_modules/node-pty. Run
 * `node <dir>/probe.js --out results.json` there with any Node 24.
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const bundledHelpers = path.join(__dirname, 'helpers.cjs');
const runningFromBundle = fs.existsSync(bundledHelpers);
const repoRoot = path.resolve(__dirname, '..');

function buildHelpers() {
  const esbuild = require('esbuild');
  const result = esbuild.buildSync({
    stdin: {
      contents: [
        "export { AgentOutputTracker } from './src/main/pty/lifecycle/agent-output-tracker';",
        "export { findSpawnHandoffClear, hasPrintableOutput } from './src/main/pty/buffer/spawn-handoff';",
        "export { buildTypedLaunch } from './src/main/pty/spawn/typed-launch';",
        "export { quoteArg } from './src/main/shared/paths';",
      ].join('\n'),
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    define: { __KANGENTIC_DEV__: 'false' },
    external: ['electron', 'node-pty', 'koffi'],
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

const bundleDir = argument('bundle', null);
if (bundleDir) {
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, 'helpers.cjs'), buildHelpers());
  fs.copyFileSync(__filename, path.join(bundleDir, 'probe.js'));
  const nodePtySource = path.dirname(require.resolve('node-pty/package.json'));
  fs.cpSync(nodePtySource, path.join(bundleDir, 'node_modules', 'node-pty'), { recursive: true });
  console.log(`Bundle written to ${bundleDir}`);
  process.exit(0);
}

if (process.platform !== 'win32') throw new Error('This probe measures ConPTY and runs on Windows only.');

const outPath = argument('out', null);
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-handoff-probe-'));
const helpersPath = runningFromBundle ? bundledHelpers : path.join(workDir, 'helpers.cjs');
if (!runningFromBundle) fs.writeFileSync(helpersPath, buildHelpers());
const { AgentOutputTracker, findSpawnHandoffClear, buildTypedLaunch, quoteArg } = require(helpersPath);

const nodePtyDir = runningFromBundle
  ? path.join(__dirname, 'node_modules', 'node-pty')
  : path.dirname(require.resolve('node-pty/package.json'));
const pty = require(nodePtyDir);
const { WindowsPtyAgent } = require(path.join(nodePtyDir, 'lib', 'windowsPtyAgent'));
// The app's patch (src/main/pty/spawn/conpty-console-list.ts).
WindowsPtyAgent.prototype._getConsoleProcessList = function consoleList() {
  return Promise.resolve(this._exitCode === undefined ? [this._innerPid] : []);
};

const TYPE_AFTER_SPAWN_MS = 100;
const STUB_START_TIMEOUT_MS = 30_000;
const AFTER_START_READ_MS = 4_000;

const stubPath = path.join(workDir, 'stub-agent.js');
fs.writeFileSync(stubPath, [
  "const fs = require('node:fs');",
  'fs.writeFileSync(process.env.PROBE_MARKER, String(Date.now()));',
  "process.stdout.write('STUB AGENT MAIN SCREEN\\r\\n');",
  'setTimeout(() => {',
  "  process.stdout.write('\\x1b[?1049h\\x1b[H\\x1b[2JSTUB AGENT ALT SCREEN\\r\\n');",
  "  setTimeout(() => process.stdout.write('\\x1b[?1049lSTUB AGENT BACK ON MAIN\\r\\n'), 2000);",
  '}, 500);',
  'setInterval(() => {}, 60_000);',
].join('\n'));

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function findOnPath(executable) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    // An empty entry would join to a bare relative name, found in the current folder.
    if (!directory) continue;
    const candidate = path.join(directory, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function shells() {
  const found = [];
  const pwsh = argument('pwsh', null) ?? findOnPath('pwsh.exe')
    ?? [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')].find((candidate) => fs.existsSync(candidate));
  if (pwsh) found.push({ label: 'pwsh7', spec: pwsh, args: ['-NoLogo'] });
  const windowsPowerShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fs.existsSync(windowsPowerShell)) found.push({ label: 'powershell51', spec: windowsPowerShell, args: ['-NoLogo'] });
  const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  if (fs.existsSync(cmd)) found.push({ label: 'cmd', spec: cmd, args: [] });
  return found;
}

/** Each clear-like shape in `text`, by name, with its offsets. */
function clearShapes(text) {
  const patterns = {
    ed2: /\x1b\[2J/g,
    ed3: /\x1b\[3J/g,
    home_erase_below: /\x1b\[(?:1;1)?H\x1b\[0?J/g,
    alt_enter: /\x1b\[\?1049h/g,
    alt_leave: /\x1b\[\?1049l/g,
    alt47_enter: /\x1b\[\?47h/g,
    alt1047_enter: /\x1b\[\?1047h/g,
  };
  const shapes = {};
  for (const [name, pattern] of Object.entries(patterns)) {
    shapes[name] = [...text.matchAll(pattern)].map((match) => match.index);
  }
  // A repaint that clears row by row, a cursor home followed by three or more erase-line
  // sequences before any printable row text.
  shapes.home_then_row_erases = [...text.matchAll(/\x1b\[(?:1;1)?H(?:(?:\x1b\[[0-9;]*[A-Za-z]|[\r\n])*?\x1b\[K){3,}/g)].map((match) => match.index);
  return shapes;
}

async function runCell(shell, useConptyDll) {
  const markerPath = path.join(workDir, `marker-${shell.label}-${useConptyDll ? 'dll' : 'inbox'}.txt`);
  fs.rmSync(markerPath, { force: true });
  const command = `${quoteArg(process.execPath, shell.spec)} ${quoteArg(stubPath, shell.spec)}`;
  const launch = buildTypedLaunch({
    command,
    shell: shell.spec,
    platform: 'win32',
    sessionDirectory: null,
    batchShimLaunch: () => null,
  });
  const tracker = new AgentOutputTracker();
  const chunks = [];
  let trackerFiredMs = null;
  const spawnedAt = Date.now();
  const terminal = pty.spawn(shell.spec, shell.args, {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: workDir,
    env: { ...process.env, PROBE_MARKER: markerPath },
    useConptyDll,
  });
  let exited = null;
  terminal.onExit((exit) => { exited = { ms: Date.now() - spawnedAt, code: exit.exitCode }; });
  terminal.onData((data) => {
    const atMs = Date.now() - spawnedAt;
    chunks.push({ atMs, data });
    if (trackerFiredMs === null && tracker.consume('probe', data)) trackerFiredMs = atMs;
  });
  await sleep(TYPE_AFTER_SPAWN_MS);
  const typedAtMs = Date.now() - spawnedAt;
  terminal.write(`${launch.typedLine}\r`);

  let stubStartedMs = null;
  const deadline = Date.now() + STUB_START_TIMEOUT_MS;
  while (Date.now() < deadline && exited === null) {
    if (fs.existsSync(markerPath)) {
      stubStartedMs = Number(fs.readFileSync(markerPath, 'utf8')) - spawnedAt;
      break;
    }
    await sleep(100);
  }
  await sleep(AFTER_START_READ_MS);
  try { terminal.kill(); } catch { /* already gone */ }
  await sleep(500);

  const stream = chunks.map((chunk) => chunk.data).join('');
  const stubTextIndex = stream.indexOf('STUB AGENT MAIN SCREEN');
  const handoff = findSpawnHandoffClear(stream, false);
  return {
    shell: shell.label,
    conpty: useConptyDll ? 'bundled' : 'inbox',
    typedLine: launch.typedLine,
    typedAtMs,
    stubStartedMs,
    trackerFiredMs,
    handoffIndex: handoff ? handoff.index : null,
    stubTextIndex,
    shapesBeforeStub: clearShapes(stubTextIndex >= 0 ? stream.slice(0, stubTextIndex) : stream),
    shapesWhole: clearShapes(stream),
    altScreenReachedStream: /\x1b\[\?1049h/.test(stream),
    altTextReachedStream: stream.includes('STUB AGENT ALT SCREEN'),
    exited,
    chunks,
  };
}

async function main() {
  const meta = {
    osRelease: os.release(),
    osVersion: typeof os.version === 'function' ? os.version() : null,
    node: process.version,
    nodePty: JSON.parse(fs.readFileSync(path.join(nodePtyDir, 'package.json'), 'utf8')).version,
    at: new Date().toISOString(),
  };
  console.log(JSON.stringify(meta));
  const results = [];
  for (const shell of shells()) {
    for (const useConptyDll of [false, true]) {
      process.stdout.write(`cell ${shell.label} ${useConptyDll ? 'bundled' : 'inbox'} ... `);
      try {
        const result = await runCell(shell, useConptyDll);
        results.push(result);
        const before = Object.entries(result.shapesBeforeStub).filter(([, offsets]) => offsets.length > 0).map(([name, offsets]) => `${name}x${offsets.length}`).join(',');
        console.log(`stub=${result.stubStartedMs}ms tracker=${result.trackerFiredMs ?? 'never'}ms handoff=${result.handoffIndex} alt1049=${result.altScreenReachedStream} beforeStub=[${before}]`);
      } catch (error) {
        console.log(`failed: ${error.message}`);
        results.push({ shell: shell.label, conpty: useConptyDll ? 'bundled' : 'inbox', error: String(error.stack ?? error) });
      }
    }
  }
  if (outPath) fs.writeFileSync(outPath, JSON.stringify({ meta, results }, null, 2));
}

function removeWorkDir() {
  try {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`Could not remove ${workDir}: ${error.message}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(removeWorkDir);
