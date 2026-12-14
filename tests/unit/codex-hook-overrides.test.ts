/**
 * Codex's hooks as `-c` overrides, and the trust Codex itself confirms for them
 * (task #859, measured on codex-cli 0.154.0 and 0.163.0).
 *
 * Codex runs a session-flags hook only with a matching `hooks.state` entry, and
 * its TUI opens a blocking "Hooks need review" dialog for any hook without one.
 * So Kangentic asks the binary's `app-server` for the key and hash of its exact
 * overrides (`hook-trust.ts`) and wires nothing when the answer is not whole.
 *
 * The values travel through the user's shell inside one quoted argument, where
 * `quoteArg` turns a content `"` into `'` on Windows. The round trips at the end
 * type the built command at every shell installed here and read back what the
 * program received.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fakeBridgeSource = '';
vi.mock('../../src/main/agent/shared/bridge-utils', () => ({
  resolveBridgeScript: vi.fn(() => fakeBridgeSource),
}));

import { buildCodexHookOverrides, codexHookDefinitions, codexHookStateOverride, CODEX_EVENT_BRIDGE_COPY_NAME, type CodexHookDefinition, type CodexHookTrustEntry } from '../../src/main/agent/adapters/codex/hook-manager';
import { CodexHookTrustCheck, readCodexHookTrust, trustEntriesOf } from '../../src/main/agent/adapters/codex/hook-trust';
import { CodexCommandBuilder, type CodexCommandOptions } from '../../src/main/agent/adapters/codex/command-builder';
import type { CliChildProcess } from '../../src/main/utility-process/off-main-cli';
import { adaptCommandForShell, buildSpawnClearPrelude, quoteArg } from '../../src/main/shared/paths';
import { buildTypedLaunch } from '../../src/main/pty/spawn/typed-launch';
import { directLaunchOfBatchShim } from '../../src/main/agent/shared/npm-shim-target';
import {
  createShellArgvProbe,
  gitBashPath,
  installedPosixShells,
  installedPowerShellHosts,
  lineWithPrinterHead,
  runAsHookShell,
  typeAtCmdPrompt,
  typeAtPosixShell,
  typeAtPowerShellPrompt,
  type ShellArgvProbe,
} from './helpers/shell-argv-probe';

/** The base set: every Codex Kangentic supports lists these. */
const BASE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'PreCompact'];
/** The extended set, the default: the base set and the subagent and end hooks codex-cli 0.171.0 lists. */
const HOOK_EVENTS = [...BASE_HOOK_EVENTS, 'SubagentStart', 'SubagentStop', 'SessionEnd'];

/** Trust entries shaped like Codex 0.163.0's `hooks/list` answer on Windows. */
function reportedEntries(events: readonly string[] = HOOK_EVENTS): Array<{ key: string; hash: string }> {
  return events.map((event, index) => ({
    key: `C:\\<session-flags>\\config.toml:${event.replace(/[A-Z]/g, (letter, offset: number) => (offset ? '_' : '') + letter.toLowerCase())}:0:0`,
    hash: `sha256:${String(index).repeat(64).slice(0, 64)}`,
  }));
}

/** The command each override registers, read back out of its TOML literal. */
function commandOf(override: string): string {
  const match = /command='([^']*)'/.exec(override);
  if (!match) throw new Error(`no command in ${override}`);
  return match[1];
}

describe('buildCodexHookOverrides', () => {
  const overrides = buildCodexHookOverrides();

  it('registers one hook per Codex event Kangentic reads, with an explicit timeout', () => {
    expect(overrides.map((override) => /^hooks\.(\w+)=/.exec(override)?.[1])).toEqual(HOOK_EVENTS);
    // Codex hashes a hook with its timeout and fills 600 when absent. It clamps
    // SessionEnd's to 3 with a warning, and a warning turns every hook off.
    for (const override of overrides) {
      expect(override).toMatch(override.startsWith('hooks.SessionEnd=') ? /,timeout=3\}\]\}\]$/ : /,timeout=10\}\]\}\]$/);
    }
  });

  it('holds no double quote, so quoteArg keeps it whole on every shell', () => {
    for (const override of overrides) expect(override).not.toContain('"');
  });

  it('runs the bridge from its workspace copy with the events path from the environment, in bare tokens', () => {
    for (const override of overrides) {
      const tokens = commandOf(override).split(' ');
      expect(tokens.slice(0, 3)).toEqual(['node', `.kangentic/${CODEX_EVENT_BRIDGE_COPY_NAME}`, 'env:KANGENTIC_EVENTS_PATH']);
      for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_./:+=-]+$/);
    }
  });

  it('maps a permission prompt to a permission idle and a Stop to a plain idle', () => {
    const typeOf = (event: string): string => commandOf(overrides[HOOK_EVENTS.indexOf(event)]).split(' ')[3];
    expect(typeOf('PermissionRequest')).toBe('idle');
    expect(typeOf('Stop')).toBe('idle');
    expect(typeOf('PreToolUse')).toBe('tool_start');
    expect(typeOf('PostToolUse')).toBe('tool_end');
    const permissionDirectives = commandOf(overrides[HOOK_EVENTS.indexOf('PermissionRequest')]).split(' ').slice(4)
      .map((token) => JSON.parse(Buffer.from(token.slice(token.indexOf(':') + 1), 'base64').toString('utf8')));
    expect(permissionDirectives).toContainEqual({ value: 'permission' });
  });
});

describe('codexHookStateOverride', () => {
  it('writes each reported key and hash as a TOML literal entry', () => {
    const state = codexHookStateOverride(reportedEntries().slice(0, 1));
    expect(state).toBe(`hooks.state={'C:\\<session-flags>\\config.toml:session_start:0:0'={trusted_hash='sha256:${'0'.repeat(64)}'}}`);
  });

  it('refuses an entry it cannot write safely, and an empty answer', () => {
    expect(codexHookStateOverride([])).toBeNull();
    expect(codexHookStateOverride([{ key: "it's", hash: `sha256:${'a'.repeat(64)}` }])).toBeNull();
    expect(codexHookStateOverride([{ key: 'key', hash: 'md5:abc' }])).toBeNull();
  });

  // The key travels inside one pair of shell quotes (quoteArg), where a double
  // quote, a percent sign, a backtick and a dollar sign are each read by some
  // shell (cmd expands %NAME% even inside quotes, PowerShell reads $ and the
  // backtick inside its double quotes, and a double quote ends the quote on
  // Windows), so a key holding one must be refused rather than written.
  const VALID_HASH = `sha256:${'a'.repeat(64)}`;
  const WINDOWS_KEY_SHAPE = 'C:\\<session-flags>\\config.toml:stop:0:0';

  it.each([
    ['a double quote', '"'],
    ['a percent sign', '%'],
    ['a backtick', '`'],
    ['a dollar sign', '$'],
    ['a single quote', '\''],
    ['a carriage return', '\r'],
    ['a line feed', '\n'],
  ])('refuses a key holding %s', (_description, character) => {
    const key = `C:\\<session-flags>\\config.toml:${character}stop:0:0`;
    expect(codexHookStateOverride([{ key, hash: VALID_HASH }])).toBeNull();
    // The same key without the character is accepted, so the refusal is the character's.
    expect(codexHookStateOverride([{ key: key.replace(character, ''), hash: VALID_HASH }])).not.toBeNull();
  });

  it('refuses the whole answer when one entry of several holds an unsafe key', () => {
    const entries = [
      { key: WINDOWS_KEY_SHAPE, hash: VALID_HASH },
      { key: 'C:\\<session-flags>\\config.toml:%PATH%:0:0', hash: VALID_HASH },
    ];
    expect(codexHookStateOverride(entries)).toBeNull();
  });

  it('still accepts the key shape Codex reports on Windows', () => {
    expect(codexHookStateOverride([{ key: WINDOWS_KEY_SHAPE, hash: VALID_HASH }]))
      .toBe(`hooks.state={'${WINDOWS_KEY_SHAPE}'={trusted_hash='${VALID_HASH}'}}`);
  });
});

