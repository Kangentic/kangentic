/**
 * Kangentic's MCP tools in a Goose session (`adapters/goose/mcp-relay.ts`): the
 * `--with-extension` each launch takes and the environment its relay reads.
 *
 * What a user loses if it breaks: the session's `kangentic_*` tools, or the
 * session itself, since Goose exits 1 on a resume that names an extension it
 * already saved. Goose's own shape for a saved list is replayed in
 * `goose-session-store.test.ts`; the lists below hold only what is read of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { HookNodeState } from '../../src/main/agent/shared/hook-node';

const RELAY_PATH = '/opt/kangentic/mcp-relay-bridge.js';
let relayPath = RELAY_PATH;
let nodeState: HookNodeState = 'yes';
/** What the boot's node lookup answers when it is awaited, or null for an answer that never comes. */
let lookupAnswer: HookNodeState | null = null;
let lookupAwaits = 0;

vi.mock('../../src/main/agent/shared/bridge-utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/bridge-utils')>();
  return {
    ...original,
    resolveBridgeScript: (name: string) => (name === 'mcp-relay-bridge' ? relayPath : original.resolveBridgeScript(name)),
  };
});
vi.mock('../../src/main/agent/shared/hook-node', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/hook-node')>(),
  hookNodeStateNow: () => nodeState,
  awaitHookNode: async () => {
    lookupAwaits += 1;
    if (lookupAnswer !== null) nodeState = lookupAnswer;
    return nodeState;
  },
}));

const { GooseAdapter } = await import('../../src/main/agent/adapters/goose');
const { resumedRelayName } = await import('../../src/main/agent/adapters/goose/mcp-relay');
const { cliPathForTarget } = await import('../../src/main/agent/shared/cli-target');
const { loadBetterSqlite3 } = await import('../../src/main/agent/shared/sqlite-loader');

const SESSION = '6f0c1a52-4c1e-4b6e-9d7f-0a1b2c3d4e5f';
const MCP_URL = 'http://127.0.0.1:4100/mcp/project/session';
const TOKEN = 'goose-relay-token-7d20';
const FRESH_FLAG = `--with-extension 'kangentic:node ${RELAY_PATH}'`;
const MCP_ENV = { KANGENTIC_MCP_URL: MCP_URL, KANGENTIC_MCP_TOKEN: TOKEN };

let root: string;
let savedGooseRoot: string | undefined;
let adapter: InstanceType<typeof GooseAdapter>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'goose-mcp-'));
  savedGooseRoot = process.env.GOOSE_PATH_ROOT;
  process.env.GOOSE_PATH_ROOT = root;
  relayPath = RELAY_PATH;
  nodeState = 'yes';
  lookupAnswer = null;
  lookupAwaits = 0;
  adapter = new GooseAdapter();
});

afterEach(() => {
  if (savedGooseRoot === undefined) delete process.env.GOOSE_PATH_ROOT;
  else process.env.GOOSE_PATH_ROOT = savedGooseRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function options(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: 'goose',
    taskId: 'task-1',
    cwd: root,
    permissionMode: 'default',
    shell: 'bash',
    sessionId: SESSION,
    mcpServerUrl: MCP_URL,
    mcpServerToken: TOKEN,
    ...overrides,
  };
}

/** The user's own Goose config, where Goose reads it with GOOSE_PATH_ROOT set. */
function writeConfig(yaml: string): void {
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'config.yaml'), yaml);
}

/** Goose's database with this session's row, and `extensions` saved in it (or the raw `extensionData`). */
function saveSession(extensions: object[], extensionData?: string): void {
  const DatabaseConstructor = loadBetterSqlite3();
  if (!DatabaseConstructor) throw new Error('better-sqlite3 failed to load');
  const directory = path.join(root, 'data', 'sessions');
  fs.mkdirSync(directory, { recursive: true });
  const database = new DatabaseConstructor(path.join(directory, 'sessions.db'));
  try {
    database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, extension_data TEXT)');
    database.prepare('INSERT INTO sessions VALUES (?, ?, ?)')
      .run('20261210_1', SESSION, extensionData ?? JSON.stringify({ 'enabled_extensions.v0': { extensions } }));
  } finally {
    database.close();
  }
}

const developer = { type: 'platform', name: 'developer' };
const relayExtension = (script: string, name = 'kangentic') => ({ type: 'stdio', name, cmd: 'node', args: [script] });

