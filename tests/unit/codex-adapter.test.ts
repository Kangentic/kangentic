/**
 * Unit tests for CodexAdapter - command building, permission mapping,
 * hook management, event parsing, and template interpolation.
 *
 * These test the adapter's public API which exercises the internal
 * buildCodexCommand, mapPermissionMode, buildHooks, and
 * removeHooks functions.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
/**
 * Lets one test decide what `resolveCliTarget` answers for a Codex in a WSL
 * distro. Unset, every call goes to the real function.
 */
const cliTargetOverride = vi.hoisted(() => ({ resolve: null as null | (() => Promise<unknown>) }));
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return {
    ...original,
    resolveCliTarget: (...args: Parameters<typeof original.resolveCliTarget>) =>
      (cliTargetOverride.resolve ? cliTargetOverride.resolve() : original.resolveCliTarget(...args)),
  };
});

import { CodexAdapter } from '../../src/main/agent/adapters/codex';
import { CodexSessionHistoryParser } from '../../src/main/agent/adapters/codex/session-history-parser';
import { resetCodexResultCursorsForTests } from '../../src/main/agent/adapters/codex/transcript-usage';
import { CodexModelCatalogCache, type CodexModelCatalog } from '../../src/main/agent/adapters/codex/model-catalog';
import { CodexHelpFeaturesCache, type CodexHelpFeatures } from '../../src/main/agent/adapters/codex/help-features';
import { CodexHookTrustCheck } from '../../src/main/agent/adapters/codex/hook-trust';
import type { AgentInfo, SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import { cliPathForTarget, type CliPlace } from '../../src/main/agent/shared/cli-target';
import { SessionIdManager, SessionIdScanner } from '../../src/main/pty/lifecycle/session-id-manager';
import {
  agentDisplayName,
  agentShortName,
  agentInstallUrl,
} from '../../src/renderer/utils/agent-display-name';

describe('CodexAdapter session-id login evidence', () => {
  it('exposes the Codex login check, which asks nothing for a CLI it has no path to', async () => {
    const { loginEvidence } = new CodexAdapter().runtime.sessionId;
    expect(loginEvidence).toBeTypeOf('function');
    await expect(loginEvidence!({ cliPath: null })).resolves.toBe('unknown');
  });

  it('declares that its conversation starts at the first prompt, which Claude does not', async () => {
    const { ClaudeAdapter } = await import('../../src/main/agent/adapters/claude/claude-adapter');
    expect(new CodexAdapter().runtime.sessionId.conversationStartsAtFirstPrompt).toBe(true);
    expect(new ClaudeAdapter().runtime.sessionId?.conversationStartsAtFirstPrompt).toBeUndefined();
  });
});

function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/codex',
    taskId: 'task-001',
    cwd: '/home/dev/project',
    permissionMode: 'default',
    ...overrides,
  };
}

/**
 * The adapter's private collaborators, narrowed to what the trust wiring tests
 * replace. `detector` would otherwise probe the machine's own Codex, and
 * `hookTrust` and `modelCatalog` would each start a real `codex app-server`.
 */
interface CodexAdapterInternals {
  detector: {
    detect: (overridePath?: string | null) => Promise<AgentInfo>;
    getCachedVersion: (cliPath?: string | null) => string | null;
    getCachedPath: () => string | null;
    liveFoundPaths: () => string[];
  };
  hookTrust: {
    start: (codexPath: string, wslRead?: unknown) => void;
    settle: (timeoutMs: number) => Promise<void>;
    stateOverrideFor: (codexPath: string) => string | null;
  };
  modelCatalog: CodexModelCatalogCache;
  helpFeatures: CodexHelpFeaturesCache;
}

/** What the help of a Codex that lists `--approve-for-me` reads as (0.171.0 and later). */
const REVIEWER_FEATURES: CodexHelpFeatures = { modelOverride: true, approveForMe: true, execApproveForMe: true };

function internalsOf(adapter: CodexAdapter): CodexAdapterInternals {
  return adapter as unknown as CodexAdapterInternals;
}

/**
 * Give `adapter` a model list cache whose read answers `catalog` without an
 * app-server, through the cache's own reader parameter, and start its read for
 * /usr/bin/codex.
 */
async function seedModelList(adapter: CodexAdapter, catalog: CodexModelCatalog): Promise<void> {
  const cache = new CodexModelCatalogCache(async () => catalog);
  Object.assign(adapter, { modelCatalog: cache });
  cache.start('/usr/bin/codex');
  await cache.settle(1000);
}