describe('trustEntriesOf', () => {
  const definitions = codexHookDefinitions().slice(0, 2);
  const listing = (hooks: unknown[], extra: Record<string, unknown> = {}): unknown => ({ data: [{ cwd: 'x', hooks, warnings: [], errors: [], ...extra }] });
  const sessionFlagHook = (key: string, command: string, timeoutSec = 10): Record<string, unknown> =>
    ({ key, source: 'sessionFlags', command, timeoutSec, currentHash: `sha256:${'b'.repeat(64)}` });

  it('takes the session-flags hooks when each is listed with the command and timeout passed', () => {
    const result = listing([
      sessionFlagHook('k2', definitions[1].command),
      sessionFlagHook('k1', definitions[0].command),
      { key: 'user', source: 'user', command: 'node user-hook.js', timeoutSec: 10, currentHash: 'sha256:x' },
    ]);
    expect(trustEntriesOf(result, definitions)).toEqual([
      { key: 'k2', hash: `sha256:${'b'.repeat(64)}` },
      { key: 'k1', hash: `sha256:${'b'.repeat(64)}` },
    ]);
  });

  it('answers null when the read delivered a command Kangentic did not pass, so Codex hashed other text', () => {
    // A session's command reaches Codex through the user's shell and the read's
    // through spawnCli; a difference between the two must never become a hash
    // the session's own hooks do not match.
    const altered = listing([sessionFlagHook('k1', definitions[0].command), sessionFlagHook('k2', `${definitions[1].command} `)]);
    expect(trustEntriesOf(altered, definitions)).toBeNull();
    const clamped = listing([sessionFlagHook('k1', definitions[0].command), sessionFlagHook('k2', definitions[1].command, 3)]);
    expect(trustEntriesOf(clamped, definitions)).toBeNull();
  });

  it('answers null for a missing hook, an error, or a warning such as a clamped timeout', () => {
    expect(trustEntriesOf(listing([sessionFlagHook('k1', definitions[0].command)]), definitions)).toBeNull();
    const both = [sessionFlagHook('k1', definitions[0].command), sessionFlagHook('k2', definitions[1].command)];
    expect(trustEntriesOf(listing(both, { errors: ['bad'] }), definitions)).toBeNull();
    expect(trustEntriesOf(listing(both, { warnings: ['clamping SessionEnd hook timeout to 3s'] }), definitions)).toBeNull();
    expect(trustEntriesOf({ data: [] }, definitions)).toBeNull();
  });
});

/** The `{ id, result }` message tests/fixtures/codex-hooks/codex-0.171.0-hooks-list.json holds. */
interface CapturedHooksListMessage {
  id: number;
  result: { data: Array<{ hooks: Array<{ key: string; currentHash: string }> }> };
}

// The fixture is a real `hooks/list` answer from codex-cli 0.171.0, captured for
// exactly Kangentic's overrides. If this block fails because the commands no
// longer match, the hook commands changed since the capture: capture the answer
// again for the new commands rather than editing the fixture. The five hooks
// whose commands did not change since the 0.163.0 capture kept their hashes.
describe('trustEntriesOf over the hooks/list answer captured from codex-cli 0.171.0', () => {
  const captured = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-hooks', 'codex-0.171.0-hooks-list.json'), 'utf-8'),
  ) as CapturedHooksListMessage;
  const capturedHooks = captured.result.data[0].hooks;

  it('lists all ten hooks with the key and hash Codex computed for the commands Kangentic passes', () => {
    const entries = trustEntriesOf(captured.result, codexHookDefinitions());
    expect(entries).not.toBeNull();
    expect(entries).toHaveLength(HOOK_EVENTS.length);
    expect(entries).toEqual(capturedHooks.map((hook) => ({ key: hook.key, hash: hook.currentHash })));
    expect(entries).toContainEqual({
      key: 'C:\\<session-flags>\\config.toml:stop:0:0',
      hash: 'sha256:e7b4a1e3637239c79c80f82358f3c79be22171341e735bb80d58e6b30c70c168',
    });
  });

  it('turns the captured entries into a hooks.state override that trusts every one of them', () => {
    const entries = trustEntriesOf(captured.result, codexHookDefinitions());
    const state = codexHookStateOverride(entries ?? []);
    expect(state).not.toBeNull();
    expect(state!.startsWith('hooks.state={')).toBe(true);
    for (const hook of capturedHooks) {
      expect(state).toContain(`'${hook.key}'={trusted_hash='${hook.currentHash}'}`);
    }
  });
});

// Codex 0.176 checks every `-c` key against a fixed list. This is the answer its
// alpha gave `scripts/probe-codex-config-overrides.mjs` for the whole session
// override set, hooks and trust state included, so a build that stopped listing
// a hook as passed, or renamed a field the read matches on, fails here.
describe('trustEntriesOf over the hooks/list answer captured from codex-cli 0.176.0-alpha.30', () => {
  const captured = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-hooks', 'codex-0.176.0-alpha.30-hooks-list.json'), 'utf-8'),
  ) as CapturedHooksListMessage;

  it('accounts for every hook Kangentic passes, under the key and hash the alpha reported', () => {
    const entries = trustEntriesOf(captured.result, codexHookDefinitions());
    expect(entries).toHaveLength(HOOK_EVENTS.length);
    expect(entries).toEqual(captured.result.data[0].hooks.map((hook) => ({ key: hook.key, hash: hook.currentHash })));
  });
});