describe('a fresh Goose session', () => {
  it('starts with the relay ahead of the prompt, and the URL and token in its environment only', () => {
    const launch = options({ prompt: 'Fix the bug', model: 'gpt-4o' });

    expect(adapter.buildCommand(launch)).toBe(`goose run -n ${SESSION} --model gpt-4o ${FRESH_FLAG} -t 'Fix the bug' -s`);
    expect(adapter.buildEnv(launch)).toEqual({ GOOSE_MODE: 'smart_approve', ...MCP_ENV });
    expect(adapter.buildCommand(launch)).not.toContain(TOKEN);
  });

  it.each([
    ['the MCP server turned off', { mcpServerEnabled: false }],
    ['no URL', { mcpServerUrl: undefined }],
    ['no token', { mcpServerToken: undefined }],
  ])('takes no relay and no environment with %s', (_label, overrides) => {
    const launch = options({ prompt: 'Fix the bug', ...overrides });

    expect(adapter.buildCommand(launch)).not.toContain('--with-extension');
    expect(adapter.buildEnv(launch)).toEqual({ GOOSE_MODE: 'smart_approve' });
  });

  // Goose splits the flag on spaces itself. `quoteArg` writes an inner `"` as `'` for PowerShell and cmd.
  it('quotes a relay path with a space for Goose\'s own splitter, in every shell', () => {
    relayPath = 'C:\\Program Files\\Kangentic\\mcp-relay-bridge.js';
    for (const shell of ['powershell', 'cmd', 'pwsh']) {
      expect(adapter.buildCommand(options({ shell })), shell)
        .toContain(`--with-extension "kangentic:node 'C:/Program Files/Kangentic/mcp-relay-bridge.js'"`);
    }
    expect(adapter.buildCommand(options({ shell: 'bash' })))
      .toContain(`--with-extension 'kangentic:node '\\''C:/Program Files/Kangentic/mcp-relay-bridge.js'\\'''`);
  });

  it('passes a path with a space and an apostrophe only through a shell that can carry it', () => {
    relayPath = "/opt/dev's apps/mcp-relay-bridge.js";
    expect(adapter.buildCommand(options({ shell: 'powershell' }))).not.toContain('--with-extension');
    expect(adapter.buildCommand(options({ shell: 'bash' }))).toContain('--with-extension');
  });
});

describe('a resumed Goose session', () => {
  const resume = () => adapter.buildCommand(options({ resume: true }));

  it('passes no flag when the session saved a relay that can run, and still names its own URL', () => {
    relayPath = path.join(root, 'mcp-relay-bridge.js');
    fs.writeFileSync(relayPath, '');
    saveSession([developer, relayExtension(relayPath)]);

    expect(resume()).toBe(`goose session -r -n ${SESSION}`);
    expect(adapter.buildEnv(options({ resume: true }))).toEqual({ GOOSE_MODE: 'smart_approve', ...MCP_ENV });
  });

  it('adds the relay to a session that started without one', () => {
    saveSession([developer]);
    expect(resume()).toBe(`goose session -r -n ${SESSION} ${FRESH_FLAG}`);
  });

  it('adds it under a free name when the saved one\'s script is gone', () => {
    saveSession([developer, relayExtension(path.join(root, 'moved', 'mcp-relay-bridge.js'))]);
    expect(resume()).toContain(`--with-extension 'kangentic_2:node ${RELAY_PATH}'`);
  });

  it('adds nothing when Goose\'s list cannot be read, since a taken name ends the launch', () => {
    expect(resume()).toBe(`goose session -r -n ${SESSION}`);
  });

  it('gives a saved relay no URL once the MCP server is off', () => {
    saveSession([developer, relayExtension(RELAY_PATH)]);
    const launch = options({ resume: true, mcpServerEnabled: false });
    expect(adapter.buildCommand(launch)).toBe(`goose session -r -n ${SESSION}`);
    expect(adapter.buildEnv(launch)).toEqual({ GOOSE_MODE: 'smart_approve' });
  });
});

describe('a user\'s own extensions in Goose\'s config', () => {
  const header = 'GOOSE_PROVIDER: openai\nextensions:\n  developer:\n    enabled: true\n    type: builtin\n    name: developer\n';
  const entry = (key: string, name: string) => `  ${key}:\n    enabled: true\n    type: stdio\n    name: ${name}\n    cmd: npx\n`;

  it.each([
    ['a map key of kangentic', entry('kangentic', 'Team tools')],
    ['another key with the name Kangentic', entry('team-tools', 'Kangentic')],
    ['a quoted name', entry('team-tools', '"kangentic"')],
  ])('gives a fresh launch the second name for %s', (_label, extension) => {
    writeConfig(header + extension);
    expect(adapter.buildCommand(options())).toContain(`--with-extension 'kangentic_2:node ${RELAY_PATH}'`);
  });

  it('keeps the first name for a config that only mentions kangentic in a value or a comment', () => {
    writeConfig(`${header}${entry('team-tools', 'Team tools')}    description: uses kangentic\n    # kangentic is the app\n`);
    expect(adapter.buildCommand(options())).toContain(FRESH_FLAG);
  });

  // Goose falls back on the config's extensions for a session that saved no list.
  it('gives a resume whose row saved no list the second name', () => {
    writeConfig(header + entry('kangentic', 'Team tools'));
    saveSession([], '{}');
    expect(adapter.buildCommand(options({ resume: true }))).toContain(`--with-extension 'kangentic_2:node ${RELAY_PATH}'`);
  });
});

