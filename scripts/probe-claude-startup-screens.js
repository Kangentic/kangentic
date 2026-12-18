#!/usr/bin/env node
/**
 * MANUAL PROBE - NEVER WIRED INTO TESTS OR CI.
 *
 * Which startup screen stops an interactive Claude Code before it shows Kangentic it ran (Sentry
 * DESKTOP-2J, DESKTOP-2E, #999). Each cell starts the installed `claude` in a real pty under a
 * sandboxed HOME and CLAUDE_CONFIG_DIR, never the real home, with a Kangentic-shaped `--settings`
 * whose SessionStart hook and status line each write a marker file, and CLAUDE_CODE_NO_FLICKER=1.
 * ANTHROPIC_BASE_URL points at a closed local port and ANTHROPIC_AUTH_TOKEN is a placeholder, so no
 * account is used and nothing is billed. It records, per cell:
 *
 *   - the last lines on screen, and whether Claude entered the alt screen;
 *   - whether SessionStart and the status line ran;
 *   - what a bare Enter does, and Claude's exit code.
 *
 * Cells:
 *   control          settings.json holds skipDangerousModePermissionPrompt, --dangerously-skip-permissions
 *   bypass-reverted  settings.json without it (what a refresh that copied the home's file left)
 *   allow-reverted   the same, launched with --allow-dangerously-skip-permissions
 *   bypass-legacy    only the old .claude.json bypassPermissionsModeAccepted, which 2.1.332 migrates
 *   bypass-flag-skip settings.json without it, the key in the `--settings` file instead (the shape
 *                    a Design agent start would pass, Sentry DESKTOP-2J)
 *   trust-missing    default mode, the folder's trust entry missing from the account's .claude.json
 *
 * Resume cells (Sentry DESKTOP-2E and 2G: a `--resume` reported never_started on a machine with no
 * working DNS). Each resumes a two-message conversation written into the sandboxed account, and
 * waits up to RESUME_WAIT_MS, recording when the alt screen first came:
 *   resume-control       the closed local API port, as above
 *   resume-proxy-hangs   HTTPS_PROXY and HTTP_PROXY at a local listener that accepts and never
 *                        answers, the shape of a resolver that hangs; the default API host
 *   resume-proxy-no-dns  both at a host name that cannot resolve (`.invalid`), a resolver that fails
 * The network is cut in the probe's own environment only, never in a system setting.
 *
 * Usage: node scripts/probe-claude-startup-screens.js [--claude <path>] [--cells a,b] [--out <dir>]
 * `--out` keeps each cell's raw pty bytes as `<cell>.raw.txt` for fixtures.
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
  'control': { args: ['--dangerously-skip-permissions'], settings: { skipDangerousModePermissionPrompt: true }, trusted: true },
  'bypass-reverted': { args: ['--dangerously-skip-permissions'], settings: {}, trusted: true },
  'allow-reverted': { args: ['--allow-dangerously-skip-permissions'], settings: {}, trusted: true },
  'bypass-legacy': { args: ['--dangerously-skip-permissions'], settings: {}, trusted: true, legacyAccepted: true },
  'bypass-flag-skip': { args: ['--dangerously-skip-permissions'], settings: {}, trusted: true, flagSettings: { skipDangerousModePermissionPrompt: true } },
  'trust-missing': { args: [], settings: {}, trusted: false },
  'resume-control': { args: ['--dangerously-skip-permissions'], settings: { skipDangerousModePermissionPrompt: true }, trusted: true, resume: true },
  'resume-proxy-hangs': {
    args: ['--dangerously-skip-permissions'], settings: { skipDangerousModePermissionPrompt: true }, trusted: true, resume: true, network: 'hangs',
  },
  'resume-proxy-no-dns': {
    args: ['--dangerously-skip-permissions'], settings: { skipDangerousModePermissionPrompt: true }, trusted: true, resume: true, network: 'no_dns',
  },
};

const BOOT_WAIT_MS = 12_000;
const RESUME_WAIT_MS = 120_000;
const RESUME_SESSION_ID = '7d1c2e9a-0000-4000-8000-000000000001';
/** A host name that never resolves (RFC 6761 reserves `.invalid`). */
const UNRESOLVABLE_PROXY = 'http://kangentic-probe.invalid:8080';
const AFTER_ENTER_MS = 5_000;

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
  const lookup = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' });
  const found = (lookup.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  // A pty starts only a real program: on Windows `where` also lists npm's
  // extensionless sh shim and its `.cmd`, which CreateProcess cannot run.
  if (process.platform !== 'win32') return found[0];
  const executable = found.find((line) => line.toLowerCase().endsWith('.exe'));
  if (!executable) throw new Error('No claude.exe on PATH; pass --claude <path to claude.exe>');
  return executable;
}

