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
 * Hook cells (Sentry DESKTOP-93): whether SessionStart runs while a screen that waits on the user is
 * open, on each renderer. `-classic` starts Claude with CLAUDE_CODE_NO_FLICKER=0, as a shell profile
 * that sets it does:
 *   trust-missing-classic, bypass-reverted-classic, mcp-approval, mcp-approval-classic, mcp-approval-several, mcp-approval-bypass
 *
 *   external-imports, external-imports-classic   a CLAUDE.md that imports a file outside the project
 *   api-key-classic, signed-out-classic          an unapproved ANTHROPIC_API_KEY, or no sign-in at all
 *   first-run-classic                            no onboarding done
 *   project-settings-invalid-classic             a project settings file Claude refuses
 *
 * Renderer cells (Sentry DESKTOP-93): which renderer Claude draws with when a settings file names one
 * and the spawn environment says CLAUDE_CODE_NO_FLICKER=1. Each ends once its hook and status line ran:
 *   renderer-*           the file (or files) the cell's settings go in is in its name
 *
 * Usage: node scripts/probe-claude-startup-screens.js [--claude <path>] [--cells a,b] [--out <dir>] [--parallel <n>]
 * `--cells` takes a trailing `*` (`renderer-*`). `--parallel` runs that many cells at once (default 1).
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
  'trust-missing-classic': { args: [], settings: {}, trusted: false, noFlicker: '0' },
  'bypass-reverted-classic': { args: ['--dangerously-skip-permissions'], settings: {}, trusted: true, noFlicker: '0' },
  'mcp-approval': { args: [], settings: {}, trusted: true, mcpServer: true },
  'mcp-approval-classic': { args: [], settings: {}, trusted: true, mcpServer: true, noFlicker: '0' },
  'mcp-approval-several': { args: [], settings: {}, trusted: true, mcpServer: true, secondMcpServer: true },
  // The flags and the key a bypass Design agent starts with: does the approval still open?
  'mcp-approval-bypass': {
    args: ['--dangerously-skip-permissions'], settings: {}, trusted: true, mcpServer: true, flagSettings: { skipDangerousModePermissionPrompt: true },
  },
  'external-imports': { args: [], settings: {}, trusted: true, externalImport: true },
  'external-imports-classic': { args: [], settings: {}, trusted: true, externalImport: true, noFlicker: '0' },
  'api-key-classic': { args: [], settings: {}, trusted: true, noFlicker: '0', signIn: 'api_key' },
  'signed-out-classic': { args: [], settings: {}, trusted: true, noFlicker: '0', signIn: 'none' },
  'first-run-classic': { args: [], settings: {}, trusted: true, noFlicker: '0', firstRun: true },
  'project-settings-invalid-classic': { args: [], settings: {}, trusted: true, noFlicker: '0', projectSettings: { permissions: { allow: 'not a list' } } },
  'renderer-control': rendererCell({}),
  'renderer-environment-classic': rendererCell({ noFlicker: '0' }),
  'renderer-user-no-flicker': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-user-disable-alternate': rendererCell({ settings: { env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' } } }),
  'renderer-project-no-flicker': rendererCell({ projectSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-project-disable-alternate': rendererCell({ projectSettings: { env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' } } }),
  'renderer-flag-no-flicker': rendererCell({ flagSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-flag-disable-alternate': rendererCell({ flagSettings: { env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' } } }),
  'renderer-local-no-flicker': rendererCell({ projectLocalSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-project-classic-over-user': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: '1' } }, projectSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-project-fullscreen-over-user': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } }, projectSettings: { env: { CLAUDE_CODE_NO_FLICKER: '1' } } }),
  // One variable in each file: classic only when the files' `env` blocks merge key by key.
  'renderer-one-key-per-file': rendererCell({ settings: { env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' } }, projectSettings: { env: { CLAUDE_CODE_NO_FLICKER: '1' } } }),
  'renderer-worktree-own-local': rendererCell({ worktree: true, projectLocalSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-worktree-root-local': rendererCell({ worktree: true, rootLocalSettings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } } }),
  'renderer-user-empty': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: '' } } }),
  'renderer-user-empty-tui-classic': rendererCell({ settings: { tui: 'default', env: { CLAUDE_CODE_NO_FLICKER: '' } } }),
  'renderer-user-number-zero': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: 0 } } }),
  'renderer-user-false': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: false } } }),
  // A file Windows PowerShell 5.1 wrote as utf8 starts with a byte order mark, and Windows ignores a variable name's case.
  'renderer-user-byte-order-mark': rendererCell({ settings: { env: { CLAUDE_CODE_NO_FLICKER: '0' } }, settingsByteOrderMark: true }),
  'renderer-user-lower-case': rendererCell({ settings: { env: { claude_code_no_flicker: '0' } } }),
  'renderer-user-on-over-tui-classic': rendererCell({ noFlicker: null, settings: { tui: 'default', env: { CLAUDE_CODE_NO_FLICKER: '1' } } }),
  'renderer-tui-classic': rendererCell({ noFlicker: null, settings: { tui: 'default' } }),
  'renderer-user-screen-reader': rendererCell({ settings: { axScreenReader: true } }),
  'renderer-project-screen-reader': rendererCell({ projectSettings: { axScreenReader: true } }),
  'renderer-flag-screen-reader': rendererCell({ flagSettings: { axScreenReader: true } }),
  'renderer-environment-screen-reader': rendererCell({ extraEnvironment: { CLAUDE_AX_SCREEN_READER: '1' } }),
  'renderer-user-env-screen-reader': rendererCell({ settings: { env: { CLAUDE_AX_SCREEN_READER: '1' } } }),
  'renderer-flag-env-screen-reader': rendererCell({ flagSettings: { env: { CLAUDE_AX_SCREEN_READER: '1' } } }),
  'renderer-project-env-screen-reader': rendererCell({ projectSettings: { env: { CLAUDE_AX_SCREEN_READER: '1' } } }),
  'renderer-local-env-screen-reader': rendererCell({ projectLocalSettings: { env: { CLAUDE_AX_SCREEN_READER: '1' } } }),
  'renderer-user-empty-tui-fullscreen': rendererCell({ settings: { tui: 'fullscreen', env: { CLAUDE_CODE_NO_FLICKER: '' } } }),
  'renderer-screen-reader-off-by-environment': rendererCell({ settings: { axScreenReader: true }, extraEnvironment: { CLAUDE_AX_SCREEN_READER: '0' } }),
};

