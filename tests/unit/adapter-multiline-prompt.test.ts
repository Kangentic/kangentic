/**
 * Regression guard: every adapter that accepts a `prompt` argument must pass
 * `{ multiline: true }` to `quoteArg` so multi-line XML task envelopes
 * survive shell delivery under bash/zsh/fish.
 *
 * History: prior to this branch, all adapters stripped newlines before shell
 * quoting because `quoteArg` defaults to sanitization mode. The fix adds a
 * `{ multiline?: boolean }` option to `quoteArg` and opts the prompt arg in
 * to multiline mode. Dropping the option from any adapter regresses prompt
 * delivery for tasks with multi-line descriptions.
 *
 * Coverage: codex, aider, opencode, droid, warp, ollama, grok, antigravity, hermes.
 * (claude, gemini, copilot, qwen-code are covered in their own test files. Kimi
 * Code is the opposite case: it takes no prompt on its command line, and its
 * test below holds the prompt off it.)
 *
 * Strategy: build the command with `shell: 'bash'` and a multi-line XML
 * prompt, then assert that the built command still contains a newline from
 * inside the XML. If `{ multiline: true }` is missing, `quoteArg` calls
 * `sanitizeForPty` first, which collapses all newlines to spaces - so the
 * newline assertion fails immediately on regression.
 *
 * File writes are suppressed by vi.mock for hook-managers that have side
 * effects. Adapters without hook side effects (warp, droid, opencode) need
 * no mocking.
 */
import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Suppress hook-manager file I/O for adapters that write settings on spawn
// ---------------------------------------------------------------------------

// Codex builds hooks into a projectRoot directory on spawn - mock to skip it.
vi.mock('../../src/main/agent/adapters/codex/hook-manager', () => ({
  buildHooks: vi.fn(),
  removeHooks: vi.fn(),
}));

// OpenCode installs a plugin file on spawn - mock to skip it.
vi.mock('../../src/main/agent/adapters/opencode/hook-manager', () => ({
  buildHooks: vi.fn(),
  removeHooks: vi.fn(),
  OPENCODE_HOOK_EVENTS: {},
}));