describe('resumedRelayName', () => {
  it('compares names as Goose does: whitespace dropped, other characters to an underscore, lower case', () => {
    expect(resumedRelayName([{ name: 'Kan gentic', args: [] }], () => false)).toBe('kangentic_2');
  });

  it('skips every name that is taken, whatever its case', () => {
    const gone = () => false;
    const saved = [{ name: 'Kangentic', args: [] }, { name: 'kangentic_2', args: ['/gone/mcp-relay-bridge.js'] }];
    expect(resumedRelayName(saved, gone)).toBe('kangentic_3');
  });

  it('knows the relay by its script, not its name', () => {
    expect(resumedRelayName([{ name: 'kangentic', args: ['/opt/other.js'] }], () => true)).toBe('kangentic_2');
    expect(resumedRelayName([{ name: 'kangentic_2', args: ['C:\\app\\mcp-relay-bridge.js'] }], () => true)).toBeNull();
  });
});

describe('the node the relay needs', () => {
  it('passes no flag with no node, and says why', () => {
    nodeState = 'no';
    expect(adapter.buildCommand(options())).not.toContain('--with-extension');
    expect(adapter.kangenticMcpBlockedReason(root)).toContain('Node.js');
  });

  it('waits for the boot\'s lookup before a launch is built', async () => {
    nodeState = 'unknown';
    lookupAnswer = 'no';
    expect(adapter.buildCommand(options())).toContain('--with-extension');

    await adapter.ensureTrust(root);

    expect(lookupAwaits).toBe(1);
    expect(adapter.buildCommand(options())).not.toContain('--with-extension');
  });

  it('does not wait for a WSL place, which needs no node', async () => {
    nodeState = 'unknown';
    lookupAnswer = 'no';
    const place = { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/usr/bin/goose' } as SpawnCommandOptions['cliTarget'];

    await adapter.ensureTrust(root, place);

    expect(lookupAwaits).toBe(0);
  });

  // Goose has no other way to the server, so an answer that is not in yet is tried.
  it('still passes the flag while the lookup has not answered, and blocks nothing', () => {
    nodeState = 'unknown';
    expect(adapter.buildCommand(options())).toContain(FRESH_FLAG);
    expect(adapter.kangenticMcpBlockedReason(root)).toBeNull();
  });
});

describe('a Goose in a WSL distro', () => {
  const cliTarget = {
    kind: 'wsl',
    distro: 'Ubuntu',
    linuxCliPath: '/usr/bin/goose',
    // Mirrored networking reaches this computer's loopback, but Goose still cannot send the token's header.
    facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev', uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'mirrored' },
  } as SpawnCommandOptions['cliTarget'];

  it('runs the folder\'s sh script as its relay, with no node needed', () => {
    nodeState = 'no';
    const launch = options({ cliTarget, eventsOutputPath: path.join(root, 'session', 'events.jsonl') });
    fs.mkdirSync(path.join(root, 'session'));
    if (!cliTarget) throw new Error('no target');
    const script = cliPathForTarget(path.join(root, '.kangentic', 'goose-wsl-hook.sh'), cliTarget);

    expect(adapter.buildCommand(launch)).toBe(`/usr/bin/goose session -n ${SESSION} --with-extension 'kangentic:sh ${script} mcp'`);
    expect(adapter.buildEnv(launch)).toEqual({ GOOSE_MODE: 'smart_approve', ...MCP_ENV });
    expect(fs.existsSync(path.join(root, '.kangentic', 'goose-wsl-hook.sh'))).toBe(true);
    expect(adapter.kangenticMcpBlockedReason(root, cliTarget)).toBeNull();
  });

  it('passes no flag on a resume: the distro\'s saved list is not readable from here', () => {
    const launch = options({ cliTarget, resume: true, eventsOutputPath: path.join(root, 'session', 'events.jsonl') });
    fs.mkdirSync(path.join(root, 'session'));
    expect(adapter.buildCommand(launch)).toBe(`/usr/bin/goose session -r -n ${SESSION}`);
    expect(adapter.buildEnv(launch)).toMatchObject(MCP_ENV);
  });

  it('takes no relay without a session folder for it to publish into', () => {
    const launch = options({ cliTarget });
    expect(adapter.buildCommand(launch)).not.toContain('--with-extension');
    expect(adapter.buildEnv(launch)).toEqual({ GOOSE_MODE: 'smart_approve' });
  });
});
