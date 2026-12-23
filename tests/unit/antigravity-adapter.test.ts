/**
 * Unit tests for the Antigravity CLI (agy) adapter: identity, command
 * building, session-id capture, transcript parsing, capability discovery,
 * and registry membership.
 *
 * Fixture data mirrors real agy 1.1.13 output captured by the E1 rig
 * (2026-08-16): the shutdown summary, the print-mode JSON result, hook
 * payloads, and brain-dir transcript steps - with machine paths scrubbed to
 * the generic C:/Users/dev form.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// discoverAntigravityCapabilities probes the CLI via exec (win32) or execFile
// (POSIX); mock only those two exports so the REAL util.promisify still wraps
// them correctly, and every other promisify() call site in the adapter graph
// (agentRegistry, imported below, pulls in every other adapter) keeps its
// real behavior. Mocking node:util itself (the identity-promisify trick used
// by the per-adapter capability-discovery test files) is NOT safe here: this
// file's import graph is far wider than those isolated files.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, exec: vi.fn(), execFile: vi.fn() };
});

// Antigravity's data root is derived from os.homedir(). Most tests in this
// file operate on transcript files at explicit temp paths and never touch
// it, so the mock stays a pass-through to the REAL homedir unless a test
// opts in via `homeOverride` (the parseAntigravityTranscript entry-point
// tests below). Kept inert by default: agentRegistry (imported below) pulls
// in every other adapter, several of which resolve an os.homedir()-derived
// path eagerly in a constructor (e.g. ClaudeDetector). ES module evaluation
// runs every imported module's top-level code before THIS file's own
// top-level statements run, so a `let` binding here would still be in its
// temporal dead zone when those constructors call the mocked homedir() -
// `var` is deliberate: its binding is initialized to `undefined` during
// module instantiation, before any module in the graph evaluates.
// eslint-disable-next-line no-var -- TDZ-safe default required; see comment above
var homeOverride: string | null = null;
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => homeOverride ?? actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

// Antigravity's summarize() drives a dedicated hidden-PTY runner
// (runAntigravityPrint) rather than the shared child_process
// runCliPrintSummarize helper (agy -p hangs without a TTY - see
// print-runner.ts), so it is mocked here rather than fitting
// agent-summarize-shape.test.ts's shared mock shape. Only runAntigravityPrint
// is replaced; extractPrintResult (used unmocked below in the
// "print-runner response extraction" tests) keeps its real implementation via
// the ...actual spread. The mock fn is created INSIDE the factory (not
// referenced from outer scope) so there is no ordering/TDZ hazard - the same
// pattern the node:child_process mock above uses for exec/execFile.
vi.mock('../../src/main/agent/adapters/antigravity/print-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/adapters/antigravity/print-runner')>();
  return { ...actual, runAntigravityPrint: vi.fn() };
});

// ensureTrust seeds the real agy settings file under the home directory before
// it waits for discovery. The warm-up tests below care about the wait only.
vi.mock('../../src/main/agent/adapters/antigravity/trust-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/adapters/antigravity/trust-manager')>();
  return { ...actual, ensureWorkspaceTrust: vi.fn(async () => undefined) };
});

import { exec, execFile } from 'node:child_process';
import {
  AntigravityAdapter,
  AntigravityDetector,
  antigravityModelDisplayName,
} from '../../src/main/agent/adapters/antigravity';
import { standardUnixFallbackPaths } from '../../src/main/agent/shared/fallback-paths';
import type { AgentDetectorConfig } from '../../src/main/agent/shared/agent-detector';
import {
  parseAntigravityTranscript,
  parseAntigravityTranscriptFile,
  createAntigravityInjectionVerifier,
  extractAntigravityUserTurn,
  extractUserRequestText,
  readAntigravityTranscriptPage,
} from '../../src/main/agent/adapters/antigravity/transcript-parser';
import { expectPagesTile } from './helpers/history-page-tiling';
import type { TranscriptEntry } from '../../src/shared/types';
import {
  parseModelsOutput,
  discoverAntigravityCapabilities,
  resetAntigravityCapabilityCacheForTests,
  setAntigravityHelpFeaturesForTests,
  antigravityHelpFeatures,
  parseEffortLevels,
  parseHelpFeatures,
  readAgyHelpText,
} from '../../src/main/agent/adapters/antigravity/capability-discovery';
import { AGY_SESSION_SETTINGS_FILE } from '../../src/main/agent/adapters/antigravity/command-builder';
import { isBareShellToken } from '../../src/shared/utils/shell-quote';
import { toForwardSlash } from '../../src/main/shared/paths';
import { resolveBridgeScript } from '../../src/main/agent/shared/bridge-utils';
import { AntigravityStatusParser } from '../../src/main/agent/adapters/antigravity/status-parser';
import { BACKGROUND_HOLD_ID } from '../../src/main/activity-engine/background-shell/background-hold-id';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import { extractPrintResult, runAntigravityPrint } from '../../src/main/agent/adapters/antigravity/print-runner';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import {
  agentDisplayName,
  agentShortName,
  agentInstallUrl,
  agentLoginCommand,
} from '../../src/renderer/utils/agent-display-name';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';

const adapter = new AntigravityAdapter();
/** What discovery reads off agy 1.4.12's `--help` (AGY_1_4_12_HELP below). */
const AGY_1_4_12_FEATURES = { sessionSettings: true, modes: ['accept-edits', 'auto', 'plan'] };
const runAntigravityPrintMock = runAntigravityPrint as unknown as ReturnType<typeof vi.fn>;

function spawnOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/local/bin/agy',
    taskId: 'task-1',
    cwd: '/project',
    permissionMode: 'default',
    shell: 'bash',
    ...overrides,
  };
}

describe('AntigravityAdapter identity', () => {
  it('declares name, display name, session type, and no caller session id', () => {
    expect(adapter.name).toBe('antigravity');
    expect(adapter.displayName).toBe('Antigravity CLI');
    expect(adapter.sessionType).toBe('antigravity_agent');
    expect(adapter.supportsCallerSessionId).toBe(false);
  });

  it('declares the five permission modes mapped onto agy modes', () => {
    expect(adapter.permissions.map((entry) => entry.mode)).toEqual([
      'plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions',
    ]);
    expect(adapter.defaultPermission).toBe('acceptEdits');
  });

  it('uses hooks_and_pty activity with a whole-file status line and no fromFilesystem', () => {
    expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
    // status-bridge.js rewrites the status file whole on every status-line run.
    expect(adapter.runtime.statusFile?.isFullRewrite).toBe(true);
    expect(adapter.runtime.sessionId?.fromFilesystem).toBeUndefined();
    expect(adapter.runtime.sessionId?.fromHook).toBeDefined();
    expect(adapter.runtime.sessionId?.fromOutput).toBeDefined();
  });

  it('exits via the measured double Ctrl+C', () => {
    expect(adapter.getExitSequence()).toEqual(['\x03', '\x03']);
  });

  it('pins liveTelemetryUnsupported label and title on the real adapter (tests/ui/mock-electron-api.js hand-copies these strings)', () => {
    expect(adapter.liveTelemetryUnsupported.unavailableLabel).toBe('Telemetry: TUI only');
    expect(adapter.liveTelemetryUnsupported.unavailableTitle).toBe(
      'This Antigravity session has not reported live telemetry to Kangentic.\n'
      + 'Older agy versions cannot; the agy TUI footer shows the active\n'
      + 'model and effort.',
    );
  });
});

// ── liveTelemetryUnsupported capability ─────────────────────────────────────
//
// An agy without `--settings` has no per-session telemetry channel Kangentic
// can subscribe to (verified 1.1.13: neither the interactive transcript nor
// the hook payloads carry usage), and a newer one reports through its status
// line. The adapter keeps a static `liveTelemetryUnsupported` affordance so
// ContextBar renders a static pill instead of an indefinite spinner while no
// model name is known. Same droid-adapter.test.ts
// precedent: (a) the field is defined, (b) the label is a non-empty string,
// (c) the tooltip title contains the "Antigravity" product-name marker so an
// accidental field-clear is caught.

describe('AntigravityAdapter.liveTelemetryUnsupported', () => {
  it('is defined on the adapter instance', () => {
    expect(adapter.liveTelemetryUnsupported).toBeDefined();
  });

  it('unavailableLabel is a non-empty string', () => {
    const label = adapter.liveTelemetryUnsupported?.unavailableLabel;
    expect(typeof label).toBe('string');
    expect(label!.length).toBeGreaterThan(0);
  });

  it('unavailableTitle contains "Antigravity" so an empty-field refactor is caught', () => {
    const title = adapter.liveTelemetryUnsupported?.unavailableTitle;
    expect(typeof title).toBe('string');
    expect(title).toContain('Antigravity');
  });
});

// ---------------------------------------------------------------------------
// AntigravityDetector: binary probing and the platform-conditional
// fallback-path list. Uses the private-config-access pattern already
// established for DroidDetector (droid-adapter.test.ts) and GrokDetector
// (cursor-grok-binary-collision.test.ts).
// ---------------------------------------------------------------------------

describe('AntigravityDetector', () => {
  const originalPlatform = process.platform;
  const originalLocalAppData = process.env.LOCALAPPDATA;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
  });

  function detectorConfig(): AgentDetectorConfig {
    return (new AntigravityDetector() as unknown as { config: AgentDetectorConfig }).config;
  }

  it('probes the unambiguous agy binary name', () => {
    expect(detectorConfig().binaryName).toBe('agy');
  });

  it('falls back to the official Windows installer path when LOCALAPPDATA is set', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.LOCALAPPDATA = 'C:\\Users\\dev\\AppData\\Local';

    const config = detectorConfig();

    expect(config.fallbackPaths).toEqual([
      path.join('C:\\Users\\dev\\AppData\\Local', 'agy', 'bin', 'agy.exe'),
    ]);
  });

  it('yields no Windows fallback when LOCALAPPDATA is unset', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    delete process.env.LOCALAPPDATA;

    expect(detectorConfig().fallbackPaths).toEqual([]);
  });

  it('delegates to the shared Unix fallback list on macOS/Linux', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });

    const config = detectorConfig();

    // Live comparison (never a hardcoded homedir-derived list) plus a
    // concrete non-tautological anchor: a dropped delegation or a wrong
    // binary name would still satisfy an equality-only check against a
    // freshly recomputed call, so pin shape too.
    expect(config.fallbackPaths).toEqual(standardUnixFallbackPaths('agy'));
    expect(config.fallbackPaths?.length).toBeGreaterThan(0);
    expect(config.fallbackPaths?.every((candidate) => candidate.endsWith('agy'))).toBe(true);
  });

  it('parseVersion accepts a bare digit-led version and rejects a foreign banner', () => {
    const { parseVersion } = detectorConfig();

    expect(parseVersion('1.1.13')).toBe('1.1.13');
    expect(parseVersion('  1.1.13  ')).toBe('1.1.13');
    // Guards the collision lesson this detector's own docstring cites: a
    // foreign tool answering on the shared binary name must be rejected,
    // not misidentified as agy.
    expect(parseVersion('not signed in')).toBeNull();
    expect(parseVersion('')).toBeNull();
  });
});