describe('Codex Adapter', () => {
  let adapter: CodexAdapter;

  beforeEach(() => {
    adapter = new CodexAdapter();
    // No `codex --help` runs here: a detect's help read answers an empty help, on this machine.
    Object.assign(adapter, { helpFeatures: new CodexHelpFeaturesCache(async () => '', async () => null) });
  });

  describe('adapter identity', () => {
    it('has correct name and sessionType', () => {
      expect(adapter.name).toBe('codex');
      expect(adapter.sessionType).toBe('codex_agent');
    });
  });

  describe('buildCommand - new session', () => {
    it('builds basic command with working directory and approval flags', () => {
      const command = adapter.buildCommand(makeOptions());
      expect(command).toContain('/usr/bin/codex');
      expect(command).toContain('-C');
      expect(command).toContain('/home/dev/project');
      expect(command).toContain('--sandbox');
      expect(command).toContain('--ask-for-approval');
    });

    it('includes prompt as positional argument', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'fix the bug' }));
      expect(command).toContain('fix the bug');
      // Prompt should NOT be preceded by -- (unlike Claude which uses end-of-options)
      expect(command).not.toContain(' -- ');
    });

    it('runs a non-interactive session as codex exec, which takes no approval flag', () => {
      // `-q --json` came from the retired TypeScript CLI; codex-cli 0.163.0's
      // `--help` lists neither, and `codex exec --help` lists no `-a`.
      const command = adapter.buildCommand(makeOptions({ nonInteractive: true, shell: 'bash', prompt: 'go' }));
      expect(command).toMatch(/^\/usr\/bin\/codex exec -C /);
      expect(command).toContain('--sandbox workspace-write');
      expect(command).not.toContain('--ask-for-approval');
      expect(command).not.toContain('-q');
      expect(command).not.toContain('--json');
    });

    it('resumes a non-interactive session as codex exec resume, its sandbox as a config override and no -C', () => {
      // `codex exec resume --help` (0.163.0) lists neither -C nor -s.
      const command = adapter.buildCommand(makeOptions({
        nonInteractive: true, resume: true, sessionId: 'sess-1', permissionMode: 'plan', shell: 'bash',
      }));
      expect(command).toMatch(/^\/usr\/bin\/codex exec resume sess-1 /);
      expect(command).toContain("-c 'sandbox_mode=read-only'");
      expect(command).not.toContain(' -C ');
      expect(command).not.toContain('--sandbox');
      expect(command).not.toContain('--ask-for-approval');
    });

    it('runs dontAsk read-only on both non-interactive forms, as plan does', () => {
      const exec = adapter.buildCommand(makeOptions({ nonInteractive: true, permissionMode: 'dontAsk', shell: 'bash', prompt: 'go' }));
      expect(exec).toContain('--sandbox read-only');
      expect(exec).not.toContain('workspace-write');
      expect(exec).not.toContain('--ask-for-approval');
      const resume = adapter.buildCommand(makeOptions({
        nonInteractive: true, resume: true, sessionId: 'sess-1', permissionMode: 'dontAsk', shell: 'bash',
      }));
      expect(resume).toContain("-c 'sandbox_mode=read-only'");
      expect(resume).not.toContain('workspace-write');
      expect(resume).not.toContain('--sandbox');
    });

    it('quotes the resume sandbox override for the session shell, bare inside one pair of quotes', () => {
      for (const shell of ['powershell', 'cmd.exe']) {
        const command = adapter.buildCommand(makeOptions({
          nonInteractive: true, resume: true, sessionId: 'sess-1', permissionMode: 'default', shell,
        }));
        expect(command, `resume override under ${shell}`).toContain('-c "sandbox_mode=workspace-write"');
        expect(command).not.toContain('\\"');
      }
    });

    it('keeps the bypass flag on both non-interactive forms', () => {
      for (const resume of [false, true]) {
        const command = adapter.buildCommand(makeOptions({
          nonInteractive: true, resume, sessionId: 'sess-1', permissionMode: 'bypassPermissions', shell: 'bash',
        }));
        expect(command).toContain('--dangerously-bypass-approvals-and-sandbox');
        expect(command).not.toContain('sandbox_mode');
      }
    });

    it('adds --disable apps when the disableApps launch option is enabled', () => {
      const command = adapter.buildCommand(makeOptions({ launchOptions: { disableApps: true } }));
      expect(command).toContain('--disable apps');
    });

    it('omits --disable apps when the disableApps launch option is false', () => {
      const command = adapter.buildCommand(makeOptions({ launchOptions: { disableApps: false } }));
      expect(command).not.toContain('--disable');
    });

    it('omits --disable apps when no launch options are provided', () => {
      const command = adapter.buildCommand(makeOptions());
      expect(command).not.toContain('--disable');
    });
  });

  describe('buildCommand - reasoning effort', () => {
    /** Give the adapter a model list for /usr/bin/codex, as a finished `model/list` read would. */
    async function seedCatalog(effortsByModel: Record<string, string[]>): Promise<void> {
      const effortLevels = [...new Set(Object.values(effortsByModel).flat())];
      await seedModelList(adapter, { models: Object.keys(effortsByModel), displayNames: {}, effortLevels, effortsByModel });
    }

    it('passes a listed effort as -c model_reasoning_effort on a new session, a resume and an exec run', async () => {
      await seedCatalog({ 'model-a': ['low', 'high'] });
      for (const overrides of [{}, { resume: true, sessionId: 'sess-1' }, { nonInteractive: true }]) {
        const command = adapter.buildCommand(makeOptions({ ...overrides, effort: 'high', shell: 'bash' }));
        expect(command).toContain("-c 'model_reasoning_effort=high'");
      }
    });

    it('places the effort before the prompt, which is the last argument', async () => {
      await seedCatalog({ 'model-a': ['low'] });
      const command = adapter.buildCommand(makeOptions({ effort: 'low', prompt: 'do it', shell: 'bash' }));
      expect(command.indexOf('model_reasoning_effort=low')).toBeLessThan(command.indexOf("'do it'"));
    });

    it('leaves the effort out with no model list, so a level set for another agent changes nothing', () => {
      // Codex ignored the effort before; a column whose agent changed keeps it.
      const command = adapter.buildCommand(makeOptions({ effort: 'max', shell: 'bash' }));
      expect(command).not.toContain('model_reasoning_effort');
    });

    it('checks the level against the chosen model, else against every listed model', async () => {
      await seedCatalog({ 'model-a': ['low', 'medium'], 'model-b': ['high'] });
      expect(adapter.buildCommand(makeOptions({ model: 'model-a', effort: 'high', shell: 'bash' }))).not.toContain('model_reasoning_effort');
      expect(adapter.buildCommand(makeOptions({ model: 'model-b', effort: 'high', shell: 'bash' }))).toContain('model_reasoning_effort=high');
      expect(adapter.buildCommand(makeOptions({ effort: 'high', shell: 'bash' }))).toContain('model_reasoning_effort=high');
      expect(adapter.buildCommand(makeOptions({ model: 'typed-in-model', effort: 'medium', shell: 'bash' }))).toContain('model_reasoning_effort=medium');
      expect(adapter.buildCommand(makeOptions({ effort: 'max', shell: 'bash' }))).not.toContain('model_reasoning_effort');
    });

    it('drops an effort that is not one bare token, rather than quoting it into TOML', async () => {
      await seedCatalog({ 'model-a': ['very high', 'high"', "x'y", 'a=b'] });
      for (const effort of ['', '   ', 'very high', 'high"', "x'y", 'a=b']) {
        const command = adapter.buildCommand(makeOptions({ effort, shell: 'bash' }));
        expect(command).not.toContain('model_reasoning_effort');
      }
    });

    it('waits for the model list read in ensureTrust, beside the hook trust read', async () => {
      const settle = vi.spyOn(internalsOf(adapter).modelCatalog, 'settle').mockResolvedValue(undefined);
      vi.spyOn(internalsOf(adapter).hookTrust, 'settle').mockResolvedValue(undefined);
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-effort-trust-'));
      const previousHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = home;
      try {
        await adapter.ensureTrust(path.join(home, 'project'));
        expect(settle).toHaveBeenCalledWith(8000);
      } finally {
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        vi.restoreAllMocks();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe('getInjectionSequence - a live /model line', () => {
    const CATALOG: CodexModelCatalog = {
      models: ['model-a', 'model-b'],
      displayNames: {},
      effortLevels: ['low', 'medium', 'high'],
      effortsByModel: { 'model-a': ['low', 'medium'], 'model-b': ['high'] },
    };

    /** A live detection of /usr/bin/codex at `version`, with `catalog` read for it. */
    async function liveCodex(version: string | null, catalog: CodexModelCatalog | null = CATALOG): Promise<void> {
      if (catalog) await seedModelList(adapter, catalog);
      const { detector } = internalsOf(adapter);
      vi.spyOn(detector, 'getCachedVersion').mockReturnValue(version);
      vi.spyOn(detector, 'getCachedPath').mockReturnValue('/usr/bin/codex');
    }

    afterEach(() => vi.restoreAllMocks());

    it('types the model with the session effort when the new model lists it', async () => {
      await liveCodex('0.174.0');
      expect(adapter.getInjectionSequence({ model: 'model-b', modelChanged: true, effort: 'high', effortChanged: false }))
        .toEqual(['/model model-b --reasoning=high']);
    });

    it('types the model alone when it does not list the session effort, or there is none', async () => {
      await liveCodex('0.174.0');
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: true, effort: 'high', effortChanged: true }))
        .toEqual(['/model model-a']);
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: true, effort: null, effortChanged: false }))
        .toEqual(['/model model-a']);
    });

    it('types an effort change with no model, so Codex keeps the one it is on', async () => {
      await liveCodex('0.174.0');
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: false, effort: 'low', effortChanged: true }))
        .toEqual(['/model --reasoning=low']);
      // No model known: any listed model's level goes through, as at a spawn.
      expect(adapter.getInjectionSequence({ model: null, modelChanged: false, effort: 'high', effortChanged: true }))
        .toEqual(['/model --reasoning=high']);
    });

    it('types nothing Codex would answer with an error', async () => {
      await liveCodex('0.174.0');
      for (const spec of [
        { model: 'typed-in-model', modelChanged: true, effort: null, effortChanged: false },
        { model: null, modelChanged: true, effort: 'low', effortChanged: false },
        { model: 'model-a', modelChanged: false, effort: 'high', effortChanged: true },
        { model: 'model-a', modelChanged: false, effort: 'max', effortChanged: true },
        { model: 'model-a', modelChanged: false, effort: null, effortChanged: true },
        { model: 'model-a', modelChanged: false, effort: 'low', effortChanged: false },
      ]) {
        expect(adapter.getInjectionSequence(spec)).toEqual([]);
      }
    });

    it('types nothing that is not one plain argument, whatever the list holds', async () => {
      await liveCodex('0.174.0', {
        models: ['two words', '--speed=fast', 'model-a'],
        displayNames: {},
        effortLevels: ['very high'],
        effortsByModel: { 'two words': ['very high'], '--speed=fast': [], 'model-a': ['very high'] },
      });
      expect(adapter.getInjectionSequence({ model: 'two words', modelChanged: true, effort: null, effortChanged: false })).toEqual([]);
      expect(adapter.getInjectionSequence({ model: '--speed=fast', modelChanged: true, effort: null, effortChanged: false })).toEqual([]);
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: false, effort: 'very high', effortChanged: true })).toEqual([]);
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: true, effort: 'very high', effortChanged: false })).toEqual(['/model model-a']);
    });

    it('types only for a Codex whose /model takes arguments, 0.164.0 on', async () => {
      const change = { model: 'model-a', modelChanged: true, effort: null, effortChanged: false };
      for (const version of ['0.164.0', '0.171.0', '0.176.0-alpha.30', '1.0.0']) {
        await liveCodex(version);
        expect(adapter.getInjectionSequence(change)).toEqual(['/model model-a']);
        vi.restoreAllMocks();
      }
      // An older /model opens a picker, which the line's Enter would answer.
      for (const version of ['0.163.0', '0.128.0', '0.164.0-alpha.2', '', 'unknown', null]) {
        await liveCodex(version);
        expect(adapter.getInjectionSequence(change)).toEqual([]);
        vi.restoreAllMocks();
      }
    });

    it('types nothing before the model list is read', async () => {
      await liveCodex('0.174.0', null);
      expect(adapter.getInjectionSequence({ model: 'model-a', modelChanged: true, effort: null, effortChanged: false })).toEqual([]);
    });
  });

  describe('buildCommand - embedded app-server', () => {
    // Since 0.157 an interactive codex runs inside a shared app-server daemon
    // that keeps the environment it started with, unless a `-c` override other
    // than a feature boolean forces embedded mode (`config_exclusion` in
    // codex-rs/tui/src/daemon_startup.rs, 0.163.0). The events path, the task
    // tag and the MCP token all ride this session's environment, so every form
    // must carry one such override even with MCP, hooks and effort all off.
    it('every form carries a non-feature -c override, so the TUI never joins the shared daemon', () => {
      const forms: Array<Partial<SpawnCommandOptions>> = [
        {},
        { resume: true, sessionId: 'sess-1' },
        { nonInteractive: true },
        { nonInteractive: true, resume: true, sessionId: 'sess-1' },
      ];
      for (const form of forms) {
        const command = adapter.buildCommand(makeOptions({ ...form, mcpServerEnabled: false, shell: 'bash' }));
        expect(command).toContain("-c 'check_for_update_on_startup=false'");
      }
    });
  });

  describe('configuredModelFromCommand', () => {
    it('reads the --model the command was built with', () => {
      const command = adapter.buildCommand(makeOptions({ model: 'gpt-5.2-codex', shell: 'bash' }));
      expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'gpt-5.2-codex', displayName: 'gpt-5.2-codex' });
    });

    it('never reads a --model inside the prompt', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'run it with --model other', shell: 'bash' }));
      expect(adapter.configuredModelFromCommand(command)).toBeNull();
    });

    it('names the model the way Codex model/list named it', async () => {
      await seedModelList(adapter, { models: ['gpt-5.2-codex'], displayNames: { 'gpt-5.2-codex': 'GPT-5.2 Codex' }, effortLevels: ['low'], effortsByModel: { 'gpt-5.2-codex': ['low'] } });
      const command = adapter.buildCommand(makeOptions({ model: 'gpt-5.2-codex', shell: 'bash' }));
      expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'gpt-5.2-codex', displayName: 'GPT-5.2 Codex' });
      expect(adapter.modelDisplayName('gpt-5.2-codex')).toBe('GPT-5.2 Codex');
      expect(adapter.modelDisplayName('unknown-model')).toBeNull();
    });
  });

  describe('buildCommand - task process tag', () => {
    // A user's `shell_environment_policy` can strip inherited variables from the
    // shells Codex starts, which would hide KANGENTIC_TASK_ID from the reap.
    const TASK_TAG = '7a1f2c3d-4b5e-4f60-8a71-92b3c4d5e6f7';
    const TAG_OVERRIDE = `shell_environment_policy.set.KANGENTIC_TASK_ID=${TASK_TAG}`;

    it('re-injects the task tag into tool shells through shell_environment_policy.set', () => {
      const command = adapter.buildCommand(makeOptions({ taskProcessTag: TASK_TAG, shell: 'bash' }));
      expect(command).toContain(`-c '${TAG_OVERRIDE}'`);
    });

    // The override carries an `=`, which is outside quoteArg's bare-token set, so
    // it is always quoted, and in the form the target shell parses. The expected
    // strings are derived from quoteArg's rules in src/main/shared/paths.ts and
    // escapeForDoubleQuotedShell in src/shared/utils/shell-quote.ts: PowerShell and cmd
    // both use a flat double-quoted token, and neither escaper changes this
    // payload (no backslash, double quote, backtick or `$` in it), so the two
    // come out identical. The test does not call quoteArg to build its answer.
    it.each(['powershell', 'cmd'])('quotes the override as one double-quoted token for %s', (shell) => {
      const command = adapter.buildCommand(makeOptions({ taskProcessTag: TASK_TAG, shell }));
      expect(command).toContain(`-c "${TAG_OVERRIDE}"`);
      expect(command).not.toContain(`'${TAG_OVERRIDE}'`);
    });

    it('re-injects it on a resume too, before the positional prompt grammar', () => {
      const command = adapter.buildCommand(makeOptions({
        taskProcessTag: TASK_TAG,
        resume: true,
        sessionId: 'sess-abc-123',
        shell: 'bash',
      }));
      expect(command).toContain(TAG_OVERRIDE);
    });

    it('emits nothing without a tag (a Command Terminal) or with a value that is not a task id', () => {
      expect(adapter.buildCommand(makeOptions())).not.toContain('shell_environment_policy');
      expect(adapter.buildCommand(makeOptions({ taskProcessTag: 'x; rm -rf /' }))).not.toContain('shell_environment_policy');
    });
  });

  describe('buildCommand - resume session', () => {
    it('builds resume subcommand with session ID', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
      }));
      expect(command).toContain('resume');
      expect(command).toContain('sess-abc-123');
      expect(command).toContain('-C');
      expect(command).toContain('/home/dev/project');
    });

    it('resume command carries the column permission mode', () => {
      // The resume branch used to early-return right after -C, silently
      // dropping the permission mode from every resumed session. `codex
      // resume --help` accepts -s/--sandbox and -a/--ask-for-approval, so
      // both branches now share one flag-emission path.
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
        permissionMode: 'bypassPermissions',
      }));
      expect(command).toContain('--dangerously-bypass-approvals-and-sandbox');
      // The retired pre-0.128 flag spellings must not come back.
      expect(command).not.toContain('--approval-mode');
      expect(command).not.toContain('--full-auto');
    });

    it('resume command carries the per-column model override', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
        model: 'gpt-5.5',
      }));
      expect(command).toContain('--model');
      expect(command).toContain('gpt-5.5');
    });

    it('resume command carries the prompt as its last argument: `codex resume <id> [PROMPT]`', () => {
      // A resume's prompt is the message the spawn chose to carry (a column's
      // message, held messages). Dropped, it was lost while the spawn reported
      // it sent (resumePromptDelivery: 'command-line').
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
        prompt: 'Address the review findings',
      }));
      expect(command).toContain('resume sess-abc-123');
      // The quote around the prompt is the host shell's (double on Windows,
      // single on POSIX), so the pin is the order, not the quote character.
      expect(command).toMatch(/resume sess-abc-123 .*Address the review findings['"]$/);
    });

    it('resume command adds --disable apps when the disableApps launch option is enabled', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
        launchOptions: { disableApps: true },
      }));
      expect(command).toContain('--disable apps');
    });

    it('resume command omits --disable apps when the disableApps launch option is false', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'sess-abc-123',
        launchOptions: { disableApps: false },
      }));
      expect(command).not.toContain('--disable');
    });
  });

  describe('Kangentic MCP wiring', () => {
    const TOKEN = 'tok-deadbeef-0123';
    const URL = 'http://127.0.0.1:51733/mcp/proj-abc/sess-xyz';
    const URL_OVERRIDE = `mcp_servers.kangentic.url=${URL}`;
    const HEADER_OVERRIDE
      = 'mcp_servers.kangentic.env_http_headers.X-Kangentic-Token=KANGENTIC_MCP_TOKEN';

    const withMcp = (overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions =>
      makeOptions({
        mcpServerEnabled: true,
        mcpServerUrl: URL,
        mcpServerToken: TOKEN,
        ...overrides,
      });

    it('emits both -c overrides when MCP is fully configured', () => {
      const command = adapter.buildCommand(withMcp());
      expect(command).toContain(URL_OVERRIDE);
      expect(command).toContain(HEADER_OVERRIDE);
    });

    it('emits the overrides when mcpServerEnabled is undefined (default-on, matching Claude)', () => {
      const command = adapter.buildCommand(withMcp({ mcpServerEnabled: undefined }));
      expect(command).toContain(URL_OVERRIDE);
    });

    it('omits the overrides when mcpServerEnabled is false', () => {
      const command = adapter.buildCommand(withMcp({ mcpServerEnabled: false }));
      expect(command).not.toContain('mcp_servers');
    });

    it('omits the overrides when mcpServerUrl is missing', () => {
      const command = adapter.buildCommand(withMcp({ mcpServerUrl: undefined }));
      expect(command).not.toContain('mcp_servers');
    });

    it('omits the overrides when mcpServerToken is missing', () => {
      // Without a token there is nothing for env_http_headers to resolve, so
      // Codex would connect unauthenticated and get a 401.
      const command = adapter.buildCommand(withMcp({ mcpServerToken: undefined }));
      expect(command).not.toContain('mcp_servers');
    });

    it('never places the MCP token in the command string', () => {
      for (const options of [
        withMcp(),
        withMcp({ resume: true, sessionId: 'sess-abc-123' }),
        withMcp({ nonInteractive: true }),
      ]) {
        expect(adapter.buildCommand(options)).not.toContain(TOKEN);
      }
    });

    it('emits the overrides on the codex resume branch', () => {
      const command = adapter.buildCommand(withMcp({
        resume: true,
        sessionId: 'sess-abc-123',
        launchOptions: { disableApps: true },
      }));
      expect(command).toContain(URL_OVERRIDE);
      expect(command).toContain(HEADER_OVERRIDE);
      expect(command).toContain('--disable apps');
    });

    it('emits the overrides before the positional prompt', () => {
      // Codex's grammar is `codex [OPTIONS] [PROMPT]`; flags after the
      // positional would be parsed as extra positionals.
      const command = adapter.buildCommand(withMcp({ prompt: 'fix the bug' }));
      expect(command.indexOf('mcp_servers')).toBeLessThan(command.indexOf('fix the bug'));
    });

    // --- Shell portability. See command-builder.ts's QUOTING CONTRACT. ---
    // These pin the quote-free payloads. quoteArg cannot deliver an embedded
    // double quote on Windows (it writes one as '), so the natural TOML
    // inline-table form cannot arrive as written. The regression these were
    // added for made Codex exit 2 under PowerShell with
    // `error: unexpected argument 'http://...\' found`.

    it('emits -c payloads free of quote, brace, and whitespace characters', () => {
      for (const shell of ['powershell', 'cmd.exe', 'bash', 'nu']) {
        const command = adapter.buildCommand(withMcp({ shell }));
        for (const payload of [URL_OVERRIDE, HEADER_OVERRIDE]) {
          expect(payload, `payload must stay shell-safe for ${shell}`)
            .not.toMatch(/["'`${}\s]/);
          expect(command).toContain(payload);
        }
      }
    });

    it('does not emit a backslash-escaped quote under powershell', () => {
      const command = adapter.buildCommand(withMcp({ shell: 'powershell' }));
      expect(command).not.toContain('\\"');
    });

    it('wraps each -c payload in exactly one pair of shell quotes', () => {
      const powershellCommand = adapter.buildCommand(withMcp({ shell: 'powershell' }));
      expect(powershellCommand).toContain(`-c "${URL_OVERRIDE}"`);
      expect(powershellCommand).toContain(`-c "${HEADER_OVERRIDE}"`);

      const bashCommand = adapter.buildCommand(withMcp({ shell: 'bash' }));
      expect(bashCommand).toContain(`-c '${URL_OVERRIDE}'`);
      expect(bashCommand).toContain(`-c '${HEADER_OVERRIDE}'`);
    });

    it('emits identical payloads across shells, modulo the outer quote character', () => {
      const payloadsFor = (shell: string) =>
        [...adapter.buildCommand(withMcp({ shell })).matchAll(/-c ["']([^"']+)["']/g)]
          .map((match) => match[1]);
      const baseline = payloadsFor('powershell');
      expect(baseline).toEqual([URL_OVERRIDE, HEADER_OVERRIDE, 'check_for_update_on_startup=false']);
      for (const shell of ['cmd.exe', 'bash', 'wsl', 'nu']) {
        expect(payloadsFor(shell), `payloads diverged for ${shell}`).toEqual(baseline);
      }
    });

    it('keeps Codex\'s startup update prompt out of every launch, new and resumed', () => {
      // A modal whose first option is "Update now": a typed auto_command or an
      // Enter meant for the agent would update and exit Codex (task #859).
      for (const options of [withMcp({ shell: 'powershell' }), withMcp({ shell: 'bash', sessionId: 'thr_1', resume: true }), makeOptions({ shell: 'cmd.exe' })]) {
        expect(adapter.buildCommand(options)).toMatch(/-c ["']check_for_update_on_startup=false["']/);
      }
    });

    // --- buildEnv, the other half of the pair ---

    it('buildEnv returns only the MCP token variable when fully configured', () => {
      const env = adapter.buildEnv(withMcp());
      expect(env).toEqual({ KANGENTIC_MCP_TOKEN: TOKEN });
    });

    it('buildEnv returns null when disabled or incompletely configured', () => {
      expect(adapter.buildEnv(withMcp({ mcpServerEnabled: false }))).toBeNull();
      expect(adapter.buildEnv(withMcp({ mcpServerUrl: undefined }))).toBeNull();
      expect(adapter.buildEnv(withMcp({ mcpServerToken: undefined }))).toBeNull();
    });

    it('the env_http_headers override names the same variable buildEnv sets', () => {
      // Renaming one side alone must fail loudly.
      const command = adapter.buildCommand(withMcp({ shell: 'bash' }));
      const headerValue = command.match(
        /mcp_servers\.kangentic\.env_http_headers\.X-Kangentic-Token=([A-Z_]+)/,
      )?.[1];
      expect(headerValue).toBe(Object.keys(adapter.buildEnv(withMcp())!)[0]);
    });

    it('flag emission and buildEnv agree across the whole gate matrix', () => {
      // One shared predicate backs both. This is what stops a future
      // hand-copied second condition from drifting them apart.
      for (const mcpServerEnabled of [true, false, undefined]) {
        for (const mcpServerUrl of [URL, undefined]) {
          for (const mcpServerToken of [TOKEN, undefined]) {
            const options = makeOptions({
              shell: 'bash',
              mcpServerEnabled,
              mcpServerUrl,
              mcpServerToken,
            });
            const cell = `enabled=${mcpServerEnabled} url=${!!mcpServerUrl} token=${!!mcpServerToken}`;
            expect(
              adapter.buildCommand(options).includes('mcp_servers'),
              `flag/env disagreement at ${cell}`,
            ).toBe(adapter.buildEnv(options) !== null);
          }
        }
      }
    });
  });

  describe('buildCommand - permission mode mapping', () => {
    it("maps 'plan' to --sandbox read-only --ask-for-approval on-request", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'plan' }));
      expect(command).toContain('--sandbox read-only');
      expect(command).toContain('--ask-for-approval on-request');
    });

    it("maps 'dontAsk' to --sandbox read-only --ask-for-approval never", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'dontAsk' }));
      expect(command).toContain('--sandbox read-only');
      expect(command).toContain('--ask-for-approval never');
    });

    it("maps 'default' to --sandbox workspace-write --ask-for-approval on-request, never the untrusted Codex 0.154 refuses", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'default' }));
      expect(command).toContain('--sandbox workspace-write');
      expect(command).toContain('--ask-for-approval on-request');
      expect(command).not.toContain('untrusted');
    });

    // Codex 0.154.0's own possible values; anything else exits 2 before the TUI starts.
    it('passes only an --ask-for-approval value Codex accepts, in every mode', () => {
      const modes = ['plan', 'dontAsk', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const;
      for (const permissionMode of modes) {
        const command = adapter.buildCommand(makeOptions({ permissionMode }));
        const match = /--ask-for-approval (\S+)/.exec(command);
        if (match) expect(['on-request', 'never']).toContain(match[1]);
      }
    });

    it("maps 'acceptEdits' to --sandbox workspace-write --ask-for-approval never", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'acceptEdits' }));
      expect(command).toContain('--sandbox workspace-write');
      expect(command).toContain('--ask-for-approval never');
    });

    it("maps 'auto' to --sandbox workspace-write --ask-for-approval on-request", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'auto' }));
      expect(command).toContain('--sandbox workspace-write');
      expect(command).toContain('--ask-for-approval on-request');
    });

    it("maps 'bypassPermissions' to --dangerously-bypass-approvals-and-sandbox", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'bypassPermissions' }));
      expect(command).toContain('--dangerously-bypass-approvals-and-sandbox');
    });

    // Every case above ran with no help read for the binary, which is how an
    // older Codex is launched: it exits 2 on a flag it does not know.
    it('passes neither the reviewer key nor --approve-for-me to a Codex whose help was not read or lists no such flag', () => {
      const modes = ['plan', 'dontAsk', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const;
      const unread = modes.map((permissionMode) => adapter.buildCommand(makeOptions({ permissionMode, shell: 'bash' })));
      internalsOf(adapter).helpFeatures.seedForTests('/usr/bin/codex', { modelOverride: true, approveForMe: false, execApproveForMe: false });
      const older = modes.map((permissionMode) => adapter.buildCommand(makeOptions({ permissionMode, shell: 'bash' })));

      expect(older).toEqual(unread);
      for (const command of older) {
        expect(command).not.toContain('approvals_reviewer');
        expect(command).not.toContain('--approve-for-me');
      }
    });
  });

  // From 0.176 a session that names no reviewer, in the workspace-write sandbox with on-request
  // approval, is answered by Codex's automatic reviewer and not the user (openai/codex#65236).
  describe('buildCommand - permission modes on a Codex whose help lists --approve-for-me', () => {
    beforeEach(() => {
      internalsOf(adapter).helpFeatures.seedForTests('/usr/bin/codex', REVIEWER_FEATURES);
    });

    it("names the user as the reviewer for 'default', so the column that says it asks still asks", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'default', shell: 'bash' }));
      expect(command).toContain("--sandbox workspace-write --ask-for-approval on-request -c 'approvals_reviewer=user'");
      expect(command).not.toContain('--approve-for-me');
    });

    it("names the user as the reviewer for 'plan' too, which also asks on request", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'plan', shell: 'bash' }));
      expect(command).toContain("--sandbox read-only --ask-for-approval on-request -c 'approvals_reviewer=user'");
    });

    it("launches 'auto' with --approve-for-me alone, which conflicts with --sandbox and --ask-for-approval", () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'auto', shell: 'bash' }));
      expect(command).toContain(' --approve-for-me ');
      expect(command).not.toContain('--sandbox');
      expect(command).not.toContain('--ask-for-approval');
      expect(command).not.toContain('approvals_reviewer');
    });

    it('names no reviewer for the modes that never ask', () => {
      for (const permissionMode of ['dontAsk', 'acceptEdits', 'bypassPermissions'] as const) {
        const command = adapter.buildCommand(makeOptions({ permissionMode, shell: 'bash' }));
        expect(command, permissionMode).not.toContain('approvals_reviewer');
        expect(command, permissionMode).not.toContain('--approve-for-me');
      }
    });

    it('carries the same flags on a resume, which shares the options of a new session', () => {
      const resumed = (permissionMode: 'default' | 'auto'): string => adapter.buildCommand(makeOptions({
        permissionMode, resume: true, sessionId: 'sess-1', shell: 'bash',
      }));
      expect(resumed('default')).toMatch(/^\/usr\/bin\/codex resume sess-1 /);
      expect(resumed('default')).toContain("--ask-for-approval on-request -c 'approvals_reviewer=user'");
      expect(resumed('auto')).toContain(' --approve-for-me ');
      expect(resumed('auto')).not.toContain('--sandbox');
    });

    it('quotes the reviewer key for the session shell, bare inside one pair of quotes', () => {
      for (const shell of ['powershell', 'cmd.exe']) {
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'default', shell }));
        expect(command, `reviewer key under ${shell}`).toContain('-c "approvals_reviewer=user"');
        expect(command).not.toContain('\\"');
      }
    });

    it('still reads the model the command was built with, past the reviewer key', () => {
      const command = adapter.buildCommand(makeOptions({ permissionMode: 'default', model: 'some-model', shell: 'bash' }));
      expect(adapter.configuredModelFromCommand(command)?.id).toBe('some-model');
    });

    it("runs a non-interactive 'auto' with --approve-for-me ahead of the subcommand, where a resume takes it too", () => {
      // `codex exec resume --approve-for-me` is refused ("unexpected argument") on 0.171.0, 0.174.0 and 0.176.0-alpha.30.
      const exec = adapter.buildCommand(makeOptions({ nonInteractive: true, permissionMode: 'auto', shell: 'bash', prompt: 'go' }));
      expect(exec).toMatch(/^\/usr\/bin\/codex exec --approve-for-me -C /);
      expect(exec).not.toContain('--sandbox');
      const resume = adapter.buildCommand(makeOptions({
        nonInteractive: true, resume: true, sessionId: 'sess-1', permissionMode: 'auto', shell: 'bash',
      }));
      expect(resume).toMatch(/^\/usr\/bin\/codex exec --approve-for-me resume sess-1 /);
      expect(resume).not.toContain('sandbox_mode');
    });

    it('names no reviewer on a non-interactive run, which never asks anyone', () => {
      for (const resume of [false, true]) {
        const command = adapter.buildCommand(makeOptions({
          nonInteractive: true, resume, sessionId: 'sess-1', permissionMode: 'default', shell: 'bash',
        }));
        expect(command).not.toContain('approvals_reviewer');
        expect(command).not.toContain('--approve-for-me');
      }
    });

    it("keeps a non-interactive 'auto' on the sandbox flag when only the TUI help lists the flag", () => {
      internalsOf(adapter).helpFeatures.seedForTests('/usr/bin/codex', { ...REVIEWER_FEATURES, execApproveForMe: false });
      const command = adapter.buildCommand(makeOptions({ nonInteractive: true, permissionMode: 'auto', shell: 'bash', prompt: 'go' }));
      expect(command).toContain('--sandbox workspace-write');
      expect(command).not.toContain('--approve-for-me');
    });
  });

  describe('the permission entries', () => {
    it('offer no "Approve for me" until a help read finds the flag, since an older Codex has nothing to launch it with', () => {
      expect(adapter.permissions.map((entry) => entry.mode)).toEqual(['plan', 'dontAsk', 'default', 'acceptEdits', 'bypassPermissions']);
      expect(adapter.permissions.map((entry) => entry.mode)).toContain(adapter.defaultPermission);
    });
  });

  describe('the help read', () => {
    const found: AgentInfo = { found: true, path: '/usr/bin/codex', version: '0.171.0' };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function stubOtherReads(): void {
      const { hookTrust, modelCatalog } = internalsOf(adapter);
      vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
      vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
    }

    it('starts at a live detection, so the first spawn rarely waits for it', async () => {
      stubOtherReads();
      vi.spyOn(internalsOf(adapter).detector, 'detect').mockResolvedValue(found);
      const read = vi.spyOn(internalsOf(adapter).helpFeatures, 'read');
      await adapter.detect();
      expect(read).toHaveBeenCalledWith('/usr/bin/codex');
    });

    it('does not start for a detection remembered from an earlier launch, which is only shown', async () => {
      stubOtherReads();
      vi.spyOn(internalsOf(adapter).detector, 'detect').mockResolvedValue({ ...found, remembered: true });
      const read = vi.spyOn(internalsOf(adapter).helpFeatures, 'read');
      await adapter.detect(null, { allowRemembered: true });
      expect(read).not.toHaveBeenCalled();
    });

    it('is dropped with the detection cache, so a forced refresh asks the binary again', () => {
      internalsOf(adapter).helpFeatures.seedForTests('/usr/bin/codex', REVIEWER_FEATURES);
      adapter.invalidateDetectionCache();
      expect(adapter.buildCommand(makeOptions({ permissionMode: 'auto' }))).not.toContain('--approve-for-me');
    });
  });

  describe('buildCommand - shell-aware quoting', () => {
    it('replaces double quotes in prompt for PowerShell', () => {
      const command = adapter.buildCommand(makeOptions({
        prompt: 'fix the "bug" here',
        shell: 'powershell',
      }));
      // Double quotes should be replaced with single quotes for PowerShell safety
      expect(command).not.toContain('"bug"');
      expect(command).toContain("'bug'");
    });

    it('preserves double quotes in prompt for bash', () => {
      const command = adapter.buildCommand(makeOptions({
        prompt: 'fix the "bug" here',
        shell: 'bash',
      }));
      expect(command).toContain('"bug"');
    });
  });

  describe('hook management', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-test-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    // Codex 0.128 redesigned the hook system; project-local `.codex/hooks.json`
    // is no longer recognized and emits a "trailing characters" warning at
    // session start. Kangentic does not write that file any more - the spawn
    // path only sweeps stale entries left over by older Kangentic installs.

    it('does not create .codex/hooks.json on spawn (Codex 0.128 redesign)', () => {
      const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'task-001', 'events.jsonl');
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        eventsOutputPath: eventsPath,
      }));

      const hooksFile = path.join(tempDir, '.codex', 'hooks.json');
      expect(fs.existsSync(hooksFile)).toBe(false);
    });

    // Sentry DESKTOP-4C: the launch report says whether the spawn passed hooks Codex confirmed.
    describe('what a built command\'s hooks came to, for the launch report', () => {
      /** A trust check whose read confirms every hook it is asked about, without an app-server. */
      async function confirmingTrust(): Promise<void> {
        const check = new CodexHookTrustCheck(async (_codexPath, definitions) => definitions.map((_definition, index) => ({
          key: `/<session-flags>/config.toml:hook_${index}:0:0`,
          hash: `sha256:${String(index).repeat(64).slice(0, 64)}`,
        })), () => 'stamp');
        Object.assign(adapter, { hookTrust: check });
        check.start('/usr/bin/codex');
        await check.settle(1000);
      }

      it('records confirmed for a command that passed the hooks, once, under the session it was built for', async () => {
        await confirmingTrust();
        const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'session-1', 'events.jsonl');
        const command = adapter.buildCommand(makeOptions({ cwd: tempDir, eventsOutputPath: eventsPath, ptySessionId: 'session-1' }));
        expect(command).toContain('hooks.state=');
        expect(adapter.takeSpawnHookTrust('session-1')).toBe('confirmed');
        expect(adapter.takeSpawnHookTrust('session-1')).toBeNull();
      });

      it('records the read\'s answer for a command without the hooks', async () => {
        Object.assign(adapter, { hookTrust: new CodexHookTrustCheck(async () => null, () => 'stamp') });
        internalsOf(adapter).hookTrust.start('/usr/bin/codex');
        await internalsOf(adapter).hookTrust.settle(1000);
        const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'session-1', 'events.jsonl');
        const command = adapter.buildCommand(makeOptions({ cwd: tempDir, eventsOutputPath: eventsPath, ptySessionId: 'session-1' }));
        expect(command).not.toContain('hooks.state=');
        expect(adapter.takeSpawnHookTrust('session-1')).toBe('not_confirmed');
      });

      it('records no_hooks for a spawn that asked for none, and forgets a command released unspawned', async () => {
        await confirmingTrust();
        adapter.buildCommand(makeOptions({ cwd: tempDir, ptySessionId: 'session-1' }));
        expect(adapter.takeSpawnHookTrust('session-1')).toBe('no_hooks');
        adapter.buildCommand(makeOptions({ cwd: tempDir, ptySessionId: 'session-2' }));
        adapter.removeHooks(tempDir, 'session-2');
        expect(adapter.takeSpawnHookTrust('session-2')).toBeNull();
      });
    });

    it('does not create .codex/hooks.json when eventsOutputPath is omitted', () => {
      adapter.buildCommand(makeOptions({ cwd: tempDir }));
      const hooksFile = path.join(tempDir, '.codex', 'hooks.json');
      expect(fs.existsSync(hooksFile)).toBe(false);
    });

    it('leaves existing user hooks untouched on spawn', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const userHook = { event: 'PreToolUse', command: 'echo user-hook', timeout_secs: 5 };
      const original = JSON.stringify([userHook]);
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), original);

      const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'task-001', 'events.jsonl');
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        eventsOutputPath: eventsPath,
      }));

      // The existing user file is left exactly as it was - we do not append
      // entries any more, and a file with no Kangentic-owned commands is
      // signaled as "no change" by safelyUpdateSettingsFile.
      expect(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8')).toBe(original);
    });

    it('cleans up stale Kangentic-owned legacy entries on spawn', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      // Pre-existing legacy file written by an older Kangentic build.
      const staleHook = {
        event: 'PreToolUse',
        command: 'node "/path/.kangentic/event-bridge.js" "/old/events.jsonl" tool_start',
        timeout_secs: 10,
      };
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify([staleHook]));

      const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'task-001', 'events.jsonl');
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        eventsOutputPath: eventsPath,
      }));

      // Only Kangentic-owned entries existed, so the file should be deleted
      // outright (no resurrection of the warning-producing format).
      expect(fs.existsSync(path.join(codexDir, 'hooks.json'))).toBe(false);
    });

    it('strips Kangentic-owned legacy entries while keeping user entries', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const userHook = { event: 'Stop', command: 'echo done', timeout_secs: 5 };
      const staleHook = {
        event: 'PreToolUse',
        command: 'node "/path/.kangentic/event-bridge.js" "/old/events.jsonl" tool_start',
        timeout_secs: 10,
      };
      fs.writeFileSync(
        path.join(codexDir, 'hooks.json'),
        JSON.stringify([userHook, staleHook]),
      );

      const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'task-001', 'events.jsonl');
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        eventsOutputPath: eventsPath,
      }));

      const remaining = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8'));
      expect(remaining).toEqual([userHook]);
    });

    it('does not touch a non-array user config (Codex 0.128+ migrated format)', () => {
      // REGRESSION GUARD: a Codex 0.128 user (or third-party tooling) may
      // already have migrated `.codex/hooks.json` to the new object-shape
      // format (e.g. `{ "hooks": [...] }`). The legacy cleanup path must
      // not destroy that config - the `!Array.isArray(parsed)` guard in
      // `cleanupLegacyHooks` should signal "no change" so the file stays
      // byte-identical. Without this test, a future refactor that removes
      // or weakens the array check would silently overwrite user data on
      // every spawn.
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const migratedConfig = JSON.stringify(
        {
          hooks: [
            { eventName: 'pre_tool_use', command: 'echo user-hook', timeoutSec: 5 },
          ],
        },
        null,
        2,
      );
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), migratedConfig);

      const eventsPath = path.join(tempDir, '.kangentic', 'sessions', 'task-001', 'events.jsonl');
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        eventsOutputPath: eventsPath,
      }));

      expect(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8')).toBe(migratedConfig);
    });

    it('removeHooks removes Kangentic entries and preserves user hooks', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const userHook = { event: 'Stop', command: 'echo done', timeout_secs: 5 };
      const kangenticHook = {
        event: 'PreToolUse',
        command: 'node "/path/.kangentic/event-bridge.js" "/events.jsonl" tool_start',
        timeout_secs: 10,
      };
      fs.writeFileSync(
        path.join(codexDir, 'hooks.json'),
        JSON.stringify([userHook, kangenticHook]),
      );

      adapter.removeHooks(tempDir);

      const hooks = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8'));
      expect(hooks.length).toBe(1);
      expect(hooks[0]).toEqual(userHook);
    });

    it('removeHooks removes file when only Kangentic hooks remain', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const kangenticHook = {
        event: 'PreToolUse',
        command: 'node "/path/.kangentic/event-bridge.js" "/events.jsonl" tool_start',
        timeout_secs: 10,
      };
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify([kangenticHook]));

      adapter.removeHooks(tempDir);

      expect(fs.existsSync(path.join(codexDir, 'hooks.json'))).toBe(false);
    });

    it('removeHooks is a no-op when hooks.json does not exist', () => {
      // Should not throw
      adapter.removeHooks(tempDir);
    });

    it('removeHooks is a no-op when no Kangentic hooks present', () => {
      const codexDir = path.join(tempDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const userHook = { event: 'Stop', command: 'echo done', timeout_secs: 5 };
      const original = JSON.stringify([userHook], null, 2);
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), original);

      adapter.removeHooks(tempDir);

      // File should be unchanged
      expect(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8')).toBe(original);
    });
  });

  describe('interpolateTemplate', () => {
    it('replaces {{key}} placeholders', () => {
      const result = adapter.interpolateTemplate(
        'Fix {{issue}} in {{file}}',
        { issue: 'bug-123', file: 'main.ts' },
      );
      expect(result).toBe('Fix bug-123 in main.ts');
    });

    it('leaves unmatched placeholders intact', () => {
      const result = adapter.interpolateTemplate(
        '{{title}} - {{missing}}',
        { title: 'Hello' },
      );
      expect(result).toBe('Hello - {{missing}}');
    });
  });

  describe('ensureTrust', () => {
    // Codex's ensureTrust is NOT a no-op: it appends a `[projects.'<path>']`
    // trust table to config.toml. Redirect CODEX_HOME to a temp dir for the
    // duration, or this suite writes into the developer's real ~/.codex and
    // leaves one dead entry behind per run - the exact pollution that had
    // accumulated 463 entries before agent-pty-detection.test.ts was fixed.
    let trustHome: string;
    const originalCodexHome = process.env.CODEX_HOME;

    beforeEach(() => {
      trustHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-trust-'));
      process.env.CODEX_HOME = trustHome;
    });

    afterEach(() => {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(trustHome, { recursive: true, force: true });
    });

    it('records directory trust so the spawn does not stop on the prompt', async () => {
      const worktree = path.join(trustHome, 'project', '.kangentic', 'worktrees', '1');
      await expect(adapter.ensureTrust(worktree)).resolves.toBeUndefined();

      const config = fs.readFileSync(path.join(trustHome, 'config.toml'), 'utf-8');
      expect(config).toContain(`[projects.'${path.resolve(worktree)}']`);
      expect(config).toContain('trust_level = "trusted"');
    });

    it('waits for the hook trust read, bounded at 8 seconds, before the spawn goes on', async () => {
      // Every spawn path awaits ensureTrust before buildCommand, which reads the
      // trust result synchronously, so a read still running must be waited on.
      let releaseSettle: () => void = () => undefined;
      const settle = vi.spyOn(internalsOf(adapter).hookTrust, 'settle').mockImplementation(
        () => new Promise<void>((resolve) => { releaseSettle = resolve; }),
      );
      let resolved = false;
      const pending = adapter
        .ensureTrust(path.join(trustHome, 'project', '.kangentic', 'worktrees', '1'))
        .then(() => { resolved = true; });
      await expect.poll(() => settle.mock.calls.length, { timeout: 2000 }).toBe(1);
      expect(settle).toHaveBeenCalledWith(8000);
      // Intentional fixed wait: a missing await cannot be polled for, so give it
      // a tick to resolve before asserting it has not.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resolved).toBe(false);
      releaseSettle();
      await pending;
      expect(resolved).toBe(true);
    });

    describe('the help read of a local Codex', () => {
      const HELP_WITH_APPROVE_FOR_ME = 'Options:\n      --approve-for-me\n          Route approval requests through automatic review\n';
      let helpReadCalls: number;

      /** An adapter whose help reader answers `answer`, with the other reads settled and one live-found Codex. */
      function adapterWithHelpReader(answer: () => Promise<string>): void {
        helpReadCalls = 0;
        Object.assign(adapter, {
          helpFeatures: new CodexHelpFeaturesCache(() => { helpReadCalls += 1; return answer(); }, async () => null),
        });
        vi.spyOn(internalsOf(adapter).hookTrust, 'settle').mockResolvedValue(undefined);
        vi.spyOn(internalsOf(adapter).modelCatalog, 'settle').mockResolvedValue(undefined);
        vi.spyOn(internalsOf(adapter).detector, 'liveFoundPaths').mockReturnValue(['/usr/bin/codex']);
      }

      const buildAuto = (): string => adapter.buildCommand(makeOptions({ permissionMode: 'auto', shell: 'bash' }));

      /** Waits on real I/O ticks, since expect.poll advances fake timers on its own and would run out the bound. */
      async function helpReadStarted(): Promise<void> {
        const deadlineMs = Date.now() + 5_000;
        while (helpReadCalls === 0 && Date.now() < deadlineMs) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(helpReadCalls).toBeGreaterThan(0);
      }

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      });

      afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      it('is waited for, so the spawn that follows builds with the flags the help lists', async () => {
        adapterWithHelpReader(() => new Promise<string>((resolve) => { setTimeout(() => resolve(HELP_WITH_APPROVE_FOR_ME), 3_000); }));
        expect(buildAuto()).not.toContain('--approve-for-me');

        let resolved = false;
        const pending = adapter
          .ensureTrust(path.join(trustHome, 'project', '.kangentic', 'worktrees', '1'))
          .then(() => { resolved = true; });
        await helpReadStarted();
        // Intentional fixed wait: a missing await cannot be polled for, so give it a tick to resolve before asserting it has not.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(resolved).toBe(false);

        await vi.advanceTimersByTimeAsync(3_000);
        await pending;
        expect(buildAuto()).toContain('--approve-for-me');
      });

      it('releases the spawn at the 8 second bound when the help never answers', async () => {
        adapterWithHelpReader(() => new Promise<string>(() => undefined));
        let resolved = false;
        const pending = adapter
          .ensureTrust(path.join(trustHome, 'project', '.kangentic', 'worktrees', '1'))
          .then(() => { resolved = true; });
        await helpReadStarted();

        await vi.advanceTimersByTimeAsync(7_999);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(resolved).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(resolved).toBe(true);
        expect(buildAuto()).not.toContain('--approve-for-me');
      });
    });
  });

  describe('hook trust wiring', () => {
    const CODEX_PATH = '/usr/bin/codex';
    const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'PreCompact'];
    const TRUSTED_HASH = `sha256:${'c'.repeat(64)}`;
    const TRUST_STATE = `hooks.state={'C:\\<session-flags>\\config.toml:stop:0:0'={trusted_hash='${TRUSTED_HASH}'}}`;

    let workspace: string;

    beforeEach(() => {
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-wiring-'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(workspace, { recursive: true, force: true });
    });

    it('starts the trust read and the model list read for the binary detect finds, and passes the override path on', async () => {
      const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
      const found: AgentInfo = { found: true, path: CODEX_PATH, version: '0.163.0' };
      const detect = vi.spyOn(detector, 'detect').mockResolvedValue(found);
      const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
      const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
      await expect(adapter.detect('/opt/custom/codex')).resolves.toEqual(found);
      // No options: a detection for a spawn runs every probe.
      expect(detect).toHaveBeenCalledWith('/opt/custom/codex', undefined);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(CODEX_PATH);
      expect(catalogStart).toHaveBeenCalledTimes(1);
      expect(catalogStart).toHaveBeenCalledWith(CODEX_PATH);
    });

    it('starts neither read for a detection remembered from an earlier launch', async () => {
      // Each read starts a `codex app-server`, and a remembered detection is only shown at boot.
      const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
      const remembered: AgentInfo = { found: true, path: CODEX_PATH, version: '0.163.0', remembered: true };
      const detect = vi.spyOn(detector, 'detect').mockResolvedValue(remembered);
      const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
      const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);

      await expect(adapter.detect(null, { allowRemembered: true })).resolves.toEqual(remembered);

      expect(detect).toHaveBeenCalledWith(null, { allowRemembered: true });
      expect(start).not.toHaveBeenCalled();
      expect(catalogStart).not.toHaveBeenCalled();
    });

    describe('a Codex in a WSL distro', () => {
      const WSL_PATH = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\codex';
      const found: AgentInfo = { found: true, path: WSL_PATH, version: '0.163.0', cliTarget: { kind: 'wsl', distro: 'Ubuntu' } };
      const resolvedTarget = { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/codex' };

      afterEach(() => {
        cliTargetOverride.resolve = null;
      });

      it('reads the model list in the distro the target names', async () => {
        const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
        vi.spyOn(detector, 'detect').mockResolvedValue(found);
        const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
        const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
        cliTargetOverride.resolve = async () => resolvedTarget;
        await adapter.detect();
        expect(catalogStart).toHaveBeenCalledTimes(1);
        expect(catalogStart).toHaveBeenCalledWith(WSL_PATH, resolvedTarget);
        expect(start).toHaveBeenCalledWith(WSL_PATH, { target: resolvedTarget, version: '0.163.0' });
      });

      it('still reads the model list, but not the trust, when the version is unknown', async () => {
        const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
        vi.spyOn(detector, 'detect').mockResolvedValue({ ...found, version: null });
        const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
        const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
        cliTargetOverride.resolve = async () => resolvedTarget;
        await adapter.detect();
        expect(catalogStart).toHaveBeenCalledTimes(1);
        expect(catalogStart).toHaveBeenCalledWith(WSL_PATH, resolvedTarget);
        expect(start).not.toHaveBeenCalled();
      });

      it('starts no read, here or there, when the distro cannot be resolved', async () => {
        const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
        vi.spyOn(detector, 'detect').mockResolvedValue(found);
        const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
        const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
        cliTargetOverride.resolve = async () => { throw new Error('distro not reachable'); };
        await expect(adapter.detect()).resolves.toEqual(found);
        expect(catalogStart).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
      });
    });

    it('starts no trust read and no model list read when detect finds no binary', async () => {
      const { detector, hookTrust, modelCatalog } = internalsOf(adapter);
      vi.spyOn(detector, 'detect').mockResolvedValue({ found: false, path: null, version: null });
      const start = vi.spyOn(hookTrust, 'start').mockImplementation(() => undefined);
      const catalogStart = vi.spyOn(modelCatalog, 'start').mockImplementation(() => undefined);
      await adapter.detect();
      expect(start).not.toHaveBeenCalled();
      expect(catalogStart).not.toHaveBeenCalled();
    });

    /** A spawn that asks for hooks: an events file in a real folder, the shell fixed so quoting is predictable. */
    function hookedOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
      return makeOptions({
        cwd: workspace,
        shell: 'bash',
        eventsOutputPath: path.join(workspace, 'sessions', 's1', 'events.jsonl'),
        ...overrides,
      });
    }

    /** The names of the `-c hooks.<name>=...` overrides a command carries, in order. */
    function hookOverrideNames(command: string): string[] {
      return [...command.matchAll(/ -c '?"?hooks\.(\w+)=/g)].map((match) => match[1]);
    }

    it('wires the seven hooks and the trust state when the trust check confirmed this binary', () => {
      const stateOverrideFor = vi.spyOn(internalsOf(adapter).hookTrust, 'stateOverrideFor')
        .mockImplementation((codexPath) => (codexPath === CODEX_PATH ? TRUST_STATE : null));
      const command = adapter.buildCommand(hookedOptions());
      expect(stateOverrideFor).toHaveBeenCalledWith(CODEX_PATH);
      expect(hookOverrideNames(command)).toEqual([...HOOK_EVENTS, 'state']);
      expect(command).toContain(TRUSTED_HASH);
    });

    it('wires no hooks at all when the trust check did not confirm this binary', () => {
      vi.spyOn(internalsOf(adapter).hookTrust, 'stateOverrideFor').mockReturnValue(null);
      const command = adapter.buildCommand(hookedOptions());
      expect(command).not.toContain('hooks.');
      // The rest of the command is still built, so an empty string cannot pass.
      expect(command).toContain('check_for_update_on_startup=false');
    });

    it('wires no hooks without an events file even when the trust check confirmed the binary', () => {
      vi.spyOn(internalsOf(adapter).hookTrust, 'stateOverrideFor').mockReturnValue(TRUST_STATE);
      const command = adapter.buildCommand(hookedOptions({ eventsOutputPath: undefined }));
      expect(command).not.toContain('hooks.');
      expect(command).toContain('check_for_update_on_startup=false');
    });
  });

  describe('onWorktreeRemoved', () => {
    // Same CODEX_HOME sandboxing as the ensureTrust block above - this writes
    // to and reads back the same config.toml. Kangentic writes one trust table
    // per task worktree, so a worktree it deletes must have its table dropped
    // or ~/.codex/config.toml accumulates one dead entry per task forever
    // (463 entries on one developer machine before this existed - see
    // codex-trust-manager.test.ts).
    //
    // notify-adapters-worktree-removed.test.ts proves the fan-out calls
    // whatever `onWorktreeRemoved` a mocked adapter exposes; this proves the
    // REAL CodexAdapter method is actually wired to removeWorktreeTrust,
    // which nothing else in the suite exercises together.
    let trustHome: string;
    const originalCodexHome = process.env.CODEX_HOME;

    beforeEach(() => {
      trustHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-trust-removed-'));
      process.env.CODEX_HOME = trustHome;
    });

    afterEach(() => {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(trustHome, { recursive: true, force: true });
    });

    it('drops the trust table recorded by ensureTrust for the same directory', async () => {
      const worktree = path.join(trustHome, 'project', '.kangentic', 'worktrees', '1');
      await adapter.ensureTrust(worktree);
      const configPath = path.join(trustHome, 'config.toml');
      expect(fs.readFileSync(configPath, 'utf-8')).toContain(`[projects.'${path.resolve(worktree)}']`);

      await expect(adapter.onWorktreeRemoved!(worktree)).resolves.toBeUndefined();

      expect(fs.readFileSync(configPath, 'utf-8')).not.toContain(`[projects.'${path.resolve(worktree)}']`);
    });

    it('drops the table a distro Codex\'s trust step wrote in the distro\'s config.toml, given that place', async () => {
      const distroHome = path.join(trustHome, 'distro-home');
      const place: CliPlace = {
        kind: 'wsl',
        distro: 'Ubuntu',
        facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: distroHome, uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' },
      };
      const worktree = path.join(trustHome, 'project', '.kangentic', 'worktrees', '2');
      await adapter.ensureTrust(worktree, place);
      const distroConfig = path.join(distroHome, '.codex', 'config.toml');
      const distroKey = `[projects.'${cliPathForTarget(path.resolve(worktree), place)}']`;
      expect(fs.readFileSync(distroConfig, 'utf-8')).toContain(distroKey);

      // The call for this machine leaves the distro's file alone.
      await adapter.onWorktreeRemoved!(worktree);
      expect(fs.readFileSync(distroConfig, 'utf-8')).toContain(distroKey);

      await adapter.onWorktreeRemoved!(worktree, place);
      expect(fs.readFileSync(distroConfig, 'utf-8')).not.toContain(distroKey);
    });
  });

  describe('captureSessionIdFromOutput', () => {
    it('captures UUID from Codex v0.118+ startup header', () => {
      const output = 'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38\n--------';
      expect(adapter.runtime.sessionId!.fromOutput!(output)).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
    });

    it('captures UUID from multi-line startup header block', () => {
      const output = [
        'OpenAI Codex v0.118.0 (research preview)',
        '--------',
        'workdir: C:\\Users\\dev\\project',
        'model: gpt-5.3-codex',
        'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38',
        '--------',
      ].join('\n');
      expect(adapter.runtime.sessionId!.fromOutput!(output)).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
    });

    it('captures legacy thr_ format from resume hint', () => {
      const output = 'To continue this session, run: codex resume thr_abc123def';
      expect(adapter.runtime.sessionId!.fromOutput!(output)).toBe('thr_abc123def');
    });

    it('prefers UUID header over legacy thr_ format', () => {
      const output = [
        'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38',
        'codex resume thr_oldformat',
      ].join('\n');
      expect(adapter.runtime.sessionId!.fromOutput!(output)).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
    });

    // The PTY bytes of one turn and an exit on codex-cli 0.174.0 (scripts/capture-codex-pty.js).
    // Its banner has no `session id:` line, so the exit summary is the only place the output names the id.
    it('reads the id from the exit summary 0.174.0 prints, command on its own line', () => {
      const ring = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-exit-summary.txt'), 'utf-8');
      expect(ring).not.toMatch(/session id:/i);
      const scanner = new SessionIdScanner();
      expect(scanner.scanScrollback(ring, adapter.runtime.sessionId!.fromOutput!)).toBe('00000000-0000-4000-8000-000000000174');
    });

    // Codex prints this line only when the session has no rollout to resume. Taken as the id, the
    // next Resume ran `codex resume` on it and died with "No saved session found".
    it('does not take the id 0.180.0 prints when it leaves with no conversation', () => {
      const ring = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.180.0-status-exit-without-turn.txt'), 'utf-8');
      expect(ring).toMatch(/Session ID: [0-9a-f-]{36}/);
      const scanner = new SessionIdScanner();
      expect(scanner.scanScrollback(ring, adapter.runtime.sessionId!.fromOutput!)).toBeNull();
    });

    it('does not take a codex resume typed at the shell for this session', () => {
      const output = 'PS C:\\Users\\dev\\repo> codex resume 019d60ac-b67c-7a22-bcbb-af55c8295c38 -C C:\\Users\\dev\\repo';
      expect(adapter.runtime.sessionId!.fromOutput!(output)).toBeNull();
    });

    it('returns null for unrelated output', () => {
      expect(adapter.runtime.sessionId!.fromOutput!('Hello world')).toBeNull();
      expect(adapter.runtime.sessionId!.fromOutput!('')).toBeNull();
    });
  });

  // The scan matches on session_meta.payload.timestamp, which is the launch time, so the manager may
  // trust a match inside the spawn window. Without the flag it drops a late capture.
  it('declares filesystemMatchWithinSpawnWindow on its session id strategy', () => {
    expect(adapter.runtime.sessionId!.filesystemMatchWithinSpawnWindow).toBe(true);
  });

  describe('captureSessionIdFromFilesystem', () => {
    // Writes synthetic rollout files into Codex's sessions layout and verifies
    // capture-by-cwd. The home is a temp CODEX_HOME, as in the ensureTrust block:
    // against the developer's real ~/.codex every run left today's dated folder
    // behind, empty, and that folder is what the session-id report's `id_store`
    // reads as "Codex wrote a session today".
    const createdFiles: string[] = [];
    let sessionsDir: string;
    let sessionsHome: string;
    const originalCodexHome = process.env.CODEX_HOME;

    function writeRollout(uuid: string, cwd: string, createdAt: Date = new Date(), extraPayload: Record<string, unknown> = {}): string {
      const iso = createdAt.toISOString();
      const fileName = `rollout-${iso.replace(/[:.]/g, '-').replace('Z', '')}-${uuid}.jsonl`;
      const filepath = path.join(sessionsDir, fileName);
      fs.writeFileSync(filepath, JSON.stringify({
        timestamp: iso,
        type: 'session_meta',
        // payload.timestamp is the authoritative session creation time
        // used by captureSessionIdFromFilesystem's precise filter.
        payload: { id: uuid, cli_version: '0.118.0', cwd, timestamp: iso, ...extraPayload },
      }) + '\n');
      createdFiles.push(filepath);
      return filepath;
    }

    beforeEach(() => {
      sessionsHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-sessions-'));
      process.env.CODEX_HOME = sessionsHome;
      const iso = new Date().toISOString();
      sessionsDir = path.join(sessionsHome, 'sessions', iso.slice(0, 4), iso.slice(5, 7), iso.slice(8, 10));
      fs.mkdirSync(sessionsDir, { recursive: true });
    });

    afterEach(() => {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      createdFiles.length = 0;
      fs.rmSync(sessionsHome, { recursive: true, force: true });
    });

    it('captures the UUID for a rollout file whose session_meta.cwd matches', async () => {
      writeRollout('aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee', '/tmp/task-a');
      const result = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000),
        cwd: '/tmp/task-a',
        maxAttempts: 2,
      });
      expect(result).toBe('aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee');
    });

    // A `spawn_agent` child writes a rollout of its own in the same folder and
    // cwd, seconds after its parent (codex-cli 0.171.0: `source.subagent` and a
    // `parent_thread_id` in its session_meta). Its id is not the session's: a
    // resume of it would reopen the child. Here it sorts first in the folder.
    it('never captures a subagent\'s rollout as the session', async () => {
      const parentId = 'dddd4444-dddd-dddd-dddd-dddddddddddd';
      const childId = '01a20a02-6552-7ec2-b380-6ea45a4b7ced';
      const subagentMeta = {
        parent_thread_id: parentId,
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_path: '/root/reply_ok' } } },
      };
      writeRollout(childId, '/tmp/task-sub', new Date(Date.now() - 1000), subagentMeta);
      const alone = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-sub', maxAttempts: 1,
      });
      expect(alone).toBeNull();
      writeRollout(parentId, '/tmp/task-sub');
      const withParent = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-sub', maxAttempts: 1,
      });
      expect(withParent).toBe(parentId);
    });

    // The two session_meta lines codex-cli 0.171.0 wrote for a parent and its
    // spawn_agent child, with the cwd and times moved into this test's window.
    it('captures the parent and never the child, from the real 0.171.0 session_meta lines', async () => {
      const fixturePath = path.join(__dirname, '..', 'fixtures', 'codex-0.171.0-subagent-session-meta.jsonl');
      const [parentLine, childLine] = fs.readFileSync(fixturePath, 'utf-8').split('\n').filter((line) => line.trim().length > 0);
      const parent = JSON.parse(parentLine).payload as Record<string, unknown> & { id: string };
      const child = JSON.parse(childLine).payload as Record<string, unknown> & { id: string };
      const cwd = '/tmp/task-real-fixture';
      const startedAt = new Date(Date.now() - 1000);
      const iso = startedAt.toISOString();
      writeRollout(child.id, cwd, startedAt, { ...child, id: child.id, cwd, timestamp: iso });
      const childAlone = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd, maxAttempts: 1,
      });
      expect(childAlone).toBeNull();
      writeRollout(parent.id, cwd, startedAt, { ...parent, id: parent.id, cwd, timestamp: iso });
      const withParent = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd, maxAttempts: 1,
      });
      expect(withParent).toBe(parent.id);
    });

    // Either marker alone says "child": dropping half of the check would let
    // a child whose other marker is absent become the session.
    it.each([
      ['only parent_thread_id', { parent_thread_id: 'dddd4444-dddd-dddd-dddd-dddddddddddd' }],
      ['only source.subagent', { source: { subagent: { thread_spawn: { depth: 1 } } } }],
    ])('never captures a rollout with %s', async (_description, marker) => {
      writeRollout('eeee5555-eeee-eeee-eeee-eeeeeeeeeeee', '/tmp/task-marker', new Date(Date.now() - 1000), marker);
      const result = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-marker', maxAttempts: 1,
      });
      expect(result).toBeNull();
    });

    it('disambiguates concurrent spawns by cwd (prevents task A from stealing task B\'s session)', async () => {
      // REGRESSION: two fresh rollout files in the same dir. Without
      // cwd matching, picking "newest by mtime" would cross-contaminate.
      writeRollout('aaaa1111-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '/tmp/task-a');
      writeRollout('bbbb2222-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '/tmp/task-b');

      const resultA = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-a', maxAttempts: 2,
      });
      const resultB = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-b', maxAttempts: 2,
      });
      expect(resultA).toBe('aaaa1111-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
      expect(resultB).toBe('bbbb2222-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    });

    it('ignores rollout files with mtime before spawnedAt', async () => {
      const filepath = writeRollout('cccc3333-cccc-cccc-cccc-cccccccccccc', '/tmp/stale');
      const pastTime = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(filepath, pastTime, pastTime);

      const result = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(), cwd: '/tmp/stale', maxAttempts: 1,
      });
      expect(result).toBeNull();
    });

    it('ignores an actively-running prior session in the same cwd (fresh mtime but old session_meta.timestamp)', async () => {
      // REGRESSION: file mtime alone is unreliable - a long-running
      // Codex session appending events to its rollout keeps mtime
      // fresh. The precise filter is payload.timestamp, which is
      // written once at session start. Simulate the hole:
      //   1. Write an "old" session with payload.timestamp 2 minutes ago
      //   2. Touch its mtime to NOW (as if it just appended an event)
      //   3. Our spawn happens NOW; scanner must NOT pick up the old one.
      const oldSessionCreated = new Date(Date.now() - 120_000);
      const oldFilepath = writeRollout(
        'dddd4444-dddd-dddd-dddd-dddddddddddd',
        '/tmp/shared-cwd',
        oldSessionCreated,
      );
      const now = new Date();
      fs.utimesSync(oldFilepath, now, now);

      const result = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(),
        cwd: '/tmp/shared-cwd',
        maxAttempts: 1,
      });
      expect(result).toBeNull();
    });

    // A recent session_meta line carries the base instructions and the project's
    // AGENTS.md, so in a large repo the first line is long. A read cut short at a
    // fixed head would fail that rollout on every pass.
    it('captures a rollout whose session_meta line is far longer than one read', async () => {
      const id = 'ffff6666-ffff-ffff-ffff-ffffffffffff';
      writeRollout(id, '/tmp/task-long-meta', new Date(), { base_instructions: 'x'.repeat(300_000) });
      const result = await CodexSessionHistoryParser.captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 2000), cwd: '/tmp/task-long-meta', maxAttempts: 1,
      });
      expect(result).toBe(id);
    });

    // Codex writes its rollout at the first turn, and a Command Terminal has no
    // opening prompt, so the rollout appears whenever its user first types. The
    // scan stopped after about 10 s, and a first message sent later was never
    // captured (Sentry DESKTOP-36 on 0.70.0, a hook-less Codex typed into after
    // that). The rollout's session_meta carries the launch time, a few seconds
    // after the spawn (measured on 0.171.0), whenever the file appears.
    describe('in a terminal whose first message comes late', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
      afterEach(() => vi.useRealTimers());

      it('captures a rollout written 15 s after the spawn', async () => {
        const id = '1a1a1a1a-2b2b-4c3c-8d4d-5e5e5e5e5e5e';
        const spawnedAt = new Date();
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd: '/tmp/task-late', shouldContinue: () => true });
        await vi.advanceTimersByTimeAsync(15_000);
        writeRollout(id, '/tmp/task-late', new Date(spawnedAt.getTime() + 3_000));
        await vi.advanceTimersByTimeAsync(1_500);
        await expect(scan).resolves.toBe(id);
      });

      it('passes over a rollout another session claimed, and takes its own written after it', async () => {
        const claimedId = '2b2b2b2b-3c3c-4d4d-8e5e-6f6f6f6f6f6f';
        const ownId = '3c3c3c3c-4d4d-4e5e-8f6f-707070707070';
        const spawnedAt = new Date();
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
          spawnedAt,
          cwd: '/tmp/task-shared',
          shouldContinue: () => true,
          claimedSessionIds: () => new Set([claimedId]),
        });
        writeRollout(claimedId, '/tmp/task-shared', new Date(spawnedAt.getTime() + 1_000));
        await vi.advanceTimersByTimeAsync(20_000);
        writeRollout(ownId, '/tmp/task-shared', new Date(spawnedAt.getTime() + 2_000));
        await vi.advanceTimersByTimeAsync(1_500);
        await expect(scan).resolves.toBe(ownId);
      });

      it('stops once shouldContinue answers no, and takes no rollout written after', async () => {
        let keepGoing = true;
        const spawnedAt = new Date();
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd: '/tmp/task-stopped', shouldContinue: () => keepGoing });
        await vi.advanceTimersByTimeAsync(3_000);
        keepGoing = false;
        await vi.advanceTimersByTimeAsync(1_000);
        writeRollout('4d4d4d4d-5e5e-4f6f-8070-818181818181', '/tmp/task-stopped', new Date(spawnedAt.getTime() + 2_000));
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(scan).resolves.toBeNull();
      });

      it('makes its last read just inside the capture ceiling', async () => {
        const spawnedAt = new Date();
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd: '/tmp/task-ceiling', shouldContinue: () => true });
        let settled = false;
        void scan.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(settled).toBe(true);
        await expect(scan).resolves.toBeNull();
      });

      // Codex stamps session_meta with its launch, and it launches when the shell runs the typed
      // line. A zsh on macOS ran it 30 to 60 s after the spawn, so the stamp fell past a window
      // measured from the spawn, and the file stayed ruled out for the rest of the scan (Sentry
      // DESKTOP-36 on 0.72.0, GitHub #1261). The file is seen here before the line's time is known.
      describe('when the shell runs the typed line late', () => {
        it('captures a rollout stamped 45 s in, once the line is known to have run at 44 s', async () => {
          const id = '5e5e5e5e-6f6f-4070-8181-929292929292';
          const spawnedAt = new Date();
          let typedLineRanAt: Date | null = null;
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-slow-shell', shouldContinue: () => true, typedLineRanAt: () => typedLineRanAt,
          });
          await vi.advanceTimersByTimeAsync(45_000);
          writeRollout(id, '/tmp/task-slow-shell', new Date(spawnedAt.getTime() + 45_000));
          await vi.advanceTimersByTimeAsync(1_500);
          typedLineRanAt = new Date(spawnedAt.getTime() + 44_000);
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(id);
        });

        // The line's recorded time is the first text after the shell's clear, which can follow
        // Codex's launch stamp by seconds. So only the ceiling moves with it, never the floor.
        it('captures a rollout stamped before the line\'s recorded time', async () => {
          const id = 'd6d6d6d6-e7e7-48f8-8909-1a1a1a1a1a1a';
          const spawnedAt = new Date();
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-stamp-before-output', shouldContinue: () => true,
            typedLineRanAt: () => new Date(spawnedAt.getTime() + 44_000),
          });
          await vi.advanceTimersByTimeAsync(45_000);
          writeRollout(id, '/tmp/task-stamp-before-output', new Date(spawnedAt.getTime() + 40_000));
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          await expect(scan).resolves.toBe(id);
        });

        it('never takes a sibling launched after its window, however late its own line ran', async () => {
          const spawnedAt = new Date();
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-slow-sibling', shouldContinue: () => true,
            typedLineRanAt: () => new Date(spawnedAt.getTime() + 44_000),
          });
          await vi.advanceTimersByTimeAsync(80_000);
          writeRollout('6f6f6f6f-7070-4181-9292-a3a3a3a3a3a3', '/tmp/task-slow-sibling', new Date(spawnedAt.getTime() + 80_000));
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          await expect(scan).resolves.toBeNull();
        });

        it('keeps the spawn\'s window for a line run at once', async () => {
          const ownId = '70707070-8181-4292-a3a3-b4b4b4b4b4b4';
          const spawnedAt = new Date();
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-quick-shell', shouldContinue: () => true,
            typedLineRanAt: () => new Date(spawnedAt.getTime() + 500),
          });
          writeRollout('81818181-9292-43a3-b4b4-c5c5c5c5c5c5', '/tmp/task-quick-shell', new Date(spawnedAt.getTime() + 31_500));
          await vi.advanceTimersByTimeAsync(1_500);
          writeRollout(ownId, '/tmp/task-quick-shell', new Date(spawnedAt.getTime() + 3_000));
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(ownId);
        });

        it('still captures a rollout inside the spawn window when the line\'s time is not a number', async () => {
          const id = 'a3a3a3a3-b4b4-45c5-86d6-e7e7e7e7e7e7';
          const spawnedAt = new Date();
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-nan-line', shouldContinue: () => true,
            typedLineRanAt: () => new Date(Number.NaN),
          });
          writeRollout(id, '/tmp/task-nan-line', new Date(spawnedAt.getTime() + 3_000));
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(id);
        });

        // The rollout is read while unclaimed and past the ceiling, so it is held. Another session then
        // claims it, and the ceiling moves past its stamp. The held file must stay passed over until the
        // claim is dropped.
        it('does not take a held rollout while another session has claimed it', async () => {
          const id = 'b4b4b4b4-c5c5-46d6-87e7-f8f8f8f8f8f8';
          const spawnedAt = new Date();
          const claimed = new Set<string>();
          let typedLineRanAt: Date | null = null;
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-held-claimed', shouldContinue: () => true,
            claimedSessionIds: () => claimed, typedLineRanAt: () => typedLineRanAt,
          });
          let settled = false;
          void scan.then(() => { settled = true; });
          writeRollout(id, '/tmp/task-held-claimed', new Date(spawnedAt.getTime() + 45_000));
          await vi.advanceTimersByTimeAsync(1_500);
          claimed.add(id);
          typedLineRanAt = new Date(spawnedAt.getTime() + 44_000);
          await vi.advanceTimersByTimeAsync(4_500);
          expect(settled).toBe(false);
          claimed.delete(id);
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(id);
        });

        it('keeps the spawn\'s window while the line\'s time is never known', async () => {
          const spawnedAt = new Date();
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd: '/tmp/task-no-line', shouldContinue: () => true, typedLineRanAt: () => null,
          });
          await vi.advanceTimersByTimeAsync(45_000);
          writeRollout('92929292-a3a3-44b4-c5c5-d6d6d6d6d6d6', '/tmp/task-no-line', new Date(spawnedAt.getTime() + 45_000));
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          await expect(scan).resolves.toBeNull();
        });
      });

      // Each of these watches the parser's own file reads, so a regression that stops
      // remembering a ruled-out file shows as a second read of the same path.
      describe('across passes of one scan', () => {
        afterEach(() => vi.restoreAllMocks());

        function countCallsFor(spy: { mock: { calls: unknown[][] } }, filePath: string): number {
          return spy.mock.calls.filter((call) => call[0] === filePath).length;
        }

        it('stats a file with a stale mtime once, however many passes follow', async () => {
          const filePath = writeRollout('5e5e5e5e-6f6f-4a7a-8b8b-9c9c9c9c9c9c', '/tmp/task-stale-cache', new Date());
          const staleTime = new Date(Date.now() - 5 * 60_000);
          fs.utimesSync(filePath, staleTime, staleTime);
          const statSpy = vi.spyOn(fs, 'statSync');
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: '/tmp/task-stale-cache', shouldContinue: () => true });
          await vi.advanceTimersByTimeAsync(4_500);
          expect(countCallsFor(statSpy, filePath)).toBe(1);
          void scan;
        });

        it('reads a complete first line for another cwd once, however many passes follow', async () => {
          const filePath = writeRollout('6f6f6f6f-7a7a-4b8b-8c9c-adadadadadad', '/tmp/task-other-cwd', new Date());
          const openSpy = vi.spyOn(fs, 'openSync');
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: '/tmp/task-mine', shouldContinue: () => true });
          await vi.advanceTimersByTimeAsync(4_500);
          expect(countCallsFor(openSpy, filePath)).toBe(1);
          void scan;
        });

        it('reads a rollout of this folder stamped past the ceiling once, however many passes follow', async () => {
          const cwd = '/tmp/task-held-once';
          const spawnedAt = new Date();
          const filePath = writeRollout('c5c5c5c5-d6d6-47e7-88f8-090909090909', cwd, new Date(spawnedAt.getTime() + 45_000));
          const openSpy = vi.spyOn(fs, 'openSync');
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd, shouldContinue: () => true, typedLineRanAt: () => null,
          });
          await vi.advanceTimersByTimeAsync(9_000);
          expect(countCallsFor(openSpy, filePath)).toBe(1);
          void scan;
        });

        it('reads a rollout that may be another session\'s once, and takes it once it may not', async () => {
          const id = 'd7d7d7d7-e8e8-49f9-8a0a-1b1b1b1b1b1b';
          const cwd = '/tmp/task-in-doubt';
          const spawnedAt = new Date();
          const createdAt = new Date(spawnedAt.getTime() + 3_000);
          const filePath = writeRollout(id, cwd, createdAt);
          const openSpy = vi.spyOn(fs, 'openSync');
          const mayBeAnotherSessions = vi.fn().mockReturnValue(true);
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd, shouldContinue: () => true, mayBeAnotherSessions,
          });
          await vi.advanceTimersByTimeAsync(5_500);
          expect(mayBeAnotherSessions.mock.calls.length).toBeGreaterThan(3);
          expect(mayBeAnotherSessions).toHaveBeenLastCalledWith({ agentSessionId: id, startedAt: createdAt });
          expect(countCallsFor(openSpy, filePath)).toBe(1);
          mayBeAnotherSessions.mockReturnValue(false);
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(id);
          expect(countCallsFor(openSpy, filePath)).toBe(1);
        });

        it('never asks about a rollout stamped past the ceiling, and asks once the ceiling moves past it', async () => {
          const id = 'e8e8e8e8-f9f9-4a0a-8b1b-2c2c2c2c2c2c';
          const cwd = '/tmp/task-past-ceiling';
          const spawnedAt = new Date();
          writeRollout(id, cwd, new Date(spawnedAt.getTime() + 45_000));
          const mayBeAnotherSessions = vi.fn().mockReturnValue(false);
          let typedLineRanAt: Date | null = null;
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd, shouldContinue: () => true, typedLineRanAt: () => typedLineRanAt, mayBeAnotherSessions,
          });
          await vi.advanceTimersByTimeAsync(9_000);
          expect(mayBeAnotherSessions).not.toHaveBeenCalled();
          typedLineRanAt = new Date(spawnedAt.getTime() + 44_000);
          await vi.advanceTimersByTimeAsync(1_500);
          expect(mayBeAnotherSessions).toHaveBeenCalledWith({ agentSessionId: id, startedAt: new Date(spawnedAt.getTime() + 45_000) });
          await expect(scan).resolves.toBe(id);
        });

        it('never asks about a held rollout whose id another session now claims, and asks again once it is released', async () => {
          const id = 'f9f9f9f9-0a0a-4b1b-8c2c-3d3d3d3d3d3d';
          const cwd = '/tmp/task-held-claim-asked';
          const spawnedAt = new Date();
          writeRollout(id, cwd, new Date(spawnedAt.getTime() + 3_000));
          const claimed = new Set<string>();
          const mayBeAnotherSessions = vi.fn().mockReturnValue(true);
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({
            spawnedAt, cwd, shouldContinue: () => true, claimedSessionIds: () => claimed, mayBeAnotherSessions,
          });
          await vi.advanceTimersByTimeAsync(1_500);
          expect(mayBeAnotherSessions).toHaveBeenCalled();
          claimed.add(id);
          mayBeAnotherSessions.mockClear();
          await vi.advanceTimersByTimeAsync(4_500);
          expect(mayBeAnotherSessions).not.toHaveBeenCalled();
          claimed.delete(id);
          mayBeAnotherSessions.mockReturnValue(false);
          await vi.advanceTimersByTimeAsync(1_500);
          expect(mayBeAnotherSessions).toHaveBeenCalled();
          await expect(scan).resolves.toBe(id);
        });

        it('reads a complete first line that is not JSON once, however many passes follow', async () => {
          const filePath = path.join(sessionsDir, 'rollout-2026-01-01T00-00-00-7a7a7a7a-8b8b-4c9c-8dad-bebebebebebe.jsonl');
          fs.writeFileSync(filePath, 'this is not json\n');
          const openSpy = vi.spyOn(fs, 'openSync');
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(), cwd: '/tmp/task-not-json', shouldContinue: () => true });
          await vi.advanceTimersByTimeAsync(4_500);
          expect(countCallsFor(openSpy, filePath)).toBe(1);
          void scan;
        });

        it('captures a rollout whose first line was truncated JSON with no newline on an earlier pass', async () => {
          const id = '8b8b8b8b-9c9c-4dad-8ebe-cfcfcfcfcfcf';
          const cwd = '/tmp/task-partial-line';
          const spawnedAt = new Date();
          const iso = new Date(spawnedAt.getTime() + 2_000).toISOString();
          const fullLine = JSON.stringify({ timestamp: iso, type: 'session_meta', payload: { id, cwd, timestamp: iso } });
          const filePath = path.join(sessionsDir, `rollout-${iso.replace(/[:.]/g, '-').replace('Z', '')}-${id}.jsonl`);
          fs.writeFileSync(filePath, fullLine.slice(0, 40));
          const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd, shouldContinue: () => true });
          await vi.advanceTimersByTimeAsync(2_500);
          fs.writeFileSync(filePath, fullLine + '\n');
          await vi.advanceTimersByTimeAsync(1_500);
          await expect(scan).resolves.toBe(id);
        });
      });

      it('captures a rollout whose only line is complete JSON with no trailing newline', async () => {
        const id = '9c9c9c9c-adad-4ebe-8fcf-d0d0d0d0d0d0';
        const cwd = '/tmp/task-no-newline';
        const spawnedAt = new Date();
        const iso = new Date(spawnedAt.getTime() + 1_000).toISOString();
        const filePath = path.join(sessionsDir, `rollout-${iso.replace(/[:.]/g, '-').replace('Z', '')}-${id}.jsonl`);
        fs.writeFileSync(filePath, JSON.stringify({ timestamp: iso, type: 'session_meta', payload: { id, cwd, timestamp: iso } }));
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd, maxAttempts: 1 });
        await expect(scan).resolves.toBe(id);
      });

      it('never captures a rollout whose first line is over 4 MiB', async () => {
        const id = 'adadadad-bebe-4fcf-80d0-e1e1e1e1e1e1';
        writeRollout(id, '/tmp/task-over-cap', new Date(), { base_instructions: 'x'.repeat(4 * 1024 * 1024 + 1_000) });
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt: new Date(Date.now() - 2_000), cwd: '/tmp/task-over-cap', maxAttempts: 1 });
        await expect(scan).resolves.toBeNull();
      });

      // A scan that crosses UTC midnight must see the new day's folder, which the scan's first pass
      // could not name. Codex writes the rollout there once its user types.
      it('captures a rollout written into the next UTC day\'s folder after midnight passes', async () => {
        vi.setSystemTime(new Date('2026-03-10T23:59:57.000Z'));
        const id = 'bebebebe-cfcf-40d0-81e1-f2f2f2f2f2f2';
        const cwd = '/tmp/task-midnight';
        const spawnedAt = new Date();
        const scan = CodexSessionHistoryParser.captureSessionIdFromFilesystem({ spawnedAt, cwd, shouldContinue: () => true });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(new Date().toISOString().slice(0, 10)).toBe('2026-03-11');
        const createdAt = new Date(spawnedAt.getTime() + 4_000);
        const iso = createdAt.toISOString();
        const nextDayDir = path.join(sessionsHome, 'sessions', '2026', '03', '11');
        fs.mkdirSync(nextDayDir, { recursive: true });
        fs.writeFileSync(
          path.join(nextDayDir, `rollout-${iso.replace(/[:.]/g, '-').replace('Z', '')}-${id}.jsonl`),
          JSON.stringify({ timestamp: iso, type: 'session_meta', payload: { id, cwd, timestamp: iso } }) + '\n',
        );
        await vi.advanceTimersByTimeAsync(1_500);
        await expect(scan).resolves.toBe(id);
      });

      // Command Terminals open in the project root, so two hook-less Codex can scan
      // one folder at once. A rollout must never give both, or the wrong one, its id:
      // a Resume would reopen the other terminal's conversation. The real manager runs
      // the real scan here, wired by the real adapter.
      describe('in two terminals that share the folder', () => {
        const cwd = '/tmp/task-shared-root';
        const olderTerminal = 'aaaaaaaa-older-terminal';
        const newerTerminal = 'bbbbbbbb-newer-terminal';
        const rolloutId = 'cfcfcfcf-d0d0-41e1-82f2-030303030303';
        const adapter = new CodexAdapter();
        let manager: SessionIdManager;
        let openTerminals: Set<string>;
        let capturedIds: Map<string, string>;
        let warnings: string[];

        function makeSharedRootManager(mayHaveBeenPrompted?: (sessionId: string) => boolean): SessionIdManager {
          return new SessionIdManager({
            hasAgentSessionId: (sessionId) => capturedIds.has(sessionId),
            notifyAgentSessionId: (sessionId, capturedId) => { capturedIds.set(sessionId, capturedId); },
            sessionExists: (sessionId) => openTerminals.has(sessionId),
            agentSessionIdOf: (sessionId) => capturedIds.get(sessionId) ?? null,
            claimedSessionIdsBesides: (sessionId) => new Set(
              [...capturedIds].filter(([holder]) => holder !== sessionId).map(([, claimedId]) => claimedId),
            ),
            mayHaveBeenPrompted,
          });
        }

        beforeEach(() => {
          openTerminals = new Set();
          capturedIds = new Map();
          warnings = [];
          manager = makeSharedRootManager();
          vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)); });
          vi.spyOn(console, 'log').mockImplementation(() => {});
        });

        afterEach(async () => {
          for (const sessionId of openTerminals) manager.removeSession(sessionId);
          openTerminals.clear();
          await vi.advanceTimersByTimeAsync(5_000);
          vi.restoreAllMocks();
        });

        function openTerminal(sessionId: string): void {
          openTerminals.add(sessionId);
          manager.init(sessionId, adapter, cwd, adapter.name);
        }

        function codexWritesRollout(stampedAt: Date): void {
          const filePath = writeRollout(rolloutId, cwd, stampedAt);
          // The disk stamps real time, and the scan compares the mtime with the faked clock.
          const now = new Date();
          fs.utimesSync(filePath, now, now);
        }

        it('gives a late rollout to neither when they started 10 s apart', async () => {
          const startedAtMs = Date.now();
          openTerminal(olderTerminal);
          await vi.advanceTimersByTimeAsync(10_000);
          openTerminal(newerTerminal);
          await vi.advanceTimersByTimeAsync(110_000);
          // Stamped inside both terminals' match windows, so both scans find it.
          codexWritesRollout(new Date(startedAtMs + 13_000));
          await vi.advanceTimersByTimeAsync(10_000);

          expect([...capturedIds]).toEqual([]);
          const drops = warnings.filter((warning) => warning.includes('Dropped a session ID found in the folder'));
          expect(drops).toHaveLength(2);
          expect(drops).toEqual(expect.arrayContaining([
            expect.stringContaining('for aaaaaaaa:'),
            expect.stringContaining('for bbbbbbbb:'),
          ]));
        });

        // By 3 minutes the older scan reads every 5 s (185 s) and the newer one every
        // second (184.5 s, 185.5 s). Each write lands where the terminal that does not
        // own the rollout reads it first.
        it.each([
          { typedInto: 'older', owner: olderTerminal, launchedAtMs: 0, writtenAtMs: 185_100 },
          { typedInto: 'newer', owner: newerTerminal, launchedAtMs: 120_500, writtenAtMs: 184_700 },
        ])('gives a late rollout to the $typedInto terminal alone when they started 2 minutes apart', async ({ owner, launchedAtMs, writtenAtMs }) => {
          const startedAtMs = Date.now();
          openTerminal(olderTerminal);
          await vi.advanceTimersByTimeAsync(120_500);
          openTerminal(newerTerminal);
          await vi.advanceTimersByTimeAsync(writtenAtMs - 120_500);
          // session_meta carries its terminal's launch time, however late the file appears.
          codexWritesRollout(new Date(startedAtMs + launchedAtMs + 3_000));
          await vi.advanceTimersByTimeAsync(10_000);

          expect([...capturedIds]).toEqual([[owner, rolloutId]]);
        });

        // GitHub #1291. The older terminal's scan meets the newer one's rollout first, inside its
        // own window. It used to take that match, drop it, and stop.
        it('never takes the newer terminal\'s rollout, and still gets its own, when they started 18 s apart', async () => {
          const olderRolloutId = 'dfdfdfdf-e0e0-41f1-8202-131313131313';
          const prompted = new Set<string>();
          manager = makeSharedRootManager((sessionId) => prompted.has(sessionId));
          const startedAtMs = Date.now();
          openTerminal(olderTerminal);
          await vi.advanceTimersByTimeAsync(18_000);
          openTerminal(newerTerminal);
          await vi.advanceTimersByTimeAsync(10_000);
          // Both were typed into, so only the stamps tell the rollouts apart.
          prompted.add(olderTerminal);
          prompted.add(newerTerminal);
          codexWritesRollout(new Date(startedAtMs + 18_300));
          await vi.advanceTimersByTimeAsync(10_000);
          expect([...capturedIds]).toEqual([]);

          const olderPath = writeRollout(olderRolloutId, cwd, new Date(startedAtMs + 300));
          const now = new Date();
          fs.utimesSync(olderPath, now, now);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(Object.fromEntries(capturedIds)).toEqual({ [olderTerminal]: olderRolloutId, [newerTerminal]: rolloutId });
        });
      });
    });
  });

  describe('runtime.statusFile', () => {
    it('is defined with parseStatus, parseEvent, and isFullRewrite', () => {
      const statusFile = adapter.runtime.statusFile;
      expect(statusFile).toBeDefined();
      expect(statusFile!.parseStatus).toBeTypeOf('function');
      expect(statusFile!.parseEvent).toBeTypeOf('function');
      expect(statusFile!.isFullRewrite).toBe(false);
    });

    it('parseStatus returns null (Codex has no statusline)', () => {
      expect(adapter.runtime.statusFile!.parseStatus('')).toBeNull();
      expect(adapter.runtime.statusFile!.parseStatus('{"some":"data"}')).toBeNull();
    });

    it('parseEvent parses valid event-bridge JSONL into SessionEvent', () => {
      const line = JSON.stringify({ ts: 1234567890, type: 'tool_start', tool: 'bash' });
      const event = adapter.runtime.statusFile!.parseEvent(line);
      expect(event).toEqual({ ts: 1234567890, type: 'tool_start', tool: 'bash' });
    });

    it('parseEvent returns null for malformed JSON', () => {
      expect(adapter.runtime.statusFile!.parseEvent('not json')).toBeNull();
      expect(adapter.runtime.statusFile!.parseEvent('')).toBeNull();
    });
  });

  describe('extractSessionId', () => {
    it('extracts thread_id from hookContext JSON', () => {
      const hookContext = JSON.stringify({ thread_id: 'thr_abc123' });
      expect(adapter.runtime.sessionId!.fromHook!(hookContext)).toBe('thr_abc123');
    });

    it('extracts threadId (camelCase) from hookContext JSON', () => {
      const hookContext = JSON.stringify({ threadId: '019d60ac-b67c-7a22-bcbb-af55c8295c38' });
      expect(adapter.runtime.sessionId!.fromHook!(hookContext)).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
    });

    it('prefers thread_id over threadId', () => {
      const hookContext = JSON.stringify({ thread_id: 'preferred', threadId: 'fallback' });
      expect(adapter.runtime.sessionId!.fromHook!(hookContext)).toBe('preferred');
    });

    it('reads session_id, the field Codex 0.163.0 SessionStart payloads carry, ahead of thread_id', () => {
      const fixture = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-hooks', 'codex-0.154.0-session-start.json'), 'utf-8');
      expect(adapter.runtime.sessionId!.fromHook!(fixture)).toBe('00000000-0000-4000-8000-4216b01c397e');
      const both = JSON.stringify({ session_id: 'from-session-id', thread_id: 'from-thread-id' });
      expect(adapter.runtime.sessionId!.fromHook!(both)).toBe('from-session-id');
    });

    it('returns null when hookContext has no session or thread id', () => {
      const hookContext = JSON.stringify({ cwd: 'C:/Users/dev/repo' });
      expect(adapter.runtime.sessionId!.fromHook!(hookContext)).toBeNull();
    });

    it('returns null for invalid JSON', () => {
      expect(adapter.runtime.sessionId!.fromHook!('not json')).toBeNull();
    });

    it('returns null for empty string', () => {
      expect(adapter.runtime.sessionId!.fromHook!('')).toBeNull();
    });
  });

  describe('activity detection strategy', () => {
    it('is hook-driven with a PTY fallback that has no detectIdle', () => {
      const strategy = adapter.runtime.activity;
      expect(strategy.kind).toBe('hooks_and_pty');
      // Codex does NOT use detectIdle. The guillemet (›) is always
      // visible in the Ink TUI prompt area, even during active work,
      // so it causes false idle transitions. The silence timer
      // (PTY_SILENCE_THRESHOLD_MS) is the fallback's only idle signal.
      expect((strategy as { detectIdle?: unknown }).detectIdle).toBeUndefined();
    });

    it('keeps its rollout from turning the PTY fallback off, and reports turn ends', () => {
      // The rollout carries no turn starts or ends (task #859), so a session
      // whose hooks Codex did not confirm keeps the PTY tracker.
      expect(adapter.runtime.sessionHistory?.suppressesPtyFallback).toBe(false);
      expect(adapter.runtime.reportsTurnEnd).toBe(true);
    });
  });

  describe('concurrent-session hook holds', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-codex-refcount-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const seedHooksFile = (directory: string): string => {
      const codexDir = path.join(directory, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const hooksFile = path.join(codexDir, 'hooks.json');
      const kangenticHook = {
        event: 'PreToolUse',
        command: 'node "/seed/.kangentic/event-bridge.js" "/events.jsonl" tool_start',
        timeout_secs: 10,
      };
      fs.writeFileSync(hooksFile, JSON.stringify([kangenticHook]));
      return hooksFile;
    };

    // Holds are keyed by the session's own id (`ptySessionId`), never by its
    // task, and record the project root the build swept.
    const buildFor = (cwd: string, ptySessionId: string, extra: Partial<SpawnCommandOptions> = {}) => {
      adapter.buildCommand(makeOptions({
        cwd,
        taskId: `task-of-${ptySessionId}`,
        ptySessionId,
        eventsOutputPath: path.join(cwd, '.kangentic', 'sessions', ptySessionId, 'events.jsonl'),
        ...extra,
      }));
    };

    it('strips hooks only after the last live session releases', () => {
      // Two concurrent sessions in the same cwd, distinct tasks.
      buildFor(tempDir, 'session-a');
      buildFor(tempDir, 'session-b');

      // Replace the real buildHooks output with a deterministic seed that
      // carries a recognizable Kangentic signature so we can assert strip vs keep.
      const hooksFile = seedHooksFile(tempDir);

      // session-a releases: hooks must remain because session-b is still live.
      adapter.removeHooks(tempDir, 'session-a');
      expect(fs.existsSync(hooksFile)).toBe(true);
      const afterFirst = JSON.parse(fs.readFileSync(hooksFile, 'utf-8'));
      expect(afterFirst.length).toBe(1);

      // session-b releases: now hooks are stripped. With only Kangentic hooks
      // remaining, safelyUpdateSettingsFile deletes the whole file.
      adapter.removeHooks(tempDir, 'session-b');
      expect(fs.existsSync(hooksFile)).toBe(false);
    });

    it('double-release for the same session is idempotent (suspend + onExit)', () => {
      buildFor(tempDir, 'session-a');
      buildFor(tempDir, 'session-b');
      const hooksFile = seedHooksFile(tempDir);

      // session-manager.suspend() calls removeHooks explicitly, then the
      // PTY's onExit handler calls it again for the same session. Both
      // calls must be absorbed without stripping hooks while session-b is live.
      adapter.removeHooks(tempDir, 'session-a');
      adapter.removeHooks(tempDir, 'session-a');

      expect(fs.existsSync(hooksFile)).toBe(true);
      const afterDoubleRelease = JSON.parse(fs.readFileSync(hooksFile, 'utf-8'));
      expect(afterDoubleRelease.length).toBe(1);
    });

    it('an older session of the same task releasing late keeps the newer session\'s hold', () => {
      buildFor(tempDir, 'old-session', { taskId: 'task-a' });
      buildFor(tempDir, 'new-session', { taskId: 'task-a' });
      const hooksFile = seedHooksFile(tempDir);

      adapter.removeHooks(tempDir, 'old-session');
      expect(fs.existsSync(hooksFile)).toBe(true);

      adapter.removeHooks(tempDir, 'new-session');
      expect(fs.existsSync(hooksFile)).toBe(false);
    });

    it('a worktree session\'s release sweeps the project root its build held', () => {
      // The build sweeps `<projectRoot>/.codex/hooks.json`, while the session
      // layer releases with the worktree it ran in.
      const worktree = path.join(tempDir, '.kangentic', 'worktrees', 'task-a');
      fs.mkdirSync(worktree, { recursive: true });
      buildFor(worktree, 'session-a', { projectRoot: tempDir });
      const hooksFile = seedHooksFile(tempDir);

      adapter.removeHooks(worktree, 'session-a');
      expect(fs.existsSync(hooksFile)).toBe(false);
    });

    it('decouples holds across different cwds', () => {
      const tempDirTwo = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-codex-refcount-b-'));
      try {
        buildFor(tempDir, 'session-a');
        buildFor(tempDirTwo, 'session-b');

        seedHooksFile(tempDir);
        const hooksFileTwo = seedHooksFile(tempDirTwo);

        // Releasing session-a in tempDir does not touch tempDirTwo.
        adapter.removeHooks(tempDir, 'session-a');
        expect(fs.existsSync(hooksFileTwo)).toBe(true);
        const stillThere = JSON.parse(fs.readFileSync(hooksFileTwo, 'utf-8'));
        expect(stillThere.length).toBe(1);
      } finally {
        fs.rmSync(tempDirTwo, { recursive: true, force: true });
      }
    });

    it('tolerates removeHooks with no prior retain (crash/restart path)', () => {
      seedHooksFile(tempDir);
      expect(() => adapter.removeHooks(tempDir, 'orphan-session')).not.toThrow();
    });

    it('a call without a session id still strips (project delete sweep)', () => {
      // The project-delete sweep passes no session id and runs after every
      // session is gone.
      buildFor(tempDir, 'session-a');
      const hooksFile = seedHooksFile(tempDir);
      adapter.removeHooks(tempDir);
      expect(fs.existsSync(hooksFile)).toBe(false);
    });
  });
});

