/**
 * Sentry DESKTOP-4C: a Codex start stopped at its folder trust screen, and no report said whether
 * Kangentic's trust entry had been written. `ensureTrust` writes it and has no session id, so the
 * adapter keeps the outcome per folder and `buildCommand` moves it onto the session. These tests pin
 * that hand-over. Lose it and the report says `unknown`, or another folder's or host's answer.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CodexAdapter } from '../../src/main/agent/adapters/codex';
import { CodexHelpFeaturesCache } from '../../src/main/agent/adapters/codex/help-features';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { CliTarget } from '../../src/main/agent/shared/cli-target';

describe('CodexAdapter spawn folder trust', () => {
  const originalCodexHome = process.env.CODEX_HOME;
  let adapter: CodexAdapter;
  let tempDir: string;
  let project: string;
  let worktree: string;

  beforeEach(() => {
    adapter = new CodexAdapter();
    // No `codex --help` runs here.
    Object.assign(adapter, { helpFeatures: new CodexHelpFeaturesCache(async () => '', async () => null) });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-spawn-folder-trust-'));
    process.env.CODEX_HOME = path.join(tempDir, 'codex-home');
    project = path.join(tempDir, 'project');
    worktree = path.join(project, '.kangentic', 'worktrees', '7');
    fs.mkdirSync(worktree, { recursive: true });
  });

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function build(overrides: Partial<SpawnCommandOptions> = {}): void {
    adapter.buildCommand({
      agentPath: '/usr/bin/codex',
      taskId: 'task-001',
      cwd: worktree,
      permissionMode: 'default',
      ptySessionId: 'session-1',
      ...overrides,
    });
  }

  it('hands the write\'s outcome to the session built in that folder, once', async () => {
    await adapter.ensureTrust(worktree);
    build();
    expect(adapter.takeSpawnFolderTrust('session-1')).toBe('written');
    expect(adapter.takeSpawnFolderTrust('session-1')).toBeNull();
  });

  it('answers every session built in the folder, and the latest write for a later one', async () => {
    await adapter.ensureTrust(worktree);
    build({ ptySessionId: 'early-agent' });
    build({ ptySessionId: 'same-write' });
    await adapter.ensureTrust(worktree);
    build({ ptySessionId: 'later-start' });
    expect(adapter.takeSpawnFolderTrust('early-agent')).toBe('written');
    expect(adapter.takeSpawnFolderTrust('same-write')).toBe('written');
    expect(adapter.takeSpawnFolderTrust('later-start')).toBe('already_trusted');
  });

  it('matches the folder however the two calls spell it', async () => {
    await adapter.ensureTrust(`${worktree}${path.sep}`);
    build({ cwd: `${project}/.kangentic/worktrees/../worktrees/7` });
    expect(adapter.takeSpawnFolderTrust('session-1')).toBe('written');
  });

  it('never answers with another folder\'s outcome', async () => {
    await adapter.ensureTrust(worktree);
    build({ cwd: project });
    expect(adapter.takeSpawnFolderTrust('session-1')).toBe('unknown');
  });

  /** A WSL target whose config.toml lives under the test's temp directory, one folder per distro name. */
  function wslTarget(distroName: string): CliTarget {
    return {
      kind: 'wsl',
      distro: distroName,
      linuxCliPath: '/home/dev/.local/bin/codex',
      facts: {
        distro: distroName, homeLinux: '/home/dev', homeUnc: path.join(tempDir, `distro-home-${distroName.toLowerCase()}`),
        uncRoot: `\\\\wsl.localhost\\${distroName}`, interactivePath: '/usr/bin', env: {}, networkingMode: 'nat',
      },
    };
  }

  /** An SSH target with its own mirror of the host's home under the temp directory. No file channel, so no host command runs. */
  function sshHostTarget(hostId: string): CliTarget {
    return {
      kind: 'ssh',
      hostId,
      home: '/home/dev',
      shellName: 'bash',
      localHome: path.join(tempDir, `host-home-${hostId}`),
      roots: [{ local: project, host: '/home/dev/project' }],
      linuxCliPath: '/home/dev/.local/bin/codex',
    };
  }

  it('hands over a WSL distro\'s outcome, from the distro\'s own config', async () => {
    const distro = wslTarget('Ubuntu');
    // This computer's own write in the same folder must not answer for the distro.
    await adapter.ensureTrust(worktree);
    build({ cliTarget: distro, ptySessionId: 'before-write' });
    expect(adapter.takeSpawnFolderTrust('before-write')).toBe('unknown');
    await adapter.ensureTrust(worktree, distro);
    build({ cliTarget: distro });
    expect(adapter.takeSpawnFolderTrust('session-1')).toBe('written');
  });

  it('keeps one distro\'s answer from another distro in the same folder, and matches a distro by name without case', async () => {
    await adapter.ensureTrust(worktree, wslTarget('Ubuntu'));
    build({ cliTarget: wslTarget('Debian'), ptySessionId: 'other-distro' });
    build({ cliTarget: wslTarget('UBUNTU'), ptySessionId: 'same-distro-other-case' });
    expect(adapter.takeSpawnFolderTrust('other-distro')).toBe('unknown');
    expect(adapter.takeSpawnFolderTrust('same-distro-other-case')).toBe('written');
  });

  it('keeps one SSH host\'s answer from another host and from this computer in the same folder', async () => {
    await adapter.ensureTrust(worktree, sshHostTarget('host-a'));
    build({ cliTarget: sshHostTarget('host-b'), ptySessionId: 'other-host' });
    build({ ptySessionId: 'this-computer' });
    build({ cliTarget: sshHostTarget('host-a'), ptySessionId: 'same-host' });
    expect(adapter.takeSpawnFolderTrust('other-host')).toBe('unknown');
    expect(adapter.takeSpawnFolderTrust('this-computer')).toBe('unknown');
    expect(adapter.takeSpawnFolderTrust('same-host')).toBe('written');
  });

  it('drops every machine\'s answer when a worktree is removed with no place named', async () => {
    const distro = wslTarget('Ubuntu');
    const host = sshHostTarget('host-a');
    await adapter.ensureTrust(worktree, distro);
    await adapter.ensureTrust(worktree, host);
    build({ cliTarget: distro, ptySessionId: 'distro-before' });
    build({ cliTarget: host, ptySessionId: 'host-before' });
    expect(adapter.takeSpawnFolderTrust('distro-before')).toBe('written');
    expect(adapter.takeSpawnFolderTrust('host-before')).toBe('written');
    await adapter.onWorktreeRemoved(worktree);
    build({ cliTarget: distro, ptySessionId: 'distro-after' });
    build({ cliTarget: host, ptySessionId: 'host-after' });
    expect(adapter.takeSpawnFolderTrust('distro-after')).toBe('unknown');
    expect(adapter.takeSpawnFolderTrust('host-after')).toBe('unknown');
  });

  it('keeps nothing for a command released unspawned, or built with no session', async () => {
    await adapter.ensureTrust(worktree);
    build();
    adapter.removeHooks(worktree, 'session-1');
    expect(adapter.takeSpawnFolderTrust('session-1')).toBeNull();
    build({ ptySessionId: undefined });
    expect(adapter.takeSpawnFolderTrust('undefined')).toBeNull();
  });

  it('forgets a removed worktree, so a new one at its path never inherits the answer', async () => {
    await adapter.ensureTrust(worktree);
    await adapter.onWorktreeRemoved(worktree);
    build();
    expect(adapter.takeSpawnFolderTrust('session-1')).toBe('unknown');
  });
});