describe('AntigravityAdapter.buildCommand', () => {
  it('spawns bare agy for a plain interactive session', () => {
    // quoteArg leaves shell-safe tokens bare under bash.
    expect(adapter.buildCommand(spawnOptions())).toBe('/usr/local/bin/agy');
  });

  it('delivers an interactive prompt via -i (agy has no positional prompt)', () => {
    const command = adapter.buildCommand(spawnOptions({ prompt: 'Fix the bug' }));
    expect(command).toContain(" -i 'Fix the bug'");
    expect(command).not.toContain(' -p ');
  });

  it('delivers a non-interactive prompt via -p', () => {
    const command = adapter.buildCommand(spawnOptions({ prompt: 'Fix it', nonInteractive: true }));
    expect(command).toContain(" -p 'Fix it'");
  });

  it('resumes a conversation with --conversation <id>', () => {
    const command = adapter.buildCommand(spawnOptions({
      resume: true,
      sessionId: '08939dbf-7975-4a3e-988e-54962828b379',
    }));
    expect(command).toContain('--conversation 08939dbf-7975-4a3e-988e-54962828b379');
  });

  it('omits --conversation for a fresh spawn (agy allocates the id lazily)', () => {
    expect(adapter.buildCommand(spawnOptions({ sessionId: 'abc' }))).not.toContain('--conversation');
  });

  it('passes model and effort overrides through', () => {
    const command = adapter.buildCommand(spawnOptions({ model: 'gemini-3.1-pro-low', effort: 'high' }));
    expect(command).toContain('--model gemini-3.1-pro-low');
    expect(command).toContain('--effort high');
  });

  it.each([
    ['plan', '--mode plan'],
    ['acceptEdits', '--mode accept-edits'],
    // An agy whose --help was never read keeps the pre-1.3.5 mapping.
    ['auto', '--mode accept-edits'],
    ['bypassPermissions', '--dangerously-skip-permissions'],
    // agy has no deny-unless-allowed mode; read-only plan mode keeps the promise.
    ['dontAsk', '--mode plan'],
  ] as const)('maps permission mode %s to %s', (mode, expected) => {
    expect(adapter.buildCommand(spawnOptions({ permissionMode: mode }))).toContain(expected);
  });

  it('never maps dontAsk onto the skip-every-approval flag', () => {
    expect(adapter.buildCommand(spawnOptions({ permissionMode: 'dontAsk' }))).not.toContain('--dangerously-skip-permissions');
  });

  it('emits no autonomy flag for the default mode (agy keeps its own saved mode)', () => {
    const command = adapter.buildCommand(spawnOptions({ permissionMode: 'default' }));
    expect(command).not.toContain('--mode');
    expect(command).not.toContain('--dangerously-skip-permissions');
  });

  describe('with a CLI whose --help lists --mode auto and --settings', () => {
    let sessionDir: string;
    beforeEach(() => {
      sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-session-'));
      setAntigravityHelpFeaturesForTests('/usr/local/bin/agy', AGY_1_4_12_FEATURES);
    });
    afterEach(() => {
      resetAntigravityCapabilityCacheForTests();
      fs.rmSync(sessionDir, { recursive: true, force: true });
    });

    it('maps auto to --mode auto', () => {
      expect(adapter.buildCommand(spawnOptions({ permissionMode: 'auto' }))).toContain('--mode auto');
    });

    it('keeps accept-edits for auto when the listed modes lack it', () => {
      setAntigravityHelpFeaturesForTests('/usr/local/bin/agy', { sessionSettings: true, modes: ['accept-edits', 'plan'] });
      expect(adapter.buildCommand(spawnOptions({ permissionMode: 'auto' }))).toContain('--mode accept-edits');
    });

    it('passes --settings naming a per-session status line that stacks on the built-in one', (context) => {
      // On Windows every token stays bare, so a temp folder or bridge path a
      // bare token cannot carry gets no status line (pinned below).
      if (process.platform === 'win32'
        && !(isBareShellToken(toForwardSlash(sessionDir)) && isBareShellToken(toForwardSlash(resolveBridgeScript('status-bridge'))))) {
        context.skip();
      }
      const statusOutputPath = path.join(sessionDir, 'status.json');
      const command = adapter.buildCommand(spawnOptions({ statusOutputPath }));
      const settingsPath = path.join(sessionDir, AGY_SESSION_SETTINGS_FILE);
      expect(command).toContain('--settings');
      expect(command).toContain(AGY_SESSION_SETTINGS_FILE);
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
        statusLine: { type: string; command: string; stack_with_default: boolean };
      };
      expect(settings.statusLine.type).toBe('command');
      expect(settings.statusLine.stack_with_default).toBe(true);
      // Bare tokens on Windows (agy runs it with `cmd /c`), double-quoted under `sh -c`.
      expect(settings.statusLine.command).toMatch(/^node "?\S*status-bridge\.js"? /);
      expect(settings.statusLine.command).toContain('status.json');
    });

    it('passes no --settings without a status file to report to', () => {
      expect(adapter.buildCommand(spawnOptions())).not.toContain('--settings');
    });

    it('passes no --settings to a CLI whose --help does not list it', () => {
      setAntigravityHelpFeaturesForTests('/usr/local/bin/agy', { sessionSettings: false, modes: [] });
      const command = adapter.buildCommand(spawnOptions({ statusOutputPath: path.join(sessionDir, 'status.json') }));
      expect(command).not.toContain('--settings');
      expect(fs.existsSync(path.join(sessionDir, AGY_SESSION_SETTINGS_FILE))).toBe(false);
    });

    it('passes no --settings on Windows for a status path a bare token cannot carry, rather than a broken command', () => {
      const spacedDir = path.join(sessionDir, 'with space');
      const statusOutputPath = path.join(spacedDir, 'status.json');
      const command = adapter.buildCommand(spawnOptions({ statusOutputPath }));
      if (process.platform === 'win32') {
        expect(command).not.toContain('--settings');
        expect(fs.existsSync(path.join(spacedDir, AGY_SESSION_SETTINGS_FILE))).toBe(false);
      } else {
        // Off Windows the status line runs under `sh -c`, which quotes the path.
        expect(command).toContain('--settings');
      }
    });
  });
});

describe('AntigravityAdapter.getInjectionSequence', () => {
  it('sends /model before /effort for the fields that changed', () => {
    expect(adapter.getInjectionSequence({ model: 'gemini-3.1-pro-high', modelChanged: true, effort: 'xhigh', effortChanged: true }))
      .toEqual(['/model gemini-3.1-pro-high', '/effort xhigh']);
  });

  it('sends only what changed, and nothing for a cleared value', () => {
    expect(adapter.getInjectionSequence({ model: 'gemini-3.1-pro-high', modelChanged: false, effort: 'low', effortChanged: true }))
      .toEqual(['/effort low']);
    expect(adapter.getInjectionSequence({ model: null, modelChanged: true, effort: null, effortChanged: true })).toEqual([]);
  });
});

describe('AntigravityAdapter.fileChangeTools', () => {
  it('names the documented file-writing tools by TargetFile', () => {
    expect(adapter.fileChangeTools.map((entry) => entry.tool)).toEqual([
      'write_to_file', 'replace_file_content', 'multi_replace_file_content',
    ]);
    expect(adapter.fileChangeTools.every((entry) => entry.pathField === 'TargetFile')).toBe(true);
  });
});

describe('AntigravityAdapter session-id capture', () => {
  it('fromOutput matches the graceful-shutdown resume line', () => {
    const scrollback = 'Resume with -c (or command below):\nagy --conversation=08939dbf-7975-4a3e-988e-54962828b379\n';
    expect(adapter.runtime.sessionId?.fromOutput?.(scrollback)).toBe('08939dbf-7975-4a3e-988e-54962828b379');
  });

  it('fromOutput matches print-mode JSON output', () => {
    const printJson = '{"conversation_id":"02d4959d-354d-4a2d-ae40-3d7f9875a3ed","status":"SUCCESS","response":"ok\\n"}';
    expect(adapter.runtime.sessionId?.fromOutput?.(printJson)).toBe('02d4959d-354d-4a2d-ae40-3d7f9875a3ed');
  });

  it('fromOutput ignores unrelated output', () => {
    expect(adapter.runtime.sessionId?.fromOutput?.('? for shortcuts')).toBeNull();
  });

  it('fromHook reads conversationId from any hook payload', () => {
    const payload = JSON.stringify({
      conversationId: '3db42741-6af4-4632-99cf-e5f230f7bc94',
      modelName: 'gemini-3.7-flash-high',
      workspacePaths: ['C:/Users/dev/project'],
    });
    expect(adapter.runtime.sessionId?.fromHook?.(payload)).toBe('3db42741-6af4-4632-99cf-e5f230f7bc94');
  });

  it('fromHook returns null for payloads without a conversationId and for non-JSON', () => {
    expect(adapter.runtime.sessionId?.fromHook?.('{}')).toBeNull();
    expect(adapter.runtime.sessionId?.fromHook?.('not json')).toBeNull();
  });

  it('fromHook falls back to a direct scan on a valid-prefix-but-truncated payload (the bridge caps hookContext at 2048 chars)', () => {
    const conversationId = '08939dbf-7975-4a3e-988e-54962828b379';
    const fullPayload = JSON.stringify({
      conversationId,
      modelName: 'gemini-3.7-flash-high',
      // Pads the serialized payload well past 2048 chars so the slice below
      // lands mid-string, mirroring a real long task prompt in agy's
      // PreInvocation payload.
      prompt: 'x'.repeat(4000),
    });
    const truncated = fullPayload.slice(0, 2048);
    expect(() => JSON.parse(truncated)).toThrow(); // sanity: this is genuinely invalid JSON
    expect(adapter.runtime.sessionId?.fromHook?.(truncated)).toBe(conversationId);
  });

  it('declares that its conversation starts at the first prompt (measured on 1.5.20)', () => {
    expect(adapter.runtime.sessionId?.conversationStartsAtFirstPrompt).toBe(true);
  });

  it('fromHook returns null for truncated garbage whose surviving prefix has no conversationId', () => {
    const truncated = JSON.stringify({ modelName: 'gemini-3.7-flash-high', prompt: 'y'.repeat(4000) }).slice(0, 2048);
    expect(() => JSON.parse(truncated)).toThrow();
    expect(adapter.runtime.sessionId?.fromHook?.(truncated)).toBeNull();
  });
});

describe('AntigravityAdapter activity detection', () => {
  const detectIdle = adapter.runtime.activity.kind === 'hooks_and_pty'
    ? adapter.runtime.activity.detectIdle
    : undefined;

  it('detects the idle footer frame', () => {
    expect(detectIdle?.('\x1b[2m? for shortcuts\x1b[0m')).toBe(true);
  });

  it('does not fire on a generating frame (footer shows esc to cancel)', () => {
    expect(detectIdle?.('⣾  Generating...esc to cancel')).toBe(false);
  });

  it('detects idle when an OSC title-set sequence splits the marker text mid-frame', () => {
    // The OSC-strip branch (distinct from the CSI-strip already covered
    // above): "? for shortcuts" with an OSC title-change sequence spliced
    // between "f" and "or", the way a terminal title repaint can interleave
    // with footer output. Without stripping the OSC bytes
    // (\x1b]0;...\x07), "for" is never contiguous and the marker regex
    // cannot match - this chunk only reads as idle once the OSC run is
    // removed.
    const chunk = '? f\x1b]0;agy - my-project\x07or shortcuts';
    expect(detectIdle?.(chunk)).toBe(true);
  });

  it('reports first output on any nonempty chunk', () => {
    expect(adapter.detectFirstOutput('W')).toBe(true);
    expect(adapter.detectFirstOutput('')).toBe(false);
  });
});

