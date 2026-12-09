#!/usr/bin/env node
/**
 * Run one Codex TUI session in a real PTY and keep what it wrote.
 *
 * A measurement tool for the Codex adapter: what a version prints at exit, what
 * a hook receives, which terminal status records reach the PTY, how long an
 * exit takes. It types a scripted list of keys, writes the raw bytes to a file,
 * and prints a timeline. It is not part of the app.
 *
 * Usage:
 *   node scripts/capture-codex-pty.js --codex <path> --home <folder> [--script <file.json>]
 *        [--cwd <folder>] [--out <file>] [--seconds <n>] [-- <codex arguments>]
 *
 *   --codex    A native `codex` binary, or the `bin/codex.js` of an npm install.
 *   --home     The CODEX_HOME to run in. Required, and never the user's own
 *              `~/.codex`. With a `model` or `hooks` script the tool writes this
 *              folder's `config.toml`, and refuses one it did not write.
 *   --cwd      The folder Codex works in. Default: `<home>/workspace`.
 *   --out      Where the raw PTY bytes go. A stand-in model's requests go to
 *              `<out>.requests.jsonl` and hook payloads to `<out>.hooks.jsonl`.
 *   --seconds  How long to wait after the last key before stopping. Default 20.
 *
 * The script file, every field optional:
 *   {
 *     "model": [                          A stand-in model, so a run costs nothing. Each entry
 *       { "call": "exec_command",         answers one request of the session, in order: a tool
 *         "arguments": { "cmd": "ls" } }, call, or a line of text that ends the turn. A request
 *       { "text": "Done." }               past the list gets a plain line. Without this field
 *     ],                                  Codex talks to its configured provider.
 *     "hooks": ["PreToolUse", "Stop"],    Log what each of these hook events receives. The run
 *                                         then passes --dangerously-bypass-hook-trust.
 *     "keys": [                           Typed in order. A step waits for `waitFor` (a regular
 *       { "waitFor": "Ask Codex",         expression over the text printed since the previous
 *         "send": "hello\r" },            step, escape codes removed), then `delayMs`, then
 *       { "delayMs": 400, "send": "\u0003" }  writes `send`. A wait is bounded by `timeoutMs`
 *     ]                                   (60 s), and an `optional` step that times out is skipped.
 *     "sharedDaemon": true,               Leave the session on Codex's shared app-server daemon.
 *     "trustFolder": false,               With `model` or `hooks`, leave the working folder untrusted,
 *                                         so the run shows Codex's trust prompt. Default: trusted.
 *     "cols": 120, "rows": 30             The terminal's size. Default 120 by 30.
 *   }
 *
 * Every run passes `-c check_for_update_on_startup=false`, as every Kangentic
 * session does. A `-c` override keeps the TUI on its own embedded app-server,
 * and a run without one goes through the shared daemon: its exit prints
 * "Disconnected from this task", Ctrl+C in a turn offers "Run in background",
 * and a `codex app-server` stays running in the scratch home afterwards. Those
 * are not what a Kangentic session does, so `sharedDaemon` is for measuring the
 * daemon itself.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const CONFIG_MARKER = '# Written by scripts/capture-codex-pty.js. Safe to delete.';
const STAND_IN_MODEL = 'stub-model';
const PLAIN_REPLY = 'Stub reply from the capture model.';
const STEP_TIMEOUT_MS = 60_000;
/** OSC 7501, Codex's terminal status record: ESC ] 7501 ; <fields> then BEL or ESC \. */
const STATUS_RECORD = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

function usage(message) {
  if (message) console.error(message);
  console.error('Usage: node scripts/capture-codex-pty.js --codex <path> --home <folder> [--script <file.json>] [--cwd <folder>] [--out <file>] [--seconds <n>] [-- <codex arguments>]');
  process.exit(2);
}

function parseArguments(argv) {
  const separator = argv.indexOf('--');
  const own = separator >= 0 ? argv.slice(0, separator) : argv;
  const options = { codexArguments: separator >= 0 ? argv.slice(separator + 1) : [] };
  for (let index = 0; index < own.length; index += 2) {
    const name = own[index];
    if (!name.startsWith('--') || own[index + 1] === undefined) usage(`Unexpected argument: ${name}`);
    options[name.slice(2)] = own[index + 1];
  }
  return options;
}

/**
 * The control-code removal of `stripAnsiControlCodes` (src/shared/terminal/ansi-strip.ts), without the
 * whitespace clean-up `stripAnsiEscapes` adds after it, so `waitFor` reads what a person would.
 */
