/**
 * Codex stamp lag probe.
 *
 * Codex writes the time it made its session into the rollout's first line
 * (`session_meta.payload.timestamp`). Kangentic tells two hook-less Codex
 * sessions in one folder apart by that stamp (Sentry DESKTOP-36, GitHub #1291).
 * This probe measures how long after a launch the stamp comes. The answer, 131 ms
 * to 58 s as the machine got busier, is why `SessionIdManager` uses no limit on
 * it and only compares the stamp with each session's spawn.
 *
 * Each launch runs the way Kangentic starts one: an interactive shell in a PTY,
 * the app's own typed line (`buildTypedLaunch`, the clear included), and the
 * app's own `AgentOutputTracker` reading the output. Both are bundled from
 * source, never copied. A prompt is then typed, because Codex writes the rollout
 * only at the first turn. A local stand-in answers the model, so a run costs
 * nothing.
 *
 * One line per launch, every time measured from the shell's spawn:
 *   output   the tracker fired: `agentOutputAt` in the app
 *   alt      the first switch to the alternate screen: `altScreenEnteredAt`
 *   stamp    the rollout's own stamp
 * and the two lags, stamp minus output and stamp minus alt.
 *
 * Usage:
 *   node scripts/probe-codex-stamp-lag.mjs --codex <path> --home <scratch folder>
 *     [--shell powershell.exe] [--launches 1] [--gap <ms>] [--rounds 1]
 *     [--spinners <n>] [--hold-trust <seconds>] [--out <file.json>]
 *
 *   --codex       A native `codex` binary, or the `bin/codex.js` of an npm install.
 *   --home        The CODEX_HOME to run in. Never the user's own `~/.codex`. The
 *                 probe writes its `config.toml` and refuses one it did not write.
 *   --launches    How many to start in one round, `--gap` ms apart.
 *   --spinners    Busy processes to keep running, for a machine under load.
 *   --hold-trust  Leave the folder untrusted and wait this long before answering
 *                 Codex's trust question, to see whether the stamp waits for it.
 *
 * To run it on Linux, copy `src/` and this file beside a Linux `node_modules`
 * that holds esbuild and node-pty.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_MARKER = '# Written by scripts/probe-codex-stamp-lag.mjs. Safe to delete.';
const ALT_SCREEN = /\x1b\[\?(?:1049|1047|47)h/;
/** The app's delay before it types the line (`performSpawn`, no cwd fixup). */
const TYPE_AFTER_SPAWN_MS = 100;
const SCREEN_TIMEOUT_MS = 120_000;
const ROLLOUT_TIMEOUT_MS = 60_000;

const argv = process.argv.slice(2);
function option(name, fallback) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}
function fail(message) {
  console.error(`[stamp-lag] ${message}`);
  process.exit(2);
}

