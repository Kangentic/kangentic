#!/usr/bin/env node
/**
 * Does this Codex still take every `-c` override Kangentic passes it?
 *
 * Codex 0.176 turns `-c` into a fixed list of keys: its help calls the flag
 * "Deprecated. Override a legacy configuration key", and a key off the list
 * stops the program. Kangentic passes its MCP server, its hooks and their trust
 * state, the task tag, the update check, the reasoning effort, the exec resume
 * sandbox and the approvals reviewer that way, so a key dropped from the list
 * would cost a session its hooks or its tools, or stop it starting.
 *
 * The probe asks the binary itself, two ways, with the overrides the real
 * command builder emits (bundled here with esbuild, never copied by hand):
 *
 * 1. The command line, which is where the list is enforced (`legacy_keys` in
 *    `codex-rs/utils/cli/src/config_override.rs`). A session's overrides go to
 *    `codex <overrides> mcp list`, the position the TUI takes them in, and an
 *    exec resume's to `codex exec resume <id> <overrides>` with an id no
 *    session has and no prompt. Both read the overrides and stop before any
 *    model call.
 * 2. `codex app-server`, with the same `initialize` and `hooks/list` exchange
 *    the hook trust read makes (`src/main/agent/adapters/codex/app-server-rpc.ts`),
 *    which shows that Codex still lists each hook exactly as passed. The
 *    app-server only warns about a key it does not know, so it cannot stand in
 *    for the first check.
 *
 * Each is repeated once with a key no Codex has, which a Codex that checks its
 * keys must refuse. No model is called and no session starts.
 *
 * Usage:
 *   node scripts/probe-codex-config-overrides.mjs --codex <path> --home <folder> [--save-hooks-list <file>]
 *
 *   --codex  A native `codex` binary, or the `bin/codex.js` of an npm install
 *            (`<prefix>/node_modules/@openai/codex/bin/codex.js`). Not a `.cmd`
 *            shim: the probe starts the program with no shell, so the TOML
 *            values arrive exactly as the builder wrote them. On Windows
 *            prefer the native binary: a run that times out kills only the
 *            node wrapper of a `bin/codex.js`, and the program it started
 *            keeps running in the scratch home until you end it.
 *   --home   The CODEX_HOME to run in. Required, and never the user's own
 *            `~/.codex`: a newer Codex may migrate what it opens. Codex refuses
 *            to set up its helper programs under the system temp folder, so
 *            pick a folder elsewhere.
 *   --save-hooks-list  Write the app-server's stdout for the session form to a
 *            file, for a test fixture. Paths and hashes in it are this
 *            machine's: replace them before committing.
 *
 * Exit code 0 when the command line took every form and the app-server listed
 * its hooks as passed, 1 otherwise. What a version does with the unknown key
 * is reported, not judged: before the list existed, Codex ignored it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectRequire = createRequire(path.join(repoRoot, 'package.json'));

const RUN_TIMEOUT_MS = 30_000;
const UNKNOWN_KEY_OVERRIDE = 'kangentic_probe_unknown_key=1';
const TASK_TAG = '3f2a9c1e-7b64-4d2a-9c11-0a1b2c3d4e5f';

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : null;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

/** The adapter's own builder and hook helpers, bundled from source. */
function loadAdapterCode(scratch) {
  const esbuild = projectRequire('esbuild');
  const result = esbuild.buildSync({
    stdin: {
      contents: [
        "export { CodexCommandBuilder } from './src/main/agent/adapters/codex/command-builder';",
        "export { codexHookDefinitions, codexHookStateOverride } from './src/main/agent/adapters/codex/hook-manager';",
      ].join('\n'),
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    define: { __KANGENTIC_DEV__: 'false' },
    external: ['electron', 'node-pty', 'koffi', 'better-sqlite3'],
    logLevel: 'silent',
  });
  const bundlePath = path.join(scratch, 'codex-adapter.cjs');
  fs.writeFileSync(bundlePath, result.outputFiles[0].text);
  return projectRequire(bundlePath);
}

/**
 * The words of a command the builder quoted for bash: bare tokens, and
 * single-quoted ones in which `'\''` is one apostrophe. Nothing else appears
 * in a builder command that has no prompt.
 */
function bashWords(command) {
  const words = [];
  let word = '';
  let inWord = false;
  let index = 0;
  while (index < command.length) {
    const character = command[index];
    if (character === "'") {
      const close = command.indexOf("'", index + 1);
      if (close < 0) throw new Error(`unterminated quote in: ${command}`);
      word += command.slice(index + 1, close);
      inWord = true;
      index = close + 1;
    } else if (character === '\\' && command[index + 1] === "'") {
      word += "'";
      index += 2;
    } else if (character === ' ') {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
      index += 1;
    } else {
      word += character;
      inWord = true;
      index += 1;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** Every value that follows a `-c` in a built command. */
function overridesOf(command) {
  const words = bashWords(command);
  return words.flatMap((word, index) => (word === '-c' && index + 1 < words.length ? [words[index + 1]] : []));
}

/** How the program at `codexPath` is started with no shell. */
function launchOf(codexPath) {
  if (/\.(cmd|bat|ps1)$/i.test(codexPath)) {
    fail('Pass the native binary or the package\'s bin/codex.js, not a shim: a shim needs a shell, which would re-quote the values.');
  }
  return /\.(c|m)?js$/i.test(codexPath)
    ? { file: process.execPath, head: [codexPath] }
    : { file: codexPath, head: [] };
}

/**
 * One `codex app-server` run with these overrides: `initialize`, then
 * `hooks/list` for the scratch folder. Resolves with what it answered, how it
 * ended and what it wrote to stderr; never rejects.
 */
function runAppServer(launch, overrides, codexHome, workingDirectory) {
  return new Promise((resolve) => {
    const args = [...launch.head, 'app-server', ...overrides.flatMap((override) => ['-c', override])];
    const child = spawn(launch.file, args, {
      cwd: workingDirectory,
      env: { ...process.env, CODEX_HOME: codexHome },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let buffered = '';
    let hooksList;
    let outcome = null;
    const finish = (how) => {
      if (outcome) return;
      outcome = how;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
    };
    const timer = setTimeout(() => finish('timed out'), RUN_TIMEOUT_MS);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.on('error', () => undefined);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      buffered += text;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message?.id === 1) {
          if (message.error) {
            finish('initialize failed');
          } else {
            send({ jsonrpc: '2.0', method: 'initialized' });
            send({ jsonrpc: '2.0', id: 2, method: 'hooks/list', params: { cwds: [workingDirectory] } });
          }
        } else if (message?.id === 2) {
          hooksList = message;
          finish(message.error ? 'hooks/list failed' : 'answered');
        }
      }
    });
    child.once('error', (error) => {
      finish(`could not start: ${error.message}`);
      resolve({ outcome, hooksList, stdout, stderr, exitCode: null });
    });
    child.once('exit', (exitCode) => {
      finish(`exited with code ${exitCode} before answering`);
      resolve({ outcome, hooksList, stdout, stderr, exitCode });
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'kangentic', title: 'Kangentic', version: '0' } } });
  });
}