// -- agent-display-name - codex entry ----------------------------------------

describe('agent-display-name - codex entry', () => {
  it('agentDisplayName returns "Codex CLI" for "codex"', () => {
    expect(agentDisplayName('codex')).toBe('Codex CLI');
  });

  it('agentShortName returns "Codex" for "codex"', () => {
    expect(agentShortName('codex')).toBe('Codex');
  });

  it('agentInstallUrl returns the OpenAI Codex repo URL for "codex"', () => {
    expect(agentInstallUrl('codex')).toBe('https://github.com/openai/codex');
  });
});

describe('CodexAdapter.locateSessionHistoryFile - any day, no wait', () => {
  // It used to be the live-telemetry locate, which looks only in the folders
  // around today and polls 5 s for anything older. Every on-demand
  // read of an older conversation (the index, the archive, the handoff, a
  // Command Terminal's Earlier conversations row) then found nothing.
  const ROLLOUT_ID = '019df02a-e744-7de2-8f30-63d9ae3ab36a';
  let codexHome: string;
  let originalCodexHome: string | undefined;

  beforeEach(() => {
    codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-codex-locate-'));
    originalCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
  });

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  function writeRollout(year: string, month: string, day: string, sessionId: string): string {
    const directory = path.join(codexHome, 'sessions', year, month, day);
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, `rollout-${year}-${month}-${day}T10-00-00-${sessionId}.jsonl`);
    fs.writeFileSync(filePath, '{}\n');
    return filePath;
  }

  it('finds a rollout from a week back, past newer day folders, without polling', async () => {
    const weekOld = writeRollout('2026', '10', '20', ROLLOUT_ID);
    writeRollout('2026', '10', '26', 'aaaaaaaa-0000-4000-8000-000000000001');
    writeRollout('2026', '10', '27', 'aaaaaaaa-0000-4000-8000-000000000002');
    const timers = vi.spyOn(globalThis, 'setTimeout');

    await expect(new CodexAdapter().locateSessionHistoryFile(ROLLOUT_ID, '/mock/project')).resolves.toBe(weekOld);
    // The old locate slept 500 ms on a timer before each retry.
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
  });

  it('returns null at once for a rollout that is nowhere', async () => {
    writeRollout('2026', '10', '27', 'aaaaaaaa-0000-4000-8000-000000000002');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await expect(new CodexAdapter().locateSessionHistoryFile(ROLLOUT_ID, '/mock/project')).resolves.toBeNull();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
  });
});

