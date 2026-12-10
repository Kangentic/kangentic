/**
 * Kangentic's own Hermes profile (`profile-setup.ts`). It is what gives each task's commands their own
 * `KANGENTIC_TASK_ID` and each tool call its caller on Hermes v1.0.0's shared gateway, so a setup that
 * skips a step, edits the user's default profile, or rewrites the user's `.env` lines breaks a task
 * silently. The Hermes CLI is faked; the folders are real.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HermesProfileSetup,
  KANGENTIC_HERMES_PROFILE,
  PROFILE_SETTINGS,
  kangenticProfileDirectory,
  writeKangenticMcpEnv,
} from '../../src/main/agent/adapters/hermes/profile-setup';
import { HERMES_PLUGIN_SOURCE } from '../../src/main/agent/adapters/hermes/kangentic-plugin';
import { setAdapterSetupFailureSink } from '../../src/main/agent/shared/adapter-setup-report';

let hermesHome: string;
let savedHome: string | undefined;

beforeEach(() => {
  hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-hermes-home-'));
  savedHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = hermesHome;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = savedHome;
  fs.rmSync(hermesHome, { recursive: true, force: true });
});

/** A Hermes CLI that makes the profile folder on `profile create`, as the real one does. */
function fakeHermes(failOn?: string) {
  return vi.fn(async (_cliPath: string, _timeoutMs: number, args: readonly string[]) => {
    if (failOn && args.includes(failOn)) throw new Error('hermes failed');
    if (args[0] === 'profile' && args[1] === 'create') {
      fs.mkdirSync(path.join(hermesHome, 'profiles', args[2]), { recursive: true });
    }
    return { stdout: '', stderr: '' };
  });
}

describe('HermesProfileSetup', () => {
  it('clones the profile without a launcher, sets its keys, installs and enables the plugin', async () => {
    const runHermes = fakeHermes();
    const setup = new HermesProfileSetup(runHermes);

    const outcome = await setup.ensure('/usr/bin/hermes');

    const directory = path.join(hermesHome, 'profiles', KANGENTIC_HERMES_PROFILE);
    expect(outcome).toEqual({ ready: true, directory });
    expect(kangenticProfileDirectory()).toBe(directory);
    const calls = runHermes.mock.calls.map((call) => call[2]);
    expect(calls[0]).toEqual(['profile', 'create', KANGENTIC_HERMES_PROFILE, '--clone', '--no-alias']);
    expect(calls.slice(1, 1 + PROFILE_SETTINGS.length)).toEqual(
      PROFILE_SETTINGS.map(([key, value]) => ['-p', KANGENTIC_HERMES_PROFILE, 'config', 'set', '--force', key, value]),
    );
    expect(calls[calls.length - 1]).toEqual(['-p', KANGENTIC_HERMES_PROFILE, 'plugins', 'enable', 'kangentic']);
    // Every write names Kangentic's profile; the user's default is never the target.
    for (const args of calls.slice(1)) expect(args.slice(0, 2)).toEqual(['-p', KANGENTIC_HERMES_PROFILE]);
    // Never `gateway stop`: it parks the profile and later launches time out.
    expect(calls.some((args) => args.includes('gateway'))).toBe(false);
    expect(fs.readFileSync(path.join(directory, 'plugins', 'kangentic', '__init__.py'), 'utf8')).toBe(HERMES_PLUGIN_SOURCE);
    expect(setup.status()).toEqual(outcome);
  });

  it('passes each task variable through to the session and points MCP at the profile env', () => {
    const settings = new Map(PROFILE_SETTINGS);
    expect(settings.get('terminal.client_env_passthrough')).toBe('[KANGENTIC_TASK_ID,KANGENTIC_MCP_CALLER]');
    expect(settings.get('mcp_servers.kangentic.url')).toBe('${KANGENTIC_MCP_URL}');
    expect(settings.get('mcp_servers.kangentic.headers.X-Kangentic-Token')).toBe('${KANGENTIC_MCP_TOKEN}');
  });

  it('runs the CLI once per home, and not at all for a profile already set up', async () => {
    const runHermes = fakeHermes();
    const setup = new HermesProfileSetup(runHermes);
    await Promise.all([setup.ensure('/usr/bin/hermes'), setup.ensure('/usr/bin/hermes')]);
    const firstCount = runHermes.mock.calls.length;
    await setup.ensure('/usr/bin/hermes');
    expect(runHermes.mock.calls.length).toBe(firstCount);

    // A later launch of Kangentic finds the marker and the profile: no CLI run at all.
    const nextLaunch = fakeHermes();
    expect(await new HermesProfileSetup(nextLaunch).ensure('/usr/bin/hermes')).toMatchObject({ ready: true });
    expect(nextLaunch).not.toHaveBeenCalled();
  });

  it('reports the stage that failed, starts without the profile, and tries again on the next spawn', async () => {
    // Main's reporter reaches the adapter through the slot, since the pty host loads every adapter.
    const sink = { report: vi.fn(() => true) };
    setAdapterSetupFailureSink(sink);
    const setup = new HermesProfileSetup(fakeHermes('plugins'));
    expect(await setup.ensure('/usr/bin/hermes')).toEqual({ ready: false, stage: 'enable' });
    expect(setup.status()).toEqual({ ready: false, stage: 'enable' });
    expect(sink.report).toHaveBeenCalledWith(expect.any(Error), { tags: { agent: 'hermes', stage: 'enable' } });
    setAdapterSetupFailureSink(null);

    const retry = fakeHermes();
    const retried = new HermesProfileSetup(retry);
    expect(await retried.ensure('/usr/bin/hermes')).toMatchObject({ ready: true });
    // The failed run wrote no marker, so the settings are applied again.
    expect(retry.mock.calls.some((call) => call[2].includes('config'))).toBe(true);
  });
});

describe('writeKangenticMcpEnv', () => {
  it('sets the two Kangentic lines and leaves every other line as it was', () => {
    const envPath = path.join(hermesHome, '.env');
    fs.writeFileSync(envPath, '# keys\nOPENAI_API_KEY=sk-user\nKANGENTIC_MCP_URL=http://127.0.0.1:1/old\n');

    writeKangenticMcpEnv(hermesHome, 'http://127.0.0.1:2/mcp/caller-in-arguments', 'token-2');

    expect(fs.readFileSync(envPath, 'utf8')).toBe(
      '# keys\nOPENAI_API_KEY=sk-user\nKANGENTIC_MCP_URL=http://127.0.0.1:2/mcp/caller-in-arguments\nKANGENTIC_MCP_TOKEN=token-2\n',
    );
  });

  it('creates the file when the profile has none, and does not rewrite an unchanged one', () => {
    writeKangenticMcpEnv(hermesHome, 'http://127.0.0.1:3/mcp/caller-in-arguments', 'token-3');
    const envPath = path.join(hermesHome, '.env');
    const written = fs.statSync(envPath).mtimeMs;
    if (process.platform !== 'win32') expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);

    writeKangenticMcpEnv(hermesHome, 'http://127.0.0.1:3/mcp/caller-in-arguments', 'token-3');
    expect(fs.statSync(envPath).mtimeMs).toBe(written);
  });
});
