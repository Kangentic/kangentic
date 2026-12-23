/**
 * `--safe-mode` on a Claude Code too old to know it (Sentry DESKTOP-4E): 2.1.138 answered every
 * background run with `unknown option`. Each caller is driven through the real adapter detection,
 * with only the processes replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const doubles = vi.hoisted(() => ({
  detected: { found: true, path: '/usr/bin/claude', version: null as string | null, remembered: undefined as boolean | undefined },
  runClaudeCli: vi.fn(),
  spawnCli: vi.fn(),
  spawnOffMainPty: vi.fn(),
}));

vi.mock('../../src/main/agent/adapters/claude/detector', () => ({
  ClaudeDetector: class {
    onCliReplaced(): void { /* nothing is replaced here */ }
    invalidateCache(): void { /* nothing is cached here */ }
    async detect(): Promise<unknown> { return { ...doubles.detected }; }
  },
}));
vi.mock('../../src/main/agent/adapters/claude/cli-run', () => ({ runClaudeCli: doubles.runClaudeCli }));
vi.mock('../../src/main/agent/shared/cli-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/cli-print')>(),
  spawnCli: doubles.spawnCli,
}));
vi.mock('../../src/main/utility-process/off-main-pty', () => ({ spawnOffMainPty: doubles.spawnOffMainPty }));
// The picker trusts its scratch folder in the real ~/.claude.json.
vi.mock('../../src/main/agent/adapters/claude/trust-manager', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/adapters/claude/trust-manager')>(),
  ensureWorktreeTrust: vi.fn(async () => undefined),
}));

import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { CLAUDE_ACCOUNT_SUPPORT } from '../../src/main/agent/adapters/claude/accounts';
import {
  probeModelPickerModels,
  resetModelPickerProbeForTests,
  setModelPickerProbeScanFileForTests,
} from '../../src/main/agent/adapters/claude/model-picker-probe';
import { EmptyUsageReadError, PlanCheckError, type FolderAccountSupport } from '../../src/main/accounts/account-support';

let nextCli = 0;
let cliPath: string;
let scanDirectory: string;

function support(): FolderAccountSupport {
  if (CLAUDE_ACCOUNT_SUPPORT.kind !== 'folder') throw new Error('Claude is a folder account');
  return CLAUDE_ACCOUNT_SUPPORT;
}

/** Detects a Claude of `version` at this test's own path, as a start or a usage read does first. */
async function detectClaude(version: string | null, remembered?: boolean): Promise<void> {
  doubles.detected = { found: true, path: cliPath, version, remembered };
  await new ClaudeAdapter().detect();
}

/** Every argument list a process was asked to start with. */
function startedWith(): unknown[][] {
  return [
    ...doubles.runClaudeCli.mock.calls.map((call) => call[1] as unknown[]),
    ...doubles.spawnCli.mock.calls.map((call) => call[1] as unknown[]),
    ...doubles.spawnOffMainPty.mock.calls.map((call) => call[1] as unknown[]),
  ];
}

beforeEach(() => {
  nextCli += 1;
  cliPath = `/mock/${nextCli}/claude`;
  scanDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-safe-mode-'));
  resetModelPickerProbeForTests();
  setModelPickerProbeScanFileForTests(path.join(scanDirectory, 'last-scan.json'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const start of [doubles.runClaudeCli, doubles.spawnCli, doubles.spawnOffMainPty]) {
    start.mockReset();
    // Each run stops where it would start a process: only what it asked for is read here.
    start.mockImplementation(() => { throw new Error('no process starts in this test'); });
  }
});

afterEach(() => {
  resetModelPickerProbeForTests();
  vi.restoreAllMocks();
  fs.rmSync(scanDirectory, { recursive: true, force: true });
});

describe('a Claude Code older than 2.1.169', () => {
  it.each(['2.1.138', '2.1.168', '1.0.128'])('starts none of the four background runs on %s', async (version) => {
    await detectClaude(version);

    const usage = await support().readIdleUsage?.(cliPath, null).catch((error: unknown) => error);
    expect(usage).toBeInstanceOf(EmptyUsageReadError);
    expect((usage as EmptyUsageReadError).reason).toBe('cli-too-old');
    await expect(support().checkPlan?.(cliPath, null)).rejects.toBeInstanceOf(PlanCheckError);
    // The handshake must not fall through to the picker, which passes the flag too.
    await expect(probeModelPickerModels(cliPath)).resolves.toBeUndefined();

    expect(startedWith()).toEqual([]);
  });
});

describe('a Claude Code that takes --safe-mode, or one whose version nobody knows', () => {
  it.each([
    { label: '2.1.169', detect: () => detectClaude('2.1.169') },
    { label: '2.2.0', detect: () => detectClaude('2.2.0') },
    { label: 'no version read', detect: () => detectClaude(null) },
    { label: 'a version it cannot read', detect: () => detectClaude('nightly') },
    { label: 'a CLI nothing detected', detect: async () => undefined },
    // An earlier launch's answer can name a CLI an update has replaced since.
    { label: 'an old version only remembered', detect: () => detectClaude('2.1.138', true) },
    { label: 'an old CLI updated in place', detect: async () => { await detectClaude('2.1.138'); await detectClaude('2.1.169'); } },
    { label: 'an old CLI replaced by one whose version nobody could read', detect: async () => { await detectClaude('2.1.138'); await detectClaude(null); } },
  ])('passes the flag from every caller: $label', async ({ detect }) => {
    await detect();

    await support().readIdleUsage?.(cliPath, null).catch(() => undefined);
    await support().checkPlan?.(cliPath, null).catch(() => undefined);
    await probeModelPickerModels(cliPath);

    const started = startedWith();
    // The usage read, the plan check, the handshake, and the picker the failed handshake falls to.
    expect(started).toHaveLength(4);
    for (const startArguments of started) expect(startArguments).toContain('--safe-mode');
  });
});
