/**
 * An Antigravity CLI (agy) installed in a WSL distro (#286).
 *
 * agy splits a hook command on whitespace and keeps quotes literal, so a hook
 * may hold no quote and no space: a distro session's hooks run
 * `sh <space-free .agents-relative token> event ...`, the token naming the
 * folder's copy of the WSL hook transport's script. The MCP plugin runs the
 * same copy as its stdio relay. Both files are shared by every session in the
 * folder, so neither may name one. agy's data root, trust store and
 * transcripts are the distro's, keyed by the `/mnt` path with Linux case.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntigravityAdapter } from '../../src/main/agent/adapters/antigravity';
import { antigravityTranscriptPath } from '../../src/main/agent/adapters/antigravity/data-paths';
import { ensureWorkspaceTrust, removeWorkspaceTrust } from '../../src/main/agent/adapters/antigravity/trust-manager';
import { cliPathForTarget, type CliTarget } from '../../src/main/agent/shared/cli-target';
import { wslHookPaths, wslStatusLineCommand } from '../../src/main/agent/shared/wsl-hook-transport';
import { resetAntigravityCapabilityCacheForTests, setAntigravityHelpFeaturesForTests } from '../../src/main/agent/adapters/antigravity/capability-discovery';
import { AGY_SESSION_SETTINGS_FILE } from '../../src/main/agent/adapters/antigravity/command-builder';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';

const TOKEN = 'agy-wsl-token-0123456789';
const temporaryDirectories: string[] = [];

function makeDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function targetOn(networkingMode: 'nat' | 'mirrored', homeUnc = '\\\\wsl.localhost\\Ubuntu\\home\\dev'): CliTarget {
  return {
    kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/agy',
    facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc, uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode },
  };
}

function sessionOptions(cliTarget: CliTarget, project: string, sessionId = 'session-1'): SpawnCommandOptions {
  const sessionDirectory = path.join(project, '.kangentic', 'sessions', sessionId);
  fs.mkdirSync(sessionDirectory, { recursive: true });
  return {
    agentPath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\agy',
    taskId: 'task-1',
    cwd: project,
    permissionMode: 'default',
    shell: 'wsl -d Ubuntu',
    eventsOutputPath: path.join(sessionDirectory, 'events.jsonl'),
    mcpServerUrl: `http://127.0.0.1:47123/mcp/project-1/${sessionId}`,
    mcpServerToken: TOKEN,
    ptySessionId: sessionId,
    cliTarget,
  };
}

function hookScriptIn(project: string): string {
  return path.join(project, '.kangentic', 'agy-wsl-hook.sh');
}

function kangenticHookCommands(project: string): string[] {
  const file = JSON.parse(fs.readFileSync(path.join(project, '.agents', 'hooks.json'), 'utf-8')) as Record<string, {
    PreInvocation?: Array<{ command: string }>;
    PostToolUse?: Array<{ hooks: Array<{ command: string }> }>;
    Stop?: Array<{ command: string }>;
  }>;
  const named = file['kangentic-events'];
  return [
    ...(named.PreInvocation ?? []).map((handler) => handler.command),
    ...(named.PostToolUse ?? []).flatMap((group) => group.hooks.map((handler) => handler.command)),
    ...(named.Stop ?? []).map((handler) => handler.command),
  ];
}

function readPluginEntry(project: string): unknown {
  const text = fs.readFileSync(path.join(project, '.agents', 'plugins', 'kangentic', 'mcp_config.json'), 'utf-8');
  return (JSON.parse(text) as { mcpServers: Record<string, unknown> }).mcpServers.kangentic;
}

describe('an Antigravity session in a WSL distro', () => {
  it('starts the Linux path and hooks with a space-free, unquoted token to the folder\'s transport script', () => {
    const target = targetOn('nat');
    const project = makeDirectory('kangentic-agy-wsl-project-');
    const options = sessionOptions(target, project);
    const sessionDirectory = path.dirname(options.eventsOutputPath!);
    const command = new AntigravityAdapter().buildCommand(options);

    expect(command.startsWith('/home/dev/.local/bin/agy')).toBe(true);
    const commands = kangenticHookCommands(project);
    expect(commands.length).toBeGreaterThan(0);
    for (const hookCommand of commands) {
      const [program, scriptToken, mode] = hookCommand.split(' ');
      expect(program, hookCommand).toBe('sh');
      expect(mode).toBe('event');
      expect(hookCommand).not.toMatch(/["']/);
      expect(hookCommand).not.toContain('node ');
      // agy runs hooks from `<cwd>/.agents`, which the token is relative to.
      expect(path.resolve(project, '.agents', scriptToken)).toBe(hookScriptIn(project));
    }
    expect(fs.existsSync(hookScriptIn(project))).toBe(true);
    expect(fs.existsSync(wslHookPaths(sessionDirectory).signal)).toBe(true);
  });

  it.each(['nat', 'mirrored'] as const)('runs the folder\'s script as its MCP relay on %s networking, with no URL or token in the file', (networkingMode) => {
    const target = targetOn(networkingMode);
    const project = makeDirectory('kangentic-agy-wsl-project-');
    const options = sessionOptions(target, project);
    const adapter = new AntigravityAdapter();
    adapter.buildCommand(options);
    expect(readPluginEntry(project)).toEqual({ command: 'sh', args: [cliPathForTarget(hookScriptIn(project), target), 'mcp'] });
    expect(adapter.buildEnv(options)).toEqual({ KANGENTIC_MCP_URL: options.mcpServerUrl, KANGENTIC_MCP_TOKEN: TOKEN });
  });

  it('writes no MCP plugin when it has an MCP url and token but no events file to name the transport folder', () => {
    const target = targetOn('nat');
    const project = makeDirectory('kangentic-agy-wsl-project-');
    const command = new AntigravityAdapter().buildCommand({ ...sessionOptions(target, project), eventsOutputPath: undefined });

    expect(command.startsWith('/home/dev/.local/bin/agy')).toBe(true);
    expect(fs.existsSync(path.join(project, '.agents', 'plugins', 'kangentic'))).toBe(false);
    expect(fs.existsSync(hookScriptIn(project))).toBe(false);
  });

  it('still starts, with no hooks and no MCP plugin, when the folder refuses its hook script', () => {
    const target = targetOn('nat');
    const project = makeDirectory('kangentic-agy-wsl-project-');
    // A directory where the script belongs fails the write on every OS.
    fs.mkdirSync(hookScriptIn(project), { recursive: true });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const command = new AntigravityAdapter().buildCommand(sessionOptions(target, project));
      expect(command.startsWith('/home/dev/.local/bin/agy')).toBe(true);
      expect(fs.existsSync(path.join(project, '.agents', 'hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(project, '.agents', 'plugins', 'kangentic'))).toBe(false);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('writes the same hooks and plugin files for two sessions, so a later start takes neither over', () => {
    const target = targetOn('nat');
    const project = makeDirectory('kangentic-agy-wsl-project-');
    const read = (): string[] => ['hooks.json', path.join('plugins', 'kangentic', 'mcp_config.json')]
      .map((file) => fs.readFileSync(path.join(project, '.agents', file), 'utf-8'));
    new AntigravityAdapter().buildCommand(sessionOptions(target, project, 'session-1'));
    const first = read();
    new AntigravityAdapter().buildCommand(sessionOptions(target, project, 'session-2'));
    expect(read()).toEqual(first);
  });

  it('runs its status line through the transport\'s status mode, its --settings file named as the distro sees it', () => {
    const target = targetOn('nat');
    const project = makeDirectory('kangentic-agy-wsl-project-');
    const options = sessionOptions(target, project);
    const sessionDirectory = path.dirname(options.eventsOutputPath!);
    const statusOutputPath = path.join(sessionDirectory, 'status.json');
    setAntigravityHelpFeaturesForTests(options.agentPath, { sessionSettings: true, modes: ['accept-edits', 'auto', 'plan'] });
    try {
      const command = new AntigravityAdapter().buildCommand({ ...options, statusOutputPath });
      const settingsPath = path.join(sessionDirectory, AGY_SESSION_SETTINGS_FILE);
      expect(command).toContain(cliPathForTarget(settingsPath, target));
      const statusLine = (JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { statusLine: { command: string } }).statusLine;
      expect(statusLine.command).toBe(wslStatusLineCommand(wslHookPaths(sessionDirectory), target, statusOutputPath));
      expect(statusLine.command).not.toContain('node ');
    } finally {
      resetAntigravityCapabilityCacheForTests();
    }
  });
});

describe('agy\'s own files for an agy in a WSL distro', () => {
  it('are under the distro\'s ~/.gemini/antigravity-cli', () => {
    expect(antigravityTranscriptPath('3f2a9c1e-7b64-4d2a-9c11-0a1b2c3d4e5f', targetOn('nat'))).toBe(path.join(
      '\\\\wsl.localhost\\Ubuntu\\home\\dev', '.gemini', 'antigravity-cli', 'brain', '3f2a9c1e-7b64-4d2a-9c11-0a1b2c3d4e5f',
      '.system_generated', 'logs', 'transcript.jsonl',
    ));
  });

  it('trust is written to and removed from the distro\'s settings by the /mnt path, with Linux case', async () => {
    const distroHome = makeDirectory('kangentic-agy-wsl-home-');
    const target = targetOn('nat', distroHome);
    const settingsPath = path.join(distroHome, '.gemini', 'antigravity-cli', 'settings.json');
    const worktree = path.join(makeDirectory('kangentic-agy-wsl-project-'), 'Repo', '.kangentic', 'worktrees', '1');
    const entry = cliPathForTarget(path.resolve(worktree), target);

    // The same folder under other casing is another folder on Linux.
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: [entry.toLowerCase()] }));
    await ensureWorkspaceTrust(worktree, target);
    const read = (): string[] => (JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { trustedWorkspaces: string[] }).trustedWorkspaces;
    expect(read()).toContain(entry);

    await removeWorkspaceTrust(worktree);
    expect(read()).toContain(entry);
    await removeWorkspaceTrust(worktree, target);
    expect(read()).not.toContain(entry);
  });
});