/**
 * One run of the program's command line with `args`, its stdin closed at once.
 * Resolves with its output and exit code; never rejects.
 */
function runCommandLine(launch, args, codexHome, workingDirectory) {
  return new Promise((resolve) => {
    const child = spawn(launch.file, [...launch.head, ...args], {
      cwd: workingDirectory,
      env: { ...process.env, CODEX_HOME: codexHome },
      windowsHide: true,
    });
    let output = '';
    let settled = false;
    const settle = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ output, exitCode });
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(null);
    }, RUN_TIMEOUT_MS);
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.once('error', (error) => {
      output += `could not start: ${error.message}`;
      settle(null);
    });
    child.once('exit', settle);
  });
}

/**
 * The line in which Codex refuses a `-c` value, or null when it took them all: one in Codex's
 * own words for an override, clap's (`'-c, --config <key=value>'`), or an error line that names
 * one of the keys passed. The exec resume form exits non-zero whatever it took, so a refusal it
 * words some other way must still be found here or that form would read as taking every key.
 */
function overrideRefusalIn(output, overrides) {
  const keys = overrides.map((override) => override.slice(0, override.indexOf('='))).filter((key) => key.length > 0);
  return output.split(/\r?\n/).map((line) => line.trim()).find((line) =>
    /-c[/,] ?--config|unknown configuration field|invalid override|failed to parse.*override/i.test(line)
    || (/^error\b/i.test(line) && keys.some((key) => line.includes(key)))) ?? null;
}

