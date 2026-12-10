/**
 * Unit tests for GooseAdapter - detection, command building, permission-mode
 * to GOOSE_MODE mapping, and registry integration.
 *
 * These tests exercise pure logic without any Electron, DOM, or IPC
 * dependencies. Goose detection goes through the shared AgentDetector, so we
 * mock `which`, `node:fs`, and the shared `execVersion` probe.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { quoteArg } from '../../src/main/shared/paths';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { PermissionMode } from '../../src/shared/types';
import { ActivityDetection, DEFAULT_CONFIG } from '../../src/shared/types';
import {
  agentDisplayName,
  agentShortName,
  agentInstallUrl,
} from '../../src/renderer/utils/agent-display-name';

// The paths the mocked filesystem reports as installed. Fallback install
// locations (Homebrew, nvm, etc.) are deliberately NOT in this set so the
// "not found" path is reachable when `which` fails.
const installedPaths = new Set<string>(['/usr/bin/goose', '/custom/goose']);
let mockWhichResult: string | Error = '/usr/bin/goose';
let mockVersionResult: string | null = 'goose 1.10.0';
let execCallCount = 0;

vi.mock('which', () => ({
  default: async () => {
    if (mockWhichResult instanceof Error) throw mockWhichResult;
    return mockWhichResult;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    default: {
      ...original,
      existsSync: (candidatePath: string) => installedPaths.has(candidatePath),
    },
    existsSync: (candidatePath: string) => installedPaths.has(candidatePath),
  };
});

// Mock the shared --version probe so no real process is spawned. An empty
// result models a binary that produced no recognizable version.
vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: async () => {
    execCallCount++;
    return { stdout: mockVersionResult ?? '', stderr: '' };
  },
}));

// Capture the answer run so summarize is checked without a real Goose.
interface AnswerRun { args: string[]; env?: Record<string, string>; prompt: string }
let lastAnswerRun: AnswerRun | null = null;
let mockAnswer = '';
vi.mock('../../src/main/agent/shared/cli-answer', () => ({
  runCliPrintAnswer: async (input: AnswerRun) => {
    lastAnswerRun = input;
    return mockAnswer;
  },
}));
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>(),
  resolveCliTarget: async () => null,
}));

// Import after mocks are set up.
const { GooseAdapter } = await import('../../src/main/agent/adapters/goose');

// -- Helpers ------------------------------------------------------------------

/** Build minimal SpawnCommandOptions with sensible defaults. */
function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/goose',
    taskId: 'task-1',
    cwd: '/projects/my-app',
    permissionMode: 'default',
    ...overrides,
  };
}

// -- GooseAdapter -------------------------------------------------------------