describe('CodexAdapter transcript stats - rollout found by session id', () => {
  const SESSION_ID = '019df02a-e744-7de2-8f30-63d9ae3ab36b';
  let codexHome: string;
  let originalCodexHome: string | undefined;

  const call = (callId: string, name: string, at: string): string =>
    JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call', name, arguments: '{}', call_id: callId } });
  const result = (callId: string, text: string, at: string): string =>
    JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: text } });
  const usage = JSON.stringify({
    timestamp: '2026-10-20T10:01:00.000Z',
    type: 'token_usage_record',
    payload: { thread_id: SESSION_ID, session_id: SESSION_ID, response_id: 'resp-1', usage: { input_tokens: 900, output_tokens: 9 } },
  });

  beforeEach(() => {
    codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-codex-stats-'));
    originalCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    resetCodexResultCursorsForTests();
    const directory = path.join(codexHome, 'sessions', '2026', '10', '20');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `rollout-2026-10-20T10-00-00-${SESSION_ID}.jsonl`), `${[
      JSON.stringify({ timestamp: '2026-10-20T10:00:00.000Z', type: 'session_meta', payload: { id: SESSION_ID } }),
      call('call-1', 'exec_command', '2026-10-20T10:00:10.000Z'),
      result('call-1', 'x'.repeat(40), '2026-10-20T10:00:11.000Z'),
      call('call-2', 'apply_patch', '2026-10-20T10:20:00.000Z'),
      call('call-3', 'exec_command', '2026-10-20T11:00:10.000Z'),
      result('call-3', 'y'.repeat(8), '2026-10-20T11:00:11.000Z'),
      usage,
    ].join('\n')}\n`);
  });

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  it('counts the calls inside the window of the rollout named by the session id', async () => {
    const adapter = new CodexAdapter();
    const windowStart = Date.parse('2026-10-20T10:00:00.000Z');
    const windowEnd = Date.parse('2026-10-20T10:30:00.000Z');
    await expect(adapter.transcriptToolCounts({ agentSessionId: SESSION_ID, sinceMs: windowStart, untilMs: windowEnd })).resolves.toEqual({
      toolCallCount: 2,
      toolBreakdown: [
        // Equal counts sort by name.
        { toolName: 'apply_patch', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
        { toolName: 'Bash', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
      ],
    });
    await expect(adapter.transcriptToolCounts({ agentSessionId: SESSION_ID })).resolves.toMatchObject({ toolCallCount: 3 });
  });

  it('reads usage and result tokens from the same rollout', async () => {
    const adapter = new CodexAdapter();
    await expect(adapter.transcriptUsage({ agentSessionId: SESSION_ID })).resolves.toEqual({ inputTokens: 900, outputTokens: 9 });
    await expect(adapter.transcriptToolResultTokens({ agentSessionId: SESSION_ID })).resolves.toEqual({ Bash: 12 });
    await expect(adapter.transcriptToolResultTokens({ agentSessionId: SESSION_ID, untilMs: Date.parse('2026-10-20T10:30:00.000Z') })).resolves.toEqual({ Bash: 10 });
  });

  it('answers null when there is no session id, and when no rollout carries it', async () => {
    const adapter = new CodexAdapter();
    await expect(adapter.transcriptToolCounts({ agentSessionId: null })).resolves.toBeNull();
    await expect(adapter.transcriptUsage({ agentSessionId: null })).resolves.toBeNull();
    await expect(adapter.transcriptToolResultTokens({})).resolves.toBeNull();
    await expect(adapter.transcriptToolCounts({ agentSessionId: '019df02a-0000-4000-8000-00000000ffff' })).resolves.toBeNull();
  });
});

// Measured on 0.171.0 in a PTY (task #1182): one Ctrl+C exits Codex from an
// empty composer and clears a draft, so the second, after a pause, exits it.
// Neither key is one any Codex screen takes as a submit or an approval.
describe('CodexAdapter exit sequence', () => {
  it('is two Ctrl+C keys a pause apart, with nothing that submits', () => {
    const sequence = new CodexAdapter().getExitSequence();
    const keys = sequence.filter((step): step is string => typeof step === 'string');
    expect(keys).toEqual(['\x03', '\x03']);
    expect(sequence[1]).toEqual({ delayMs: 400 });
    expect(keys.join('')).not.toMatch(/[\r\n]/);
  });

  it('is typed into, since a console close kills Codex rather than ending it', () => {
    expect(new CodexAdapter().consoleCloseIsGraceful?.('win32') ?? false).toBe(false);
  });
});