describe('configuredModelFromCommand and model display names', () => {
  it('extracts a quoted --model value with a friendly display name', () => {
    const seeded = adapter.configuredModelFromCommand("\"/usr/local/bin/agy\" --model 'gemini-3.1-pro-high' -i 'x'");
    expect(seeded).toEqual({ id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)' });
  });

  it('returns null when the command has no model override', () => {
    expect(adapter.configuredModelFromCommand('"/usr/local/bin/agy"')).toBeNull();
  });

  it('ignores a literal "--model" string that only appears inside the -i prompt text (no real flag present)', () => {
    // The flag-region guard truncates the search at the first bare -i/-p
    // token, so a task prompt containing "--model bug" must never seed a
    // bogus model pill.
    const command = "/usr/local/bin/agy -i '--model bug'";
    expect(adapter.configuredModelFromCommand(command)).toBeNull();
  });

  it('still parses a real --model flag positioned before -i, even when the prompt text also contains "--model"', () => {
    const command = "/usr/local/bin/agy --model 'gemini-3.1-pro-high' -i '--model bug'";
    expect(adapter.configuredModelFromCommand(command)).toEqual({
      id: 'gemini-3.1-pro-high',
      displayName: 'Gemini 3.1 Pro (High)',
    });
  });

  it('extracts a double-quoted --model value with a friendly display name', () => {
    const seeded = adapter.configuredModelFromCommand('"/usr/local/bin/agy" --model "gemini-3.1-pro-high" -i "x"');
    expect(seeded).toEqual({ id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)' });
  });

  it('extracts a bare, unquoted --model token with a friendly display name', () => {
    const seeded = adapter.configuredModelFromCommand('/usr/local/bin/agy --model gemini-3.1-pro-high -i x');
    expect(seeded).toEqual({ id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)' });
  });

  it.each([
    ['gemini-3.6-flash-medium', 'Gemini 3.6 Flash (Medium)'],
    ['claude-opus-4-6-thinking', 'Claude Opus 4.6 Thinking'],
    ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
  ])('formats %s as %s', (slug, expected) => {
    expect(antigravityModelDisplayName(slug)).toBe(expected);
  });
});

describe('capability discovery parsing', () => {
  it('parses agy models TSV output, skipping the fetch banner', () => {
    const stdout = 'Fetching available models...\n'
      + 'gemini-3.6-flash-high\tGemini 3.6 Flash (High)\n'
      + 'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n';
    const parsed = parseModelsOutput(stdout);
    expect(parsed.models).toEqual(['gemini-3.6-flash-high', 'claude-sonnet-4-6']);
    expect(parsed.displayNames['claude-sonnet-4-6']).toBe('Claude Sonnet 4.6 (Thinking)');
  });

  it('yields no models from an error or empty fetch', () => {
    expect(parseModelsOutput('Error: not signed in\n').models).toEqual([]);
  });

  it('parses the same models and display names when the CLI emits CRLF line endings', () => {
    const stdoutLf = 'Fetching available models...\n'
      + 'gemini-3.6-flash-high\tGemini 3.6 Flash (High)\n'
      + 'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n';
    const stdoutCrlf = stdoutLf.replace(/\n/g, '\r\n');
    const parsedCrlf = parseModelsOutput(stdoutCrlf);
    // Pin the actual values (not just LF/CRLF equality) so a regression that
    // breaks both variants identically still fails this test.
    expect(parsedCrlf.models).toEqual(['gemini-3.6-flash-high', 'claude-sonnet-4-6']);
    expect(parsedCrlf.displayNames['claude-sonnet-4-6']).toBe('Claude Sonnet 4.6 (Thinking)');
    expect(parsedCrlf).toEqual(parseModelsOutput(stdoutLf));
  });
});

describe('print-runner response extraction', () => {
  it('extracts the response from print-mode PTY output with ANSI chrome', () => {
    const raw = '\x1b[2J\x1b[H{"conversation_id":"02d4959d-354d-4a2d-ae40-3d7f9875a3ed","status":"SUCCESS","response":"ok\\n","usage":{"input_tokens":14931,"output_tokens":115}}\r\n\x1b]0;powershell\x07';
    expect(extractPrintResult(raw)?.response).toBe('ok\n');
  });

  it('returns null when no result object is present', () => {
    expect(extractPrintResult('spinner noise only')).toBeNull();
  });

  it('resolves the response from the LATER of two JSON-shaped candidates when only it carries a response field (last-blob policy)', () => {
    const raw = '{"conversation_id":"a1-progress-blob","status":"partial","usage":{}}\n'
      + '{"conversation_id":"a2-result-blob","status":"done","response":"final title","usage":{}}';
    expect(extractPrintResult(raw)?.response).toBe('final title');
  });

  it('reads the conversation to remove and the usage off the real 1.1.13 result, which has no cache count', () => {
    const raw = '\x1b[2J\x1b[H{"conversation_id":"02d4959d-354d-4a2d-ae40-3d7f9875a3ed","status":"SUCCESS","response":"ok\\n","usage":{"input_tokens":14931,"output_tokens":115}}\r\n\x1b]0;powershell\x07';
    expect(extractPrintResult(raw)).toEqual({
      response: 'ok\n',
      conversationId: '02d4959d-354d-4a2d-ae40-3d7f9875a3ed',
      usage: { model: null, inputTokens: 14_931, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 115, costUsd: null },
    });
  });

  it('reports no usage when the result carries no token counts', () => {
    const raw = '{"conversation_id":"a2-result-blob","status":"done","response":"final title","usage":{}}';
    expect(extractPrintResult(raw)?.usage).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AntigravityAdapter.summarize: wiring into the mocked runAntigravityPrint
// (a hidden-PTY runner - see the top-of-file vi.mock and its rationale), plus
// the empty-output throw when cleanup strips the print run down to nothing.
// ---------------------------------------------------------------------------

describe('AntigravityAdapter.summarize', () => {
  beforeEach(() => {
    runAntigravityPrintMock.mockReset();
  });

  it('wires the wrapped prompt through runAntigravityPrint and returns the cleaned title', async () => {
    runAntigravityPrintMock.mockResolvedValue('  Fix the login timeout bug.  ');

    const title = await adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project');

    expect(title).toBe('Fix the login timeout bug');
    expect(runAntigravityPrintMock).toHaveBeenCalledTimes(1);
    const [cliPath, prompt] = runAntigravityPrintMock.mock.calls[0] as [string, string];
    expect(cliPath).toBe('/usr/local/bin/agy');
    expect(prompt).toContain('fix the login timeout bug');
  });

  it('hands the print run its usage sink, so a title is recorded with what it cost', async () => {
    runAntigravityPrintMock.mockResolvedValue('Fix the login timeout bug');
    const onUsage = vi.fn();

    await adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project', { model: 'gemini-3.8-flash-low', onUsage });

    const [, , flags, sink] = runAntigravityPrintMock.mock.calls[0] as [string, string, string[], unknown];
    expect(flags).toEqual(['--model', 'gemini-3.8-flash-low']);
    expect(sink).toBe(onUsage);
  });

  it('passes the chosen model and effort to the print run as flags, in that order', async () => {
    runAntigravityPrintMock.mockResolvedValue('Fix the login timeout bug');

    await adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project', { model: 'gemini-3.8-flash-low', effort: 'low' });

    const [, , flags] = runAntigravityPrintMock.mock.calls[0] as [string, string, string[]];
    expect(flags).toEqual(['--model', 'gemini-3.8-flash-low', '--effort', 'low']);
  });

  it('passes only the effort when no model is chosen, and no flags when neither is', async () => {
    runAntigravityPrintMock.mockResolvedValue('Fix the login timeout bug');

    await adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project', { effort: 'high' });
    await adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project', { model: null, effort: null });

    expect((runAntigravityPrintMock.mock.calls[0] as [string, string, string[]])[2]).toEqual(['--effort', 'high']);
    expect((runAntigravityPrintMock.mock.calls[1] as [string, string, string[]])[2]).toEqual([]);
  });

  it('throws "summarize produced empty output" when cleanup strips the print run down to nothing', async () => {
    // A fenced code block with no surrounding text: cleanSummarizeOutput
    // collapses the whole fence to a single space and finds no non-empty
    // first line, yielding ''.
    runAntigravityPrintMock.mockResolvedValue('```\nno title text here\n```');

    await expect(
      adapter.summarize('fix the login timeout bug', '/usr/local/bin/agy', '/project'),
    ).rejects.toThrow('summarize produced empty output');
  });
});

// ---------------------------------------------------------------------------
// Transcript parsing (fixture mirrors real brain-dir transcript.jsonl steps)
// ---------------------------------------------------------------------------

const TRANSCRIPT_STEPS = [
  '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-08-16T16:09:01Z","content":"<USER_REQUEST>\\nCreate a file named probe.txt containing exactly: ok\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nThe current local time is: 2026-08-16T12:09:01-04:00.\\n</ADDITIONAL_METADATA>"}',
  '{"step_index":1,"source":"SYSTEM","type":"CONVERSATION_HISTORY","status":"DONE","created_at":"2026-08-16T16:09:01Z"}',
  // Steps land slightly out of order in the real file - keep 3 before 2 to
  // pin the sort.
  '{"step_index":3,"source":"MODEL","type":"ERROR_MESSAGE","status":"DONE","created_at":"2026-08-16T16:09:09Z","content":"Error invalid tool call: tool call denied"}',
  '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-08-16T16:09:01Z","thinking":"**Initiating File Creation**","tool_calls":[{"name":"write_to_file","args":{"CodeContent":"\\"ok\\"","Overwrite":"true","TargetFile":"\\"C:/Users/dev/ws/probe.txt\\""}}]}',
  '{"step_index":4,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-08-16T16:09:10Z","content":"{{ CHECKPOINT 0 }} summary"}',
  '{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-08-16T16:09:31Z","content":"I attempted to create probe.txt but tool execution was denied."}',
].join('\n') + '\n';

function writeTranscriptFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-'));
  const filePath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(filePath, TRANSCRIPT_STEPS);
  return filePath;
}

/** Write steps as a transcript.jsonl with a trailing newline, as agy does. */
function writeStepLines(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-paging-'));
  const filePath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
  return filePath;
}

/** The byte each of `lines` starts at once written by `writeStepLines`. */
function lineStartBytes(lines: string[]): number[] {
  const starts: number[] = [];
  let byte = 0;
  for (const line of lines) {
    starts.push(byte);
    byte += Buffer.byteLength(line, 'utf8') + 1;
  }
  return starts;
}

/**
 * A tail size near `target` whose window opens exactly on a line `opensTail`
 * accepts. A tail read from byte `start - 1` drops through that newline and
 * opens on the line at `start`, and the shared tiling check needs the tail's
 * first line to yield its first entry.
 */
function tailBytesOpeningOn(lines: string[], opensTail: (line: string) => boolean, target: number): number {
  const starts = lineStartBytes(lines);
  const size = starts[starts.length - 1] + Buffer.byteLength(lines[lines.length - 1], 'utf8') + 1;
  const index = lines.findIndex((line, lineIndex) => lineIndex > 0 && size - starts[lineIndex] <= target && opensTail(line));
  if (index === -1) throw new Error('no line opens a tail that small');
  return size - starts[index] + 1;
}

/** Keep, per uuid, the copy from the later position, as the viewer's merge
 *  does with entries read on both sides of a seam. */
function keepLaterCopies(entries: TranscriptEntry[]): TranscriptEntry[] {
  const latest = new Map<string, number>();
  for (const entry of entries) {
    latest.set(entry.uuid, Math.max(latest.get(entry.uuid) ?? -1, entry.origin?.position ?? -1));
  }
  return entries.filter((entry) => (entry.origin?.position ?? -1) === latest.get(entry.uuid));
}

/** Entries sorted by origin position, the order the viewer draws a conversation in. */
function inPositionOrder(entries: TranscriptEntry[]): TranscriptEntry[] {
  return [...entries].sort((first, second) => (first.origin?.position ?? 0) - (second.origin?.position ?? 0));
}

describe('parseAntigravityTranscriptFile', () => {
  it('maps steps to entries, sorted by step_index with decoded tool args', async () => {
    const filePath = writeTranscriptFixture();
    try {
      const parsed = await parseAntigravityTranscriptFile(filePath);
      expect(parsed.sourcePath).toBe(filePath);
      expect(parsed.entries.map((entry) => entry.kind)).toEqual([
        'user', 'assistant', 'tool_result', 'system', 'assistant',
      ]);

      const [user, assistant, toolResult, checkpoint, finalResponse] = parsed.entries;
      expect(user.kind === 'user' && user.text).toBe('Create a file named probe.txt containing exactly: ok');

      if (assistant.kind !== 'assistant') throw new Error('expected assistant entry');
      expect(assistant.blocks[0]).toEqual({ type: 'thinking', text: '**Initiating File Creation**' });
      const toolUse = assistant.blocks[1];
      if (toolUse.type !== 'tool_use') throw new Error('expected tool_use block');
      expect(toolUse.name).toBe('write_to_file');
      // JSON-encoded arg values are decoded for display.
      expect(toolUse.input).toEqual({ CodeContent: 'ok', Overwrite: true, TargetFile: 'C:/Users/dev/ws/probe.txt' });

      // The ERROR_MESSAGE step is attached to the preceding tool call.
      if (toolResult.kind !== 'tool_result') throw new Error('expected tool_result entry');
      expect(toolResult.toolUseId).toBe(toolUse.id);
      expect(toolResult.isError).toBe(true);

      expect(checkpoint.kind === 'system' && checkpoint.subtype).toBe('compaction');
      if (finalResponse.kind !== 'assistant') throw new Error('expected assistant entry');
      expect(finalResponse.blocks[0]).toEqual({
        type: 'text',
        text: 'I attempted to create probe.txt but tool execution was denied.',
      });
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('never throws on a corrupt or partially flushed transcript', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-'));
    const filePath = path.join(dir, 'transcript.jsonl');
    try {
      fs.writeFileSync(filePath, '{"step_index":0,"type":"USER_INPUT","content":"<USER_REQUEST>\\nhi\\n</USER_REQUEST>"}\n{"step_index":1,"typ');
      const parsed = await parseAntigravityTranscriptFile(filePath);
      expect(parsed.entries).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extractUserRequestText falls back to raw content without the wrapper', () => {
    expect(extractUserRequestText('plain prompt')).toBe('plain prompt');
  });

  it('does not attach an ERROR_MESSAGE to a stale tool call from an earlier step', async () => {
    // A tool-bearing PLANNER_RESPONSE (step 0), then a TEXT-ONLY
    // PLANNER_RESPONSE (step 1, no tool_calls) that must reset the "most
    // recent tool call" anchor, then an ERROR_MESSAGE (step 2). Without the
    // reset, step 2 would misattach to step 0's long-resolved tool call.
    const steps = [
      '{"step_index":0,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-08-16T16:09:01Z","tool_calls":[{"name":"read_file","args":{"TargetFile":"\\"C:/Users/dev/ws/a.txt\\""}}]}',
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-08-16T16:09:05Z","content":"Reviewing the file now."}',
      '{"step_index":2,"source":"MODEL","type":"ERROR_MESSAGE","status":"DONE","created_at":"2026-08-16T16:09:09Z","content":"Error invalid tool call: tool call denied"}',
    ].join('\n') + '\n';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-error-attribution-'));
    const filePath = path.join(dir, 'transcript.jsonl');
    try {
      fs.writeFileSync(filePath, steps);
      const parsed = await parseAntigravityTranscriptFile(filePath);
      // Only the two PLANNER_RESPONSE steps produce entries; the orphaned
      // ERROR_MESSAGE (no live tool call to attach to) produces none.
      expect(parsed.entries.map((entry) => entry.kind)).toEqual(['assistant', 'assistant']);
      expect(parsed.entries.some((entry) => entry.kind === 'tool_result')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses only the tail of a transcript larger than the parse cap, marking the omission', async () => {
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-truncated-'));
    const filePath = path.join(dir, 'transcript.jsonl');
    try {
      const steps: string[] = [];
      let written = 0;
      let stepIndex = 0;
      while (written <= cap * 3) {
        const step = JSON.stringify({
          step_index: stepIndex,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-08-16T16:09:01Z',
          content: `<USER_REQUEST>\nturn ${stepIndex} ${'q'.repeat(200)}\n</USER_REQUEST>`,
        });
        steps.push(step);
        written += Buffer.byteLength(step, 'utf-8') + 1;
        stepIndex += 1;
      }
      const lastStepIndex = stepIndex - 1;
      fs.writeFileSync(filePath, steps.join('\n') + '\n');
      expect(fs.statSync(filePath).size).toBeGreaterThan(cap);

      const parsed = await parseAntigravityTranscriptFile(filePath, 'agy-session-1');

      // The oldest step is gone, the newest is present: a TAIL window.
      expect(parsed.entries.length).toBeLessThan(steps.length);
      expect(parsed.entries.some((entry) => entry.uuid === 'agy-session-1:step-0')).toBe(false);
      expect(parsed.entries.some((entry) => entry.uuid === `agy-session-1:step-${lastStepIndex}`)).toBe(true);

      // The omission is reported in-band as the first entry.
      expect(parsed.entries[0]).toMatchObject({ kind: 'system', subtype: 'truncated' });
    } finally {
      setParseWindowBytesForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('namespaces step uuids by session so two sessions on one task cannot collide', async () => {
    // `step_index` restarts at 0 per session, so the unscoped `step-N` made
    // the second session's steps collide with the first's in the task stitch,
    // which dedups by uuid keeping the first.
    const filePath = writeTranscriptFixture();
    try {
      const one = await parseAntigravityTranscriptFile(filePath, 'agy-session-1');
      const two = await parseAntigravityTranscriptFile(filePath, 'agy-session-2');

      expect(one.entries[0].uuid).toBe('agy-session-1:step-0');
      expect(two.entries[0].uuid).toBe('agy-session-2:step-0');
      const overlap = one.entries
        .map((entry) => entry.uuid)
        .filter((uuid) => two.entries.some((entry) => entry.uuid === uuid));
      expect(overlap).toEqual([]);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('falls back to the unscoped step id when no session id is supplied', async () => {
    // The tool-count reader can be handed a bare transcriptPath. It only
    // counts tool calls and never persists a uuid, so an unscoped id is fine
    // there - but it must still parse rather than mint `undefined:step-0`.
    const filePath = writeTranscriptFixture();
    try {
      const parsed = await parseAntigravityTranscriptFile(filePath);
      expect(parsed.entries[0].uuid).toBe('step-0');
      // With no session to name, entries carry no origin either.
      expect(parsed.entries.every((entry) => entry.origin === undefined)).toBe(true);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('pages its history in tiles that add up to the whole file', async () => {
    // Steps here are in order and unique, with no ERROR_MESSAGE. Each of
    // those couples two lines, and whether a seam falls between them depends
    // on the page sizes. The test below pins them with the seam placed on purpose.
    const sessionId = '3db42741-6af4-4632-99cf-e5f230f7bc94';
    const at = (second: number): string => new Date(Date.UTC(2026, 7, 16, 16, 9, second)).toISOString();
    const lines: string[] = [];
    let stepIndex = 0;
    for (let turn = 1; turn <= 10; turn += 1) {
      const createdAt = at(turn * 4);
      lines.push(JSON.stringify({
        step_index: stepIndex++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: createdAt,
        content: `<USER_REQUEST>\nRename the owner field in file ${turn} ${'é漢'.repeat(turn % 4)}\n</USER_REQUEST>\n`
          + '<ADDITIONAL_METADATA>\nThe current local time is: 2026-08-16T12:09:01-04:00.\n</ADDITIONAL_METADATA>',
      }));
      // Carries nothing the viewer renders, so it yields no entry.
      lines.push(JSON.stringify({ step_index: stepIndex++, source: 'SYSTEM', type: 'CONVERSATION_HISTORY', status: 'DONE', created_at: createdAt }));
      lines.push(JSON.stringify({
        step_index: stepIndex++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: createdAt,
        thinking: `**Locating owner ${turn}**`,
        tool_calls: [{ name: 'view_file', args: { AbsolutePath: JSON.stringify(`C:/Users/dev/ws/owner-${turn}.ts`) } }],
      }));
      lines.push(JSON.stringify({
        step_index: stepIndex++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: createdAt,
        content: `Renamed the field in owner-${turn}.ts.`,
      }));
      if (turn % 4 === 0) {
        lines.push(JSON.stringify({
          step_index: stepIndex++, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: createdAt,
          content: `{{ CHECKPOINT ${turn / 4} }} summary`,
        }));
      }
    }
    // A line longer than a page is skipped unparsed, so every line must fit one.
    for (const line of lines) expect(Buffer.byteLength(line, 'utf8')).toBeLessThan(700);
    const filePath = writeStepLines(lines);
    try {
      const whole = await expectPagesTile({
        filePath,
        conversationId: sessionId,
        parseTail: async () => (await parseAntigravityTranscriptFile(filePath, sessionId)).entries,
        readPage: (request) => readAntigravityTranscriptPage(sessionId, filePath, request),
        tailBytes: tailBytesOpeningOn(lines, (line) => !line.includes('CONVERSATION_HISTORY'), 1500),
        pageBytes: 700,
      });
      expect(whole.some((entry) => entry.kind === 'system' && entry.subtype === 'compaction')).toBe(true);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('keeps a re-emitted step\'s later copy across a seam, and drops an error cut from its tool call', async () => {
    const sessionId = '3db42741-6af4-4632-99cf-e5f230f7bc94';
    const createdAt = '2026-08-16T16:09:01Z';
    const step = (fields: Record<string, unknown>): string => JSON.stringify({ status: 'DONE', created_at: createdAt, ...fields });
    const lines = [
      step({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nCreate probe.txt containing ok\n</USER_REQUEST>' }),
      step({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Checking the workspace first.' }),
      step({
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', thinking: '**Initiating File Creation**',
        tool_calls: [{ name: 'write_to_file', args: { TargetFile: JSON.stringify('C:/Users/dev/ws/probe.txt'), CodeContent: JSON.stringify('ok') } }],
      }),
      // The tail opens here, so this error's tool call (step 2) is on the page.
      step({ step_index: 3, source: 'MODEL', type: 'ERROR_MESSAGE', content: 'Error invalid tool call: tool call denied' }),
      // Step 1 re-emitted on the tail's side of the seam.
      step({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Checking the workspace first, then writing probe.txt.' }),
      step({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'The write was denied.' }),
      // Written out of order, as agy sometimes does.
      step({ step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', content: '{{ CHECKPOINT 0 }} summary' }),
    ];
    const filePath = writeStepLines(lines);
    const starts = lineStartBytes(lines);
    try {
      const whole = (await parseAntigravityTranscriptFile(filePath, sessionId)).entries;
      setParseWindowBytesForTests(fs.statSync(filePath).size - starts[3] + 1);
      let tail: TranscriptEntry[];
      try {
        tail = (await parseAntigravityTranscriptFile(filePath, sessionId)).entries;
      } finally {
        setParseWindowBytesForTests();
      }
      const notice = tail[0];
      if (notice.kind !== 'system' || !notice.earlierHistory) throw new Error('expected a pageable notice');
      expect(notice.earlierHistory.position).toBe(starts[3]);
      const result = await readAntigravityTranscriptPage(sessionId, filePath, {
        direction: 'before', cursor: notice.earlierHistory.cursor, maxBytes: 64 * 1024,
      });
      if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
      expect(result.page.reachedStart).toBe(true);

      // Within one read, entries come out in step_index order, each stamped
      // with its own line, so positions need not rise.
      const tailEntries = tail.slice(1);
      expect(tailEntries.map((entry) => [entry.uuid, entry.origin?.position])).toEqual([
        [`${sessionId}:step-1`, starts[4]],
        [`${sessionId}:step-4`, starts[6]],
        [`${sessionId}:step-5`, starts[5]],
      ]);

      // The whole file links the error to step 2's tool call. Across the seam
      // the tail has no anchor for it, so it yields nothing rather than a guess.
      const errorUuid = `${sessionId}:step-3`;
      expect(whole.find((entry) => entry.uuid === errorUuid)).toMatchObject({
        kind: 'tool_result', toolUseId: `${sessionId}:step-2-tool-0`, isError: true, origin: { position: starts[3] },
      });
      expect([...result.page.entries, ...tailEntries].some((entry) => entry.uuid === errorUuid)).toBe(false);

      // Everything else matches exactly. The page's copy of step 1 loses to
      // the tail's later one, which is the copy the whole file keeps. Compared
      // in position order, the order the viewer draws a conversation in.
      expect(inPositionOrder(keepLaterCopies([...result.page.entries, ...tailEntries])))
        .toEqual(inPositionOrder(whole.filter((entry) => entry.uuid !== errorUuid)));
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });
});

function writeUserInputSteps(steps: Array<{ stepIndex: number; text: string; createdAt: string }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-verifier-'));
  const filePath = path.join(dir, 'transcript.jsonl');
  const lines = steps.map((step) => JSON.stringify({
    step_index: step.stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: step.createdAt,
    content: `<USER_REQUEST>\n${step.text}\n</USER_REQUEST>`,
  })).join('\n') + '\n';
  fs.writeFileSync(filePath, lines);
  return filePath;
}

describe('createAntigravityInjectionVerifier', () => {
  it('confirms a submitted turn at or after sentAt and rejects older entries', async () => {
    const filePath = writeTranscriptFixture();
    try {
      const verifier = createAntigravityInjectionVerifier(filePath)!;
      const stepTimeMs = Date.parse('2026-08-16T16:09:01Z');
      await expect(verifier('Create a file named probe.txt containing exactly: ok', stepTimeMs)).resolves.toBe(true);
      // A sentAt far after the entry (beyond the 5s slack) must reject it.
      await expect(verifier('Create a file named probe.txt containing exactly: ok', stepTimeMs + 60_000)).resolves.toBe(false);
      await expect(verifier('some other text', stepTimeMs)).resolves.toBe(false);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('confirms a whole-second-truncated created_at written just before sentAt (the 5s slack)', async () => {
    // agy truncates created_at to whole seconds. A record written ~900ms
    // after sentAt can therefore carry a timestamp that reads as BEFORE
    // sentAt by more than the shared verifier's raw 50ms tolerance - this is
    // exactly what TRANSCRIPT_TIMESTAMP_SLACK_MS (5s) exists to absorb.
    const createdAt = '2026-08-16T16:09:01Z';
    const filePath = writeUserInputSteps([{ stepIndex: 0, text: 'run the smoke test', createdAt }]);
    try {
      const verifier = createAntigravityInjectionVerifier(filePath)!;
      const sentAt = Date.parse(createdAt) + 900; // same second, 900ms after truncation
      await expect(verifier('run the smoke test', sentAt)).resolves.toBe(true);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('confirms the most recent of two identical-text records (backward scan reaches it first)', async () => {
    // An older record with the SAME text sits well outside the confirm
    // window; if the scan walked forward it would hit that stale record
    // first, see it is too old, and bail before ever reaching the current
    // submission's matching record.
    const filePath = writeUserInputSteps([
      { stepIndex: 0, text: 'run the smoke test', createdAt: '2026-08-16T16:00:00Z' },
      { stepIndex: 1, text: 'run the smoke test', createdAt: '2026-08-16T16:09:10Z' },
    ]);
    try {
      const verifier = createAntigravityInjectionVerifier(filePath)!;
      const sentAt = Date.parse('2026-08-16T16:09:10Z');
      await expect(verifier('run the smoke test', sentAt)).resolves.toBe(true);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('extractAntigravityUserTurn returns null for a PLANNER_RESPONSE line', () => {
    const line = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-08-16T16:09:01Z',
      content: 'hello',
    });
    expect(extractAntigravityUserTurn(line)).toBeNull();
  });

  it('extractAntigravityUserTurn returns null for a non-JSON line', () => {
    expect(extractAntigravityUserTurn('not json at all')).toBeNull();
  });

  it('extractAntigravityUserTurn extracts the unwrapped USER_REQUEST text and epoch-ms timestamp', () => {
    const createdAt = '2026-08-16T16:09:01Z';
    const line = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: createdAt,
      content: '<USER_REQUEST>\nrun the smoke test\n</USER_REQUEST>\n'
        + '<ADDITIONAL_METADATA>\nThe current local time is: 2026-08-16T12:09:01-04:00.\n</ADDITIONAL_METADATA>',
    });
    expect(extractAntigravityUserTurn(line)).toEqual({
      timestampMs: Date.parse(createdAt),
      text: 'run the smoke test',
    });
  });
});

describe('AntigravityAdapter.transcriptToolCounts', () => {
  it('counts tool_use blocks per tool from an explicit transcriptPath', async () => {
    const filePath = writeTranscriptFixture();
    try {
      const counts = await adapter.transcriptToolCounts({ transcriptPath: filePath });
      expect(counts?.toolCallCount).toBe(1);
      expect(counts?.toolBreakdown).toEqual([
        { toolName: 'write_to_file', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
      ]);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('returns null when nothing is resolvable', async () => {
    expect(await adapter.transcriptToolCounts({})).toBeNull();
  });

  it('returns null when a resolvable transcript parses fine but carries zero tool_calls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-'));
    const filePath = path.join(dir, 'transcript.jsonl');
    try {
      fs.writeFileSync(filePath, [
        '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-08-16T16:09:01Z","content":"<USER_REQUEST>\\nhow does auth work\\n</USER_REQUEST>"}',
        '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-08-16T16:09:05Z","content":"It uses OAuth."}',
      ].join('\n') + '\n');
      // Sanity: the transcript DOES parse into real entries (proves this is
      // the zero-tool_calls branch, not the "nothing resolvable" branch
      // already covered above).
      const parsed = await parseAntigravityTranscriptFile(filePath);
      expect(parsed.entries.length).toBeGreaterThan(0);

      expect(await adapter.transcriptToolCounts({ transcriptPath: filePath })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// parseAntigravityTranscript (the async adapter entry point). Points the
// mocked os.homedir() at a sandbox directory so the real brain-dir layout
// (antigravityTranscriptPath) resolves under a temp dir.
// ---------------------------------------------------------------------------

describe('parseAntigravityTranscript (async entry point)', () => {
  let sandboxHome: string;

  beforeEach(() => {
    sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
    homeOverride = sandboxHome;
  });

  afterEach(() => {
    homeOverride = null;
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  });

  function writeBrainTranscript(conversationId: string): string {
    const logsDir = path.join(
      sandboxHome, '.gemini', 'antigravity-cli', 'brain', conversationId,
      '.system_generated', 'logs',
    );
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(filePath, JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-08-16T16:09:01Z',
      content: '<USER_REQUEST>\nrun the smoke test\n</USER_REQUEST>',
    }) + '\n');
    return filePath;
  }

  it('resolves the real brain-dir layout under the conversation id and parses it', async () => {
    // Proves antigravityTranscriptPath resolves to the CORRECT location, not
    // merely "some" path that happens not to exist - the negative case below
    // would also pass against a wrong path.
    const conversationId = '3db42741-6af4-4632-99cf-e5f230f7bc94';
    const expectedPath = writeBrainTranscript(conversationId);

    const parsed = await parseAntigravityTranscript(conversationId, '/project');

    expect(parsed.sourcePath).toBe(expectedPath);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].kind).toBe('user');
    // Every existing namespacing test calls parseAntigravityTranscriptFile
    // directly with a hand-picked session id. `agentSessionId` is OPTIONAL on
    // that function, so nothing else forces this real call chain (the one the
    // viewer and the retrieval index actually use) to keep forwarding it.
    expect(parsed.entries[0].uuid).toBe(`${conversationId}:step-0`);
  });

  it('resolves to empty entries and a null sourcePath without throwing when no transcript exists', async () => {
    // Same conversation-id SHAPE as a real one, but nothing was ever written
    // for it under the (mocked, empty) home directory.
    const parsed = await parseAntigravityTranscript('00000000-0000-4000-8000-000000000000', '/project');
    expect(parsed).toEqual({ entries: [], sourcePath: null });
  });
});

describe('AntigravityAdapter.transcriptToolCounts resolves path from agentSessionId', () => {
  let sandboxHome: string;

  beforeEach(() => {
    sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
    homeOverride = sandboxHome;
  });

  afterEach(() => {
    homeOverride = null;
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  });

  it('derives the transcript path via antigravityTranscriptPath when transcriptPath is not given', async () => {
    const conversationId = '5d0e1f2a-6b3c-4d4e-9f5a-1234567890ab';
    const logsDir = path.join(
      sandboxHome, '.gemini', 'antigravity-cli', 'brain', conversationId,
      '.system_generated', 'logs',
    );
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-08-16T16:09:01Z',
      tool_calls: [{ name: 'write_to_file', args: { TargetFile: '"C:/Users/dev/ws/x.txt"' } }],
    }) + '\n');

    // No transcriptPath given at all - only agentSessionId, proving
    // resolution goes through antigravityTranscriptPath rather than the
    // caller-supplied path.
    const counts = await adapter.transcriptToolCounts({ agentSessionId: conversationId });

    expect(counts?.toolCallCount).toBe(1);
    expect(counts?.toolBreakdown).toEqual([
      { toolName: 'write_to_file', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
    ]);
  });
});

describe('AntigravityAdapter.locateSessionHistoryFile', () => {
  let sandboxHome: string;

  beforeEach(() => {
    sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-locate-'));
    homeOverride = sandboxHome;
  });

  afterEach(() => {
    homeOverride = null;
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  });

  it('returns the transcript path immediately when it already exists', async () => {
    const conversationId = '7c8e9d10-1234-4abc-8def-0123456789ab';
    const logsDir = path.join(
      sandboxHome, '.gemini', 'antigravity-cli', 'brain', conversationId,
      '.system_generated', 'logs',
    );
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(filePath, '');

    const located = await adapter.locateSessionHistoryFile(conversationId, '/project');
    expect(located).toBe(filePath);
  });

  it('polls up to 10x/500ms then gives up with null when the transcript never appears', async () => {
    vi.useFakeTimers();
    try {
      const resultPromise = adapter.locateSessionHistoryFile('never-appears-uuid', '/project');
      // 10 attempts * 500ms = 5000ms of sequential sleeps; advance past that
      // with margin so the whole chained-timer sequence has room to unwind.
      await vi.advanceTimersByTimeAsync(6000);
      await expect(resultPromise).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// AntigravityAdapter.locateSessionHistoryFile: the brain-dir transcript can
// appear a beat after conversation-id capture, so the adapter polls briefly.
// vi.useFakeTimers() drives the 500ms poll interval virtually.
// ---------------------------------------------------------------------------

describe('AntigravityAdapter.locateSessionHistoryFile', () => {
  let sandboxHome: string;

  beforeEach(() => {
    sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-locate-'));
    homeOverride = sandboxHome;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    homeOverride = null;
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  });

  function transcriptPathFor(conversationId: string): string {
    return path.join(
      sandboxHome, '.gemini', 'antigravity-cli', 'brain', conversationId,
      '.system_generated', 'logs', 'transcript.jsonl',
    );
  }

  it('finds a transcript that appears mid-poll, after a few virtual 500ms ticks', async () => {
    const conversationId = '08939dbf-7975-4a3e-988e-54962828b379';
    const resultPromise = adapter.locateSessionHistoryFile(conversationId, '/project');

    // The first couple of polling attempts see nothing yet.
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(500);

    // The transcript lands mid-poll.
    const expectedPath = transcriptPathFor(conversationId);
    fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
    fs.writeFileSync(expectedPath, '');

    await vi.advanceTimersByTimeAsync(500);

    await expect(resultPromise).resolves.toBe(expectedPath);
  });

  it('returns null after 10 polling attempts when the transcript never appears', async () => {
    const resultPromise = adapter.locateSessionHistoryFile('never-appears-uuid', '/project');

    await vi.advanceTimersByTimeAsync(500 * 10);

    await expect(resultPromise).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// discoverAntigravityCapabilities: mocks node:child_process's exec/execFile
// (whichever `runCli` selects for the current platform) with real
// util.promisify still wrapping them.
// ---------------------------------------------------------------------------

/** The flag lines of `agy --help` on 1.4.12 that discovery reads (Go's flag usage layout). */
const AGY_1_4_12_HELP = [
  'Usage of agy.exe:',
  '  --add-dir                       Add a directory to the workspace (repeatable) (default [])',
  '  --effort                        Reasoning effort for the current CLI session (low|medium|high|xhigh|max)',
  '  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)',
  '  --model                         Model for the current CLI session',
  '  --settings                      Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path',
  '',
].join('\n');

describe('discoverAntigravityCapabilities', () => {
  const execMock = exec as unknown as ReturnType<typeof vi.fn>;
  const execFileMock = execFile as unknown as ReturnType<typeof vi.fn>;

  /**
   * exec/execFile are now bare vi.fn()s, so they lose Node's
   * util.promisify.custom symbol: the REAL util.promisify wraps them with
   * its generic callback-to-promise adapter, which appends its own callback
   * as the LAST argument and expects the mock to invoke it Node-style
   * (error-first, single result object). Returning a Promise directly from
   * the mock (instead of calling that callback) leaves the adapter's
   * callback never invoked, so the wrapped promise never settles - every
   * `discoverAntigravityCapabilities` call hangs until the test times out.
   */
  type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

  function callbackArgument(invocationArguments: unknown[]): ExecCallback {
    return invocationArguments[invocationArguments.length - 1] as ExecCallback;
  }

  /**
   * Route successive CLI probe calls (--help, then models) to successive
   * stdouts, regardless of whether the platform-selected implementation is
   * exec (win32) or execFile (POSIX).
   */
  function respondInOrder(...stdouts: string[]): void {
    let callIndex = 0;
    const respond = (...invocationArguments: unknown[]): void => {
      const stdout = stdouts[Math.min(callIndex, stdouts.length - 1)];
      callIndex += 1;
      callbackArgument(invocationArguments)(null, { stdout, stderr: '' });
    };
    execMock.mockImplementation(respond);
    execFileMock.mockImplementation(respond);
  }

  function respondWithFailure(error: Error): void {
    const reject = (...invocationArguments: unknown[]): void => {
      callbackArgument(invocationArguments)(error);
    };
    execMock.mockImplementation(reject);
    execFileMock.mockImplementation(reject);
  }

  beforeEach(() => {
    execMock.mockReset();
    execFileMock.mockReset();
    resetAntigravityCapabilityCacheForTests();
  });

  it('parses --model and --effort support from --help text, and the model list from `models`', async () => {
    respondInOrder(
      'Usage: agy [options]\n  --model <name>  Model for the current CLI session\n'
        + '  --effort <level>  Reasoning effort for the current session (low|medium|high)\n',
      'Fetching available models...\ngemini-3.1-pro-high\tGemini 3.1 Pro (High)\n',
    );

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.supportsModelOverride).toBe(true);
    expect(capabilities.effortLevels).toEqual(['low', 'medium', 'high']);
    expect(capabilities.models).toEqual(['gemini-3.1-pro-high']);
    expect(capabilities.modelDisplayNames).toEqual({ 'gemini-3.1-pro-high': 'Gemini 3.1 Pro (High)' });
  });

  // Measured on agy 1.5.19 (Windows, while measuring Sentry DESKTOP-4J): `--help` prints 3,506 bytes
  // to stderr and nothing to stdout, exit 0. Read from stdout alone, every session lost its status
  // line, `--mode auto` and the model list.
  it('reads a help printed to stderr, as agy 1.5.19 prints it', async () => {
    let callIndex = 0;
    const respond = (...invocationArguments: unknown[]): void => {
      const isHelp = callIndex === 0;
      callIndex += 1;
      callbackArgument(invocationArguments)(null, isHelp
        ? { stdout: '', stderr: AGY_1_4_12_HELP }
        : { stdout: 'Fetching available models...\ngemini-3.1-pro-high\tGemini 3.1 Pro (High)\n', stderr: '' });
    };
    execMock.mockImplementation(respond);
    execFileMock.mockImplementation(respond);

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.supportsModelOverride).toBe(true);
    expect(capabilities.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(antigravityHelpFeatures('/usr/bin/agy')).toEqual(AGY_1_4_12_FEATURES);
  });

  it('reads the help a run that exits non-zero still carried', async () => {
    const failed = Object.assign(new Error('exit status 2'), { stdout: '', stderr: AGY_1_4_12_HELP });
    execMock.mockImplementation((...invocationArguments: unknown[]) => callbackArgument(invocationArguments)(failed));
    execFileMock.mockImplementation((...invocationArguments: unknown[]) => callbackArgument(invocationArguments)(failed));

    await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(antigravityHelpFeatures('/usr/bin/agy')).toEqual(AGY_1_4_12_FEATURES);
  });

  it('yields no override support and never throws when the help probe fails', async () => {
    respondWithFailure(new Error('ENOENT: agy not found'));

    await expect(discoverAntigravityCapabilities('/usr/bin/agy')).resolves.toEqual({
      supportsModelOverride: false,
      effortLevels: [],
      models: undefined,
      modelDisplayNames: undefined,
    });
  });

  it('leaves the help features unread when the help probe fails, so the builder treats the CLI as older', async () => {
    // Control: a successful read does record features for its path. A failed
    // read records nothing, and the builder reads null as an older CLI.
    respondInOrder(AGY_1_4_12_HELP, '');
    await discoverAntigravityCapabilities('/usr/bin/agy-ok');
    expect(antigravityHelpFeatures('/usr/bin/agy-ok')).toEqual({ sessionSettings: true, modes: ['accept-edits', 'auto', 'plan'] });

    respondWithFailure(new Error('ENOENT: agy not found'));
    await discoverAntigravityCapabilities('/usr/bin/agy-broken');

    expect(antigravityHelpFeatures('/usr/bin/agy-broken')).toBeNull();
  });

  it('sets supportsModelOverride without effortLevels when --help documents --model but not --effort', async () => {
    respondInOrder(
      'Usage: agy [options]\n  --model <name>  Model for the current CLI session\n',
      'Fetching available models...\ngemini-3.1-pro-high\tGemini 3.1 Pro (High)\n',
    );

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.supportsModelOverride).toBe(true);
    expect(capabilities.effortLevels).toEqual([]);
  });

  it('sets effortLevels without supportsModelOverride when --help documents --effort but not --model', async () => {
    respondInOrder('Usage: agy [options]\n  --effort <level>  Reasoning effort for the current session (low|medium|high)\n');

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.supportsModelOverride).toBe(false);
    expect(capabilities.effortLevels).toEqual(['low', 'medium', 'high']);
    // supportsModelOverride is false, so the `agy models` follow-up must
    // never run.
    expect(capabilities.models).toBeUndefined();
  });

  it('keeps supportsModelOverride true with no model list when the models fetch fails after a successful --help probe', async () => {
    let callIndex = 0;
    const respond = (...invocationArguments: unknown[]): void => {
      const callback = callbackArgument(invocationArguments);
      if (callIndex === 0) {
        callIndex += 1;
        callback(null, { stdout: 'Usage: agy\n  --model <name>  Model for the current CLI session\n', stderr: '' });
        return;
      }
      callback(new Error('ETIMEDOUT: models fetch timed out'));
    };
    execMock.mockImplementation(respond);
    execFileMock.mockImplementation(respond);

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.supportsModelOverride).toBe(true);
    expect(capabilities.models).toBeUndefined();
    expect(capabilities.modelDisplayNames).toBeUndefined();
  });

  it('caches per cliPath and only re-probes the CLI when forceRefresh is set', async () => {
    respondInOrder('Usage: agy\n  --model <name>  Model\n  --effort <level>  (low|medium|high)\n');

    await discoverAntigravityCapabilities('/usr/bin/agy');
    const callsAfterFirstProbe = execMock.mock.calls.length + execFileMock.mock.calls.length;
    expect(callsAfterFirstProbe).toBeGreaterThan(0);

    await discoverAntigravityCapabilities('/usr/bin/agy');
    expect(execMock.mock.calls.length + execFileMock.mock.calls.length).toBe(callsAfterFirstProbe);

    await discoverAntigravityCapabilities('/usr/bin/agy', true);
    expect(execMock.mock.calls.length + execFileMock.mock.calls.length).toBeGreaterThan(callsAfterFirstProbe);
  });

  it('records --settings and the --mode values for the command builder, from the help it already reads', async () => {
    respondInOrder(AGY_1_4_12_HELP, 'Fetching available models...\n');
    expect(antigravityHelpFeatures('/usr/bin/agy')).toBeNull();

    const capabilities = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(capabilities.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(antigravityHelpFeatures('/usr/bin/agy')).toEqual(AGY_1_4_12_FEATURES);
  });
});

describe('discoverAntigravityCapabilities shares a read that is still running', () => {
  const execMock = exec as unknown as ReturnType<typeof vi.fn>;
  const execFileMock = execFile as unknown as ReturnType<typeof vi.fn>;
  const HELP_WITH_MODEL = 'Usage: agy\n  --model <name>  Model for the current CLI session\n';
  type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

  let releaseHelp: () => void;
  /** Starts of the help read: one per read of the CLI, since a read starts with --help. */
  function helpStarts(): number {
    return [...execMock.mock.calls, ...execFileMock.mock.calls].filter((invocation) => {
      const [first, second] = invocation as unknown[];
      return (typeof first === 'string' && first.includes('--help')) || (Array.isArray(second) && second.includes('--help'));
    }).length;
  }

  beforeEach(() => {
    execMock.mockReset();
    execFileMock.mockReset();
    resetAntigravityCapabilityCacheForTests();
    // Every --help answers once released, so a read stays in flight until the test says.
    const helpGate = new Promise<void>((resolve) => {
      releaseHelp = resolve;
    });
    const respond = (...invocationArguments: unknown[]): void => {
      const callback = invocationArguments[invocationArguments.length - 1] as ExecCallback;
      void helpGate.then(() => callback(null, { stdout: HELP_WITH_MODEL, stderr: '' }));
    };
    execMock.mockImplementation(respond);
    execFileMock.mockImplementation(respond);
  });

  it('starts the CLI once for two unforced calls made while the first is in flight', async () => {
    const first = discoverAntigravityCapabilities('/usr/bin/agy');
    await vi.waitFor(() => expect(helpStarts()).toBe(1));
    const second = discoverAntigravityCapabilities('/usr/bin/agy');

    releaseHelp();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(helpStarts()).toBe(1);
    expect(secondResult).toBe(firstResult);
    expect(firstResult.supportsModelOverride).toBe(true);
  });

  it('starts its own read for a forced call made during an unforced one', async () => {
    const unforced = discoverAntigravityCapabilities('/usr/bin/agy');
    await vi.waitFor(() => expect(helpStarts()).toBe(1));

    const forced = discoverAntigravityCapabilities('/usr/bin/agy', true);
    await vi.waitFor(() => expect(helpStarts()).toBe(2));

    releaseHelp();
    await Promise.all([unforced, forced]);
  });

  it('answers a new unforced call from the cache once the read has landed', async () => {
    const read = discoverAntigravityCapabilities('/usr/bin/agy');
    await vi.waitFor(() => expect(helpStarts()).toBe(1));
    releaseHelp();
    const landed = await read;
    const callsAfterRead = execMock.mock.calls.length + execFileMock.mock.calls.length;

    const later = await discoverAntigravityCapabilities('/usr/bin/agy');

    expect(later).toBe(landed);
    expect(execMock.mock.calls.length + execFileMock.mock.calls.length).toBe(callsAfterRead);
  });
});

describe('AntigravityAdapter.ensureTrust warms capability discovery', () => {
  function adapterWithLiveCli(): { fresh: AntigravityAdapter; discover: ReturnType<typeof vi.fn> } {
    const fresh = new AntigravityAdapter();
    const internals = fresh as unknown as { detector: { liveFoundPaths: () => string[] } };
    vi.spyOn(internals.detector, 'liveFoundPaths').mockReturnValue(['/usr/local/bin/agy']);
    const discover = vi.spyOn(fresh, 'discoverCapabilities').mockResolvedValue({ supportsModelOverride: true }) as unknown as ReturnType<typeof vi.fn>;
    return { fresh, discover };
  }

  it('reads the capabilities of the CLI the spawn detected, once', async () => {
    const { fresh, discover } = adapterWithLiveCli();

    await fresh.ensureTrust('/some/dir');
    await fresh.ensureTrust('/some/other/dir');

    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledWith('/usr/local/bin/agy');
  });

  it('reads them again after the detection cache was invalidated', async () => {
    // A changed CLI path is detected anew, and its help flags are read again only
    // because invalidating the cache also forgot the warm-up's finished reads.
    const { fresh, discover } = adapterWithLiveCli();

    await fresh.ensureTrust('/some/dir');
    fresh.invalidateDetectionCache();
    await fresh.ensureTrust('/some/dir');

    expect(discover).toHaveBeenCalledTimes(2);
  });
});

describe('the real agy 1.6.3 help text', () => {
  it('lists the login command, beside the settings and modes 1.5.19 had', () => {
    const helpText = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-help-1.6.3.txt'), 'utf-8');
    expect(parseHelpFeatures(helpText)).toEqual({ sessionSettings: true, modes: ['accept-edits', 'auto', 'plan'], loginCommand: true });
  });
});

describe('the real agy 1.5.19 help text', () => {
  const realHelp = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-help-1.5.19.txt'), 'utf-8');

  it('is read from stderr with empty stdout, and yields the settings, mode and effort support', async () => {
    const helpText = await readAgyHelpText(async () => ({ stdout: '', stderr: realHelp }));
    expect(parseHelpFeatures(helpText)).toEqual({ sessionSettings: true, modes: ['accept-edits', 'auto', 'plan'] });
    expect(parseEffortLevels(helpText)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(helpText).toMatch(/^\s*--model\s/m);
  });

  it('rethrows the original error when it carries no help text', async () => {
    const failure = new Error('spawn agy ENOENT');
    await expect(readAgyHelpText(async () => { throw failure; })).rejects.toBe(failure);
  });
});

describe('help-derived features', () => {
  it('reads every effort level --effort lists', () => {
    expect(parseEffortLevels(AGY_1_4_12_HELP)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('falls back to the documented three when --effort lists none, and to null when it is absent', () => {
    expect(parseEffortLevels('  --effort <level>  Reasoning effort\n')).toEqual(['low', 'medium', 'high']);
    expect(parseEffortLevels('  --model <name>  Model\n')).toBeNull();
  });

  it('reads --settings and the --mode values, and nothing from an older help', () => {
    expect(parseHelpFeatures(AGY_1_4_12_HELP)).toEqual(AGY_1_4_12_FEATURES);
    expect(parseHelpFeatures('  --mode   Set the agent execution mode (accept-edits, plan)\n')).toEqual({
      sessionSettings: false,
      modes: ['accept-edits', 'plan'],
    });
    expect(parseHelpFeatures('  --model <name>  Model\n')).toEqual({ sessionSettings: false, modes: [] });
  });

  it('does not read --settings out of another flag\'s description', () => {
    expect(parseHelpFeatures('  --mode   Mode; see --settings for more\n').sessionSettings).toBe(false);
  });

  it('reads a CRLF help the same as an LF one', () => {
    const crlfHelp = AGY_1_4_12_HELP.replace(/\n/g, '\r\n');
    expect(parseHelpFeatures(crlfHelp)).toEqual(AGY_1_4_12_FEATURES);
    expect(parseEffortLevels(crlfHelp)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('never reads the next flag\'s line for a flag with no description', () => {
    expect(parseHelpFeatures('  --mode\n  --other   Pick one (alpha, beta)\n')).toEqual({ sessionSettings: false, modes: [] });
    expect(parseHelpFeatures('  --settings\n').sessionSettings).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AntigravityStatusParser: the status-line payload, event-bridge JSONL parsing
// ---------------------------------------------------------------------------

describe('AntigravityStatusParser', () => {
  // The status line doc's sample payload (https://antigravity.google/docs/cli/statusline),
  // with its account fields made generic.
  const docPayload = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'antigravity-statusline-payload.json'), 'utf-8',
  )) as Record<string, unknown>;

  it('maps the documented payload onto SessionUsage', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify(docPayload));
    expect({ ...usage, rateLimits: undefined }).toEqual({
      rateLimits: undefined,
      firstCaptureSessionId: docPayload.conversation_id,
      contextWindow: {
        usedPercentage: 14.24,
        usedTokens: 63382 + 346 + 20857,
        cacheTokens: 20857,
        totalInputTokens: 88244,
        totalOutputTokens: 61074,
        contextWindowSize: 1048576,
      },
      cost: { totalCostUsd: 0, totalDurationMs: 0 },
      model: { id: 'Gemini 3.5 Flash (High)', displayName: 'Gemini 3.5 Flash (High)', reportedByAgent: true },
    });
  });

  it('never reports conversation_id as the session id (main would adopt every change of it)', () => {
    expect(AntigravityStatusParser.parseStatus(JSON.stringify(docPayload))?.sessionId).toBeUndefined();
  });

  // A real 1.5.19 status write (2026-11-28, a board start in a /preview), with its paths, ids and
  // account fields made generic: `conversation_id` names the session's conversation, the same id
  // its SessionStart hook named.
  it('reads 1.5.19\'s status payload, and offers its conversation_id as the first capture', () => {
    const payload = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-statusline-1.5.19.json'), 'utf-8');
    const usage = AntigravityStatusParser.parseStatus(payload);
    expect(usage?.model).toEqual({ id: 'Gemini 4 Hydrogen (High)', displayName: 'Gemini 4 Hydrogen (High)', effort: 'high', reportedByAgent: true });
    expect(usage?.firstCaptureSessionId).toBe('00000000-0000-0000-0000-000000000000');
    expect(usage?.sessionId).toBeUndefined();
  });

  // Sentry DESKTOP-4J: with no hook line the id came only from the shutdown summary. The status
  // line's id is offered as a first capture, which main takes only while the session holds none.
  it('offers conversation_id as a first capture only, and none for a payload without one', () => {
    expect(typeof docPayload.conversation_id).toBe('string');
    expect(AntigravityStatusParser.parseStatus(JSON.stringify(docPayload))?.firstCaptureSessionId).toBe(docPayload.conversation_id);
    const withoutId = { ...docPayload };
    delete withoutId.conversation_id;
    expect(AntigravityStatusParser.parseStatus(JSON.stringify(withoutId))).not.toHaveProperty('firstCaptureSessionId');
  });

  it('reads the effort and the estimated cost when the payload carries them', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      ...docPayload,
      model: { id: 'gemini-3.1-pro', display_name: 'Gemini 3.1 Pro', effort: 'high' },
      cost: { total_usd: 0.4123, subagent_usd: 0.1, estimated: true },
    }));
    expect(usage?.model).toEqual({ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', effort: 'high', reportedByAgent: true });
    expect(usage?.cost.totalCostUsd).toBe(0.4123);
  });

  it('reports each quota bucket with a fraction as a rate-limit window under an Antigravity-only id', () => {
    expect(AntigravityStatusParser.parseStatus(JSON.stringify(docPayload))?.rateLimits).toEqual([{
      id: 'antigravity-quota-gemini-weekly',
      label: 'gemini-weekly',
      iconKind: 'period',
      usedPercentage: expect.closeTo(6.22, 2),
      resetsAt: Math.floor(Date.parse('2026-07-06T07:50:32Z') / 1000),
    }]);
  });

  it('skips a disabled bucket and one that reports an amount, and reads a missing reset as unknown', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      ...docPayload,
      quota: {
        'off-bucket': { remaining_fraction: 0.5, reset_time: '2026-07-06T07:50:32Z', disabled: true },
        credits: { remaining_amount: 120, reset_time: '2026-07-06T07:50:32Z' },
        daily: { remaining_fraction: 0.25 },
      },
    }));
    expect(usage?.rateLimits).toEqual([{ id: 'antigravity-quota-daily', label: 'daily', iconKind: 'period', usedPercentage: 75, resetsAt: 0 }]);
  });

  it('keeps a bucket\'s used share within 0 to 100 and reads an unparseable reset as unknown', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      ...docPayload,
      quota: {
        overdrawn: { remaining_fraction: -0.2, reset_time: '2026-07-06T07:50:32Z' },
        surplus: { remaining_fraction: 1.4, reset_time: '2026-07-06T07:50:32Z' },
        garbled: { remaining_fraction: 0.5, reset_time: 'next tuesday' },
        textual: { remaining_fraction: '0.5', reset_time: '2026-07-06T07:50:32Z' },
      },
    }));
    const byId = Object.fromEntries((usage?.rateLimits ?? []).map((rateLimitWindow) => [rateLimitWindow.id, rateLimitWindow]));
    expect(byId['antigravity-quota-overdrawn'].usedPercentage).toBe(100);
    expect(byId['antigravity-quota-surplus'].usedPercentage).toBe(0);
    expect(byId['antigravity-quota-garbled']).toMatchObject({ usedPercentage: 50, resetsAt: 0 });
    // A fraction sent as text is not a number, so it makes no window.
    expect(byId['antigravity-quota-textual']).toBeUndefined();
  });

  it('reports no rate limits when no bucket has a fraction', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({ ...docPayload, quota: { credits: { remaining_amount: 5 } } }));
    expect(usage?.rateLimits).toBeUndefined();
  });

  describe('parseStatusEvents', () => {
    // The doc's sample payload carries neither `tool_confirmation_pending` nor
    // `cycle_mode`, so these cases add them as the statusline doc defines them.
    // Neither value has been captured from a real agy yet (antigravity.md).
    const pending = JSON.stringify({ ...docPayload, tool_confirmation_pending: true });
    const quiet = JSON.stringify(docPayload);

    it('raises an approval wait on the write where a tool confirmation dialog opens', () => {
      expect(AntigravityStatusParser.parseStatusEvents(pending, quiet, 42)).toEqual([
        { ts: 42, type: 'idle', detail: 'permission', waitKind: 'approval' },
      ]);
      // The first write the reader sees, with the dialog already up (an app restart).
      expect(AntigravityStatusParser.parseStatusEvents(pending, null, 42)).toHaveLength(1);
    });

    it('raises nothing while the dialog stays up, when it closes, or with no dialog', () => {
      expect(AntigravityStatusParser.parseStatusEvents(pending, pending, 42)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(quiet, pending, 42)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(quiet, quiet, 42)).toEqual([]);
    });

    it('answers null for a torn write, so the reader keeps the last whole one as the comparison', () => {
      expect(AntigravityStatusParser.parseStatusEvents('{"tool_confirmation_pending":', quiet, 42)).toBeNull();
      expect(AntigravityStatusParser.parseStatusEvents('[]', quiet, 42)).toBeNull();
    });

    it('reports a change of plan mode on a log-only config_change carrying planMode', () => {
      const planning = JSON.stringify({ ...docPayload, cycle_mode: 'plan' });
      const editing = JSON.stringify({ ...docPayload, cycle_mode: 'accept-edits' });
      expect(AntigravityStatusParser.parseStatusEvents(planning, quiet, 7)).toEqual([
        { ts: 7, type: 'config_change', detail: 'plan', planMode: true },
      ]);
      // A session launched in plan mode reports it on its first write.
      expect(AntigravityStatusParser.parseStatusEvents(planning, null, 7)).toEqual([
        { ts: 7, type: 'config_change', detail: 'plan', planMode: true },
      ]);
      // Leaving plan mode; `cycle_mode` is omitted in default mode.
      expect(AntigravityStatusParser.parseStatusEvents(editing, planning, 7)).toEqual([
        { ts: 7, type: 'config_change', detail: 'accept-edits', planMode: false },
      ]);
      expect(AntigravityStatusParser.parseStatusEvents(quiet, planning, 7)).toEqual([
        { ts: 7, type: 'config_change', detail: 'default', planMode: false },
      ]);
      // No change of plan-ness, no event: in plan mode throughout, or between two other modes.
      expect(AntigravityStatusParser.parseStatusEvents(planning, planning, 7)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(editing, quiet, 7)).toEqual([]);
    });

    // Measured on 1.5.28: a command killed from agy's `/tasks` fires no hook. Its status writes
    // go from `task_count: 1` to no `task_count` at all, with `agent_state` still `idle`.
    it('ends the background hold when the last task goes while agy is idle, and at no other time', () => {
      const write = (state: string, count?: number): string => JSON.stringify({ ...docPayload, agent_state: state, task_count: count });
      expect(AntigravityStatusParser.parseStatusEvents(write('idle'), write('idle', 1), 9)).toEqual([
        { ts: 9, type: 'background_shell_end', detail: BACKGROUND_HOLD_ID },
      ]);
      // One of two ended, none were running, or nothing to compare with.
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 1), write('idle', 2), 9)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(write('idle'), write('idle'), 9)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(write('idle'), null, 9)).toEqual([]);
      // A command that ended by itself woke agy, whose own Stop reports it.
      expect(AntigravityStatusParser.parseStatusEvents(write('working'), write('idle', 1), 9)).toEqual([]);
    });

    // Measured on 1.5.28: a subagent's report woke agy, whose Stop read `fullyIdle: false` half a
    // second before that subagent was marked completed, and no other Stop followed.
    it('ends the background hold when the last running subagent completes after the turn end', () => {
      const write = (state: string, status?: string, count?: number): string => JSON.stringify({
        ...docPayload, agent_state: state, task_count: count,
        ...(status ? { subagents: [{ name: 'self', role: 'Earlier', status: 'completed' }, { name: 'self', role: 'Runner', status }] } : {}),
      });
      const end = [{ ts: 9, type: 'background_shell_end', detail: BACKGROUND_HOLD_ID }];
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 'completed'), write('idle', 'running'), 9)).toEqual(end);
      // It completed between the Stop and agy's own write of the idle state.
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 'completed'), write('working', 'completed'), 9)).toEqual(end);
      // A command killed while the subagent still runs, and the other way round.
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 'running'), write('idle', 'running', 1), 9)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 'completed', 1), write('idle', 'running', 1), 9)).toEqual([]);
      // Nothing changed, and nothing said about running work at all.
      expect(AntigravityStatusParser.parseStatusEvents(write('idle', 'completed'), write('idle', 'completed'), 9)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(write('idle'), write('working'), 9)).toEqual([]);
    });

    // Real status writes from agy 1.5.28 (2026-12-10), sanitized, one payload per line.
    const readWrites = (name: string): string[] => fs.readFileSync(path.join(__dirname, '..', 'fixtures', name), 'utf-8')
      .split('\n').filter((line) => line.trim().length > 0);
    const holdEnd = [{ ts: 5, type: 'background_shell_end', detail: BACKGROUND_HOLD_ID }];

    it('ends the hold on the last of three real writes of a subagent finishing, and on no earlier one', () => {
      const writes = readWrites('antigravity-statusline-1.5.28-subagent.jsonl');
      expect(writes).toHaveLength(3);
      // Working with a running subagent, idle with it still running, idle with it completed.
      expect(AntigravityStatusParser.parseStatusEvents(writes[1], writes[0], 5)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(writes[2], writes[1], 5)).toEqual(holdEnd);
    });

    it('ends nothing when replaying a real background command that ended by itself and woke agy', () => {
      const writes = readWrites('antigravity-statusline-1.5.28-background-command.jsonl');
      expect(writes).toHaveLength(4);
      // Writes 1-2 and 3-4 are consecutive, 2-3 skip two. The wake turn's own Stop reports the end.
      expect(AntigravityStatusParser.parseStatusEvents(writes[1], writes[0], 5)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(writes[2], writes[1], 5)).toEqual([]);
      expect(AntigravityStatusParser.parseStatusEvents(writes[3], writes[2], 5)).toEqual([]);
    });

    // No saved capture holds the kill itself. This pair is two real writes put together: the idle write
    // with `task_count: 1` and the idle write with none, the change a kill from agy's `/tasks` makes.
    it('ends the hold for the first real background-command write against the last, as a kill from /tasks does', () => {
      const writes = readWrites('antigravity-statusline-1.5.28-background-command.jsonl');
      expect(AntigravityStatusParser.parseStatusEvents(writes[3], writes[0], 5)).toEqual(holdEnd);
    });

    it('is wired into the adapter\'s status file hook', () => {
      expect(adapter.runtime.statusFile?.parseStatusEvents).toBe(AntigravityStatusParser.parseStatusEvents);
    });
  });

  it('estimates the used tokens from the percentage before the first response', () => {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      model: { id: 'm', display_name: 'M' },
      context_window: { used_percentage: 10, context_window_size: 1000, current_usage: null },
    }));
    expect(usage?.contextWindow.usedTokens).toBe(100);
    expect(usage?.contextWindow.cacheTokens).toBe(0);
  });

  it('returns null before a model is selected, and on malformed or non-object input', () => {
    expect(AntigravityStatusParser.parseStatus(JSON.stringify({ ...docPayload, model: null }))).toBeNull();
    expect(AntigravityStatusParser.parseStatus('')).toBeNull();
    expect(AntigravityStatusParser.parseStatus('{"model":')).toBeNull();
    expect(AntigravityStatusParser.parseStatus('[1,2]')).toBeNull();
  });

  it('parseEvent returns null, not throws, on malformed JSON', () => {
    expect(AntigravityStatusParser.parseEvent('{"ts":1755360541000,"typ')).toBeNull();
  });

  it('parseEvent parses a well-formed event-bridge line', () => {
    const line = JSON.stringify({ ts: 1755360541000, type: 'tool_end', tool: 'write_to_file' });
    expect(AntigravityStatusParser.parseEvent(line)).toEqual({
      ts: 1755360541000,
      type: 'tool_end',
      tool: 'write_to_file',
    });
  });
});

// ---------------------------------------------------------------------------
// Registry + renderer display metadata
// ---------------------------------------------------------------------------

describe('registry membership', () => {
  it('is registered under name, session type, and list()', () => {
    expect(agentRegistry.has('antigravity')).toBe(true);
    expect(agentRegistry.getOrThrow('antigravity').displayName).toBe('Antigravity CLI');
    expect(agentRegistry.getBySessionType('antigravity_agent')?.name).toBe('antigravity');
    expect(agentRegistry.list()).toContain('antigravity');
  });
});

describe('renderer display metadata', () => {
  it('resolves display name, short name, and install URL', () => {
    expect(agentDisplayName('antigravity')).toBe('Antigravity CLI');
    expect(agentShortName('antigravity')).toBe('Antigravity');
    expect(agentInstallUrl('antigravity')).toBe('https://antigravity.google/docs/cli/getting-started');
  });

  it('has no login command (keyring sign-in happens inside the TUI)', () => {
    expect(agentLoginCommand('antigravity')).toBeUndefined();
  });
});