/** The session-flags hooks a `hooks/list` answer names, and what it complained about. */
function listingOf(hooksList) {
  const listing = hooksList?.result?.data?.[0];
  const hooks = Array.isArray(listing?.hooks) ? listing.hooks.filter((hook) => hook?.source === 'sessionFlags') : [];
  return {
    hooks,
    errors: Array.isArray(listing?.errors) ? listing.errors : [],
    warnings: Array.isArray(listing?.warnings) ? listing.warnings : [],
  };
}

/** The trust entries for `definitions`, or null unless Codex lists each one once as passed. The trust read's own check. */
function trustEntries(hooksList, definitions) {
  const { hooks, errors, warnings } = listingOf(hooksList);
  if (errors.length > 0 || warnings.length > 0) return null;
  const unmatched = [...definitions];
  const entries = [];
  for (const hook of hooks) {
    const matchIndex = unmatched.findIndex((definition) => definition.command === hook.command && definition.timeoutSeconds === hook.timeoutSec);
    if (matchIndex < 0 || typeof hook.key !== 'string' || typeof hook.currentHash !== 'string') return null;
    unmatched.splice(matchIndex, 1);
    entries.push({ key: hook.key, hash: hook.currentHash });
  }
  return unmatched.length === 0 ? entries : null;
}

/** The stderr lines worth reading: Codex's own complaints, without its startup noise. */
function complaintsIn(stderr) {
  return stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => /error|unknown|invalid|deprecat|unsupported|not allowed/i.test(line));
}

