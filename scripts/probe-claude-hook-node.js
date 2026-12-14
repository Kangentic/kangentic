#!/usr/bin/env node
/**
 * MANUAL PROBE - NEVER WIRED INTO TESTS OR CI. Windows only.
 *
 * Whether a Claude Code started from Windows PowerShell 5.1 runs Kangentic-shaped hooks when
 * `node` is on PATH only through a Git Bash profile (Sentry DESKTOP-76, #1021). Claude runs every
 * hook and its status line in Git Bash (`bash.exe -c`), which loads no profile, so a bare `node`
 * there finds only the PATH Claude inherited from PowerShell.
 *
 * Each cell starts `powershell.exe -NoProfile` in a real pty under a sandboxed HOME, USERPROFILE
 * and CLAUDE_CONFIG_DIR, never the real home, and types a Kangentic-shaped line that starts the
 * installed `claude.exe` with a `--settings` whose SessionStart hook and status line are a bare
 * `node <marker script>`, as Kangentic writes its own. ANTHROPIC_BASE_URL points at a closed local
 * port and ANTHROPIC_AUTH_TOKEN is a placeholder, so no account is used, nothing is billed, and no
 * prompt is sent. `-NoProfile` because sandboxing USERPROFILE does not move 5.1's `$PROFILE`,
 * which could put node back. Every PATH folder holding `node.exe` is removed; Git's own folders
 * stay, so Claude still finds Git Bash and runs the hooks there.
 *
 * Cells:
 *   node-missing           no node on the PATH Claude's hooks inherit
 *   profile-only           node's folder exported only by the sandboxed HOME's .bash_profile
 *   profile-only-resolved  the same, with node's folder appended to PowerShell's PATH, as
 *                          Kangentic's hook-node resolver does (src/main/agent/shared/hook-node.ts)
 *
 * It records, per cell: the last lines on screen, whether SessionStart and the status line ran,
 * and the typed line. `--out` keeps each cell's raw pty bytes as `<cell>.raw.txt` and its typed
 * line as `<cell>.typed.txt`, for `tests/fixtures/launch-output-captures.json`.
 *
 * Usage: node scripts/probe-claude-hook-node.js [--claude <path>] [--cells a,b] [--out <dir>]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pty = require('node-pty');

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const CELLS = {
  'node-missing': { profileNode: false, pathNode: false },
  'profile-only': { profileNode: true, pathNode: false },
  'profile-only-resolved': { profileNode: true, pathNode: true },
};

const BOOT_WAIT_MS = 20_000;
const PROMPT_WAIT_MS = 10_000;

function stripEscapes(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[(\d*)C/g, (_move, count) => ' '.repeat(Math.min(count === '' ? 1 : Number(count), 200)))
    .replace(/\x1b\[(?:\d*;\d*)?H/g, '\n')
    .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
    .replace(/\x1b[\s\S]/g, '');
}

function lastLines(text, count) {
  return stripEscapes(text).split(/\r?\n|\r/).map((line) => line.trimEnd()).filter((line) => line.trim() !== '').slice(-count);
}

function claudePath() {
  const given = argument('claude', null);
  if (given) return given;
  const lookup = spawnSync('where', ['claude'], { encoding: 'utf8' });
  const found = (lookup.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const executable = found.find((line) => line.toLowerCase().endsWith('.exe'));
  if (!executable) throw new Error('No claude.exe on PATH; pass --claude <path to claude.exe>');
  return executable;
}

/** The folder of the node this probe runs under, which the profile and resolved cells put back. */
const NODE_FOLDER = path.dirname(process.execPath);

function pathKeyOf(environment) {
  return Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'Path';
}

/** PATH with every folder holding a `node.exe` removed. */
function pathWithoutNode(pathValue) {
  return pathValue.split(';').filter((folder) => folder !== '' && !fs.existsSync(path.join(folder, 'node.exe'))).join(';');
}

/** A Windows path as Git Bash names it: `C:\a b` is `/c/a b`. */
function gitBashPath(windowsPath) {
  return windowsPath.replace(/^([A-Za-z]):/, (_drive, letter) => `/${letter.toLowerCase()}`).replace(/\\/g, '/');
}