/** A child that speaks app-server's side of the conversation from a script. */
function scriptedAppServer(answer: (method: string) => unknown): { child: CliChildProcess; written: string[]; argv: string[]; environment: Record<string, string> } {
  const stdout = Object.assign(new EventEmitter(), { resume: () => undefined });
  const stderr = Object.assign(new EventEmitter(), { resume: () => undefined });
  const written: string[] = [];
  const stdin = Object.assign(new EventEmitter(), {
    write: (chunk: string) => {
      written.push(chunk);
      const message = JSON.parse(chunk) as { id?: number; method: string };
      if (message.id === undefined) return true;
      const result = answer(message.method);
      if (result !== undefined) setImmediate(() => stdout.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, result })}\n`)));
      return true;
    },
    end: () => undefined,
  });
  // stopTree is what stopCli calls on a process running elsewhere (the pty host),
  // so a read's stop never reaches stopChildTree on this pid-less fake.
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdout, stderr, stdin, kill: () => true, stopTree: () => undefined }) as unknown as CliChildProcess;
  return { child, written, argv: [], environment: {} };
}

describe('readCodexHookTrust', () => {
  /**
   * Every scratch folder a read made, removed after the test whatever it asserted.
   * A fake app-server never exits on its own, so the read's own removal waits for
   * an exit that does not come.
   */
  const scratchFolders: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const folder of scratchFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
  });

  /** A spawn that hands back `child` and records the scratch folder the read made for it. */
  function spawnReturning(child: CliChildProcess): NonNullable<Parameters<typeof readCodexHookTrust>[2]> {
    return (_cliPath, _args, workingDirectory) => {
      scratchFolders.push(path.dirname(workingDirectory));
      return child;
    };
  }

  /** hooks/list answered whole, so the read resolves with every entry. */
  function wholeAnswerServer(): ReturnType<typeof scriptedAppServer> {
    const definitions = codexHookDefinitions();
    return scriptedAppServer((method) => (method === 'initialize'
      ? {}
      : {
        data: [{
          hooks: reportedEntries().map((entry, index) => ({
            key: entry.key, source: 'sessionFlags', command: definitions[index].command, timeoutSec: definitions[index].timeoutSeconds, currentHash: entry.hash,
          })),
          warnings: [],
          errors: [],
        }],
      }));
  }

  it('asks app-server for the overrides in a scratch home and returns what hooks/list reported', async () => {
    const definitions = codexHookDefinitions();
    const overrides = definitions.map((definition) => definition.override);
    const server = wholeAnswerServer();
    let spawnedArgs: string[] = [];
    let spawnedEnvironment: Record<string, string> | undefined;
    const entries = await readCodexHookTrust('codex', definitions, (_cliPath, args, workingDirectory, environment) => {
      scratchFolders.push(path.dirname(workingDirectory));
      spawnedArgs = args;
      spawnedEnvironment = environment;
      return server.child;
    });
    expect(entries).toEqual(reportedEntries());
    expect(spawnedArgs[0]).toBe('app-server');
    expect(spawnedArgs.filter((arg) => arg !== '-c').slice(1)).toEqual(overrides);
    expect(spawnedEnvironment?.CODEX_HOME).toContain('kangentic-codex-hooks-');
    expect(server.written.map((line) => (JSON.parse(line) as { method: string }).method)).toEqual(['initialize', 'initialized', 'hooks/list']);
  });

  it.each([[{ code: -32600, message: 'unsupported' }], [null]])('rejects when the hooks/list error field is %j', async (error) => {
    const server = scriptedAppServer((method) => {
      if (method === 'initialize') return {};
      server.child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: 2, error })}\n`));
      return undefined;
    });
    await expect(readCodexHookTrust('codex', codexHookDefinitions().slice(0, 1), spawnReturning(server.child)))
      .rejects.toThrow('hooks/list failed');
  });

  it('rejects when app-server exits without answering, so the check can read again later', async () => {
    const server = scriptedAppServer(() => undefined);
    const pending = readCodexHookTrust('codex', codexHookDefinitions().slice(0, 1), spawnReturning(server.child));
    setImmediate(() => server.child.emit('exit', 1, null));
    await expect(pending).rejects.toThrow(/exited before answering/);
  });

  it('survives an EPIPE on the app-server stdin, and rejects once the app-server exits', async () => {
    const server = scriptedAppServer(() => undefined);
    const stdin = server.child.stdin;
    const escaped: unknown[] = [];
    // The child has exited by the time the read stops it, so the scratch folder goes at once.
    Object.assign(server.child, { exitCode: 1 });
    stdin.write = (): boolean => {
      // Node emits a stream's error on a later tick, outside the write call. A
      // read with no 'error' listener on stdin therefore dies with an uncaught
      // exception, which is what an EventEmitter's throw from emit('error')
      // stands for here: it is caught and recorded instead of failing the run.
      setImmediate(() => {
        try {
          stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        } catch (thrown) {
          escaped.push(thrown);
        }
        server.child.emit('exit', 1, null);
      });
      return true;
    };
    await expect(readCodexHookTrust('codex', codexHookDefinitions().slice(0, 1), spawnReturning(server.child)))
      .rejects.toThrow(/exited before answering/);
    expect(escaped).toEqual([]);
  });

  it('keeps the scratch folder while the stopped app-server is still running, and removes it once it exits', async () => {
    const server = wholeAnswerServer();
    const entries = await readCodexHookTrust('codex', codexHookDefinitions(), spawnReturning(server.child));
    expect(entries).toEqual(reportedEntries());
    const scratch = scratchFolders[0];
    expect(path.basename(scratch)).toMatch(/^kangentic-codex-hooks-/);
    // The answer is in and the child was told to stop, but it has not exited: on
    // Windows a folder a live process works in cannot be removed.
    expect(fs.existsSync(scratch)).toBe(true);
    server.child.emit('exit', 0, null);
    await expect.poll(() => fs.existsSync(scratch), { timeout: 2000 }).toBe(false);
  });

  it('removes the scratch folder after the fallback wait when the stopped app-server never exits', async () => {
    // Only the timers the read arms are faked; the scripted server answers on setImmediate.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = wholeAnswerServer();
    await readCodexHookTrust('codex', codexHookDefinitions(), spawnReturning(server.child));
    const scratch = scratchFolders[0];
    expect(fs.existsSync(scratch)).toBe(true);
    vi.advanceTimersByTime(9_999);
    expect(fs.existsSync(scratch)).toBe(true);
    vi.advanceTimersByTime(1);
    // The removal runs off main's thread, so it lands after the timer fires.
    vi.useRealTimers();
    await expect.poll(() => fs.existsSync(scratch), { timeout: 2000 }).toBe(false);
  });
});