function sandbox(cellName, cell) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kangentic-screens-${cellName}-`)));
  const home = path.join(root, 'home');
  const account = path.join(root, 'account');
  const project = path.join(root, 'project');
  const markers = path.join(root, 'markers');
  for (const folder of [home, account, project, markers]) fs.mkdirSync(folder, { recursive: true });
  const projectKey = project.replace(/\\/g, '/');
  const state = { hasCompletedOnboarding: true, projects: {} };
  if (cell.trusted) state.projects[projectKey] = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  if (cell.legacyAccepted) state.bypassPermissionsModeAccepted = true;
  fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify(state, null, 2));
  fs.writeFileSync(path.join(account, 'settings.json'), JSON.stringify(cell.settings, null, 2));
  if (cell.resume) writeConversation(account, project);
  const markScript = path.join(root, 'mark.js');
  fs.writeFileSync(markScript, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const [, , folder, name] = process.argv;',
    "fs.writeFileSync(path.join(folder, name), new Date().toISOString());",
    "if (name === 'status') process.stdout.write('probe status');",
  ].join('\n'));
  const node = process.execPath.replace(/\\/g, '/');
  const mark = (name) => `"${node}" "${markScript.replace(/\\/g, '/')}" "${markers.replace(/\\/g, '/')}" ${name}`;
  const flagSettings = path.join(root, 'flag-settings.json');
  fs.writeFileSync(flagSettings, JSON.stringify({
    ...(cell.flagSettings ?? {}),
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: mark('session_start') }] }] },
    statusLine: { type: 'command', command: mark('status') },
  }, null, 2));
  return { root, home, account, project, markers, flagSettings };
}

/** A conversation for `--resume` to find: Claude keeps one per project folder, named by its path. */
function writeConversation(account, project) {
  const folder = path.join(account, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  const userId = '7d1c2e9a-0000-4000-8000-0000000000a1';
  const common = { sessionId: RESUME_SESSION_ID, cwd: project, isSidechain: false, userType: 'external', version: '2.1.334' };
  const lines = [
    { ...common, type: 'user', uuid: userId, parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'Say hello.' } },
    {
      ...common, type: 'assistant', uuid: '7d1c2e9a-0000-4000-8000-0000000000a2', parentUuid: userId, timestamp: '2026-12-01T10:00:02.000Z',
      message: { id: 'msg_probe', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn' },
    },
  ];
  fs.writeFileSync(path.join(folder, `${RESUME_SESSION_ID}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

/** A proxy that takes every connection and never answers, as a resolver that hangs does. */
function startSilentProxy() {
  const net = require('node:net');
  const sockets = new Set();
  const requests = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    // The first line of what Claude sent: a CONNECT names only the host it wanted.
    socket.once('data', (chunk) => requests.push(chunk.toString('latin1').split('\r\n')[0]));
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      requests,
      close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
    }));
  });
}