function sandbox(cellName, cell) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kangentic-hook-node-${cellName}-`)));
  const home = path.join(root, 'home');
  const account = path.join(root, 'account');
  const project = path.join(root, 'project');
  const markers = path.join(root, 'markers');
  for (const folder of [home, account, project, markers]) fs.mkdirSync(folder, { recursive: true });
  const projectKey = project.replace(/\\/g, '/');
  const state = { hasCompletedOnboarding: true, projects: { [projectKey]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } };
  fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify(state, null, 2));
  fs.writeFileSync(path.join(account, 'settings.json'), JSON.stringify({}, null, 2));
  if (cell.profileNode) {
    fs.writeFileSync(path.join(home, '.bash_profile'), `export PATH="$PATH:${gitBashPath(NODE_FOLDER)}"\n`);
  }
  const markScript = path.join(root, 'mark.js');
  fs.writeFileSync(markScript, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const [, , folder, name] = process.argv;',
    "fs.writeFileSync(path.join(folder, name), new Date().toISOString());",
    "if (name === 'status') process.stdout.write('probe status');",
  ].join('\n'));
  // Bare `node`, as Kangentic's hooks and status line start it.
  const mark = (name) => `node "${markScript.replace(/\\/g, '/')}" "${markers.replace(/\\/g, '/')}" ${name}`;
  const flagSettings = path.join(root, 'flag-settings.json');
  fs.writeFileSync(flagSettings, JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: mark('session_start') }] }] },
    statusLine: { type: 'command', command: mark('status') },
  }, null, 2));
  return { root, home, account, project, markers, flagSettings };
}

function environmentFor(box, cell) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^CLAUDE_?CODE/i.test(key) || key === 'CLAUDE_CONFIG_DIR' || key.startsWith('ANTHROPIC_')) continue;
    if (/^(?:https?|no|all)_proxy$/i.test(key)) continue;
    if (/^npm_/i.test(key) || key === 'NODE' || key === 'NODE_OPTIONS') continue;
    environment[key] = value;
  }
  const pathKey = pathKeyOf(environment);
  const stripped = pathWithoutNode(environment[pathKey] ?? '');
  environment[pathKey] = cell.pathNode ? `${stripped};${NODE_FOLDER}` : stripped;
  environment.HOME = box.home;
  environment.USERPROFILE = box.home;
  environment.CLAUDE_CONFIG_DIR = box.account;
  environment.CLAUDE_CODE_NO_FLICKER = '1';
  environment.DISABLE_AUTOUPDATER = '1';
  environment.ANTHROPIC_AUTH_TOKEN = 'probe-placeholder';
  environment.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  return environment;
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** PowerShell's single-quoted string, whose only escape is a doubled quote. */
function powershellQuote(text) {
  return `'${text.replace(/'/g, "''")}'`;
}

async function runCell(claude, cellName, outDir) {
  const cell = CELLS[cellName];
  const box = sandbox(cellName, cell);
  let output = '';
  let exit = null;
  const shell = pty.spawn('powershell.exe', ['-NoLogo', '-NoProfile'], {
    name: 'xterm-256color', cols: 120, rows: 36, cwd: box.project, env: environmentFor(box, cell),
  });
  shell.onData((data) => { output += data; });
  shell.onExit((event) => { exit = event; });
  for (let waited = 0; waited < PROMPT_WAIT_MS && !/PS [^\r\n]*> ?$/.test(stripEscapes(output).trimEnd() + ' '); waited += 100) await wait(100);
  // The shape Kangentic types for a local PowerShell launch with no launcher.
  const typedLine = `Clear-Host; & ${powershellQuote(claude)} --settings ${powershellQuote(box.flagSettings)}`;
  shell.write(`${typedLine}\r`);
  await wait(BOOT_WAIT_MS);
  const result = {
    cell: cellName,
    altScreen: output.includes('\x1b[?1049h'),
    sessionStart: fs.existsSync(path.join(box.markers, 'session_start')),
    statusLine: fs.existsSync(path.join(box.markers, 'status')),
    shellExited: exit !== null,
    screen: lastLines(output, 20),
  };
  if (outDir) {
    fs.writeFileSync(path.join(outDir, `${cellName}.raw.txt`), output);
    fs.writeFileSync(path.join(outDir, `${cellName}.typed.txt`), typedLine);
    fs.writeFileSync(path.join(outDir, `${cellName}.root.txt`), box.root);
  }
  if (exit === null) {
    shell.kill();
    for (let waited = 0; exit === null && waited < 5_000; waited += 100) await wait(100);
  }
  try {
    fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.error(`left ${box.root}`);
  }
  return result;
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Windows only');
  const claude = claudePath();
  const versionRun = spawnSync(claude, ['--version'], { encoding: 'utf8' });
  if (versionRun.error || versionRun.status !== 0) {
    throw new Error(`${claude} --version failed: ${versionRun.error?.message ?? `exit ${versionRun.status}`}`);
  }
  const build = spawnSync('cmd.exe', ['/d', '/c', 'ver'], { encoding: 'utf8' }).stdout.trim();
  const cells = argument('cells', Object.keys(CELLS).join(',')).split(',');
  const outDir = argument('out', null);
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  console.log(`claude ${versionRun.stdout.trim()} at ${claude}; ${build}; node folder ${NODE_FOLDER}`);
  for (const cellName of cells) {
    if (!CELLS[cellName]) throw new Error(`Unknown cell ${cellName}`);
    console.log(JSON.stringify(await runCell(claude, cellName, outDir), null, 2));
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