// bridge-utils is used by some adapters during hook injection - stub the path.
vi.mock('../../src/main/agent/shared/bridge-utils', () => ({
  resolveBridgeScript: vi.fn((name: string) => `/fake/scripts/${name}.js`),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { CodexCommandBuilder } from '../../src/main/agent/adapters/codex';
import { AiderAdapter } from '../../src/main/agent/adapters/aider';
import { OpenCodeCommandBuilder } from '../../src/main/agent/adapters/opencode';
import { KimiCommandBuilder } from '../../src/main/agent/adapters/kimi';
import { DroidCommandBuilder } from '../../src/main/agent/adapters/droid';
import { WarpAdapter } from '../../src/main/agent/adapters/warp';
import { OllamaAdapter } from '../../src/main/agent/adapters/ollama';
import { GrokCommandBuilder } from '../../src/main/agent/adapters/grok';
import { AntigravityCommandBuilder } from '../../src/main/agent/adapters/antigravity';
import { HermesAdapter } from '../../src/main/agent/adapters/hermes';

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

/**
 * Multi-line XML task envelope - simulates a real task with markdown
 * description. Mirrors the format buildTaskXml emits today: the open and
 * close <description> tags sit on their own lines for readability when the
 * body is multi-line.
 */
const MULTILINE_XML = '<task>\n  <title>Fix login</title>\n  <description>\nStep 1.\n\nStep 2.\n  </description>\n</task>';

/** The embedded newline we expect to survive quoting under bash. */
const EXPECTED_FRAGMENT = '\n  <title>Fix login</title>';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Adapter multiline prompt - regression guard for { multiline: true }', () => {
  it('Hermes preserves newlines when the caller supplies no per-launch query file', () => {
    const command = new HermesAdapter().buildCommand({
      agentPath: '/usr/bin/hermes',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain('--query=');
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('CodexCommandBuilder preserves newlines in prompt under bash', () => {
    const builder = new CodexCommandBuilder();
    const command = builder.buildCodexCommand({
      codexPath: '/usr/bin/codex',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('CodexCommandBuilder keeps the prompt multiline under PowerShell, since the chokepoint owns the .cmd decision', () => {
    // The narrow form of the #353 fix flattened here, in the builder, whenever
    // the head was a .cmd and the shell was PowerShell. That moved to
    // resolveShimLaunch (src/main/agent/shared/shim-launch.ts), which runs at
    // every spawn chokepoint and either swaps in the sibling shim that carries
    // newlines or flattens the prompt before any builder sees it. So the head
    // a builder receives is already safe for the shell, and every adapter can
    // keep one unconditional multiline contract instead of fourteen copies of
    // a Windows packaging rule. Delivery through a REAL .cmd shim is pinned by
    // tests/unit/windows-cmd-shim-multiline-prompt.test.ts.
    const builder = new CodexCommandBuilder();
    const command = builder.buildCodexCommand({
      codexPath: 'C:/Users/dev/AppData/Roaming/npm/codex.ps1',
      taskId: 'task-1',
      cwd: 'C:/project',
      permissionMode: 'default',
      shell: 'powershell',
      prompt: MULTILINE_XML,
    });

    // PowerShell's own escape for a newline, which its parser expands back
    // before the child sees the argument.
    expect(command).toContain('`n');
    expect(command).not.toContain('\n');
  });

  it('CodexCommandBuilder keeps the prompt multiline under PowerShell even when codexPath is still the .cmd head', () => {
    // The deleted `usesPowerShellCmdShim` predicate flattened only when BOTH
    // the shell was PowerShell AND codexPath ended in .cmd. The case above
    // uses a .ps1 path, which never matched that predicate either, so it
    // would pass whether or not the deleted branch came back. This is the
    // one case a reverted flatten actually trips: a .cmd head under
    // PowerShell. It runs on every CI OS, unlike the real-shim coverage in
    // tests/unit/windows-cmd-shim-multiline-prompt.test.ts, which is
    // describe.runIf(IS_WINDOWS) and skipped on Linux CI.
    const builder = new CodexCommandBuilder();
    const command = builder.buildCodexCommand({
      codexPath: 'C:/Users/dev/AppData/Roaming/npm/codex.cmd',
      taskId: 'task-1',
      cwd: 'C:/project',
      permissionMode: 'default',
      shell: 'powershell',
      prompt: MULTILINE_XML,
    });

    expect(command).toContain('`n');
    expect(command).not.toContain('\n');
  });

  it('AiderAdapter.buildCommand preserves newlines in prompt under bash', () => {
    const adapter = new AiderAdapter();
    const command = adapter.buildCommand({
      agentPath: '/usr/bin/aider',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('OpenCodeCommandBuilder preserves newlines in prompt under bash', () => {
    const builder = new OpenCodeCommandBuilder();
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  // Kimi Code takes no prompt on an interactive launch (a positional argument
  // is an unknown command, and `-p` runs one prompt and exits), so the engine
  // types the opening in. The guard here is the inverse of the others': a
  // prompt that reached the command line would run the wrong way.
  it('KimiCommandBuilder keeps the prompt off the command line', () => {
    const builder = new KimiCommandBuilder();
    const command = builder.buildKimiCommand({
      kimiPath: '/usr/bin/kimi',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).not.toContain('Fix login');
    expect(command).not.toContain('\n');
  });

  it('DroidCommandBuilder preserves newlines in prompt under bash', () => {
    const builder = new DroidCommandBuilder();
    const command = builder.buildDroidCommand({
      droidPath: '/usr/bin/droid',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('WarpAdapter.buildCommand preserves newlines in prompt under bash', () => {
    const adapter = new WarpAdapter();
    const command = adapter.buildCommand({
      agentPath: '/usr/bin/oz',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('AntigravityCommandBuilder preserves newlines in prompt under bash', () => {
    // No eventsOutputPath / MCP options, so the builder performs no file I/O.
    const builder = new AntigravityCommandBuilder();
    const command = builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('OllamaAdapter.buildCommand preserves newlines in prompt under bash', () => {
    const adapter = new OllamaAdapter();
    const command = adapter.buildCommand({
      agentPath: '/usr/bin/ollama',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });

  it('GrokCommandBuilder preserves newlines in prompt under bash', () => {
    // No eventsOutputPath / MCP options, so the builder's gated file writes
    // (hooks file, config block) are never reached - no mocking needed.
    const builder = new GrokCommandBuilder();
    const command = builder.buildGrokCommand({
      grokPath: '/usr/bin/grok',
      taskId: 'task-1',
      cwd: '/project',
      permissionMode: 'default',
      shell: 'bash',
      prompt: MULTILINE_XML,
    });
    expect(command).toContain(EXPECTED_FRAGMENT);
  });
});