describe('GooseAdapter', () => {
  let adapter: InstanceType<typeof GooseAdapter>;

  beforeEach(() => {
    adapter = new GooseAdapter();
    mockWhichResult = '/usr/bin/goose';
    mockVersionResult = 'goose 1.10.0';
    execCallCount = 0;
  });

  // -- Identity ---------------------------------------------------------------

  it('has name "goose"', () => {
    expect(adapter.name).toBe('goose');
  });

  it('has displayName "Goose CLI"', () => {
    expect(adapter.displayName).toBe('Goose CLI');
  });

  it('has sessionType "goose_agent"', () => {
    expect(adapter.sessionType).toBe('goose_agent');
  });

  it('supports caller session IDs (resume via --name)', () => {
    expect(adapter.supportsCallerSessionId).toBe(true);
  });

  it('declares Goose\'s write and edit tools as the file-changing tools, keyed on their path field', () => {
    expect(adapter.fileChangeTools).toEqual([
      { tool: 'write', pathField: 'path' },
      { tool: 'edit', pathField: 'path' },
    ]);
  });

  it('names a pasted image in an instruction Goose\'s read_image tool can follow', () => {
    expect(adapter.pastedImageReferenceTemplate).toBe('Read this image: {path} ');
  });

  it('scopes its transcript reads by time', () => {
    expect(adapter.scopesTranscriptReadsByTime).toBe(true);
  });

  describe('transcript reads for a Goose in a WSL distro, or with no session id', () => {
    const place = { distro: 'Ubuntu', linuxCliPath: '/usr/bin/goose' } as Parameters<typeof adapter.parseTranscript>[2];

    it('does not page a distro Goose\'s history', async () => {
      await expect(adapter.readTranscriptPage(
        'name-1', '/projects/my-app', { direction: 'before', maxBytes: 200 }, place,
      )).resolves.toEqual({ status: 'unavailable', reason: 'unsupported_agent' });
    });

    it('reads no tool counts or result tokens for a distro Goose, or without a session id', async () => {
      await expect(adapter.transcriptToolCounts({ agentSessionId: 'name-1', place })).resolves.toBeNull();
      await expect(adapter.transcriptToolResultTokens({ agentSessionId: 'name-1', place })).resolves.toBeNull();
      await expect(adapter.transcriptToolCounts({ agentSessionId: null })).resolves.toBeNull();
      await expect(adapter.transcriptToolResultTokens({})).resolves.toBeNull();
    });
  });

  it('has default permission mode "default"', () => {
    expect(adapter.defaultPermission).toBe('default');
  });

  it('declares the exact permission dropdown entries (KEEP IN SYNC with tests/ui/mock-electron-api.js)', () => {
    expect(adapter.permissions).toEqual([
      { mode: 'plan', label: 'Plan (Chat Only, No File Access)' },
      { mode: 'default', label: 'Default (Smart Approve)' },
      { mode: 'bypassPermissions', label: 'Auto (Skip All Approvals)' },
    ]);
  });

  it('offers no dropdown entry that grants more autonomy than its label promises', () => {
    // Goose has three reachable modes (chat / smart_approve / auto), so three
    // entries. Two entries resolving to one GOOSE_MODE is the regression this
    // guards: `acceptEdits` mapped to `auto` once made "Auto Edit (Approve
    // Edits)" behave exactly like "Auto (Skip All Approvals)", handing full
    // shell autonomy to whoever picked the edit-scoped-sounding option.
    const modesOffered = adapter.permissions.map(
      (entry) => adapter.buildEnv(makeOptions({ permissionMode: entry.mode }))?.GOOSE_MODE,
    );
    expect(new Set(modesOffered).size).toBe(adapter.permissions.length);
    expect(adapter.permissions.map((entry) => entry.mode)).not.toContain('acceptEdits');
  });

  it('reads its hook events with the PTY timer as the fallback, and reports turn ends', () => {
    expect(adapter.runtime.activity).toEqual(ActivityDetection.hooksAndPty());
    expect(adapter.runtime.reportsTurnEnd).toBe(true);
    expect(adapter.runtime.statusFile?.parseEvent('{"ts":1,"type":"idle"}')).toEqual({ ts: 1, type: 'idle' });
    expect(adapter.runtime.statusFile?.parseEvent('not json')).toBeNull();
    expect(adapter.runtime.statusFile?.parseEvent('{"ts":1}')).toBeNull();
  });

  it('reads a hook event line only when it is a JSON object', () => {
    for (const line of ['null', '[]', '"x"']) {
      expect(adapter.runtime.statusFile?.parseEvent(line), line).toBeNull();
    }
  });

  // -- Detection --------------------------------------------------------------

  describe('detect', () => {
    it('returns found: true and the parsed semver with an override path', async () => {
      const result = await adapter.detect('/custom/goose');
      expect(result.found).toBe(true);
      expect(result.path).toBe('/custom/goose');
      // parseVersion extracts the MAJOR.MINOR.PATCH run from `goose 1.10.0`.
      expect(result.version).toBe('1.10.0');
    });

    it('falls back to which when no override path', async () => {
      const result = await adapter.detect();
      expect(result.found).toBe(true);
      expect(result.path).toBe('/usr/bin/goose');
      expect(result.version).toBe('1.10.0');
    });

    it('returns found: false when which fails and no fallback exists', async () => {
      mockWhichResult = new Error('not found');
      const result = await adapter.detect();
      expect(result.found).toBe(false);
      expect(result.path).toBeNull();
      expect(result.version).toBeNull();
    });

    it('returns found: false with the configured path when --version produces nothing', async () => {
      mockVersionResult = null;
      const result = await adapter.detect('/custom/goose');
      expect(result.found).toBe(false);
      expect(result.path).toBe('/custom/goose');
      expect(result.version).toBeNull();
    });

    it.each([
      ['pressly/goose, the Go migration tool', 'goose version: v3.24.1'],
      ['the awesome-goose scaffolding framework', 'goose version 0.0.0'],
    ])('rejects %s, which publishes the same `goose` binary name', async (_label, banner) => {
      // THE BINARY-NAME COLLISION, and the reason parseVersion is anchored.
      // Both of these install a binary called `goose` and print a
      // MAJOR.MINOR.PATCH run, so a scan-anywhere /\d+\.\d+\.\d+/ accepts them
      // and Kangentic then spawns `goose run -t "<prompt>" -s` against a tool
      // with no such command. Both put the literal word `version` where Block's
      // clap banner puts the digits, which is what the anchor keys off - the
      // same discriminator GrokDetector uses for the shared `agent` shim.
      mockVersionResult = banner;
      const result = await adapter.detect('/custom/goose');
      expect(result.found).toBe(false);
      expect(result.version).toBeNull();
    });

    it('accepts the Block Goose banner in every form its packaging plausibly prints', async () => {
      // Goose's published docs show the `--version` COMMAND and never its
      // stdout, so the accept side is deliberately wider than one pinned
      // string: a false negative here surfaces as a diagnosable "not found"
      // with the raw line logged, while a false positive spawns the wrong
      // binary. Each starts with the digits, or has them right after the
      // product name, so none of them weakens the rejection above.
      for (const banner of [
        // What a real Goose 1.62.0 prints: no product name at all.
        ' 1.62.0',
        'goose 1.10.0',
        'goose v1.10.0',
        'goose-cli 1.10.0',
        'goose 1.10.0 (3cd0d0cbce)',
        'goose 1.10.0-rc.1',
        'GOOSE 2.0.0',
      ]) {
        adapter.invalidateDetectionCache();
        mockVersionResult = banner;
        const result = await adapter.detect('/custom/goose');
        expect(result.found, `banner ${banner} should be accepted`).toBe(true);
        expect(result.version, `banner ${banner}`).toMatch(/^\d/);
      }
    });

    it('caches detection result', async () => {
      const first = await adapter.detect('/custom/goose');
      const second = await adapter.detect('/custom/goose');

      expect(first).toBe(second); // Same object reference (cached)
      expect(execCallCount).toBe(1);
    });

    it('invalidateDetectionCache clears cache', async () => {
      await adapter.detect('/custom/goose');
      adapter.invalidateDetectionCache();
      await adapter.detect('/custom/goose');

      expect(execCallCount).toBe(2);
    });
  });

  // -- buildCommand -----------------------------------------------------------

  describe('buildCommand', () => {
    it('uses `goose run ... -s` when a prompt is provided', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the bug', shell: 'bash' }));
      const quoted = quoteArg('/usr/bin/goose', 'bash');
      expect(command.startsWith(`${quoted} run`)).toBe(true);
      expect(command).toContain('-t');
      expect(command).toContain('Fix the bug');
      expect(command).toContain('-s');
    });

    it('uses a bare `goose session` when no prompt is provided', () => {
      const command = adapter.buildCommand(makeOptions({ shell: 'bash' }));
      const quoted = quoteArg('/usr/bin/goose', 'bash');
      expect(command).toBe(`${quoted} session`);
      expect(command).not.toContain('-t');
      expect(command).not.toContain('-s');
    });

    it('passes the session id as --name on a fresh spawn (no -r)', () => {
      const command = adapter.buildCommand(makeOptions({
        prompt: 'Fix the bug',
        sessionId: 'abc-123',
      }));
      expect(command).toContain('-n');
      expect(command).toContain('abc-123');
      expect(command).not.toContain('-r');
    });

    it('adds -r to resume by --name', () => {
      const command = adapter.buildCommand(makeOptions({
        prompt: 'Keep going',
        sessionId: 'abc-123',
        resume: true,
      }));
      expect(command).toContain('-r');
      expect(command).toContain('-n');
      expect(command).toContain('abc-123');
    });

    it('resumes a promptless session with `goose session -r -n <id>`', () => {
      const command = adapter.buildCommand(makeOptions({
        sessionId: 'abc-123',
        resume: true,
        shell: 'bash',
      }));
      const quoted = quoteArg('/usr/bin/goose', 'bash');
      expect(command).toBe(`${quoted} session -r -n abc-123`);
    });

    it('drops -s for a nonInteractive spawn so the run exits instead of parking', () => {
      // `nonInteractive` is a real spawn_agent action config key
      // (ActionConfig.nonInteractive -> transition-engine -> SpawnCommandOptions).
      // `goose run -t <prompt>` without -s is already the headless one-shot
      // form, so honouring the flag costs nothing; ignoring it left a
      // fire-and-forget automation sitting in an interactive session forever.
      const command = adapter.buildCommand(makeOptions({
        prompt: 'Fix the bug',
        nonInteractive: true,
        shell: 'bash',
      }));
      expect(command).toContain('-t');
      expect(command.split(' ')).not.toContain('-s');
    });

    it('keeps -s when nonInteractive is not set', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the bug', shell: 'bash' }));
      expect(command.split(' ')).toContain('-s');
    });

    it('passes a column model with --model ahead of the prompt', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the bug', sessionId: 'abc-123', model: 'gpt-4o', shell: 'bash' }));
      expect(command).toContain('--model gpt-4o');
      expect(command.indexOf('--model')).toBeLessThan(command.indexOf(' -t '));
    });

    it('passes --model on a promptless session too', () => {
      const command = adapter.buildCommand(makeOptions({ sessionId: 'abc-123', resume: true, model: 'gpt-4o', shell: 'bash' }));
      expect(command).toBe(`${quoteArg('/usr/bin/goose', 'bash')} session -r -n abc-123 --model gpt-4o`);
    });

    it('passes no --model when the column names none or only whitespace', () => {
      expect(adapter.buildCommand(makeOptions({ prompt: 'Fix the bug' }))).not.toContain('--model');
      expect(adapter.buildCommand(makeOptions({ prompt: 'Fix the bug', model: '  ' }))).not.toContain('--model');
    });

    it('omits --name when no session id is present', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the bug' }));
      expect(command).not.toContain('-n');
    });

    it('does not add -r when resuming without a session id', () => {
      const command = adapter.buildCommand(makeOptions({ resume: true }));
      expect(command).not.toContain('-r');
    });

    it('starts with the quoted agent path', () => {
      const command = adapter.buildCommand(makeOptions({
        agentPath: '/usr/local/bin/goose',
        shell: 'bash',
      }));
      expect(command.startsWith(quoteArg('/usr/local/bin/goose', 'bash'))).toBe(true);
    });

    // -- Shell quoting --------------------------------------------------------

    describe('shell quoting', () => {
      it('replaces double quotes with single quotes for non-unix shells', () => {
        const command = adapter.buildCommand(makeOptions({
          prompt: 'Fix the "broken" test',
          shell: 'powershell',
        }));
        expect(command).not.toContain('"broken"');
        expect(command).toContain("'broken'");
      });

      it('preserves double quotes for unix-like shells', () => {
        const command = adapter.buildCommand(makeOptions({
          prompt: 'Fix the "broken" test',
          shell: 'bash',
        }));
        expect(command).toContain('"broken"');
      });

      it('preserves newlines in a multi-line prompt for a unix-like shell', () => {
        // buildCommand passes { multiline: true } to quoteArg for -t so a
        // multi-line task envelope survives shell delivery intact. Without
        // that option, quoteArg falls through to sanitizeForPty, which
        // collapses \n to a space - this is the regression the option
        // guards against (see quoteArg's docstring in src/main/shared/paths.ts).
        // This adapter is not covered by the cross-adapter
        // tests/unit/adapter-multiline-prompt.test.ts guard, so it is
        // pinned here instead.
        const command = adapter.buildCommand(makeOptions({
          prompt: 'Fix the bug\nAdd a regression test',
          shell: 'bash',
        }));
        expect(command).toContain('Fix the bug\nAdd a regression test');
      });

      // -- process.platform fallback (no shell provided) ---------------------
      // buildCommand falls back to `process.platform === 'win32'` when no
      // shell is supplied. The two tests below cover the unreached arm on CI
      // (Linux) and the symmetrical arm on the team's Windows machines. Both
      // are needed to ensure the branch is correct in both directions.
      describe('process.platform fallback when no shell is specified', () => {
        let savedPlatformDescriptor: PropertyDescriptor | undefined;

        beforeEach(() => {
          savedPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
        });

        afterEach(() => {
          if (savedPlatformDescriptor !== undefined) {
            Object.defineProperty(process, 'platform', savedPlatformDescriptor);
          }
        });

        it('replaces double quotes with single quotes on win32 when no shell is given', () => {
          Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
          const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the "broken" test' }));
          expect(command).not.toContain('"broken"');
          expect(command).toContain("'broken'");
        });

        it('preserves double quotes on non-win32 platforms when no shell is given', () => {
          Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
          const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the "broken" test' }));
          expect(command).toContain('"broken"');
        });
      });
    });
  });

  // -- buildEnv (permission mode -> GOOSE_MODE) -------------------------------

  describe('buildEnv', () => {
    // Run as Linux unless a test says otherwise, so the exact-env assertions do
    // not depend on the host's real PATH (win32 appends Git's bin folder to it).
    let savedPlatformDescriptor: PropertyDescriptor | undefined;
    const savedEnvironment = process.env;
    const gitShellPath = 'C:\\Program Files\\Git\\bin\\sh.exe';

    beforeEach(() => {
      savedPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    });

    afterEach(() => {
      if (savedPlatformDescriptor !== undefined) {
        Object.defineProperty(process, 'platform', savedPlatformDescriptor);
      }
      process.env = savedEnvironment;
      installedPaths.delete(gitShellPath);
    });

    const expected: Record<PermissionMode, string> = {
      plan: 'chat',
      dontAsk: 'chat',
      default: 'smart_approve',
      acceptEdits: 'smart_approve',
      auto: 'auto',
      bypassPermissions: 'auto',
    };

    for (const mode of Object.keys(expected) as PermissionMode[]) {
      it(`maps ${mode} to GOOSE_MODE=${expected[mode]}`, () => {
        const env = adapter.buildEnv(makeOptions({ permissionMode: mode }));
        expect(env).toEqual({ GOOSE_MODE: expected[mode] });
      });
    }

    it('does not hand the SHIPPED DEFAULT permission mode a fully unattended Goose', () => {
      // `DEFAULT_CONFIG.agent.permissionMode` is 'acceptEdits' and
      // `resolveEffectivePermissionMode` falls through task -> lane -> that
      // global without consulting `adapter.permissions`. So whatever
      // 'acceptEdits' maps to IS the out-of-the-box spawn for every Goose
      // session on a fresh install. `auto` there means no approval on shell
      // commands, chosen by nobody. Goose has no edits-auto/commands-ask mode,
      // so it must resolve DOWN, never up.
      expect(DEFAULT_CONFIG.agent.permissionMode).toBe('acceptEdits');
      const shippedDefaultEnv = adapter.buildEnv(
        makeOptions({ permissionMode: DEFAULT_CONFIG.agent.permissionMode }),
      );
      expect(shippedDefaultEnv).not.toEqual({ GOOSE_MODE: 'auto' });
      expect(shippedDefaultEnv).toEqual({ GOOSE_MODE: 'smart_approve' });
    });

    it('degrades to the adapter default rather than emitting GOOSE_MODE=undefined', () => {
      // `permission_mode` is an unconstrained TEXT column read back through a
      // bare cast, so the PermissionMode union is a compile-time claim only. A
      // legacy or hand-edited row reaching buildEnv must not produce
      // `{ GOOSE_MODE: undefined }`, which the PTY env turns into the literal
      // "undefined" and Goose then ignores in favour of its own default.
      const env = adapter.buildEnv(makeOptions({
        permissionMode: 'someRetiredMode' as PermissionMode,
      }));
      expect(env).toEqual({ GOOSE_MODE: 'smart_approve' });
    });

    it('hands the hook commands this session\'s events file through Goose\'s own variable', () => {
      const env = adapter.buildEnv(makeOptions({ eventsOutputPath: '/sessions/s1/events.jsonl' }));
      expect(env).toEqual({ GOOSE_MODE: 'smart_approve', KANGENTIC_GOOSE_EVENTS_PATH: '/sessions/s1/events.jsonl' });
    });

    it('passes no events path to a Goose in a WSL distro, whose hooks publish through the transport', () => {
      const env = adapter.buildEnv(makeOptions({
        eventsOutputPath: '/sessions/s1/events.jsonl',
        cliTarget: { distro: 'Ubuntu', linuxCliPath: '/usr/bin/goose' } as SpawnCommandOptions['cliTarget'],
      }));
      expect(env).toEqual({ GOOSE_MODE: 'smart_approve' });
    });

    describe('on Windows, where Goose runs its hooks with sh', () => {
      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        // A plain object, so the PATH key's spelling is the one set here on any host.
        process.env = { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' } as NodeJS.ProcessEnv;
        installedPaths.add(gitShellPath);
      });

      it('appends Git for Windows\' bin folder to PATH when sh is not on it', () => {
        const env = adapter.buildEnv(makeOptions({ eventsOutputPath: 'C:\\sessions\\s1\\events.jsonl' }));
        expect(env).toEqual({
          GOOSE_MODE: 'smart_approve',
          KANGENTIC_GOOSE_EVENTS_PATH: 'C:\\sessions\\s1\\events.jsonl',
          Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\bin',
        });
      });

      it('sets only GOOSE_MODE with no events file, even where Git\'s sh would be found', () => {
        const env = adapter.buildEnv(makeOptions());
        expect(env).toEqual({ GOOSE_MODE: 'smart_approve' });
        expect(Object.keys(env ?? {})).toEqual(['GOOSE_MODE']);
      });

      it('sets neither the events path nor PATH for a Goose in a WSL distro', () => {
        const env = adapter.buildEnv(makeOptions({
          eventsOutputPath: 'C:\\sessions\\s1\\events.jsonl',
          cliTarget: { distro: 'Ubuntu', linuxCliPath: '/usr/bin/goose' } as SpawnCommandOptions['cliTarget'],
        }));
        expect(env).toEqual({ GOOSE_MODE: 'smart_approve' });
      });
    });
  });

  // -- Model ------------------------------------------------------------------

  describe('model', () => {
    it('offers a free-form Model field with no list', async () => {
      await expect(adapter.discoverCapabilities('/usr/bin/goose')).resolves.toEqual({ supportsModelOverride: true });
    });

    it('reads the configured model back out of the command it built, for every shell quoting', () => {
      for (const shell of ['bash', 'powershell', 'cmd']) {
        const command = adapter.buildCommand(makeOptions({ prompt: 'Fix the bug', sessionId: 'abc-123', model: 'claude-sonnet-4-5', shell }));
        expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'claude-sonnet-4-5', displayName: 'claude-sonnet-4-5' });
      }
    });

    it('reads the model off a promptless resume command', () => {
      const command = adapter.buildCommand(makeOptions({ sessionId: 'abc-123', resume: true, model: 'gpt-4o', shell: 'bash' }));
      expect(command).not.toContain(' -t ');
      expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'gpt-4o', displayName: 'gpt-4o' });
    });

    it('reads the inner text of a quoted model that holds a space, in either quote form', () => {
      expect(adapter.configuredModelFromCommand('goose session --model "my model" -n abc')).toEqual({ id: 'my model', displayName: 'my model' });
      expect(adapter.configuredModelFromCommand("goose session --model 'my model' -n abc")).toEqual({ id: 'my model', displayName: 'my model' });
      for (const shell of ['bash', 'powershell', 'cmd']) {
        const command = adapter.buildCommand(makeOptions({ sessionId: 'abc-123', model: 'my model', shell }));
        expect(adapter.configuredModelFromCommand(command), shell).toEqual({ id: 'my model', displayName: 'my model' });
      }
    });

    it('reads no model from a command without --model', () => {
      expect(adapter.configuredModelFromCommand(adapter.buildCommand(makeOptions({ sessionId: 'abc-123', resume: true, shell: 'bash' })))).toBeNull();
    });

    it('never reads a --model that only the prompt mentions', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'run it with --model gpt-4o please', shell: 'bash' }));
      expect(adapter.configuredModelFromCommand(command)).toBeNull();
    });
  });

  // -- summarize --------------------------------------------------------------

  describe('summarize', () => {
    it('titles a prompt on the read-only answer run, with the automation model', async () => {
      mockAnswer = '  "Fix login redirect"\n';
      const title = await adapter.summarize('Users land on a blank page after login', '/usr/bin/goose', '/answer-home', { model: 'gpt-4o' });
      expect(title).toBe('Fix login redirect');
      expect(lastAnswerRun?.args).toEqual(['run', '-i', '-', '--no-session', '-q', '--model', 'gpt-4o']);
      expect(lastAnswerRun?.env).toEqual({ GOOSE_MODE: 'chat' });
      expect(lastAnswerRun?.prompt).toContain('Users land on a blank page after login');
    });
  });

  // -- No-op methods ----------------------------------------------------------

  describe('no-op methods', () => {
    it('ensureTrust resolves without error', async () => {
      await expect(adapter.ensureTrust('/some/dir')).resolves.toBeUndefined();
    });

    it('removeHooks does not throw', () => {
      expect(() => adapter.removeHooks('/some/dir')).not.toThrow();
    });

    it('getSubmissionVerifier returns null', () => {
      expect(adapter.getSubmissionVerifier('paste')).toBeNull();
    });

    it('locateSessionHistoryFile returns null', async () => {
      const result = await adapter.locateSessionHistoryFile('session-1', '/some/dir');
      expect(result).toBeNull();
    });
  });

  // -- detectFirstOutput ------------------------------------------------------

  describe('detectFirstOutput', () => {
    it('returns true for any non-empty data', () => {
      expect(adapter.detectFirstOutput('Hello')).toBe(true);
    });

    it('returns false for empty string', () => {
      expect(adapter.detectFirstOutput('')).toBe(false);
    });
  });

  // -- getExitSequence --------------------------------------------------------

  it('exit sequence interrupts, then exits explicitly', () => {
    // Ctrl+C alone is not enough. Goose's Ctrl+C exits only when the input
    // line is already empty; mid-turn it just interrupts the request. A kill
    // usually lands mid-turn (a card moving to Done while the agent works),
    // so a lone '\x03' leaves the session alive until the teardown grace
    // expires and the PTY is force-killed. '/exit\r' is what actually ends it,
    // matching Ollama's REPL exit sequence.
    expect(adapter.getExitSequence()).toEqual(['\x03', '/exit\r']);
  });

  // -- interpolateTemplate ----------------------------------------------------

  describe('interpolateTemplate', () => {
    it('replaces {{key}} placeholders', () => {
      const result = adapter.interpolateTemplate(
        'Fix {{issue}} in {{file}}',
        { issue: 'bug-123', file: 'main.ts' },
      );
      expect(result).toBe('Fix bug-123 in main.ts');
    });

    it('leaves unmatched placeholders unchanged', () => {
      const result = adapter.interpolateTemplate('{{name}} - {{unknown}}', { name: 'test' });
      expect(result).toBe('test - {{unknown}}');
    });
  });
});

// -- Registry integration -----------------------------------------------------

describe('Agent Registry', () => {
  it('has goose adapter registered', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.has('goose')).toBe(true);
  });

  it('getOrThrow returns GooseAdapter instance', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    const adapter = agentRegistry.getOrThrow('goose');
    expect(adapter.name).toBe('goose');
    expect(adapter.sessionType).toBe('goose_agent');
  });

  it('lists goose among registered adapters', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.list()).toContain('goose');
  });

  it('getBySessionType finds goose adapter', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    const adapter = agentRegistry.getBySessionType('goose_agent');
    expect(adapter).toBeDefined();
    expect(adapter!.name).toBe('goose');
  });
});

// -- agent-display-name - goose entry -----------------------------------------

describe('agent-display-name - goose entry', () => {
  it('agentDisplayName returns "Goose CLI" for "goose"', () => {
    expect(agentDisplayName('goose')).toBe('Goose CLI');
  });

  it('agentShortName returns "Goose" for "goose"', () => {
    expect(agentShortName('goose')).toBe('Goose');
  });

  it('agentInstallUrl returns the Goose repo URL for "goose"', () => {
    expect(agentInstallUrl('goose')).toBe('https://github.com/aaif-goose/goose');
  });
});