/** A trusted cell with no screen in the way, ended once its hook and status line ran. */
function rendererCell(overrides) {
  return { args: [], settings: {}, trusted: true, endsOnceStarted: true, ...overrides };
}

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const BOOT_WAIT_MS = 12_000;
const RESUME_WAIT_MS = 120_000;
const RESUME_SESSION_ID = '7d1c2e9a-0000-4000-8000-000000000001';
/** A host name that never resolves (RFC 6761 reserves `.invalid`). */
const UNRESOLVABLE_PROXY = 'http://kangentic-probe.invalid:8080';
const AFTER_ENTER_MS = 5_000;
/** How long a started renderer cell is watched on, for an alt screen that comes after its hook. */
const AFTER_START_MS = 2_500;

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
  const state = { hasCompletedOnboarding: cell.firstRun !== true, projects: {} };
  const mainCheckout = path.join(root, 'main-checkout');
  if (cell.worktree) makeWorktree(mainCheckout, project);
  if (cell.trusted) {
    for (const key of [projectKey, mainCheckout.replace(/\\/g, '/')]) {
      state.projects[key] = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
    }
  }
  writeSettings(project, 'settings.json', cell.projectSettings);
  writeSettings(project, 'settings.local.json', cell.projectLocalSettings);
  writeSettings(mainCheckout, 'settings.local.json', cell.rootLocalSettings);
  if (cell.externalImport) {
    fs.writeFileSync(path.join(root, 'outside.md'), 'Kept outside the project.\n');
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# Probe\n\n@../outside.md\n');
  }
  if (cell.mcpServer) {
    fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({
      mcpServers: {
        probe: { command: 'node', args: ['--version'] },
        ...(cell.secondMcpServer ? { second: { command: 'node', args: ['--version'] } } : {}),
      },
    }, null, 2));
  }
  if (cell.legacyAccepted) state.bypassPermissionsModeAccepted = true;
  fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify(state, null, 2));
  fs.writeFileSync(path.join(account, 'settings.json'), `${cell.settingsByteOrderMark ? BYTE_ORDER_MARK : ''}${JSON.stringify(cell.settings, null, 2)}`);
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

function writeSettings(folder, name, settings) {
  if (!settings) return;
  fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.claude', name), JSON.stringify(settings, null, 2));
}

