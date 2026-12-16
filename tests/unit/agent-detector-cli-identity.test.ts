/**
 * Detection records the file each found CLI path resolved to, so a launch report
 * can say whether that path still resolves to it (`cliIdentitySinceDetection`).
 * Each of the three stages that return a found CLI (override, PATH, fallback)
 * must record, and a failed probe must record nothing. Runs on a real temp file
 * as the CLI; only `which` and the version probe are doubled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('which', () => ({
  default: vi.fn(),
}));

vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: vi.fn(),
}));

import which from 'which';
import { AgentDetector } from '../../src/main/agent/shared/agent-detector';
import { execVersion } from '../../src/main/agent/shared/exec-version';
import {
  enableAgentProbeStore,
  resetAgentProbeStoreForTests,
} from '../../src/main/agent/shared/agent-probe-store';
import {
  cliIdentitySinceDetection,
  resetDetectedCliIdentities,
} from '../../src/main/agent/shared/cli-identity';

let root: string;
let cliPath: string;

/** The wait for an update to finish is short here: `agent-detector-cli-update.test.ts` covers it. */
function makeDetector(fallbackPaths: string[] = []): AgentDetector {
  return new AgentDetector({
    binaryName: 'testcli',
    fallbackPaths,
    parseVersion: (raw) => raw.trim() || null,
  }, { programWaitMs: 20, programPollMs: 5 });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-detector-identity-'));
  cliPath = path.join(root, 'testcli');
  fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  resetDetectedCliIdentities();
  vi.mocked(which).mockReset();
  vi.mocked(which).mockResolvedValue(null as unknown as string);
  vi.mocked(execVersion).mockReset();
  vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.3', stderr: '' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetAgentProbeStoreForTests();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('AgentDetector records the identity of the CLI it found', () => {
  it('records an override path whose probe succeeds', async () => {
    const result = await makeDetector().detect(cliPath);

    expect(result.found).toBe(true);
    expect(cliIdentitySinceDetection(cliPath)).toBe('same');
  });

  it('records a PATH match whose probe succeeds', async () => {
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);

    const result = await makeDetector().detect();

    expect(result).toEqual({ found: true, path: cliPath, version: '1.2.3' });
    expect(cliIdentitySinceDetection(cliPath)).toBe('same');
  });

  it('records a fallback path whose probe succeeds', async () => {
    const result = await makeDetector([cliPath]).detect();

    expect(result).toEqual({ found: true, path: cliPath, version: '1.2.3' });
    expect(cliIdentitySinceDetection(cliPath)).toBe('same');
  });

  it('records nothing for an override whose probe fails', async () => {
    vi.mocked(execVersion).mockResolvedValue({ stdout: '', stderr: '' });

    const result = await makeDetector().detect(cliPath);

    expect(result.found).toBe(false);
    expect(cliIdentitySinceDetection(cliPath)).toBe('unknown');
  });

  it('records nothing for a PATH match whose probe fails', async () => {
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);
    vi.mocked(execVersion).mockResolvedValue({ stdout: '', stderr: '' });

    const result = await makeDetector().detect();

    expect(result.found).toBe(false);
    expect(cliIdentitySinceDetection(cliPath)).toBe('unknown');
  });

  it('records nothing for a fallback path whose probe fails', async () => {
    vi.mocked(execVersion).mockResolvedValue({ stdout: '', stderr: '' });

    const result = await makeDetector([cliPath]).detect();

    expect(result.found).toBe(false);
    expect(cliIdentitySinceDetection(cliPath)).toBe('unknown');
  });

  it('reads changed once the recorded file is rewritten after detection', async () => {
    await makeDetector().detect(cliPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 and longer\n');

    expect(cliIdentitySinceDetection(cliPath)).toBe('changed');
  });
});

