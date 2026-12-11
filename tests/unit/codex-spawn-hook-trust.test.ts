/**
 * Sentry DESKTOP-4C: a Codex start stopped at "Hooks need review" and no tag said whether the
 * spawn had passed hooks Codex confirmed. `CodexAdapter.buildCommand` now records a
 * `SpawnHookTrust` word per session. These tests pin the words that depend on wiring across the
 * command builder and the trust check: the hook script that could not be written, the SSH host's
 * own read, and the reads that never ran or threw.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CodexAdapter } from '../../src/main/agent/adapters/codex';
import { CodexCommandBuilder } from '../../src/main/agent/adapters/codex/command-builder';
import { CodexHelpFeaturesCache } from '../../src/main/agent/adapters/codex/help-features';
import { CodexHookTrustCheck } from '../../src/main/agent/adapters/codex/hook-trust';
import type { CodexHookDefinition, CodexHookTrustEntry } from '../../src/main/agent/adapters/codex/hook-manager';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';

const CODEX_PATH = '/usr/bin/codex';
const HOST_ID = 'host-1';

const sshTarget = {
  kind: 'ssh',
  hostId: HOST_ID,
  home: '/home/dev',
  shellName: 'bash',
  localHome: '',
  roots: [],
  linuxCliPath: '/home/dev/.local/bin/codex',
} as const;

/** Entries a confirming read answers for the definitions it was asked about. */
function confirmingEntries(definitions: readonly CodexHookDefinition[]): CodexHookTrustEntry[] {
  return definitions.map((_definition, index) => ({
    key: `/<session-flags>/config.toml:hook_${index}:0:0`,
    hash: `sha256:${String(index).repeat(64).slice(0, 64)}`,
  }));
}

/** A trust check whose local read confirms, and whose host read answers `hostRead`. */
function trustCheck(options: {
  localConfirms: boolean;
  hostRead?: (definitions: readonly CodexHookDefinition[]) => Promise<CodexHookTrustEntry[] | null>;
}): CodexHookTrustCheck {
  return new CodexHookTrustCheck(
    async (_codexPath, definitions) => (options.localConfirms ? confirmingEntries(definitions) : null),
    () => 'stamp',
    Date.now,
    async (_place, definitions) => (options.hostRead ? options.hostRead(definitions) : null),
  );
}

describe('CodexAdapter spawn hook trust', () => {
  let adapter: CodexAdapter;
  let tempDir: string;

  beforeEach(() => {
    adapter = new CodexAdapter();
    // No `codex --help` runs here.
    Object.assign(adapter, { helpFeatures: new CodexHelpFeaturesCache(async () => '', async () => null) });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-spawn-hook-trust-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function optionsFor(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
    return {
      agentPath: CODEX_PATH,
      taskId: 'task-001',
      cwd: tempDir,
      permissionMode: 'default',
      eventsOutputPath: path.join(tempDir, 'sessions', 'session-1', 'events.jsonl'),
      ptySessionId: 'session-1',
      ...overrides,
    };
  }

  async function installLocalCheck(check: CodexHookTrustCheck): Promise<void> {
    Object.assign(adapter, { hookTrust: check });
    check.start(CODEX_PATH);
    await check.settle(1000);
  }

  describe('a confirming check and a workspace the hook script cannot be written into', () => {
    it('records setup_failed and passes no hooks', async () => {
      await installLocalCheck(trustCheck({ localConfirms: true }));
      // A regular file where the `.kangentic` folder must go, so the bridge copy cannot be made.
      fs.writeFileSync(path.join(tempDir, '.kangentic'), 'not a folder');
      const command = adapter.buildCommand(optionsFor());
      expect(command).not.toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('setup_failed');
    });

    it('reports hooksPassed false there and true once the workspace is writable', async () => {
      const check = trustCheck({ localConfirms: true });
      await installLocalCheck(check);
      const builder = new CodexCommandBuilder();
      const buildOptions = {
        codexPath: CODEX_PATH,
        taskId: 'task-001',
        cwd: tempDir,
        permissionMode: 'default' as const,
        eventsOutputPath: path.join(tempDir, 'sessions', 'session-1', 'events.jsonl'),
        codexHookStateOverride: check.stateOverrideFor(CODEX_PATH),
      };
      expect(buildOptions.codexHookStateOverride).not.toBeNull();

      fs.writeFileSync(path.join(tempDir, '.kangentic'), 'not a folder');
      expect(builder.buildCodexCommandWithHooks(buildOptions).hooksPassed).toBe(false);

      fs.rmSync(path.join(tempDir, '.kangentic'), { force: true });
      const passed = builder.buildCodexCommandWithHooks(buildOptions);
      expect(passed.hooksPassed).toBe(true);
      expect(passed.command).toContain('hooks.state=');
    });
  });

  describe('a Codex on an SSH host', () => {
    it('records confirmed when the host read confirms, whatever this machine read', async () => {
      const check = trustCheck({ localConfirms: false, hostRead: async (definitions) => confirmingEntries(definitions) });
      Object.assign(adapter, { hookTrust: check });
      check.startOnHost(sshTarget, '0.175.0');
      await check.settle(1000);
      const command = adapter.buildCommand(optionsFor({ cliTarget: sshTarget }));
      expect(command).toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('confirmed');
    });

    it('records the host\'s not_confirmed, not the confirming local read\'s word', async () => {
      const check = trustCheck({ localConfirms: true, hostRead: async () => null });
      await installLocalCheck(check);
      check.startOnHost(sshTarget, '0.175.0');
      await check.settle(1000);
      expect(check.trustStateFor(CODEX_PATH)).toBe('confirmed');
      const command = adapter.buildCommand(optionsFor({ cliTarget: sshTarget }));
      expect(command).not.toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('not_confirmed');
    });

    it('records the host\'s unread when no host read ran, not the confirming local read\'s word', async () => {
      const check = trustCheck({ localConfirms: true });
      await installLocalCheck(check);
      const command = adapter.buildCommand(optionsFor({ cliTarget: sshTarget }));
      expect(command).not.toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('unread');
    });
  });

  describe('a local check that never confirmed', () => {
    it('records unread for a check that was never started', () => {
      Object.assign(adapter, { hookTrust: trustCheck({ localConfirms: true }) });
      const command = adapter.buildCommand(optionsFor());
      expect(command).not.toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('unread');
    });

    it('records read_failed for a reader that throws', async () => {
      const throwing = new CodexHookTrustCheck(async () => {
        throw new Error('app-server failed');
      }, () => 'stamp');
      await installLocalCheck(throwing);
      const command = adapter.buildCommand(optionsFor());
      expect(command).not.toContain('hooks.state=');
      expect(adapter.takeSpawnHookTrust('session-1')).toBe('read_failed');
    });
  });

  it('leaves no entry for a build with no ptySessionId', async () => {
    await installLocalCheck(trustCheck({ localConfirms: true }));
    adapter.buildCommand(optionsFor({ ptySessionId: undefined }));
    expect(adapter.takeSpawnHookTrust('session-1')).toBeNull();
    expect(adapter.takeSpawnHookTrust('undefined')).toBeNull();
  });
});