/** `project` as a linked worktree of a new repository at `mainCheckout`. */
function makeWorktree(mainCheckout, project) {
  fs.mkdirSync(mainCheckout, { recursive: true });
  fs.rmdirSync(project);
  const git = (...args) => {
    const run = spawnSync('git', ['-C', mainCheckout, '-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr}`);
  };
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '--message', 'probe');
  git('worktree', 'add', '--quiet', project);
}

/** When a marker was first written, after the cell's start, or null. */
function markerAfterMs(box, name, startedAt) {
  try {
    return Date.parse(fs.readFileSync(path.join(box.markers, name), 'utf8')) - startedAt;
  } catch {
    return null;
  }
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

function environmentFor(box, proxyUrl, noFlicker, extraEnvironment, signIn) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^CLAUDE_?CODE/i.test(key) || key === 'CLAUDE_CONFIG_DIR' || key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_AX_')) continue;
    if (/^(?:https?|no|all)_proxy$/i.test(key)) continue;
    environment[key] = value;
  }
  environment.HOME = box.home;
  environment.USERPROFILE = box.home;
  environment.CLAUDE_CONFIG_DIR = box.account;
  if (noFlicker !== null) environment.CLAUDE_CODE_NO_FLICKER = noFlicker;
  Object.assign(environment, extraEnvironment);
  environment.DISABLE_AUTOUPDATER = '1';
  if (signIn === 'api_key') environment.ANTHROPIC_API_KEY = 'probe-placeholder-key';
  else if (signIn !== 'none') environment.ANTHROPIC_AUTH_TOKEN = 'probe-placeholder';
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
  const child = pty.spawn(claude, args, { name: 'xterm-256color', cols: 120, rows: 36, cwd: box.project, env: environmentFor(box, proxyUrl, cell.noFlicker === undefined ? '1' : cell.noFlicker, cell.extraEnvironment, cell.signIn) });
  child.onData((data) => {
    output += data;
    if (altScreenAfterMs === null && output.includes('\x1b[?1049h')) altScreenAfterMs = Date.now() - startedAt;
  });
  child.onExit((event) => { exit = event; });
  if (cell.resume) {
    for (let waited = 0; waited < RESUME_WAIT_MS && altScreenAfterMs === null && exit === null; waited += 250) await wait(250);
    // What the screen settles to after it came, or the wait's end.
    if (altScreenAfterMs !== null) await wait(3_000);
  } else if (cell.endsOnceStarted) {
    const started = () => markerAfterMs(box, 'session_start', startedAt) !== null && markerAfterMs(box, 'status', startedAt) !== null;
    for (let waited = 0; waited < BOOT_WAIT_MS && !started() && exit === null; waited += 100) await wait(100);
    await wait(AFTER_START_MS);
  } else {
    await wait(BOOT_WAIT_MS);
  }
  const atBoot = {
    altScreen: output.includes('\x1b[?1049h'),
    altScreenAfterMs,
    sessionStartAfterMs: markerAfterMs(box, 'session_start', startedAt),
    proxy: cell.network ?? 'none',
    proxyRequests: proxy ? [...proxy.requests] : null,
    sessionStart: fs.existsSync(path.join(box.markers, 'session_start')),
    statusLine: fs.existsSync(path.join(box.markers, 'status')),
    exitedByItself: exit !== null,
    screen: lastLines(output, 14),
  };
  let afterEnter = null;
  if (exit === null && !cell.endsOnceStarted) {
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
  return { cell: cellName, args: cell.args, atBoot, afterEnter, settingsAfter: JSON.parse(settingsAfter.replace(BYTE_ORDER_MARK, '')) };
}

async function main() {
  const claude = claudePath();
  if (!claude) throw new Error('No claude on PATH; pass --claude <path>');
  const versionRun = spawnSync(claude, ['--version'], { encoding: 'utf8' });
  if (versionRun.error || versionRun.status !== 0) {
    throw new Error(`${claude} --version failed: ${versionRun.error?.message ?? `exit ${versionRun.status}`}`);
  }
  const version = versionRun.stdout.trim();
  const cells = argument('cells', Object.keys(CELLS).join(',')).split(',').flatMap((name) => (
    name.endsWith('*') ? Object.keys(CELLS).filter((known) => known.startsWith(name.slice(0, -1))) : [name]
  ));
  for (const cellName of cells) if (!CELLS[cellName]) throw new Error(`Unknown cell ${cellName}`);
  const parallel = Math.max(1, Number(argument('parallel', '1')) || 1);
  const outDir = argument('out', null);
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  console.log(`claude ${version} at ${claude}`);
  const waiting = [...cells];
  await Promise.all(Array.from({ length: Math.min(parallel, waiting.length) }, async () => {
    for (let cellName = waiting.shift(); cellName !== undefined; cellName = waiting.shift()) {
      const result = JSON.stringify(await runCell(claude, cellName, outDir), null, 2);
      if (outDir) fs.writeFileSync(path.join(outDir, `${cellName}.json`), result);
      console.log(result);
    }
  }));
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
