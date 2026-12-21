/**
 * What Codex's `hook_load` answers about a session whose id came late or never (Sentry DESKTOP-4C).
 *
 * What is lost if a test here fails: the report names the wrong half of the chain. `events` read as
 * `setup` says a hook never ran when it did, and a removed folder read as `none` says Kangentic
 * never put the bridge in place when it had.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAdapter } from '../../src/main/agent/adapters/codex';
import { CODEX_EVENT_BRIDGE_COPY_NAME } from '../../src/main/agent/adapters/codex/hook-manager';
import type { SessionIdHookLoadEvidenceOptions } from '../../src/shared/types';

let projectFolder: string;
let sessionFolder: string;
let eventsOutputPath: string;

beforeEach(() => {
  projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-codex-hook-load-'));
  sessionFolder = path.join(projectFolder, 'session');
  eventsOutputPath = path.join(sessionFolder, 'events.jsonl');
  fs.mkdirSync(sessionFolder, { recursive: true });
});

afterEach(() => {
  fs.rmSync(projectFolder, { recursive: true, force: true });
});

function placeBridgeCopy(): void {
  fs.mkdirSync(path.join(projectFolder, '.kangentic'), { recursive: true });
  fs.writeFileSync(path.join(projectFolder, '.kangentic', CODEX_EVENT_BRIDGE_COPY_NAME), '// bridge\n');
}

function ask(overrides: Partial<SessionIdHookLoadEvidenceOptions> = {}): Promise<string> {
  const hookLoadEvidence = new CodexAdapter().runtime.sessionId?.hookLoadEvidence;
  if (!hookLoadEvidence) throw new Error('Codex declares no hookLoadEvidence');
  return hookLoadEvidence({ cwd: projectFolder, eventsOutputPath, phase: 'window', ...overrides });
}

const wslTarget = { kind: 'wsl', distro: 'TestDistro', homeLinux: '/home/dev' } as const;

describe('the Codex hookLoadEvidence', () => {
  it('reads events for a line in the events file, at the window, at the outcome and in a distro', async () => {
    fs.writeFileSync(eventsOutputPath, '{"type":"session_start"}\n');
    await expect(ask()).resolves.toBe('events');
    await expect(ask({ phase: 'outcome' })).resolves.toBe('events');
    await expect(ask({ cliTarget: wslTarget })).resolves.toBe('events');
  });

  it.each([['an empty events file', true], ['no events file', false]])('reads setup with the bridge in the folder and none without it, given %s', async (_label, emptyFile) => {
    if (emptyFile) fs.writeFileSync(eventsOutputPath, '');
    await expect(ask()).resolves.toBe('none');
    placeBridgeCopy();
    await expect(ask()).resolves.toBe('setup');
  });

  it('reads unknown at the outcome with no line, so the answer at the window stands', async () => {
    placeBridgeCopy();
    await expect(ask({ phase: 'outcome' })).resolves.toBe('unknown');
  });

  it('reads unknown for a session folder that is gone, a distro with no line, and no events file asked for', async () => {
    placeBridgeCopy();
    await expect(ask({ cliTarget: wslTarget })).resolves.toBe('unknown');
    await expect(ask({ eventsOutputPath: null })).resolves.toBe('unknown');
    fs.rmSync(sessionFolder, { recursive: true, force: true });
    await expect(ask()).resolves.toBe('unknown');
  });

  it('reads unknown for an events file that cannot be read', async () => {
    placeBridgeCopy();
    fs.mkdirSync(eventsOutputPath);
    await expect(ask()).resolves.toBe('unknown');
  });
});