// Sentry DESKTOP-3Q: Claude Code's native installer replaced itself under a
// running app, and every later start, the retry included, typed the path the
// boot detection had cached. A cached answer whose file changed is detected again.
describe('AgentDetector detects again once the CLI it found changed on disk', () => {
  it('answers an unchanged CLI from the cache, with no second probe', async () => {
    const detector = makeDetector();
    await detector.detect(cliPath);

    const second = await detector.detect(cliPath);

    expect(second).toEqual({ found: true, path: cliPath, version: '1.2.3' });
    expect(execVersion).toHaveBeenCalledTimes(1);
  });

  it('probes an override again once its file was rewritten, and answers the new version', async () => {
    const detector = makeDetector();
    await detector.detect(cliPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n');
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });

    const second = await detector.detect(cliPath);

    expect(second).toEqual({ found: true, path: cliPath, version: '1.2.4' });
    expect(execVersion).toHaveBeenCalledTimes(2);
    expect(detector.getCachedVersion()).toBe('1.2.4');
    // The new file is the record now, so the next call is a cache hit again.
    expect(cliIdentitySinceDetection(cliPath)).toBe('same');
    await detector.detect(cliPath);
    expect(execVersion).toHaveBeenCalledTimes(2);
  });

  it('finds the CLI where PATH puts it now once the path it found is gone', async () => {
    const detector = makeDetector();
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);
    await detector.detect();

    const movedPath = path.join(root, 'moved', 'testcli');
    fs.mkdirSync(path.dirname(movedPath));
    fs.writeFileSync(movedPath, '#!/bin/sh\necho 1.2.4\n', { mode: 0o755 });
    fs.rmSync(cliPath, { force: true });
    vi.mocked(which).mockResolvedValue([movedPath] as unknown as string);
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });

    const second = await detector.detect();

    expect(second).toEqual({ found: true, path: movedPath, version: '1.2.4' });
  });

  it('does not keep a NOT FOUND that the re-detection found mid-replacement', async () => {
    const detector = makeDetector();
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);
    await detector.detect();

    fs.rmSync(cliPath, { force: true });
    vi.mocked(which).mockResolvedValue(null as unknown as string);
    const duringSwap = await detector.detect();
    expect(duringSwap.found).toBe(false);

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4\n', { mode: 0o755 });
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });

    const afterSwap = await detector.detect();

    expect(afterSwap).toEqual({ found: true, path: cliPath, version: '1.2.4' });
  });

  it('tells its replaced listener which path changed', async () => {
    const detector = makeDetector();
    const replaced = vi.fn();
    detector.onCliReplaced(replaced);
    await detector.detect(cliPath);
    await detector.detect(cliPath);
    expect(replaced).not.toHaveBeenCalled();

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n');
    await detector.detect(cliPath);

    expect(replaced).toHaveBeenCalledWith(cliPath);
  });

  // A remembered answer for a replaced file is skipped: the probe runs live, and its NOT FOUND is not kept.
  it('skips the remembered path for a replaced file, so a miss during the swap is not kept', async () => {
    enableAgentProbeStore(path.join(root, 'probe-cache.json'));
    const detector = makeDetector();
    expect((await detector.detect(cliPath)).found).toBe(true);

    fs.rmSync(cliPath, { force: true });
    const duringSwap = await detector.detect(cliPath, { allowRemembered: true });
    expect(duringSwap.found).toBe(false);

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 after the swap\n', { mode: 0o755 });
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });
    const afterSwap = await detector.detect(cliPath);

    expect(afterSwap).toEqual({ found: true, path: cliPath, version: '1.2.4' });
  });

  // Also pins that the stale result no longer answers getCachedVersion once dropped.
  it('does not keep an override NOT FOUND reached after a replacement, and forgets the dropped version', async () => {
    const detector = makeDetector();
    await detector.detect(cliPath);
    expect(detector.getCachedVersion()).toBe('1.2.3');

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 mid-update\n', { mode: 0o755 });
    vi.mocked(execVersion).mockRejectedValue(new Error('exit code 1'));
    const duringSwap = await detector.detect(cliPath);
    expect(duringSwap.found).toBe(false);
    expect(detector.getCachedVersion()).toBeNull();

    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });
    const afterSwap = await detector.detect(cliPath);

    expect(afterSwap).toEqual({ found: true, path: cliPath, version: '1.2.4' });
  });

  it('drops every cache key that found the replaced path, not only the first to detect again', async () => {
    const detector = makeDetector();
    vi.mocked(which).mockResolvedValue([cliPath] as unknown as string);
    await detector.detect();
    await detector.detect(cliPath);
    expect(execVersion).toHaveBeenCalledTimes(2);

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n', { mode: 0o755 });
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });

    const viaOverride = await detector.detect(cliPath);
    const viaPath = await detector.detect();

    expect(viaOverride.version).toBe('1.2.4');
    expect(viaPath.version).toBe('1.2.4');
    expect(execVersion).toHaveBeenCalledTimes(4);
  });

  it('drops the cached answer of a second detector that found the same path', async () => {
    const firstDetector = makeDetector();
    const secondDetector = makeDetector();
    await firstDetector.detect(cliPath);
    await secondDetector.detect(cliPath);

    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n', { mode: 0o755 });
    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });

    const fromFirst = await firstDetector.detect(cliPath);
    const fromSecond = await secondDetector.detect(cliPath);

    expect(fromFirst.version).toBe('1.2.4');
    expect(fromSecond.version).toBe('1.2.4');
  });

  /** An execVersion answer the test releases itself, so a detection can be held mid-probe. */
  function holdNextProbe(): (stdout: string) => void {
    let release: (stdout: string) => void = () => {};
    vi.mocked(execVersion).mockImplementationOnce(
      () => new Promise((resolve) => { release = (stdout) => resolve({ stdout, stderr: '' }); }),
    );
    return (stdout) => release(stdout);
  }

  it('shares one re-detection between concurrent callers of a replaced CLI, and tells the listener once', async () => {
    const detector = makeDetector();
    const replaced = vi.fn();
    detector.onCliReplaced(replaced);
    await detector.detect(cliPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n', { mode: 0o755 });
    const releaseProbe = holdNextProbe();

    const firstCaller = detector.detect(cliPath);
    await vi.waitFor(() => expect(execVersion).toHaveBeenCalledTimes(2));
    const secondCaller = detector.detect(cliPath);
    releaseProbe('1.2.4');

    expect(await firstCaller).toEqual({ found: true, path: cliPath, version: '1.2.4' });
    expect(await secondCaller).toEqual({ found: true, path: cliPath, version: '1.2.4' });
    expect(execVersion).toHaveBeenCalledTimes(2);
    expect(replaced).toHaveBeenCalledTimes(1);
  });

  it('keeps nothing from a re-detection that invalidateCache overtook, and never lets it clear a newer detection', async () => {
    const detector = makeDetector();
    await detector.detect(cliPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n', { mode: 0o755 });
    const releaseReplacement = holdNextProbe();

    const replacement = detector.detect(cliPath);
    await vi.waitFor(() => expect(execVersion).toHaveBeenCalledTimes(2));
    detector.invalidateCache();
    const releaseNewer = holdNextProbe();
    const newer = detector.detect(cliPath);
    await vi.waitFor(() => expect(execVersion).toHaveBeenCalledTimes(3));

    // The overtaken re-detection answers its own caller and caches nothing.
    releaseReplacement('1.2.4');
    expect(await replacement).toEqual({ found: true, path: cliPath, version: '1.2.4' });
    expect(detector.getCachedVersion()).toBeNull();
    // Its finish must not drop the newer detection from the running set: a caller now joins it.
    const joiner = detector.detect(cliPath);
    expect(execVersion).toHaveBeenCalledTimes(3);

    releaseNewer('1.2.5');
    expect((await newer).version).toBe('1.2.5');
    expect((await joiner).version).toBe('1.2.5');
    expect(detector.getCachedVersion()).toBe('1.2.5');
  });

  it('keeps nothing when invalidateCache lands during the only re-detection, and probes again next time', async () => {
    const detector = makeDetector();
    await detector.detect(cliPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\necho 1.2.4 from the update\n', { mode: 0o755 });
    const releaseReplacement = holdNextProbe();

    const replacement = detector.detect(cliPath);
    await vi.waitFor(() => expect(execVersion).toHaveBeenCalledTimes(2));
    detector.invalidateCache();
    releaseReplacement('1.2.4');
    expect((await replacement).version).toBe('1.2.4');
    expect(detector.getCachedVersion()).toBeNull();

    vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.4', stderr: '' });
    expect((await detector.detect(cliPath)).version).toBe('1.2.4');
    expect(execVersion).toHaveBeenCalledTimes(3);
  });
});