function stripAnsi(text) {
  return text
    .replace(/(?:\x1b[P\]X^_]|\x90|\x9d|\x9e|\x9f|\x98)[\s\S]*?(?:\x1b\\|\x07|\x9c)/g, '')
    .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
    .replace(/\x1b[\x20-\x7e]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

/** One request to the stand-in, answered in the Responses dialect Codex speaks. */
function standInModel(replies, requestLog) {
  let answered = 0;
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on('data', (chunk) => parts.push(chunk));
    request.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      if (request.method !== 'POST' || !request.url.split('?')[0].endsWith('/responses')) {
        const payload = JSON.stringify({ object: 'list', data: [{ id: STAND_IN_MODEL, object: 'model', created: 0, owned_by: 'stub' }] });
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        response.end(payload);
        fs.appendFileSync(requestLog, `${JSON.stringify({ method: request.method, url: request.url })}\n`);
        return;
      }
      // Only the session's own requests offer tools. Anything else Codex asks a model for (a
      // review of an approval, a title) gets the plain line and takes nothing from the list.
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      const reply = offersTools ? replies[answered] : undefined;
      if (offersTools) answered += 1;
      fs.appendFileSync(requestLog, `${JSON.stringify({ method: 'POST', url: request.url, offersTools, reply: reply ?? { text: PLAIN_REPLY }, body })}\n`);
      const item = reply && reply.call
        ? { type: 'function_call', id: `fc_capture_${answered}`, call_id: `call_capture_${answered}`, name: reply.call, arguments: JSON.stringify(reply.arguments ?? {}) }
        : { type: 'message', id: `msg_capture_${answered}`, role: 'assistant', content: [{ type: 'output_text', text: (reply && reply.text) || PLAIN_REPLY, annotations: [] }] };
      const usage = { input_tokens: 1234, input_tokens_details: { cached_tokens: 0 }, output_tokens: 56, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1290 };
      response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
      for (const event of [
        { type: 'response.created', response: { id: `resp_capture_${answered}` } },
        { type: 'response.output_item.done', item, output_index: 0 },
        { type: 'response.completed', response: { id: `resp_capture_${answered}`, usage } },
      ]) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** A TOML basic string. */
function tomlString(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The scratch home's `config.toml` for this run: the stand-in provider, the hook log, the trusted folder. */
function writeHomeConfig(codexHome, workingDirectory, script, port, hookLog) {
  const configPath = path.join(codexHome, 'config.toml');
  if (fs.existsSync(configPath) && !fs.readFileSync(configPath, 'utf8').startsWith(CONFIG_MARKER)) {
    usage(`${configPath} was not written by this tool. Pass a scratch folder as --home.`);
  }
  const lines = [CONFIG_MARKER, 'check_for_update_on_startup = false'];
  if (port !== null) lines.push(`model = ${tomlString(STAND_IN_MODEL)}`, 'model_provider = "stub"');
  if (script.trustFolder !== false) lines.push('', `[projects.${tomlString(workingDirectory)}]`, 'trust_level = "trusted"');
  if (port !== null) {
    lines.push('', '[model_providers.stub]', 'name = "stub"', `base_url = ${tomlString(`http://127.0.0.1:${port}/v1`)}`, 'wire_api = "responses"');
  }
  for (const eventName of script.hooks ?? []) {
    // `node` from PATH and forward slashes: bare tokens whichever shell Codex runs a hook in.
    const command = `node ${__filename.replace(/\\/g, '/')} --log-hook ${eventName} ${hookLog.replace(/\\/g, '/')}`;
    if (/\s/.test(__filename) || /\s/.test(hookLog)) usage('The repository path and --out must hold no spaces when the script logs hooks.');
    lines.push('', `[[hooks.${eventName}]]`, `[[hooks.${eventName}.hooks]]`, 'type = "command"', `command = ${tomlString(command)}`, 'timeout = 10');
  }
  fs.writeFileSync(configPath, `${lines.join('\n')}\n`);
}

/** The hook side of this file: append the event's stdin to the log and print nothing. */
function logHook(eventName, hookLog) {
  const parts = [];
  process.stdin.on('data', (chunk) => parts.push(chunk));
  process.stdin.on('end', () => {
    const raw = Buffer.concat(parts).toString('utf8');
    let payload = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      // Kept as text: the point is to see what arrived.
    }
    fs.appendFileSync(hookLog, `${JSON.stringify({ at: new Date().toISOString(), event: eventName, payload })}\n`);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--log-hook') {
    logHook(argv[1], argv[2]);
    return;
  }
  const options = parseArguments(argv);
  if (!options.codex || !options.home) usage();
  const codexHome = path.resolve(options.home);
  if (codexHome.toLowerCase() === path.join(os.homedir(), '.codex').toLowerCase()) usage('Refusing to run in the user\'s own ~/.codex. Pass a scratch folder as --home.');
  const workingDirectory = path.resolve(options.cwd ?? path.join(codexHome, 'workspace'));
  fs.mkdirSync(workingDirectory, { recursive: true });
  const script = options.script ? JSON.parse(fs.readFileSync(options.script, 'utf8')) : {};
  const outPath = path.resolve(options.out ?? path.join(os.tmpdir(), `codex-capture-${Date.now()}.txt`));
  const requestLog = `${outPath}.requests.jsonl`;
  const hookLog = `${outPath}.hooks.jsonl`;
  for (const file of [outPath, requestLog, hookLog]) fs.rmSync(file, { force: true });
  const settleSeconds = Number(options.seconds ?? 20);

  let pty;
  try {
    pty = require('node-pty');
  } catch (error) {
    usage(`Could not load node-pty (run from the repository root after npm install): ${error.message}`);
  }

  const model = script.model ? await standInModel(script.model, requestLog) : null;
  if (model || script.hooks) writeHomeConfig(codexHome, workingDirectory, script, model ? model.port : null, hookLog);

  const codexPath = path.resolve(options.codex);
  if (/\.(cmd|bat|ps1)$/i.test(codexPath)) usage('Pass the native binary or the package\'s bin/codex.js, not a shim.');
  const viaNode = /\.(c|m)?js$/i.test(codexPath);
  const codexArguments = [
    ...(viaNode ? [codexPath] : []),
    ...(script.hooks ? ['--dangerously-bypass-hook-trust'] : []),
    ...(script.sharedDaemon ? [] : ['-c', 'check_for_update_on_startup=false']),
    ...options.codexArguments,
  ];
  const startedAt = Date.now();
  const seconds = () => ((Date.now() - startedAt) / 1000).toFixed(2).padStart(7);
  console.log(`codex: ${viaNode ? 'node ' : ''}${codexPath}`);
  console.log(`arguments: ${JSON.stringify(options.codexArguments)}`);
  console.log(`out: ${outPath}`);

  const child = pty.spawn(viaNode ? process.execPath : codexPath, codexArguments, {
    name: 'xterm-256color',
    cols: Number(script.cols ?? 120),
    rows: Number(script.rows ?? 30),
    cwd: workingDirectory,
    env: { ...process.env, TERM: 'xterm-256color', CODEX_HOME: codexHome },
  });

  let ring = '';
  let sinceStep = '';
  let exited = null;
  const waiters = new Set();
  const out = fs.createWriteStream(outPath);
  child.onData((data) => {
    ring += data;
    sinceStep += data;
    out.write(data);
    for (const waiter of waiters) waiter();
  });
  child.onExit(({ exitCode, signal }) => {
    exited = { exitCode, signal, at: Date.now() };
    console.log(`[${seconds()}s] exited with code ${exitCode}`);
    for (const waiter of waiters) waiter();
  });

  /** Resolves once `pattern` shows in the text printed since the last step, or rejects on the bound or an exit. */
  const waitFor = (pattern, timeoutMs) => new Promise((resolve, reject) => {
    const expression = new RegExp(pattern);
    const check = () => {
      if (expression.test(stripAnsi(sinceStep))) settle(resolve);
      else if (exited) settle(() => reject(new Error(`Codex exited before printing /${pattern}/`)));
    };
    const settle = (finish) => {
      clearTimeout(timer);
      waiters.delete(check);
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new Error(`timed out waiting for /${pattern}/`))), timeoutMs ?? STEP_TIMEOUT_MS);
    waiters.add(check);
    check();
  });
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

  let failure = null;
  let lastKeyAt = null;
  try {
    for (const step of script.keys ?? []) {
      if (step.waitFor) {
        try {
          await waitFor(step.waitFor, step.timeoutMs);
        } catch (error) {
          if (!step.optional || exited) throw error;
          console.log(`[${seconds()}s] skipped: ${error.message}`);
          continue;
        }
        console.log(`[${seconds()}s] saw /${step.waitFor}/`);
      }
      if (step.delayMs) await sleep(step.delayMs);
      if (exited) break;
      if (step.send !== undefined) {
        sinceStep = '';
        child.write(step.send);
        lastKeyAt = Date.now();
        console.log(`[${seconds()}s] sent ${JSON.stringify(step.send)}`);
      }
    }
  } catch (error) {
    failure = error.message;
    console.log(`[${seconds()}s] ${failure}`);
  }

  const deadline = Date.now() + settleSeconds * 1000;
  while (!exited && Date.now() < deadline) await sleep(100);
  if (!exited) {
    console.log(`[${seconds()}s] still running after ${settleSeconds}s; stopping it`);
    child.kill();
    await sleep(1000);
  }
  await new Promise((resolve) => out.end(resolve));
  if (model) model.server.close();

  console.log('');
  console.log(`bytes: ${Buffer.byteLength(ring)}`);
  if (exited && lastKeyAt !== null) console.log(`last key to exit: ${exited.at - lastKeyAt} ms`);
  const records = [...ring.matchAll(STATUS_RECORD)].map((match) => match[1]);
  console.log(`status records (OSC 7501): ${records.length}`);
  for (const record of records) console.log(`  ${record}`);
  const tail = stripAnsi(ring.slice(-4000)).split(/\r?\n|\r/).map((line) => line.trimEnd()).filter(Boolean).slice(-12);
  console.log('last lines:');
  for (const line of tail) console.log(`  ${line}`);
  if (fs.existsSync(requestLog)) console.log(`model requests: ${fs.readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).length} (${requestLog})`);
  if (fs.existsSync(hookLog)) console.log(`hook payloads: ${fs.readFileSync(hookLog, 'utf8').split('\n').filter(Boolean).length} (${hookLog})`);
  process.exit(failure ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