async function main() {
  const codexPath = argument('codex');
  const homeArgument = argument('home');
  if (!codexPath || !homeArgument) fail('Usage: node scripts/probe-codex-config-overrides.mjs --codex <path> --home <folder> [--save-hooks-list <file>]');
  const codexHome = path.resolve(homeArgument);
  if (codexHome.toLowerCase() === path.join(os.homedir(), '.codex').toLowerCase()) {
    fail('Refusing to run in the user\'s own ~/.codex. Pass a scratch folder as --home.');
  }
  fs.mkdirSync(codexHome, { recursive: true });
  const workingDirectory = path.join(codexHome, 'probe-folder');
  fs.mkdirSync(workingDirectory, { recursive: true });
  // Before the scratch folder: `fail` exits at once, past the `finally` that removes it.
  const launch = launchOf(path.resolve(codexPath));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-codex-overrides-'));

  try {
    const { CodexCommandBuilder, codexHookDefinitions, codexHookStateOverride } = loadAdapterCode(scratch);
    const builder = new CodexCommandBuilder();
    const run = (overrides) => runAppServer(launch, overrides, codexHome, workingDirectory);
    const configFlags = (overrides) => overrides.flatMap((override) => ['-c', override]);
    /** Whether the command line takes these overrides, in the position this form passes them. */
    const commandLineTakes = async (form, overrides) => {
      const args = form.options.nonInteractive
        ? ['exec', 'resume', form.options.sessionId, ...configFlags(overrides)]
        : [...configFlags(overrides), 'mcp', 'list'];
      const { output, exitCode } = await runCommandLine(launch, args, codexHome, workingDirectory);
      const refusal = overrideRefusalIn(output, overrides);
      // `mcp list` exits 0 once it has read its config. The exec resume has no prompt and no such
      // session, so it always exits non-zero: only a refusal of an override counts against it.
      const taken = refusal === null && (form.options.nonInteractive ? exitCode !== null : exitCode === 0);
      return { taken, refusal, exitCode, lastLine: output.trim().split(/\r?\n/).at(-1) ?? '' };
    };

    // What the builder emits without hooks. A Codex whose help lists --approve-for-me is the one
    // that gets the reviewer key, so every form is built as for that Codex.
    const helpFeatures = { modelOverride: true, approveForMe: true, execApproveForMe: true };
    const base = {
      codexPath: 'codex',
      taskId: 'probe',
      cwd: workingDirectory,
      shell: 'bash',
      effort: 'low',
      taskProcessTag: TASK_TAG,
      mcpServerUrl: 'http://127.0.0.1:9/mcp/probe/probe',
      mcpServerToken: 'probe-token',
      codexHelpFeatures: helpFeatures,
    };
    const natPlace = {
      kind: 'wsl',
      distro: 'Probe',
      facts: { distro: 'Probe', homeLinux: '/home/dev', homeUnc: '\\\\wsl.localhost\\Probe\\home\\dev', uncRoot: '\\\\wsl.localhost\\Probe', interactivePath: '', env: {}, networkingMode: 'nat' },
      linuxCliPath: 'codex',
    };
    const forms = [
      { name: 'session (HTTP MCP server, ask the user)', runner: 'node', options: { ...base, permissionMode: 'default' } },
      { name: 'session in a WSL distro (stdio MCP bridge)', runner: 'wsl', options: { ...base, permissionMode: 'plan', cliTarget: natPlace, eventsOutputPath: path.join(scratch, 'session', 'events.jsonl') } },
      { name: 'exec resume (sandbox as a key)', runner: null, options: { ...base, permissionMode: 'default', nonInteractive: true, resume: true, sessionId: '00000000-0000-4000-8000-000000000000' } },
    ];

    let allLoaded = true;
    const report = [];
    for (const form of forms) {
      // The builder adds the hooks only with a trust state Codex confirmed, so they are read the way
      // the adapter reads them: once for the hashes, then passed with the state those hashes make.
      const { eventsOutputPath, ...withoutHooks } = form.options;
      if (eventsOutputPath) fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
      const builderOverrides = overridesOf(builder.buildCodexCommand({ ...withoutHooks, ...(form.runner === 'wsl' ? { eventsOutputPath } : {}) }));
      let hookOverrides = [];
      let definitions = [];
      let trustRead = null;
      if (form.runner) {
        definitions = codexHookDefinitions(form.runner, 'extended');
        hookOverrides = definitions.map((definition) => definition.override);
        trustRead = await run(hookOverrides);
        const entries = trustEntries(trustRead.hooksList, definitions);
        const stateOverride = entries ? codexHookStateOverride(entries) : null;
        if (stateOverride) hookOverrides = [...hookOverrides, stateOverride];
        else allLoaded = false;
      }
      const overrides = [...builderOverrides, ...hookOverrides];
      const loaded = await run(overrides);
      const listed = form.runner ? trustEntries(loaded.hooksList, definitions) !== null : true;
      const commandLine = await commandLineTakes(form, overrides);
      const ok = loaded.outcome === 'answered' && listed && commandLine.taken;
      if (!ok) allLoaded = false;
      report.push({
        form: form.name,
        keys: overrides.map((override) => override.slice(0, override.indexOf('='))),
        commandLine: commandLine.taken ? 'took every override' : `refused: ${commandLine.refusal ?? commandLine.lastLine}`,
        appServer: loaded.outcome,
        hooksListed: form.runner ? `${listingOf(loaded.hooksList).hooks.length} of ${definitions.length}` : 'none passed',
        hooksAsPassed: listed,
        trustRead: trustRead ? trustRead.outcome : 'not run',
        complaints: complaintsIn(loaded.stderr),
      });
      const withUnknown = [...overrides, UNKNOWN_KEY_OVERRIDE];
      const unknownOnCommandLine = await commandLineTakes(form, withUnknown);
      const unknown = { form: `${form.name}, plus a key no Codex has (${UNKNOWN_KEY_OVERRIDE})`, commandLine: unknownOnCommandLine.refusal ? `refused: ${unknownOnCommandLine.refusal}` : 'took it' };
      if (form === forms[0]) {
        const saveTo = argument('save-hooks-list');
        if (saveTo) fs.writeFileSync(path.resolve(saveTo), loaded.stdout);
        const unknownOnAppServer = await run(withUnknown);
        unknown.appServer = unknownOnAppServer.outcome;
        unknown.complaints = complaintsIn(unknownOnAppServer.stderr);
      }
      report.push(unknown);
    }

    console.log(JSON.stringify({ codex: codexPath, everyFormLoaded: allLoaded, runs: report }, null, 2));
    process.exitCode = allLoaded ? 0 : 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
