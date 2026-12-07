/**
 * The Codex adapter keeps a whole `discoverCapabilities` answer once its model
 * list was read, because the Knowledge Graph answer and the automation
 * condition check ask on every run (they declare `answerCapabilities.effort`),
 * and each uncached ask runs `codex --help` and a rollout scan.
 *
 * Discovery itself is mocked, so no CLI runs and no home folder is read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const discoverMock = vi.fn();
vi.mock('../../src/main/agent/adapters/codex/capability-discovery', () => ({
  discoverCodexCapabilities: (cliPath: string, readCatalog?: (target: null) => Promise<unknown>, readModelFlag?: () => Promise<boolean>) =>
    discoverMock(cliPath, readCatalog, readModelFlag),
}));

import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { CodexModelCatalogCache, FAILED_READ_RETRY_MS, type CodexModelCatalog } from '../../src/main/agent/adapters/codex/model-catalog';
import { CodexDetector } from '../../src/main/agent/adapters/codex/detector';
import { CodexHelpFeaturesCache } from '../../src/main/agent/adapters/codex/help-features';
import type { CliTarget } from '../../src/main/agent/shared/cli-target';

const CATALOG: CodexModelCatalog = { models: ['model-a'], displayNames: {}, effortLevels: ['low'], effortsByModel: { 'model-a': ['low'] } };

/**
 * An adapter whose model list read answers `catalog` (or fails), with no
 * app-server run: its cache is built on the cache's own reader parameter.
 */
function adapterReading(
  read: (cliPath: string, target: CliTarget | null) => Promise<CodexModelCatalog | null>,
  helpText: () => Promise<string> = async () => '',
): CodexAdapter {
  const adapter = new CodexAdapter();
  Object.assign(adapter, {
    // The clock looks Date.now up on each call, so a test that mocks it moves the cache's clock too.
    modelCatalog: new CodexModelCatalogCache(read, () => Date.now()),
    // The help read answers `helpText` for `codex --help` and for `codex exec --help`, with no CLI run.
    helpFeatures: new CodexHelpFeaturesCache(helpText, async () => null),
  });
  return adapter;
}

/** One option line as clap prints it, six columns in. */
const HELP_WITH_APPROVE_FOR_ME = 'Options:\n      --approve-for-me\n          Route approval requests through automatic review\n';

beforeEach(() => {
  discoverMock.mockReset();
  // Discovery asks the catalog the way the real one does, so the cache sees a read.
  discoverMock.mockImplementation(async (_cliPath: string, readCatalog?: (target: null) => Promise<unknown>) => {
    const catalog = readCatalog ? await readCatalog(null) : null;
    return { supportsModelOverride: true, effortLevels: (catalog as CodexModelCatalog | null)?.effortLevels ?? [] };
  });
});