const codexOption = option('--codex');
const homeOption = option('--home');
if (!codexOption || !homeOption) fail('Pass --codex <path> and --home <scratch folder>.');
const codexPath = path.resolve(codexOption);
const codexHome = path.resolve(homeOption);
if (codexHome.toLowerCase() === path.join(os.homedir(), '.codex').toLowerCase()) fail('Refusing to run in the user\'s own ~/.codex.');
const shell = option('--shell', process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
const launchCount = Number(option('--launches', '1'));
const gapMs = Number(option('--gap', '0'));
const roundCount = Number(option('--rounds', '1'));
const spinnerCount = Number(option('--spinners', '0'));
const holdTrustSeconds = Number(option('--hold-trust', '0'));
const outPath = option('--out', null);

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function loadAppCode() {
  const bundle = require('esbuild').buildSync({
    stdin: {
      contents: [
        "export { AgentOutputTracker } from './src/main/pty/lifecycle/agent-output-tracker';",
        "export { stripAnsiSequences } from './src/main/pty/buffer/spawn-handoff';",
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
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-stamp-lag-'));
  try {
    const file = path.join(folder, 'app-code.cjs');
    fs.writeFileSync(file, bundle.outputFiles[0].text);
    return require(file);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** The stand-in model: one plain line for every request, in the Responses dialect. */
function startStandInModel() {
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.method !== 'POST') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model', object: 'model', created: 0, owned_by: 'stub' }] }));
        return;
      }
      const item = { type: 'message', id: 'msg_probe', role: 'assistant', content: [{ type: 'output_text', text: 'Stub reply.', annotations: [] }] };
      const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };
      response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
      for (const event of [
        { type: 'response.created', response: { id: 'resp_probe' } },
        { type: 'response.output_item.done', item, output_index: 0 },
        { type: 'response.completed', response: { id: 'resp_probe', usage } },
      ]) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function writeConfig(port, folders) {
  const configPath = path.join(codexHome, 'config.toml');
  if (fs.existsSync(configPath) && !fs.readFileSync(configPath, 'utf8').startsWith(CONFIG_MARKER)) {
    fail(`${configPath} was not written by this probe. Pass a scratch folder as --home.`);
  }
  const lines = [CONFIG_MARKER, 'check_for_update_on_startup = false', 'model = "stub-model"', 'model_provider = "stub"'];
  if (holdTrustSeconds === 0) {
    for (const folder of folders) lines.push('', `[projects.${JSON.stringify(folder)}]`, 'trust_level = "trusted"');
  }
  lines.push('', '[model_providers.stub]', 'name = "stub"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"');
  fs.writeFileSync(configPath, `${lines.join('\n')}\n`);
}

/** Every rollout under the home, whatever dated folder it is in. */
function rolloutFiles(folder = path.join(codexHome, 'sessions')) {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...rolloutFiles(entryPath));
    else if (entry.name.startsWith('rollout-')) found.push(entryPath);
  }
  return found;
}

/** The stamp of the rollout written for `workingDirectory`, or null while there is none. */
function stampFor(workingDirectory) {
  for (const file of rolloutFiles()) {
    try {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8').split('\n', 1)[0]);
      if (meta.type !== 'session_meta' || typeof meta.payload?.cwd !== 'string') continue;
      if (path.resolve(meta.payload.cwd).toLowerCase() !== workingDirectory.toLowerCase()) continue;
      return Date.parse(meta.payload.timestamp);
    } catch {
      // A first line still being written: the next poll reads it.
    }
  }
  return null;
}

async function launch(appCode, pty, index, workingDirectory) {
  const viaNode = /\.(c|m)?js$/i.test(codexPath);
  const words = [...(viaNode ? [process.execPath] : []), codexPath, '-c', 'check_for_update_on_startup=false'];
  const shellName = path.basename(shell).toLowerCase();
  const typed = appCode.buildTypedLaunch({
    command: words.map((word) => appCode.quoteArg(word, shellName)).join(' '),
    shell,
    platform: process.platform,
    sessionDirectory: null,
    batchShimLaunch: () => null,
  });
  const tracker = new appCode.AgentOutputTracker();
  const spawnedAt = Date.now();
  const times = { output: null, alt: null };
  let text = '';
  let raw = '';
  let exited = false;
  const child = pty.spawn(shell, process.platform === 'win32' ? [] : ['--login'], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: workingDirectory,
    env: { ...process.env, TERM: 'xterm-256color', CODEX_HOME: codexHome },
  });
  child.onExit(() => { exited = true; });
  child.onData((data) => {
    const now = Date.now();
    raw = (raw + data).slice(-200_000);
    if (times.output === null && tracker.consume('probe', data)) times.output = now;
    if (times.alt === null && ALT_SCREEN.test(raw)) times.alt = now;
    text = appCode.stripAnsiSequences(raw);
  });
  const until = async (test, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (!test()) {
      if (exited || Date.now() > deadline) return false;
      await sleep(50);
    }
    return true;
  };

  await sleep(TYPE_AFTER_SPAWN_MS);
  child.write(`${typed.typedLine}\r`);

  let problem = null;
  let trustAnsweredAt = null;
  if (holdTrustSeconds > 0) {
    if (await until(() => /trust/i.test(text) && times.output !== null, SCREEN_TIMEOUT_MS)) {
      await sleep(holdTrustSeconds * 1000);
      trustAnsweredAt = Date.now();
      child.write('\r');
      await sleep(3000);
    } else {
      problem = 'no trust question';
    }
  } else if (!await until(() => /Ask Codex|context left|\? for shortcuts|stub-model/i.test(text), SCREEN_TIMEOUT_MS)) {
    problem = 'no composer';
  }
  let stamp = null;
  if (!problem) {
    await sleep(1500);
    child.write('hello');
    await sleep(500);
    child.write('\r');
    const deadline = Date.now() + ROLLOUT_TIMEOUT_MS;
    while (stamp === null && Date.now() < deadline) {
      stamp = stampFor(workingDirectory);
      if (stamp === null) await sleep(200);
    }
    if (stamp === null) problem = 'no rollout';
  }
  const tail = problem ? text.replace(/\s+/g, ' ').slice(-600) : undefined;
  child.write('\x03');
  await sleep(300);
  if (!exited) child.write('\x03');
  await sleep(700);
  if (!exited) child.kill();

  const since = (time) => (time === null ? null : time - spawnedAt);
  return {
    index,
    outputMs: since(times.output),
    altMs: since(times.alt),
    stampMs: since(stamp),
    trustAnsweredMs: since(trustAnsweredAt),
    stampMinusOutputMs: stamp === null || times.output === null ? null : stamp - times.output,
    stampMinusAltMs: stamp === null || times.alt === null ? null : stamp - times.alt,
    problem,
    tail,
  };
}

async function main() {
  const appCode = loadAppCode();
  const nodePtyFolder = path.dirname(require.resolve('node-pty/package.json'));
  const pty = require(nodePtyFolder);
  if (process.platform === 'win32') {
    // The app's patch (src/main/pty/spawn/conpty-console-list.ts).
    const { WindowsPtyAgent } = require(path.join(nodePtyFolder, 'lib', 'windowsPtyAgent'));
    WindowsPtyAgent.prototype._getConsoleProcessList = function consoleList() {
      return Promise.resolve(this._exitCode === undefined ? [this._innerPid] : []);
    };
  }
  fs.mkdirSync(codexHome, { recursive: true });
  const runFolder = path.join(codexHome, 'workspaces', String(Date.now()));
  const folders = [];
  for (let index = 0; index < launchCount * roundCount; index += 1) {
    const folder = path.join(runFolder, `folder-${index}`);
    fs.mkdirSync(folder, { recursive: true });
    folders.push(folder);
  }
  const model = await startStandInModel();
  writeConfig(model.address().port, folders);

  const spinners = [];
  // A hidden child has its own console on Windows, so Ctrl+C never reaches it.
  process.once('SIGINT', () => {
    for (const spinner of spinners) spinner.kill();
    process.exit(130);
  });
  for (let index = 0; index < spinnerCount; index += 1) {
    spinners.push(spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore', windowsHide: true }));
  }
  const results = [];
  try {
    for (let round = 0; round < roundCount; round += 1) {
      const running = [];
      for (let index = 0; index < launchCount; index += 1) {
        if (index > 0 && gapMs > 0) await sleep(gapMs);
        const number = round * launchCount + index;
        running.push(launch(appCode, pty, number, folders[number]));
      }
      for (const result of await Promise.all(running)) {
        results.push(result);
        console.log(JSON.stringify(result));
      }
    }
  } finally {
    for (const spinner of spinners) spinner.kill();
    model.close();
  }

  for (const [label, key] of [['stamp minus output', 'stampMinusOutputMs'], ['stamp minus alt', 'stampMinusAltMs']]) {
    const values = results.map((result) => result[key]).filter((value) => value !== null).sort((left, right) => left - right);
    if (values.length === 0) console.log(`${label}: none`);
    else console.log(`${label}: n ${values.length} min ${values[0]} median ${values[Math.floor(values.length / 2)]} max ${values[values.length - 1]} ms`);
  }
  if (outPath) fs.writeFileSync(outPath, JSON.stringify({ shell, launchCount, gapMs, roundCount, spinnerCount, holdTrustSeconds, results }, null, 2));
  process.exit(results.every((result) => result.problem === null) ? 0 : 1);
}

main().catch((error) => fail(error instanceof Error ? error.stack : String(error)));