describe('CodexHookTrustCheck', () => {
  it('confirms once per binary file, waits in settle, and reads again after an in-place update', async () => {
    let stamp = 'v1';
    const read = vi.fn(async () => reportedEntries());
    const check = new CodexHookTrustCheck(read, () => stamp);
    expect(check.stateOverrideFor('codex')).toBeNull();
    check.start('codex');
    check.start('codex');
    await check.settle(1000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(check.stateOverrideFor('codex')).toMatch(/^hooks\.state=\{/);
    stamp = 'v2';
    // Until the new file is read, its sessions go without hooks.
    expect(check.stateOverrideFor('codex')).toBeNull();
    check.start('codex');
    await check.settle(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(check.stateOverrideFor('codex')).not.toBeNull();
  });

  it('leaves the binary unconfirmed when the read fails or answers nothing', async () => {
    const check = new CodexHookTrustCheck(async () => null, () => 'stamp');
    check.start('codex');
    await check.settle(1000);
    expect(check.stateOverrideFor('codex')).toBeNull();
    const failing = new CodexHookTrustCheck(async () => { throw new Error('boom'); }, () => 'stamp');
    failing.start('codex');
    await failing.settle(1000);
    expect(failing.stateOverrideFor('codex')).toBeNull();
  });

  it('answers for an npm shim\'s sibling, which a spawn launches in place of the detected .cmd', async () => {
    const check = new CodexHookTrustCheck(async () => reportedEntries(), () => 'stamp');
    check.start('C:\\npm\\codex.cmd');
    await check.settle(1000);
    // resolveShimLaunch hands buildCommand the PowerShell or Git Bash sibling.
    expect(check.stateOverrideFor('C:\\npm\\codex.ps1')).not.toBeNull();
    expect(check.stateOverrideFor('C:\\npm\\codex')).not.toBeNull();
    expect(check.stateOverrideFor('C:\\other\\codex.ps1')).toBeNull();
  });

  // The trust read is all-or-nothing, and a Codex older than the subagent hooks
  // may not list them: it must keep the base seven rather than lose every hook.
  describe('the extended set and its fallback', () => {
    /** A Codex that confirms only the sets `confirms` names, and fails or answers nothing for the rest. */
    function codexConfirming(confirms: { extended: boolean; base: boolean }, otherwise: 'null' | 'throws' = 'null') {
      return vi.fn(async (_codexPath: string, definitions: readonly CodexHookDefinition[]): Promise<CodexHookTrustEntry[] | null> => {
        const extended = definitions.length === HOOK_EVENTS.length;
        if (extended ? confirms.extended : confirms.base) return reportedEntries(extended ? HOOK_EVENTS : BASE_HOOK_EVENTS);
        if (otherwise === 'throws') throw new Error('app-server exited before answering');
        return null;
      });
    }

    it('runs the extended hooks when Codex confirms them, reading once', async () => {
      const read = codexConfirming({ extended: true, base: true });
      const check = new CodexHookTrustCheck(read, () => 'stamp');
      check.start('codex');
      await check.settle(1000);
      expect(read).toHaveBeenCalledTimes(1);
      expect(check.hookSetFor('codex')).toBe('extended');
      expect(check.stateOverrideFor('codex')).toContain('subagent_start');
    });

    it.each([
      ['answers without them', 'null'],
      ['fails to run with them', 'throws'],
    ] as const)('falls back to the base hooks when Codex %s', async (_description, otherwise) => {
      const read = codexConfirming({ extended: false, base: true }, otherwise);
      const check = new CodexHookTrustCheck(read, () => 'stamp');
      check.start('codex');
      await check.settle(1000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(check.hookSetFor('codex')).toBe('base');
      const state = check.stateOverrideFor('codex');
      expect(state).not.toBeNull();
      expect(state).not.toContain('subagent_start');
    });
  });

  describe('a read that failed to run', () => {
    // Five minutes, as FAILED_READ_RETRY_MS in hook-trust.ts. One slow cold start
    // must not leave hooks off for the whole run, and a broken Codex must not be
    // launched on every detect.
    const RETRY_AFTER_MS = 5 * 60_000;

    /**
     * A check whose read attempts take their outcome from `outcomes` in order, on a clock the test
     * moves. An attempt is the extended read, and the base read a failed one falls back to shares
     * its outcome, so `read` counts attempts (`attempts`), not calls.
     */
    function checkWithClock(outcomes: Array<'fails' | 'confirms'>): { check: CodexHookTrustCheck; read: ReturnType<typeof vi.fn>; advance: (milliseconds: number) => void } {
      let clock = 1_000_000;
      let current: 'fails' | 'confirms' | undefined;
      const read = vi.fn((_codexPath: string, definitions: readonly CodexHookDefinition[]): Promise<CodexHookTrustEntry[] | null> => {
        if (definitions.length === HOOK_EVENTS.length) current = outcomes.shift();
        return current === 'confirms' ? Promise.resolve(reportedEntries(definitions.length === HOOK_EVENTS.length ? HOOK_EVENTS : BASE_HOOK_EVENTS)) : Promise.reject(new Error('timed out'));
      });
      const check = new CodexHookTrustCheck(read, () => 'stamp', () => clock);
      return { check, read, advance: (milliseconds) => { clock += milliseconds; } };
    }

    /** Read attempts made: each begins with a read of the extended set. */
    const attempts = (read: { mock: { calls: unknown[][] } }): number =>
      read.mock.calls.filter((call) => (call[1] as readonly CodexHookDefinition[]).length === HOOK_EVENTS.length).length;

    it('is read again by a later start only once five minutes have passed, and a good second read confirms', async () => {
      const { check, read, advance } = checkWithClock(['fails', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      expect(attempts(read)).toBe(1);
      expect(check.stateOverrideFor('codex')).toBeNull();

      advance(RETRY_AFTER_MS - 1);
      check.start('codex');
      expect(attempts(read)).toBe(1);

      advance(1);
      check.start('codex');
      await check.settle(1000);
      expect(attempts(read)).toBe(2);
      expect(check.stateOverrideFor('codex')).toMatch(/^hooks\.state=\{/);
    });

    it('waits another five minutes after a second failure', async () => {
      const { check, read, advance } = checkWithClock(['fails', 'fails', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      advance(RETRY_AFTER_MS);
      check.start('codex');
      await check.settle(1000);
      expect(attempts(read)).toBe(2);

      advance(RETRY_AFTER_MS - 1);
      check.start('codex');
      expect(attempts(read)).toBe(2);

      advance(1);
      check.start('codex');
      await check.settle(1000);
      expect(attempts(read)).toBe(3);
      expect(check.stateOverrideFor('codex')).not.toBeNull();
    });

    it.each([
      ['an unconfirmed answer', null],
      ['a confirmed answer', reportedEntries()],
    ])('is not read again after %s, however much time passes', async (_description, answer) => {
      let clock = 0;
      const read = vi.fn(async (): Promise<CodexHookTrustEntry[] | null> => answer);
      const check = new CodexHookTrustCheck(read, () => 'stamp', () => clock);
      check.start('codex');
      await check.settle(1000);
      clock += 24 * 60 * 60_000;
      check.start('codex');
      await check.settle(1000);
      expect(attempts(read)).toBe(1);
    });
  });

  describe('the extended set retried after its read failed to run', () => {
    const RETRY_AFTER_MS = 5 * 60_000;
    const isExtended = (definitions: readonly CodexHookDefinition[]): boolean => definitions.length === HOOK_EVENTS.length;

    /** A Codex whose extended read follows `extendedOutcomes` in order; its base read always confirms. */
    function checkWithExtendedOutcomes(extendedOutcomes: Array<'throws' | 'confirms' | 'null' | 'hangs'>) {
      let clock = 1_000_000;
      const releaseHeld: Array<() => void> = [];
      const read = vi.fn((_codexPath: string, definitions: readonly CodexHookDefinition[]): Promise<CodexHookTrustEntry[] | null> => {
        if (!isExtended(definitions)) return Promise.resolve(reportedEntries(BASE_HOOK_EVENTS));
        const outcome = extendedOutcomes.shift();
        if (outcome === 'confirms') return Promise.resolve(reportedEntries(HOOK_EVENTS));
        if (outcome === 'null') return Promise.resolve(null);
        if (outcome === 'hangs') {
          return new Promise((resolve) => { releaseHeld.push(() => resolve(reportedEntries(HOOK_EVENTS))); });
        }
        return Promise.reject(new Error('timed out'));
      });
      const check = new CodexHookTrustCheck(read, () => 'stamp', () => clock);
      return { check, read, releaseHeld, advance: (milliseconds: number) => { clock += milliseconds; } };
    }

    const extendedReads = (read: { mock: { calls: unknown[][] } }): number =>
      read.mock.calls.filter((call) => isExtended(call[1] as readonly CodexHookDefinition[])).length;
    const baseReads = (read: { mock: { calls: unknown[][] } }): number =>
      read.mock.calls.filter((call) => !isExtended(call[1] as readonly CodexHookDefinition[])).length;

    it('reads nothing before five minutes pass', async () => {
      const { check, read, advance } = checkWithExtendedOutcomes(['throws', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      expect(check.hookSetFor('codex')).toBe('base');
      advance(RETRY_AFTER_MS - 1);
      check.start('codex');
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads only the extended set after five minutes, and switches to it once Codex confirms', async () => {
      const { check, read, advance } = checkWithExtendedOutcomes(['throws', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      expect(check.stateOverrideFor('codex')).not.toContain('subagent_start');
      advance(RETRY_AFTER_MS);
      check.start('codex');
      await expect.poll(() => check.hookSetFor('codex')).toBe('extended');
      expect(check.stateOverrideFor('codex')).toContain('subagent_start');
      expect(extendedReads(read)).toBe(2);
      expect(baseReads(read)).toBe(1);
    });

    it('keeps the confirmed base override in place while the retry is in flight', async () => {
      const { check, releaseHeld, advance } = checkWithExtendedOutcomes(['throws', 'hangs']);
      check.start('codex');
      await check.settle(1000);
      const baseOverride = check.stateOverrideFor('codex');
      expect(baseOverride).not.toBeNull();
      advance(RETRY_AFTER_MS);
      check.start('codex');
      expect(check.hookSetFor('codex')).toBe('base');
      expect(check.stateOverrideFor('codex')).toBe(baseOverride);
      releaseHeld[0]();
      await expect.poll(() => check.hookSetFor('codex')).toBe('extended');
    });

    it('keeps base and waits another five minutes when the retry throws', async () => {
      const { check, read, advance } = checkWithExtendedOutcomes(['throws', 'throws', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      advance(RETRY_AFTER_MS);
      check.start('codex');
      await expect.poll(() => extendedReads(read)).toBe(2);
      // Let the rejection land before the clock is read for the next wait.
      await new Promise((resolve) => setImmediate(resolve));
      expect(check.hookSetFor('codex')).toBe('base');
      expect(check.stateOverrideFor('codex')).not.toBeNull();

      advance(RETRY_AFTER_MS - 1);
      check.start('codex');
      expect(extendedReads(read)).toBe(2);

      advance(1);
      check.start('codex');
      await expect.poll(() => check.hookSetFor('codex')).toBe('extended');
      expect(extendedReads(read)).toBe(3);
    });

    it('never retries an extended read Codex answered without', async () => {
      const { check, read, advance } = checkWithExtendedOutcomes(['null', 'confirms']);
      check.start('codex');
      await check.settle(1000);
      expect(check.hookSetFor('codex')).toBe('base');
      advance(24 * 60 * 60_000);
      check.start('codex');
      await new Promise((resolve) => setImmediate(resolve));
      expect(extendedReads(read)).toBe(1);
      expect(check.hookSetFor('codex')).toBe('base');
    });
  });

  describe('a Codex on an SSH host', () => {
    const place = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [] } as const;

    function hostCheck(confirms: { extended: boolean; base: boolean }) {
      const readOnHost = vi.fn(async (_place: unknown, definitions: readonly CodexHookDefinition[]): Promise<CodexHookTrustEntry[] | null> => {
        const extended = definitions.length === HOOK_EVENTS.length;
        if (extended ? confirms.extended : confirms.base) return reportedEntries(extended ? HOOK_EVENTS : BASE_HOOK_EVENTS);
        return null;
      });
      const check = new CodexHookTrustCheck(vi.fn(), () => 'stamp', Date.now, readOnHost);
      return { check, readOnHost };
    }

    it('runs the extended set when the host confirms it', async () => {
      const { check } = hostCheck({ extended: true, base: true });
      check.startOnHost(place, '0.171.0');
      await check.settle(1000);
      expect(check.hookSetForHost('host-1')).toBe('extended');
      expect(check.stateOverrideForHost('host-1')).toContain('subagent_start');
    });

    it('falls back to the base set when the host answers without the extended one', async () => {
      const { check, readOnHost } = hostCheck({ extended: false, base: true });
      check.startOnHost(place, '0.163.0');
      await check.settle(1000);
      expect(readOnHost).toHaveBeenCalledTimes(2);
      expect(check.hookSetForHost('host-1')).toBe('base');
      expect(check.stateOverrideForHost('host-1')).not.toContain('subagent_start');
    });

    it('answers base for a host it never read', () => {
      const { check } = hostCheck({ extended: true, base: true });
      expect(check.hookSetForHost('unknown-host')).toBe('base');
    });

    it('hands the host reads the WSL runner definitions, for both sets', async () => {
      const { check, readOnHost } = hostCheck({ extended: false, base: true });
      check.startOnHost(place, '0.163.0');
      await check.settle(1000);
      const lengths = readOnHost.mock.calls.map((call) => call[1].length);
      expect(lengths).toEqual([HOOK_EVENTS.length, BASE_HOOK_EVENTS.length]);
      for (const call of readOnHost.mock.calls) {
        expect(call[1].length).toBeGreaterThan(0);
        for (const definition of call[1]) expect(definition.command.startsWith('sh .kangentic/')).toBe(true);
      }
    });
  });

  it('hands both the extended and the base read of a WSL Codex the WSL runner definitions', async () => {
    const wslTarget = {
      target: {
        kind: 'wsl',
        distro: 'Ubuntu',
        linuxCliPath: '/usr/bin/codex',
        facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '//wsl.localhost/Ubuntu/home/dev', uncRoot: '//wsl.localhost/Ubuntu', interactivePath: '', env: {}, networkingMode: 'unknown' },
      },
      version: '0.163.0',
    } as const;
    const read = vi.fn(async (_codexPath: string, _definitions: readonly CodexHookDefinition[], _target: unknown): Promise<CodexHookTrustEntry[] | null> => null);
    const check = new CodexHookTrustCheck(async (codexPath, definitions, target) => {
      const extended = definitions.length === HOOK_EVENTS.length;
      read(codexPath, definitions, target);
      if (!extended) return reportedEntries(BASE_HOOK_EVENTS);
      throw new Error('timed out');
    }, () => 'stamp');
    check.start('codex', wslTarget);
    await check.settle(1000);
    expect(read).toHaveBeenCalledTimes(2);
    for (const call of read.mock.calls) {
      expect(call[1].every((definition) => definition.command.startsWith('sh .kangentic/'))).toBe(true);
      expect(call[2]).toBe(wslTarget.target);
    }
    expect(read.mock.calls[0][1]).toHaveLength(HOOK_EVENTS.length);
    expect(read.mock.calls[1][1]).toHaveLength(BASE_HOOK_EVENTS.length);
  });

  it('stops waiting at the bound', async () => {
    const check = new CodexHookTrustCheck(() => new Promise(() => undefined), () => 'stamp');
    check.start('codex');
    const startedAt = Date.now();
    await check.settle(50);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(check.stateOverrideFor('codex')).toBeNull();
  });

  // Sentry DESKTOP-4C: the launch report's `hook_trust` says why a spawn had no override.
  describe('trustStateFor, the reason behind stateOverrideFor', () => {
    it('reads unread with no read started, and while the read is still running past the bound', async () => {
      const check = new CodexHookTrustCheck(() => new Promise(() => undefined), () => 'stamp');
      expect(check.trustStateFor('codex')).toBe('unread');
      check.start('codex');
      await check.settle(10);
      expect(check.trustStateFor('codex')).toBe('unread');
    });

    it('reads confirmed, and stale once the binary file changed since the read', async () => {
      let stamp = 'v1';
      const check = new CodexHookTrustCheck(async () => reportedEntries(), () => stamp);
      check.start('codex');
      await check.settle(1000);
      expect(check.trustStateFor('codex')).toBe('confirmed');
      stamp = 'v2';
      expect(check.trustStateFor('codex')).toBe('stale');
      expect(check.stateOverrideFor('codex')).toBeNull();
    });

    it('tells an answer without the hooks from a read that failed to run', async () => {
      const answered = new CodexHookTrustCheck(async () => null, () => 'stamp');
      answered.start('codex');
      await answered.settle(1000);
      expect(answered.trustStateFor('codex')).toBe('not_confirmed');
      const failing = new CodexHookTrustCheck(async () => { throw new Error('boom'); }, () => 'stamp');
      failing.start('codex');
      await failing.settle(1000);
      expect(failing.trustStateFor('codex')).toBe('read_failed');
    });

    it('answers for a host by its own read', async () => {
      const place = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [] } as const;
      const check = new CodexHookTrustCheck(vi.fn(), () => 'stamp', Date.now, async () => null);
      expect(check.trustStateForHost('host-1')).toBe('unread');
      check.startOnHost(place, '0.175.0');
      await check.settle(1000);
      expect(check.trustStateForHost('host-1')).toBe('not_confirmed');
      expect(check.stateOverrideForHost('host-1')).toBeNull();
    });
  });
});

describe('CodexCommandBuilder hook wiring', () => {
  let scratch: string;
  const state = codexHookStateOverride(reportedEntries());

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hook-wiring-'));
    fakeBridgeSource = path.join(scratch, 'event-bridge-source.js');
    fs.writeFileSync(fakeBridgeSource, '// bridge');
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function options(overrides: Partial<CodexCommandOptions>): CodexCommandOptions {
    const cwd = path.join(scratch, 'worktree');
    fs.mkdirSync(cwd, { recursive: true });
    return {
      codexPath: 'codex',
      taskId: 'task-1',
      cwd,
      permissionMode: 'acceptEdits',
      eventsOutputPath: path.join(scratch, 'sessions', 's1', 'events.jsonl'),
      shell: 'bash',
      ...overrides,
    };
  }

  // A hook registered without its trust entry opens Codex's blocking "Hooks need
  // review" dialog, so the session registers the set the trust read confirmed.
  it('registers exactly the confirmed set: the base seven unless the extended set is named', () => {
    const build = (codexHookSet?: 'extended' | 'base'): string => new CodexCommandBuilder().buildCodexCommand(options({ codexHookStateOverride: state, codexHookSet }));
    for (const hookSet of [undefined, 'base'] as const) {
      const command = build(hookSet);
      for (const event of BASE_HOOK_EVENTS) expect(command, `${hookSet} ${event}`).toContain(`hooks.${event}=`);
      expect(command).not.toContain('hooks.SubagentStart=');
    }
    expect(build('extended')).toContain('hooks.SubagentStart=');
    expect(build('extended')).toContain('hooks.SubagentStop=');
  });

  it('wires no hooks without a confirmed trust state, so the TUI cannot stop at the review dialog', () => {
    const command = new CodexCommandBuilder().buildCodexCommand(options({ codexHookStateOverride: null }));
    expect(command).not.toContain('hooks.');
    expect(fs.existsSync(path.join(options({}).cwd, '.kangentic', CODEX_EVENT_BRIDGE_COPY_NAME))).toBe(false);
  });

  // A hook command names the workspace copy of the bridge, so a command built
  // without the copy would fail every hook. The session runs without hooks
  // instead, on the PTY tracker, and the spawn does not fail.
  const COPY_FAILURES: Array<[description: string, breakCopy: (workspace: string) => void]> = [
    ['the bridge source cannot be read', () => { fakeBridgeSource = path.join(scratch, 'no-such-bridge.js'); }],
    ['the workspace .kangentic path is a file', (workspace) => { fs.writeFileSync(path.join(workspace, '.kangentic'), 'not a folder'); }],
  ];

  it.each(COPY_FAILURES)('builds the command without hooks, and does not throw, when %s', (_description, breakCopy) => {
    const builtOptions = options({ codexHookStateOverride: state, codexHookSet: 'extended' });
    breakCopy(builtOptions.cwd);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let command = '';
      expect(() => { command = new CodexCommandBuilder().buildCodexCommand(builtOptions); }).not.toThrow();
      expect(command).not.toContain('hooks.');
      // The rest of the command is still built, so an empty string cannot pass.
      expect(command).toContain('check_for_update_on_startup=false');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not copy the event bridge'), expect.any(Error));
    } finally {
      warn.mockRestore();
    }
  });

  it('wires every hook and the trust state, and copies the bridge into the workspace', () => {
    const builtOptions = options({ codexHookStateOverride: state, codexHookSet: 'extended' });
    const command = new CodexCommandBuilder().buildCodexCommand(builtOptions);
    for (const override of [...buildCodexHookOverrides(), state!]) expect(command).toContain(quoteArg(override, 'bash'));
    expect(fs.readFileSync(path.join(builtOptions.cwd, '.kangentic', CODEX_EVENT_BRIDGE_COPY_NAME), 'utf8')).toBe('// bridge');
  });

  // Codex runs PermissionRequest before its reviewer decides, with the payload
  // an ask-the-user session sends, so under --approve-for-me the hook would put
  // the card on an approval wait nobody is asked to answer.
  describe('the approval hook of a session Codex\'s reviewer answers', () => {
    const reviewer = { modelOverride: true, approveForMe: true, execApproveForMe: true };
    const approvalHook = buildCodexHookOverrides().find((override) => override.startsWith('hooks.PermissionRequest='))!;
    const commandFor = (overrides: Partial<Parameters<CodexCommandBuilder['buildCodexCommand']>[0]>): string =>
      new CodexCommandBuilder().buildCodexCommand(options({ codexHookStateOverride: state, codexHookSet: 'extended', ...overrides }));

    it('is left out of an auto session started with --approve-for-me, and every other hook stays', () => {
      const command = commandFor({ permissionMode: 'auto', codexHelpFeatures: reviewer });
      expect(command).toContain('--approve-for-me');
      expect(command).not.toContain('hooks.PermissionRequest=');
      for (const override of buildCodexHookOverrides().filter((candidate) => candidate !== approvalHook)) {
        expect(command).toContain(quoteArg(override, 'bash'));
      }
      expect(command).toContain(quoteArg(state!, 'bash'));
    });

    it('stays for every mode that can ask the user on that Codex', () => {
      for (const permissionMode of ['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions'] as const) {
        expect(commandFor({ permissionMode, codexHelpFeatures: reviewer })).toContain(quoteArg(approvalHook, 'bash'));
      }
    });

    it('stays for auto on a Codex without the flag, which launches as an ask-the-user session', () => {
      expect(commandFor({ permissionMode: 'auto' })).toContain(quoteArg(approvalHook, 'bash'));
      expect(commandFor({ permissionMode: 'auto', codexHelpFeatures: { ...reviewer, approveForMe: false } })).toContain(quoteArg(approvalHook, 'bash'));
    });

    it('follows the exec help for a headless run', () => {
      const headless = { permissionMode: 'auto', nonInteractive: true } as const;
      expect(commandFor({ ...headless, codexHelpFeatures: reviewer })).not.toContain('hooks.PermissionRequest=');
      expect(commandFor({ ...headless, codexHelpFeatures: { ...reviewer, execApproveForMe: false } })).toContain(quoteArg(approvalHook, 'bash'));
    });
  });

  it('keeps the bridge copy out of git in a checkout whose .gitignore does not list .kangentic/', () => {
    const builtOptions = options({ codexHookStateOverride: state, codexHookSet: 'extended' });
    fs.mkdirSync(path.join(builtOptions.cwd, '.git', 'info'), { recursive: true });
    new CodexCommandBuilder().buildCodexCommand(builtOptions);
    expect(fs.readFileSync(path.join(builtOptions.cwd, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain('.kangentic/');
  });

  it('builds byte-identical hook overrides for two sessions, so one trust read covers both', () => {
    const hookArgsOf = (command: string): string[] => command.split(' -c ').filter((part) => part.startsWith("'hooks."));
    const first = new CodexCommandBuilder().buildCodexCommand(options({ codexHookStateOverride: state, codexHookSet: 'extended', taskId: 'task-a', eventsOutputPath: path.join(scratch, 'a', 'events.jsonl') }));
    const second = new CodexCommandBuilder().buildCodexCommand(options({ codexHookStateOverride: state, codexHookSet: 'extended', taskId: 'task-b', eventsOutputPath: path.join(scratch, 'b', 'events.jsonl'), sessionId: 'resume-me', resume: true }));
    expect(hookArgsOf(first).length).toBe(HOOK_EVENTS.length + 1);
    expect(hookArgsOf(second)).toEqual(hookArgsOf(first));
  });

  it('keeps the hook arguments well inside cmd.exe\'s 8191-character line', () => {
    const hookArguments = [...buildCodexHookOverrides(), state!].map((value) => `-c ${quoteArg(value, 'cmd.exe')}`).join(' ');
    // Under 4,000, so a long task prompt still has more than half the line. The
    // ten hooks of the extended set came to 3,744.
    expect(hookArguments.length).toBeLessThan(4000);
  });
});

/** The hook and trust `-c` values a printed argv carries. */
function configValuesOf(argv: readonly string[]): string[] {
  return argv.flatMap((arg, index) => (argv[index - 1] === '-c' && arg.startsWith('hooks.') ? [arg] : []));
}

describe.skipIf(process.platform !== 'win32')('Codex hook overrides through a Windows shell prompt', () => {
  let probe: ShellArgvProbe;
  let scratch: string;
  const state = codexHookStateOverride(reportedEntries());
  const expected = [...buildCodexHookOverrides(), state!];

  beforeAll(() => {
    probe = createShellArgvProbe();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hook-round-trip-'));
    fakeBridgeSource = path.join(scratch, 'event-bridge-source.js');
    fs.writeFileSync(fakeBridgeSource, '// bridge');
  });

  afterAll(() => {
    probe.dispose();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function commandFor(shell: string): string {
    return new CodexCommandBuilder().buildCodexCommand({
      codexPath: 'codex',
      taskId: 'task-1',
      cwd: scratch,
      permissionMode: 'acceptEdits',
      eventsOutputPath: path.join(scratch, 'events.jsonl'),
      shell,
      codexHookStateOverride: state, codexHookSet: 'extended',
    });
  }

  it('reaches Codex byte-identical from every PowerShell host', () => {
    for (const host of installedPowerShellHosts()) {
      const run = typeAtPowerShellPrompt(probe, host, [lineWithPrinterHead(probe, host, commandFor(host), 'codex')]);
      expect(run.strayLines, host).toEqual([]);
      expect(configValuesOf(run.printed[0] ?? []), host).toEqual(expected);
    }
  }, 60_000);

  it('reaches Codex byte-identical from a cmd prompt', () => {
    const printed = typeAtCmdPrompt([lineWithPrinterHead(probe, 'cmd.exe', commandFor('cmd.exe'), 'codex')]);
    expect(configValuesOf(printed[0] ?? [])).toEqual(expected);
  }, 30_000);

  it.skipIf(!gitBashPath())('reaches Codex byte-identical from Git Bash', () => {
    const bash = gitBashPath()!;
    const run = runAsHookShell('git-bash', lineWithPrinterHead(probe, bash, commandFor(bash), 'codex'));
    expect(configValuesOf(run.printed[0] ?? [])).toEqual(expected);
  }, 30_000);

  // Sentry DESKTOP-4Z. An npm `.cmd` shim stays the head under PowerShell when its `.ps1`
  // sibling is skipped (Windows PowerShell 5.1's Restricted policy), and the shim's cmd read
  // the `<session-flags>` in the trust keys as a redirect. The swaps above put node at the
  // head, so they never typed this route. These type the line the spawn types.
  describe('with npm\'s .cmd shim at the head, as the spawn types it', () => {
    function typedLineFor(shell: string): string {
      const command = new CodexCommandBuilder().buildCodexCommand({
        codexPath: probe.shimPath,
        taskId: 'task-1',
        cwd: scratch,
        permissionMode: 'acceptEdits',
        eventsOutputPath: path.join(scratch, 'events.jsonl'),
        shell,
        codexHookStateOverride: state, codexHookSet: 'extended',
      });
      const launch = buildTypedLaunch({ command, shell, sessionDirectory: null, platform: 'win32', batchShimLaunch: directLaunchOfBatchShim });
      const prelude = buildSpawnClearPrelude(shell.toLowerCase());
      expect(launch.typedLine.startsWith(prelude)).toBe(true);
      return launch.typedLine.slice(prelude.length);
    }

    it('reads the probe shim as the spawn does, so the fix is what these test', () => {
      expect(directLaunchOfBatchShim(probe.shimPath)).toEqual({ program: 'node', script: probe.printerPath });
    });

    it('fails through the shim, which is the failure the spawn now steps around', () => {
      const host = installedPowerShellHosts()[0];
      const throughShim = adaptCommandForShell(new CodexCommandBuilder().buildCodexCommand({
        codexPath: probe.shimPath,
        taskId: 'task-1',
        cwd: scratch,
        permissionMode: 'acceptEdits',
        eventsOutputPath: path.join(scratch, 'events.jsonl'),
        shell: host,
        codexHookStateOverride: state, codexHookSet: 'extended',
      }), host, 'win32');
      const run = typeAtPowerShellPrompt(probe, host, [throughShim]);
      expect(run.printed).toEqual([]);
    }, 30_000);

    it('reaches Codex byte-identical from every PowerShell host', () => {
      for (const host of installedPowerShellHosts()) {
        const run = typeAtPowerShellPrompt(probe, host, [typedLineFor(host)]);
        expect(run.strayLines, host).toEqual([]);
        expect(configValuesOf(run.printed[0] ?? []), host).toEqual(expected);
      }
    }, 60_000);

    it.skipIf(!gitBashPath())('reaches Codex byte-identical from Git Bash', () => {
      const bash = gitBashPath()!;
      const run = runAsHookShell('git-bash', typedLineFor(bash));
      expect(configValuesOf(run.printed[0] ?? [])).toEqual(expected);
    }, 30_000);

    // The premise of `cmdWouldActOn`: an argument with a space and no `"` reaches the shim's cmd in
    // double quotes, where `<` and `&` are text. A launch whose shim cannot be read types such a line
    // through the shim, so the prompt must arrive whole. Every prompt holds a `<` (the `<task>` envelope).
    describe('a prompt whose operators sit in a quoted argument, typed through the shim', () => {
      const prompt = 'Fix the <task> & ship';

      function lineThroughShim(shell: string): string {
        const command = `${quoteArg(probe.shimPath, shell)} ${quoteArg(prompt, shell)}`;
        const launch = buildTypedLaunch({ command, shell, sessionDirectory: null, platform: 'win32', batchShimLaunch: () => null });
        expect(launch.refusedShimPath).toBeNull();
        expect(launch.route).toBe('typed');
        const prelude = buildSpawnClearPrelude(shell.toLowerCase());
        return launch.typedLine.slice(prelude.length);
      }

      it('arrives whole from every PowerShell host', () => {
        for (const host of installedPowerShellHosts()) {
          const run = typeAtPowerShellPrompt(probe, host, [lineThroughShim(host)]);
          expect(run.printed, host).toEqual([[prompt]]);
        }
      }, 60_000);

      it.skipIf(!gitBashPath())('arrives whole from Git Bash', () => {
        const run = runAsHookShell('git-bash', lineThroughShim(gitBashPath()!));
        expect(run.printed).toEqual([[prompt]]);
      }, 30_000);
    });

    // Git Bash passes a `"` as `\"`, which cmd does not read as an escape, so each one flips cmd's
    // quote state and the text after it is bare even in a value with a space. Typed through the
    // shim this prints "& was unexpected at this time." and runs nothing, so the spawn steps around it.
    describe.skipIf(!gitBashPath())('a prompt holding a double quote, under Git Bash', () => {
      const prompt = 'Fix "a <b> & c" now';

      function commandThroughShim(): string {
        const bash = gitBashPath()!;
        return `${quoteArg(probe.shimPath, bash)} ${quoteArg(prompt, bash)}`;
      }

      it('fails typed straight through the shim, which is the premise', () => {
        const run = runAsHookShell('git-bash', commandThroughShim());
        expect(run.printed).toEqual([]);
      }, 30_000);

      it('arrives whole once the launch steps around the shim', () => {
        const bash = gitBashPath()!;
        const launch = buildTypedLaunch({ command: commandThroughShim(), shell: bash, sessionDirectory: null, platform: 'win32', batchShimLaunch: directLaunchOfBatchShim });
        expect(launch.route).toBe('shim_direct');
        const prelude = buildSpawnClearPrelude(bash.toLowerCase());
        expect(launch.typedLine.startsWith(prelude)).toBe(true);
        const run = runAsHookShell('git-bash', launch.typedLine.slice(prelude.length));
        expect(run.printed).toEqual([[prompt]]);
      }, 30_000);
    });
  });
});

/**
 * The POSIX half. Every value holds `'`, which `quoteArg` writes as `'\''` for
 * sh and bash, and its own way for fish and nushell. sh and bash run on Linux
 * CI; fish and nushell where installed (shell-quoting-posix.yml installs both).
 */
const POSIX_HOOK_ROUND_TRIP_SHELLS = installedPosixShells().filter((shell) => process.platform !== 'win32' || shell === 'nu');

describe.skipIf(process.platform === 'win32' && POSIX_HOOK_ROUND_TRIP_SHELLS.length === 0)('Codex hook overrides through a POSIX shell', () => {
  let probe: ShellArgvProbe;
  let scratch: string;
  const state = codexHookStateOverride(reportedEntries());
  const expected = [...buildCodexHookOverrides(), state!];

  beforeAll(() => {
    probe = createShellArgvProbe();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hook-round-trip-posix-'));
    fakeBridgeSource = path.join(scratch, 'event-bridge-source.js');
    fs.writeFileSync(fakeBridgeSource, '// bridge');
  });

  afterAll(() => {
    probe.dispose();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** The built command with the argv printer in Codex's place, quoted for `shell`. */
  function lineFor(shell: string): string {
    const command = new CodexCommandBuilder().buildCodexCommand({
      codexPath: 'codex',
      taskId: 'task-1',
      cwd: scratch,
      permissionMode: 'acceptEdits',
      eventsOutputPath: path.join(scratch, 'events.jsonl'),
      shell,
      codexHookStateOverride: state, codexHookSet: 'extended',
    });
    return `${quoteArg(process.execPath, shell)} ${quoteArg(probe.printerPath, shell)}${command.slice('codex'.length)}`;
  }

  it.skipIf(process.platform === 'win32')('reaches Codex byte-identical from sh and bash', () => {
    for (const host of ['sh', 'bash'] as const) {
      const run = runAsHookShell(host, lineFor(host));
      expect(configValuesOf(run.printed[0] ?? []), host).toEqual(expected);
    }
  }, 30_000);

  it.skipIf(POSIX_HOOK_ROUND_TRIP_SHELLS.length === 0)('reaches Codex byte-identical from fish and nushell', () => {
    for (const shell of POSIX_HOOK_ROUND_TRIP_SHELLS) {
      const run = typeAtPosixShell(probe, shell, [lineFor(shell)]);
      expect(configValuesOf(run.printed[0] ?? []), shell).toEqual(expected);
    }
  }, 30_000);
});