function environmentFor(box, proxyUrl) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^CLAUDE_?CODE/i.test(key) || key === 'CLAUDE_CONFIG_DIR' || key.startsWith('ANTHROPIC_')) continue;
    if (/^(?:https?|no|all)_proxy$/i.test(key)) continue;
    environment[key] = value;
  }
  environment.HOME = box.home;
  environment.USERPROFILE = box.home;
  environment.CLAUDE_CONFIG_DIR = box.account;
  environment.CLAUDE_CODE_NO_FLICKER = '1';
  environment.DISABLE_AUTOUPDATER = '1';
  environment.ANTHROPIC_AUTH_TOKEN = 'probe-placeholder';
  if (proxyUrl) {
    // The default API host, so every request Claude makes goes through the proxy.
    environment.HTTPS_PROXY = proxyUrl;
    environment.HTTP_PROXY = proxyUrl;
  } else {
    environment.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  }
  return environment;
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runCell(claude, cellName, outDir) {
  const cell = CELLS[cellName];
  const box = sandbox(cellName, cell);
  const args = ['--settings', box.flagSettings, ...cell.args, ...(cell.resume ? ['--resume', RESUME_SESSION_ID] : [])];
  const proxy = cell.network === 'hangs' ? await startSilentProxy() : null;
  const proxyUrl = proxy ? proxy.url : cell.network === 'no_dns' ? UNRESOLVABLE_PROXY : null;
  let output = '';
  let exit = null;
  const startedAt = Date.now();
  let altScreenAfterMs = null;
  const child = pty.spawn(claude, args, { name: 'xterm-256color', cols: 120, rows: 36, cwd: box.project, env: environmentFor(box, proxyUrl) });
  child.onData((data) => {
    output += data;
    if (altScreenAfterMs === null && output.includes('\x1b[?1049h')) altScreenAfterMs = Date.now() - startedAt;
  });
  child.onExit((event) => { exit = event; });
  if (cell.resume) {
    for (let waited = 0; waited < RESUME_WAIT_MS && altScreenAfterMs === null && exit === null; waited += 250) await wait(250);
    // What the screen settles to after it came, or the wait's end.
    if (altScreenAfterMs !== null) await wait(3_000);
  } else {
    await wait(BOOT_WAIT_MS);
  }
  const atBoot = {
    altScreen: output.includes('\x1b[?1049h'),
    altScreenAfterMs,
    proxy: cell.network ?? 'none',
    proxyRequests: proxy ? [...proxy.requests] : null,
    sessionStart: fs.existsSync(path.join(box.markers, 'session_start')),
    statusLine: fs.existsSync(path.join(box.markers, 'status')),
    exitedByItself: exit !== null,
    screen: lastLines(output, 14),
  };
  let afterEnter = null;
  if (exit === null) {
    child.write('\r');
    await wait(AFTER_ENTER_MS);
    afterEnter = {
      exited: exit !== null,
      exitCode: exit?.exitCode ?? null,
      sessionStart: fs.existsSync(path.join(box.markers, 'session_start')),
      screen: lastLines(output, 6),
    };
  }
  if (exit === null) {
    child.kill();
    for (let waited = 0; exit === null && waited < 5_000; waited += 100) await wait(100);
  }
  if (proxy) proxy.close();
  const settingsAfter = fs.readFileSync(path.join(box.account, 'settings.json'), 'utf8');
  if (outDir) fs.writeFileSync(path.join(outDir, `${cellName}.raw.txt`), output);
  // Windows can hold a file the exited Claude wrote for a moment, so retry, and leave the
  // sandbox in the temp folder if it still will not go.
  try {
    fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.error(`left ${box.root}`);
  }
  return { cell: cellName, args: cell.args, atBoot, afterEnter, settingsAfter: JSON.parse(settingsAfter) };
}

async function main() {
  const claude = claudePath();
  if (!claude) throw new Error('No claude on PATH; pass --claude <path>');
  const versionRun = spawnSync(claude, ['--version'], { encoding: 'utf8' });
  if (versionRun.error || versionRun.status !== 0) {
    throw new Error(`${claude} --version failed: ${versionRun.error?.message ?? `exit ${versionRun.status}`}`);
  }
  const version = versionRun.stdout.trim();
  const cells = argument('cells', Object.keys(CELLS).join(',')).split(',');
  const outDir = argument('out', null);
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  console.log(`claude ${version} at ${claude}`);
  for (const cellName of cells) {
    if (!CELLS[cellName]) throw new Error(`Unknown cell ${cellName}`);
    console.log(JSON.stringify(await runCell(claude, cellName, outDir), null, 2));
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