describe('CodexAdapter.discoverCapabilities cache', () => {
  it('answers a repeat ask from the cache once the model list was read, without running discovery again', async () => {
    const adapter = adapterReading(async () => CATALOG);
    const first = await adapter.discoverCapabilities('/usr/bin/codex');
    const second = await adapter.discoverCapabilities('/usr/bin/codex');
    expect(discoverMock).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second.effortLevels).toEqual(['low']);
    // A copy: a caller that edits its answer cannot change the next one.
    second.effortLevels?.push('changed');
    expect((await adapter.discoverCapabilities('/usr/bin/codex')).effortLevels).toEqual(['low']);
  });

  it('keeps an answer whose read settled with no list for the failed read retry window, then asks again', async () => {
    const adapter = adapterReading(async () => { throw new Error('offline'); });
    const startMs = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startMs);
    try {
      await adapter.discoverCapabilities('/usr/bin/codex');
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(1);
      nowSpy.mockReturnValue(startMs + 5 * 60_000);
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not keep an answer from a discovery that never reached the list, whatever an earlier read left', async () => {
    const adapter = adapterReading(async () => { throw new Error('offline'); });
    const modelCatalog = (adapter as unknown as { modelCatalog: CodexModelCatalogCache }).modelCatalog;
    // A detect's read already settled with no list, so the read looks failed.
    modelCatalog.start('/usr/bin/codex');
    await modelCatalog.settle(1_000);
    expect(modelCatalog.isSettled('/usr/bin/codex')).toBe(true);
    // Discovery gave up before the list: the distro's facts could not be read.
    discoverMock.mockImplementationOnce(async () => ({ supportsModelOverride: false, effortLevels: [] }));
    await adapter.discoverCapabilities('/usr/bin/codex');
    const recovered = await adapter.discoverCapabilities('/usr/bin/codex');
    expect(discoverMock).toHaveBeenCalledTimes(2);
    expect(recovered.supportsModelOverride).toBe(true);
  });

  it('keeps an answer built from the model list under twelve hours, and runs discovery again at twelve', async () => {
    const adapter = adapterReading(async () => CATALOG);
    const startMs = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startMs);
    try {
      await adapter.discoverCapabilities('/usr/bin/codex');
      // Past the failed read window, which a list-less answer would not outlive.
      nowSpy.mockReturnValue(startMs + 12 * 60 * 60_000 - 1);
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(1);
      nowSpy.mockReturnValue(startMs + 12 * 60 * 60_000);
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not keep an answer built while the read was running, even when the read lands before discovery returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let landRead: (catalog: CodexModelCatalog) => void = () => undefined;
      let readCount = 0;
      const adapter = adapterReading(() => {
        readCount += 1;
        return readCount === 1 ? new Promise((resolve) => { landRead = resolve; }) : Promise.resolve(CATALOG);
      });
      discoverMock.mockImplementationOnce(async (_cliPath: string, readCatalog?: (target: null) => Promise<unknown>) => {
        const catalog = readCatalog ? await readCatalog(null) : null;
        // The read lands while discovery is still scanning the rollouts.
        landRead(CATALOG);
        await new Promise<void>((resolve) => setImmediate(resolve));
        return { supportsModelOverride: true, effortLevels: (catalog as CodexModelCatalog | null)?.effortLevels ?? [] };
      });
      const pending = adapter.discoverCapabilities('/usr/bin/codex');
      await vi.advanceTimersByTimeAsync(8_000);
      expect((await pending).effortLevels).toEqual([]);
      const second = await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(2);
      expect(second.effortLevels).toEqual(['low']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands a forced refresh to the model list cache, which reads again only once the last read is a minute old', async () => {
    let reads = 0;
    const adapter = adapterReading(async () => { reads += 1; return CATALOG; });
    const startMs = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startMs);
    try {
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(reads).toBe(1);
      // Inside the minute a forced ask runs discovery again but spawns no second app-server.
      nowSpy.mockReturnValue(startMs + 59_999);
      await adapter.discoverCapabilities('/usr/bin/codex', true);
      expect(discoverMock).toHaveBeenCalledTimes(2);
      expect(reads).toBe(1);
      // A plain ask never reads again, however late within the time to live.
      nowSpy.mockReturnValue(startMs + 60_000);
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(reads).toBe(1);
      await adapter.discoverCapabilities('/usr/bin/codex', true);
      expect(reads).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reads the model list for the target discovery resolved', async () => {
    const wslTarget = { kind: 'wsl', distro: 'Ubuntu', facts: {}, linuxCliPath: '/usr/bin/codex' } as unknown as CliTarget;
    const targetsRead: Array<CliTarget | null> = [];
    const adapter = adapterReading(async (_cliPath, target) => { targetsRead.push(target); return CATALOG; });
    discoverMock.mockImplementationOnce(async (_cliPath: string, readCatalog?: (target: CliTarget | null) => Promise<unknown>) => {
      const catalog = readCatalog ? await readCatalog(wslTarget) : null;
      return { supportsModelOverride: true, effortLevels: (catalog as CodexModelCatalog | null)?.effortLevels ?? [] };
    });
    await adapter.discoverCapabilities('/usr/bin/codex');
    expect(targetsRead).toHaveLength(1);
    expect(targetsRead[0]).toBe(wslTarget);
  });

  // A column offers the modes this list names. "Approve for me" on a Codex without the flag would
  // launch as "Ask for approval", and left out of one with it, the mode could not be picked at all.
  describe('the permission entries', () => {
    it('add "Approve for me" after "Ask for approval" when this Codex\'s help lists the flag, and keep it in the cached answer', async () => {
      const adapter = adapterReading(async () => CATALOG, async () => HELP_WITH_APPROVE_FOR_ME);
      const first = await adapter.discoverCapabilities('/usr/bin/codex');
      const modes = first.permissions?.map((entry) => entry.mode);
      expect(modes).toEqual(['plan', 'dontAsk', 'default', 'auto', 'acceptEdits', 'bypassPermissions']);
      expect(first.permissions?.find((entry) => entry.mode === 'auto')?.label).toBe('Approve for me');

      const cached = await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(1);
      expect(cached.permissions).toEqual(first.permissions);
    });

    it('are left to the adapter\'s own list when the help lists no such flag, or cannot be read', async () => {
      const older = adapterReading(async () => CATALOG);
      expect((await older.discoverCapabilities('/usr/bin/codex')).permissions).toBeUndefined();

      const unreadable = adapterReading(async () => CATALOG, async () => { throw new Error('codex did not answer'); });
      expect((await unreadable.discoverCapabilities('/usr/bin/codex')).permissions).toBeUndefined();
    });

    it('answer discovery\'s model flag question from the same help read', async () => {
      const adapter = adapterReading(async () => CATALOG, async () => '  -m, --model <MODEL>\n          Model the agent should use\n');
      let modelFlag: boolean | undefined;
      discoverMock.mockImplementationOnce(async (_cliPath: string, _readCatalog: unknown, readModelFlag?: () => Promise<boolean>) => {
        modelFlag = await readModelFlag?.();
        return { supportsModelOverride: modelFlag ?? false, effortLevels: [] };
      });
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(modelFlag).toBe(true);
    });
  });

  // An update in place leaves the path as it was, so the flags and the answer kept for it are the old CLI's.
  it('drops the help features and the cached answer for a binary the detector reports replaced', async () => {
    const replacedListeners: Array<(cliPath: string) => void> = [];
    const onCliReplacedSpy = vi.spyOn(CodexDetector.prototype, 'onCliReplaced').mockImplementation((listener) => {
      if (listener) replacedListeners.push(listener);
    });
    try {
      const adapter = adapterReading(async () => CATALOG, async () => HELP_WITH_APPROVE_FOR_ME);
      expect(replacedListeners).toHaveLength(1);
      const buildAuto = (): string => adapter.buildCommand({
        agentPath: '/usr/bin/codex',
        taskId: 'task-001',
        cwd: '/home/dev/project',
        permissionMode: 'auto',
        shell: 'bash',
      });

      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(1);
      expect(buildAuto()).toContain('--approve-for-me');
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(1);

      replacedListeners[0]('/usr/bin/codex');

      // The help was forgotten and nothing has read it again, so the builder goes on the flags every Codex takes.
      expect(buildAuto()).not.toContain('--approve-for-me');
      await adapter.discoverCapabilities('/usr/bin/codex');
      expect(discoverMock).toHaveBeenCalledTimes(2);
    } finally {
      onCliReplacedSpy.mockRestore();
    }
  });

  describe('an answer built while the help read failed', () => {
    /** Discovery that answers the model flag from the help read, as the real one does. */
    function discoverFromHelp(): void {
      discoverMock.mockImplementation(async (_cliPath: string, readCatalog?: (target: null) => Promise<unknown>, readModelFlag?: () => Promise<boolean>) => {
        const catalog = readCatalog ? await readCatalog(null) : null;
        return { supportsModelOverride: (await readModelFlag?.()) ?? false, effortLevels: (catalog as CodexModelCatalog | null)?.effortLevels ?? [] };
      });
    }
    const HELP_WITH_MODEL_AND_APPROVE = `  -m, --model <MODEL>\n          Model the agent should use\n${HELP_WITH_APPROVE_FOR_ME}`;

    it('is kept for the failed read retry window only, so the next ask reads the help again', async () => {
      discoverFromHelp();
      let helpFails = true;
      const adapter = adapterReading(async () => CATALOG, async () => {
        if (helpFails) throw new Error('codex did not answer');
        return HELP_WITH_MODEL_AND_APPROVE;
      });
      const startMs = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startMs);
      try {
        const first = await adapter.discoverCapabilities('/usr/bin/codex');
        expect(first.supportsModelOverride).toBe(false);
        expect(first.permissions).toBeUndefined();

        // Inside the window the answer is served from the cache.
        nowSpy.mockReturnValue(startMs + FAILED_READ_RETRY_MS - 1);
        helpFails = false;
        await adapter.discoverCapabilities('/usr/bin/codex');
        expect(discoverMock).toHaveBeenCalledTimes(1);

        // Past it, and far under the twelve hour list lifetime, discovery runs again.
        nowSpy.mockReturnValue(startMs + FAILED_READ_RETRY_MS);
        const second = await adapter.discoverCapabilities('/usr/bin/codex');
        expect(discoverMock).toHaveBeenCalledTimes(2);
        expect(second.supportsModelOverride).toBe(true);
        expect(second.permissions?.some((entry) => entry.mode === 'auto')).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('is not the fate of an answer whose help was read, which outlives the failed read retry window', async () => {
      discoverFromHelp();
      const adapter = adapterReading(async () => CATALOG, async () => HELP_WITH_MODEL_AND_APPROVE);
      const startMs = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startMs);
      try {
        await adapter.discoverCapabilities('/usr/bin/codex');
        nowSpy.mockReturnValue(startMs + 2 * FAILED_READ_RETRY_MS);
        const served = await adapter.discoverCapabilities('/usr/bin/codex');
        expect(discoverMock).toHaveBeenCalledTimes(1);
        expect(served.permissions?.some((entry) => entry.mode === 'auto')).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('asks again on a forced refresh and after the detection cache is reset', async () => {
    const adapter = adapterReading(async () => CATALOG);
    await adapter.discoverCapabilities('/usr/bin/codex');
    await adapter.discoverCapabilities('/usr/bin/codex', true);
    expect(discoverMock).toHaveBeenCalledTimes(2);
    adapter.invalidateDetectionCache();
    await adapter.discoverCapabilities('/usr/bin/codex');
    expect(discoverMock).toHaveBeenCalledTimes(3);
  });
});
